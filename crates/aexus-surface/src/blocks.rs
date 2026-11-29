//! Declarative, render-agnostic view model for central viewport surfaces.
//!
//! External or built-in surfaces emit [`SurfaceBlock`] trees inside a
//! [`crate::SurfaceSnapshot`], allowing `aexus-ui` (GPUI) and `aexus-cli` (JSON/text)
//! to render any surface without `aexus-surface` importing any UI framework.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Semantic tone hint for badges, key-value cells, and action buttons.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BadgeTone {
    #[default]
    Neutral,
    Info,
    Accent,
    Success,
    Warning,
    Danger,
}

/// A compact pill/tag item used inside [`SurfaceBlock::BadgeStrip`] or [`ListItem`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BadgeItem {
    pub label: String,
    #[serde(default)]
    pub tone: BadgeTone,
}

impl BadgeItem {
    pub fn new(label: impl Into<String>, tone: BadgeTone) -> Self {
        Self {
            label: label.into(),
            tone,
        }
    }
}

/// A single key/value pair inside [`SurfaceBlock::KeyValueGrid`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyValueItem {
    pub key: String,
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone: Option<BadgeTone>,
}

impl KeyValueItem {
    pub fn new(key: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            value: value.into(),
            tone: None,
        }
    }

    pub fn with_tone(mut self, tone: BadgeTone) -> Self {
        self.tone = Some(tone);
        self
    }
}

/// A single row inside [`SurfaceBlock::List`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub primary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge: Option<BadgeItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,
}

impl ListItem {
    pub fn new(primary: impl Into<String>) -> Self {
        Self {
            id: None,
            primary: primary.into(),
            secondary: None,
            badge: None,
            action_id: None,
        }
    }

    pub fn with_id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    pub fn with_secondary(mut self, secondary: impl Into<String>) -> Self {
        self.secondary = Some(secondary.into());
        self
    }

    pub fn with_badge(mut self, badge: BadgeItem) -> Self {
        self.badge = Some(badge);
        self
    }

    pub fn with_action(mut self, action_id: impl Into<String>) -> Self {
        self.action_id = Some(action_id.into());
        self
    }
}

/// Render-agnostic UI block projected by a surface into the central viewport.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SurfaceBlock {
    /// Section or page heading (`level` 1..=3).
    Heading {
        level: u8,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subtitle: Option<String>,
    },
    /// Responsive key-value metadata grid.
    KeyValueGrid {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        items: Vec<KeyValueItem>,
    },
    /// Structured list of rows with optional badges and row actions.
    List {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        items: Vec<ListItem>,
        #[serde(default)]
        ordered: bool,
    },
    /// Horizontal strip of status/capability badges.
    BadgeStrip { badges: Vec<BadgeItem> },
    /// Rich markdown note or documentation callout.
    MarkdownNote {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        markdown: String,
    },
    /// Interactive button that dispatches `(action_id, payload)` back to the surface.
    ActionButton {
        action_id: String,
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(default)]
        tone: BadgeTone,
        #[serde(default = "default_enabled")]
        enabled: bool,
        #[serde(default)]
        payload: Value,
    },
    /// Clean empty-state placeholder for unattached or ready integration slots.
    EmptyPlaceholder {
        title: String,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hint: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        action_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        action_label: Option<String>,
    },
}

fn default_enabled() -> bool {
    true
}

impl SurfaceBlock {
    pub fn heading(level: u8, text: impl Into<String>, subtitle: Option<String>) -> Self {
        Self::Heading {
            level: level.clamp(1, 3),
            text: text.into(),
            subtitle,
        }
    }

    pub fn key_value_grid(title: Option<String>, items: Vec<KeyValueItem>) -> Self {
        Self::KeyValueGrid { title, items }
    }

    pub fn list(title: Option<String>, items: Vec<ListItem>, ordered: bool) -> Self {
        Self::List {
            title,
            items,
            ordered,
        }
    }

    pub fn badge_strip(badges: Vec<BadgeItem>) -> Self {
        Self::BadgeStrip { badges }
    }

    pub fn markdown_note(title: Option<String>, markdown: impl Into<String>) -> Self {
        Self::MarkdownNote {
            title,
            markdown: markdown.into(),
        }
    }

    pub fn action_button(
        action_id: impl Into<String>,
        label: impl Into<String>,
        tone: BadgeTone,
    ) -> Self {
        Self::ActionButton {
            action_id: action_id.into(),
            label: label.into(),
            description: None,
            tone,
            enabled: true,
            payload: Value::Null,
        }
    }

    pub fn empty_placeholder(
        title: impl Into<String>,
        message: impl Into<String>,
        hint: Option<String>,
    ) -> Self {
        Self::EmptyPlaceholder {
            title: title.into(),
            message: message.into(),
            hint,
            action_id: None,
            action_label: None,
        }
    }
}
