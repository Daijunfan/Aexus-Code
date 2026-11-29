//! Platform-aware keybinding descriptor catalog (`cmd` on macOS, `ctrl` on Windows/Linux).

use serde::{Deserialize, Serialize};

use crate::geometry::DesktopPlatform;

/// Modifier flags for a keystroke.
///
/// `primary` maps to `cmd` (`⌘`) on macOS and `ctrl` (`Ctrl`) on Windows/Linux.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct KeyModifiers {
    pub primary: bool,
    pub alt: bool,
    pub shift: bool,
    pub ctrl_literal: bool,
}

impl KeyModifiers {
    pub const PRIMARY: Self = Self {
        primary: true,
        alt: false,
        shift: false,
        ctrl_literal: false,
    };
    pub const ALT_PRIMARY: Self = Self {
        primary: true,
        alt: true,
        shift: false,
        ctrl_literal: false,
    };
    pub const SHIFT_PRIMARY: Self = Self {
        primary: true,
        alt: false,
        shift: true,
        ctrl_literal: false,
    };
    pub const SHIFT_ALT_PRIMARY: Self = Self {
        primary: true,
        alt: true,
        shift: true,
        ctrl_literal: false,
    };
    pub const SHIFT_CTRL: Self = Self {
        primary: false,
        alt: false,
        shift: true,
        ctrl_literal: true,
    };
}

/// Platform-neutral keystroke descriptor.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct KeyStroke {
    pub modifiers: KeyModifiers,
    /// Canonical GPUI key name (e.g. `"a"`, `"b"`, `"j"`, `"p"`, `"s"`, `"enter"`, `"\\"`, `` "`" ``).
    pub key: &'static str,
}

impl KeyStroke {
    pub const fn new(modifiers: KeyModifiers, key: &'static str) -> Self {
        Self { modifiers, key }
    }

    /// Formats the keystroke in GPUI's `KeyBinding` syntax (e.g. `"alt-cmd-a"` on macOS,
    /// `"alt-ctrl-a"` on Windows/Linux).
    pub fn format_gpui(&self, platform: DesktopPlatform) -> String {
        let mut parts: Vec<&str> = Vec::with_capacity(4);
        if self.modifiers.ctrl_literal {
            parts.push("ctrl");
        }
        if self.modifiers.shift {
            parts.push("shift");
        }
        if self.modifiers.alt {
            parts.push("alt");
        }
        if self.modifiers.primary {
            match platform {
                DesktopPlatform::MacOs => parts.push("cmd"),
                DesktopPlatform::Windows | DesktopPlatform::Linux => {
                    if !self.modifiers.ctrl_literal {
                        parts.push("ctrl");
                    }
                }
            }
        }
        parts.push(self.key);
        parts.join("-")
    }

    /// Formats the keystroke for human-readable UI badges (`⌥⌘A` on macOS, `Alt+Ctrl+A` on Windows/Linux).
    pub fn format_display(&self, platform: DesktopPlatform) -> String {
        match platform {
            DesktopPlatform::MacOs => {
                let mut out = String::new();
                if self.modifiers.ctrl_literal {
                    out.push('⌃');
                }
                if self.modifiers.shift {
                    out.push('⇧');
                }
                if self.modifiers.alt {
                    out.push('⌥');
                }
                if self.modifiers.primary {
                    out.push('⌘');
                }
                out.push_str(&display_key_macos(self.key));
                out
            }
            DesktopPlatform::Windows | DesktopPlatform::Linux => {
                let mut parts: Vec<String> = Vec::with_capacity(4);
                if self.modifiers.ctrl_literal || self.modifiers.primary {
                    parts.push("Ctrl".to_string());
                }
                if self.modifiers.shift {
                    parts.push("Shift".to_string());
                }
                if self.modifiers.alt {
                    parts.push("Alt".to_string());
                }
                parts.push(display_key_non_macos(self.key));
                parts.join("+")
            }
        }
    }
}

fn display_key_macos(key: &str) -> String {
    match key {
        "enter" => "↵".to_string(),
        "escape" => "⎋".to_string(),
        "backspace" => "⌫".to_string(),
        "tab" => "⇥".to_string(),
        "space" => "Space".to_string(),
        other if other.len() == 1 => other.to_ascii_uppercase(),
        other => other.to_string(),
    }
}

fn display_key_non_macos(key: &str) -> String {
    match key {
        "enter" => "Enter".to_string(),
        "escape" => "Esc".to_string(),
        "backspace" => "Backspace".to_string(),
        "tab" => "Tab".to_string(),
        "space" => "Space".to_string(),
        other if other.len() == 1 => other.to_ascii_uppercase(),
        other => other.to_string(),
    }
}

/// Core workbench command identifiers bound in the default keymap.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommandId {
    ToggleWorkbenchMode,
    OmniJump,
    QuickOpen,
    CommandPalette,
    ToggleLeftSidebar,
    ToggleBottomPanel,
    ToggleRightPanel,
    SaveFile,
    SaveAllMultibuffer,
    AddDiffReviewNote,
    SendDiffReviewBasket,
    OpenProjectMultiDiff,
    ToggleTheme,
    OpenCloudHosts,
    NewTerminal,
    SplitTerminalRight,
    SplitTerminalDown,
    OpenTerminalGridPresets,
    NewAiSession,
    FocusAiSession,
    NextPendingAiSession,
}

/// Descriptor for a single command's keybinding(s) and UI metadata.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct KeybindingDescriptor {
    pub command: CommandId,
    pub command_id: &'static str,
    pub label: &'static str,
    pub category: &'static str,
    pub primary: KeyStroke,
    pub secondary: Option<KeyStroke>,
}

