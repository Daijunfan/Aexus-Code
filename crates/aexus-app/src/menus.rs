//! Native macOS & cross-platform application menus inheriting GPUI keybinding equivalents.

use aexus_ui::{
    AddProject, AddRemoteProject, ClearTerminal, CloseActiveTab, CloseAllTabs, DeleteLine,
    DuplicateLineDown, DuplicateLineUp, EditorCopy, EditorCut, EditorFind, EditorFindReplace,
    EditorPaste, EditorRedo, EditorSelectAll, EditorUndo, FocusActiveSessions, FocusExplorer,
    FocusSearch, FocusSourceControl, GoToLine, GoToSymbol, InsertLineAbove, InsertLineBelow,
    MoveLineDown, MoveLineUp, NavigateBack, NavigateForward, NewAiSession, NewTerminal,
    NewUntitledFile, NextDiffHunk, NextPendingAiSession, NextTab, OpenCloudHosts,
    OpenCommandPalette, OpenFileOrFolder, OpenMultiDiff, OpenNewNativeAgentTab, OpenQuickFile,
    PrevDiffHunk, PrevTab, QuitApp, ReopenClosedTab, RestoreHiddenSessions, SaveActiveFile,
    SaveAllMultibuffer, SaveAs, SelectLine, SelectNextOccurrence, ToggleActivityBar,
    ToggleAndFocusTerminal, ToggleBottomPanel, ToggleLeftPanel, ToggleLineComment, ToggleMode,
    ToggleOutputPanel, ToggleProblemsPanel, ToggleRightPanel, ToggleTheme, ToggleWordWrap, ZoomIn,
    ZoomOut, ZoomReset,
};
use gpui::{Menu, MenuItem, OsAction};

#[cfg(target_os = "macos")]
use gpui::SystemMenuType;

