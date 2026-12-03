//! Colored OS icon descriptors, 8 AI engine brand descriptors, LLM vendor classifiers,
//! and crisp UI glyph identifiers.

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
    Rocky,
    Arch,
    Alpine,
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
    /// Named vector emblem identifier (e.g. `"os-apple"`, `"os-windows-4pane"`, `"os-kali-dragon"`).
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
    brand_color_dark: ColorRgba::from_rgb(0x4DAAFC),
    brand_color_light: ColorRgba::from_rgb(0x005FB8),
    badge_bg_dark: ColorRgba::from_rgba(77, 170, 252, 33),
    badge_bg_light: ColorRgba::from_rgba(0, 95, 184, 26),
    badge_border_dark: ColorRgba::from_rgba(77, 170, 252, 64),
    badge_border_light: ColorRgba::from_rgba(0, 95, 184, 61),
    gradient_stops: None,
    emblem_id: "os-windows-4pane",
    glyph: "⊞",
};

pub const OS_ICON_KALI: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Kali,
    label: "Kali Linux",
    short_badge: "KALI",
    brand_color_dark: ColorRgba::from_rgb(0x58A6FF),
    brand_color_light: ColorRgba::from_rgb(0x1958D2),
    badge_bg_dark: ColorRgba::from_rgba(88, 166, 255, 36),
    badge_bg_light: ColorRgba::from_rgba(25, 88, 210, 26),
    badge_border_dark: ColorRgba::from_rgba(88, 166, 255, 64),
    badge_border_light: ColorRgba::from_rgba(25, 88, 210, 61),
    gradient_stops: Some([
        ColorRgba::from_rgb(0x58A6FF),
        ColorRgba::from_rgb(0x2563EB),
        ColorRgba::from_rgb(0x1958D2),
    ]),
    emblem_id: "os-kali-dragon",
    glyph: "◆",
};

pub const OS_ICON_UBUNTU: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Ubuntu,
    label: "Ubuntu",
    short_badge: "UBU",
    brand_color_dark: ColorRgba::from_rgb(0xFB6A38),
    brand_color_light: ColorRgba::from_rgb(0xB83B10),
    badge_bg_dark: ColorRgba::from_rgba(251, 106, 56, 33),
    badge_bg_light: ColorRgba::from_rgba(184, 59, 16, 26),
    badge_border_dark: ColorRgba::from_rgba(251, 106, 56, 64),
    badge_border_light: ColorRgba::from_rgba(184, 59, 16, 61),
    gradient_stops: None,
    emblem_id: "os-ubuntu-circle",
    glyph: "●",
};

pub const OS_ICON_DEBIAN: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Debian,
    label: "Debian",
    short_badge: "DEB",
    brand_color_dark: ColorRgba::from_rgb(0xF8688E),
    brand_color_light: ColorRgba::from_rgb(0xC4084B),
    badge_bg_dark: ColorRgba::from_rgba(248, 104, 142, 33),
    badge_bg_light: ColorRgba::from_rgba(196, 8, 75, 26),
    badge_border_dark: ColorRgba::from_rgba(248, 104, 142, 64),
    badge_border_light: ColorRgba::from_rgba(196, 8, 75, 61),
    gradient_stops: None,
    emblem_id: "os-debian-swirl",
    glyph: "◎",
};

pub const OS_ICON_ROCKY: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Rocky,
    label: "Rocky Linux",
    short_badge: "RCK",
    brand_color_dark: ColorRgba::from_rgb(0x10B981),
    brand_color_light: ColorRgba::from_rgb(0x046C4E),
    badge_bg_dark: ColorRgba::from_rgba(16, 185, 129, 33),
    badge_bg_light: ColorRgba::from_rgba(4, 108, 78, 26),
    badge_border_dark: ColorRgba::from_rgba(16, 185, 129, 64),
    badge_border_light: ColorRgba::from_rgba(4, 108, 78, 61),
    gradient_stops: None,
    emblem_id: "os-rocky-peak",
    glyph: "▲",
};

pub const OS_ICON_ARCH: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Arch,
    label: "Arch Linux",
    short_badge: "ARCH",
    brand_color_dark: ColorRgba::from_rgb(0x2CA8E6),
    brand_color_light: ColorRgba::from_rgb(0x0369A1),
    badge_bg_dark: ColorRgba::from_rgba(44, 168, 230, 33),
    badge_bg_light: ColorRgba::from_rgba(3, 105, 161, 26),
    badge_border_dark: ColorRgba::from_rgba(44, 168, 230, 64),
    badge_border_light: ColorRgba::from_rgba(3, 105, 161, 61),
    gradient_stops: None,
    emblem_id: "os-arch-spire",
    glyph: "𝔸",
};

