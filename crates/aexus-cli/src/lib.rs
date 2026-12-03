//! Headless workbench runtime (`AexusRuntime`), cross-platform local IPC server/client
//! (Unix Domain Socket on macOS/Linux, Named Pipe on Windows) with push-based NDJSON
//! streaming, and complete commercial-grade `aexus-code` CLI covering all workbench
//! domains (`app`, `workspace`/`project`, `editor`, `host`, `terminal`, `engine`,
//! `session`, `surface`, `diag`, and `internal dsh-tui`).
//!
//! Zero GPUI dependencies — safe for headless CLI, automated testing, and sharing
//! exact `Arc<...>` runtime instances with `aexus-app` / `aexus-ui`.

pub mod cli;
pub mod ipc;
pub mod runtime;

pub const CRATE_NAME: &str = "aexus-cli";

pub use cli::{Cli, CliError, ExitCode, classify_error, run_cli};
pub use ipc::{IpcClient, IpcServer, IpcServerHandle};
pub use runtime::{AexusRuntime, RuntimeUiEvent, UiHarnessBridge};
