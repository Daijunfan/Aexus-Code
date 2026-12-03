//! Command catalog builder & activation dispatcher for [`super::OmniJumpView`].
//!
//! Reads built-in commands and shortcut keycaps exclusively from `aexus_design::commands`
//! (zero hardcoded duplicate command tables). Opening any session calls
//! `WorkbenchContext::open_or_focus_agent_session_tab` to open a Main-Area Native Agent PTY Tab.

use std::ops::Range;
use std::path::PathBuf;

use aexus_contract::{
    CenterViewKind, HostId, JumpItem, JumpItemKind, LayoutPreset, LineEnding, ResourceId,
    SessionId, TerminalId,
};
use aexus_design::ColorRgba;
use aexus_design::commands::{builtin_command_entries, command_shortcut_keycaps};
use aexus_design::geometry::DesktopPlatform;
use aexus_fs::omni_jump::{OmniPrefix, ParsedOmniQuery};
use aexus_fs::resource_to_local_path;
use aexus_terminal::SpawnTerminalRequest;
use gpui::prelude::*;
use gpui::{App, Div, FontWeight, HighlightStyle, SharedString, StyledText, Window, div};

use crate::theme::{hsla_color, rgba_color, sp};

use crate::actions::{
    AddDiffReviewNote, AddProject, AddRemoteProject, ClearTerminal, CloseActiveTab, CloseAllTabs,
    CloseOtherTabs, CloseSavedTabs, CopyActiveFilePath, CycleIndentation, DeleteLine, EditorFind,
    EditorFindReplace, FocusActiveSessions, FocusCurrentProject, FocusExplorer, FocusSearch,
    FocusSourceControl, ManageDiffReviewBasket, NavigateBack, NavigateForward, NewTerminal,
    NewUntitledFile, NextPendingAiSession, NextTab, OpenCloudHosts, OpenFileOrFolder,
    OpenMultiDiff, OpenNewNativeAgentTab, PinActiveTab, PrevTab, ProjectGoForward, ProjectGoHome,
    QuitApp, ReloadFileFromDisk, ReopenClosedTab, RestoreHiddenSessions, RevealActiveFileInFinder,
    SaveActiveFile, SaveAllMultibuffer, SaveAs, SelectNextOccurrence, SendDiffReviewBasket,
    SortLinesAscending, ToggleActivityBar, ToggleAndFocusTerminal, ToggleBottomPanel,
    ToggleLeftPanel, ToggleLineComment, ToggleMode, ToggleOutputPanel, ToggleProblemsPanel,
    ToggleRightPanel, ToggleTheme, ToggleWordWrap, TransformToLowercase, TransformToUppercase,
    TrimTrailingWhitespace, ZoomIn, ZoomOut, ZoomReset,
};
use crate::state::{CenterTabEntry, UiRefreshEvent, WorkbenchContext};

/// Outcome returned by [`activate_jump_item`] telling `OmniJumpView` how to transition overlay state.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum ActivationOutcome {
    /// Keep the overlay open and replace the search query (e.g., switching into `:` or `#`).
    ReplaceQuery(String),
    /// Close the overlay and let the activated target manage focus.
    CloseWithoutFocusRestore,
    /// Dismiss the overlay and restore the pre-overlay `FocusHandle`.
    DismissAndRestoreFocus,
}

/// Builds all Command Palette [`JumpItem`]s directly from `aexus_design::commands`.
pub(super) fn palette_command_items() -> Vec<JumpItem> {
    let platform = DesktopPlatform::current();
    builtin_command_entries()
        .iter()
        .map(|entry| JumpItem {
            kind: JumpItemKind::Command,
            title: entry.platform_title(platform).to_owned(),
            subtitle: Some(entry.subtitle.to_owned()),
            target_uri: entry.uri.to_owned(),
            score: 0,
        })
        .collect()
}

/// Maps a [`JumpItemKind`] + open-tab status to its OmniJump empty-query section header.
pub(super) fn classify_group_label(kind: JumpItemKind, is_open_tab: bool) -> &'static str {
    match kind {
        JumpItemKind::File if is_open_tab => "RECENTLY OPENED",
        JumpItemKind::File => "WORKSPACE FILES",
        JumpItemKind::Session => "AI AGENT SESSIONS",
        JumpItemKind::Workspace => "PROJECTS & WORKTREES",
        JumpItemKind::Host => "CLOUD SSH HOSTS",
        JumpItemKind::Terminal => "SHELL TERMINALS",
        JumpItemKind::Command => "COMMANDS",
        JumpItemKind::Symbol => "SYMBOLS",
        JumpItemKind::Surface => "SURFACES",
    }
}

