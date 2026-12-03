use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};

use aexus_contract::DocRevision;

/// Default coalescing window (ms) when using `replace_range_coalesced` / `DocumentStore::edit`.
pub const DEFAULT_UNDO_COALESCE_WINDOW_MS: u64 = 750;

/// Maximum number of single-char ops merged into one coalesced undo group.
const MAX_COALESCED_OPS_PER_GROUP: usize = 64;

/// Maximum number of retained undo groups per document (prevents unbounded RSS growth).
const MAX_UNDO_GROUPS: usize = 500;

/// Maximum retained undo payload bytes per document (16 MiB).
const MAX_UNDO_BYTES: usize = 16 * 1024 * 1024;

pub(super) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[inline]
fn single_non_newline_char(s: &str) -> Option<char> {
    let mut chars = s.chars();
    let ch = chars.next()?;
    if ch == '\n' || ch == '\r' || chars.next().is_some() {
        return None;
    }
    Some(ch)
}

/// A single atomic text edit in byte coordinates of the normalized buffer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditOp {
    /// Start byte offset where `old_text` was removed and `new_text` was inserted.
    pub byte_start: usize,
    pub old_text: String,
    pub new_text: String,
}

/// A grouped undo/redo transaction consisting of one or more `EditOp`s.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UndoGroup {
    pub ops: Vec<EditOp>,
    pub timestamp_ms: u64,
    pub revision_before: DocRevision,
    pub revision_after: DocRevision,
}

impl UndoGroup {
    #[inline]
    fn byte_size(&self) -> usize {
        self.ops
            .iter()
            .map(|op| op.old_text.len() + op.new_text.len())
            .sum()
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) enum CoalesceState {
    #[default]
    Sealed,
    InsertChar {
        last_end: usize,
        last_was_ws: bool,
        count: usize,
    },
    InsertMultiChar {
        last_ends: Vec<usize>,
        last_was_ws: bool,
        count: usize,
    },
    DeleteBackward {
        last_start: usize,
        last_was_ws: bool,
        count: usize,
    },
    DeleteForward {
        at_byte: usize,
        last_was_ws: bool,
        count: usize,
    },
}

/// Grouped undo/redo stack with explicit transactions, VS Code-grade typing coalescing,
/// and bounded memory retention (`MAX_UNDO_GROUPS` / `MAX_UNDO_BYTES`).
#[derive(Debug, Default, Clone)]
pub struct UndoStack {
    undo: VecDeque<UndoGroup>,
    undo_bytes: usize,
    redo: VecDeque<UndoGroup>,
    redo_bytes: usize,
    active_group: Option<UndoGroup>,
    group_depth: usize,
    pub(crate) coalesce_state: CoalesceState,
}

impl UndoStack {
    pub fn new() -> Self {
        Self::default()
    }

    fn trim_undo_bounds(&mut self) {
        while self.undo.len() > MAX_UNDO_GROUPS
            || (self.undo.len() > 1 && self.undo_bytes > MAX_UNDO_BYTES)
        {
            if let Some(evicted) = self.undo.pop_front() {
                self.undo_bytes = self.undo_bytes.saturating_sub(evicted.byte_size());
            } else {
                break;
            }
        }
    }

    fn trim_redo_bounds(&mut self) {
        while self.redo.len() > MAX_UNDO_GROUPS
            || (self.redo.len() > 1 && self.redo_bytes > MAX_UNDO_BYTES)
        {
            if let Some(evicted) = self.redo.pop_front() {
                self.redo_bytes = self.redo_bytes.saturating_sub(evicted.byte_size());
            } else {
                break;
            }
        }
    }

    fn clear_redo(&mut self) {
        self.redo.clear();
        self.redo_bytes = 0;
    }

    fn push_undo_bounded(&mut self, group: UndoGroup) {
        self.undo_bytes = self.undo_bytes.saturating_add(group.byte_size());
        self.undo.push_back(group);
        self.trim_undo_bounds();
    }

