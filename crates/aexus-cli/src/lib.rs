//! Headless workbench runtime (`AexusRuntime`), cross-platform local IPC server/client
//! (Unix Domain Socket on macOS/Linux, Named Pipe on Windows), and complete `aexus-code`
//! CLI covering all 8 command families (`app`, `workspace`, `editor`, `host`, `terminal`,
//! `engine`, `session`, `surface`).
//!
//! Zero GPUI dependencies — safe for headless CLI, automated testing, and sharing
//! exact `Arc<...>` runtime instances with `aexus-app` / `aexus-ui`.

pub mod cli;
pub mod ipc;
pub mod runtime;

pub const CRATE_NAME: &str = "aexus-cli";

pub use cli::{Cli, run_cli};
pub use ipc::{IpcClient, IpcServer, IpcServerHandle};
pub use runtime::{AexusRuntime, RuntimeUiEvent};
