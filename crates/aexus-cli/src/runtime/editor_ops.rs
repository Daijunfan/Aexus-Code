use std::path::Path;

use aexus_contract::{
    CenterViewKind, ContextChip, ContextChipKind, DocumentId, IpcCommand, ResourceId,
    SaveFileOutcome,
};
use aexus_doc::{DocError, RasterImageFormat};
use aexus_fs::read_file_string;
use aexus_review::{MultibufferSession, collect_git_diff};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{AexusRuntime, RuntimeUiEvent, to_json};

const MAX_CLOSED_DOC_HISTORY: usize = 64;

impl AexusRuntime {
    pub(super) async fn exec_editor(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            IpcCommand::EditorListTabs => {
                let tabs = self.docs.list_tabs();
                to_json(&tabs)
            }

            IpcCommand::EditorOpen {
                resource,
                line,
                column,
            } => {
                let doc_id = if let Some(existing) = self.docs.find_by_resource(&resource) {
                    existing
                } else if resource.is_local() {
                    self.docs
                        .open_local(&resource.path)
                        .map_err(|e| e.to_string())?
                } else if let Some(format) = RasterImageFormat::from_path(&resource.path) {
                    self.docs.open_image(resource.clone(), format, false)
                } else {
                    let content = self
                        .remote
                        .read_text(&resource)
                        .await
                        .map_err(|e| e.to_string())?;
                    self.docs.open_with_content(resource.clone(), content)
                };

                self.docs.pin_document(&doc_id);
                self.docs.set_active(&doc_id);
                if let Ok(mut col_slot) = self.jump_to_col_request.write() {
                    *col_slot = column.map(|c| c.max(1));
                }
                if (line.is_some() || column.is_some())
                    && let Ok(mut jump) = self.jump_to_line_request.write()
                {
                    *jump = Some((doc_id.clone(), line.unwrap_or(1).max(1)));
                }
                self.focus_editor_seq
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    layout.active_memory_mut().active_tab_uri = Some(resource.to_uri());
                    layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
                    self.persist_layout(&layout);
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::LayoutChanged);

                let tab = self
                    .docs
                    .list_tabs()
                    .into_iter()
                    .find(|t| t.document_id == doc_id);
                Ok(json!({
                    "document_id": doc_id,
                    "tab": tab,
                    "line": line,
                    "column": column,
                }))
            }

