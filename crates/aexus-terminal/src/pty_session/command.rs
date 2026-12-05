use std::collections::HashSet;
use std::env;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use aexus_contract::{HostId, HostSpec, OsKind};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};

use super::PtySpawnConfig;
use super::remote_format::{
    format_posix_cd, format_posix_remote_program, format_posix_remote_raw_command,
    format_windows_remote_program, format_windows_remote_raw_command,
};

pub use super::remote_format::REMOTE_POSIX_AUGMENTED_PATH;

/// Per-host OpenSSH `StrictHostKeyChecking` policy for interactive SSH PTYs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SshHostKeyPolicy {
    /// `StrictHostKeyChecking=accept-new` (default).
    #[default]
    AcceptNew,
    /// `StrictHostKeyChecking=yes`.
    Strict,
    /// `StrictHostKeyChecking=no`.
    Off,
    /// Omit `-o StrictHostKeyChecking=...` and inherit from `~/.ssh/config`.
    Inherit,
}

impl SshHostKeyPolicy {
    pub const fn ssh_option_value(self) -> Option<&'static str> {
        match self {
            Self::AcceptNew => Some("accept-new"),
            Self::Strict => Some("yes"),
            Self::Off => Some("no"),
            Self::Inherit => None,
        }
    }

    pub fn from_preference_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "yes" | "strict" => Self::Strict,
            "no" | "off" => Self::Off,
            "" | "inherit" | "ssh_config" => Self::Inherit,
            _ => Self::AcceptNew,
        }
    }
}

/// Builds the OS-appropriate local shell/program or remote `ssh -tt` `CommandBuilder`.
///
/// Always checks `config.host.is_local()` BEFORE inspecting `program_override` or
/// `remote_command`, guaranteeing remote coding agents execute over `ssh -tt` rather than locally.
pub fn build_command(config: &PtySpawnConfig) -> CommandBuilder {
    if config.host.is_local() {
        build_local_command(config)
    } else {
        build_ssh_pty_command(config)
    }
}

fn build_local_command(config: &PtySpawnConfig) -> CommandBuilder {
    let mut cmd = if let Some((program, args)) = &config.program_override {
        let mut builder = CommandBuilder::new(program);
        builder.args(args);
        builder
    } else {
        let (shell, args) = default_local_shell();
        let mut builder = CommandBuilder::new(shell);
        builder.args(args);
        builder
    };

    if let Some(dir) = config.cwd.as_deref().filter(|d| !d.trim().is_empty()) {
        cmd.cwd(dir);
    }

    // Default terminal capability env (caller `config.env` may override these below).
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "vscode");

    // Merge/preserve augmented PATH unless caller explicitly supplies PATH in `config.env`.
    if !has_env_key(&config.env, "PATH") {
        cmd.env("PATH", augmented_path_env());
    }

    // Remove nested-session guard & caller-requested keys.
    cmd.env_remove("CLAUDECODE");
    for key in &config.env_remove {
        let trimmed = key.trim();
        if !trimmed.is_empty() {
            cmd.env_remove(trimmed);
        }
    }

    for (k, v) in &config.env {
        if k == "CLAUDECODE" {
            continue;
        }
        cmd.env(k, v);
    }

    // Invariant: never leak `CLAUDECODE` into local child PTYs.
    cmd.env_remove("CLAUDECODE");
    cmd
}

/// Builds an interactive `ssh -tt` command targeting a remote host with optional cwd.
pub fn build_ssh_command(
    host: &HostId,
    host_spec: Option<&HostSpec>,
    cwd: Option<&str>,
) -> CommandBuilder {
    let cfg = PtySpawnConfig {
        host: host.clone(),
        host_spec: host_spec.cloned(),
        cwd: cwd.map(ToOwned::to_owned),
        ..Default::default()
    };
    build_ssh_pty_command(&cfg)
}

