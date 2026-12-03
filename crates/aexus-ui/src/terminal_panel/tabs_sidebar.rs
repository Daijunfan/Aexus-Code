//! Right-side Shell Instances sidebar (`tabs_sidebar.rs`).
//!
//! Operates strictly on `TerminalKind::Shell` instances (`snapshot.shells`), featuring:
//! - Full-color OS brand icons & crisp `2px` remote host badges (ZERO `999px` pills).
//! - Drag-and-drop reorder within the sidebar and drag-onto-cell pane assignment.
//! - Inline rename powered by [`NativeTextInput`].
//! - Conditional hover action mounting (Split, Rename, Kill) with ZERO `opacity(0.0)` click-traps.

use std::sync::Arc;

use aexus_contract::{TerminalId, TerminalSummary};
use aexus_design::ColorRgba;
use gpui::prelude::*;
use gpui::{
    AnyElement, ClickEvent, Context, Entity, FontWeight, MouseButton, MouseDownEvent, SharedString, Subscription, Window,
    div, px, rgb, rgba,
};

use crate::assets::{chrome_tooltip_live, codicon, color_svg_icon, icon, os_icon_path};
use crate::components::{NativeTextInput, TextInputEvent, TextInputOptions, status_dot};
use crate::state::WorkbenchContext;
use crate::theme::{ICON_ROW_PX, hsla_color, rgba_color, sp, ui_font};

use super::TerminalGridView;

pub(super) const TERMINAL_TABS_SIDEBAR_WIDTH_PX: f32 = 176.0;

pub(super) fn terminal_tab_label(summary: &TerminalSummary) -> String {
    let cwd = summary.cwd.trim_end_matches(['/', '\\']);
    match cwd.rsplit(['/', '\\']).next().filter(|name| !name.is_empty() && *name != "~") {
        Some(name) => format!("{name} · {}", summary.title),
        None => summary.title.clone(),
    }
}

/// Drag payload for reordering bottom shell instances or dropping them into 2D grid cells.
#[derive(Clone, Debug)]
pub(super) struct DragTerminalItem {
    pub(super) terminal_id: TerminalId,
    pub(super) title: String,
    pub(super) source_cell: Option<usize>,
    pub(super) is_dark: bool,
}

pub(super) struct DragTerminalItemGhost {
    pub(super) title: SharedString,
    pub(super) is_dark: bool,
}

impl Render for DragTerminalItemGhost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let (bg, border, fg) = if self.is_dark {
            (rgb(0x252526), rgb(0x454545), rgb(0xE0E0E0))
        } else {
            (rgb(0xFFFFFF), rgb(0xD4D4D4), rgb(0x1F1F1F))
        };
        div()
            .px(sp(8.0))
            .py(sp(4.0))
            .rounded(px(4.0))
            .bg(bg)
            .border_1()
            .border_color(border)
            .shadow_md()
            .font(ui_font())
            .text_size(sp(12.0))
            .text_color(fg)
            .child(self.title.clone())
    }
}

/// Active inline-rename session for a single shell tab row.
pub(super) struct TabRenameState {
    pub(super) terminal_id: TerminalId,
    pub(super) input: Entity<NativeTextInput>,
    _sub: Subscription,
}

impl TabRenameState {
    pub(super) fn start(
        terminal_id: TerminalId,
        initial_title: String,
        ctx: Arc<WorkbenchContext>,
        window: &mut Window,
        cx: &mut Context<TerminalGridView>,
    ) -> Self {
        let theme = ctx.theme();
        let theme_ctx = Arc::clone(&ctx);
        let options = TextInputOptions::inline_rename("term-tab-rename-input")
            .debug_selector("term-tab-rename-input")
            .placeholder("Terminal name");

        let input = cx.new(|input_cx| {
            NativeTextInput::new(options, theme, input_cx)
                .with_initial_text(initial_title)
                .with_theme_provider(Arc::new(move || theme_ctx.theme()))
        });

        let sub = cx.subscribe_in(
            &input,
            window,
            |this, _inp, ev: &TextInputEvent, window, cx| match ev {
                TextInputEvent::Submitted(val) => {
                    this.commit_tab_rename(val.clone(), window, cx);
                }
                TextInputEvent::Cancelled => {
                    this.cancel_tab_rename(window, cx);
                }
                TextInputEvent::Blurred => {
                    let current = this
                        .tab_rename
                        .as_ref()
                        .map(|r| r.input.read(cx).text().to_owned());
                    if let Some(val) = current {
                        this.commit_tab_rename(val, window, cx);
                    }
                }
                TextInputEvent::Changed(_) | TextInputEvent::Focused => {}
            },
        );

        input.update(cx, |inp, inp_cx| {
            inp.select_all(inp_cx);
            inp.focus(window);
        });

        Self {
            terminal_id,
            input,
            _sub: sub,
        }
    }
}

