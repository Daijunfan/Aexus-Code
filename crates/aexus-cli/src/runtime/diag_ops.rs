use std::path::PathBuf;
use std::time::{Duration, Instant};

use aexus_contract::{IpcCommand, SessionState};
use aexus_session::{SessionListFilter, engine_doctor, resolve_binary};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};

use crate::ipc::IpcClient;

use super::{AexusRuntime, current_rss_bytes};

impl AexusRuntime {
    pub(super) async fn exec_diag(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            IpcCommand::DiagMetrics => self.exec_diag_metrics().await,
            IpcCommand::DiagDoctor => self.exec_diag_doctor().await,
            other => Err(format!("unhandled diag command: {other:?}")),
        }
    }

    async fn exec_diag_metrics(&self) -> Result<Value, String> {
        self.wait_for_initial_discovery().await;
        let open_docs = self.docs.tab_count();
        let (shell_terminals, agent_ptys) = {
            let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
            (reg.list_shells().len(), reg.list_agent_sessions().len())
        };
        let all_sessions = self
            .sessions
            .list_filtered(SessionListFilter {
                include_hidden: true,
                ..Default::default()
            })
            .await;
        let total_sessions = all_sessions.len();
        let hidden_sessions = all_sessions.iter().filter(|s| s.hidden).count();
        let active_headless_turns = all_sessions
            .iter()
            .filter(|s| s.state == SessionState::Running)
            .count();
        let workspaces = self
            .workspaces
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        let hosts = self.remote.list_hosts().len();
        let socket_path = self.socket_path();

        let (db_path_str, db_size_bytes, wal_size_bytes) = match self.store.path() {
            Some(p) => {
                let db_size = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
                let mut wal_os = p.as_os_str().to_os_string();
                wal_os.push("-wal");
                let wal_size = std::fs::metadata(PathBuf::from(wal_os))
                    .map(|m| m.len())
                    .unwrap_or(0);
                (Some(p.to_string_lossy().into_owned()), db_size, wal_size)
            }
            None => (None, 0, 0),
        };

        Ok(json!({
            "pid": std::process::id(),
            "uptime_ms": self.started_at.elapsed().as_millis() as u64,
            "rss_bytes": current_rss_bytes(),
            "open_docs": open_docs,
            "shell_terminals": shell_terminals,
            "agent_ptys": agent_ptys,
            "active_headless_turns": active_headless_turns,
            "total_sessions": total_sessions,
            "hidden_sessions": hidden_sessions,
            "workspaces": workspaces,
            "hosts": hosts,
            "db_path": db_path_str,
            "db_size_bytes": db_size_bytes,
            "wal_size_bytes": wal_size_bytes,
            "ipc_socket_path": socket_path,
        }))
    }

    async fn exec_diag_doctor(&self) -> Result<Value, String> {
        // 1. SQLite WAL integrity check (`PRAGMA quick_check`).
        let schema_version = self.store.schema_version().unwrap_or(0);
        let journal_mode = self
            .store
            .journal_mode()
            .unwrap_or_else(|_| "unknown".to_owned());
        let db_path = self.store.path().map(ToOwned::to_owned);
        let (sqlite_ok, quick_check_result) = match db_path.clone() {
            Some(p) => tokio::task::spawn_blocking(move || run_sqlite_quick_check(&p))
                .await
                .unwrap_or((false, "quick_check task failed".to_owned())),
            None => (schema_version >= 2, "ok (in-memory)".to_owned()),
        };

        // 2. IPC socket liveness & roundtrip latency check.
        let socket_path = self.socket_path();
        let ipc_alive = IpcClient::is_alive(&socket_path).await;
        let ipc_latency_ms = if ipc_alive {
            let started = Instant::now();
            match tokio::time::timeout(
                Duration::from_millis(500),
                IpcClient::send(&socket_path, IpcCommand::AppPing),
            )
            .await
            {
                Ok(Ok(resp)) if resp.ok => Some(started.elapsed().as_millis() as u64),
                _ => None,
            }
        } else {
            None
        };

        // 3. SSH binary check.
        let ssh_path = tokio::task::spawn_blocking(|| resolve_binary("ssh"))
            .await
            .ok()
            .flatten()
            .map(|p| p.to_string_lossy().into_owned());

        // 4. All 8 coding agent engines via `engine_doctor`.
        let engines = engine_doctor(None).await;
        let installed_engines = engines.iter().filter(|e| e.installed).count();

        Ok(json!({
            "ok": sqlite_ok && ssh_path.is_some(),
            "sqlite": {
                "ok": sqlite_ok,
                "path": db_path.map(|p| p.to_string_lossy().into_owned()),
                "schema_version": schema_version,
                "journal_mode": journal_mode,
                "quick_check": quick_check_result,
            },
            "ipc": {
                "socket_path": socket_path,
                "alive": ipc_alive,
                "latency_ms": ipc_latency_ms,
            },
            "ssh": {
                "available": ssh_path.is_some(),
                "binary_path": ssh_path,
            },
            "engines_installed": installed_engines,
            "engines_total": engines.len(),
            "engines": engines,
        }))
    }
}

fn run_sqlite_quick_check(path: &std::path::Path) -> (bool, String) {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if let Ok(conn) = Connection::open_with_flags(path, flags)
        && let Ok(res) = conn.query_row("PRAGMA quick_check;", [], |row| row.get::<_, String>(0))
    {
        return (res.eq_ignore_ascii_case("ok"), res);
    }
    let raw = path.to_string_lossy().replace('\\', "/");
    let encoded = raw
        .replace('%', "%25")
        .replace('?', "%3f")
        .replace('#', "%23")
        .replace(' ', "%20");
    let uri = if encoded.starts_with('/') {
        format!("file:{encoded}?mode=ro&immutable=1")
    } else {
        format!("file:///{encoded}?mode=ro&immutable=1")
    };
    let uri_flags =
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(&uri, uri_flags) {
        Ok(c) => c,
        Err(err) => return (false, format!("open failed: {err}")),
    };
    match conn.query_row("PRAGMA quick_check;", [], |row| row.get::<_, String>(0)) {
        Ok(res) => (res.eq_ignore_ascii_case("ok"), res),
        Err(err) => (false, format!("quick_check error: {err}")),
    }
}
