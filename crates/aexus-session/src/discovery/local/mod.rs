pub mod antigravity;
pub mod claude;
pub mod cline;
pub mod codex;
pub(crate) mod codex_state;
pub mod dsh;
pub mod kilo;
pub mod opencode;
pub mod pi;
mod util;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use aexus_contract::{EngineKind, HostId, SessionId, TwoGenCache};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

pub use antigravity::{discover_antigravity_sessions_in, load_antigravity_history};
pub use claude::{discover_claude_sessions_in, encode_claude_project_slug, load_claude_history};
pub use cline::discover_cline_sessions_in;
pub use codex::{discover_codex_sessions_in, load_codex_history};
pub use dsh::{discover_dsh_sessions_in, load_dsh_history};
pub use kilo::discover_kilo_sessions_in;
pub use opencode::discover_opencode_sessions_in;
pub use pi::{discover_pi_sessions_in, encode_pi_project_slug, load_pi_history};

pub(crate) use util::{
    cwd_matches_filter, default_home_cwd, extract_text_from_content_value, file_timestamps_ms,
    first_line_truncated, normalize_cwd_for_match, now_ms, open_sqlite_readonly,
    parse_json_timestamp_ms, percent_decode, short_id, sqlite_value_to_ts_ms, strip_tag_block,
    unwrap_tag,
};

pub(crate) const MAX_CLAUDE_FILES: usize = 200;
pub(crate) const MAX_CODEX_FILES: usize = 200;
pub(crate) const MAX_ANTIGRAVITY_ROWS: usize = 200;
pub(crate) const MAX_OPENCODE_ROWS: usize = 200;
pub(crate) const MAX_DB_CACHE_ROWS: usize = 5_000;
pub(crate) const MAX_PI_FILES: usize = 250;
pub(crate) const MAX_DSH_FILES: usize = 200;
pub(crate) const MAX_CLINE_DIRS: usize = 200;
pub(crate) const MAX_METADATA_LINES: usize = 80;
pub(crate) const HEAD_SCAN_MAX_BYTES: u64 = 64 * 1024;
pub(crate) const TAIL_SCAN_MAX_BYTES: u64 = 32 * 1024;
pub(crate) const MAX_CACHED_FILE_ENTRIES: usize = 4096;
pub(crate) const MAX_CACHED_DB_ENTRIES: usize = 32;
pub(crate) const FULL_SCAN_FAST_TTL: Duration = Duration::from_millis(1200);
pub(crate) const KILO_CLI_CACHE_TTL: Duration = Duration::from_secs(30);
pub(crate) const MAX_TITLE_CHARS: usize = 100;
pub(crate) const MIN_VALID_EPOCH_MS: i64 = 946_684_800_000; // 2000-01-01T00:00:00Z
pub(crate) const KILO_CLI_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileStamp {
    pub(crate) mtime_ns: u128,
    pub(crate) len: u64,
}

#[derive(Clone)]
pub(crate) struct CachedFileSession {
    pub(crate) stamp: FileStamp,
    pub(crate) session: Option<DiscoveredSession>,
}

#[derive(Clone)]
pub(crate) struct RawCodexRolloutMeta {
    pub(crate) ext_id: String,
    pub(crate) cwd: String,
    pub(crate) agent_nickname: Option<String>,
    pub(crate) first_user_msg: Option<String>,
    pub(crate) created_at_ms: i64,
    pub(crate) mtime_ms: i64,
    pub(crate) source_path: PathBuf,
}

#[derive(Clone)]
pub(crate) struct CachedCodexRollout {
    pub(crate) stamp: FileStamp,
    pub(crate) meta: Option<RawCodexRolloutMeta>,
}

pub(crate) struct CodexIndexEntry {
    pub(crate) thread_name: Option<String>,
    pub(crate) updated_at_ms: Option<i64>,
}

pub(crate) type ArcIndexMap = std::sync::Arc<HashMap<String, CodexIndexEntry>>;

