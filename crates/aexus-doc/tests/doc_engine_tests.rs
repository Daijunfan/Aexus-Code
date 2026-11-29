use std::fs;
use std::time::{Duration, Instant};

use aexus_contract::{DocRevision, DocumentId, LineEnding, ResourceId};
use aexus_doc::{
    DocChangeEvent, DocumentStore, HighlightScope, SyntaxHighlighter, SyntaxLanguage, TextBuffer,
    UTF8_BOM, highlight_sync,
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
fn tree_sitter_highlighting_for_all_languages_and_viewport_query() {
    // Rust
    let rust_src = r#"// greeting
pub fn greet(name: &str) -> usize {
    let count = 42;
    println!("hi {}", name);
    count
}
"#;
    let rust_spans = highlight_sync(SyntaxLanguage::Rust, rust_src);
    assert!(rust_spans.iter().any(|s| s.scope == HighlightScope::Comment));
    assert!(rust_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(rust_spans.iter().any(|s| s.scope == HighlightScope::Function));
    assert!(rust_spans.iter().any(|s| s.scope == HighlightScope::String));
    assert!(rust_spans.iter().any(|s| s.scope == HighlightScope::Number));
    assert!(rust_spans.iter().any(|s| s.scope == HighlightScope::Type));

    // TypeScript & TSX
    let ts_src = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    let ts_spans = highlight_sync(SyntaxLanguage::TypeScript, ts_src);
    assert!(ts_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(ts_spans.iter().any(|s| s.scope == HighlightScope::Type));
    assert!(ts_spans.iter().any(|s| s.scope == HighlightScope::Function));

    let tsx_spans = highlight_sync(SyntaxLanguage::Tsx, "const el = <div className=\"a\">{1}</div>;");
    assert!(tsx_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(tsx_spans.iter().any(|s| s.scope == HighlightScope::String));

    // JavaScript
    let js_spans = highlight_sync(SyntaxLanguage::JavaScript, "const x = 10; // ok\n");
    assert!(js_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(js_spans.iter().any(|s| s.scope == HighlightScope::Number));
    assert!(js_spans.iter().any(|s| s.scope == HighlightScope::Comment));

    // JSON
    let json_src = "{\n  \"name\": \"aexus\",\n  \"version\": 2,\n  \"enabled\": true\n}\n";
    let json_spans = highlight_sync(SyntaxLanguage::Json, json_src);
    assert!(json_spans.iter().any(|s| s.scope == HighlightScope::Property));
    assert!(json_spans.iter().any(|s| s.scope == HighlightScope::String));
    assert!(json_spans.iter().any(|s| s.scope == HighlightScope::Number));
    assert!(json_spans.iter().any(|s| s.scope == HighlightScope::Constant));

    // Python
    let py_src = "# calc\ndef square(n):\n    return n * n\n";
    let py_spans = highlight_sync(SyntaxLanguage::Python, py_src);
    assert!(py_spans.iter().any(|s| s.scope == HighlightScope::Comment));
    assert!(py_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(py_spans.iter().any(|s| s.scope == HighlightScope::Function));

    // Markdown
    let md_src = "# Title\n\nSome **bold** and `code` and [link](https://example.com).\n\n```rs\nfn x() {}\n```\n";
    let md_spans = highlight_sync(SyntaxLanguage::Markdown, md_src);
    assert!(md_spans.iter().any(|s| s.scope == HighlightScope::Heading));
    assert!(md_spans.iter().any(|s| s.scope == HighlightScope::Strong));
    assert!(md_spans.iter().any(|s| s.scope == HighlightScope::Code));
    assert!(md_spans.iter().any(|s| s.scope == HighlightScope::Link));

    // Background highlighter + O(visible_lines) viewport query
    let store = DocumentStore::new();
    let doc_id = store.open_with_content(ResourceId::local("/tmp/demo.rs"), rust_src);
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, DocRevision::new(1), Duration::from_secs(2)),
        "background highlight should complete"
    );

    // Line 0 is `// greeting\n` -> should contain Comment and NOT Number (line 2)
    let line0_spans = store.highlights_for_line_range(&doc_id, 0..1);
    assert!(!line0_spans.is_empty());
    assert!(line0_spans.iter().any(|s| s.scope == HighlightScope::Comment));
    assert!(!line0_spans.iter().any(|s| s.scope == HighlightScope::Number));

    // Line 2 is `    let count = 42;\n` -> should contain Keyword and Number, NOT Comment
    let line2_spans = store.highlights_for_line_range(&doc_id, 2..3);
    assert!(line2_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(line2_spans.iter().any(|s| s.scope == HighlightScope::Number));
    assert!(!line2_spans.iter().any(|s| s.scope == HighlightScope::Comment));
}

#[test]
fn highlighter_cancels_stale_revisions_automatically() {
    let highlighter = SyntaxHighlighter::new();
    let doc_id = DocumentId::new("doc-stale");

    // Rapid burst of 40 revisions — older queued revisions are cancelled in favor of rev 40.
    for rev in 1..=40u64 {
        let src = format!("fn f_{rev}() -> u64 {{ {rev} }}\n");
        highlighter.schedule(doc_id.clone(), DocRevision::new(rev), SyntaxLanguage::Rust, src);
    }

    assert!(
        highlighter.wait_for_revision(&doc_id, DocRevision::new(40), Duration::from_secs(3)),
        "latest revision 40 should finish"
    );
    assert_eq!(highlighter.completed_revision(&doc_id), Some(DocRevision::new(40)));

    // Explicitly submitting an obsolete revision (rev 10 < latest 40) MUST be ignored & counted.
    let before_cancelled = highlighter.cancelled_count();
    highlighter.schedule(
        doc_id.clone(),
        DocRevision::new(10),
        SyntaxLanguage::Rust,
        "fn obsolete() {}".to_owned(),
    );
    assert!(highlighter.cancelled_count() > before_cancelled);
    assert_eq!(highlighter.completed_revision(&doc_id), Some(DocRevision::new(40)));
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

    let out_a = outcomes.iter().find(|o| o.resource.path == path_a.to_string_lossy()).unwrap();
    let out_b = outcomes.iter().find(|o| o.resource.path == path_b.to_string_lossy()).unwrap();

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
