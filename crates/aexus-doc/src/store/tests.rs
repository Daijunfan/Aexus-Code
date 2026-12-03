use std::fs;
use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{DocRevision, DocumentId, LineEnding, ResourceId};

use super::DocumentStore;

#[test]
fn open_untitled_edit_and_save_as_local_rebinds_resource_and_highlighter() {
    let store = DocumentStore::new();
    let id1 = store.open_untitled();
    let id2 = store.open_untitled();

    assert!(store.is_untitled(&id1));
    assert!(store.is_untitled(&id2));
    assert_eq!(store.active_document(), Some(id2.clone()));
    assert_eq!(store.tab_count(), 2);
    assert!(!store.any_dirty());

    let tabs = store.list_tabs();
    assert_eq!(tabs.len(), 2);
    assert_eq!(tabs[0].title, "Untitled-1");
    assert_eq!(tabs[1].title, "Untitled-2");
    assert!(tabs[1].active);
    assert!(tabs[0].pinned);
    assert!(tabs[1].pinned);

    store.edit(&id1, 0..0, "fn main() {}\n").unwrap();
    let buf_lock = store.get(&id1).unwrap();
    assert!(buf_lock.read().unwrap().is_dirty());
    assert!(store.any_dirty());

    let tmp_dir = std::env::temp_dir().join(format!(
        "aexus-doc-untitled-test-{}",
        DocumentId::generate().as_str()
    ));
    fs::create_dir_all(&tmp_dir).unwrap();
    let target_path = tmp_dir.join("hello.rs");

    let outcome = store.save_as_local(&id1, &target_path).unwrap();
    assert!(outcome.ok);
    assert!(outcome.error.is_none());
    assert_eq!(
        outcome.resource,
        ResourceId::local(target_path.to_string_lossy().into_owned())
    );
    assert!(!store.is_untitled(&id1));
    assert!(!buf_lock.read().unwrap().is_dirty());
    assert!(!store.any_dirty());
    assert_eq!(buf_lock.read().unwrap().language_id(), Some("rust"));
    assert_eq!(fs::read_to_string(&target_path).unwrap(), "fn main() {}\n");

    let tabs_after = store.list_tabs();
    let tab1 = tabs_after.iter().find(|t| t.document_id == id1).unwrap();
    assert_eq!(tab1.title, "hello.rs");
    assert_eq!(tab1.language_id.as_deref(), Some("rust"));
    assert!(!tab1.dirty);
    assert!(tab1.pinned);
    assert_eq!(store.find_by_resource(&outcome.resource), Some(id1));

    let _ = fs::remove_dir_all(&tmp_dir);
}

#[test]
fn tabs_snapshot_reuses_arc_until_mutated_and_tracks_direct_buffer_changes() {
    let store = DocumentStore::new();
    assert_eq!(store.tab_count(), 0);
    assert!(!store.any_dirty());

    let id_a = store.open_with_content(ResourceId::local("/tmp/a.rs"), "pub fn alpha() {}\n");
    let id_b = store.open_with_content(ResourceId::local("/tmp/b.rs"), "pub fn beta() {}\n");
    assert_eq!(store.tab_count(), 2);
    assert!(!store.any_dirty());

    // Repeated calls without mutation return the exact same Arc allocation (PERF-08)
    let snap1 = store.tabs_snapshot();
    let snap2 = store.tabs_snapshot();
    assert!(Arc::ptr_eq(&snap1, &snap2));
    assert_eq!(snap1.len(), 2);
    assert_eq!(snap1[0].title, "a.rs");

    // Reordering invalidates cache
    let ver_before_reorder = store.tabs_revision();
    assert!(store.reorder_tab(&id_b, 0));
    assert!(store.tabs_revision() > ver_before_reorder);
    let snap3 = store.tabs_snapshot();
    assert!(!Arc::ptr_eq(&snap2, &snap3));
    assert_eq!(snap3[0].document_id, id_b);

    // Direct TextBuffer mutation (e.g., set_line_ending) also invalidates cache & updates any_dirty!
    {
        let buf_lock = store.get(&id_a).unwrap();
        buf_lock.write().unwrap().set_line_ending(LineEnding::CrLf);
    }
    assert!(store.any_dirty());
    let snap4 = store.tabs_snapshot();
    assert!(!Arc::ptr_eq(&snap3, &snap4));
    let tab_a = snap4.iter().find(|t| t.document_id == id_a).unwrap();
    assert!(tab_a.dirty);
    assert_eq!(tab_a.line_ending, LineEnding::CrLf);

    // Integrated SymbolIndex extracts symbols off-thread automatically
    assert!(
        store
            .symbol_index()
            .wait_for_revision(&id_a, DocRevision::new(1), Duration::from_secs(2))
    );
    let syms = store.symbols_for_document(&id_a);
    assert_eq!(syms.len(), 1);
    assert_eq!(syms[0].name, "alpha");
}

