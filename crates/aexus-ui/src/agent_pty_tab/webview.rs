//! Native Official VS Code Extension Webview viewport & fallback states for [`AgentPtyTabHost`].
//!
//! Renders the `agent-webview-viewport` container with a `canvas()` prepaint probe that records
//! exact GPUI logical bounds into `UiBoundsRegistry` and syncs `WebviewViewportPayload` to the
//! attached [`crate::state::WebviewHostBridge`] whenever bounds, zoom, visibility, or active
//! session change by >= 0.5px (zero-flicker, zero-lag `WKWebView` tracking).

use std::sync::{Arc, Mutex};

use aexus_contract::{EngineKind, SessionId};
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, Window, canvas, div, px, rgb};

use crate::assets::{codicon, icon};
use crate::state::{UiBoundsRegistry, WebviewHostBridge, WebviewTabStatus, WebviewViewportPayload};
use crate::theme::{ICON_ROW_PX, ThemePalette, hsla_color, rgba_color, sp};

use super::{ActiveAgentMeta, AgentPtyTabHost};

const BOUNDS_EPSILON_PX: f32 = 0.5;
const ZOOM_EPSILON: f32 = 0.005;
const CODEX_MIN_VIEWPORT_WIDTH: f32 = 320.0;
pub(crate) const CODEX_MIN_VIEWPORT_HEIGHT: f32 = 220.0;

pub(super) fn should_sync_viewport(
    last: Option<&WebviewViewportPayload>,
    next: &WebviewViewportPayload,
) -> bool {
    let Some(prev) = last else {
        return true;
    };
    prev.session_id != next.session_id
        || prev.visible != next.visible
        || (prev.x - next.x).abs() >= BOUNDS_EPSILON_PX
        || (prev.y - next.y).abs() >= BOUNDS_EPSILON_PX
        || (prev.width - next.width).abs() >= BOUNDS_EPSILON_PX
        || (prev.height - next.height).abs() >= BOUNDS_EPSILON_PX
        || (prev.zoom - next.zoom).abs() >= ZOOM_EPSILON
}

