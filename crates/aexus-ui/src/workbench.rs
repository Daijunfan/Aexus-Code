//! Root `AexusWorkbench` shell combining all GPUI views, 48px IDE Activity Bar,
//! shared 35px VS Code Center Editor Tab Bar, 1px hairline drag sashes, 22px global Status Bar,
//! keybindings, and live `UiRefreshEvent` broadcast subscription.
//!
//! Enforces:
//! - **Structural Fix #1**: `⌥⌘A` IDE <-> ADE mode switch swaps independent `ModeLayoutMemory`
//!   and bumps `LayoutEpoch`, NEVER force-opening a collapsed left sidebar and NEVER dropping
//!   `TerminalGridView` or `SessionRailView` entities.
//! - **Structural Fix #2**: First open of the Right AI panel uses `compute_initial_right_panel_width`,
//!   and interactive drag resizing sets `right_user_resized = true` using `clamp_right_panel_manual_width`
//!   so a user-widened AI rail is NEVER shrunk back down.

use aexus_contract::{CenterViewKind, PanelId, WorkbenchMode};
use aexus_design::geometry::{ACTIVITY_BAR_WIDTH_PX, STATUS_STRIP_HEIGHT_PX, TAB_BAR_HEIGHT_PX};
use aexus_design::{
    DesktopPlatform, Radii, ThemeTokens, clamp_bottom_panel_height, clamp_left_sidebar_width,
    clamp_right_panel_manual_width,
};
use gpui::prelude::*;
use gpui::{
    App, Context, CursorStyle, Entity, FocusHandle, Focusable, KeyBinding, MouseButton,
    MouseMoveEvent, MouseUpEvent, SharedString, Subscription, Window, actions, div, px,
};

use crate::activity_bar::ActivityBarView;
use crate::assets::{codicon, icon};
use crate::cloud_hosts_view::CloudHostsView;
use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::editor_view::EditorView;
use crate::multibuffer_view::MultibufferView;
use crate::omni_jump::{OmniJumpEvent, OmniJumpView};
use crate::session_rail::SessionRailView;
use crate::sidebar::SidebarView;
use crate::status_bar::StatusBarView;
use crate::surface_view::SurfaceView;
use crate::terminal_grid::TerminalGridView;
use crate::theme::{hsla_color, rgba_color, ui_font};
use crate::titlebar::{TitleBarEvent, TitleBarView};

actions!(
    aexus_workbench,
    [
        ToggleMode,
        ToggleLeftPanel,
        ToggleBottomPanel,
        ToggleRightPanel,
        OpenOmniJump,
        OpenCommandPalette,
        OpenMultiDiff,
        SaveAllMultibuffer,
        ToggleTheme,
        QuitApp,
    ]
);

