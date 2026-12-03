use super::*;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use aexus_contract::ExcerptSliceRequest;
use aexus_doc::DocumentStore;

fn make_temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "aexus-review-excerpt-{prefix}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn merge_expanded_ranges_clamps_and_merges_overlapping_and_adjacent() {
    let merged = merge_expanded_ranges(&[(10, 12, 8), (20, 22, 8)], 100);
    assert_eq!(merged, vec![2..31]);

    let adjacent = merge_expanded_ranges(&[(0, 2, 8), (19, 20, 8)], 100);
    assert_eq!(adjacent, vec![0..29]);

    let clamped = merge_expanded_ranges(&[(2, 3, 8), (45, 48, 8)], 50);
    assert_eq!(clamped, vec![0..12, 37..50]);
}

#[test]
fn twenty_file_editable_multibuffer_merges_edits_shifts_and_respects_disk_conflicts() {
    let dir = make_temp_dir("20files");
    let mut paths = Vec::with_capacity(20);
    let mut resources = Vec::with_capacity(20);

    for file_idx in 0..20 {
        let path = dir.join(format!("file_{file_idx:02}.rs"));
        let content = (0..50)
            .map(|line| format!("// file {file_idx:02} line {line:02}"))
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        fs::write(&path, &content).unwrap();
        resources.push(ResourceId::local(path.to_string_lossy().into_owned()));
        paths.push(path);
    }

    let store = DocumentStore::new();
    let normal_tab_doc_id = store.open_local(&paths[0]).unwrap();
    let initial_tab_rev = store
        .list_tabs()
        .into_iter()
        .find(|t| t.document_id == normal_tab_doc_id)
        .unwrap()
        .revision;

    let mut requests = vec![
        ExcerptSliceRequest::new(resources[0].clone(), 10, 12),
        ExcerptSliceRequest::new(resources[0].clone(), 20, 22),
        ExcerptSliceRequest::new(resources[0].clone(), 45, 46),
    ];
    for res in &resources[1..] {
        requests.push(ExcerptSliceRequest::new(res.clone(), 15, 16));
    }

    let mut session = MultibufferSession::open(store.clone(), &requests).unwrap();

    assert_eq!(session.file_order().len(), 20);
    assert_eq!(session.file_order()[0], normal_tab_doc_id);

    let file0_excerpts: Vec<&Excerpt> = session
        .excerpts()
        .iter()
        .filter(|e| e.document_id == normal_tab_doc_id)
        .collect();
    assert_eq!(
        file0_excerpts.len(),
        2,
        "overlapping slices in file_00 must merge into 1 excerpt, leaving 2 total"
    );
    assert_eq!(file0_excerpts[0].line_range, 2..31);
    assert_eq!(file0_excerpts[1].line_range.start, 37);

    assert!(session.rows().iter().any(|r| matches!(
        r,
        MultibufferRow::Separator {
            document_id,
            skipped_lines: 6,
            ..
        } if document_id == &normal_tab_doc_id
    )));

    let target_row_idx = session
        .rows()
        .iter()
        .position(|r| matches!(
            r,
            MultibufferRow::ExcerptLine {
                document_id,
                doc_line: 10,
                ..
            } if document_id == &normal_tab_doc_id
        ))
        .expect("line 10 of file_00 must be projected");

    let rev_after_edit = session
        .replace_row_text(target_row_idx, "// file 00 line 10 EDITED")
        .unwrap();
    assert!(rev_after_edit > initial_tab_rev);

    let tab0 = store
        .list_tabs()
        .into_iter()
        .find(|t| t.document_id == normal_tab_doc_id)
        .unwrap();
    assert_eq!(tab0.revision, rev_after_edit);
    assert!(tab0.dirty);
    assert_eq!(
        store
            .get(&normal_tab_doc_id)
            .unwrap()
            .read()
            .unwrap()
            .line_text(10)
            .as_deref(),
        Some("// file 00 line 10 EDITED")
    );

    let old_second_start = session
        .excerpts()
        .iter()
        .filter(|e| e.document_id == normal_tab_doc_id)
        .nth(1)
        .unwrap()
        .line_range
        .start;

    session
        .replace_row_text(
            target_row_idx,
            "// file 00 line 10 EDITED\n// inserted_a\n// inserted_b",
        )
        .unwrap();

    let file0_excerpts_after: Vec<&Excerpt> = session
        .excerpts()
        .iter()
        .filter(|e| e.document_id == normal_tab_doc_id)
        .collect();
    assert_eq!(file0_excerpts_after[0].line_range, 2..33);
    assert_eq!(file0_excerpts_after[1].line_range.start, old_second_start + 2);

    let shifted_first_line = session.rows().iter().find_map(|r| match r {
        MultibufferRow::ExcerptLine {
            excerpt_id,
            doc_line,
            text,
            ..
        } if *excerpt_id == file0_excerpts_after[1].excerpt_id
            && *doc_line == old_second_start + 2 =>
        {
            Some(text.clone())
        }
        _ => None,
    });
    assert_eq!(
        shifted_first_line.as_deref(),
        Some("// file 00 line 37"),
        "subsequent excerpt must shift cleanly and keep pointing to original line 37"
    );

    let row_file5 = session
        .rows()
        .iter()
        .position(|r| matches!(
            r,
            MultibufferRow::ExcerptLine { resource, doc_line: 15, .. }
                if resource == &resources[5]
        ))
        .unwrap();
    session
        .replace_row_text(row_file5, "// file 05 line 15 EDITED")
        .unwrap();

    let row_file12 = session
        .rows()
        .iter()
        .position(|r| matches!(
            r,
            MultibufferRow::ExcerptLine { resource, doc_line: 15, .. }
                if resource == &resources[12]
        ))
        .unwrap();
    session
        .replace_row_text(row_file12, "// file 12 line 15 EDITED")
        .unwrap();

    let external_disk_content = "// externally written by another tool\n";
    fs::write(&paths[5], external_disk_content).unwrap();

    let outcomes = session.save_all();
    assert_eq!(outcomes.len(), 3, "only the 3 modified files should be saved");

    let out0 = outcomes.iter().find(|o| o.resource == resources[0]).unwrap();
    assert!(out0.ok, "file_00 should save cleanly: {:?}", out0.error);
    assert!(out0.new_revision.is_some());

    let out5 = outcomes.iter().find(|o| o.resource == resources[5]).unwrap();
    assert!(
        !out5.ok,
        "file_05 MUST fail save due to external disk conflict"
    );
    assert!(
        out5.error
            .as_deref()
            .unwrap_or("")
            .contains("external modification conflict")
    );

    let out12 = outcomes
        .iter()
        .find(|o| o.resource == resources[12])
        .unwrap();
    assert!(out12.ok, "file_12 should save cleanly: {:?}", out12.error);

    assert!(
        fs::read_to_string(&paths[0])
            .unwrap()
            .contains("// inserted_b")
    );
    assert_eq!(
        fs::read_to_string(&paths[5]).unwrap(),
        external_disk_content
    );
    assert!(
        fs::read_to_string(&paths[12])
            .unwrap()
            .contains("// file 12 line 15 EDITED")
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn expand_separator_reveals_hidden_lines_and_merges_excerpts() {
    let dir = make_temp_dir("expand-sep");
    let path = dir.join("sample.rs");
    let content = (0..60)
        .map(|i| format!("let x_{i:02} = {i};"))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    fs::write(&path, &content).unwrap();

    let store = DocumentStore::new();
    let res = ResourceId::local(path.to_string_lossy().into_owned());
    let requests = vec![
        ExcerptSliceRequest::with_context(res.clone(), 5, 5, 2),
        ExcerptSliceRequest::with_context(res.clone(), 25, 25, 2),
    ];
    let mut session = MultibufferSession::open(store, &requests).unwrap();
    assert_eq!(session.excerpts().len(), 2);

    let sep_idx = session
        .rows()
        .iter()
        .position(|r| matches!(r, MultibufferRow::Separator { skipped_lines: 15, .. }))
        .expect("separator of 15 hidden lines should exist");

    let rev1 = session.expand_separator(sep_idx, 4).unwrap();
    assert_eq!(rev1, 8);
    assert_eq!(session.excerpts().len(), 2);
    assert!(session
        .rows()
        .iter()
        .any(|r| matches!(r, MultibufferRow::Separator { skipped_lines: 7, .. })));

    let sep_idx2 = session
        .rows()
        .iter()
        .position(|r| matches!(r, MultibufferRow::Separator { .. }))
        .unwrap();
    let rev2 = session.expand_separator(sep_idx2, 4).unwrap();
    assert_eq!(rev2, 7);
    assert_eq!(session.excerpts().len(), 1);
    assert_eq!(session.excerpts()[0].line_range, 3..28);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn incremental_single_line_multibuffer_edit_matches_full_refresh() {
    let dir = make_temp_dir("inc-refresh");
    let p1 = dir.join("one.rs");
    let p2 = dir.join("two.rs");
    let body1 = (0..40)
        .map(|i| format!("let a_{i:02} = {i};"))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    let body2 = (0..40)
        .map(|i| format!("let b_{i:02} = {i};"))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    fs::write(&p1, &body1).unwrap();
    fs::write(&p2, &body2).unwrap();

    let store = DocumentStore::new();
    let r1 = ResourceId::local(p1.to_string_lossy().into_owned());
    let r2 = ResourceId::local(p2.to_string_lossy().into_owned());
    let requests = vec![
        ExcerptSliceRequest::with_context(r1.clone(), 4, 4, 2),
        ExcerptSliceRequest::with_context(r1.clone(), 22, 22, 2),
        ExcerptSliceRequest::with_context(r2.clone(), 10, 10, 2),
    ];

    let mut session = MultibufferSession::open(store, &requests).unwrap();

    let row_idx = session
        .rows()
        .iter()
        .position(|row| {
            matches!(
                row,
                MultibufferRow::ExcerptLine {
                    resource,
                    doc_line: 4,
                    ..
                } if resource == &r1
            )
        })
        .expect("target row must exist");

    session
        .edit_in_row(row_idx, 4..8, "alpha_renamed")
        .unwrap();
    let incremental_rows = session.rows().to_vec();

    session.refresh();
    assert_eq!(
        incremental_rows,
        session.rows(),
        "in-place single-line update must match full refresh byte-for-byte"
    );

    session.replace_row_text(row_idx, "let z = 0;").unwrap();
    let incremental_rows_2 = session.rows().to_vec();
    session.refresh();
    assert_eq!(incremental_rows_2, session.rows());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn delete_row_handles_non_newline_eof_and_drops_empty_excerpts_cleanly() {
    let dir = make_temp_dir("delete-eof");
    let path = dir.join("no_trailing_nl.rs");
    fs::write(&path, "line_a\nline_b\nline_c").unwrap();

    let store = DocumentStore::new();
    let res = ResourceId::local(path.to_string_lossy().into_owned());
    let requests = vec![ExcerptSliceRequest::with_context(res, 0, 2, 0)];
    let mut session = MultibufferSession::open(store.clone(), &requests).unwrap();

    let eof_row = session
        .rows()
        .iter()
        .position(|r| matches!(r, MultibufferRow::ExcerptLine { doc_line: 2, .. }))
        .unwrap();
    session.delete_row(eof_row).unwrap();

    let doc_id = session.file_order()[0].clone();
    assert_eq!(
        store.get(&doc_id).unwrap().read().unwrap().text(),
        "line_a\nline_b"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn projection_reconciles_external_doc_edits_guards_utf8_columns_and_fences_basket() {
    use crate::ReviewBasket;
    use crate::diff::compute_histogram_diff;

    let dir = make_temp_dir("ext-drift");
    let path = dir.join("utf8_lines.rs");
    fs::write(&path, "// header\nlet greeting = \"你好世界\";\n// footer\n").unwrap();

    let store = DocumentStore::new_isolated();
    let res = ResourceId::local(path.to_string_lossy().into_owned());
    let requests = vec![ExcerptSliceRequest::with_context(res.clone(), 0, 2, 0)];
    let mut session = MultibufferSession::open(store.clone(), &requests).unwrap();
    let doc_id = session.file_order()[0].clone();

    // Non-char-boundary column range inside "你好" must return InvalidColumnRange cleanly
    let row_1 = session
        .rows()
        .iter()
        .position(|r| matches!(r, MultibufferRow::ExcerptLine { doc_line: 1, .. }))
        .unwrap();
    let bad_col = session.edit_in_row(row_1, 17..18, "x");
    assert!(matches!(
        bad_col,
        Err(MultibufferError::InvalidColumnRange { .. })
    ));

    // External edit on line 0 shifts byte offsets of line 1; edit_in_row must auto-refresh first
    store
        .edit(&doc_id, 0..9, "// much longer external header comment")
        .unwrap();
    session.replace_row_text(row_1, "let greeting = \"updated\";").unwrap();
    assert_eq!(
        store.get(&doc_id).unwrap().read().unwrap().text(),
        "// much longer external header comment\nlet greeting = \"updated\";\n// footer\n"
    );

    // ReviewBasket cross-host URI grouping + dynamic Markdown code fence
    let mut basket = ReviewBasket::new();
    let local_lib = ResourceId::local("/srv/app/lib.rs");
    let remote_lib = ResourceId::remote("prod-ssh", "/srv/app/lib.rs");
    let diff = compute_histogram_diff(
        "let doc = \"old\";\n",
        "let doc = \"```rust\";\n",
        local_lib.clone(),
    );
    basket.add_note(
        local_lib,
        Some(diff.hunks[0].hunk_id.clone()),
        1,
        "Check embedded triple backticks",
    );
    basket.add_note(remote_lib, None, 3, "Remote note on same POSIX path");
    assert_eq!(basket.summary_counts(), (2, 2));
    let md = basket.export_markdown(Some(std::slice::from_ref(&diff)));
    assert!(md.contains("````rust"));
    assert!(md.contains("aexus-ssh://prod-ssh/srv/app/lib.rs"));

    let _ = fs::remove_dir_all(&dir);
}