#[derive(Clone)]
pub(crate) struct CachedCodexIndex {
    pub(crate) stamp: FileStamp,
    pub(crate) entries: ArcIndexMap,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct DbStamp {
    pub(crate) db_mtime_ns: u128,
    pub(crate) db_len: u64,
    pub(crate) wal_mtime_ns: u128,
    pub(crate) wal_len: u64,
}

#[derive(Clone)]
pub(crate) struct CachedDbSessions {
    pub(crate) stamp: DbStamp,
    pub(crate) sessions: Vec<DiscoveredSession>,
}

pub(crate) struct CachedKiloCli {
    pub(crate) fetched_at: Instant,
    pub(crate) sessions: Vec<DiscoveredSession>,
}

pub(crate) struct CachedFullScan {
    pub(crate) fetched_at: Instant,
    pub(crate) project_cwd: Option<String>,
    pub(crate) sessions: Vec<DiscoveredSession>,
}

#[derive(Clone)]
pub(crate) struct CachedDirListing {
    pub(crate) dir_mtime_ns: u128,
    pub(crate) files: Vec<(PathBuf, i64, i64, FileStamp)>,
}

pub(crate) struct DiscoveryCache {
    pub(crate) files: TwoGenCache<PathBuf, CachedFileSession>,
    pub(crate) dir_listings: TwoGenCache<PathBuf, CachedDirListing>,
    pub(crate) codex_rollouts: TwoGenCache<PathBuf, CachedCodexRollout>,
    pub(crate) codex_indices: TwoGenCache<PathBuf, CachedCodexIndex>,
    pub(crate) dbs: TwoGenCache<PathBuf, CachedDbSessions>,
    pub(crate) canon_paths: TwoGenCache<String, Option<PathBuf>>,
    pub(crate) kilo_cli: Option<CachedKiloCli>,
    pub(crate) last_full_scan: Option<CachedFullScan>,
}

impl Default for DiscoveryCache {
    fn default() -> Self {
        Self {
            files: TwoGenCache::new(MAX_CACHED_FILE_ENTRIES),
            dir_listings: TwoGenCache::new(MAX_CACHED_FILE_ENTRIES),
            codex_rollouts: TwoGenCache::new(MAX_CACHED_FILE_ENTRIES),
            codex_indices: TwoGenCache::new(MAX_CACHED_DB_ENTRIES),
            dbs: TwoGenCache::new(MAX_CACHED_DB_ENTRIES),
            canon_paths: TwoGenCache::new(MAX_CACHED_FILE_ENTRIES),
            kilo_cli: None,
            last_full_scan: None,
        }
    }
}

impl DiscoveryCache {
    pub(crate) fn trim_if_needed(&mut self) {
        self.files.rotate_if_needed();
        self.dir_listings.rotate_if_needed();
        self.codex_rollouts.rotate_if_needed();
        self.codex_indices.rotate_if_needed();
        self.dbs.rotate_if_needed();
        self.canon_paths.rotate_if_needed();
    }
}

pub(crate) fn discovery_cache() -> &'static Mutex<DiscoveryCache> {
    static CACHE: OnceLock<Mutex<DiscoveryCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(DiscoveryCache::default()))
}

pub(crate) fn collect_jsonl_dir_cached(
    dir: &Path,
    prefix_filter: Option<&str>,
    force_stat_files: bool,
) -> Vec<(PathBuf, i64, i64, FileStamp)> {
    collect_ext_dir_cached(dir, "jsonl", prefix_filter, force_stat_files)
}

pub(crate) fn collect_ext_dir_cached(
    dir: &Path,
    ext: &str,
    prefix_filter: Option<&str>,
    force_stat_files: bool,
) -> Vec<(PathBuf, i64, i64, FileStamp)> {
    let Ok(dir_meta) = fs::metadata(dir) else {
        return Vec::new();
    };
    let dir_mtime_ns = make_file_stamp(&dir_meta).mtime_ns;

    if !force_stat_files
        && let Ok(guard) = discovery_cache().lock()
        && let Some(cached) = guard.dir_listings.get(dir)
        && cached.dir_mtime_ns == dir_mtime_ns
    {
        return cached.files.clone();
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some(ext) {
            continue;
        }
        if let Some(pref) = prefix_filter
            && !path
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with(pref))
        {
            continue;
        }
        if let Ok(meta) = entry.metadata()
            && meta.is_file()
        {
            let (btime, mtime) = file_timestamps_ms(&meta);
            files.push((path, btime, mtime, make_file_stamp(&meta)));
        }
    }

    if let Ok(mut guard) = discovery_cache().lock() {
        guard.trim_if_needed();
        guard.dir_listings.insert(
            dir.to_path_buf(),
            CachedDirListing {
                dir_mtime_ns,
                files: files.clone(),
            },
        );
    }
    files
}

