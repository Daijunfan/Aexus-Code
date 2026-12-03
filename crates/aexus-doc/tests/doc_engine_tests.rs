use std::fs;
use std::time::{Duration, Instant};

use aexus_contract::{DocRevision, DocumentId, LineEnding, ResourceId};
use aexus_doc::{
    DEFAULT_UNDO_COALESCE_WINDOW_MS, DocChangeEvent, DocumentStore, TextBuffer, UTF8_BOM,
};

fn unique_temp_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "aexus-doc-test-{}-{}",
        label,
        DocumentId::generate().as_str()
    ));
    fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

#[test]
fn cjk_utf8_utf16_line_col_roundtrips_and_char_boundary_clamping() {
    // Mix ASCII, 3-byte CJK Chinese characters (1 UTF-16 CU each), and 4-byte emoji (2 UTF-16 CUs).
    let content = "hello 世界\n你好🚀Rust\n末行";
    let buf = TextBuffer::from_content(
        DocumentId::new("doc-cjk"),
        ResourceId::local("/tmp/cjk.txt"),
        content,
    );

    assert_eq!(buf.len_lines(), 3);
    assert_eq!(buf.line_text(0).as_deref(), Some("hello 世界"));
    assert_eq!(buf.line_text(1).as_deref(), Some("你好🚀Rust"));
    assert_eq!(buf.line_text(2).as_deref(), Some("末行"));

    // Verify every single valid char boundary in the entire document roundtrips cleanly.
    for (byte_idx, _) in content.char_indices() {
        assert_eq!(buf.clamp_char_boundary(byte_idx), byte_idx);

        let utf16 = buf.byte_to_utf16(byte_idx);
        assert_eq!(
            buf.utf16_to_byte(utf16),
            byte_idx,
            "UTF-16 roundtrip failed at byte {byte_idx}"
        );

        let (line, col) = buf.byte_to_line_col(byte_idx);
        assert_eq!(
            buf.line_col_to_byte(line, col),
            byte_idx,
            "line_col roundtrip failed at byte {byte_idx}"
        );

        let (line_u16, u16_col) = buf.byte_to_line_utf16(byte_idx);
        assert_eq!(line, line_u16);
        assert_eq!(
            buf.line_utf16_to_byte(line_u16, u16_col),
            byte_idx,
            "line_utf16 roundtrip failed at byte {byte_idx}"
        );
    }

    // End of buffer also roundtrips.
    let end = content.len();
    assert_eq!(buf.clamp_char_boundary(end + 100), end);
    assert_eq!(buf.utf16_to_byte(buf.byte_to_utf16(end)), end);

    // Mid-character byte offsets clamp down to the owning char's start byte.
    // "hello " = 6 bytes; '世' occupies bytes 6..9.
    assert_eq!(buf.clamp_char_boundary(6), 6);
    assert_eq!(buf.clamp_char_boundary(7), 6);
    assert_eq!(buf.clamp_char_boundary(8), 6);
    assert_eq!(buf.clamp_char_boundary(9), 9); // '界'

    // Line 1: "你好🚀Rust"
    // '你' = 3 bytes (1 char, 1 utf16), '好' = 3 bytes (1 char, 1 utf16), '🚀' = 4 bytes (1 char, 2 utf16)
    let line1_start = "hello 世界\n".len();
    let rocket_byte = line1_start + "你好".len();
    let rust_byte = rocket_byte + "🚀".len();

    assert_eq!(buf.byte_to_line_col(rust_byte), (1, 3));
    assert_eq!(buf.byte_to_line_utf16(rust_byte), (1, 4)); // 1 + 1 + 2 = 4 UTF-16 CUs!
    assert_eq!(buf.line_col_to_byte(1, 3), rust_byte);
    assert_eq!(buf.line_utf16_to_byte(1, 4), rust_byte);

    // Clamping mid-emoji byte offset lands at rocket_byte.
    assert_eq!(buf.clamp_char_boundary(rocket_byte + 2), rocket_byte);
}