            IpcCommand::EditorClose { document_id } => {
                let resolved_id = self
                    .resolve_open_document(document_id.as_str())
                    .ok_or_else(|| format!("document not found: {document_id}"))?;
                self.record_closed_document(&resolved_id);
                let closed = self.docs.close(&resolved_id);
                if !closed {
                    return Err(format!("document not found: {document_id}"));
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                Ok(json!({ "closed": true, "document_id": resolved_id }))
            }

            IpcCommand::EditorCloseAll => {
                let tabs = self.docs.list_tabs();
                let mut closed_ids = Vec::with_capacity(tabs.len());
                for tab in tabs {
                    self.record_closed_document(&tab.document_id);
                    if self.docs.close(&tab.document_id) {
                        closed_ids.push(tab.document_id);
                    }
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                Ok(json!({
                    "closed_count": closed_ids.len(),
                    "closed_ids": closed_ids,
                }))
            }

            IpcCommand::EditorReopenClosed => {
                let resource = {
                    let mut stack = self
                        .closed_doc_stack
                        .write()
                        .unwrap_or_else(|e| e.into_inner());
                    stack.pop()
                }
                .ok_or_else(|| "no recently closed document to reopen".to_owned())?;

                let doc_id = if let Some(existing) = self.docs.find_by_resource(&resource) {
                    existing
                } else if resource.is_local() {
                    self.docs
                        .open_local(&resource.path)
                        .map_err(|e| e.to_string())?
                } else if let Some(format) = RasterImageFormat::from_path(&resource.path) {
                    self.docs.open_image(resource.clone(), format, false)
                } else {
                    let content = self
                        .remote
                        .read_text(&resource)
                        .await
                        .map_err(|e| e.to_string())?;
                    self.docs.open_with_content(resource.clone(), content)
                };
                self.docs.pin_document(&doc_id);
                self.docs.set_active(&doc_id);
                {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    layout.active_memory_mut().active_tab_uri = Some(resource.to_uri());
                    layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
                    self.persist_layout(&layout);
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::LayoutChanged);

                let tab = self
                    .docs
                    .list_tabs()
                    .into_iter()
                    .find(|t| t.document_id == doc_id);
                Ok(json!({
                    "reopened": true,
                    "document_id": doc_id,
                    "resource": resource,
                    "tab": tab,
                }))
            }

            IpcCommand::EditorNewUntitled { name, content } => {
                let doc_id = match name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(custom_name) => {
                        let res = ResourceId::local(custom_name);
                        let id = self
                            .docs
                            .open_with_content(res, content.unwrap_or_default());
                        self.docs.pin_document(&id);
                        self.docs.set_active(&id);
                        id
                    }
                    None => {
                        let id = self.docs.open_untitled();
                        if let Some(text) = content
                            && !text.is_empty()
                        {
                            let _ = self.docs.edit(&id, 0..0, &text);
                        }
                        id
                    }
                };
                let tab = self
                    .docs
                    .list_tabs()
                    .into_iter()
                    .find(|t| t.document_id == doc_id);
                {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    if let Some(ref t) = tab {
                        layout.active_memory_mut().active_tab_uri = Some(t.resource.to_uri());
                    }
                    layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
                    self.persist_layout(&layout);
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::LayoutChanged);
                Ok(json!({
                    "document_id": doc_id,
                    "tab": tab,
                }))
            }

            IpcCommand::EditorRead { resource } => {
                let target_str = if resource.is_local() {
                    resource.path.clone()
                } else {
                    resource.to_uri()
                };
                if let Some(doc_id) = self.resolve_open_document(&target_str) {
                    let lock = self
                        .docs
                        .get(&doc_id)
                        .ok_or_else(|| format!("document disappeared: {doc_id}"))?;
                    let (actual_resource, content) = {
                        let buf = lock.read().unwrap_or_else(|e| e.into_inner());
                        if buf.image_format().is_some() {
                            return Err(DocError::ReadOnlyImage(buf.resource().clone()).to_string());
                        }
                        (buf.resource().clone(), buf.text())
                    };
                    return Ok(json!({
                        "document_id": doc_id,
                        "resource": actual_resource,
                        "content": content,
                    }));
                }

                let content = if resource.is_local() {
                    if Uuid::parse_str(resource.path.trim()).is_ok()
                        && !Path::new(resource.path.trim()).exists()
                    {
                        return Err(format!("document not found: {}", resource.path));
                    }
                    read_file_string(&resource.path).map_err(|e| e.to_string())?
                } else {
                    self.remote
                        .read_text(&resource)
                        .await
                        .map_err(|e| e.to_string())?
                };
                Ok(json!({
                    "resource": resource,
                    "content": content,
                }))
            }

            IpcCommand::EditorWrite { resource, content } => {
                let target_str = if resource.is_local() {
                    resource.path.clone()
                } else {
                    resource.to_uri()
                };
                let doc_id = if let Some(existing) = self.resolve_open_document(&target_str) {
                    existing
                } else if !looks_like_open_on_demand_path(&resource) {
                    return Err(format!("document not found: {target_str}"));
                } else if resource.is_local() && Path::new(&resource.path).exists() {
                    self.docs
                        .open_local(&resource.path)
                        .map_err(|e| e.to_string())?
                } else {
                    self.docs.open_with_content(resource.clone(), "")
                };

                let (len_bytes, actual_resource) = {
                    let lock = self
                        .docs
                        .get(&doc_id)
                        .ok_or_else(|| format!("document not found: {doc_id}"))?;
                    let buf = lock.read().unwrap_or_else(|e| e.into_inner());
                    (buf.len_bytes(), buf.resource().clone())
                };
                let revision = self
                    .docs
                    .edit(&doc_id, 0..len_bytes, &content)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::EditorChanged);
                Ok(json!({
                    "document_id": doc_id,
                    "resource": actual_resource,
                    "revision": revision,
                    "dirty": true,
                }))
            }

