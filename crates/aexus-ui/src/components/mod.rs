//! Shared commercial-grade native VS Code UI primitives for `aexus-ui`.
//!
//! Consolidates all previously duplicated UI building blocks across `aexus-ui`:
//! - [`platform_open`]: off-thread non-blocking URL, Finder/Explorer, and external app launchers.
//! - [`tree_row`]: crisp `22px`/`26px`/`24px` VS Code tree rows, `22px` collapsible section
//!   headers, circular live status dots, and unified toolbar icon buttons (zero `opacity(0.0)`
//!   click-traps, zero `999px` pill soup).
//! - [`context_menu`]: declarative auto-sized, viewport-clamped VS Code context menu (`ClampedMenuBox`).
//! - [`modal`]: native VS Code confirmation dialog primitive (including ADE permanent-delete preset).
//! - [`text_input`]: reusable `NativeTextInput` GPUI entity with full CJK IME & Esc rollback.
//! - [`terminal_canvas`]: shared 120Hz GPU VT100/TrueColor `TerminalCanvasView` & painter used by
//!   both Bottom Shell Terminals and Main-Area Native Coding Agent PTY Tabs.

pub mod context_menu;
pub mod modal;
pub mod platform_open;
pub mod scrollbar;
pub mod terminal_canvas;
pub mod text_input;
pub mod tree_row;

pub use context_menu::{
    ClampedMenuBox, ContextMenuItem, ContextMenuNav, ContextMenuSpec, MenuClickHandler,
    menu_action, menu_action_disabled, menu_danger, menu_header, menu_separator,
    render_context_menu, step_enabled_menu_index,
};
pub use modal::{
    ConfirmModalSpec, ModalButton, ModalButtonKind, ModalCheckbox, ModalClickHandler, ModalNav,
    ModalTone, render_confirm_modal,
};
pub use platform_open::{
    is_safe_external_url, open_in_external_app, open_url, reveal_in_file_manager,
};
pub use scrollbar::{
    SCROLLBAR_WIDTH_PX, compute_scrollbar_thumb_metrics, render_scrollbar_for_list,
    render_scrollbar_for_scroll_handle, render_scrollbar_for_uniform_list,
    render_vertical_scrollbar, scrollbar_thumb_color,
};
pub use terminal_canvas::{
    CellSelection, DetectedFileLink, DetectedUrlLink, KeyPassThroughMode, TerminalCanvasConfig,
    TerminalCanvasEvent, TerminalCanvasView, TerminalPaintCaches, TerminalPaintParams,
    compute_scrollback_thumb, encode_focus_event, encode_shift_enter, encode_terminal_key,
    encode_terminal_mouse_event, find_matches_in_lines, format_paste_payload,
    macos_line_edit_bytes, measure_mono_cell_width, mouse_modifier_bits, paint_terminal_snapshot,
    parse_file_link_at_col, parse_url_link_at_col, step_find_match, word_span_in_cells,
};
pub use text_input::{
    NativeTextInput, TextInputEvent, TextInputOptions, TextInputState, exact_byte_for_x,
};
pub use tree_row::{
    SectionHeaderProps, TreeRowDensity, TreeRowProps, TreeRowTwistie, icon_button,
    render_section_header, render_tree_row, status_dot,
};
