use std::io::Read as _;
use std::path::Path;

use aexus_contract::{
    ContextChip, ContextChipKind, ExcerptSliceRequest, HostId, IpcCommand, ResourceId,
};
use anyhow::{Context, Result, anyhow, bail};
use uuid::Uuid;

use super::CliError;

pub fn build_open_target_command(raw: &str) -> Result<IpcCommand> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CliError::usage("target path cannot be empty").into());
    }
    let (target_str, line, col) = split_file_line_col(trimmed);
    let looks_like_path = target_str == "."
        || target_str == ".."
        || target_str.starts_with('/')
        || target_str.starts_with("./")
        || target_str.starts_with("../")
        || target_str.starts_with("~/")
        || target_str.starts_with("file://")
        || target_str.starts_with("aexus-ssh://")
        || target_str.contains('/')
        || target_str.contains('\\')
        || line.is_some()
        || Path::new(target_str).exists();
    if !looks_like_path {
        return Err(CliError::usage(format!(
            "unknown subcommand or path '{raw}' (run `aexus-code --help` for usage)"
        ))
        .into());
    }
    let expanded = expand_tilde_local(target_str);
    let res = parse_resource(&expanded, None)?;
    if res.is_local() && Path::new(&res.path).is_dir() && line.is_none() && col.is_none() {
        Ok(IpcCommand::WorkspaceOpen {
            root: res,
            name: None,
        })
    } else {
        Ok(IpcCommand::EditorOpen {
            resource: res,
            line,
            column: col,
        })
    }
}

fn expand_tilde_local(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix("~/")
        && let Some(home) = dirs::home_dir()
    {
        return home.join(rest).to_string_lossy().into_owned();
    }
    raw.to_owned()
}

pub fn encode_terminal_keys(keys: &[String]) -> Result<String> {
    let mut out = String::new();
    for raw in keys {
        let lower = raw.trim().to_ascii_lowercase();
        let seq: &str = match lower.as_str() {
            "enter" | "return" | "cr" => "\r",
            "shift+enter" | "s-enter" | "shift-enter" => "\x1b\r",
            "tab" => "\t",
            "shift+tab" | "btab" | "backtab" => "\x1b[Z",
            "esc" | "escape" => "\x1b",
            "space" => " ",
            "backspace" | "bs" => "\x7f",
            "delete" | "del" => "\x1b[3~",
            "up" => "\x1b[A",
            "down" => "\x1b[B",
            "right" => "\x1b[C",
            "left" => "\x1b[D",
            "home" => "\x1b[H",
            "end" => "\x1b[F",
            "pgup" | "pageup" => "\x1b[5~",
            "pgdn" | "pagedown" => "\x1b[6~",
            "ctrl+c" | "c-c" | "^c" => "\x03",
            "ctrl+d" | "c-d" | "^d" => "\x04",
            "ctrl+l" | "c-l" | "^l" => "\x0c",
            "ctrl+z" | "c-z" | "^z" => "\x1a",
            "ctrl+a" | "c-a" | "^a" => "\x01",
            "ctrl+e" | "c-e" | "^e" => "\x05",
            "ctrl+u" | "c-u" | "^u" => "\x15",
            "ctrl+k" | "c-k" | "^k" => "\x0b",
            "ctrl+w" | "c-w" | "^w" => "\x17",
            "ctrl+r" | "c-r" | "^r" => "\x12",
            _ if lower.starts_with("ctrl+") && lower.len() == 6 => {
                let ch = lower.as_bytes()[5];
                if ch.is_ascii_lowercase() {
                    out.push((ch - b'a' + 1) as char);
                    continue;
                }
                return Err(CliError::usage(format!("unsupported key '{raw}'")).into());
            }
            _ => {
                out.push_str(raw);
                continue;
            }
        };
        out.push_str(seq);
    }
    Ok(out)
}

pub fn parse_resource(input: &str, host: Option<&str>) -> Result<ResourceId> {
    let trimmed = input.trim();
    if trimmed.starts_with("file://") || trimmed.starts_with("aexus-ssh://") {
        return ResourceId::from_uri(trimmed)
            .map_err(|e| anyhow!("invalid resource URI '{trimmed}': {e}"));
    }
    if let Some(h) = host
        && !h.trim().is_empty()
        && h.trim() != HostId::LOCAL_ID
    {
        return Ok(ResourceId::remote(HostId::new(h.trim()), trimmed));
    }

    let p = Path::new(trimmed);
    let should_resolve_cwd = trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with("./")
        || trimmed.starts_with("../")
        || (p.is_relative() && Uuid::parse_str(trimmed).is_err() && p.exists());

    if should_resolve_cwd
        && let Ok(cwd) = std::env::current_dir()
    {
        let joined = cwd.join(p);
        let normalized = std::fs::canonicalize(&joined).unwrap_or(joined);
        return Ok(ResourceId::local(normalized.to_string_lossy().into_owned()));
    }

    Ok(ResourceId::local(trimmed))
}

