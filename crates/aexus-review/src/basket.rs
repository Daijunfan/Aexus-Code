//! Review Basket: reviewed-hunk tracking, anchored review notes, and Markdown/JSON export
//! formatted for pasting or dropping directly into an AI session.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::sync::Arc;

use aexus_contract::{DiffHunkSummary, HunkId, ResourceId, ReviewNote, ReviewNoteId};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::diff::FileDiff;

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

/// Tracks reviewed diff hunks and anchored `ReviewNote`s across files.
#[derive(Default)]
pub struct ReviewBasket {
    reviewed_hunks: BTreeSet<HunkId>,
    notes: Vec<ReviewNote>,
    on_reviewed_change: Option<ReviewedChangeCallback>,
}

impl std::fmt::Debug for ReviewBasket {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReviewBasket")
            .field("reviewed_hunks", &self.reviewed_hunks)
            .field("notes", &self.notes)
            .field("has_callback", &self.on_reviewed_change.is_some())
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
        }
    }

    pub fn set_reviewed_callback(
        &mut self,
        callback: impl Fn(&HunkId, bool) + Send + Sync + 'static,
    ) {
        self.on_reviewed_change = Some(Arc::new(callback));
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
            // Group notes deterministically by resource URI, sorted by line number.
            let mut by_resource: BTreeMap<String, Vec<&ReviewNote>> = BTreeMap::new();
            for note in &self.notes {
                by_resource
                    .entry(note.resource.path.clone())
                    .or_default()
                    .push(note);
            }

            let _ = writeln!(out, "## Review Notes");
            let _ = writeln!(out);
            for (path, mut group) in by_resource {
                group.sort_by_key(|n| (n.line, n.created_at));
                let _ = writeln!(out, "### `{path}`");
                for note in group {
                    let hunk_tag = note
                        .hunk_id
                        .as_ref()
                        .map(|h| format!(" (hunk `{h}`)"))
                        .unwrap_or_default();
                    let _ = writeln!(out, "- **Line {}**{}: {}", note.line, hunk_tag, note.body);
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
                    let _ = writeln!(
                        out,
                        "  - [{mark}] `{}` {}",
                        hunk.hunk_id, hunk.header
                    );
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
        let diff = compute_histogram_diff("fn check() -> bool { false }\n", "fn check() -> bool { true }\n", res.clone());
        let hunk_id = diff.hunks[0].hunk_id.clone();

        assert!(!basket.is_reviewed(&hunk_id));
        assert!(basket.mark_reviewed(hunk_id.clone()));
        assert!(!basket.mark_reviewed(hunk_id.clone())); // idempotent
        assert!(basket.is_reviewed(&hunk_id));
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
        assert_eq!(basket.notes_for_hunk(&hunk_id).len(), 1);
        assert_eq!(basket.notes_for_resource(&res).len(), 1);

        // Export Markdown
        let md = basket.export_markdown(Some(std::slice::from_ref(&diff)));
        assert!(md.contains("# Code Review Basket"));
        assert!(md.contains("Hunks reviewed: 1/1"));
        assert!(md.contains("Verify auth bypass is intentional in test mode"));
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
