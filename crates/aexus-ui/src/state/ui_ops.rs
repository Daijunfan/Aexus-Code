//! Focus signals, pending cross-view handoffs, cursor status, editor hover,
//! status notices (with Undo/Restore toast execution), output log channel, and problems list.

use std::path::PathBuf;
use std::sync::atomic::Ordering;

use aexus_contract::{CenterViewKind, DocumentId, HostId, ResourceId, SessionId, WorkbenchMode, WorkspaceId};

use super::context::WorkbenchContext;
use super::occlusion::OverlaySlot;
use super::signals::{
    BottomPanelTab, CursorStatus, EditorHoverInfo, FocusTarget, LeftIdeView, OutputLogEntry,
    ProblemItem, ProblemSeverity, StatusNotice, StatusNoticeAction, UiRefreshEvent,
    WorkbenchOverlay,
};

const MAX_OUTPUT_LOG_ENTRIES: usize = 400;
const OUTPUT_LOG_TRIM_BATCH: usize = 100;

impl WorkbenchContext {
    // -------------------------------------------------------------------------
    // Focus Targets & Monotonic Sequence Signals
    // -------------------------------------------------------------------------

    pub fn focused_target(&self) -> FocusTarget {
        self.ui_state
            .read()
            .map(|ui| ui.focused_target)
            .unwrap_or(FocusTarget::Workbench)
    }

