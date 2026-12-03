//! Native VS Code Modern tree row, collapsible section header, status dot, icon button,
//! Retina pixel-grid snapping, and WCAG 2.1 contrast enforcement primitives.
//!
//! Enforces strict VS Code visual discipline:
//! - Exact row heights (`22px` Explorer / `26px` ADE Project / `24px` ADE Session).
//! - Uniform aligned `16px` twistie column so files and folders share exact indent guides (VIS-10).
//! - Zero `999px` pill soup (`rounded_full()` reserved strictly for `6px..8px` status dots, VIS-06).
//! - Zero `opacity(0.0)` hover click-traps: hover action buttons are conditionally mounted ONLY
//!   when `is_hovered` is `true` (VIS-03).

use aexus_design::geometry::{
    ADE_PROJECT_ROW_HEIGHT, ADE_SESSION_ROW_HEIGHT, EXPLORER_ROW_HEIGHT,
};
use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, ClickEvent, Div, FontWeight, MouseButton, MouseDownEvent, Pixels,
    SharedString, Stateful, Window, div, px,
};

use crate::assets::{chrome_tooltip, codicon, icon};
use crate::theme::{ICON_ROW_PX, hsla_color, rgba_color, sp, ui_font};

/// Snaps a logical pixel coordinate `v` onto the physical Retina device pixel grid
/// `(v * scale).round() / scale`.
#[inline]
pub(crate) fn snap_px_f32(v: f32, scale: f32) -> f32 {
    if !v.is_finite() {
        return 0.0;
    }
    let s = if scale.is_finite() && scale > 0.25 {
        scale
    } else {
        1.0
    };
    (v * s).round() / s
}

/// Snaps a GPUI `Pixels` coordinate onto the physical Retina device pixel grid.
#[inline]
pub(crate) fn snap_pixels(p: Pixels, scale: f32) -> Pixels {
    px(snap_px_f32(f32::from(p), scale))
}

/// Scales `base_px` by `zoom` and snaps onto the physical Retina device pixel grid.
#[inline]
pub(crate) fn snap_scaled_px(base_px: f32, zoom: f32, scale: f32) -> Pixels {
    let z = if zoom.is_finite() {
        zoom.clamp(0.5, 3.0)
    } else {
        1.0
    };
    px(snap_px_f32(base_px * z, scale))
}

/// Alpha-composites a potentially translucent `fg` color over an opaque `bg` color.
#[inline]
pub(crate) fn composite_rgba_over(fg: ColorRgba, bg: ColorRgba) -> ColorRgba {
    let a = u32::from(fg.a());
    if a >= 255 {
        return ColorRgba::from_rgb(fg.to_rgb_u32());
    }
    if a == 0 {
        return ColorRgba::from_rgb(bg.to_rgb_u32());
    }
    let inv = 255 - a;
    let r = ((u32::from(fg.r()) * a + u32::from(bg.r()) * inv + 127) / 255) as u8;
    let g = ((u32::from(fg.g()) * a + u32::from(bg.g()) * inv + 127) / 255) as u8;
    let b = ((u32::from(fg.b()) * a + u32::from(bg.b()) * inv + 127) / 255) as u8;
    ColorRgba::from_rgba(r, g, b, 255)
}

/// Guarantees WCAG 2.1 `contrast_ratio(result, bg) >= min_ratio` while preserving HSL hue and
/// saturation (matching VS Code `minimumContrastRatio`). Alpha-composites translucent `fg` over
/// `bg` first and leaves `fg` completely untouched when it already meets `min_ratio`.
#[inline]
pub(crate) fn ensure_wcag_contrast(fg: ColorRgba, bg: ColorRgba, min_ratio: f64) -> ColorRgba {
    let bg_opaque = ColorRgba::from_rgb(bg.to_rgb_u32());
    let fg_opaque = if fg.a() < 255 {
        composite_rgba_over(fg, bg_opaque)
    } else {
        fg
    };
    fg_opaque.ensure_min_contrast(bg_opaque, min_ratio)
}

