//! In-memory OmniJump index over workspace files, open/recent tabs, workspaces,
//! Git worktrees, cloud hosts, terminals, AI sessions, and application commands.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use aexus_contract::{
    HostSpec, JumpItem, JumpItemKind, ResourceId, SessionSummary, TerminalSummary, WorkspaceFolder,
    WorktreeInfo,
};
use anyhow::{Context, Result};

use crate::path::local_resource;
use crate::tree::walk_workspace_files;
use crate::worktree::format_worktree_label;

use super::fuzzy::{
    FuzzyScratch, PreparedNeedle, fuzzy_score_prepared, is_ascii_subsequence_pair,
};
use super::query::{OmniPrefix, ParsedOmniQuery, parse_omni_query};

/// Returns the built-in Aexus Code Command Palette entries sourced directly from
/// [`aexus_design::commands::builtin_command_entries`].
pub fn builtin_app_commands() -> Vec<JumpItem> {
    aexus_design::commands::builtin_command_entries()
        .iter()
        .map(|entry| JumpItem {
            kind: JumpItemKind::Command,
            title: entry.title.to_owned(),
            subtitle: Some(entry.subtitle.to_owned()),
            target_uri: entry.uri.to_owned(),
            score: 0,
        })
        .collect()
}

/// Default maximum files indexed per workspace when calling [`OmniJumpIndex::index_workspace`].
pub const DEFAULT_MAX_INDEXED_FILES: usize = 50_000;

/// Resolves a `file://` URI to its canonical on-disk `file://` URI when it differs
/// (e.g. macOS `/var/folders/...` -> `/private/var/folders/...`, percent-encoded spaces,
/// or Windows `/C:/...` URIs).
fn canonical_file_uri(uri: &str) -> Option<String> {
    if let Some(res) = ResourceId::from_uri(uri).ok().filter(|r| r.is_local()) {
        let canon = std::fs::canonicalize(&res.path).ok()?;
        let canon_uri = local_resource(canon).to_uri();
        return (canon_uri != uri).then_some(canon_uri);
    }
    let path_str = uri.strip_prefix("file://")?;
    let canon = std::fs::canonicalize(path_str).ok()?;
    let canon_uri = local_resource(canon).to_uri();
    (canon_uri != uri).then_some(canon_uri)
}

/// Builds workspace file [`JumpItem`]s synchronously (callable from background worker threads).
pub fn build_workspace_file_items(root: impl AsRef<Path>, max_files: usize) -> Result<Vec<JumpItem>> {
    let raw_root = root.as_ref();
    let canonical_root = std::fs::canonicalize(raw_root).unwrap_or_else(|_| raw_root.to_path_buf());
    let root_path = canonical_root.as_path();
    let rel_files = walk_workspace_files(root_path, max_files)?;
    let items = rel_files
        .into_iter()
        .map(|rel| {
            let full_path = root_path.join(&rel);
            let title = rel.rsplit('/').next().unwrap_or(&rel).to_owned();
            let subtitle = rel.rsplit_once('/').map(|(dir, _)| dir.to_owned());
            JumpItem {
                kind: JumpItemKind::File,
                title,
                subtitle,
                target_uri: local_resource(full_path).to_uri(),
                score: 0,
            }
        })
        .collect();
    Ok(items)
}

/// Builds workspace file [`JumpItem`]s asynchronously on `tokio::task::spawn_blocking`
/// so opening OmniJump never blocks the UI thread on disk walks.
pub async fn build_workspace_file_items_async(
    root: PathBuf,
    max_files: usize,
) -> Result<Vec<JumpItem>> {
    tokio::task::spawn_blocking(move || build_workspace_file_items(root, max_files))
        .await
        .context("build_workspace_file_items_async blocking task failed")?
}

/// In-memory fuzzy-searchable index powering OmniJump (`Cmd+P` / `Alt+Cmd+J` / `Shift+Cmd+P`).
#[derive(Debug, Clone, Default)]
pub struct OmniJumpIndex {
    files: Arc<[JumpItem]>,
    open_extra_files: Vec<JumpItem>,
    /// Canonical `self.files` URIs shadowed by an equivalent symlink-aliased URI in `open_extra_files`
    /// (e.g. macOS `/var/folders/...` vs `/private/var/folders/...`) so neither duplicates the other.
    shadowed_file_uris: HashSet<String>,
    recent_uri_ranks: HashMap<String, usize>,
    workspaces: Vec<JumpItem>,
    worktrees: Vec<JumpItem>,
    hosts: Vec<JumpItem>,
    terminals: Vec<JumpItem>,
    sessions: Vec<JumpItem>,
    commands: Vec<JumpItem>,
    custom: Vec<JumpItem>,
}

