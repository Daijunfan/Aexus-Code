//! Unified Command Palette catalog and platform-aware shortcut keycaps.
//!
//! Consolidates the built-in `aexus-cmd://` definitions previously split across
//! `aexus-fs/src/omni_jump.rs` and `aexus-ui/src/omni_jump.rs` into a single
//! UI-framework-agnostic source of truth alongside [`crate::keybindings`].

use serde::Serialize;

use crate::geometry::DesktopPlatform;

/// Static descriptor for a built-in Command Palette (`>`) command.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize)]
pub struct CommandPaletteEntry {
    pub uri: &'static str,
    pub title: &'static str,
    pub subtitle: &'static str,
    pub category: &'static str,
    pub macos_keycaps: &'static [&'static str],
    pub non_macos_keycaps: &'static [&'static str],
}

impl CommandPaletteEntry {
    /// Returns the shortcut keycap slices for macOS (`is_macos = true`) or Windows/Linux.
    #[inline]
    pub const fn keycaps(&self, is_macos: bool) -> &'static [&'static str] {
        if is_macos {
            self.macos_keycaps
        } else {
            self.non_macos_keycaps
        }
    }

    /// Returns a platform-appropriate title (e.g. Finder on macOS vs File Explorer elsewhere).
    #[inline]
    pub fn platform_title(&self, platform: DesktopPlatform) -> &'static str {
        if self.uri == "aexus-cmd://file.reveal-in-finder" {
            match platform {
                DesktopPlatform::MacOs => "File: Reveal Active File in Finder",
                DesktopPlatform::Windows | DesktopPlatform::Linux => {
                    "File: Reveal Active File in File Explorer"
                }
            }
        } else {
            self.title
        }
    }
}