#[test]
fn cjk_edits_and_grouped_undo_redo() {
    let mut buf = TextBuffer::from_content(
        DocumentId::new("doc-undo"),
        ResourceId::local("/tmp/notes.md"),
        "初始内容",
    );
    assert_eq!(buf.revision(), DocRevision::new(1));
    assert!(!buf.is_dirty());

    // Edit 1: insert Chinese prefix
    let r2 = buf.insert_at(0, "标题：");
    assert_eq!(r2, DocRevision::new(2));
    assert_eq!(buf.text(), "标题：初始内容");
    assert!(buf.is_dirty());

    // Edit 2: grouped multi-step edit
    buf.begin_undo_group();
    let end = buf.len_bytes();
    buf.insert_at(end, " — ");
    let end2 = buf.len_bytes();
    buf.insert_at(end2, "完成🚀");
    buf.end_undo_group();
    assert_eq!(buf.text(), "标题：初始内容 — 完成🚀");

    // First undo reverts the entire grouped transaction!
    let r_undo1 = buf.undo().expect("undo group");
    assert!(r_undo1 > r2);
    assert_eq!(buf.text(), "标题：初始内容");
    assert!(buf.is_dirty());

    // Second undo reverts Edit 1 back to initial saved revision -> dirty becomes false!
    let _ = buf.undo().expect("undo edit 1");
    assert_eq!(buf.text(), "初始内容");
    assert!(!buf.is_dirty());
    assert!(buf.undo().is_none());

    // Redo restores both steps in order
    let _ = buf.redo().expect("redo edit 1");
    assert_eq!(buf.text(), "标题：初始内容");
    assert!(buf.is_dirty());

    let _ = buf.redo().expect("redo group");
    assert_eq!(buf.text(), "标题：初始内容 — 完成🚀");
    assert!(buf.redo().is_none());

    // Delete mid-buffer CJK range (even if caller passes unaligned mid-char bytes)
    let del_start = "标题：".len() + 1; // intentionally mid-char inside '初'
    let del_end = "标题：初始".len();
    buf.delete_range(del_start..del_end);
    assert_eq!(buf.text(), "标题：内容 — 完成🚀");
}

