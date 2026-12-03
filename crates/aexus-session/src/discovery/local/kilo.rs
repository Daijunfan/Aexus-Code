use std::collections::HashMap;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use aexus_contract::EngineKind;
use serde_json::Value;

use super::cline::{
    cline_session_turn_open, discover_cline_open_turn_sessions, discover_cline_sessions_in,
};
use super::opencode::{
    discover_opencode_like_db, discover_opencode_like_open_turn_sessions,
    opencode_like_session_turn_open,
};
use super::{
    CachedKiloCli, DiscoveredSession, KILO_CLI_CACHE_TTL, KILO_CLI_TIMEOUT, MAX_OPENCODE_ROWS,
    MAX_TITLE_CHARS, default_home_cwd, discovery_cache, first_line_truncated, now_ms,
    parse_json_timestamp_ms, resolve_opencode_like_db_path, short_id,
};
use crate::discovery::cwd_matches_project;

const MAX_KILO_CLI_STDOUT_BYTES: u64 = 8 * 1024 * 1024;
const KILO_EXT_ID: &str = "kilocode.kilo-code";

fn rebrand_cline_like_to_kilo(mut sess: DiscoveredSession) -> DiscoveredSession {
    sess.engine = EngineKind::Kilo;
    let generic_cline = format!("Cline Session {}", short_id(&sess.external_session_id));
    if sess.title == generic_cline {
        sess.title = format!("Kilo Session {}", short_id(&sess.external_session_id));
    }
    sess
}

fn merge_kilo_sessions(target: &mut HashMap<String, DiscoveredSession>, incoming: Vec<DiscoveredSession>) {
    for sess in incoming {
        match target.get(&sess.external_session_id) {
            Some(existing) if existing.updated_at_ms >= sess.updated_at_ms => {}
            _ => {
                target.insert(sess.external_session_id.clone(), sess);
            }
        }
    }
}

/// Returns standard VS Code / Cursor / Antigravity / Aexus-Code `globalStorage/kilocode.kilo-code`
/// directories under `home` so Kilo extension sessions are discovered alongside `~/.local/share/kilo/kilo.db`.
pub(crate) fn default_kilo_extension_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::with_capacity(10);
    let mut push_unique = |p: PathBuf| {
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    };

    if let Some(custom) = std::env::var_os("KILO_DIR").filter(|s| !s.is_empty()) {
        push_unique(PathBuf::from(custom));
        return dirs;
    }

    push_unique(
        home.join(".aexus-code")
            .join("exthost-storage")
            .join("global")
            .join(KILO_EXT_ID),
    );
    push_unique(home.join(".kilocode").join("data"));
    push_unique(home.join(".kilocode"));

    #[cfg(target_os = "macos")]
    {
        let app_support = home.join("Library").join("Application Support");
        for host_app in ["Code", "Cursor", "Antigravity", "VSCodium", "Windsurf"] {
            push_unique(
                app_support
                    .join(host_app)
                    .join("User")
                    .join("globalStorage")
                    .join(KILO_EXT_ID),
            );
        }
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|s| !s.is_empty()) {
            let roaming = PathBuf::from(appdata);
            for host_app in ["Code", "Cursor", "Antigravity", "VSCodium"] {
                push_unique(
                    roaming
                        .join(host_app)
                        .join("User")
                        .join("globalStorage")
                        .join(KILO_EXT_ID),
                );
            }
        }
        let fallback_roaming = home.join("AppData").join("Roaming");
        for host_app in ["Code", "Cursor", "Antigravity", "VSCodium"] {
            push_unique(
                fallback_roaming
                    .join(host_app)
                    .join("User")
                    .join("globalStorage")
                    .join(KILO_EXT_ID),
            );
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|s| !s.is_empty()) {
            let xdg_root = PathBuf::from(xdg);
            for host_app in ["Code", "Cursor", "Antigravity", "VSCodium"] {
                push_unique(
                    xdg_root
                        .join(host_app)
                        .join("User")
                        .join("globalStorage")
                        .join(KILO_EXT_ID),
                );
            }
        }
        let dot_config = home.join(".config");
        for host_app in ["Code", "Cursor", "Antigravity", "VSCodium"] {
            push_unique(
                dot_config
                    .join(host_app)
                    .join("User")
                    .join("globalStorage")
                    .join(KILO_EXT_ID),
            );
        }
        for remote_srv in [".vscode-server", ".cursor-server"] {
            push_unique(
                home.join(remote_srv)
                    .join("data")
                    .join("User")
                    .join("globalStorage")
                    .join(KILO_EXT_ID),
            );
        }
    }

    dirs
}

