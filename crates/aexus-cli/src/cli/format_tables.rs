use serde_json::Value;

use super::format::format_generic_human;

pub(super) fn format_workspace_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No workspaces registered.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|w| {
            let root = w.get("root");
            let host = root
                .and_then(|r| r.get("host"))
                .and_then(Value::as_str)
                .unwrap_or("local");
            let path = root
                .and_then(|r| r.get("path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let active = if bool_field(w, "active") { "*" } else { "" };
            vec![
                format!("{active}{}", short_id(str_field(w, "id"))),
                truncate(str_field(w, "name"), 24),
                truncate(host, 14),
                format!(
                    "{}/{}/{}",
                    u64_field(w, "session_count"),
                    u64_field(w, "active_session_count"),
                    u64_field(w, "hidden_session_count"),
                ),
                truncate(path, 52),
            ]
        })
        .collect();
    render_table(&["ID", "NAME", "HOST", "SESS(V/A/H)", "PATH"], &rows)
}

pub(super) fn format_session_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No sessions found.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|s| {
            let mut flags = String::new();
            if bool_field(s, "pinned") {
                flags.push('P');
            }
            if bool_field(s, "hidden") {
                flags.push('H');
            }
            if s.get("pty_terminal_id").and_then(Value::as_str).is_some() {
                flags.push_str("PTY");
            }
            vec![
                truncate(str_field(s, "id"), 28),
                str_field(s, "engine").to_owned(),
                str_field(s, "state").to_owned(),
                if flags.is_empty() { "-".to_owned() } else { flags },
                truncate(str_field(s, "host"), 12),
                truncate(str_field(s, "title"), 42),
            ]
        })
        .collect();
    render_table(&["ID", "ENGINE", "STATE", "FLAGS", "HOST", "TITLE"], &rows)
}

pub(super) fn format_active_sessions_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No active sessions.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|s| {
            let pid = s
                .get("pid")
                .and_then(Value::as_u64)
                .map(|p| p.to_string())
                .unwrap_or_else(|| "-".to_owned());
            let proj = s
                .get("workspace_name")
                .and_then(Value::as_str)
                .unwrap_or("-");
            let preview = s
                .get("last_output_preview")
                .and_then(Value::as_str)
                .unwrap_or("");
            vec![
                str_field(s, "activity").to_owned(),
                str_field(s, "engine").to_owned(),
                str_field(s, "runtime_mode").to_owned(),
                pid,
                truncate(proj, 16),
                truncate(str_field(s, "title"), 26),
                truncate(preview, 32),
            ]
        })
        .collect();
    render_table(
        &["ACTIVITY", "ENGINE", "MODE", "PID", "PROJECT", "TITLE", "PREVIEW"],
        &rows,
    )
}

pub(super) fn format_editor_tabs(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No open editor tabs.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|t| {
            let path = t
                .get("resource")
                .and_then(|r| r.get("path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            vec![
                short_id(str_field(t, "document_id")).to_owned(),
                if bool_field(t, "dirty") { "*" } else { " " }.to_owned(),
                if bool_field(t, "active") { "active" } else { "" }.to_owned(),
                truncate(str_field(t, "title"), 24),
                truncate(path, 52),
            ]
        })
        .collect();
    render_table(&["ID", "M", "STATE", "TITLE", "PATH"], &rows)
}

pub(super) fn format_host_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No cloud/SSH hosts configured.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|h| {
            let user = h
                .get("user")
                .and_then(Value::as_str)
                .map(|u| format!("{u}@"))
                .unwrap_or_default();
            let target = format!(
                "{user}{}:{}",
                str_field(h, "hostname"),
                u64_field(h, "port")
            );
            vec![
                truncate(str_field(h, "id"), 20),
                truncate(str_field(h, "alias"), 16),
                str_field(h, "os").to_owned(),
                truncate(&target, 32),
                str_field(h, "source").to_owned(),
            ]
        })
        .collect();
    render_table(&["ID", "ALIAS", "OS", "TARGET", "SOURCE"], &rows)
}

pub(super) fn format_terminal_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No terminals running.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|t| {
            let kind = t
                .get("kind")
                .and_then(|k| k.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("shell");
            let pid = t
                .get("pid")
                .and_then(Value::as_u64)
                .map(|p| p.to_string())
                .unwrap_or_else(|| "-".to_owned());
            let cell = t
                .get("attached_cell")
                .and_then(Value::as_u64)
                .map(|c| c.to_string())
                .unwrap_or_else(|| "-".to_owned());
            vec![
                short_id(str_field(t, "id")).to_owned(),
                kind.to_owned(),
                truncate(str_field(t, "host"), 12),
                format!("{}x{}", u64_field(t, "cols"), u64_field(t, "rows")),
                pid,
                if bool_field(t, "running") { "up" } else { "exit" }.to_owned(),
                cell,
                truncate(str_field(t, "title"), 28),
            ]
        })
        .collect();
    render_table(
        &["ID", "KIND", "HOST", "SIZE", "PID", "STATE", "CELL", "TITLE"],
        &rows,
    )
}

pub(super) fn format_engine_list(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|e| {
            vec![
                str_field(e, "id").to_owned(),
                str_field(e, "display_name").to_owned(),
                str_field(e, "binary_name").to_owned(),
            ]
        })
        .collect();
    render_table(&["ENGINE", "NAME", "BINARY"], &rows)
}

pub(super) fn format_engine_probe(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|e| {
            let models = e
                .get("models")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            vec![
                str_field(e, "engine").to_owned(),
                if bool_field(e, "installed") { "yes" } else { "no" }.to_owned(),
                truncate(
                    e.get("version").and_then(Value::as_str).unwrap_or("-"),
                    18,
                ),
                models.to_string(),
                truncate(
                    e.get("binary_path").and_then(Value::as_str).unwrap_or("-"),
                    40,
                ),
            ]
        })
        .collect();
    render_table(&["ENGINE", "INSTALLED", "VERSION", "MODELS", "BINARY"], &rows)
}