pub const OS_ICON_ALPINE: OsIconDescriptor = OsIconDescriptor {
    kind: OsIconKind::Alpine,
    label: "Alpine Linux",
    short_badge: "ALP",
    brand_color_dark: ColorRgba::from_rgb(0x38BDF8),
    brand_color_light: ColorRgba::from_rgb(0x0D597F),
    badge_bg_dark: ColorRgba::from_rgba(56, 189, 248, 33),
    badge_bg_light: ColorRgba::from_rgba(13, 89, 127, 26),
    badge_border_dark: ColorRgba::from_rgba(56, 189, 248, 64),
    badge_border_light: ColorRgba::from_rgba(13, 89, 127, 61),
    gradient_stops: None,
    emblem_id: "os-alpine-peaks",
    glyph: "△",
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
    /// All supported OS icon kinds in canonical catalog order.
    pub const ALL: [Self; 9] = [
        Self::MacOs,
        Self::Windows,
        Self::Kali,
        Self::Ubuntu,
        Self::Debian,
        Self::Rocky,
        Self::Arch,
        Self::Alpine,
        Self::Linux,
    ];

    /// Returns the static visual descriptor for this OS icon kind.
    #[inline]
    pub const fn descriptor(self) -> &'static OsIconDescriptor {
        match self {
            Self::MacOs => &OS_ICON_MACOS,
            Self::Windows => &OS_ICON_WINDOWS,
            Self::Kali => &OS_ICON_KALI,
            Self::Ubuntu => &OS_ICON_UBUNTU,
            Self::Debian => &OS_ICON_DEBIAN,
            Self::Rocky => &OS_ICON_ROCKY,
            Self::Arch => &OS_ICON_ARCH,
            Self::Alpine => &OS_ICON_ALPINE,
            Self::Linux => &OS_ICON_LINUX,
        }
    }

    /// Resolves an OS icon kind from OS name and optional distribution / banner / alias hint.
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
        if os_lower.contains("rocky")
            || os_lower.contains("alma")
            || os_lower.contains("rhel")
            || os_lower.contains("centos")
            || hint_lower.contains("rocky")
            || hint_lower.contains("alma")
            || hint_lower.contains("centos")
            || hint_lower.contains("rhel")
        {
            return Self::Rocky;
        }
        if os_lower.contains("arch")
            || os_lower.contains("manjaro")
            || hint_lower.contains("arch")
            || hint_lower.contains("manjaro")
        {
            return Self::Arch;
        }
        if os_lower.contains("alpine") || hint_lower.contains("alpine") {
            return Self::Alpine;
        }
        if os_lower.contains("debian") || hint_lower.contains("debian") {
            return Self::Debian;
        }
        if os_lower.contains("ubuntu") || hint_lower.contains("ubuntu") {
            return Self::Ubuntu;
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
        brand_color_dark: ColorRgba::from_rgb(0xE07A5F),
        brand_color_light: ColorRgba::from_rgb(0xA93F23),
        badge_bg_dark: ColorRgba::from_rgba(224, 122, 95, 36),
        badge_bg_light: ColorRgba::from_rgba(169, 63, 35, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Codex,
        id: "codex",
        display_name: "Codex",
        short_badge: "CX",
        brand_color_dark: ColorRgba::from_rgb(0x34D399),
        brand_color_light: ColorRgba::from_rgb(0x046C4E),
        badge_bg_dark: ColorRgba::from_rgba(52, 211, 153, 36),
        badge_bg_light: ColorRgba::from_rgba(4, 108, 78, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Kilo,
        id: "kilo",
        display_name: "Kilo",
        short_badge: "KL",
        brand_color_dark: ColorRgba::from_rgb(0xFFDD00),
        brand_color_light: ColorRgba::from_rgb(0xA14907),
        badge_bg_dark: ColorRgba::from_rgba(255, 221, 0, 36),
        badge_bg_light: ColorRgba::from_rgba(161, 73, 7, 26),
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
        brand_color_dark: ColorRgba::from_rgb(0x7994FF),
        brand_color_light: ColorRgba::from_rgb(0x1D4ED8),
        badge_bg_dark: ColorRgba::from_rgba(121, 148, 255, 36),
        badge_bg_light: ColorRgba::from_rgba(29, 78, 216, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Antigravity,
        id: "antigravity",
        display_name: "Antigravity",
        short_badge: "AG",
        brand_color_dark: ColorRgba::from_rgb(0x669DF6),
        brand_color_light: ColorRgba::from_rgb(0x185ABC),
        badge_bg_dark: ColorRgba::from_rgba(102, 157, 246, 36),
        badge_bg_light: ColorRgba::from_rgba(24, 90, 188, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Cline,
        id: "cline",
        display_name: "Cline",
        short_badge: "CN",
        brand_color_dark: ColorRgba::from_rgb(0x38BDF8),
        brand_color_light: ColorRgba::from_rgb(0x026AA2),
        badge_bg_dark: ColorRgba::from_rgba(56, 189, 248, 36),
        badge_bg_light: ColorRgba::from_rgba(2, 106, 162, 26),
    },
    EngineBrandDescriptor {
        brand: EngineBrand::Pi,
        id: "pi",
        display_name: "Pi",
        short_badge: "PI",
        brand_color_dark: ColorRgba::from_rgb(0xF09082),
        brand_color_light: ColorRgba::from_rgb(0xBE185D),
        badge_bg_dark: ColorRgba::from_rgba(240, 144, 130, 36),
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

    /// Looks up a brand by engine id (accepts `"claude"`, `"claude-code"`, `"agy"`, or `"aexus-claude"`).
    pub fn from_id(raw: &str) -> Option<Self> {
        let trimmed = raw.trim().to_ascii_lowercase();
        let stripped = trimmed.strip_prefix("aexus-").unwrap_or(&trimmed);
        match stripped {
            "claude" | "claude-code" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "kilo" | "kilo-code" => Some(Self::Kilo),
            "opencode" => Some(Self::OpenCode),
            "dsh" | "deepseek" => Some(Self::Dsh),
            "antigravity" | "agy" => Some(Self::Antigravity),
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

/// LLM model vendor icon kinds matching `adeLlmIcon.ts`.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LlmVendorKind {
    OpenAi,
    Anthropic,
    DeepSeek,
    Gemini,
    Qwen,
    Kimi,
    Glm,
    Grok,
    Meta,
    Mistral,
    MiniMax,
    Generic,
}

impl LlmVendorKind {
    /// Classifies any model identifier (`claude-sonnet-4-6`, `gpt-5.3-codex`, `deepseek-r1`,
    /// `gemini-2.5-pro`, `hydrogen`, `qwen3`, `kimi-k2`, `glm-4.7`, `grok-3`, etc.) into its
    /// underlying LLM vendor icon kind, matching `adeLlmIcon.ts` 1:1.
    pub fn resolve(model: Option<&str>, fallback_engine: Option<EngineBrand>) -> Self {
        if let Some(raw) = model {
            let norm = raw.trim().to_ascii_lowercase();
            if !norm.is_empty() && norm != "default" {
                if norm.contains("deepseek")
                    || norm.contains("ds-r1")
                    || norm.contains("ds-v3")
                    || norm.contains("ds-v4")
                {
                    return Self::DeepSeek;
                }
                if norm.contains("claude")
                    || norm.contains("sonnet")
                    || norm.contains("opus")
                    || norm.contains("haiku")
                    || norm.contains("anthropic")
                {
                    return Self::Anthropic;
                }
                if norm.contains("gpt")
                    || norm.contains("chatgpt")
                    || norm.contains("codex")
                    || norm.contains("openai")
                    || norm.starts_with("o1")
                    || norm.starts_with("o3")
                    || norm.starts_with("o4")
                {
                    return Self::OpenAi;
                }
                if norm.contains("gemini")
                    || norm.contains("gemma")
                    || norm.contains("hydrogen")
                    || norm.contains("carbon")
                    || norm.contains("argon")
                    || norm.contains("neon")
                {
                    return Self::Gemini;
                }
                if norm.contains("qwen") || norm.contains("qwq") || norm.contains("tongyi") {
                    return Self::Qwen;
                }
                if norm.contains("kimi") || norm.contains("moonshot") {
                    return Self::Kimi;
                }
                if norm.contains("glm") || norm.contains("zhipu") {
                    return Self::Glm;
                }
                if norm.contains("grok") || norm.contains("xai") {
                    return Self::Grok;
                }
                if norm.contains("llama") || norm.contains("meta/") {
                    return Self::Meta;
                }
                if norm.contains("mistral") || norm.contains("codestral") || norm.contains("devstral")
                {
                    return Self::Mistral;
                }
                if norm.contains("minimax") || norm.contains("abab") {
                    return Self::MiniMax;
                }
            }
        }
        match fallback_engine {
            Some(EngineBrand::Claude) => Self::Anthropic,
            Some(EngineBrand::Codex) => Self::OpenAi,
            Some(EngineBrand::Dsh) => Self::DeepSeek,
            Some(EngineBrand::Antigravity) => Self::Gemini,
            _ => Self::Generic,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::OpenAi => "OpenAI GPT",
            Self::Anthropic => "Anthropic Claude",
            Self::DeepSeek => "DeepSeek",
            Self::Gemini => "Google Gemini",
            Self::Qwen => "Alibaba Qwen",
            Self::Kimi => "Moonshot Kimi",
            Self::Glm => "Zhipu GLM",
            Self::Grok => "xAI Grok",
            Self::Meta => "Meta Llama",
            Self::Mistral => "Mistral AI",
            Self::MiniMax => "MiniMax",
            Self::Generic => "Other Models",
        }
    }
}