#[test]
fn bom_and_crlf_line_ending_preservation_roundtrip() {
    let dir = unique_temp_dir("bom-crlf");
    let path = dir.join("win_file.rs");

    let mut original = Vec::new();
    original.extend_from_slice(UTF8_BOM);
    original.extend_from_slice(b"fn main() {\r\n    println!(\"hello\");\r\n}\r\n");
    fs::write(&path, &original).unwrap();

    let store = DocumentStore::new();
    let doc_id = store.open_local(&path).unwrap();

    {
        let buf_lock = store.get(&doc_id).unwrap();
        let buf = buf_lock.read().unwrap();
        assert!(buf.has_bom());
        assert_eq!(buf.line_ending(), LineEnding::CrLf);
        // Normalized internal text has no BOM and LF-only
        assert_eq!(buf.text(), "fn main() {\n    println!(\"hello\");\n}\n");
        assert_eq!(buf.to_disk_bytes(), original);
    }

    // Edit "hello" -> "世界" and save
    let hello_start = "fn main() {\n    println!(\"".len();
    store
        .edit(&doc_id, hello_start..(hello_start + 5), "世界")
        .unwrap();
    let outcome = store.save_local(&doc_id, false);
    assert!(outcome.ok, "save failed: {:?}", outcome.error);

    let saved_bytes = fs::read(&path).unwrap();
    let mut expected = Vec::new();
    expected.extend_from_slice(UTF8_BOM);
    expected.extend_from_slice("fn main() {\r\n    println!(\"世界\");\r\n}\r\n".as_bytes());
    assert_eq!(saved_bytes, expected);

    let _ = fs::remove_dir_all(&dir);
}
#[test]
fn large_100k_line_file_open_and_mid_file_edit_performance() {
    let dir = unique_temp_dir("perf-100k");
    let path = dir.join("large_100k.txt");

    // Generate 100,000 lines (~4.2 MB)
    let mut content = String::with_capacity(4_500_000);
    for i in 0..100_000 {
        content.push_str("line_");
        content.push_str(&i.to_string());
        content.push_str(": const value = 1234567890; // sample text\n");
    }
    fs::write(&path, &content).unwrap();

    let store = DocumentStore::new();

    let t_open = Instant::now();
    let doc_id = store.open_local(&path).unwrap();
    let open_elapsed = t_open.elapsed();

    let mid_byte = {
        let buf_lock = store.get(&doc_id).unwrap();
        let buf = buf_lock.read().unwrap();
        assert_eq!(buf.len_lines(), 100_001);
        buf.line_col_to_byte(50_000, 0)
    };

    let t_edit = Instant::now();
    let rev = store
        .edit(&doc_id, mid_byte..mid_byte, "// EDITED AT 50000\n")
        .unwrap();
    let edit_elapsed = t_edit.elapsed();

    assert_eq!(rev, DocRevision::new(2));
    assert!(
        open_elapsed < Duration::from_millis(150),
        "100k-line open took {:?} (must be < 150ms)",
        open_elapsed
    );
    assert!(
        edit_elapsed < Duration::from_millis(5),
        "100k-line mid-file edit took {:?} (must be < 5ms)",
        edit_elapsed
    );

    let _ = fs::remove_dir_all(&dir);
}
#[test]
fn external_disk_modification_conflict_protection_and_save_all() {
    let dir = unique_temp_dir("conflict");
    let path_a = dir.join("a.rs");
    let path_b = dir.join("b.rs");

    fs::write(&path_a, "let a = 1;\n").unwrap();
    fs::write(&path_b, "let b = 1;\n").unwrap();

    let store = DocumentStore::new();
    let id_a = store.open_local(&path_a).unwrap();
    let id_b = store.open_local(&path_b).unwrap();

    // Edit both in memory
    store.edit(&id_a, 8..9, "2").unwrap();
    store.edit(&id_b, 8..9, "2").unwrap();

    // Simulate external process modifying file A on disk
    fs::write(&path_a, "let a = 999; // external edit\n").unwrap();

    // save_all() saves B cleanly and refuses to overwrite A!
    let outcomes = store.save_all();
    assert_eq!(outcomes.len(), 2);

    let out_a = outcomes
        .iter()
        .find(|o| o.resource.path == path_a.to_string_lossy())
        .unwrap();
    let out_b = outcomes
        .iter()
        .find(|o| o.resource.path == path_b.to_string_lossy())
        .unwrap();

    assert!(!out_a.ok, "file A must fail with external conflict");
    assert!(
        out_a
            .error
            .as_deref()
            .unwrap_or("")
            .contains("external modification conflict")
    );
    assert!(out_b.ok, "file B should still save cleanly");

    // Verify external content of A was NOT overwritten, while B WAS saved
    assert_eq!(
        fs::read_to_string(&path_a).unwrap(),
        "let a = 999; // external edit\n"
    );
    assert_eq!(fs::read_to_string(&path_b).unwrap(), "let b = 2;\n");

    // Force-saving A succeeds and clears dirty flag
    let forced = store.save_local(&id_a, true);
    assert!(forced.ok, "forced save should succeed: {:?}", forced.error);
    assert_eq!(fs::read_to_string(&path_a).unwrap(), "let a = 2;\n");
    assert!(!store.get(&id_a).unwrap().read().unwrap().is_dirty());

    let _ = fs::remove_dir_all(&dir);
}
#[test]
fn document_store_single_source_of_truth_and_broadcast_events() {
    let store = DocumentStore::new();
    let mut rx = store.subscribe_changes();

    let res = ResourceId::remote("dev-box", "/srv/app/main.rs");
    let id1 = store.open_with_content(res.clone(), "fn main() {}\n");
    // Opening the same ResourceId returns the exact same DocumentId (single source of truth)
    let id2 = store.open_with_content(res.clone(), "ignored duplicate");
    assert_eq!(id1, id2);
    assert_eq!(store.find_by_resource(&res), Some(id1.clone()));

    let tabs = store.list_tabs();
    assert_eq!(tabs.len(), 1);
    assert_eq!(tabs[0].title, "main.rs");
    assert_eq!(tabs[0].language_id.as_deref(), Some("rust"));
    assert!(tabs[0].active);
    assert!(!tabs[0].dirty);

    // Edit -> Undo -> Redo -> Close
    store.edit(&id1, 10..10, "/* ok */").unwrap();
    assert!(store.list_tabs()[0].dirty);

    let _ = store.undo(&id1).unwrap();
    assert!(!store.list_tabs()[0].dirty);

    let _ = store.redo(&id1).unwrap();
    assert!(store.list_tabs()[0].dirty);

    assert!(store.close(&id1));
    assert!(store.get(&id1).is_none());
    assert!(store.list_tabs().is_empty());

    // Drain broadcast events and verify lifecycle events were emitted
    let mut saw_opened = false;
    let mut saw_edited = false;
    let mut saw_undone = false;
    let mut saw_redone = false;
    let mut saw_closed = false;
    while let Ok(ev) = rx.try_recv() {
        match ev {
            DocChangeEvent::Opened { doc_id, .. } if doc_id == id1 => saw_opened = true,
            DocChangeEvent::Edited { doc_id, .. } if doc_id == id1 => saw_edited = true,
            DocChangeEvent::Undone { doc_id, .. } if doc_id == id1 => saw_undone = true,
            DocChangeEvent::Redone { doc_id, .. } if doc_id == id1 => saw_redone = true,
            DocChangeEvent::Closed { doc_id, .. } if doc_id == id1 => saw_closed = true,
            _ => {}
        }
    }
    assert!(saw_opened && saw_edited && saw_undone && saw_redone && saw_closed);
}

