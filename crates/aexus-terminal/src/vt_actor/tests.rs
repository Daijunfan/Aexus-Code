use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use super::*;

#[test]
fn vt_actor_scrollback_display_offset_and_scroll_to_bottom() {
    let vt = VtActorHandle::spawn(VtActorConfig {
        cols: 80,
        rows: 24,
        scrollback_lines: 1000,
        channel_capacity: 64,
    });

    let mut payload = String::new();
    for i in 1..=300 {
        if i > 1 {
            payload.push_str("\r\n");
        }
        payload.push_str(&format!("line-{i:03}"));
    }
    assert!(vt.feed_bytes(payload.into_bytes()));

    let snap_bottom = vt.flush_snapshot();
    assert!(
        snap_bottom.history_size > 0,
        "expected scrollback history_size > 0 after 300 lines, got {}",
        snap_bottom.history_size
    );
    assert_eq!(snap_bottom.scrollback_len, snap_bottom.history_size);
    assert_eq!(snap_bottom.display_offset, 0);
    assert!(snap_bottom.cursor_visible);
    let bottom_text = snap_bottom.visible_text();
    assert!(bottom_text.contains("line-300"));
    assert!(!bottom_text.contains("line-260"));

    // Scroll up 20 lines into scrollback history.
    vt.scroll_display(20);
    let snap_scrolled = vt.flush_snapshot();
    assert!(snap_scrolled.generation > snap_bottom.generation);
    assert_eq!(snap_scrolled.display_offset, 20);
    assert_eq!(snap_scrolled.history_size, snap_bottom.history_size);
    assert!(!snap_scrolled.cursor_visible);
    let scrolled_text = snap_scrolled.visible_text();
    assert!(scrolled_text.contains("line-260"));
    assert!(!scrolled_text.contains("line-300"));

    // Background output while scrolled up MUST NOT yank user back to bottom!
    assert!(vt.feed_bytes(b"\r\nline-301\r\nline-302".to_vec()));
    let snap_after_bg = vt.flush_snapshot();
    assert!(
        snap_after_bg.display_offset > 0,
        "background output must preserve scrollback reading position"
    );
    assert!(snap_after_bg.visible_text().contains("line-260"));

    // Scroll back to live bottom.
    vt.scroll_to_bottom();
    let snap_reset = vt.flush_snapshot();
    assert_eq!(snap_reset.display_offset, 0);
    assert!(snap_reset.cursor_visible);
    assert!(snap_reset.visible_text().contains("line-302"));
}

#[test]
fn vt_actor_clear_wipes_history_and_preserves_prompt_line() {
    let vt = VtActorHandle::spawn(VtActorConfig {
        cols: 60,
        rows: 8,
        scrollback_lines: 200,
        channel_capacity: 32,
    });

    for i in 1..=30 {
        vt.feed_bytes(format!("output-{i}\r\n").into_bytes());
    }
    vt.feed_bytes(b"djf@mac % git status".to_vec());
    let before = vt.flush_snapshot();
    assert!(before.history_size > 0);

    vt.clear();
    let after = vt.flush_snapshot();
    assert_eq!(after.history_size, 0);
    assert_eq!(after.display_offset, 0);
    assert_eq!(after.cursor_row, 0);
    assert_eq!(after.rows_data[0].text, "djf@mac % git status");
    assert!(!after.visible_text().contains("output-29"));
}

#[test]
fn vt_actor_8ms_frame_budget_throttles_burst_notifications() {
    let notify_count = Arc::new(AtomicUsize::new(0));
    let counter_clone = Arc::clone(&notify_count);
    let vt = VtActorHandle::spawn_with_notifier(
        VtActorConfig {
            cols: 80,
            rows: 24,
            scrollback_lines: 500,
            channel_capacity: 256,
        },
        Some(Arc::new(move || {
            counter_clone.fetch_add(1, Ordering::Relaxed);
        })),
    );

    // Send 200 small chunks back-to-back within a few milliseconds.
    for i in 0..200 {
        vt.feed_bytes(format!("burst-{i:03}\r\n").into_bytes());
    }
    let snap = vt.flush_snapshot();
    assert!(snap.visible_text().contains("burst-199"));
    let wakes = notify_count.load(Ordering::Relaxed);
    assert!(
        (1..40).contains(&wakes),
        "expected 8ms frame budget to coalesce 200 bursts into <40 wakeups, got {wakes}"
    );
}

