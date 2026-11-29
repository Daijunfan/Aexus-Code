//! Shared `WorkbenchContext` and UI refresh broadcast events for all GPUI views.

use std::path::Path;
use std::sync::{Arc, Mutex, RwLock};

use aexus_contract::{
    AppLayoutState, CenterViewKind, ContextChip, ContextChipKind, DocumentId, HostId, PanelId,
    ThemeKind, WorkbenchMode, WorkspaceFolder, WorkspaceId,
};
use aexus_design::{ThemeTokens, compute_initial_right_panel_width};
use aexus_doc::DocumentStore;
use aexus_remote::RemoteService;
use aexus_review::{MultibufferSession, ReviewBasket};
use aexus_session::SessionManager;
use aexus_store::AexusStore;
use aexus_surface::SurfaceHost;
use aexus_terminal::TerminalRegistry;
use tokio::sync::broadcast;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdeActivityView {
    Explorer,
    Search,
    SourceControl,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CursorStatus {
    pub line: usize,
    pub col: usize,
    pub language: String,
    pub encoding: String,
    pub eol: String,
    pub git_branch: String,
}

impl Default for CursorStatus {
    fn default() -> Self {
        Self {
            line: 1,
            col: 1,
            language: "Plain Text".to_string(),
            encoding: "UTF-8".to_string(),
            eol: "LF".to_string(),
            git_branch: String::new(),
        }
    }
}

/// Detects the current Git branch for `workspace_root` by inspecting `.git/HEAD`
/// (supporting both normal repositories and git worktrees without spawning a subprocess).
pub fn detect_git_branch(workspace_root: &Path) -> String {
    let mut current = Some(workspace_root);
    while let Some(dir) = current {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            if let Some(branch) = parse_git_head(&dot_git.join("HEAD")) {
                return branch;
            }
            break;
        } else if dot_git.is_file() {
            if let Ok(content) = std::fs::read_to_string(&dot_git)
                && let Some(gitdir_raw) = content.trim().strip_prefix("gitdir:")
            {
                let gitdir_path = Path::new(gitdir_raw.trim());
                let resolved = if gitdir_path.is_absolute() {
                    gitdir_path.to_path_buf()
                } else {
                    dir.join(gitdir_path)
                };
                if let Some(branch) = parse_git_head(&resolved.join("HEAD")) {
                    return branch;
                }
            }
            break;
        }
        current = dir.parent();
    }
    String::new()
}

