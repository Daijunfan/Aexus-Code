use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read as _, Seek as _, SeekFrom};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use aexus_contract::EngineKind;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    DiscoveredSession, MAX_TITLE_CHARS, MIN_VALID_EPOCH_MS, antigravity, canonicalize_cached,
    claude, codex, codex_state, cwd_matches_filter, default_home_cwd, discover_claude_sessions_in,
    discover_cline_sessions_in, discover_codex_sessions_in, discover_dsh_sessions_in,
    discover_kilo_sessions_in, discover_opencode_sessions_in, discover_pi_sessions_in,
    file_timestamps_ms, first_line_truncated, normalize_cwd_for_match, now_ms,
    open_sqlite_readonly, parse_json_timestamp_ms, pi_sessions_dir, resolve_opencode_like_db_path,
    short_id, sqlite_value_to_ts_ms,
};

const PROCESS_SNAPSHOT_TTL: Duration = Duration::from_millis(600);
const WRITER_ACTIVE_FAST_TTL: Duration = Duration::from_millis(900);
const SUBPROCESS_TIMEOUT: Duration = Duration::from_millis(1500);
const SUBPROCESS_MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_OPEN_FILES_PER_PROC: usize = 4096;
const DAEMON_START_SLACK_MS: i64 = 5_000;
const PI_TAIL_SCAN_BYTES: u64 = 128 * 1024;

const MASK_CLAUDE: u16 = 1 << 0;
const MASK_CODEX: u16 = 1 << 1;
const MASK_ANTIGRAVITY: u16 = 1 << 2;
const MASK_OPENCODE: u16 = 1 << 3;
const MASK_KILO: u16 = 1 << 4;
const MASK_DSH: u16 = 1 << 5;
const MASK_CLINE: u16 = 1 << 6;
const MASK_PI: u16 = 1 << 7;
const MASK_EXTHOST: u16 = 1 << 8;
const MASK_GEMINI_CLI: u16 = 1 << 9;

fn engine_mask(engine: EngineKind) -> u16 {
    match engine {
        EngineKind::Claude => MASK_CLAUDE,
        EngineKind::Codex => MASK_CODEX,
        EngineKind::Antigravity => MASK_ANTIGRAVITY,
        EngineKind::Opencode => MASK_OPENCODE,
        EngineKind::Kilo => MASK_KILO,
        EngineKind::Dsh => MASK_DSH,
        EngineKind::Cline => MASK_CLINE,
        EngineKind::Pi => MASK_PI,
    }
}

/// Verified live local session activity across all 8 engines.
///
/// Every entry satisfies a strict two-factor invariant:
/// 1. Live host process or exclusive kernel lock evidence, AND
/// 2. Unclosed turn state in the engine's authoritative transcript/SQLite store
///    modified no earlier than the host process's lifetime.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalLiveSessionActivity {
    pub session: DiscoveredSession,
    pub pid: Option<u32>,
    pub last_activity_at_ms: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct LiveProc {
    pub(crate) pid: u32,
    pub(crate) started_at_ms: i64,
    pub(crate) command: String,
    pub(crate) engines: u16,
    pub(crate) cwd: Option<String>,
    pub(crate) open_files: Vec<PathBuf>,
}

impl LiveProc {
    fn supports(&self, mask: u16) -> bool {
        (self.engines & mask) != 0
    }

    fn matches_session_id(&self, ext_id: &str) -> bool {
        if ext_id.len() < 6 {
            return false;
        }
        contains_token_boundary(&self.command, ext_id)
    }

    fn has_open_file(&self, target: &Path) -> bool {
        if self.open_files.is_empty() {
            return false;
        }
        let target_str = target.to_string_lossy();
        let target_norm = normalize_cwd_for_match(&target_str);
        let target_canon = canonicalize_cached(&target_str);
        for opened in &self.open_files {
            if opened == target {
                return true;
            }
            let opened_str = opened.to_string_lossy();
            if !target_norm.is_empty() && normalize_cwd_for_match(&opened_str) == target_norm {
                return true;
            }
            if let Some(ref tc) = target_canon
                && canonicalize_cached(&opened_str).as_ref() == Some(tc)
            {
                return true;
            }
        }
        false
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ProcessSnapshot {
    pub(crate) procs: Vec<LiveProc>,
}

impl ProcessSnapshot {
    fn procs_for(&self, mask: u16) -> impl Iterator<Item = &LiveProc> {
        self.procs.iter().filter(move |p| p.supports(mask))
    }

    fn find_pid(&self, pid: u32) -> Option<&LiveProc> {
        self.procs.iter().find(|p| p.pid == pid)
    }
}

pub(crate) struct LocalStorePaths {
    pub(crate) claude_dir: PathBuf,
    pub(crate) codex_home: PathBuf,
    pub(crate) agy_homes: Vec<PathBuf>,
    pub(crate) opencode_db: PathBuf,
    pub(crate) kilo_db: PathBuf,
    pub(crate) dsh_home: PathBuf,
    pub(crate) cline_dirs: Vec<PathBuf>,
    pub(crate) pi_sessions_dir: PathBuf,
}

impl LocalStorePaths {
    fn from_env() -> Option<Self> {
        let home = dirs::home_dir()?;
        let claude_dir = std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude"));
        let codex_home = codex_state::codex_home(&home);
        let agy_homes = super::default_antigravity_homes(&home);

        let opencode_db = resolve_opencode_like_db_path(&home, "opencode", "opencode.db");
        let kilo_db = resolve_opencode_like_db_path(&home, "kilo", "kilo.db");
        let dsh_home = std::env::var_os("DSH_HOME")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".dsh"));

        let custom_cline = std::env::var_os("CLINE_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let cline_dirs = super::default_cline_data_dirs(&home, custom_cline.as_deref());
        let pi_sessions_dir = pi_sessions_dir(&home);

        Some(Self {
            claude_dir,
            codex_home,
            agy_homes,
            opencode_db,
            kilo_db,
            dsh_home,
            cline_dirs,
            pi_sessions_dir,
        })
    }
}

struct LiveActivityCache {
    snapshot: Option<(Instant, Arc<ProcessSnapshot>)>,
    active_keys: Option<(Instant, HashSet<(EngineKind, String)>)>,
}

fn live_activity_cache() -> &'static Mutex<LiveActivityCache> {
    static CACHE: OnceLock<Mutex<LiveActivityCache>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(LiveActivityCache {
            snapshot: None,
            active_keys: None,
        })
    })
}

fn get_process_snapshot() -> Arc<ProcessSnapshot> {
    if let Ok(guard) = live_activity_cache().lock()
        && let Some((at, ref snap)) = guard.snapshot
        && at.elapsed() < PROCESS_SNAPSHOT_TTL
    {
        return Arc::clone(snap);
    }
    let fresh = Arc::new(capture_process_snapshot());
    if let Ok(mut guard) = live_activity_cache().lock() {
        guard.snapshot = Some((Instant::now(), Arc::clone(&fresh)));
    }
    fresh
}

/// Discovers all locally running external sessions across all 8 engines using two-factor
/// verification (live OS process or kernel lock + open turn state in on-disk stores).
pub fn discover_local_live_sessions() -> Vec<LocalLiveSessionActivity> {
    let Some(paths) = LocalStorePaths::from_env() else {
        return Vec::new();
    };
    let snapshot = get_process_snapshot();
    let results = discover_local_live_sessions_inner(&paths, &snapshot);

    if let Ok(mut guard) = live_activity_cache().lock() {
        let keys: HashSet<(EngineKind, String)> = results
            .iter()
            .map(|item| (item.session.engine, item.session.external_session_id.clone()))
            .collect();
        guard.active_keys = Some((Instant::now(), keys));
    }

    results
}

/// Checks whether a local external session currently has an active external writer or running turn.
///
/// Safe to invoke synchronously from UI/CLI paths: Codex lock probing uses a direct non-blocking
/// `flock` syscall (<0.01ms), and non-Codex checks reuse the recent live-activity cache when warm.
pub fn local_session_writer_active(
    engine: EngineKind,
    external_session_id: &str,
    source_path: Option<&Path>,
) -> bool {
    let ext_id = external_session_id.trim();
    if ext_id.is_empty() {
        return false;
    }

    if engine == EngineKind::Codex && codex_state::thread_writer_active(ext_id) {
        return true;
    }

    if let Some(path) = source_path
        && path.is_file()
        && codex_state::writer_holds_lock(path)
    {
        return true;
    }

    if let Ok(guard) = live_activity_cache().lock()
        && let Some((at, ref keys)) = guard.active_keys
        && at.elapsed() < WRITER_ACTIVE_FAST_TTL
    {
        return keys.contains(&(engine, ext_id.to_owned()));
    }

    let snapshot = get_process_snapshot();
    let required_mask = engine_mask(engine)
        | match engine {
            EngineKind::Claude | EngineKind::Cline => MASK_EXTHOST,
            EngineKind::Antigravity => MASK_GEMINI_CLI,
            EngineKind::Opencode | EngineKind::Kilo => MASK_EXTHOST,
            EngineKind::Codex | EngineKind::Dsh | EngineKind::Pi => 0,
        };
    if snapshot.procs_for(required_mask).next().is_none() {
        return false;
    }
    let Some(paths) = LocalStorePaths::from_env() else {
        return false;
    };
    let results = discover_local_live_sessions_inner(&paths, &snapshot);
    let found = results.iter().any(|item| {
        item.session.engine == engine && item.session.external_session_id == ext_id
    });
    if let Ok(mut guard) = live_activity_cache().lock() {
        let keys: HashSet<(EngineKind, String)> = results
            .iter()
            .map(|item| (item.session.engine, item.session.external_session_id.clone()))
            .collect();
        guard.active_keys = Some((Instant::now(), keys));
    }
    found
}

