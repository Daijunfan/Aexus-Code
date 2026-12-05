//! Clean modular workbench state hub (`state/`): zero global `OnceLock` side-tables,
//! unified drag-reorderable center tabs, Native Agent PTY lifecycle, and live bounds inspection.

mod ade_curated_ops;
mod agent_pty_ops;
pub mod context;
mod file_ops;
mod layout_ops;
pub mod navigation;
pub mod occlusion;
mod session_ops;
pub mod signals;
mod tabs;
mod ui_ops;
pub mod webview_bridge;
mod workspace_focus;
mod workspace_ops;

#[cfg(test)]
mod ade_curated_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod webview_tests;

pub use context::{
    ACTIVITY_BAR_VISIBLE_PREF_KEY, ADE_CURATED_SESSIONS_PREF_KEY, FOCUSED_WORKSPACE_PREF_KEY,
    SESSION_ORDER_PREF_KEY, WORKSPACE_ORDER_PREF_KEY, WorkbenchContext, WorkbenchContextInit,
    WorkbenchUiState,
};
pub use navigation::{
    CenterTabEntry, CenterTabOrder, ClosedTabEntry, ClosedTabStack, MAX_CLOSED_TABS,
    MAX_NAV_HISTORY, NavLocation, NavigationHistory,
};
pub use occlusion::{
    OcclusionChangeCallback, OverlayOcclusionGlobal, OverlayOcclusionTracker, OverlaySlot,
};
pub use signals::{
    BottomPanelTab, CursorSignal, CursorStatus, DraggedWorkspaceFile, EditorHoverInfo, FocusTarget,
    IdeActivityView, LeftAdeView, LeftIdeView, OutputLogEntry, ProblemItem, ProblemSeverity,
    StatusNotice, StatusNoticeAction, StatusNoticeSeverity, UiBoundsRegistry, UiRefreshEvent,
    WindowSizeSinkFn, WorkbenchOverlay,
};
pub use webview_bridge::{
    RemoteWebviewHost, WebviewHostBridge, WebviewTabStatus, WebviewViewportPayload,
};
pub use workspace_focus::detect_git_branch;
