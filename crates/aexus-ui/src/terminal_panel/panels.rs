//! Bottom panel `PROBLEMS` and `OUTPUT` tab bodies matching VS Code Dark/Light Modern.

use std::path::Path;
use std::sync::Arc;

use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, SharedString, div, px};

use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::state::ProblemSeverity;
use crate::theme::{ICON_ROW_PX, ThemePalette, hsla_color, mono_font, rgba_color, sp};

use super::TerminalGridView;

/// Renders the `PROBLEMS` tab listing diagnostics from `ctx.problems()`.
/// Clicking any problem item navigates straight to `file:line:col` in the center editor.
pub(super) fn render_problems_panel(
    view: &TerminalGridView,
    cx: &mut Context<TerminalGridView>,
) -> AnyElement {
    let t = view.ctx.theme();
    let palette = ThemePalette::from_tokens(t);
    let problems = view.ctx.problems();
    let hover_bg = rgba_color(t.list_hover_bg);
    let suppress_tips = view.tooltips_suppressed();

    let mut body = div()
        .id("panel-body-problems")
        .debug_selector(|| "panel-body-problems".to_owned())
        .flex_1()
        .w_full()
        .min_h_0()
        .overflow_y_scroll()
        .flex()
        .flex_col()
        .bg(rgba_color(t.panel_bg));

    if problems.is_empty() {
        return body
            .px(sp(16.0))
            .py(sp(12.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(codicon(icon::CHECK, ICON_ROW_PX, hsla_color(t.text_muted)))
                    .child("No problems have been detected in the workspace."),
            )
            .into_any_element();
    }

    body = body.py(sp(4.0));
    for (idx, item) in problems.into_iter().enumerate() {
        let (sev_icon, sev_color) = match item.severity {
            ProblemSeverity::Error => (icon::ERROR, t.status_error),
            ProblemSeverity::Warning => (icon::WARNING, t.status_waiting),
            ProblemSeverity::Info | ProblemSeverity::Hint => (icon::INFO, t.info),
        };
        let sev_hsla = palette.readable_hsla_on(sev_color, t.panel_bg);
        let file_name = Path::new(&item.resource.path)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&item.resource.path)
            .to_owned();
        let location = format!("Ln {}, Col {}", item.line_1based, item.col_1based);
        let source_code = match (&item.source, &item.code) {
            (Some(src), Some(code)) => Some(format!("{src}({code})")),
            (Some(src), None) => Some(src.clone()),
            (None, Some(code)) => Some(code.clone()),
            (None, None) => None,
        };
        let resource = item.resource.clone();
        let line_1based = item.line_1based;
        let col_1based = item.col_1based;
        let full_tooltip = format!("{}:{}:{}", item.resource.path, line_1based, col_1based);

        body = body.child(
            div()
                .id(SharedString::from(format!("problem-row-{idx}")))
                .w_full()
                .h(sp(24.0))
                .px(sp(14.0))
                .flex()
                .items_center()
                .justify_between()
                .gap(sp(10.0))
                .cursor_pointer()
                .hover(move |s| s.bg(hover_bg))
                .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        full_tooltip,
                        None,
                        Arc::clone(&view.ctx),
                    ))
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, _window, cx| {
                        cx.stop_propagation();
                        this.ctx.open_remote_resource_at_line(
                            resource.clone(),
                            Some(line_1based),
                            Some(col_1based),
                        );
                    }),
                )
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .flex()
                        .items_center()
                        .gap(sp(6.0))
                        .overflow_hidden()
                        .child(codicon(sev_icon, ICON_ROW_PX, sev_hsla))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .truncate()
                                .text_size(sp(12.0))
                                .text_color(rgba_color(t.text_primary))
                                .child(SharedString::from(item.message)),
                        )
                        .when_some(source_code, |el, meta| {
                            el.child(
                                div()
                                    .flex_shrink_0()
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(SharedString::from(meta)),
                            )
                        }),
                )
                .child(
                    div()
                        .flex_shrink_0()
                        .max_w(sp(220.0))
                        .flex()
                        .items_center()
                        .gap(sp(6.0))
                        .text_size(sp(11.0))
                        .text_color(rgba_color(t.text_muted))
                        .child(div().min_w_0().overflow_hidden().whitespace_nowrap().truncate().child(SharedString::from(file_name)))
                        .child(
                            div()
                                .px(sp(4.0))
                                .rounded(px(2.0))
                                .bg(rgba_color(t.surface_2))
                                .text_size(sp(11.0))
                                .text_color(rgba_color(t.text_secondary))
                                .child(SharedString::from(location)),
                        ),
                ),
        );
    }

    body.into_any_element()
}

/// Renders the `OUTPUT` channel log from `ctx.output_logs()` with a clear action.
pub(super) fn render_output_panel(
    view: &TerminalGridView,
    cx: &mut Context<TerminalGridView>,
) -> AnyElement {
    let t = view.ctx.theme();
    let logs = view.ctx.output_logs();
    let hover_bg = rgba_color(t.toolbar_hover_bg);
    let suppress_tips = view.tooltips_suppressed();

    let mut out_body = div()
        .id("panel-body-output")
        .debug_selector(|| "panel-body-output".to_owned())
        .flex_1()
        .w_full()
        .min_h_0()
        .overflow_y_scroll()
        .px(sp(14.0))
        .py(sp(8.0))
        .flex()
        .flex_col()
        .gap(sp(3.0))
        .bg(rgba_color(t.panel_bg))
        .font(mono_font())
        .text_size(sp(12.0));

    if logs.is_empty() {
        out_body = out_body.child(
            div()
                .text_color(rgba_color(t.text_muted))
                .child("[Aexus] Native GPUI workbench ready — Git, Remote FS, and Session discovery output appears here."),
        );
    } else {
        out_body = out_body.child(
            div()
                .w_full()
                .pb(sp(4.0))
                .mb(sp(4.0))
                .border_b_1()
                .border_color(rgba_color(t.border_subtle))
                .flex()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .text_size(sp(11.0))
                        .text_color(rgba_color(t.text_muted))
                        .child(SharedString::from(format!("{} log entries", logs.len()))),
                )
                .child(
                    div()
                        .id("output-panel-clear-inline")
                        .h(sp(20.0))
                        .px(sp(6.0))
                        .rounded(px(4.0))
                        .flex()
                        .items_center()
                        .gap(sp(4.0))
                        .cursor_pointer()
                        .text_size(sp(11.0))
                        .text_color(rgba_color(t.text_secondary))
                        .hover(move |s| s.bg(hover_bg))
                        .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                        .when(!suppress_tips, |el| {
                            el.tooltip(chrome_tooltip_live(
                                "Clear Output",
                                None,
                                Arc::clone(&view.ctx),
                            ))
                        })
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _window, cx| {
                                cx.stop_propagation();
                                this.ctx.clear_output_logs();
                                cx.notify();
                            }),
                        )
                        .child(codicon(icon::CLEAR_ALL, 12.0, hsla_color(t.text_secondary)))
                        .child("Clear"),
                ),
        );

        for entry in logs {
            out_body = out_body.child(
                div()
                    .flex()
                    .items_start()
                    .gap(sp(8.0))
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_color(rgba_color(t.text_muted))
                            .child(SharedString::from(format!(
                                "{} [{}]",
                                entry.timestamp, entry.channel
                            ))),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_color(rgba_color(t.text_primary))
                            .child(SharedString::from(entry.message)),
                    ),
            );
        }
    }

    out_body.into_any_element()
}