pub(crate) fn discover_local_live_sessions_inner(
    paths: &LocalStorePaths,
    snapshot: &ProcessSnapshot,
) -> Vec<LocalLiveSessionActivity> {
    let mut active_map: HashMap<(EngineKind, String), LocalLiveSessionActivity> = HashMap::new();

    fn insert_active_into(
        active_map: &mut HashMap<(EngineKind, String), LocalLiveSessionActivity>,
        session: DiscoveredSession,
        pid: Option<u32>,
        activity_ms: i64,
    ) {
        let key = (session.engine, session.external_session_id.clone());
        let effective_ms = activity_ms.max(session.updated_at_ms);
        let mut updated_session = session;
        updated_session.updated_at_ms = effective_ms;
        match active_map.get(&key) {
            Some(existing) if existing.last_activity_at_ms >= effective_ms && existing.pid.is_some() => {}
            _ => {
                active_map.insert(
                    key,
                    LocalLiveSessionActivity {
                        session: updated_session,
                        pid,
                        last_activity_at_ms: effective_ms,
                    },
                );
            }
        }
    }

    // 1. Codex: Lock-holder path (100% E2E invariant: works even when flock is held by python3/test)
    //    + live Codex CLI/exec rollout path.
    let mut codex_claimed_pids: HashSet<u32> = HashSet::new();
    if let Some(locked_codex) = codex_state::running_codex_sessions_in(&paths.codex_home) {
        for sess in locked_codex {
            let matched_pid = resolve_codex_locked_pid(snapshot, &paths.codex_home, &sess);
            if let Some(pid) = matched_pid
                && let Some(p) = snapshot.find_pid(pid)
                && !is_shared_multi_session_daemon(p)
            {
                codex_claimed_pids.insert(pid);
            }
            let ts = sess.updated_at_ms;
            insert_active_into(&mut active_map, sess, matched_pid, ts);
        }
    }
    if snapshot.procs_for(MASK_CODEX).next().is_some() {
        let mut open_codex_candidates: Vec<(DiscoveredSession, PathBuf, i64)> = Vec::new();
        for mut sess in discover_codex_sessions_in(&paths.codex_home, None) {
            if active_map.contains_key(&(EngineKind::Codex, sess.external_session_id.clone())) {
                continue;
            }
            let Some(rollout_path) = sess.source_path.clone() else {
                continue;
            };
            let Ok(meta) = fs::metadata(&rollout_path) else {
                continue;
            };
            let mtime_ms = file_timestamps_ms(&meta).1;
            sess.updated_at_ms = sess.updated_at_ms.max(mtime_ms);
            let (_, latest_status, turn_ts_ms) = codex_state::query_latest_thread_turn_status(
                &paths.codex_home,
                &sess.external_session_id,
            );
            if latest_status
                .as_deref()
                .is_some_and(|status| status != "inProgress")
                && turn_ts_ms.is_none_or(|ts| mtime_ms <= ts.saturating_add(2_000))
            {
                continue;
            }
            if !codex::codex_rollout_turn_open(&rollout_path) {
                continue;
            }
            open_codex_candidates.push((sess, rollout_path, mtime_ms));
        }

        // Pass 1: Bind direct FD / session-ID matches first so CWD fallback never steals their PID.
        let mut remaining_codex = Vec::new();
        for (sess, rollout_path, mtime_ms) in open_codex_candidates {
            if let Some((proc_ref, true)) = find_matching_proc_detailed(
                snapshot,
                MASK_CODEX,
                &sess.external_session_id,
                Some(rollout_path.as_path()),
                &sess.cwd,
                mtime_ms,
                &codex_claimed_pids,
            ) {
                if !is_shared_multi_session_daemon(proc_ref) {
                    codex_claimed_pids.insert(proc_ref.pid);
                }
                let pid = proc_ref.pid;
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(pid), ts);
            } else {
                remaining_codex.push((sess, rollout_path, mtime_ms));
            }
        }

        // Pass 2: CWD fallback skipping `codex_claimed_pids`.
        for (sess, rollout_path, mtime_ms) in remaining_codex {
            if let Some((proc_ref, direct_match)) = find_matching_proc_detailed(
                snapshot,
                MASK_CODEX,
                &sess.external_session_id,
                Some(rollout_path.as_path()),
                &sess.cwd,
                mtime_ms,
                &codex_claimed_pids,
            ) {
                if !direct_match
                    && !is_shared_multi_session_daemon(proc_ref)
                    && !codex_claimed_pids.insert(proc_ref.pid)
                {
                    continue;
                }
                let pid = proc_ref.pid;
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(pid), ts);
            }
        }
    }

    // 2. Claude Code: Native `~/.claude/sessions/<pid>.json` (v2.1.x+) + live CLI/exthost + open JSONL tail.
    if snapshot.procs_for(MASK_CLAUDE | MASK_EXTHOST).next().is_some() {
        let claude_pid_reg = read_live_claude_pid_sessions(&paths.claude_dir, snapshot);
        let discovered_claude = discover_claude_sessions_in(&paths.claude_dir, None);
        let mut claude_claimed_pids: HashSet<u32> = HashSet::new();

        for busy in &claude_pid_reg.busy_sessions {
            claude_claimed_pids.insert(busy.pid);
            if let Some(mut sess) = discovered_claude
                .iter()
                .find(|s| s.external_session_id == busy.session_id)
                .cloned()
            {
                let ts = sess.updated_at_ms.max(busy.activity_ms);
                sess.updated_at_ms = ts;
                insert_active_into(&mut active_map, sess, Some(busy.pid), ts);
            } else {
                let title = busy
                    .name
                    .clone()
                    .unwrap_or_else(|| format!("Claude Session {}", short_id(&busy.session_id)));
                let synth = DiscoveredSession {
                    engine: EngineKind::Claude,
                    external_session_id: busy.session_id.clone(),
                    title,
                    cwd: busy.cwd.clone(),
                    created_at_ms: busy.started_at_ms.max(MIN_VALID_EPOCH_MS + 1),
                    updated_at_ms: busy.activity_ms,
                    source_path: None,
                };
                insert_active_into(&mut active_map, synth, Some(busy.pid), busy.activity_ms);
            }
        }

        let mut open_claude_candidates: Vec<(DiscoveredSession, PathBuf, i64)> = Vec::new();
        for mut sess in discovered_claude {
            if active_map.contains_key(&(EngineKind::Claude, sess.external_session_id.clone())) {
                continue;
            }
            let Some(transcript_path) = sess.source_path.clone() else {
                continue;
            };
            let Ok(meta) = fs::metadata(&transcript_path) else {
                continue;
            };
            let mtime_ms = file_timestamps_ms(&meta).1;
            sess.updated_at_ms = sess.updated_at_ms.max(mtime_ms);

            // If `<pid>.json` explicitly reports this session as `idle`, do not mark it running
            // unless the JSONL transcript received a newer open-turn write after `statusUpdatedAt`.
            if let Some(&(_, idle_ts)) = claude_pid_reg.idle_sessions.get(&sess.external_session_id)
                && mtime_ms <= idle_ts.saturating_add(1_000)
            {
                continue;
            }

            if !claude::claude_transcript_turn_open(&transcript_path) {
                continue;
            }
            open_claude_candidates.push((sess, transcript_path, mtime_ms));
        }

        // Pass 1: Direct FD / `--resume` / `<pid>.json` / ExtHost FD matches claim their PIDs first.
        let mut remaining_claude = Vec::new();
        for (sess, transcript_path, mtime_ms) in open_claude_candidates {
            let exthost_fd_match = snapshot.procs_for(MASK_EXTHOST).find(|p| {
                p.has_open_file(&transcript_path)
                    && mtime_ms >= p.started_at_ms.saturating_sub(DAEMON_START_SLACK_MS)
            });
            let direct_hit = match find_matching_claude_proc(
                snapshot,
                &claude_pid_reg,
                &sess.external_session_id,
                transcript_path.as_path(),
                &sess.cwd,
                mtime_ms,
                &claude_claimed_pids,
            ) {
                Some((p, true)) => Some(p),
                _ => exthost_fd_match,
            };
            if let Some(proc_ref) = direct_hit {
                if !is_shared_multi_session_daemon(proc_ref) {
                    claude_claimed_pids.insert(proc_ref.pid);
                }
                let pid = proc_ref.pid;
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(pid), ts);
            } else {
                remaining_claude.push((sess, transcript_path, mtime_ms));
            }
        }

        // Pass 2: CWD fallback skipping `claude_claimed_pids`.
        for (sess, transcript_path, mtime_ms) in remaining_claude {
            if let Some((proc_ref, direct_match)) = find_matching_claude_proc(
                snapshot,
                &claude_pid_reg,
                &sess.external_session_id,
                transcript_path.as_path(),
                &sess.cwd,
                mtime_ms,
                &claude_claimed_pids,
            ) {
                if !direct_match
                    && !is_shared_multi_session_daemon(proc_ref)
                    && !claude_claimed_pids.insert(proc_ref.pid)
                {
                    continue;
                }
                let pid = proc_ref.pid;
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(pid), ts);
            }
        }
    }

    // 3. Antigravity: Live language_server / agy process + running top-level or subagent cascade,
    //    plus Gemini CLI (`~/.gemini/tmp/*/chats/session-*.json` + live `gemini` process).
    let agy_procs: Vec<&LiveProc> = snapshot.procs_for(MASK_ANTIGRAVITY).collect();
    if !agy_procs.is_empty() {
        let min_start = agy_procs
            .iter()
            .map(|p| p.started_at_ms)
            .min()
            .unwrap_or(0)
            .saturating_sub(DAEMON_START_SLACK_MS);
        let daemon_pids = antigravity::read_antigravity_daemon_pids(&paths.agy_homes);

        for sess in antigravity::running_antigravity_sessions_in(&paths.agy_homes, min_start) {
            let pid = select_antigravity_pid(&agy_procs, &daemon_pids, &sess);
            let ts = sess.updated_at_ms;
            insert_active_into(&mut active_map, sess, pid, ts);
        }
    }

    if snapshot.procs_for(MASK_GEMINI_CLI).next().is_some() {
        let mut gemini_claimed_pids: HashSet<u32> = HashSet::new();
        let mut open_gemini_candidates: Vec<(DiscoveredSession, PathBuf, i64)> = Vec::new();
        for mut sess in antigravity::discover_gemini_cli_open_turn_sessions(&paths.agy_homes) {
            let Some(chat_path) = sess.source_path.clone() else {
                continue;
            };
            let Ok(meta) = fs::metadata(&chat_path) else {
                continue;
            };
            let mtime_ms = file_timestamps_ms(&meta).1;
            sess.updated_at_ms = sess.updated_at_ms.max(mtime_ms);
            if !antigravity::is_gemini_cli_session_turn_open(&chat_path) {
                continue;
            }
            open_gemini_candidates.push((sess, chat_path, mtime_ms));
        }

        let mut remaining_gemini = Vec::new();
        for (sess, chat_path, mtime_ms) in open_gemini_candidates {
            if let Some((proc_ref, true)) = find_matching_proc_detailed(
                snapshot,
                MASK_GEMINI_CLI,
                &sess.external_session_id,
                Some(chat_path.as_path()),
                &sess.cwd,
                mtime_ms,
                &gemini_claimed_pids,
            ) {
                if !is_shared_multi_session_daemon(proc_ref) {
                    gemini_claimed_pids.insert(proc_ref.pid);
                }
                let pid = proc_ref.pid;
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(pid), ts);
            } else {
                remaining_gemini.push((sess, chat_path, mtime_ms));
            }
        }

        for (sess, chat_path, mtime_ms) in remaining_gemini {
            if let Some((proc_ref, direct_match)) = find_matching_proc_detailed(
                snapshot,
                MASK_GEMINI_CLI,
                &sess.external_session_id,
                Some(chat_path.as_path()),
                &sess.cwd,
                mtime_ms,
                &gemini_claimed_pids,
            ) {
                if !direct_match
                    && !is_shared_multi_session_daemon(proc_ref)
                    && !gemini_claimed_pids.insert(proc_ref.pid)
                {
                    continue;
                }
                let pid = proc_ref.pid;
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(pid), ts);
            }
        }
    }

    // 4. OpenCode & 5. Kilo: Live process (or Extension Host holding the SQLite DB) + open turn.
    for (engine, mask, db_path) in [
        (EngineKind::Opencode, MASK_OPENCODE, &paths.opencode_db),
        (EngineKind::Kilo, MASK_KILO, &paths.kilo_db),
    ] {
        let mut procs: Vec<&LiveProc> = snapshot.procs_for(mask).collect();
        if db_path.is_file() {
            for eh in snapshot.procs_for(MASK_EXTHOST) {
                if eh.has_open_file(db_path) {
                    procs.push(eh);
                }
            }
        }
        if !procs.is_empty() && db_path.is_file() {
            let min_start = procs
                .iter()
                .map(|p| p.started_at_ms)
                .min()
                .unwrap_or(0)
                .saturating_sub(DAEMON_START_SLACK_MS);
            let mut claimed_pids: HashSet<u32> = HashSet::new();
            for (sess, activity_ms) in
                running_opencode_like_sessions_in(db_path, engine, min_start)
            {
                let pid = find_matching_proc_detailed(
                    snapshot,
                    mask,
                    &sess.external_session_id,
                    sess.source_path.as_deref(),
                    &sess.cwd,
                    activity_ms,
                    &claimed_pids,
                )
                .map(|(p, direct)| {
                    if !direct && !is_shared_multi_session_daemon(p) {
                        claimed_pids.insert(p.pid);
                    }
                    p.pid
                })
                .or_else(|| procs.first().map(|p| p.pid));
                insert_active_into(&mut active_map, sess, pid, activity_ms);
            }
        }
    }

    // 6. DSH: Live dsh process + open turnBoundary / approvalState.turnOpen / plan.running.
    let dsh_procs: Vec<&LiveProc> = snapshot.procs_for(MASK_DSH).collect();
    if !dsh_procs.is_empty() {
        let min_start = dsh_procs
            .iter()
            .map(|p| p.started_at_ms)
            .min()
            .unwrap_or(0)
            .saturating_sub(DAEMON_START_SLACK_MS);
        let mut dsh_claimed_pids: HashSet<u32> = HashSet::new();
        for sess in discover_dsh_sessions_in(&paths.dsh_home, None) {
            if sess.updated_at_ms < min_start {
                continue;
            }
            let meta_json = paths
                .dsh_home
                .join("storages")
                .join("session_projcache")
                .join("sessions")
                .join(format!("{}.json", sess.external_session_id));
            if !dsh_session_turn_open(&meta_json) {
                continue;
            }
            let pid = find_matching_proc_detailed(
                snapshot,
                MASK_DSH,
                &sess.external_session_id,
                Some(&meta_json),
                &sess.cwd,
                sess.updated_at_ms,
                &dsh_claimed_pids,
            )
            .map(|(p, direct)| {
                if !direct && !is_shared_multi_session_daemon(p) {
                    dsh_claimed_pids.insert(p.pid);
                }
                p.pid
            })
            .or_else(|| dsh_procs.first().map(|p| p.pid));
            let ts = sess.updated_at_ms;
            insert_active_into(&mut active_map, sess, pid, ts);
        }
    }

    // 7. Cline: Live cline CLI (with <id>.json PID verification) or live exthost + open turn.
    if snapshot.procs_for(MASK_CLINE | MASK_EXTHOST).next().is_some() {
        let mut cline_claimed_pids: HashSet<u32> = HashSet::new();
        for cline_dir in &paths.cline_dirs {
            for mut sess in discover_cline_sessions_in(cline_dir, None) {
                let Some(ref src_path) = sess.source_path else {
                    continue;
                };
                let Ok(meta) = fs::metadata(src_path) else {
                    continue;
                };
                let mtime_ms = file_timestamps_ms(&meta).1;
                sess.updated_at_ms = sess.updated_at_ms.max(mtime_ms);

                let Some(matched_pid) = verify_cline_live_host(
                    snapshot,
                    src_path,
                    &sess.external_session_id,
                    &sess.cwd,
                    mtime_ms,
                    &mut cline_claimed_pids,
                ) else {
                    continue;
                };
                if !cline_messages_turn_open(src_path) {
                    continue;
                }
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(matched_pid), ts);
            }
        }
    }

    // 8. Pi: Live pi process + open JSONL leaf message turn.
    if snapshot.procs_for(MASK_PI).next().is_some() {
        let mut pi_claimed_pids: HashSet<u32> = HashSet::new();
        let mut open_pi_candidates: Vec<(DiscoveredSession, PathBuf, i64)> = Vec::new();
        for mut sess in discover_pi_sessions_in(&paths.pi_sessions_dir, None) {
            let Some(path) = sess.source_path.clone() else {
                continue;
            };
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            let mtime_ms = file_timestamps_ms(&meta).1;
            sess.updated_at_ms = sess.updated_at_ms.max(mtime_ms);
            if !pi_transcript_turn_open(&path) {
                continue;
            }
            open_pi_candidates.push((sess, path, mtime_ms));
        }

        let mut remaining_pi = Vec::new();
        for (sess, path, mtime_ms) in open_pi_candidates {
            if let Some((proc_ref, true)) = find_matching_proc_detailed(
                snapshot,
                MASK_PI,
                &sess.external_session_id,
                Some(path.as_path()),
                &sess.cwd,
                mtime_ms,
                &pi_claimed_pids,
            ) {
                if !is_shared_multi_session_daemon(proc_ref) {
                    pi_claimed_pids.insert(proc_ref.pid);
                }
                let pid = proc_ref.pid;
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(pid), ts);
            } else {
                remaining_pi.push((sess, path, mtime_ms));
            }
        }

        for (sess, path, mtime_ms) in remaining_pi {
            if let Some((proc_ref, direct_match)) = find_matching_proc_detailed(
                snapshot,
                MASK_PI,
                &sess.external_session_id,
                Some(path.as_path()),
                &sess.cwd,
                mtime_ms,
                &pi_claimed_pids,
            ) {
                if !direct_match
                    && !is_shared_multi_session_daemon(proc_ref)
                    && !pi_claimed_pids.insert(proc_ref.pid)
                {
                    continue;
                }
                let pid = proc_ref.pid;
                let ts = sess.updated_at_ms;
                insert_active_into(&mut active_map, sess, Some(pid), ts);
            }
        }
    }

    let mut out: Vec<LocalLiveSessionActivity> = active_map.into_values().collect();
    out.sort_unstable_by(|a, b| {
        b.last_activity_at_ms
            .cmp(&a.last_activity_at_ms)
            .then_with(|| a.session.external_session_id.cmp(&b.session.external_session_id))
    });
    out
}

fn find_matching_proc<'a>(
    snapshot: &'a ProcessSnapshot,
    mask: u16,
    ext_id: &str,
    source_path: Option<&Path>,
    session_cwd: &str,
    activity_ms: i64,
) -> Option<&'a LiveProc> {
    let empty: HashSet<u32> = HashSet::new();
    find_matching_proc_detailed(
        snapshot,
        mask,
        ext_id,
        source_path,
        session_cwd,
        activity_ms,
        &empty,
    )
    .map(|(p, _)| p)
}

fn is_shared_multi_session_daemon(proc_item: &LiveProc) -> bool {
    if (proc_item.engines & MASK_EXTHOST) != 0 {
        return true;
    }
    let lower = proc_item.command.to_ascii_lowercase();
    lower.contains("app-server")
        || lower.contains("exec-server")
        || lower.contains("codex-code-mode-host")
        || lower.contains(" serve ")
        || lower.ends_with(" serve")
        || lower.contains("--cline-hub-daemon")
        || lower.contains("language_server")
}

struct ClaudeBusyPidSession {
    pid: u32,
    session_id: String,
    cwd: String,
    name: Option<String>,
    started_at_ms: i64,
    activity_ms: i64,
}

#[derive(Default)]
struct ClaudePidRegistry {
    busy_sessions: Vec<ClaudeBusyPidSession>,
    idle_pids: HashMap<u32, i64>,
    idle_sessions: HashMap<String, (u32, i64)>,
    pid_bound_session: HashMap<u32, String>,
}

