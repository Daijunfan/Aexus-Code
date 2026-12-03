//! Unified drag-reorderable `35px` VS Code Center Tab Bar (VIS-09 fixed).
//!
//! Renders `ctx.center_tabs()` (`CenterTabEntry::Document` + `CenterTabEntry::Special` including
//! Native Agent PTY `Session`, `CloudHosts`, `Multibuffer`/`MultiDiff`, and `Surface`) in ONE
//! drag-reorderable strip (`ctx.reorder_center_tab(from, to)` with `2px` `border_focus` drop bar).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, CenterViewKind, DocumentId, EditorTabSummary,
    EngineKind, SessionId, SessionState, SessionSummary,
};
use aexus_design::geometry::TAB_BAR_HEIGHT;
use aexus_design::{ColorRgba, Radii, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, ClipboardItem, Context, FontWeight, MouseButton, MouseDownEvent, SharedString,
    Window, div, px,
};

use super::AexusWorkbench;
use crate::actions::{
    CloseAllTabs, CloseOtherTabs, CloseSavedTabs, NewUntitledFile, OpenMultiDiff, PinActiveTab,
};
use crate::assets::{chrome_tooltip_live, codicon, color_svg_icon, engine_icon_path, icon};
use crate::chrome::bounds_probe;
use crate::components::platform_open::reveal_in_file_manager;
use crate::components::{ContextMenuSpec, render_context_menu, status_dot};
use crate::state::CenterTabEntry;
use crate::theme::{
    ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, hsla_color, rgba_color, sp, ui_font,
};
use crate::ui_utils::file_icon_spec;

#[derive(Clone, Debug)]
pub(crate) struct TabContextMenuState {
    pub entry: CenterTabEntry,
    pub tab_index: usize,
    pub pinned: bool,
    pub local_path: Option<PathBuf>,
    pub remote_path: Option<String>,
    pub x: f32,
    pub y: f32,
}

#[derive(Clone)]
struct DragCenterTab {
    from_index: usize,
    title: String,
    is_dark: bool,
    engine: Option<EngineKind>,
}

struct DragCenterTabGhost {
    title: SharedString,
    is_dark: bool,
    engine: Option<EngineKind>,
}

struct TabVisual {
    title: String,
    tooltip: String,
    dirty: bool,
    preview: bool,
    engine: Option<EngineKind>,
    dot_color: Option<ColorRgba>,
    is_running: bool,
    icon_el: AnyElement,
    local_path: Option<PathBuf>,
    remote_path: Option<String>,
}

impl Render for DragCenterTabGhost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let (bg, border, fg) = if self.is_dark {
            (ColorRgba::from_rgba(31, 31, 31, 240), ColorRgba::from_rgb(0x0078D4), ColorRgba::from_rgb(0xF3F3F3))
        } else {
            (ColorRgba::from_rgba(255, 255, 255, 244), ColorRgba::from_rgb(0x005FB8), ColorRgba::from_rgb(0x1E1E1E))
        };
        let icon_el: AnyElement = match self.engine {
            Some(eng) => color_svg_icon(engine_icon_path(eng, self.is_dark), ICON_ROW_PX).into_any_element(),
            None => {
                let (fi, fc) = file_icon_spec(&self.title, self.is_dark);
                codicon(fi, ICON_ROW_PX, hsla_color(fc)).into_any_element()
            }
        };
        div()
            .px(sp(10.0)).h(sp(28.0)).max_w(sp(220.0)).rounded(px(Radii::SM))
            .bg(rgba_color(bg)).border_1().border_color(rgba_color(border)).shadow_md()
            .flex().items_center().gap(sp(6.0)).font(ui_font())
            .child(icon_el)
            .child(div().min_w_0().overflow_hidden().whitespace_nowrap().text_size(sp(12.5)).text_color(rgba_color(fg)).child(self.title.clone()))
    }
}

/// Ensures tab `idx` is visible in the horizontal tab strip without ever clipping Tab #0 on the left
/// when all tabs fit or when Tab #0 is active.
fn ensure_tab_visible(handle: &gpui::ScrollHandle, idx: usize) {
    let max_x = f32::from(handle.max_offset().width).max(0.0);
    if max_x <= 0.5 || idx == 0 {
        handle.set_offset(gpui::point(px(0.0), px(0.0)));
        return;
    }
    let viewport = handle.bounds();
    if let Some(item) = handle.bounds_for_item(idx) {
        let cur_x = f32::from(handle.offset().x).clamp(-max_x, 0.0);
        let item_left = item.left() + px(cur_x);
        let item_right = item.right() + px(cur_x);
        let next_x = if item_left < viewport.left() {
            cur_x + f32::from(viewport.left() - item_left)
        } else if item_right > viewport.right() {
            cur_x - f32::from(item_right - viewport.right())
        } else {
            cur_x
        };
        handle.set_offset(gpui::point(px(next_x.clamp(-max_x, 0.0)), px(0.0)));
    } else {
        let cur_x = f32::from(handle.offset().x).clamp(-max_x, 0.0);
        handle.set_offset(gpui::point(px(cur_x), px(0.0)));
    }
}