    pub fn set_focused_target(&self, target: FocusTarget) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.focused_target = target;
        }
        self.bounds_registry
            .set_focused_selector(Some(target.as_selector().to_owned()));
    }

    pub fn request_focus(&self, target: FocusTarget) {
        self.set_focused_target(target);
        match target {
            FocusTarget::Editor => self.request_editor_focus(),
            FocusTarget::LeftSidebar => {
                if self.mode() == WorkbenchMode::Ide {
                    match self.ide_left_view() {
                        LeftIdeView::Search => self.request_search_focus(),
                        LeftIdeView::SourceControl => self.request_scm_focus(),
                        LeftIdeView::Explorer => self.request_explorer_focus(),
                    }
                } else {
                    self.request_explorer_focus();
                }
            }
            FocusTarget::BottomPanel => self.request_terminal_focus(),
            FocusTarget::RightSidebar => self.request_focus_active_sessions(),
            FocusTarget::AgentPtyTab => {
                if let Ok(mut ui) = self.ui_state.write() {
                    ui.focus_agent_pty_seq = ui.focus_agent_pty_seq.saturating_add(1);
                }
                self.notify_ui(UiRefreshEvent::LayoutChanged);
            }
            FocusTarget::Workbench
            | FocusTarget::OmniJump
            | FocusTarget::CloudHosts
            | FocusTarget::Multibuffer => {
                self.notify_ui(UiRefreshEvent::LayoutChanged);
            }
        }
    }

    pub fn request_editor_focus(&self) {
        self.set_focused_target(FocusTarget::Editor);
        self.focus_editor_seq.fetch_add(1, Ordering::Relaxed);
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn request_explorer_focus(&self) {
        self.set_focused_target(FocusTarget::LeftSidebar);
        if let Ok(mut ui) = self.ui_state.write() {
            ui.focus_explorer_seq = ui.focus_explorer_seq.saturating_add(1);
        }
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn request_search_focus(&self) {
        self.set_focused_target(FocusTarget::LeftSidebar);
        if let Ok(mut ui) = self.ui_state.write() {
            ui.focus_search_seq = ui.focus_search_seq.saturating_add(1);
        }
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn request_scm_focus(&self) {
        self.set_focused_target(FocusTarget::LeftSidebar);
        if let Ok(mut ui) = self.ui_state.write() {
            ui.focus_scm_seq = ui.focus_scm_seq.saturating_add(1);
        }
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn request_terminal_focus(&self) {
        self.set_focused_target(FocusTarget::BottomPanel);
        if let Ok(mut ui) = self.ui_state.write() {
            ui.focus_terminal_seq = ui.focus_terminal_seq.saturating_add(1);
        }
        self.notify_ui(UiRefreshEvent::TerminalChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn request_session_focus(&self) {
        self.set_focused_target(FocusTarget::AgentPtyTab);
        if let Ok(mut ui) = self.ui_state.write() {
            ui.focus_session_seq = ui.focus_session_seq.saturating_add(1);
            ui.focus_agent_pty_seq = ui.focus_agent_pty_seq.saturating_add(1);
        }
        self.notify_ui(UiRefreshEvent::SessionChanged);
    }

    pub fn request_new_session(&self) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.new_session_seq = ui.new_session_seq.saturating_add(1);
        }
        self.notify_ui(UiRefreshEvent::SessionChanged);
    }

    pub fn request_next_pending_session(&self) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.next_pending_session_seq = ui.next_pending_session_seq.saturating_add(1);
        }
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::SessionChanged);
    }

    pub fn request_focus_active_sessions(&self) {
        self.set_focused_target(FocusTarget::RightSidebar);
        self.notify_ui(UiRefreshEvent::FocusActiveSessionsRequested);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn request_add_project(&self, remote: bool) {
        self.notify_ui(UiRefreshEvent::AddProjectRequested { remote });
    }

    pub fn request_go_to_line(&self) {
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
            layout.bump_epoch();
        }
        self.focus_editor_seq.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut ui) = self.ui_state.write() {
            ui.active_center_session = None;
            ui.go_to_line_seq = ui.go_to_line_seq.saturating_add(1);
        }
        self.set_focused_target(FocusTarget::Editor);
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    // -------------------------------------------------------------------------
    // Full-Workbench Root Overlays (`C-2`, `C-3`)
    // -------------------------------------------------------------------------

    pub fn workbench_overlay(&self) -> Option<WorkbenchOverlay> {
        self.ui_state
            .read()
            .ok()
            .and_then(|ui| ui.workbench_overlay.clone())
    }

    pub fn open_workbench_overlay(&self, overlay: WorkbenchOverlay) {
        self.occlusion.set_slot(OverlaySlot::WorkbenchOverlay, true);
        if let Ok(mut ui) = self.ui_state.write() {
            ui.workbench_overlay = Some(overlay);
        }
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn close_workbench_overlay(&self) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.workbench_overlay = None;
        }
        self.occlusion
            .set_slot(OverlaySlot::WorkbenchOverlay, false);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    // --- Sequence Readers for View Focus Polling ---

    pub fn focus_editor_seq(&self) -> u64 {
        self.focus_editor_seq.load(Ordering::Relaxed)
    }

    pub fn focus_explorer_seq(&self) -> u64 {
        self.ui_state.read().map(|ui| ui.focus_explorer_seq).unwrap_or(0)
    }

    pub fn focus_search_seq(&self) -> u64 {
        self.ui_state.read().map(|ui| ui.focus_search_seq).unwrap_or(0)
    }

    pub fn focus_scm_seq(&self) -> u64 {
        self.ui_state.read().map(|ui| ui.focus_scm_seq).unwrap_or(0)
    }

    pub fn focus_terminal_seq(&self) -> u64 {
        self.ui_state.read().map(|ui| ui.focus_terminal_seq).unwrap_or(0)
    }

    pub fn focus_agent_pty_seq(&self) -> u64 {
        self.ui_state.read().map(|ui| ui.focus_agent_pty_seq).unwrap_or(0)
    }

    pub fn new_session_seq(&self) -> u64 {
        self.ui_state.read().map(|ui| ui.new_session_seq).unwrap_or(0)
    }

    pub fn go_to_line_seq(&self) -> u64 {
        self.ui_state.read().map(|ui| ui.go_to_line_seq).unwrap_or(0)
    }

    // -------------------------------------------------------------------------
    // Pending Cross-View Handoff Signals (ZERO OnceLock!)
    // -------------------------------------------------------------------------

    pub fn open_terminal_in_dir(&self, dir: PathBuf) {
        self.open_terminal_at(ResourceId::local(dir.to_string_lossy()));
    }

    pub fn open_session_terminal(&self, host: &HostId, cwd: &str) {
        let path = if !cwd.trim().is_empty() {
            cwd.to_owned()
        } else if host.is_local() {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .to_string_lossy()
                .into_owned()
        } else {
            "~".to_owned()
        };
        if !host.is_local() && let Ok(mut active) = self.active_host.write() {
            *active = host.clone();
        }
        self.open_terminal_at(ResourceId::new(host.clone(), path));
    }

    fn open_terminal_at(&self, directory: ResourceId) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.pending_terminal_directory = Some(directory);
            ui.bottom_panel_tab = BottomPanelTab::Terminal;
            ui.focus_terminal_seq = ui.focus_terminal_seq.saturating_add(1);
        }
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().bottom_open = true;
            layout.bump_epoch();
        }
        self.set_focused_target(FocusTarget::BottomPanel);
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        self.notify_ui(UiRefreshEvent::TerminalChanged);
    }

    pub fn take_pending_terminal_directory(&self) -> Option<ResourceId> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.pending_terminal_directory.take())
    }

    pub fn set_jump_to_line_request(&self, doc_id: DocumentId, line_1based: usize) {
        if let Ok(mut slot) = self.jump_to_line_request.write() {
            *slot = Some((doc_id, line_1based.max(1)));
        }
    }

    pub fn take_jump_to_line_request(&self) -> Option<(DocumentId, usize)> {
        self.jump_to_line_request
            .write()
            .ok()
            .and_then(|mut slot| slot.take())
    }

    pub fn request_add_project_for_host(&self, host_id: HostId) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.pending_add_project_host = Some(host_id.clone());
        }
        if let Ok(mut active_host) = self.active_host.write() {
            *active_host = host_id;
        }
        self.open_cloud_hosts_tab();
        self.notify_ui(UiRefreshEvent::OpenCloudHostsView);
        self.notify_ui(UiRefreshEvent::HostsChanged);
    }

    pub fn take_pending_add_project_host(&self) -> Option<HostId> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.pending_add_project_host.take())
    }

    pub fn request_diff_target(&self, rel_path: String, staged: bool) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.pending_diff_target = Some((rel_path, staged));
        }
        self.open_diff_tab();
        self.notify_ui(UiRefreshEvent::ReviewChanged);
    }

    pub fn take_pending_diff_target(&self) -> Option<(String, bool)> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.pending_diff_target.take())
    }

    /// Open a read-only file comparison independently of the Git Multibuffer.
    /// Multiple pending requests coalesce to the newest pair.
    pub fn request_file_comparison(
        &self,
        left_path: String,
        right_path: String,
        title: Option<String>,
    ) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.pending_file_comparison = Some((left_path, right_path, title));
        }
        self.open_special_tab(CenterViewKind::MultiDiff);
        self.notify_ui(UiRefreshEvent::ReviewChanged);
    }

    pub fn take_pending_file_comparison(&self) -> Option<(String, String, Option<String>)> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.pending_file_comparison.take())
    }

    pub fn request_assign_session_to_ade_workspace(
        &self,
        session_id: SessionId,
        ws_id: Option<WorkspaceId>,
    ) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.pending_ade_session_assignment = Some((session_id, ws_id));
        }
        self.notify_ui(UiRefreshEvent::SessionChanged);
    }

    pub fn take_pending_ade_session_assignment(&self) -> Option<(SessionId, Option<WorkspaceId>)> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.pending_ade_session_assignment.take())
    }

    pub fn request_find_in_folder(&self, folder_rel: String) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.pending_find_in_folder = Some(folder_rel);
            ui.ide_left_view = LeftIdeView::Search;
            ui.focus_search_seq = ui.focus_search_seq.saturating_add(1);
        }
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().left_open = true;
            layout.bump_epoch();
        }
        self.set_focused_target(FocusTarget::LeftSidebar);
        self.notify_ui(UiRefreshEvent::ActivityBarChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn take_pending_find_in_folder(&self) -> Option<String> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.pending_find_in_folder.take())
    }

    pub fn request_reveal_in_explorer(&self, full_path: String) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.pending_reveal_in_explorer = Some(full_path);
            ui.ide_left_view = LeftIdeView::Explorer;
            ui.focus_explorer_seq = ui.focus_explorer_seq.saturating_add(1);
        }
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().left_open = true;
            layout.bump_epoch();
        }
        self.set_focused_target(FocusTarget::LeftSidebar);
        self.notify_ui(UiRefreshEvent::ActivityBarChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn take_pending_reveal_in_explorer(&self) -> Option<String> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.pending_reveal_in_explorer.take())
    }

    pub fn request_restore_hidden_sessions(&self, workspace_id: Option<WorkspaceId>) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.pending_restore_hidden_workspace = Some(workspace_id);
        }
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn take_pending_restore_hidden_workspace(&self) -> Option<Option<WorkspaceId>> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.pending_restore_hidden_workspace.take())
    }

    // -------------------------------------------------------------------------
    // Cursor Status, Editor Hover & Status Notices
    // -------------------------------------------------------------------------

    pub fn cursor_status(&self) -> CursorStatus {
        self.ui_state
            .read()
            .map(|ui| ui.cursor_status.clone())
            .unwrap_or_default()
    }

    pub fn update_cursor_status(
        &self,
        line: usize,
        col: usize,
        language: impl Into<String>,
        encoding: impl Into<String>,
        eol: impl Into<String>,
    ) {
        self.update_cursor_status_with_selection(line, col, 0, 1, language, encoding, eol);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_cursor_status_with_selection(
        &self,
        line: usize,
        col: usize,
        selection_chars: usize,
        selection_count: usize,
        language: impl Into<String>,
        encoding: impl Into<String>,
        eol: impl Into<String>,
    ) {
        let line = line.max(1);
        let col = col.max(1);
        let selection_count = selection_count.max(1);
        let language = language.into();
        let encoding = encoding.into();
        let eol = eol.into();
        let changed = if let Ok(mut ui) = self.ui_state.write() {
            let status = &mut ui.cursor_status;
            if status.line != line
                || status.col != col
                || status.selection_chars != selection_chars
                || status.selection_count != selection_count
                || status.language != language
                || status.encoding != encoding
                || status.eol != eol
            {
                status.line = line;
                status.col = col;
                status.selection_chars = selection_chars;
                status.selection_count = selection_count;
                status.language = language;
                status.encoding = encoding;
                status.eol = eol;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.cursor_signal.notify();
        }
    }

    pub fn cycle_editor_indentation(&self) {
        if let Ok(mut ui) = self.ui_state.write() {
            let status = &mut ui.cursor_status;
            let (next_spaces, next_tabs) = match (status.indent_spaces, status.indent_use_tabs) {
                (4, false) => (2, false),
                (2, false) => (4, true),
                _ => (4, false),
            };
            status.indent_spaces = next_spaces;
            status.indent_use_tabs = next_tabs;
        }
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
    }

    pub fn toggle_word_wrap(&self) -> bool {
        let next = if let Ok(mut ui) = self.ui_state.write() {
            ui.cursor_status.word_wrap = !ui.cursor_status.word_wrap;
            ui.cursor_status.word_wrap
        } else {
            false
        };
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
        next
    }

    pub fn editor_hover(&self) -> Option<EditorHoverInfo> {
        self.ui_state
            .read()
            .ok()
            .and_then(|ui| ui.editor_hover.clone())
    }

    pub fn set_editor_hover(&self, hover: Option<EditorHoverInfo>) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.editor_hover = hover;
        }
        self.notify_ui(UiRefreshEvent::EditorChanged);
    }

    pub fn set_status_notice(&self, msg: impl Into<String>, is_error: bool) {
        if let Ok(mut ui) = self.ui_state.write() {
            let id = ui.next_notice_id();
            let notice = if is_error {
                StatusNotice::error(id, msg)
            } else {
                StatusNotice::info(id, msg)
            };
            ui.status_notice = Some(notice);
        }
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
    }

    pub fn set_status_notice_full(&self, notice: StatusNotice) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.status_notice = Some(notice);
        }
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
    }

    pub fn status_notice(&self) -> Option<StatusNotice> {
        self.ui_state
            .read()
            .ok()
            .and_then(|ui| ui.status_notice.clone())
    }

    pub fn clear_status_notice(&self) {
        let removed = self
            .ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.status_notice.take())
            .is_some();
        if removed {
            self.cursor_signal.notify();
            self.notify_ui(UiRefreshEvent::CursorStatusChanged);
        }
    }

    /// Executes the primary (`undo_action`) or secondary (`secondary_action`) action on the active
    /// status notice toast (e.g., `[Undo]` or `[Restore…]` on Soft-Remove).
    pub fn trigger_status_notice_action(&self, secondary: bool) -> bool {
        let action = self.ui_state.read().ok().and_then(|ui| {
            let notice = ui.status_notice.as_ref()?;
            if secondary {
                notice.secondary_action.clone()
            } else {
                notice.undo_action.clone()
            }
        });
        let Some(action) = action else {
            return false;
        };
        self.clear_status_notice();
        match action {
            StatusNoticeAction::RestoreHiddenSession { session_id, .. } => {
                self.restore_session(&session_id).is_ok()
            }
            StatusNoticeAction::OpenRestoreHidden { workspace_id } => {
                self.request_restore_hidden_sessions(workspace_id);
                true
            }
            StatusNoticeAction::FocusAgentSession { session_id } => {
                self.open_or_focus_agent_session_tab(session_id).is_ok()
            }
            StatusNoticeAction::Command { .. } => true,
        }
    }

    // -------------------------------------------------------------------------
    // Bottom Panel Tabs, Output Log Channel & Problems List
    // -------------------------------------------------------------------------

    pub fn bottom_panel_tab(&self) -> BottomPanelTab {
        self.ui_state
            .read()
            .map(|ui| ui.bottom_panel_tab)
            .unwrap_or(BottomPanelTab::Terminal)
    }

    pub fn set_bottom_panel_tab(&self, tab: BottomPanelTab) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.bottom_panel_tab = tab;
        }
        self.notify_ui(UiRefreshEvent::TerminalChanged);
    }

    pub fn push_output_log(&self, channel: impl Into<String>, message: impl Into<String>) {
        let entry = OutputLogEntry {
            timestamp: chrono::Local::now().format("%H:%M:%S").to_string(),
            channel: channel.into(),
            message: message.into(),
        };
        if let Ok(mut ui) = self.ui_state.write() {
            if ui.output_logs.len() >= MAX_OUTPUT_LOG_ENTRIES {
                ui.output_logs.drain(0..OUTPUT_LOG_TRIM_BATCH);
            }
            ui.output_logs.push(entry);
        }
        self.notify_ui(UiRefreshEvent::TerminalChanged);
    }

    pub fn output_logs(&self) -> Vec<OutputLogEntry> {
        self.ui_state
            .read()
            .map(|ui| ui.output_logs.clone())
            .unwrap_or_default()
    }

    pub fn clear_output_logs(&self) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.output_logs.clear();
        }
        self.notify_ui(UiRefreshEvent::TerminalChanged);
    }

    pub fn problems(&self) -> Vec<ProblemItem> {
        self.ui_state
            .read()
            .map(|ui| ui.problems.clone())
            .unwrap_or_default()
    }

    pub fn set_problems(&self, items: Vec<ProblemItem>) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.problems = items;
        }
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
        self.notify_ui(UiRefreshEvent::TerminalChanged);
    }

    pub fn push_problem(&self, item: ProblemItem) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.problems.push(item);
        }
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
        self.notify_ui(UiRefreshEvent::TerminalChanged);
    }

    pub fn clear_problems(&self) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.problems.clear();
        }
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
        self.notify_ui(UiRefreshEvent::TerminalChanged);
    }

    /// Returns `(error_count, warning_count)` for the Status Bar diagnostics badge.
    pub fn problem_counts(&self) -> (usize, usize) {
        let Ok(ui) = self.ui_state.read() else {
            return (0, 0);
        };
        let mut errors = 0usize;
        let mut warnings = 0usize;
        for item in &ui.problems {
            match item.severity {
                ProblemSeverity::Error => errors += 1,
                ProblemSeverity::Warning => warnings += 1,
                ProblemSeverity::Info | ProblemSeverity::Hint => {}
            }
        }
        (errors, warnings)
    }
}
