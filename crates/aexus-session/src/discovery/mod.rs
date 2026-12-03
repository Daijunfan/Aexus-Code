pub mod config_models;
pub mod local;
pub mod model_parsers;
pub mod models;
pub mod proxy;
pub mod remote;
mod remote_posix;
mod remote_windows;

use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use aexus_contract::{EngineKind, EngineProbeStatus, ModelDescriptor};
use chrono::Utc;
use tokio::process::Command;
use tokio::sync::{Mutex, watch};

pub use models::{
    clamp_effort_for_model, default_models_for_engine, infer_context_window, merge_models,
    normalize_antigravity_model_and_effort, normalize_claude_model_and_effort,
    parse_agy_models_output, parse_pi_list_models_output, parse_slash_models_output,
    resolve_antigravity_wire_model, strip_antigravity_effort_suffix, supported_efforts_for_model,
};
pub use proxy::subprocess_proxy_env;

use config_models::discover_local_config_models;

/// Default TTL for cached engine probe results (30 seconds).
pub const DEFAULT_PROBE_TTL: Duration = Duration::from_secs(30);

/// Maximum time allowed for a non-interactive CLI probe command (`--version`, `models`).
pub const PROBE_CMD_TIMEOUT: Duration = Duration::from_secs(5);

const AUGMENTED_DIRS_TTL: Duration = Duration::from_secs(15);

struct CachedSearchDirs {
    raw_path: Option<OsString>,
    fetched_at: Instant,
    dirs: Vec<PathBuf>,
    joined_env: String,
}

fn search_dirs_cache() -> &'static StdMutex<Option<CachedSearchDirs>> {
    static CACHE: OnceLock<StdMutex<Option<CachedSearchDirs>>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(None))
}

/// Returns cross-platform augmented binary search directories so GUI launches
/// (e.g., macOS launchd with minimal `/usr/bin:/bin`) find all 8 installed CLIs.
pub fn augmented_search_dirs() -> Vec<PathBuf> {
    let current_path = env::var_os("PATH");
    if let Ok(guard) = search_dirs_cache().lock()
        && let Some(cached) = guard.as_ref()
        && cached.raw_path == current_path
        && cached.fetched_at.elapsed() < AUGMENTED_DIRS_TTL
    {
        return cached.dirs.clone();
    }

    let dirs_out = compute_augmented_search_dirs(current_path.as_deref());
    let joined_env = env::join_paths(&dirs_out)
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_else(|_| env::var("PATH").unwrap_or_default());

    if let Ok(mut guard) = search_dirs_cache().lock() {
        *guard = Some(CachedSearchDirs {
            raw_path: current_path,
            fetched_at: Instant::now(),
            dirs: dirs_out.clone(),
            joined_env,
        });
    }
    dirs_out
}

fn compute_augmented_search_dirs(path_var: Option<&std::ffi::OsStr>) -> Vec<PathBuf> {
    let mut dirs_out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            dirs_out.push(p);
        }
    };

    if let Some(path_var) = path_var {
        for dir in env::split_paths(path_var) {
            push_unique(dir);
        }
    }

    #[cfg(unix)]
    {
        if let Some(home) = dirs::home_dir() {
            push_unique(home.join(".opencode/bin"));
            push_unique(home.join(".npm-global/bin"));
            push_unique(home.join(".local/node-current/bin"));
            push_unique(home.join(".fnm/aliases/default/bin"));
            push_unique(home.join(".gemini/bin"));
            push_unique(home.join(".antigravity/antigravity/bin"));
            push_unique(home.join(".local/bin"));
            push_unique(home.join(".cargo/bin"));
            push_unique(home.join(".bun/bin"));
            push_unique(home.join("go/bin"));

            // Scan ~/.nvm/versions/node/*/bin (newest versions first)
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

            // Scan ~/.fnm/node-versions/*/installation/bin (newest versions first)
            let fnm_node_dir = home.join(".fnm/node-versions");
            if let Ok(entries) = std::fs::read_dir(&fnm_node_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .filter_map(|e| e.ok())
                    .map(|e| e.path().join("installation/bin"))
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
        push_unique(PathBuf::from("/opt/homebrew/sbin"));
        push_unique(PathBuf::from("/usr/local/bin"));
        push_unique(PathBuf::from("/usr/local/sbin"));
        push_unique(PathBuf::from("/Applications/Gemini.app/Contents/Helpers"));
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
            push_unique(base.clone());
            push_unique(base.join("Programs"));
            push_unique(base.join("Microsoft").join("WinGet").join("Links"));
        }
        if let Some(home) = dirs::home_dir() {
            push_unique(home.join(".opencode").join("bin"));
            push_unique(home.join(".cargo").join("bin"));
            push_unique(home.join(".local").join("bin"));
            push_unique(home.join(".gemini").join("bin"));
            push_unique(home.join(".bun").join("bin"));
            push_unique(home.join("go").join("bin"));
        }
    }

    dirs_out
}

