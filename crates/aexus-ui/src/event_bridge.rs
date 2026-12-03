//! Zero-per-event-spawn GPUI <-> Tokio event bridge helpers.
//!
//! Tokio's `sync` primitives (`broadcast`, `mpsc`, `Notify`) are runtime-agnostic and can be
//! awaited directly inside GPUI's `cx.spawn` without allocating a fresh Tokio task on every event.

use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui::{AsyncApp, Context};
use tokio::sync::{Notify, broadcast};

use crate::{UiRefreshEvent, WorkbenchContext};

/// Subscribes to `ctx.refresh_tx`, coalesces bursts via `try_recv()`, filters with `filter`,
/// and invokes `on_batch` on the GPUI entity with ZERO per-event Tokio task spawns.
pub fn spawn_ui_event_listener<V, F>(
    ctx: &WorkbenchContext,
    cx: &mut Context<V>,
    filter: fn(&UiRefreshEvent) -> bool,
    on_batch: F,
) where
    V: 'static,
    F: FnMut(&mut V, &[UiRefreshEvent], &mut Context<V>) + 'static,
{
    spawn_broadcast_listener(ctx.refresh_tx.subscribe(), cx, filter, on_batch);
}

/// Listens directly on a `broadcast::Receiver<UiRefreshEvent>`, coalescing bursts via
/// `try_recv()`, filtering with `filter`, and invoking `on_batch` with ZERO per-event Tokio spawns.
pub fn spawn_broadcast_listener<V, F>(
    mut ui_rx: broadcast::Receiver<UiRefreshEvent>,
    cx: &mut Context<V>,
    filter: fn(&UiRefreshEvent) -> bool,
    mut on_batch: F,
) where
    V: 'static,
    F: FnMut(&mut V, &[UiRefreshEvent], &mut Context<V>) + 'static,
{
    cx.spawn(async move |this, cx: &mut AsyncApp| {
        let mut batch = Vec::with_capacity(8);
        loop {
            batch.clear();
            match ui_rx.recv().await {
                Ok(ev) => {
                    if filter(&ev) {
                        batch.push(ev);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    batch.push(UiRefreshEvent::LayoutChanged);
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }

            while let Ok(ev) = ui_rx.try_recv() {
                if filter(&ev) {
                    batch.push(ev);
                }
            }

            if batch.is_empty() {
                continue;
            }

            let keep_running = this
                .update(cx, |view, cx| {
                    on_batch(view, &batch, cx);
                })
                .is_ok();
            if !keep_running {
                break;
            }
        }
    })
    .detach();
}

/// Awaits a `tokio::sync::Notify` directly inside GPUI `cx.spawn` (ZERO per-event Tokio spawns),
/// with optional `min_interval` frame-pacing (e.g., `Duration::from_millis(8)` for 120Hz).
pub fn spawn_notify_listener<V, F>(
    notify: Arc<Notify>,
    min_interval: Option<Duration>,
    cx: &mut Context<V>,
    mut on_wake: F,
) where
    V: 'static,
    F: FnMut(&mut V, &mut Context<V>) + 'static,
{
    cx.spawn(async move |this, cx: &mut AsyncApp| {
        let mut last_fire: Option<Instant> = None;
        loop {
            notify.notified().await;

            if let Some(interval) = min_interval
                && let Some(prev) = last_fire
            {
                let elapsed = prev.elapsed();
                if elapsed < interval {
                    cx.background_executor().timer(interval - elapsed).await;
                }
            }
            last_fire = Some(Instant::now());

            let keep_running = this
                .update(cx, |view, cx| {
                    on_wake(view, cx);
                })
                .is_ok();
            if !keep_running {
                break;
            }
        }
    })
    .detach();
}
