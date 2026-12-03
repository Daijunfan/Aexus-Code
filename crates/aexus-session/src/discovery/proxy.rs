use std::collections::HashMap;
use std::env;
use std::path::{Path, PathBuf};
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

const PROXY_CACHE_TTL: Duration = Duration::from_secs(30);

struct CachedProxyEnv {
    fetched_at: Instant,
    vars: Vec<(String, String)>,
}

fn proxy_env_cache() -> &'static StdMutex<Option<CachedProxyEnv>> {
    static CACHE: OnceLock<StdMutex<Option<CachedProxyEnv>>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(None))
}

/// Strips `//` line comments, `/* ... */` block comments, BOM, and trailing commas from JSONC text.
pub(crate) fn strip_jsonc(text: &str) -> String {
    let clean_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let bytes = clean_bom.as_bytes();
    let mut out = String::with_capacity(clean_bom.len());
    let mut i = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;

    while i < bytes.len() {
        let b = bytes[i];
        let next = bytes.get(i + 1).copied().unwrap_or(0);
        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
                out.push('\n');
            }
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && next == b'/' {
                in_block_comment = false;
                i += 2;
            } else {
                if b == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            continue;
        }
        if in_str {
            let ch = clean_bom[i..].chars().next().unwrap_or('\0');
            out.push(ch);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
            i += ch.len_utf8().max(1);
            continue;
        }
        if b == b'"' {
            in_str = true;
            out.push('"');
            i += 1;
            continue;
        }
        if b == b'/' && next == b'/' {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'/' && next == b'*' {
            in_block_comment = true;
            i += 2;
            continue;
        }
        let ch = clean_bom[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8().max(1);
    }

    // Remove trailing commas before `}` or `]` outside strings
    let mut cleaned = String::with_capacity(out.len());
    let out_bytes = out.as_bytes();
    let mut j = 0usize;
    let mut s_mode = false;
    let mut esc = false;
    while j < out_bytes.len() {
        let b = out_bytes[j];
        if s_mode {
            let ch = out[j..].chars().next().unwrap_or('\0');
            cleaned.push(ch);
            if esc {
                esc = false;
            } else if b == b'\\' {
                esc = true;
            } else if b == b'"' {
                s_mode = false;
            }
            j += ch.len_utf8().max(1);
            continue;
        }
        if b == b'"' {
            s_mode = true;
            cleaned.push('"');
            j += 1;
            continue;
        }
        if b == b',' {
            let mut k = j + 1;
            while k < out_bytes.len() && out_bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < out_bytes.len() && matches!(out_bytes[k], b'}' | b']') {
                j += 1;
                continue;
            }
        }
        let ch = out[j..].chars().next().unwrap_or('\0');
        cleaned.push(ch);
        j += ch.len_utf8().max(1);
    }
    cleaned
}

pub(crate) fn parse_json_loose_file(path: &Path) -> Option<Value> {
    use std::io::Read as _;

    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity((meta.len() as usize).min(2 * 1024 * 1024));
    file.take(2 * 1024 * 1024).read_to_end(&mut buf).ok()?;
    if buf.is_empty() {
        return None;
    }
    let raw = String::from_utf8_lossy(&buf);
    serde_json::from_str::<Value>(&raw)
        .ok()
        .or_else(|| serde_json::from_str::<Value>(&strip_jsonc(&raw)).ok())
}

fn merge_loopback_no_proxy(existing: &[String]) -> String {
    let mut seen = std::collections::HashSet::new();
    let mut merged = Vec::new();
    fn push_unique(
        seen: &mut std::collections::HashSet<String>,
        merged: &mut Vec<String>,
        item: &str,
    ) {
        let t = item.trim();
        if !t.is_empty() && seen.insert(t.to_ascii_lowercase()) {
            merged.push(t.to_owned());
        }
    }
    for e in existing {
        for part in e.split(',') {
            push_unique(&mut seen, &mut merged, part);
        }
    }
    if !seen.contains("*") {
        for lb in ["127.0.0.1", "localhost", "::1"] {
            push_unique(&mut seen, &mut merged, lb);
        }
    }
    merged.join(",")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn format_proxy_url(scheme: &str, host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed.contains(':') && !trimmed.starts_with('[') {
        format!("{scheme}://[{trimmed}]:{port}")
    } else {
        format!("{scheme}://{trimmed}:{port}")
    }
}

/// Parses macOS `scutil --proxy` dictionary output into `(proxy_url, exceptions_list)`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_scutil_proxy_output(text: &str) -> Option<(String, Vec<String>)> {
    let mut kv: HashMap<&str, &str> = HashMap::new();
    let mut exceptions: Vec<String> = Vec::new();
    let mut in_exceptions = false;
    let mut nested_depth = 0usize;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if in_exceptions {
            if line == "}" {
                in_exceptions = false;
                continue;
            }
            if let Some((_, val)) = line.split_once(':') {
                let item = val.trim();
                if !item.is_empty() {
                    exceptions.push(item.to_owned());
                }
            }
            continue;
        }
        if line.starts_with("ExceptionsList") && line.ends_with('{') {
            in_exceptions = true;
            continue;
        }
        if line.ends_with('{') {
            nested_depth += 1;
            continue;
        }
        if line == "}" {
            nested_depth = nested_depth.saturating_sub(1);
            continue;
        }
        if nested_depth <= 1
            && let Some((k, v)) = line.split_once(':')
        {
            kv.insert(k.trim(), v.trim());
        }
    }

    if kv.get("HTTPEnable") == Some(&"1")
        && let Some(host) = kv.get("HTTPProxy").copied().filter(|h| !h.is_empty())
        && let Some(port) = kv
            .get("HTTPPort")
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p > 0)
    {
        return Some((format_proxy_url("http", host, port), exceptions));
    }

    if kv.get("HTTPSEnable") == Some(&"1")
        && let Some(host) = kv.get("HTTPSProxy").copied().filter(|h| !h.is_empty())
        && let Some(port) = kv
            .get("HTTPSPort")
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p > 0)
    {
        return Some((format_proxy_url("http", host, port), exceptions));
    }

    if kv.get("SOCKSEnable") == Some(&"1")
        && let Some(host) = kv.get("SOCKSProxy").copied().filter(|h| !h.is_empty())
        && let Some(port) = kv
            .get("SOCKSPort")
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|&p| p > 0)
    {
        return Some((format_proxy_url("socks5h", host, port), exceptions));
    }

    None
}

