use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use aexus_contract::{HostId, HostSource, HostSpec, OsKind};

use crate::error::{RemoteError, RemoteResult};

const MAX_INCLUDE_DEPTH: usize = 8;

/// Returns the default OpenSSH user config path (`~/.ssh/config`).
pub fn default_ssh_config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".ssh").join("config"))
}

/// Infers an [`OsKind`] from SSH alias, hostname, user, and optional metadata hints.
///
/// Checks macOS/Darwin before Windows so substrings like `"darwin"` never falsely match `"win"`.
pub fn infer_os_kind(
    alias: &str,
    hostname: &str,
    user: Option<&str>,
    extra_hints: &[&str],
) -> OsKind {
    let mut combined = String::new();
    combined.push_str(alias);
    combined.push(' ');
    combined.push_str(hostname);
    if let Some(u) = user {
        combined.push(' ');
        combined.push_str(u);
    }
    for hint in extra_hints {
        combined.push(' ');
        combined.push_str(hint);
    }

    let lower = combined.to_ascii_lowercase();
    let tokens: Vec<&str> = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();

    if lower.contains("kali") {
        return OsKind::Kali;
    }
    if lower.contains("ubuntu") {
        return OsKind::Ubuntu;
    }
    if lower.contains("debian") {
        return OsKind::Debian;
    }
    if lower.contains("macos")
        || lower.contains("darwin")
        || lower.contains("osx")
        || lower.contains("macbook")
        || tokens.contains(&"mac")
    {
        return OsKind::MacOs;
    }
    if lower.contains("windows")
        || lower.contains("win32")
        || lower.contains("win64")
        || tokens
            .iter()
            .any(|t| *t == "win" || t.starts_with("win10") || t.starts_with("win11"))
    {
        return OsKind::Windows;
    }
    if lower.contains("linux")
        || tokens.iter().any(|t| {
            matches!(
                *t,
                "centos" | "fedora" | "arch" | "alpine" | "rhel" | "rocky" | "alma"
            )
        })
    {
        return OsKind::Linux;
    }

    OsKind::Unknown
}

#[derive(Debug, Default, Clone)]
struct RawHostBlock {
    hostname: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    identity_file: Option<String>,
    proxy_jump: Option<String>,
}

impl RawHostBlock {
    fn apply_directive(&mut self, key: &str, value: &str) {
        match key {
            "hostname" if self.hostname.is_none() => {
                self.hostname = Some(value.to_owned());
            }
            "user" if self.user.is_none() => {
                self.user = Some(value.to_owned());
            }
            "port" if self.port.is_none() => {
                if let Ok(port) = value.parse::<u16>() {
                    self.port = Some(port);
                }
            }
            "identityfile" if self.identity_file.is_none() => {
                self.identity_file = Some(expand_tilde(value));
            }
            "proxyjump" if self.proxy_jump.is_none() && !value.eq_ignore_ascii_case("none") => {
                self.proxy_jump = Some(value.to_owned());
            }
            _ => {}
        }
    }

    fn apply_defaults(&mut self, defaults: &RawHostBlock) {
        if self.user.is_none() {
            self.user = defaults.user.clone();
        }
        if self.port.is_none() {
            self.port = defaults.port;
        }
        if self.identity_file.is_none() {
            self.identity_file = defaults.identity_file.clone();
        }
        if self.proxy_jump.is_none() {
            self.proxy_jump = defaults.proxy_jump.clone();
        }
    }
}

#[derive(Debug, Clone, Default)]
enum ActiveStanza {
    #[default]
    None,
    GlobalWildcard,
    Concrete(Vec<String>),
    IgnoredMatch,
}

#[derive(Default)]
struct ParseState {
    order: Vec<String>,
    blocks: HashMap<String, RawHostBlock>,
    global_defaults: RawHostBlock,
    active: ActiveStanza,
}