fn read_live_claude_pid_sessions(claude_dir: &Path, snapshot: &ProcessSnapshot) -> ClaudePidRegistry {
    let mut reg = ClaudePidRegistry::default();
    let sessions_dir = claude_dir.join("sessions");
    let Ok(entries) = fs::read_dir(&sessions_dir) else {
        return reg;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() > 256 * 1024 {
            continue;
        }
        let file_mtime_ms = file_timestamps_ms(&meta).1;
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(pid_u64) = val.get("pid").and_then(Value::as_u64) else {
            continue;
        };
        let Ok(pid) = u32::try_from(pid_u64) else {
            continue;
        };
        if pid <= 1 {
            continue;
        }
        let Some(live_proc) = snapshot.find_pid(pid).filter(|p| p.supports(MASK_CLAUDE)) else {
            continue;
        };
        let started_at_ms = val
            .get("startedAt")
            .or_else(|| val.get("started_at"))
            .and_then(parse_json_timestamp_ms)
            .unwrap_or(live_proc.started_at_ms);
        if started_at_ms > MIN_VALID_EPOCH_MS
            && live_proc.started_at_ms > started_at_ms.saturating_add(120_000)
        {
            continue;
        }
        let Some(session_id) = val
            .get("sessionId")
            .or_else(|| val.get("session_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
        else {
            continue;
        };
        let status = val
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        let status_ts = [
            val.get("statusUpdatedAt").and_then(parse_json_timestamp_ms),
            val.get("updatedAt").and_then(parse_json_timestamp_ms),
            Some(file_mtime_ms),
        ]
        .into_iter()
        .flatten()
        .max()
        .unwrap_or(file_mtime_ms);

        reg.pid_bound_session.insert(pid, session_id.clone());

        if matches!(
            status.as_str(),
            "busy" | "running" | "streaming" | "active" | "in_progress"
        ) {
            let cwd = val
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| live_proc.cwd.clone())
                .unwrap_or_else(default_home_cwd);
            let name = val
                .get("name")
                .and_then(Value::as_str)
                .map(|s| first_line_truncated(s, MAX_TITLE_CHARS))
                .filter(|s| !s.is_empty());
            reg.busy_sessions.push(ClaudeBusyPidSession {
                pid,
                session_id,
                cwd,
                name,
                started_at_ms,
                activity_ms: status_ts,
            });
        } else if matches!(status.as_str(), "idle" | "waiting" | "paused") {
            reg.idle_pids
                .entry(pid)
                .and_modify(|cur| *cur = (*cur).max(status_ts))
                .or_insert(status_ts);
            reg.idle_sessions
                .entry(session_id)
                .and_modify(|cur| {
                    if status_ts >= cur.1 {
                        *cur = (pid, status_ts);
                    }
                })
                .or_insert((pid, status_ts));
        }
    }

    reg
}

fn proc_has_explicit_other_session_flag(command: &str, ext_id: &str) -> bool {
    let tokens: Vec<&str> = command.split_whitespace().collect();
    for (i, &raw_tok) in tokens.iter().enumerate() {
        let tok = raw_tok.trim_matches(['"', '\'']);
        let candidate_opt = tok
            .strip_prefix("--resume=")
            .or_else(|| tok.strip_prefix("--session-id="))
            .or_else(|| tok.strip_prefix("--session="))
            .or_else(|| tok.strip_prefix("--conversation-id="))
            .or_else(|| {
                if matches!(
                    tok,
                    "--resume" | "-r" | "--session-id" | "--session" | "--conversation-id" | "resume"
                ) {
                    tokens.get(i + 1).copied()
                } else {
                    None
                }
            });
        if let Some(cand_raw) = candidate_opt {
            let cand = cand_raw.trim_matches(['"', '\'']);
            if cand.len() >= 6
                && !cand.starts_with('-')
                && !matches!(cand.to_ascii_lowercase().as_str(), "latest" | "last" | "recent")
                && cand != ext_id
            {
                return true;
            }
        }
    }
    false
}

fn find_matching_claude_proc<'a>(
    snapshot: &'a ProcessSnapshot,
    reg: &ClaudePidRegistry,
    ext_id: &str,
    transcript_path: &Path,
    session_cwd: &str,
    activity_ms: i64,
    claimed_pids: &HashSet<u32>,
) -> Option<(&'a LiveProc, bool)> {
    let eligible = |proc_item: &LiveProc| -> bool {
        if let Some(&idle_ts) = reg.idle_pids.get(&proc_item.pid)
            && activity_ms <= idle_ts.saturating_add(1_000)
        {
            return false;
        }
        if let Some(bound_sid) = reg.pid_bound_session.get(&proc_item.pid)
            && bound_sid != ext_id
            && !proc_item.has_open_file(transcript_path)
        {
            return false;
        }
        activity_ms >= proc_item.started_at_ms.saturating_sub(DAEMON_START_SLACK_MS)
    };

    for proc_item in snapshot.procs_for(MASK_CLAUDE) {
        if !eligible(proc_item) {
            continue;
        }
        if proc_item.has_open_file(transcript_path) || proc_item.matches_session_id(ext_id) {
            return Some((proc_item, true));
        }
        if reg.pid_bound_session.get(&proc_item.pid).map(String::as_str) == Some(ext_id) {
            return Some((proc_item, true));
        }
    }

    for proc_item in snapshot.procs_for(MASK_CLAUDE) {
        if !eligible(proc_item) {
            continue;
        }
        if !is_shared_multi_session_daemon(proc_item) && claimed_pids.contains(&proc_item.pid) {
            continue;
        }
        if proc_has_explicit_other_session_flag(&proc_item.command, ext_id) {
            continue;
        }
        if let Some(ref pcwd) = proc_item.cwd
            && !session_cwd.is_empty()
            && proc_cwd_matches_session(session_cwd, pcwd.as_str())
        {
            return Some((proc_item, false));
        }
    }

    None
}

fn proc_cwd_matches_session(session_cwd: &str, proc_cwd: &str) -> bool {
    let norm_proc = normalize_cwd_for_match(proc_cwd);
    if norm_proc.is_empty() {
        return false;
    }
    if norm_proc == "/" {
        return normalize_cwd_for_match(session_cwd) == "/";
    }
    cwd_matches_filter(session_cwd, Some(proc_cwd))
}

fn is_codex_auxiliary_host(command: &str) -> bool {
    command.to_ascii_lowercase().contains("codex-code-mode-host")
}

/// Resolves the live OS process PID for a lock-verified active Codex session while preserving
/// `None` when a test harness holds `thread-writer-locks/<id>.lock` without spawning `codex`.
fn resolve_codex_locked_pid(
    snapshot: &ProcessSnapshot,
    codex_home: &Path,
    sess: &DiscoveredSession,
) -> Option<u32> {
    let lock_path = codex_home
        .join("thread-writer-locks")
        .join(format!("{}.lock", sess.external_session_id));

    // 1. Exact open FD on `<id>.lock`, rollout `.jsonl`, or explicit session ID token in args.
    for proc_item in snapshot.procs_for(MASK_CODEX) {
        if proc_item.has_open_file(&lock_path) {
            return Some(proc_item.pid);
        }
    }
    for proc_item in snapshot.procs_for(MASK_CODEX) {
        if let Some(ref rollout_path) = sess.source_path
            && proc_item.has_open_file(rollout_path)
        {
            return Some(proc_item.pid);
        }
        if proc_item.matches_session_id(&sess.external_session_id) {
            return Some(proc_item.pid);
        }
    }

    // 2. Standard CWD + lifetime match (e.g. `codex` CLI launched inside the project directory).
    if let Some(proc_item) = find_matching_proc(
        snapshot,
        MASK_CODEX,
        &sess.external_session_id,
        sess.source_path.as_deref(),
        &sess.cwd,
        sess.updated_at_ms,
    ) {
        return Some(proc_item.pid);
    }

    // 3. `codex app-server` / daemon at `cwd == "/"` holding open FDs to `codex_home` SQLite stores.
    let home_norm = normalize_cwd_for_match(&codex_home.to_string_lossy());
    let home_canon = canonicalize_cached(&codex_home.to_string_lossy());
    let holds_codex_sqlite = |p: &LiveProc| -> bool {
        p.open_files.iter().any(|opened| {
            let Some(fname) = opened.file_name().and_then(|s| s.to_str()) else {
                return false;
            };
            let is_codex_db = fname.starts_with("state_")
                || fname.starts_with("thread_history_")
                || fname.starts_with("logs_")
                || fname.starts_with("codex.db");
            if !is_codex_db {
                return false;
            }
            if opened.starts_with(codex_home) {
                return true;
            }
            let opened_norm = normalize_cwd_for_match(&opened.to_string_lossy());
            if !home_norm.is_empty() && opened_norm.starts_with(&home_norm) {
                return true;
            }
            if let Some(ref hc) = home_canon
                && let Some(parent) = opened.parent()
                && canonicalize_cached(&parent.to_string_lossy())
                    .is_some_and(|pc| pc.starts_with(hc))
            {
                return true;
            }
            false
        })
    };

    if let Some(primary) = snapshot
        .procs_for(MASK_CODEX)
        .find(|p| !is_codex_auxiliary_host(&p.command) && holds_codex_sqlite(p))
    {
        return Some(primary.pid);
    }
    if let Some(aux) = snapshot
        .procs_for(MASK_CODEX)
        .find(|p| holds_codex_sqlite(p))
    {
        return Some(aux.pid);
    }

    // 4. Fallback to a live primary `codex app-server` / `codex` process (if any `MASK_CODEX` exists).
    snapshot
        .procs_for(MASK_CODEX)
        .find(|p| !is_codex_auxiliary_host(&p.command))
        .or_else(|| snapshot.procs_for(MASK_CODEX).next())
        .map(|p| p.pid)
}

fn is_antigravity_language_server(command: &str) -> bool {
    command.to_ascii_lowercase().contains("language_server")
}

fn extract_session_antigravity_home(sess: &DiscoveredSession) -> Option<PathBuf> {
    let sp = sess.source_path.as_deref()?;
    let mut cur = sp.parent();
    while let Some(dir) = cur {
        if matches!(
            dir.file_name().and_then(|s| s.to_str()),
            Some("brain" | "conversations" | "presence")
        ) {
            return dir.parent().map(Path::to_path_buf);
        }
        cur = dir.parent();
    }
    None
}

fn is_antigravity_store_handle(path: &Path) -> bool {
    if path.components().any(|c| c.as_os_str() == "presence") {
        return path
            .extension()
            .and_then(|s| s.to_str())
            .is_none_or(|ext| ext == "lock")
            || path
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.ends_with(".lock"));
    }
    let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    fname.starts_with("conversation_summaries.db")
        || fname.ends_with(".db")
        || fname.ends_with(".db-wal")
        || fname.ends_with(".db-shm")
        || fname.ends_with(".vscdb")
        || fname.ends_with(".vscdb-wal")
        || fname.ends_with(".vscdb-shm")
        || fname.ends_with(".lock")
}

fn proc_holds_antigravity_home_handle(proc_item: &LiveProc, home: &Path) -> bool {
    if proc_item.open_files.is_empty() {
        return false;
    }
    let home_norm = normalize_cwd_for_match(&home.to_string_lossy());
    let home_canon = canonicalize_cached(&home.to_string_lossy());
    proc_item.open_files.iter().any(|opened| {
        if !is_antigravity_store_handle(opened) {
            return false;
        }
        if opened.starts_with(home) {
            return true;
        }
        let opened_norm = normalize_cwd_for_match(&opened.to_string_lossy());
        if !home_norm.is_empty()
            && opened_norm
                .strip_prefix(&home_norm)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        {
            return true;
        }
        if let Some(ref hc) = home_canon
            && let Some(parent) = opened.parent()
            && canonicalize_cached(&parent.to_string_lossy()).is_some_and(|pc| pc.starts_with(hc))
        {
            return true;
        }
        false
    })
}

fn select_antigravity_pid(
    agy_procs: &[&LiveProc],
    daemon_pids: &[u32],
    sess: &DiscoveredSession,
) -> Option<u32> {
    let agy_home = extract_session_antigravity_home(sess);

    // 1a. Prefer a `language_server` holding an open FD or `ftxt` mmap directly referencing
    //     `<conv_id>` (`conversations/<id>.db{,-wal,-shm}`, `brain/<id>/...`, `presence/<id>.lock`).
    for p in agy_procs.iter().copied() {
        if !is_antigravity_language_server(&p.command) {
            continue;
        }
        if p.open_files
            .iter()
            .any(|f| f.to_string_lossy().contains(&sess.external_session_id))
        {
            return Some(p.pid);
        }
    }

    // 1b. Prefer a `language_server` holding this session's `agy_home` handles
    //     (`conversation_summaries.db{,-wal,-shm}`, `presence/*.lock`, `*.vscdb{,-wal,-shm}`).
    if let Some(ref home_dir) = agy_home {
        for p in agy_procs.iter().copied() {
            if is_antigravity_language_server(&p.command)
                && proc_holds_antigravity_home_handle(p, home_dir)
            {
                return Some(p.pid);
            }
        }
    }

    // 1c. Standalone `agy` / `antigravity-cli` process holding `<conv_id>` or `agy_home` handles.
    for p in agy_procs.iter().copied() {
        if p.open_files
            .iter()
            .any(|f| f.to_string_lossy().contains(&sess.external_session_id))
        {
            return Some(p.pid);
        }
        if let Some(ref home_dir) = agy_home
            && proc_holds_antigravity_home_handle(p, home_dir)
        {
            return Some(p.pid);
        }
    }

    // 2. Live PID listed in `daemon/hub_*.json` (prefer `language_server` entries first).
    if let Some(dpid) = daemon_pids.iter().copied().find(|dpid| {
        agy_procs
            .iter()
            .any(|p| p.pid == *dpid && is_antigravity_language_server(&p.command))
    }) {
        return Some(dpid);
    }
    if let Some(dpid) = daemon_pids
        .iter()
        .copied()
        .find(|dpid| agy_procs.iter().any(|p| p.pid == *dpid))
    {
        return Some(dpid);
    }

    // 3. Any `language_server` holding `.db-wal`/`.db-shm`/`.vscdb*`/`presence/*.lock`, then any
    //    `language_server`, before falling back to the Electron main binary.
    if let Some(ls_with_store) = agy_procs.iter().copied().find(|p| {
        is_antigravity_language_server(&p.command)
            && p.open_files.iter().any(|f| is_antigravity_store_handle(f))
    }) {
        return Some(ls_with_store.pid);
    }

    agy_procs
        .iter()
        .find(|p| is_antigravity_language_server(&p.command))
        .or_else(|| agy_procs.first())
        .map(|p| p.pid)
}

/// Returns `(matched_process, is_direct_id_or_fd_match)`.
fn find_matching_proc_detailed<'a>(
    snapshot: &'a ProcessSnapshot,
    mask: u16,
    ext_id: &str,
    source_path: Option<&Path>,
    session_cwd: &str,
    activity_ms: i64,
    claimed_pids: &HashSet<u32>,
) -> Option<(&'a LiveProc, bool)> {
    // Priority 1: Open file descriptor to the exact transcript file or explicit session ID flag,
    // modified within the host process's lifetime.
    for proc_item in snapshot.procs_for(mask) {
        let within_lifetime =
            activity_ms >= proc_item.started_at_ms.saturating_sub(DAEMON_START_SLACK_MS);
        if let Some(path) = source_path
            && proc_item.has_open_file(path)
            && within_lifetime
        {
            return Some((proc_item, true));
        }
        if proc_item.matches_session_id(ext_id) && within_lifetime {
            return Some((proc_item, true));
        }
    }

    // Priority 2: Exact/parent working directory match when the transcript was modified during
    // this process's lifetime (never treating a root `cwd == "/"` daemon as a wildcard, and
    // skipping non-shared processes already claimed by another concurrent session in the same CWD).
    for proc_item in snapshot.procs_for(mask) {
        if mask == MASK_CODEX && is_codex_auxiliary_host(&proc_item.command) {
            continue;
        }
        if !is_shared_multi_session_daemon(proc_item) && claimed_pids.contains(&proc_item.pid) {
            continue;
        }
        if proc_has_explicit_other_session_flag(&proc_item.command, ext_id) {
            continue;
        }
        let within_lifetime =
            activity_ms >= proc_item.started_at_ms.saturating_sub(DAEMON_START_SLACK_MS);
        if within_lifetime
            && let Some(ref pcwd) = proc_item.cwd
            && !session_cwd.is_empty()
            && proc_cwd_matches_session(session_cwd, pcwd.as_str())
        {
            return Some((proc_item, false));
        }
    }

    None
}

