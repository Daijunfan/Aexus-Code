//! Native Rust BYO-CLI engine runtime for all 8 engines (`claude`, `codex`, `kilo`,
//! `opencode`, `dsh`, `antigravity`/`agy`, `cline`, `pi`), 30-second singleflight
//! dynamic prober, process-group supervisor, single-turn CTX occupancy tracker,
//! 0-jump incremental Markdown block projector, and ordered session manager.
//!
//! Zero GPUI dependencies, zero Extension Host, zero Node/JS wrapper.

pub mod adapters;
pub mod discovery;
pub mod local_discovery;
pub mod manager;
pub mod markdown;
pub mod process;
pub mod usage;

pub const CRATE_NAME: &str = "aexus-session";

pub use adapters::{
    AdapterEvent, EngineRuntime, NativeCliRuntime, TurnCommand, TurnHandle, TurnRequest,
};
pub use discovery::{
    DEFAULT_PROBE_TTL, DefaultCliProber, EngineProbeCache, EngineProber, PROBE_CMD_TIMEOUT,
    augmented_path_env, augmented_search_dirs, clamp_effort_for_model, default_models_for_engine,
    infer_context_window, parse_agy_models_output, parse_slash_models_output,
    resolve_antigravity_wire_model, resolve_binary, supported_efforts_for_model,
};
pub use local_discovery::{
    DiscoveredHistoryMessage, DiscoveredSession, HistoryRole, discover_all_local_sessions,
    discover_antigravity_sessions_in, discover_claude_sessions_in, discover_cline_sessions_in,
    discover_codex_sessions_in, discover_dsh_sessions_in, discover_kilo_sessions_in,
    discover_opencode_sessions_in, discover_pi_sessions_in, discovered_session_id,
    encode_claude_project_slug, encode_pi_project_slug, load_antigravity_history,
    load_claude_history, load_codex_history, load_discovered_history, load_pi_history,
};
pub use manager::{CreateSessionParams, SessionError, SessionEventLog, SessionManager};
pub use markdown::{IncrementalMarkdownProjector, MarkdownBlock, MarkdownBlockKind};
pub use process::{
    DEFAULT_KILL_GRACE, ProcessGroupHandle, build_host_command, kill_process_group, shell_quote,
    soft_interrupt_pg, soft_interrupt_pid, spawn_in_process_group,
};
pub use usage::{
    CacheReadSemantics, NormalizedUsage, RawTokenUsage, SingleTurnContextTracker, estimate_tokens,
};