impl KeybindingDescriptor {
    /// Returns the primary GPUI binding string for `platform`.
    pub fn primary_gpui(&self, platform: DesktopPlatform) -> String {
        self.primary.format_gpui(platform)
    }

    /// Returns the primary human-readable shortcut badge for `platform`.
    pub fn primary_display(&self, platform: DesktopPlatform) -> String {
        self.primary.format_display(platform)
    }
}

/// Complete default keybinding catalog for Aexus Code.
pub const DEFAULT_KEYBINDINGS: &[KeybindingDescriptor] = &[
    KeybindingDescriptor {
        command: CommandId::ToggleWorkbenchMode,
        command_id: "aexus.workbenchMode.toggle",
        label: "Switch IDE <-> ADE Mode",
        category: "Workbench",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "a"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::OmniJump,
        command_id: "aexus.omniJump",
        label: "Omni-Jump",
        category: "Navigation",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "j"),
        secondary: Some(KeyStroke::new(KeyModifiers::PRIMARY, "p")),
    },
    KeybindingDescriptor {
        command: CommandId::QuickOpen,
        command_id: "workbench.action.quickOpen",
        label: "Quick Open File",
        category: "Navigation",
        primary: KeyStroke::new(KeyModifiers::PRIMARY, "p"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::CommandPalette,
        command_id: "workbench.action.showCommands",
        label: "Command Palette",
        category: "Navigation",
        primary: KeyStroke::new(KeyModifiers::SHIFT_PRIMARY, "p"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::ToggleLeftSidebar,
        command_id: "workbench.action.toggleSidebarVisibility",
        label: "Toggle Left Sidebar",
        category: "Layout",
        primary: KeyStroke::new(KeyModifiers::PRIMARY, "b"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::ToggleBottomPanel,
        command_id: "workbench.action.togglePanel",
        label: "Toggle Bottom Terminal Panel",
        category: "Layout",
        primary: KeyStroke::new(KeyModifiers::PRIMARY, "j"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::ToggleRightPanel,
        command_id: "workbench.action.toggleAuxiliaryBar",
        label: "Toggle Right AI Session Panel",
        category: "Layout",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "b"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::SaveFile,
        command_id: "workbench.action.files.save",
        label: "Save File",
        category: "Editor",
        primary: KeyStroke::new(KeyModifiers::PRIMARY, "s"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::SaveAllMultibuffer,
        command_id: "aexus.multibuffer.saveAll",
        label: "Save All Dirty Multibuffer Slices",
        category: "Multibuffer",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "s"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::AddDiffReviewNote,
        command_id: "aexus.ade.addDiffReviewNote",
        label: "Add Diff Review Note to Basket",
        category: "Review",
        primary: KeyStroke::new(KeyModifiers::SHIFT_ALT_PRIMARY, "c"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::SendDiffReviewBasket,
        command_id: "aexus.ade.sendDiffReviewBasket",
        label: "Send Diff Review Basket to AI Chat",
        category: "Review",
        primary: KeyStroke::new(KeyModifiers::SHIFT_ALT_PRIMARY, "enter"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::OpenProjectMultiDiff,
        command_id: "aexus.ade.openProjectMultiDiff",
        label: "Open Project Multi-Diff",
        category: "Review",
        primary: KeyStroke::new(KeyModifiers::SHIFT_ALT_PRIMARY, "d"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::ToggleTheme,
        command_id: "aexus.themeToggle.toggle",
        label: "Toggle Dark / Light Theme",
        category: "Appearance",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "t"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::OpenCloudHosts,
        command_id: "aexus.cloudHosts.open",
        label: "Open Cloud Host Studio",
        category: "Cloud",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "h"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::NewTerminal,
        command_id: "workbench.action.terminal.new",
        label: "New Terminal",
        category: "Terminal",
        primary: KeyStroke::new(KeyModifiers::SHIFT_CTRL, "`"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::SplitTerminalRight,
        command_id: "workbench.action.terminal.splitRight",
        label: "Split Terminal Right",
        category: "Terminal",
        primary: KeyStroke::new(KeyModifiers::PRIMARY, "\\"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::SplitTerminalDown,
        command_id: "workbench.action.terminal.splitDown",
        label: "Split Terminal Down (2D Grid)",
        category: "Terminal",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "\\"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::OpenTerminalGridPresets,
        command_id: "aexus.terminal.gridPresets",
        label: "Terminal 2D Grid Presets",
        category: "Terminal",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "g"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::NewAiSession,
        command_id: "aexus.ade.newSession",
        label: "New AI Session",
        category: "AI Session",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "n"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::FocusAiSession,
        command_id: "aexus.ade.focusChat",
        label: "Focus AI Session Composer",
        category: "AI Session",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "o"),
        secondary: None,
    },
    KeybindingDescriptor {
        command: CommandId::NextPendingAiSession,
        command_id: "aexus.nextPendingSession",
        label: "Next Pending AI Session",
        category: "AI Session",
        primary: KeyStroke::new(KeyModifiers::ALT_PRIMARY, "u"),
        secondary: None,
    },
];

/// Returns the complete default keybinding catalog.
#[inline]
pub const fn default_keybindings() -> &'static [KeybindingDescriptor] {
    DEFAULT_KEYBINDINGS
}

/// Looks up the keybinding descriptor for a specific [`CommandId`].
pub fn lookup_keybinding(command: CommandId) -> &'static KeybindingDescriptor {
    DEFAULT_KEYBINDINGS
        .iter()
        .find(|entry| entry.command == command)
        .expect("every CommandId variant has an entry in DEFAULT_KEYBINDINGS")
}