#[cfg(target_os = "macos")]
fn detect_macos_system_proxy() -> Option<(String, Vec<String>)> {
    use std::io::Read as _;
    use std::os::unix::process::CommandExt as _;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;

    let scutil = Path::new("/usr/sbin/scutil");
    if !scutil.is_file() {
        return None;
    }

    let mut cmd = Command::new(scutil);
    cmd.arg("--proxy")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);

    let mut child = cmd.spawn().ok()?;
    let stdout_pipe = child.stdout.take();
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(1);
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(out) = stdout_pipe {
            let _ = out.take(64 * 1024).read_to_end(&mut buf);
        }
        let _ = tx.send(buf);
    });

    let deadline = Instant::now() + Duration::from_millis(300);
    let ok = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    if let Ok(pid_i32) = libc::pid_t::try_from(child.id())
                        && pid_i32 > 1
                    {
                        unsafe {
                            let rc = libc::kill(-pid_i32, libc::SIGKILL);
                            if rc != 0 {
                                libc::kill(pid_i32, libc::SIGKILL);
                            }
                        }
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                if let Ok(pid_i32) = libc::pid_t::try_from(child.id())
                    && pid_i32 > 1
                {
                    unsafe {
                        let rc = libc::kill(-pid_i32, libc::SIGKILL);
                        if rc != 0 {
                            libc::kill(pid_i32, libc::SIGKILL);
                        }
                    }
                }
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    if !ok {
        return None;
    }
    let bytes = rx.recv_timeout(Duration::from_millis(100)).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    parse_scutil_proxy_output(&text)
}

/// Resolves HTTP/HTTPS proxy & loopback `NO_PROXY` environment variables so macOS `.app`
/// GUI launches (with minimal `launchd` env) reach Antigravity/Codex/Claude endpoints while
/// keeping `127.0.0.1` (`kilo serve`, `opencode serve`, local model routers) off the proxy.
pub fn subprocess_proxy_env() -> Vec<(String, String)> {
    if let Ok(guard) = proxy_env_cache().lock()
        && let Some(cached) = guard.as_ref()
        && cached.fetched_at.elapsed() < PROXY_CACHE_TTL
    {
        return cached.vars.clone();
    }

    let vars = compute_subprocess_proxy_env();
    if let Ok(mut guard) = proxy_env_cache().lock() {
        *guard = Some(CachedProxyEnv {
            fetched_at: Instant::now(),
            vars: vars.clone(),
        });
    }
    vars
}