/// Registers all global Aexus Code keybindings on the GPUI `App`.
pub fn register_keybindings(cx: &mut App) {
    let is_mac = matches!(DesktopPlatform::current(), DesktopPlatform::MacOs);
    if is_mac {
        cx.bind_keys([
            KeyBinding::new("alt-cmd-a", ToggleMode, None),
            KeyBinding::new("cmd-b", ToggleLeftPanel, None),
            KeyBinding::new("cmd-j", ToggleBottomPanel, None),
            KeyBinding::new("alt-cmd-b", ToggleRightPanel, None),
            KeyBinding::new("alt-cmd-j", OpenOmniJump, None),
            KeyBinding::new("cmd-p", OpenOmniJump, None),
            KeyBinding::new("shift-cmd-p", OpenCommandPalette, None),
            KeyBinding::new("shift-alt-cmd-d", OpenMultiDiff, None),
            KeyBinding::new("alt-cmd-s", SaveAllMultibuffer, None),
            KeyBinding::new("alt-cmd-t", ToggleTheme, None),
            KeyBinding::new("cmd-q", QuitApp, None),
        ]);
    } else {
        cx.bind_keys([
            KeyBinding::new("alt-ctrl-a", ToggleMode, None),
            KeyBinding::new("ctrl-b", ToggleLeftPanel, None),
            KeyBinding::new("ctrl-j", ToggleBottomPanel, None),
            KeyBinding::new("alt-ctrl-b", ToggleRightPanel, None),
            KeyBinding::new("alt-ctrl-j", OpenOmniJump, None),
            KeyBinding::new("ctrl-p", OpenOmniJump, None),
            KeyBinding::new("shift-ctrl-p", OpenCommandPalette, None),
            KeyBinding::new("shift-alt-ctrl-d", OpenMultiDiff, None),
            KeyBinding::new("alt-ctrl-s", SaveAllMultibuffer, None),
            KeyBinding::new("alt-ctrl-t", ToggleTheme, None),
            KeyBinding::new("ctrl-q", QuitApp, None),
        ]);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DragTarget {
    Left,
    Right,
    Bottom,
}

pub struct AexusWorkbench {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    titlebar: Entity<TitleBarView>,
    activity_bar: Entity<ActivityBarView>,
    sidebar: Entity<SidebarView>,
    editor_view: Entity<EditorView>,
    multibuffer_view: Entity<MultibufferView>,
    surface_view: Entity<SurfaceView>,
    omni_jump: Entity<OmniJumpView>,
    terminal_grid: Entity<TerminalGridView>,
    session_rail: Entity<SessionRailView>,
    cloud_hosts_view: Entity<CloudHostsView>,
    status_bar: Entity<StatusBarView>,
    dragging: Option<DragTarget>,
    pending_open_omnijump: bool,
    _subscriptions: Vec<Subscription>,
}

impl Focusable for AexusWorkbench {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl AexusWorkbench {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        let titlebar = cx.new(|cx| TitleBarView::new(ctx.clone(), cx));
        let activity_bar = cx.new(|cx| ActivityBarView::new(ctx.clone(), cx));
        let sidebar = cx.new(|cx| SidebarView::new(ctx.clone(), cx));
        let editor_view = cx.new(|cx| EditorView::new(ctx.clone(), cx));
        let multibuffer_view = cx.new(|cx| MultibufferView::new(ctx.clone(), cx));
        let surface_view = cx.new(|cx| SurfaceView::new(ctx.clone(), cx));
        let omni_jump = cx.new(|cx| OmniJumpView::new(ctx.clone(), cx));
        let terminal_grid = cx.new(|cx| TerminalGridView::new(ctx.clone(), cx));
        let session_rail = cx.new(|cx| SessionRailView::new(ctx.clone(), cx));
        let cloud_hosts_view = cx.new(|cx| CloudHostsView::new(ctx.clone(), cx));
        let status_bar = cx.new(|cx| StatusBarView::new(ctx.clone(), cx));

        let sub_titlebar = cx.subscribe(&titlebar, |this, _tb, ev: &TitleBarEvent, cx| match ev {
            TitleBarEvent::OpenOmniJump => {
                this.pending_open_omnijump = true;
                cx.notify();
            }
            TitleBarEvent::TogglePanel(_) => {
                cx.notify();
            }
        });

        let sub_omni = cx.subscribe(&omni_jump, |_this, _oj, _ev: &OmniJumpEvent, cx| {
            cx.notify();
        });

        // Subscribe to `ctx.ui_events` broadcast so CLI / IPC / background mutations repaint immediately.
        let mut ui_rx = ctx.ui_events.subscribe();
        let tokio_handle = ctx.tokio.clone();
        cx.spawn(async move |this, cx| {
            loop {
                let recv_res = tokio_handle
                    .spawn(async move {
                        let res = ui_rx.recv().await;
                        (res, ui_rx)
                    })
                    .await;

                let Ok((ev_res, next_rx)) = recv_res else {
                    break;
                };
                ui_rx = next_rx;

                match ev_res {
                    Ok(UiRefreshEvent::QuitRequested) => {
                        let _ = cx.update(|app| app.quit());
                        break;
                    }
                    Ok(ev) => {
                        let updated = this.update(cx, |workbench, cx| {
                            workbench.handle_refresh_event(&ev, cx);
                            cx.notify();
                        });
                        if updated.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = this.update(cx, |_workbench, cx| cx.notify());
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        })
        .detach();

        Self {
            ctx,
            focus_handle: cx.focus_handle(),
            titlebar,
            activity_bar,
            sidebar,
            editor_view,
            multibuffer_view,
            surface_view,
            omni_jump,
            terminal_grid,
            session_rail,
            cloud_hosts_view,
            status_bar,
            dragging: None,
            pending_open_omnijump: false,
            _subscriptions: vec![sub_titlebar, sub_omni],
        }
    }

    fn handle_refresh_event(&mut self, ev: &UiRefreshEvent, cx: &mut Context<Self>) {
        match ev {
            UiRefreshEvent::WorkspaceChanged => {
                self.sidebar.update(cx, |s, cx| {
                    s.refresh_tree();
                    s.refresh_scm();
                    cx.notify();
                });
                self.status_bar.update(cx, |_s, cx| cx.notify());
            }
            UiRefreshEvent::SessionChanged => {
                self.session_rail.update(cx, |_r, cx| cx.notify());
            }
            UiRefreshEvent::EditorChanged => {
                self.editor_view.update(cx, |_e, cx| cx.notify());
                self.sidebar.update(cx, |_s, cx| cx.notify());
                self.status_bar.update(cx, |_s, cx| cx.notify());
            }
            UiRefreshEvent::ReviewChanged => {
                self.multibuffer_view.update(cx, |m, cx| {
                    m.refresh_git_diff();
                    cx.notify();
                });
                self.sidebar.update(cx, |s, cx| {
                    s.refresh_scm();
                    cx.notify();
                });
            }
            UiRefreshEvent::TerminalChanged => {
                self.terminal_grid.update(cx, |_t, cx| cx.notify());
            }
            UiRefreshEvent::HostsChanged | UiRefreshEvent::OpenCloudHostsView => {
                self.cloud_hosts_view.update(cx, |_c, cx| cx.notify());
                self.sidebar.update(cx, |_s, cx| cx.notify());
                self.status_bar.update(cx, |_s, cx| cx.notify());
            }
            UiRefreshEvent::SurfaceChanged => {
                self.surface_view.update(cx, |_s, cx| cx.notify());
            }
            UiRefreshEvent::LayoutChanged
            | UiRefreshEvent::ThemeChanged
            | UiRefreshEvent::QuitRequested => {
                self.titlebar.update(cx, |_t, cx| cx.notify());
                self.activity_bar.update(cx, |_a, cx| cx.notify());
                self.sidebar.update(cx, |_s, cx| cx.notify());
                self.status_bar.update(cx, |_s, cx| cx.notify());
            }
        }
    }

    fn on_toggle_mode(&mut self, _: &ToggleMode, _window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.toggle_mode();
        cx.notify();
    }

    fn on_toggle_left(
        &mut self,
        _: &ToggleLeftPanel,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let w: f32 = window.bounds().size.width.into();
        self.ctx.toggle_panel(PanelId::Left, w);
        cx.notify();
    }

    fn on_toggle_bottom(
        &mut self,
        _: &ToggleBottomPanel,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let w: f32 = window.bounds().size.width.into();
        self.ctx.toggle_panel(PanelId::Bottom, w);
        cx.notify();
    }

    fn on_toggle_right(
        &mut self,
        _: &ToggleRightPanel,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let w: f32 = window.bounds().size.width.into();
        self.ctx.toggle_panel(PanelId::Right, w);
        cx.notify();
    }

    fn on_open_omnijump(
        &mut self,
        _: &OpenOmniJump,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.omni_jump
            .update(cx, |oj, cx| oj.open_overlay("", window, cx));
        cx.notify();
    }

    fn on_open_command_palette(
        &mut self,
        _: &OpenCommandPalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.omni_jump
            .update(cx, |oj, cx| oj.open_overlay("> ", window, cx));
        cx.notify();
    }

    fn on_open_multidiff(
        &mut self,
        _: &OpenMultiDiff,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.multibuffer_view.update(cx, |mb, cx| {
            mb.refresh_git_diff();
            cx.notify();
        });
        self.ctx.open_diff_tab();
        cx.notify();
    }

    fn on_save_all_multibuffer(
        &mut self,
        _: &SaveAllMultibuffer,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let _ = self.ctx.docs.save_all();
        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
        cx.notify();
    }

    fn on_toggle_theme(&mut self, _: &ToggleTheme, _window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.toggle_theme();
        cx.notify();
    }

    fn on_quit_app(&mut self, _: &QuitApp, _window: &mut Window, cx: &mut Context<Self>) {
        cx.quit();
    }

    fn handle_mouse_move(
        &mut self,
        ev: &MouseMoveEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(target) = self.dragging else {
            return;
        };
        let win_w: f32 = window.bounds().size.width.into();
        let win_h: f32 = window.bounds().size.height.into();
        let mx: f32 = ev.position.x.into();
        let my: f32 = ev.position.y.into();

        if let Ok(mut layout) = self.ctx.layout.write() {
            let mode = layout.mode;
            let mem = layout.active_memory_mut();
            match target {
                DragTarget::Left => {
                    let activity_offset = if mode == WorkbenchMode::Ide {
                        ACTIVITY_BAR_WIDTH_PX
                    } else {
                        0.0
                    };
                    mem.left_width = clamp_left_sidebar_width(mx - activity_offset, win_w);
                }
                DragTarget::Right => {
                    // Structural Fix #2: manual drag sets `right_user_resized = true`
                    // and NEVER imposes a 45% shrink ceiling!
                    let desired = win_w - mx;
                    mem.right_width = clamp_right_panel_manual_width(desired, win_w);
                    mem.right_user_resized = true;
                }
                DragTarget::Bottom => {
                    let desired = (win_h - STATUS_STRIP_HEIGHT_PX) - my;
                    mem.bottom_height = clamp_bottom_panel_height(desired, win_h);
                }
            }
        }
        cx.notify();
    }

    fn handle_mouse_up(
        &mut self,
        _ev: &MouseUpEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.dragging.take().is_some() {
            self.ctx.persist_layout();
            cx.notify();
        }
    }

    fn render_center_tab_bar(
        &self,
        theme: &ThemeTokens,
        active_center_view: &CenterViewKind,
        cx: &mut Context<Self>,
    ) -> Option<gpui::AnyElement> {
        let code_tabs = self.ctx.docs.list_tabs();
        let special_tabs = self
            .ctx
            .open_special_tabs
            .read()
            .map(|t| t.clone())
            .unwrap_or_default();

        if code_tabs.is_empty() && special_tabs.is_empty() {
            return None;
        }

        let mut bar = div()
            .id("center-editor-tab-bar")
            .w_full()
            .h(px(TAB_BAR_HEIGHT_PX))
            .flex_shrink_0()
            .flex()
            .items_center()
            .overflow_x_scroll()
            .bg(rgba_color(theme.tab_inactive_bg))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle));

        // 1. Open code document tabs
        for (idx, tab) in code_tabs.into_iter().enumerate() {
            let is_active =
                matches!(active_center_view, CenterViewKind::Editor) && tab.active;
            let doc_id_select = tab.document_id.clone();
            let doc_id_close = tab.document_id.clone();
            let tab_uri = tab.resource.to_uri();
            let dirty = tab.dirty;

            let mut tab_el = div()
                .id(SharedString::from(format!("center-doc-tab-{idx}")))
                .relative()
                .cursor_pointer()
                .h_full()
                .min_w(px(100.0))
                .max_w(px(200.0))
                .px(px(10.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(6.0))
                .bg(if is_active {
                    rgba_color(theme.editor_bg)
                } else {
                    rgba_color(theme.tab_inactive_bg)
                })
                .border_r_1()
                .border_color(rgba_color(theme.border_subtle))
                .hover(|s| s.bg(rgba_color(theme.editor_bg)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _ev, _window, cx| {
                        let _ = this.ctx.docs.set_active(&doc_id_select);
                        if let Ok(mut layout) = this.ctx.layout.write() {
                            let mem = layout.active_memory_mut();
                            mem.active_center_view = CenterViewKind::Editor;
                            mem.active_tab_uri = Some(tab_uri.clone());
                        }
                        this.ctx.persist_layout();
                        this.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                        this.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                        cx.notify();
                    }),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .overflow_hidden()
                        .child(codicon(
                            icon::FILE_CODE,
                            16.0,
                            if is_active {
                                hsla_color(theme.text_primary)
                            } else {
                                hsla_color(theme.text_muted)
                            },
                        ))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .text_size(px(13.0))
                                .text_color(if is_active {
                                    rgba_color(theme.text_strong)
                                } else {
                                    rgba_color(theme.text_muted)
                                })
                                .overflow_hidden()
                                .child(SharedString::from(tab.title)),
                        ),
                )
                .child(
                    div()
                        .id(SharedString::from(format!("center-doc-tab-close-{idx}")))
                        .cursor_pointer()
                        .w(px(18.0))
                        .h(px(18.0))
                        .flex_shrink_0()
                        .rounded(px(4.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                cx.stop_propagation();
                                this.ctx.docs.close(&doc_id_close);
                                if this.ctx.docs.active_document().is_none()
                                    && let Ok(specials) = this.ctx.open_special_tabs.read()
                                    && let Some(fallback) = specials.last().cloned()
                                {
                                    this.ctx.set_center_view(fallback);
                                }
                                this.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                                cx.notify();
                            }),
                        )
                        .child(if dirty {
                            div()
                                .w(px(8.0))
                                .h(px(8.0))
                                .rounded(px(Radii::PILL))
                                .bg(rgba_color(theme.text_primary))
                                .into_any_element()
                        } else {
                            codicon(
                                icon::CLOSE,
                                14.0,
                                if is_active {
                                    hsla_color(theme.text_primary)
                                } else {
                                    hsla_color(theme.text_muted)
                                },
                            )
                            .into_any_element()
                        }),
                );

            if is_active {
                tab_el = tab_el.child(
                    div()
                        .absolute()
                        .top_0()
                        .left_0()
                        .w_full()
                        .h(px(2.0))
                        .bg(rgba_color(theme.tab_active_top_border)),
                );
            }

            bar = bar.child(tab_el);
        }

        // 2. Open special tabs (Cloud Hosts, Diff/Multibuffer)
        for (idx, kind) in special_tabs.into_iter().enumerate() {
            let (title, tab_icon) = match &kind {
                CenterViewKind::CloudHosts => ("Cloud Hosts", icon::CLOUD),
                CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                    ("Changes Diff", icon::GIT_COMPARE)
                }
                _ => continue,
            };

            let is_active = *active_center_view == kind
                || (matches!(
                    active_center_view,
                    CenterViewKind::Multibuffer | CenterViewKind::MultiDiff
                ) && matches!(
                    kind,
                    CenterViewKind::Multibuffer | CenterViewKind::MultiDiff
                ));
            let kind_select = kind.clone();
            let kind_close = kind.clone();

            let mut tab_el = div()
                .id(SharedString::from(format!("center-special-tab-{idx}")))
                .relative()
                .cursor_pointer()
                .h_full()
                .min_w(px(110.0))
                .max_w(px(200.0))
                .px(px(10.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(6.0))
                .bg(if is_active {
                    rgba_color(theme.editor_bg)
                } else {
                    rgba_color(theme.tab_inactive_bg)
                })
                .border_r_1()
                .border_color(rgba_color(theme.border_subtle))
                .hover(|s| s.bg(rgba_color(theme.editor_bg)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _ev, _window, cx| {
                        this.ctx.set_center_view(kind_select.clone());
                        cx.notify();
                    }),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .overflow_hidden()
                        .child(codicon(
                            tab_icon,
                            16.0,
                            if is_active {
                                hsla_color(theme.text_primary)
                            } else {
                                hsla_color(theme.text_muted)
                            },
                        ))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .text_size(px(13.0))
                                .text_color(if is_active {
                                    rgba_color(theme.text_strong)
                                } else {
                                    rgba_color(theme.text_muted)
                                })
                                .overflow_hidden()
                                .child(title),
                        ),
                )
                .child(
                    div()
                        .id(SharedString::from(format!("center-special-tab-close-{idx}")))
                        .cursor_pointer()
                        .w(px(18.0))
                        .h(px(18.0))
                        .flex_shrink_0()
                        .rounded(px(4.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                cx.stop_propagation();
                                this.ctx.close_special_tab(kind_close.clone());
                                cx.notify();
                            }),
                        )
                        .child(codicon(
                            icon::CLOSE,
                            14.0,
                            if is_active {
                                hsla_color(theme.text_primary)
                            } else {
                                hsla_color(theme.text_muted)
                            },
                        )),
                );

            if is_active {
                tab_el = tab_el.child(
                    div()
                        .absolute()
                        .top_0()
                        .left_0()
                        .w_full()
                        .h(px(2.0))
                        .bg(rgba_color(theme.tab_active_top_border)),
                );
            }

            bar = bar.child(tab_el);
        }

        Some(bar.into_any_element())
    }
}

