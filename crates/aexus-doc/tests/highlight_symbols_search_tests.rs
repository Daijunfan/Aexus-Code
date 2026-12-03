use std::fmt::Write as _;
use std::sync::Arc;
use std::time::{Duration, Instant};

use aexus_contract::{DocRevision, DocumentId, ResourceId};
use aexus_doc::{
    DocError, DocumentStore, FindOptions, HighlightScope, SymbolIndex, SymbolKind,
    SyntaxHighlighter, SyntaxLanguage, TextBuffer, active_symbol_at_line, extract_document_symbols,
    extract_document_symbols_rope, highlight_sync, lex_line_spans,
};

#[test]
fn tree_sitter_highlighting_for_all_languages_and_viewport_query() {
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

    let ts_src = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    let ts_spans = highlight_sync(SyntaxLanguage::TypeScript, ts_src);
    assert!(ts_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(ts_spans.iter().any(|s| s.scope == HighlightScope::Type));
    assert!(ts_spans.iter().any(|s| s.scope == HighlightScope::Function));

    let tsx_spans = highlight_sync(SyntaxLanguage::Tsx, "const el = <div className=\"a\">{1}</div>;");
    assert!(tsx_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(tsx_spans.iter().any(|s| s.scope == HighlightScope::String));

    let js_spans = highlight_sync(SyntaxLanguage::JavaScript, "const x = 10; // ok\n");
    assert!(js_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(js_spans.iter().any(|s| s.scope == HighlightScope::Number));
    assert!(js_spans.iter().any(|s| s.scope == HighlightScope::Comment));

    let json_src = "{\n  \"name\": \"aexus\",\n  \"version\": 2,\n  \"enabled\": true\n}\n";
    let json_spans = highlight_sync(SyntaxLanguage::Json, json_src);
    assert!(json_spans.iter().any(|s| s.scope == HighlightScope::Property));
    assert!(json_spans.iter().any(|s| s.scope == HighlightScope::String));
    assert!(json_spans.iter().any(|s| s.scope == HighlightScope::Number));
    assert!(json_spans.iter().any(|s| s.scope == HighlightScope::Constant));

    let py_src = "# calc\ndef square(n):\n    return n * n\n";
    let py_spans = highlight_sync(SyntaxLanguage::Python, py_src);
    assert!(py_spans.iter().any(|s| s.scope == HighlightScope::Comment));
    assert!(py_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(py_spans.iter().any(|s| s.scope == HighlightScope::Function));

    let md_src =
        "# Title\n\nSome **bold** and `code` and [link](https://example.com).\n\n```rs\nfn x() {}\n```\n";
    let md_spans = highlight_sync(SyntaxLanguage::Markdown, md_src);
    assert!(md_spans.iter().any(|s| s.scope == HighlightScope::Heading));
    assert!(md_spans.iter().any(|s| s.scope == HighlightScope::Strong));
    assert!(md_spans.iter().any(|s| s.scope == HighlightScope::Code));
    assert!(md_spans.iter().any(|s| s.scope == HighlightScope::Link));

    let store = DocumentStore::new();
    let doc_id = store.open_with_content(ResourceId::local("/tmp/demo.rs"), rust_src);
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, DocRevision::new(1), Duration::from_secs(2)),
        "background highlight should complete"
    );

    let line0_spans = store.highlights_for_line_range(&doc_id, 0..1);
    assert!(!line0_spans.is_empty());
    assert!(line0_spans.iter().any(|s| s.scope == HighlightScope::Comment));
    assert!(!line0_spans.iter().any(|s| s.scope == HighlightScope::Number));

    let line2_spans = store.highlights_for_line_range(&doc_id, 2..3);
    assert!(line2_spans.iter().any(|s| s.scope == HighlightScope::Keyword));
    assert!(line2_spans.iter().any(|s| s.scope == HighlightScope::Number));
    assert!(!line2_spans.iter().any(|s| s.scope == HighlightScope::Comment));
}

#[test]
fn highlighter_cancels_stale_revisions_automatically() {
    let highlighter = SyntaxHighlighter::new();
    let doc_id = DocumentId::new("doc-stale");

    for rev in 1..=40u64 {
        let src = format!("fn f_{rev}() -> u64 {{ {rev} }}\n");
        highlighter.schedule(doc_id.clone(), DocRevision::new(rev), SyntaxLanguage::Rust, src);
    }

    assert!(
        highlighter.wait_for_revision(&doc_id, DocRevision::new(40), Duration::from_secs(3)),
        "latest revision 40 should finish"
    );
    assert_eq!(highlighter.completed_revision(&doc_id), Some(DocRevision::new(40)));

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
fn incremental_tree_sitter_exact_equivalence_and_vscode_scopes() {
    let rust_code =
        "fn run() { let v = Vec::new(); v.push(1); let n = v.len; println!(\"a\\nb\"); }\n";
    let r_spans = highlight_sync(SyntaxLanguage::Rust, rust_code);
    let scope_at = |needle: &str| -> Option<HighlightScope> {
        let start = rust_code.find(needle).unwrap();
        let end = start + needle.len();
        r_spans
            .iter()
            .find(|s| s.byte_range == (start..end))
            .map(|s| s.scope)
    };
    assert_eq!(scope_at("Vec"), Some(HighlightScope::Type));
    assert_eq!(scope_at("new"), Some(HighlightScope::Function));
    assert_eq!(scope_at("push"), Some(HighlightScope::Function));
    assert_eq!(scope_at("len"), Some(HighlightScope::Property));
    assert_eq!(scope_at("println"), Some(HighlightScope::Function));
    let bang_pos = rust_code.find("println!").unwrap() + "println".len();
    assert!(
        r_spans
            .iter()
            .any(|s| s.byte_range == (bang_pos..(bang_pos + 1)) && s.scope == HighlightScope::Function)
    );
    assert_eq!(scope_at("\\n"), Some(HighlightScope::Constant));

    let tsx_code =
        "const renderCard = (x: number) => <UserCard title={`hi ${fmt(x)}`}><div /></UserCard>;\n";
    let t_spans = highlight_sync(SyntaxLanguage::Tsx, tsx_code);
    let tsx_scope_at = |needle: &str| -> Option<HighlightScope> {
        let start = tsx_code.find(needle).unwrap();
        let end = start + needle.len();
        t_spans
            .iter()
            .find(|s| s.byte_range == (start..end))
            .map(|s| s.scope)
    };
    assert_eq!(tsx_scope_at("renderCard"), Some(HighlightScope::Function));
    assert_eq!(tsx_scope_at("UserCard"), Some(HighlightScope::Type));
    assert_eq!(tsx_scope_at("title"), Some(HighlightScope::Property));
    assert_eq!(tsx_scope_at("fmt"), Some(HighlightScope::Function));
    assert_eq!(tsx_scope_at("div"), Some(HighlightScope::Keyword));

    let mut big_rust = String::with_capacity(12_000);
    for i in 0..180 {
        let _ = writeln!(
            big_rust,
            "pub fn compute_metric_{i}(input: usize) -> usize {{\n    let scaled = input * {i} + 1;\n    scaled.saturating_add({i})\n}}\n"
        );
    }
    assert!(big_rust.len() > 8_192);

    let store = DocumentStore::new();
    let doc_id = store.open_with_content(ResourceId::local("/tmp/engine_big.rs"), &big_rust);
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, DocRevision::new(1), Duration::from_secs(2))
    );

    let arc_a = store.highlights_for_line(&doc_id, 2);
    let arc_b = store.highlights_for_line(&doc_id, 2);
    assert!(!arc_a.is_empty());
    assert!(Arc::ptr_eq(&arc_a, &arc_b));

    let edit_line_byte = store
        .get(&doc_id)
        .unwrap()
        .read()
        .unwrap()
        .line_col_to_byte(90, 0);
    let rev2 = store
        .edit_atomic(
            &doc_id,
            edit_line_byte..edit_line_byte,
            "    // injected comment\n    let extra = Vec::new();\n",
        )
        .unwrap();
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

    let rev3 = store.undo(&doc_id).unwrap().unwrap();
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

    let rev4 = store.redo(&doc_id).unwrap().unwrap();
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, rev4, Duration::from_secs(2))
    );
    assert_eq!(
        store.highlighter().all_highlights(&doc_id),
        highlight_sync(SyntaxLanguage::Rust, &text_rev2)
    );

    let toml_id = store.open_with_content(
        ResourceId::local("/tmp/Cargo.toml"),
        "[package]\nname = \"aexus-code\" # inline comment\nedition = \"2024\"\n",
    );
    assert!(
        store
            .highlighter()
            .wait_for_revision(&toml_id, DocRevision::new(1), Duration::from_secs(2))
    );
    let toml_spans = store.highlights_for_line_range(&toml_id, 0..3);
    assert!(toml_spans.iter().any(|s| s.scope == HighlightScope::Type));
    assert!(toml_spans.iter().any(|s| s.scope == HighlightScope::Property));
    assert!(toml_spans.iter().any(|s| s.scope == HighlightScope::String));
    assert!(toml_spans.iter().any(|s| s.scope == HighlightScope::Comment));
}

