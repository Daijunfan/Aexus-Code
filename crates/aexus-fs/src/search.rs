//! High-speed project text & regex search built on `grep-searcher`, `grep-regex`, and `ignore`.

use std::io;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use aexus_contract::SearchMatch;
use anyhow::{Context, Result};
use grep_matcher::Matcher;
use grep_regex::RegexMatcherBuilder;
use grep_searcher::sinks::Lossy;
use grep_searcher::{BinaryDetection, SearcherBuilder};
use ignore::{WalkBuilder, WalkState};

use crate::path::local_resource;

/// Default maximum file size scanned during workspace search (4 MiB).
pub const DEFAULT_MAX_SEARCH_FILESIZE: u64 = 4 * 1024 * 1024;
/// Maximum number of characters retained in `SearchMatch::line_text`.
const MAX_LINE_TEXT_CHARS: usize = 1024;

/// Configuration options for [`search_workspace_with_options`].
#[derive(Debug, Clone)]
pub struct SearchOptions {
    pub query: String,
    pub is_regex: bool,
    pub case_sensitive: Option<bool>,
    pub whole_word: bool,
    pub max_results: usize,
    pub max_filesize: Option<u64>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self::new("", false, 200)
    }
}

impl SearchOptions {
    pub fn new(query: impl Into<String>, is_regex: bool, max_results: usize) -> Self {
        Self {
            query: query.into(),
            is_regex,
            case_sensitive: None,
            whole_word: false,
            max_results,
            max_filesize: Some(DEFAULT_MAX_SEARCH_FILESIZE),
        }
    }

    /// Builder setter for explicit case-sensitivity (`None` = ripgrep smart-case).
    pub fn with_case_sensitive(mut self, case_sensitive: Option<bool>) -> Self {
        self.case_sensitive = case_sensitive;
        self
    }

    /// Builder setter for whole-word matching (`\b...\b`).
    pub fn with_whole_word(mut self, whole_word: bool) -> Self {
        self.whole_word = whole_word;
        self
    }
}

/// Searches `root` for `query` (literal or regex) returning up to `max_results` matches.
///
/// Automatically honors `.gitignore`, skips binary files, and excludes `.git`, `target`,
/// and `node_modules`. Uses ripgrep-style smart-case matching by default.
pub fn search_workspace(
    root: impl AsRef<Path>,
    query: &str,
    regex: bool,
    max_results: usize,
) -> Result<Vec<SearchMatch>> {
    let options = SearchOptions::new(query, regex, max_results);
    search_workspace_with_options(root, &options)
}

/// Non-blocking async wrapper around [`search_workspace`] using `tokio::task::spawn_blocking`.
pub async fn search_workspace_async(
    root: PathBuf,
    query: String,
    regex: bool,
    max_results: usize,
) -> Result<Vec<SearchMatch>> {
    tokio::task::spawn_blocking(move || search_workspace(root, &query, regex, max_results))
        .await
        .context("search_workspace blocking task failed")?
}

/// Non-blocking async wrapper around [`search_workspace_with_options`] using `tokio::task::spawn_blocking`.
pub async fn search_workspace_with_options_async(
    root: PathBuf,
    options: SearchOptions,
) -> Result<Vec<SearchMatch>> {
    tokio::task::spawn_blocking(move || search_workspace_with_options(root, &options))
        .await
        .context("search_workspace_with_options blocking task failed")?
}

/// Searches `root` using explicit [`SearchOptions`].
///
/// Uses multi-core parallel directory walking and deterministically sorts the final
/// `<= max_results` matches so incremental search results stay stable without flickering.
pub fn search_workspace_with_options(
    root: impl AsRef<Path>,
    options: &SearchOptions,
) -> Result<Vec<SearchMatch>> {
    search_workspace_with_options_cancellable(root, options, None)
}

