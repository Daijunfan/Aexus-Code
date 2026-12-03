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
            let mut flags = Vec::new();
            if bool_field(s, "pinned") {
                flags.push("P");
            }
            if bool_field(s, "hidden") {
                flags.push("H");
            }
            if s.get("pty_terminal_id").and_then(Value::as_str).is_some() {
                flags.push("PTY");
            }
            let pid = s
                .get("pid")
                .and_then(Value::as_u64)
                .map(|p| p.to_string())
                .unwrap_or_else(|| "-".to_owned());
            let host = str_field(s, "host");
            let host_str = if host.is_empty() { "local" } else { host };
            vec![
                truncate_width(str_field(s, "id"), 36),
                str_field(s, "state").to_owned(),
                str_field(s, "engine").to_owned(),
                truncate_width(host_str, 14),
                pid,
                if flags.is_empty() {
                    "-".to_owned()
                } else {
                    flags.join(",")
                },
                truncate_width(str_field(s, "title"), 34),
                truncate_path_tail(str_field(s, "cwd"), 34),
            ]
        })
        .collect();
    render_table(
        &["ID", "STATE", "ENGINE", "HOST", "PID", "FLAGS", "TITLE", "PATH"],
        &rows,
    )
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
            let host = str_field(s, "host");
            let host_str = if host.is_empty() { "local" } else { host };
            let mode = if bool_field(s, "externally_managed") {
                "external"
            } else {
                str_field(s, "runtime_mode")
            };
            let cwd = str_field(s, "cwd");
            let path_display = if !cwd.is_empty() {
                truncate_path_tail(cwd, 32)
            } else {
                s.get("workspace_name")
                    .and_then(Value::as_str)
                    .map(|p| truncate_width(p, 24))
                    .unwrap_or_else(|| "-".to_owned())
            };
            vec![
                truncate_width(str_field(s, "session_id"), 34),
                str_field(s, "activity").to_owned(),
                str_field(s, "engine").to_owned(),
                truncate_width(host_str, 14),
                mode.to_owned(),
                pid,
                truncate_width(str_field(s, "title"), 30),
                path_display,
            ]
        })
        .collect();
    render_table(
        &["ID", "ACTIVITY", "ENGINE", "HOST", "MODE", "PID", "TITLE", "PATH"],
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
            let state = {
                let raw = str_field(s, "mount_state");
                if !raw.is_empty() {
                    raw.to_owned()
                } else if let Some(mounted) = s.get("mounted").and_then(Value::as_bool) {
                    if mounted { "mounted" } else { "unmounted" }.to_owned()
                } else {
                    String::new()
                }
            };
            vec![
                str_field(s, "id").to_owned(),
                truncate(str_field(s, "title"), 30),
                state,
            ]
        })
        .collect();
    render_table(&["ID", "TITLE", "STATE"], &rows)
}

pub(super) fn render_table(headers: &[&str], rows: &[Vec<String>]) -> String {
    let mut widths: Vec<usize> = headers.iter().map(|h| display_width(h)).collect();
    let sanitized_rows: Vec<Vec<String>> = rows
        .iter()
        .map(|row| row.iter().map(|c| sanitize_cell(c)).collect())
        .collect();
    for row in &sanitized_rows {
        for (idx, cell) in row.iter().enumerate() {
            if idx < widths.len() {
                widths[idx] = widths[idx].max(display_width(cell));
            }
        }
    }
    let mut lines = Vec::with_capacity(sanitized_rows.len() + 2);
    lines.push(format_row(
        &headers.iter().map(|h| (*h).to_owned()).collect::<Vec<_>>(),
        &widths,
    ));
    let sep: Vec<String> = widths.iter().map(|w| "-".repeat(*w)).collect();
    lines.push(format_row(&sep, &widths));
    for row in &sanitized_rows {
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
        let len = display_width(cell);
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
        match id.char_indices().nth(8) {
            Some((byte_idx, _)) => &id[..byte_idx],
            None => id,
        }
    }
}