/// Builds an interactive `ssh -tt` PTY command honoring `ControlMaster` multiplexing on Unix,
/// `HostSpec` transport fields, host-key policy, `cwd`, `program_override`, `remote_command`,
/// `env`, and `env_remove`.
pub fn build_ssh_pty_command(config: &PtySpawnConfig) -> CommandBuilder {
    let host = &config.host;
    let host_spec = config.host_spec.as_ref();

    let mut cmd = CommandBuilder::new("ssh");
    cmd.arg("-tt");

    let policy = config.ssh_host_key_policy.unwrap_or_default();
    if let Some(opt_val) = policy.ssh_option_value() {
        cmd.arg("-o");
        cmd.arg(format!("StrictHostKeyChecking={opt_val}"));
    }

    cmd.arg("-o");
    cmd.arg("ServerAliveInterval=15");
    cmd.arg("-o");
    cmd.arg("ServerAliveCountMax=3");

    if let Some(ctl_path) = ssh_control_socket_path(host, host_spec) {
        cmd.arg("-o");
        cmd.arg("ControlMaster=auto");
        cmd.arg("-o");
        cmd.arg("ControlPersist=120s");
        cmd.arg("-o");
        cmd.arg(format!("ControlPath={}", ctl_path.to_string_lossy()));
    }

    let is_windows = host_spec.is_some_and(|s| s.os == OsKind::Windows);

    let target = if let Some(spec) = host_spec {
        if spec.port != 22 && spec.port > 0 {
            cmd.arg("-p");
            cmd.arg(spec.port.to_string());
        }
        if let Some(identity) = spec.identity_file.as_deref().filter(|s| !s.trim().is_empty()) {
            cmd.arg("-i");
            cmd.arg(expand_local_tilde(identity));
        }
        if let Some(jump) = spec.proxy_jump.as_deref().filter(|s| !s.trim().is_empty()) {
            cmd.arg("-J");
            cmd.arg(jump.trim());
        }
        let host_part = if !spec.hostname.trim().is_empty() {
            spec.hostname.trim()
        } else if !spec.alias.trim().is_empty() {
            spec.alias.trim()
        } else {
            host.as_str()
        };
        if let Some(user) = spec.user.as_deref().filter(|u| !u.trim().is_empty()) {
            format!("{}@{host_part}", user.trim())
        } else {
            host_part.to_owned()
        }
    } else {
        host.as_str().to_owned()
    };

    cmd.arg(target);

    let effective_cwd = config
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty() && *d != "~" && *d != "~/");

    let explicit_remote_cmd = config
        .remote_command
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(raw_remote_cmd) = explicit_remote_cmd {
        let formatted = if is_windows {
            format_windows_remote_raw_command(
                effective_cwd,
                &config.env,
                &config.env_remove,
                raw_remote_cmd,
            )
        } else {
            format_posix_remote_raw_command(
                effective_cwd,
                &config.env,
                &config.env_remove,
                raw_remote_cmd,
            )
        };
        cmd.arg(formatted);
    } else if let Some((program, args)) = &config.program_override {
        let formatted = if is_windows {
            format_windows_remote_program(
                effective_cwd,
                &config.env,
                &config.env_remove,
                program,
                args,
            )
        } else {
            format_posix_remote_program(
                effective_cwd,
                &config.env,
                &config.env_remove,
                program,
                args,
            )
        };
        cmd.arg(formatted);
    } else if let Some(dir) = effective_cwd {
        if is_windows {
            let win_cwd = dir.trim_start_matches('/');
            if !win_cwd.is_empty() {
                cmd.arg(format!(
                    "(cd /d \"{}\" 2>nul || cd /d \"%USERPROFILE%\") && cmd",
                    win_cwd.replace('"', "")
                ));
            }
        } else {
            let cd_expr = format_posix_cd(dir);
            cmd.arg(format!("{cd_expr} && exec \"${{SHELL:-/bin/sh}}\" -l"));
        }
    }

    // Local `ssh` process environment: ensure terminal caps, augmented PATH to locate `ssh`,
    // and never propagate `CLAUDECODE`.
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "vscode");
    cmd.env("PATH", augmented_path_env());
    cmd.env_remove("CLAUDECODE");
    for (k, v) in &config.env {
        if matches!(
            k.as_str(),
            "TERM" | "COLORTERM" | "TERM_PROGRAM" | "SSH_AUTH_SOCK"
        ) {
            cmd.env(k, v);
        }
    }
    cmd
}

