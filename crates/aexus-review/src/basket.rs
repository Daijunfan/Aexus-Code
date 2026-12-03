//! Review Basket: reviewed-hunk tracking, file-level `Viewed` state, anchored review notes,
//! and Markdown/JSON export with `file:line` + fenced code snippets for AI sessions.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::sync::Arc;

use aexus_contract::{DiffHunkSummary, DiffScope, HunkId, ResourceId, ReviewNote, ReviewNoteId};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::diff::{DiffLineKind, FileDiff};

pub type ReviewedChangeCallback = Arc<dyn Fn(&HunkId, bool) + Send + Sync>;

/// Serializable snapshot of `ReviewBasket` state for persistence across restarts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewBasketSnapshot {
    pub reviewed_hunks: Vec<HunkId>,
    pub notes: Vec<ReviewNote>,
}

/// Structured JSON export payload suitable for dropping directly into an AI session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewBundleExport {
    pub exported_at: DateTime<Utc>,
    pub reviewed_hunks: Vec<HunkId>,
    pub notes: Vec<ReviewNote>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hunk_summaries: Vec<DiffHunkSummary>,
}

/// Tracks reviewed diff hunks, file-level `Viewed` status, and anchored `ReviewNote`s across files.
#[derive(Default)]
pub struct ReviewBasket {
    reviewed_hunks: BTreeSet<HunkId>,
    notes: Vec<ReviewNote>,
    on_reviewed_change: Option<ReviewedChangeCallback>,
    pending_diff_target: Option<(ResourceId, DiffScope)>,
}

impl std::fmt::Debug for ReviewBasket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReviewBasket")
            .field("reviewed_hunks", &self.reviewed_hunks)
            .field("notes", &self.notes)
            .field("has_callback", &self.on_reviewed_change.is_some())
            .field("pending_diff_target", &self.pending_diff_target)
            .finish()
    }
}

impl ReviewBasket {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_reviewed_callback(
        callback: impl Fn(&HunkId, bool) + Send + Sync + 'static,
    ) -> Self {
        Self {
            reviewed_hunks: BTreeSet::new(),
            notes: Vec::new(),
            on_reviewed_change: Some(Arc::new(callback)),
            pending_diff_target: None,
        }
    }

    /// Queues an explicit `(ResourceId, DiffScope)` jump target from SCM / Git Inspector views
    /// so `MultibufferView` switches to the exact scope, uncollapses the file, and scrolls to its header
    /// (including Deleted, Binary, 0-line Added/Renamed, and single-file repositories).
    pub fn set_pending_diff_target(&mut self, target: Option<(ResourceId, DiffScope)>) {
        self.pending_diff_target = target;
    }

    /// Consumes any queued `(ResourceId, DiffScope)` jump target.
    pub fn take_pending_diff_target(&mut self) -> Option<(ResourceId, DiffScope)> {
        self.pending_diff_target.take()
    }

    pub fn set_reviewed_callback(
        &mut self,
        callback: impl Fn(&HunkId, bool) + Send + Sync + 'static,
    ) {
        self.on_reviewed_change = Some(Arc::new(callback));
    }

    /// Synthetic hunk ID used when marking a 0-hunk file (binary / pure rename) as Viewed.
    pub fn synthetic_file_hunk_id(resource: &ResourceId) -> HunkId {
        HunkId::new(format!("file-viewed:{}", resource.to_uri()))
    }

    /// Returns `true` when every hunk in `file_diff` (or its synthetic file token if 0 hunks)
    /// has been marked reviewed/viewed.
    pub fn is_file_reviewed(&self, file_diff: &FileDiff) -> bool {
        if file_diff.hunks.is_empty() {
            let syn = Self::synthetic_file_hunk_id(&file_diff.resource);
            self.is_reviewed(&syn)
        } else {
            file_diff
                .hunks
                .iter()
                .all(|h| self.is_reviewed(&h.hunk_id))
        }
    }

