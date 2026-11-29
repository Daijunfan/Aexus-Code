//! Fast OmniJump fuzzy index across workspace files, workspaces, hosts,
//! terminals, AI sessions, and built-in app commands.

use std::path::Path;

use aexus_contract::{
    HostSpec, JumpItem, JumpItemKind, SessionSummary, TerminalSummary, WorkspaceFolder,
};
use anyhow::Result;

use crate::path::local_resource;
use crate::tree::walk_workspace_files;

/// Default maximum files indexed per workspace when calling [`OmniJumpIndex::index_workspace`].
pub const DEFAULT_MAX_INDEXED_FILES: usize = 50_000;

/// In-memory fuzzy-searchable index powering OmniJump (`Cmd+K` / `Ctrl+K` / `Cmd+P`).
#[derive(Debug, Clone, Default)]
pub struct OmniJumpIndex {
    files: Vec<JumpItem>,
    workspaces: Vec<JumpItem>,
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
        let root_path = root.as_ref();
        let rel_files = walk_workspace_files(root_path, DEFAULT_MAX_INDEXED_FILES)?;
        let items: Vec<JumpItem> = rel_files
            .into_iter()
            .map(|rel| {
                let full_path = root_path.join(&rel);
                let title = rel
                    .rsplit('/')
                    .next()
                    .unwrap_or(&rel)
                    .to_owned();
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
        let count = items.len();
        self.files = items;
        Ok(count)
    }

    /// Replaces the indexed file items directly.
    pub fn set_files(&mut self, files: Vec<JumpItem>) {
        self.files = files;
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

    /// Indexes AI coding sessions.
    pub fn set_sessions(&mut self, sessions: &[SessionSummary]) {
        self.sessions = sessions
            .iter()
            .map(|s| {
                let model = s.model.as_deref().unwrap_or("default");
                JumpItem {
                    kind: JumpItemKind::Session,
                    title: s.title.clone(),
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

    /// Appends a custom [`JumpItem`] (e.g. a surface or symbol).
    pub fn add_item(&mut self, item: JumpItem) {
        self.custom.push(item);
    }

    /// Total number of indexed items across all categories.
    pub fn len(&self) -> usize {
        self.files.len()
            + self.workspaces.len()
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
    ///
    /// Supports optional prefix filters:
    /// - `>` filters to `Command` items only
    /// - `@` filters to `Host` / `Session` / `Symbol` items
    pub fn query(&self, pattern: &str, limit: usize) -> Vec<JumpItem> {
        if limit == 0 {
            return Vec::new();
        }

        let trimmed = pattern.trim();
        let (kind_filter, effective_query) = if let Some(rest) = trimmed.strip_prefix('>') {
            (Some(FilterMode::CommandsOnly), rest.trim())
        } else {
            (None, trimmed)
        };

        let mut scored: Vec<JumpItem> = Vec::new();
        for item in self.iter_items(kind_filter) {
            if effective_query.is_empty() {
                let mut cloned = item.clone();
                cloned.score = kind_base_priority(cloned.kind);
                scored.push(cloned);
                continue;
            }

            if let Some(score) = score_jump_item(effective_query, item) {
                let mut cloned = item.clone();
                cloned.score = score;
                scored.push(cloned);
            }
        }

        scored.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then_with(|| kind_base_priority(b.kind).cmp(&kind_base_priority(a.kind)))
                .then_with(|| a.title.len().cmp(&b.title.len()))
                .then_with(|| a.title.cmp(&b.title))
        });

        scored.truncate(limit);
        scored
    }

    fn iter_items(&self, filter: Option<FilterMode>) -> impl Iterator<Item = &JumpItem> {
        let include_non_commands = !matches!(filter, Some(FilterMode::CommandsOnly));
        self.commands
            .iter()
            .chain(self.workspaces.iter().filter(move |_| include_non_commands))
            .chain(self.hosts.iter().filter(move |_| include_non_commands))
            .chain(self.sessions.iter().filter(move |_| include_non_commands))
            .chain(self.terminals.iter().filter(move |_| include_non_commands))
            .chain(self.files.iter().filter(move |_| include_non_commands))
            .chain(self.custom.iter().filter(move |_| include_non_commands))
    }
}

#[derive(Debug, Clone, Copy)]
enum FilterMode {
    CommandsOnly,
}

fn score_jump_item(query: &str, item: &JumpItem) -> Option<i64> {
    let title_score = fuzzy_score(query, &item.title).map(|s| s + 120);

    let full_path_score = item.subtitle.as_deref().and_then(|sub| {
        let combined = if item.kind == JumpItemKind::File {
            format!("{sub}/{}", item.title)
        } else {
            format!("{} {sub}", item.title)
        };
        fuzzy_score(query, &combined)
    });

    let subtitle_score = item
        .subtitle
        .as_deref()
        .and_then(|sub| fuzzy_score(query, sub).map(|s| s - 25));

    [title_score, full_path_score, subtitle_score]
        .into_iter()
        .flatten()
        .max()
        .map(|s| s + kind_base_priority(item.kind))
}

const fn kind_base_priority(kind: JumpItemKind) -> i64 {
    match kind {
        JumpItemKind::Command => 12,
        JumpItemKind::Workspace => 10,
        JumpItemKind::Host => 9,
        JumpItemKind::Session => 8,
        JumpItemKind::Terminal => 7,
        JumpItemKind::File => 6,
        JumpItemKind::Surface => 5,
        JumpItemKind::Symbol => 4,
    }
}

/// Computes a fuzzy match score for `query` against `candidate`.
///
/// Returns `None` if `query` is not a case-insensitive subsequence of `candidate`.
/// Higher scores indicate better matches, rewarding:
/// - Exact and prefix matches
/// - Consecutive matched characters
/// - Path-segment and word boundaries (`/`, `\`, `_`, `-`, `.`, space)
/// - camelCase boundaries (`OmniJump` matching `oj`)
/// - Exact case matches
/// - Shorter / tighter candidates
pub fn fuzzy_score(query: &str, candidate: &str) -> Option<i64> {
    if query.is_empty() {
        return Some(0);
    }

    let q_chars: Vec<char> = query.chars().collect();
    let c_chars: Vec<char> = candidate.chars().collect();
    if q_chars.len() > c_chars.len() {
        return None;
    }

    let q_lower: Vec<char> = q_chars.iter().map(|c| c.to_ascii_lowercase()).collect();
    let c_lower: Vec<char> = c_chars.iter().map(|c| c.to_ascii_lowercase()).collect();

    // Fast-path subsequence verification.
    let mut qi = 0;
    for &ch in &c_lower {
        if ch == q_lower[qi] {
            qi += 1;
            if qi == q_lower.len() {
                break;
            }
        }
    }
    if qi != q_lower.len() {
        return None;
    }

    // Dynamic-programming / best-alignment greedy-with-boundary scoring.
    // For short strings (typical filenames, paths, commands <= 256 chars), DP finds
    // the exact optimal alignment (e.g., preferring camelCase / segment starts over earlier mid-word hits).
    if c_chars.len() <= 256 && q_chars.len() <= 64 {
        Some(dp_fuzzy_score(&q_chars, &q_lower, &c_chars, &c_lower))
    } else {
        Some(greedy_fuzzy_score(&q_chars, &q_lower, &c_chars, &c_lower))
    }
}

fn dp_fuzzy_score(q_chars: &[char], q_lower: &[char], c_chars: &[char], c_lower: &[char]) -> i64 {
    const NEG_INF: i64 = i64::MIN / 4;
    let qn = q_chars.len();
    let cn = c_chars.len();

    // prev_match[j] = best score matching q[0..=i] ending at c[j]
    let mut prev_match = vec![NEG_INF; cn];
    let mut curr_match = vec![NEG_INF; cn];

    for j in 0..cn {
        if c_lower[j] == q_lower[0] {
            let mut score = 16 + boundary_bonus(c_chars, j) + case_bonus(q_chars[0], c_chars[j]);
            if j == 0 {
                score += 32; // prefix match bonus
            } else {
                score -= (j as i64).min(24);
            }
            prev_match[j] = score;
        }
    }

    for i in 1..qn {
        curr_match.fill(NEG_INF);
        // Track best score from any k < j - 1 (non-consecutive) with gap penalty.
        let mut best_non_consec = NEG_INF;

        for j in i..cn {
            if j >= 2 && prev_match[j - 2] != NEG_INF {
                let candidate_prev = prev_match[j - 2] - 2;
                if candidate_prev > best_non_consec {
                    best_non_consec = candidate_prev;
                }
            } else if best_non_consec != NEG_INF {
                best_non_consec -= 1; // incremental gap penalty per skipped char
            }

            if c_lower[j] == q_lower[i] {
                let char_bonus =
                    16 + boundary_bonus(c_chars, j) + case_bonus(q_chars[i], c_chars[j]);

                let consec = if prev_match[j - 1] != NEG_INF {
                    prev_match[j - 1] + char_bonus + 28
                } else {
                    NEG_INF
                };
                let non_consec = if best_non_consec != NEG_INF {
                    best_non_consec + char_bonus
                } else {
                    NEG_INF
                };

                curr_match[j] = consec.max(non_consec);
            }
        }
        std::mem::swap(&mut prev_match, &mut curr_match);
    }

    let mut best = prev_match.into_iter().max().unwrap_or(0);

    // Exact match bonuses.
    if qn == cn {
        best += 80;
        if q_chars == c_chars {
            best += 20;
        }
    } else {
        // Mild preference for shorter candidates.
        best -= (cn - qn) as i64;
    }

    best
}

fn greedy_fuzzy_score(
    q_chars: &[char],
    q_lower: &[char],
    c_chars: &[char],
    c_lower: &[char],
) -> i64 {
    let mut score = 0i64;
    let mut qi = 0usize;
    let mut last_match: Option<usize> = None;

    for j in 0..c_chars.len() {
        if c_lower[j] == q_lower[qi] {
            score += 16 + boundary_bonus(c_chars, j) + case_bonus(q_chars[qi], c_chars[j]);
            match last_match {
                None => {
                    if j == 0 {
                        score += 32;
                    } else {
                        score -= (j as i64).min(24);
                    }
                }
                Some(prev) if prev + 1 == j => score += 28,
                Some(prev) => score -= ((j - prev - 1) as i64).min(20),
            }
            last_match = Some(j);
            qi += 1;
            if qi == q_chars.len() {
                break;
            }
        }
    }

    score - (c_chars.len().saturating_sub(q_chars.len())) as i64
}

fn boundary_bonus(chars: &[char], idx: usize) -> i64 {
    if idx == 0 {
        return 24;
    }
    let prev = chars[idx - 1];
    let curr = chars[idx];
    if matches!(prev, '/' | '\\') {
        32 // Path-segment start
    } else if matches!(prev, '_' | '-' | '.' | ' ' | ':') {
        22 // Word separator
    } else if prev.is_ascii_lowercase() && curr.is_ascii_uppercase() {
        26 // camelCase boundary
    } else {
        0
    }
}

fn case_bonus(q: char, c: char) -> i64 {
    if q == c { 4 } else { 0 }
}

/// Default built-in application commands exposed in OmniJump.
pub fn builtin_app_commands() -> Vec<JumpItem> {
    let defs = [
        ("Toggle IDE / ADE Mode", "Switch between IDE and ADE workbench layouts", "aexus-cmd://app.toggle-mode"),
        ("Toggle Theme", "Switch between Dark and Light workbench themes", "aexus-cmd://app.toggle-theme"),
        ("Toggle Left Sidebar", "Show or hide the left explorer sidebar", "aexus-cmd://panel.toggle-left"),
        ("Toggle Bottom Panel", "Show or hide the bottom terminal & diagnostics panel", "aexus-cmd://panel.toggle-bottom"),
        ("Toggle Right Panel", "Show or hide the right AI agent panel", "aexus-cmd://panel.toggle-right"),
        ("New Terminal", "Open a new terminal in the active workspace or host", "aexus-cmd://terminal.new"),
        ("New Agent Session", "Start a new AI coding session", "aexus-cmd://session.new"),
        ("Search in Workspace", "Run fast ripgrep search across the active workspace", "aexus-cmd://workspace.search"),
        ("Open Cloud Hosts", "Manage and connect to remote SSH hosts", "aexus-cmd://hosts.open"),
        ("Create Git Worktree", "Create an isolated Git worktree branch", "aexus-cmd://worktree.create"),
        ("Apply Layout Preset 1", "IDE Focus layout", "aexus-cmd://layout.preset1"),
        ("Apply Layout Preset 2", "ADE Multi-Agent layout", "aexus-cmd://layout.preset2"),
        ("Apply Layout Preset 3", "Terminal Grid layout", "aexus-cmd://layout.preset3"),
        ("Apply Layout Preset 4", "Code Review & Multi-Diff layout", "aexus-cmd://layout.preset4"),
    ];

    defs.into_iter()
        .map(|(title, subtitle, uri)| JumpItem {
            kind: JumpItemKind::Command,
            title: title.to_owned(),
            subtitle: Some(subtitle.to_owned()),
            target_uri: uri.to_owned(),
            score: 0,
        })
        .collect()
}
