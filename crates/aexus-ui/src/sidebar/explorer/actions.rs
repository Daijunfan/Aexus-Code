//! IDE Explorer mutations & keyboard navigation:
//! - Single-click preview / double-click permanent open (local + remote SFTP)
//! - Inline New File / New Folder / Rename via `components::NativeTextInput` (CJK IME + Esc/Blur)
//! - Copy / Cut / Paste, Drag-and-Drop move, Trash / Permanent Delete, Keyboard ↑/↓/←/→/Enter/F2.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use aexus_contract::{ResourceId, WorkspaceId};
use gpui::prelude::*;
use gpui::{Context, KeyDownEvent, ScrollStrategy, Window};

use super::{
    ExplorerClipboardMode, ExplorerFileClipboard, FlatExplorerItem, InlineEditKind, InlineEditState,
};
use crate::components::{NativeTextInput, TextInputEvent, TextInputOptions};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    SidebarConfirmModal, copy_path_recursively, initial_rename_selection,
    join_remote_dir_path, move_path_to_trash_or_delete, unique_paste_target_path,
};
use crate::state::UiRefreshEvent;

impl SidebarView {
    pub(crate) fn open_explorer_file(
        &mut self,
        ws_id: &WorkspaceId,
        full_path: &Path,
        rel_path: &str,
        preview: bool,
        cx: &mut Context<Self>,
    ) {
        self.explorer.selected_key = Some((ws_id.clone(), rel_path.to_owned()));
        if let Some(ws) = self.workspace_by_id(ws_id)
            && !ws.root.is_local()
        {
            let remote_full = join_remote_dir_path(&ws.root.path, rel_path);
            self.ctx.open_remote_resource_at_line(
                ResourceId::remote(ws.root.host, remote_full),
                None,
                None,
            );
            cx.notify();
            return;
        }
        if let Err(err) = self.ctx.open_file_tab(full_path, preview, None) {
            self.ctx.set_status_notice(format!("Couldn't open file: {err}"), true);
        }
        cx.notify();
    }