fn running_opencode_like_sessions_in(
    db_path: &Path,
    engine: EngineKind,
    min_started_at_ms: i64,
) -> Vec<(DiscoveredSession, i64)> {
    let Ok(conn) = open_sqlite_readonly(db_path) else {
        return Vec::new();
    };
    let columns: HashSet<String> = match conn
        .prepare("SELECT name FROM pragma_table_info('session')")
        .and_then(|mut s| {
            let mapped = s.query_map([], |row| row.get::<_, String>(0))?;
            Ok(mapped.filter_map(Result::ok).collect::<HashSet<_>>())
        }) {
        Ok(cols) => cols,
        Err(_) => return Vec::new(),
    };
    if !columns.contains("id") {
        return Vec::new();
    }

    let compact_col = if columns.contains("time_compacting") {
        "COALESCE(time_compacting, 0)"
    } else {
        "0"
    };
    let archive_pred = if columns.contains("time_archived") {
        "(time_archived IS NULL OR time_archived = 0)"
    } else {
        "1=1"
    };
    let parent_pred = if columns.contains("parent_id") {
        "(parent_id IS NULL OR parent_id = '')"
    } else {
        "1=1"
    };
    let updated_col = if columns.contains("time_updated") {
        "time_updated"
    } else {
        "0"
    };

    let sql = format!(
        "SELECT id, {updated_col}, {compact_col}
         FROM session
         WHERE {archive_pred} AND {parent_pred}
         ORDER BY {updated_col} DESC
         LIMIT 100"
    );
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |row| {
        let id: String = row.get(0)?;
        let updated_ms = sqlite_value_to_ts_ms(row.get_ref(1).ok()).unwrap_or(0);
        let compacting_ms = sqlite_value_to_ts_ms(row.get_ref(2).ok()).unwrap_or(0);
        Ok((id, updated_ms, compacting_ms))
    }) else {
        return Vec::new();
    };

    let mut active_ids: HashMap<String, i64> = HashMap::new();
    for (sid, updated_ms, compacting_ms) in rows.flatten() {
        if compacting_ms > MIN_VALID_EPOCH_MS && compacting_ms >= min_started_at_ms {
            active_ids.insert(sid, updated_ms.max(compacting_ms));
            continue;
        }
        let latest_msg: Option<(String, i64)> = conn
            .query_row(
                "SELECT data, COALESCE(time_updated, time_created)
                 FROM message
                 WHERE session_id = ?1
                 ORDER BY time_created DESC, rowid DESC
                 LIMIT 1",
                [&sid],
                |r| {
                    let data: String = r.get(0)?;
                    let ts = sqlite_value_to_ts_ms(r.get_ref(1).ok()).unwrap_or(updated_ms);
                    Ok((data, ts))
                },
            )
            .optional()
            .ok()
            .flatten();

        if let Some((raw_json, msg_ts)) = latest_msg {
            let effective_ts = msg_ts.max(updated_ms);
            if effective_ts >= min_started_at_ms && opencode_message_turn_open(&raw_json) {
                active_ids.insert(sid, effective_ts);
            }
        }
    }

    if active_ids.is_empty() {
        return Vec::new();
    }

    let discovered = match engine {
        EngineKind::Opencode => discover_opencode_sessions_in(db_path, None),
        EngineKind::Kilo => discover_kilo_sessions_in(db_path, None, false),
        _ => Vec::new(),
    };
    discovered
        .into_iter()
        .filter_map(|mut s| {
            let ts = active_ids.remove(&s.external_session_id)?;
            let updated_ms = s.updated_at_ms.max(ts);
            s.updated_at_ms = updated_ms;
            Some((s, updated_ms))
        })
        .collect()
}

fn opencode_message_turn_open(raw_json: &str) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(raw_json) else {
        return false;
    };
    if val.get("error").is_some_and(|e| !e.is_null()) {
        return false;
    }
    match val.get("role").and_then(Value::as_str) {
        Some("user" | "tool") => true,
        Some("assistant") => {
            if val.get("finish").and_then(Value::as_str) == Some("tool-calls") {
                return true;
            }
            let completed = val
                .pointer("/time/completed")
                .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
                .unwrap_or(0);
            completed <= 0 && val.get("finish").is_none_or(Value::is_null)
        }
        _ => false,
    }
}

fn dsh_session_turn_open(meta_json_path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(meta_json_path) else {
        return false;
    };
    let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let record = doc.get("record").unwrap_or(&doc);
    let origin = record
        .pointer("/identity/origin")
        .or_else(|| record.get("origin"))
        .and_then(Value::as_str);
    let parent_id = record
        .pointer("/identity/parentId")
        .or_else(|| record.get("parentId"))
        .or_else(|| record.pointer("/rows/subagent/val/parentId"))
        .and_then(Value::as_str);
    if origin == Some("subagent") || parent_id.is_some_and(|p| !p.trim().is_empty()) {
        return false;
    }
    let Some(rows) = record.get("rows") else {
        return false;
    };
    let approval_open = rows
        .pointer("/approvalState/val/turnOpen")
        .and_then(Value::as_bool)
        == Some(true);
    let boundary_open = rows
        .pointer("/turnBoundary/val/openTurnStartSeq")
        .and_then(Value::as_i64)
        .is_some_and(|seq| seq >= 0);
    let plan_running = rows
        .pointer("/plan/val/running")
        .and_then(Value::as_bool)
        == Some(true);
    approval_open || boundary_open || plan_running
}

fn verify_cline_live_host(
    snapshot: &ProcessSnapshot,
    source_path: &Path,
    ext_id: &str,
    session_cwd: &str,
    mtime_ms: i64,
    claimed_pids: &mut HashSet<u32>,
) -> Option<u32> {
    if let Some(parent) = source_path.parent() {
        let meta_file = parent.join(format!("{ext_id}.json"));
        if meta_file.is_file()
            && let Ok(raw) = fs::read_to_string(&meta_file)
            && let Ok(meta_val) = serde_json::from_str::<Value>(&raw)
        {
            if meta_val.get("ended_at").is_some_and(|v| !v.is_null())
                || meta_val.get("exit_code").is_some_and(|v| !v.is_null())
            {
                return None;
            }
            if let Some(status) = meta_val.get("status").and_then(Value::as_str)
                && matches!(
                    status,
                    "completed" | "failed" | "cancelled" | "canceled" | "aborted" | "stopped" | "exited"
                )
            {
                return None;
            }
            if let Some(pid_u64) = meta_val.get("pid").and_then(Value::as_u64)
                && let Ok(pid) = u32::try_from(pid_u64)
            {
                return snapshot
                    .find_pid(pid)
                    .filter(|p| {
                        p.supports(MASK_CLINE | MASK_EXTHOST)
                            && mtime_ms >= p.started_at_ms.saturating_sub(DAEMON_START_SLACK_MS)
                    })
                    .map(|p| {
                        if !is_shared_multi_session_daemon(p) {
                            claimed_pids.insert(p.pid);
                        }
                        p.pid
                    });
            }
        }
    }

    let is_exthost_store = source_path
        .to_string_lossy()
        .contains("saoudrizwan.claude-dev");
    if is_exthost_store {
        let fresh_cutoff = now_ms().saturating_sub(15 * 60 * 1_000);
        for p in snapshot.procs_for(MASK_EXTHOST | MASK_CLINE) {
            if mtime_ms >= p.started_at_ms.saturating_sub(DAEMON_START_SLACK_MS)
                && (p.has_open_file(source_path) || mtime_ms >= fresh_cutoff)
            {
                return Some(p.pid);
            }
        }
        return None;
    }

    find_matching_proc_detailed(
        snapshot,
        MASK_CLINE,
        ext_id,
        Some(source_path),
        session_cwd,
        mtime_ms,
        claimed_pids,
    )
    .map(|(p, direct)| {
        if !direct && !is_shared_multi_session_daemon(p) {
            claimed_pids.insert(p.pid);
        }
        p.pid
    })
}

fn cline_messages_turn_open(source_path: &Path) -> bool {
    let Ok(raw) = fs::read_to_string(source_path) else {
        return false;
    };
    let Ok(root) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    let messages_opt = if let Some(arr) = root.as_array() {
        Some(arr)
    } else {
        root.get("messages").and_then(Value::as_array)
    };
    let Some(messages) = messages_opt else {
        return false;
    };
    let Some(last) = messages.last() else {
        return false;
    };

    if last.get("partial").and_then(Value::as_bool) == Some(true) {
        return true;
    }

    if let Some(msg_type) = last.get("type").and_then(Value::as_str) {
        return match msg_type {
            "ask" => false,
            "say" => match last.get("say").and_then(Value::as_str) {
                Some("completion_result" | "error") => false,
                Some("api_req_started") => {
                    if let Some(text) = last.get("text").and_then(Value::as_str)
                        && let Ok(info) = serde_json::from_str::<Value>(text)
                    {
                        info.get("cost").is_none_or(Value::is_null)
                            && info.get("cancelReason").is_none_or(Value::is_null)
                    } else {
                        true
                    }
                }
                Some("task" | "user_feedback" | "tool") => true,
                _ => false,
            },
            _ => false,
        };
    }

    match last.get("role").and_then(Value::as_str) {
        Some("user") => true,
        Some("assistant") => last
            .get("content")
            .and_then(Value::as_array)
            .is_some_and(|arr| {
                arr.iter()
                    .any(|item| item.get("type").and_then(Value::as_str) == Some("tool_use"))
            }),
        _ => false,
    }
}

fn pi_transcript_turn_open(path: &Path) -> bool {
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    let len = meta.len();
    if len == 0 {
        return false;
    }
    let seek_offset = len.saturating_sub(PI_TAIL_SCAN_BYTES);
    if file.seek(SeekFrom::Start(seek_offset)).is_err() {
        return false;
    }
    let mut reader = BufReader::new(file);
    let mut raw_line = Vec::new();
    if seek_offset > 0 {
        let _ = reader.read_until(b'\n', &mut raw_line);
        raw_line.clear();
    }

    let mut turn_open = false;
    while reader.read_until(b'\n', &mut raw_line).is_ok_and(|n| n > 0) {
        let line = String::from_utf8_lossy(&raw_line);
        let trimmed = line.trim();
        if !trimmed.is_empty()
            && let Ok(ev) = serde_json::from_str::<Value>(trimmed)
            && ev.get("type").and_then(Value::as_str) == Some("message")
            && let Some(msg) = ev.get("message")
        {
            match msg.get("role").and_then(Value::as_str) {
                Some("user" | "toolResult" | "tool") => {
                    turn_open = true;
                }
                Some("assistant") => {
                    let stop_reason = msg
                        .get("stopReason")
                        .or_else(|| msg.get("stop_reason"))
                        .and_then(Value::as_str);
                    match stop_reason {
                        Some("toolUse" | "tool_use") => turn_open = true,
                        Some(_) => turn_open = false,
                        None => {
                            turn_open = msg
                                .get("content")
                                .and_then(Value::as_array)
                                .is_some_and(|arr| {
                                    arr.iter().any(|c| {
                                        matches!(
                                            c.get("type").and_then(Value::as_str),
                                            Some("toolCall" | "tool_use")
                                        )
                                    })
                                });
                        }
                    }
                }
                _ => {}
            }
        }
        raw_line.clear();
    }
    turn_open
}

fn capture_process_snapshot() -> ProcessSnapshot {
    let captured_at_ms = now_ms();
    let self_pid = std::process::id();

    #[cfg(unix)]
    {
        let ps_out = run_command_bounded(
            "/bin/ps",
            &["-axwwo", "pid=,ppid=,pgid=,etime=,stat=,command="],
            SUBPROCESS_TIMEOUT,
            SUBPROCESS_MAX_BYTES,
        )
        .or_else(|| {
            run_command_bounded(
                "ps",
                &["-ewwo", "pid=,ppid=,pgid=,etime=,stat=,args="],
                SUBPROCESS_TIMEOUT,
                SUBPROCESS_MAX_BYTES,
            )
        });
        let Some(raw_ps) = ps_out else {
            return ProcessSnapshot::default();
        };
        let mut procs = parse_unix_ps_output(&raw_ps, captured_at_ms, self_pid);
        if !procs.is_empty() {
            enrich_unix_open_files(&mut procs);
        }
        ProcessSnapshot { procs }
    }

    #[cfg(windows)]
    {
        let raw_ps = run_command_bounded(
            "powershell.exe",
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
            ],
            Duration::from_millis(1200),
            SUBPROCESS_MAX_BYTES,
        );
        let procs = raw_ps
            .as_deref()
            .map(|raw| parse_windows_cim_json(raw, captured_at_ms, self_pid))
            .unwrap_or_default();
        ProcessSnapshot { procs }
    }
}

#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn parse_unix_ps_output(
    raw: &str,
    captured_at_ms: i64,
    self_pid: u32,
) -> Vec<LiveProc> {
    let mut out = Vec::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_start();
        if line.is_empty() {
            continue;
        }
        let mut iter = line.split_whitespace();
        let Some(pid_s) = iter.next() else { continue };
        let Some(_ppid_s) = iter.next() else { continue };
        let Some(_pgid_s) = iter.next() else { continue };
        let Some(etime_s) = iter.next() else { continue };
        let Some(stat_s) = iter.next() else { continue };

        let Ok(pid) = pid_s.parse::<u32>() else {
            continue;
        };
        if pid <= 1 || pid == self_pid {
            continue;
        }
        if stat_s.starts_with('Z') || stat_s.starts_with('z') {
            continue;
        }

        // Slice the remainder of `line` right after `stat_s` to preserve spaces in paths/args.
        let stat_offset = unsafe_free_subslice_end(line, stat_s);
        let command = line.get(stat_offset..).unwrap_or("").trim();
        if command.is_empty() {
            continue;
        }

        let engines = classify_agent_command(command);
        if engines == 0 {
            continue;
        }

        let elapsed_ms = parse_ps_etime_ms(etime_s).unwrap_or(0);
        let started_at_ms = captured_at_ms.saturating_sub(elapsed_ms);

        out.push(LiveProc {
            pid,
            started_at_ms,
            command: command.to_owned(),
            engines,
            cwd: None,
            open_files: Vec::new(),
        });
    }
    out
}

fn unsafe_free_subslice_end(whole: &str, token: &str) -> usize {
    let base = whole.as_ptr() as usize;
    let tok_end = (token.as_ptr() as usize).saturating_add(token.len());
    tok_end.saturating_sub(base).min(whole.len())
}

#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_cim_json(raw: &str, captured_at_ms: i64, self_pid: u32) -> Vec<LiveProc> {
    let Ok(val) = serde_json::from_str::<Value>(raw.trim()) else {
        return Vec::new();
    };
    let items: Vec<&Value> = match &val {
        Value::Array(arr) => arr.iter().collect(),
         obj @ Value::Object(_) => vec![obj],
        _ => return Vec::new(),
    };
    let mut out = Vec::new();
    for item in items {
        let Some(pid_u64) = item.get("ProcessId").and_then(Value::as_u64) else {
            continue;
        };
        let Ok(pid) = u32::try_from(pid_u64) else {
            continue;
        };
        if pid <= 1 || pid == self_pid {
            continue;
        }
        let Some(cmd) = item.get("CommandLine").and_then(Value::as_str) else {
            continue;
        };
        let trimmed = cmd.trim();
        let engines = classify_agent_command(trimmed);
        if engines == 0 {
            continue;
        }
        out.push(LiveProc {
            pid,
            started_at_ms: captured_at_ms.saturating_sub(3_600_000),
            command: trimmed.to_owned(),
            engines,
            cwd: None,
            open_files: Vec::new(),
        });
    }
    out
}

#[cfg_attr(not(unix), allow(dead_code))]
fn proc_fd_enrichment_priority(proc_item: &LiveProc) -> u8 {
    if is_antigravity_language_server(&proc_item.command) {
        return 0;
    }
    if (proc_item.engines & (MASK_CLAUDE | MASK_CODEX | MASK_OPENCODE | MASK_GEMINI_CLI)) != 0
        && !is_codex_auxiliary_host(&proc_item.command)
    {
        return 0;
    }
    if (proc_item.engines & MASK_EXTHOST) != 0 {
        return 1;
    }
    if (proc_item.engines & (MASK_KILO | MASK_CLINE | MASK_PI | MASK_DSH)) != 0 {
        return 2;
    }
    3
}

#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn prioritized_proc_indices(procs: &[LiveProc], limit: usize) -> Vec<usize> {
    let mut indices: Vec<usize> = (0..procs.len()).collect();
    indices.sort_by(|&a, &b| {
        let pa = &procs[a];
        let pb = &procs[b];
        proc_fd_enrichment_priority(pa)
            .cmp(&proc_fd_enrichment_priority(pb))
            .then_with(|| pb.started_at_ms.cmp(&pa.started_at_ms))
            .then_with(|| pa.pid.cmp(&pb.pid))
    });
    indices.truncate(limit);
    indices
}

