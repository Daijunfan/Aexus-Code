//! Sticky & inline file header rows and drag ghost for `MultibufferView`.

use aexus_contract::{DocumentId, ResourceId};
use aexus_design::{ColorRgba, Radii, ThemeTokens};
use aexus_review::FileChangeKind;
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, FontWeight, MouseButton, MouseDownEvent, SharedString, Window, div, px,
};

use super::MultibufferView;
use super::context_menu::{DiffContextMenu, DiffContextMenuTarget};
use super::virtual_list::{FILE_HEADER_HEIGHT_PX, StickyFileSummary, StickyHeaderKind};
use crate::assets::{codicon, icon};
use crate::state::DraggedWorkspaceFile;
use crate::theme::{ICON_BADGE_PX, ICON_ROW_PX, hsla_color, mono_font, rgba_color, sp};
use crate::ui_utils::file_icon_spec;

struct DragDiffFileGhost {
    label: SharedString,
    icon_path: &'static str,
    icon_color: ColorRgba,
    is_dark: bool,
}

impl Render for DragDiffFileGhost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let t = if self.is_dark {
            ThemeTokens::dark()
        } else {
            ThemeTokens::light()
        };
        div()
            .px(sp(8.0))
            .py(sp(4.0))
            .rounded(px(Radii::SM))
            .bg(rgba_color(t.menu_bg))
            .border_1()
            .border_color(rgba_color(t.border_focus))
            .flex()
            .items_center()
            .gap(sp(6.0))
            .text_size(sp(12.0))
            .text_color(rgba_color(t.text_strong))
            .child(codicon(
                self.icon_path,
                ICON_ROW_PX,
                hsla_color(self.icon_color),
            ))
            .child(self.label.clone())
    }
}

impl MultibufferView {
    pub(crate) fn git_change_badge_color(kind: FileChangeKind, is_dark: bool) -> ColorRgba {
        match (kind, is_dark) {
            (FileChangeKind::Added | FileChangeKind::Untracked, true) => {
                ColorRgba::from_rgb(0x73C991)
            }
            (FileChangeKind::Added | FileChangeKind::Untracked, false) => {
                ColorRgba::from_rgb(0x2EA043)
            }
            (FileChangeKind::Deleted, true) => ColorRgba::from_rgb(0xF14C4C),
            (FileChangeKind::Deleted, false) => ColorRgba::from_rgb(0xCF222E),
            (FileChangeKind::Renamed, true) => ColorRgba::from_rgb(0x75BEFF),
            (FileChangeKind::Renamed, false) => ColorRgba::from_rgb(0x0078D4),
            (FileChangeKind::Modified, true) => ColorRgba::from_rgb(0xE2C08D),
            (FileChangeKind::Modified, false) => ColorRgba::from_rgb(0x895503),
        }
    }

    pub(crate) fn render_sticky_header(
        &self,
        sticky: &StickyHeaderKind,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match sticky {
            StickyHeaderKind::Diff(summary) => {
                self.render_file_header_row("sticky", summary, theme, is_dark, cx)
            }
            StickyHeaderKind::Excerpt {
                v_idx,
                document_id,
                resource,
                rel_path,
                dirty,
                revision,
                excerpt_count,
                collapsed,
            } => self.render_excerpt_header_row(
                "sticky-ex",
                *v_idx,
                document_id,
                resource,
                rel_path,
                *dirty,
                *revision,
                *excerpt_count,
                *collapsed,
                theme,
                is_dark,
                cx,
            ),
        }
    }