impl AexusWorkbench {
    pub(super) fn render_center_tab_bar(
        &mut self,
        theme: &ThemeTokens,
        is_dark: bool,
        editor_group_active: bool,
        active_center_view: &CenterViewKind,
        center_width: f32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let tabs = self.ctx.center_tabs();
        if tabs.is_empty() {
            self.last_active_tab_index = None;
            self.last_tab_strip_layout = (0, 0.0);
            self.ctx.bounds_registry.remove_bounds("center-tab-bar");
            return None;
        }

        let palette = ThemePalette::from_tokens(*theme);
        let doc_tabs = self.ctx.doc_store.tabs_snapshot();
        let doc_map: HashMap<_, _> = doc_tabs.iter().map(|t| (t.document_id.clone(), t.clone())).collect();
        let active_entry = self.ctx.active_center_tab();
        let active_idx = active_entry
            .as_ref()
            .and_then(|ae| tabs.iter().position(|t| t == ae));
        let active_sessions = if tabs.iter().any(|entry| matches!(
            entry, CenterTabEntry::Special(CenterViewKind::Session { .. })
        )) {
            self.ctx.list_active_sessions()
        } else {
            Vec::new()
        };
        let active_session_map: HashMap<_, &ActiveSessionSnapshot> =
            active_sessions.iter().map(|s| (s.session_id.clone(), s)).collect();
        let cached_sessions = if !active_sessions.is_empty()
            || tabs.iter().any(|entry| {
                matches!(entry, CenterTabEntry::Special(CenterViewKind::Session { .. }))
            })
        {
            Some(self.ctx.cached_sessions())
        } else {
            None
        };
        let tab_count = tabs.len();
        let show_diff_btn = matches!(active_center_view, CenterViewKind::Editor);
        let (action_size, action_gap, action_padding) = (22.0, 2.0, 6.0);
        let action_count = if show_diff_btn { 2.0 } else { 1.0 };
        let action_width = action_size * action_count + action_gap * (action_count - 1.0)
            + 2.0 * action_padding;
        let strip_width = (center_width - action_width).max(24.0);
        let tab_max_width = strip_width.min(240.0);
        let suppress_tooltips = self.has_modal_or_overlay_open(cx);

        // Always clamp horizontal tab strip offset so Tab #0 sits flush at x = 0 whenever tabs fit.
        {
            let cur_off = self.tab_strip_scroll.offset();
            let max_x = f32::from(self.tab_strip_scroll.max_offset().width).max(0.0);
            let clamped_x = if max_x <= 0.5 {
                0.0
            } else {
                f32::from(cur_off.x).clamp(-max_x, 0.0)
            };
            if (f32::from(cur_off.x) - clamped_x).abs() > 0.5 || f32::from(cur_off.y).abs() > 0.5 {
                self.tab_strip_scroll.set_offset(gpui::point(px(clamped_x), px(0.0)));
            }
        }

        // Scroll the active tab into view when selection or available strip width changes.
        if self.last_active_tab_index != active_idx || self.last_tab_strip_layout != (tab_count, strip_width) {
            self.last_active_tab_index = active_idx;
            self.last_tab_strip_layout = (tab_count, strip_width);
            if let Some(idx) = active_idx {
                ensure_tab_visible(&self.tab_strip_scroll, idx);
                let handle = self.tab_strip_scroll.clone();
                window.defer(cx, move |w, _| {
                    ensure_tab_visible(&handle, idx);
                    w.refresh();
                });
            }
        }

        let drop_accent = palette.border_focus();
        let active_top_border = if editor_group_active {
            palette.tab_active_border_top()
        } else {
            palette.tab_unfocused_border_top()
        };
        let active_top_h = if editor_group_active { px(2.0) } else { px(1.0) };

        // GPUI's horizontal overflow listener handles horizontal trackpad deltas
        // and maps vertical wheel deltas onto the sole scroll axis. Registering
        // another wheel listener here applies the same delta twice.
        let mut strip = div()
            .id("center-tab-strip-scroll")
            .flex_1().min_w_0().h_full().overflow_x_scroll()
            .track_scroll(&self.tab_strip_scroll)
            .flex().items_center().justify_start();

        for (idx, entry) in tabs.iter().enumerate() {
            let is_active = active_entry.as_ref() == Some(entry);
            let is_hovered = self.hovered_tab == Some(idx);
            let is_close_hov = self.hovered_close_tab == Some(idx);
            let key = entry.inspect_key();
            let selector = format!("center-tab-{key}");
            let vis = self.describe_tab_entry(
                entry,
                &doc_map,
                &active_session_map,
                cached_sessions.as_deref().unwrap_or(&[]),
                theme,
                is_dark,
            );

            let drag_payload = DragCenterTab {
                from_index: idx,
                title: vis.title.clone(),
                is_dark,
                engine: vis.engine,
            };
            let (entry_click, entry_mid, entry_close, entry_ctx) =
                (entry.clone(), entry.clone(), entry.clone(), entry.clone());
            let pinned_for_ctx = !vis.preview;
            let show_dirty_dot = vis.dirty && !is_hovered && !is_close_hov;
            let close_icon_fg = if is_close_hov {
                theme.text_strong
            } else if is_active || is_hovered {
                theme.text_primary
            } else {
                theme.text_muted.with_alpha(0.72)
            };

            // Keep the same hitbox and element identity when the dirty marker becomes
            // a close icon. A clean inactive tab must not expose an invisible close target.
            let close_slot = div()
                .id(SharedString::from(format!("center-tab-close-{idx}")))
                .cursor_pointer().w(sp(20.0)).h(sp(20.0)).rounded(px(Radii::SM)).flex_shrink_0()
                .flex().items_center().justify_center()
                .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                .active(move |s| s.bg(rgba_color(theme.toolbar_active_bg)))
                .on_hover(cx.listener(move |this, hov: &bool, _, cx| {
                    let next = if *hov { Some(idx) } else if this.hovered_close_tab == Some(idx) { None } else { this.hovered_close_tab };
                    if this.hovered_close_tab != next { this.hovered_close_tab = next; cx.notify(); }
                }))
                .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                    cx.stop_propagation();
                    this.hovered_close_tab = None;
                    this.tab_context_menu = None;
                    this.request_close_entries(vec![entry_close.clone()], None, window, cx);
                }))
                .on_mouse_down(MouseButton::Middle, |_, _, cx| cx.stop_propagation())
                .child(if show_dirty_dot {
                    status_dot(if is_active { theme.text_strong } else { theme.text_primary }, 8.0).into_any_element()
                } else {
                    codicon(icon::CLOSE, ICON_TOOLBAR_PX, hsla_color(close_icon_fg))
                        .into_any_element()
                });

            let mut tab_el = div()
                .id(SharedString::from(selector.clone()))
                .debug_selector(move || selector.clone())
                .relative().cursor_pointer().h_full().min_w(sp(tab_max_width.min(84.0))).max_w(sp(tab_max_width)).overflow_hidden()
                .pl(sp(10.0)).pr(sp(6.0)).flex_shrink_0().flex().items_center().gap(sp(6.0))
                .border_r_1().border_color(palette.border_subtle())
                .bg(if is_active { palette.tab_active_bg() } else if is_hovered { palette.tab_hover_bg() } else { palette.tab_inactive_bg() })
                .when(!suppress_tooltips, |el| {
                    el.tooltip(chrome_tooltip_live(vis.tooltip, None, Arc::clone(&self.ctx)))
                })
                .on_hover(cx.listener(move |this, hov: &bool, _, cx| {
                    let next = if *hov { Some(idx) } else if this.hovered_tab == Some(idx) { None } else { this.hovered_tab };
                    if this.hovered_tab != next { this.hovered_tab = next; cx.notify(); }
                }))
                .on_mouse_down(MouseButton::Left, cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.tab_context_menu = None;
                    this.editor_more_menu = None;
                    if ev.click_count >= 2 && let Some(doc_id) = entry_click.as_document() {
                        this.ctx.pin_tab(doc_id);
                    }
                    this.activate_tab_entry(&entry_click, window, cx);
                }))
                .on_mouse_down(MouseButton::Middle, cx.listener(move |this, _, window, cx| {
                    cx.stop_propagation();
                    this.tab_context_menu = None;
                    this.request_close_entries(vec![entry_mid.clone()], None, window, cx);
                }))
                .on_mouse_down(MouseButton::Right, cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    this.editor_more_menu = None;
                    this.hovered_tab = None;
                    this.hovered_close_tab = None;
                    this.tab_context_menu = Some(TabContextMenuState {
                        entry: entry_ctx.clone(),
                        tab_index: idx,
                        pinned: pinned_for_ctx,
                        local_path: vis.local_path.clone(),
                        remote_path: vis.remote_path.clone(),
                        x: f32::from(ev.position.x),
                        y: f32::from(ev.position.y),
                    });
                    cx.notify();
                }))
                .on_drag(drag_payload, |drag, _, _, cx| {
                    cx.new(|_| DragCenterTabGhost {
                        title: SharedString::from(drag.title.clone()),
                        is_dark: drag.is_dark,
                        engine: drag.engine,
                    })
                })
                .drag_over::<DragCenterTab>(move |style, _, _, _| style.border_l_2().border_color(drop_accent))
                .on_drop(cx.listener(move |this, drag: &DragCenterTab, _, cx| {
                    if this.ctx.reorder_center_tab(drag.from_index, idx) {
                        this.hovered_tab = None;
                        this.hovered_close_tab = None;
                        this.tab_context_menu = None;
                        cx.notify();
                    }
                }))
                .child(bounds_probe(format!("center-tab-{key}"), &self.ctx.bounds_registry))
                .child(vis.icon_el)
                .child(
                    div().flex_1().min_w_0().max_w(sp(185.0)).truncate()
                        .text_size(sp(13.0)).italic_if(vis.preview)
                        .font_weight(FontWeight::NORMAL)
                        .text_color(if is_active {
                            palette.text_strong()
                        } else if is_hovered {
                            palette.text_primary()
                        } else {
                            palette.text_muted()
                        })
                        .child(SharedString::from(vis.title)),
                )
                .when_some(vis.dot_color, |el, col| {
                    let dot_el = if vis.is_running {
                        div()
                            .size(sp(11.0))
                            .rounded_full()
                            .bg(rgba_color(col.with_alpha(0.24)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(status_dot(col, 6.0))
                    } else {
                        div().flex_shrink_0().child(status_dot(col, 6.0))
                    };
                    el.child(div().flex_shrink_0().child(dot_el))
                })
                .child(close_slot);

            if is_active {
                tab_el = tab_el.pb(px(1.0)).child(
                    div()
                        .debug_selector(move || {
                            if editor_group_active {
                                "center-active-tab-top-border-focused".to_owned()
                            } else {
                                "center-active-tab-top-border-unfocused".to_owned()
                            }
                        })
                        .absolute().top_0().left_0().w_full().h(active_top_h).bg(active_top_border),
                );
            } else {
                tab_el = tab_el.border_b_1().border_color(palette.border_subtle());
            }
            strip = strip.child(tab_el);
        }

        // Trailing empty track: double-click -> New Untitled (`⌘N`), drop -> move to end
        strip = strip.child(
            div()
                .id("center-tab-strip-trailing-drop").flex_1().min_w(sp(16.0)).h_full()
                .border_b_1().border_color(palette.border_subtle())
                .on_mouse_down(MouseButton::Left, cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                    if ev.click_count >= 2 { this.on_new_untitled_file(&NewUntitledFile, window, cx); }
                }))
                .drag_over::<DragCenterTab>(move |style, _, _, _| style.border_l_2().border_color(drop_accent))
                .on_drop(cx.listener(move |this, drag: &DragCenterTab, _, cx| {
                    if tab_count > 1 && this.ctx.reorder_center_tab(drag.from_index, tab_count - 1) {
                        this.hovered_tab = None;
                        this.hovered_close_tab = None;
                        cx.notify();
                    }
                })),
        );

        let actions_bar = div()
            .h_full().flex_shrink_0().flex().items_center().gap(sp(action_gap)).px(sp(action_padding))
            .bg(palette.tab_inactive_bg()).border_b_1().border_color(palette.border_subtle())
            .when(show_diff_btn, |el| {
                el.child(
                    div().id("tab-action-open-diff").cursor_pointer().size(sp(action_size)).rounded(px(Radii::SM))
                        .flex().items_center().justify_center()
                        .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                        .when(!suppress_tooltips, |el| {
                            el.tooltip(chrome_tooltip_live(
                                "Open Changes Multi-Diff",
                                Some(if cfg!(target_os = "macos") { "⇧⌥⌘D" } else { "Ctrl+Alt+Shift+D" }.to_owned()),
                                Arc::clone(&self.ctx),
                            ))
                        })
                        .on_mouse_down(MouseButton::Left, cx.listener(|this, _, w, cx| {
                            this.on_open_multidiff(&OpenMultiDiff, w, cx);
                        }))
                        .child(codicon(icon::GIT_COMPARE, ICON_TOOLBAR_PX, hsla_color(theme.text_primary))),
                )
            })
            .child(
                div().id("tab-action-more").cursor_pointer().size(sp(action_size)).rounded(px(Radii::SM))
                    .flex().items_center().justify_center()
                    .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .when(!suppress_tooltips, |el| {
                        el.tooltip(chrome_tooltip_live("More Actions...", None, Arc::clone(&self.ctx)))
                    })
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, ev: &MouseDownEvent, _, cx| {
                        cx.stop_propagation();
                        this.tab_context_menu = None;
                        this.hovered_tab = None;
                        this.editor_more_menu = if this.editor_more_menu.is_some() {
                            None
                        } else {
                            Some((f32::from(ev.position.x), f32::from(ev.position.y)))
                        };
                        cx.notify();
                    }))
                    .child(codicon(icon::ELLIPSIS, ICON_TOOLBAR_PX, hsla_color(theme.text_primary))),
            );

        Some(
            div()
                .id("center-tab-bar").debug_selector(|| "center-tab-bar".to_owned())
                .relative().w_full().h(sp(TAB_BAR_HEIGHT)).flex_shrink_0().overflow_hidden()
                .flex().items_center().bg(palette.tab_inactive_bg())
                .child(bounds_probe("center-tab-bar", &self.ctx.bounds_registry))
                .child(strip)
                .child(actions_bar)
                .into_any_element(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn describe_tab_entry(
        &self,
        entry: &CenterTabEntry,
        doc_map: &HashMap<DocumentId, EditorTabSummary>,
        active_sessions: &HashMap<SessionId, &ActiveSessionSnapshot>,
        cached_sessions: &[SessionSummary],
        theme: &ThemeTokens,
        is_dark: bool,
    ) -> TabVisual {
        let plain = |title: String, tooltip: String, glyph: &'static str, col: ColorRgba| TabVisual {
            title,
            tooltip,
            dirty: false,
            preview: false,
            engine: None,
            dot_color: None,
            is_running: false,
            icon_el: codicon(glyph, ICON_ROW_PX, hsla_color(col)).into_any_element(),
            local_path: None,
            remote_path: None,
        };
        match entry {
            CenterTabEntry::Document(doc_id) => match doc_map.get(doc_id) {
                Some(tab) => {
                    let (fi, fc) = file_icon_spec(&tab.title, is_dark);
                    let is_untitled = self.ctx.doc_store.is_untitled(doc_id);
                    TabVisual {
                        title: if doc_map.values().any(|other| other.document_id != tab.document_id && other.title == tab.title) {
                            let location = self.ctx.resource_parent_label(&tab.resource, true);
                            if location.is_empty() { tab.title.clone() } else { format!("{} · {location}", tab.title) }
                        } else {
                            tab.title.clone()
                        },
                        tooltip: if is_untitled { tab.title.clone() } else { tab.resource.path.clone() },
                        dirty: tab.dirty,
                        preview: !tab.pinned,
                        engine: None,
                        dot_color: None,
                        is_running: false,
                        icon_el: codicon(fi, ICON_ROW_PX, hsla_color(fc)).into_any_element(),
                        local_path: (tab.resource.is_local() && !is_untitled).then(|| PathBuf::from(&tab.resource.path)),
                        remote_path: (!tab.resource.is_local()).then(|| tab.resource.path.clone()),
                    }
                }
                None => plain("Untitled".to_owned(), "Untitled".to_owned(), icon::FILE, theme.text_muted),
            },
            CenterTabEntry::Special(CenterViewKind::Session { session_id }) => {
                let active_snap = active_sessions.get(session_id).copied();
                let summary = cached_sessions
                    .iter()
                    .find(|s| &s.id == session_id)
                    .or_else(|| self.session_summaries.get(session_id));
                let engine = active_snap
                    .map(|s| s.engine)
                    .or_else(|| summary.map(|s| s.engine))
                    .unwrap_or(EngineKind::Claude);
                let title = summary
                    .and_then(|s| s.custom_title.as_deref())
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(ToOwned::to_owned)
                    .or_else(|| {
                        summary
                            .map(|s| s.effective_title().trim().to_owned())
                            .filter(|t| !t.is_empty())
                    })
                    .or_else(|| {
                        active_snap
                            .map(|s| s.title.trim().to_owned())
                            .filter(|t| !t.is_empty())
                    })
                    .unwrap_or_else(|| format!("{} Session", engine.display_name()));
                let cwd = active_snap
                    .map(|s| s.cwd.as_str())
                    .filter(|c| !c.is_empty())
                    .or_else(|| summary.map(|s| s.cwd.as_str()).filter(|c| !c.is_empty()))
                    .unwrap_or("");
                let summary_running = summary.is_some_and(|s| {
                    s.state == SessionState::Running
                        || self.ctx.session_manager.external_session_running(s)
                });
                let pid = active_snap
                    .and_then(|s| s.pid)
                    .or_else(|| summary.and_then(|s| s.pid))
                    .or_else(|| summary.and_then(|s| self.ctx.session_manager.external_session_pid(s)));
                let state_tag = if summary_running
                    || active_snap.is_some_and(|s| {
                        matches!(
                            s.activity,
                            ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
                        )
                    })
                {
                    Some("Running")
                } else if active_snap
                    .is_some_and(|s| s.activity == ActiveSessionActivity::NeedsAttention)
                {
                    Some("Needs Input")
                } else {
                    None
                };
                let mut detail_parts = Vec::new();
                if let Some(st) = state_tag {
                    detail_parts.push(st.to_owned());
                }
                if let Some(p) = pid {
                    detail_parts.push(format!("PID {p}"));
                }
                if !cwd.is_empty() {
                    detail_parts.push(cwd.to_owned());
                }
                let tooltip = if detail_parts.is_empty() {
                    format!("{} — {title}", engine.display_name())
                } else {
                    format!("{} — {title} ({})", engine.display_name(), detail_parts.join(" · "))
                };
                let is_running = summary_running
                    || active_snap.is_some_and(|s| {
                        matches!(
                            s.activity,
                            ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
                        )
                    });
                let dot_color = if is_running {
                    Some(theme.status_running)
                } else {
                    active_snap.and_then(|s| match s.activity {
                        ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming => {
                            Some(theme.status_running)
                        }
                        ActiveSessionActivity::NeedsAttention => Some(theme.status_waiting),
                        ActiveSessionActivity::WaitingInput => Some(theme.status_idle),
                        ActiveSessionActivity::Exited if s.exit_code.unwrap_or(0) != 0 => {
                            Some(theme.status_error)
                        }
                        ActiveSessionActivity::Exited => None,
                    })
                };
                TabVisual {
                    title,
                    tooltip,
                    dirty: false,
                    preview: false,
                    engine: Some(engine),
                    dot_color,
                    is_running,
                    icon_el: color_svg_icon(engine_icon_path(engine, is_dark), ICON_TOOLBAR_PX).into_any_element(),
                    local_path: None,
                    remote_path: None,
                }
            }
            CenterTabEntry::Special(CenterViewKind::CloudHosts) => {
                plain("Cloud Hosts".to_owned(), "Cloud Hosts Studio (SSH Fleet & SFTP)".to_owned(), icon::CLOUD, theme.accent)
            }
            CenterTabEntry::Special(CenterViewKind::Multibuffer) => {
                plain("Changes".to_owned(), "Project Multi-Diff & Editable Multibuffer".to_owned(), icon::GIT_COMPARE, theme.accent)
            }
            CenterTabEntry::Special(CenterViewKind::MultiDiff) => {
                plain("Compare".to_owned(), "Compare Two Files".to_owned(), icon::GIT_COMPARE, theme.accent)
            }
            CenterTabEntry::Special(CenterViewKind::Surface { surface_id }) => {
                plain(format!("Surface: {}", surface_id.as_str()), format!("Surface {}", surface_id.as_str()), icon::BROADCAST, theme.text_muted)
            }
            CenterTabEntry::Special(CenterViewKind::Editor) => {
                plain("Editor".to_owned(), "Editor".to_owned(), icon::FILE, theme.text_muted)
            }
        }
    }

    pub(super) fn render_tab_context_menu(
        &self,
        menu: &TabContextMenuState,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let entity = cx.entity();
        let e_dismiss = entity.clone();
        let mut spec = ContextMenuSpec::new("center-tab-ctx-menu", menu.x, menu.y, move |_, _, cx| {
            e_dismiss.update(cx, |wb, cx| {
                wb.tab_context_menu = None;
                wb.tab_context_menu_nav.mark_closed();
                cx.notify();
            });
        })
        .min_width(210.0)
        .restore_focus(Some(self.primary_focus_handle(cx)));

        let target = menu.entry.clone();
        let idx = menu.tab_index;
        let is_session = target.as_session().cloned();
        let (e_close, t_close) = (entity.clone(), target.clone());
        spec = spec.action(
            "tab-ctx-close",
            if is_session.is_some() { "Detach Tab (Keep Running)" } else { "Close" },
            Some(if cfg!(target_os = "macos") { "⌘W" } else { "Ctrl+W" }),
            move |_, w, cx| {
                e_close.update(cx, |wb, cx| {
                    wb.tab_context_menu = None;
                    wb.tab_context_menu_nav.mark_closed();
                    wb.request_close_entries(vec![t_close.clone()], None, w, cx);
                });
            },
        );

        if let Some(sid) = is_session {
            let (e_ren, s_ren) = (entity.clone(), sid.clone());
            spec = spec
                .separator()
                .action_with_icon("tab-ctx-sess-rename", "Rename Session...", icon::EDIT, None::<&str>, move |_, w, cx| {
                    e_ren.update(cx, |wb, cx| {
                        wb.tab_context_menu = None;
                        wb.tab_context_menu_nav.mark_closed();
                        wb.activate_tab_entry(&CenterTabEntry::session(s_ren.clone()), w, cx);
                        wb.agent_pty_host.update(cx, |host, cx| {
                            host.begin_session_rename(s_ren.clone(), w, cx);
                        });
                        cx.notify();
                    });
                });
            if self.ctx.is_session_using_webview(&sid) {
                // Disposing a native extension host is not a PTY termination.
                let (e_reload, s_reload) = (entity.clone(), sid.clone());
                let (e_dispose, s_dispose) = (entity.clone(), sid.clone());
                spec = spec.action_with_icon("tab-ctx-sess-reload", "Reload Extension Webview", icon::REFRESH, None::<&str>, move |_, w, cx| {
                    e_reload.update(cx, |wb, cx| {
                        wb.tab_context_menu = None;
                        wb.tab_context_menu_nav.mark_closed();
                        wb.activate_tab_entry(&CenterTabEntry::session(s_reload.clone()), w, cx);
                        wb.agent_pty_host.update(cx, |host, cx| host.reload_webview_session(&s_reload, cx));
                        cx.notify();
                    });
                });
                if !self.ctx.is_codex_read_only_tab(&sid) {
                    let (e_cli, s_cli) = (entity.clone(), sid.clone());
                    spec = spec.action_with_icon("tab-ctx-sess-switch-cli", "Switch to CLI Terminal", icon::TERMINAL, None::<&str>, move |_, w, cx| {
                        e_cli.update(cx, |wb, cx| {
                            wb.tab_context_menu = None;
                            wb.tab_context_menu_nav.mark_closed();
                            wb.ctx.set_session_cli_terminal_mode(&s_cli, true);
                            wb.activate_tab_entry(&CenterTabEntry::session(s_cli.clone()), w, cx);
                            cx.notify();
                        });
                    });
                }
                spec = spec.danger_with_icon("tab-ctx-sess-dispose", "Close & Dispose Webview", icon::CLOSE, None::<&str>, move |_, w, cx| {
                    e_dispose.update(cx, |wb, cx| {
                        wb.tab_context_menu = None;
                        wb.tab_context_menu_nav.mark_closed();
                        wb.ctx.close_and_dispose_webview_session(&s_dispose);
                        wb.agent_pty_host.update(cx, |host, cx| host.close_session_tab_view(&s_dispose, cx));
                        wb.reconcile_empty_editor_center_view();
                        wb.restore_primary_focus(w, cx);
                        cx.notify();
                    });
                });
            } else {
                if self.ctx.can_session_use_webview(&sid) {
                    let (e_wv, s_wv) = (entity.clone(), sid.clone());
                    spec = spec.action_with_icon("tab-ctx-sess-switch-webview", "Switch to Extension Webview", icon::SPARKLE, None::<&str>, move |_, w, cx| {
                        e_wv.update(cx, |wb, cx| {
                            wb.tab_context_menu = None;
                            wb.tab_context_menu_nav.mark_closed();
                            wb.ctx.set_session_cli_terminal_mode(&s_wv, false);
                            wb.activate_tab_entry(&CenterTabEntry::session(s_wv.clone()), w, cx);
                            cx.notify();
                        });
                    });
                }
                let pty_running = self.ctx.terminal_registry.read().ok().and_then(|reg| {
                    let tid = reg.terminal_for_session(&sid)?;
                    reg.get(&tid)
                }).is_some_and(|t| t.running);
                if pty_running {
                    let (e_int, s_int) = (entity.clone(), sid.clone());
                    spec = spec.action_with_icon("tab-ctx-sess-interrupt", "Interrupt (Ctrl+C)", icon::DEBUG_STOP, None::<&str>, move |_, _, cx| {
                        e_int.update(cx, |wb, cx| {
                            wb.tab_context_menu = None;
                            wb.tab_context_menu_nav.mark_closed();
                            if let Err(err) = wb.ctx.interrupt_session(&s_int) {
                                wb.ctx.set_status_notice(format!("Interrupt failed: {err}"), true);
                            }
                            cx.notify();
                        });
                    });
                }
                let (e_rst, s_rst) = (entity.clone(), sid.clone());
                spec = spec.action_with_icon("tab-ctx-sess-restart", "Restart / Resume", icon::DEBUG_RESTART, None::<&str>, move |_, _, cx| {
                    e_rst.update(cx, |wb, cx| {
                        wb.tab_context_menu = None;
                        wb.tab_context_menu_nav.mark_closed();
                        if let Err(err) = wb.ctx.restart_session_pty(&s_rst) {
                            wb.ctx.set_status_notice(format!("Restart failed: {err}"), true);
                        }
                        cx.notify();
                    });
                });
                if pty_running {
                    let (e_term, s_term) = (entity.clone(), sid);
                    spec = spec.separator().danger_with_icon("tab-ctx-sess-terminate", "Terminate & Close", icon::CLOSE, None::<&str>, move |_, w, cx| {
                        e_term.update(cx, |wb, cx| { wb.tab_context_menu = None; wb.tab_context_menu_nav.mark_closed(); wb.terminate_and_close_session_tab(&s_term, w, cx); });
                    });
                }
            }
        } else {
            let (e_others, t_others, e_right, e_saved) = (entity.clone(), target.clone(), entity.clone(), entity.clone());
            spec = spec
                .action("tab-ctx-close-others", "Close Others", None::<&str>, move |_, w, cx| {
                    e_others.update(cx, |wb, cx| {
                        wb.tab_context_menu = None;
                        wb.tab_context_menu_nav.mark_closed();
                        let targets = wb.ctx.center_tabs().into_iter().filter(|t| t != &t_others).collect();
                        wb.request_close_entries(targets, Some(t_others.clone()), w, cx);
                    });
                })
                .action("tab-ctx-close-right", "Close to the Right", None::<&str>, move |_, w, cx| {
                    e_right.update(cx, |wb, cx| {
                        wb.tab_context_menu = None;
                        wb.tab_context_menu_nav.mark_closed();
                        let targets = wb.ctx.center_tabs().into_iter().skip(idx + 1).collect();
                        wb.request_close_entries(targets, None, w, cx);
                    });
                })
                .action("tab-ctx-close-saved", "Close Saved", None::<&str>, move |_, w, cx| {
                    e_saved.update(cx, |wb, cx| {
                        wb.tab_context_menu = None;
                        wb.tab_context_menu_nav.mark_closed();
                        wb.on_close_saved_tabs(&CloseSavedTabs, w, cx);
                    });
                });

            if let Some(doc_id) = target.as_document().cloned() {
                let (e_pin, was_pinned) = (entity.clone(), menu.pinned);
                spec = spec.separator().action(
                    "tab-ctx-pin",
                    if was_pinned { "Unpin Tab" } else { "Keep Open / Pin" },
                    None::<&str>,
                    move |_, _, cx| {
                        e_pin.update(cx, |wb, cx| {
                            wb.tab_context_menu = None;
                            wb.tab_context_menu_nav.mark_closed();
                            if was_pinned { let _ = wb.ctx.doc_store.set_pinned(&doc_id, false); } else { wb.ctx.pin_tab(&doc_id); }
                            cx.notify();
                        });
                    },
                );
            }
            if let Some(copy_path) = menu.local_path.as_ref().map(|p| p.to_string_lossy().into_owned()).or_else(|| menu.remote_path.clone()) {
                let e_cp = entity.clone();
                spec = spec.action_with_icon("tab-ctx-copy-path", "Copy Path", icon::COPY, None::<&str>, move |_, _, cx| {
                    cx.write_to_clipboard(ClipboardItem::new_string(copy_path.clone()));
                    e_cp.update(cx, |wb, cx| {
                        wb.tab_context_menu = None;
                        wb.tab_context_menu_nav.mark_closed();
                        wb.ctx.set_status_notice("Copied path to clipboard", false);
                        cx.notify();
                    });
                });
            }
            if let Some(lp) = menu.local_path.clone() {
                let e_rev = entity.clone();
                spec = spec.action("tab-ctx-reveal", if cfg!(target_os = "macos") { "Reveal in Finder" } else { "Reveal in File Explorer" }, None::<&str>, move |_, _, cx| {
                    reveal_in_file_manager(&lp);
                    e_rev.update(cx, |wb, cx| { wb.tab_context_menu = None; wb.tab_context_menu_nav.mark_closed(); cx.notify(); });
                });
            }
        }

        let e_all = entity.clone();
        spec = spec.separator().action("tab-ctx-close-all", "Close All", None::<&str>, move |_, w, cx| {
            e_all.update(cx, |wb, cx| { wb.tab_context_menu = None; wb.tab_context_menu_nav.mark_closed(); wb.on_close_all_tabs(&CloseAllTabs, w, cx); });
        });
        render_context_menu(spec, theme, &self.tab_context_menu_nav, window, cx.entity_id())
    }

    pub(super) fn render_editor_more_menu(
        &self,
        anchor: (f32, f32),
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let entity = cx.entity();
        let (e_dis, e_new, e_pin, e_oth, e_sav, e_all) =
            (entity.clone(), entity.clone(), entity.clone(), entity.clone(), entity.clone(), entity.clone());
        let mut spec = ContextMenuSpec::new("editor-more-menu", anchor.0, anchor.1, move |_, _, cx| {
            e_dis.update(cx, |wb, cx| { wb.editor_more_menu = None; wb.editor_more_menu_nav.mark_closed(); cx.notify(); });
        })
        .action("more-new-untitled", "New Untitled File", Some(if cfg!(target_os = "macos") { "⌘N" } else { "Ctrl+N" }), move |_, w, cx| {
            e_new.update(cx, |wb, cx| { wb.editor_more_menu = None; wb.editor_more_menu_nav.mark_closed(); wb.on_new_untitled_file(&NewUntitledFile, w, cx); });
        });
        if matches!(self.ctx.active_center_tab(), Some(CenterTabEntry::Document(_))) {
            spec = spec.action("more-pin", "Keep Open / Pin Active Tab", None::<&str>, move |_, w, cx| {
                e_pin.update(cx, |wb, cx| { wb.editor_more_menu = None; wb.editor_more_menu_nav.mark_closed(); wb.on_pin_active_tab(&PinActiveTab, w, cx); });
            });
        }
        let spec = spec.separator()
        .action("more-close-others", "Close Others", None::<&str>, move |_, w, cx| {
            e_oth.update(cx, |wb, cx| { wb.editor_more_menu = None; wb.editor_more_menu_nav.mark_closed(); wb.on_close_other_tabs(&CloseOtherTabs, w, cx); });
        })
        .action("more-close-saved", "Close Saved", None::<&str>, move |_, w, cx| {
            e_sav.update(cx, |wb, cx| { wb.editor_more_menu = None; wb.editor_more_menu_nav.mark_closed(); wb.on_close_saved_tabs(&CloseSavedTabs, w, cx); });
        })
        .action("more-close-all", "Close All", None::<&str>, move |_, w, cx| {
            e_all.update(cx, |wb, cx| { wb.editor_more_menu = None; wb.editor_more_menu_nav.mark_closed(); wb.on_close_all_tabs(&CloseAllTabs, w, cx); });
        });
        render_context_menu(spec, theme, &self.editor_more_menu_nav, window, cx.entity_id())
    }
}

trait ItalicIfExt: Sized {
    fn italic_if(self, cond: bool) -> Self;
}
impl ItalicIfExt for gpui::Div {
    fn italic_if(self, cond: bool) -> Self { if cond { self.italic() } else { self } }
}