/// Standardized VS Code / ADE tree row height presets.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum TreeRowDensity {
    /// Native VS Code Explorer file/folder row (`22px`).
    Explorer,
    /// ADE Left Sidebar project folder header row (`26px`).
    AdeProject,
    /// ADE Left Sidebar child agent session row (`24px`).
    AdeSession,
    /// Compact utility / sub-row (`22px`, e.g. `2 hidden · Restore…`).
    Compact,
}

impl TreeRowDensity {
    #[inline]
    pub const fn height_px(self) -> f32 {
        match self {
            Self::Explorer | Self::Compact => EXPLORER_ROW_HEIGHT,
            Self::AdeProject => ADE_PROJECT_ROW_HEIGHT,
            Self::AdeSession => ADE_SESSION_ROW_HEIGHT,
        }
    }

    #[inline]
    pub const fn default_indent_step_px(self) -> f32 {
        match self {
            Self::Explorer | Self::AdeProject | Self::AdeSession | Self::Compact => 8.0,
        }
    }
}

/// Twistie chevron state in the aligned `16px` leading disclosure slot (VIS-10).
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum TreeRowTwistie {
    /// Omit the twistie slot completely (e.g. flat lists or session rows).
    None,
    /// Reserve a blank `16px` spacer matching folder twistie width so file icons align vertically.
    Spacer,
    /// Collapsed disclosure chevron (`▸`).
    Collapsed,
    /// Expanded disclosure chevron (`▾`).
    Expanded,
}

/// Renders a circular live status indicator dot (`6px..8px` — the only circular badge permitted
/// outside Activity Bar numeric counts under VIS-06).
#[inline]
pub fn status_dot(color: ColorRgba, size_px: f32) -> Div {
    let clamped = size_px.clamp(4.0, 10.0);
    div()
        .size(sp(clamped))
        .rounded_full()
        .flex_shrink_0()
        .bg(rgba_color(color))
}

/// Renders a crisp VS Code `4px`-rounded monochrome Codicon action button (`22×22px` toolbar or
/// `20×20px` row hover button) wired to the single unified [`chrome_tooltip`].
#[allow(clippy::too_many_arguments)]
pub fn icon_button(
    id: impl Into<SharedString>,
    icon_path: &'static str,
    icon_size_px: f32,
    box_size_px: f32,
    color: ColorRgba,
    tooltip_label: impl Into<SharedString>,
    shortcut: Option<String>,
    theme: &ThemeTokens,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let id_str: SharedString = id.into();
    let selector = id_str.to_string();
    let hover_bg = rgba_color(theme.toolbar_hover_bg);
    let active_bg = rgba_color(theme.toolbar_active_bg);
    let icon_fg = ensure_wcag_contrast(color, theme.sidebar_bg, 4.5);
    let tooltip_theme = *theme;

    div()
        .id(id_str)
        .debug_selector(move || selector.clone())
        .size(sp(box_size_px))
        .rounded(px(4.0))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .tooltip(chrome_tooltip(tooltip_label, shortcut, tooltip_theme))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |ev, window, cx| {
            cx.stop_propagation();
            on_click(ev, window, cx);
        })
        .child(codicon(icon_path, icon_size_px, hsla_color(icon_fg)))
}

/// Callback invoked on left or right mouse-down inside tree rows and section headers.
pub type MouseDownCallback = Box<dyn Fn(&MouseDownEvent, &mut Window, &mut App) + 'static>;

/// Callback invoked when hover state changes on a tree row.
pub type HoverCallback = Box<dyn Fn(&bool, &mut Window, &mut App) + 'static>;

/// Configuration for a native VS Code `22px` collapsible section header (e.g. `OPEN EDITORS`,
/// `OUTLINE`, `OTHER SESSIONS (4)`).
pub struct SectionHeaderProps {
    pub id: SharedString,
    pub debug_selector: Option<String>,
    pub title: SharedString,
    pub expanded: bool,
    pub count: Option<usize>,
    pub show_top_border: bool,
    pub trailing: Option<AnyElement>,
    pub on_toggle: Option<MouseDownCallback>,
}

impl SectionHeaderProps {
    pub fn new(id: impl Into<SharedString>, title: impl Into<SharedString>, expanded: bool) -> Self {
        Self {
            id: id.into(),
            debug_selector: None,
            title: title.into(),
            expanded,
            count: None,
            show_top_border: true,
            trailing: None,
            on_toggle: None,
        }
    }