    /// Marks or unmarks all hunks in `file_diff` as reviewed/viewed, returning the list of
    /// `(HunkId, reviewed)` transitions that changed so callers can persist them.
    pub fn set_file_reviewed(
        &mut self,
        file_diff: &FileDiff,
        reviewed: bool,
    ) -> Vec<(HunkId, bool)> {
        let mut transitions = Vec::new();
        if file_diff.hunks.is_empty() {
            let syn = Self::synthetic_file_hunk_id(&file_diff.resource);
            let changed = if reviewed {
                self.mark_reviewed(syn.clone())
            } else {
                self.unmark_reviewed(&syn)
            };
            if changed {
                transitions.push((syn, reviewed));
            }
            return transitions;
        }
        for hunk in &file_diff.hunks {
            let changed = if reviewed {
                self.mark_reviewed(hunk.hunk_id.clone())
            } else {
                self.unmark_reviewed(&hunk.hunk_id)
            };
            if changed {
                transitions.push((hunk.hunk_id.clone(), reviewed));
            }
        }
        transitions
    }

    /// Toggles file-level `Viewed` state for `file_diff`, returning `(new_viewed, transitions)`.
    pub fn toggle_file_reviewed(&mut self, file_diff: &FileDiff) -> (bool, Vec<(HunkId, bool)>) {
        let next = !self.is_file_reviewed(file_diff);
        let transitions = self.set_file_reviewed(file_diff, next);
        (next, transitions)
    }

    /// Mark a hunk as reviewed. Returns `true` if it was newly marked.
    pub fn mark_reviewed(&mut self, hunk_id: HunkId) -> bool {
        let changed = self.reviewed_hunks.insert(hunk_id.clone());
        if changed && let Some(cb) = &self.on_reviewed_change {
            cb(&hunk_id, true);
        }
        changed
    }

    /// Mark a hunk as unreviewed. Returns `true` if it had been marked reviewed.
    pub fn unmark_reviewed(&mut self, hunk_id: &HunkId) -> bool {
        let changed = self.reviewed_hunks.remove(hunk_id);
        if changed && let Some(cb) = &self.on_reviewed_change {
            cb(hunk_id, false);
        }
        changed
    }

    /// Toggle reviewed state for a hunk and return the new `reviewed` value.
    pub fn toggle_reviewed(&mut self, hunk_id: HunkId) -> bool {
        if self.reviewed_hunks.contains(&hunk_id) {
            self.unmark_reviewed(&hunk_id);
            false
        } else {
            self.mark_reviewed(hunk_id);
            true
        }
    }

    pub fn is_reviewed(&self, hunk_id: &HunkId) -> bool {
        self.reviewed_hunks.contains(hunk_id)
    }

    pub fn reviewed_hunks(&self) -> Vec<HunkId> {
        self.reviewed_hunks.iter().cloned().collect()
    }

    pub fn reviewed_count(&self) -> usize {
        self.reviewed_hunks.len()
    }

    /// Returns `(note_count, distinct_file_count)` matching legacy `AdeDiffReviewBasketService::getSummary`.
    pub fn summary_counts(&self) -> (usize, usize) {
        let files: BTreeSet<(&str, &str)> = self
            .notes
            .iter()
            .map(|n| (n.resource.host.as_str(), n.resource.path.as_str()))
            .collect();
        (self.notes.len(), files.len())
    }

    /// Add a new review note anchored to `(resource, hunk_id, line)`.
    pub fn add_note(
        &mut self,
        resource: ResourceId,
        hunk_id: Option<HunkId>,
        line: usize,
        body: impl Into<String>,
    ) -> ReviewNote {
        let note = ReviewNote {
            id: ReviewNoteId::generate(),
            resource,
            hunk_id,
            line,
            body: body.into(),
            created_at: Utc::now(),
        };
        self.notes.push(note.clone());
        note
    }

    /// Insert a pre-constructed `ReviewNote` (e.g. from persistence or tests).
    pub fn insert_note(&mut self, note: ReviewNote) {
        self.notes.push(note);
    }

    /// Remove a review note by its `ReviewNoteId`.
    pub fn remove_note(&mut self, id: &ReviewNoteId) -> Option<ReviewNote> {
        let pos = self.notes.iter().position(|n| &n.id == id)?;
        Some(self.notes.remove(pos))
    }

    pub fn list_notes(&self) -> &[ReviewNote] {
        &self.notes
    }

    pub fn notes_for_resource(&self, resource: &ResourceId) -> Vec<&ReviewNote> {
        self.notes
            .iter()
            .filter(|n| &n.resource == resource)
            .collect()
    }

