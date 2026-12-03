//! Non-interactive engine doctor diagnostics across all 8 coding agent CLIs.

use std::path::{Path, PathBuf};

use aexus_contract::{EngineKind, HostId};
use serde::{Deserialize, Serialize};

use super::pty_launch::build_native_pty_launch_spec;
use crate::discovery::local::discover_local_sessions_for_engine;
use crate::discovery::{DefaultCliProber, EngineProber};

/// Diagnostic doctor report for a coding agent engine binary, store readability, and PTY preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineDoctorReport {
    pub engine: EngineKind,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub store_path: String,
    pub store_exists: bool,
    pub store_readable: bool,
    pub discovered_count: usize,
    pub native_pty_preview: String,
    pub uses_dsh_bridge: bool,
    pub notes: Vec<String>,
}

fn default_engine_store_path(engine: EngineKind) -> PathBuf {
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"));
    match engine {
        EngineKind::Claude => std::env::var_os("CLAUDE_CONFIG_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude"))
            .join("projects"),
        EngineKind::Codex => std::env::var_os("CODEX_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".codex"))
            .join("sessions"),
        EngineKind::Antigravity => home
            .join(".gemini")
            .join("antigravity")
            .join("conversation_summaries.db"),
        EngineKind::Opencode => crate::discovery::local::resolve_opencode_like_db_path(
            &home,
            "opencode",
            "opencode.db",
        ),
        EngineKind::Kilo => crate::discovery::local::resolve_opencode_like_db_path(
            &home,
            "kilo",
            "kilo.db",
        ),
        EngineKind::Dsh => std::env::var_os("DSH_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".dsh"))
            .join("storages")
            .join("session_projcache")
            .join("sessions"),
        EngineKind::Cline => std::env::var_os("CLINE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".cline"))
            .join("data")
            .join("sessions"),
        EngineKind::Pi => crate::discovery::local::pi_sessions_dir(&home),
    }
}

fn check_store_readability(path: &Path) -> (bool, bool) {
    let Ok(meta) = std::fs::metadata(path) else {
        return (false, false);
    };
    if meta.is_dir() {
        (true, std::fs::read_dir(path).is_ok())
    } else if meta.is_file() {
        (true, std::fs::File::open(path).is_ok())
    } else {
        (true, false)
    }
}

/// Runs non-interactive diagnostics across one or all 8 coding agent engines, returning binary path,
/// version, store readability, discovered session count, and native PTY command preview.
pub async fn engine_doctor(engine: Option<EngineKind>) -> Vec<EngineDoctorReport> {
    let targets: Vec<EngineKind> = match engine {
        Some(e) => vec![e],
        None => EngineKind::ALL.to_vec(),
    };
    let prober = DefaultCliProber;
    let mut handles = Vec::with_capacity(targets.len());

    for eng in targets {
        let p = prober.clone();
        handles.push(tokio::spawn(async move {
            let status = p.probe_engine(eng).await;
            let (store_path, store_exists, store_readable, discovered_count, preview_spec) =
                tokio::task::spawn_blocking(move || {
                    let sp = default_engine_store_path(eng);
                    let (exists, readable) = check_store_readability(&sp);
                    let count = discover_local_sessions_for_engine(eng, None).len();
                    let spec = build_native_pty_launch_spec(
                        eng,
                        ".",
                        &HostId::local(),
                        None,
                        None,
                        None,
                        None,
                        None,
                        None,
                        None,
                    );
                    (sp, exists, readable, count, spec)
                })
                .await
                .unwrap_or_else(|_| {
                    let sp = default_engine_store_path(eng);
                    let spec = build_native_pty_launch_spec(
                        eng,
                        ".",
                        &HostId::local(),
                        None,
                        None,
                        None,
                        None,
                        None,
                        None,
                        None,
                    );
                    (sp, false, false, 0, spec)
                });

            let mut notes = Vec::new();
            if let Some(err) = status.error {
                notes.push(err);
            }
            if preview_spec.uses_dsh_bridge {
                notes.push(
                    "DSH `tui` profile not found; using Tier 2 `aexus-code internal dsh-tui` bridge"
                        .to_owned(),
                );
            }
            let preview = if preview_spec.args.is_empty() {
                preview_spec.program.clone()
            } else {
                format!("{} {}", preview_spec.program, preview_spec.args.join(" "))
            };

            EngineDoctorReport {
                engine: eng,
                installed: status.installed,
                binary_path: status.binary_path,
                version: status.version,
                store_path: store_path.to_string_lossy().into_owned(),
                store_exists,
                store_readable,
                discovered_count,
                native_pty_preview: preview,
                uses_dsh_bridge: preview_spec.uses_dsh_bridge,
                notes,
            }
        }));
    }

    let mut reports = Vec::with_capacity(handles.len());
    for h in handles {
        if let Ok(r) = h.await {
            reports.push(r);
        }
    }
    reports
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doctor_checks_store_readability_and_maps_all_8_engines() {
        let dir = std::env::temp_dir().join(format!("aexus-doc-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("store.db");
        std::fs::write(&file, b"ok").unwrap();

        assert_eq!(check_store_readability(&dir), (true, true));
        assert_eq!(check_store_readability(&file), (true, true));
        assert_eq!(check_store_readability(&dir.join("missing")), (false, false));

        for eng in EngineKind::ALL {
            let p = default_engine_store_path(eng);
            assert!(!p.as_os_str().is_empty(), "store path missing for {eng:?}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
