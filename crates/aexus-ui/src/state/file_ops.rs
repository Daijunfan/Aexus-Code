//! Code document open, preview-tab promotion, untitled creation, remote SFTP open, and save ops.

use std::path::Path;
use std::sync::atomic::Ordering;

use aexus_contract::{CenterViewKind, DocRevision, DocumentId, ResourceId};
use aexus_doc::RasterImageFormat;

use super::context::WorkbenchContext;
use super::navigation::{CenterTabEntry, NavLocation};
use super::signals::{FocusTarget, UiRefreshEvent};

/// Result of a remote save, reconciled on the GPUI thread before closing a tab.
pub(super) struct RemoteSaveCompletion {
    doc_id: DocumentId,
    resource: ResourceId,
    revision: DocRevision,
    bytes: Vec<u8>,
    close_after: bool,
    result: Result<(), String>,
}

impl WorkbenchContext {
    /// Unified local file opener supporting permanent or Preview Tab mode and optional 1-based line jump.
    pub fn open_file_tab(
        &self,
        path: &Path,
        preview: bool,
        line_1based: Option<usize>,
    ) -> Result<DocumentId, String> {
        if preview && line_1based.is_none() {
            self.open_file_preview(path)
        } else {
            self.open_file_at_line(path, line_1based)
        }
    }

    /// Opens a local file as a permanent ("Kept Open") tab, activates it, and focuses the editor.
    pub fn open_file(&self, path: &Path) -> Result<DocumentId, String> {
        self.open_file_at_line(path, None)
    }

    /// Opens a local file as a permanent tab, optionally jumping to `line_1based`.
    pub fn open_file_at_line(
        &self,
        path: &Path,
        line_1based: Option<usize>,
    ) -> Result<DocumentId, String> {
        let col_1based = self
            .ui_state
            .read()
            .ok()
            .and_then(|ui| ui.cursor_status.pending_jump_col);
        self.record_nav_before_transition(&NavLocation::File {
            path: path.to_path_buf(),
            line_1based,
            col_1based,
        });

        let doc_id = self
            .doc_store
            .open_local(path)
            .map_err(|err| err.to_string())?;
        let _ = self.doc_store.set_pinned(&doc_id, true);
        let _ = self.doc_store.set_active(&doc_id);

        if let Ok(mut ui) = self.ui_state.write() {
            if ui.preview_doc_id.as_ref() == Some(&doc_id) {
                ui.preview_doc_id = None;
            }
            ui.active_center_session = None;
            ui.center_tabs.ensure(CenterTabEntry::Document(doc_id.clone()));
        }

        let resource = ResourceId::local(path.to_string_lossy().into_owned());
        self.select_workspace_for_file(&resource);
        let uri = resource.to_uri();
        if let Some(line) = line_1based {
            self.set_jump_to_line_request(doc_id.clone(), line);
        }
        self.focus_editor_seq.fetch_add(1, Ordering::Relaxed);
        self.set_focused_target(FocusTarget::Editor);
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            mem.active_center_view = CenterViewKind::Editor;
            mem.active_tab_uri = Some(uri);
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        Ok(doc_id)
    }

    /// Opens a local file in VS Code Preview Tab mode (single-click in Explorer) without stealing
    /// keyboard focus away from the sidebar, replacing any existing clean unpinned preview tab in place.
    pub fn open_file_preview(&self, path: &Path) -> Result<DocumentId, String> {
        let resource = ResourceId::local(path.to_string_lossy().into_owned());
        self.record_nav_before_transition(&NavLocation::File {
            path: path.to_path_buf(),
            line_1based: None,
            col_1based: None,
        });

        if let Some(existing_id) = self.doc_store.find_by_resource(&resource) {
            let _ = self.doc_store.set_active(&existing_id);
            if let Ok(mut ui) = self.ui_state.write() {
                ui.active_center_session = None;
                ui.center_tabs
                    .ensure(CenterTabEntry::Document(existing_id.clone()));
            }
            let uri = resource.to_uri();
            if let Ok(mut layout) = self.layout.write() {
                let mem = layout.active_memory_mut();
                mem.active_center_view = CenterViewKind::Editor;
                mem.active_tab_uri = Some(uri);
                layout.bump_epoch();
            }
            self.persist_layout();
            self.notify_ui(UiRefreshEvent::EditorChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
            return Ok(existing_id);
        }

        let old_preview = self.doc_store.preview_document();
        let doc_id = self
            .doc_store
            .open_local_preview(path)
            .map_err(|err| err.to_string())?;
        let _ = self.doc_store.set_active(&doc_id);
        let new_preview = self.doc_store.preview_document();

        if let Ok(mut ui) = self.ui_state.write() {
            ui.active_center_session = None;
            ui.center_tabs
                .replace_document_or_ensure(old_preview.as_ref(), doc_id.clone());
            ui.preview_doc_id = new_preview;
        }

        let uri = resource.to_uri();
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            mem.active_center_view = CenterViewKind::Editor;
            mem.active_tab_uri = Some(uri);
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        Ok(doc_id)
    }

    /// Creates a new untitled document (`⌘N`), appends it to the unified center tab bar, and focuses editor.
    pub fn open_untitled_tab(&self) -> DocumentId {
        let doc_id = self.doc_store.open_untitled();
        if let Ok(mut ui) = self.ui_state.write() {
            ui.active_center_session = None;
            ui.center_tabs.ensure(CenterTabEntry::Document(doc_id.clone()));
        }
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            mem.active_center_view = CenterViewKind::Editor;
            mem.active_tab_uri = None;
            layout.bump_epoch();
        }
        self.focus_editor_seq.fetch_add(1, Ordering::Relaxed);
        self.set_focused_target(FocusTarget::Editor);
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        doc_id
    }