/// Renders single-line text with character-level fuzzy match highlights and native GPUI `…` ellipsis.
pub(super) fn render_highlighted_text(
    text: &str,
    ranges: &[Range<usize>],
    normal_fg: ColorRgba,
    match_fg: ColorRgba,
    font_px: f32,
    bold_base: bool,
) -> Div {
    let same_ink = !ranges.is_empty() && normal_fg.to_rgb_u32() == match_fg.to_rgb_u32();
    let base = div()
        .min_w_0()
        .overflow_hidden()
        .whitespace_nowrap()
        .truncate()
        .text_size(sp(font_px))
        .font_weight(if bold_base && !same_ink {
            FontWeight::MEDIUM
        } else {
            FontWeight::NORMAL
        })
        .text_color(rgba_color(normal_fg));
    if ranges.is_empty() {
        return base.child(SharedString::from(text.to_owned()));
    }
    let emph_bg = same_ink.then(|| hsla_color(ColorRgba::from_rgba(255, 255, 255, 48)));
    let highlights: Vec<(Range<usize>, HighlightStyle)> = ranges
        .iter()
        .filter_map(|r| {
            let (s, e) = (r.start.min(text.len()), r.end.min(text.len()));
            (e > s && text.is_char_boundary(s) && text.is_char_boundary(e)).then(|| {
                (
                    s..e,
                    HighlightStyle {
                        color: Some(hsla_color(match_fg)),
                        background_color: emph_bg,
                        font_weight: Some(if same_ink {
                            FontWeight::BOLD
                        } else {
                            FontWeight::SEMIBOLD
                        }),
                        ..Default::default()
                    },
                )
            })
        })
        .collect();
    base.child(StyledText::new(SharedString::from(text.to_owned())).with_highlights(highlights))
}

/// Returns platform-appropriate shortcut keycaps directly from `aexus_design::commands`.
#[inline]
pub(super) fn shortcut_keycaps(target_uri: &str) -> &'static [&'static str] {
    command_shortcut_keycaps(target_uri, cfg!(target_os = "macos"))
}

