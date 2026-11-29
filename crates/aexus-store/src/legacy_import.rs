use std::path::{Path, PathBuf};

use aexus_contract::{HostId, HostSource, HostSpec, OsKind, ResourceId, WorkspaceId};
use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::error::StoreResult;
use crate::models::WorkspaceRecord;
use crate::store::AexusStore;

pub const LEGACY_IMPORT_DONE_KEY: &str = "legacy_import_v1_done";

const ALLOWED_EXACT_KEYS: &[&str] = &[
    "aexus.ade.projects",
    "aexus.ade.selectedProject",
    "aexus.ade.selectedProjectId",
    "aexus.ideSessions.customTitles",
    "aexus.ideSessions.engineOrder",
    "aexus.ideSessions.sessionOrder",
    "aexus.terminal.gridLayouts",
    "aexus.terminal.sshProjects",
];

const ALLOWED_PREFIXES: &[&str] = &["aexus.themeToggle."];

/// Summary of what was imported during a legacy migration run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacyImportReport {
    pub already_done: bool,
    pub hosts_imported: usize,
    pub workspaces_imported: usize,
    pub prefs_imported: usize,
}

/// Returns the platform-default legacy Aexus Code user data directory:
/// - macOS: `~/Library/Application Support/Aexus Code`
/// - Windows: `%APPDATA%/Aexus Code`
/// - Linux/other: `~/.config/Aexus Code`
pub fn default_legacy_app_support_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        dirs::home_dir().map(|h| h.join("Library").join("Application Support").join("Aexus Code"))
    }
    #[cfg(target_os = "windows")]
    {
        dirs::config_dir().map(|c| c.join("Aexus Code"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        dirs::config_dir().map(|c| c.join("Aexus Code"))
    }
}

pub fn is_allowed_legacy_state_key(key: &str) -> bool {
    ALLOWED_EXACT_KEYS.contains(&key)
        || ALLOWED_PREFIXES.iter().any(|prefix| key.starts_with(prefix))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyCloudHost {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    alias: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default, alias = "hostname")]
    host_name: Option<String>,
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    user: Option<String>,
    #[serde(default, alias = "identity_file")]
    identity_file: Option<String>,
    #[serde(default)]
    os: Option<String>,
    #[serde(default, alias = "default_dir", alias = "defaultDir")]
    default_directory: Option<String>,
    #[serde(default, alias = "proxy_jump")]
    proxy_jump: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum LegacyCloudHostsFile {
    Array(Vec<LegacyCloudHost>),
    Wrapped { hosts: Vec<LegacyCloudHost> },
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum LegacyProjectEntry {
    Uri(String),
    Object {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        uri: Option<String>,
        #[serde(default)]
        root: Option<String>,
        #[serde(default)]
        path: Option<String>,
        #[serde(default)]
        host: Option<String>,
    },
}

impl LegacyCloudHost {
    fn into_host_spec(self) -> Option<HostSpec> {
        let alias = self
            .alias
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.name.as_ref().filter(|s| !s.trim().is_empty()).cloned())
            .or_else(|| self.host_name.as_ref().filter(|s| !s.trim().is_empty()).cloned())?;

        let hostname = self
            .host_name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| alias.clone());

        let name = self
            .name
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| alias.clone());

        let id = self
            .id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| alias.clone());

        let port = match self.port {
            Some(p) if p > 0 => p,
            _ => 22,
        };

        let os = self
            .os
            .as_deref()
            .map(OsKind::detect_from_hint)
            .unwrap_or(OsKind::Unknown);

        Some(HostSpec {
            id: HostId::new(id),
            alias,
            name,
            hostname,
            port,
            user: self.user.filter(|s| !s.trim().is_empty()),
            identity_file: self.identity_file.filter(|s| !s.trim().is_empty()),
            os,
            default_dir: self.default_directory.filter(|s| !s.trim().is_empty()),
            source: HostSource::LegacyImport,
            proxy_jump: self.proxy_jump.filter(|s| !s.trim().is_empty()),
        })
    }
}

pub(crate) fn run_legacy_import_from_dir(
    store: &AexusStore,
    legacy_dir: Option<&Path>,
) -> StoreResult<LegacyImportReport> {
    if let Some(done) = store.get_pref::<bool>(LEGACY_IMPORT_DONE_KEY)?
        && done
    {
        return Ok(LegacyImportReport {
            already_done: true,
            ..Default::default()
        });
    }

    let mut report = LegacyImportReport::default();

    if let Some(dir) = legacy_dir
        && dir.exists()
    {
        report.hosts_imported = import_cloud_hosts_json(store, &dir.join("cloud-hosts.json"))?;

        let vscdb_path = dir.join("User").join("globalStorage").join("state.vscdb");
        let (ws_count, pref_count) = import_state_vscdb(store, &vscdb_path)?;
        report.workspaces_imported = ws_count;
        report.prefs_imported = pref_count;
    }

    store.set_pref(LEGACY_IMPORT_DONE_KEY, &true)?;
    Ok(report)
}

fn import_cloud_hosts_json(store: &AexusStore, path: &Path) -> StoreResult<usize> {
    if !path.is_file() {
        return Ok(0);
    }

    let raw = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) => {
            warn!(path = %path.display(), error = %err, "failed to read legacy cloud-hosts.json");
            return Ok(0);
        }
    };

    let parsed: LegacyCloudHostsFile = match serde_json::from_str(&raw) {
        Ok(val) => val,
        Err(err) => {
            warn!(path = %path.display(), error = %err, "failed to parse legacy cloud-hosts.json");
            return Ok(0);
        }
    };

    let entries = match parsed {
        LegacyCloudHostsFile::Array(v) => v,
        LegacyCloudHostsFile::Wrapped { hosts } => hosts,
    };

    let mut imported = 0usize;
    for entry in entries {
        if let Some(spec) = entry.into_host_spec()
            && store.insert_cloud_host_if_absent(&spec)?
        {
            imported += 1;
        }
    }

    Ok(imported)
}