    pub fn can_undo(&self) -> bool {
        self.active_group
            .as_ref()
            .is_some_and(|g| !g.ops.is_empty())
            || !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    pub fn undo_len(&self) -> usize {
        self.undo.len()
            + usize::from(
                self.active_group
                    .as_ref()
                    .is_some_and(|g| !g.ops.is_empty()),
            )
    }

    pub fn redo_len(&self) -> usize {
        self.redo.len()
    }

    pub fn clear(&mut self) {
        self.undo.clear();
        self.undo_bytes = 0;
        self.clear_redo();
        self.active_group = None;
        self.group_depth = 0;
        self.coalesce_state = CoalesceState::Sealed;
    }

    /// Explicitly seal the current coalescing run (e.g. on save, cursor jump, or IME commit boundary)
    /// so the next edit starts a fresh undo stop.
    pub fn seal_coalescing(&mut self) {
        self.coalesce_state = CoalesceState::Sealed;
    }

    /// Begin an explicit undo group so multiple edits undo/redo as a single atomic transaction.
    pub fn begin_group(&mut self, revision_before: DocRevision) {
        self.coalesce_state = CoalesceState::Sealed;
        self.group_depth = self.group_depth.saturating_add(1);
        if self.active_group.is_none() {
            self.active_group = Some(UndoGroup {
                ops: Vec::new(),
                timestamp_ms: now_epoch_ms(),
                revision_before,
                revision_after: revision_before,
            });
        }
    }

    /// End an active explicit undo group and commit it onto the undo stack.
    pub fn end_group(&mut self) {
        self.coalesce_state = CoalesceState::Sealed;
        if self.group_depth > 1 {
            self.group_depth -= 1;
            return;
        }
        self.group_depth = 0;
        if let Some(group) = self.active_group.take()
            && !group.ops.is_empty()
        {
            self.push_undo_bounded(group);
        }
    }

    fn finish_all_groups(&mut self) {
        self.group_depth = 0;
        self.coalesce_state = CoalesceState::Sealed;
        if let Some(group) = self.active_group.take()
            && !group.ops.is_empty()
        {
            self.push_undo_bounded(group);
        }
    }

    /// Record an edit operation. If an explicit group is active, appends to it;
    /// otherwise pushes a discrete atomic group and seals coalescing.
    pub fn push(&mut self, op: EditOp, revision_before: DocRevision, revision_after: DocRevision) {
        self.clear_redo();
        let ts = now_epoch_ms();
        self.coalesce_state = CoalesceState::Sealed;
        if let Some(active) = self.active_group.as_mut() {
            active.ops.push(op);
            active.timestamp_ms = ts;
            active.revision_after = revision_after;
        } else {
            self.push_undo_bounded(UndoGroup {
                ops: vec![op],
                timestamp_ms: ts,
                revision_before,
                revision_after,
            });
        }
    }

    /// Record an edit operation with VS Code-style natural typing/deletion coalescing.
    pub fn push_coalesced(
        &mut self,
        op: EditOp,
        revision_before: DocRevision,
        revision_after: DocRevision,
        window_ms: u64,
    ) {
        self.push_coalesced_at(op, revision_before, revision_after, window_ms, now_epoch_ms());
    }

    /// Deterministic timestamp variant of [`Self::push_coalesced`] (used by unit tests and replay).
    pub fn push_coalesced_at(
        &mut self,
        op: EditOp,
        revision_before: DocRevision,
        revision_after: DocRevision,
        window_ms: u64,
        ts: u64,
    ) {
        self.clear_redo();
        if let Some(active) = self.active_group.as_mut() {
            active.ops.push(op);
            active.timestamp_ms = ts;
            active.revision_after = revision_after;
            return;
        }

        // 1. Single-character insertion (no selection replaced, not a newline)
        if op.old_text.is_empty()
            && let Some(ch) = single_non_newline_char(&op.new_text)
        {
            let cur_ws = ch.is_whitespace();
            let new_end = op.byte_start + op.new_text.len();

            if let CoalesceState::InsertChar {
                last_end,
                last_was_ws,
                count,
            } = self.coalesce_state
                && count < MAX_COALESCED_OPS_PER_GROUP
                && op.byte_start == last_end
                && (!last_was_ws || cur_ws)
                && let Some(last) = self.undo.back_mut()
                && ts.saturating_sub(last.timestamp_ms) <= window_ms
            {
                self.undo_bytes = self
                    .undo_bytes
                    .saturating_add(op.old_text.len() + op.new_text.len());
                last.ops.push(op);
                last.timestamp_ms = ts;
                last.revision_after = revision_after;
                self.trim_undo_bounds();
                self.coalesce_state = CoalesceState::InsertChar {
                    last_end: new_end,
                    last_was_ws: cur_ws,
                    count: count + 1,
                };
                return;
            }

            self.push_undo_bounded(UndoGroup {
                ops: vec![op],
                timestamp_ms: ts,
                revision_before,
                revision_after,
            });
            self.coalesce_state = CoalesceState::InsertChar {
                last_end: new_end,
                last_was_ws: cur_ws,
                count: 1,
            };
            return;
        }

        // 2. Single-character deletion (Backspace or Forward Delete, not a newline)
        if op.new_text.is_empty()
            && let Some(ch) = single_non_newline_char(&op.old_text)
        {
            let cur_ws = ch.is_whitespace();
            let del_end = op.byte_start + op.old_text.len();

            match self.coalesce_state {
                CoalesceState::DeleteBackward {
                    last_start,
                    last_was_ws,
                    count,
                } if count < MAX_COALESCED_OPS_PER_GROUP
                    && del_end == last_start
                    && (!last_was_ws || cur_ws) =>
                {
                    if let Some(last) = self.undo.back_mut()
                        && ts.saturating_sub(last.timestamp_ms) <= window_ms
                    {
                        let byte_start = op.byte_start;
                        self.undo_bytes = self
                            .undo_bytes
                            .saturating_add(op.old_text.len() + op.new_text.len());
                        last.ops.push(op);
                        last.timestamp_ms = ts;
                        last.revision_after = revision_after;
                        self.trim_undo_bounds();
                        self.coalesce_state = CoalesceState::DeleteBackward {
                            last_start: byte_start,
                            last_was_ws: cur_ws,
                            count: count + 1,
                        };
                        return;
                    }
                }
                CoalesceState::DeleteForward {
                    at_byte,
                    last_was_ws,
                    count,
                } if count < MAX_COALESCED_OPS_PER_GROUP
                    && op.byte_start == at_byte
                    && (!last_was_ws || cur_ws) =>
                {
                    if let Some(last) = self.undo.back_mut()
                        && ts.saturating_sub(last.timestamp_ms) <= window_ms
                    {
                        let byte_start = op.byte_start;
                        self.undo_bytes = self
                            .undo_bytes
                            .saturating_add(op.old_text.len() + op.new_text.len());
                        last.ops.push(op);
                        last.timestamp_ms = ts;
                        last.revision_after = revision_after;
                        self.trim_undo_bounds();
                        self.coalesce_state = CoalesceState::DeleteForward {
                            at_byte: byte_start,
                            last_was_ws: cur_ws,
                            count: count + 1,
                        };
                        return;
                    }
                }
                CoalesceState::DeleteBackward {
                    last_start,
                    last_was_ws,
                    count: 1,
                } if op.byte_start == last_start && (!last_was_ws || cur_ws) => {
                    if let Some(last) = self.undo.back_mut()
                        && ts.saturating_sub(last.timestamp_ms) <= window_ms
                    {
                        let byte_start = op.byte_start;
                        self.undo_bytes = self
                            .undo_bytes
                            .saturating_add(op.old_text.len() + op.new_text.len());
                        last.ops.push(op);
                        last.timestamp_ms = ts;
                        last.revision_after = revision_after;
                        self.trim_undo_bounds();
                        self.coalesce_state = CoalesceState::DeleteForward {
                            at_byte: byte_start,
                            last_was_ws: cur_ws,
                            count: 2,
                        };
                        return;
                    }
                }
                _ => {}
            }

            let byte_start = op.byte_start;
            self.push_undo_bounded(UndoGroup {
                ops: vec![op],
                timestamp_ms: ts,
                revision_before,
                revision_after,
            });
            self.coalesce_state = CoalesceState::DeleteBackward {
                last_start: byte_start,
                last_was_ws: cur_ws,
                count: 1,
            };
            return;
        }

        // 3. Single-char selection overtype
        if !op.old_text.is_empty()
            && let Some(ch) = single_non_newline_char(&op.new_text)
        {
            let cur_ws = ch.is_whitespace();
            let new_end = op.byte_start + op.new_text.len();
            self.push_undo_bounded(UndoGroup {
                ops: vec![op],
                timestamp_ms: ts,
                revision_before,
                revision_after,
            });
            self.coalesce_state = CoalesceState::InsertChar {
                last_end: new_end,
                last_was_ws: cur_ws,
                count: 1,
            };
            return;
        }

        // 4. Multi-char paste, newline insertion, or multi-char replacement -> discrete atomic step
        self.coalesce_state = CoalesceState::Sealed;
        self.push_undo_bounded(UndoGroup {
            ops: vec![op],
            timestamp_ms: ts,
            revision_before,
            revision_after,
        });
    }

    /// Commits an active multi-cursor batch group (`ops` applied in descending byte order)
    /// while coalescing consecutive synchronized single-character multi-cursor typing runs.
    pub(crate) fn end_group_coalesced(&mut self, prev_state: CoalesceState, window_ms: u64) {
        if self.group_depth > 1 {
            self.group_depth -= 1;
            return;
        }
        self.group_depth = 0;
        let Some(mut group) = self.active_group.take() else {
            self.coalesce_state = CoalesceState::Sealed;
            return;
        };
        let k = group.ops.len();
        if k == 0 {
            self.coalesce_state = prev_state;
            return;
        }
        if k < 2
            || !group
                .ops
                .windows(2)
                .all(|w| w[0].byte_start >= w[1].byte_start)
        {
            self.coalesce_state = CoalesceState::Sealed;
            self.push_undo_bounded(group);
            return;
        }

        let first_ch = single_non_newline_char(&group.ops[0].new_text);
        let same_single_char = first_ch.is_some_and(|ch| {
            group
                .ops
                .iter()
                .all(|op| single_non_newline_char(&op.new_text) == Some(ch))
        });

        if let Some(ch) = first_ch
            && same_single_char
        {
            let cur_ws = ch.is_whitespace();
            let all_pure_insert = group.ops.iter().all(|op| op.old_text.is_empty());

            let mut post_ends = vec![0usize; k];
            let mut lower_delta: isize = 0;
            for i in (0..k).rev() {
                let op = &group.ops[i];
                post_ends[i] =
                    ((op.byte_start + op.new_text.len()) as isize + lower_delta).max(0) as usize;
                lower_delta += op.new_text.len() as isize - op.old_text.len() as isize;
            }

            if all_pure_insert
                && let CoalesceState::InsertMultiChar {
                    last_ends,
                    last_was_ws,
                    count,
                } = prev_state
                && count < MAX_COALESCED_OPS_PER_GROUP
                && last_ends.len() == k
                && group
                    .ops
                    .iter()
                    .zip(last_ends.iter())
                    .all(|(op, &exp)| op.byte_start == exp)
                && (!last_was_ws || cur_ws)
                && let Some(last) = self.undo.back_mut()
                && group.timestamp_ms.saturating_sub(last.timestamp_ms) <= window_ms
            {
                self.undo_bytes = self.undo_bytes.saturating_add(group.byte_size());
                last.ops.append(&mut group.ops);
                last.timestamp_ms = group.timestamp_ms;
                last.revision_after = group.revision_after;
                self.trim_undo_bounds();
                self.coalesce_state = CoalesceState::InsertMultiChar {
                    last_ends: post_ends,
                    last_was_ws: cur_ws,
                    count: count + 1,
                };
                return;
            }

            self.push_undo_bounded(group);
            self.coalesce_state = CoalesceState::InsertMultiChar {
                last_ends: post_ends,
                last_was_ws: cur_ws,
                count: 1,
            };
            return;
        }

        self.coalesce_state = CoalesceState::Sealed;
        self.push_undo_bounded(group);
    }

    pub(super) fn pop_undo(&mut self) -> Option<UndoGroup> {
        self.finish_all_groups();
        self.coalesce_state = CoalesceState::Sealed;
        let group = self.undo.pop_back()?;
        self.undo_bytes = self.undo_bytes.saturating_sub(group.byte_size());
        Some(group)
    }

    pub(super) fn push_redo(&mut self, group: UndoGroup) {
        self.coalesce_state = CoalesceState::Sealed;
        self.redo_bytes = self.redo_bytes.saturating_add(group.byte_size());
        self.redo.push_back(group);
        self.trim_redo_bounds();
    }

    pub(super) fn pop_redo(&mut self) -> Option<UndoGroup> {
        self.finish_all_groups();
        self.coalesce_state = CoalesceState::Sealed;
        let group = self.redo.pop_back()?;
        self.redo_bytes = self.redo_bytes.saturating_sub(group.byte_size());
        Some(group)
    }

    pub(super) fn push_undo_raw(&mut self, group: UndoGroup) {
        self.coalesce_state = CoalesceState::Sealed;
        self.push_undo_bounded(group);
    }
}
