//! Unified center tab bar operations, special tab switching, drag-reorder across code & Agent PTY
//! tabs (VIS-09), closed-tab reopen (`⇧⌘T`), and Back/Forward editor navigation (`⌃-` / `⌃⇧-`).

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use aexus_contract::{CenterViewKind, DocumentId, ResourceId, SessionId};

use super::context::WorkbenchContext;
use super::navigation::{CenterTabEntry, ClosedTabEntry, NavLocation};
use super::signals::{FocusTarget, StatusNotice, UiRefreshEvent};
use super::webview_bridge::WebviewViewportPayload;

impl WorkbenchContext {
    // -------------------------------------------------------------------------
    // Unified Center Tabs Inspection & Synchronization
    // -------------------------------------------------------------------------

    /// Returns the currently active [`CenterViewKind`] for the active mode.
    pub fn active_center_view(&self) -> CenterViewKind {
        self.layout
            .read()
            .map(|l| l.active_memory().active_center_view.clone())
            .unwrap_or(CenterViewKind::Editor)
    }

    /// Returns the currently active center Agent session ID, if the active center view is a session.
    pub fn active_center_session(&self) -> Option<SessionId> {
        match self.active_center_view() {
            CenterViewKind::Session { session_id } => Some(session_id),
            _ => None,
        }
    }

    /// Reconciles the unified center tab order with `doc_store` and returns all open center tabs
    /// (code documents + Native Agent PTY tabs + MultiDiff + Multibuffer + CloudHosts + Surface).
    pub fn center_tabs(&self) -> Vec<CenterTabEntry> {
        let open_doc_ids: Vec<DocumentId> = self
            .doc_store
            .tabs_snapshot()
            .iter()
            .map(|t| t.document_id.clone())
            .collect();
        if let Ok(mut ui) = self.ui_state.write() {
            ui.center_tabs.sync_documents(&open_doc_ids);
            ui.center_tabs.as_slice().to_vec()
        } else {
            open_doc_ids
                .into_iter()
                .map(CenterTabEntry::Document)
                .collect()
        }
    }

    /// Returns all currently open special/session center tabs in unified tab order.
    pub fn open_special_tabs(&self) -> Vec<CenterViewKind> {
        self.ui_state
            .read()
            .map(|ui| ui.center_tabs.special_tabs())
            .unwrap_or_default()
    }

    /// Returns the currently active unified [`CenterTabEntry`], if any tab is active.
    pub fn active_center_tab(&self) -> Option<CenterTabEntry> {
        match self.active_center_view() {
            CenterViewKind::Editor => self
                .doc_store
                .active_document()
                .map(CenterTabEntry::Document),
            other => Some(CenterTabEntry::Special(other)),
        }
    }