    pub fn notes_for_hunk(&self, hunk_id: &HunkId) -> Vec<&ReviewNote> {
        self.notes
            .iter()
            .filter(|n| n.hunk_id.as_ref() == Some(hunk_id))
            .collect()
    }

    pub fn clear_notes(&mut self) {
        self.notes.clear();
    }

    pub fn to_snapshot(&self) -> ReviewBasketSnapshot {
        ReviewBasketSnapshot {
            reviewed_hunks: self.reviewed_hunks(),
            notes: self.notes.clone(),
        }
    }

    pub fn from_snapshot(snapshot: ReviewBasketSnapshot) -> Self {
        Self {
            reviewed_hunks: snapshot.reviewed_hunks.into_iter().collect(),
            notes: snapshot.notes,
            on_reviewed_change: None,
            pending_diff_target: None,
        }
    }

    /// Export the review basket as structured Markdown ready to paste/drop into an AI session.
    pub fn export_markdown(&self, diffs: Option<&[FileDiff]>) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "# Code Review Basket");
        let _ = writeln!(out);

        if let Some(diffs) = diffs {
            let total_hunks: usize = diffs.iter().map(|d| d.hunks.len()).sum();
            let reviewed_in_diffs: usize = diffs
                .iter()
                .flat_map(|d| d.hunks.iter())
                .filter(|h| self.is_reviewed(&h.hunk_id))
                .count();
            let _ = writeln!(
                out,
                "- Files in diff: {} | Hunks reviewed: {}/{} | Notes: {}",
                diffs.len(),
                reviewed_in_diffs,
                total_hunks,
                self.notes.len()
            );
        } else {
            let _ = writeln!(
                out,
                "- Reviewed hunks: {} | Notes: {}",
                self.reviewed_hunks.len(),
                self.notes.len()
            );
        }
        let _ = writeln!(out);

        if self.notes.is_empty() {
            let _ = writeln!(out, "_No review notes recorded._");
        } else {
            // Group notes deterministically by canonical resource URI so local and remote files
            // with identical POSIX paths never collide.
            let mut by_resource: BTreeMap<String, Vec<&ReviewNote>> = BTreeMap::new();
            for note in &self.notes {
                by_resource
                    .entry(note.resource.to_uri())
                    .or_default()
                    .push(note);
            }

            let _ = writeln!(out, "## Review Notes");
            let _ = writeln!(out);
            for (_uri, mut group) in by_resource {
                group.sort_by_key(|n| (n.line, n.created_at));
                let res = &group[0].resource;
                let display_label = if res.is_local() {
                    res.path.clone()
                } else {
                    res.to_uri()
                };
                let _ = writeln!(out, "### `{display_label}`");
                let fence_lang = infer_code_fence_language(&res.path);
                for note in group {
                    let hunk_tag = note
                        .hunk_id
                        .as_ref()
                        .map(|h| format!(" (hunk `{h}`)"))
                        .unwrap_or_default();
                    let _ = writeln!(out, "- **Line {}**{}: {}", note.line, hunk_tag, note.body);
                    if let Some(diffs_slice) = diffs
                        && let Some(snippet) = extract_note_snippet(diffs_slice, note)
                    {
                        let fence = markdown_code_fence(&snippet);
                        let _ = writeln!(out, "  {fence}{fence_lang}");
                        for s_line in snippet.lines() {
                            let _ = writeln!(out, "  {s_line}");
                        }
                        let _ = writeln!(out, "  {fence}");
                    }
                }
                let _ = writeln!(out);
            }
        }

        if let Some(diffs) = diffs {
            let _ = writeln!(out, "## Hunk Review Status");
            let _ = writeln!(out);
            for diff in diffs {
                let _ = writeln!(
                    out,
                    "- `{}` (+{} / -{})",
                    diff.resource.path, diff.additions, diff.deletions
                );
                for hunk in &diff.hunks {
                    let mark = if self.is_reviewed(&hunk.hunk_id) {
                        "x"
                    } else {
                        " "
                    };
                    let _ = writeln!(out, "  - [{mark}] `{}` {}", hunk.hunk_id, hunk.header);
                }
            }
        } else if !self.reviewed_hunks.is_empty() {
            let _ = writeln!(out, "## Reviewed Hunks");
            let _ = writeln!(out);
            for hunk_id in &self.reviewed_hunks {
                let _ = writeln!(out, "- [x] `{hunk_id}`");
            }
        }

        out
    }

    /// Export the review basket as a pretty-printed JSON bundle.
    pub fn export_json(&self, diffs: Option<&[FileDiff]>) -> serde_json::Result<String> {
        let hunk_summaries = diffs
            .map(|list| {
                list.iter()
                    .flat_map(|d| d.to_hunk_summaries(|id| self.is_reviewed(id)))
                    .collect()
            })
            .unwrap_or_default();

        let payload = ReviewBundleExport {
            exported_at: Utc::now(),
            reviewed_hunks: self.reviewed_hunks(),
            notes: self.notes.clone(),
            hunk_summaries,
        };
        serde_json::to_string_pretty(&payload)
    }
}