pub(crate) fn split_file_line_col(raw: &str) -> (&str, Option<usize>, Option<usize>) {
    let trimmed = raw.trim();
    if Path::new(trimmed).exists() {
        return (trimmed, None, None);
    }
    if let Some(scheme_idx) = trimmed.find("://") {
        let after_scheme = &trimmed[scheme_idx + 3..];
        if let Some(slash_rel) = after_scheme.find('/') {
            let path_start = scheme_idx + 3 + slash_rel;
            let path_tail = &trimmed[path_start..];
            if let Some((left, last_num)) = path_tail.rsplit_once(':')
                && let Ok(n2) = last_num.parse::<usize>()
                && !left.is_empty()
            {
                if let Some((p_only, mid_num)) = left.rsplit_once(':')
                    && let Ok(n1) = mid_num.parse::<usize>()
                    && !p_only.is_empty()
                {
                    return (&trimmed[..path_start + p_only.len()], Some(n1), Some(n2));
                }
                return (&trimmed[..path_start + left.len()], Some(n2), None);
            }
        }
        return (trimmed, None, None);
    }
    if let Some((left, last_num)) = trimmed.rsplit_once(':')
        && let Ok(n2) = last_num.parse::<usize>()
        && !left.is_empty()
    {
        if let Some((file_part, mid_num)) = left.rsplit_once(':')
            && let Ok(n1) = mid_num.parse::<usize>()
            && !file_part.is_empty()
            && !file_part.ends_with('/')
            && !file_part.ends_with('\\')
        {
            return (file_part, Some(n1), Some(n2));
        }
        if !left.ends_with('/') && !left.ends_with('\\') && left.len() > 1 {
            return (left, Some(n2), None);
        }
    }
    (trimmed, None, None)
}

pub fn parse_excerpt_slice(spec: &str) -> Result<ExcerptSliceRequest> {
    let (rest, end_str) = spec
        .rsplit_once(':')
        .ok_or_else(|| anyhow!("expected <file:start:end>, got '{spec}'"))?;
    let (file_part, start_str) = rest
        .rsplit_once(':')
        .ok_or_else(|| anyhow!("expected <file:start:end>, got '{spec}'"))?;
    let start_line: usize = start_str
        .parse()
        .with_context(|| format!("invalid start line '{start_str}' in '{spec}'"))?;
    let end_line: usize = end_str
        .parse()
        .with_context(|| format!("invalid end line '{end_str}' in '{spec}'"))?;
    let resource = parse_resource(file_part, None)?;
    Ok(ExcerptSliceRequest::new(resource, start_line, end_line))
}

pub(super) fn resolve_write_content(
    cmd_name: &str,
    content: Option<&str>,
    file: Option<&Path>,
    stdin: bool,
) -> Result<String> {
    match (content, file, stdin) {
        (Some(text), None, false) => Ok(text.to_owned()),
        (None, Some(path), false) => std::fs::read_to_string(path)
            .with_context(|| format!("failed to read content file '{}'", path.display())),
        (None, None, true) => {
            let mut buf = String::new();
            std::io::stdin()
                .read_to_string(&mut buf)
                .context("failed to read content from stdin")?;
            Ok(buf)
        }
        (None, None, false) => {
            bail!("{cmd_name} requires one of --content <STR>, --file <PATH>, or --stdin")
        }
        _ => bail!("{cmd_name} accepts only one of --content, --file, or --stdin"),
    }
}

pub(super) fn current_dir_resource() -> ResourceId {
    let path = std::env::current_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| ".".to_owned());
    ResourceId::local(path)
}

pub(super) fn make_file_chip(path: &str, label: Option<&str>) -> ContextChip {
    let derived_label = label.map(ToOwned::to_owned).unwrap_or_else(|| {
        Path::new(path)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| path.to_owned())
    });
    ContextChip {
        id: format!("chip-{}", Uuid::new_v4()),
        label: derived_label,
        kind: ContextChipKind::File,
        payload: path.to_owned(),
    }
}
