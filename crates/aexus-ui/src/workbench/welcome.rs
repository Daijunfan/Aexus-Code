//! Letterpress and command shortcuts for an empty editor group.

use aexus_design::ThemeTokens;
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, SharedString, div};

use super::AexusWorkbench;
use crate::actions::{NewUntitledFile, OpenCommandPalette, OpenQuickFile, ToggleAndFocusTerminal};
use crate::assets::{codicon, color_svg_icon, icon};
use crate::theme::{rgba_color, sp};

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
        let mark_size = (height * 0.5).min(width - 32.0).clamp(0.0, 256.0);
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

        let show_keys = width >= if is_mac { 268.0 } else { 316.0 };
        let mut actions = div()
            .w_full()
            .max_w(sp(320.0))
            .flex_shrink_0()
            .flex()
            .flex_col();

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
                    .rounded(sp(3.0))
                    .flex()
                    .items_center()
                    .gap(sp(8.0))
                    .cursor_pointer()
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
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
                    .child(codicon(glyph, 16.0, rgba_color(theme.text_muted)))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_size(sp(13.0))
                            .text_color(rgba_color(theme.text_primary))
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
                                .text_color(rgba_color(theme.text_muted))
                                .children(shortcut.iter().map(|key| {
                                    div()
                                        .min_w(sp(19.0))
                                        .h(sp(18.0))
                                        .px(sp(4.0))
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
