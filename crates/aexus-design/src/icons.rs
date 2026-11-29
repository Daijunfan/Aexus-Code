//! Colored OS icon descriptors, 8 AI engine brand descriptors, and crisp UI glyph identifiers.

use serde::{Deserialize, Serialize};

use crate::tokens::{ColorRgba, ThemeAppearance};

/// Supported OS icon kinds for workspaces, terminals, and Cloud Host Studio cards.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OsIconKind {
    MacOs,
    Windows,
    Kali,
    Ubuntu,
    Debian,
    Linux,
}

/// Visual descriptor for a colored OS icon badge.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct OsIconDescriptor {
    pub kind: OsIconKind,
    pub label: &'static str,
    pub short_badge: &'static str,
    pub brand_color_dark: ColorRgba,
    pub brand_color_light: ColorRgba,
    pub badge_bg_dark: ColorRgba,
    pub badge_bg_light: ColorRgba,
    pub badge_border_dark: ColorRgba,
    pub badge_border_light: ColorRgba,
    /// Optional 3-stop gradient (used by Kali blue disc).
    pub gradient_stops: Option<[ColorRgba; 3]>,
    /// Named vector emblem identifier (e.g. `"apple"`, `"windows-grid"`, `"kali-dragon"`).
    pub emblem_id: &'static str,
    /// Compact fallback glyph for headless/CLI rendering.
    pub glyph: &'static str,
}

impl OsIconDescriptor {
    #[inline]
    pub const fn brand_color(&self, appearance: ThemeAppearance) -> ColorRgba {
        match appearance {
            ThemeAppearance::Dark => self.brand_color_dark,
            ThemeAppearance::Light => self.brand_color_light,
        }
    }

    #[inline]
    pub const fn badge_bg(&self, appearance: ThemeAppearance) -> ColorRgba {
        match appearance {
            ThemeAppearance::Dark => self.badge_bg_dark,
            ThemeAppearance::Light => self.badge_bg_light,
        }
    }

    #[inline]
    pub const fn badge_border(&self, appearance: ThemeAppearance) -> ColorRgba {
        match appearance {
            ThemeAppearance::Dark => self.badge_border_dark,
            ThemeAppearance::Light => self.badge_border_light,
        }
    }
}

pub const OS_ICON_MACOS: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::MacOs,
    label: "macOS",
    short_badge: "MAC",
    brand_color_dark: ColorRgba::from_rgb(0xF5F7FA),
    brand_color_light: ColorRgba::from_rgb(0x1D1D1F),
    badge_bg_dark: ColorRgba::from_rgba(245, 247, 250, 26),
    badge_bg_light: ColorRgba::from_rgba(29, 29, 31, 18),
    badge_border_dark: ColorRgba::from_rgba(245, 247, 250, 51),
    badge_border_light: ColorRgba::from_rgba(29, 29, 31, 36),
    gradient_stops: None,
    emblem_id: "os-apple",
    glyph: "",
};

pub const OS_ICON_WINDOWS: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Windows,
    label: "Windows",
    short_badge: "WIN",
    brand_color_dark: ColorRgba::from_rgb(0x0078D4),
    brand_color_light: ColorRgba::from_rgb(0x0078D4),
    badge_bg_dark: ColorRgba::from_rgba(0, 120, 212, 33),
    badge_bg_light: ColorRgba::from_rgba(0, 120, 212, 28),
    badge_border_dark: ColorRgba::from_rgba(0, 120, 212, 61),
    badge_border_light: ColorRgba::from_rgba(0, 120, 212, 61),
    gradient_stops: None,
    emblem_id: "os-windows-4pane",
    glyph: "⊞",
};

pub const OS_ICON_KALI: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Kali,
    label: "Kali Linux",
    short_badge: "KALI",
    brand_color_dark: ColorRgba::from_rgb(0x1D72F3),
    brand_color_light: ColorRgba::from_rgb(0x1D72F3),
    badge_bg_dark: ColorRgba::from_rgba(29, 114, 243, 36),
    badge_bg_light: ColorRgba::from_rgba(29, 114, 243, 28),
    badge_border_dark: ColorRgba::from_rgba(56, 189, 248, 61),
    badge_border_light: ColorRgba::from_rgba(29, 114, 243, 61),
    gradient_stops: Some([
        ColorRgba::from_rgb(0x38BDF8),
        ColorRgba::from_rgb(0x1D72F3),
        ColorRgba::from_rgb(0x1D4ED8),
    ]),
    emblem_id: "os-kali-dragon",
    glyph: "🐉",
};