pub(crate) fn resolve_cached_file_sessions<T, F>(
    items: Vec<(PathBuf, FileStamp, T)>,
    mut parse_miss: F,
) -> Vec<DiscoveredSession>
where
    F: FnMut(&Path, FileStamp, T) -> Option<DiscoveredSession>,
{
    if items.is_empty() {
        return Vec::new();
    }

    let mut hits: Vec<Option<Option<DiscoveredSession>>> = vec![None; items.len()];
    if let Ok(guard) = discovery_cache().lock() {
        for (idx, (path, stamp, _)) in items.iter().enumerate() {
            if let Some(cached) = guard.files.get(path)
                && cached.stamp == *stamp
            {
                hits[idx] = Some(cached.session.clone());
            }
        }
    }

    let mut results = Vec::with_capacity(items.len());
    let mut new_entries: Vec<(PathBuf, CachedFileSession)> = Vec::new();

    for ((path, stamp, payload), cached_hit) in items.into_iter().zip(hits) {
        let parsed = match cached_hit {
            Some(session) => session,
            None => {
                let session = parse_miss(&path, stamp, payload);
                new_entries.push((
                    path,
                    CachedFileSession {
                        stamp,
                        session: session.clone(),
                    },
                ));
                session
            }
        };
        if let Some(s) = parsed {
            results.push(s);
        }
    }

    if !new_entries.is_empty()
        && let Ok(mut guard) = discovery_cache().lock()
    {
        guard.trim_if_needed();
        for (path, entry) in new_entries {
            guard.files.insert(path, entry);
        }
    }

    results
}

pub(crate) fn refresh_top_file_stamps(
    files: &mut [(PathBuf, i64, i64, FileStamp)],
    refresh_top_n: usize,
) {
    for (path, btime, mtime, stamp) in files.iter_mut().take(refresh_top_n) {
        if let Ok(meta) = fs::metadata(&*path)
            && meta.is_file()
        {
            let (b, m) = file_timestamps_ms(&meta);
            *btime = b;
            *mtime = m;
            *stamp = make_file_stamp(&meta);
        }
    }
}

pub(crate) fn make_file_stamp(meta: &fs::Metadata) -> FileStamp {
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    FileStamp {
        mtime_ns,
        len: meta.len(),
    }
}

pub(crate) fn make_db_stamp(db_path: &Path) -> Option<DbStamp> {
    let db_meta = fs::metadata(db_path).ok()?;
    if !db_meta.is_file() {
        return None;
    }
    let db_stamp = make_file_stamp(&db_meta);
    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    let wal_stamp = fs::metadata(PathBuf::from(wal_os))
        .ok()
        .map(|m| make_file_stamp(&m))
        .unwrap_or(FileStamp {
            mtime_ns: 0,
            len: 0,
        });
    Some(DbStamp {
        db_mtime_ns: db_stamp.mtime_ns,
        db_len: db_stamp.len,
        wal_mtime_ns: wal_stamp.mtime_ns,
        wal_len: wal_stamp.len,
    })
}

/// A real CLI session discovered from local or remote on-disk storage for any of the 8 engines.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredSession {
    pub engine: EngineKind,
    pub external_session_id: String,
    pub title: String,
    pub cwd: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub source_path: Option<PathBuf>,
}

/// Role of a message extracted from an external session transcript.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryRole {
    User,
    Assistant,
}

/// A single chronological message parsed from an external session's on-disk history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredHistoryMessage {
    pub id: Option<String>,
    pub role: HistoryRole,
    pub text: String,
    pub timestamp_ms: i64,
}

/// Deterministic `SessionId` for a locally discovered external session.
pub fn discovered_session_id(engine: EngineKind, external_session_id: &str) -> SessionId {
    SessionId::new(format!("ext:{}:{external_session_id}", engine.as_str()))
}

/// Host-aware deterministic `SessionId` for a locally or remotely discovered external session.
pub fn discovered_session_id_for_host(
    host: &HostId,
    engine: EngineKind,
    external_session_id: &str,
) -> SessionId {
    if host.is_local() {
        discovered_session_id(engine, external_session_id)
    } else {
        SessionId::new(format!(
            "ext:{}:{}:{external_session_id}",
            host.as_str(),
            engine.as_str()
        ))
    }
}