fn import_state_vscdb(store: &AexusStore, vscdb_path: &Path) -> StoreResult<(usize, usize)> {
    if !vscdb_path.is_file() {
        return Ok((0, 0));
    }

    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(vscdb_path, flags) {
        Ok(c) => c,
        Err(err) => {
            warn!(path = %vscdb_path.display(), error = %err, "failed to open legacy state.vscdb");
            return Ok((0, 0));
        }
    };

    let _ = conn.execute_batch("PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;");

    let sql = "SELECT key, value FROM ItemTable WHERE key IN (
        'aexus.ade.projects',
        'aexus.ade.selectedProject',
        'aexus.ade.selectedProjectId',
        'aexus.ideSessions.customTitles',
        'aexus.ideSessions.engineOrder',
        'aexus.ideSessions.sessionOrder',
        'aexus.terminal.gridLayouts',
        'aexus.terminal.sshProjects'
    ) OR key LIKE 'aexus.themeToggle.%'";

    let mut stmt = match conn.prepare(sql) {
        Ok(s) => s,
        Err(err) => {
            warn!(path = %vscdb_path.display(), error = %err, "legacy state.vscdb missing ItemTable");
            return Ok((0, 0));
        }
    };

    let rows = stmt.query_map([], |row| {
        let key: String = row.get(0)?;
        let value: String = row.get(1)?;
        Ok((key, value))
    })?;

    let mut workspaces_imported = 0usize;
    let mut prefs_imported = 0usize;

    for row_res in rows {
        let (key, raw_value) = match row_res {
            Ok(pair) => pair,
            Err(_) => continue,
        };

        // Defense-in-depth allowlist check: never import orchestration/whiteboard/ticket keys.
        if !is_allowed_legacy_state_key(&key) {
            continue;
        }

        if key == "aexus.ade.projects" {
            workspaces_imported += import_legacy_projects(store, &raw_value)?;
        }

        let value_json = normalize_json_value(&raw_value);
        store.set_pref_raw(&key, &value_json)?;
        prefs_imported += 1;
    }

    Ok((workspaces_imported, prefs_imported))
}

fn import_legacy_projects(store: &AexusStore, raw_value: &str) -> StoreResult<usize> {
    let entries: Vec<LegacyProjectEntry> = match serde_json::from_str(raw_value) {
        Ok(v) => v,
        Err(_) => return Ok(0),
    };

    let now_ms = Utc::now().timestamp_millis();
    let mut imported = 0usize;

    for (idx, entry) in entries.into_iter().enumerate() {
        if let Some(ws) = parse_project_entry(entry, idx as i64, now_ms)
            && store.insert_workspace_if_absent(&ws)?
        {
            imported += 1;
        }
    }

    Ok(imported)
}

fn parse_project_entry(
    entry: LegacyProjectEntry,
    sort_order: i64,
    now_ms: i64,
) -> Option<WorkspaceRecord> {
    match entry {
        LegacyProjectEntry::Uri(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return None;
            }
            let resource = parse_resource_or_local(trimmed);
            let name = basename_for_path(&resource.path);
            Some(WorkspaceRecord {
                id: WorkspaceId::new(resource.to_uri()),
                name,
                host: resource.host,
                path: resource.path,
                sort_order,
                collapsed: false,
                created_at: now_ms,
                updated_at: now_ms,
            })
        }
        LegacyProjectEntry::Object {
            id,
            name,
            uri,
            root,
            path,
            host,
        } => {
            let resource = if let Some(u) = uri.or(root).filter(|s| !s.trim().is_empty()) {
                parse_resource_or_local(u.trim())
            } else if let Some(p) = path.filter(|s| !s.trim().is_empty()) {
                let host_id = host
                    .filter(|h| !h.trim().is_empty())
                    .map(HostId::new)
                    .unwrap_or_else(HostId::local);
                ResourceId::new(host_id, p)
            } else {
                return None;
            };

            let ws_name = name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| basename_for_path(&resource.path));
            let canonical_uri = resource.to_uri();
            let ws_id = match id.filter(|s| !s.trim().is_empty()) {
                Some(raw_id) => {
                    let trimmed_id = raw_id.trim();
                    if ResourceId::from_uri(trimmed_id).ok().as_ref() == Some(&resource) {
                        canonical_uri
                    } else {
                        trimmed_id.to_owned()
                    }
                }
                None => canonical_uri,
            };

            Some(WorkspaceRecord {
                id: WorkspaceId::new(ws_id),
                name: ws_name,
                host: resource.host,
                path: resource.path,
                sort_order,
                collapsed: false,
                created_at: now_ms,
                updated_at: now_ms,
            })
        }
    }
}

fn parse_resource_or_local(raw: &str) -> ResourceId {
    ResourceId::from_uri(raw).unwrap_or_else(|_| ResourceId::local(raw))
}

fn basename_for_path(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_owned()
}

fn normalize_json_value(raw: &str) -> String {
    if serde_json::from_str::<serde_json::Value>(raw).is_ok() {
        raw.to_owned()
    } else {
        serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_owned())
    }
}
