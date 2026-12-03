use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use aexus_contract::{
    IpcCommand, IpcRequest, IpcResponse, IpcStreamFrame, SessionEvent, SessionEventKind,
    SessionId, SessionState,
};
use anyhow::{Context, Result, bail};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, oneshot};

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
/// into a shared [`AexusRuntime`], with push-based NDJSON streaming for `SessionSubscribe`.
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

    // Safely clean stale dead socket: verify path is actually a Unix domain socket and probe with bounded timeout.
    if let Ok(meta) = std::fs::symlink_metadata(sock_path) {
        use std::os::unix::fs::FileTypeExt;
        if !meta.file_type().is_socket() {
            bail!("IPC socket path exists and is not a Unix domain socket: {path_str}");
        }
        match tokio::time::timeout(
            Duration::from_millis(300),
            tokio::net::UnixStream::connect(sock_path),
        )
        .await
        {
            Ok(Ok(_)) => {
                bail!("IPC server already listening on {path_str}");
            }
            _ => {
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

async fn write_ndjson<W, T>(writer: &mut W, value: &T) -> Result<()>
where
    W: AsyncWrite + Unpin,
    T: serde::Serialize,
{
    let mut encoded = serde_json::to_string(value)?;
    encoded.push('\n');
    writer.write_all(encoded.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

const MAX_IPC_LINE_BYTES: u64 = 16 * 1024 * 1024;
#[cfg(unix)]
const IPC_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IPC_RPC_TIMEOUT: Duration = Duration::from_secs(30);

async fn read_bounded_line<R: AsyncRead + Unpin>(
    buf_reader: &mut BufReader<R>,
    line: &mut String,
) -> std::io::Result<usize> {
    let remaining = MAX_IPC_LINE_BYTES.saturating_sub(line.len() as u64);
    let n = tokio::io::AsyncReadExt::take(buf_reader, remaining)
        .read_line(line)
        .await?;
    if (line.len() as u64) >= MAX_IPC_LINE_BYTES && !line.ends_with('\n') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("IPC frame exceeds maximum size of {MAX_IPC_LINE_BYTES} bytes"),
        ));
    }
    Ok(n)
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
        let n = read_bounded_line(&mut buf_reader, &mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let req = match serde_json::from_str::<IpcRequest>(trimmed) {
            Ok(r) => r,
            Err(err) => {
                let resp = IpcResponse::err("invalid", format!("invalid IPC request JSON: {err}"));
                write_ndjson(&mut writer, &resp).await?;
                continue;
            }
        };

        if let IpcCommand::SessionSubscribe {
            session_id,
            since_seq,
        } = req.command
        {
            handle_session_subscribe(
                &req.id,
                session_id,
                since_seq,
                &runtime,
                &mut buf_reader,
                &mut writer,
            )
            .await?;
            break;
        }

        let response = match runtime.execute(req.command).await {
            Ok(data) => IpcResponse::ok(req.id, data),
            Err(msg) => IpcResponse::err(req.id, msg),
        };
        write_ndjson(&mut writer, &response).await?;
    }

    Ok(())
}

async fn handle_session_subscribe<R, W>(
    req_id: &str,
    session_id: SessionId,
    since_seq: u64,
    runtime: &AexusRuntime,
    buf_reader: &mut BufReader<R>,
    writer: &mut W,
) -> Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let (backlog, mut rx, initially_running) = match runtime
        .subscribe_session_stream(&session_id, since_seq)
        .await
    {
        Ok(tuple) => tuple,
        Err(msg) => {
            let resp = IpcResponse::err(req_id, msg);
            write_ndjson(writer, &resp).await?;
            return Ok(());
        }
    };

    let eligible: Vec<SessionEvent> = backlog
        .into_iter()
        .filter(|ev| ev.seq > since_seq)
        .collect();
    let last_backlog_state = eligible.iter().rev().find_map(|ev| match ev.kind {
        SessionEventKind::StateChanged { state } => Some(state),
        _ => None,
    });
    let running_at_backlog_end = match last_backlog_state {
        Some(SessionState::Running) => true,
        Some(SessionState::Idle | SessionState::Error) => false,
        Some(SessionState::Detached) | None => initially_running,
    };

    let has_terminal_in_backlog = eligible.iter().any(|ev| {
        matches!(
            ev.kind,
            SessionEventKind::StateChanged {
                state: SessionState::Idle | SessionState::Error,
            } | SessionEventKind::AssistantDone { .. }
        )
    });

    let mut cursor = since_seq;
    let last_idx = eligible.len().saturating_sub(1);
    for (idx, ev) in eligible.into_iter().enumerate() {
        cursor = ev.seq;
        let done = idx == last_idx && !running_at_backlog_end && has_terminal_in_backlog;
        let frame = IpcStreamFrame {
            id: req_id.to_owned(),
            event: serde_json::to_value(&ev)?,
            done,
        };
        write_ndjson(writer, &frame).await?;
        if done {
            return Ok(());
        }
    }

    let mut saw_running = running_at_backlog_end || initially_running;
    let mut disconnect_buf = String::new();
    loop {
        tokio::select! {
            recv = rx.recv() => {
                match recv {
                    Ok(ev) => {
                        if ev.seq <= cursor {
                            continue;
                        }
                        cursor = ev.seq;
                        let done = update_stream_state(&ev, &mut saw_running);
                        let frame = IpcStreamFrame {
                            id: req_id.to_owned(),
                            event: serde_json::to_value(&ev)?,
                            done,
                        };
                        write_ndjson(writer, &frame).await?;
                        if done {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let Ok(missed) = runtime.sessions.history(&session_id, Some(cursor), None).await else {
                            let frame = IpcStreamFrame {
                                id: req_id.to_owned(),
                                event: Value::Null,
                                done: true,
                            };
                            let _ = write_ndjson(writer, &frame).await;
                            break;
                        };
                        let missed_eligible: Vec<SessionEvent> = missed
                            .into_iter()
                            .filter(|ev| ev.seq > cursor)
                            .collect();
                        let last_missed_state = missed_eligible.iter().rev().find_map(|ev| match ev.kind {
                            SessionEventKind::StateChanged { state } => Some(state),
                            _ => None,
                        });
                        let still_running_after_missed = match last_missed_state {
                            Some(SessionState::Running) => true,
                            Some(SessionState::Idle | SessionState::Error) => false,
                            Some(SessionState::Detached) | None => runtime
                                .sessions
                                .get(&session_id)
                                .await
                                .is_some_and(|s| s.state == SessionState::Running),
                        };
                        let missed_last = missed_eligible.len().saturating_sub(1);
                        let mut saw_terminal_in_missed = false;
                        for (idx, ev) in missed_eligible.into_iter().enumerate() {
                            cursor = ev.seq;
                            if update_stream_state(&ev, &mut saw_running) {
                                saw_terminal_in_missed = true;
                            }
                            let done = idx == missed_last
                                && !still_running_after_missed
                                && saw_terminal_in_missed;
                            let frame = IpcStreamFrame {
                                id: req_id.to_owned(),
                                event: serde_json::to_value(&ev)?,
                                done,
                            };
                            write_ndjson(writer, &frame).await?;
                            if done {
                                return Ok(());
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        let frame = IpcStreamFrame {
                            id: req_id.to_owned(),
                            event: Value::Null,
                            done: true,
                        };
                        let _ = write_ndjson(writer, &frame).await;
                        break;
                    }
                }
            }
            read_res = read_bounded_line(buf_reader, &mut disconnect_buf) => {
                match read_res {
                    Ok(0) | Err(_) => break,
                    Ok(_) => disconnect_buf.clear(),
                }
            }
        }
    }

    Ok(())
}

fn update_stream_state(ev: &SessionEvent, saw_running: &mut bool) -> bool {
    if let SessionEventKind::StateChanged { state } = ev.kind {
        match state {
            SessionState::Running => {
                *saw_running = true;
                false
            }
            SessionState::Idle | SessionState::Error => *saw_running,
            SessionState::Detached => false,
        }
    } else {
        false
    }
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
            let stream = tokio::time::timeout(
                IPC_CONNECT_TIMEOUT,
                tokio::net::UnixStream::connect(path),
            )
            .await
            .with_context(|| format!("timed out connecting to IPC socket at {path}"))?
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

    /// Push-streams session events from a live IPC server over a single persistent connection
    /// using `IpcCommand::SessionSubscribe` and NDJSON [`IpcStreamFrame`]s (zero polling!) until
    /// `timeout_secs` elapses or the session finishes its active turn (`done: true`).
    pub async fn stream_session_events<F>(
        path: &str,
        session_id: SessionId,
        since_seq: Option<u64>,
        timeout_secs: u64,
        on_event: F,
    ) -> Result<usize>
    where
        F: FnMut(&SessionEvent),
    {
        #[cfg(unix)]
        {
            let stream = tokio::time::timeout(
                IPC_CONNECT_TIMEOUT,
                tokio::net::UnixStream::connect(path),
            )
            .await
            .with_context(|| format!("timed out connecting to IPC socket at {path}"))?
            .with_context(|| format!("failed to connect to IPC socket at {path}"))?;
            stream_session_events_over(stream, session_id, since_seq, timeout_secs, on_event).await
        }

        #[cfg(windows)]
        {
            use tokio::net::windows::named_pipe::ClientOptions;
            let client = ClientOptions::new()
                .open(path)
                .with_context(|| format!("failed to connect to IPC named pipe at {path}"))?;
            stream_session_events_over(client, session_id, since_seq, timeout_secs, on_event).await
        }
    }
}

async fn stream_session_events_over<S, F>(
    stream: S,
    session_id: SessionId,
    since_seq: Option<u64>,
    timeout_secs: u64,
    mut on_event: F,
) -> Result<usize>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnMut(&SessionEvent),
{
    let (reader, mut writer) = tokio::io::split(stream);
    let mut buf_reader = BufReader::new(reader);

    let req = IpcRequest::new(IpcCommand::SessionSubscribe {
        session_id,
        since_seq: since_seq.unwrap_or(0),
    });
    write_ndjson(&mut writer, &req).await?;

    let deadline = tokio::time::Instant::from_std(
        Instant::now() + Duration::from_secs(timeout_secs.max(1)),
    );
    let mut line = String::new();
    let mut total_emitted = 0usize;

    loop {
        line.clear();
        let read_res =
            tokio::time::timeout_at(deadline, read_bounded_line(&mut buf_reader, &mut line)).await;
        let n = match read_res {
            Ok(Ok(bytes)) => bytes,
            Ok(Err(err)) => return Err(err.into()),
            Err(_) => break, // timeout reached cleanly
        };
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let raw: Value =
            serde_json::from_str(trimmed).context("failed to parse IPC stream NDJSON frame")?;

        if raw.get("ok").and_then(Value::as_bool) == Some(false) {
            let msg = raw
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("failed to subscribe to session events");
            bail!("{msg}");
        }

        let frame: IpcStreamFrame =
            serde_json::from_value(raw).context("failed to decode IPC stream frame")?;
        if !frame.event.is_null() {
            let ev: SessionEvent = serde_json::from_value(frame.event)
                .context("failed to decode SessionEvent from IPC stream frame")?;
            on_event(&ev);
            total_emitted += 1;
        }
        if frame.done {
            break;
        }
    }

    Ok(total_emitted)
}

async fn send_over_stream<S>(stream: S, req: &IpcRequest) -> Result<IpcResponse>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (reader, mut writer) = tokio::io::split(stream);
    tokio::time::timeout(IPC_RPC_TIMEOUT, write_ndjson(&mut writer, req))
        .await
        .context("timed out sending IPC request")??;

    let mut buf_reader = BufReader::new(reader);
    let mut line = String::new();
    let n = tokio::time::timeout(
        IPC_RPC_TIMEOUT,
        read_bounded_line(&mut buf_reader, &mut line),
    )
    .await
    .context("timed out waiting for IPC response")??;
    if n == 0 {
        bail!("IPC server closed connection before sending a response");
    }

    let response: IpcResponse =
        serde_json::from_str(line.trim()).context("failed to parse IPC response JSON")?;
    Ok(response)
}
