use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::ids::{LayoutEpoch, SessionId, SurfaceId};

#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("invalid enum value '{value}' for {kind}")]
pub struct ParseVariantError {
    pub kind: &'static str,
    pub value: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkbenchMode {
    #[default]
    Ide,
    Ade,
}

impl WorkbenchMode {
    pub const fn toggle(self) -> Self {
        match self {
            Self::Ide => Self::Ade,
            Self::Ade => Self::Ide,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ide => "ide",
            Self::Ade => "ade",
        }
    }
}

impl fmt::Display for WorkbenchMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for WorkbenchMode {
    type Err = ParseVariantError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "ide" => Ok(Self::Ide),
            "ade" => Ok(Self::Ade),
            _ => Err(ParseVariantError {
                kind: "WorkbenchMode",
                value: s.to_owned(),
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeKind {
    #[default]
    Dark,
    Light,
}

impl ThemeKind {
    pub const fn toggle(self) -> Self {
        match self {
            Self::Dark => Self::Light,
            Self::Light => Self::Dark,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Dark => "dark",
            Self::Light => "light",
        }
    }
}

impl fmt::Display for ThemeKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ThemeKind {
    type Err = ParseVariantError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "dark" => Ok(Self::Dark),
            "light" => Ok(Self::Light),
            _ => Err(ParseVariantError {
                kind: "ThemeKind",
                value: s.to_owned(),
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PanelId {
    Left,
    Bottom,
    Right,
}

impl PanelId {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Bottom => "bottom",
            Self::Right => "right",
        }
    }
}

impl fmt::Display for PanelId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for PanelId {
    type Err = ParseVariantError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "left" => Ok(Self::Left),
            "bottom" => Ok(Self::Bottom),
            "right" => Ok(Self::Right),
            _ => Err(ParseVariantError {
                kind: "PanelId",
                value: s.to_owned(),
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LayoutPreset {
    Preset1,
    Preset2,
    Preset3,
    Preset4,
}

impl LayoutPreset {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Preset1 => "preset1",
            Self::Preset2 => "preset2",
            Self::Preset3 => "preset3",
            Self::Preset4 => "preset4",
        }
    }
}

impl fmt::Display for LayoutPreset {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for LayoutPreset {
    type Err = ParseVariantError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "1" | "preset1" | "preset_1" | "preset-1" => Ok(Self::Preset1),
            "2" | "preset2" | "preset_2" | "preset-2" => Ok(Self::Preset2),
            "3" | "preset3" | "preset_3" | "preset-3" => Ok(Self::Preset3),
            "4" | "preset4" | "preset_4" | "preset-4" => Ok(Self::Preset4),
            _ => Err(ParseVariantError {
                kind: "LayoutPreset",
                value: s.to_owned(),
            }),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CenterViewKind {
    #[default]
    Editor,
    Multibuffer,
    MultiDiff,
    CloudHosts,
    Session {
        session_id: SessionId,
    },
    Surface {
        surface_id: SurfaceId,
    },
}

/// Independent panel & center-view layout memory for a single workbench mode (IDE or ADE).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModeLayoutMemory {
    pub left_open: bool,
    pub bottom_open: bool,
    pub right_open: bool,
    pub left_width: f32,
    pub bottom_height: f32,
    pub right_width: f32,
    pub right_user_resized: bool,
    pub active_center_view: CenterViewKind,
    pub active_tab_uri: Option<String>,
    pub focused_panel: Option<PanelId>,
}

impl ModeLayoutMemory {
    pub const DEFAULT_LEFT_WIDTH: f32 = 260.0;
    pub const DEFAULT_ADE_LEFT_WIDTH: f32 = 280.0;
    pub const DEFAULT_BOTTOM_HEIGHT: f32 = 220.0;
    pub const DEFAULT_RIGHT_WIDTH: f32 = 400.0;

    pub fn default_ide() -> Self {
        Self {
            left_open: true,
            bottom_open: true,
            right_open: true,
            left_width: Self::DEFAULT_LEFT_WIDTH,
            bottom_height: Self::DEFAULT_BOTTOM_HEIGHT,
            right_width: Self::DEFAULT_RIGHT_WIDTH,
            right_user_resized: false,
            active_center_view: CenterViewKind::Editor,
            active_tab_uri: None,
            focused_panel: None,
        }
    }

    pub fn default_ade() -> Self {
        Self {
            left_open: true,
            bottom_open: false,
            right_open: true,
            left_width: Self::DEFAULT_ADE_LEFT_WIDTH,
            bottom_height: Self::DEFAULT_BOTTOM_HEIGHT,
            right_width: Self::DEFAULT_RIGHT_WIDTH,
            right_user_resized: false,
            active_center_view: CenterViewKind::Editor,
            active_tab_uri: None,
            focused_panel: None,
        }
    }
}

impl Default for ModeLayoutMemory {
    fn default() -> Self {
        Self::default_ide()
    }
}

/// Top-level workbench layout state holding independent IDE and ADE memories.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppLayoutState {
    pub ide: ModeLayoutMemory,
    pub ade: ModeLayoutMemory,
    pub epoch: LayoutEpoch,
    pub mode: WorkbenchMode,
    pub theme: ThemeKind,
}

impl AppLayoutState {
    pub fn active_memory(&self) -> &ModeLayoutMemory {
        self.memory_for(self.mode)
    }

    pub fn active_memory_mut(&mut self) -> &mut ModeLayoutMemory {
        self.memory_for_mut(self.mode)
    }

    pub fn memory_for(&self, mode: WorkbenchMode) -> &ModeLayoutMemory {
        match mode {
            WorkbenchMode::Ide => &self.ide,
            WorkbenchMode::Ade => &self.ade,
        }
    }

    pub fn memory_for_mut(&mut self, mode: WorkbenchMode) -> &mut ModeLayoutMemory {
        match mode {
            WorkbenchMode::Ide => &mut self.ide,
            WorkbenchMode::Ade => &mut self.ade,
        }
    }

    pub fn bump_epoch(&mut self) -> LayoutEpoch {
        self.epoch = self.epoch.next();
        self.epoch
    }
}

impl Default for AppLayoutState {
    fn default() -> Self {
        Self {
            ide: ModeLayoutMemory::default_ide(),
            ade: ModeLayoutMemory::default_ade(),
            epoch: LayoutEpoch::new(0),
            mode: WorkbenchMode::Ide,
            theme: ThemeKind::Dark,
        }
    }
}

/// Runtime telemetry & layout snapshot returned by `app status`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppStatusSnapshot {
    pub pid: u32,
    pub version: String,
    pub uptime_ms: u64,
    pub mode: WorkbenchMode,
    pub theme: ThemeKind,
    pub layout: AppLayoutState,
    pub open_tabs: usize,
    pub active_terminals: usize,
    pub active_sessions: usize,
    pub rss_bytes: u64,
    pub socket_path: String,
}