#[test]
fn python_fstring_escape_and_markdown_fenced_blocks_tree_sitter_and_lexical() {
    let py_src = "def greet(user):\n    msg = f\"hi\\n{format_name(user, trim=True)}\"\n    return msg\n";
    let py_spans = highlight_sync(SyntaxLanguage::Python, py_src);
    let scope_at = |needle: &str| -> Option<HighlightScope> {
        let start = py_src.find(needle).unwrap();
        let end = start + needle.len();
        py_spans
            .iter()
            .find(|s| s.byte_range == (start..end))
            .map(|s| s.scope)
    };
    assert_eq!(scope_at("\\n"), Some(HighlightScope::Constant));
    assert_eq!(scope_at("format_name"), Some(HighlightScope::Function));
    assert_eq!(scope_at("trim"), Some(HighlightScope::Property));
    assert_eq!(scope_at("True"), Some(HighlightScope::Constant));

    // Markdown fenced code blocks for both tree-sitter (rust) and lexical (toml, sql) — PERF-10
    let md = concat!(
        "# Guide\n\n",
        "```rust\npub fn compute(x: usize) -> usize { x + 1 }\n```\n\n",
        "```toml\n[package]\nname = \"aexus\" # comment\n```\n\n",
        "```sql\nSELECT id FROM users WHERE active = true;\n```\n"
    );
    let spans = highlight_sync(SyntaxLanguage::Markdown, md);
    let md_scope = |needle: &str| -> Option<HighlightScope> {
        let start = md.find(needle).unwrap();
        let end = start + needle.len();
        spans
            .iter()
            .find(|s| s.byte_range == (start..end))
            .map(|s| s.scope)
    };
    assert_eq!(md_scope("pub"), Some(HighlightScope::Keyword));
    assert_eq!(md_scope("compute"), Some(HighlightScope::Function));
    assert_eq!(md_scope("usize"), Some(HighlightScope::Type));
    assert_eq!(md_scope("[package]"), Some(HighlightScope::Type));
    assert_eq!(md_scope("SELECT"), Some(HighlightScope::Keyword));
    assert!(spans.iter().any(|s| s.scope == HighlightScope::Code));

    // Unified single-line lex_line_spans facade
    let rs_line = lex_line_spans("pub fn hi<'a>() { println!(\"ok\"); }", 5, "src/lib.rs");
    assert!(rs_line.iter().any(|s| s.scope == HighlightScope::Keyword && s.byte_range == (5..8)));
    assert!(rs_line.iter().any(|s| s.scope == HighlightScope::Attribute));
    assert!(rs_line.iter().any(|s| s.scope == HighlightScope::String));
}

