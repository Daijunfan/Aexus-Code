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
use super::virtual_list::{RowGrid, StickyFileSummary, StickyHeaderKind};
use crate::assets::{codicon, icon};
use crate::components::tree_row::ensure_wcag_contrast;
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
    /// Returns WCAG >= 4.8:1 verified Git file-change foreground color on Dark (`#181818`)
    /// and Light (`#F8F8F8`) Modern sidebar/header surfaces.
    pub(crate) fn git_change_badge_color(kind: FileChangeKind, is_dark: bool) -> ColorRgba {
        match (kind, is_dark) {
            (FileChangeKind::Added | FileChangeKind::Untracked, true) => {
                ColorRgba::from_rgb(0x73C991)
            }
            (FileChangeKind::Added | FileChangeKind::Untracked, false) => {
                ColorRgba::from_rgb(0x1A7F37)
            }
            (FileChangeKind::Deleted, true) => ColorRgba::from_rgb(0xF47067),
            (FileChangeKind::Deleted, false) => ColorRgba::from_rgb(0xCF222E),
            (FileChangeKind::Renamed, true) => ColorRgba::from_rgb(0x75BEFF),
            (FileChangeKind::Renamed, false) => ColorRgba::from_rgb(0x005FB8),
            (FileChangeKind::Modified, true) => ColorRgba::from_rgb(0xE2C08D),
            (FileChangeKind::Modified, false) => ColorRgba::from_rgb(0x895503),
        }
    }

    /// Returns crisp opaque `(fg, bg, border)` badge colors for `M`/`A`/`D`/`R`/`U` pills
    /// with WCAG >= 4.8:1 contrast (zero blurry low-alpha fills).
    pub(crate) fn git_change_badge_spec(
        kind: FileChangeKind,
        theme: &ThemeTokens,
    ) -> (ColorRgba, ColorRgba, ColorRgba) {
        let is_dark = theme.appearance.is_dark();
        let base_fg = Self::git_change_badge_color(kind, is_dark);
        let (bg, border) = match (kind, is_dark) {
            (FileChangeKind::Added | FileChangeKind::Untracked, true) => (
                ColorRgba::from_rgb(0x162D20),
                ColorRgba::from_rgb(0x29593D),
            ),
            (FileChangeKind::Added | FileChangeKind::Untracked, false) => (
                ColorRgba::from_rgb(0xE6F6EC),
                ColorRgba::from_rgb(0x93D3AA),
            ),
            (FileChangeKind::Deleted, true) => (
                ColorRgba::from_rgb(0x33191B),
                ColorRgba::from_rgb(0x6E2F34),
            ),
            (FileChangeKind::Deleted, false) => (
                ColorRgba::from_rgb(0xFDECEC),
                ColorRgba::from_rgb(0xE6A1A1),
            ),
            (FileChangeKind::Renamed, true) => (
                ColorRgba::from_rgb(0x162C40),
                ColorRgba::from_rgb(0x2B5278),
            ),
            (FileChangeKind::Renamed, false) => (
                ColorRgba::from_rgb(0xE8F2FC),
                ColorRgba::from_rgb(0x9AC4EC),
            ),
            (FileChangeKind::Modified, true) => (
                ColorRgba::from_rgb(0x302514),
                ColorRgba::from_rgb(0x664E24),
            ),
            (FileChangeKind::Modified, false) => (
                ColorRgba::from_rgb(0xFEF6E0),
                ColorRgba::from_rgb(0xDFBE73),
            ),
        };
        let fg = ensure_wcag_contrast(base_fg, bg, 4.8);
        (fg, bg, border)
    }

    pub(crate) fn render_sticky_header(
        &self,
        sticky: &StickyHeaderKind,
        grid: RowGrid,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match sticky {
            StickyHeaderKind::Diff(summary) => {
                self.render_file_header_row("sticky", summary, grid, theme, is_dark, cx)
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
                grid,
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
        grid: RowGrid,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (dir_opt, file_name) = Self::split_dir_and_name(&summary.rel_path);
        let (file_icon, file_icon_color) = file_icon_spec(&file_name, is_dark);
        let (badge_fg, badge_bg, badge_border) =
            Self::git_change_badge_spec(summary.change_kind, theme);
        let hdr_muted = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
        let hdr_sec = ensure_wcag_contrast(theme.text_secondary, theme.sidebar_bg, 4.8);
        let hdr_viewed = ensure_wcag_contrast(theme.status_idle, theme.sidebar_bg, 4.6);
        let hdr_dirty_dot = ensure_wcag_contrast(theme.accent, theme.sidebar_bg, 4.6);
        let add_count_fg = ensure_wcag_contrast(theme.diff.added_fg, theme.sidebar_bg, 4.6);
        let del_count_fg = ensure_wcag_contrast(theme.diff.deleted_fg, theme.sidebar_bg, 4.6);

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
            .gap(grid.snap(6.0))
            .overflow_hidden()
            .child(codicon(
                if summary.collapsed {
                    icon::CHEVRON_RIGHT
                } else {
                    icon::CHEVRON_DOWN
                },
                ICON_ROW_PX,
                hsla_color(hdr_muted),
            ))
            .child(codicon(file_icon, ICON_ROW_PX, hsla_color(file_icon_color)))
            .when_some(summary.old_rel_path.clone(), |el, old_p| {
                el.child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(sp(12.0))
                        .text_color(rgba_color(hdr_muted))
                        .child(SharedString::from(format!("{old_p} →"))),
                )
            })
            .when_some(dir_opt, |el, dir_s| {
                el.child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(sp(12.0))
                        .text_color(rgba_color(hdr_muted))
                        .child(SharedString::from(dir_s)),
                )
            })
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(sp(13.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(if viewed {
                        hdr_muted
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
                        .bg(rgba_color(hdr_dirty_dot)),
                )
            });

        let right = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(grid.snap(8.0))
            .text_size(sp(11.0))
            .child(
                div()
                    .px(grid.snap(5.0))
                    .py(px(1.0))
                    .rounded(px(Radii::XS))
                    .bg(rgba_color(badge_bg))
                    .border_1()
                    .border_color(rgba_color(badge_border))
                    .font(mono_font())
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(badge_fg))
                    .child(summary.change_kind.badge_letter()),
            )
            .when(summary.additions > 0 || summary.deletions > 0, |el| {
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .gap(grid.snap(5.0))
                        .font(mono_font())
                        .text_size(sp(12.0))
                        .font_weight(FontWeight::MEDIUM)
                        .child(
                            div()
                                .text_color(rgba_color(add_count_fg))
                                .child(SharedString::from(format!("+{}", summary.additions))),
                        )
                        .child(
                            div()
                                .text_color(rgba_color(del_count_fg))
                                .child(SharedString::from(format!("−{}", summary.deletions))),
                        ),
                )
            })
            .child(
                div()
                    .id(SharedString::from(format!("{id_prefix}-viewed-{file_idx}")))
                    .cursor_pointer()
                    .h(grid.snap(20.0))
                    .px(grid.snap(6.0))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                    .flex()
                    .items_center()
                    .gap(grid.snap(4.0))
                    .whitespace_nowrap()
                    .text_color(rgba_color(if viewed {
                        hdr_viewed
                    } else {
                        hdr_muted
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
                        codicon(icon::CHECK, ICON_BADGE_PX, hsla_color(hdr_viewed))
                            .into_any_element()
                    } else {
                        div()
                            .w(grid.snap(11.0))
                            .h(grid.snap(11.0))
                            .rounded(px(Radii::XS))
                            .border_1()
                            .border_color(rgba_color(hdr_muted))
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
                    .w(grid.snap(22.0))
                    .h(grid.snap(20.0))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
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
                    .child(codicon(icon::GO_TO_FILE, ICON_ROW_PX, hsla_color(hdr_sec))),
            );

        div()
            .id(SharedString::from(file_hdr_sel.clone()))
            .debug_selector(move || file_hdr_sel.clone())
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .h(grid.row_h)
            .overflow_hidden()
            .px(grid.snap(10.0))
            .bg(rgba_color(theme.sidebar_bg))
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .gap(grid.snap(8.0))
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
        grid: RowGrid,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (dir_opt, file_name) = Self::split_dir_and_name(rel_path);
        let (file_icon, file_icon_color) = file_icon_spec(&file_name, is_dark);
        let hdr_muted = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
        let hdr_sec = ensure_wcag_contrast(theme.text_secondary, theme.sidebar_bg, 4.8);
        let hdr_dirty_dot = ensure_wcag_contrast(theme.accent, theme.sidebar_bg, 4.6);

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
            .gap(grid.snap(6.0))
            .child(codicon(
                if collapsed {
                    icon::CHEVRON_RIGHT
                } else {
                    icon::CHEVRON_DOWN
                },
                ICON_ROW_PX,
                hsla_color(hdr_muted),
            ))
            .child(codicon(file_icon, ICON_ROW_PX, hsla_color(file_icon_color)))
            .when_some(dir_opt, |el, d| {
                el.child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(sp(12.0))
                        .text_color(rgba_color(hdr_muted))
                        .child(SharedString::from(d)),
                )
            })
            .child(
                div()
                    .min_w_0()
                    .truncate()
                    .text_size(sp(13.0))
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
                        .bg(rgba_color(hdr_dirty_dot)),
                )
            });

        let right = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(grid.snap(6.0))
            .text_size(sp(11.0))
            .text_color(rgba_color(hdr_muted))
            .child(
                div()
                    .id(SharedString::from(format!("{id_prefix}-edge-up-{v_idx}")))
                    .cursor_pointer()
                    .h(grid.snap(20.0))
                    .px(grid.snap(6.0))
                    .rounded(px(Radii::SM))
                    .whitespace_nowrap()
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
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
                    .h(grid.snap(20.0))
                    .px(grid.snap(6.0))
                    .rounded(px(Radii::SM))
                    .whitespace_nowrap()
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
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
                    .w(grid.snap(22.0))
                    .h(grid.snap(20.0))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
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
                    .child(codicon(icon::GO_TO_FILE, ICON_ROW_PX, hsla_color(hdr_sec))),
            );

        div()
            .id(SharedString::from(format!("{id_prefix}-hdr-{v_idx}")))
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .h(grid.row_h)
            .overflow_hidden()
            .px(grid.snap(10.0))
            .bg(rgba_color(theme.sidebar_bg))
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .gap(grid.snap(8.0))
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

#[cfg(test)]
mod header_tests {
    use super::*;

    #[test]
    fn git_change_badges_meet_wcag_4_5_contrast_in_dark_and_light_modern() {
        let kinds = [
            FileChangeKind::Added,
            FileChangeKind::Untracked,
            FileChangeKind::Deleted,
            FileChangeKind::Renamed,
            FileChangeKind::Modified,
        ];
        for theme in [ThemeTokens::dark(), ThemeTokens::light()] {
            let is_dark = theme.appearance.is_dark();
            for kind in kinds {
                let col = MultibufferView::git_change_badge_color(kind, is_dark);
                assert!(
                    col.contrast_ratio(theme.sidebar_bg) >= 4.5,
                    "{kind:?} header color failed contrast on sidebar_bg in {:?}",
                    theme.appearance
                );
                let (fg, bg, border) = MultibufferView::git_change_badge_spec(kind, &theme);
                assert_eq!(bg.a(), 255);
                assert_eq!(border.a(), 255);
                assert!(
                    fg.contrast_ratio(bg) >= 4.75,
                    "{kind:?} badge pill failed contrast in {:?}",
                    theme.appearance
                );
            }
        }
    }
}
