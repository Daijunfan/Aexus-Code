use std::sync::Arc;

use aexus_contract::{TerminalId, TerminalSummary};

use crate::error::TerminalError;
use crate::pty_session::PtySession;
use crate::vt_actor::{TerminalRenderSnapshot, TerminalSearchMatch, TerminalSearchOutcome};

use super::TerminalRegistry;

impl TerminalRegistry {
    /// Writes input bytes to a single terminal by ID.
    pub fn write(&self, terminal_id: &TerminalId, data: &[u8]) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        managed.session.write_input(data)
    }

    /// Pastes text into a terminal without submitting (`Enter`), honoring bracketed paste mode.
    pub fn paste_non_submitting(
        &self,
        terminal_id: &TerminalId,
        text: &str,
    ) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        managed.session.paste_non_submitting(text)
    }

    /// Sends an interactive interrupt (`0x03` / `Ctrl+C`) to a single terminal by ID.
    pub fn interrupt(&self, id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        managed.session.send_interrupt()
    }

    /// Resizes a terminal's PTY and VT grid atomically.
    pub fn resize(
        &mut self,
        terminal_id: &TerminalId,
        cols: u16,
        rows: u16,
    ) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get_mut(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        let cols = cols.max(1);
        let rows = rows.max(1);
        if managed.cols == cols && managed.rows == rows {
            return Ok(());
        }
        managed.session.resize(cols, rows)?;
        managed.cols = cols;
        managed.rows = rows;
        self.invalidate_snapshot();
        Ok(())
    }

    /// Renames a terminal's fallback title and invalidates the cached registry snapshot.
    pub fn rename(
        &mut self,
        terminal_id: &TerminalId,
        title: String,
    ) -> Result<TerminalSummary, TerminalError> {
        let managed = self
            .sessions
            .get_mut(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        managed.title = title;
        self.invalidate_snapshot();
        let cell = self.attached_cell_of(terminal_id);
        Ok(self.sessions[terminal_id].summary(cell))
    }

    /// Returns the latest immutable VT render snapshot for a single terminal.
    pub fn snapshot(
        &self,
        terminal_id: &TerminalId,
    ) -> Result<Arc<TerminalRenderSnapshot>, TerminalError> {
        let managed = self
            .sessions
            .get(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        Ok(managed.session.snapshot())
    }

    /// Returns a direct `Arc<PtySession>` handle for lock-free snapshot polling in views.
    pub fn pty_session(&self, terminal_id: &TerminalId) -> Option<Arc<PtySession>> {
        self.sessions.get(terminal_id).map(|m| Arc::clone(&m.session))
    }

    /// Returns the last non-empty line for live 1-line activity previews.
    pub fn last_non_empty_line(&self, id: &TerminalId) -> Option<String> {
        self.sessions.get(id)?.session.last_non_empty_line()
    }

    /// Scrolls a terminal's visible viewport by `delta_lines` (positive = up into history).
    pub fn scroll_display(
        &self,
        id: &TerminalId,
        delta_lines: i32,
    ) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        managed.session.scroll_display(delta_lines);
        Ok(())
    }

    /// Scrolls a terminal's visible viewport to the very top of scrollback history (`Shift+Home`).
    pub fn scroll_to_top(&self, id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        managed.session.scroll_to_top();
        Ok(())
    }

    /// Scrolls a terminal's visible viewport back to the live bottom (`display_offset == 0`).
    pub fn scroll_to_bottom(&self, id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        managed.session.scroll_to_bottom();
        Ok(())
    }

    /// Clears scrollback history and visible screen above the active prompt line (`Cmd+K`).
    pub fn clear(&self, id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        managed.session.clear();
        Ok(())
    }

    /// Extracts selected text from the terminal's latest render snapshot.
    pub fn extract_text_range(
        &self,
        id: &TerminalId,
        start_row: usize,
        start_col: usize,
        end_row: usize,
        end_col: usize,
    ) -> Option<String> {
        let managed = self.sessions.get(id)?;
        let snap = managed.session.snapshot();
        Some(snap.extract_text_range(start_row, start_col, end_row, end_col))
    }

    /// Extracts selected text across scrollback + screen grid coordinates.
    pub fn extract_grid_text_range(
        &self,
        id: &TerminalId,
        start_line: i32,
        start_col: usize,
        end_line: i32,
        end_col: usize,
    ) -> Option<String> {
        let managed = self.sessions.get(id)?;
        Some(
            managed
                .session
                .extract_grid_text_range(start_line, start_col, end_line, end_col),
        )
    }

    /// Searches scrollback + visible screen case-insensitively.
    pub fn search_text(
        &self,
        id: &TerminalId,
        query: &str,
    ) -> Result<Vec<TerminalSearchMatch>, TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        Ok(managed.session.search_text(query))
    }

    /// Searches scrollback + visible screen case-insensitively with snapshot generation
    /// and timeout metadata (`F1`).
    pub fn search_text_detailed(
        &self,
        id: &TerminalId,
        query: &str,
    ) -> Result<TerminalSearchOutcome, TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        Ok(managed.session.search_text_detailed(query))
    }

    /// Searches scrollback + visible screen case-insensitively, returning `Ok(None)` if the VT
    /// actor timed out (`F1`).
    pub fn try_search_text(
        &self,
        id: &TerminalId,
        query: &str,
    ) -> Result<Option<TerminalSearchOutcome>, TerminalError> {
        let managed = self
            .sessions
            .get(id)
            .ok_or_else(|| TerminalError::NotFound(id.clone()))?;
        Ok(managed.session.try_search_text(query))
    }

    /// Marks the terminal's current snapshot generation as seen (clears `unread_output`).
    pub fn mark_seen(&mut self, terminal_id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get_mut(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        managed.last_seen_generation = managed.session.snapshot().generation;
        self.invalidate_snapshot();
        Ok(())
    }

    /// Reads the last `max_lines` lines from a terminal's scrollback + screen.
    pub fn read_recent_lines(
        &self,
        terminal_id: &TerminalId,
        max_lines: usize,
    ) -> Result<Vec<String>, TerminalError> {
        let managed = self
            .sessions
            .get(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        Ok(managed.session.read_recent_lines(max_lines))
    }

    /// Gracefully terminates a terminal's child process group while keeping its VT scrollback
    /// buffer readable in the registry until restarted or removed.
    pub fn terminate_in_place(&self, terminal_id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self
            .sessions
            .get(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        let res = managed.session.terminate();
        self.bump_generation_shared();
        res
    }
}