#[test]
fn vt_actor_tracks_bracketed_paste_and_cursor_shape() {
    let vt = VtActorHandle::spawn(VtActorConfig::default());
    vt.feed_bytes(b"\x1b[?2004h\x1b[?1h\x1b[?1049h\x1b[6 q".to_vec());
    let snap = vt.flush_snapshot();
    assert!(snap.bracketed_paste);
    assert!(snap.app_cursor);
    assert!(snap.alt_screen);
    assert_eq!(snap.cursor_shape, TerminalCursorShape::Beam);

    vt.feed_bytes(b"\x1b[?2004l\x1b[?1l\x1b[?1049l\x1b[2 q".to_vec());
    let snap2 = vt.flush_snapshot();
    assert!(!snap2.bracketed_paste);
    assert!(!snap2.app_cursor);
    assert!(!snap2.alt_screen);
    assert_eq!(snap2.cursor_shape, TerminalCursorShape::Block);
}

#[test]
fn snapshot_extract_text_range_single_and_multi_line() {
    let vt = VtActorHandle::spawn(VtActorConfig {
        cols: 40,
        rows: 6,
        scrollback_lines: 100,
        channel_capacity: 16,
    });

    vt.feed_bytes(b"Hello world\r\nSecond line here\r\nThird line".to_vec());
    let snap = vt.flush_snapshot();

    assert_eq!(snap.extract_text_range(0, 0, 0, 4), "Hello");
    assert_eq!(snap.extract_text_range(0, 6, 0, 10), "world");
    assert_eq!(snap.extract_text_range(0, 0, 0, 0), "H");
    assert_eq!(
        snap.extract_text_range(0, 6, 2, 4),
        "world\nSecond line here\nThird"
    );
    assert_eq!(
        snap.extract_text_range(2, 4, 0, 6),
        "world\nSecond line here\nThird"
    );
    assert_eq!(snap.extract_text_range(0, 0, 0, 999), "Hello world");
    assert_eq!(snap.extract_text_range(99, 0, 100, 5), "");
}

#[test]
fn vt_actor_scroll_to_top_dim_colors_and_grid_range_extract() {
    let vt = VtActorHandle::spawn(VtActorConfig {
        cols: 40,
        rows: 6,
        scrollback_lines: 200,
        channel_capacity: 32,
    });

    for i in 1..=20 {
        vt.feed_bytes(format!("hist-{i:02}\r\n").into_bytes());
    }
    // SGR 2;31m (dim red)
    vt.feed_bytes(b"\x1b[2;31mDIM_RED\x1b[0m".to_vec());
    let snap = vt.flush_snapshot();
    assert!(snap.history_size > 0);
    let cur_row = &snap.rows_data[snap.cursor_row];
    assert!(cur_row.cells[0].dim());
    assert_eq!(std::mem::size_of::<TerminalCellSnapshot>(), 16);
    assert_eq!(cur_row.cells[0].fg, TerminalColor::Indexed(1));

    // Extract from scrollback even while viewport is at bottom
    let oldest_line = -(snap.history_size as i32);
    let extracted = vt.extract_grid_text_range(oldest_line, 0, oldest_line + 1, 10);
    assert_eq!(extracted, "hist-01\nhist-02");

    // Scroll to top (Shift+Home) and verify display_offset == history_size
    vt.scroll_to_top();
    let top_snap = vt.flush_snapshot();
    assert_eq!(top_snap.display_offset, top_snap.history_size);
    assert!(top_snap.visible_text().contains("hist-01"));
}