/// Discovers real local sessions across all 8 BYO-CLI engines from their on-disk stores.
pub fn discover_all_local_sessions(project_cwd: Option<&str>) -> Vec<DiscoveredSession> {
    let cwd_key = project_cwd.map(ToOwned::to_owned);
    if let Ok(guard) = discovery_cache().lock()
        && let Some(ref cached) = guard.last_full_scan
        && cached.project_cwd == cwd_key
        && cached.fetched_at.elapsed() < FULL_SCAN_FAST_TTL
    {
        return cached.sessions.clone();
    }

    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };

    let claude_dir = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude"));
    let codex_home = codex_state::codex_home(&home);
    let agy_homes = vec![
        home.join(".gemini").join("antigravity"),
        home.join(".gemini").join("antigravity-cli"),
        home.join(".gemini").join("antigravity-ide"),
    ];
    let opencode_db = resolve_opencode_like_db_path(&home, "opencode", "opencode.db");
    let kilo_db = resolve_opencode_like_db_path(&home, "kilo", "kilo.db");
    let dsh_home = std::env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".dsh"));
    let custom_cline_dir = std::env::var_os("CLINE_DIR").map(PathBuf::from);
    let cline_data_dir = custom_cline_dir
        .clone()
        .unwrap_or_else(|| home.join(".cline"))
        .join("data");
    let exthost_cline_dir = custom_cline_dir.is_none().then(|| {
        home.join(".aexus-code")
            .join("exthost-storage")
            .join("global")
            .join("saoudrizwan.claude-dev")
    });
    let pi_sessions_dir = pi_sessions_dir(&home);

    let all = std::thread::scope(|s| {
        let h_claude = s.spawn(|| discover_claude_sessions_in(&claude_dir, project_cwd));
        let h_codex = s.spawn(|| discover_codex_sessions_in(&codex_home, project_cwd));
        let h_agy = s.spawn(|| discover_antigravity_sessions_in(&agy_homes, project_cwd));
        let h_open = s.spawn(|| discover_opencode_sessions_in(&opencode_db, project_cwd));
        let h_kilo = s.spawn(|| discover_kilo_sessions_in(&kilo_db, project_cwd, true));
        let h_dsh = s.spawn(|| discover_dsh_sessions_in(&dsh_home, project_cwd));
        let h_cline = s.spawn(|| {
            let mut out = discover_cline_sessions_in(&cline_data_dir, project_cwd);
            if let Some(ref ext_dir) = exthost_cline_dir {
                out.extend(discover_cline_sessions_in(ext_dir, project_cwd));
            }
            out
        });
        let h_pi = s.spawn(|| discover_pi_sessions_in(&pi_sessions_dir, project_cwd));

        let mut merged = Vec::new();
        for handle in [
            h_claude, h_codex, h_agy, h_open, h_kilo, h_dsh, h_cline, h_pi,
        ] {
            if let Ok(part) = handle.join() {
                merged.extend(part);
            }
        }
        merged
    });

    let mut deduped: HashMap<(EngineKind, String), DiscoveredSession> = HashMap::new();
    for session in all {
        let key = (session.engine, session.external_session_id.clone());
        match deduped.get(&key) {
            Some(existing) if existing.updated_at_ms >= session.updated_at_ms => {}
            _ => {
                deduped.insert(key, session);
            }
        }
    }

    let mut out: Vec<DiscoveredSession> = deduped.into_values().collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));

    if let Ok(mut guard) = discovery_cache().lock() {
        guard.trim_if_needed();
        guard.last_full_scan = Some(CachedFullScan {
            fetched_at: Instant::now(),
            project_cwd: cwd_key,
            sessions: out.clone(),
        });
    }

    out
}

