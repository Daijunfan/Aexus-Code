use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use aexus_contract::{
    IpcCommand, IpcRequest, IpcResponse, SessionEvent, SessionEventKind, SessionId, SessionState,
};
use anyhow::{Context, Result, bail};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::oneshot;

use crate::runtime::AexusRuntime;

/// Handle returned by [`IpcServer::bind_and_serve`] to control server lifetime.
pub struct IpcServerHandle {
    socket_path: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
    join_handle: Option<tokio::task::JoinHandle<()>>,
}

impl IpcServerHandle {
    pub fn socket_path(&self) -> &str {
        &self.socket_path
    }

    /// Gracefully shuts down the IPC listener task and cleans up the socket file on Unix.
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.join_handle.take() {
            let _ = handle.await;
        }
        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&self.socket_path);
        }
    }
}

impl Drop for IpcServerHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Local IPC server accepting line-delimited JSON [`IpcRequest`]s and dispatching them
/// into a shared [`AexusRuntime`].
pub struct IpcServer;

impl IpcServer {
    /// Binds the local IPC endpoint (Unix Domain Socket on macOS/Linux; Named Pipe on Windows)
    /// and spawns a background accept loop dispatching requests to `runtime`.
    pub async fn bind_and_serve(
        path: impl Into<String>,
        runtime: Arc<AexusRuntime>,
    ) -> Result<IpcServerHandle> {
        let path_str = path.into();
        runtime.set_socket_path(path_str.clone());

        #[cfg(unix)]
        {
            bind_and_serve_unix(path_str, runtime).await
        }

        #[cfg(windows)]
        {
            bind_and_serve_windows(path_str, runtime).await
        }
    }
}

#[cfg(unix)]
async fn bind_and_serve_unix(
    path_str: String,
    runtime: Arc<AexusRuntime>,
) -> Result<IpcServerHandle> {
    let sock_path = Path::new(&path_str);
    if let Some(parent) = sock_path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).with_context(|| {
            format!("failed to create IPC socket directory: {}", parent.display())
        })?;
    }

    // Safely clean stale dead socket by probing connect first.
    if sock_path.exists() {
        match tokio::net::UnixStream::connect(sock_path).await {
            Ok(_) => {
                bail!("IPC server already listening on {path_str}");
            }
            Err(_) => {
                let _ = std::fs::remove_file(sock_path);
            }
        }
    }

    let listener = tokio::net::UnixListener::bind(sock_path)
        .with_context(|| format!("failed to bind Unix IPC socket at {path_str}"))?;

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let cleanup_path = path_str.clone();

    let join_handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    break;
                }
                accept_res = listener.accept() => {
                    match accept_res {
                        Ok((stream, _addr)) => {
                            let rt = Arc::clone(&runtime);
                            tokio::spawn(async move {
                                if let Err(err) = handle_connection(stream, rt).await {
                                    tracing::debug!("IPC client connection ended: {err}");
                                }
                            });
                        }
                        Err(err) => {
                            tracing::warn!("IPC accept error: {err}");
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                    }
                }
            }
        }
        let _ = std::fs::remove_file(&cleanup_path);
    });

    Ok(IpcServerHandle {
        socket_path: path_str,
        shutdown_tx: Some(shutdown_tx),
        join_handle: Some(join_handle),
    })
}

#[cfg(windows)]
async fn bind_and_serve_windows(
    path_str: String,
    runtime: Arc<AexusRuntime>,
) -> Result<IpcServerHandle> {
    use tokio::net::windows::named_pipe::ServerOptions;

    let first_server = ServerOptions::new()
        .first_pipe_instance(true)
        .create(&path_str)
        .with_context(|| format!("failed to bind Windows Named Pipe at {path_str}"))?;

    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();
    let pipe_name = path_str.clone();

    let join_handle = tokio::spawn(async move {
        let mut server = first_server;
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => {
                    break;
                }
                conn_res = server.connect() => {
                    match conn_res {
                        Ok(()) => {
                            let connected = server;
                            let rt = Arc::clone(&runtime);
                            tokio::spawn(async move {
                                if let Err(err) = handle_connection(connected, rt).await {
                                    tracing::debug!("IPC named pipe connection ended: {err}");
                                }
                            });
                            match ServerOptions::new().create(&pipe_name) {
                                Ok(next) => server = next,
                                Err(err) => {
                                    tracing::warn!("failed to create next named pipe instance: {err}");
                                    break;
                                }
                            }
                        }
                        Err(err) => {
                            tracing::warn!("IPC named pipe accept error: {err}");
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        }
                    }
                }
            }
        }
    });

    Ok(IpcServerHandle {
        socket_path: path_str,
        shutdown_tx: Some(shutdown_tx),
        join_handle: Some(join_handle),
    })
}