pub const OS_ICON_UBUNTU: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Ubuntu,
    label: "Ubuntu",
    short_badge: "UBU",
    brand_color_dark: ColorRgba::from_rgb(0xE95420),
    brand_color_light: ColorRgba::from_rgb(0xE95420),
    badge_bg_dark: ColorRgba::from_rgba(233, 84, 32, 33),
    badge_bg_light: ColorRgba::from_rgba(233, 84, 32, 28),
    badge_border_dark: ColorRgba::from_rgba(233, 84, 32, 61),
    badge_border_light: ColorRgba::from_rgba(233, 84, 32, 61),
    gradient_stops: None,
    emblem_id: "os-ubuntu-circle",
    glyph: "●",
};

pub const OS_ICON_DEBIAN: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Debian,
    label: "Debian",
    short_badge: "DEB",
    brand_color_dark: ColorRgba::from_rgb(0xD70A53),
    brand_color_light: ColorRgba::from_rgb(0xD70A53),
    badge_bg_dark: ColorRgba::from_rgba(215, 10, 83, 33),
    badge_bg_light: ColorRgba::from_rgba(215, 10, 83, 28),
    badge_border_dark: ColorRgba::from_rgba(215, 10, 83, 61),
    badge_border_light: ColorRgba::from_rgba(215, 10, 83, 61),
    gradient_stops: None,
    emblem_id: "os-debian-swirl",
    glyph: "◎",
};

pub const OS_ICON_LINUX: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Linux,
    label: "Linux",
    short_badge: "LNX",
    brand_color_dark: ColorRgba::from_rgb(0x38BDF8),
    brand_color_light: ColorRgba::from_rgb(0x0369A1),
    badge_bg_dark: ColorRgba::from_rgba(56, 189, 248, 33),
    badge_bg_light: ColorRgba::from_rgba(3, 105, 161, 28),
    badge_border_dark: ColorRgba::from_rgba(56, 189, 248, 61),
    badge_border_light: ColorRgba::from_rgba(3, 105, 161, 61),
    gradient_stops: None,
    emblem_id: "os-linux-tux",
    glyph: "◈",
};

impl OsIconKind {
    /// Returns the static visual descriptor for this OS icon kind.
    #[inline]
    pub const fn descriptor(self) -> &'static OsIconDescriptor {
        match self {
            Self::MacOs => &OS_ICON_MACOS,
            Self::Windows => &OS_ICON_WINDOWS,
            Self::Kali => &OS_ICON_KALI,
            Self::Ubuntu => &OS_ICON_UBUNTU,
            Self::Debian => &OS_ICON_DEBIAN,
            Self::Linux => &OS_ICON_LINUX,
        }
    }

    /// Resolves an OS icon kind from OS name and optional distribution / banner hint.
    pub fn resolve(os: &str, distro_or_hint: Option<&str>) -> Self {
        let os_lower = os.trim().to_ascii_lowercase();
        let hint_lower = distro_or_hint
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();

        if os_lower == "windows"
            || os_lower.contains("win32")
            || os_lower.contains("win64")
            || hint_lower.contains("windows")
        {
            return Self::Windows;
        }
        if os_lower == "macos"
            || os_lower == "darwin"
            || os_lower == "osx"
            || hint_lower.contains("macos")
            || hint_lower.contains("darwin")
        {
            return Self::MacOs;
        }
        if os_lower.contains("kali") || hint_lower.contains("kali") {
            return Self::Kali;
        }
        if os_lower.contains("ubuntu") || hint_lower.contains("ubuntu") {
            return Self::Ubuntu;
        }
        if os_lower.contains("debian") || hint_lower.contains("debian") {
            return Self::Debian;
        }
        Self::Linux
    }
}

/// The 8 supported AI CLI engines in Aexus Code.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineBrand {
    Claude,
    Codex,
    Kilo,
    OpenCode,
    Dsh,
    Antigravity,
    Cline,
    Pi,
}

/// Visual brand descriptor for an AI engine pill / badge.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct EngineBrandDescriptor {
    pub brand: EngineBrand,
    pub id: &'static str,
    pub display_name: &'static str,
    pub short_badge: &'static str,
    pub brand_color_dark: ColorRgba,
    pub brand_color_light: ColorRgba,
    pub badge_bg_dark: ColorRgba,
    pub badge_bg_light: ColorRgba,
}

impl EngineBrandDescriptor {
    #[inline]
    pub const fn color(&self, appearance: ThemeAppearance) -> ColorRgba {
        match appearance {
            ThemeAppearance::Dark => self.brand_color_dark,
            ThemeAppearance::Light => self.brand_color_light,
        }
    }

