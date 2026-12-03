//! Letterpress and command shortcuts for an empty editor group.

use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{AnyElement, Context, FontWeight, MouseButton, SharedString, div};

use super::AexusWorkbench;
use crate::actions::{NewUntitledFile, OpenCommandPalette, OpenQuickFile, ToggleAndFocusTerminal};
use crate::assets::{codicon, color_svg_icon, icon};
use crate::theme::{hsla_color, rgba_color, sp};

impl AexusWorkbench {
    pub(super) fn render_empty_editor_watermark(
        &self,
        theme: &ThemeTokens,
        is_dark: bool,
        center_w_px: f32,
        center_h_px: f32,
        zoom: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let zoom = zoom.clamp(0.5, 3.0);
        let width = center_w_px / zoom;
        let height = center_h_px / zoom;
        let mark_size = (height * 0.5).min(width - 32.0).clamp(0.0, 256.0).round();
        let mark = if is_dark {
            icon::LETTERPRESS_DARK
        } else {
            icon::LETTERPRESS_LIGHT
        };
        let watermark = div()
            .id("center-empty-watermark")
            .debug_selector(|| "center-empty-watermark".to_owned())
            .size_full()
            .overflow_hidden()
            .px(sp(16.0))
            .py(sp(12.0))
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(sp(24.0))
            .bg(rgba_color(theme.editor_bg))
            .child(color_svg_icon(mark, mark_size));
        if height < 268.0 || width < 190.0 {
            return watermark.into_any_element();
        }

        let is_mac = cfg!(target_os = "macos");
        let (primary, control, shifted) = if is_mac {
            ("⌘", "⌃", ["⇧", "⌘"])
        } else {
            ("Ctrl", "Ctrl", ["Ctrl", "Shift"])
        };
        let command_keys = [shifted[0], shifted[1], "P"];
        let file_keys = [primary, "P"];
        let untitled_keys = [primary, "N"];
        let terminal_keys = [control, "`"];
        let file_command = if self.ctx.current_workspace().is_some() {
            ("Go to File", icon::GO_TO_FILE, &file_keys[..], 1)
        } else {
            (
                "New Untitled Text File",
                icon::NEW_FILE,
                &untitled_keys[..],
                0,
            )
        };
        let rows = [
            ("Show All Commands", icon::LIST_FLAT, &command_keys[..], 2),
            file_command,
            ("Toggle Terminal", icon::TERMINAL, &terminal_keys[..], 3),
        ];

        let link_fg = theme.accent.ensure_min_contrast(theme.editor_bg, 4.8);
        let link_hover_fg = if is_dark {
            ColorRgba::from_rgb(0x75BEFF)
        } else {
            theme.button_hover_bg.ensure_min_contrast(theme.list_hover_bg, 4.8)
        };
        let row_hover_bg = rgba_color(theme.list_hover_bg);
        let row_active_bg = rgba_color(theme.toolbar_active_bg);

        let show_keys = width >= if is_mac { 268.0 } else { 316.0 };
        let mut actions = div()
            .w_full()
            .max_w(sp(332.0))
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap(sp(2.0));

        for (label, glyph, shortcut, action) in rows {
            actions = actions.child(
                div()
                    .id(SharedString::from(format!("watermark-row-{action}")))
                    .debug_selector(move || format!("watermark-row-{action}"))
                    .relative()
                    .w_full()
                    .h(sp(28.0))
                    .flex_shrink_0()
                    .px(sp(8.0))
                    .rounded(sp(4.0))
                    .flex()
                    .items_center()
                    .gap(sp(8.0))
                    .cursor_pointer()
                    .text_color(rgba_color(link_fg))
                    .hover(move |s| s.bg(row_hover_bg).text_color(rgba_color(link_hover_fg)))
                    .active(move |s| s.bg(row_active_bg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            match action {
                                0 => this.on_new_untitled_file(&NewUntitledFile, window, cx),
                                1 => this.on_open_quick_file(&OpenQuickFile, window, cx),
                                2 => this.on_open_command_palette(&OpenCommandPalette, window, cx),
                                3 => this.on_toggle_and_focus_terminal(
                                    &ToggleAndFocusTerminal,
                                    window,
                                    cx,
                                ),
                                _ => {}
                            }
                        }),
                    )
                    .child(crate::chrome::bounds_probe(
                        format!("watermark-row-{action}"),
                        &self.ctx.bounds_registry,
                    ))
                    .child(codicon(glyph, 16.0, hsla_color(link_fg)))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_size(sp(13.0))
                            .font_weight(FontWeight::MEDIUM)
                            .truncate()
                            .child(label),
                    )
                    .when(show_keys, |el| {
                        el.child(
                            div()
                                .flex_shrink_0()
                                .flex()
                                .items_center()
                                .gap(sp(3.0))
                                .text_size(sp(11.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgba_color(theme.text_secondary))
                                .children(shortcut.iter().map(|key| {
                                    div()
                                        .min_w(sp(20.0))
                                        .h(sp(19.0))
                                        .px(sp(4.5))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .rounded(sp(3.0))
                                        .bg(rgba_color(theme.kbd_bg))
                                        .border_1()
                                        .border_color(rgba_color(theme.kbd_border))
                                        .child(*key)
                                })),
                        )
                    }),
            );
        }

        watermark.child(actions).into_any_element()
    }
}
