//! Consolidated GPUI 0.2.2 actions and platform keybinding registration for Aexus Code.
//!
//! All macOS keybindings account for GPUI 0.2.2's shift-folding behavior on non-letter keys
//! (`gpui-0.2.2/src/platform/mac/events.rs`), where holding `Shift` with `=`, `-`, `[`, `]`, `` ` ``
//! yields `shift = false` and the shifted character (`+`, `_`, `{`, `}`, `~`).

use gpui::{App, KeyBinding, actions};

#[derive(Clone, Debug, PartialEq, gpui::Action)]
#[action(namespace = aexus_workbench, no_json)]
pub struct CloseEditorTab(pub aexus_contract::DocumentId);

actions!(
    aexus_workbench,
    [
        // App / Zoom / Mode / Theme / Panels / Terminal
        QuitApp,
        ZoomIn,
        ZoomOut,
        ZoomReset,
        ToggleMode,
        ToggleTheme,
        ToggleActivityBar,
        ToggleLeftPanel,
        ToggleBottomPanel,
        ToggleProblemsPanel,
        ToggleOutputPanel,
        ToggleRightPanel,
        ToggleAndFocusTerminal,
        NewTerminal,
        ClearTerminal,
        NewAiSession,
        NextPendingAiSession,
        // Projects & Native Coding Agent Sessions (ADE / IDE)
        AddProject,
        AddRemoteProject,
        OpenNewNativeAgentTab,
        FocusActiveSessions,
        RenameSelectedSession,
        HideSelectedSession,
        RestoreHiddenSessions,
        DeleteSelectedSession,
        // Navigation / Sidebar / Cloud
        OpenOmniJump,
        OpenQuickFile,
        OpenCommandPalette,
        GoToSymbol,
        OpenMultiDiff,
        NextDiffHunk,
        PrevDiffHunk,
        AddDiffReviewNote,
        SendDiffReviewBasket,
        ManageDiffReviewBasket,
        OpenCloudHosts,
        FocusExplorer,
        FocusSearch,
        FocusSourceControl,
        GoToLine,
        NavigateBack,
        NavigateForward,
        FocusCurrentProject,
        ProjectGoHome,
        ProjectGoForward,
        // Tabs / Files
        NewUntitledFile,
        OpenFileOrFolder,
        SaveActiveFile,
        SaveAs,
        SaveAllMultibuffer,
        ReloadFileFromDisk,
        CopyActiveFilePath,
        RevealActiveFileInFinder,
        CloseActiveTab,
        CloseOtherTabs,
        CloseSavedTabs,
        CloseAllTabs,
        PinActiveTab,
        ReopenClosedTab,
        NextTab,
        PrevTab,
        MruNextTab,
        MruPrevTab,
        SelectTab1,
        SelectTab2,
        SelectTab3,
        SelectTab4,
        SelectTab5,
        SelectTab6,
        SelectTab7,
        SelectTab8,
        SelectTab9,
        // Editor Actions
        EditorUndo,
        EditorRedo,
        EditorCut,
        EditorCopy,
        EditorPaste,
        EditorSelectAll,
        EditorFind,
        EditorFindReplace,
        ToggleLineComment,
        ToggleWordWrap,
        CycleIndentation,
        TrimTrailingWhitespace,
        SortLinesAscending,
        TransformToUppercase,
        TransformToLowercase,
        SelectLine,
        SelectNextOccurrence,
        MoveLineUp,
        MoveLineDown,
        DuplicateLineUp,
        DuplicateLineDown,
        DeleteLine,
        InsertLineBelow,
        InsertLineAbove,
    ]
);