/// Joins `augmented_search_dirs()` into a platform-appropriate `PATH` string.
pub fn augmented_path_env() -> String {
    let current_path = env::var_os("PATH");
    if let Ok(guard) = search_dirs_cache().lock()
        && let Some(cached) = guard.as_ref()
        && cached.raw_path == current_path
        && cached.fetched_at.elapsed() < AUGMENTED_DIRS_TTL
    {
        return cached.joined_env.clone();
    }
    let dirs = augmented_search_dirs();
    env::join_paths(&dirs)
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_else(|_| env::var("PATH").unwrap_or_default())
}

/// Resolves an executable binary name against `augmented_search_dirs()`.
pub fn resolve_binary(binary_name: &str) -> Option<PathBuf> {
    resolve_binary_in_dirs(binary_name, &augmented_search_dirs())
}

/// Resolves an executable binary name against an explicit list of directories.
pub fn resolve_binary_in_dirs(binary_name: &str, search_dirs: &[PathBuf]) -> Option<PathBuf> {
    let candidate_path = Path::new(binary_name);
    if candidate_path.is_absolute() && is_executable_file(candidate_path) {
        return Some(candidate_path.to_path_buf());
    }

    #[cfg(windows)]
    let exts: &[&str] = &["", ".exe", ".cmd", ".bat"];
    #[cfg(not(windows))]
    let exts: &[&str] = &[""];

    for dir in search_dirs {
        for ext in exts {
            let full = if ext.is_empty() {
                dir.join(binary_name)
            } else {
                dir.join(format!("{binary_name}{ext}"))
            };
            if is_executable_file(&full) {
                return Some(full);
            }
        }
    }
    None
}

pub(crate) fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Async probe trait allowing deterministic unit tests for singleflight & TTL behavior.
pub trait EngineProber: Send + Sync {
    fn probe_engine(
        &self,
        engine: EngineKind,
    ) -> Pin<Box<dyn Future<Output = EngineProbeStatus> + Send + '_>>;
}

/// Production non-interactive CLI prober.
/// NEVER launches interactive logins, browsers, or keychain dialogs.
#[derive(Debug, Default, Clone)]
pub struct DefaultCliProber;

impl EngineProber for DefaultCliProber {
    fn probe_engine(
        &self,
        engine: EngineKind,
    ) -> Pin<Box<dyn Future<Output = EngineProbeStatus> + Send + '_>> {
        Box::pin(async move { probe_engine_cli(engine).await })
    }
}

pub(crate) async fn run_noninteractive_cmd(binary: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new(binary);
    cmd.args(args)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env_remove("CLAUDECODE")
        .env("PATH", augmented_path_env())
        .env("CI", "1")
        .env("NO_COLOR", "1")
        .env("BROWSER", "false")
        .env("SSH_ASKPASS", "")
        .env("GIT_TERMINAL_PROMPT", "0");

    for (pk, pv) in subprocess_proxy_env() {
        cmd.env(pk, pv);
    }

    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            let _ = libc::setpgid(0, 0);
            Ok(())
        });
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {}: {e}", binary.display()))?;
    let pid = child.id().unwrap_or(0);
    let output = match tokio::time::timeout(PROBE_CMD_TIMEOUT, child.wait_with_output()).await {
        Ok(res) => res.map_err(|e| format!("probe wait failed: {e}"))?,
        Err(_) => {
            #[cfg(unix)]
            if let Ok(pid_i32) = libc::pid_t::try_from(pid)
                && pid_i32 > 1
            {
                unsafe {
                    libc::kill(-pid_i32, libc::SIGKILL);
                }
            }
            return Err(format!(
                "probe timed out after {}s",
                PROBE_CMD_TIMEOUT.as_secs()
            ));
        }
    };

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if output.status.success() {
        Ok(if !stdout.is_empty() { stdout } else { stderr })
    } else {
        let msg = if !stderr.is_empty() { stderr } else { stdout };
        Err(format!("exit {}: {}", output.status, msg))
    }
}