impl OmniJumpIndex {
    /// Creates an empty index.
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates an index pre-populated with built-in Aexus Code application commands.
    pub fn with_builtin_commands() -> Self {
        let mut idx = Self::new();
        idx.set_commands(builtin_app_commands());
        idx
    }

    /// Walks `root` (honoring `.gitignore`) and indexes all workspace files.
    pub fn index_workspace(&mut self, root: impl AsRef<Path>) -> Result<usize> {
        let items = build_workspace_file_items(root, DEFAULT_MAX_INDEXED_FILES)?;
        let count = items.len();
        self.set_files_arc(Arc::from(items));
        Ok(count)
    }

    /// Replaces the indexed file items directly (e.g. from an async background index pass).
    pub fn set_files(&mut self, files: Vec<JumpItem>) {
        self.set_files_arc(Arc::from(files));
    }

    /// Zero-copy replacement of indexed file items using a shared `Arc<[JumpItem]>`.
    pub fn set_files_arc(&mut self, files: Arc<[JumpItem]>) {
        self.files = files;
        self.reconcile_open_extra_files();
    }

    fn reconcile_open_extra_files(&mut self) {
        self.shadowed_file_uris.clear();
        if self.open_extra_files.is_empty() || self.files.is_empty() {
            return;
        }
        let indexed_uris: HashSet<&str> = self.files.iter().map(|f| f.target_uri.as_str()).collect();
        let mut kept = Vec::with_capacity(self.open_extra_files.len());
        for item in self.open_extra_files.drain(..) {
            if indexed_uris.contains(item.target_uri.as_str()) {
                continue;
            }
            if let Some(canon_uri) = canonical_file_uri(&item.target_uri)
                && indexed_uris.contains(canon_uri.as_str())
            {
                self.shadowed_file_uris.insert(canon_uri);
            }
            kept.push(item);
        }
        self.open_extra_files = kept;
    }

    /// Registers open / recently visited document URIs (most recent first, index `0` = active tab)
    /// and any open buffers outside the workspace root (such as `Untitled-1`) without creating
    /// duplicate file entries.
    pub fn set_open_and_recent_files(
        &mut self,
        recent_uris_mru: &[String],
        open_tab_items: Vec<JumpItem>,
    ) {
        self.recent_uri_ranks.clear();
        self.shadowed_file_uris.clear();
        for (rank, uri) in recent_uris_mru.iter().enumerate() {
            self.recent_uri_ranks.entry(uri.clone()).or_insert(rank);
            if let Some(canon_uri) = canonical_file_uri(uri) {
                self.recent_uri_ranks.entry(canon_uri).or_insert(rank);
            }
        }

        let indexed_uris: HashSet<&str> = self.files.iter().map(|f| f.target_uri.as_str()).collect();
        let mut seen_extra: HashSet<String> = HashSet::new();
        let mut extras = Vec::new();
        for item in open_tab_items {
            if indexed_uris.contains(item.target_uri.as_str()) {
                continue;
            }
            if let Some(canon_uri) = canonical_file_uri(&item.target_uri)
                && indexed_uris.contains(canon_uri.as_str())
            {
                self.shadowed_file_uris.insert(canon_uri);
            }
            if seen_extra.insert(item.target_uri.clone()) {
                extras.push(item);
            }
        }
        self.open_extra_files = extras;
    }

    /// Returns the MRU rank (`0` = currently active tab) if `target_uri` is an open/recent tab.
    #[inline]
    pub fn recent_rank(&self, target_uri: &str) -> Option<usize> {
        self.recent_uri_ranks.get(target_uri).copied()
    }

    /// Indexes registered workspace folders.
    pub fn set_workspaces(&mut self, workspaces: &[WorkspaceFolder]) {
        self.workspaces = workspaces
            .iter()
            .map(|ws| JumpItem {
                kind: JumpItemKind::Workspace,
                title: ws.name.clone(),
                subtitle: Some(ws.root.path.clone()),
                target_uri: ws.root.to_uri(),
                score: 0,
            })
            .collect();
    }

