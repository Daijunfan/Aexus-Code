//! Scrollable SFTP Remote Directory Browser & Remote Project Mounter (`sftp_browser.rs`).
//!
//! Removes any 12-item cap: renders ALL remote directory entries inside a virtualized GPUI
//! `uniform_list` with directory navigation, an editable path, and project mounting.

use std::sync::Arc;

use aexus_contract::{FileEntry, HostId, ResourceId};
use aexus_design::{Radii, ThemeTokens};
use aexus_remote::join_remote_path;
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, FontWeight, MouseButton, SharedString, Window, div, px, relative,
    uniform_list,
};

use super::CloudHostsView;
use super::model::{
    BrowseState, SFTP_ROW_HEIGHT_PX, breadcrumb_segments, format_byte_size, parent_remote_dir,
    resolve_host_os_visuals_pure,
};
use crate::assets::{chrome_tooltip_live, codicon, color_svg_icon, icon, os_icon_path};
use crate::theme::{ICON_BADGE_PX, ICON_ROW_PX, hsla_color, mono_font, rgba_color, sp};
use crate::ui_utils::file_icon_spec;

impl CloudHostsView {
    pub(crate) fn initial_browse_dir(&self, host_id: &HostId) -> String {
        if let Some(host) = self.ctx.remote_service.get_host(host_id)
            && let Some(dir) = host
                .default_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            return dir.to_owned();
        }
        if let Some(home) = self
            .probes
            .get(host_id)
            .and_then(|tp| tp.result.remote_home.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return home.to_owned();
        }
        "~".to_owned()
    }

    pub(crate) fn open_sftp_browser(
        &mut self,
        host_id: HostId,
        dir_override: Option<String>,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        let dir = dir_override.unwrap_or_else(|| self.initial_browse_dir(&host_id));
        self.browse_host_directory(host_id, dir, false, cx);
        if let Some(win) = window {
            self.sftp_path_input.read(cx).focus(win);
        }
    }

    pub(crate) fn browse_host_directory(
        &mut self,
        host_id: HostId,
        dir: String,
        force_fresh: bool,
        cx: &mut Context<Self>,
    ) {
        let clean_dir = if dir.trim().is_empty() {
            "~".to_owned()
        } else {
            dir.trim().to_owned()
        };
        self.sftp_request_seq = self.sftp_request_seq.saturating_add(1);
        let req_seq = self.sftp_request_seq;

        self.sftp_path_input
            .update(cx, |inp, cx| inp.set_text(clean_dir.clone(), cx));

        self.browse = Some(BrowseState {
            host_id: host_id.clone(),
            current_dir: clean_dir.clone(),
            entries: Arc::from([]),
            loading: true,
            error: None,
            request_seq: req_seq,
        });
        cx.notify();

        let ctx = Arc::clone(&self.ctx);
        let remote = Arc::clone(&ctx.remote_service);
        let res = ResourceId::remote(host_id.clone(), clean_dir);
        cx.spawn(async move |this, cx| {
            let task = ctx.tokio_rt.spawn(async move {
                if force_fresh {
                    remote.ls_fresh(&res).await
                } else {
                    remote.ls(&res).await
                }
            });
            let result = task.await;
            let _ = this.update(cx, |view, cx| {
                let Some(state) = view.browse.as_mut() else {
                    return;
                };
                if state.request_seq != req_seq || state.host_id != host_id {
                    return;
                }
                state.loading = false;
                match result {
                    Ok(Ok(mut entries)) => {
                        entries.sort_by(|a, b| {
                            b.is_dir.cmp(&a.is_dir).then_with(|| {
                                a.name
                                    .to_ascii_lowercase()
                                    .cmp(&b.name.to_ascii_lowercase())
                            })
                        });
                        state.entries = Arc::from(entries);
                        state.error = None;
                        view.sftp_scroll_handle.scroll_to_item_strict(0, gpui::ScrollStrategy::Top);
                    }
                    Ok(Err(err)) => {
                        state.error = Some(err.to_string());
                    }
                    Err(err) => {
                        state.error = Some(format!("SFTP task failed: {err}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn render_sftp_browser_panel(
        &self,
        logical_width: f32,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let browse = self.browse.as_ref()?;
        let is_dark = theme.appearance.is_dark();
        let host = self.ctx.remote_service.get_host(&browse.host_id);
        let host_label = host
            .as_ref()
            .map(|h| {
                if !h.alias.trim().is_empty() {
                    h.alias.clone()
                } else {
                    h.name.clone()
                }
            })
            .unwrap_or_else(|| browse.host_id.as_str().to_owned());

        let os_icon_el = if let Some(ref h) = host {
            let vis = resolve_host_os_visuals_pure(
                h,
                self.probes.get(&h.id).map(|tp| &tp.result),
                self.distro_overrides.get(&h.id).copied(),
            );
            color_svg_icon(os_icon_path(vis.os_icon, is_dark), 16.0).into_any_element()
        } else {
            codicon(icon::SERVER, 16.0, hsla_color(theme.text_secondary)).into_any_element()
        };

        let host_id = browse.host_id.clone();
        let cur_dir = browse.current_dir.clone();
        let parent_dir = parent_remote_dir(&cur_dir);
        let breadcrumbs = breadcrumb_segments(&cur_dir);

        let mut bc_row = div()
            .min_w_0()
            .flex_1()
            .overflow_hidden()
            .flex()
            .items_center()
            .gap(sp(2.0));
        for (idx, (seg_label, full_path)) in breadcrumbs.into_iter().enumerate() {
            if idx > 0 {
                bc_row = bc_row.child(
                    div()
                        .text_size(sp(11.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child("/"),
                );
            }
            let h_id = host_id.clone();
            bc_row = bc_row.child(
                div()
                    .id(SharedString::from(format!("sftp-bc-{idx}")))
                    .cursor_pointer()
                    .px(sp(4.0))
                    .py(sp(1.0))
                    .rounded(px(Radii::XS))
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .font(mono_font())
                    .text_size(sp(11.5))
                    .text_color(rgba_color(theme.text_primary))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _w, cx| {
                            this.browse_host_directory(h_id.clone(), full_path.clone(), false, cx);
                        }),
                    )
                    .child(SharedString::from(seg_label)),
            );
        }

        let compact = logical_width < 480.0;
        let header = div()
            .flex_shrink_0()
            .w_full()
            .h(sp(34.0))
            .px(sp(14.0))
            .bg(rgba_color(theme.sidebar_bg))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .child(os_icon_el)
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(sp(12.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_primary))
                            .child(SharedString::from(format!("SFTP · {host_label}"))),
                    )
                    .child(
                        div()
                            .id("sftp-parent-btn")
                            .flex_shrink_0()
                            .cursor_pointer()
                            .h(sp(22.0))
                            .px(sp(6.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(if is_dark {
                                aexus_design::ColorRgba::from_rgb(0x2B2B2B)
                            } else {
                                theme.button_sec_bg
                            }))
                            .border_1()
                            .border_color(rgba_color(theme.border_subtle))
                            .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .flex()
                            .items_center()
                            .gap(sp(3.0))
                            .font(mono_font())
                            .text_size(sp(11.0))
                            .text_color(rgba_color(theme.text_primary))
                            .when(!self.tooltips_suppressed(), |el| {
                                el.tooltip(chrome_tooltip_live(
                                    "Parent directory (..)",
                                    None,
                                    Arc::clone(&self.ctx),
                                ))
                            })
                            .on_mouse_down(MouseButton::Left, {
                                let h_id = host_id.clone();
                                let parent = parent_dir.clone();
                                cx.listener(move |this, _ev, _w, cx| {
                                    this.browse_host_directory(
                                        h_id.clone(),
                                        parent.clone(),
                                        false,
                                        cx,
                                    );
                                })
                            })
                            .child(codicon(
                                icon::ARROW_UP,
                                ICON_BADGE_PX,
                                hsla_color(theme.text_secondary),
                            ))
                            .child(".."),
                    )
                    .when(!compact, |el| el.child(bc_row)),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .child(self.sftp_icon_btn(
                        "sftp-refresh-btn",
                        icon::REFRESH,
                        "Refresh SFTP listing",
                        theme,
                        {
                            let h_id = host_id.clone();
                            let d = cur_dir.clone();
                            cx.listener(move |this, _ev, _w, cx| {
                                this.browse_host_directory(h_id.clone(), d.clone(), true, cx);
                            })
                        },
                    ))
                    .child(self.sftp_icon_btn(
                        "sftp-ssh-here-btn",
                        icon::TERMINAL,
                        "Open SSH Terminal in this folder",
                        theme,
                        {
                            let h_id = host_id.clone();
                            let d = cur_dir.clone();
                            cx.listener(move |this, _ev, _w, cx| {
                                this.open_ssh_terminal(h_id.clone(), Some(d.clone()), cx);
                            })
                        },
                    ))
                    .child(self.sftp_icon_btn(
                        "sftp-close-btn",
                        icon::CLOSE,
                        "Close SFTP browser",
                        theme,
                        cx.listener(|this, _ev, _w, cx| {
                            this.browse = None;
                            cx.notify();
                        }),
                    )),
            );

        let path_bar = div()
            .flex_shrink_0()
            .w_full()
            .px(sp(12.0))
            .py(sp(6.0))
            .bg(rgba_color(theme.editor_bg))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .gap(sp(6.0))
            .child(div().flex_1().min_w_0().child(self.sftp_path_input.clone()))
            .child(
                self.toolbar_button(
                    "sftp-go-btn",
                    icon::ARROW_RIGHT,
                    (!compact).then_some("Open"),
                    "Open directory",
                    false,
                    theme,
                )
                .on_mouse_down(MouseButton::Left, {
                    let h_id = host_id.clone();
                    cx.listener(move |this, _ev, _w, cx| {
                        let target = this.sftp_path_input.read(cx).text().to_owned();
                        this.browse_host_directory(h_id.clone(), target, false, cx);
                    })
                }),
            )
            .child(
                div()
                    .id("sftp-add-current-project-btn")
                    .flex_shrink_0()
                    .whitespace_nowrap()
                    .cursor_pointer()
                    .h(sp(26.0))
                    .px(sp(11.0))
                    .rounded(px(Radii::SM))
                    .bg(rgba_color(theme.button_bg))
                    .hover(|s| s.bg(rgba_color(theme.button_hover_bg)))
                    .flex()
                    .items_center()
                    .gap(sp(5.0))
                    .text_size(sp(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgba_color(aexus_design::ColorRgba::from_rgb(0xFFFFFF)))
                    .when(!self.tooltips_suppressed(), |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Add this remote directory as a project",
                            None,
                            self.ctx.clone(),
                        ))
                    })
                    .on_mouse_down(MouseButton::Left, {
                        let h_id = host_id.clone();
                        cx.listener(move |this, _ev, _w, cx| {
                            let typed = this.sftp_path_input.read(cx).text().trim().to_owned();
                            let path = if typed.is_empty() {
                                this.browse
                                    .as_ref()
                                    .map(|b| b.current_dir.clone())
                                    .unwrap_or_else(|| "~".to_owned())
                            } else {
                                typed
                            };
                            this.add_remote_project_folder(h_id.clone(), &path, cx);
                        })
                    })
                    .child(codicon(
                        icon::ADD,
                        ICON_BADGE_PX,
                        hsla_color(aexus_design::ColorRgba::from_rgb(0xFFFFFF)),
                    ))
                    .when(logical_width >= 245.0, |el| el.child("Add Project")),
            );

        let body = self.render_sftp_entries(browse, theme, cx);

        Some(
            div()
                .id("cloud-hosts-sftp-panel")
                .flex_shrink_0()
                .w_full()
                .h(sp(290.0))
                .max_h(relative(0.62))
                .min_h_0()
                .bg(rgba_color(theme.editor_bg))
                .border_t_2()
                .border_color(rgba_color(theme.border_focus))
                .overflow_hidden()
                .flex()
                .flex_col()
                .child(header)
                .child(path_bar)
                .child(body)
                .into_any_element(),
        )
    }

    fn render_sftp_entries(
        &self,
        browse: &BrowseState,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if browse.loading {
            return div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .gap(sp(6.0))
                .text_size(sp(12.0))
                .text_color(rgba_color(theme.text_muted))
                .child(codicon(icon::PULSE, ICON_ROW_PX, hsla_color(theme.accent)))
                .child(SharedString::from(format!(
                    "Loading {} via SFTP…",
                    browse.current_dir
                )))
                .into_any_element();
        }
        if let Some(err) = &browse.error {
            return div()
                .flex_1()
                .px(sp(16.0))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(sp(4.0))
                .child(
                    div()
                        .text_size(sp(12.0))
                        .text_color(rgba_color(theme.status_error))
                        .child(SharedString::from(format!("SFTP Error: {err}"))),
                )
                .child(
                    div()
                        .text_size(sp(11.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child("Enter a remote path above to add it as a project."),
                )
                .into_any_element();
        }
        if browse.entries.is_empty() {
            return div()
                .flex_1()
                .flex()
                .items_center()
                .justify_center()
                .text_size(sp(12.0))
                .text_color(rgba_color(theme.text_muted))
                .child("Empty directory.")
                .into_any_element();
        }

        let entries: Arc<[FileEntry]> = Arc::clone(&browse.entries);
        let host_id = browse.host_id.clone();
        let host_os = self
            .ctx
            .remote_service
            .get_host(&host_id)
            .map(|h| h.os)
            .unwrap_or(aexus_contract::OsKind::Linux);
        let current_dir = browse.current_dir.clone();
        let theme_copy = *theme;
        let is_dark = theme.appearance.is_dark();

        uniform_list(
            "cloud-hosts-sftp-list",
            entries.len(),
            cx.processor(move |_this, range: std::ops::Range<usize>, _window, cx| {
                let mut out = Vec::with_capacity(range.len());
                for idx in range {
                    let Some(entry) = entries.get(idx) else {
                        continue;
                    };
                    let full_path = if entry.path.is_empty() {
                        join_remote_path(&current_dir, &entry.name, host_os)
                    } else {
                        entry.path.clone()
                    };
                    let is_dir = entry.is_dir;
                    let (icon_path, icon_color) = if is_dir {
                        (icon::FOLDER, theme_copy.accent)
                    } else {
                        file_icon_spec(&entry.name, is_dark)
                    };
                    let h_id = host_id.clone();
                    let click_path = full_path.clone();
                    let size_label = if is_dir {
                        "folder".to_owned()
                    } else {
                        format_byte_size(entry.size)
                    };

                    out.push(
                        div()
                            .id(SharedString::from(format!("sftp-entry-{idx}")))
                            .cursor_pointer()
                            .flex_shrink_0()
                            .w_full()
                            .h(sp(SFTP_ROW_HEIGHT_PX))
                            .px(sp(14.0))
                            .hover(|s| s.bg(rgba_color(theme_copy.list_hover_bg)))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(sp(8.0))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _ev, _w, cx| {
                                    if is_dir {
                                        this.browse_host_directory(
                                            h_id.clone(),
                                            click_path.clone(),
                                            false,
                                            cx,
                                        );
                                    } else {
                                        this.open_remote_file_in_editor(
                                            h_id.clone(),
                                            click_path.clone(),
                                            cx,
                                        );
                                    }
                                }),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(sp(6.0))
                                    .child(codicon(icon_path, ICON_ROW_PX, hsla_color(icon_color)))
                                    .child(
                                        div()
                                            .min_w_0()
                                            .flex_1()
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .truncate()
                                            .text_size(sp(12.0))
                                            .text_color(rgba_color(theme_copy.text_primary))
                                            .child(SharedString::from(entry.name.clone())),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .font(mono_font())
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(theme_copy.text_muted))
                                    .child(SharedString::from(size_label)),
                            )
                            .into_any_element(),
                    );
                }
                out
            }),
        )
        .track_scroll(self.sftp_scroll_handle.clone())
        .flex_1()
        .min_h_0()
        .w_full()
        .into_any_element()
    }

    fn sftp_icon_btn(
        &self,
        id: &'static str,
        icon_path: &'static str,
        tip: &'static str,
        theme: &ThemeTokens,
        on_click: impl Fn(&gpui::MouseDownEvent, &mut Window, &mut gpui::App) + 'static,
    ) -> AnyElement {
        div()
            .id(id)
            .cursor_pointer()
            .w(sp(24.0))
            .h(sp(24.0))
            .rounded(px(Radii::SM))
            .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
            .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .flex()
            .items_center()
            .justify_center()
            .when(!self.tooltips_suppressed(), |el| {
                el.tooltip(chrome_tooltip_live(tip, None, Arc::clone(&self.ctx)))
            })
            .on_mouse_down(MouseButton::Left, on_click)
            .child(codicon(
                icon_path,
                ICON_ROW_PX,
                hsla_color(theme.text_secondary),
            ))
            .into_any_element()
    }
}