/// Executes the selected [`JumpItem`] cleanly against `ctx` and the active GPUI `window`.
pub(super) fn activate_jump_item(
    ctx: &WorkbenchContext,
    parsed: &ParsedOmniQuery,
    item: &JumpItem,
    entry_target_column: Option<usize>,
    window: &mut Window,
    cx: &mut App,
) -> ActivationOutcome {
    let target_line = parsed.target_line;
    let target_column = entry_target_column.or(parsed.target_column);

    if parsed.prefix == OmniPrefix::GoToLine {
        let Some(line) = target_line else {
            return ActivationOutcome::DismissAndRestoreFocus;
        };
        let target_doc_id = ctx
            .doc_store
            .tabs_snapshot()
            .iter()
            .find(|t| t.resource.to_uri() == item.target_uri)
            .map(|t| t.document_id.clone())
            .or_else(|| ctx.doc_store.active_document());

        if let Some(doc_id) = target_doc_id {
            if let Ok(mut ui) = ctx.ui_state.write() {
                ui.cursor_status.pending_jump_col = target_column;
            }
            let _ = ctx.doc_store.set_active(&doc_id);
            ctx.set_jump_to_line_request(doc_id, line);
            ctx.activate_editor_view();
            ctx.request_editor_focus();
        } else if let Ok(res) = ResourceId::from_uri(&item.target_uri) {
            if let Some(path) = resource_to_local_path(&res) {
                if path.exists() {
                    if let Ok(mut ui) = ctx.ui_state.write() {
                        ui.cursor_status.pending_jump_col = target_column;
                    }
                    let _ = ctx.open_file_at_line(&path, Some(line));
                }
            } else if !res.is_local() {
                ctx.open_remote_resource_at_line(res, Some(line), target_column);
            }
        }
        return ActivationOutcome::CloseWithoutFocusRestore;
    }

    match item.kind {
        JumpItemKind::File => {
            let target_col = target_line.and(target_column);
            let existing = ctx
                .doc_store
                .tabs_snapshot()
                .iter()
                .find(|t| t.resource.to_uri() == item.target_uri)
                .cloned();
            if let Some(tab) = existing
                && (ctx.doc_store.is_untitled(&tab.document_id) || !tab.resource.is_local())
            {
                if let Ok(mut ui) = ctx.ui_state.write() {
                    ui.cursor_status.pending_jump_col = target_col;
                }
                if !ctx.doc_store.is_untitled(&tab.document_id) {
                    ctx.pin_tab(&tab.document_id);
                }
                ctx.activate_center_tab(&CenterTabEntry::Document(tab.document_id.clone()));
                if let Some(line) = target_line {
                    ctx.set_jump_to_line_request(tab.document_id, line);
                }
            } else if let Ok(res) = ResourceId::from_uri(&item.target_uri) {
                if let Some(path) = resource_to_local_path(&res) {
                    if let Ok(mut ui) = ctx.ui_state.write() {
                        ui.cursor_status.pending_jump_col = target_col;
                    }
                    let _ = ctx.open_file_at_line(&path, target_line);
                } else if !res.is_local() {
                    ctx.open_remote_resource_at_line(res, target_line, target_col);
                }
            } else {
                if let Ok(mut ui) = ctx.ui_state.write() {
                    ui.cursor_status.pending_jump_col = target_col;
                }
                let _ = ctx.open_file_at_line(&PathBuf::from(&item.target_uri), target_line);
            }
            ActivationOutcome::CloseWithoutFocusRestore
        }
        JumpItemKind::Workspace => {
            if let Ok(res) = ResourceId::from_uri(&item.target_uri)
                && let Some(path) = resource_to_local_path(&res)
            {
                let _ = ctx.open_workspace_folder(&path);
            }
            ActivationOutcome::DismissAndRestoreFocus
        }
        JumpItemKind::Host => {
            if let Some(raw_host) = item.target_uri.strip_prefix("aexus-host://")
                && !raw_host.is_empty()
                && let Ok(mut active_host) = ctx.active_host.write()
            {
                *active_host = HostId::new(raw_host.to_owned());
            }
            window.dispatch_action(Box::new(OpenCloudHosts), cx);
            ActivationOutcome::CloseWithoutFocusRestore
        }
        JumpItemKind::Terminal => {
            if let Some(raw_tid) = item.target_uri.strip_prefix("aexus-terminal://")
                && !raw_tid.is_empty()
                && let Ok(mut reg) = ctx.terminal_registry.write()
            {
                let _ = reg.assign_cell(0, &TerminalId::new(raw_tid));
            }
            ctx.set_panel_open(aexus_contract::PanelId::Bottom, true);
            ctx.request_terminal_focus();
            ActivationOutcome::CloseWithoutFocusRestore
        }
        JumpItemKind::Session => {
            if let Some(raw_id) = item.target_uri.strip_prefix("aexus-session://")
                && !raw_id.is_empty()
            {
                let sid = SessionId::new(raw_id.to_owned());
                if ctx.open_or_focus_agent_session_tab(sid.clone()).is_err() {
                    ctx.open_special_tab(CenterViewKind::Session { session_id: sid });
                }
            } else {
                window.dispatch_action(Box::new(FocusActiveSessions), cx);
            }
            ActivationOutcome::CloseWithoutFocusRestore
        }
        JumpItemKind::Surface => {
            if let Some(raw_id) = item.target_uri.strip_prefix("aexus-surface://")
                && !raw_id.is_empty()
            {
                let sid = aexus_contract::SurfaceId::new(raw_id.to_owned());
                if let Ok(mut host) = ctx.surface_host.lock() {
                    let _ = host.mount(&sid);
                }
                ctx.open_special_tab(CenterViewKind::Surface { surface_id: sid });
                ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                return ActivationOutcome::CloseWithoutFocusRestore;
            }
            ActivationOutcome::DismissAndRestoreFocus
        }
        JumpItemKind::Symbol => {
            if let Some(line_str) = item.target_uri.strip_prefix("aexus-sym://")
                && let Ok(line) = line_str.parse::<usize>()
                && let Some(doc_id) = ctx.doc_store.active_document()
            {
                ctx.set_jump_to_line_request(doc_id, line);
                ctx.activate_editor_view();
                ctx.request_editor_focus();
            }
            ActivationOutcome::CloseWithoutFocusRestore
        }
        JumpItemKind::Command => {
            if item.target_uri == "aexus-cmd://editor.goto-symbol" {
                return ActivationOutcome::ReplaceQuery("#".to_owned());
            }
            if item.target_uri == "aexus-cmd://editor.goto-line" {
                return ActivationOutcome::ReplaceQuery(":".to_owned());
            }
            if item.target_uri == "aexus-cmd://noop" {
                return ActivationOutcome::DismissAndRestoreFocus;
            }
            execute_command_uri(ctx, &item.target_uri, window, cx);
            ActivationOutcome::CloseWithoutFocusRestore
        }
    }
}

