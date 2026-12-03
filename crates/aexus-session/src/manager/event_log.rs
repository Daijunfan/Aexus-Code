use std::collections::HashSet;

use aexus_contract::{SessionEvent, SessionEventKind, SessionId};
use chrono::Utc;
use tokio::sync::broadcast;

use crate::usage::estimate_tokens;

const EVENT_BROADCAST_CAPACITY: usize = 2048;
/// Hard per-session cap on in-memory `SessionEventLog` entries so multi-hour agent sessions
/// never leak unbounded RAM.
pub const MAX_EVENTS_PER_SESSION: usize = 8_000;
const EVENT_TRIM_BATCH: usize = 1_000;

/// Ordered, deduplicated per-session event log with broadcast support for GUI + CLI `session stream`.
pub struct SessionEventLog {
    session_id: SessionId,
    next_seq: u64,
    pub(crate) events: Vec<SessionEvent>,
    pub(crate) dedup_keys_current: HashSet<String>,
    pub(crate) dedup_keys_prev: HashSet<String>,
    tx: broadcast::Sender<SessionEvent>,
}

impl SessionEventLog {
    pub fn new(session_id: SessionId) -> Self {
        let (tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        Self {
            session_id,
            next_seq: 1,
            events: Vec::new(),
            dedup_keys_current: HashSet::new(),
            dedup_keys_prev: HashSet::new(),
            tx,
        }
    }

    pub fn from_persisted(session_id: SessionId, mut events: Vec<SessionEvent>) -> Self {
        events.sort_by_key(|e| e.seq);
        if events.len() > MAX_EVENTS_PER_SESSION {
            let overflow = events.len() - MAX_EVENTS_PER_SESSION;
            events.drain(0..overflow);
        }
        let next_seq = events
            .last()
            .map(|e| e.seq.saturating_add(1))
            .unwrap_or(1)
            .max(1);
        let (tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        Self {
            session_id,
            next_seq,
            events,
            dedup_keys_current: HashSet::new(),
            dedup_keys_prev: HashSet::new(),
            tx,
        }
    }

    /// Appends an event with a strictly monotonic `seq`. If `dedup_key` was already recorded,
    /// the event is ignored and `None` is returned.
    pub fn push(&mut self, kind: SessionEventKind, dedup_key: Option<&str>) -> Option<SessionEvent> {
        self.push_with_timestamp(kind, Utc::now().timestamp_millis(), dedup_key)
    }

    /// Appends an event with an explicit timestamp (used when hydrating historical transcripts).
    pub fn push_with_timestamp(
        &mut self,
        kind: SessionEventKind,
        timestamp_ms: i64,
        dedup_key: Option<&str>,
    ) -> Option<SessionEvent> {
        if let Some(key) = dedup_key {
            if self.dedup_keys_current.contains(key) || self.dedup_keys_prev.contains(key) {
                return None;
            }
            if self.dedup_keys_current.len() >= MAX_EVENTS_PER_SESSION {
                self.dedup_keys_prev = std::mem::take(&mut self.dedup_keys_current);
            }
            self.dedup_keys_current.insert(key.to_owned());
        }
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let ev = SessionEvent {
            seq,
            session_id: self.session_id.clone(),
            timestamp_ms,
            kind,
        };
        self.events.push(ev.clone());
        if self.events.len() > MAX_EVENTS_PER_SESSION {
            let target_len = MAX_EVENTS_PER_SESSION.saturating_sub(EVENT_TRIM_BATCH);
            let drain_count = self.events.len().saturating_sub(target_len);
            if drain_count > 0 {
                self.events.drain(0..drain_count);
            }
        }
        let _ = self.tx.send(ev.clone());
        Some(ev)
    }

    /// Replays events strictly after `since_seq` (or all events if `None`), capped by `limit`.
    pub fn replay(&self, since_seq: Option<u64>, limit: Option<usize>) -> Vec<SessionEvent> {
        let floor = since_seq.unwrap_or(0);
        let iter = self.events.iter().filter(|e| e.seq > floor).cloned();
        match limit {
            Some(n) => iter.take(n).collect(),
            None => iter.collect(),
        }
    }

    /// Subscribes to live events while atomically snapshotting the backlog strictly after `since_seq`.
    pub fn subscribe(
        &self,
        since_seq: Option<u64>,
    ) -> (Vec<SessionEvent>, broadcast::Receiver<SessionEvent>) {
        let rx = self.tx.subscribe();
        let backlog = self.replay(since_seq, None);
        (backlog, rx)
    }

    pub fn last_seq(&self) -> u64 {
        self.next_seq.saturating_sub(1)
    }

    /// Synchronizes a chronological external transcript into this log: updates any previously
    /// loaded partial message in place while appending newly completed messages with monotonic
    /// `seq` numbers.
    pub(crate) fn sync_external_transcript(
        &mut self,
        items: Vec<(SessionEventKind, i64, String)>,
    ) {
        for (idx, (kind, timestamp_ms, dedup_key)) in items.into_iter().enumerate() {
            let already_seen = self.dedup_keys_current.contains(&dedup_key)
                || self.dedup_keys_prev.contains(&dedup_key);
            if already_seen {
                if self.events.len() < MAX_EVENTS_PER_SESSION
                    && let Some(existing) = self.events.get_mut(idx)
                    && existing.kind != kind
                {
                    existing.kind = kind;
                    existing.timestamp_ms = timestamp_ms;
                }
            } else {
                let _ = self.push_with_timestamp(kind, timestamp_ms, Some(&dedup_key));
            }
        }
    }
}

/// Estimates cumulative transcript token usage across `events` via `crate::usage::estimate_tokens`
/// without double-counting streaming `AssistantDelta` chunks against final `AssistantDone` payloads.
pub(crate) fn estimate_events_tokens(events: &[SessionEvent]) -> u64 {
    let mut total = 0u64;
    let mut pending_assistant_deltas = 0u64;

    for ev in events {
        match &ev.kind {
            SessionEventKind::UserMessage { text, chips } => {
                total = total.saturating_add(pending_assistant_deltas);
                pending_assistant_deltas = 0;
                total = total.saturating_add(estimate_tokens(text));
                for chip in chips {
                    total = total.saturating_add(estimate_tokens(&chip.label));
                    if !chip.payload.is_empty() {
                        total = total.saturating_add(estimate_tokens(&chip.payload));
                    }
                }
            }
            SessionEventKind::AssistantDelta { text, .. } => {
                pending_assistant_deltas =
                    pending_assistant_deltas.saturating_add(estimate_tokens(text));
            }
            SessionEventKind::AssistantDone { text, .. } => {
                let done_tokens = estimate_tokens(text);
                total = total.saturating_add(done_tokens.max(pending_assistant_deltas));
                pending_assistant_deltas = 0;
            }
            SessionEventKind::ToolCall { name, input, .. } => {
                let input_json = input.to_string();
                total = total
                    .saturating_add(estimate_tokens(name))
                    .saturating_add(estimate_tokens(&input_json));
            }
            SessionEventKind::ToolResult { output, .. } => {
                total = total.saturating_add(estimate_tokens(output));
            }
            _ => {}
        }
    }

    total.saturating_add(pending_assistant_deltas)
}

#[cfg(test)]
mod tests {
    use aexus_contract::SessionState;

    use super::*;

    #[test]
    fn event_log_orders_dedups_and_replays_from_since_seq() {
        let mut log = SessionEventLog::new(SessionId::new("s-log"));
        let e1 = log
            .push(
                SessionEventKind::StateChanged {
                    state: SessionState::Running,
                },
                Some("k1"),
            )
            .unwrap();
        assert_eq!(e1.seq, 1);

        assert!(
            log.push(
                SessionEventKind::StateChanged {
                    state: SessionState::Running,
                },
                Some("k1"),
            )
            .is_none()
        );

        let e2 = log
            .push(
                SessionEventKind::AssistantDelta {
                    text: "hi".to_owned(),
                    is_thinking: false,
                },
                None,
            )
            .unwrap();
        assert_eq!(e2.seq, 2);

        let replay = log.replay(Some(1), None);
        assert_eq!(replay.len(), 1);
        assert_eq!(replay[0].seq, 2);
    }

    #[test]
    fn session_event_log_caps_events_and_dedup_keys() {
        let mut log = SessionEventLog::new(SessionId::new("cap-test"));
        let total = MAX_EVENTS_PER_SESSION + 2_500;
        for i in 0..total {
            let key = format!("k-{i}");
            let ev = log.push_with_timestamp(
                SessionEventKind::AssistantDelta {
                    text: format!("chunk-{i}"),
                    is_thinking: false,
                },
                i as i64,
                Some(&key),
            );
            assert!(ev.is_some());
        }

        let recent_key = format!("k-{}", total - 1);
        assert!(
            log.push_with_timestamp(
                SessionEventKind::AssistantDelta {
                    text: "dup".to_owned(),
                    is_thinking: false,
                },
                total as i64,
                Some(&recent_key),
            )
            .is_none()
        );

        let replayed = log.replay(None, None);
        assert!(replayed.len() <= MAX_EVENTS_PER_SESSION);
        assert_eq!(log.last_seq(), total as u64);
        assert_eq!(replayed.last().map(|e| e.seq), Some(total as u64));
        assert!(replayed.windows(2).all(|w| w[0].seq < w[1].seq));
        assert!(
            log.dedup_keys_current.len() <= MAX_EVENTS_PER_SESSION
                && log.dedup_keys_prev.len() <= MAX_EVENTS_PER_SESSION
        );
    }
}
