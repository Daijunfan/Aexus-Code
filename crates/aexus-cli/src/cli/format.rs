use aexus_contract::IpcCommand;
use serde_json::Value;

use super::format_tables::{
    bool_field, fmt_duration_ms, format_active_sessions_table, format_editor_tabs,
    format_engine_doctor, format_engine_list, format_engine_models, format_engine_probe,
    format_files_table, format_host_table, format_jump_table, format_search_table,
    format_session_table, format_surface_table, format_terminal_table, format_workspace_table,
    short_id, str_field, truncate, u64_field,
};

/// Formats any command output for stdout:
/// - `json_mode == true`: strict compact single-line JSON.
/// - `json_mode == false`: crisp human-readable tables, status cards, or single-line summaries
///   (NEVER raw pretty-printed JSON dumps!).
pub fn format_output(cmd: Option<&IpcCommand>, value: &Value, json_mode: bool) -> String {
    if json_mode {
        return serde_json::to_string(value).unwrap_or_else(|_| value.to_string());
    }
    if let Some(s) = value.as_str() {
        return s.to_owned();
    }
    if let Some(ipc) = cmd
        && let Some(formatted) = format_for_command(ipc, value)
    {
        return formatted;
    }
    format_generic_human(value)
}

fn format_for_command(cmd: &IpcCommand, value: &Value) -> Option<String> {
    match cmd {
        IpcCommand::AppPing => Some(format!(
            "pong  pid={}  version={}  uptime={}  socket={}",
            u64_field(value, "pid"),
            str_field(value, "version"),
            fmt_duration_ms(u64_field(value, "uptime_ms")),
            str_field(value, "socket_path"),
        )),
        IpcCommand::AppStatus => Some(format_app_status(value)),
        IpcCommand::AppInspect { .. } => Some(format_app_inspect(value)),
        IpcCommand::AppSetZoom { .. } => Some(format!(
            "Zoom set to {}%",
            u64_field(value, "zoom_percent")
        )),
        IpcCommand::AppFocus { .. } => Some(format!(
            "Focused panel: {}",
            value
                .get("focused_panel")
                .and_then(Value::as_str)
                .unwrap_or("editor")
        )),
        IpcCommand::AppSetMode { .. } | IpcCommand::AppToggleMode => Some(format!(
            "Workbench mode: {}",
            str_field(value, "mode").to_ascii_uppercase()
        )),
        IpcCommand::AppSetTheme { .. } | IpcCommand::AppToggleTheme => {
            Some(format!("Theme: {}", str_field(value, "theme")))
        }
        IpcCommand::AppQuit => Some("Quit requested.".to_owned()),

        IpcCommand::WorkspaceList | IpcCommand::WorkspaceReorder { .. } => {
            Some(format_workspace_table(value))
        }
        IpcCommand::WorkspaceOpen { .. }
        | IpcCommand::WorkspaceSelect { .. }
        | IpcCommand::WorkspaceRename { .. } => Some(format!(
            "Workspace {} ({}) -> {}",
            str_field(value, "name"),
            short_id(str_field(value, "id")),
            value
                .get("root")
                .and_then(|r| r.get("path"))
                .and_then(Value::as_str)
                .unwrap_or(""),
        )),
        IpcCommand::WorkspaceClose { .. } => Some(format!(
            "Removed workspace {} ({})",
            str_field(value, "name"),
            short_id(str_field(value, "id")),
        )),
        IpcCommand::WorkspaceFocus { .. } => {
            let focused = value
                .get("focused_workspace_id")
                .and_then(Value::as_str)
                .unwrap_or("none (multi-root)");
            Some(format!("Focused workspace: {focused}"))
        }
        IpcCommand::WorkspaceSetCollapsed { .. } => Some(format!(
            "Workspace {} collapsed={}",
            short_id(str_field(value, "workspace_id")),
            bool_field(value, "collapsed"),
        )),
        IpcCommand::WorkspaceGitStatus { .. } => Some(format_git_status(value)),
        IpcCommand::WorkspaceListFiles { .. } | IpcCommand::HostListFiles { .. } => {
            Some(format_files_table(value))
        }
        IpcCommand::WorkspaceSearch { .. } => Some(format_search_table(value)),
        IpcCommand::WorkspaceOmniJump { .. } => Some(format_jump_table(value)),

        IpcCommand::EditorListTabs => Some(format_editor_tabs(value)),
        IpcCommand::EditorRead { .. } | IpcCommand::HostReadFile { .. } => {
            Some(str_field(value, "content").to_owned())
        }
        IpcCommand::EditorClose { .. } => Some(format!(
            "Closed document {}",
            short_id(str_field(value, "document_id"))
        )),
        IpcCommand::EditorCloseAll => Some(format!(
            "Closed {} editor tab(s).",
            u64_field(value, "closed_count")
        )),

        IpcCommand::HostList => Some(format_host_table(value)),
        IpcCommand::HostExec { .. } => Some(format_host_exec(value)),
        IpcCommand::HostSetKeyPolicy { .. } => Some(format!(
            "Host {} key policy -> {}",
            str_field(value, "host_id"),
            str_field(value, "policy"),
        )),

        IpcCommand::TerminalList { .. } => Some(format_terminal_table(value)),
        IpcCommand::TerminalReadBuffer { .. }
        | IpcCommand::SessionPtyRead { .. }
        | IpcCommand::UiPtyRead { .. } => Some(format_pty_lines(value)),
        IpcCommand::TerminalClear { .. } => Some(format!(
            "Cleared terminal {}",
            short_id(str_field(value, "terminal_id"))
        )),
        IpcCommand::TerminalKill { .. } => Some(format!(
            "Killed terminal {}",
            short_id(str_field(value, "terminal_id"))
        )),

        IpcCommand::EngineList => Some(format_engine_list(value)),
        IpcCommand::EngineProbe { .. } => Some(format_engine_probe(value)),
        IpcCommand::EngineListModels { .. } => Some(format_engine_models(value)),
        IpcCommand::EngineDoctor { .. } => Some(format_engine_doctor(value)),

        IpcCommand::SessionList { .. } => Some(format_session_table(value)),
        IpcCommand::SessionListActive { .. } => Some(format_active_sessions_table(value)),
        IpcCommand::SessionGet { .. } => Some(format_session_detail(value)),
        IpcCommand::SessionOpenNative { .. } | IpcCommand::SessionRestartNative { .. } => {
            Some(format_open_native(value))
        }
        IpcCommand::SessionDiscover { .. } => Some(format_session_discover(value)),
        IpcCommand::SessionRename { .. } => Some(format!(
            "Renamed session {} -> \"{}\"",
            str_field(value, "id"),
            str_field(value, "title"),
        )),
        IpcCommand::SessionHide { .. } => Some(format!(
            "Hidden session {} (restorable via `session restore {}`)",
            str_field(value, "id"),
            str_field(value, "id"),
        )),
        IpcCommand::SessionRestore { .. } => {
            if let Some(cnt) = value.get("restored_count").and_then(Value::as_u64) {
                Some(format!("Restored {cnt} hidden session(s)."))
            } else {
                Some(format!(
                    "Restored session {} (\"{}\")",
                    str_field(value, "id"),
                    str_field(value, "title"),
                ))
            }
        }
        IpcCommand::SessionDelete { .. } => {
            let mode = if bool_field(value, "permanent") {
                "permanently deleted"
            } else {
                "deleted from store"
            };
            Some(format!(
                "Session {} {mode}.",
                str_field(value, "session_id")
            ))
        }
        IpcCommand::SessionKill { .. } => Some(format!(
            "Terminated session {} runtime (history preserved).",
            str_field(value, "session_id")
        )),
        IpcCommand::SessionDetachUi { .. } => Some(format!(
            "Detached session {} tab (pty_alive={}).",
            str_field(value, "session_id"),
            bool_field(value, "pty_alive"),
        )),

        IpcCommand::SurfaceList => Some(format_surface_table(value)),
        IpcCommand::DiagMetrics => Some(format_diag_metrics(value)),
        IpcCommand::DiagDoctor => Some(format_diag_doctor(value)),
        _ => None,
    }
}