            IpcCommand::EditorSave { document_id, force } => {
                let target_id = match document_id {
                    Some(ref target) => self
                        .resolve_open_document(target.as_str())
                        .ok_or_else(|| format!("document not found: {target}"))?,
                    None => self
                        .docs
                        .active_document()
                        .ok_or_else(|| "no active document to save".to_owned())?,
                };
                let outcome = self.save_document_by_id(&target_id, force).await;
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::ReviewChanged);
                to_json(&outcome)
            }

            IpcCommand::EditorSaveAll => {
                let mut outcomes = self.docs.save_all();
                let dirty_remote_ids: Vec<DocumentId> = self
                    .docs
                    .list_tabs()
                    .into_iter()
                    .filter(|t| t.dirty && !t.resource.is_local())
                    .map(|t| t.document_id)
                    .collect();
                for id in dirty_remote_ids {
                    outcomes.push(self.save_document_by_id(&id, false).await);
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::ReviewChanged);
                to_json(&outcomes)
            }

            IpcCommand::EditorOpenMultibuffer { slices } => {
                // Structural Fix #3: preload remote resources into shared DocumentStore.
                for slice in &slices {
                    if !slice.resource.is_local()
                        && self.docs.find_by_resource(&slice.resource).is_none()
                    {
                        let content = self
                            .remote
                            .read_text(&slice.resource)
                            .await
                            .map_err(|e| e.to_string())?;
                        self.docs
                            .open_with_content(slice.resource.clone(), content);
                    }
                }
                let session = MultibufferSession::open((*self.docs).clone(), &slices)
                    .map_err(|e| e.to_string())?;
                let summary = json!({
                    "file_count": session.file_order().len(),
                    "excerpt_count": session.excerpts().len(),
                    "row_count": session.rows().len(),
                    "rows": session.rows(),
                });
                *self.multibuffer.write().unwrap_or_else(|e| e.into_inner()) = Some(session);
                {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    layout.active_memory_mut().active_center_view = CenterViewKind::Multibuffer;
                    layout.bump_epoch();
                    self.persist_layout(&layout);
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::LayoutChanged);
                Ok(summary)
            }

            IpcCommand::EditorSaveMultibuffer => {
                let dirty_doc_ids: Vec<DocumentId> = {
                    let guard = self.multibuffer.read().unwrap_or_else(|e| e.into_inner());
                    let session = guard
                        .as_ref()
                        .ok_or_else(|| "no active multibuffer session".to_owned())?;
                    session
                        .file_order()
                        .iter()
                        .filter(|doc_id| {
                            self.docs.get(doc_id).is_some_and(|lock| {
                                lock.read().unwrap_or_else(|e| e.into_inner()).is_dirty()
                            })
                        })
                        .cloned()
                        .collect()
                };
                let mut outcomes = Vec::with_capacity(dirty_doc_ids.len());
                for doc_id in &dirty_doc_ids {
                    outcomes.push(self.save_document_by_id(doc_id, false).await);
                }
                if let Some(session) = self
                    .multibuffer
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_mut()
                {
                    session.refresh();
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::ReviewChanged);
                to_json(&outcomes)
            }

            IpcCommand::EditorDiff { root, scope } => {
                if !root.is_local() {
                    return Err(format!(
                        "git diff is only supported for local repositories: {}",
                        root.to_uri()
                    ));
                }
                let path = root.path.clone();
                let diffs = tokio::task::spawn_blocking(move || collect_git_diff(&path, scope))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                let reviewed_hunks: Vec<_> = {
                    let basket = self
                        .review_basket
                        .read()
                        .unwrap_or_else(|e| e.into_inner());
                    diffs
                        .iter()
                        .flat_map(|d| d.to_hunk_summaries(|id| basket.is_reviewed(id)))
                        .collect()
                };
                Ok(json!({
                    "files": diffs,
                    "hunks": reviewed_hunks,
                }))
            }

            IpcCommand::EditorMarkHunkReviewed { hunk_id, reviewed } => {
                {
                    let mut basket = self
                        .review_basket
                        .write()
                        .unwrap_or_else(|e| e.into_inner());
                    if reviewed {
                        basket.mark_reviewed(hunk_id.clone());
                    } else {
                        basket.unmark_reviewed(&hunk_id);
                    }
                }
                let resource = self
                    .workspaces
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .iter()
                    .find(|w| w.active)
                    .map(|w| w.root.clone())
                    .unwrap_or_else(|| ResourceId::local("."));
                let _ = self.store.set_review_hunk(&resource, &hunk_id, reviewed);
                self.emit(RuntimeUiEvent::ReviewChanged);
                Ok(json!({
                    "hunk_id": hunk_id,
                    "reviewed": reviewed,
                }))
            }

            IpcCommand::EditorAddReviewNote {
                resource,
                hunk_id,
                line,
                body,
            } => {
                let note = {
                    let mut basket = self
                        .review_basket
                        .write()
                        .unwrap_or_else(|e| e.into_inner());
                    basket.add_note(resource, hunk_id, line, body)
                };
                self.store
                    .upsert_review_note(&note)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::ReviewChanged);
                to_json(&note)
            }

            IpcCommand::EditorListReviewNotes => {
                let notes = self
                    .review_basket
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .list_notes()
                    .to_vec();
                to_json(&notes)
            }

            IpcCommand::EditorRemoveReviewNote { note_id } => {
                let removed = self
                    .review_basket
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove_note(&note_id)
                    .ok_or_else(|| format!("review note not found: {note_id}"))?;
                let _ = self.store.delete_review_note(&note_id);
                self.emit(RuntimeUiEvent::ReviewChanged);
                to_json(&removed)
            }

            IpcCommand::EditorSendReviewBasket { session_id } => {
                let markdown = self
                    .review_basket
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .export_markdown(None);
                let chip = ContextChip {
                    id: format!("review-basket-{}", Uuid::new_v4()),
                    label: "Review Basket".to_owned(),
                    kind: ContextChipKind::DiffReviewBasket,
                    payload: markdown.clone(),
                };

                if let Some(sid) = session_id {
                    // Structural Fix #5: attaching review basket chip NEVER auto-sends!
                    let summary = self
                        .sessions
                        .attach_context_chip(&sid, chip.clone())
                        .await
                        .map_err(|e| e.to_string())?;
                    let summary = self.enrich_session_summary(summary);
                    let _ = self.store.upsert_session(&summary);
                    self.emit(RuntimeUiEvent::SessionChanged);
                    Ok(json!({
                        "session_id": sid,
                        "attached": true,
                        "chip": chip,
                        "markdown": markdown,
                    }))
                } else {
                    Ok(json!({
                        "session_id": null,
                        "attached": false,
                        "chip": chip,
                        "markdown": markdown,
                    }))
                }
            }

            other => Err(format!("unhandled editor command: {other:?}")),
        }
    }

    fn record_closed_document(&self, doc_id: &DocumentId) {
        if self.docs.is_untitled(doc_id) {
            return;
        }
        let Some(lock) = self.docs.get(doc_id) else {
            return;
        };
        let Ok(buf) = lock.read() else {
            return;
        };
        let resource = buf.resource().clone();
        if let Ok(mut stack) = self.closed_doc_stack.write() {
            stack.retain(|r| r != &resource);
            stack.push(resource);
            if stack.len() > MAX_CLOSED_DOC_HISTORY {
                let overflow = stack.len() - MAX_CLOSED_DOC_HISTORY;
                stack.drain(0..overflow);
            }
        }
    }

    /// Resolves an open document symmetrically from either a `DocumentId`, a `file://` /
    /// `aexus-ssh://` URI, or a local file path.
    fn resolve_open_document(&self, target: &str) -> Option<DocumentId> {
        let trimmed = target.trim();
        if trimmed.is_empty() {
            return None;
        }
        let candidate_id = DocumentId::new(trimmed);
        if self.docs.get(&candidate_id).is_some() {
            return Some(candidate_id);
        }
        let resource = if trimmed.starts_with("file://") || trimmed.starts_with("aexus-ssh://") {
            ResourceId::from_uri(trimmed).ok()?
        } else {
            ResourceId::local(trimmed)
        };
        if let Some(doc_id) = self.docs.find_by_resource(&resource) {
            return Some(doc_id);
        }
        if resource.is_local()
            && let Ok(canon) = std::fs::canonicalize(&resource.path)
        {
            let canon_res = ResourceId::local(canon.to_string_lossy().into_owned());
            if let Some(doc_id) = self.docs.find_by_resource(&canon_res) {
                return Some(doc_id);
            }
        }
        None
    }

    async fn save_document_by_id(&self, doc_id: &DocumentId, force: bool) -> SaveFileOutcome {
        let Some(lock) = self.docs.get(doc_id) else {
            return SaveFileOutcome {
                resource: ResourceId::local(""),
                ok: false,
                error: Some(format!("document not found: {doc_id}")),
                new_revision: None,
            };
        };

        let (resource, saved_rev, disk_bytes) = {
            let buf = lock.read().unwrap_or_else(|e| e.into_inner());
            if buf.image_format().is_some() {
                let resource = buf.resource().clone();
                return SaveFileOutcome {
                    error: Some(DocError::ReadOnlyImage(resource.clone()).to_string()),
                    resource,
                    ok: false,
                    new_revision: None,
                };
            }
            (buf.resource().clone(), buf.revision(), buf.to_disk_bytes())
        };

        if resource.is_local() {
            return self.docs.save_local(doc_id, force);
        }

        match self.remote.write_bytes(&resource, &disk_bytes).await {
            Ok(()) => self
                .docs
                .mark_remote_saved_snapshot(doc_id, saved_rev, &disk_bytes)
                .unwrap_or(SaveFileOutcome {
                    resource,
                    ok: true,
                    error: None,
                    new_revision: Some(saved_rev),
                }),
            Err(err) => SaveFileOutcome {
                resource,
                ok: false,
                error: Some(err.to_string()),
                new_revision: None,
            },
        }
    }
}

fn looks_like_open_on_demand_path(resource: &ResourceId) -> bool {
    if !resource.is_local() {
        return !resource.path.trim().is_empty();
    }
    let trimmed = resource.path.trim();
    if trimmed.is_empty() {
        return false;
    }
    if Uuid::parse_str(trimmed).is_ok() && !Path::new(trimmed).exists() {
        return false;
    }
    Path::new(trimmed).exists()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('.')
}