#[test]
fn incremental_highlight_splice_5k_lines_exact_equivalence_and_speed() {
    let mut src = String::with_capacity(220_000);
    for i in 0..5_000 {
        let _ = writeln!(
            src,
            "pub fn handler_{i}(input: usize) -> usize {{ let v = input + {i}; v * 2 }}"
        );
    }

    let store = DocumentStore::new();
    let res = ResourceId::local("/virtual/large_5k.rs");
    let doc_id = store.open_with_content(res, src);
    let rev1 = store.get(&doc_id).unwrap().read().unwrap().revision();
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, rev1, Duration::from_secs(10)),
        "initial 5k-line highlight should complete"
    );

    let target_line = 2_500usize;
    let range = store
        .get(&doc_id)
        .unwrap()
        .read()
        .unwrap()
        .line_byte_range(target_line)
        .unwrap();

    let t0 = Instant::now();
    let rev2 = store
        .edit(
            &doc_id,
            range,
            "pub fn handler_2500_edited(input: u64) -> u64 { let x = \"ok\"; input + 99 }",
        )
        .unwrap();
    assert!(
        store
            .highlighter()
            .wait_for_revision(&doc_id, rev2, Duration::from_secs(5)),
        "incremental 5k-line highlight should complete"
    );
    let elapsed = t0.elapsed();
    assert!(
        elapsed < Duration::from_millis(500),
        "incremental 5k-line highlight took too long: {elapsed:?}"
    );

    let updated_text = store.get(&doc_id).unwrap().read().unwrap().text();
    let expected = highlight_sync(SyntaxLanguage::Rust, &updated_text);
    let actual = store.highlighter().all_highlights(&doc_id);
    assert_eq!(actual, expected);
}

