//! Native Rust BYO-CLI engine runtime for all 8 engines (`claude`, `codex`, `kilo`,
//! `opencode`, `dsh`, `antigravity`/`agy`, `cline`, `pi`), 30-second singleflight
//! dynamic prober, native interactive PTY launch/resume specs, process-group supervisor,
//! single-turn CTX occupancy tracker, and ordered session manager with persistent overrides
//! and surgical single-session deletion.
//!
//! Zero GPUI dependencies, zero Extension Host, zero Node/JS wrapper.

pub mod adapters;
pub mod discovery;
pub mod manager;
pub mod process;
pub mod usage;

/// Backward-compatible module re-exports for downstream callers importing `aexus_session::local_discovery`
/// or `aexus_session::remote_discovery`.
pub use discovery::local as local_discovery;
pub use discovery::remote as remote_discovery;

pub const CRATE_NAME: &str = "aexus-session";

pub use adapters::{
    AdapterEvent, EngineDoctorReport, EngineRuntime, NativeCliRuntime, NativePtyLaunchSpec,
    TurnCommand, TurnHandle, TurnRequest, build_native_pty_launch_spec, compose_prompt_with_chips,
    engine_doctor, resolve_acp_model_option,
};
pub use discovery::local::{
    DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, LocalLiveSessionActivity,
    discover_all_local_sessions, discover_antigravity_sessions_in, discover_claude_sessions_in,
    discover_cline_sessions_in, discover_codex_sessions_in, discover_dsh_sessions_in,
    discover_kilo_sessions_in, discover_local_live_sessions, discover_local_sessions_for_engine,
    discover_opencode_sessions_in, discover_pi_sessions_in, discovered_session_id,
    discovered_session_id_for_host, encode_claude_project_slug, encode_pi_project_slug,
    load_antigravity_history, load_claude_history, load_codex_history, load_discovered_history,
    load_pi_history, local_session_writer_active, parse_discovered_history_from_bytes,
};
pub use discovery::remote::{
    RemoteLiveSessionActivity, discover_remote_active_codex, discover_remote_active_sessions,
    discover_remote_active_sessions_with_spec, discover_remote_live_sessions,
    discover_remote_live_sessions_with_spec, discover_remote_sessions,
    discover_remote_sessions_with_spec, load_remote_discovered_history,
    load_remote_discovered_history_with_spec, parse_remote_active_output,
    parse_remote_discovery_output,
};
pub use discovery::{
    DEFAULT_PROBE_TTL, DefaultCliProber, EngineProbeCache, EngineProber, PROBE_CMD_TIMEOUT,
    augmented_path_env, augmented_search_dirs, clamp_effort_for_model, default_models_for_engine,
    infer_context_window, normalize_antigravity_model_and_effort,
    normalize_claude_model_and_effort, parse_agy_models_output, parse_slash_models_output,
    resolve_antigravity_wire_model, resolve_binary, subprocess_proxy_env,
    supported_efforts_for_model,
};
pub use manager::{
    CachedRemoteDiscoveredSession, CreateSessionParams, EngineStoreRoots, MAX_EVENTS_PER_SESSION,
    NativeDeleteOutcome, PersistedEventsLoader, SessionError, SessionEventLog, SessionListFilter,
    SessionManager, TurnObserver, delete_native_session_artifact,
    delete_native_session_artifact_local_with_roots, validate_safe_external_id,
};
pub use process::{
    DEFAULT_KILL_GRACE, HostSpecMap, ProcessGroupHandle, build_host_command,
    build_host_command_with_spec, build_ssh_exec_command, build_ssh_exec_command_with_spec,
    encode_powershell_utf16le_base64, insert_host_spec, kill_process_group, lookup_host_spec,
    new_host_spec_map, remove_host_spec_from, shell_quote, soft_interrupt_pg, soft_interrupt_pid,
    spawn_in_process_group,
};
pub use usage::{
    CacheReadSemantics, NormalizedUsage, RawTokenUsage, SingleTurnContextTracker, estimate_tokens,
};