/// Computes the deterministic OpenSSH interactive ControlPath socket (`~/.aexus-code/ssh-ctl/i-<hash>`)
/// on Unix (returning `None` on Windows). Uses the same FNV-1a host identity hash as `aexus-remote`.
pub fn ssh_control_socket_path(host: &HostId, host_spec: Option<&HostSpec>) -> Option<PathBuf> {
    #[cfg(not(unix))]
    {
        let _ = (host, host_spec);
        None
    }

    #[cfg(unix)]
    {
        let hash = ssh_host_socket_hash(host, host_spec);
        let filename = format!("i-{hash}");
        let ctl_dir = dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("/tmp"))
            .join(".aexus-code")
            .join("ssh-ctl");
        let candidate = ctl_dir.join(&filename);
        // Guard against macOS/Linux sun_path 104-byte Unix socket path limit.
        if candidate.to_string_lossy().len() <= 96 {
            Some(candidate)
        } else {
            Some(PathBuf::from("/tmp/aexus-ssh-ctl").join(filename))
        }
    }
}

/// Ensures the parent directory of the interactive SSH ControlPath socket exists with `0o700` permissions.
pub(crate) fn ensure_ssh_ctl_dir(host: &HostId, host_spec: Option<&HostSpec>) {
    static CREATED_DIRS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

    let Some(sock) = ssh_control_socket_path(host, host_spec) else {
        return;
    };
    let Some(dir) = sock.parent() else {
        return;
    };

    let cache = CREATED_DIRS.get_or_init(|| Mutex::new(HashSet::new()));
    let already_ready = cache
        .lock()
        .ok()
        .is_some_and(|guard| guard.contains(dir) && dir.is_dir());
    if !already_ready && std::fs::create_dir_all(dir).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
        if let Ok(mut guard) = cache.lock() {
            guard.insert(dir.to_path_buf());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        if let Ok(meta) = std::fs::symlink_metadata(&sock)
            && !meta.file_type().is_socket()
        {
            let _ = std::fs::remove_file(&sock);
        }
    }
}

#[cfg(unix)]
fn ssh_host_socket_hash(host: &HostId, host_spec: Option<&HostSpec>) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let feed = |state: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *state ^= u64::from(b);
            *state = state.wrapping_mul(0x0000_0100_0000_01b3);
        }
        *state ^= 0xff;
        *state = state.wrapping_mul(0x0000_0100_0000_01b3);
    };

    if let Some(spec) = host_spec {
        feed(&mut h, spec.alias.as_bytes());
        feed(&mut h, spec.hostname.as_bytes());
        feed(&mut h, &spec.port.to_le_bytes());
        if let Some(user) = &spec.user {
            feed(&mut h, user.as_bytes());
        }
        if let Some(jump) = &spec.proxy_jump {
            feed(&mut h, jump.as_bytes());
        }
        if let Some(identity) = spec
            .identity_file
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            feed(&mut h, expand_local_tilde(identity).as_bytes());
        }
    } else {
        feed(&mut h, host.as_str().as_bytes());
    }
    format!("{h:016x}")
}

/// Builds a platform-appropriate augmented `PATH` preserving existing entries and ensuring
/// user/Homebrew/Cargo/Bun/Gemini/npm-global CLI directories are always searchable
/// (essential when launched from a macOS `.app` bundle with minimal inherited `PATH`).
pub fn augmented_path_env() -> String {
    let mut dirs_out: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            dirs_out.push(p);
        }
    };

    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            push_unique(dir);
        }
    }

    #[cfg(unix)]
    {
        if let Some(home) = dirs::home_dir() {
            push_unique(home.join(".npm-global/bin"));
            push_unique(home.join(".local/bin"));
            push_unique(home.join(".local/node-current/bin"));
            push_unique(home.join(".fnm/aliases/default/bin"));
            push_unique(home.join(".volta/bin"));
            push_unique(home.join(".opencode/bin"));
            push_unique(home.join(".gemini/bin"));
            push_unique(home.join(".cargo/bin"));
            push_unique(home.join(".bun/bin"));

            let nvm_node_dir = home.join(".nvm/versions/node");
            if let Ok(entries) = std::fs::read_dir(&nvm_node_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .filter_map(|e| e.ok())
                    .map(|e| e.path().join("bin"))
                    .filter(|p| p.is_dir())
                    .collect();
                versions.sort();
                versions.reverse();
                for v in versions {
                    push_unique(v);
                }
            }
        }
        push_unique(PathBuf::from("/opt/homebrew/bin"));
        push_unique(PathBuf::from("/usr/local/bin"));
        push_unique(PathBuf::from("/usr/bin"));
        push_unique(PathBuf::from("/bin"));
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = env::var_os("APPDATA") {
            push_unique(PathBuf::from(&appdata).join("npm"));
        }
        if let Some(local_appdata) = env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(&local_appdata);
            push_unique(base.join("Programs"));
            push_unique(base.join("Microsoft").join("WinGet").join("Links"));
        }
        if let Some(home) = dirs::home_dir() {
            push_unique(home.join(".npm-global").join("bin"));
            push_unique(home.join(".local").join("bin"));
            push_unique(home.join(".gemini").join("bin"));
            push_unique(home.join(".cargo").join("bin"));
            push_unique(home.join(".bun").join("bin"));
        }
    }

    env::join_paths(&dirs_out)
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_else(|_| env::var("PATH").unwrap_or_default())
}