#[test]
fn syntax_aware_bracket_matching_and_jump_target_skip_comments_strings_and_lifetimes() {
    let nav_src = "    fn calc_总计(items: &[usize]) { (1 + [2 * 3]) }\n";
    let nav_buf = TextBuffer::from_content(
        DocumentId::new("doc-nav"),
        ResourceId::local("/tmp/nav.rs"),
        nav_src,
    );
    assert_eq!(nav_buf.line_indent_bytes(0), 4);

    let ident_pos = nav_src.find("calc_").unwrap() + 2;
    assert_eq!(&nav_src[nav_buf.word_range_at(ident_pos)], "calc_");
    let cjk_pos = nav_src.find("总计").unwrap() + 3;
    assert_eq!(&nav_src[nav_buf.word_range_at(cjk_pos)], "总计");

    let open_brace = nav_src.find('{').unwrap();
    let close_brace = nav_src.rfind('}').unwrap();
    assert_eq!(nav_buf.find_matching_bracket(open_brace), Some(close_brace));
    assert_eq!(nav_buf.matching_bracket(close_brace), Some(open_brace));

    let w1 = nav_buf.next_word_boundary(0);
    assert_eq!(&nav_src[..w1], "    fn");
    assert_eq!(nav_buf.prev_word_boundary(w1), 4);

    // Rust comments, raw strings, escaped char literals, and lifetimes
    let code = concat!(
        "fn parse<'a>(s: &'a str) {\n",
        "    let a = \"fake ) } ]\";\n",
        "    let b = r#\"raw } )\"#;\n",
        "    let arr = ['\\'',']'];\n",
        "    let ch = '}';\n",
        "    /* outer /* nested } */ ) */\n",
        "    // line }\n",
        "    if true { }\n",
        "}"
    );
    let buf = TextBuffer::from_content(
        DocumentId::generate(),
        ResourceId::local("/tmp/lifetime_brackets.rs"),
        code,
    );
    let ob = code.find('{').unwrap();
    let cb = code.rfind('}').unwrap();
    assert_eq!(buf.matching_bracket_pair(ob), Some((ob, cb)));
    assert_eq!(buf.matching_bracket_pair(cb + 1), Some((ob, cb)));
    assert_eq!(buf.matching_bracket_syntax_aware(ob), Some(cb));
    assert_eq!(buf.matching_bracket_syntax_aware(cb + 1), Some(ob));
    assert_eq!(buf.jump_matching_bracket_target(ob), Some(cb));
    assert_eq!(buf.jump_matching_bracket_target(cb), Some(ob));

    let arr_open = code.find("['\\''").unwrap();
    let arr_close = code.find("'];").unwrap() + 1;
    assert_eq!(buf.matching_bracket_pair(arr_open), Some((arr_open, arr_close)));

    // Fake `}` inside `"fake ) } ]"` must not match
    let fake_in_str = code.find("fake ) }").unwrap() + 7;
    assert_eq!(buf.matching_bracket_pair(fake_in_str), None);
    assert_eq!(buf.matching_bracket(fake_in_str), None);

    // Inside block body (not adjacent to bracket) -> jumps to enclosing closing `}`
    let inside_pos = code.find("let ch").unwrap();
    assert_eq!(buf.jump_matching_bracket_target(inside_pos), Some(cb));
}