impl TerminalGridView {
    pub(super) fn begin_tab_rename(
        &mut self,
        terminal_id: TerminalId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.context_menu = None;
        self.grid_menu_open = false;
        let initial = self
            .projection
            .snapshot
            .shell_index_by_id
            .get(&terminal_id)
            .and_then(|&idx| self.projection.snapshot.shells.get(idx))
            .map(|s| s.title.clone())
            .unwrap_or_else(|| "Terminal".to_owned());
        self.tab_rename = Some(TabRenameState::start(
            terminal_id,
            initial,
            Arc::clone(&self.ctx),
            window,
            cx,
        ));
        cx.notify();
    }

    pub(super) fn commit_tab_rename(
        &mut self,
        new_title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(rename) = self.tab_rename.take() else {
            return;
        };
        let trimmed = new_title.trim();
        if !trimmed.is_empty() {
            self.rename_shell_terminal(&rename.terminal_id, trimmed.to_owned(), cx);
        }
        self.focus_active_terminal(window, cx);
        cx.notify();
    }

    pub(super) fn cancel_tab_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.tab_rename.take().is_some() {
            self.focus_active_terminal(window, cx);
            cx.notify();
        }
    }

    pub(super) fn render_tabs_sidebar(
        &self,
        panel_has_focus: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.list_hover_bg);
        let drop_accent = rgba_color(t.border_focus);
        let suppress_tips = self.tooltips_suppressed() || self.tab_rename.is_some();
        let shells = &self.projection.snapshot.shells;

        let mut sidebar = div()
            .id("terminal-tabs-sidebar")
            .debug_selector(|| "terminal-tabs-sidebar".to_owned())
            .w(sp(TERMINAL_TABS_SIDEBAR_WIDTH_PX))
            .h_full()
            .flex_shrink_0()
            .border_l_1()
            .border_color(rgba_color(t.border_subtle))
            .bg(rgba_color(t.panel_bg))
            .py(sp(4.0))
            .flex()
            .flex_col()
            .gap(sp(1.0))
            .overflow_y_scroll();

        for &shell_idx in &self.projection.ordered_shell_indices {
            let Some(summary) = shells.get(shell_idx) else {
                continue;
            };
            let tid = summary.id.clone();
            let hover_tid = tid.clone();
            let click_tid = tid.clone();
            let mid_tid = tid.clone();
            let ctx_tid = tid.clone();
            let over_tid = tid.clone();
            let drop_tid = tid.clone();
            let split_tid = tid.clone();
            let rename_tid = tid.clone();
            let kill_tid = tid.clone();

            let is_focused = summary.attached_cell == Some(self.focused_cell);
            let is_active_sel = is_focused && panel_has_focus;
            let is_hovered = self.hovered_sidebar_id.as_ref() == Some(&tid);
            let is_renaming = self
                .tab_rename
                .as_ref()
                .is_some_and(|r| r.terminal_id == tid);

            let host_badge = (!summary.host.is_local()).then(|| summary.host.as_str().to_owned());
            let label = terminal_tab_label(summary);
            let drag_title = match &host_badge {
                Some(h) => format!("{h} · {label}"),
                None => label.clone(),
            };
            let drag_payload = DragTerminalItem {
                terminal_id: tid.clone(),
                title: drag_title,
                source_cell: summary.attached_cell,
                is_dark,
            };

            let row_fg = if is_active_sel {
                rgba_color(t.list_active_selection_fg)
            } else {
                rgba_color(t.text_primary)
            };
            let action_hover_bg = if is_active_sel && is_dark {
                rgba(0xFFFFFF24)
            } else {
                rgba_color(t.toolbar_hover_bg)
            };
            let action_icon_col = if is_active_sel {
                hsla_color(t.list_active_selection_fg)
            } else {
                hsla_color(t.text_muted)
            };

            let row_id = SharedString::from(format!("term-tab-row-{}", tid.as_str()));
            let mut row = div()
                .id(row_id)
                .relative()
                .flex_shrink_0()
                .h(sp(24.0))
                .w_full()
                .overflow_hidden()
                .px(sp(8.0))
                .flex()
                .items_center()
                .justify_between()
                .gap(sp(4.0))
                .cursor_pointer()
                .when(is_focused, |el| {
                    el.bg(rgba_color(if panel_has_focus {
                        t.list_active_selection_bg
                    } else {
                        t.list_inactive_selection_bg
                    }))
                })
                .when(!is_focused, |el| el.hover(move |s| s.bg(hover_bg)))
                .on_hover(cx.listener(move |this, hovered: &bool, _w, cx| {
                    if *hovered {
                        if this.hovered_sidebar_id.as_ref() != Some(&hover_tid) {
                            this.hovered_sidebar_id = Some(hover_tid.clone());
                            cx.notify();
                        }
                    } else if this.hovered_sidebar_id.as_ref() == Some(&hover_tid) {
                        this.hovered_sidebar_id = None;
                        cx.notify();
                    }
                }))
                .on_drag(
                    drag_payload,
                    move |drag: &DragTerminalItem, _offset, _window, cx| {
                        let title = SharedString::from(drag.title.clone());
                        let is_dark = drag.is_dark;
                        cx.new(|_| DragTerminalItemGhost { title, is_dark })
                    },
                )
                .drag_over::<DragTerminalItem>(move |style, drag, _window, _cx| {
                    if drag.terminal_id != over_tid {
                        style.border_t_2().border_color(drop_accent)
                    } else {
                        style
                    }
                })
                .on_drop(cx.listener(
                    move |this, drag: &DragTerminalItem, _window, cx| {
                        this.reorder_terminal_session(&drag.terminal_id, &drop_tid, cx);
                    },
                ))
                // Resolve selection on completed clicks, not mouse-down.
                // GPUI needs the original left press to initiate on_drag.
                .on_click(cx.listener(move |this, ev: &ClickEvent, window, cx| {
                    cx.stop_propagation();
                    if this.tab_rename.as_ref().is_some_and(|r| r.terminal_id == click_tid) {
                        return;
                    }
                    if ev.click_count() >= 2 {
                        this.begin_tab_rename(click_tid.clone(), window, cx);
                    } else {
                        this.assign_session_to_focused_cell(click_tid.clone(), window, cx);
                    }
                }))
                .on_mouse_down(
                    MouseButton::Middle,
                    cx.listener(move |this, _, _w, cx| {
                        cx.stop_propagation();
                        this.kill_session(mid_tid.clone(), cx);
                    }),
                )
                .on_mouse_down(
                    MouseButton::Right,
                    cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        this.open_session_context_menu(ctx_tid.clone(), ev.position, window, cx);
                    }),
                );

            if is_focused {
                row = row.child(
                    div()
                        .absolute()
                        .left_0()
                        .top_0()
                        .bottom_0()
                        .w(px(2.0))
                        .bg(rgba_color(t.border_focus)),
                );
            }

            let os_kind = self.ctx.resolve_os_icon_for_host(&summary.host);
            let mut lead = div()
                .flex()
                .items_center()
                .gap(sp(6.0))
                .min_w_0()
                .flex_1()
                .overflow_hidden()
                .child(color_svg_icon(os_icon_path(os_kind, is_dark), ICON_ROW_PX));

            if is_renaming && let Some(ref ren) = self.tab_rename {
                lead = lead.child(div().min_w_0().flex_1().child(ren.input.clone()));
            } else {
                let tooltip = match &host_badge {
                    Some(host) => format!("{} · {host}:{}", summary.title, summary.cwd),
                    None => format!("{} · {}", summary.title, summary.cwd),
                };
                lead = lead.child(
                    div()
                        .id("term-tab-label")
                        .min_w_0()
                        .flex_1()
                        .text_size(sp(12.0))
                        .text_color(row_fg)
                        .truncate()
                        .when(!suppress_tips, |el| {
                            el.tooltip(chrome_tooltip_live(tooltip, None, Arc::clone(&self.ctx)))
                        })
                        .child(SharedString::from(label)),
                );
                if let Some(host) = host_badge
                    && !is_hovered
                {
                    let (hb_bg, hb_fg) = if is_active_sel {
                        if is_dark {
                            (
                                ColorRgba::from_rgba(255, 255, 255, 38),
                                ColorRgba::from_rgb(0xFFFFFF),
                            )
                        } else {
                            (
                                ColorRgba::from_rgb(0xD4D4D4),
                                t.list_active_selection_fg,
                            )
                        }
                    } else if is_dark {
                        (ColorRgba::from_rgb(0x2B2B2B), t.text_secondary)
                    } else {
                        (ColorRgba::from_rgb(0xE5E5E5), t.text_secondary)
                    };
                    lead = lead.child(
                        div()
                            .flex_shrink_0()
                            .max_w(sp(64.0))
                            .h(sp(17.0))
                            .px(sp(4.5))
                            .rounded(px(3.0))
                            .bg(rgba_color(hb_bg))
                            .flex()
                            .items_center()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgba_color(hb_fg))
                            .min_w_0()
                            .truncate()
                            .child(SharedString::from(host)),
                    );
                }
            }

            row = row.child(lead);

            // VIS-03: Conditionally mount hover actions ONLY when hovered (zero `opacity(0.0)` traps).
            if is_hovered && !is_renaming {
                row = row.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(sp(1.0))
                        .flex_shrink_0()
                        .child(
                            div()
                                .id(SharedString::from(format!("term-tab-split-{}", tid.as_str())))
                                .cursor_pointer()
                                .size(sp(20.0))
                                .rounded(px(4.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .hover(move |s| s.bg(action_hover_bg))
                                .when(!suppress_tips, |el| {
                                    el.tooltip(chrome_tooltip_live(
                                        "Split Terminal",
                                        None,
                                        Arc::clone(&self.ctx),
                                    ))
                                })
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.assign_session_to_focused_cell(
                                            split_tid.clone(),
                                            window,
                                            cx,
                                        );
                                        this.split_terminal_direction(false, window, cx);
                                    }),
                                )
                                .child(codicon(icon::SPLIT_HORIZONTAL, ICON_ROW_PX, action_icon_col)),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!(
                                    "term-tab-rename-{}",
                                    tid.as_str()
                                )))
                                .cursor_pointer()
                                .size(sp(20.0))
                                .rounded(px(4.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .hover(move |s| s.bg(action_hover_bg))
                                .when(!suppress_tips, |el| {
                                    el.tooltip(chrome_tooltip_live(
                                        "Rename Terminal",
                                        None,
                                        Arc::clone(&self.ctx),
                                    ))
                                })
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.begin_tab_rename(rename_tid.clone(), window, cx);
                                    }),
                                )
                                .child(codicon(icon::EDIT, ICON_ROW_PX, action_icon_col)),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("term-tab-kill-{}", tid.as_str())))
                                .cursor_pointer()
                                .size(sp(20.0))
                                .rounded(px(4.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .hover(move |s| s.bg(action_hover_bg))
                                .when(!suppress_tips, |el| {
                                    el.tooltip(chrome_tooltip_live(
                                        "Kill Terminal",
                                        None,
                                        Arc::clone(&self.ctx),
                                    ))
                                })
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, _w, cx| {
                                        cx.stop_propagation();
                                        this.kill_session(kill_tid.clone(), cx);
                                    }),
                                )
                                .child(codicon(icon::TRASH, ICON_ROW_PX, action_icon_col)),
                        ),
                );
            } else if !is_renaming {
                // VS Code shows zero status dots on idle running shells; only show subtle indicator
                // when exited or when background shell has unread output.
                if !summary.running {
                    row = row.child(status_dot(t.status_error, 6.0));
                } else if summary.unread_output && !is_focused {
                    row = row.child(status_dot(t.accent, 6.0));
                }
            }

            sidebar = sidebar.child(row);
        }

        sidebar.into_any_element()
    }
}