/// Registers all global and context-scoped Aexus Code keybindings on the GPUI `App`.
///
/// Must be called **before** `cx.set_menus(...)` so macOS native menu items automatically
/// inherit their key equivalents from the keymap.
pub fn register_keybindings(cx: &mut App) {
    #[cfg(target_os = "macos")]
    {
        cx.bind_keys([
            KeyBinding::new("alt-cmd-k", ClearTerminal, Some("Terminal")),
            KeyBinding::new("cmd-k", ClearTerminal, Some("Terminal")),
            // App
            KeyBinding::new("cmd-q", QuitApp, None),
            // Zoom (macOS shift-folding safe)
            KeyBinding::new("cmd-=", ZoomIn, None),
            KeyBinding::new("cmd-+", ZoomIn, None),
            KeyBinding::new("cmd-shift-=", ZoomIn, None),
            KeyBinding::new("cmd--", ZoomOut, None),
            KeyBinding::new("cmd-_", ZoomOut, None),
            KeyBinding::new("cmd-shift--", ZoomOut, None),
            KeyBinding::new("cmd-0", ZoomReset, None),
            // Tabs / Files / Projects
            KeyBinding::new("cmd-w", CloseActiveTab, None),
            KeyBinding::new("cmd-k cmd-w", CloseAllTabs, Some("!Terminal")),
            KeyBinding::new("shift-cmd-t", ReopenClosedTab, None),
            KeyBinding::new("cmd-{", PrevTab, None),
            KeyBinding::new("shift-cmd-[", PrevTab, None),
            KeyBinding::new("alt-cmd-left", PrevTab, None),
            KeyBinding::new("ctrl-shift-tab", MruPrevTab, None),
            KeyBinding::new("cmd-}", NextTab, None),
            KeyBinding::new("shift-cmd-]", NextTab, None),
            KeyBinding::new("alt-cmd-right", NextTab, None),
            KeyBinding::new("ctrl-tab", MruNextTab, None),
            KeyBinding::new("cmd-1", SelectTab1, None),
            KeyBinding::new("cmd-2", SelectTab2, None),
            KeyBinding::new("cmd-3", SelectTab3, None),
            KeyBinding::new("cmd-4", SelectTab4, None),
            KeyBinding::new("cmd-5", SelectTab5, None),
            KeyBinding::new("cmd-6", SelectTab6, None),
            KeyBinding::new("cmd-7", SelectTab7, None),
            KeyBinding::new("cmd-8", SelectTab8, None),
            KeyBinding::new("cmd-9", SelectTab9, None),
            KeyBinding::new("cmd-n", NewUntitledFile, None),
            KeyBinding::new("cmd-o", OpenFileOrFolder, None),
            KeyBinding::new("shift-cmd-a", AddProject, None),
            KeyBinding::new("alt-shift-cmd-a", AddRemoteProject, None),
            KeyBinding::new("shift-cmd-n", OpenNewNativeAgentTab, None),
            KeyBinding::new("alt-cmd-e", FocusActiveSessions, None),
            KeyBinding::new("cmd-s", SaveActiveFile, None),
            KeyBinding::new("shift-cmd-s", SaveAs, None),
            KeyBinding::new("alt-cmd-s", SaveAllMultibuffer, None),
            KeyBinding::new("alt-z", ToggleWordWrap, Some("!Terminal")),
            // Panels / Modes / Navigation
            KeyBinding::new("cmd-b", ToggleLeftPanel, None),
            KeyBinding::new("cmd-j", ToggleBottomPanel, None),
            KeyBinding::new("shift-cmd-m", ToggleProblemsPanel, None),
            KeyBinding::new("shift-cmd-u", ToggleOutputPanel, None),
            KeyBinding::new("ctrl-`", ToggleAndFocusTerminal, None),
            KeyBinding::new("ctrl-~", NewTerminal, None),
            KeyBinding::new("ctrl-shift-`", NewTerminal, None),
            KeyBinding::new("alt-cmd-b", ToggleRightPanel, None),
            KeyBinding::new("alt-cmd-n", NewAiSession, None),
            KeyBinding::new("alt-cmd-u", NextPendingAiSession, None),
            KeyBinding::new("alt-cmd-a", ToggleMode, None),
            KeyBinding::new("alt-cmd-t", ToggleTheme, None),
            KeyBinding::new("alt-cmd-h", OpenCloudHosts, None),
            KeyBinding::new("cmd-p", OpenQuickFile, None),
            KeyBinding::new("alt-cmd-j", OpenOmniJump, None),
            KeyBinding::new("cmd-k cmd-p", OpenOmniJump, Some("!Terminal")),
            KeyBinding::new("shift-cmd-p", OpenCommandPalette, None),
            KeyBinding::new("shift-cmd-o", GoToSymbol, Some("!Terminal")),
            KeyBinding::new("f1", OpenCommandPalette, None),
            KeyBinding::new("shift-alt-cmd-d", OpenMultiDiff, None),
            KeyBinding::new("alt-j", NextDiffHunk, Some("!Terminal")),
            KeyBinding::new("alt-k", PrevDiffHunk, Some("!Terminal")),
            KeyBinding::new("shift-alt-cmd-c", AddDiffReviewNote, None),
            KeyBinding::new("shift-alt-cmd-enter", SendDiffReviewBasket, None),
            KeyBinding::new("shift-alt-cmd-b", ManageDiffReviewBasket, None),
            KeyBinding::new("shift-cmd-e", FocusExplorer, None),
            KeyBinding::new("shift-cmd-f", FocusSearch, None),
            KeyBinding::new("ctrl-shift-g", FocusSourceControl, None),
            KeyBinding::new("ctrl-g", GoToLine, Some("!Terminal")),
            KeyBinding::new("ctrl--", NavigateBack, Some("!Terminal")),
            KeyBinding::new("ctrl-_", NavigateForward, Some("!Terminal")),
            KeyBinding::new("ctrl-shift--", NavigateForward, Some("!Terminal")),
            // Scoped ADE Session Lifecycle
            KeyBinding::new("f2", RenameSelectedSession, Some("AdeSidebar")),
            KeyBinding::new("cmd-backspace", DeleteSelectedSession, Some("AdeSidebar")),
            KeyBinding::new("alt-cmd-h", HideSelectedSession, Some("AdeSessionRow")),
            // Scoped Editor
            KeyBinding::new("cmd-z", EditorUndo, Some("Editor")),
            KeyBinding::new("shift-cmd-z", EditorRedo, Some("Editor")),
            KeyBinding::new("cmd-x", EditorCut, Some("Editor")),
            KeyBinding::new("cmd-c", EditorCopy, Some("Editor")),
            KeyBinding::new("cmd-v", EditorPaste, Some("Editor")),
            KeyBinding::new("cmd-a", EditorSelectAll, Some("Editor")),
            KeyBinding::new("cmd-f", EditorFind, Some("Editor")),
            KeyBinding::new("alt-cmd-f", EditorFindReplace, Some("Editor")),
            KeyBinding::new("cmd-/", ToggleLineComment, Some("Editor")),
            KeyBinding::new("cmd-d", SelectNextOccurrence, Some("Editor")),
            KeyBinding::new("cmd-l", SelectLine, Some("Editor")),
            KeyBinding::new("alt-up", MoveLineUp, Some("Editor")),
            KeyBinding::new("alt-down", MoveLineDown, Some("Editor")),
            KeyBinding::new("alt-shift-up", DuplicateLineUp, Some("Editor")),
            KeyBinding::new("alt-shift-down", DuplicateLineDown, Some("Editor")),
            KeyBinding::new("shift-cmd-k", DeleteLine, Some("Editor")),
            KeyBinding::new("cmd-enter", InsertLineBelow, Some("Editor")),
            KeyBinding::new("shift-cmd-enter", InsertLineAbove, Some("Editor")),
        ]);
    }

    #[cfg(not(target_os = "macos"))]
    {
        cx.bind_keys([
            KeyBinding::new("alt-ctrl-k", ClearTerminal, Some("Terminal")),
            KeyBinding::new("ctrl-k", ClearTerminal, Some("Terminal")),
            // App
            KeyBinding::new("ctrl-q", QuitApp, None),
            // Zoom
            KeyBinding::new("ctrl-=", ZoomIn, None),
            KeyBinding::new("ctrl-+", ZoomIn, None),
            KeyBinding::new("ctrl-shift-=", ZoomIn, None),
            KeyBinding::new("ctrl--", ZoomOut, None),
            KeyBinding::new("ctrl-_", ZoomOut, None),
            KeyBinding::new("ctrl-shift--", ZoomOut, None),
            KeyBinding::new("ctrl-0", ZoomReset, None),
            // Tabs / Files / Projects
            KeyBinding::new("ctrl-w", CloseActiveTab, Some("!Terminal")),
            KeyBinding::new("ctrl-k ctrl-w", CloseAllTabs, Some("!Terminal")),
            KeyBinding::new("shift-ctrl-t", ReopenClosedTab, None),
            KeyBinding::new("ctrl-pageup", PrevTab, None),
            KeyBinding::new("ctrl-shift-tab", MruPrevTab, None),
            KeyBinding::new("ctrl-pagedown", NextTab, None),
            KeyBinding::new("ctrl-tab", MruNextTab, None),
            KeyBinding::new("alt-1", SelectTab1, None),
            KeyBinding::new("alt-2", SelectTab2, None),
            KeyBinding::new("alt-3", SelectTab3, None),
            KeyBinding::new("alt-4", SelectTab4, None),
            KeyBinding::new("alt-5", SelectTab5, None),
            KeyBinding::new("alt-6", SelectTab6, None),
            KeyBinding::new("alt-7", SelectTab7, None),
            KeyBinding::new("alt-8", SelectTab8, None),
            KeyBinding::new("alt-9", SelectTab9, None),
            KeyBinding::new("ctrl-n", NewUntitledFile, Some("!Terminal")),
            KeyBinding::new("ctrl-o", OpenFileOrFolder, None),
            KeyBinding::new("shift-ctrl-a", AddProject, Some("!Terminal")),
            KeyBinding::new("alt-shift-ctrl-a", AddRemoteProject, None),
            KeyBinding::new("shift-ctrl-n", OpenNewNativeAgentTab, None),
            KeyBinding::new("alt-ctrl-e", FocusActiveSessions, None),
            KeyBinding::new("ctrl-s", SaveActiveFile, Some("!Terminal")),
            KeyBinding::new("shift-ctrl-s", SaveAs, None),
            KeyBinding::new("alt-ctrl-s", SaveAllMultibuffer, None),
            KeyBinding::new("alt-z", ToggleWordWrap, Some("!Terminal")),
            // Panels / Modes / Navigation
            KeyBinding::new("ctrl-b", ToggleLeftPanel, Some("!Terminal")),
            KeyBinding::new("ctrl-j", ToggleBottomPanel, None),
            KeyBinding::new("shift-ctrl-m", ToggleProblemsPanel, None),
            KeyBinding::new("shift-ctrl-u", ToggleOutputPanel, None),
            KeyBinding::new("ctrl-`", ToggleAndFocusTerminal, None),
            KeyBinding::new("ctrl-~", NewTerminal, None),
            KeyBinding::new("ctrl-shift-`", NewTerminal, None),
            KeyBinding::new("alt-ctrl-b", ToggleRightPanel, None),
            KeyBinding::new("alt-ctrl-n", NewAiSession, None),
            KeyBinding::new("alt-ctrl-u", NextPendingAiSession, None),
            KeyBinding::new("alt-ctrl-a", ToggleMode, None),
            KeyBinding::new("alt-ctrl-t", ToggleTheme, None),
            KeyBinding::new("alt-ctrl-h", OpenCloudHosts, None),
            KeyBinding::new("ctrl-p", OpenQuickFile, Some("!Terminal")),
            KeyBinding::new("alt-ctrl-j", OpenOmniJump, None),
            KeyBinding::new("ctrl-k ctrl-p", OpenOmniJump, Some("!Terminal")),
            KeyBinding::new("shift-ctrl-p", OpenCommandPalette, None),
            KeyBinding::new("shift-ctrl-o", GoToSymbol, Some("!Terminal")),
            KeyBinding::new("f1", OpenCommandPalette, None),
            KeyBinding::new("shift-alt-ctrl-d", OpenMultiDiff, None),
            KeyBinding::new("alt-j", NextDiffHunk, Some("!Terminal")),
            KeyBinding::new("alt-k", PrevDiffHunk, Some("!Terminal")),
            KeyBinding::new("shift-alt-ctrl-c", AddDiffReviewNote, None),
            KeyBinding::new("shift-alt-ctrl-enter", SendDiffReviewBasket, None),
            KeyBinding::new("shift-alt-ctrl-b", ManageDiffReviewBasket, None),
            KeyBinding::new("shift-ctrl-e", FocusExplorer, None),
            KeyBinding::new("shift-ctrl-f", FocusSearch, None),
            KeyBinding::new("ctrl-shift-g", FocusSourceControl, None),
            KeyBinding::new("ctrl-g", GoToLine, Some("!Terminal")),
            KeyBinding::new("alt-left", NavigateBack, None),
            KeyBinding::new("alt-right", NavigateForward, None),
            // Scoped ADE Session Lifecycle
            KeyBinding::new("f2", RenameSelectedSession, Some("AdeSidebar")),
            KeyBinding::new("delete", DeleteSelectedSession, Some("AdeSidebar")),
            // Scoped Editor
            KeyBinding::new("ctrl-z", EditorUndo, Some("Editor")),
            KeyBinding::new("ctrl-y", EditorRedo, Some("Editor")),
            KeyBinding::new("shift-ctrl-z", EditorRedo, Some("Editor")),
            KeyBinding::new("ctrl-x", EditorCut, Some("Editor")),
            KeyBinding::new("ctrl-c", EditorCopy, Some("Editor")),
            KeyBinding::new("ctrl-v", EditorPaste, Some("Editor")),
            KeyBinding::new("ctrl-a", EditorSelectAll, Some("Editor")),
            KeyBinding::new("ctrl-f", EditorFind, Some("!Terminal")),
            KeyBinding::new("ctrl-h", EditorFindReplace, Some("Editor")),
            KeyBinding::new("ctrl-/", ToggleLineComment, Some("Editor")),
            KeyBinding::new("ctrl-d", SelectNextOccurrence, Some("Editor")),
            KeyBinding::new("ctrl-l", SelectLine, Some("Editor")),
            KeyBinding::new("alt-up", MoveLineUp, Some("Editor")),
            KeyBinding::new("alt-down", MoveLineDown, Some("Editor")),
            KeyBinding::new("alt-shift-up", DuplicateLineUp, Some("Editor")),
            KeyBinding::new("alt-shift-down", DuplicateLineDown, Some("Editor")),
            KeyBinding::new("shift-ctrl-k", DeleteLine, Some("Editor")),
            KeyBinding::new("ctrl-enter", InsertLineBelow, Some("Editor")),
            KeyBinding::new("shift-ctrl-enter", InsertLineAbove, Some("Editor")),
        ]);
    }
}