fn has_env_key(env: &[(String, String)], target: &str) -> bool {
    env.iter().any(|(k, _)| {
        #[cfg(windows)]
        {
            k.eq_ignore_ascii_case(target)
        }
        #[cfg(not(windows))]
        {
            k == target
        }
    })
}

fn expand_local_tilde(path: &str) -> String {
    let trimmed = path.trim();
    if let Some(sub) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\"))
        && let Some(home) = dirs::home_dir()
    {
        return home.join(sub).to_string_lossy().into_owned();
    }
    trimmed.to_owned()
}

fn default_local_shell() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        for candidate in ["pwsh.exe", "powershell.exe"] {
            if command_exists_in_path(candidate) {
                return (candidate.to_owned(), Vec::new());
            }
        }
        let comspec = env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_owned());
        (comspec, Vec::new())
    }

    #[cfg(not(windows))]
    {
        if let Ok(shell) = env::var("SHELL") {
            let trimmed = shell.trim();
            if !trimmed.is_empty() && std::path::Path::new(trimmed).exists() {
                return (trimmed.to_owned(), Vec::new());
            }
        }
        for fallback in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
            if std::path::Path::new(fallback).exists() {
                return (fallback.to_owned(), Vec::new());
            }
        }
        ("/bin/sh".to_owned(), Vec::new())
    }
}