#[test]
fn vt_actor_publishes_back_to_back_interactive_writes_without_8ms_stall() {
    let (notify_tx, notify_rx) = mpsc::channel::<Instant>();
    let vt = VtActorHandle::spawn_with_notifier(
        VtActorConfig {
            cols: 80,
            rows: 24,
            scrollback_lines: 200,
            channel_capacity: 64,
        },
        Some(Arc::new(move || {
            let _ = notify_tx.send(Instant::now());
        })),
    );

    let t0 = Instant::now();
    vt.feed_bytes(b"echo hello".to_vec());
    let pub1 = notify_rx
        .recv_timeout(Duration::from_millis(50))
        .expect("first interactive write should publish immediately");
    let latency1 = pub1.saturating_duration_since(t0);
    assert!(
        latency1 < Duration::from_millis(4),
        "first 10-byte interactive write stalled: {latency1:?}"
    );

    std::thread::sleep(Duration::from_micros(500));

    let t1 = Instant::now();
    vt.feed_bytes(b" world!!!!".to_vec());
    let pub2 = notify_rx
        .recv_timeout(Duration::from_millis(50))
        .expect("second interactive write should publish immediately");
    let latency2 = pub2.saturating_duration_since(t1);
    assert!(
        latency2 < Duration::from_millis(4),
        "second 10-byte interactive write hit Pass 2 stall: {latency2:?}"
    );
    assert!(
        vt.snapshot().visible_text().contains("echo hello world!!!!"),
        "both interactive writes should be reflected in snapshot"
    );
}

#[test]
fn vt_actor_tracks_mouse_reporting_and_sgr_modes() {
    let vt = VtActorHandle::spawn(VtActorConfig::default());
    let init = vt.flush_snapshot();
    assert!(!init.mouse_tracking_active());
    assert!(!init.mouse_report_click);
    assert!(!init.mouse_drag);
    assert!(!init.mouse_motion);
    assert!(!init.sgr_mouse);

    // Enable click tracking (?1000h) + SGR-1006 (?1006h)
    vt.feed_bytes(b"\x1b[?1000h\x1b[?1006h".to_vec());
    let s1 = vt.flush_snapshot();
    assert!(s1.mouse_tracking_active());
    assert!(s1.mouse_report_click);
    assert!(!s1.mouse_drag);
    assert!(!s1.mouse_motion);
    assert!(s1.sgr_mouse);

    // Upgrade to button-event drag (?1002h) and all-motion (?1003h)
    vt.feed_bytes(b"\x1b[?1002h".to_vec());
    let s2 = vt.flush_snapshot();
    assert!(s2.mouse_tracking_active());
    assert!(s2.mouse_drag);

    vt.feed_bytes(b"\x1b[?1003h".to_vec());
    let s3 = vt.flush_snapshot();
    assert!(s3.mouse_tracking_active());
    assert!(s3.mouse_motion);

    // Disable all mouse tracking modes
    vt.feed_bytes(b"\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1006l".to_vec());
    let s4 = vt.flush_snapshot();
    assert!(!s4.mouse_tracking_active());
    assert!(!s4.sgr_mouse);
}

#[test]
fn vt_actor_tracks_focus_in_out_kitty_keyboard_bell_and_last_non_empty_line() {
    let vt = VtActorHandle::spawn(VtActorConfig {
        cols: 60,
        rows: 5,
        scrollback_lines: 100,
        channel_capacity: 32,
    });

    let init = vt.flush_snapshot();
    assert!(!init.focus_in_out);
    assert!(!init.kitty_keyboard);
    assert_eq!(init.last_non_empty_line(), None);
    assert_eq!(vt.last_non_empty_line(), None);
    assert_eq!(vt.last_bell_at_ms(), None);

    // Enable Focus In/Out (?1004h) and Kitty keyboard protocol (CSI > 1 u),
    // plus an OSC title terminated with BEL (\x07) — OSC terminator must NOT ring bell!
    vt.feed_bytes(b"\x1b[?1004h\x1b[>1u\x1b]0;Agent Title\x07  Running cargo test...  \r\n   \r\n".to_vec());
    let s1 = vt.flush_snapshot();
    assert!(s1.focus_in_out);
    assert!(s1.kitty_keyboard);
    assert_eq!(s1.title.as_deref(), Some("Agent Title"));
    assert_eq!(s1.last_non_empty_line().as_deref(), Some("Running cargo test..."));
    assert_eq!(vt.last_non_empty_line().as_deref(), Some("Running cargo test..."));
    assert_eq!(vt.last_bell_at_ms(), None, "OSC terminator BEL must not fire terminal bell");

    // Push content into scrollback leaving visible screen blank: VtActorHandle fallback finds scrollback line.
    vt.feed_bytes(b"\r\n\r\n\r\n\r\n\r\n\r\n".to_vec());
    let s_blank = vt.flush_snapshot();
    assert_eq!(s_blank.last_non_empty_line(), None);
    assert_eq!(
        vt.last_non_empty_line().as_deref(),
        Some("Running cargo test...")
    );

    // Emit a genuine terminal BEL and disable focus/kitty modes.
    vt.feed_bytes(b"\x07\x1b[?1004l\x1b[<u".to_vec());
    let s2 = vt.flush_snapshot();
    assert!(!s2.focus_in_out);
    assert!(!s2.kitty_keyboard);
    assert!(vt.last_bell_at_ms().is_some(), "standalone BEL must update last_bell_at_ms");
}