    #[inline]
    pub const fn badge_bg(&self, appearance: ThemeAppearance) -> ColorRgba {
        match appearance {
            ThemeAppearance::Dark => self.badge_bg_dark,
            ThemeAppearance::Light => self.badge_bg_light,
        }
    }
}

pub const ENGINE_BRANDS: [EngineBrandDescriptor; 8] = [
    EngineBrandDescriptor {
        brand: EngineBrand::Claude,
        id: "claude",
        display_name: "Claude",
        short_badge: "CL",
        brand_color_dark: ColorRgba::from_rgb(0xD97757),
        brand_color_light: ColorRgba::from_rgb(0xB45309),
        badge_bg_dark: ColorRgba::from_rgba(217, 119, 87, 36),
        badge_bg_light: ColorRgba::from_rgba(180, 83, 9, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Codex,
        id: "codex",
        display_name: "Codex",
        short_badge: "CX",
        brand_color_dark: ColorRgba::from_rgb(0x10A37F),
        brand_color_light: ColorRgba::from_rgb(0x047857),
        badge_bg_dark: ColorRgba::from_rgba(16, 163, 127, 36),
        badge_bg_light: ColorRgba::from_rgba(4, 120, 87, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Kilo,
        id: "kilo",
        display_name: "Kilo",
        short_badge: "KL",
        brand_color_dark: ColorRgba::from_rgb(0xF59E0B),
        brand_color_light: ColorRgba::from_rgb(0xB45309),
        badge_bg_dark: ColorRgba::from_rgba(245, 158, 11, 36),
        badge_bg_light: ColorRgba::from_rgba(180, 83, 9, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::OpenCode,
        id: "opencode",
        display_name: "OpenCode",
        short_badge: "OC",
        brand_color_dark: ColorRgba::from_rgb(0x38BDF8),
        brand_color_light: ColorRgba::from_rgb(0x0369A1),
        badge_bg_dark: ColorRgba::from_rgba(56, 189, 248, 36),
        badge_bg_light: ColorRgba::from_rgba(3, 105, 161, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Dsh,
        id: "dsh",
        display_name: "DSH",
        short_badge: "DS",
        brand_color_dark: ColorRgba::from_rgb(0x4D6BFE),
        brand_color_light: ColorRgba::from_rgb(0x1D4ED8),
        badge_bg_dark: ColorRgba::from_rgba(77, 107, 254, 36),
        badge_bg_light: ColorRgba::from_rgba(29, 78, 216, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Antigravity,
        id: "antigravity",
        display_name: "Antigravity",
        short_badge: "AG",
        brand_color_dark: ColorRgba::from_rgb(0xA855F7),
        brand_color_light: ColorRgba::from_rgb(0x6D28D9),
        badge_bg_dark: ColorRgba::from_rgba(168, 85, 247, 36),
        badge_bg_light: ColorRgba::from_rgba(109, 40, 217, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Cline,
        id: "cline",
        display_name: "Cline",
        short_badge: "CN",
        brand_color_dark: ColorRgba::from_rgb(0x22D3EE),
        brand_color_light: ColorRgba::from_rgb(0x0E7490),
        badge_bg_dark: ColorRgba::from_rgba(34, 211, 238, 36),
        badge_bg_light: ColorRgba::from_rgba(14, 116, 144, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Pi,
        id: "pi",
        display_name: "Pi",
        short_badge: "PI",
        brand_color_dark: ColorRgba::from_rgb(0xEC4899),
        brand_color_light: ColorRgba::from_rgb(0xBE185D),
        badge_bg_dark: ColorRgba::from_rgba(236, 72, 153, 36),
        badge_bg_light: ColorRgba::from_rgba(190, 24, 93, 26),
    },
];

impl EngineBrand {
    /// All 8 engine brands in default display order.
    pub const ALL: [Self; 8] = [
        Self::Claude,
        Self::Codex,
        Self::Kilo,
        Self::OpenCode,
        Self::Dsh,
        Self::Antigravity,
        Self::Cline,
        Self::Pi,
    ];

    /// Looks up a brand by engine id (accepts `"claude"` or `"aexus-claude"`).
    pub fn from_id(raw: &str) -> Option<Self> {
        let trimmed = raw.trim().to_ascii_lowercase();
        let stripped = trimmed.strip_prefix("aexus-").unwrap_or(&trimmed);
        match stripped {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "kilo" => Some(Self::Kilo),
            "opencode" => Some(Self::OpenCode),
            "dsh" => Some(Self::Dsh),
            "antigravity" => Some(Self::Antigravity),
            "cline" => Some(Self::Cline),
            "pi" => Some(Self::Pi),
            _ => None,
        }
    }

    /// Returns the static descriptor for this engine brand.
    #[inline]
    pub const fn descriptor(self) -> &'static EngineBrandDescriptor {
        match self {
            Self::Claude => &ENGINE_BRANDS[0],
            Self::Codex => &ENGINE_BRANDS[1],
            Self::Kilo => &ENGINE_BRANDS[2],
            Self::OpenCode => &ENGINE_BRANDS[3],
            Self::Dsh => &ENGINE_BRANDS[4],
            Self::Antigravity => &ENGINE_BRANDS[5],
            Self::Cline => &ENGINE_BRANDS[6],
            Self::Pi => &ENGINE_BRANDS[7],
        }
    }
}

/// Crisp UI glyph identifiers used across titlebar, sidebars, editor, terminal, and AI panel.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UiGlyph {
    Folder,
    FolderOpen,
    File,
    FileCode,
    GitBranch,
    GitWorktree,
    Terminal,
    TerminalGrid,
    SplitHorizontal,
    SplitVertical,
    Cloud,
    CloudConnected,
    CloudOffline,
    Sun,
    Moon,
    Search,
    OmniJump,
    SidebarLeft,
    PanelBottom,
    SidebarRight,
    Sparkles,
    Send,
    Stop,
    Plus,
    Close,
    Refresh,
    Check,
    Warning,
    Error,
    Diff,
    ReviewBasket,
    Pin,
    Trash,
    Copy,
    Settings,
    ChevronRight,
    ChevronDown,
}

impl UiGlyph {
    /// Stable kebab-case identifier for SVG / icon-atlas lookup in `aexus-ui`.
    pub const fn id(self) -> &'static str {
        match self {
            Self::Folder => "folder",
            Self::FolderOpen => "folder-open",
            Self::File => "file",
            Self::FileCode => "file-code",
            Self::GitBranch => "git-branch",
            Self::GitWorktree => "git-worktree",
            Self::Terminal => "terminal",
            Self::TerminalGrid => "terminal-grid",
            Self::SplitHorizontal => "split-horizontal",
            Self::SplitVertical => "split-vertical",
            Self::Cloud => "cloud",
            Self::CloudConnected => "cloud-connected",
            Self::CloudOffline => "cloud-offline",
            Self::Sun => "sun",
            Self::Moon => "moon",
            Self::Search => "search",
            Self::OmniJump => "omni-jump",
            Self::SidebarLeft => "sidebar-left",
            Self::PanelBottom => "panel-bottom",
            Self::SidebarRight => "sidebar-right",
            Self::Sparkles => "sparkles",
            Self::Send => "send",
            Self::Stop => "stop",
            Self::Plus => "plus",
            Self::Close => "close",
            Self::Refresh => "refresh",
            Self::Check => "check",
            Self::Warning => "warning",
            Self::Error => "error",
            Self::Diff => "diff",
            Self::ReviewBasket => "review-basket",
            Self::Pin => "pin",
            Self::Trash => "trash",
            Self::Copy => "copy",
            Self::Settings => "settings",
            Self::ChevronRight => "chevron-right",
            Self::ChevronDown => "chevron-down",
        }
    }

    /// Crisp monochrome fallback glyph for text-only or early GPUI rendering.
    pub const fn fallback_symbol(self) -> &'static str {
        match self {
            Self::Folder => "▸",
            Self::FolderOpen => "▾",
            Self::File => "▫",
            Self::FileCode => "◇",
            Self::GitBranch => "⎇",
            Self::GitWorktree => "⌥",
            Self::Terminal => ">_",
            Self::TerminalGrid => "⊞",
            Self::SplitHorizontal => "◫",
            Self::SplitVertical => "⊟",
            Self::Cloud => "☁",
            Self::CloudConnected => "☁●",
            Self::CloudOffline => "☁○",
            Self::Sun => "☀",
            Self::Moon => "☾",
            Self::Search => "⌕",
            Self::OmniJump => "⌘",
            Self::SidebarLeft => "◧",
            Self::PanelBottom => "⬓",
            Self::SidebarRight => "◨",
            Self::Sparkles => "✦",
            Self::Send => "↵",
            Self::Stop => "■",
            Self::Plus => "+",
            Self::Close => "×",
            Self::Refresh => "↻",
            Self::Check => "✓",
            Self::Warning => "▲",
            Self::Error => "✕",
            Self::Diff => "±",
            Self::ReviewBasket => "▤",
            Self::Pin => "⌖",
            Self::Trash => "⌫",
            Self::Copy => "❐",
            Self::Settings => "⚙",
            Self::ChevronRight => "›",
            Self::ChevronDown => "⌄",
        }
    }
}