/// Discovers Kilo sessions stored inside a VS Code / Cursor `globalStorage/kilocode.kilo-code`
/// directory (supporting both embedded `kilo.db` SQLite and Cline/Roo-compatible `tasks/<id>/` JSON).
pub fn discover_kilo_extension_sessions_in(
    storage_dir: &Path,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    if !storage_dir.is_dir() {
        return Vec::new();
    }
    let mut deduped: HashMap<String, DiscoveredSession> = HashMap::new();
    let embedded_db = storage_dir.join("kilo.db");
    if embedded_db.is_file() {
        merge_kilo_sessions(
            &mut deduped,
            discover_opencode_like_db(&embedded_db, EngineKind::Kilo, project_cwd),
        );
    }
    let task_sessions: Vec<DiscoveredSession> =
        discover_cline_sessions_in(storage_dir, project_cwd)
            .into_iter()
            .map(rebrand_cline_like_to_kilo)
            .collect();
    merge_kilo_sessions(&mut deduped, task_sessions);

    let mut out: Vec<DiscoveredSession> = deduped.into_values().collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out.truncate(MAX_OPENCODE_ROWS);
    out
}

fn is_default_user_kilo_db_path(db_path: &Path) -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let default_db = resolve_opencode_like_db_path(&home, "kilo", "kilo.db");
    (db_path == default_db).then_some(home)
}

pub fn discover_kilo_sessions_in(
    db_path: &Path,
    project_cwd: Option<&str>,
    allow_cli_fallback: bool,
) -> Vec<DiscoveredSession> {
    if db_path.is_dir() {
        return discover_kilo_extension_sessions_in(db_path, project_cwd);
    }

    let mut deduped: HashMap<String, DiscoveredSession> = HashMap::new();
    let has_primary_db = db_path.is_file();
    if has_primary_db {
        merge_kilo_sessions(
            &mut deduped,
            discover_opencode_like_db(db_path, EngineKind::Kilo, project_cwd),
        );
    }

    // Also include VS Code / Cursor / Antigravity `globalStorage/kilocode.kilo-code` stores when
    // querying the user's default Kilo store path.
    if let Some(home) = is_default_user_kilo_db_path(db_path) {
        for ext_dir in default_kilo_extension_dirs(&home) {
            if ext_dir.is_dir() {
                merge_kilo_sessions(
                    &mut deduped,
                    discover_kilo_extension_sessions_in(&ext_dir, project_cwd),
                );
            }
        }
    }

    if !has_primary_db && allow_cli_fallback {
        merge_kilo_sessions(&mut deduped, discover_kilo_via_cli(project_cwd));
    }

    let mut out: Vec<DiscoveredSession> = deduped.into_values().collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out.truncate(MAX_OPENCODE_ROWS);
    out
}