fn format_app_status(v: &Value) -> String {
    let zoom = v
        .get("layout")
        .and_then(|l| l.get("zoom_level"))
        .and_then(Value::as_f64)
        .map(|z| (z * 100.0).round() as u64)
        .unwrap_or(100);
    let rss_mb = (u64_field(v, "rss_bytes") as f64) / (1024.0 * 1024.0);
    format!(
        "Aexus Code v{} (pid {})\n  mode: {}  theme: {}  zoom: {}%  uptime: {}\n  tabs: {}  terminals: {}  active_sessions: {}  total_sessions: {}\n  rss: {:.1} MiB  socket: {}",
        str_field(v, "version"),
        u64_field(v, "pid"),
        str_field(v, "mode"),
        str_field(v, "theme"),
        zoom,
        fmt_duration_ms(u64_field(v, "uptime_ms")),
        u64_field(v, "open_tabs"),
        u64_field(v, "active_terminals"),
        u64_field(v, "active_sessions"),
        u64_field(v, "total_sessions"),
        rss_mb,
        str_field(v, "socket_path"),
    )
}

fn format_app_inspect(v: &Value) -> String {
    let tabs = v
        .get("open_tabs")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let active = v
        .get("active_session_ids")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let ws = v
        .get("workspace_ids")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let bounds = v
        .get("bounds")
        .and_then(Value::as_object)
        .map(|m| m.len())
        .unwrap_or(0);
    format!(
        "Inspect: mode={}  theme={}  zoom={}%  window={}x{}\n  focused={}  tabs={}  active_sessions={}  workspaces={}  bounds={}",
        str_field(v, "mode"),
        str_field(v, "theme"),
        u64_field(v, "zoom_percent"),
        v.get("window_width").and_then(Value::as_f64).unwrap_or(0.0) as u32,
        v.get("window_height")
            .and_then(Value::as_f64)
            .unwrap_or(0.0) as u32,
        v.get("focused_selector")
            .and_then(Value::as_str)
            .unwrap_or("none"),
        tabs,
        active,
        ws,
        bounds,
    )
}