pub(super) fn sanitize_cell(s: &str) -> String {
    if !s.chars().any(|c| c.is_control() || c == '\n' || c == '\r' || c == '\t') {
        return s.to_owned();
    }
    let mut out = String::with_capacity(s.len());
    let mut prev_space = false;
    for ch in s.chars() {
        if ch == '\n' || ch == '\r' || ch == '\t' || ch.is_control() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else if ch == ' ' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_owned()
}

fn char_display_width(c: char) -> usize {
    if c.is_control() {
        return 0;
    }
    match c {
        '\u{0300}'..='\u{036F}'
        | '\u{1AB0}'..='\u{1AFF}'
        | '\u{1DC0}'..='\u{1DFF}'
        | '\u{20D0}'..='\u{20FF}'
        | '\u{FE00}'..='\u{FE0F}'
        | '\u{FE20}'..='\u{FE2F}' => 0,
        '\u{1100}'..='\u{115F}'
        | '\u{2329}'..='\u{232A}'
        | '\u{2E80}'..='\u{303E}'
        | '\u{3040}'..='\u{A4CF}'
        | '\u{AC00}'..='\u{D7A3}'
        | '\u{F900}'..='\u{FAFF}'
        | '\u{FE10}'..='\u{FE19}'
        | '\u{FE30}'..='\u{FE6F}'
        | '\u{FF01}'..='\u{FF60}'
        | '\u{FFE0}'..='\u{FFE6}'
        | '\u{1F300}'..='\u{1FAFF}'
        | '\u{20000}'..='\u{3FFFD}' => 2,
        _ => 1,
    }
}

pub(super) fn display_width(s: &str) -> usize {
    s.chars().map(char_display_width).sum()
}

pub(super) fn truncate(s: &str, max_chars: usize) -> String {
    let clean = sanitize_cell(s);
    let count = clean.chars().count();
    if count <= max_chars || max_chars < 2 {
        return clean;
    }
    let mut out: String = clean.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

pub(super) fn truncate_width(s: &str, max_width: usize) -> String {
    let clean = sanitize_cell(s);
    if display_width(&clean) <= max_width || max_width < 2 {
        return clean;
    }
    let budget = max_width - 1;
    let mut out = String::new();
    let mut used = 0usize;
    for ch in clean.chars() {
        let w = char_display_width(ch);
        if used + w > budget {
            break;
        }
        out.push(ch);
        used += w;
    }
    out.push('…');
    out
}

pub(super) fn truncate_path_tail(s: &str, max_width: usize) -> String {
    let clean = sanitize_cell(s);
    if clean.is_empty() {
        return "-".to_owned();
    }
    if display_width(&clean) <= max_width || max_width < 2 {
        return clean;
    }
    let budget = max_width - 1;
    let mut rev_chars = Vec::new();
    let mut used = 0usize;
    for ch in clean.chars().rev() {
        let w = char_display_width(ch);
        if used + w > budget {
            break;
        }
        rev_chars.push(ch);
        used += w;
    }
    rev_chars.reverse();
    let suffix: String = rev_chars.into_iter().collect();
    format!("…{suffix}")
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

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{display_width, format_active_sessions_table, format_session_table};

    #[test]
    fn session_table_displays_pid_host_path_and_aligns_cjk_and_multiline_titles() {
        let val = json!([
            {
                "id": "ext:antigravity:9a51563e-2a72-4c0a-9f35-cfeba2cab945",
                "state": "running",
                "engine": "antigravity",
                "host": "local",
                "pid": 15116,
                "pinned": true,
                "hidden": false,
                "title": "修复正在运行的会话识别\n附带第二行提示",
                "cwd": "/Users/djf/develop/CS/Aexus-Code"
            },
            {
                "id": "ext:host:bupt208:codex:01a23b9b-9887-7fe0-8066-d458a5fa179f",
                "state": "idle",
                "engine": "codex",
                "host": "bupt208",
                "pid": null,
                "pinned": false,
                "hidden": false,
                "title": "Remote SSH Codex Turn",
                "cwd": "/home/djf/workspace/Aexus-Code"
            }
        ]);

        let rendered = format_session_table(&val);
        let lines: Vec<&str> = rendered.lines().collect();
        assert_eq!(lines.len(), 4, "multiline title must never split table rows");
        assert!(lines[0].contains("STATE") && lines[0].contains("PID") && lines[0].contains("PATH"));
        assert!(lines[2].contains("15116") && lines[2].contains("running"));
        assert!(lines[3].contains("bupt208") && lines[3].contains("idle"));

        // Verify PATH column starts at the exact same terminal display column on every row.
        let path_col_hdr = display_width(lines[0].split("PATH").next().unwrap_or(""));
        let path_col_r1 = display_width(
            lines[2]
                .split("/Users/djf/develop/CS/Aexus-Code")
                .next()
                .unwrap_or(""),
        );
        let path_col_r2 = display_width(
            lines[3]
                .split("/home/djf/workspace/Aexus-Code")
                .next()
                .unwrap_or(""),
        );
        assert_eq!(path_col_hdr, path_col_r1);
        assert_eq!(path_col_hdr, path_col_r2);
    }

    #[test]
    fn active_sessions_table_includes_host_pid_mode_and_path() {
        let val = json!([
            {
                "session_id": "ext:codex:01a23b9b",
                "activity": "streaming",
                "engine": "codex",
                "host": "bupt208",
                "runtime_mode": "native_pty",
                "externally_managed": true,
                "pid": 42424,
                "title": "Active Remote Turn",
                "cwd": "/home/djf/develop/Aexus-Code"
            }
        ]);
        let rendered = format_active_sessions_table(&val);
        assert!(rendered.contains("HOST") && rendered.contains("PID") && rendered.contains("PATH"));
        assert!(rendered.contains("bupt208"));
        assert!(rendered.contains("external"));
        assert!(rendered.contains("42424"));
    }
}