#[test]
fn vscode_word_boundary_and_deletion_undo_coalescing() {
    let mut buf = TextBuffer::from_content(
        DocumentId::new("doc-coalesce"),
        ResourceId::local("/tmp/editor.rs"),
        "",
    );

    let mut ts = 1_000u64;
    // Type "let count = 42" one character at a time within the 750ms coalescing window
    for ch in "let count = 42".chars() {
        let pos = buf.len_bytes();
        let mut s = [0u8; 4];
        let piece = ch.encode_utf8(&mut s);
        buf.replace_range_coalesced_at(
            pos..pos,
            piece,
            DEFAULT_UNDO_COALESCE_WINDOW_MS,
            ts,
        );
        ts += 40;
    }
    assert_eq!(buf.text(), "let count = 42");
    // Word-boundary stops: "let ", "count ", "= ", "42" -> exactly 4 undo groups instead of 14!
    assert_eq!(buf.undo_len(), 4);

    // Undo "42" in one Cmd+Z
    buf.undo().unwrap();
    assert_eq!(buf.text(), "let count = ");
    // Undo "= " in one Cmd+Z
    buf.undo().unwrap();
    assert_eq!(buf.text(), "let count ");
    // Redo both back
    buf.redo().unwrap();
    buf.redo().unwrap();
    assert_eq!(buf.text(), "let count = 42");

    // Consecutive Backspace on "42" merges into a single deletion undo group!
    let len1 = buf.len_bytes();
    buf.replace_range_coalesced_at(
        (len1 - 1)..len1,
        "",
        DEFAULT_UNDO_COALESCE_WINDOW_MS,
        ts,
    );
    ts += 35;
    let len2 = buf.len_bytes();
    buf.replace_range_coalesced_at(
        (len2 - 1)..len2,
        "",
        DEFAULT_UNDO_COALESCE_WINDOW_MS,
        ts,
    );
    assert_eq!(buf.text(), "let count = ");

    // Single undo restores both deleted digits "42"!
    buf.undo().unwrap();
    assert_eq!(buf.text(), "let count = 42");

    // Save seals coalescing so typing right after Cmd+S starts a fresh undo stop
    buf.mark_saved(Some(ts), 12345);
    assert!(!buf.is_dirty());
    let pos = buf.len_bytes();
    buf.replace_range_coalesced_at(
        pos..pos,
        ";",
        DEFAULT_UNDO_COALESCE_WINDOW_MS,
        ts + 10,
    );
    assert_eq!(buf.text(), "let count = 42;");
    assert!(buf.is_dirty());
    buf.undo().unwrap();
    assert_eq!(buf.text(), "let count = 42");
    assert!(!buf.is_dirty());
}