#[cfg(test)]
mod tests {
    use gpui::{KeyContext, Keymap, Keystroke};

    use super::*;

    #[test]
    fn terminal_context_routes_clear_and_blocks_readline_conflicts() {
        let mut keymap = Keymap::default();
        keymap.add_bindings([
            KeyBinding::new("alt-cmd-k", ClearTerminal, Some("Terminal")),
            KeyBinding::new("cmd-k", ClearTerminal, Some("Terminal")),
            KeyBinding::new("cmd-k cmd-w", CloseAllTabs, Some("!Terminal")),
            KeyBinding::new("cmd-k cmd-p", OpenOmniJump, Some("!Terminal")),
            KeyBinding::new("ctrl-g", GoToLine, Some("!Terminal")),
            KeyBinding::new("ctrl--", NavigateBack, Some("!Terminal")),
            KeyBinding::new("ctrl-_", NavigateForward, Some("!Terminal")),
            KeyBinding::new("alt-j", NextDiffHunk, Some("!Terminal")),
            KeyBinding::new("alt-k", PrevDiffHunk, Some("!Terminal")),
            KeyBinding::new("ctrl-p", OpenQuickFile, Some("!Terminal")),
            KeyBinding::new("ctrl-n", NewUntitledFile, Some("!Terminal")),
            KeyBinding::new("ctrl-b", ToggleLeftPanel, Some("!Terminal")),
            KeyBinding::new("ctrl-f", EditorFind, Some("!Terminal")),
            KeyBinding::new("ctrl-w", CloseActiveTab, Some("!Terminal")),
            KeyBinding::new("ctrl-s", SaveActiveFile, Some("!Terminal")),
        ]);

        let wb_ctx = [KeyContext::parse("Workbench").unwrap()];
        let term_ctx = [
            KeyContext::parse("Workbench").unwrap(),
            KeyContext::parse("Terminal").unwrap(),
        ];

        for raw in [
            "ctrl-g", "ctrl--", "ctrl-_", "alt-j", "alt-k", "ctrl-p", "ctrl-n", "ctrl-b", "ctrl-f",
            "ctrl-w", "ctrl-s",
        ] {
            let ks = [Keystroke::parse(raw).unwrap()];
            let (wb_matches, _) = keymap.bindings_for_input(&ks, &wb_ctx);
            assert!(!wb_matches.is_empty(), "{raw} should match outside Terminal");
            let (term_matches, _) = keymap.bindings_for_input(&ks, &term_ctx);
            assert!(
                term_matches.is_empty(),
                "{raw} must NOT match when Terminal has focus"
            );
        }

        let cmd_k = [Keystroke::parse("cmd-k").unwrap()];
        let (first_matches, pending) = keymap.bindings_for_input(&cmd_k, &term_ctx);
        assert!(!pending, "cmd-k clears immediately when the terminal has focus");
        assert!(first_matches[0].action().partial_eq(&ClearTerminal));

        let chord_w = [
            Keystroke::parse("cmd-k").unwrap(),
            Keystroke::parse("cmd-w").unwrap(),
        ];
        let (w_matches, w_pending) = keymap.bindings_for_input(&chord_w, &wb_ctx);
        assert!(!w_pending);
        assert!(w_matches[0].action().partial_eq(&CloseAllTabs));
        assert!(keymap.bindings_for_input(&chord_w, &term_ctx).0.is_empty());

        let chord_p = [
            Keystroke::parse("cmd-k").unwrap(),
            Keystroke::parse("cmd-p").unwrap(),
        ];
        let (p_matches, p_pending) = keymap.bindings_for_input(&chord_p, &wb_ctx);
        assert!(!p_pending);
        assert!(p_matches[0].action().partial_eq(&OpenOmniJump));
        assert!(keymap.bindings_for_input(&chord_p, &term_ctx).0.is_empty());

        let alt_cmd_k = [Keystroke::parse("alt-cmd-k").unwrap()];
        let (alt_matches, alt_pending) = keymap.bindings_for_input(&alt_cmd_k, &term_ctx);
        assert!(!alt_pending);
        assert!(alt_matches[0].action().partial_eq(&ClearTerminal));
    }