/// Dispatches any built-in `aexus-cmd://...` command URI from `aexus_design::commands`.
pub(super) fn execute_command_uri(
    ctx: &WorkbenchContext,
    uri: &str,
    window: &mut Window,
    cx: &mut App,
) {
    match uri {
        // Workbench & Appearance
        "aexus-cmd://app.toggle-mode" => window.dispatch_action(Box::new(ToggleMode), cx),
        "aexus-cmd://app.toggle-theme" => window.dispatch_action(Box::new(ToggleTheme), cx),
        "aexus-cmd://view.toggle-activity-bar" => {
            window.dispatch_action(Box::new(ToggleActivityBar), cx)
        }
        "aexus-cmd://panel.toggle-left" => window.dispatch_action(Box::new(ToggleLeftPanel), cx),
        "aexus-cmd://panel.toggle-bottom" => {
            window.dispatch_action(Box::new(ToggleBottomPanel), cx)
        }
        "aexus-cmd://panel.toggle-right" => window.dispatch_action(Box::new(ToggleRightPanel), cx),
        "aexus-cmd://view.toggle-problems" => {
            window.dispatch_action(Box::new(ToggleProblemsPanel), cx)
        }
        "aexus-cmd://view.toggle-output" => window.dispatch_action(Box::new(ToggleOutputPanel), cx),
        // Projects & Workspaces
        "aexus-cmd://project.add" => window.dispatch_action(Box::new(AddProject), cx),
        "aexus-cmd://project.add-remote" => window.dispatch_action(Box::new(AddRemoteProject), cx),
        "aexus-cmd://project.focus" => window.dispatch_action(Box::new(FocusCurrentProject), cx),
        "aexus-cmd://project.home" => window.dispatch_action(Box::new(ProjectGoHome), cx),
        "aexus-cmd://project.forward" => window.dispatch_action(Box::new(ProjectGoForward), cx),
        // ADE & Native Coding Agent Sessions
        "aexus-cmd://session.new" => window.dispatch_action(Box::new(OpenNewNativeAgentTab), cx),
        "aexus-cmd://session.focus" | "aexus-cmd://ade.focus-active-sessions" => {
            window.dispatch_action(Box::new(FocusActiveSessions), cx)
        }
        "aexus-cmd://session.next-pending" => {
            window.dispatch_action(Box::new(NextPendingAiSession), cx)
        }
        "aexus-cmd://ade.restore-hidden-sessions" => {
            window.dispatch_action(Box::new(RestoreHiddenSessions), cx)
        }
        "aexus-cmd://session.rename" => {
            window.dispatch_action(Box::new(crate::actions::RenameSelectedSession), cx)
        }
        "aexus-cmd://session.hide" => {
            if let Some(sid) = ctx.active_center_session() {
                let ws_id = ctx.active_workspace_id();
                let _ = ctx.hide_session(&sid, ws_id);
            }
        }
        "aexus-cmd://session.interrupt" => {
            if let Some(sid) = ctx.active_center_session() {
                let _ = ctx.interrupt_session(&sid);
            }
        }
        "aexus-cmd://session.restart" => {
            if let Some(sid) = ctx.active_center_session() {
                let _ = ctx.restart_session_pty(&sid);
            }
        }
        // Terminal
        "aexus-cmd://terminal.toggle-focus" => {
            window.dispatch_action(Box::new(ToggleAndFocusTerminal), cx)
        }
        "aexus-cmd://terminal.new" => window.dispatch_action(Box::new(NewTerminal), cx),
        "aexus-cmd://terminal.clear" => window.dispatch_action(Box::new(ClearTerminal), cx),
        "aexus-cmd://terminal.split-right" | "aexus-cmd://terminal.split-down" => {
            split_shell_terminal(ctx, uri.ends_with("split-down"));
        }
        // Cloud & Review
        "aexus-cmd://hosts.open" => window.dispatch_action(Box::new(OpenCloudHosts), cx),
        "aexus-cmd://review.multi-diff" => window.dispatch_action(Box::new(OpenMultiDiff), cx),
        "aexus-cmd://review.add-note" => window.dispatch_action(Box::new(AddDiffReviewNote), cx),
        "aexus-cmd://review.send-basket" => {
            window.dispatch_action(Box::new(SendDiffReviewBasket), cx)
        }
        "aexus-cmd://review.manage-basket" => {
            window.dispatch_action(Box::new(ManageDiffReviewBasket), cx)
        }
        // File Operations
        "aexus-cmd://file.save" => window.dispatch_action(Box::new(SaveActiveFile), cx),
        "aexus-cmd://file.save-as" => window.dispatch_action(Box::new(SaveAs), cx),
        "aexus-cmd://file.save-all" => window.dispatch_action(Box::new(SaveAllMultibuffer), cx),
        "aexus-cmd://file.new-untitled" => window.dispatch_action(Box::new(NewUntitledFile), cx),
        "aexus-cmd://file.open" => window.dispatch_action(Box::new(OpenFileOrFolder), cx),
        "aexus-cmd://file.reload" => window.dispatch_action(Box::new(ReloadFileFromDisk), cx),
        "aexus-cmd://file.copy-path" => window.dispatch_action(Box::new(CopyActiveFilePath), cx),
        "aexus-cmd://file.reveal-in-finder" => {
            window.dispatch_action(Box::new(RevealActiveFileInFinder), cx)
        }
        // Tabs & Navigation
        "aexus-cmd://tab.close" => window.dispatch_action(Box::new(CloseActiveTab), cx),
        "aexus-cmd://tab.close-all" => window.dispatch_action(Box::new(CloseAllTabs), cx),
        "aexus-cmd://tab.close-others" => window.dispatch_action(Box::new(CloseOtherTabs), cx),
        "aexus-cmd://tab.close-saved" => window.dispatch_action(Box::new(CloseSavedTabs), cx),
        "aexus-cmd://tab.pin" => window.dispatch_action(Box::new(PinActiveTab), cx),
        "aexus-cmd://tab.reopen" => window.dispatch_action(Box::new(ReopenClosedTab), cx),
        "aexus-cmd://tab.next" => window.dispatch_action(Box::new(NextTab), cx),
        "aexus-cmd://tab.prev" => window.dispatch_action(Box::new(PrevTab), cx),
        "aexus-cmd://nav.back" => window.dispatch_action(Box::new(NavigateBack), cx),
        "aexus-cmd://nav.forward" => window.dispatch_action(Box::new(NavigateForward), cx),
        // Editor Operations
        "aexus-cmd://editor.find" => window.dispatch_action(Box::new(EditorFind), cx),
        "aexus-cmd://editor.replace" => window.dispatch_action(Box::new(EditorFindReplace), cx),
        "aexus-cmd://editor.comment" => window.dispatch_action(Box::new(ToggleLineComment), cx),
        "aexus-cmd://editor.delete-line" => window.dispatch_action(Box::new(DeleteLine), cx),
        "aexus-cmd://editor.next-occurrence" => {
            window.dispatch_action(Box::new(SelectNextOccurrence), cx)
        }
        "aexus-cmd://editor.toggle-word-wrap" => {
            window.dispatch_action(Box::new(ToggleWordWrap), cx)
        }
        "aexus-cmd://editor.cycle-indentation" => {
            window.dispatch_action(Box::new(CycleIndentation), cx)
        }
        "aexus-cmd://editor.trim-trailing-whitespace" => {
            window.dispatch_action(Box::new(TrimTrailingWhitespace), cx)
        }
        "aexus-cmd://editor.sort-lines-asc" => {
            window.dispatch_action(Box::new(SortLinesAscending), cx)
        }
        "aexus-cmd://editor.transform-uppercase" => {
            window.dispatch_action(Box::new(TransformToUppercase), cx)
        }
        "aexus-cmd://editor.transform-lowercase" => {
            window.dispatch_action(Box::new(TransformToLowercase), cx)
        }
        "aexus-cmd://editor.toggle-eol" => toggle_active_doc_eol(ctx),
        // Sidebars, Search, Git & Zoom
        "aexus-cmd://sidebar.explorer" => window.dispatch_action(Box::new(FocusExplorer), cx),
        "aexus-cmd://workspace.search" => window.dispatch_action(Box::new(FocusSearch), cx),
        "aexus-cmd://sidebar.scm" | "aexus-cmd://worktree.create" => {
            window.dispatch_action(Box::new(FocusSourceControl), cx)
        }
        "aexus-cmd://app.zoom-in" => window.dispatch_action(Box::new(ZoomIn), cx),
        "aexus-cmd://app.zoom-out" => window.dispatch_action(Box::new(ZoomOut), cx),
        "aexus-cmd://app.zoom-reset" => window.dispatch_action(Box::new(ZoomReset), cx),
        // Layout Presets & Quit
        "aexus-cmd://layout.preset1" => ctx.apply_layout_preset(LayoutPreset::Preset1),
        "aexus-cmd://layout.preset2" => ctx.apply_layout_preset(LayoutPreset::Preset2),
        "aexus-cmd://layout.preset3" => ctx.apply_layout_preset(LayoutPreset::Preset3),
        "aexus-cmd://layout.preset4" => ctx.apply_layout_preset(LayoutPreset::Preset4),
        "aexus-cmd://app.quit" => window.dispatch_action(Box::new(QuitApp), cx),
        _ => {}
    }
}

