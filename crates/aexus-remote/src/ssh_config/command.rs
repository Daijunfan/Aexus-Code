//! Pasted `ssh ...` CLI command parser and Cloud Host command preview formatter.

use aexus_contract::OsKind;

use super::os_infer::{infer_os_kind, sanitize_ssh_alias};

/// Parsed fields extracted from a pasted `ssh -p 2222 -i ~/.ssh/key -J bastion user@host` command.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedSshCommand {
    pub name: Option<String>,
    pub alias: Option<String>,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
    pub proxy_jump: Option<String>,
    pub strict_host_key_checking: Option<String>,
    pub os: Option<OsKind>,
}

/// Parses a pasted SSH command string (e.g. `ssh -p 2222 -i ~/.ssh/id_ed25519 -J bastion user@203.0.113.10`)
/// into structured host fields.
pub fn parse_ssh_command_str(raw: &str) -> Option<ParsedSshCommand> {
    let mut trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('$') {
        trimmed = rest.trim_start();
    }
    if trimmed.is_empty() {
        return None;
    }

    let tokens = tokenize_ssh_command(trimmed);
    if tokens.is_empty() {
        return None;
    }

    let mut idx = 0usize;
    let first_lower = tokens[0].to_ascii_lowercase();
    if first_lower == "ssh"
        || first_lower == "ssh.exe"
        || first_lower.ends_with("/ssh")
        || first_lower.ends_with("\\ssh.exe")
    {
        idx = 1;
    }

    let skip_arg_flags = [
        "-F", "-L", "-R", "-D", "-W", "-b", "-c", "-e", "-m", "-S", "-w", "-B", "-E", "-I", "-Q",
    ];

    let mut out = ParsedSshCommand::default();
    let mut has_any = false;
    let mut destination: Option<String> = None;

    while idx < tokens.len() {
        let tok = tokens[idx].as_str();
        if tok == "--" {
            destination = tokens.get(idx + 1).cloned();
            break;
        }
        if tok == "-p" && idx + 1 < tokens.len() {
            idx += 1;
            if let Ok(p) = tokens[idx].parse::<u16>()
                && p > 0
            {
                out.port = Some(p);
                has_any = true;
            }
        } else if let Some(rest) = tok.strip_prefix("-p")
            && !rest.is_empty()
            && rest.chars().all(|c| c.is_ascii_digit())
        {
            if let Ok(p) = rest.parse::<u16>()
                && p > 0
            {
                out.port = Some(p);
                has_any = true;
            }
        } else if tok == "-i" && idx + 1 < tokens.len() {
            idx += 1;
            out.identity_file = Some(tokens[idx].clone());
            has_any = true;
        } else if let Some(rest) = tok.strip_prefix("-i")
            && !rest.is_empty()
        {
            out.identity_file = Some(rest.to_owned());
            has_any = true;
        } else if tok == "-J" && idx + 1 < tokens.len() {
            idx += 1;
            out.proxy_jump = Some(tokens[idx].clone());
            has_any = true;
        } else if let Some(rest) = tok.strip_prefix("-J")
            && !rest.is_empty()
        {
            out.proxy_jump = Some(rest.to_owned());
            has_any = true;
        } else if tok == "-l" && idx + 1 < tokens.len() {
            idx += 1;
            out.user = Some(tokens[idx].clone());
            has_any = true;
        } else if tok == "-o" && idx + 1 < tokens.len() {
            idx += 1;
            let opt = tokens[idx].as_str();
            if let Some((k, v)) = opt.split_once('=') {
                let k_low = k.trim().to_ascii_lowercase();
                let v_trim = v.trim();
                match k_low.as_str() {
                    "stricthostkeychecking" => {
                        let v_low = v_trim.to_ascii_lowercase();
                        if matches!(v_low.as_str(), "yes" | "accept-new" | "no") {
                            out.strict_host_key_checking = Some(v_low);
                            has_any = true;
                        }
                    }
                    "proxyjump" if !v_trim.eq_ignore_ascii_case("none") => {
                        out.proxy_jump = Some(v_trim.to_owned());
                        has_any = true;
                    }
                    "port" => {
                        if let Ok(p) = v_trim.parse::<u16>()
                            && p > 0
                        {
                            out.port = Some(p);
                            has_any = true;
                        }
                    }
                    "user" if !v_trim.is_empty() => {
                        out.user = Some(v_trim.to_owned());
                        has_any = true;
                    }
                    "identityfile" if !v_trim.is_empty() => {
                        out.identity_file = Some(v_trim.to_owned());
                        has_any = true;
                    }
                    _ => {}
                }
            }
        } else if skip_arg_flags.contains(&tok) {
            idx += 1;
        } else if tok.starts_with('-') {
            // Ignore boolean flags like -v, -N, -T, -t, -A
        } else if destination.is_none() {
            destination = Some(tok.to_owned());
        }
        idx += 1;
    }

    let Some(dest_raw) = destination else {
        return has_any.then_some(out);
    };

    let mut target = dest_raw.trim();
    if let Some(stripped) = target.strip_prefix("ssh://") {
        target = stripped.split('/').next().unwrap_or(stripped);
    }
    if let Some((u, rest)) = target.rsplit_once('@') {
        let u_trim = u.trim();
        if !u_trim.is_empty() && out.user.is_none() {
            out.user = Some(u_trim.to_owned());
        }
        target = rest.trim();
    }

    if let Some(after_bracket) = target.strip_prefix('[')
        && let Some((ipv6, tail)) = after_bracket.split_once(']')
    {
        out.hostname = Some(ipv6.to_owned());
        if let Some(port_str) = tail.strip_prefix(':')
            && out.port.is_none()
            && let Ok(p) = port_str.parse::<u16>()
            && p > 0
        {
            out.port = Some(p);
        }
    } else if let Some((h, port_str)) = target.rsplit_once(':')
        && !h.contains(':')
        && port_str.chars().all(|c| c.is_ascii_digit())
    {
        out.hostname = Some(h.to_owned());
        if out.port.is_none()
            && let Ok(p) = port_str.parse::<u16>()
            && p > 0
        {
            out.port = Some(p);
        }
    } else if !target.is_empty() {
        out.hostname = Some(target.to_owned());
    }

    if let Some(ref host_str) = out.hostname {
        if host_str.is_empty() {
            return None;
        }
        let alias = sanitize_ssh_alias(host_str);
        let inferred = infer_os_kind(&alias, host_str, out.user.as_deref(), &[]);
        if inferred != OsKind::Unknown {
            out.os = Some(inferred);
        }
        out.name = Some(host_str.clone());
        out.alias = Some(alias);
        Some(out)
    } else {
        has_any.then_some(out)
    }
}