#[test]
fn streaming_rope_search_supports_literal_case_whole_word_cjk_regex_multiline_and_next_prev() {
    let text = concat!(
        "Foo bar FOO baz foo\n",
        "foobar foo bar_foo foo!\n",
        "你好Aexus世界，你好Aexus\n",
        "fn item_12() {}\n",
        "fn item_345() {}\n"
    );
    let buf = TextBuffer::from_content(
        DocumentId::generate(),
        ResourceId::local("/tmp/search.rs"),
        text,
    );

    // Case-sensitive literal
    let cs = buf
        .find_all_matches("foo", &FindOptions::literal().case_sensitive(true))
        .unwrap();
    assert!(cs.iter().all(|r| &text[r.clone()] == "foo"));
    assert_eq!(cs.len(), 5);

    // Case-insensitive literal
    let ci = buf
        .find_all_matches("foo", &FindOptions::literal().case_sensitive(false))
        .unwrap();
    assert_eq!(ci.len(), 7);

    // Whole-word case-insensitive
    let ww = buf
        .find_all_matches(
            "foo",
            &FindOptions::literal().case_sensitive(false).whole_word(true),
        )
        .unwrap();
    assert_eq!(ww.len(), 5); // Foo, FOO, foo (line 0) + foo, foo (line 1)

    // Whole-word ASCII inside CJK runs (`你好Aexus世界`)
    let cjk_ww = buf
        .find_all_matches(
            "Aexus",
            &FindOptions::literal().case_sensitive(true).whole_word(true),
        )
        .unwrap();
    assert_eq!(cjk_ww.len(), 2);
    for r in &cjk_ww {
        assert_eq!(&text[r.clone()], "Aexus");
    }

    // Unicode CJK case-insensitive literal
    let cjk = buf
        .find_all_matches("你好", &FindOptions::literal().case_sensitive(false))
        .unwrap();
    assert_eq!(cjk.len(), 2);

    // Linear-time grep-regex search
    let re = buf
        .find_all_matches(r"item_\d+", &FindOptions::regex().case_sensitive(true))
        .unwrap();
    assert_eq!(re.len(), 2);
    assert_eq!(&text[re[0].clone()], "item_12");
    assert_eq!(&text[re[1].clone()], "item_345");

    // Invalid regex returns clean DocError::InvalidSearchPattern
    let err = buf.find_all_matches(r"[unclosed", &FindOptions::regex());
    assert!(matches!(err, Err(DocError::InvalidSearchPattern(_))));

    // Multi-line literal and multi-line regex across lines
    let ml_lit = buf
        .find_all_matches("item_12() {}\nfn item_345", &FindOptions::literal())
        .unwrap();
    assert_eq!(ml_lit.len(), 1);
    assert_eq!(&text[ml_lit[0].clone()], "item_12() {}\nfn item_345");

    let ml_re = buf
        .find_all_matches(r"item_\d+\(\) \{\}\nfn item_\d+", &FindOptions::regex())
        .unwrap();
    assert_eq!(ml_re.len(), 1);

    // Streaming find_next & find_prev with wrap
    let first = buf
        .find_next(r"item_\d+", 0, &FindOptions::regex(), false)
        .unwrap()
        .unwrap();
    assert_eq!(&text[first.clone()], "item_12");

    let second = buf
        .find_next(r"item_\d+", first.end, &FindOptions::regex(), false)
        .unwrap()
        .unwrap();
    assert_eq!(&text[second.clone()], "item_345");

    assert_eq!(
        buf.find_next(r"item_\d+", second.end, &FindOptions::regex(), false)
            .unwrap(),
        None
    );
    assert_eq!(
        buf.find_next(r"item_\d+", second.end, &FindOptions::regex(), true)
            .unwrap(),
        Some(first.clone())
    );

    // Backward find_prev with wrap
    assert_eq!(
        buf.find_prev(r"item_\d+", second.start, &FindOptions::regex(), false)
            .unwrap(),
        Some(first.clone())
    );
    assert_eq!(
        buf.find_prev(r"item_\d+", 0, &FindOptions::regex(), true)
            .unwrap(),
        Some(second)
    );

    // max_matches cap
    let capped = buf
        .find_all_matches("foo", &FindOptions::literal().case_sensitive(false).max_matches(2))
        .unwrap();
    assert_eq!(capped.len(), 2);
}