    pub(crate) fn start_inline_new_entry(
        &mut self,
        ws_id: WorkspaceId,
        parent_rel: String,
        is_dir: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.explorer.collapsed_roots.remove(&ws_id);
        if !parent_rel.is_empty() {
            self.explorer.expanded_dirs.insert((ws_id.clone(), parent_rel.clone()));
        }
        let ctx_theme = Arc::clone(&self.ctx);
        let t = self.ctx.theme();
        let placeholder = if is_dir { "New folder name…" } else { "New file name…" };
        let input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::inline_rename("explorer-inline-edit").placeholder(placeholder),
                t,
                cx,
            )
            .with_theme_provider(Arc::new(move || ctx_theme.theme()))
        });
        self.explorer.pending_focus_inline = true;
        self.explorer.inline_focus_acquired = false;
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &TextInputEvent, window, cx| {
            match ev {
                TextInputEvent::Focused => {
                    this.explorer.inline_focus_acquired = true;
                    this.explorer.pending_focus_inline = false;
                }
                TextInputEvent::Submitted(_) => {
                    this.commit_explorer_inline_edit(window, cx);
                }
                TextInputEvent::Blurred if this.explorer.inline_focus_acquired => {
                    this.commit_explorer_inline_edit(window, cx);
                }
                TextInputEvent::Cancelled => {
                    this.cancel_explorer_inline_edit(window, cx);
                }
                _ => {}
            }
        });
        self.explorer.inline_edit = Some(InlineEditState {
            kind: if is_dir { InlineEditKind::NewFolder } else { InlineEditKind::NewFile },
            ws_id,
            parent_rel,
            target_rel: None,
            is_dir,
            input,
            _sub: sub,
        });
        self.rebuild_explorer_items();
        cx.notify();
    }

    pub(crate) fn start_inline_rename_entry(
        &mut self,
        ws_id: WorkspaceId,
        rel_path: String,
        current_name: String,
        is_dir: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let parent_rel = rel_path
            .rsplit_once('/')
            .map(|(p, _)| p.to_owned())
            .unwrap_or_default();
        let ctx_theme = Arc::clone(&self.ctx);
        let t = self.ctx.theme();
        let sel = initial_rename_selection(&current_name, is_dir);
        let input = cx.new(|cx| {
            let mut inp = NativeTextInput::new(
                TextInputOptions::inline_rename("explorer-inline-rename"),
                t,
                cx,
            )
            .with_initial_text(current_name.clone())
            .with_theme_provider(Arc::new(move || ctx_theme.theme()));
            // Keep extension unselected on rename matching VS Code UX.
            inp.select_range(sel, cx);
            inp
        });
        self.explorer.pending_focus_inline = true;
        self.explorer.inline_focus_acquired = false;
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &TextInputEvent, window, cx| {
            match ev {
                TextInputEvent::Focused => {
                    this.explorer.inline_focus_acquired = true;
                    this.explorer.pending_focus_inline = false;
                }
                TextInputEvent::Submitted(_) => {
                    this.commit_explorer_inline_edit(window, cx);
                }
                TextInputEvent::Blurred if this.explorer.inline_focus_acquired => {
                    this.commit_explorer_inline_edit(window, cx);
                }
                TextInputEvent::Cancelled => {
                    this.cancel_explorer_inline_edit(window, cx);
                }
                _ => {}
            }
        });
        self.explorer.inline_edit = Some(InlineEditState {
            kind: InlineEditKind::Rename,
            ws_id,
            parent_rel,
            target_rel: Some(rel_path),
            is_dir,
            input,
            _sub: sub,
        });
        self.rebuild_explorer_items();
        cx.notify();
    }

    pub(crate) fn cancel_explorer_inline_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.explorer.pending_focus_inline = false;
        self.explorer.inline_focus_acquired = false;
        if self.explorer.inline_edit.take().is_some() {
            self.rebuild_explorer_items();
            window.focus(&self.focus_handle);
            cx.notify();
        }
    }

    pub(crate) fn commit_explorer_inline_edit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.explorer.pending_focus_inline = false;
        self.explorer.inline_focus_acquired = false;
        let Some(edit) = self.explorer.inline_edit.take() else {
            return;
        };
        let raw_name = edit.input.read(cx).text().trim().to_owned();
        if raw_name.is_empty() || raw_name == "." || raw_name == ".." {
            self.rebuild_explorer_items();
            window.focus(&self.focus_handle);
            cx.notify();
            return;
        }
        let Some(ws) = self.workspace_by_id(&edit.ws_id) else {
            self.rebuild_explorer_items();
            cx.notify();
            return;
        };
        if !ws.root.is_local() {
            self.ctx.set_status_notice("Remote file creation and rename are not available in Explorer.", true);
            self.rebuild_explorer_items();
            window.focus(&self.focus_handle);
            cx.notify();
            return;
        }
        let root_pb = PathBuf::from(&ws.root.path);
        let parent_dir = if edit.parent_rel.is_empty() {
            root_pb.clone()
        } else {
            root_pb.join(&edit.parent_rel)
        };

        match edit.kind {
            InlineEditKind::NewFile => {
                let target = parent_dir.join(&raw_name);
                if let Some(p) = target.parent() {
                    let _ = std::fs::create_dir_all(p);
                }
                match std::fs::OpenOptions::new().create_new(true).write(true).open(&target) {
                    Ok(_) => {
                        let new_rel = if edit.parent_rel.is_empty() {
                            raw_name
                        } else {
                            format!("{}/{raw_name}", edit.parent_rel)
                        };
                        self.explorer.selected_key = Some((edit.ws_id, new_rel));
                        let _ = self.ctx.open_file(&target);
                    }
                    Err(err) => self.ctx.set_status_notice(format!("Create file failed: {err}"), true),
                }
            }
            InlineEditKind::NewFolder => {
                let target = parent_dir.join(&raw_name);
                match std::fs::create_dir_all(&target) {
                    Ok(_) => {
                        let new_rel = if edit.parent_rel.is_empty() {
                            raw_name
                        } else {
                            format!("{}/{raw_name}", edit.parent_rel)
                        };
                        self.explorer.expanded_dirs.insert((edit.ws_id.clone(), new_rel.clone()));
                        self.explorer.selected_key = Some((edit.ws_id, new_rel));
                    }
                    Err(err) => self.ctx.set_status_notice(format!("Create folder failed: {err}"), true),
                }
            }
            InlineEditKind::Rename => {
                if let Some(old_rel) = edit.target_rel {
                    let old_path = root_pb.join(&old_rel);
                    let new_path = parent_dir.join(&raw_name);
                    if old_path != new_path {
                        match std::fs::rename(&old_path, &new_path) {
                            Ok(_) => {
                                let new_rel = if edit.parent_rel.is_empty() {
                                    raw_name
                                } else {
                                    format!("{}/{raw_name}", edit.parent_rel)
                                };
                                self.explorer.selected_key = Some((edit.ws_id, new_rel));
                                self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                                self.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                            }
                            Err(err) => self.ctx.set_status_notice(format!("Rename failed: {err}"), true),
                        }
                    }
                }
            }
        }

        self.refresh_tree(cx);
        self.refresh_scm(cx);
        window.focus(&self.focus_handle);
        cx.notify();
    }

    pub(crate) fn set_explorer_clipboard(
        &mut self,
        ws_id: WorkspaceId,
        source_path: PathBuf,
        is_dir: bool,
        mode: ExplorerClipboardMode,
        cx: &mut Context<Self>,
    ) {
        self.explorer.clipboard = Some(ExplorerFileClipboard { ws_id, source_path, is_dir, mode });
        cx.notify();
    }

    pub(crate) fn paste_explorer_clipboard(
        &mut self,
        _ws_id: WorkspaceId,
        dst_dir: PathBuf,
        cx: &mut Context<Self>,
    ) {
        let Some(clip) = self.explorer.clipboard.clone() else {
            return;
        };
        if !clip.source_path.exists() || !dst_dir.is_dir() {
            self.ctx.set_status_notice("Paste failed: source or destination is no longer available.", true);
            cx.notify();
            return;
        }
        let Some(file_name) = clip.source_path.file_name().and_then(|n| n.to_str()) else {
            return;
        };
        let target = match clip.mode {
            ExplorerClipboardMode::Copy => unique_paste_target_path(&dst_dir, file_name, clip.is_dir),
            ExplorerClipboardMode::Cut => dst_dir.join(file_name),
        };
        if clip.is_dir && target.starts_with(&clip.source_path) {
            self.ctx.set_status_notice("Cannot move or copy a folder into itself.", true);
            return;
        }
        let res = match clip.mode {
            ExplorerClipboardMode::Copy => copy_path_recursively(&clip.source_path, &target),
            ExplorerClipboardMode::Cut => {
                if target == clip.source_path {
                    Ok(())
                } else if target.exists() {
                    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "An item with that name already exists in the destination"))
                } else {
                    std::fs::rename(&clip.source_path, &target)
                }
            }
        };
        match res {
            Ok(_) => {
                if clip.mode == ExplorerClipboardMode::Cut {
                    self.explorer.clipboard = None;
                }
                self.refresh_tree(cx);
                self.refresh_scm(cx);
                cx.notify();
            }
            Err(err) => self.ctx.set_status_notice(format!("Paste failed: {err}"), true),
        }
    }

    pub(crate) fn move_explorer_file_into_dir(
        &mut self,
        src_full: PathBuf,
        dst_dir: PathBuf,
        cx: &mut Context<Self>,
    ) {
        if !src_full.exists() || !dst_dir.is_dir() {
            return;
        }
        let Some(name) = src_full.file_name() else {
            return;
        };
        let target = dst_dir.join(name);
        if target == src_full {
            return;
        }
        if target.starts_with(&src_full) || target.exists() {
            self.ctx.set_status_notice("Move failed: destination already exists or is inside the source folder.", true);
            cx.notify();
            return;
        }
        match std::fs::rename(&src_full, &target) {
            Ok(_) => {
                self.refresh_tree(cx);
                self.refresh_scm(cx);
                self.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                cx.notify();
            }
            Err(err) => self.ctx.set_status_notice(format!("Move failed: {err}"), true),
        }
    }

    pub(crate) fn execute_explorer_delete(
        &mut self,
        _ws_id: WorkspaceId,
        full_path: PathBuf,
        is_dir: bool,
        permanent: bool,
        cx: &mut Context<Self>,
    ) {
        let res = move_path_to_trash_or_delete(&full_path, is_dir, permanent);
        match res {
            Ok(_) => {
                let res_id = ResourceId::local(full_path.to_string_lossy().into_owned());
                if let Some(doc_id) = self.ctx.doc_store.find_by_resource(&res_id) {
                    self.ctx.close_doc_tab(&doc_id);
                }
                self.refresh_tree(cx);
                self.refresh_scm(cx);
                self.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                cx.notify();
            }
            Err(err) => self.ctx.set_status_notice(format!("Delete failed: {err}"), true),
        }
    }

    pub(crate) fn handle_explorer_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.explorer.inline_edit.is_some()
            || self.context_menu.is_some()
            || self.confirm_modal.is_some()
            || self.ctx.workbench_overlay().is_some()
            || self.explorer.flat_items.is_empty()
        {
            return;
        }
        let key = ev.keystroke.key.as_str();
        let mods = ev.keystroke.modifiers;
        let primary = if cfg!(target_os = "macos") { mods.platform } else { mods.control };

        let cur_idx = self.explorer.selected_key.as_ref().and_then(|(sw, sr)| {
            self.explorer.flat_items.iter().position(|item| match item {
                FlatExplorerItem::WorkspaceRoot { ws_id, .. } => ws_id == sw && sr.is_empty(),
                FlatExplorerItem::Entry { ws_id, rel_path, .. } => ws_id == sw && rel_path == sr,
                FlatExplorerItem::InlineInput { .. } => false,
            })
        });

        match key {
            "down" | "up" if !primary && !mods.alt => {
                cx.stop_propagation();
                let len = self.explorer.flat_items.len();
                let next_idx = match (cur_idx, key) {
                    (None, "down") => 0,
                    (None, _) => len.saturating_sub(1),
                    (Some(i), "down") => (i + 1).min(len.saturating_sub(1)),
                    (Some(i), _) => i.saturating_sub(1),
                };
                self.select_explorer_index(next_idx);
                cx.notify();
            }
            "right" if !primary && !mods.alt => {
                cx.stop_propagation();
                if let Some(idx) = cur_idx
                    && let Some(item) = self.explorer.flat_items.get(idx).cloned()
                {
                    match item {
                        FlatExplorerItem::WorkspaceRoot { ws_id, expanded, .. } if !expanded => {
                            self.toggle_workspace_root(&ws_id, cx);
                        }
                        FlatExplorerItem::Entry { ws_id, rel_path, is_dir: true, expanded: false, .. } => {
                            self.toggle_dir(&ws_id, &rel_path, cx);
                        }
                        _ => {}
                    }
                }
            }
            "left" if !primary && !mods.alt => {
                cx.stop_propagation();
                if let Some(idx) = cur_idx
                    && let Some(item) = self.explorer.flat_items.get(idx).cloned()
                {
                    match item {
                        FlatExplorerItem::WorkspaceRoot { ws_id, expanded: true, .. } => {
                            self.toggle_workspace_root(&ws_id, cx);
                        }
                        FlatExplorerItem::Entry { ws_id, rel_path, is_dir: true, expanded: true, .. } => {
                            self.toggle_dir(&ws_id, &rel_path, cx);
                        }
                        FlatExplorerItem::Entry { ws_id, rel_path, .. } => {
                            let parent = rel_path.rsplit_once('/').map(|(p, _)| p.to_owned()).unwrap_or_default();
                            self.explorer.selected_key = Some((ws_id, parent));
                            cx.notify();
                        }
                        _ => {}
                    }
                }
            }
            "enter" | "space" if !primary && !mods.alt => {
                cx.stop_propagation();
                if let Some(idx) = cur_idx
                    && let Some(item) = self.explorer.flat_items.get(idx).cloned()
                {
                    match item {
                        FlatExplorerItem::WorkspaceRoot { ws_id, .. } => {
                            self.toggle_workspace_root(&ws_id, cx);
                        }
                        FlatExplorerItem::Entry { ws_id, rel_path, full_path, is_dir, .. } => {
                            if is_dir {
                                self.toggle_dir(&ws_id, &rel_path, cx);
                            } else {
                                self.open_explorer_file(&ws_id, &full_path, &rel_path, false, cx);
                            }
                        }
                        _ => {}
                    }
                }
            }
            "f2" if !primary && !mods.alt => {
                cx.stop_propagation();
                if let Some(idx) = cur_idx
                    && let Some(FlatExplorerItem::Entry { ws_id, rel_path, name, is_dir, is_remote: false, .. }) =
                        self.explorer.flat_items.get(idx).cloned()
                {
                    self.start_inline_rename_entry(ws_id, rel_path, name, is_dir, window, cx);
                }
            }
            "backspace" if primary => {
                cx.stop_propagation();
                if let Some(idx) = cur_idx
                    && let Some(FlatExplorerItem::Entry { ws_id, full_path, name, is_dir, is_remote: false, .. }) =
                        self.explorer.flat_items.get(idx).cloned()
                {
                    if mods.shift {
                        self.confirm_modal = Some(SidebarConfirmModal::DeleteExplorerPath { ws_id, full_path, name, is_dir });
                        cx.notify();
                    } else {
                        self.execute_explorer_delete(ws_id, full_path, is_dir, false, cx);
                    }
                }
            }
            "c" | "x" if primary && !mods.shift && !mods.alt => {
                if let Some(idx) = cur_idx
                    && let Some(FlatExplorerItem::Entry { ws_id, full_path, is_dir, is_remote: false, .. }) =
                        self.explorer.flat_items.get(idx).cloned()
                {
                    cx.stop_propagation();
                    let mode = if key == "x" { ExplorerClipboardMode::Cut } else { ExplorerClipboardMode::Copy };
                    self.set_explorer_clipboard(ws_id, full_path, is_dir, mode, cx);
                }
            }
            "v" if primary && !mods.shift && !mods.alt => {
                if self.explorer.clipboard.is_some()
                    && let Some(idx) = cur_idx
                    && let Some(item) = self.explorer.flat_items.get(idx).cloned()
                {
                    cx.stop_propagation();
                    match item {
                        FlatExplorerItem::WorkspaceRoot { ws_id, root_path, is_remote: false, .. } => {
                            self.paste_explorer_clipboard(ws_id, root_path, cx);
                        }
                        FlatExplorerItem::Entry { ws_id, ws_root, full_path, is_dir, is_remote: false, .. } => {
                            let dst = if is_dir { full_path } else { full_path.parent().unwrap_or(&ws_root).to_path_buf() };
                            self.paste_explorer_clipboard(ws_id, dst, cx);
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    fn select_explorer_index(&mut self, idx: usize) {
        if let Some(item) = self.explorer.flat_items.get(idx) {
            let selection = match item {
                FlatExplorerItem::WorkspaceRoot { ws_id, .. } => Some((ws_id.clone(), String::new())),
                FlatExplorerItem::Entry { ws_id, rel_path, .. } => Some((ws_id.clone(), rel_path.clone())),
                FlatExplorerItem::InlineInput { .. } => None,
            };
            if let Some((ws_id, rel_path)) = selection {
                if self.ctx.active_workspace_id().as_ref() != Some(&ws_id) {
                    self.ctx.select_workspace(&ws_id);
                }
                self.explorer.selected_key = Some((ws_id, rel_path));
            }
            self.explorer.scroll_handle.scroll_to_item(idx, ScrollStrategy::Center);
        }
    }
}