    #[test]
    fn mru_tab_save_as_and_word_wrap_bindings_match_vscode() {
        let mut keymap = Keymap::default();
        keymap.add_bindings([
            KeyBinding::new("ctrl-tab", MruNextTab, None),
            KeyBinding::new("ctrl-shift-tab", MruPrevTab, None),
            KeyBinding::new("cmd-}", NextTab, None),
            KeyBinding::new("cmd-{", PrevTab, None),
            KeyBinding::new("shift-cmd-s", SaveAs, None),
            KeyBinding::new("alt-z", ToggleWordWrap, Some("!Terminal")),
        ]);

        let wb_ctx = [KeyContext::parse("Workbench").unwrap()];
        let term_ctx = [
            KeyContext::parse("Workbench").unwrap(),
            KeyContext::parse("Terminal").unwrap(),
        ];

        let (mru_next, _) =
            keymap.bindings_for_input(&[Keystroke::parse("ctrl-tab").unwrap()], &wb_ctx);
        assert!(mru_next[0].action().partial_eq(&MruNextTab));

        let (mru_prev, _) =
            keymap.bindings_for_input(&[Keystroke::parse("ctrl-shift-tab").unwrap()], &wb_ctx);
        assert!(mru_prev[0].action().partial_eq(&MruPrevTab));

        let (lin_next, _) =
            keymap.bindings_for_input(&[Keystroke::parse("cmd-}").unwrap()], &wb_ctx);
        assert!(lin_next[0].action().partial_eq(&NextTab));

        let (lin_prev, _) =
            keymap.bindings_for_input(&[Keystroke::parse("cmd-{").unwrap()], &wb_ctx);
        assert!(lin_prev[0].action().partial_eq(&PrevTab));

        let (save_as, _) =
            keymap.bindings_for_input(&[Keystroke::parse("shift-cmd-s").unwrap()], &wb_ctx);
        assert!(save_as[0].action().partial_eq(&SaveAs));

        let (wrap_wb, _) =
            keymap.bindings_for_input(&[Keystroke::parse("alt-z").unwrap()], &wb_ctx);
        assert!(wrap_wb[0].action().partial_eq(&ToggleWordWrap));

        let (wrap_term, _) =
            keymap.bindings_for_input(&[Keystroke::parse("alt-z").unwrap()], &term_ctx);
        assert!(wrap_term.is_empty());
    }

