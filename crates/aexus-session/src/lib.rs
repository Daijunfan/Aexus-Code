//! Native Rust BYO-CLI engine runtime for all 8 engines (`claude`, `codex`, `kilo`,
//! `opencode`, `dsh`, `antigravity`/`agy`, `cline`, `pi`), 30-second singleflight
//! dynamic prober, process-group supervisor, single-turn CTX occupancy tracker,
//! 0-jump incremental Markdown block projector, and ordered session manager.
//!
//! Zero GPUI dependencies, zero Extension Host, zero Node/JS wrapper.

pub mod adapters;
pub mod discovery;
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
pub use manager::{CreateSessionParams, SessionEventLog, SessionManager};
pub use markdown::{IncrementalMarkdownProjector, MarkdownBlock, MarkdownBlockKind};
pub use process::{
    DEFAULT_KILL_GRACE, ProcessGroupHandle, build_host_command, kill_process_group, shell_quote,
    soft_interrupt_pg, soft_interrupt_pid, spawn_in_process_group,
};
pub use usage::{
    CacheReadSemantics, NormalizedUsage, RawTokenUsage, SingleTurnContextTracker, estimate_tokens,
};