/// Discovers real local sessions for a single `engine`.
pub fn discover_local_sessions_for_engine(
    engine: EngineKind,
    project_cwd: Option<&str>,
) -> Vec<DiscoveredSession> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    match engine {
        EngineKind::Claude => {
            let dir = std::env::var_os("CLAUDE_CONFIG_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".claude"));
            discover_claude_sessions_in(&dir, project_cwd)
        }
        EngineKind::Codex => {
            let dir = codex_state::codex_home(&home);
            discover_codex_sessions_in(&dir, project_cwd)
        }
        EngineKind::Antigravity => {
            let homes = vec![
                home.join(".gemini").join("antigravity"),
                home.join(".gemini").join("antigravity-cli"),
                home.join(".gemini").join("antigravity-ide"),
            ];
            discover_antigravity_sessions_in(&homes, project_cwd)
        }
        EngineKind::Opencode => discover_opencode_sessions_in(
            &resolve_opencode_like_db_path(&home, "opencode", "opencode.db"),
            project_cwd,
        ),
        EngineKind::Kilo => discover_kilo_sessions_in(
            &resolve_opencode_like_db_path(&home, "kilo", "kilo.db"),
            project_cwd,
            true,
        ),
        EngineKind::Dsh => {
            let dir = std::env::var_os("DSH_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".dsh"));
            discover_dsh_sessions_in(&dir, project_cwd)
        }
        EngineKind::Cline => {
            let custom = std::env::var_os("CLINE_DIR").map(PathBuf::from);
            let dir = custom
                .clone()
                .unwrap_or_else(|| home.join(".cline"))
                .join("data");
            let mut out = discover_cline_sessions_in(&dir, project_cwd);
            if custom.is_none() {
                let ext_dir = home
                    .join(".aexus-code")
                    .join("exthost-storage")
                    .join("global")
                    .join("saoudrizwan.claude-dev");
                for item in discover_cline_sessions_in(&ext_dir, project_cwd) {
                    if !out.iter().any(|s| s.external_session_id == item.external_session_id) {
                        out.push(item);
                    }
                }
                out.sort_by_key(|s| std::cmp::Reverse(s.updated_at_ms));
            }
            out
        }
        EngineKind::Pi => {
            let dir = pi_sessions_dir(&home);
            discover_pi_sessions_in(&dir, project_cwd)
        }
    }
}

pub(crate) fn resolve_opencode_like_db_path(
    home: &Path,
    app: &str,
    filename: &str,
) -> PathBuf {
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|s| !s.is_empty()) {
        return PathBuf::from(xdg).join(app).join(filename);
    }
    #[cfg(windows)]
    if let Some(local_app) = std::env::var_os("LOCALAPPDATA").filter(|s| !s.is_empty()) {
        let win_cand = PathBuf::from(local_app).join(app).join(filename);
        if win_cand.is_file() {
            return win_cand;
        }
    }
    home.join(".local").join("share").join(app).join(filename)
}

pub(crate) fn pi_sessions_dir(home: &Path) -> PathBuf {
    std::env::var_os("PI_CODING_AGENT_SESSION_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("PI_CODING_AGENT_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".pi/agent"))
                .join("sessions")
        })
}

/// Loads the chronological transcript history for a previously discovered external session.
pub fn load_discovered_history(
    engine: EngineKind,
    external_session_id: &str,
    source_path: Option<&Path>,
) -> Result<Vec<DiscoveredHistoryMessage>> {
    if engine == EngineKind::Codex
        && let Some(path) = source_path
        && let Some(history) = codex_state::projected_history(path, external_session_id, -1)
    {
        return Ok(history);
    }
    let Some(path) = source_path else {
        return Ok(Vec::new());
    };
    if !path.exists() {
        return Ok(Vec::new());
    }

    match engine {
        EngineKind::Claude => load_claude_history(path),
        EngineKind::Codex => load_codex_history(path),
        EngineKind::Antigravity => load_antigravity_history(path),
        EngineKind::Opencode | EngineKind::Kilo => {
            opencode::load_opencode_like_history(path, external_session_id)
        }
        EngineKind::Dsh => load_dsh_history(path),
        EngineKind::Cline => cline::load_cline_history(path),
        EngineKind::Pi => load_pi_history(path),
    }
}

/// Parses transcript bytes fetched from a remote SSH host using the same engine-specific
/// parser as local discovery (including `.jsonl.zstd` magic-byte decompression for DSH).
pub fn parse_discovered_history_from_bytes(
    engine: EngineKind,
    external_session_id: &str,
    bytes: &[u8],
) -> Result<Vec<DiscoveredHistoryMessage>> {
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    let ext = match engine {
        EngineKind::Cline => "json",
        EngineKind::Dsh if dsh::has_zstd_magic(bytes) => "jsonl.zstd",
        _ => "jsonl",
    };
    let tmp_path = std::env::temp_dir().join(format!(
        "aexus-remote-hist-{}-{}.{ext}",
        engine.as_str(),
        uuid::Uuid::new_v4()
    ));
    fs::write(&tmp_path, bytes)
        .with_context(|| format!("write temporary remote transcript {}", tmp_path.display()))?;
    let res = load_discovered_history(engine, external_session_id, Some(&tmp_path));
    let _ = fs::remove_file(&tmp_path);
    res
}

#[cfg(test)]
pub(crate) fn test_temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "aexus-session-disc-{tag}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}