pub(super) fn format_engine_models(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No models discovered.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|m| {
            let efforts = m
                .get("supported_efforts")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(",")
                })
                .unwrap_or_default();
            vec![
                truncate(str_field(m, "id"), 32),
                truncate(str_field(m, "display_name"), 26),
                format!("{}k", u64_field(m, "context_window") / 1000),
                truncate(&efforts, 28),
            ]
        })
        .collect();
    render_table(&["MODEL", "NAME", "CTX", "EFFORTS"], &rows)
}

pub(super) fn format_engine_doctor(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|e| {
            let store = match (bool_field(e, "store_exists"), bool_field(e, "store_readable")) {
                (true, true) => "ok",
                (true, false) => "unreadable",
                _ => "missing",
            };
            vec![
                str_field(e, "engine").to_owned(),
                if bool_field(e, "installed") { "ok" } else { "missing" }.to_owned(),
                store.to_owned(),
                u64_field(e, "discovered_count").to_string(),
                truncate(
                    e.get("version").and_then(Value::as_str).unwrap_or("-"),
                    16,
                ),
                truncate(str_field(e, "native_pty_preview"), 42),
            ]
        })
        .collect();
    render_table(
        &["ENGINE", "CLI", "STORE", "SESSIONS", "VERSION", "NATIVE PTY"],
        &rows,
    )
}

pub(super) fn format_files_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "Directory is empty.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|f| {
            vec![
                if bool_field(f, "is_dir") { "dir" } else { "file" }.to_owned(),
                u64_field(f, "size").to_string(),
                f.get("git_status")
                    .and_then(Value::as_str)
                    .unwrap_or("-")
                    .to_owned(),
                str_field(f, "name").to_owned(),
            ]
        })
        .collect();
    render_table(&["TYPE", "BYTES", "GIT", "NAME"], &rows)
}

pub(super) fn format_search_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No matches found.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|m| {
            let path = m
                .get("resource")
                .and_then(|r| r.get("path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            vec![
                format!(
                    "{}:{}:{}",
                    truncate(path, 42),
                    u64_field(m, "line"),
                    u64_field(m, "column")
                ),
                truncate(str_field(m, "line_text").trim(), 60),
            ]
        })
        .collect();
    render_table(&["LOCATION", "MATCH"], &rows)
}

pub(super) fn format_jump_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    if arr.is_empty() {
        return "No jump items matched.".to_owned();
    }
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|j| {
            vec![
                str_field(j, "kind").to_owned(),
                j.get("score")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    .to_string(),
                truncate(str_field(j, "title"), 32),
                truncate(str_field(j, "target_uri"), 48),
            ]
        })
        .collect();
    render_table(&["KIND", "SCORE", "TITLE", "TARGET"], &rows)
}

pub(super) fn format_surface_table(v: &Value) -> String {
    let Some(arr) = v.as_array() else {
        return format_generic_human(v);
    };
    let rows: Vec<Vec<String>> = arr
        .iter()
        .map(|s| {
            vec![
                str_field(s, "id").to_owned(),
                truncate(str_field(s, "title"), 30),
                str_field(s, "mount_state").to_owned(),
            ]
        })
        .collect();
    render_table(&["ID", "TITLE", "STATE"], &rows)
}

pub(super) fn render_table(headers: &[&str], rows: &[Vec<String>]) -> String {
    let mut widths: Vec<usize> = headers.iter().map(|h| h.len()).collect();
    for row in rows {
        for (idx, cell) in row.iter().enumerate() {
            if idx < widths.len() {
                widths[idx] = widths[idx].max(cell.chars().count());
            }
        }
    }
    let mut lines = Vec::with_capacity(rows.len() + 2);
    lines.push(format_row(
        &headers.iter().map(|h| (*h).to_owned()).collect::<Vec<_>>(),
        &widths,
    ));
    let sep: Vec<String> = widths.iter().map(|w| "-".repeat(*w)).collect();
    lines.push(format_row(&sep, &widths));
    for row in rows {
        lines.push(format_row(row, &widths));
    }
    lines.join("\n")
}

fn format_row(cells: &[String], widths: &[usize]) -> String {
    let mut out = String::new();
    for (idx, cell) in cells.iter().enumerate() {
        if idx > 0 {
            out.push_str("  ");
        }
        let w = widths.get(idx).copied().unwrap_or(0);
        let len = cell.chars().count();
        out.push_str(cell);
        if idx + 1 < cells.len() && len < w {
            for _ in 0..(w - len) {
                out.push(' ');
            }
        }
    }
    out
}

pub(super) fn str_field<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(super) fn u64_field(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

pub(super) fn bool_field(v: &Value, key: &str) -> bool {
    v.get(key).and_then(Value::as_bool).unwrap_or(false)
}

pub(super) fn short_id(id: &str) -> &str {
    if id.len() <= 12 || id.starts_with("ext:") {
        id
    } else {
        &id[..8]
    }
}

pub(super) fn truncate(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars || max_chars < 2 {
        return s.to_owned();
    }
    let mut out: String = s.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

pub(super) fn fmt_duration_ms(ms: u64) -> String {
    let secs = ms / 1000;
    if secs < 60 {
        format!("{secs}s")
    } else if secs < 3600 {
        format!("{}m{}s", secs / 60, secs % 60)
    } else {
        format!("{}h{}m", secs / 3600, (secs % 3600) / 60)
    }
}