#[test]
fn remote_save_snapshot_preserves_unsaved_edits_and_save_as_keeps_undo_stack() {
    let store = DocumentStore::new();
    let remote_res = ResourceId::remote("dev-host", "/srv/app/config.rs");
    let doc_id = store.open_with_content(remote_res.clone(), "pub const PORT: u16 = 8080;\n");

    // Edit to rev 2 and capture bytes for in-flight SFTP write
    let rev2 = store.edit_atomic(&doc_id, 22..26, "9090").unwrap();
    let rev2_bytes = store.get(&doc_id).unwrap().read().unwrap().to_disk_bytes();

    // User makes another edit (rev 3) while SFTP write of rev 2 is in flight
    let rev3 = store.edit_atomic(&doc_id, 22..26, "9091").unwrap();
    assert!(rev3 > rev2);

    // Legacy mark_remote_saved rejects marking rev 3 clean while recording remote baseline
    let legacy_out = store.mark_remote_saved(&doc_id, &rev2_bytes).unwrap();
    assert!(!legacy_out.ok);
    assert!(store.get(&doc_id).unwrap().read().unwrap().is_dirty());

    // Additive mark_remote_saved_snapshot records exact rev 2 baseline without clearing rev 3 dirty
    let snap_out = store
        .mark_remote_saved_snapshot(&doc_id, rev2, &rev2_bytes)
        .unwrap();
    assert!(snap_out.ok);
    assert_eq!(snap_out.new_revision, Some(rev2));
    assert!(store.get(&doc_id).unwrap().read().unwrap().is_dirty());

    // Undoing rev 3 -> rev 2 lands on the persisted remote snapshot (clean!)
    store.undo(&doc_id).unwrap().unwrap();
    assert!(!store.get(&doc_id).unwrap().read().unwrap().is_dirty());

    // Undoing rev 2 -> rev 1 diverges from remote disk again (dirty!)
    store.undo(&doc_id).unwrap().unwrap();
    assert!(store.get(&doc_id).unwrap().read().unwrap().is_dirty());

    // Save As preserves full Undo history and monotonic revision
    let untitled = store.open_untitled();
    store.edit_atomic(&untitled, 0..0, "pub fn one() {}\n").unwrap();
    let pre_save_rev = store.edit_atomic(&untitled, 16..16, "pub fn two() {}\n").unwrap();

    let tmp_dir = std::env::temp_dir().join(format!(
        "aexus-doc-save-as-undo-{}",
        DocumentId::generate().as_str()
    ));
    let dst_path = tmp_dir.join("nested").join("saved.rs");
    let save_out = store.save_as_local(&untitled, &dst_path).unwrap();
    assert!(save_out.ok);
    assert!(save_out.new_revision.unwrap() >= pre_save_rev);
    assert!(store.get(&untitled).unwrap().read().unwrap().can_undo());

    // Undo after Save As still reverts the pre-Save-As edit cleanly
    store.undo(&untitled).unwrap().unwrap();
    assert_eq!(
        store.get(&untitled).unwrap().read().unwrap().text(),
        "pub fn one() {}\n"
    );
    assert!(store.get(&untitled).unwrap().read().unwrap().is_dirty());

    let _ = fs::remove_dir_all(&tmp_dir);
}