async fn probe_engine_cli(engine: EngineKind) -> EngineProbeStatus {
    let now_ms = Utc::now().timestamp_millis();
    let binary_name = engine.binary_name();
    let (config_models, binary_path) = tokio::task::spawn_blocking(move || {
        (
            discover_local_config_models(engine),
            resolve_binary(binary_name),
        )
    })
    .await
    .unwrap_or_else(|_| (Vec::new(), None));

    let Some(binary_path) = binary_path else {
        return EngineProbeStatus {
            engine,
            installed: false,
            binary_path: None,
            version: None,
            models: merge_models(config_models, default_models_for_engine(engine)),
            probed_at_ms: now_ms,
            error: Some(format!("binary `{binary_name}` not found in augmented PATH")),
        };
    };

    let version_fut = run_noninteractive_cmd(&binary_path, &["--version"]);
    let models_fut = async {
        match engine {
            EngineKind::Antigravity => run_noninteractive_cmd(&binary_path, &["models"])
                .await
                .map(|out| parse_agy_models_output(&out))
                .unwrap_or_default(),
            EngineKind::Kilo | EngineKind::Opencode => {
                run_noninteractive_cmd(&binary_path, &["models"])
                    .await
                    .map(|out| parse_slash_models_output(engine, &out))
                    .unwrap_or_default()
            }
            EngineKind::Pi => run_noninteractive_cmd(&binary_path, &["--list-models"])
                .await
                .map(|out| parse_pi_list_models_output(&out))
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    };
    let (version_res, cli_models) = tokio::join!(version_fut, models_fut);
    let (version, version_err) = match version_res {
        Ok(out) => (out.lines().next().map(|l| l.trim().to_owned()), None),
        Err(err) => (None, Some(err)),
    };

    let combined_dynamic = if engine == EngineKind::Antigravity && !cli_models.is_empty() {
        merge_models(cli_models, config_models)
    } else {
        merge_models(config_models, cli_models)
    };
    let models = merge_models(combined_dynamic, default_models_for_engine(engine));

    EngineProbeStatus {
        engine,
        installed: true,
        binary_path: Some(binary_path.to_string_lossy().into_owned()),
        version,
        models,
        probed_at_ms: Utc::now().timestamp_millis(),
        error: version_err,
    }
}

struct CachedEntry {
    status: EngineProbeStatus,
    fetched_at: Instant,
}

#[derive(Default)]
struct ProbeCacheState {
    entries: HashMap<EngineKind, CachedEntry>,
    in_flight: HashMap<EngineKind, watch::Receiver<Option<EngineProbeStatus>>>,
}

/// 30-second Singleflight dynamic prober cache for all 8 engines.
///
/// Concurrent `probe(engine, refresh)` calls coalesce into a single in-flight probe per engine.
pub struct EngineProbeCache {
    ttl: Duration,
    prober: Arc<dyn EngineProber>,
    state: Arc<Mutex<ProbeCacheState>>,
}

impl Default for EngineProbeCache {
    fn default() -> Self {
        Self::new()
    }
}

impl EngineProbeCache {
    pub fn new() -> Self {
        Self::with_prober(DEFAULT_PROBE_TTL, Arc::new(DefaultCliProber))
    }

    pub fn with_prober(ttl: Duration, prober: Arc<dyn EngineProber>) -> Self {
        Self {
            ttl,
            prober,
            state: Arc::new(Mutex::new(ProbeCacheState::default())),
        }
    }

    /// Probes one engine (or all 8 engines concurrently if `engine` is `None`).
    /// Concurrent callers for the same engine coalesce into 1 flight.
    pub async fn probe(
        &self,
        engine: Option<EngineKind>,
        refresh: bool,
    ) -> Vec<EngineProbeStatus> {
        let targets: Vec<EngineKind> = match engine {
            Some(e) => vec![e],
            None => EngineKind::ALL.to_vec(),
        };

        let mut handles = Vec::with_capacity(targets.len());
        for target in targets {
            let state = Arc::clone(&self.state);
            let prober = Arc::clone(&self.prober);
            let ttl = self.ttl;
            handles.push(tokio::spawn(async move {
                probe_single_coalesced(state, prober, ttl, target, refresh).await
            }));
        }

        let mut results = Vec::with_capacity(handles.len());
        for h in handles {
            if let Ok(status) = h.await {
                results.push(status);
            }
        }
        results
    }

    /// Probes a single engine with singleflight coalescing and TTL caching.
    pub async fn probe_one(&self, engine: EngineKind, refresh: bool) -> EngineProbeStatus {
        probe_single_coalesced(
            Arc::clone(&self.state),
            Arc::clone(&self.prober),
            self.ttl,
            engine,
            refresh,
        )
        .await
    }

    /// Returns cached models for `engine`, probing if not yet cached.
    pub async fn list_models(&self, engine: EngineKind) -> Vec<ModelDescriptor> {
        self.probe_one(engine, false).await.models
    }

    /// Returns cached `ModelDescriptor` metadata for `(engine, model_id)` if already probed in memory,
    /// without spawning any subprocesses.
    pub async fn cached_model_descriptor(
        &self,
        engine: EngineKind,
        model_id: &str,
    ) -> Option<ModelDescriptor> {
        let trimmed = model_id.trim();
        let normalized_base = match engine {
            EngineKind::Antigravity => normalize_antigravity_model_and_effort(trimmed, None).0,
            EngineKind::Claude => normalize_claude_model_and_effort(trimmed, None).0,
            _ => strip_antigravity_effort_suffix(trimmed).0.to_owned(),
        };
        let guard = self.state.lock().await;
        let cached = guard.entries.get(&engine)?;
        cached
            .status
            .models
            .iter()
            .find(|m| {
                m.id.eq_ignore_ascii_case(trimmed) || m.id.eq_ignore_ascii_case(&normalized_base)
            })
            .cloned()
    }
}

async fn probe_single_coalesced(
    state: Arc<Mutex<ProbeCacheState>>,
    prober: Arc<dyn EngineProber>,
    ttl: Duration,
    engine: EngineKind,
    refresh: bool,
) -> EngineProbeStatus {
    let maybe_rx_or_tx = {
        let mut guard = state.lock().await;
        if !refresh
            && let Some(cached) = guard.entries.get(&engine)
            && cached.fetched_at.elapsed() < ttl
        {
            return cached.status.clone();
        }

        if let Some(rx) = guard.in_flight.get(&engine) {
            Err(rx.clone())
        } else {
            let (tx, rx) = watch::channel(None);
            guard.in_flight.insert(engine, rx);
            Ok(tx)
        }
    };

    match maybe_rx_or_tx {
        Err(mut rx) => loop {
            if let Some(status) = rx.borrow().clone() {
                return status;
            }
            if rx.changed().await.is_err() {
                return prober.probe_engine(engine).await;
            }
        },
        Ok(tx) => {
            let status = prober.probe_engine(engine).await;
            {
                let mut guard = state.lock().await;
                guard.entries.insert(
                    engine,
                    CachedEntry {
                        status: status.clone(),
                        fetched_at: Instant::now(),
                    },
                );
                guard.in_flight.remove(&engine);
            }
            let _ = tx.send(Some(status.clone()));
            status
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    struct CountingProber {
        calls: Arc<AtomicUsize>,
        delay: Duration,
    }

    impl EngineProber for CountingProber {
        fn probe_engine(
            &self,
            engine: EngineKind,
        ) -> Pin<Box<dyn Future<Output = EngineProbeStatus> + Send + '_>> {
            let calls = Arc::clone(&self.calls);
            let delay = self.delay;
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(delay).await;
                EngineProbeStatus {
                    engine,
                    installed: true,
                    binary_path: Some(format!("/usr/local/bin/{}", engine.binary_name())),
                    version: Some("1.0.0-test".to_owned()),
                    models: default_models_for_engine(engine),
                    probed_at_ms: Utc::now().timestamp_millis(),
                    error: None,
                }
            })
        }
    }

    #[test]
    fn augmented_search_dirs_includes_required_unix_paths() {
        let dirs = augmented_search_dirs();
        let strings: Vec<String> = dirs
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        #[cfg(unix)]
        {
            assert!(strings.iter().any(|s| s.ends_with("/.npm-global/bin")));
            assert!(strings.iter().any(|s| s.ends_with("/.gemini/bin")));
            assert!(strings.iter().any(|s| s == "/opt/homebrew/bin"));
            assert!(strings.iter().any(|s| s == "/usr/local/bin"));
            assert!(strings.iter().any(|s| s.ends_with("/.local/bin")));
            assert!(strings.iter().any(|s| s.ends_with("/.cargo/bin")));
        }
        assert!(!augmented_path_env().is_empty());
    }

    #[tokio::test]
    async fn singleflight_coalesces_concurrent_probes_and_respects_ttl() {
        let calls = Arc::new(AtomicUsize::new(0));
        let prober = Arc::new(CountingProber {
            calls: Arc::clone(&calls),
            delay: Duration::from_millis(40),
        });
        let cache = Arc::new(EngineProbeCache::with_prober(
            Duration::from_secs(30),
            prober,
        ));

        let mut tasks = Vec::new();
        for _ in 0..10 {
            let c = Arc::clone(&cache);
            tasks.push(tokio::spawn(async move {
                c.probe_one(EngineKind::Claude, false).await
            }));
        }
        for t in tasks {
            let status = t.await.unwrap();
            assert_eq!(status.engine, EngineKind::Claude);
            assert!(status.installed);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let _ = cache.probe_one(EngineKind::Claude, false).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        let _ = cache.probe_one(EngineKind::Claude, true).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
}
