//! High-speed project text & regex search built on `grep-searcher`, `grep-regex`, and `ignore`.

use std::io;
use std::path::{Path, PathBuf};

use aexus_contract::SearchMatch;
use anyhow::{Context, Result};
use grep_matcher::Matcher;
use grep_regex::RegexMatcherBuilder;
use grep_searcher::sinks::Lossy;
use grep_searcher::{BinaryDetection, SearcherBuilder};
use ignore::WalkBuilder;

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
    pub max_results: usize,
    pub max_filesize: Option<u64>,
}

impl SearchOptions {
    pub fn new(query: impl Into<String>, is_regex: bool, max_results: usize) -> Self {
        Self {
            query: query.into(),
            is_regex,
            case_sensitive: None,
            max_results,
            max_filesize: Some(DEFAULT_MAX_SEARCH_FILESIZE),
        }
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

/// Searches `root` using explicit [`SearchOptions`].
pub fn search_workspace_with_options(
    root: impl AsRef<Path>,
    options: &SearchOptions,
) -> Result<Vec<SearchMatch>> {
    if options.query.is_empty() || options.max_results == 0 {
        return Ok(Vec::new());
    }

    let root_path = root.as_ref();
    if !root_path.exists() {
        anyhow::bail!("search root does not exist: {}", root_path.display());
    }

    let mut matcher_builder = RegexMatcherBuilder::new();
    matcher_builder.fixed_strings(!options.is_regex);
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

    let mut searcher = SearcherBuilder::new()
        .binary_detection(BinaryDetection::quit(b'\x00'))
        .line_number(true)
        .build();

    let mut walker_builder = WalkBuilder::new(root_path);
    walker_builder
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .ignore(true)
        .follow_links(false)
        .max_filesize(options.max_filesize)
        .filter_entry(|entry| {
            let name = entry.file_name();
            name != ".git" && name != "target" && name != "node_modules"
        });

    let mut matches = Vec::new();
    for result in walker_builder.build() {
        if matches.len() >= options.max_results {
            break;
        }

        let Ok(entry) = result else {
            continue;
        };
        if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            continue;
        }

        let file_path = entry.path();
        let resource = local_resource(file_path);

        let search_res = searcher.search_path(
            &matcher,
            file_path,
            Lossy(|line_num, line_str| {
                if matches.len() >= options.max_results {
                    return Ok(false);
                }

                let trimmed = line_str.trim_end_matches(['\r', '\n']);
                let column = matcher
                    .find(trimmed.as_bytes())
                    .ok()
                    .flatten()
                    .map(|m| m.start() + 1)
                    .unwrap_or(1);

                matches.push(SearchMatch {
                    resource: resource.clone(),
                    line: line_num as usize,
                    column,
                    line_text: truncate_line(trimmed, MAX_LINE_TEXT_CHARS),
                });

                Ok(matches.len() < options.max_results)
            }),
        );

        if let Err(err) = search_res {
            // Skip unreadable/permission-denied files silently at debug level.
            if err.kind() != io::ErrorKind::InvalidData {
                tracing::debug!("search skipped {}: {err}", file_path.display());
            }
        }
    }

    Ok(matches)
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