fn toggle_active_doc_eol(ctx: &WorkbenchContext) {
    if let Some(doc_id) = ctx.doc_store.active_document()
        && let Some(buf_lock) = ctx.doc_store.get(&doc_id)
        && let Ok(mut buf) = buf_lock.write()
    {
        let next = match buf.line_ending() {
            LineEnding::Lf => LineEnding::CrLf,
            LineEnding::CrLf => LineEnding::Lf,
        };
        buf.set_line_ending(next);
        drop(buf);
        ctx.pin_tab(&doc_id);
        if let Ok(mut ui) = ctx.ui_state.write() {
            ui.cursor_status.eol = match next {
                LineEnding::Lf => "LF".to_owned(),
                LineEnding::CrLf => "CRLF".to_owned(),
            };
        }
        ctx.cursor_signal.notify();
        ctx.notify_ui(UiRefreshEvent::CursorStatusChanged);
        ctx.notify_ui(UiRefreshEvent::EditorChanged);
    }
}

fn split_shell_terminal(ctx: &WorkbenchContext, vertical: bool) {
    let ws_cwd = ctx
        .current_workspace()
        .filter(|w| w.root.is_local())
        .map(|w| w.root.path);
    let active_host = ctx
        .active_host
        .read()
        .map(|h| h.clone())
        .unwrap_or_else(|_| HostId::local());
    if let Ok(mut reg) = ctx.terminal_registry.write() {
        let cur = reg.grid();
        let (nr, nc) = if vertical {
            let r = cur.rows.saturating_add(1).min(4);
            if (r as usize) * (cur.cols as usize) <= 6 {
                (r, cur.cols)
            } else {
                (cur.rows, cur.cols)
            }
        } else {
            let c = cur.cols.saturating_add(1).min(4);
            if (cur.rows as usize) * (c as usize) <= 6 {
                (cur.rows, c)
            } else {
                (cur.rows, cur.cols)
            }
        };
        let _ = reg.set_grid(nr, nc);
        let spec = reg.grid();
        let total = spec.cell_count();
        if let Some(open_cell) =
            (0..total).find(|idx| !spec.cells.iter().any(|a| a.cell_index == *idx))
        {
            let _ = reg.spawn(SpawnTerminalRequest {
                host: active_host,
                cwd: ws_cwd,
                cols: 80,
                rows: 24,
                cell_index: Some(open_cell),
                ..Default::default()
            });
        }
    }
    ctx.set_panel_open(aexus_contract::PanelId::Bottom, true);
    ctx.request_terminal_focus();
    ctx.notify_ui(UiRefreshEvent::TerminalChanged);
}