/// Multi-core cancellable workspace search using `ignore::WalkBuilder::build_parallel()`.
///
/// Immediately aborts all worker threads when `cancel` becomes `true` or `options.max_results`
/// is reached, lazily allocating `ResourceId` only for files that actually contain a match.
pub fn search_workspace_with_options_cancellable(
    root: impl AsRef<Path>,
    options: &SearchOptions,
    cancel: Option<&AtomicBool>,
) -> Result<Vec<SearchMatch>> {
    if options.query.is_empty() || options.max_results == 0 {
        return Ok(Vec::new());
    }
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Ok(Vec::new());
    }

    let root_path = root.as_ref();
    if !root_path.exists() {
        anyhow::bail!("search root does not exist: {}", root_path.display());
    }

    let mut matcher_builder = RegexMatcherBuilder::new();
    matcher_builder.fixed_strings(!options.is_regex);
    if options.whole_word {
        matcher_builder.word(true);
    }
    match options.case_sensitive {
        Some(true) => {
            matcher_builder.case_insensitive(false);
        }
        Some(false) => {
            matcher_builder.case_insensitive(true);
        }
        None => {
            matcher_builder.case_smart(true);
        }
    }

    let matcher = matcher_builder
        .build(&options.query)
        .with_context(|| format!("invalid search pattern: {}", options.query))?;

    let num_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4);

    let symlink_root_canon: Option<PathBuf> = std::fs::symlink_metadata(root_path)
        .ok()
        .filter(|m| m.file_type().is_symlink())
        .and_then(|_| std::fs::canonicalize(root_path).ok());
    let walk_root: &Path = symlink_root_canon.as_deref().unwrap_or(root_path);
    let symlink_root_ref: Option<&Path> = symlink_root_canon.as_deref();

    let mut walker_builder = WalkBuilder::new(walk_root);
    walker_builder
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .ignore(true)
        .follow_links(false)
        .max_filesize(options.max_filesize)
        .threads(num_threads)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            name != ".git"
                && name != "target"
                && name != "node_modules"
                && name != ".DS_Store"
                && !name.contains(".aexus-tmp.")
        });

    let max_results = options.max_results;
    let total_found = AtomicUsize::new(0);
    let matches_mutex: Mutex<Vec<SearchMatch>> = Mutex::new(Vec::new());

    walker_builder.build_parallel().run(|| {
        let mut searcher = SearcherBuilder::new()
            .binary_detection(BinaryDetection::quit(b'\x00'))
            .line_number(true)
            .build();
        let matcher_ref = &matcher;
        let total_ref = &total_found;
        let matches_ref = &matches_mutex;

        Box::new(move |result| {
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed))
                || total_ref.load(Ordering::Relaxed) >= max_results
            {
                return WalkState::Quit;
            }

            let Ok(entry) = result else {
                return WalkState::Continue;
            };
            if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                return WalkState::Continue;
            }

            let file_path = entry.path();
            let mut lazy_resource = None;
            let mut file_matches = Vec::new();

            let search_res = searcher.search_path(
                matcher_ref,
                file_path,
                Lossy(|line_num, line_str| {
                    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                        return Ok(false);
                    }
                    let prev = total_ref.fetch_add(1, Ordering::Relaxed);
                    if prev >= max_results {
                        return Ok(false);
                    }

                    let resource = lazy_resource.get_or_insert_with(|| {
                        if let Some(canon_root) = symlink_root_ref
                            && let Ok(rel) = file_path.strip_prefix(canon_root)
                        {
                            local_resource(root_path.join(rel))
                        } else {
                            local_resource(file_path)
                        }
                    });
                    let trimmed = line_str.trim_end_matches(['\r', '\n']);
                    let mut first_match_byte: Option<usize> = None;
                    let _ = matcher_ref.find_iter(trimmed.as_bytes(), |m| {
                        if m.start() < m.end() {
                            first_match_byte = Some(m.start().min(trimmed.len()));
                            false
                        } else {
                            true
                        }
                    });
                    let match_char_idx = first_match_byte
                        .or_else(|| {
                            matcher_ref
                                .find(trimmed.as_bytes())
                                .ok()
                                .flatten()
                                .map(|m| m.start().min(trimmed.len()))
                        })
                        .map(|mut byte_idx| {
                            while byte_idx > 0 && !trimmed.is_char_boundary(byte_idx) {
                                byte_idx -= 1;
                            }
                            trimmed[..byte_idx].chars().count()
                        })
                        .unwrap_or(0);
                    let column = match_char_idx + 1;

                    file_matches.push(SearchMatch {
                        resource: resource.clone(),
                        line: line_num as usize,
                        column,
                        line_text: windowed_line_preview(trimmed, match_char_idx, MAX_LINE_TEXT_CHARS),
                    });

                    Ok(prev + 1 < max_results)
                }),
            );

            if !file_matches.is_empty()
                && let Ok(mut guard) = matches_ref.lock()
            {
                guard.extend(file_matches);
            }

            if let Err(err) = search_res {
                // Skip unreadable/permission-denied files silently at debug level.
                if err.kind() != io::ErrorKind::InvalidData {
                    tracing::debug!("search skipped {}: {err}", file_path.display());
                }
            }

            if cancel.is_some_and(|c| c.load(Ordering::Relaxed))
                || total_ref.load(Ordering::Relaxed) >= max_results
            {
                WalkState::Quit
            } else {
                WalkState::Continue
            }
        })
    });

    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Ok(Vec::new());
    }

    let mut matches = matches_mutex
        .into_inner()
        .unwrap_or_else(|e| e.into_inner());
    matches.sort_by(|a, b| {
        a.resource
            .path
            .cmp(&b.resource.path)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
    });
    matches.truncate(max_results);
    Ok(matches)
}