impl ParseState {
    fn finalize(mut self) -> Vec<HostSpec> {
        let mut out = Vec::with_capacity(self.order.len());
        for alias in self.order {
            if let Some(mut block) = self.blocks.remove(&alias) {
                block.apply_defaults(&self.global_defaults);
                let hostname = block.hostname.unwrap_or_else(|| alias.clone());
                let os = infer_os_kind(&alias, &hostname, block.user.as_deref(), &[]);
                out.push(HostSpec {
                    id: HostId::new(alias.clone()),
                    name: alias.clone(),
                    alias,
                    hostname,
                    port: block.port.unwrap_or(22),
                    user: block.user,
                    identity_file: block.identity_file,
                    os,
                    default_dir: None,
                    source: HostSource::SshConfig,
                    proxy_jump: block.proxy_jump,
                });
            }
        }
        out
    }

    fn feed_line<F>(&mut self, raw_line: &str, mut on_include: F)
    where
        F: FnMut(&str),
    {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            return;
        }

        let Some((raw_key, raw_value)) = split_key_value(line) else {
            return;
        };
        let key = raw_key.to_ascii_lowercase();
        let value = strip_surrounding_quotes(raw_value.trim());

        match key.as_str() {
            "include" => {
                for pattern in split_shell_words(value) {
                    on_include(&pattern);
                }
            }
            "host" => {
                let patterns = split_shell_words(value);
                if patterns.is_empty() {
                    self.active = ActiveStanza::None;
                    return;
                }
                let has_wildcard_all = patterns.iter().any(|p| p == "*");
                let concrete: Vec<String> = patterns
                    .into_iter()
                    .filter(|p| !is_wildcard_or_negated(p))
                    .collect();

                if concrete.is_empty() {
                    if has_wildcard_all {
                        self.active = ActiveStanza::GlobalWildcard;
                    } else {
                        self.active = ActiveStanza::None;
                    }
                } else {
                    for alias in &concrete {
                        if !self.blocks.contains_key(alias) {
                            self.order.push(alias.clone());
                            self.blocks.insert(alias.clone(), RawHostBlock::default());
                        }
                    }
                    self.active = ActiveStanza::Concrete(concrete);
                }
            }
            "match" => {
                self.active = ActiveStanza::IgnoredMatch;
            }
            _ => match &self.active {
                ActiveStanza::None | ActiveStanza::GlobalWildcard => {
                    self.global_defaults.apply_directive(&key, value);
                }
                ActiveStanza::Concrete(aliases) => {
                    for alias in aliases {
                        if let Some(block) = self.blocks.get_mut(alias) {
                            block.apply_directive(&key, value);
                        }
                    }
                }
                ActiveStanza::IgnoredMatch => {}
            },
        }
    }
}

/// Parses an OpenSSH config string into concrete [`HostSpec`] entries.
///
/// Wildcard-only blocks (`Host *`, `Host *.prod`, `Host !excluded`) are skipped as hosts,
/// while `Host *` defaults (`User`, `Port`, `IdentityFile`, `ProxyJump`) are applied as
/// fallbacks to concrete hosts following OpenSSH first-match-wins semantics.
pub fn parse_ssh_config_str(content: &str) -> Vec<HostSpec> {
    let mut state = ParseState::default();
    for line in content.lines() {
        state.feed_line(line, |_| {});
    }
    state.finalize()
}

/// Loads concrete [`HostSpec`] entries from `~/.ssh/config` (or a custom path),
/// resolving `Include` directives and glob patterns safely with cycle/depth protection.
pub fn load_ssh_config_hosts(path: Option<&Path>) -> RemoteResult<Vec<HostSpec>> {
    let target_path = match path {
        Some(p) => p.to_path_buf(),
        None => match default_ssh_config_path() {
            Some(p) => p,
            None => return Ok(Vec::new()),
        },
    };

    if !target_path.exists() {
        return Ok(Vec::new());
    }

    let base_ssh_dir = target_path
        .parent()
        .map(Path::to_path_buf)
        .or_else(|| dirs::home_dir().map(|h| h.join(".ssh")))
        .unwrap_or_else(|| PathBuf::from("."));

    let mut state = ParseState::default();
    let mut visited = HashSet::new();
    load_file_recursive(&target_path, &base_ssh_dir, 0, &mut visited, &mut state)?;
    Ok(state.finalize())
}