fn format_session_detail(v: &Value) -> String {
    format!(
        "Session {}  [{} / {}]\n  title: {}\n  host: {}  cwd: {}\n  model: {}  effort: {}  pinned: {}  hidden: {}\n  pty: {}  pid: {}",
        str_field(v, "id"),
        str_field(v, "engine"),
        str_field(v, "state"),
        str_field(v, "title"),
        str_field(v, "host"),
        str_field(v, "cwd"),
        v.get("model").and_then(Value::as_str).unwrap_or("-"),
        v.get("effort").and_then(Value::as_str).unwrap_or("-"),
        bool_field(v, "pinned"),
        bool_field(v, "hidden"),
        v.get("pty_terminal_id")
            .and_then(Value::as_str)
            .unwrap_or("-"),
        v.get("pid")
            .and_then(Value::as_u64)
            .map(|p| p.to_string())
            .unwrap_or_else(|| "-".to_owned()),
    )
}

fn format_open_native(v: &Value) -> String {
    let pid = v
        .get("pid")
        .and_then(Value::as_u64)
        .map(|p| p.to_string())
        .unwrap_or_else(|| "-".to_owned());
    format!(
        "Opened native Agent PTY {} (pid={}, resumed={})\n  command: {}",
        short_id(str_field(v, "terminal_id")),
        pid,
        bool_field(v, "resumed"),
        str_field(v, "launched_command"),
    )
}

fn format_session_discover(v: &Value) -> String {
    let mut parts = Vec::new();
    if let Some(map) = v.get("by_engine").and_then(Value::as_object) {
        for (k, c) in map {
            parts.push(format!("{k}={}", c.as_u64().unwrap_or(0)));
        }
    }
    let running = u64_field(v, "running_sessions");
    format!(
        "Discovered {} new session(s) (total={}, running={running})  [{}]",
        u64_field(v, "discovered_count"),
        u64_field(v, "total_sessions"),
        parts.join(", "),
    )
}

fn format_host_exec(v: &Value) -> String {
    let out = str_field(v, "stdout");
    let err = str_field(v, "stderr");
    let code = v.get("exit_code").and_then(Value::as_i64).unwrap_or(0);
    let mut buf = String::new();
    if !out.is_empty() {
        buf.push_str(out.trim_end());
    }
    if !err.is_empty() {
        if !buf.is_empty() {
            buf.push('\n');
        }
        buf.push_str(err.trim_end());
    }
    if buf.is_empty() {
        format!("exit_code={code} ({}ms)", u64_field(v, "duration_ms"))
    } else {
        buf
    }
}