/// Reusable compiled regex or literal matcher backed by `grep-regex` so UI and editor
/// search/replace views never re-compile patterns per line or maintain hand-rolled regex engines.
#[derive(Debug, Clone)]
pub struct CompiledLineMatcher {
    matcher: grep_regex::RegexMatcher,
}

impl CompiledLineMatcher {
    /// Compiles a literal or regex pattern with explicit case-sensitivity (`None` = smart-case)
    /// and optional whole-word (`\b...\b`) boundary matching.
    pub fn new(
        query: &str,
        is_regex: bool,
        case_sensitive: Option<bool>,
        whole_word: bool,
    ) -> Result<Self> {
        if query.is_empty() {
            anyhow::bail!("search pattern must not be empty");
        }
        let mut builder = RegexMatcherBuilder::new();
        builder.fixed_strings(!is_regex);
        if whole_word {
            builder.word(true);
        }
        match case_sensitive {
            Some(true) => {
                builder.case_insensitive(false);
            }
            Some(false) => {
                builder.case_insensitive(true);
            }
            None => {
                builder.case_smart(true);
            }
        }
        let matcher = builder
            .build(query)
            .with_context(|| format!("invalid search pattern: {query}"))?;
        Ok(Self { matcher })
    }

    /// Compiles a [`CompiledLineMatcher`] directly from [`SearchOptions`].
    pub fn from_options(options: &SearchOptions) -> Result<Self> {
        Self::new(
            &options.query,
            options.is_regex,
            options.case_sensitive,
            options.whole_word,
        )
    }

    /// Returns `true` if `text` contains at least one match.
    pub fn is_match(&self, text: &str) -> bool {
        self.matcher.is_match(text.as_bytes()).unwrap_or(false)
    }

    /// Returns the UTF-8 byte range of the first non-empty match in `text`.
    pub fn find_first(&self, text: &str) -> Option<Range<usize>> {
        self.find_ranges_capped(text, 1).into_iter().next()
    }

    /// Returns all non-empty UTF-8-boundary-safe match ranges in `text`.
    pub fn find_ranges(&self, text: &str) -> Vec<Range<usize>> {
        self.find_ranges_capped(text, usize::MAX)
    }

    /// Returns up to `max_matches` non-empty UTF-8-boundary-safe match ranges in `text`.
    pub fn find_ranges_capped(&self, text: &str, max_matches: usize) -> Vec<Range<usize>> {
        if text.is_empty() || max_matches == 0 {
            return Vec::new();
        }
        let mut ranges = Vec::new();
        let _ = self.matcher.find_iter(text.as_bytes(), |m| {
            let s = m.start();
            let e = m.end();
            if s < e && text.is_char_boundary(s) && text.is_char_boundary(e) {
                ranges.push(s..e);
            }
            ranges.len() < max_matches
        });
        ranges
    }

    /// Replaces every matched range in `text` with literal `replacement`, returning
    /// `(updated_text, replacement_count)`.
    pub fn replace_all_literal(&self, text: &str, replacement: &str) -> (String, usize) {
        let ranges = self.find_ranges(text);
        if ranges.is_empty() {
            return (text.to_owned(), 0);
        }
        let mut out = String::with_capacity(text.len());
        let mut cursor = 0usize;
        for r in &ranges {
            out.push_str(&text[cursor..r.start]);
            out.push_str(replacement);
            cursor = r.end;
        }
        out.push_str(&text[cursor..]);
        (out, ranges.len())
    }
}

/// Computes valid UTF-8 byte ranges for all occurrences of `options` inside a single `line_text`
/// (used for highlighting search match spans in UI result previews).
pub fn find_line_match_ranges(line_text: &str, options: &SearchOptions) -> Vec<Range<usize>> {
    if line_text.is_empty() || options.query.is_empty() {
        return Vec::new();
    }
    let Ok(compiled) = CompiledLineMatcher::from_options(options) else {
        return Vec::new();
    };
    compiled.find_ranges_capped(line_text, 64)
}

fn windowed_line_preview(s: &str, match_char_idx: usize, max_chars: usize) -> String {
    if s.len() <= max_chars {
        return s.to_owned();
    }
    if match_char_idx.saturating_add(128) < max_chars {
        return truncate_line(s, max_chars);
    }
    let lead_context = max_chars / 4;
    let start_char = match_char_idx.saturating_sub(lead_context);
    if start_char == 0 {
        return truncate_line(s, max_chars);
    }
    let mut iter = s.chars().skip(start_char);
    let body: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("...{body}...")
    } else {
        format!("...{body}")
    }
}

fn truncate_line(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
    }
}