fn load_file_recursive(
    file_path: &Path,
    base_ssh_dir: &Path,
    depth: usize,
    visited: &mut HashSet<PathBuf>,
    state: &mut ParseState,
) -> RemoteResult<()> {
    if depth > MAX_INCLUDE_DEPTH {
        return Ok(());
    }
    let canonical = fs::canonicalize(file_path).unwrap_or_else(|_| file_path.to_path_buf());
    if !visited.insert(canonical) {
        return Ok(());
    }

    let content = fs::read_to_string(file_path).map_err(|err| {
        RemoteError::SshConfigParse(format!(
            "unable to read SSH config {}: {err}",
            file_path.display()
        ))
    })?;

    let mut pending_includes = Vec::new();
    for line in content.lines() {
        state.feed_line(line, |pattern| {
            pending_includes.push(pattern.to_owned());
        });
        if !pending_includes.is_empty() {
            let includes = std::mem::take(&mut pending_includes);
            for pattern in includes {
                let matched_files = resolve_include_glob(&pattern, base_ssh_dir);
                for included_path in matched_files {
                    if included_path.is_file() {
                        let _ = load_file_recursive(
                            &included_path,
                            base_ssh_dir,
                            depth + 1,
                            visited,
                            state,
                        );
                    }
                }
            }
        }
    }

    Ok(())
}

/// Expands `~/` prefix against the user's home directory.
pub fn expand_tilde(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    } else if path == "~"
        && let Some(home) = dirs::home_dir()
    {
        return home.to_string_lossy().into_owned();
    }
    path.to_owned()
}

fn resolve_include_glob(pattern: &str, base_ssh_dir: &Path) -> Vec<PathBuf> {
    let expanded = expand_tilde(pattern);
    let pattern_path = Path::new(&expanded);
    let full_pattern = if pattern_path.is_absolute() {
        pattern_path.to_path_buf()
    } else {
        base_ssh_dir.join(pattern_path)
    };

    let full_str = full_pattern.to_string_lossy();
    if !full_str.contains('*') && !full_str.contains('?') {
        return if full_pattern.exists() {
            vec![full_pattern]
        } else {
            Vec::new()
        };
    }

    let Some(parent) = full_pattern.parent() else {
        return Vec::new();
    };
    let Some(file_glob) = full_pattern.file_name().and_then(|s| s.to_str()) else {
        return Vec::new();
    };

    // Handle single-level directory globs like `config.d/*` or `hosts/*.conf`
    let parent_str = parent.to_string_lossy();
    if parent_str.contains('*') || parent_str.contains('?') {
        // Expand one parent level if needed (e.g. `conf.d/*/config`)
        let mut results = Vec::new();
        for dir in resolve_include_glob(&parent_str, base_ssh_dir) {
            if dir.is_dir() {
                results.extend(match_files_in_dir(&dir, file_glob));
            }
        }
        results.sort();
        return results;
    }

    let mut results = match_files_in_dir(parent, file_glob);
    results.sort();
    results
}

fn match_files_in_dir(dir: &Path, glob: &str) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut matched = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(name) = path.file_name().and_then(|s| s.to_str())
            && glob_match(glob, name)
        {
            matched.push(path);
        }
    }
    matched
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }

    pi == p.len()
}

fn is_wildcard_or_negated(pattern: &str) -> bool {
    pattern.is_empty()
        || pattern.starts_with('!')
        || pattern.contains('*')
        || pattern.contains('?')
}

fn split_key_value(line: &str) -> Option<(&str, &str)> {
    // OpenSSH allows either whitespace or `=` between keyword and arguments.
    let mut split_idx = None;
    for (idx, ch) in line.char_indices() {
        if ch.is_ascii_whitespace() || ch == '=' {
            split_idx = Some((idx, ch));
            break;
        }
    }
    let (idx, sep) = split_idx?;
    let key = &line[..idx];
    let mut rest = line[idx + sep.len_utf8()..].trim_start();
    if sep != '='
        && let Some(stripped) = rest.strip_prefix('=')
    {
        rest = stripped.trim_start();
    }
    if key.is_empty() || rest.is_empty() {
        return None;
    }
    Some((key, rest))
}

fn strip_surrounding_quotes(s: &str) -> &str {
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        &s[1..s.len() - 1]
    } else {
        s
    }
}

fn split_shell_words(input: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;

    for ch in input.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
            }
            c if c.is_ascii_whitespace() && !in_quotes => {
                if !current.is_empty() {
                    words.push(std::mem::take(&mut current));
                }
            }
            c => current.push(c),
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}