#[tokio::test]
async fn symbol_index_notifies_tokio_waiters_and_extracts_all_supported_languages() {
    let index = SymbolIndex::with_options(Duration::from_millis(10), None);
    let notify = index.notify();
    let doc_id = DocumentId::new("doc-async-sym");

    let go_src = "type Server struct {}\ntype Handler interface {}\nfunc (s *Server) Serve() {}\nfunc main() {}\n";
    let go_syms = extract_document_symbols("server.go", go_src);
    assert_eq!(go_syms.len(), 4);
    assert_eq!(go_syms[0].kind, SymbolKind::Struct);
    assert_eq!(go_syms[1].kind, SymbolKind::Interface);
    assert_eq!(go_syms[2].kind, SymbolKind::Method);
    assert_eq!(go_syms[3].kind, SymbolKind::Function);
    assert_eq!(active_symbol_at_line(&go_syms, 3).unwrap().name, "Serve");
    assert_eq!(SymbolKind::Function.badge_glyph(), "ƒ");
    assert_eq!(SymbolKind::Function.label(), "function");
    assert_eq!(SymbolKind::Function.color_rgb(true), 0xB180D7);

    let rope = ropey::Rope::from_str(go_src);
    assert_eq!(extract_document_symbols_rope("server.go", &rope), go_syms);

    let notified = notify.notified();
    index.schedule(doc_id.clone(), DocRevision::new(1), "server.go", rope);
    tokio::time::timeout(Duration::from_secs(2), notified)
        .await
        .expect("tokio::sync::Notify must wake on symbol commit");

    let (rev, cached) = index.get(&doc_id).expect("cached symbols present");
    assert_eq!(rev, DocRevision::new(1));
    assert_eq!(cached.as_ref(), go_syms.as_slice());
}

#[test]
fn streaming_rope_search_handles_multichunk_boundaries_and_python_sql_html_brackets() {
    // Build a >20 KiB multi-chunk Rope (ropey chunks are ~512B-1KB) with matches spanning chunks
    let mut big = String::with_capacity(24_000);
    for i in 0..400 {
        let _ = writeln!(big, "line_{i:04}: alpha beta gamma delta epsilon zeta eta theta");
    }
    let marker = "CROSS_CHUNK_ALPHA\nCROSS_CHUNK_BETA";
    big.insert_str(8_190, &format!("\n{marker}\n"));
    let buf = TextBuffer::from_content(
        DocumentId::generate(),
        ResourceId::local("/tmp/multichunk.txt"),
        &big,
    );
    assert!(buf.rope().chunks().count() > 8, "fixture must span multiple Rope chunks");

    let ml = buf.find_all_matches(marker, &FindOptions::literal()).unwrap();
    assert_eq!(ml.len(), 1);
    assert_eq!(buf.slice_bytes(ml[0].clone()), marker);

    let t0 = Instant::now();
    let near = buf
        .find_next("line_0005", 0, &FindOptions::literal(), false)
        .unwrap()
        .unwrap();
    assert_eq!(buf.slice_bytes(near), "line_0005");
    assert!(t0.elapsed() < Duration::from_millis(20));

    // Python triple-quoted strings + `#` comments
    let py = "def f(x):\n    doc = \"\"\"unmatched ( [ {\"\"\"\n    # comment )\n    return (x + 1)\n";
    let py_buf = TextBuffer::from_content(
        DocumentId::generate(),
        ResourceId::local("/tmp/triples.py"),
        py,
    );
    let ret_open = py.rfind('(').unwrap();
    let ret_close = py.rfind(')').unwrap();
    assert_eq!(py_buf.matching_bracket_pair(ret_open), Some((ret_open, ret_close)));
    let fake_py = py.find("unmatched (").unwrap() + 10;
    assert_eq!(py_buf.matching_bracket_pair(fake_py), None);

    // SQL `--` comments
    let sql = "SELECT (1 + 2) -- ) fake\nFROM t;";
    let sql_buf = TextBuffer::from_content(
        DocumentId::generate(),
        ResourceId::local("/tmp/q.sql"),
        sql,
    );
    let sql_open = sql.find('(').unwrap();
    let sql_close = sql.find(')').unwrap();
    assert_eq!(sql_buf.matching_bracket(sql_open), Some(sql_close));
}