    pub fn count(mut self, count: usize) -> Self {
        self.count = Some(count);
        self
    }

    pub fn top_border(mut self, show: bool) -> Self {
        self.show_top_border = show;
        self
    }

    pub fn debug_selector(mut self, selector: impl Into<String>) -> Self {
        self.debug_selector = Some(selector.into());
        self
    }

    pub fn trailing(mut self, el: AnyElement) -> Self {
        self.trailing = Some(el);
        self
    }

    pub fn on_toggle(
        mut self,
        f: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.on_toggle = Some(Box::new(f));
        self
    }
}

/// Renders a crisp native VS Code `22px` collapsible section header (`11px` Bold uppercase,
/// primary foreground, subtle hover highlight, zero `999px` pill count badges).
pub fn render_section_header(props: SectionHeaderProps, theme: &ThemeTokens) -> Stateful<Div> {
    let hover_bg = rgba_color(theme.list_hover_bg);
    let pressed_bg = rgba_color(theme.toolbar_active_bg);
    let border_col = rgba_color(theme.border_subtle);
    let title_col = ensure_wcag_contrast(theme.text_primary, theme.sidebar_bg, 4.55);
    let count_col = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
    let chevron = if props.expanded {
        icon::CHEVRON_DOWN
    } else {
        icon::CHEVRON_RIGHT
    };
    let selector = props.debug_selector.unwrap_or_else(|| props.id.to_string());

    let mut row = div()
        .id(props.id)
        .debug_selector(move || selector.clone())
        .w_full()
        .h(sp(22.0))
        .px(sp(6.0))
        .when(props.show_top_border, |el| {
            el.border_t_1().border_color(border_col)
        })
        .flex()
        .items_center()
        .justify_between()
        .gap(sp(4.0))
        .font(ui_font());

    if let Some(on_toggle) = props.on_toggle {
        row = row
            .cursor_pointer()
            .hover(move |s| s.bg(hover_bg))
            .active(move |s| s.bg(pressed_bg))
            .on_mouse_down(MouseButton::Left, move |ev, window, cx| {
                on_toggle(ev, window, cx);
            });
    } else {
        row = row.cursor_default();
    }

    let mut left = div()
        .min_w_0()
        .flex_1()
        .flex()
        .items_center()
        .gap(sp(4.0))
        .child(
            div()
                .w(sp(16.0))
                .h(sp(16.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .child(codicon(chevron, ICON_ROW_PX, hsla_color(title_col))),
        )
        .child(
            div()
                .min_w_0()
                .truncate()
                .text_size(sp(11.0))
                .font_weight(FontWeight::BOLD)
                .text_color(rgba_color(title_col))
                .child(props.title),
        );

    if let Some(count) = props.count {
        left = left.child(
            div()
                .flex_shrink_0()
                .text_size(sp(11.0))
                .text_color(rgba_color(count_col))
                .child(count.to_string()),
        );
    }

    row = row.child(left);

    if let Some(trailing) = props.trailing {
        row = row.child(
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(sp(2.0))
                .child(trailing),
        );
    }

    row
}

/// Configuration for a single native VS Code tree/list row rendered by [`render_tree_row`].
pub struct TreeRowProps {
    pub id: SharedString,
    pub debug_selector: Option<String>,
    pub density: TreeRowDensity,
    /// Logical indentation depth (`left_pad = depth * indent_step_px + base_indent_px`).
    pub depth: usize,
    /// Per-level indentation step in logical px (`12.0px` for `Explorer`, `8.0px` otherwise).
    pub indent_step_px: f32,
    /// Base left padding at `depth == 0` (defaults to `8.0px`; use `22.0px` for ADE child sessions).
    pub base_indent_px: f32,
    pub twistie: TreeRowTwistie,
    pub leading_icon: Option<AnyElement>,
    pub title: SharedString,
    pub title_color_override: Option<ColorRgba>,
    pub title_strong: bool,
    pub subtitle: Option<SharedString>,
    pub status_dot: Option<ColorRgba>,
    pub is_selected: bool,
    pub is_focused: bool,
    pub is_hovered: bool,
    /// Renders a flush-left `2px` VS Code accent bar when `true` (e.g. active center PTY tab).
    pub show_active_bar: bool,
    /// Trailing passive metadata (timestamp, visible count, badge) shown ONLY when `!is_hovered`
    /// or when `hover_actions` is `None`.
    pub trailing_meta: Option<AnyElement>,
    /// Interactive hover controls mounted ONLY when `is_hovered` is `true` — guarantees ZERO
    /// `opacity(0.0)` click-traps (VIS-03)!
    pub hover_actions: Option<AnyElement>,
    pub on_hover: Option<HoverCallback>,
    pub on_mouse_down: Option<MouseDownCallback>,
    pub on_right_click: Option<MouseDownCallback>,
}

impl TreeRowProps {
    pub fn new(
        id: impl Into<SharedString>,
        density: TreeRowDensity,
        title: impl Into<SharedString>,
    ) -> Self {
        Self {
            id: id.into(),
            debug_selector: None,
            density,
            depth: 0,
            indent_step_px: density.default_indent_step_px(),
            base_indent_px: 8.0,
            twistie: TreeRowTwistie::None,
            leading_icon: None,
            title: title.into(),
            title_color_override: None,
            title_strong: false,
            subtitle: None,
            status_dot: None,
            is_selected: false,
            is_focused: false,
            is_hovered: false,
            show_active_bar: false,
            trailing_meta: None,
            hover_actions: None,
            on_hover: None,
            on_mouse_down: None,
            on_right_click: None,
        }
    }

    pub fn debug_selector(mut self, selector: impl Into<String>) -> Self {
        self.debug_selector = Some(selector.into());
        self
    }

    pub fn depth(mut self, depth: usize) -> Self {
        self.depth = depth;
        self
    }

    pub fn indent_step(mut self, px_val: f32) -> Self {
        self.indent_step_px = px_val;
        self
    }

    pub fn base_indent(mut self, px_val: f32) -> Self {
        self.base_indent_px = px_val;
        self
    }

    pub fn twistie(mut self, twistie: TreeRowTwistie) -> Self {
        self.twistie = twistie;
        self
    }

    pub fn leading_icon(mut self, icon_el: AnyElement) -> Self {
        self.leading_icon = Some(icon_el);
        self
    }

    pub fn title_strong(mut self, strong: bool) -> Self {
        self.title_strong = strong;
        self
    }

    pub fn title_color(mut self, color: ColorRgba) -> Self {
        self.title_color_override = Some(color);
        self
    }

    pub fn subtitle(mut self, subtitle: impl Into<SharedString>) -> Self {
        self.subtitle = Some(subtitle.into());
        self
    }

    pub fn status_dot(mut self, color: ColorRgba) -> Self {
        self.status_dot = Some(color);
        self
    }

    pub fn selected(mut self, is_selected: bool, is_focused: bool) -> Self {
        self.is_selected = is_selected;
        self.is_focused = is_focused;
        self
    }

    pub fn hovered(mut self, is_hovered: bool) -> Self {
        self.is_hovered = is_hovered;
        self
    }

    pub fn active_bar(mut self, show: bool) -> Self {
        self.show_active_bar = show;
        self
    }

    pub fn trailing_meta(mut self, meta: AnyElement) -> Self {
        self.trailing_meta = Some(meta);
        self
    }

    pub fn hover_actions(mut self, actions: AnyElement) -> Self {
        self.hover_actions = Some(actions);
        self
    }

    pub fn on_hover(mut self, f: impl Fn(&bool, &mut Window, &mut App) + 'static) -> Self {
        self.on_hover = Some(Box::new(f));
        self
    }

    pub fn on_mouse_down(
        mut self,
        f: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.on_mouse_down = Some(Box::new(f));
        self
    }

    pub fn on_right_click(
        mut self,
        f: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.on_right_click = Some(Box::new(f));
        self
    }
}

/// Renders a crisp full-width VS Code tree/list row (`22px` Explorer / `26px` ADE Project /
/// `24px` ADE Session) with conditionally mounted hover actions (zero `opacity(0.0)` click-traps)
/// and WCAG 4.5:1 foreground contrast across normal, hover, inactive-selected, and active-selected states.
pub fn render_tree_row(props: TreeRowProps, theme: &ThemeTokens) -> Stateful<Div> {
    let is_dark = theme.appearance.is_dark();
    let active_selected = props.is_selected && props.is_focused;
    let inactive_selected = props.is_selected && !props.is_focused;
    let row_h = props.density.height_px();
    let indent_px = props.base_indent_px + (props.depth as f32) * props.indent_step_px;

    let hover_bg = rgba_color(theme.list_hover_bg);
    let pressed_bg = rgba_color(theme.toolbar_active_bg);
    let sel_bg = if active_selected {
        Some(rgba_color(theme.list_active_selection_bg))
    } else if inactive_selected {
        Some(rgba_color(theme.list_inactive_selection_bg))
    } else {
        None
    };

    let row_bg_opaque = if active_selected {
        composite_rgba_over(theme.list_active_selection_bg, theme.sidebar_bg)
    } else if inactive_selected {
        composite_rgba_over(theme.list_inactive_selection_bg, theme.sidebar_bg)
    } else if props.is_hovered {
        composite_rgba_over(theme.list_hover_bg, theme.sidebar_bg)
    } else {
        theme.sidebar_bg
    };

    let raw_fg = if active_selected {
        theme.list_active_selection_fg
    } else if let Some(override_col) = props.title_color_override {
        override_col
    } else if props.title_strong {
        theme.text_strong
    } else {
        theme.text_primary
    };
    let fg_color = ensure_wcag_contrast(raw_fg, row_bg_opaque, 4.55);

    let muted_color = if active_selected {
        let base_sel_fg = ensure_wcag_contrast(theme.list_active_selection_fg, row_bg_opaque, 7.0);
        ensure_wcag_contrast(base_sel_fg.with_alpha(0.86), row_bg_opaque, 4.55)
    } else {
        ensure_wcag_contrast(theme.text_muted, row_bg_opaque, 4.55)
    };

    // Official VS Code Light Modern uses `#E8E8E8` activeSelectionBackground paired with a 1px
    // `list.focusAndSelectionOutline` (`#005FB8`).
    let show_light_focus_outline = active_selected && !is_dark;
    let focus_outline_col = rgba_color(theme.border_focus);

    let selector = props.debug_selector.unwrap_or_else(|| props.id.to_string());
    let is_interactive = props.on_mouse_down.is_some() || props.on_right_click.is_some();

    let mut row = div()
        .id(props.id)
        .debug_selector(move || selector.clone())
        .relative()
        .w_full()
        .h(sp(row_h))
        .pl(sp(indent_px))
        .pr(sp(8.0))
        .flex()
        .items_center()
        .justify_between()
        .gap(sp(6.0))
        .font(ui_font())
        .when_some(sel_bg, |el, bg| el.bg(bg))
        .when(show_light_focus_outline, |el| {
            el.border_1().border_color(focus_outline_col)
        })
        .when(is_interactive, |el| {
            el.cursor_pointer().when(!active_selected, |el| {
                el.hover(move |s| s.bg(hover_bg))
                    .active(move |s| s.bg(pressed_bg))
            })
        })
        .when(!is_interactive, |el| el.cursor_default());

    if let Some(on_hover) = props.on_hover {
        row = row.on_hover(move |hovered, window, cx| {
            on_hover(hovered, window, cx);
        });
    }
    if let Some(on_down) = props.on_mouse_down {
        row = row.on_mouse_down(MouseButton::Left, move |ev, window, cx| {
            on_down(ev, window, cx);
        });
    }
    if let Some(on_right) = props.on_right_click {
        row = row.on_mouse_down(MouseButton::Right, move |ev, window, cx| {
            on_right(ev, window, cx);
        });
    }

    if props.show_active_bar {
        row = row.child(
            div()
                .absolute()
                .left_0()
                .top_0()
                .bottom_0()
                .w(px(2.0))
                .bg(rgba_color(theme.activity_bar_active_border)),
        );
    }

    let mut left = div()
        .min_w_0()
        .flex_1()
        .flex()
        .items_center()
        .gap(sp(4.0));

    match props.twistie {
        TreeRowTwistie::None => {}
        TreeRowTwistie::Spacer => {
            left = left.child(div().w(sp(16.0)).h(sp(16.0)).flex_shrink_0());
        }
        TreeRowTwistie::Collapsed => {
            left = left.child(
                div()
                    .w(sp(16.0))
                    .h(sp(16.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(codicon(
                        icon::CHEVRON_RIGHT,
                        ICON_ROW_PX,
                        hsla_color(muted_color),
                    )),
            );
        }
        TreeRowTwistie::Expanded => {
            left = left.child(
                div()
                    .w(sp(16.0))
                    .h(sp(16.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(codicon(
                        icon::CHEVRON_DOWN,
                        ICON_ROW_PX,
                        hsla_color(muted_color),
                    )),
            );
        }
    }

    if let Some(icon_el) = props.leading_icon {
        left = left.child(icon_el);
    }

    left = left.child(
        div()
            .min_w_0()
            .truncate()
            .text_size(sp(13.0))
            .when(props.title_strong, |el| el.font_weight(FontWeight::MEDIUM))
            .text_color(rgba_color(fg_color))
            .child(props.title),
    );

    if let Some(subtitle) = props.subtitle
        && !subtitle.is_empty()
    {
        left = left.child(
            div()
                .min_w_0()
                .max_w(sp(96.0))
                .truncate()
                .text_size(sp(11.0))
                .text_color(rgba_color(muted_color))
                .child(subtitle),
        );
    }

    if let Some(dot_color) = props.status_dot {
        let dot_col = if active_selected {
            ensure_wcag_contrast(dot_color, row_bg_opaque, 3.5)
        } else {
            dot_color
        };
        left = left.child(status_dot(dot_col, 6.0));
    }

    row = row.child(left);

    // Conditional mount: mount interactive hover actions ONLY when hovered; otherwise show passive
    // trailing metadata so unhovered rows NEVER contain invisible clickable hit targets (VIS-03).
    if props.is_hovered
        && let Some(actions) = props.hover_actions
    {
        row = row.child(
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(sp(2.0))
                .child(actions),
        );
    } else if let Some(meta) = props.trailing_meta {
        row = row.child(
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(sp(4.0))
                .child(meta),
        );
    }

    row
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tree_row_density_matches_vscode_and_ade_spec() {
        assert_eq!(TreeRowDensity::Explorer.height_px(), 22.0);
        assert_eq!(TreeRowDensity::Explorer.default_indent_step_px(), 8.0);
        assert_eq!(TreeRowDensity::AdeProject.height_px(), 26.0);
        assert_eq!(TreeRowDensity::AdeProject.default_indent_step_px(), 8.0);
        assert_eq!(TreeRowDensity::AdeSession.height_px(), 24.0);
        assert_eq!(TreeRowDensity::Compact.height_px(), 22.0);
    }

    #[test]
    fn retina_pixel_snapping_and_wcag_contrast_helpers_enforce_4_5_ratio() {
        assert!((snap_px_f32(10.24, 2.0) - 10.0).abs() < 1e-5);
        assert!((snap_px_f32(10.26, 2.0) - 10.5).abs() < 1e-5);

        let dark_sel = ColorRgba::from_rgb(0x264F78);
        let kw_dark = ColorRgba::from_rgb(0x569CD6);
        let adj_dark = ensure_wcag_contrast(kw_dark, dark_sel, 4.55);
        assert!(adj_dark.contrast_ratio(dark_sel) >= 4.5);

        let light_sel = ColorRgba::from_rgb(0xADD6FF);
        let const_light = ColorRgba::from_rgb(0x0070C1);
        let adj_light = ensure_wcag_contrast(const_light, light_sel, 4.55);
        assert!(adj_light.contrast_ratio(light_sel) >= 4.5);

        let dark_list_sel = ColorRgba::from_rgb(0x04395E);
        let dark_blue_override = ColorRgba::from_rgb(0x0078D4);
        let adj_list = ensure_wcag_contrast(dark_blue_override, dark_list_sel, 4.55);
        assert!(adj_list.contrast_ratio(dark_list_sel) >= 4.5);
    }
}