/// Infers Markdown code-fence language identifier from a file path (1:1 with legacy `EXT_TO_LANG`).
pub fn infer_code_fence_language(path: &str) -> &'static str {
    let ext = match std::path::Path::new(path).extension().and_then(|e| e.to_str()) {
        Some(e) => e,
        None => return "diff",
    };
    if ext.eq_ignore_ascii_case("rs") {
        "rust"
    } else if ext.eq_ignore_ascii_case("tsx") {
        "tsx"
    } else if ext.eq_ignore_ascii_case("ts") || ext.eq_ignore_ascii_case("mts") {
        "ts"
    } else if ext.eq_ignore_ascii_case("jsx") {
        "jsx"
    } else if ext.eq_ignore_ascii_case("js")
        || ext.eq_ignore_ascii_case("mjs")
        || ext.eq_ignore_ascii_case("cjs")
    {
        "js"
    } else if ext.eq_ignore_ascii_case("py") {
        "python"
    } else if ext.eq_ignore_ascii_case("go") {
        "go"
    } else if ext.eq_ignore_ascii_case("java") {
        "java"
    } else if ext.eq_ignore_ascii_case("cpp")
        || ext.eq_ignore_ascii_case("cc")
        || ext.eq_ignore_ascii_case("hpp")
    {
        "cpp"
    } else if ext.eq_ignore_ascii_case("c") || ext.eq_ignore_ascii_case("h") {
        "c"
    } else if ext.eq_ignore_ascii_case("swift") {
        "swift"
    } else if ext.eq_ignore_ascii_case("json") {
        "json"
    } else if ext.eq_ignore_ascii_case("toml") {
        "toml"
    } else if ext.eq_ignore_ascii_case("yaml") || ext.eq_ignore_ascii_case("yml") {
        "yaml"
    } else if ext.eq_ignore_ascii_case("css") {
        "css"
    } else if ext.eq_ignore_ascii_case("html") {
        "html"
    } else if ext.eq_ignore_ascii_case("sh") || ext.eq_ignore_ascii_case("zsh") {
        "bash"
    } else if ext.eq_ignore_ascii_case("sql") {
        "sql"
    } else if ext.eq_ignore_ascii_case("md") {
        "markdown"
    } else {
        "diff"
    }
}

