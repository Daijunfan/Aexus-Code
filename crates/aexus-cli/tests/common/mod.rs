#![allow(dead_code)]

use std::fs;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aexus_cli::IpcClient;
use aexus_contract::{IpcCommand, SessionEventKind};
use aexus_session::{AdapterEvent, EngineRuntime, TurnHandle, TurnRequest};
use serde_json::Value;
use tokio::sync::mpsc;

static UNIQUE_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn make_temp_dir(prefix: &str) -> PathBuf {
    let seq = UNIQUE_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "aexus-cli-test-{prefix}-{}-{seq}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

pub fn make_short_socket_path(tag: &str) -> String {
    let seq = UNIQUE_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos()
        % 1_000_000_000;
    format!("/tmp/axc-{tag}-{}-{seq}-{nanos}.sock", std::process::id())
}

pub async fn send_ok(sock: &str, cmd: IpcCommand) -> Value {
    let resp = IpcClient::send(sock, cmd).await.expect("IPC send failed");
    assert!(
        resp.ok,
        "IPC command returned error: {:?}",
        resp.error.as_deref()
    );
    resp.data
}

#[derive(Default)]
pub struct StubTurnRuntime {
    pub delay_ms: u64,
}

impl EngineRuntime for StubTurnRuntime {
    fn start_turn(
        &self,
        req: TurnRequest,
        event_tx: mpsc::UnboundedSender<AdapterEvent>,
    ) -> Pin<Box<dyn Future<Output = anyhow::Result<TurnHandle>> + Send + '_>> {
        let delay_ms = self.delay_ms;
        Box::pin(async move {
            let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
            tokio::spawn(async move {
                let _ = event_tx.send(AdapterEvent::ExternalSessionId(
                    "ext-persisted-99".to_owned(),
                ));
                if delay_ms > 0 {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
                        _ = cmd_rx.recv() => {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: "interrupted".to_owned(),
                            }));
                            return;
                        }
                    }
                }
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text: format!("Echoing: {}", req.prompt),
                    is_thinking: false,
                }));
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::UsageUpdate {
                    non_cached_input_tokens: 120,
                    cache_read_tokens: 300,
                    cache_write_tokens: 0,
                    output_tokens: 30,
                    total_tokens: 450,
                    context_window_tokens: Some(128_000),
                }));
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: format!("Echoing: {}", req.prompt),
                    stop_reason: Some("end_turn".to_owned()),
                }));
            });
            Ok(TurnHandle::new(false, cmd_tx))
        })
    }
}