fn compute_subprocess_proxy_env() -> Vec<(String, String)> {
    let mut out = Vec::new();
    let env_proxy = [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ]
    .into_iter()
    .find_map(|k| {
        env::var(k)
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
    });

    let mut cfg_proxy: Option<String> = None;
    let mut cfg_support_off = false;
    let mut cfg_no_proxy: Vec<String> = Vec::new();

    if let Some(home) = dirs::home_dir() {
        let mut candidates: Vec<PathBuf> = Vec::new();
        #[cfg(target_os = "macos")]
        {
            candidates.push(home.join("Library/Application Support/Aexus Code/User/settings.json"));
            candidates.push(home.join("Library/Application Support/Aexus/User/settings.json"));
        }
        #[cfg(target_os = "linux")]
        {
            let xdg = env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".config"));
            candidates.push(xdg.join("Aexus Code/User/settings.json"));
            candidates.push(xdg.join("Aexus/User/settings.json"));
        }
        #[cfg(target_os = "windows")]
        if let Some(appdata) = env::var_os("APPDATA") {
            let base = PathBuf::from(appdata);
            candidates.push(base.join("Aexus Code\\User\\settings.json"));
            candidates.push(base.join("Aexus\\User\\settings.json"));
        }
        candidates.push(home.join(".aexus-code/settings.json"));
        candidates.push(home.join(".aexus-code/User/settings.json"));
        #[cfg(target_os = "macos")]
        candidates.push(home.join("Library/Application Support/Code/User/settings.json"));
        #[cfg(target_os = "linux")]
        {
            let xdg = env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".config"));
            candidates.push(xdg.join("Code/User/settings.json"));
        }
        #[cfg(target_os = "windows")]
        if let Some(appdata) = env::var_os("APPDATA") {
            candidates.push(PathBuf::from(appdata).join("Code\\User\\settings.json"));
        }

        for path in candidates {
            let Some(val) = parse_json_loose_file(&path) else {
                continue;
            };
            let Some(obj) = val.as_object() else {
                continue;
            };
            if let Some(sup) = obj.get("http.proxySupport").and_then(Value::as_str)
                && sup.trim().eq_ignore_ascii_case("off")
            {
                cfg_support_off = true;
                break;
            }
            if let Some(arr) = obj.get("http.noProxy").and_then(Value::as_array) {
                for item in arr.iter().filter_map(Value::as_str) {
                    if !item.trim().is_empty() {
                        cfg_no_proxy.push(item.trim().to_owned());
                    }
                }
            }
            if let Some(p) = obj.get("http.proxy").and_then(Value::as_str) {
                let pt = p.trim();
                let low = pt.to_ascii_lowercase();
                if low.starts_with("http://")
                    || low.starts_with("https://")
                    || low.starts_with("socks5://")
                    || low.starts_with("socks5h://")
                {
                    cfg_proxy = Some(pt.to_owned());
                    break;
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    if env_proxy.is_none()
        && !cfg_support_off
        && cfg_proxy.is_none()
        && let Some((sys_proxy, sys_exceptions)) = detect_macos_system_proxy()
    {
        cfg_proxy = Some(sys_proxy);
        cfg_no_proxy.extend(sys_exceptions);
    }

    if env_proxy.is_none() && cfg_support_off {
        out.push(("NO_PROXY".to_owned(), "*".to_owned()));
        out.push(("no_proxy".to_owned(), "*".to_owned()));
    } else if let Some(active_proxy) = env_proxy.or(cfg_proxy) {
        out.push(("HTTP_PROXY".to_owned(), active_proxy.clone()));
        out.push(("http_proxy".to_owned(), active_proxy.clone()));
        out.push(("HTTPS_PROXY".to_owned(), active_proxy.clone()));
        out.push(("https_proxy".to_owned(), active_proxy));

        let mut existing_np = Vec::new();
        if let Ok(v) = env::var("NO_PROXY") {
            existing_np.push(v);
        }
        if let Ok(v) = env::var("no_proxy") {
            existing_np.push(v);
        }
        existing_np.extend(cfg_no_proxy);
        let merged_np = merge_loopback_no_proxy(&existing_np);
        out.push(("NO_PROXY".to_owned(), merged_np.clone()));
        out.push(("no_proxy".to_owned(), merged_np));
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    if env::var_os("NODE_USE_SYSTEM_CA").is_none() {
        out.push(("NODE_USE_SYSTEM_CA".to_owned(), "1".to_owned()));
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_jsonc_comments_and_trailing_commas() {
        let jsonc = "// comment\n{\n  \"http.proxy\": \"http://127.0.0.1:7890\", /* inline */\n}";
        let val: Value = serde_json::from_str(&strip_jsonc(jsonc)).unwrap();
        assert_eq!(val["http.proxy"], "http://127.0.0.1:7890");
    }

    #[test]
    fn merges_loopback_no_proxy_without_duplicates() {
        let merged = merge_loopback_no_proxy(&["example.com, localhost".to_owned()]);
        assert!(merged.contains("example.com"));
        assert!(merged.contains("127.0.0.1"));
        assert!(merged.contains("localhost"));
        assert!(merged.contains("::1"));
    }

    #[test]
    fn parses_macos_scutil_proxy_dictionary_and_exceptions() {
        let sample = "\
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : localhost
    2 : *.local
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}
";
        let (proxy, exc) = parse_scutil_proxy_output(sample).expect("parsed system proxy");
        assert_eq!(proxy, "http://127.0.0.1:7897");
        assert_eq!(exc, vec!["127.0.0.1", "localhost", "*.local"]);

        let socks_only = "\
<dictionary> {
  HTTPEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 1080
  SOCKSProxy : ::1
}
";
        let (sproxy, _) = parse_scutil_proxy_output(socks_only).expect("parsed socks proxy");
        assert_eq!(sproxy, "socks5h://[::1]:1080");
    }
}