fn extract_note_snippet(diffs: &[FileDiff], note: &ReviewNote) -> Option<String> {
    let fd = diffs.iter().find(|d| d.resource == note.resource)?;
    let hunk = if let Some(ref hid) = note.hunk_id {
        fd.hunks.iter().find(|h| &h.hunk_id == hid)
    } else {
        fd.hunks.iter().find(|h| {
            h.lines
                .iter()
                .any(|l| l.new_line == Some(note.line) || l.old_line == Some(note.line))
        })
    }?;

    let center_idx = hunk
        .lines
        .iter()
        .position(|l| l.new_line == Some(note.line))
        .or_else(|| {
            hunk.lines
                .iter()
                .position(|l| l.old_line == Some(note.line))
        })
        .unwrap_or(0);
    let lo = center_idx.saturating_sub(1);
    let hi = (center_idx + 2).min(hunk.lines.len());
    let mut buf = String::new();
    for dl in &hunk.lines[lo..hi] {
        let pfx = match dl.kind {
            DiffLineKind::Added => '+',
            DiffLineKind::Removed => '-',
            DiffLineKind::Context => ' ',
        };
        let _ = writeln!(buf, "{pfx}{}", dl.text);
    }
    let trimmed = buf.trim_end().to_owned();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn markdown_code_fence(snippet: &str) -> String {
    let mut max_run = 0usize;
    let mut cur_run = 0usize;
    for b in snippet.bytes() {
        if b == b'`' {
            cur_run += 1;
            max_run = max_run.max(cur_run);
        } else {
            cur_run = 0;
        }
    }
    "`".repeat(max_run.saturating_add(1).max(3))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::compute_histogram_diff;
    use std::sync::Mutex;

    #[test]
    fn review_basket_tracks_reviewed_hunks_notes_and_exports_markdown_json() {
        let events: Arc<Mutex<Vec<(HunkId, bool)>>> = Arc::new(Mutex::new(Vec::new()));
        let events_clone = Arc::clone(&events);

        let mut basket = ReviewBasket::with_reviewed_callback(move |id, reviewed| {
            events_clone.lock().unwrap().push((id.clone(), reviewed));
        });

        let res = ResourceId::local("/repo/src/auth.rs");
        let diff = compute_histogram_diff(
            "fn check() -> bool { false }\n",
            "fn check() -> bool { true }\n",
            res.clone(),
        );
        let hunk_id = diff.hunks[0].hunk_id.clone();

        assert!(!basket.is_reviewed(&hunk_id));
        assert!(!basket.is_file_reviewed(&diff));
        assert!(basket.mark_reviewed(hunk_id.clone()));
        assert!(!basket.mark_reviewed(hunk_id.clone())); // idempotent
        assert!(basket.is_reviewed(&hunk_id));
        assert!(basket.is_file_reviewed(&diff));
        assert_eq!(basket.reviewed_count(), 1);

        let note1 = basket.add_note(
            res.clone(),
            Some(hunk_id.clone()),
            1,
            "Verify auth bypass is intentional in test mode",
        );
        let note2 = basket.add_note(
            ResourceId::local("/repo/src/config.rs"),
            None,
            42,
            "Extract magic timeout into constant",
        );
        assert_eq!(basket.list_notes().len(), 2);
        assert_eq!(basket.summary_counts(), (2, 2));
        assert_eq!(basket.notes_for_hunk(&hunk_id).len(), 1);
        assert_eq!(basket.notes_for_resource(&res).len(), 1);

        // Export Markdown
        let md = basket.export_markdown(Some(std::slice::from_ref(&diff)));
        assert!(md.contains("# Code Review Basket"));
        assert!(md.contains("Hunks reviewed: 1/1"));
        assert!(md.contains("Verify auth bypass is intentional in test mode"));
        assert!(md.contains("```rust"));
        assert!(md.contains("+fn check() -> bool { true }"));
        assert!(md.contains("Extract magic timeout into constant"));
        assert!(md.contains(&format!("- [x] `{hunk_id}`")));

        // Export JSON
        let json = basket.export_json(Some(std::slice::from_ref(&diff))).unwrap();
        let parsed: ReviewBundleExport = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.reviewed_hunks, vec![hunk_id.clone()]);
        assert_eq!(parsed.notes.len(), 2);
        assert_eq!(parsed.hunk_summaries.len(), 1);
        assert!(parsed.hunk_summaries[0].reviewed);

        // Snapshot roundtrip
        let snap = basket.to_snapshot();
        let restored = ReviewBasket::from_snapshot(snap);
        assert!(restored.is_reviewed(&hunk_id));
        assert_eq!(restored.list_notes().len(), 2);

        // Remove note & toggle reviewed
        let removed = basket.remove_note(&note2.id).unwrap();
        assert_eq!(removed.id, note2.id);
        assert_eq!(basket.list_notes().len(), 1);
        assert_eq!(basket.list_notes()[0].id, note1.id);

        assert!(!basket.toggle_reviewed(hunk_id.clone()));
        assert!(!basket.is_reviewed(&hunk_id));
        assert_eq!(
            *events.lock().unwrap(),
            vec![(hunk_id.clone(), true), (hunk_id, false)]
        );
    }
}