/// Builds the live equivalent `ssh ...` command preview shown in the Cloud Host drawer.
pub fn format_ssh_command_preview(
    hostname: &str,
    user: Option<&str>,
    port: u16,
    identity_file: Option<&str>,
    proxy_jump: Option<&str>,
    strict_host_key_checking: Option<&str>,
) -> String {
    let mut parts = vec!["ssh".to_owned()];
    if port != 0 && port != 22 {
        parts.push("-p".to_owned());
        parts.push(port.to_string());
    }
    if let Some(jump) = proxy_jump.map(str::trim).filter(|s| !s.is_empty()) {
        let hops: Vec<&str> = jump
            .split(',')
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .collect();
        if !hops.is_empty() {
            parts.push("-J".to_owned());
            parts.push(quote_preview_arg(&hops.join(",")));
        }
    }
    if let Some(id_file) = identity_file.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push("-i".to_owned());
        parts.push(quote_preview_arg(id_file));
    }
    if let Some(policy) = strict_host_key_checking
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        parts.push("-o".to_owned());
        parts.push(format!("StrictHostKeyChecking={policy}"));
    }
    let host_clean = {
        let h = hostname.trim();
        if h.is_empty() { "<host>" } else { h }
    };
    let dest = match user.map(str::trim).filter(|u| !u.is_empty()) {
        Some(u) => format!("{u}@{host_clean}"),
        None => host_clean.to_owned(),
    };
    parts.push(quote_preview_arg(&dest));
    parts.join(" ")
}

fn quote_preview_arg(val: &str) -> String {
    let safe = !val.is_empty()
        && val.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || matches!(
                    c,
                    '_' | '@' | '%' | '+' | '=' | ':' | ',' | '.' | '/' | '~' | '-' | '<' | '>'
                )
        });
    if safe {
        val.to_owned()
    } else {
        format!("'{}'", val.replace('\'', "'\\''"))
    }
}

fn tokenize_ssh_command(trimmed: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut chars = trimmed.chars().peekable();

    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == '\\' && q == '"' {
                if let Some(next_ch) = chars.next() {
                    cur.push(next_ch);
                }
            } else if ch == q {
                quote = None;
            } else {
                cur.push(ch);
            }
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ssh_command_strings_and_formats_preview() {
        let parsed = parse_ssh_command_str(
            "$ ssh -p 2222 -i ~/.ssh/id_ed25519 -J bastion,hop2 -o StrictHostKeyChecking=no djf@203.0.113.10",
        )
        .expect("parse ssh command");
        assert_eq!(parsed.hostname.as_deref(), Some("203.0.113.10"));
        assert_eq!(parsed.user.as_deref(), Some("djf"));
        assert_eq!(parsed.port, Some(2222));
        assert_eq!(parsed.identity_file.as_deref(), Some("~/.ssh/id_ed25519"));
        assert_eq!(parsed.proxy_jump.as_deref(), Some("bastion,hop2"));
        assert_eq!(parsed.strict_host_key_checking.as_deref(), Some("no"));

        let ipv6 = parse_ssh_command_str("ssh://ubuntu@[2001:db8::1]:2200/home/ubuntu")
            .expect("parse ssh:// ipv6");
        assert_eq!(ipv6.hostname.as_deref(), Some("2001:db8::1"));
        assert_eq!(ipv6.user.as_deref(), Some("ubuntu"));
        assert_eq!(ipv6.port, Some(2200));
        assert_eq!(ipv6.os, Some(OsKind::Ubuntu));

        let preview = format_ssh_command_preview(
            "203.0.113.10",
            Some("djf"),
            2222,
            Some("~/.ssh/id_ed25519"),
            Some("bastion, hop2"),
            Some("accept-new"),
        );
        assert_eq!(
            preview,
            "ssh -p 2222 -J bastion,hop2 -i ~/.ssh/id_ed25519 -o StrictHostKeyChecking=accept-new djf@203.0.113.10"
        );
    }
}