    /// Indexes secondary Git worktrees so `~` jumps directly to branches/worktrees.
    pub fn set_worktrees(&mut self, worktrees: &[WorktreeInfo]) {
        let mut ws_uris: HashSet<String> = HashSet::with_capacity(self.workspaces.len() * 2);
        for w in &self.workspaces {
            ws_uris.insert(w.target_uri.clone());
            if let Some(ref sub) = w.subtitle
                && let Ok(canon) = std::fs::canonicalize(sub)
            {
                ws_uris.insert(local_resource(&canon).to_uri());
            }
        }
        self.worktrees = worktrees
            .iter()
            .filter_map(|wt| {
                let uri = local_resource(Path::new(&wt.path)).to_uri();
                if ws_uris.contains(uri.as_str()) {
                    return None;
                }
                if let Ok(canon_wt) = std::fs::canonicalize(&wt.path)
                    && ws_uris.contains(local_resource(&canon_wt).to_uri().as_str())
                {
                    return None;
                }
                Some(JumpItem {
                    kind: JumpItemKind::Workspace,
                    title: format_worktree_label(wt),
                    subtitle: Some(wt.path.clone()),
                    target_uri: uri,
                    score: 0,
                })
            })
            .collect();
    }

    /// Indexes SSH / cloud hosts.
    pub fn set_hosts(&mut self, hosts: &[HostSpec]) {
        self.hosts = hosts
            .iter()
            .map(|h| {
                let subtitle = match &h.user {
                    Some(u) => format!("{u}@{}:{} ({})", h.hostname, h.port, h.os),
                    None => format!("{}:{} ({})", h.hostname, h.port, h.os),
                };
                JumpItem {
                    kind: JumpItemKind::Host,
                    title: if h.name.is_empty() {
                        h.alias.clone()
                    } else {
                        h.name.clone()
                    },
                    subtitle: Some(subtitle),
                    target_uri: format!("aexus-host://{}", h.id.as_str()),
                    score: 0,
                }
            })
            .collect();
    }

    /// Indexes active terminal instances.
    pub fn set_terminals(&mut self, terminals: &[TerminalSummary]) {
        self.terminals = terminals
            .iter()
            .map(|t| JumpItem {
                kind: JumpItemKind::Terminal,
                title: t.title.clone(),
                subtitle: Some(format!("{} · {}", t.host.as_str(), t.cwd)),
                target_uri: format!("aexus-terminal://{}", t.id.as_str()),
                score: 0,
            })
            .collect();
    }

    /// Indexes visible AI coding sessions (skipping soft-hidden sessions and honoring custom titles).
    pub fn set_sessions(&mut self, sessions: &[SessionSummary]) {
        self.sessions = sessions
            .iter()
            .filter(|s| !s.hidden)
            .map(|s| {
                let model = s.model.as_deref().unwrap_or("default");
                JumpItem {
                    kind: JumpItemKind::Session,
                    title: s.effective_title().to_owned(),
                    subtitle: Some(format!("{} · {model} · {}", s.engine.display_name(), s.cwd)),
                    target_uri: format!("aexus-session://{}", s.id.as_str()),
                    score: 0,
                }
            })
            .collect();
    }

    /// Replaces the indexed application commands.
    pub fn set_commands(&mut self, commands: Vec<JumpItem>) {
        self.commands = commands;
    }

    /// Appends a custom [`JumpItem`] (e.g. a surface or symbol), deduplicating by `(kind, target_uri)`.
    pub fn add_item(&mut self, item: JumpItem) {
        if self
            .files
            .iter()
            .any(|f| f.kind == item.kind && f.target_uri == item.target_uri)
            || self
                .custom
                .iter()
                .any(|c| c.kind == item.kind && c.target_uri == item.target_uri)
        {
            return;
        }
        self.custom.push(item);
    }

