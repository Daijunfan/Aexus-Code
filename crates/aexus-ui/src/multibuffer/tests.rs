//! Regression tests for `MultibufferView` isolated store & save synchronization (`R2-2`).

use std::fs;

use aexus_contract::{ExcerptSliceRequest, ResourceId};
use aexus_doc::DocumentStore;
use aexus_review::MultibufferRow;

use super::actions::sync_saved_multibuffer_outcomes;
use super::refresh::open_isolated_multibuffer_session;

#[test]
fn r2_2_isolated_multibuffer_does_not_flood_workspace_tabs_and_syncs_open_tab_on_save() {
    let dir = std::env::temp_dir().join(format!(
        "aexus_r2_2_iso_{}_{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    let file_a = dir.join("a.rs");
    let file_b = dir.join("b.rs");
    let file_c = dir.join("c.rs");
    fs::write(&file_a, "fn a() {\n    let x = 1;\n}\n").unwrap();
    fs::write(&file_b, "fn b() {\n    let y = 2;\n}\n").unwrap();
    fs::write(&file_c, "fn c() {\n    let z = 3;\n}\n").unwrap();

    let workspace_docs = DocumentStore::new_isolated();
    let open_a_id = workspace_docs.open_local(&file_a).unwrap();
    assert_eq!(workspace_docs.tab_count(), 1);

    let requests = vec![
        ExcerptSliceRequest::new(ResourceId::local(file_a.to_string_lossy().into_owned()), 0, 2),
        ExcerptSliceRequest::new(ResourceId::local(file_b.to_string_lossy().into_owned()), 0, 2),
        ExcerptSliceRequest::new(ResourceId::local(file_c.to_string_lossy().into_owned()), 0, 2),
    ];
    let mut session = open_isolated_multibuffer_session(&[], &requests)
        .expect("isolated multibuffer session should open all 3 diffed files");
    assert_eq!(session.file_order().len(), 3);
    assert_eq!(
        workspace_docs.tab_count(),
        1,
        "opening Multi-Diff must add ZERO tabs to workspace doc_store"
    );

    let a_row = session
        .rows()
        .iter()
        .position(|r| matches!(r, MultibufferRow::ExcerptLine { text, .. } if text.contains("let x = 1;")))
        .expect("a.rs excerpt line");
    let b_row = session
        .rows()
        .iter()
        .position(|r| matches!(r, MultibufferRow::ExcerptLine { text, .. } if text.contains("let y = 2;")))
        .expect("b.rs excerpt line");
    session.replace_row_text(a_row, "    let x = 42;").unwrap();
    session.replace_row_text(b_row, "    let y = 99;").unwrap();
    assert!(session.store().any_dirty());
    assert!(!workspace_docs.any_dirty());

    let outcomes = session.save_all();
    assert_eq!(outcomes.iter().filter(|o| o.ok).count(), 2);
    sync_saved_multibuffer_outcomes(&workspace_docs, &outcomes);

    assert_eq!(workspace_docs.tab_count(), 1);
    let synced_a = workspace_docs
        .get(&open_a_id)
        .unwrap()
        .read()
        .unwrap()
        .text();
    assert!(synced_a.contains("let x = 42;"));
    assert!(fs::read_to_string(&file_b).unwrap().contains("let y = 99;"));

    let _ = fs::remove_dir_all(&dir);
}