    pub fn set_center_view(&self, view: CenterViewKind) {
        if let Ok(mut ui) = self.ui_state.write() {
            if let Some(entry) = CenterTabEntry::special(view.clone()) {
                ui.center_tabs.ensure(entry);
            }
            ui.active_center_session = match &view {
                CenterViewKind::Session { session_id } => Some(session_id.clone()),
                _ => None,
            };
        }
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().active_center_view = view;
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn activate_editor_view(&self) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.active_center_session = None;
        }
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
            layout.bump_epoch();
        }
        self.set_focused_target(FocusTarget::Editor);
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    // -------------------------------------------------------------------------
    // Special Tabs & Unified Tab Activation / Reorder / Close / Reopen
    // -------------------------------------------------------------------------

    pub fn open_cloud_hosts_tab(&self) {
        self.open_special_tab(CenterViewKind::CloudHosts);
    }

    pub fn open_diff_tab(&self) {
        self.open_special_tab(CenterViewKind::Multibuffer);
    }

    pub fn open_special_tab(&self, kind: CenterViewKind) {
        if kind == CenterViewKind::Editor {
            self.activate_editor_view();
            return;
        }
        self.record_nav_before_transition(&NavLocation::Special(kind.clone()));
        let target_focus = match &kind {
            CenterViewKind::Session { session_id } => {
                if let Ok(mut ui) = self.ui_state.write() {
                    ui.active_center_session = Some(session_id.clone());
                    ui.center_tabs
                        .ensure(CenterTabEntry::Special(kind.clone()));
                    ui.focus_agent_pty_seq = ui.focus_agent_pty_seq.saturating_add(1);
                }
                FocusTarget::AgentPtyTab
            }
            CenterViewKind::CloudHosts => {
                if let Ok(mut ui) = self.ui_state.write() {
                    ui.active_center_session = None;
                    ui.center_tabs
                        .ensure(CenterTabEntry::Special(kind.clone()));
                }
                FocusTarget::CloudHosts
            }
            CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                if let Ok(mut ui) = self.ui_state.write() {
                    ui.active_center_session = None;
                    ui.center_tabs
                        .ensure(CenterTabEntry::Special(kind.clone()));
                }
                FocusTarget::Multibuffer
            }
            CenterViewKind::Surface { .. } => {
                if let Ok(mut ui) = self.ui_state.write() {
                    ui.active_center_session = None;
                    ui.center_tabs
                        .ensure(CenterTabEntry::Special(kind.clone()));
                }
                FocusTarget::Workbench
            }
            CenterViewKind::Editor => FocusTarget::Editor,
        };

        let is_session = matches!(kind, CenterViewKind::Session { .. });
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().active_center_view = kind;
            layout.bump_epoch();
        }
        self.set_focused_target(target_focus);
        self.persist_layout();
        if is_session {
            self.notify_ui(UiRefreshEvent::SessionChanged);
        }
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn open_session_in_center(&self, session_id: SessionId) {
        if self.open_or_focus_agent_session_tab(session_id.clone()).is_err() {
            self.open_special_tab(CenterViewKind::Session { session_id });
        }
    }

    pub fn activate_center_tab(&self, entry: &CenterTabEntry) -> bool {
        match entry {
            CenterTabEntry::Document(doc_id) => {
                if !self.set_active_document_tab(doc_id) {
                    return false;
                }
                self.focus_editor_seq.fetch_add(1, Ordering::Relaxed);
                self.persist_layout();
                self.notify_ui(UiRefreshEvent::EditorChanged);
                self.notify_ui(UiRefreshEvent::LayoutChanged);
                true
            }
            CenterTabEntry::Special(CenterViewKind::Session { session_id }) => {
                self.open_session_in_center(session_id.clone());
                true
            }
            CenterTabEntry::Special(kind) => {
                self.open_special_tab(kind.clone());
                true
            }
        }
    }

    fn set_active_document_tab(&self, doc_id: &DocumentId) -> bool {
        if !self.doc_store.set_active(doc_id) {
            return false;
        }
        if let Ok(mut ui) = self.ui_state.write() {
            ui.active_center_session = None;
        }
        let resource = self
            .doc_store
            .get(doc_id)
            .and_then(|b| b.read().ok().map(|doc| doc.resource().clone()));
        if let Some(resource) = resource.as_ref()
            && !self.doc_store.is_untitled(doc_id)
        {
            self.select_workspace_for_file(resource);
        }
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            mem.active_center_view = CenterViewKind::Editor;
            mem.active_tab_uri = resource.map(|resource| resource.to_uri());
            layout.bump_epoch();
        }
        self.set_focused_target(FocusTarget::Editor);
        true
    }

    pub fn activate_center_tab_at(&self, index: usize) -> bool {
        let tabs = self.center_tabs();
        let Some(entry) = tabs.get(index) else {
            return false;
        };
        self.activate_center_tab(entry)
    }

    pub fn activate_next_center_tab(&self) -> Option<CenterTabEntry> {
        let _ = self.center_tabs();
        let current = self.active_center_tab()?;
        let next = self
            .ui_state
            .read()
            .ok()
            .and_then(|ui| ui.center_tabs.adjacent_tab(&current, 1))?;
        self.activate_center_tab(&next).then_some(next)
    }

    pub fn activate_prev_center_tab(&self) -> Option<CenterTabEntry> {
        let _ = self.center_tabs();
        let current = self.active_center_tab()?;
        let prev = self
            .ui_state
            .read()
            .ok()
            .and_then(|ui| ui.center_tabs.adjacent_tab(&current, -1))?;
        self.activate_center_tab(&prev).then_some(prev)
    }

    /// Closes any unified center tab (code document, Native Agent PTY tab, or special tab).
    ///
    /// **INVARIANT**: Closing a `CenterViewKind::Session` tab detaches UI ONLY and NEVER kills
    /// a running native coding-agent PTY (showing a subtle toast with `[Focus]` if still running).
    pub fn close_center_tab(&self, entry: &CenterTabEntry) -> bool {
        self.close_center_tab_inner(entry, true, true)
    }

    pub(crate) fn close_center_tab_inner(
        &self,
        entry: &CenterTabEntry,
        record_in_closed_stack: bool,
        notify_if_running_agent: bool,
    ) -> bool {
        let _ = self.center_tabs();
        let was_active = self.active_center_tab().as_ref() == Some(entry);

        match entry {
            CenterTabEntry::Document(doc_id) => {
                if record_in_closed_stack
                    && !self.doc_store.is_untitled(doc_id)
                    && let Some(buf_lock) = self.doc_store.get(doc_id)
                    && let Ok(buf) = buf_lock.read()
                {
                    self.push_closed_resource(buf.resource().clone());
                }
                let closed = self.doc_store.close(doc_id);
                if !closed {
                    return false;
                }
                let fallback = if let Ok(mut ui) = self.ui_state.write() {
                    if ui.preview_doc_id.as_ref() == Some(doc_id) {
                        ui.preview_doc_id = None;
                    }
                    ui.center_tabs
                        .remove(entry)
                        .and_then(|idx| ui.center_tabs.next_after_close(idx))
                } else {
                    None
                };
                if was_active {
                    self.apply_close_fallback(fallback);
                }
                self.notify_ui(UiRefreshEvent::EditorChanged);
                self.notify_ui(UiRefreshEvent::LayoutChanged);
                true
            }
            CenterTabEntry::Special(kind) => {
                let removed_idx = if let Ok(mut ui) = self.ui_state.write() {
                    let idx = ui.center_tabs.remove(entry);
                    if record_in_closed_stack && idx.is_some() {
                        ui.closed_tabs.push_special(kind.clone());
                    }
                    idx
                } else {
                    None
                };
                let Some(closed_idx) = removed_idx else {
                    return false;
                };

                if let CenterViewKind::Session { session_id } = kind {
                    if let Some(bridge) = self.webview_bridge() {
                        bridge.sync_viewport(WebviewViewportPayload {
                            session_id: session_id.clone(),
                            x: 0.0,
                            y: 0.0,
                            width: 0.0,
                            height: 0.0,
                            zoom: self.zoom_level(),
                            visible: false,
                        });
                    }
                    // Serialize detach with a subsequent reopen. A deferred detach can
                    // otherwise race a reattach of the same session.
                    let _ = self.block_on_rt(self.session_manager.detach_ui(session_id));
                    if self.session_manager.active_ui_session().as_ref() == Some(session_id) {
                        self.session_manager.set_active_ui_session(None);
                    }

                    if notify_if_running_agent {
                        let pty_running = self
                            .terminal_registry
                            .read()
                            .ok()
                            .and_then(|reg| {
                                let tid = reg.terminal_for_session(session_id)?;
                                reg.get(&tid)
                            })
                            .is_some_and(|t| t.running);
                        let webview_running = self
                            .webview_bridge()
                            .is_some_and(|b| b.active_webview_session_ids().contains(session_id));
                        if pty_running || webview_running {
                            let title = self
                                .cached_sessions()
                                .iter()
                                .find(|s| &s.id == session_id)
                                .map(|s| s.effective_title().to_owned())
                                .unwrap_or_else(|| "Agent session".to_owned());
                            if let Ok(mut ui) = self.ui_state.write() {
                                let nid = ui.next_notice_id();
                                ui.status_notice = Some(StatusNotice::session_still_running(
                                    nid,
                                    &title,
                                    session_id.clone(),
                                ));
                            }
                            self.cursor_signal.notify();
                            self.notify_ui(UiRefreshEvent::CursorStatusChanged);
                        }
                    }

                    if let Ok(mut ui) = self.ui_state.write()
                        && ui.active_center_session.as_ref() == Some(session_id)
                    {
                        ui.active_center_session = None;
                    }
                }

                let fallback = self
                    .ui_state
                    .read()
                    .ok()
                    .and_then(|ui| ui.center_tabs.next_after_close(closed_idx));
                if was_active {
                    self.apply_close_fallback(fallback);
                }
                self.persist_layout();
                self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
                self.notify_ui(UiRefreshEvent::EditorChanged);
                self.notify_ui(UiRefreshEvent::LayoutChanged);
                true
            }
        }
    }

    fn apply_close_fallback(&self, fallback: Option<CenterTabEntry>) {
        match fallback {
            Some(CenterTabEntry::Document(next_doc)) => {
                if self.set_active_document_tab(&next_doc) {
                    self.request_editor_focus();
                }
            }
            Some(CenterTabEntry::Special(next_kind)) => {
                let next_focus = match &next_kind {
                    CenterViewKind::Session { session_id } => {
                        if let Ok(mut ui) = self.ui_state.write() {
                            ui.active_center_session = Some(session_id.clone());
                        }
                        self.session_manager.set_active_ui_session(Some(session_id.clone()));
                        FocusTarget::AgentPtyTab
                    }
                    CenterViewKind::CloudHosts => {
                        if let Ok(mut ui) = self.ui_state.write() {
                            ui.active_center_session = None;
                        }
                        FocusTarget::CloudHosts
                    }
                    CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                        if let Ok(mut ui) = self.ui_state.write() {
                            ui.active_center_session = None;
                        }
                        FocusTarget::Multibuffer
                    }
                    _ => {
                        if let Ok(mut ui) = self.ui_state.write() {
                            ui.active_center_session = None;
                        }
                        FocusTarget::Workbench
                    }
                };
                if let Ok(mut layout) = self.layout.write() {
                    layout.active_memory_mut().active_center_view = next_kind;
                    layout.bump_epoch();
                }
                self.request_focus(next_focus);
                if next_focus == FocusTarget::AgentPtyTab {
                    self.notify_ui(UiRefreshEvent::SessionChanged);
                }
            }
            None => {
                if let Ok(mut ui) = self.ui_state.write() {
                    ui.active_center_session = None;
                }
                if let Ok(mut layout) = self.layout.write() {
                    let mem = layout.active_memory_mut();
                    mem.active_center_view = CenterViewKind::Editor;
                    mem.active_tab_uri = None;
                    layout.bump_epoch();
                }
                self.set_focused_target(FocusTarget::Workbench);
            }
        }
    }

    pub fn close_doc_tab(&self, doc_id: &DocumentId) -> bool {
        self.close_center_tab(&CenterTabEntry::Document(doc_id.clone()))
    }

    pub fn close_special_tab(&self, kind: CenterViewKind) {
        if let Some(entry) = CenterTabEntry::special(kind) {
            let _ = self.close_center_tab(&entry);
        }
    }

    /// Drag-reorders ANY tab (code document, Agent PTY, or special tab) from index `from` to `to`
    /// in the unified center tab bar (fixing VIS-09), syncing relative code-tab order to `DocumentStore`.
    pub fn reorder_center_tab(&self, from: usize, to: usize) -> bool {
        let _ = self.center_tabs();
        let (changed, doc_order) = if let Ok(mut ui) = self.ui_state.write() {
            let moved = ui.center_tabs.reorder(from, to);
            let docs = ui.center_tabs.document_tabs();
            (moved, docs)
        } else {
            return false;
        };
        if !changed {
            return false;
        }
        for (idx, doc_id) in doc_order.iter().enumerate() {
            let _ = self.doc_store.reorder_tab(doc_id, idx);
        }
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        true
    }

    /// Reopens the most recently closed center tab (`⇧⌘T`).
    pub fn reopen_closed_tab(&self) -> bool {
        let popped = self
            .ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.closed_tabs.pop());
        let Some(entry) = popped else {
            return false;
        };
        match entry {
            ClosedTabEntry::Resource(resource) => {
                if resource.is_local() {
                    self.open_file(Path::new(&resource.path)).is_ok()
                } else {
                    self.open_remote_resource_at_line(resource, None, None);
                    true
                }
            }
            ClosedTabEntry::Special(CenterViewKind::Session { session_id }) => {
                self.open_session_in_center(session_id);
                true
            }
            ClosedTabEntry::Special(kind) => {
                self.open_special_tab(kind);
                true
            }
        }
    }

    pub fn push_closed_resource(&self, resource: ResourceId) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.closed_tabs.push_resource(resource);
        }
    }

    pub fn pop_closed_resource(&self) -> Option<ResourceId> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.closed_tabs.pop_resource())
    }

    pub fn push_closed_tab(&self, path: PathBuf) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.closed_tabs.push_local_path(path);
        }
    }

    pub fn pop_closed_tab(&self) -> Option<PathBuf> {
        self.ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.closed_tabs.pop_local_path())
    }

    // -------------------------------------------------------------------------
    // Back / Forward Navigation History (`⌃-` / `⌃⇧-`)
    // -------------------------------------------------------------------------

    pub fn current_nav_location(&self) -> Option<NavLocation> {
        match self.active_center_view() {
            CenterViewKind::Editor => {
                let doc_id = self.doc_store.active_document()?;
                if self.doc_store.is_untitled(&doc_id) {
                    return None;
                }
                let buf_lock = self.doc_store.get(&doc_id)?;
                let buf = buf_lock.read().ok()?;
                let resource = buf.resource();
                if resource.path.trim().is_empty() {
                    return None;
                }
                let (line, col) = self
                    .ui_state
                    .read()
                    .ok()
                    .map(|ui| (Some(ui.cursor_status.line), Some(ui.cursor_status.col)))
                    .unwrap_or((None, None));
                if resource.is_local() {
                    Some(NavLocation::File {
                        path: PathBuf::from(&resource.path),
                        line_1based: line,
                        col_1based: col,
                    })
                } else {
                    Some(NavLocation::RemoteFile {
                        resource: resource.clone(),
                        line_1based: line,
                        col_1based: col,
                    })
                }
            }
            other => Some(NavLocation::Special(other)),
        }
    }

    pub(crate) fn record_nav_before_transition(&self, target: &NavLocation) {
        let Some(prev) = self.current_nav_location() else {
            return;
        };
        if let Ok(mut ui) = self.ui_state.write() {
            ui.navigation.record_transition(prev, target);
        }
    }

    pub fn can_navigate_back(&self) -> bool {
        self.ui_state
            .read()
            .map(|ui| ui.navigation.can_go_back())
            .unwrap_or(false)
    }

    pub fn can_navigate_forward(&self) -> bool {
        self.ui_state
            .read()
            .map(|ui| ui.navigation.can_go_forward())
            .unwrap_or(false)
    }

    pub fn navigate_back(&self) -> bool {
        let curr = self.current_nav_location();
        let target = self
            .ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.navigation.go_back(curr));
        let Some(target) = target else {
            return false;
        };
        self.apply_nav_location(target)
    }

    pub fn navigate_forward(&self) -> bool {
        let curr = self.current_nav_location();
        let target = self
            .ui_state
            .write()
            .ok()
            .and_then(|mut ui| ui.navigation.go_forward(curr));
        let Some(target) = target else {
            return false;
        };
        self.apply_nav_location(target)
    }

    fn apply_nav_location(&self, loc: NavLocation) -> bool {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.navigation.set_suppressed(true);
        }
        let ok = match loc {
            NavLocation::File {
                path,
                line_1based,
                col_1based,
            } => {
                if let Some(col) = col_1based
                    && let Ok(mut ui) = self.ui_state.write()
                {
                    ui.cursor_status.pending_jump_col = Some(col);
                }
                self.open_file_at_line(&path, line_1based).is_ok()
            }
            NavLocation::RemoteFile {
                resource,
                line_1based,
                col_1based,
            } => {
                self.open_remote_resource_at_line(resource, line_1based, col_1based);
                true
            }
            NavLocation::Special(CenterViewKind::Session { session_id }) => {
                self.open_session_in_center(session_id);
                true
            }
            NavLocation::Special(kind) => {
                self.open_special_tab(kind);
                true
            }
        };
        if let Ok(mut ui) = self.ui_state.write() {
            ui.navigation.set_suppressed(false);
        }
        ok
    }
}