async fn handle_connection<S>(stream: S, runtime: Arc<AexusRuntime>) -> Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (reader, mut writer) = tokio::io::split(stream);
    let mut buf_reader = BufReader::new(reader);
    let mut line = String::new();

    loop {
        line.clear();
        let n = buf_reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let response = match serde_json::from_str::<IpcRequest>(trimmed) {
            Ok(req) => match runtime.execute(req.command).await {
                Ok(data) => IpcResponse::ok(req.id, data),
                Err(msg) => IpcResponse::err(req.id, msg),
            },
            Err(err) => IpcResponse::err("invalid", format!("invalid IPC request JSON: {err}")),
        };

        let mut encoded = serde_json::to_string(&response)?;
        encoded.push('\n');
        writer.write_all(encoded.as_bytes()).await?;
        writer.flush().await?;
    }

    Ok(())
}

/// Client for sending typed [`IpcCommand`]s to a running Aexus Code IPC server.
pub struct IpcClient;

impl IpcClient {
    /// Checks whether a live IPC server is currently accepting connections at `path`.
    pub async fn is_alive(path: &str) -> bool {
        #[cfg(unix)]
        {
            if !Path::new(path).exists() {
                return false;
            }
            tokio::time::timeout(
                Duration::from_millis(250),
                tokio::net::UnixStream::connect(path),
            )
            .await
            .map(|r| r.is_ok())
            .unwrap_or(false)
        }

        #[cfg(windows)]
        {
            use tokio::net::windows::named_pipe::ClientOptions;
            ClientOptions::new().open(path).is_ok()
        }
    }

    /// Sends a single [`IpcCommand`] over the local IPC socket/pipe and awaits its [`IpcResponse`].
    pub async fn send(path: &str, command: IpcCommand) -> Result<IpcResponse> {
        let req = IpcRequest::new(command);

        #[cfg(unix)]
        {
            let stream = tokio::net::UnixStream::connect(path)
                .await
                .with_context(|| format!("failed to connect to IPC socket at {path}"))?;
            send_over_stream(stream, &req).await
        }

        #[cfg(windows)]
        {
            use tokio::net::windows::named_pipe::ClientOptions;
            let client = ClientOptions::new()
                .open(path)
                .with_context(|| format!("failed to connect to IPC named pipe at {path}"))?;
            send_over_stream(client, &req).await
        }
    }

    /// Streams session events from a live IPC server using incremental `SessionEvents` polling
    /// until `timeout_secs` elapses or the session transitions to `Idle`/`Error` after activity.
    pub async fn stream_session_events<F>(
        path: &str,
        session_id: SessionId,
        since_seq: Option<u64>,
        timeout_secs: u64,
        mut on_event: F,
    ) -> Result<usize>
    where
        F: FnMut(&SessionEvent),
    {
        let deadline = Instant::now() + Duration::from_secs(timeout_secs.max(1));
        let mut cursor = since_seq.unwrap_or(0);
        let mut total_emitted = 0usize;
        let mut saw_running = false;

        loop {
            let resp = Self::send(
                path,
                IpcCommand::SessionEvents {
                    session_id: session_id.clone(),
                    since_seq: Some(cursor),
                    limit: None,
                },
            )
            .await?;

            if !resp.ok {
                bail!(
                    "{}",
                    resp.error
                        .unwrap_or_else(|| "failed to fetch session events".to_owned())
                );
            }

            let events: Vec<SessionEvent> = serde_json::from_value(resp.data)
                .context("failed to decode session events from IPC response")?;

            let mut terminal_reached = false;
            for ev in &events {
                cursor = cursor.max(ev.seq);
                on_event(ev);
                total_emitted += 1;
                if let SessionEventKind::StateChanged { state } = ev.kind {
                    match state {
                        SessionState::Running => saw_running = true,
                        SessionState::Idle | SessionState::Error => {
                            if saw_running {
                                terminal_reached = true;
                            }
                        }
                        SessionState::Detached => {}
                    }
                }
            }

            if terminal_reached || Instant::now() >= deadline {
                break;
            }

            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        Ok(total_emitted)
    }
}

async fn send_over_stream<S>(stream: S, req: &IpcRequest) -> Result<IpcResponse>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (reader, mut writer) = tokio::io::split(stream);
    let mut encoded = serde_json::to_string(req)?;
    encoded.push('\n');
    writer.write_all(encoded.as_bytes()).await?;
    writer.flush().await?;

    let mut buf_reader = BufReader::new(reader);
    let mut line = String::new();
    let n = buf_reader.read_line(&mut line).await?;
    if n == 0 {
        bail!("IPC server closed connection before sending a response");
    }

    let response: IpcResponse =
        serde_json::from_str(line.trim()).context("failed to parse IPC response JSON")?;
    Ok(response)
}