impl Render for AexusWorkbench {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.pending_open_omnijump {
            self.pending_open_omnijump = false;
            self.omni_jump
                .update(cx, |oj, cx| oj.open_overlay("", window, cx));
        }
        let theme = self.ctx.theme();
        let layout = self
            .ctx
            .layout
            .read()
            .map(|l| l.clone())
            .unwrap_or_default();
        let mode = layout.mode;
        let mem = layout.active_memory().clone();

        // Active central view (SurfaceView reachable ONLY via CLI/IPC CenterViewKind::Surface)
        let center_main = match &mem.active_center_view {
            CenterViewKind::Editor => self.editor_view.clone().into_any_element(),
            CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                self.multibuffer_view.clone().into_any_element()
            }
            CenterViewKind::CloudHosts => self.cloud_hosts_view.clone().into_any_element(),
            CenterViewKind::Surface { .. } => self.surface_view.clone().into_any_element(),
        };

        // Center Editor Group: optional shared 35px Tab Bar + active center view
        let mut editor_group = div()
            .flex_1()
            .w_full()
            .min_h_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(rgba_color(theme.editor_bg));

        if let Some(tab_bar) = self.render_center_tab_bar(&theme, &mem.active_center_view, cx) {
            editor_group = editor_group.child(tab_bar);
        }
        editor_group = editor_group.child(
            div()
                .flex_1()
                .w_full()
                .min_h_0()
                .overflow_hidden()
                .child(center_main),
        );

        // Center column (editor group + optional bottom terminal panel with 1px hairline sash)
        let mut center_col = div()
            .flex_1()
            .h_full()
            .min_w(px(240.0))
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(editor_group);

        if mem.bottom_open {
            let bottom_dragging = self.dragging == Some(DragTarget::Bottom);
            center_col = center_col
                .child(
                    div()
                        .id("sash-bottom")
                        .relative()
                        .w_full()
                        .h(px(1.0))
                        .flex_shrink_0()
                        .cursor(CursorStyle::ResizeRow)
                        .bg(if bottom_dragging {
                            rgba_color(theme.accent_primary_button)
                        } else {
                            rgba_color(theme.border_subtle)
                        })
                        .hover(|s| s.bg(rgba_color(theme.accent_primary_button)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _ev, _window, cx| {
                                this.dragging = Some(DragTarget::Bottom);
                                cx.notify();
                            }),
                        ),
                )
                .child(
                    div()
                        .w_full()
                        .h(px(mem.bottom_height))
                        .flex_shrink_0()
                        .overflow_hidden()
                        .child(self.terminal_grid.clone()),
                );
        }

        // Main horizontal body:
        // [ActivityBar (48px IDE only)] [PrimarySidebar] [1px Sash] [CenterCol] [1px Sash] [SecondarySidebar]
        let mut body_row = div()
            .flex_1()
            .w_full()
            .min_h_0()
            .flex()
            .flex_row()
            .overflow_hidden();

        if mode == WorkbenchMode::Ide {
            body_row = body_row.child(self.activity_bar.clone());
        }

        if mem.left_open {
            let left_dragging = self.dragging == Some(DragTarget::Left);
            body_row = body_row
                .child(
                    div()
                        .w(px(mem.left_width))
                        .h_full()
                        .flex_shrink_0()
                        .overflow_hidden()
                        .child(self.sidebar.clone()),
                )
                .child(
                    div()
                        .id("sash-left")
                        .relative()
                        .w(px(1.0))
                        .h_full()
                        .flex_shrink_0()
                        .cursor(CursorStyle::ResizeColumn)
                        .bg(if left_dragging {
                            rgba_color(theme.accent_primary_button)
                        } else {
                            rgba_color(theme.border_subtle)
                        })
                        .hover(|s| s.bg(rgba_color(theme.accent_primary_button)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _ev, _window, cx| {
                                this.dragging = Some(DragTarget::Left);
                                cx.notify();
                            }),
                        ),
                );
        }

        body_row = body_row.child(center_col);

        if mem.right_open {
            let right_dragging = self.dragging == Some(DragTarget::Right);
            body_row = body_row
                .child(
                    div()
                        .id("sash-right")
                        .relative()
                        .w(px(1.0))
                        .h_full()
                        .flex_shrink_0()
                        .cursor(CursorStyle::ResizeColumn)
                        .bg(if right_dragging {
                            rgba_color(theme.accent_primary_button)
                        } else {
                            rgba_color(theme.border_subtle)
                        })
                        .hover(|s| s.bg(rgba_color(theme.accent_primary_button)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _ev, _window, cx| {
                                this.dragging = Some(DragTarget::Right);
                                cx.notify();
                            }),
                        ),
                )
                .child(
                    div()
                        .w(px(mem.right_width))
                        .h_full()
                        .flex_shrink_0()
                        .overflow_hidden()
                        .child(self.session_rail.clone()),
                );
        }

        div()
            .id("aexus-workbench-root")
            .track_focus(&self.focus_handle)
            .on_action(cx.listener(Self::on_toggle_mode))
            .on_action(cx.listener(Self::on_toggle_left))
            .on_action(cx.listener(Self::on_toggle_bottom))
            .on_action(cx.listener(Self::on_toggle_right))
            .on_action(cx.listener(Self::on_open_omnijump))
            .on_action(cx.listener(Self::on_open_command_palette))
            .on_action(cx.listener(Self::on_open_multidiff))
            .on_action(cx.listener(Self::on_save_all_multibuffer))
            .on_action(cx.listener(Self::on_toggle_theme))
            .on_action(cx.listener(Self::on_quit_app))
            .on_mouse_move(cx.listener(Self::handle_mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::handle_mouse_up))
            .font(ui_font())
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(theme.window_bg))
            .text_color(rgba_color(theme.text_primary))
            .child(self.titlebar.clone())
            .child(body_row)
            .child(self.status_bar.clone())
            .child(self.omni_jump.clone())
    }
}