#[test]
fn vt_actor_search_text_finds_case_insensitive_matches_across_scrollback_and_screen() {
    let vt = VtActorHandle::spawn(VtActorConfig {
        cols: 40,
        rows: 4,
        scrollback_lines: 100,
        channel_capacity: 32,
    });
    vt.feed_bytes(
        b"Alpha error one\r\nsecond line\r\nthird line\r\nfourth line\r\nERROR two and Error three"
            .to_vec(),
    );
    let snap = vt.flush_snapshot();
    assert!(snap.history_size >= 1);

    let matches = vt.search_text("error");
    assert_eq!(matches.len(), 3);
    // First match is in scrollback (grid_line < 0)
    assert!(matches[0].grid_line < 0);
    assert_eq!(matches[0].start_col, 6);
    assert_eq!(matches[0].end_col_inclusive, 10);
    // Second & third matches are on visible screen
    assert!(matches[1].grid_line >= 0);
    assert_eq!(matches[1].start_col, 0);
    assert_eq!(matches[1].end_col_inclusive, 4);
    assert_eq!(matches[2].grid_line, matches[1].grid_line);
    assert_eq!(matches[2].start_col, 14);
    assert_eq!(matches[2].end_col_inclusive, 18);

    assert!(vt.search_text("").is_empty());
    assert!(vt.search_text("nonexistent_needle").is_empty());
}

#[test]
fn vt_actor_preserves_nfd_combining_marks_and_wide_char_snapshot_search_columns() {
    let vt = VtActorHandle::spawn(VtActorConfig {
        cols: 40,
        rows: 6,
        scrollback_lines: 100,
        channel_capacity: 16,
    });

    // Decomposed NFD filename (`e` + U+0301) and CJK wide characters (`中文` = 4 columns)
    vt.feed_bytes("ls cafe\u{0301}.rs\r\n前缀中文匹配后缀".as_bytes().to_vec());
    let snap = vt.flush_snapshot();

    assert_eq!(snap.rows_data[0].text, "ls cafe\u{0301}.rs");
    assert_eq!(vt.read_recent_lines(2)[0], "ls cafe\u{0301}.rs");
    assert_eq!(vt.extract_grid_text_range(0, 3, 0, 9), "cafe\u{0301}.rs");

    // NFD combining query matches exact column span (`cafe\u{0301}` spans cols 3..=6)
    let nfd_outcome = vt.search_text_detailed("cafe\u{0301}");
    assert!(!nfd_outcome.timed_out);
    assert_eq!(nfd_outcome.snapshot_generation, snap.generation);
    assert_eq!(nfd_outcome.matches.len(), 1);
    assert_eq!(nfd_outcome.matches[0].grid_line, 0);
    assert_eq!(nfd_outcome.matches[0].start_col, 3);
    assert_eq!(nfd_outcome.matches[0].end_col_inclusive, 6);
    assert_eq!(snap.search_visible_text("cafe\u{0301}"), nfd_outcome.matches);

    // Wide CJK match (`前缀` = cols 0..=3, `中文` = cols 4..=7): actor and snapshot agree 100%
    let actor_wide = vt.search_text_detailed("中文");
    let snap_wide = snap.search_text("中文");
    assert!(!actor_wide.timed_out);
    assert_eq!(actor_wide.matches, snap_wide);
    assert_eq!(actor_wide.matches.len(), 1);
    assert_eq!(actor_wide.matches[0].grid_line, 1);
    assert_eq!(actor_wide.matches[0].start_col, 4);
    assert_eq!(actor_wide.matches[0].end_col_inclusive, 7);

    // Zero-match query reports timed_out = false
    let miss = vt.search_text_detailed("definitely_absent_token");
    assert!(!miss.timed_out);
    assert!(miss.matches.is_empty());
}