#[test]
fn rope_source_text_non_char_boundary_and_remote_undo_mismatch_and_ascending_batch() {
    use crate::highlight::SourceText;
    use ropey::Rope;

    // 1. SourceText for Rope must never panic on mid-UTF-8 byte boundaries
    let rope = Rope::from_str("fn 变量() {}\n");
    let non_boundary = rope.with_str(3..5, |s| s.to_owned());
    assert_eq!(non_boundary, "");
    let valid_slice = rope.with_str(3..9, |s| s.to_owned());
    assert_eq!(valid_slice, "变量");

    // 2. Undo-to-old-baseline while SFTP writes newer snapshot must force dirty = true
    let store = DocumentStore::new_isolated();
    let remote = ResourceId::remote("box-1", "/srv/config.toml");
    let doc_id = store.open_with_content(remote, "port = 8080\n");
    store.edit_atomic(&doc_id, 7..11, "9090").unwrap();
    let saved_v1 = store.get(&doc_id).unwrap().read().unwrap().to_disk_bytes();
    // User undoes back to old baseline ("port = 8080\n") before SFTP callback returns
    store.undo(&doc_id).unwrap().unwrap();
    assert!(!store.get(&doc_id).unwrap().read().unwrap().is_dirty());

    let out = store.mark_remote_saved(&doc_id, &saved_v1).unwrap();
    assert!(!out.ok);
    assert!(
        store.get(&doc_id).unwrap().read().unwrap().is_dirty(),
        "buffer reverted to pre-save text must become dirty once newer snapshot lands remotely"
    );

    // 3. Disjoint ascending edit_batch applies cleanly without offset shift corruption
    let batch_doc = store.open_with_content(ResourceId::local("/tmp/batch.rs"), "aaa + bbb\n");
    store
        .edit_batch(&batch_doc, &[(0..3, "alpha"), (6..9, "beta")])
        .unwrap();
    assert_eq!(
        store.get(&batch_doc).unwrap().read().unwrap().text(),
        "alpha + beta\n"
    );
}

#[test]
fn incremental_highlight_multiline_comment_toggle_matches_full_sync() {
    use crate::highlight::{SyntaxLanguage, highlight_sync};
    use std::fmt::Write as _;

    let mut code = String::with_capacity(10_000);
    for i in 0..150 {
        let _ = writeln!(code, "pub fn item_{i}(x: usize) -> usize {{ x + {i} }}");
    }
    assert!(code.len() > 6_000);

    let store = DocumentStore::new();
    let doc_id = store.open_with_content(ResourceId::local("/tmp/multiline_comment.rs"), &code);
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, DocRevision::new(1), Duration::from_secs(2))
    );

    // Open a block comment on line 10 and close it on line 40 across two incremental edits
    let open_pos = store
        .get(&doc_id)
        .unwrap()
        .read()
        .unwrap()
        .line_col_to_byte(10, 0);
    let rev2 = store.edit_atomic(&doc_id, open_pos..open_pos, "/* ").unwrap();
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, rev2, Duration::from_secs(2))
    );
    let text_rev2 = store.get(&doc_id).unwrap().read().unwrap().text();
    assert_eq!(
        store.highlighter().all_highlights(&doc_id),
        highlight_sync(SyntaxLanguage::Rust, &text_rev2)
    );

    let close_pos = store
        .get(&doc_id)
        .unwrap()
        .read()
        .unwrap()
        .line_col_to_byte(40, 0);
    let rev3 = store.edit_atomic(&doc_id, close_pos..close_pos, "*/ ").unwrap();
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, rev3, Duration::from_secs(2))
    );
    let text_rev3 = store.get(&doc_id).unwrap().read().unwrap().text();
    assert_eq!(
        store.highlighter().all_highlights(&doc_id),
        highlight_sync(SyntaxLanguage::Rust, &text_rev3)
    );
}