    #[test]
    fn new_project_and_ade_session_actions_bind_cleanly() {
        let mut keymap = Keymap::default();
        keymap.add_bindings([
            KeyBinding::new("shift-cmd-a", AddProject, None),
            KeyBinding::new("alt-shift-cmd-a", AddRemoteProject, None),
            KeyBinding::new("shift-cmd-n", OpenNewNativeAgentTab, None),
            KeyBinding::new("alt-cmd-e", FocusActiveSessions, None),
            KeyBinding::new("f2", RenameSelectedSession, Some("AdeSidebar")),
            KeyBinding::new("cmd-backspace", DeleteSelectedSession, Some("AdeSidebar")),
        ]);

        let wb_ctx = [KeyContext::parse("Workbench").unwrap()];
        let ade_ctx = [
            KeyContext::parse("Workbench").unwrap(),
            KeyContext::parse("AdeSidebar").unwrap(),
        ];

        let (add_m, _) =
            keymap.bindings_for_input(&[Keystroke::parse("shift-cmd-a").unwrap()], &wb_ctx);
        assert!(add_m[0].action().partial_eq(&AddProject));

        let (new_agent, _) =
            keymap.bindings_for_input(&[Keystroke::parse("shift-cmd-n").unwrap()], &wb_ctx);
        assert!(new_agent[0].action().partial_eq(&OpenNewNativeAgentTab));

        let (ren_wb, _) = keymap.bindings_for_input(&[Keystroke::parse("f2").unwrap()], &wb_ctx);
        assert!(ren_wb.is_empty());

        let (ren_ade, _) = keymap.bindings_for_input(&[Keystroke::parse("f2").unwrap()], &ade_ctx);
        assert!(ren_ade[0].action().partial_eq(&RenameSelectedSession));

        // Ensure all unkeybound command-palette actions construct cleanly.
        let _ = (HideSelectedSession, RestoreHiddenSessions, ToggleActivityBar);
    }
}