/// Builds the complete native application menu bar.
///
/// Must be registered AFTER `aexus_ui::register_keybindings(cx)` so macOS menu items
/// automatically inherit their keyboard shortcut equivalents from the active keymap.
pub fn build_app_menus() -> Vec<Menu> {
    vec![
        Menu {
            name: "Aexus Code".into(),
            items: vec![
                MenuItem::action("Command Palette...", OpenCommandPalette),
                MenuItem::action("Toggle Light/Dark Theme", ToggleTheme),
                MenuItem::action("Toggle IDE / ADE Mode", ToggleMode),
                MenuItem::separator(),
                #[cfg(target_os = "macos")]
                MenuItem::os_submenu("Services", SystemMenuType::Services),
                #[cfg(target_os = "macos")]
                MenuItem::separator(),
                MenuItem::action("Quit Aexus Code", QuitApp),
            ],
        },
        Menu {
            name: "File".into(),
            items: vec![
                MenuItem::action("New Untitled File", NewUntitledFile),
                MenuItem::action("New Agent Session", OpenNewNativeAgentTab),
                MenuItem::separator(),
                MenuItem::action("Open File or Folder...", OpenFileOrFolder),
                MenuItem::action("Add Project...", AddProject),
                MenuItem::action("Add Remote SSH Project...", AddRemoteProject),
                MenuItem::separator(),
                MenuItem::action("Save", SaveActiveFile),
                MenuItem::action("Save As...", SaveAs),
                MenuItem::action("Save All", SaveAllMultibuffer),
                MenuItem::separator(),
                MenuItem::action("Reopen Closed Editor", ReopenClosedTab),
                MenuItem::action("Close Editor", CloseActiveTab),
                MenuItem::action("Close All Editors", CloseAllTabs),
            ],
        },
        Menu {
            name: "Edit".into(),
            items: vec![
                MenuItem::os_action("Undo", EditorUndo, OsAction::Undo),
                MenuItem::os_action("Redo", EditorRedo, OsAction::Redo),
                MenuItem::separator(),
                MenuItem::os_action("Cut", EditorCut, OsAction::Cut),
                MenuItem::os_action("Copy", EditorCopy, OsAction::Copy),
                MenuItem::os_action("Paste", EditorPaste, OsAction::Paste),
                MenuItem::separator(),
                MenuItem::action("Find", EditorFind),
                MenuItem::action("Replace", EditorFindReplace),
                MenuItem::action("Find in Files", FocusSearch),
                MenuItem::separator(),
                MenuItem::action("Toggle Line Comment", ToggleLineComment),
            ],
        },
        Menu {
            name: "Selection".into(),
            items: vec![
                MenuItem::os_action("Select All", EditorSelectAll, OsAction::SelectAll),
                MenuItem::action("Expand Line Selection", SelectLine),
                MenuItem::action("Add Next Occurrence", SelectNextOccurrence),
                MenuItem::separator(),
                MenuItem::action("Copy Line Up", DuplicateLineUp),
                MenuItem::action("Copy Line Down", DuplicateLineDown),
                MenuItem::action("Move Line Up", MoveLineUp),
                MenuItem::action("Move Line Down", MoveLineDown),
                MenuItem::action("Delete Line", DeleteLine),
                MenuItem::action("Insert Line Above", InsertLineAbove),
                MenuItem::action("Insert Line Below", InsertLineBelow),
            ],
        },
        Menu {
            name: "View".into(),
            items: vec![
                MenuItem::action("Command Palette...", OpenCommandPalette),
                MenuItem::action("Toggle IDE / ADE Mode", ToggleMode),
                MenuItem::separator(),
                MenuItem::action("Explorer", FocusExplorer),
                MenuItem::action("Search", FocusSearch),
                MenuItem::action("Source Control", FocusSourceControl),
                MenuItem::action("Active Sessions", FocusActiveSessions),
                MenuItem::action("Problems", ToggleProblemsPanel),
                MenuItem::action("Output", ToggleOutputPanel),
                MenuItem::action("Changes Multi-Diff", OpenMultiDiff),
                MenuItem::action("Cloud Hosts Studio", OpenCloudHosts),
                MenuItem::separator(),
                MenuItem::action("Word Wrap", ToggleWordWrap),
                MenuItem::action("Toggle Activity Bar", ToggleActivityBar),
                MenuItem::action("Toggle Primary Side Bar", ToggleLeftPanel),
                MenuItem::action("Toggle Panel", ToggleBottomPanel),
                MenuItem::action("Toggle Secondary Side Bar", ToggleRightPanel),
                MenuItem::separator(),
                MenuItem::action("Zoom In", ZoomIn),
                MenuItem::action("Zoom Out", ZoomOut),
                MenuItem::action("Reset Zoom", ZoomReset),
            ],
        },
        Menu {
            name: "Go".into(),
            items: vec![
                MenuItem::action("Back", NavigateBack),
                MenuItem::action("Forward", NavigateForward),
                MenuItem::separator(),
                MenuItem::action("Go to File...", OpenQuickFile),
                MenuItem::action("Go to Symbol in Editor...", GoToSymbol),
                MenuItem::action("Go to Line/Column...", GoToLine),
                MenuItem::separator(),
                MenuItem::action("Next Change", NextDiffHunk),
                MenuItem::action("Previous Change", PrevDiffHunk),
                MenuItem::separator(),
                MenuItem::action("Next Editor", NextTab),
                MenuItem::action("Previous Editor", PrevTab),
            ],
        },
        Menu {
            name: "Terminal".into(),
            items: vec![
                MenuItem::action("New Terminal", NewTerminal),
                MenuItem::action("Toggle Terminal", ToggleAndFocusTerminal),
                MenuItem::action("Clear Terminal", ClearTerminal),
                MenuItem::separator(),
                MenuItem::action("New Agent Session", OpenNewNativeAgentTab),
                MenuItem::action("New AI Session", NewAiSession),
                MenuItem::action("Next Active AI Session", NextPendingAiSession),
                MenuItem::action("Restore Hidden Sessions...", RestoreHiddenSessions),
            ],
        },
    ]
}