fn webview_viewport_probe(
    registry: UiBoundsRegistry,
    bridge: Option<Arc<dyn WebviewHostBridge>>,
    last_viewport: Arc<Mutex<Option<WebviewViewportPayload>>>,
    session_id: SessionId,
    engine: EngineKind,
    zoom: f32,
    visible: bool,
) -> AnyElement {
    canvas(
        move |bounds, _window, _cx| {
            registry.record_bounds("agent-webview-viewport", bounds);
            let Some(ref bridge) = bridge else {
                return;
            };
            let width = f32::from(bounds.size.width);
            let height = f32::from(bounds.size.height);
            let page_zoom = if engine == EngineKind::Codex && width > 0.0 && height > 0.0 {
                // Keep the native composer and its controls within the actual CSS viewport.
                zoom.min(width / CODEX_MIN_VIEWPORT_WIDTH)
                    .min(height / CODEX_MIN_VIEWPORT_HEIGHT)
                    .max(0.5)
            } else {
                zoom
            };
            let payload = WebviewViewportPayload {
                session_id: session_id.clone(),
                x: f32::from(bounds.origin.x),
                y: f32::from(bounds.origin.y),
                width,
                height,
                zoom: page_zoom,
                visible: visible && width > 0.0 && height > 0.0,
            };
            let changed = match last_viewport.lock() {
                Ok(mut guard) => {
                    if should_sync_viewport(guard.as_ref(), &payload) {
                        *guard = Some(payload.clone());
                        true
                    } else {
                        false
                    }
                }
                Err(_) => true,
            };
            if changed {
                bridge.sync_viewport(payload);
            }
        },
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
    .into_any_element()
}

impl AgentPtyTabHost {
    /// Clears the cached viewport payload so the next active WebView frame always syncs `visible`.
    pub fn clear_cached_webview_viewport(&self) {
        if let Ok(mut vp) = self.last_webview_viewport.lock() {
            *vp = None;
        }
    }

    /// Reloads the active native extension Webview session via the attached bridge.
    pub(crate) fn reload_webview_session(&mut self, session_id: &SessionId, cx: &mut Context<Self>) {
        if self.active_session_id().as_ref() != Some(session_id) {
            return;
        }
        let had_spawn_error = self.last_spawn_error.take().is_some_and(|(sid, _)| &sid == session_id);
        self.clear_cached_webview_viewport();
        if let Some(bridge) = self.ctx.webview_bridge() {
            let read_only = self.ctx.is_codex_read_only_tab(session_id);
            if read_only {
                // Re-evaluate external writer ownership before attempting a resume.
                bridge.close_session(session_id);
            }
            if read_only || had_spawn_error
                || matches!(bridge.session_status(session_id), WebviewTabStatus::Idle)
            {
                if let Err(err) = self.ctx.open_or_focus_agent_session_tab(session_id.clone()) {
                    self.last_spawn_error = Some((session_id.clone(), err));
                }
            } else {
                bridge.reload_session(session_id);
            }
        } else {
            self.last_spawn_error = Some((session_id.clone(), "Native extension host is unavailable.".to_owned()));
        }
        cx.notify();
    }

    pub(super) fn render_webview_viewport(
        &self,
        meta: &ActiveAgentMeta,
        spawn_err: Option<&str>,
        palette: &ThemePalette,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let bridge = self.ctx.webview_bridge();
        let status = bridge
            .as_ref()
            .map(|b| b.session_status(&meta.session_id))
            .unwrap_or(WebviewTabStatus::Idle);
        // Do not allow a pooled or partially loaded native view to cover GPUI's
        // loading/error UI. StatusChanged schedules a new frame once it is Ready.
        let visible = !self.ctx.occlusion.is_occluded()
            && matches!(status, WebviewTabStatus::Ready { .. })
            && spawn_err.is_none();

        let mut viewport = div()
            .id("agent-webview-viewport")
            .debug_selector(|| "agent-webview-viewport".to_owned())
            .relative()
            .flex_1()
            .min_h_0()
            .w_full()
            .overflow_hidden()
            .bg(palette.editor_bg())
            .child(webview_viewport_probe(
                self.ctx.bounds_registry.clone(),
                bridge,
                Arc::clone(&self.last_webview_viewport),
                meta.session_id.clone(),
                meta.engine,
                self.ctx.zoom_level(),
                visible,
            ));

        if let Some(err_msg) = spawn_err {
            viewport = viewport.child(self.render_webview_error_state(meta, err_msg, palette, cx));
        } else {
            match status {
                WebviewTabStatus::Error(err_msg) => {
                    viewport =
                        viewport.child(self.render_webview_error_state(meta, &err_msg, palette, cx));
                }
                WebviewTabStatus::Loading | WebviewTabStatus::Idle => {
                    viewport = viewport.child(
                        div()
                            .id("agent-webview-loading")
                            .size_full()
                            .flex()
                            .items_center()
                            .justify_center()
                            .gap(sp(8.0))
                            .text_size(sp(12.5))
                            .text_color(palette.text_muted())
                            .child(codicon(
                                icon::REFRESH,
                                ICON_ROW_PX,
                                hsla_color(palette.tokens.text_muted),
                            ))
                            .child(format!(
                                "Loading {} native extension…",
                                meta.engine.display_name()
                            )),
                    );
                }
                WebviewTabStatus::Ready { .. } => {}
            }
        }

        viewport.into_any_element()
    }

    fn render_webview_error_state(
        &self,
        meta: &ActiveAgentMeta,
        err_msg: &str,
        palette: &ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let sid_retry = meta.session_id.clone();
        let sid_cli = meta.session_id.clone();
        let primary_hover = palette.button_hover_bg();
        let sec_hover = rgba_color(palette.tokens.list_hover_bg);
        let read_only = self.ctx.is_codex_read_only_tab(&meta.session_id);

        div()
            .id("agent-webview-error-banner")
            .size_full()
            .px(sp(24.0))
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(sp(10.0))
            .child(codicon(
                icon::WARNING,
                20.0,
                hsla_color(palette.tokens.status_waiting),
            ))
            .child(
                div()
                    .text_size(sp(13.0))
                    .text_color(palette.text_strong())
                    .child(format!(
                        "Unable to load {} native extension Webview",
                        meta.engine.display_name()
                    )),
            )
            .child(
                div()
                    .max_w(sp(520.0))
                    .text_size(sp(12.0))
                    .text_color(palette.text_muted())
                    .child(err_msg.to_owned()),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(8.0))
                    .child(
                        div()
                            .id("agent-webview-retry-btn")
                            .h(sp(28.0))
                            .px(sp(12.0))
                            .rounded(px(4.0))
                            .bg(palette.button_bg())
                            .hover(move |s| s.bg(primary_hover))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .text_size(sp(12.0))
                            .text_color(rgb(0xFFFFFF))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(move |this, _, _window, cx| {
                                this.reload_webview_session(&sid_retry, cx);
                            }))
                            .child(codicon(icon::REFRESH, ICON_ROW_PX, rgb(0xFFFFFF)))
                            .child("Retry Extension"),
                    )
                    .when(!read_only, |el| el.child(
                        div()
                            .id("agent-webview-cli-fallback-btn")
                            .h(sp(28.0))
                            .px(sp(12.0))
                            .rounded(px(4.0))
                            .bg(palette.button_sec_bg())
                            .border_1()
                            .border_color(palette.border_subtle())
                            .hover(move |s| s.bg(sec_hover))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .text_size(sp(12.0))
                            .text_color(palette.text_primary())
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.ctx.set_session_cli_terminal_mode(&sid_cli, true);
                                this.open_or_focus_session(sid_cli.clone(), window, cx);
                            }))
                            .child(codicon(
                                icon::TERMINAL,
                                ICON_ROW_PX,
                                hsla_color(palette.tokens.text_primary),
                            ))
                            .child("Open CLI Terminal Fallback"),
                    )),
            )
            .when(read_only, |el| el.child(
                div()
                    .text_size(sp(12.0))
                    .text_color(palette.text_muted())
                    .child("This session is open in another Codex client; retry the extension to resume when available."),
            ))
            .into_any_element()
    }
}