    /// Pins an unpinned preview tab (`Keep Open` / double-click), turning its title upright.
    pub fn pin_tab(&self, doc_id: &DocumentId) {
        let _ = self.doc_store.pin_document(doc_id);
        if let Ok(mut ui) = self.ui_state.write()
            && ui.preview_doc_id.as_ref() == Some(doc_id)
        {
            ui.preview_doc_id = None;
        }
        self.notify_ui(UiRefreshEvent::EditorChanged);
    }

    /// Opens (or activates if already loaded) a remote SFTP [`ResourceId`] in the center editor.
    pub fn open_remote_resource_at_line(
        &self,
        resource: ResourceId,
        line_1based: Option<usize>,
        col_1based: Option<usize>,
    ) {
        if resource.is_local() {
            if let Some(col) = col_1based
                && let Ok(mut ui) = self.ui_state.write()
            {
                ui.cursor_status.pending_jump_col = Some(col);
            }
            let _ = self.open_file_at_line(Path::new(&resource.path), line_1based);
            return;
        }

        self.record_nav_before_transition(&NavLocation::RemoteFile {
            resource: resource.clone(),
            line_1based,
            col_1based,
        });

        if let Some(existing_id) = self.doc_store.find_by_resource(&resource) {
            let _ = self.doc_store.set_pinned(&existing_id, true);
            let _ = self.doc_store.set_active(&existing_id);
            self.select_workspace_for_file(&resource);
            if let Ok(mut ui) = self.ui_state.write() {
                if let Some(col) = col_1based {
                    ui.cursor_status.pending_jump_col = Some(col);
                }
                ui.active_center_session = None;
                ui.center_tabs
                    .ensure(CenterTabEntry::Document(existing_id.clone()));
            }
            if let Some(line) = line_1based {
                self.set_jump_to_line_request(existing_id, line);
            }
            let uri = resource.to_uri();
            if let Ok(mut layout) = self.layout.write() {
                let mem = layout.active_memory_mut();
                mem.active_center_view = CenterViewKind::Editor;
                mem.active_tab_uri = Some(uri);
                layout.bump_epoch();
            }
            self.persist_layout();
            self.request_editor_focus();
            self.notify_ui(UiRefreshEvent::LayoutChanged);
            return;
        }

        if let Some(format) = RasterImageFormat::from_path(&resource.path) {
            let doc = self.doc_store.open_image(resource, format, false);
            let entry = CenterTabEntry::Document(doc);
            if let Ok(mut ui) = self.ui_state.write() {
                ui.center_tabs.ensure(entry.clone());
            }
            self.activate_center_tab(&entry);
            return;
        }

        let this = self.clone();
        self.tokio_rt.spawn(async move {
            match this.remote_service.read_text(&resource).await {
                Ok(content) => {
                    this.select_workspace_for_file(&resource);
                    let uri = resource.to_uri();
                    let doc_id = this.doc_store.open_with_content(resource, content);
                    let _ = this.doc_store.set_pinned(&doc_id, true);
                    let _ = this.doc_store.set_active(&doc_id);
                    if let Ok(mut ui) = this.ui_state.write() {
                        if let Some(col) = col_1based {
                            ui.cursor_status.pending_jump_col = Some(col);
                        }
                        ui.active_center_session = None;
                        ui.center_tabs
                            .ensure(CenterTabEntry::Document(doc_id.clone()));
                    }
                    if let Some(line) = line_1based {
                        this.set_jump_to_line_request(doc_id, line);
                    }
                    if let Ok(mut layout) = this.layout.write() {
                        let mem = layout.active_memory_mut();
                        mem.active_center_view = CenterViewKind::Editor;
                        mem.active_tab_uri = Some(uri);
                        layout.bump_epoch();
                        let _ = this.store.save_layout_state_async(&layout);
                    }
                    this.focus_editor_seq.fetch_add(1, Ordering::Relaxed);
                    this.set_focused_target(FocusTarget::Editor);
                    this.notify_ui(UiRefreshEvent::EditorChanged);
                    this.notify_ui(UiRefreshEvent::LayoutChanged);
                }
                Err(err) => {
                    this.set_status_notice(format!("Failed to open remote file: {err}"), true);
                }
            }
        });
    }