#[cfg(target_os = "linux")]
fn enrich_unix_open_files(procs: &mut [LiveProc]) {
    for idx in prioritized_proc_indices(procs, 64) {
        let proc_item = &mut procs[idx];
        let pid = proc_item.pid;
        if let Ok(cwd_link) = fs::read_link(format!("/proc/{pid}/cwd")) {
            proc_item.cwd = Some(cwd_link.to_string_lossy().into_owned());
        }
        if let Ok(entries) = fs::read_dir(format!("/proc/{pid}/fd")) {
            for entry in entries.flatten().take(MAX_OPEN_FILES_PER_PROC) {
                if proc_item.open_files.len() >= MAX_OPEN_FILES_PER_PROC {
                    break;
                }
                if let Ok(target) = fs::read_link(entry.path())
                    && is_interesting_open_file(&target)
                    && !proc_item.open_files.contains(&target)
                {
                    proc_item.open_files.push(target);
                }
            }
        }
        if proc_item.open_files.len() < MAX_OPEN_FILES_PER_PROC
            && let Ok(maps_file) = File::open(format!("/proc/{pid}/maps"))
        {
            for line in BufReader::new(maps_file).lines().map_while(Result::ok).take(2048) {
                if proc_item.open_files.len() >= MAX_OPEN_FILES_PER_PROC {
                    break;
                }
                if let Some(slash_idx) = line.find('/') {
                    let raw_path = line[slash_idx..].trim_end_matches(" (deleted)").trim();
                    if raw_path.ends_with("-shm") || raw_path.ends_with("-wal") {
                        let p = PathBuf::from(raw_path);
                        if is_interesting_open_file(&p) && !proc_item.open_files.contains(&p) {
                            proc_item.open_files.push(p);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(all(unix, not(target_os = "linux")))]
fn enrich_unix_open_files(procs: &mut [LiveProc]) {
    let selected = prioritized_proc_indices(procs, 64);
    let pid_csv: String = selected
        .into_iter()
        .map(|idx| procs[idx].pid.to_string())
        .collect::<Vec<_>>()
        .join(",");
    if pid_csv.is_empty() {
        return;
    }
    let fast_args = [
        "-b",
        "-w",
        "-nP",
        "-Fn",
        "-a",
        "-d",
        "cwd,txt,0-8192",
        "-p",
        &pid_csv,
    ];
    let legacy_args = ["-nP", "-Fn", "-p", &pid_csv];
    let lsof_out = run_command_bounded(
        "/usr/sbin/lsof",
        &fast_args,
        SUBPROCESS_TIMEOUT,
        SUBPROCESS_MAX_BYTES,
    )
    .or_else(|| {
        run_command_bounded(
            "lsof",
            &fast_args,
            SUBPROCESS_TIMEOUT,
            SUBPROCESS_MAX_BYTES,
        )
    })
    .or_else(|| {
        run_command_bounded(
            "/usr/sbin/lsof",
            &legacy_args,
            SUBPROCESS_TIMEOUT,
            SUBPROCESS_MAX_BYTES,
        )
    })
    .or_else(|| {
        run_command_bounded(
            "lsof",
            &legacy_args,
            SUBPROCESS_TIMEOUT,
            SUBPROCESS_MAX_BYTES,
        )
    });
    if let Some(raw) = lsof_out {
        apply_lsof_fn_output(&raw, procs);
    }
}

#[cfg_attr(any(target_os = "linux", not(unix)), allow(dead_code))]
#[derive(Clone, Copy, PartialEq, Eq)]
enum LsofFdKind {
    Ignore,
    Cwd,
    File,
}

#[cfg_attr(any(target_os = "linux", not(unix)), allow(dead_code))]
pub(crate) fn apply_lsof_fn_output(raw: &str, procs: &mut [LiveProc]) {
    let pid_to_idx: HashMap<u32, usize> = procs
        .iter()
        .enumerate()
        .map(|(i, p)| (p.pid, i))
        .collect();

    let mut current_idx: Option<usize> = None;
    let mut current_fd_kind = LsofFdKind::Ignore;

    for line in raw.lines() {
        if let Some(pid_str) = line.strip_prefix('p') {
            current_idx = pid_str
                .trim()
                .parse::<u32>()
                .ok()
                .and_then(|pid| pid_to_idx.get(&pid).copied());
            current_fd_kind = LsofFdKind::Ignore;
        } else if let Some(fd_tag) = line.strip_prefix('f') {
            let tag = fd_tag.trim();
            current_fd_kind = if tag == "cwd" {
                LsofFdKind::Cwd
            } else if tag == "txt"
                || tag == "mem"
                || tag.as_bytes().first().is_some_and(u8::is_ascii_digit)
            {
                LsofFdKind::File
            } else {
                LsofFdKind::Ignore
            };
        } else if let Some(name) = line.strip_prefix('n')
            && let Some(idx) = current_idx
        {
            let trimmed = name.trim();
            if trimmed.is_empty() || !trimmed.starts_with('/') {
                continue;
            }
            match current_fd_kind {
                LsofFdKind::Cwd => {
                    procs[idx].cwd = Some(trimmed.to_owned());
                }
                LsofFdKind::File => {
                    let p = PathBuf::from(trimmed);
                    if is_interesting_open_file(&p)
                        && procs[idx].open_files.len() < MAX_OPEN_FILES_PER_PROC
                        && !procs[idx].open_files.contains(&p)
                    {
                        procs[idx].open_files.push(p);
                    }
                }
                LsofFdKind::Ignore => {}
            }
        }
    }
}

#[cfg_attr(not(unix), allow(dead_code))]
fn is_interesting_open_file(path: &Path) -> bool {
    if let Some(ext) = path.extension().and_then(|s| s.to_str())
        && matches!(
            ext,
            "jsonl"
                | "json"
                | "sqlite"
                | "sqlite3"
                | "sqlite-wal"
                | "sqlite-shm"
                | "db"
                | "db-wal"
                | "db-shm"
                | "vscdb"
                | "vscdb-wal"
                | "vscdb-shm"
                | "pb"
                | "lock"
                | "zstd"
                | "zst"
        )
    {
        return true;
    }
    if path.components().any(|c| c.as_os_str() == "presence") {
        return true;
    }
    path.file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|name| {
            name == ".lock"
                || name.contains(".sqlite")
                || name.contains(".db")
                || name.contains(".vscdb")
                || name.ends_with(".jsonl")
                || name.ends_with(".json")
                || name.ends_with(".lock")
                || name.ends_with(".pb")
                || name.ends_with(".zstd")
        })
}

#[cfg_attr(not(unix), allow(dead_code))]
pub(crate) fn parse_ps_etime_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (days, hms) = match trimmed.split_once('-') {
        Some((d, rest)) => (d.trim().parse::<i64>().ok()?, rest.trim()),
        None => (0, trimmed),
    };
    let parts: Vec<&str> = hms.split(':').collect();
    let (hours, mins, secs) = match parts.as_slice() {
        [m, s] => (0, m.parse::<i64>().ok()?, s.parse::<i64>().ok()?),
        [h, m, s] => (
            h.parse::<i64>().ok()?,
            m.parse::<i64>().ok()?,
            s.parse::<i64>().ok()?,
        ),
        _ => return None,
    };
    let total_secs = days
        .saturating_mul(86_400)
        .saturating_add(hours.saturating_mul(3_600))
        .saturating_add(mins.saturating_mul(60))
        .saturating_add(secs);
    Some(total_secs.saturating_mul(1_000))
}

pub(crate) fn classify_agent_command(command: &str) -> u16 {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return 0;
    }

    let (exe_path, rest_args) = split_executable_and_args(trimmed);
    let exe_base_raw = exe_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(exe_path)
        .trim_matches(['"', '\'']);
    let exe_lower = exe_base_raw.to_ascii_lowercase();
    let exe = exe_lower.strip_suffix(".exe").unwrap_or(&exe_lower);

    // Reject remote transport wrappers & system utilities so `ssh host "claude ..."` never
    // masquerades as a local session!
    if matches!(
        exe,
        "ssh"
            | "scp"
            | "sftp"
            | "mosh-client"
            | "docker"
            | "podman"
            | "kubectl"
            | "grep"
            | "rg"
            | "ps"
            | "lsof"
            | "pgrep"
            | "pkill"
            | "tail"
            | "cat"
            | "less"
    ) {
        return 0;
    }

    let lower_all = trimmed.to_ascii_lowercase();

    // Recognize VS Code / Cursor / Windsurf / Antigravity / VSCodium Extension Host processes
    // BEFORE rejecting generic Electron `--type=utility` / `Code Helper` companions!
    // Desktop Electron spawns `Code Helper (Plugin) --type=utility --utility-sub-type=node.mojom.NodeService ... bootstrap-fork --type=extensionHost`,
    // and remote Linux servers spawn `node .../.vscode-server/.../extensionHostProcess.js` or `--type=extensionHost`.
    let is_non_host_chromium_child = lower_all.contains("--type=renderer")
        || lower_all.contains("--type=gpu-process")
        || lower_all.contains("--type=zygote")
        || lower_all.contains("--type=crashpad-handler")
        || lower_all.contains("crashpad_handler");
    if !is_non_host_chromium_child
        && (lower_all.contains("--type=extensionhost")
            || lower_all.contains("extensionhostprocess")
            || (lower_all.contains("bootstrap-fork") && lower_all.contains("extensionhost")))
    {
        return MASK_EXTHOST;
    }

    // Reject Electron renderer/GPU/utility/crashpad helpers & non-session companion services cleanly.
    if exe.contains("antigravity helper")
        || lower_all.contains("antigravity helper")
        || lower_all.contains("deepseek harness helper")
        || exe.starts_with("code helper")
        || exe.starts_with("code - insiders helper")
        || exe.starts_with("cursor helper")
        || exe.starts_with("windsurf helper")
        || exe.starts_with("vscodium helper")
        || is_non_host_chromium_child
        || lower_all.contains("--type=utility")
        || lower_all.contains("codex (aperitif")
        || lower_all.contains("skycomputeruse")
        || lower_all.contains("chatgpt for chrome")
        || lower_all.contains("chrome-extension://")
        || lower_all.contains("artifact-session/host-daemon")
        || lower_all.contains("findersyncextension")
        || lower_all.contains("cursoruiviewservice")
        || lower_all.contains("geminiapplauncher")
        || lower_all.contains("gemini-proxy-bridge")
    {
        return 0;
    }

    // Reject one-shot read-only probe commands (--version, --help, models, session list, doctor).
    if is_readonly_probe_invocation(rest_args) {
        return 0;
    }

    if matches!(exe, "claude" | ".claude" | "claude-code" | ".claude-code") {
        return MASK_CLAUDE;
    }
    if matches!(exe, "gemini" | ".gemini" | "gemini-cli" | ".gemini-cli")
        && !lower_all.contains("/gemini.app/")
    {
        return MASK_GEMINI_CLI;
    }
    if exe == "codex"
        || exe == ".codex"
        || exe == "aexus-codex"
        || exe == "codex-cli"
        || exe == "codex-code-mode-host"
        || exe.starts_with("codex-aarch64-")
        || exe.starts_with("codex-x86_64-")
        || exe.starts_with("codex-darwin-")
        || exe.starts_with("codex-linux-")
        || exe.starts_with("codex-win")
    {
        return MASK_CODEX;
    }
    if matches!(
        exe,
        "agy" | "agy.real" | ".agy" | "antigravity-cli" | "antigravity"
    ) {
        return MASK_ANTIGRAVITY;
    }
    if exe.starts_with("language_server") {
        if lower_all.contains("antigravity")
            || lower_all.contains(".gemini")
            || lower_all.contains("agy")
        {
            return MASK_ANTIGRAVITY;
        }
    }
    if exe == "opencode" || exe == ".opencode" || exe.starts_with("opencode-") {
        return MASK_OPENCODE;
    }
    if matches!(exe, "kilo" | ".kilo" | "kilocode" | ".kilocode")
        || exe.starts_with("kilo-")
        || exe.starts_with(".kilo-")
    {
        return MASK_KILO;
    }
    if matches!(
        exe,
        "dsh" | ".dsh" | "dsh-cli" | "deepseek harness" | "deepseek-harness"
    ) || exe.starts_with("dsh-")
    {
        return MASK_DSH;
    }
    if exe == "cline"
        || exe == ".cline"
        || exe.starts_with("cline-")
        || exe.starts_with(".cline-")
    {
        return MASK_CLINE;
    }
    if exe == "pi" || exe == ".pi" {
        return MASK_PI;
    }

    // Node / Bun / Deno hosted CLIs and Aexus Extension Host (both dev `assets/exthost/main.js`
    // and packaged `Aexus Code.app/Contents/Resources/exthost/main.js`).
    if matches!(exe, "node" | "bun" | "deno") || exe.starts_with("node") {
        let lower_rest = rest_args.to_ascii_lowercase();
        if lower_rest.contains("assets/exthost/main.js")
            || lower_rest.contains("assets\\exthost\\main.js")
            || lower_rest.contains("/exthost/main.js")
            || lower_rest.contains("\\exthost\\main.js")
            || lower_rest.contains("aexus-exthost")
        {
            return MASK_EXTHOST;
        }
        if lower_rest.contains("@anthropic-ai/claude-code")
            || lower_rest.contains("/claude-code/")
            || contains_script_bin(&lower_rest, "claude")
        {
            return MASK_CLAUDE;
        }
        if lower_rest.contains("@openai/codex")
            || lower_rest.contains("openai.chatgpt-")
            || contains_script_bin(&lower_rest, "codex")
        {
            return MASK_CODEX;
        }
        if lower_rest.contains("pi-coding-agent") || contains_script_bin(&lower_rest, "pi") {
            return MASK_PI;
        }
        if lower_rest.contains("opencode") || contains_script_bin(&lower_rest, "opencode") {
            return MASK_OPENCODE;
        }
        if lower_rest.contains("@deepseek-ai/dsh")
            || lower_rest.contains("/deepseek-harness/")
            || contains_script_bin(&lower_rest, "dsh")
        {
            return MASK_DSH;
        }
        if lower_rest.contains("kilocode")
            || lower_rest.contains("@kilocode/")
            || contains_script_bin(&lower_rest, "kilo")
        {
            return MASK_KILO;
        }
        if lower_rest.contains("saoudrizwan.claude-dev")
            || lower_rest.contains("@cline/cli")
            || lower_rest.contains("/cline/")
            || contains_script_bin(&lower_rest, "cline")
        {
            return MASK_CLINE;
        }
        if lower_rest.contains("@google/gemini-cli")
            || lower_rest.contains("/gemini-cli/")
            || lower_rest.contains("\\gemini-cli\\")
            || (contains_script_bin(&lower_rest, "gemini")
                && !lower_rest.contains("gemini-workspace")
                && !lower_rest.contains("gemini-proxy"))
        {
            return MASK_GEMINI_CLI;
        }
    }

    0
}

fn contains_script_bin(lower_args: &str, name: &str) -> bool {
    let slash_bin = format!("/bin/{name}");
    let win_bin = format!("\\bin\\{name}");
    lower_args.contains(&slash_bin) || lower_args.contains(&win_bin)
}

fn is_readonly_probe_invocation(args: &str) -> bool {
    let mut tokens = args.split_whitespace();
    let Some(first) = tokens.next() else {
        return false;
    };
    let second = tokens.next();
    if matches!(first, "--version" | "-V" | "-v" | "--help" | "-h" | "version" | "help" | "models" | "doctor") {
        return true;
    }
    if first == "session" && second == Some("list") {
        return true;
    }
    if first == "auth" && matches!(second, Some("status" | "login" | "logout")) {
        return true;
    }
    false
}

fn split_executable_and_args(command: &str) -> (&str, &str) {
    let bytes = command.as_bytes();
    if let Some(&quote) = bytes.first()
        && (quote == b'"' || quote == b'\'')
        && let Some(end_q) = command[1..].find(quote as char)
    {
        let split_at = 1 + end_q + 1;
        return (&command[1..1 + end_q], command.get(split_at..).unwrap_or("").trim_start());
    }

    let is_abs_path = command.starts_with('/')
        || (bytes.len() >= 3 && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/'));
    if is_abs_path && Path::new(command).is_file() {
        return (command, "");
    }

    let mut space_positions = Vec::with_capacity(16);
    for (idx, ch) in command.char_indices() {
        if ch.is_whitespace() {
            space_positions.push(idx);
            if space_positions.len() >= 16 {
                break;
            }
        }
    }
    if space_positions.is_empty() {
        return (command, "");
    }

    // Handle paths containing spaces (e.g. `/Library/Application Support/.../node`,
    // `DeepSeek Harness.app`, or `Code Helper (Plugin).app`) by checking real disk files first,
    // followed by deterministic bundle/bin-segment fallbacks for synthetic unit-test paths.
    if is_abs_path {
        for &pos in &space_positions {
            let candidate = &command[..pos];
            if Path::new(candidate).is_file() {
                return (candidate, command[pos..].trim_start());
            }
        }
        for &pos in &space_positions {
            let candidate_lower = command[..pos].to_ascii_lowercase();
            if candidate_lower.ends_with("/bin/node")
                || candidate_lower.ends_with("\\bin\\node.exe")
                || candidate_lower.ends_with("/bin/bun")
                || candidate_lower.ends_with("/bin/deno")
            {
                return (&command[..pos], command[pos..].trim_start());
            }
        }
        if let Some(app_dot_idx) = command.rfind(".app/Contents/MacOS/") {
            let bundle_end = app_dot_idx + ".app/Contents/MacOS/".len();
            let bundle_name = command[..app_dot_idx].rsplit('/').next().unwrap_or("");
            let after_macos = &command[bundle_end..];
            if !bundle_name.is_empty()
                && after_macos.starts_with(bundle_name)
                && after_macos
                    .get(bundle_name.len()..)
                    .is_some_and(|rem| rem.is_empty() || rem.starts_with(char::is_whitespace))
            {
                let exe_end = bundle_end + bundle_name.len();
                return (&command[..exe_end], command[exe_end..].trim_start());
            }
            if let Some(&pos) = space_positions.iter().find(|&&p| p > bundle_end) {
                return (&command[..pos], command[pos..].trim_start());
            }
            return (command, "");
        }
        if let Some(res_end) = command
            .rfind(".app/Contents/Resources/bin/")
            .map(|i| i + ".app/Contents/Resources/bin/".len())
        {
            if let Some(&pos) = space_positions.iter().find(|&&p| p > res_end) {
                return (&command[..pos], command[pos..].trim_start());
            }
            return (command, "");
        }
    }

    let first_space = space_positions[0];
    (&command[..first_space], command[first_space..].trim_start())
}

fn contains_token_boundary(haystack: &str, needle: &str) -> bool {
    let mut from = 0usize;
    while let Some(rel) = haystack[from..].find(needle) {
        let start = from + rel;
        let end = start + needle.len();
        let before_ok = start == 0
            || haystack.as_bytes()[start - 1].is_ascii_whitespace()
            || matches!(haystack.as_bytes()[start - 1], b'=' | b'/' | b'\\' | b'"' | b'\'' | b':');
        let after_ok = end == haystack.len()
            || haystack.as_bytes()[end].is_ascii_whitespace()
            || matches!(haystack.as_bytes()[end], b'.' | b'"' | b'\'' | b'/' | b'\\' | b':');
        if before_ok && after_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

fn run_command_bounded(
    program: &str,
    args: &[&str],
    timeout: Duration,
    max_bytes: usize,
) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(1);
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.take(max_bytes as u64).read_to_end(&mut buf);
        let _ = tx.send(buf);
    });

    let deadline = Instant::now() + timeout;
    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    #[cfg(unix)]
                    {
                        let pid = child.id() as i32;
                        if pid > 1 {
                            // SAFETY: child was spawned with process_group(0), so -pid addresses its dedicated group.
                            unsafe {
                                let _ = libc::kill(-pid, libc::SIGKILL);
                            }
                        }
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(8));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };

    let bytes = rx.recv_timeout(Duration::from_millis(120)).ok()?;
    filter_command_output(exit_status.success(), bytes)
}

fn filter_command_output(success: bool, bytes: Vec<u8>) -> Option<String> {
    let stdout = String::from_utf8_lossy(&bytes).into_owned();
    if !success && stdout.trim().is_empty() {
        return None;
    }
    Some(stdout)
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;
    use crate::discovery::local::{encode_claude_project_slug, encode_pi_project_slug, test_temp_dir};

    #[test]
    fn ps_parser_rejects_zombies_ssh_wrappers_and_probes_while_extracting_agents() {
        let sample = "  101     1   101    05:10 Z    /usr/local/bin/claude --resume dead-zombie-id
32788 31819 32788    26:39 Ss   ssh -T bupt208 bash -c 'exec claude --resume=adac3fda-acf1-4e6a-aa4d-cd58c42e36b2'
15116 15096 15096 01-02:03:04 S /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity
44001  1200 44001    00:15 S+   /opt/homebrew/bin/claude --resume sess-live-claude
44002  1200 44002    00:02 S    /opt/homebrew/bin/kilo session list --format json
44003  1200 44003    01:00 S    node /Users/djf/develop/CS/Aexus-Code/assets/exthost/main.js
";
        let now = 1_780_000_000_000i64;
        let mut procs = parse_unix_ps_output(sample, now, 99999);
        assert_eq!(procs.len(), 3);
        assert_eq!(procs[0].pid, 15116);
        assert_eq!(procs[0].engines, MASK_ANTIGRAVITY);
        assert_eq!(
            procs[0].started_at_ms,
            now - ((86_400 + 2 * 3_600 + 3 * 60 + 4) * 1_000)
        );
        assert_eq!(procs[1].pid, 44001);
        assert_eq!(procs[1].engines, MASK_CLAUDE);
        assert!(procs[1].matches_session_id("sess-live-claude"));
        assert_eq!(procs[2].pid, 44003);
        assert_eq!(procs[2].engines, MASK_EXTHOST);

        let lsof_sample = "p44001
fcwd
n/tmp/proj-alpha
f12
n/tmp/.claude/projects/-tmp-proj-alpha/sess-live-claude.jsonl
";
        apply_lsof_fn_output(lsof_sample, &mut procs);
        assert_eq!(procs[1].cwd.as_deref(), Some("/tmp/proj-alpha"));
        assert!(procs[1].has_open_file(Path::new(
            "/tmp/.claude/projects/-tmp-proj-alpha/sess-live-claude.jsonl"
        )));
    }

    #[test]
    fn two_factor_matrix_recognizes_running_turns_and_ignores_fresh_settled_history() {
        let root = test_temp_dir("live-8-engines");
        let ws = "/tmp/live-ws";
        let now = now_ms();

        // 1. Claude: one active session, one brand-new settled session (must NOT be marked running!)
        let claude_dir = root.join("claude");
        let claude_slug = claude_dir.join("projects").join(encode_claude_project_slug(ws));
        fs::create_dir_all(&claude_slug).unwrap();
        fs::write(
            claude_slug.join("claude-active-1.jsonl"),
            format!(
                r#"{{"type":"user","sessionId":"claude-active-1","cwd":"{ws}","message":{{"content":"Fix race"}}}}
{{"type":"api-request","sessionId":"claude-active-1"}}
"#
            ),
        )
        .unwrap();
        fs::write(
            claude_slug.join("claude-settled-2.jsonl"),
            format!(
                r#"{{"type":"user","sessionId":"claude-settled-2","cwd":"{ws}","message":{{"content":"Done task"}}}}
{{"type":"assistant","sessionId":"claude-settled-2","message":{{"stop_reason":"end_turn","content":[{{"type":"text","text":"All done."}}]}}}}
{{"type":"last-prompt","sessionId":"claude-settled-2"}}
"#
            ),
        )
        .unwrap();

        // 2. OpenCode SQLite: active tool-calls turn vs completed assistant turn
        let opencode_db = root.join("opencode.db");
        {
            let conn = Connection::open(&opencode_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE session (
                    id TEXT PRIMARY KEY,
                    parent_id TEXT,
                    directory TEXT,
                    title TEXT,
                    time_created INTEGER,
                    time_updated INTEGER,
                    time_compacting INTEGER,
                    time_archived INTEGER
                );
                CREATE TABLE message (
                    id TEXT PRIMARY KEY,
                    session_id TEXT,
                    time_created INTEGER,
                    time_updated INTEGER,
                    data TEXT
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO session VALUES ('oc-run-1', NULL, ?1, 'OC Running', ?2, ?2, 0, NULL)",
                rusqlite::params![ws, now],
            )
            .unwrap();
            conn.execute(
                r#"INSERT INTO message VALUES ('m1', 'oc-run-1', ?1, ?1, '{"role":"assistant","finish":"tool-calls"}')"#,
                [now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO session VALUES ('oc-idle-2', NULL, ?1, 'OC Idle', ?2, ?2, 0, NULL)",
                rusqlite::params![ws, now],
            )
            .unwrap();
            conn.execute(
                r#"INSERT INTO message VALUES ('m2', 'oc-idle-2', ?1, ?1, '{"role":"assistant","finish":"stop","time":{"completed":1780000000}}')"#,
                [now],
            )
            .unwrap();
        }

        // 3. DSH: active openTurnStartSeq vs closed
        let dsh_home = root.join("dsh");
        let dsh_sess_dir = dsh_home
            .join("storages")
            .join("session_projcache")
            .join("sessions");
        fs::create_dir_all(&dsh_sess_dir).unwrap();
        fs::write(
            dsh_sess_dir.join("dsh-run-1.json"),
            format!(
                r#"{{"version":1,"record":{{"identity":{{"id":"dsh-run-1","createdAt":{now}}},"rows":{{"workingDirectory":{{"val":"{ws}"}},"title":{{"val":"DSH Live"}},"approvalState":{{"val":{{"turnOpen":true}}}},"turnBoundary":{{"val":{{"openTurnStartSeq":5,"lastTurn":1}}}}}}}}}}"#
            ),
        )
        .unwrap();
        fs::write(
            dsh_sess_dir.join("dsh-idle-2.json"),
            format!(
                r#"{{"version":1,"record":{{"identity":{{"id":"dsh-idle-2","createdAt":{now}}},"rows":{{"workingDirectory":{{"val":"{ws}"}},"title":{{"val":"DSH Settled"}},"approvalState":{{"val":{{"turnOpen":false}}}},"turnBoundary":{{"val":{{"openTurnStartSeq":null,"lastTurn":2}}}}}}}}}}"#
            ),
        )
        .unwrap();

        // 4. Cline: Exthost streaming partial=true vs ask waiting for user
        let cline_ext = root.join("saoudrizwan.claude-dev");
        let cline_run_dir = cline_ext.join("tasks").join("cline-run-1");
        let cline_ask_dir = cline_ext.join("tasks").join("cline-ask-2");
        fs::create_dir_all(&cline_run_dir).unwrap();
        fs::create_dir_all(&cline_ask_dir).unwrap();
        fs::write(
            cline_run_dir.join("ui_messages.json"),
            format!(
                r#"[{{"ts":{now},"type":"say","say":"task","text":"Implement feature"}},{{"ts":{now},"type":"say","say":"text","text":"Working...","partial":true}}]"#
            ),
        )
        .unwrap();
        fs::write(
            cline_ask_dir.join("ui_messages.json"),
            format!(
                r#"[{{"ts":{now},"type":"say","say":"task","text":"Ask user"}},{{"ts":{now},"type":"ask","ask":"followup","text":"Which port?","partial":false}}]"#
            ),
        )
        .unwrap();

        // 5. Pi: active toolUse vs settled stop
        let pi_dir = root.join("pi-sessions");
        let pi_slug = pi_dir.join(encode_pi_project_slug(ws));
        fs::create_dir_all(&pi_slug).unwrap();
        fs::write(
            pi_slug.join("2026-12-03_pi-run-1.jsonl"),
            format!(
                r#"{{"type":"session","id":"pi-run-1","cwd":"{ws}","timestamp":"2026-12-03T00:00:00Z"}}
{{"type":"message","id":"n1","message":{{"role":"user","content":"Run check"}}}}
{{"type":"message","id":"n2","parentId":"n1","message":{{"role":"assistant","stopReason":"toolUse","content":[{{"type":"toolCall","name":"bash"}}]}}}}"#
            ),
        )
        .unwrap();
        fs::write(
            pi_slug.join("2026-12-03_pi-idle-2.jsonl"),
            format!(
                r#"{{"type":"session","id":"pi-idle-2","cwd":"{ws}","timestamp":"2026-12-03T00:00:00Z"}}
{{"type":"message","id":"n1","message":{{"role":"user","content":"Hello"}}}}
{{"type":"message","id":"n2","parentId":"n1","message":{{"role":"assistant","stopReason":"stop","content":[{{"type":"text","text":"Hi!"}}]}}}}"#
            ),
        )
        .unwrap();

        let paths = LocalStorePaths {
            claude_dir,
            codex_home: root.join("codex-empty"),
            agy_homes: vec![root.join("agy-empty")],
            opencode_db,
            kilo_db: root.join("kilo-empty.db"),
            dsh_home,
            cline_dirs: vec![cline_ext],
            pi_sessions_dir: pi_dir,
        };

        // Snapshot 1: Zero processes -> zero active sessions (never mark active by mtime!)
        let empty_snap = ProcessSnapshot::default();
        assert!(discover_local_live_sessions_inner(&paths, &empty_snap).is_empty());

        // Snapshot 2: Live processes for Claude, OpenCode, DSH, ExtHost, Pi
        let started = now - 60_000;
        let live_snap = ProcessSnapshot {
            procs: vec![
                LiveProc {
                    pid: 5001,
                    started_at_ms: started,
                    command: "claude --resume claude-active-1".to_owned(),
                    engines: MASK_CLAUDE,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 5002,
                    started_at_ms: started,
                    command: "opencode serve".to_owned(),
                    engines: MASK_OPENCODE,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 5003,
                    started_at_ms: started,
                    command: "dsh".to_owned(),
                    engines: MASK_DSH,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 5004,
                    started_at_ms: started,
                    command: "node /app/assets/exthost/main.js".to_owned(),
                    engines: MASK_EXTHOST,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 5005,
                    started_at_ms: started,
                    command: "pi".to_owned(),
                    engines: MASK_PI,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
            ],
        };

        let active = discover_local_live_sessions_inner(&paths, &live_snap);
        let ids: HashSet<(EngineKind, String)> = active
            .iter()
            .map(|a| (a.session.engine, a.session.external_session_id.clone()))
            .collect();

        assert!(ids.contains(&(EngineKind::Claude, "claude-active-1".to_owned())));
        assert!(!ids.contains(&(EngineKind::Claude, "claude-settled-2".to_owned())));
        assert!(ids.contains(&(EngineKind::Opencode, "oc-run-1".to_owned())));
        assert!(!ids.contains(&(EngineKind::Opencode, "oc-idle-2".to_owned())));
        assert!(ids.contains(&(EngineKind::Dsh, "dsh-run-1".to_owned())));
        assert!(!ids.contains(&(EngineKind::Dsh, "dsh-idle-2".to_owned())));
        assert!(ids.contains(&(EngineKind::Cline, "cline-run-1".to_owned())));
        assert!(!ids.contains(&(EngineKind::Cline, "cline-ask-2".to_owned())));
        assert!(ids.contains(&(EngineKind::Pi, "pi-run-1".to_owned())));
        assert!(!ids.contains(&(EngineKind::Pi, "pi-idle-2".to_owned())));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_daemon_variants_packaged_exthost_and_agy_pid_attribution() {
        assert_eq!(
            classify_agent_command(
                "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c features.code_mode_host=true app-server --analytics-default-enabled"
            ),
            MASK_CODEX
        );
        assert_eq!(
            classify_agent_command(
                "/Users/djf/.aexus-code/extensions/openai.chatgpt-26.51111.21308-darwin-arm64/bin/macos-aarch64/codex -c approval_policy=\"never\" app-server"
            ),
            MASK_CODEX
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex-code-mode-host --listen grpc+stdio://"
            ),
            MASK_CODEX
        );
        assert_eq!(
            classify_agent_command(
                "/Users/djf/.local/node-current/bin/node /Applications/Aexus Code.app/Contents/Resources/exthost/main.js"
            ),
            MASK_EXTHOST
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --override_ide_name antigravity"
            ),
            MASK_ANTIGRAVITY
        );
        assert_eq!(
            classify_agent_command("/Applications/Antigravity.app/Contents/MacOS/Antigravity"),
            MASK_ANTIGRAVITY
        );

        // Electron renderers / helpers / SkyComputerUse must be strictly excluded
        assert_eq!(
            classify_agent_command(
                "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Aperitif Renderer).app/Contents/MacOS/Codex (Aperitif Renderer) --type=renderer"
            ),
            0
        );
        assert_eq!(
            classify_agent_command(
                "/Users/djf/.codex/computer-use/Codex Computer Use.app/Contents/MacOS/SkyComputerUseService"
            ),
            0
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --type=utility"
            ),
            0
        );

        // Codex locked session PID resolution:
        // (a) No codex process (e.g. python/test lock holder) -> still active with pid == None
        // (b) Live `codex app-server` at cwd == "/" holding state_5.sqlite-wal -> binds real PID
        let root = test_temp_dir("live-codex-agy-pid");
        let codex_home = root.join("codex");
        let locks_dir = codex_home.join("thread-writer-locks");
        fs::create_dir_all(&locks_dir).unwrap();
        let sid = "01a23b9b-9887-7fe0-8066-d458a5fa179f";
        {
            let state_db = Connection::open(codex_home.join("state_5.sqlite")).unwrap();
            state_db
                .execute_batch(
                    "CREATE TABLE threads (
                        id TEXT PRIMARY KEY,
                        cwd TEXT,
                        title TEXT,
                        rollout_path TEXT,
                        source TEXT,
                        archived INTEGER,
                        created_at INTEGER,
                        updated_at INTEGER
                    );",
                )
                .unwrap();
            state_db
                .execute(
                    "INSERT INTO threads VALUES (?1, '/tmp/margin-proj', 'Active AppServer Turn', '', 'vscode', 0, 1733180000, 1733180050)",
                    [sid],
                )
                .unwrap();
            let hist_db = Connection::open(codex_home.join("thread_history_1.sqlite")).unwrap();
            hist_db
                .execute_batch(
                    "CREATE TABLE thread_turns (
                        thread_id TEXT,
                        rollout_ordinal INTEGER,
                        status TEXT
                    );",
                )
                .unwrap();
            hist_db
                .execute(
                    "INSERT INTO thread_turns VALUES (?1, 1, 'inProgress')",
                    [sid],
                )
                .unwrap();
        }
        let lock_file = File::create(locks_dir.join(format!("{sid}.lock"))).unwrap();
        lock_file.try_lock().unwrap();

        let paths = LocalStorePaths {
            claude_dir: root.join("claude-empty"),
            codex_home: codex_home.clone(),
            agy_homes: vec![root.join("agy-empty")],
            opencode_db: root.join("opencode-empty.db"),
            kilo_db: root.join("kilo-empty.db"),
            dsh_home: root.join("dsh-empty"),
            cline_dirs: vec![root.join("cline-empty")],
            pi_sessions_dir: root.join("pi-empty"),
        };

        let no_proc_active = discover_local_live_sessions_inner(&paths, &ProcessSnapshot::default());
        assert_eq!(no_proc_active.len(), 1);
        assert_eq!(no_proc_active[0].session.external_session_id, sid);
        assert_eq!(no_proc_active[0].pid, None);

        let daemon_snap = ProcessSnapshot {
            procs: vec![
                LiveProc {
                    pid: 10836,
                    started_at_ms: 1_733_170_000_000,
                    command: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex-code-mode-host --listen grpc+stdio://".to_owned(),
                    engines: MASK_CODEX,
                    cwd: Some("/".to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 97576,
                    started_at_ms: 1_733_170_000_000,
                    command: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex app-server".to_owned(),
                    engines: MASK_CODEX,
                    cwd: Some("/".to_owned()),
                    open_files: vec![codex_home.join("state_5.sqlite-wal")],
                },
            ],
        };
        let with_daemon_active = discover_local_live_sessions_inner(&paths, &daemon_snap);
        assert_eq!(with_daemon_active.len(), 1);
        assert_eq!(with_daemon_active[0].pid, Some(97576));

        // Antigravity PID selection prefers `language_server` over Electron main process
        let agy_main = LiveProc {
            pid: 15096,
            started_at_ms: 1_733_170_000_000,
            command: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
            engines: MASK_ANTIGRAVITY,
            cwd: Some("/".to_owned()),
            open_files: Vec::new(),
        };
        let agy_ls = LiveProc {
            pid: 15116,
            started_at_ms: 1_733_170_000_000,
            command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity".to_owned(),
            engines: MASK_ANTIGRAVITY,
            cwd: Some("/".to_owned()),
            open_files: Vec::new(),
        };
        let dummy_agy_sess = DiscoveredSession {
            engine: EngineKind::Antigravity,
            external_session_id: "9a51563e".to_owned(),
            title: "Run".to_owned(),
            cwd: "/tmp/ws".to_owned(),
            created_at_ms: 1_733_180_000_000,
            updated_at_ms: 1_733_180_000_000,
            source_path: None,
        };
        assert_eq!(
            select_antigravity_pid(&[&agy_main, &agy_ls], &[], &dummy_agy_sess),
            Some(15116)
        );

        drop(lock_file);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn vscode_cursor_exthost_priority_enrichment_and_gemini_cli_live_detection() {
        // 1. Electron Extension Hosts across VS Code, Cursor, Windsurf, Antigravity, and remote servers
        assert_eq!(
            classify_agent_command(
                "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=utility --utility-sub-type=node.mojom.NodeService --service-sandbox-type=none /Applications/Visual Studio Code.app/Contents/Resources/app/out/bootstrap-fork --type=extensionHost"
            ),
            MASK_EXTHOST
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin) --type=utility --utility-sub-type=node.mojom.NodeService /Applications/Cursor.app/Contents/Resources/app/out/bootstrap-fork --type=extensionHost"
            ),
            MASK_EXTHOST
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/Windsurf.app/Contents/Frameworks/Windsurf Helper (Plugin).app/Contents/MacOS/Windsurf Helper (Plugin) --type=utility /Applications/Windsurf.app/Contents/Resources/app/out/bootstrap-fork --type=extensionHost"
            ),
            MASK_EXTHOST
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Plugin).app/Contents/MacOS/Antigravity Helper (Plugin) --type=utility /Applications/Antigravity.app/Contents/Resources/app/out/bootstrap-fork --type=extensionHost"
            ),
            MASK_EXTHOST
        );
        assert_eq!(
            classify_agent_command(
                "/home/djf/.vscode-server/cli/servers/Stable-abc/server/node /home/djf/.vscode-server/cli/servers/Stable-abc/server/out/vs/workbench/api/node/extensionHostProcess.js"
            ),
            MASK_EXTHOST
        );

        // Non-extHost utilities & unrelated Gemini daemons must remain 0
        assert_eq!(
            classify_agent_command(
                "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Renderer).app/Contents/MacOS/Cursor Helper (Renderer) --type=renderer"
            ),
            0
        );
        assert_eq!(
            classify_agent_command(
                "/Library/Application Support/GeminiProxyBridge/gemini-proxy-bridge -bridge-ip 127.0.0.44"
            ),
            0
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/Gemini.app/Contents/Helpers/GeminiAppLauncher.app/Contents/MacOS/GeminiAppLauncher"
            ),
            0
        );

        // Gemini CLI standalone & Node invocations -> MASK_GEMINI_CLI
        assert_eq!(
            classify_agent_command("/opt/homebrew/bin/gemini --model gemini-2.5-pro"),
            MASK_GEMINI_CLI
        );
        assert_eq!(
            classify_agent_command(
                "node /opt/homebrew/lib/node_modules/@google/gemini-cli/bundle/gemini.js"
            ),
            MASK_GEMINI_CLI
        );

        // 2. FD enrichment priority: core daemons (`language_server`, `claude`, `exthost`) beat >64 low-priority procs
        let mut many_procs: Vec<LiveProc> = (0..70u32)
            .map(|i| LiveProc {
                pid: 1000 + i,
                started_at_ms: 1_700_000_000_000,
                command: "/Applications/Antigravity.app/Contents/MacOS/Antigravity".to_owned(),
                engines: MASK_ANTIGRAVITY,
                cwd: None,
                open_files: Vec::new(),
            })
            .collect();
        many_procs.push(LiveProc {
            pid: 99001,
            started_at_ms: 1_700_000_050_000,
            command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --override_ide_name antigravity".to_owned(),
            engines: MASK_ANTIGRAVITY,
            cwd: None,
            open_files: Vec::new(),
        });
        many_procs.push(LiveProc {
            pid: 99002,
            started_at_ms: 1_700_000_050_000,
            command: "Code Helper (Plugin) --type=extensionHost".to_owned(),
            engines: MASK_EXTHOST,
            cwd: None,
            open_files: Vec::new(),
        });
        let top64 = prioritized_proc_indices(&many_procs, 64);
        assert_eq!(many_procs[top64[0]].pid, 99001);
        assert_eq!(many_procs[top64[1]].pid, 99002);

        // 3. End-to-end live detection of Gemini CLI + VS Code Extension Host Cline session
        let root = test_temp_dir("exthost-and-gemini-live");
        let ws = "/tmp/vscode-ext-ws";
        let now = now_ms();

        let vs_cline = root
            .join("Library")
            .join("Application Support")
            .join("Code")
            .join("User")
            .join("globalStorage")
            .join("saoudrizwan.claude-dev");
        let cline_task = vs_cline.join("tasks").join("1733189999000");
        fs::create_dir_all(&cline_task).unwrap();
        fs::write(
            cline_task.join("ui_messages.json"),
            format!(
                r#"[{{"ts":{now},"type":"say","say":"task","text":"Refactor via VS Code Cline"}},{{"ts":{now},"type":"say","say":"api_req_started","text":"{{}}"}}]"#
            ),
        )
        .unwrap();

        let agy_home = root.join(".gemini").join("antigravity");
        let gem_chats = root
            .join(".gemini")
            .join("tmp")
            .join("proj-1")
            .join("chats");
        fs::create_dir_all(&agy_home).unwrap();
        fs::create_dir_all(&gem_chats).unwrap();
        fs::write(
            root.join(".gemini").join("tmp").join("proj-1").join(".project_root"),
            ws,
        )
        .unwrap();
        fs::write(
            gem_chats.join("session-live.json"),
            r#"{
                "sessionId": "gem-cli-live-9",
                "messages": [
                    {"type": "user", "content": "Run live Gemini CLI audit"}
                ]
            }"#,
        )
        .unwrap();

        let paths = LocalStorePaths {
            claude_dir: root.join("claude-empty"),
            codex_home: root.join("codex-empty"),
            agy_homes: vec![agy_home],
            opencode_db: root.join("opencode-empty.db"),
            kilo_db: root.join("kilo-empty.db"),
            dsh_home: root.join("dsh-empty"),
            cline_dirs: vec![vs_cline],
            pi_sessions_dir: root.join("pi-empty"),
        };
        let snap = ProcessSnapshot {
            procs: vec![
                LiveProc {
                    pid: 88001,
                    started_at_ms: now - 30_000,
                    command: "Code Helper (Plugin) --type=utility --utility-sub-type=node.mojom.NodeService bootstrap-fork --type=extensionHost".to_owned(),
                    engines: MASK_EXTHOST,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 88002,
                    started_at_ms: now - 30_000,
                    command: "gemini".to_owned(),
                    engines: MASK_GEMINI_CLI,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
            ],
        };

        let active = discover_local_live_sessions_inner(&paths, &snap);
        let map: HashMap<(EngineKind, String), Option<u32>> = active
            .into_iter()
            .map(|a| ((a.session.engine, a.session.external_session_id), a.pid))
            .collect();

        assert_eq!(
            map.get(&(EngineKind::Cline, "1733189999000".to_owned())),
            Some(&Some(88001))
        );
        assert_eq!(
            map.get(&(EngineKind::Antigravity, "gem-cli-live-9".to_owned())),
            Some(&Some(88002))
        );

        // 4. Two concurrent non-shared CLI processes in the SAME CWD must NOT starve the 2nd session,
        //    and `lsof -Fn` `ftxt` mmap `.db-shm` entries are captured cleanly.
        let claude_dir2 = root.join("claude-multi-cwd");
        let slug2 = claude_dir2
            .join("projects")
            .join(encode_claude_project_slug(ws));
        fs::create_dir_all(&slug2).unwrap();
        for sid in ["claude-cwd-a", "claude-cwd-b"] {
            fs::write(
                slug2.join(format!("{sid}.jsonl")),
                format!(
                    r#"{{"type":"user","sessionId":"{sid}","cwd":"{ws}","message":{{"content":"Parallel CLI"}}}}
{{"type":"api-request","sessionId":"{sid}"}}
"#
                ),
            )
            .unwrap();
        }
        let mut two_cli_procs = vec![
            LiveProc {
                pid: 88101,
                started_at_ms: now - 20_000,
                command: "claude".to_owned(),
                engines: MASK_CLAUDE,
                cwd: Some(ws.to_owned()),
                open_files: Vec::new(),
            },
            LiveProc {
                pid: 88102,
                started_at_ms: now - 20_000,
                command: "claude".to_owned(),
                engines: MASK_CLAUDE,
                cwd: Some(ws.to_owned()),
                open_files: Vec::new(),
            },
        ];
        apply_lsof_fn_output(
            "p88101\nftxt\nn/tmp/agy/conversation_summaries.db-shm\n",
            &mut two_cli_procs,
        );
        assert!(two_cli_procs[0].has_open_file(Path::new(
            "/tmp/agy/conversation_summaries.db-shm"
        )));

        let paths2 = LocalStorePaths {
            claude_dir: claude_dir2,
            codex_home: root.join("codex-empty"),
            agy_homes: vec![root.join("agy-empty")],
            opencode_db: root.join("opencode-empty.db"),
            kilo_db: root.join("kilo-empty.db"),
            dsh_home: root.join("dsh-empty"),
            cline_dirs: vec![root.join("cline-empty")],
            pi_sessions_dir: root.join("pi-empty"),
        };
        let active2 = discover_local_live_sessions_inner(
            &paths2,
            &ProcessSnapshot {
                procs: two_cli_procs,
            },
        );
        assert_eq!(active2.len(), 2, "both CWD-matched CLI sessions must be active without starvation");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn wave2_wrappers_claude_pid_sessions_dsh_bool_and_shared_daemon_concurrency() {
        // 1. Hidden binaries, DeepSeek Harness, Node wrappers, and Code Helper (Plugin)
        assert_eq!(classify_agent_command("/Users/djf/.cline/bin/.cline"), MASK_CLINE);
        assert_eq!(classify_agent_command("/Users/djf/.kilo/bin/.kilo"), MASK_KILO);
        assert_eq!(
            classify_agent_command("/Users/djf/.gemini/antigravity/bin/agy.real"),
            MASK_ANTIGRAVITY
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness --headless"
            ),
            MASK_DSH
        );
        assert_eq!(
            classify_agent_command("node /opt/node_modules/@deepseek-ai/dsh/dist/cli.js"),
            MASK_DSH
        );
        assert_eq!(
            classify_agent_command("node /usr/local/lib/node_modules/opencode-ai/index.js"),
            MASK_OPENCODE
        );
        assert_eq!(
            classify_agent_command(
                "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --ms-enable-electron-run-as-node"
            ),
            0
        );

        let root = test_temp_dir("wave2-claude-dsh-shared");
        let ws = "/tmp/shared-ws";
        let now = now_ms();

        // 2. DSH `plan.val.running: false` must NOT be treated as open turn!
        let dsh_false = root.join("dsh-plan-false.json");
        fs::write(
            &dsh_false,
            r#"{"version":7,"record":{"identity":{"id":"dsh-false"},"rows":{"approvalState":{"val":{"turnOpen":false}},"turnBoundary":{"val":{"openTurnStartSeq":null}},"plan":{"val":{"running":false}}}}}"#,
        )
        .unwrap();
        assert!(!dsh_session_turn_open(&dsh_false));

        // 3. Claude `<pid>.json`:
        //    - Dead PID `51389.json` (`status: "busy"`) is ignored
        //    - Live PID `60001.json` (`status: "busy"`) binds exact sessionId & PID without `--resume`
        //    - Live PID `60002.json` (`status: "idle"`) suppresses false positive via CWD/`--resume`
        let claude_dir = root.join("claude");
        let sessions_dir = claude_dir.join("sessions");
        let claude_slug = claude_dir.join("projects").join(encode_claude_project_slug(ws));
        fs::create_dir_all(&sessions_dir).unwrap();
        fs::create_dir_all(&claude_slug).unwrap();

        fs::write(
            sessions_dir.join("51389.json"),
            format!(
                r#"{{"pid":51389,"sessionId":"dead-session","cwd":"{ws}","startedAt":{},"status":"busy","statusUpdatedAt":{now}}}"#,
                now - 30_000
            ),
        )
        .unwrap();
        fs::write(
            sessions_dir.join("60001.json"),
            format!(
                r#"{{"pid":60001,"sessionId":"live-busy-sid","cwd":"{ws}","name":"Busy Interactive","startedAt":{},"status":"busy","statusUpdatedAt":{now}}}"#,
                now - 20_000
            ),
        )
        .unwrap();
        let idle_ts = now + 5_000;
        fs::write(
            sessions_dir.join("60002.json"),
            format!(
                r#"{{"pid":60002,"sessionId":"live-idle-sid","cwd":"{ws}","startedAt":{},"status":"idle","statusUpdatedAt":{idle_ts}}}"#,
                now - 20_000
            ),
        )
        .unwrap();
        fs::write(
            claude_slug.join("live-idle-sid.jsonl"),
            format!(
                r#"{{"type":"user","sessionId":"live-idle-sid","cwd":"{ws}","message":{{"content":"Old turn"}}}}
{{"type":"api-request","sessionId":"live-idle-sid"}}
"#
            ),
        )
        .unwrap();

        // 4. Shared `codex app-server` daemon hosting TWO concurrent rollout turns in the same `ws`
        let codex_home = root.join("codex");
        let day_dir = codex_home.join("sessions").join("2026").join("12").join("03");
        fs::create_dir_all(&day_dir).unwrap();
        for cid in [
            "01a236c4-a0e2-7200-8076-7796350eaaed",
            "01a236c4-a0e2-7200-8076-888888888888",
        ] {
            fs::write(
                day_dir.join(format!("rollout-2026-12-03-{cid}.jsonl")),
                format!(
                    r#"{{"type":"session_meta","payload":{{"id":"{cid}","cwd":"{ws}"}}}}
{{"type":"event_msg","payload":{{"type":"task_started"}}}}
"#
                ),
            )
            .unwrap();
        }

        let paths = LocalStorePaths {
            claude_dir,
            codex_home,
            agy_homes: vec![root.join("agy-empty")],
            opencode_db: root.join("opencode-empty.db"),
            kilo_db: root.join("kilo-empty.db"),
            dsh_home: root.join("dsh-empty"),
            cline_dirs: vec![root.join("cline-empty")],
            pi_sessions_dir: root.join("pi-empty"),
        };
        let snap = ProcessSnapshot {
            procs: vec![
                LiveProc {
                    pid: 60001,
                    started_at_ms: now - 20_000,
                    command: "claude".to_owned(),
                    engines: MASK_CLAUDE,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 60002,
                    started_at_ms: now - 20_000,
                    command: "claude --resume live-idle-sid".to_owned(),
                    engines: MASK_CLAUDE,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 70001,
                    started_at_ms: now - 20_000,
                    command: "codex app-server".to_owned(),
                    engines: MASK_CODEX,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
            ],
        };

        let active = discover_local_live_sessions_inner(&paths, &snap);
        let by_key: HashMap<(EngineKind, String), Option<u32>> = active
            .into_iter()
            .map(|a| ((a.session.engine, a.session.external_session_id), a.pid))
            .collect();

        assert_eq!(
            by_key.get(&(EngineKind::Claude, "live-busy-sid".to_owned())),
            Some(&Some(60001))
        );
        assert!(!by_key.contains_key(&(EngineKind::Claude, "dead-session".to_owned())));
        assert!(!by_key.contains_key(&(EngineKind::Claude, "live-idle-sid".to_owned())));
        assert_eq!(
            by_key.get(&(
                EngineKind::Codex,
                "01a236c4-a0e2-7200-8076-7796350eaaed".to_owned()
            )),
            Some(&Some(70001))
        );
        assert_eq!(
            by_key.get(&(
                EngineKind::Codex,
                "01a236c4-a0e2-7200-8076-888888888888".to_owned()
            )),
            Some(&Some(70001))
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn t15_high_fd_ftxt_vscdb_presence_command_fallback_and_multi_cli_anti_starvation() {
        // 1. `filter_command_output`: non-zero exit with empty or whitespace-only stdout MUST return None
        assert_eq!(filter_command_output(false, Vec::new()), None);
        assert_eq!(filter_command_output(false, b"  \n\t ".to_vec()), None);
        assert_eq!(
            filter_command_output(false, b"p15116\nf1674\n".to_vec()),
            Some("p15116\nf1674\n".to_owned())
        );
        assert_eq!(filter_command_output(true, Vec::new()), Some(String::new()));

        // 2. High-FD (`1674`, `2115`), `ftxt` mmap `.db-shm`, `.vscdb*`, `presence/*.lock`, and >1200 handles
        let mut agy_procs_vec = vec![
            LiveProc {
                pid: 15116,
                started_at_ms: 1_733_170_000_000,
                command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity".to_owned(),
                engines: MASK_ANTIGRAVITY,
                cwd: Some("/".to_owned()),
                open_files: Vec::new(),
            },
            LiveProc {
                pid: 25220,
                started_at_ms: 1_733_170_000_000,
                command: "/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity".to_owned(),
                engines: MASK_ANTIGRAVITY,
                cwd: Some("/".to_owned()),
                open_files: Vec::new(),
            },
        ];

        let mut lsof_buf = String::from("p15116\nfcwd\nn/\nfrtd\nn/\n");
        for i in 0..1200u32 {
            lsof_buf.push_str(&format!(
                "f{}\nn/Users/djf/.gemini/antigravity/conversations/hist-{i:04}.db\n",
                10 + i
            ));
        }
        lsof_buf.push_str(
            "ftxt\nn/Users/djf/.gemini/antigravity/conversation_summaries.db-shm\n\
             f1674\nn/Users/djf/.gemini/antigravity/conversation_summaries.db-wal\n\
             f1800\nn/Users/djf/Library/Application Support/Antigravity/User/globalStorage/state.vscdb-wal\n\
             f2115\nn/Users/djf/.gemini/antigravity/presence/window-alpha.lock\n\
             p25220\nftxt\nn/Users/djf/.gemini/antigravity-cli/conversation_summaries.db-shm\n\
             f2205\nn/Users/djf/.gemini/antigravity-cli/presence/cli-hub.lock\n",
        );
        apply_lsof_fn_output(&lsof_buf, &mut agy_procs_vec);
        assert!(
            agy_procs_vec[0].open_files.len() >= 1204,
            "MAX_OPEN_FILES_PER_PROC=4096 must retain >1200 handles without 512/999 truncation"
        );
        assert!(agy_procs_vec[0].has_open_file(Path::new(
            "/Users/djf/.gemini/antigravity/conversation_summaries.db-wal"
        )));
        assert!(agy_procs_vec[0].has_open_file(Path::new(
            "/Users/djf/.gemini/antigravity/presence/window-alpha.lock"
        )));
        assert!(agy_procs_vec[0].has_open_file(Path::new(
            "/Users/djf/Library/Application Support/Antigravity/User/globalStorage/state.vscdb-wal"
        )));

        let cli_sess = DiscoveredSession {
            engine: EngineKind::Antigravity,
            external_session_id: "cli-conv-999".to_owned(),
            title: "CLI Run".to_owned(),
            cwd: "/tmp/ws".to_owned(),
            created_at_ms: 1_733_180_000_000,
            updated_at_ms: 1_733_180_000_000,
            source_path: Some(PathBuf::from(
                "/Users/djf/.gemini/antigravity-cli/conversations/cli-conv-999.db",
            )),
        };
        let agy_refs: Vec<&LiveProc> = agy_procs_vec.iter().collect();
        assert_eq!(
            select_antigravity_pid(&agy_refs, &[], &cli_sess),
            Some(25220),
            "must bind antigravity-cli session to the language_server holding antigravity-cli .db-shm / presence/*.lock"
        );

        // 3. Multi-CLI same-directory anti-starvation across Codex, Claude, Gemini CLI, and Pi,
        //    plus Pass 1 direct `--resume` reservation preventing PID stealing by newer CWD sessions!
        let root = test_temp_dir("t15-multi-cli-same-cwd");
        let ws = "/tmp/same-repo-ws";
        let now = now_ms();

        // Claude: PID 9101 has `--resume claude-older`, PID 9102 is bare `claude` (running `claude-newer`),
        // and PID 9103 has `--resume claude-idle-prompt` (must NOT falsely validate `claude-crashed-orphan`!).
        let claude_dir = root.join("claude");
        let claude_slug = claude_dir.join("projects").join(encode_claude_project_slug(ws));
        fs::create_dir_all(&claude_slug).unwrap();
        fs::write(
            claude_slug.join("claude-crashed-orphan.jsonl"),
            format!(
                r#"{{"type":"user","sessionId":"claude-crashed-orphan","cwd":"{ws}","message":{{"content":"Orphan"}}}}
{{"type":"api-request","sessionId":"claude-crashed-orphan"}}
"#
            ),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(5));
        for sid in ["claude-older", "claude-newer"] {
            fs::write(
                claude_slug.join(format!("{sid}.jsonl")),
                format!(
                    r#"{{"type":"user","sessionId":"{sid}","cwd":"{ws}","message":{{"content":"Work"}}}}
{{"type":"api-request","sessionId":"{sid}"}}
"#
                ),
            )
            .unwrap();
        }

        // Codex: 2 concurrent CLI rollout sessions in `ws`
        let codex_home = root.join("codex");
        let codex_day = codex_home.join("sessions").join("2026").join("12").join("03");
        fs::create_dir_all(&codex_day).unwrap();
        for cid in ["codex-cli-alpha", "codex-cli-bravo"] {
            fs::write(
                codex_day.join(format!("rollout-2026-12-03-{cid}.jsonl")),
                format!(
                    r#"{{"type":"session_meta","payload":{{"id":"{cid}","cwd":"{ws}"}}}}
{{"type":"event_msg","payload":{{"type":"task_started"}}}}
"#
                ),
            )
            .unwrap();
        }

        // Gemini CLI: 2 concurrent sessions in `ws`
        let agy_home = root.join(".gemini").join("antigravity");
        let gem_chats = root.join(".gemini").join("tmp").join("p1").join("chats");
        fs::create_dir_all(&agy_home).unwrap();
        fs::create_dir_all(&gem_chats).unwrap();
        fs::write(root.join(".gemini").join("tmp").join("p1").join(".project_root"), ws).unwrap();
        for gid in ["gem-par-1", "gem-par-2"] {
            fs::write(
                gem_chats.join(format!("session-{gid}.json")),
                format!(r#"{{"sessionId":"{gid}","messages":[{{"type":"user","content":"Run"}}]}} "#),
            )
            .unwrap();
        }

        // Pi: 2 concurrent sessions in `ws`
        let pi_dir = root.join("pi");
        let pi_slug = pi_dir.join(encode_pi_project_slug(ws));
        fs::create_dir_all(&pi_slug).unwrap();
        for pid_s in ["pi-par-1", "pi-par-2"] {
            fs::write(
                pi_slug.join(format!("2026-12-03_{pid_s}.jsonl")),
                format!(
                    r#"{{"type":"session","id":"{pid_s}","cwd":"{ws}","timestamp":"2026-12-03T00:00:00Z"}}
{{"type":"message","id":"n1","message":{{"role":"user","content":"Go"}}}}"#
                ),
            )
            .unwrap();
        }

        let paths = LocalStorePaths {
            claude_dir,
            codex_home,
            agy_homes: vec![agy_home],
            opencode_db: root.join("oc.db"),
            kilo_db: root.join("kilo.db"),
            dsh_home: root.join("dsh"),
            cline_dirs: Vec::new(),
            pi_sessions_dir: pi_dir,
        };
        let started = now - 30_000;
        let snap = ProcessSnapshot {
            procs: vec![
                LiveProc {
                    pid: 9101,
                    started_at_ms: started,
                    command: "claude --resume claude-older".to_owned(),
                    engines: MASK_CLAUDE,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 9102,
                    started_at_ms: started,
                    command: "claude".to_owned(),
                    engines: MASK_CLAUDE,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 9103,
                    started_at_ms: started,
                    command: "claude --resume claude-idle-prompt".to_owned(),
                    engines: MASK_CLAUDE,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 9201,
                    started_at_ms: started,
                    command: "codex".to_owned(),
                    engines: MASK_CODEX,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 9202,
                    started_at_ms: started,
                    command: "codex".to_owned(),
                    engines: MASK_CODEX,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 9301,
                    started_at_ms: started,
                    command: "gemini".to_owned(),
                    engines: MASK_GEMINI_CLI,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 9302,
                    started_at_ms: started,
                    command: "gemini".to_owned(),
                    engines: MASK_GEMINI_CLI,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 9401,
                    started_at_ms: started,
                    command: "pi".to_owned(),
                    engines: MASK_PI,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
                LiveProc {
                    pid: 9402,
                    started_at_ms: started,
                    command: "pi".to_owned(),
                    engines: MASK_PI,
                    cwd: Some(ws.to_owned()),
                    open_files: Vec::new(),
                },
            ],
        };

        let active = discover_local_live_sessions_inner(&paths, &snap);
        let by_id: HashMap<String, Option<u32>> = active
            .into_iter()
            .map(|a| (a.session.external_session_id, a.pid))
            .collect();

        assert_eq!(by_id.get("claude-older"), Some(&Some(9101)));
        assert_eq!(by_id.get("claude-newer"), Some(&Some(9102)));
        assert!(
            !by_id.contains_key("claude-crashed-orphan"),
            "idle process explicitly bound to --resume claude-idle-prompt must never validate crashed orphan"
        );
        assert!(by_id.contains_key("codex-cli-alpha") && by_id.contains_key("codex-cli-bravo"));
        assert_ne!(by_id.get("codex-cli-alpha"), by_id.get("codex-cli-bravo"));
        assert!(by_id.contains_key("gem-par-1") && by_id.contains_key("gem-par-2"));
        assert_ne!(by_id.get("gem-par-1"), by_id.get("gem-par-2"));
        assert!(by_id.contains_key("pi-par-1") && by_id.contains_key("pi-par-2"));
        assert_ne!(by_id.get("pi-par-1"), by_id.get("pi-par-2"));

        let _ = fs::remove_dir_all(&root);
    }
}