#[cfg(windows)]
fn command_exists_in_path(binary: &str) -> bool {
    let Some(paths) = env::var_os("PATH") else {
        return false;
    };
    env::split_paths(&paths).any(|dir| dir.join(binary).is_file())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexus_contract::HostSource;

    fn sample_windows_spec() -> HostSpec {
        HostSpec {
            id: HostId::new("legacy-f1965bb881bd3ace35af"),
            name: "BUPT-Windows".to_owned(),
            alias: "BUPT-Windows".to_owned(),
            hostname: "127.0.0.1".to_owned(),
            port: 12222,
            user: Some("djf".to_owned()),
            identity_file: Some("~/.ssh/id_ed25519_bupt_windows".to_owned()),
            os: OsKind::Windows,
            default_dir: Some("/C:/Users/djf".to_owned()),
            source: HostSource::LegacyImport,
            proxy_jump: Some("GPU-server".to_owned()),
        }
    }

    #[test]
    fn build_ssh_command_handles_windows_cwd_and_expands_identity_tilde() {
        let spec = sample_windows_spec();
        let cmd = build_ssh_command(
            &HostId::new("bupt-windows"),
            Some(&spec),
            Some("/c:/Users/djf"),
        );
        let argv: Vec<String> = cmd
            .get_argv()
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();

        assert!(argv.contains(&"-p".to_owned()));
        assert!(argv.contains(&"12222".to_owned()));
        assert!(argv.contains(&"-J".to_owned()));
        assert!(argv.contains(&"GPU-server".to_owned()));
        assert!(argv.contains(&"djf@127.0.0.1".to_owned()));

        let id_pos = argv.iter().position(|a| a == "-i").expect("-i present");
        assert!(
            !argv[id_pos + 1].starts_with("~/"),
            "identity_file should expand ~/, got {}",
            argv[id_pos + 1]
        );

        let remote_cmd = argv.last().expect("remote cmd present");
        assert!(
            remote_cmd.contains("cd /d \"c:/Users/djf\" 2>nul || cd /d \"%USERPROFILE%\") && cmd"),
            "expected Windows cd /d command, got: {remote_cmd}"
        );
        assert!(
            !remote_cmd.contains("/bin/sh"),
            "Windows target must not invoke /bin/sh: {remote_cmd}"
        );
    }

    #[test]
    fn build_command_remote_program_override_uses_ssh_tt_and_control_master() {
        let spec = HostSpec {
            id: HostId::new("gpu-box"),
            name: "GPU Box".to_owned(),
            alias: "gpu-box".to_owned(),
            hostname: "10.0.0.55".to_owned(),
            port: 2222,
            user: Some("ml".to_owned()),
            identity_file: Some("/Users/dev/.ssh/id_gpu".to_owned()),
            os: OsKind::Ubuntu,
            default_dir: Some("/srv/train".to_owned()),
            source: HostSource::User,
            proxy_jump: Some("bastion".to_owned()),
        };

        let cfg = PtySpawnConfig {
            host: spec.id.clone(),
            host_spec: Some(spec),
            cwd: Some("/srv/my repo".to_owned()),
            program_override: Some((
                "claude".to_owned(),
                vec!["--resume".to_owned(), "sess-123".to_owned()],
            )),
            env: vec![
                ("FOO".to_owned(), "bar baz".to_owned()),
                ("CLAUDECODE".to_owned(), "1".to_owned()),
            ],
            ssh_host_key_policy: Some(SshHostKeyPolicy::Strict),
            ..Default::default()
        };

        let cmd = build_command(&cfg);
        let argv: Vec<String> = cmd
            .get_argv()
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();

        assert_eq!(argv[0], "ssh");
        assert_eq!(argv[1], "-tt");
        assert!(argv.windows(2).any(|w| w == ["-o", "StrictHostKeyChecking=yes"]));
        assert!(argv.windows(2).any(|w| w == ["-o", "ServerAliveInterval=15"]));
        assert!(argv.windows(2).any(|w| w == ["-o", "ServerAliveCountMax=3"]));
        #[cfg(unix)]
        {
            assert!(argv.windows(2).any(|w| w == ["-o", "ControlMaster=auto"]));
            assert!(argv.windows(2).any(|w| w == ["-o", "ControlPersist=120s"]));
            assert!(
                argv.iter().any(|a| a.starts_with("ControlPath=") && a.contains("i-")),
                "expected Unix ControlPath with i-<hash>, got {argv:?}"
            );
        }

        let remote_cmd = argv.last().expect("remote command");
        assert!(remote_cmd.contains("cd -- '/srv/my repo' 2>/dev/null"));
        assert!(remote_cmd.contains("CLAUDECODE= PATH=\"$HOME/.npm-global/bin:"));
        assert!(remote_cmd.contains("FOO='bar baz'"));
        assert!(remote_cmd.contains("exec 'claude' '--resume' 'sess-123'"));
        assert!(!remote_cmd.contains("CLAUDECODE='1'"));
    }

    #[test]
    fn build_command_local_strips_claudecode_and_augments_path() {
        let cfg = PtySpawnConfig {
            host: HostId::local(),
            program_override: Some(("claude".to_owned(), vec!["--version".to_owned()])),
            env: vec![
                ("CLAUDECODE".to_owned(), "nested".to_owned()),
                ("CUSTOM_FLAG".to_owned(), "yes".to_owned()),
                ("TERM_PROGRAM".to_owned(), "aexus-code".to_owned()),
            ],
            env_remove: vec!["HOME_TEST_REMOVE".to_owned()],
            ..Default::default()
        };
        let cmd = build_command(&cfg);
        assert!(cmd.get_env("CLAUDECODE").is_none());
        assert_eq!(cmd.get_env("CUSTOM_FLAG").unwrap(), "yes");
        assert_eq!(cmd.get_env("TERM").unwrap(), "xterm-256color");
        assert_eq!(cmd.get_env("COLORTERM").unwrap(), "truecolor");
        assert_eq!(cmd.get_env("TERM_PROGRAM").unwrap(), "aexus-code");
        let path = cmd.get_env("PATH").expect("PATH present").to_string_lossy();
        assert!(!path.is_empty());
        #[cfg(unix)]
        {
            assert!(path.contains("/opt/homebrew/bin"));
            assert!(path.contains("/usr/local/bin"));
            if dirs::home_dir().is_some() {
                assert!(path.contains(".npm-global/bin"));
                assert!(path.contains(".local/bin"));
                assert!(path.contains(".gemini/bin"));
                assert!(path.contains(".cargo/bin"));
                assert!(path.contains(".bun/bin"));
            }
        }
    }
}