/// Returns `true` if `session_id` in Kilo's SQLite store (`kilo.db`) or VS Code/Cursor extension
/// task directory currently has an open turn.
#[allow(dead_code)]
pub(crate) fn kilo_session_turn_open(db_or_source_path: &Path, session_id: &str) -> bool {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return false;
    }
    if db_or_source_path.is_dir() {
        let embedded_db = db_or_source_path.join("kilo.db");
        if embedded_db.is_file() && opencode_like_session_turn_open(&embedded_db, trimmed) {
            return true;
        }
        return cline_session_turn_open(db_or_source_path, trimmed);
    }
    if db_or_source_path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        return cline_session_turn_open(db_or_source_path, trimmed);
    }
    if db_or_source_path.is_file() && opencode_like_session_turn_open(db_or_source_path, trimmed) {
        return true;
    }
    if let Some(home) = is_default_user_kilo_db_path(db_or_source_path) {
        for ext_dir in default_kilo_extension_dirs(&home) {
            if ext_dir.is_dir() {
                for rel in ["tasks", "sessions", "data/tasks", "data/sessions"] {
                    let task_dir = ext_dir.join(rel).join(trimmed);
                    if task_dir.is_dir() && cline_session_turn_open(&task_dir, trimmed) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Discovers all top-level, unarchived Kilo sessions in `db_path` (and default VS Code/Cursor
/// `globalStorage/kilocode.kilo-code` stores when applicable) whose turn is currently open.
#[allow(dead_code)]
pub(crate) fn discover_kilo_open_turn_sessions(db_path: &Path) -> Vec<DiscoveredSession> {
    let mut deduped: HashMap<String, DiscoveredSession> = HashMap::new();
    if db_path.is_dir() {
        let embedded_db = db_path.join("kilo.db");
        if embedded_db.is_file() {
            merge_kilo_sessions(
                &mut deduped,
                discover_opencode_like_open_turn_sessions(&embedded_db, EngineKind::Kilo),
            );
        }
        merge_kilo_sessions(
            &mut deduped,
            discover_cline_open_turn_sessions(db_path)
                .into_iter()
                .map(rebrand_cline_like_to_kilo)
                .collect(),
        );
    } else {
        if db_path.is_file() {
            merge_kilo_sessions(
                &mut deduped,
                discover_opencode_like_open_turn_sessions(db_path, EngineKind::Kilo),
            );
        }
        if let Some(home) = is_default_user_kilo_db_path(db_path) {
            for ext_dir in default_kilo_extension_dirs(&home) {
                if ext_dir.is_dir() {
                    let embedded_db = ext_dir.join("kilo.db");
                    if embedded_db.is_file() {
                        merge_kilo_sessions(
                            &mut deduped,
                            discover_opencode_like_open_turn_sessions(&embedded_db, EngineKind::Kilo),
                        );
                    }
                    merge_kilo_sessions(
                        &mut deduped,
                        discover_cline_open_turn_sessions(&ext_dir)
                            .into_iter()
                            .map(rebrand_cline_like_to_kilo)
                            .collect(),
                    );
                }
            }
        }
    }
    let mut out: Vec<DiscoveredSession> = deduped.into_values().collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
    out
}

fn kill_kilo_child_group(child: &mut std::process::Child) {
    #[cfg(unix)]
    if let Ok(pid_i32) = libc::pid_t::try_from(child.id())
        && pid_i32 > 1
    {
        // SAFETY: `process_group(0)` made `pid_i32` the process-group leader (`> 1`).
        unsafe {
            let rc = libc::kill(-pid_i32, libc::SIGKILL);
            if rc != 0 {
                libc::kill(pid_i32, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn cache_empty_kilo_cli() {
    if let Ok(mut guard) = discovery_cache().lock() {
        guard.kilo_cli = Some(CachedKiloCli {
            fetched_at: Instant::now(),
            sessions: Vec::new(),
        });
    }
}

fn discover_kilo_via_cli(project_cwd: Option<&str>) -> Vec<DiscoveredSession> {
    if let Ok(guard) = discovery_cache().lock()
        && let Some(ref cached) = guard.kilo_cli
        && cached.fetched_at.elapsed() < KILO_CLI_CACHE_TTL
    {
        return cached
            .sessions
            .iter()
            .filter(|s| cwd_matches_project(&s.cwd, project_cwd))
            .cloned()
            .collect();
    }

    let Some(kilo_bin) = crate::discovery::resolve_binary("kilo") else {
        cache_empty_kilo_cli();
        return Vec::new();
    };

    let mut cmd = Command::new(kilo_bin);
    cmd.args(["session", "list", "--all", "--format", "json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env_remove("CLAUDECODE")
        .env("PATH", crate::discovery::augmented_path_env())
        .env("CI", "1")
        .env("NONINTERACTIVE", "1")
        .env("TERM", "dumb")
        .env("NO_COLOR", "1")
        .env("BROWSER", "false")
        .env("SSH_ASKPASS", "")
        .env("SSH_ASKPASS_REQUIRE", "never")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .env("DISABLE_AUTOUPDATER", "1");
    for (pk, pv) in crate::discovery::subprocess_proxy_env() {
        cmd.env(pk, pv);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let Ok(mut child) = cmd.spawn() else {
        cache_empty_kilo_cli();
        return Vec::new();
    };

    let stdout_pipe = child.stdout.take();
    let (stdout_tx, stdout_rx) = mpsc::sync_channel::<Vec<u8>>(1);
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(out) = stdout_pipe {
            let _ = out.take(MAX_KILO_CLI_STDOUT_BYTES).read_to_end(&mut buf);
        }
        let _ = stdout_tx.send(buf);
    });

    let deadline = Instant::now() + KILO_CLI_TIMEOUT;
    let exited_ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    kill_kilo_child_group(&mut child);
                    cache_empty_kilo_cli();
                    return Vec::new();
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                kill_kilo_child_group(&mut child);
                cache_empty_kilo_cli();
                return Vec::new();
            }
        }
    };

    if !exited_ok {
        cache_empty_kilo_cli();
        return Vec::new();
    }
    // Bounded receive guarantees we never deadlock if a detached background daemon inherited fd 1.
    let Ok(stdout_bytes) = stdout_rx.recv_timeout(Duration::from_millis(250)) else {
        cache_empty_kilo_cli();
        return Vec::new();
    };
    let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(&stdout_bytes) else {
        cache_empty_kilo_cli();
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        if id.trim().is_empty() {
            continue;
        }
        if item
            .get("parentID")
            .or_else(|| item.get("parent_id"))
            .and_then(Value::as_str)
            .is_some_and(|p| !p.trim().is_empty())
        {
            continue;
        }
        let cwd = item
            .get("directory")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(default_home_cwd);
        let title = item
            .get("title")
            .and_then(Value::as_str)
            .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("Kilo Session {}", short_id(id)));
        let created = item
            .get("created")
            .or_else(|| item.pointer("/time/created"))
            .and_then(parse_json_timestamp_ms)
            .unwrap_or_else(now_ms);
        let updated = item
            .get("updated")
            .or_else(|| item.pointer("/time/updated"))
            .and_then(parse_json_timestamp_ms)
            .unwrap_or(created);
        out.push(DiscoveredSession {
            engine: EngineKind::Kilo,
            external_session_id: id.to_owned(),
            title,
            cwd,
            created_at_ms: created,
            updated_at_ms: updated,
            source_path: None,
        });
    }
    if let Ok(mut guard) = discovery_cache().lock() {
        guard.kilo_cli = Some(CachedKiloCli {
            fetched_at: Instant::now(),
            sessions: out.clone(),
        });
    }
    out.into_iter()
        .filter(|s| cwd_matches_project(&s.cwd, project_cwd))
        .collect()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use rusqlite::Connection;

    use super::*;
    use crate::discovery::local::{HistoryRole, load_discovered_history, test_temp_dir};

    #[test]
    fn kilo_db_discovery_and_open_turn_detection() {
        let root = test_temp_dir("kilo-db");
        let db_path = root.join("kilo.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (
                id TEXT PRIMARY KEY,
                directory TEXT,
                title TEXT,
                time_created INTEGER,
                time_updated INTEGER,
                time_compacting INTEGER,
                time_archived INTEGER,
                parent_id TEXT
            );
            CREATE TABLE message (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL,
                data TEXT NOT NULL
            );",
        )
        .unwrap();

        conn.execute(
            "INSERT INTO session VALUES ('k-run', '/tmp/kilo-proj', 'Running Kilo', 1700000001000, 1700000002000, NULL, NULL, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message VALUES ('km1', 'k-run', 1700000002000, 1700000002000, '{\"role\":\"user\",\"time\":{\"created\":1700000002000}}')",
            [],
        )
        .unwrap();
        drop(conn);

        let found = discover_kilo_sessions_in(&db_path, Some("/tmp/kilo-proj"), false);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Kilo);
        assert!(kilo_session_turn_open(&db_path, "k-run"));
        assert_eq!(discover_kilo_open_turn_sessions(&db_path).len(), 1);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn kilo_vscode_cursor_global_storage_tasks_discover_and_load_history() {
        let home = test_temp_dir("kilo-global-storage");
        let ext_dirs = default_kilo_extension_dirs(&home);
        assert!(
            ext_dirs
                .iter()
                .any(|p| p.to_string_lossy().contains("Code") && p.ends_with(KILO_EXT_ID))
        );
        assert!(
            ext_dirs
                .iter()
                .any(|p| p.to_string_lossy().contains("Cursor") && p.ends_with(KILO_EXT_ID))
        );

        let cursor_kilo = home
            .join("Cursor")
            .join("User")
            .join("globalStorage")
            .join(KILO_EXT_ID);
        let task_dir = cursor_kilo.join("tasks").join("1776000123");
        fs::create_dir_all(&task_dir).unwrap();
        let ui_path = task_dir.join("ui_messages.json");
        fs::write(
            &ui_path,
            serde_json::json!([
                {
                    "ts": 1_776_000_123_000_i64,
                    "type": "say",
                    "say": "task",
                    "text": "<task>Refactor Cursor Kilo task</task>\n<environment_details>\n# Current Working Directory (/tmp/kilo-cursor)\n</environment_details>"
                },
                {
                    "ts": 1_776_000_124_000_i64,
                    "type": "say",
                    "say": "api_req_started",
                    "text": "{}"
                }
            ])
            .to_string(),
        )
        .unwrap();

        let found = discover_kilo_sessions_in(&cursor_kilo, Some("/tmp/kilo-cursor"), false);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].engine, EngineKind::Kilo);
        assert_eq!(found[0].title, "Refactor Cursor Kilo task");
        assert!(kilo_session_turn_open(&ui_path, "1776000123"));
        assert_eq!(discover_kilo_open_turn_sessions(&cursor_kilo).len(), 1);

        let hist =
            load_discovered_history(EngineKind::Kilo, "1776000123", Some(&ui_path)).unwrap();
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0].role, HistoryRole::User);
        assert_eq!(hist[0].text, "Refactor Cursor Kilo task");

        let _ = fs::remove_dir_all(&home);
    }
}