    /// Total number of indexed items across all categories.
    pub fn len(&self) -> usize {
        self.files
            .len()
            .saturating_sub(self.shadowed_file_uris.len())
            + self.open_extra_files.len()
            + self.workspaces.len()
            + self.worktrees.len()
            + self.hosts.len()
            + self.terminals.len()
            + self.sessions.len()
            + self.commands.len()
            + self.custom.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Queries the index with `pattern`, returning up to `limit` best-ranked [`JumpItem`]s.
    pub fn query(&self, pattern: &str, limit: usize) -> Vec<JumpItem> {
        self.query_parsed(&parse_omni_query(pattern), limit)
    }

    pub fn query_parsed(&self, parsed: &ParsedOmniQuery, limit: usize) -> Vec<JumpItem> {
        if limit == 0 {
            return Vec::new();
        }

        if parsed.prefix == OmniPrefix::GoToLine {
            return Vec::new();
        }

        let effective_query = parsed.filter_text.as_str();
        let file_only_from_line =
            parsed.prefix == OmniPrefix::All && parsed.target_line.is_some();

        #[derive(Clone, Copy)]
        struct ScoredRef<'a> {
            score: i64,
            recent_rank: usize,
            kind_prio: i64,
            item: &'a JumpItem,
        }

        let cmp_scored = |a: &ScoredRef<'_>, b: &ScoredRef<'_>| {
            b.score
                .cmp(&a.score)
                .then_with(|| a.recent_rank.cmp(&b.recent_rank))
                .then_with(|| b.kind_prio.cmp(&a.kind_prio))
                .then_with(|| a.item.title.len().cmp(&b.item.title.len()))
                .then_with(|| a.item.title.cmp(&b.item.title))
        };

        let mut scored: Vec<ScoredRef<'_>> = Vec::new();
        if effective_query.is_empty() {
            for item in self.iter_items(parsed.prefix, file_only_from_line) {
                let recent_rank = self.recent_rank_or_max(&item.target_uri);
                let recency_bonus = recency_bonus_from_rank(recent_rank, true);
                let score = kind_empty_priority(item.kind, parsed.prefix) + recency_bonus;
                scored.push(ScoredRef {
                    score,
                    recent_rank,
                    kind_prio: kind_base_priority(item.kind),
                    item,
                });
            }
        } else {
            let prepared = PreparedQuery::new(effective_query);
            let mut scratch = FuzzyScratch::default();
            for item in self.iter_items(parsed.prefix, file_only_from_line) {
                if let Some(score) = score_jump_item_prepared(&prepared, item, &mut scratch) {
                    let recent_rank = self.recent_rank_or_max(&item.target_uri);
                    let recency_bonus = recency_bonus_from_rank(recent_rank, false);
                    scored.push(ScoredRef {
                        score: score + recency_bonus,
                        recent_rank,
                        kind_prio: kind_base_priority(item.kind),
                        item,
                    });
                }
            }
        }

        if scored.len() > limit {
            scored.select_nth_unstable_by(limit, cmp_scored);
            scored.truncate(limit);
        }
        scored.sort_by(cmp_scored);

        scored
            .into_iter()
            .map(|entry| {
                let mut cloned = entry.item.clone();
                cloned.score = entry.score;
                cloned
            })
            .collect()
    }

    #[inline]
    fn recent_rank_or_max(&self, target_uri: &str) -> usize {
        if self.recent_uri_ranks.is_empty() {
            usize::MAX
        } else {
            self.recent_uri_ranks
                .get(target_uri)
                .copied()
                .unwrap_or(usize::MAX)
        }
    }

    fn iter_items(
        &self,
        prefix: OmniPrefix,
        file_only_from_line: bool,
    ) -> impl Iterator<Item = &JumpItem> {
        let effective_prefix = if file_only_from_line {
            OmniPrefix::Files
        } else {
            prefix
        };

        let inc_commands =
            matches!(effective_prefix, OmniPrefix::Commands) && !file_only_from_line;
        let inc_workspaces = matches!(effective_prefix, OmniPrefix::All | OmniPrefix::Workspaces);
        let inc_hosts = matches!(effective_prefix, OmniPrefix::All | OmniPrefix::Hosts);
        let inc_sessions = matches!(effective_prefix, OmniPrefix::All | OmniPrefix::Sessions);
        let inc_terminals = matches!(effective_prefix, OmniPrefix::All | OmniPrefix::Terminals);
        let inc_files = matches!(effective_prefix, OmniPrefix::All | OmniPrefix::Files);
        let inc_custom = matches!(
            effective_prefix,
            OmniPrefix::All | OmniPrefix::Surfaces | OmniPrefix::Sessions | OmniPrefix::Files
        );

        self.open_extra_files
            .iter()
            .filter(move |_| inc_files)
            .chain(self.files.iter().filter(move |item| {
                inc_files
                    && (self.shadowed_file_uris.is_empty()
                        || !self.shadowed_file_uris.contains(item.target_uri.as_str()))
            }))
            .chain(self.sessions.iter().filter(move |_| inc_sessions))
            .chain(self.hosts.iter().filter(move |_| inc_hosts))
            .chain(self.workspaces.iter().filter(move |_| inc_workspaces))
            .chain(self.worktrees.iter().filter(move |_| inc_workspaces))
            .chain(self.terminals.iter().filter(move |_| inc_terminals))
            .chain(self.commands.iter().filter(move |_| inc_commands))
            .chain(self.custom.iter().filter(move |item| {
                inc_custom
                    && match effective_prefix {
                        OmniPrefix::Surfaces => {
                            matches!(item.kind, JumpItemKind::Surface | JumpItemKind::Symbol)
                        }
                        OmniPrefix::Sessions => {
                            matches!(item.kind, JumpItemKind::Session | JumpItemKind::Symbol)
                        }
                        OmniPrefix::Files => item.kind == JumpItemKind::File,
                        _ => true,
                    }
            }))
    }
}