    /// Saves an open document whether local (`file://`) or remote SFTP (`aexus-ssh://`).
    pub fn save_document_async(&self, doc_id: DocumentId, force: bool) {
        let Some(buf_lock) = self.doc_store.get(&doc_id) else {
            return;
        };
        let resource = match buf_lock.read() {
            Ok(buf) if buf.image_format().is_some() => return,
            Ok(buf) => buf.resource().clone(),
            Err(_) => return,
        };
        if resource.is_local() {
            let outcome = self.doc_store.save_local(&doc_id, force);
            if outcome.ok {
                self.pin_tab(&doc_id);
                self.notify_ui(UiRefreshEvent::EditorChanged);
                self.notify_ui(UiRefreshEvent::ReviewChanged);
            } else if let Some(err) = outcome.error {
                self.set_status_notice(err, true);
            }
            return;
        }
        self.queue_remote_document_save(doc_id, false);
    }

    /// Save a remote document without discarding its tab until the write succeeds
    /// and the exact saved revision is still current.
    pub fn save_remote_document_and_close_async(&self, doc_id: DocumentId) {
        self.queue_remote_document_save(doc_id, true);
    }

    fn queue_remote_document_save(&self, doc_id: DocumentId, close_after: bool) {
        let Some(buf_lock) = self.doc_store.get(&doc_id) else {
            return;
        };
        let (resource, revision, bytes) = match buf_lock.read() {
            Ok(buf) if !buf.resource().is_local() && buf.image_format().is_none() => {
                (buf.resource().clone(), buf.revision(), buf.to_disk_bytes())
            }
            _ => return,
        };
        let started = self
            .ui_state
            .write()
            .ok()
            .is_some_and(|mut ui| ui.remote_saves_in_flight.insert(resource.clone()));
        if !started {
            self.set_status_notice("A save is already in progress for this remote file; its tab remains open.", false);
            return;
        }

        let this = self.clone();
        self.tokio_rt.spawn(async move {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            let result = this
                .remote_service
                .write_text(&resource, &text)
                .await
                .map_err(|err| err.to_string());
            if let Ok(mut ui) = this.ui_state.write() {
                ui.pending_remote_save_completions.push(RemoteSaveCompletion {
                    doc_id,
                    resource,
                    revision,
                    bytes,
                    close_after,
                    result,
                });
            }
            this.notify_ui(UiRefreshEvent::EditorChanged);
        });
    }

    /// Drain remote save results on the GPUI thread, where editor actions and
    /// tab closing are serialized. Never hold a UI-state lock across doc ops.
    pub fn finish_pending_remote_document_saves(&self) {
        let completions = self
            .ui_state
            .write()
            .map(|mut ui| std::mem::take(&mut ui.pending_remote_save_completions))
            .unwrap_or_default();

        for completion in completions {
            let RemoteSaveCompletion { doc_id, resource, revision, bytes, close_after, result } =
                completion;
            if let Ok(mut ui) = self.ui_state.write() {
                ui.remote_saves_in_flight.remove(&resource);
            }
            if let Err(err) = result {
                self.set_status_notice(format!("Failed to save remote file: {err}"), true);
                continue;
            }
            let Some(buf_lock) = self.doc_store.get(&doc_id) else {
                continue;
            };
            let matches_snapshot = buf_lock.read().ok().is_some_and(|buf| {
                buf.resource() == &resource
                    && buf.revision() == revision
                    && buf.to_disk_bytes() == bytes
            });
            if !matches_snapshot {
                self.set_status_notice("Remote snapshot saved; newer edits remain unsaved.", false);
                continue;
            }
            let saved = self
                .doc_store
                .mark_remote_saved(&doc_id, &bytes)
                .is_some_and(|outcome| outcome.ok);
            let still_current = buf_lock.read().ok().is_some_and(|buf| {
                buf.resource() == &resource
                    && buf.revision() == revision
                    && !buf.is_dirty()
            });
            if !saved || !still_current {
                self.set_status_notice("Remote snapshot saved; newer edits remain unsaved.", false);
                continue;
            }
            self.pin_tab(&doc_id);
            if close_after {
                let _ = self.close_doc_tab(&doc_id);
            }
            self.notify_ui(UiRefreshEvent::ReviewChanged);
        }
    }

    /// Saves all dirty non-untitled open documents across both local disk and remote SFTP.
    pub fn save_all_documents_async(&self) {
        let local_outcomes = self.doc_store.save_all();
        for outcome in &local_outcomes {
            if outcome.ok
                && let Some(doc_id) = self.doc_store.find_by_resource(&outcome.resource)
            {
                self.pin_tab(&doc_id);
            }
        }
        let dirty_remote_ids: Vec<DocumentId> = self
            .doc_store
            .tabs_snapshot()
            .iter()
            .filter(|t| {
                t.dirty && !t.resource.is_local() && !self.doc_store.is_untitled(&t.document_id)
            })
            .map(|t| t.document_id.clone())
            .collect();
        for doc_id in dirty_remote_ids {
            self.pin_tab(&doc_id);
            self.save_document_async(doc_id, false);
        }
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::ReviewChanged);
    }
}