    pub(crate) fn render_file_header_row(
        &self,
        id_prefix: &str,
        summary: &StickyFileSummary,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (dir_opt, file_name) = Self::split_dir_and_name(&summary.rel_path);
        let (file_icon, file_icon_color) = file_icon_spec(&file_name, is_dark);
        let badge_color = Self::git_change_badge_color(summary.change_kind, is_dark);
        let toggle_key = summary.resource.path.clone();
        let file_idx = summary.file_idx;
        let open_res = summary.resource.clone();
        let open_line = summary.first_line;
        let viewed = summary.viewed;
        let drag_payload = DraggedWorkspaceFile {
            full_path: summary.resource.path.clone(),
            label: file_name.clone(),
        };
        let ctx_res = summary.resource.clone();
        let ctx_rel = summary.rel_path.clone();
        let ctx_change_kind = summary.change_kind;
        let file_hdr_sel = format!("{id_prefix}-file-hdr-{}", summary.file_idx);

        let left = div()
            .min_w_0()
            .flex_1()
            .flex()
            .items_center()
            .gap(sp(6.0))
            .overflow_hidden()
            .child(codicon(
                if summary.collapsed {
                    icon::CHEVRON_RIGHT
                } else {
                    icon::CHEVRON_DOWN
                },
                ICON_ROW_PX,
                hsla_color(theme.text_muted),
            ))
            .child(codicon(file_icon, ICON_ROW_PX, hsla_color(file_icon_color)))
            .when_some(summary.old_rel_path.clone(), |el, old_p| {
                el.child(
                    div()
                        .min_w_0()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .text_size(sp(12.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child(SharedString::from(format!("{old_p} →"))),
                )
            })
            .when_some(dir_opt, |el, dir_s| {
                el.child(
                    div()
                        .min_w_0()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .text_size(sp(12.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child(SharedString::from(dir_s)),
                )
            })
            .child(
                div()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_size(sp(12.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(if viewed {
                        theme.text_muted
                    } else {
                        theme.text_strong
                    }))
                    .child(SharedString::from(file_name)),
            )
            .when(summary.dirty_in_docs, |el| {
                el.child(
                    div()
                        .w(px(6.0))
                        .h(px(6.0))
                        .rounded_full()
                        .bg(rgba_color(theme.border_focus)),
                )
            });

        let right = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(sp(8.0))
            .text_size(sp(11.0))
            .child(
                div()
                    .px(sp(5.0))
                    .py(px(1.0))
                    .rounded(px(Radii::XS))
                    .bg(rgba_color(badge_color.with_alpha(0.14)))
                    .font(mono_font())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(badge_color))
                    .child(summary.change_kind.badge_letter()),
            )
            .when(summary.additions > 0 || summary.deletions > 0, |el| {
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(sp(5.0))
                        .font(mono_font())
                        .child(
                            div()
                                .text_color(rgba_color(theme.diff.added_fg))
                                .child(SharedString::from(format!("+{}", summary.additions))),
                        )
                        .child(
                            div()
                                .text_color(rgba_color(theme.diff.deleted_fg))
                                .child(SharedString::from(format!("−{}", summary.deletions))),
                        ),
                )
            })
            .child(
                div()
                    .id(SharedString::from(format!("{id_prefix}-viewed-{file_idx}")))
                    .cursor_pointer()
                    .h(sp(20.0))
                    .px(sp(6.0))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .whitespace_nowrap()
                    .text_color(rgba_color(if viewed {
                        theme.status_idle
                    } else {
                        theme.text_muted
                    }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.toggle_file_viewed(file_idx, cx);
                        }),
                    )
                    .child(if viewed {
                        codicon(icon::CHECK, ICON_BADGE_PX, hsla_color(theme.status_idle))
                            .into_any_element()
                    } else {
                        div()
                            .w(sp(11.0))
                            .h(sp(11.0))
                            .rounded(px(Radii::XS))
                            .border_1()
                            .border_color(rgba_color(theme.text_muted))
                            .into_any_element()
                    })
                    .child("Viewed"),
            )
            .child(
                div()
                    .id(SharedString::from(format!(
                        "{id_prefix}-open-file-{file_idx}"
                    )))
                    .cursor_pointer()
                    .w(sp(22.0))
                    .h(sp(20.0))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.open_diff_resource(&open_res, open_line, cx);
                        }),
                    )
                    .child(codicon(
                        icon::GO_TO_FILE,
                        ICON_ROW_PX,
                        hsla_color(theme.text_secondary),
                    )),
            );