struct PreparedQuery<'a> {
    full: PreparedNeedle<'a>,
    tokens: Vec<PreparedNeedle<'a>>,
}

impl<'a> PreparedQuery<'a> {
    fn new(query: &'a str) -> Self {
        let full = PreparedNeedle::new(query);
        let tokens = if query.contains(' ') {
            let parts: Vec<&str> = query.split_whitespace().filter(|t| !t.is_empty()).collect();
            if parts.len() > 1 {
                parts.into_iter().map(PreparedNeedle::new).collect()
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };
        Self { full, tokens }
    }
}

fn score_jump_item_prepared(
    prepared: &PreparedQuery<'_>,
    item: &JumpItem,
    scratch: &mut FuzzyScratch,
) -> Option<i64> {
    let direct_score = score_single_needle_prepared(&prepared.full, item, scratch);
    if prepared.tokens.is_empty() {
        return direct_score;
    }

    let mut token_sum = 0i64;
    for tok in &prepared.tokens {
        let s = score_single_needle_prepared(tok, item, scratch)?;
        token_sum += s;
    }
    let multi_score = token_sum / (prepared.tokens.len() as i64) + 18;
    Some(match direct_score {
        Some(ds) => ds.max(multi_score),
        None => multi_score,
    })
}

fn score_single_needle_prepared(
    needle: &PreparedNeedle<'_>,
    item: &JumpItem,
    scratch: &mut FuzzyScratch,
) -> Option<i64> {
    let title = item.title.as_str();
    let Some(sub) = item.subtitle.as_deref() else {
        return fuzzy_score_prepared(needle, title, scratch)
            .map(|s| s + 120 + kind_base_priority(item.kind));
    };

    let is_file = item.kind == JumpItemKind::File;
    let (first, sep, second) = if is_file {
        (sub, b'/', title)
    } else {
        (title, b' ', sub)
    };

    if needle.is_ascii
        && first.is_ascii()
        && second.is_ascii()
        && !is_ascii_subsequence_pair(&needle.lower_bytes, first.as_bytes(), sep, second.as_bytes())
    {
        return None;
    }

    let title_score = fuzzy_score_prepared(needle, title, scratch).map(|s| s + 120);

    scratch.combined_buf.clear();
    scratch
        .combined_buf
        .reserve(first.len() + 1 + second.len());
    scratch.combined_buf.push_str(first);
    scratch.combined_buf.push(sep as char);
    scratch.combined_buf.push_str(second);
    let combined = std::mem::take(&mut scratch.combined_buf);
    let full_path_score = fuzzy_score_prepared(needle, &combined, scratch);
    scratch.combined_buf = combined;

    let subtitle_score = fuzzy_score_prepared(needle, sub, scratch).map(|s| s - 25);

    [title_score, full_path_score, subtitle_score]
        .into_iter()
        .flatten()
        .max()
        .map(|s| s + kind_base_priority(item.kind))
}

#[inline]
fn recency_bonus_from_rank(rank: usize, empty_query: bool) -> i64 {
    if rank == usize::MAX {
        return 0;
    }
    if empty_query {
        1_000 - (rank as i64 * 10).min(800)
    } else {
        (55 - (rank as i64 * 6)).max(12)
    }
}

const fn kind_empty_priority(kind: JumpItemKind, prefix: OmniPrefix) -> i64 {
    match prefix {
        OmniPrefix::Commands => 100,
        _ => match kind {
            JumpItemKind::File => 30,
            JumpItemKind::Session => 26,
            JumpItemKind::Host => 24,
            JumpItemKind::Workspace => 22,
            JumpItemKind::Terminal => 20,
            JumpItemKind::Command => 10,
            JumpItemKind::Surface => 8,
            JumpItemKind::Symbol => 6,
        },
    }
}

const fn kind_base_priority(kind: JumpItemKind) -> i64 {
    match kind {
        JumpItemKind::File => 14,
        JumpItemKind::Workspace => 10,
        JumpItemKind::Host => 9,
        JumpItemKind::Session => 8,
        JumpItemKind::Terminal => 7,
        JumpItemKind::Surface => 6,
        JumpItemKind::Command => 5,
        JumpItemKind::Symbol => 4,
    }
}