fn parse_git_head(head_path: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(head_path).ok()?;
    let trimmed = raw.trim();
    if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
        return Some(branch.to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("ref: ") {
        return Some(rest.rsplit('/').next().unwrap_or(rest).to_string());
    }
    if trimmed.len() >= 7 {
        return Some(trimmed[..7].to_string());
    }
    None
}

#[derive(Clone, Debug)]
pub enum UiRefreshEvent {
    LayoutChanged,
    ThemeChanged,
    WorkspaceChanged,
    EditorChanged,
    ReviewChanged,
    HostsChanged,
    TerminalChanged,
    SessionChanged,
    SurfaceChanged,
    OpenCloudHostsView,
    QuitRequested,
}

#[derive(Clone)]
pub struct WorkbenchContext {
    pub store: Arc<AexusStore>,
    pub remote: Arc<RemoteService>,
    pub docs: Arc<DocumentStore>,
    pub review_basket: Arc<RwLock<ReviewBasket>>,
    pub multibuffer: Arc<RwLock<Option<MultibufferSession>>>,
    pub terminals: Arc<RwLock<TerminalRegistry>>,
    pub sessions: Arc<SessionManager>,
    pub surfaces: Arc<Mutex<SurfaceHost>>,
    pub layout: Arc<RwLock<AppLayoutState>>,
    pub workspaces: Arc<RwLock<Vec<WorkspaceFolder>>>,
    pub active_workspace: Arc<RwLock<Option<WorkspaceId>>>,
    pub active_host: Arc<RwLock<HostId>>,
    pub active_activity: Arc<RwLock<IdeActivityView>>,
    pub cursor_status: Arc<RwLock<CursorStatus>>,
    pub open_special_tabs: Arc<RwLock<Vec<CenterViewKind>>>,
    pub ui_events: broadcast::Sender<UiRefreshEvent>,
    pub tokio: tokio::runtime::Handle,
}

impl WorkbenchContext {
    /// Returns the active `ThemeTokens` (Dark or Light) from current layout state.
    pub fn theme(&self) -> ThemeTokens {
        let kind = self
            .layout
            .read()
            .map(|l| l.theme)
            .unwrap_or(ThemeKind::Dark);
        match kind {
            ThemeKind::Dark => ThemeTokens::dark(),
            ThemeKind::Light => ThemeTokens::light(),
        }
    }

    /// Broadcasts a `UiRefreshEvent` to all subscribed GPUI views and IPC bridges.
    pub fn notify_ui(&self, ev: UiRefreshEvent) {
        let _ = self.ui_events.send(ev);
    }

    /// Persists the current `AppLayoutState` snapshot into SQLite WAL storage.
    pub fn persist_layout(&self) {
        if let Ok(state) = self.layout.read() {
            let _ = self.store.save_layout_state(&state);
        }
    }

    /// Opens a local file in `DocumentStore`, activates it, switches center view to `Editor`,
    /// updates `active_tab_uri`, and broadcasts `EditorChanged` + `LayoutChanged`.
    pub fn open_file(&self, path: &Path) -> Result<DocumentId, String> {
        let doc_id = self
            .docs
            .open_local(path)
            .map_err(|err| err.to_string())?;
        let _ = self.docs.set_active(&doc_id);
        let uri = aexus_contract::ResourceId::local(path.to_string_lossy().into_owned()).to_uri();
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            mem.active_center_view = CenterViewKind::Editor;
            mem.active_tab_uri = Some(uri);
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        Ok(doc_id)
    }

    /// Structural Fix #1: toggles IDE <-> ADE mode by swapping independent `ModeLayoutMemory`
    /// and bumping `LayoutEpoch`, NEVER force-opening a collapsed left sidebar and NEVER
    /// destroying terminal or AI session entities.
    pub fn toggle_mode(&self) {
        let next = self
            .layout
            .read()
            .map(|l| l.mode.toggle())
            .unwrap_or(WorkbenchMode::Ide);
        self.set_mode(next);
    }

    /// Structural Fix #1: switches to `mode`, bumps `LayoutEpoch`, persists, and notifies UI.
    pub fn set_mode(&self, mode: WorkbenchMode) {
        let changed = {
            if let Ok(mut layout) = self.layout.write() {
                if layout.mode != mode {
                    layout.mode = mode;
                    layout.bump_epoch();
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if changed {
            self.persist_layout();
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
    }

    /// Toggles Dark <-> Light theme, persists layout, and notifies UI.
    pub fn toggle_theme(&self) {
        if let Ok(mut layout) = self.layout.write() {
            layout.theme = layout.theme.toggle();
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::ThemeChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Toggles Left / Bottom / Right panel visibility in the active mode's `ModeLayoutMemory`.
    ///
    /// Structural Fix #2: when opening the Right panel for the first time (`!right_user_resized`),
    /// computes the initial width via `compute_initial_right_panel_width` and NEVER shrinks
    /// a user-widened right panel.
    pub fn toggle_panel(&self, panel: PanelId, window_width_px: f32) {
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            match panel {
                PanelId::Left => {
                    mem.left_open = !mem.left_open;
                }
                PanelId::Bottom => {
                    mem.bottom_open = !mem.bottom_open;
                }
                PanelId::Right => {
                    let opening = !mem.right_open;
                    mem.right_open = opening;
                    if opening {
                        mem.right_width = compute_initial_right_panel_width(
                            window_width_px,
                            Some(mem.right_width),
                            mem.right_user_resized,
                        );
                    }
                }
            }
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Sets the active center view in the active mode's `ModeLayoutMemory`.
    pub fn set_center_view(&self, view: CenterViewKind) {
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().active_center_view = view;
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Attaches a file path as a removable `ContextChip` to the most recent active AI session
    /// without auto-sending a prompt.
    pub fn attach_path_to_active_session(&self, path: String, label: String) {
        let chip = ContextChip {
            id: format!("chip-{}", Uuid::new_v4()),
            label,
            kind: ContextChipKind::File,
            payload: path,
        };
        self.attach_chip_to_active_session(chip);
    }

    /// Attaches an arbitrary `ContextChip` to the active AI session without auto-sending.
    pub fn attach_chip_to_active_session(&self, chip: ContextChip) {
        let sessions = self.sessions.clone();
        let ui_events = self.ui_events.clone();
        self.tokio.spawn(async move {
            let list = sessions.list(None, None).await;
            if let Some(first) = list.first() {
                let _ = sessions.attach_context_chip(&first.id, chip).await;
                let _ = ui_events.send(UiRefreshEvent::SessionChanged);
            }
        });
    }

    /// Returns the currently active workspace folder, falling back to the first workspace.
    pub fn current_workspace(&self) -> Option<WorkspaceFolder> {
        let active_id = self.active_workspace.read().ok().and_then(|g| g.clone());
        let workspaces = self.workspaces.read().ok()?;
        if let Some(id) = active_id
            && let Some(found) = workspaces.iter().find(|w| w.id == id)
        {
            return Some(found.clone());
        }
        workspaces.first().cloned()
    }

    /// Opens (or focuses) the closable `Cloud Hosts` special tab in the center editor area.
    pub fn open_cloud_hosts_tab(&self) {
        self.open_special_tab(CenterViewKind::CloudHosts);
    }

    /// Opens (or focuses) the closable `Multibuffer` (Diff) special tab in the center editor area.
    pub fn open_diff_tab(&self) {
        self.open_special_tab(CenterViewKind::Multibuffer);
    }

    /// Opens (or focuses) an arbitrary closable special tab (`CloudHosts` / `Multibuffer`).
    pub fn open_special_tab(&self, kind: CenterViewKind) {
        if let Ok(mut tabs) = self.open_special_tabs.write()
            && !tabs.contains(&kind)
        {
            tabs.push(kind.clone());
        }
        if let Ok(mut layout) = self.layout.write() {
            layout.active_memory_mut().active_center_view = kind;
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Closes a special tab (`CloudHosts` / `Multibuffer`) and falls back cleanly to another
    /// open special tab or `CenterViewKind::Editor`.
    pub fn close_special_tab(&self, kind: CenterViewKind) {
        let next_special = if let Ok(mut tabs) = self.open_special_tabs.write() {
            tabs.retain(|k| *k != kind);
            tabs.last().cloned()
        } else {
            None
        };
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            if mem.active_center_view == kind {
                mem.active_center_view = next_special.unwrap_or(CenterViewKind::Editor);
            }
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Switches the active IDE Activity Bar view (`Explorer`, `Search`, `SourceControl`).
    pub fn set_activity_view(&self, view: IdeActivityView) {
        let changed = if let Ok(mut active) = self.active_activity.write() {
            if *active != view {
                *active = view;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
    }

    /// Updates cursor position and buffer metadata shown in the global 22px Status Bar.
    pub fn update_cursor_status(
        &self,
        line: usize,
        col: usize,
        language: impl Into<String>,
        encoding: impl Into<String>,
        eol: impl Into<String>,
    ) {
        if let Ok(mut status) = self.cursor_status.write() {
            status.line = line.max(1);
            status.col = col.max(1);
            status.language = language.into();
            status.encoding = encoding.into();
            status.eol = eol.into();
        }
        self.notify_ui(UiRefreshEvent::EditorChanged);
    }

    /// Detects and updates `cursor_status.git_branch` from the active workspace's `.git/HEAD`.
    pub fn refresh_git_branch(&self) {
        let branch = self
            .current_workspace()
            .map(|ws| detect_git_branch(Path::new(&ws.root.path)))
            .unwrap_or_default();
        if let Ok(mut status) = self.cursor_status.write() {
            status.git_branch = branch;
        }
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_git_branch_from_repo_root_and_subdir() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let branch = detect_git_branch(manifest_dir);
        assert!(
            !branch.is_empty(),
            "expected non-empty git branch for Aexus-Code repo"
        );
    }

    #[test]
    fn cursor_status_default_values_match_vscode() {
        let status = CursorStatus::default();
        assert_eq!(status.line, 1);
        assert_eq!(status.col, 1);
        assert_eq!(status.language, "Plain Text");
        assert_eq!(status.encoding, "UTF-8");
        assert_eq!(status.eol, "LF");
        assert!(status.git_branch.is_empty());
    }
}