fn format_pty_lines(v: &Value) -> String {
    v.get("lines")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn format_git_status(v: &Value) -> String {
    let branch = v.get("branch").and_then(Value::as_str).unwrap_or("(detached)");
    format!(
        "branch: {branch}  ahead: {}  behind: {}  staged: {}  unstaged: {}  untracked: {}",
        u64_field(v, "ahead"),
        u64_field(v, "behind"),
        u64_field(v, "staged"),
        u64_field(v, "unstaged"),
        u64_field(v, "untracked"),
    )
}

fn format_diag_metrics(v: &Value) -> String {
    let rss_mb = (u64_field(v, "rss_bytes") as f64) / (1024.0 * 1024.0);
    format!(
        "Metrics (pid {}, uptime {}):\n  rss: {:.1} MiB  docs: {}  shells: {}  agent_ptys: {}  headless_turns: {}\n  sessions: {} (hidden {})  workspaces: {}  hosts: {}\n  db: {} ({} B, wal {} B)\n  socket: {}",
        u64_field(v, "pid"),
        fmt_duration_ms(u64_field(v, "uptime_ms")),
        rss_mb,
        u64_field(v, "open_docs"),
        u64_field(v, "shell_terminals"),
        u64_field(v, "agent_ptys"),
        u64_field(v, "active_headless_turns"),
        u64_field(v, "total_sessions"),
        u64_field(v, "hidden_sessions"),
        u64_field(v, "workspaces"),
        u64_field(v, "hosts"),
        v.get("db_path")
            .and_then(Value::as_str)
            .unwrap_or(":memory:"),
        u64_field(v, "db_size_bytes"),
        u64_field(v, "wal_size_bytes"),
        str_field(v, "ipc_socket_path"),
    )
}

fn format_diag_doctor(v: &Value) -> String {
    let sql = v.get("sqlite");
    let ipc = v.get("ipc");
    let ssh = v.get("ssh");
    let mut out = format!(
        "Doctor: {}\n  sqlite: {} (v{}, mode={}, check={})\n  ipc: alive={} latency={}ms ({})\n  ssh: {} ({})\n  engines: {}/{} installed\n",
        if bool_field(v, "ok") { "OK" } else { "ISSUES DETECTED" },
        if sql.is_some_and(|s| bool_field(s, "ok")) { "ok" } else { "error" },
        sql.map(|s| u64_field(s, "schema_version")).unwrap_or(0),
        sql.map(|s| str_field(s, "journal_mode")).unwrap_or("-"),
        sql.map(|s| str_field(s, "quick_check")).unwrap_or("-"),
        ipc.is_some_and(|i| bool_field(i, "alive")),
        ipc.and_then(|i| i.get("latency_ms"))
            .and_then(Value::as_u64)
            .map(|n| n.to_string())
            .unwrap_or_else(|| "-".to_owned()),
        ipc.map(|i| str_field(i, "socket_path")).unwrap_or("-"),
        if ssh.is_some_and(|s| bool_field(s, "available")) { "ok" } else { "missing" },
        ssh.and_then(|s| s.get("binary_path"))
            .and_then(Value::as_str)
            .unwrap_or("-"),
        u64_field(v, "engines_installed"),
        u64_field(v, "engines_total"),
    );
    if let Some(engines) = v.get("engines") {
        out.push_str(&format_engine_doctor(engines));
    }
    out
}

pub(super) fn format_generic_human(value: &Value) -> String {
    match value {
        Value::Null => "ok".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            if items.is_empty() {
                return "(empty)".to_owned();
            }
            items
                .iter()
                .map(format_compact_item)
                .collect::<Vec<_>>()
                .join("\n")
        }
        Value::Object(map) => {
            if map.is_empty() {
                return "ok".to_owned();
            }
            map.iter()
                .map(|(k, v)| format!("{k}: {}", format_compact_item(v)))
                .collect::<Vec<_>>()
                .join("\n")
        }
    }
}

fn format_compact_item(v: &Value) -> String {
    match v {
        Value::Null => "-".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => format!("[{} item(s)]", arr.len()),
        Value::Object(map) => map
            .iter()
            .take(5)
            .map(|(k, val)| {
                let s = match val {
                    Value::String(s) => truncate(s, 36),
                    Value::Number(n) => n.to_string(),
                    Value::Bool(b) => b.to_string(),
                    Value::Null => "-".to_owned(),
                    Value::Array(a) => format!("[{}]", a.len()),
                    Value::Object(o) => format!("{{{}}}", o.len()),
                };
                format!("{k}={s}")
            })
            .collect::<Vec<_>>()
            .join("  "),
    }
}