#[test]
fn dirty_flag_recovers_on_manual_revert_without_undo() {
    let mut buf = TextBuffer::from_content(
        DocumentId::new("doc-dirty-recover"),
        ResourceId::local("/tmp/recover.rs"),
        "const X: i32 = 1;\n",
    );
    assert!(!buf.is_dirty());

    // Type '0' after '1' -> "const X: i32 = 10;\n" (dirty)
    buf.replace_range(16..16, "0");
    assert_eq!(buf.text(), "const X: i32 = 10;\n");
    assert!(buf.is_dirty());

    // Manually delete '0' via Backspace (NOT undo!) -> content matches saved snapshot again!
    buf.replace_range(16..17, "");
    assert_eq!(buf.text(), "const X: i32 = 1;\n");
    assert!(
        !buf.is_dirty(),
        "buffer manually edited back to saved content must clear dirty flag"
    );

    // Changing line ending marks dirty; reverting line ending clears dirty!
    buf.set_line_ending(LineEnding::CrLf);
    assert!(buf.is_dirty());
    buf.set_line_ending(LineEnding::Lf);
    assert!(!buf.is_dirty());
}

#[test]
fn vscode_preview_tab_in_place_replacement_and_promotion() {
    let dir = unique_temp_dir("preview-tabs");
    let p_main = dir.join("main.rs");
    let p_prev_a = dir.join("preview_a.rs");
    let p_lib = dir.join("lib.rs");
    let p_prev_b = dir.join("preview_b.rs");
    let p_prev_c = dir.join("preview_c.rs");

    for p in [&p_main, &p_prev_a, &p_lib, &p_prev_b, &p_prev_c] {
        fs::write(p, "pub fn item() {}\n").unwrap();
    }

    let store = DocumentStore::new();
    let id_main = store.open_local(&p_main).unwrap();
    let id_prev_a = store.open_local_preview(&p_prev_a).unwrap();
    let id_lib = store.open_local(&p_lib).unwrap();

    assert!(!store.is_preview(&id_main));
    assert!(store.is_preview(&id_prev_a));
    assert!(!store.is_preview(&id_lib));
    assert_eq!(store.preview_document(), Some(id_prev_a.clone()));

    let titles_before: Vec<String> = store.list_tabs().into_iter().map(|t| t.title).collect();
    assert_eq!(titles_before, vec!["main.rs", "preview_a.rs", "lib.rs"]);

    // Opening preview_b replaces preview_a IN-PLACE at index 1!
    let id_prev_b = store.open_local_preview(&p_prev_b).unwrap();
    assert!(store.get(&id_prev_a).is_none());
    assert!(store.is_preview(&id_prev_b));
    let tabs_mid = store.list_tabs();
    let titles_mid: Vec<&str> = tabs_mid.iter().map(|t| t.title.as_str()).collect();
    assert_eq!(titles_mid, vec!["main.rs", "preview_b.rs", "lib.rs"]);
    assert!(!tabs_mid[1].pinned);

    // Editing preview_b promotes it permanently — even after saving (`dirty == false`), it stays pinned!
    store.edit(&id_prev_b, 0..0, "// header\n").unwrap();
    assert!(!store.is_preview(&id_prev_b));
    assert_eq!(store.preview_document(), None);
    let save_out = store.save_local(&id_prev_b, false);
    assert!(save_out.ok);
    let tab_b = store
        .list_tabs()
        .into_iter()
        .find(|t| t.document_id == id_prev_b)
        .unwrap();
    assert!(tab_b.pinned, "saved edited preview tab must remain permanently kept open");
    assert!(!tab_b.dirty);

    // Opening preview_c now appends at end since preview_b was promoted, and open_local promotes preview_c
    let id_prev_c = store.open_local_preview(&p_prev_c).unwrap();
    assert!(store.is_preview(&id_prev_c));
    let id_prev_c_again = store.open_local(&p_prev_c).unwrap();
    assert_eq!(id_prev_c, id_prev_c_again);
    assert!(!store.is_preview(&id_prev_c));

    // Tab navigation & batch close helpers
    assert_eq!(store.activate_tab_at(0), Some(id_main.clone()));
    assert_eq!(store.activate_next_tab(), Some(id_prev_b.clone()));
    assert_eq!(store.activate_prev_tab(), Some(id_main.clone()));

    let closed_right = store.close_to_right(&id_prev_b, true);
    assert_eq!(closed_right.len(), 2);
    assert_eq!(store.list_tabs().len(), 2);

    let closed_others = store.close_others(&id_main, true);
    assert_eq!(closed_others, vec![id_prev_b]);
    assert_eq!(store.list_tabs().len(), 1);

    let _ = fs::remove_dir_all(&dir);
}
#[test]
fn clean_buffer_auto_reloads_external_ai_disk_edits_while_dirty_stays_protected() {
    let dir = unique_temp_dir("external-reload");
    let clean_path = dir.join("clean_agent_target.rs");
    let dirty_path = dir.join("dirty_user_target.rs");

    fs::write(&clean_path, "pub fn version() -> u32 { 1 }\n").unwrap();
    fs::write(&dirty_path, "pub fn draft() -> u32 { 1 }\n").unwrap();

    let store = DocumentStore::new();
    let clean_id = store.open_local(&clean_path).unwrap();
    let dirty_id = store.open_local(&dirty_path).unwrap();

    // User makes unsaved edit in `dirty_id`, leaves `clean_id` clean
    store.edit(&dirty_id, 24..25, "2").unwrap();
    assert!(store.get(&dirty_id).unwrap().read().unwrap().is_dirty());
    assert!(!store.get(&clean_id).unwrap().read().unwrap().is_dirty());

    // Simulate AI session modifying both files on disk
    fs::write(&clean_path, "pub fn version() -> u32 { 99 }\n").unwrap();
    fs::write(&dirty_path, "pub fn draft() -> u32 { 99 }\n").unwrap();

    // `sync_external_changes` refreshes `clean_id` and NEVER clobbers `dirty_id`!
    let refreshed = store.sync_external_changes();
    assert_eq!(refreshed, vec![clean_id.clone()]);
    assert_eq!(
        store.get(&clean_id).unwrap().read().unwrap().text(),
        "pub fn version() -> u32 { 99 }\n"
    );
    assert!(!store.get(&clean_id).unwrap().read().unwrap().is_dirty());
    assert_eq!(
        store.get(&dirty_id).unwrap().read().unwrap().text(),
        "pub fn draft() -> u32 { 2 }\n"
    );
    assert!(store.get(&dirty_id).unwrap().read().unwrap().is_dirty());

    // Explicit revert-to-saved (`reload_local(..., true)`) discards dirty state cleanly
    assert!(store.reload_local(&dirty_id, true).unwrap());
    assert_eq!(
        store.get(&dirty_id).unwrap().read().unwrap().text(),
        "pub fn draft() -> u32 { 99 }\n"
    );
    assert!(!store.get(&dirty_id).unwrap().read().unwrap().is_dirty());

    let _ = fs::remove_dir_all(&dir);
}
#[test]
fn canonical_symlink_dedup_shares_single_document_id() {
    let dir = unique_temp_dir("canon-dedup");
    let sub = dir.join("sub");
    fs::create_dir_all(&sub).unwrap();
    let direct = dir.join("target.rs");
    fs::write(&direct, "fn ok() {}\n").unwrap();

    let store = DocumentStore::new();
    let id1 = store.open_local(&direct).unwrap();
    let via_dotdot = sub.join("..").join("target.rs");
    let id2 = store.open_local(&via_dotdot).unwrap();
    assert_eq!(id1, id2, "equivalent canonical local paths must share one DocumentId");
    assert_eq!(store.list_tabs().len(), 1);

    let _ = fs::remove_dir_all(&dir);
}