        div()
            .id(SharedString::from(file_hdr_sel.clone()))
            .debug_selector(move || file_hdr_sel.clone())
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .h(sp(FILE_HEADER_HEIGHT_PX))
            .overflow_hidden()
            .px(sp(10.0))
            .bg(rgba_color(theme.sidebar_bg))
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .on_drag(
                drag_payload,
                move |drag: &DraggedWorkspaceFile, _, _, cx| {
                    let label = SharedString::from(drag.label.clone());
                    cx.new(|_| DragDiffFileGhost {
                        label,
                        icon_path: file_icon,
                        icon_color: file_icon_color,
                        is_dark,
                    })
                },
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, window, cx| {
                    window.focus(&this.focus_handle);
                    this.context_menu = None;
                    if !this.collapsed_files.remove(&toggle_key) {
                        this.collapsed_files.insert(toggle_key.clone());
                    }
                    this.bump_generation();
                    cx.notify();
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    window.focus(&this.focus_handle);
                    this.context_menu = Some(DiffContextMenu {
                        position: ev.position,
                        target: DiffContextMenuTarget::File {
                            file_idx: Some(file_idx),
                            resource: ctx_res.clone(),
                            rel_path: ctx_rel.clone(),
                            viewed,
                            first_line: open_line,
                            change_kind: Some(ctx_change_kind),
                        },
                    });
                    cx.notify();
                }),
            )
            .child(left)
            .child(right)
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_excerpt_header_row(
        &self,
        id_prefix: &str,
        v_idx: usize,
        document_id: &DocumentId,
        resource: &ResourceId,
        rel_path: &str,
        dirty: bool,
        revision: u64,
        excerpt_count: usize,
        collapsed: bool,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (dir_opt, file_name) = Self::split_dir_and_name(rel_path);
        let (file_icon, file_icon_color) = file_icon_spec(&file_name, is_dark);
        let toggle_key = resource.path.clone();
        let open_res = resource.clone();
        let (doc_up, doc_dn) = (document_id.clone(), document_id.clone());
        let drag_payload = DraggedWorkspaceFile {
            full_path: resource.path.clone(),
            label: file_name.clone(),
        };
        let (ctx_res, ctx_rel) = (resource.clone(), rel_path.to_owned());

        let left = div()
            .min_w_0()
            .flex_1()
            .overflow_hidden()
            .flex()
            .items_center()
            .gap(sp(6.0))
            .child(codicon(
                if collapsed {
                    icon::CHEVRON_RIGHT
                } else {
                    icon::CHEVRON_DOWN
                },
                ICON_ROW_PX,
                hsla_color(theme.text_muted),
            ))
            .child(codicon(file_icon, ICON_ROW_PX, hsla_color(file_icon_color)))
            .when_some(dir_opt, |el, d| {
                el.child(
                    div()
                        .min_w_0()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .text_size(sp(12.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child(SharedString::from(d)),
                )
            })
            .child(
                div()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .text_size(sp(12.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(theme.text_strong))
                    .child(SharedString::from(file_name)),
            )
            .when(dirty, |el| {
                el.child(
                    div()
                        .w(px(6.0))
                        .h(px(6.0))
                        .rounded_full()
                        .bg(rgba_color(theme.border_focus)),
                )
            });

        let right = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(sp(6.0))
            .text_size(sp(11.0))
            .text_color(rgba_color(theme.text_muted))
            .child(
                div()
                    .id(SharedString::from(format!("{id_prefix}-edge-up-{v_idx}")))
                    .cursor_pointer()
                    .h(sp(20.0))
                    .px(sp(6.0))
                    .rounded(px(Radii::SM))
                    .whitespace_nowrap()
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .flex()
                    .items_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            if let Ok(mut mb) = this.ctx.multibuffer.write()
                                && let Some(session) = mb.as_mut()
                            {
                                let _ = session.expand_document_edges(&doc_up, 8, 0);
                            }
                            this.bump_generation();
                            cx.notify();
                        }),
                    )
                    .child("↑ +8"),
            )
            .child(
                div()
                    .id(SharedString::from(format!("{id_prefix}-edge-dn-{v_idx}")))
                    .cursor_pointer()
                    .h(sp(20.0))
                    .px(sp(6.0))
                    .rounded(px(Radii::SM))
                    .whitespace_nowrap()
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .flex()
                    .items_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            if let Ok(mut mb) = this.ctx.multibuffer.write()
                                && let Some(session) = mb.as_mut()
                            {
                                let _ = session.expand_document_edges(&doc_dn, 0, 8);
                            }
                            this.bump_generation();
                            cx.notify();
                        }),
                    )
                    .child("↓ +8"),
            )
            .child(SharedString::from(format!(
                "{excerpt_count} slice(s) · rev {revision}"
            )))
            .child(
                div()
                    .id(SharedString::from(format!("{id_prefix}-open-{v_idx}")))
                    .cursor_pointer()
                    .w(sp(22.0))
                    .h(sp(20.0))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.open_diff_resource(&open_res, None, cx);
                        }),
                    )
                    .child(codicon(
                        icon::GO_TO_FILE,
                        ICON_ROW_PX,
                        hsla_color(theme.text_secondary),
                    )),
            );

        div()
            .id(SharedString::from(format!("{id_prefix}-hdr-{v_idx}")))
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .h(sp(FILE_HEADER_HEIGHT_PX))
            .overflow_hidden()
            .px(sp(10.0))
            .bg(rgba_color(theme.sidebar_bg))
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .on_drag(
                drag_payload,
                move |drag: &DraggedWorkspaceFile, _, _, cx| {
                    let label = SharedString::from(drag.label.clone());
                    cx.new(|_| DragDiffFileGhost {
                        label,
                        icon_path: file_icon,
                        icon_color: file_icon_color,
                        is_dark,
                    })
                },
            )
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, window, cx| {
                    window.focus(&this.focus_handle);
                    this.context_menu = None;
                    if !this.collapsed_files.remove(&toggle_key) {
                        this.collapsed_files.insert(toggle_key.clone());
                    }
                    this.bump_generation();
                    cx.notify();
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    window.focus(&this.focus_handle);
                    this.context_menu = Some(DiffContextMenu {
                        position: ev.position,
                        target: DiffContextMenuTarget::File {
                            file_idx: None,
                            resource: ctx_res.clone(),
                            rel_path: ctx_rel.clone(),
                            viewed: false,
                            first_line: None,
                            change_kind: None,
                        },
                    });
                    cx.notify();
                }),
            )
            .child(left)
            .child(right)
            .into_any_element()
    }
}