/// Complete built-in Command Palette catalog (ordered by functional domain).
pub const COMMAND_PALETTE_ENTRIES: &[CommandPaletteEntry] = &[
    // --- Workbench & Appearance ---
    CommandPaletteEntry {
        uri: "aexus-cmd://app.toggle-mode",
        title: "Toggle IDE / ADE Mode",
        subtitle: "Workbench · Switch between IDE and ADE workbench layouts",
        category: "Workbench",
        macos_keycaps: &["⌥", "⌘", "A"],
        non_macos_keycaps: &["Alt", "Ctrl", "A"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://app.toggle-theme",
        title: "Toggle Theme",
        subtitle: "Appearance · Switch between Dark Modern and Light Modern themes",
        category: "Appearance",
        macos_keycaps: &["⌥", "⌘", "T"],
        non_macos_keycaps: &["Alt", "Ctrl", "T"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://view.toggle-activity-bar",
        title: "View: Toggle Activity Bar",
        subtitle: "View · Show or hide the 48px vertical left Activity Bar",
        category: "View",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://panel.toggle-left",
        title: "Toggle Left Sidebar",
        subtitle: "View · Show or hide Primary Side Bar",
        category: "View",
        macos_keycaps: &["⌘", "B"],
        non_macos_keycaps: &["Ctrl", "B"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://panel.toggle-bottom",
        title: "Toggle Bottom Panel",
        subtitle: "View · Show or hide Bottom Terminal Panel",
        category: "View",
        macos_keycaps: &["⌘", "J"],
        non_macos_keycaps: &["Ctrl", "J"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://panel.toggle-right",
        title: "Toggle Right Panel",
        subtitle: "View · Show or hide Secondary Side Bar",
        category: "View",
        macos_keycaps: &["⌥", "⌘", "B"],
        non_macos_keycaps: &["Alt", "Ctrl", "B"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://view.toggle-problems",
        title: "View: Toggle Problems",
        subtitle: "View · Show or hide the bottom Problems panel",
        category: "View",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://view.toggle-output",
        title: "View: Toggle Output",
        subtitle: "View · Show or hide the bottom Output log panel",
        category: "View",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    // --- Projects & Workspaces ---
    CommandPaletteEntry {
        uri: "aexus-cmd://project.add",
        title: "Add Project",
        subtitle: "Projects · Add a local folder or workspace to IDE and ADE",
        category: "Projects",
        macos_keycaps: &["⇧", "⌘", "A"],
        non_macos_keycaps: &["Ctrl", "Shift", "A"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://project.add-remote",
        title: "Add Remote SSH Project...",
        subtitle: "Projects · Connect and add a remote SSH project folder",
        category: "Projects",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://project.focus",
        title: "Focus Project",
        subtitle: "Projects · Focus only the current workspace folder in Explorer and ADE",
        category: "Projects",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://project.home",
        title: "Projects: Home (Show All Folders)",
        subtitle: "Projects · Exit single-project Focus mode and show all workspace folders",
        category: "Projects",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://project.forward",
        title: "Projects: Forward to Project",
        subtitle: "Projects · Return to the previously focused workspace folder",
        category: "Projects",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    // --- ADE & Coding Agent Sessions ---
    CommandPaletteEntry {
        uri: "aexus-cmd://session.new",
        title: "New Agent Session",
        subtitle: "AI Session · Start a new native coding agent PTY session tab",
        category: "AI Session",
        macos_keycaps: &["⌥", "⌘", "N"],
        non_macos_keycaps: &["Alt", "Ctrl", "N"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://session.focus",
        title: "Focus AI Session Panel",
        subtitle: "AI Session · Open and focus the Secondary Side Bar session panel",
        category: "AI Session",
        macos_keycaps: &["⌥", "⌘", "B"],
        non_macos_keycaps: &["Alt", "Ctrl", "B"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://session.next-pending",
        title: "Jump to Next Pending Session",
        subtitle: "AI Session · Cycle to the next pending or active AI session",
        category: "AI Session",
        macos_keycaps: &["⌥", "⌘", "U"],
        non_macos_keycaps: &["Alt", "Ctrl", "U"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://ade.restore-hidden-sessions",
        title: "ADE: Restore Hidden Sessions",
        subtitle: "ADE · Browse and restore soft-removed sessions back into their projects",
        category: "ADE",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://ade.focus-active-sessions",
        title: "ADE: Focus Active Sessions",
        subtitle: "ADE · Focus the Active Sessions deck in the right sidebar",
        category: "ADE",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://session.rename",
        title: "Session: Rename Active Session...",
        subtitle: "AI Session · Set a custom title for the active coding agent session",
        category: "AI Session",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://session.hide",
        title: "Session: Hide from Project",
        subtitle: "AI Session · Soft-remove the active session from its project (restorable)",
        category: "AI Session",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://session.interrupt",
        title: "Session: Interrupt Active Agent (Ctrl+C)",
        subtitle: "AI Session · Send soft interrupt to the active native agent PTY",
        category: "AI Session",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://session.restart",
        title: "Session: Restart / Resume Native Agent",
        subtitle: "AI Session · Restart and resume the active native coding agent PTY",
        category: "AI Session",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    // --- Terminal ---
    CommandPaletteEntry {
        uri: "aexus-cmd://terminal.toggle-focus",
        title: "Toggle & Focus Integrated Terminal",
        subtitle: "Terminal · Show or focus the integrated terminal",
        category: "Terminal",
        macos_keycaps: &["⌃", "`"],
        non_macos_keycaps: &["Ctrl", "`"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://terminal.new",
        title: "New Terminal",
        subtitle: "Terminal · Open a new terminal in the active workspace or host",
        category: "Terminal",
        macos_keycaps: &["⌃", "⇧", "`"],
        non_macos_keycaps: &["Ctrl", "Shift", "`"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://terminal.clear",
        title: "Clear Terminal",
        subtitle: "Terminal · Clear scrollback of the active terminal",
        category: "Terminal",
        macos_keycaps: &["⌘", "K"],
        non_macos_keycaps: &["Ctrl", "K"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://terminal.split-right",
        title: "Split Terminal Right",
        subtitle: "Terminal · Split terminal grid horizontally (1×2)",
        category: "Terminal",
        macos_keycaps: &["⌘", "\\"],
        non_macos_keycaps: &["Ctrl", "\\"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://terminal.split-down",
        title: "Split Terminal Down",
        subtitle: "Terminal · Split terminal grid vertically (2×2)",
        category: "Terminal",
        macos_keycaps: &["⌥", "⌘", "\\"],
        non_macos_keycaps: &["Alt", "Ctrl", "\\"],
    },
    // --- Cloud & Review ---
    CommandPaletteEntry {
        uri: "aexus-cmd://hosts.open",
        title: "Open Cloud Hosts",
        subtitle: "Cloud · Manage and connect to remote SSH hosts",
        category: "Cloud",
        macos_keycaps: &["⌥", "⌘", "H"],
        non_macos_keycaps: &["Alt", "Ctrl", "H"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://review.multi-diff",
        title: "Open Project Multi-Diff",
        subtitle: "Review · Open Editable ±8-Line Multibuffer & Live Git Diff",
        category: "Review",
        macos_keycaps: &["⇧", "⌥", "⌘", "D"],
        non_macos_keycaps: &["Shift", "Alt", "Ctrl", "D"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://review.add-note",
        title: "Add Diff Review Note",
        subtitle: "Review · Add an inline code review comment on the active hunk",
        category: "Review",
        macos_keycaps: &["⇧", "⌥", "⌘", "C"],
        non_macos_keycaps: &["Shift", "Alt", "Ctrl", "C"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://review.send-basket",
        title: "Send Diff Review Basket to AI",
        subtitle: "Review · Dispatch collected review notes to the active AI session",
        category: "Review",
        macos_keycaps: &["⇧", "⌥", "⌘", "↵"],
        non_macos_keycaps: &["Shift", "Alt", "Ctrl", "Enter"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://review.manage-basket",
        title: "Manage Diff Review Basket",
        subtitle: "Review · Open or toggle the Diff Review Basket drawer",
        category: "Review",
        macos_keycaps: &["⇧", "⌥", "⌘", "B"],
        non_macos_keycaps: &["Shift", "Alt", "Ctrl", "B"],
    },
    // --- File Operations ---
    CommandPaletteEntry {
        uri: "aexus-cmd://file.save",
        title: "Save File",
        subtitle: "File · Save active editor buffer to disk",
        category: "File",
        macos_keycaps: &["⌘", "S"],
        non_macos_keycaps: &["Ctrl", "S"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://file.save-as",
        title: "File: Save As...",
        subtitle: "File · Save active editor to a new file path",
        category: "File",
        macos_keycaps: &["⇧", "⌘", "S"],
        non_macos_keycaps: &["Ctrl", "Shift", "S"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://file.save-all",
        title: "Save All Modified Files",
        subtitle: "File · Save all dirty editor and multibuffer slices",
        category: "File",
        macos_keycaps: &["⌥", "⌘", "S"],
        non_macos_keycaps: &["Alt", "Ctrl", "S"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://file.new-untitled",
        title: "New Untitled File",
        subtitle: "File · Create a new writable untitled buffer",
        category: "File",
        macos_keycaps: &["⌘", "N"],
        non_macos_keycaps: &["Ctrl", "N"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://file.open",
        title: "Open File or Folder...",
        subtitle: "File · Open a local file or workspace folder",
        category: "File",
        macos_keycaps: &["⌘", "O"],
        non_macos_keycaps: &["Ctrl", "O"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://file.reload",
        title: "File: Reload File from Disk",
        subtitle: "File · Revert active editor buffer to on-disk contents",
        category: "File",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://file.copy-path",
        title: "File: Copy Path of Active File",
        subtitle: "File · Copy full path of active file to clipboard",
        category: "File",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://file.reveal-in-finder",
        title: "File: Reveal Active File in Finder",
        subtitle: "File · Reveal active file in system file manager",
        category: "File",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    // --- Tabs & Navigation ---
    CommandPaletteEntry {
        uri: "aexus-cmd://tab.close",
        title: "Close Active Tab",
        subtitle: "View · Close the currently active center tab",
        category: "View",
        macos_keycaps: &["⌘", "W"],
        non_macos_keycaps: &["Ctrl", "W"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://tab.close-all",
        title: "Close All Editors",
        subtitle: "View · Close all open editor and special tabs",
        category: "View",
        macos_keycaps: &["⌘K", "⌘W"],
        non_macos_keycaps: &["Ctrl+K", "Ctrl+W"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://tab.close-others",
        title: "View: Close Other Editors",
        subtitle: "View · Close all editor tabs except the active tab",
        category: "View",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://tab.close-saved",
        title: "View: Close Saved Editors",
        subtitle: "View · Close all unmodified editor tabs",
        category: "View",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://tab.pin",
        title: "View: Pin Editor",
        subtitle: "View · Pin or unpin the active editor tab",
        category: "View",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://tab.reopen",
        title: "Reopen Closed Tab",
        subtitle: "View · Reopen the most recently closed file tab",
        category: "View",
        macos_keycaps: &["⇧", "⌘", "T"],
        non_macos_keycaps: &["Shift", "Ctrl", "T"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://tab.next",
        title: "Next Editor",
        subtitle: "View · Switch to the next open center tab",
        category: "View",
        macos_keycaps: &["⌥", "⌘", "→"],
        non_macos_keycaps: &["Ctrl", "PageDown"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://tab.prev",
        title: "Previous Editor",
        subtitle: "View · Switch to the previous open center tab",
        category: "View",
        macos_keycaps: &["⌥", "⌘", "←"],
        non_macos_keycaps: &["Ctrl", "PageUp"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://nav.back",
        title: "Go Back",
        subtitle: "Navigation · Navigate back in editor history",
        category: "Navigation",
        macos_keycaps: &["⌃", "-"],
        non_macos_keycaps: &["Alt", "←"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://nav.forward",
        title: "Go Forward",
        subtitle: "Navigation · Navigate forward in editor history",
        category: "Navigation",
        macos_keycaps: &["⌃", "⇧", "-"],
        non_macos_keycaps: &["Alt", "→"],
    },
    // --- Editor Operations ---
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.goto-line",
        title: "Go to Line...",
        subtitle: "Navigation · Jump to a specific line number (:line)",
        category: "Navigation",
        macos_keycaps: &["⌃", "G"],
        non_macos_keycaps: &["Ctrl", "G"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.goto-symbol",
        title: "Go to Symbol in Editor...",
        subtitle: "Navigation · Jump to a function, struct, class, or heading in active file",
        category: "Navigation",
        macos_keycaps: &["⇧", "⌘", "O"],
        non_macos_keycaps: &["Ctrl", "Shift", "O"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.find",
        title: "Find in File",
        subtitle: "Editor · Open the in-editor find bar",
        category: "Editor",
        macos_keycaps: &["⌘", "F"],
        non_macos_keycaps: &["Ctrl", "F"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.replace",
        title: "Find and Replace",
        subtitle: "Editor · Open the in-editor find and replace bar",
        category: "Editor",
        macos_keycaps: &["⌥", "⌘", "F"],
        non_macos_keycaps: &["Ctrl", "H"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.comment",
        title: "Toggle Line Comment",
        subtitle: "Editor · Comment or uncomment selected lines",
        category: "Editor",
        macos_keycaps: &["⌘", "/"],
        non_macos_keycaps: &["Ctrl", "/"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.delete-line",
        title: "Delete Line",
        subtitle: "Editor · Delete the current line(s)",
        category: "Editor",
        macos_keycaps: &["⇧", "⌘", "K"],
        non_macos_keycaps: &["Shift", "Ctrl", "K"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.next-occurrence",
        title: "Add Selection to Next Find Match",
        subtitle: "Editor · Multi-cursor select next occurrence of current word",
        category: "Editor",
        macos_keycaps: &["⌘", "D"],
        non_macos_keycaps: &["Ctrl", "D"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.toggle-word-wrap",
        title: "View: Toggle Word Wrap",
        subtitle: "Editor · Toggle soft line wrapping in active editor",
        category: "Editor",
        macos_keycaps: &["⌥", "Z"],
        non_macos_keycaps: &["Alt", "Z"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.cycle-indentation",
        title: "Change Indentation (Spaces / Tabs)",
        subtitle: "Editor · Cycle Spaces: 4 / Spaces: 2 / Tab Size: 4",
        category: "Editor",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.trim-trailing-whitespace",
        title: "Trim Trailing Whitespace",
        subtitle: "Editor · Remove trailing spaces and tabs from lines",
        category: "Editor",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.sort-lines-asc",
        title: "Sort Lines Ascending",
        subtitle: "Editor · Sort selected lines or entire file A to Z",
        category: "Editor",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.transform-uppercase",
        title: "Transform to Uppercase",
        subtitle: "Editor · Convert selected text to UPPERCASE",
        category: "Editor",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.transform-lowercase",
        title: "Transform to Lowercase",
        subtitle: "Editor · Convert selected text to lowercase",
        category: "Editor",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://editor.toggle-eol",
        title: "Change End of Line Sequence",
        subtitle: "Editor · Toggle active buffer line endings between LF and CRLF",
        category: "Editor",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    // --- Sidebars, Search, Git & Zoom ---
    CommandPaletteEntry {
        uri: "aexus-cmd://sidebar.explorer",
        title: "Focus Explorer",
        subtitle: "View · Reveal and focus the Explorer file tree",
        category: "View",
        macos_keycaps: &["⇧", "⌘", "E"],
        non_macos_keycaps: &["Shift", "Ctrl", "E"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://workspace.search",
        title: "Search in Workspace",
        subtitle: "Search · Run fast ripgrep search across the active workspace",
        category: "Search",
        macos_keycaps: &["⇧", "⌘", "F"],
        non_macos_keycaps: &["Shift", "Ctrl", "F"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://sidebar.scm",
        title: "Focus Source Control",
        subtitle: "Git · Reveal Source Control changes & staging view",
        category: "Git",
        macos_keycaps: &["⌃", "⇧", "G"],
        non_macos_keycaps: &["Ctrl", "Shift", "G"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://worktree.create",
        title: "Create Git Worktree",
        subtitle: "Git · Create an isolated Git worktree branch",
        category: "Git",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://app.zoom-in",
        title: "Zoom In",
        subtitle: "View · Increase global workbench UI zoom (+10%)",
        category: "View",
        macos_keycaps: &["⌘", "+"],
        non_macos_keycaps: &["Ctrl", "+"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://app.zoom-out",
        title: "Zoom Out",
        subtitle: "View · Decrease global workbench UI zoom (-10%)",
        category: "View",
        macos_keycaps: &["⌘", "-"],
        non_macos_keycaps: &["Ctrl", "-"],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://app.zoom-reset",
        title: "Reset Zoom",
        subtitle: "View · Reset global workbench UI zoom to 100%",
        category: "View",
        macos_keycaps: &["⌘", "0"],
        non_macos_keycaps: &["Ctrl", "0"],
    },
    // --- Layout Presets & Quit ---
    CommandPaletteEntry {
        uri: "aexus-cmd://layout.preset1",
        title: "Apply Layout Preset 1",
        subtitle: "Layout · IDE Focus layout",
        category: "Layout",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://layout.preset2",
        title: "Apply Layout Preset 2",
        subtitle: "Layout · ADE Multi-Agent layout",
        category: "Layout",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://layout.preset3",
        title: "Apply Layout Preset 3",
        subtitle: "Layout · Terminal Grid layout",
        category: "Layout",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://layout.preset4",
        title: "Apply Layout Preset 4",
        subtitle: "Layout · Code Review & Multi-Diff layout",
        category: "Layout",
        macos_keycaps: &[],
        non_macos_keycaps: &[],
    },
    CommandPaletteEntry {
        uri: "aexus-cmd://app.quit",
        title: "Quit Aexus Code",
        subtitle: "Application · Save layout state and quit Aexus Code",
        category: "Application",
        macos_keycaps: &["⌘", "Q"],
        non_macos_keycaps: &["Ctrl", "Q"],
    },
];

/// Returns all built-in Command Palette entries.
#[inline]
pub const fn builtin_command_entries() -> &'static [CommandPaletteEntry] {
    COMMAND_PALETTE_ENTRIES
}

/// Looks up a built-in command entry by its `aexus-cmd://...` URI.
pub fn lookup_command(uri: &str) -> Option<&'static CommandPaletteEntry> {
    COMMAND_PALETTE_ENTRIES.iter().find(|entry| entry.uri == uri)
}

/// Returns the human-readable shortcut keycap slices (e.g. `&["⌥", "⌘", "A"]` on macOS
/// or `&["Alt", "Ctrl", "A"]` on Windows/Linux) for a built-in `aexus-cmd://` URI.
pub fn command_shortcut_keycaps(target_uri: &str, is_macos: bool) -> &'static [&'static str] {
    lookup_command(target_uri)
        .map(|entry| entry.keycaps(is_macos))
        .unwrap_or(&[])
}

/// Convenience helper returning shortcut keycaps for a specific [`DesktopPlatform`].
#[inline]
pub fn command_shortcut_keycaps_for_platform(
    target_uri: &str,
    platform: DesktopPlatform,
) -> &'static [&'static str] {
    command_shortcut_keycaps(target_uri, matches!(platform, DesktopPlatform::MacOs))
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn command_catalog_has_unique_uris_and_expected_keycaps() {
        let entries = builtin_command_entries();
        assert!(entries.len() >= 70);

        let mut seen = HashSet::new();
        for entry in entries {
            assert!(
                entry.uri.starts_with("aexus-cmd://"),
                "unexpected URI prefix: {}",
                entry.uri
            );
            assert!(
                seen.insert(entry.uri),
                "duplicate command URI: {}",
                entry.uri
            );
            assert!(!entry.title.is_empty());
            assert!(!entry.category.is_empty());
        }

        // Core legacy & new commands all present
        assert!(lookup_command("aexus-cmd://project.add").is_some());
        assert!(lookup_command("aexus-cmd://ade.restore-hidden-sessions").is_some());
        assert!(lookup_command("aexus-cmd://view.toggle-activity-bar").is_some());
        assert!(lookup_command("aexus-cmd://editor.goto-symbol").is_some());
        assert!(lookup_command("aexus-cmd://file.save-as").is_some());

        // Platform keycaps
        assert_eq!(
            command_shortcut_keycaps("aexus-cmd://app.toggle-mode", true),
            &["⌥", "⌘", "A"]
        );
        assert_eq!(
            command_shortcut_keycaps("aexus-cmd://app.toggle-mode", false),
            &["Alt", "Ctrl", "A"]
        );
        assert_eq!(
            command_shortcut_keycaps("aexus-cmd://file.save-as", true),
            &["⇧", "⌘", "S"]
        );
        assert_eq!(
            command_shortcut_keycaps("aexus-cmd://editor.toggle-word-wrap", false),
            &["Alt", "Z"]
        );
        assert!(command_shortcut_keycaps("aexus-cmd://unknown", true).is_empty());

        // Platform title localization for reveal command
        let reveal = lookup_command("aexus-cmd://file.reveal-in-finder").unwrap();
        assert_eq!(
            reveal.platform_title(DesktopPlatform::MacOs),
            "File: Reveal Active File in Finder"
        );
        assert_eq!(
            reveal.platform_title(DesktopPlatform::Windows),
            "File: Reveal Active File in File Explorer"
        );
    }
}
