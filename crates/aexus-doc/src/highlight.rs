use std::collections::HashMap;
use std::ops::Range;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock, mpsc};
use std::time::{Duration, Instant};

use aexus_contract::{DocRevision, DocumentId};
use ropey::Rope;
use serde::{Deserialize, Serialize};
use tree_sitter::{Language, Node, Parser};

/// Semantic syntax highlight scope aligned with `aexus-design` token palettes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HighlightScope {
    Keyword,
    String,
    Type,
    Function,
    Comment,
    Number,
    Operator,
    Property,
    Constant,
    Punctuation,
    Variable,
    Attribute,
    Heading,
    Emphasis,
    Strong,
    Link,
    Code,
}

/// A non-overlapping syntax highlight span in UTF-8 byte coordinates of the normalized buffer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HighlightSpan {
    pub byte_range: Range<usize>,
    pub scope: HighlightScope,
}

/// Supported tree-sitter languages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyntaxLanguage {
    Rust,
    TypeScript,
    Tsx,
    JavaScript,
    Jsx,
    Json,
    Python,
    Markdown,
}

impl SyntaxLanguage {
    /// Detect language from a file path's extension (case-insensitive).
    pub fn from_path(path: &str) -> Option<Self> {
        let ext = Path::new(path).extension()?.to_str()?;
        Self::from_extension(ext)
    }

    /// Detect language from a file extension (without leading dot, case-insensitive).
    pub fn from_extension(ext: &str) -> Option<Self> {
        match ext.to_ascii_lowercase().as_str() {
            "rs" => Some(Self::Rust),
            "ts" | "mts" | "cts" => Some(Self::TypeScript),
            "tsx" => Some(Self::Tsx),
            "js" | "mjs" | "cjs" => Some(Self::JavaScript),
            "jsx" => Some(Self::Jsx),
            "json" | "jsonc" => Some(Self::Json),
            "py" | "pyi" => Some(Self::Python),
            "md" | "markdown" => Some(Self::Markdown),
            _ => None,
        }
    }

    pub fn language_id(self) -> &'static str {
        match self {
            Self::Rust => "rust",
            Self::TypeScript => "typescript",
            Self::Tsx => "tsx",
            Self::JavaScript => "javascript",
            Self::Jsx => "jsx",
            Self::Json => "json",
            Self::Python => "python",
            Self::Markdown => "markdown",
        }
    }

    pub fn ts_language(self) -> Language {
        match self {
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
            Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Self::JavaScript | Self::Jsx => tree_sitter_javascript::LANGUAGE.into(),
            Self::Json => tree_sitter_json::LANGUAGE.into(),
            Self::Python => tree_sitter_python::LANGUAGE.into(),
            Self::Markdown => tree_sitter_md::LANGUAGE.into(),
        }
    }
}

/// Compute byte offsets of the start of each line in `source` (normalized `\n`).
fn compute_line_starts(source: &str) -> Vec<usize> {
    let mut starts = Vec::with_capacity(64);
    starts.push(0);
    for (idx, b) in source.bytes().enumerate() {
        if b == b'\n' {
            starts.push(idx + 1);
        }
    }
    starts
}

/// Synchronously highlight `source` using `tree-sitter`, returning sorted, non-overlapping spans.
pub fn highlight_sync(language: SyntaxLanguage, source: &str) -> Vec<HighlightSpan> {
    let mut parser = Parser::new();
    if parser.set_language(&language.ts_language()).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(source, None) else {
        return Vec::new();
    };

    let mut spans = Vec::new();
    if language == SyntaxLanguage::Markdown {
        let mut inline_parser = Parser::new();
        let _ = inline_parser.set_language(&tree_sitter_md::INLINE_LANGUAGE.into());
        collect_markdown_spans(tree.root_node(), source, &mut inline_parser, &mut spans);
    } else {
        collect_code_spans(language, tree.root_node(), source, &mut spans);
    }

    normalize_spans(&mut spans);
    spans
}

/// Ensure spans are sorted by `start` and non-overlapping (keeping first/most specific span).
fn normalize_spans(spans: &mut Vec<HighlightSpan>) {
    spans.retain(|s| s.byte_range.start < s.byte_range.end);
    spans.sort_by(|a, b| {
        a.byte_range
            .start
            .cmp(&b.byte_range.start)
            .then_with(|| a.byte_range.end.cmp(&b.byte_range.end))
    });
    let mut out: Vec<HighlightSpan> = Vec::with_capacity(spans.len());
    for span in spans.drain(..) {
        if let Some(prev) = out.last()
            && span.byte_range.start < prev.byte_range.end {
                continue;
            }
        out.push(span);
    }
    *spans = out;
}

fn collect_markdown_spans(
    root: Node<'_>,
    source: &str,
    inline_parser: &mut Parser,
    spans: &mut Vec<HighlightSpan>,
) {
    let mut cursor = root.walk();
    let mut visited_children = false;

    loop {
        let node = cursor.node();
        if !visited_children {
            let kind = node.kind();
            match kind {
                "atx_heading" | "setext_heading" => {
                    spans.push(HighlightSpan {
                        byte_range: node.byte_range(),
                        scope: HighlightScope::Heading,
                    });
                    // Do not descend into heading children so whole heading has uniform scope.
                    visited_children = true;
                    continue;
                }
                "fenced_code_block" | "indented_code_block" => {
                    spans.push(HighlightSpan {
                        byte_range: node.byte_range(),
                        scope: HighlightScope::Code,
                    });
                    visited_children = true;
                    continue;
                }
                "thematic_break" | "list_marker_minus" | "list_marker_plus" | "list_marker_star"
                | "list_marker_dot" | "block_quote_marker" => {
                    spans.push(HighlightSpan {
                        byte_range: node.byte_range(),
                        scope: HighlightScope::Punctuation,
                    });
                    visited_children = true;
                    continue;
                }
                "inline" => {
                    let base = node.start_byte();
                    if let Some(slice) = source.get(node.byte_range())
                        && let Some(inline_tree) = inline_parser.parse(slice, None) {
                            collect_markdown_inline_spans(inline_tree.root_node(), base, spans);
                        }
                    visited_children = true;
                    continue;
                }
                _ => {}
            }

            if cursor.goto_first_child() {
                continue;
            }
        }

        if cursor.goto_next_sibling() {
            visited_children = false;
        } else if cursor.goto_parent() {
            visited_children = true;
        } else {
            break;
        }
    }
}

fn collect_markdown_inline_spans(root: Node<'_>, base_offset: usize, spans: &mut Vec<HighlightSpan>) {
    let mut cursor = root.walk();
    let mut visited_children = false;

    loop {
        let node = cursor.node();
        if !visited_children {
            let scope = match node.kind() {
                "code_span" => Some(HighlightScope::Code),
                "strong_emphasis" => Some(HighlightScope::Strong),
                "emphasis" => Some(HighlightScope::Emphasis),
                "link_destination" | "uri_autolink" | "email_autolink" => {
                    Some(HighlightScope::Link)
                }
                _ => None,
            };
            if let Some(scope) = scope {
                let r = node.byte_range();
                spans.push(HighlightSpan {
                    byte_range: (base_offset + r.start)..(base_offset + r.end),
                    scope,
                });
                visited_children = true;
                continue;
            }
            if cursor.goto_first_child() {
                continue;
            }
        }

        if cursor.goto_next_sibling() {
            visited_children = false;
        } else if cursor.goto_parent() {
            visited_children = true;
        } else {
            break;
        }
    }
}

fn collect_code_spans(
    language: SyntaxLanguage,
    root: Node<'_>,
    source: &str,
    spans: &mut Vec<HighlightSpan>,
) {
    let mut cursor = root.walk();
    let mut visited_children = false;

    loop {
        let node = cursor.node();
        if !visited_children {
            // Check whole-subtree atomic scopes first (comments, strings, attributes)
            if let Some(atomic_scope) = classify_atomic_node(language, node) {
                spans.push(HighlightSpan {
                    byte_range: node.byte_range(),
                    scope: atomic_scope,
                });
                visited_children = true;
                continue;
            }

            if node.child_count() == 0 {
                if let Some(scope) = classify_leaf_node(language, node, source) {
                    spans.push(HighlightSpan {
                        byte_range: node.byte_range(),
                        scope,
                    });
                }
                visited_children = true;
                continue;
            }

            if cursor.goto_first_child() {
                continue;
            }
        }

        if cursor.goto_next_sibling() {
            visited_children = false;
        } else if cursor.goto_parent() {
            visited_children = true;
        } else {
            break;
        }
    }
}

fn classify_atomic_node(language: SyntaxLanguage, node: Node<'_>) -> Option<HighlightScope> {
    let kind = node.kind();
    match kind {
        "line_comment" | "block_comment" | "comment" => return Some(HighlightScope::Comment),
        "string_literal"
        | "raw_string_literal"
        | "char_literal"
        | "template_string"
        | "regex" => return Some(HighlightScope::String),
        "attribute_item" | "inner_attribute_item" | "decorator" => {
            return Some(HighlightScope::Attribute);
        }
        "predefined_type" | "primitive_type" | "type_identifier" => {
            return Some(HighlightScope::Type);
        }
        _ => {}
    }

    if kind == "string" {
        if language == SyntaxLanguage::Json
            && let Some(parent) = node.parent()
                && parent.kind() == "pair"
                    && let Some(key_node) = parent.child_by_field_name("key")
                        && key_node.id() == node.id() {
                            return Some(HighlightScope::Property);
                        }
        return Some(HighlightScope::String);
    }

    None
}

fn classify_leaf_node(
    language: SyntaxLanguage,
    node: Node<'_>,
    source: &str,
) -> Option<HighlightScope> {
    let kind = node.kind();
    let text = source.get(node.byte_range()).unwrap_or("");
    if text.trim().is_empty() {
        return None;
    }

    // Literals & primitives
    match kind {
        "integer_literal" | "float_literal" | "number" | "integer" | "float" => {
            return Some(HighlightScope::Number);
        }
        "boolean_literal" | "true" | "false" | "null" | "none" | "undefined" => {
            return Some(HighlightScope::Constant);
        }
        "type_identifier" | "primitive_type" | "predefined_type" => {
            return Some(HighlightScope::Type);
        }
        "property_identifier" | "field_identifier" | "shorthand_property_identifier" => {
            return Some(HighlightScope::Property);
        }
        "lifetime" | "label" => {
            return Some(HighlightScope::Attribute);
        }
        _ => {}
    }

    // Context-aware identifier classification
    if matches!(
        kind,
        "identifier" | "shorthand_property_identifier_pattern" | "metavariable"
    ) {
        if let Some(parent) = node.parent() {
            let pkind = parent.kind();
            if matches!(
                pkind,
                "function_item"
                    | "function_declaration"
                    | "function_definition"
                    | "method_definition"
                    | "function_signature"
            )
                && parent
                    .child_by_field_name("name")
                    .is_some_and(|n| n.id() == node.id())
                {
                    return Some(HighlightScope::Function);
                }
            if matches!(pkind, "call_expression" | "call" | "macro_invocation")
                && parent
                    .child_by_field_name("function")
                    .or_else(|| parent.child_by_field_name("macro"))
                    .is_some_and(|n| n.id() == node.id())
                {
                    return Some(HighlightScope::Function);
                }
            if (pkind == "scoped_identifier" || pkind == "member_expression" || pkind == "attribute")
                && let Some(gp) = parent.parent()
                    && matches!(gp.kind(), "call_expression" | "call")
                        && gp
                            .child_by_field_name("function")
                            .is_some_and(|n| n.id() == parent.id())
                    {
                        return Some(HighlightScope::Function);
                    }
            if matches!(pkind, "class_definition" | "class_declaration")
                && parent
                    .child_by_field_name("name")
                    .is_some_and(|n| n.id() == node.id())
            {
                return Some(HighlightScope::Type);
            }
        }

        // Upper-case constants or PascalCase types heuristic
        if text.len() > 1 && text.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_') {
            return Some(HighlightScope::Constant);
        }
        if matches!(
            language,
            SyntaxLanguage::Rust | SyntaxLanguage::TypeScript | SyntaxLanguage::Tsx | SyntaxLanguage::Python
        ) && text.starts_with(|c: char| c.is_ascii_uppercase())
        {
            return Some(HighlightScope::Type);
        }
        return Some(HighlightScope::Variable);
    }

    // Keywords vs operators vs punctuation for unnamed/keyword tokens
    if !node.is_named() {
        if is_keyword(language, text) {
            return Some(HighlightScope::Keyword);
        }
        if is_operator(text) {
            return Some(HighlightScope::Operator);
        }
        if is_punctuation(text) {
            return Some(HighlightScope::Punctuation);
        }
    }

    match kind {
        "self" | "super" | "crate" | "mutable_specifier" | "this" => Some(HighlightScope::Keyword),
        _ => None,
    }
}

fn is_keyword(language: SyntaxLanguage, text: &str) -> bool {
    match language {
        SyntaxLanguage::Rust => matches!(
            text,
            "as" | "async" | "await" | "break" | "const" | "continue" | "crate" | "dyn" | "else"
                | "enum" | "extern" | "fn" | "for" | "if" | "impl" | "in" | "let" | "loop"
                | "match" | "mod" | "move" | "mut" | "pub" | "ref" | "return" | "self" | "Self"
                | "static" | "struct" | "super" | "trait" | "type" | "unsafe" | "use" | "where"
                | "while"
        ),
        SyntaxLanguage::TypeScript
        | SyntaxLanguage::Tsx
        | SyntaxLanguage::JavaScript
        | SyntaxLanguage::Jsx => matches!(
            text,
            "async" | "await" | "break" | "case" | "catch" | "class" | "const" | "continue"
                | "debugger" | "default" | "delete" | "do" | "else" | "enum" | "export"
                | "extends" | "finally" | "for" | "from" | "function" | "if" | "implements"
                | "import" | "in" | "instanceof" | "interface" | "let" | "namespace" | "new"
                | "of" | "package" | "private" | "protected" | "public" | "readonly" | "return"
                | "static" | "super" | "switch" | "this" | "throw" | "try" | "type" | "typeof"
                | "var" | "void" | "while" | "with" | "yield"
        ),
        SyntaxLanguage::Python => matches!(
            text,
            "and" | "as" | "assert" | "async" | "await" | "break" | "class" | "continue" | "def"
                | "del" | "elif" | "else" | "except" | "finally" | "for" | "from" | "global"
                | "if" | "import" | "in" | "is" | "lambda" | "nonlocal" | "not" | "or" | "pass"
                | "raise" | "return" | "try" | "while" | "with" | "yield" | "match" | "case"
        ),
        SyntaxLanguage::Json | SyntaxLanguage::Markdown => false,
    }
}

fn is_operator(text: &str) -> bool {
    matches!(
        text,
        "+" | "-" | "*" | "/" | "%" | "=" | "==" | "!=" | "===" | "!==" | "<" | "<=" | ">" | ">="
            | "&&" | "||" | "!" | "&" | "|" | "^" | "~" | "<<" | ">>" | "=>" | "->" | "+=" | "-="
            | "*=" | "/=" | ".." | "..=" | "?" | "::"
    )
}

fn is_punctuation(text: &str) -> bool {
    matches!(
        text,
        "(" | ")" | "{" | "}" | "[" | "]" | "," | ";" | ":" | "."
    )
}

// -----------------------------------------------------------------------------
// Background Incremental SyntaxHighlighter with Stale-Revision Cancellation
// -----------------------------------------------------------------------------

enum HighlightSource {
    Text(String),
    Rope(Rope),
}

impl HighlightSource {
    fn into_string(self) -> String {
        match self {
            Self::Text(s) => s,
            Self::Rope(r) => r.to_string(),
        }
    }
}

struct HighlightRequest {
    doc_id: DocumentId,
    revision: DocRevision,
    language: SyntaxLanguage,
    source: HighlightSource,
}

#[derive(Debug, Default)]
struct DocHighlightState {
    latest_requested_revision: DocRevision,
    completed_revision: Option<DocRevision>,
    spans: Vec<HighlightSpan>,
    line_starts: Vec<usize>,
    total_bytes: usize,
}

/// Callback invoked whenever a background highlight job commits fresh spans.
pub type HighlightReadyCallback = Arc<dyn Fn(DocumentId, DocRevision) + Send + Sync>;

/// Thread-safe background `tree-sitter` syntax highlighter that automatically
/// cancels stale revisions and serves O(log N + visible_spans) viewport queries.
pub struct SyntaxHighlighter {
    tx: Mutex<Option<mpsc::Sender<HighlightRequest>>>,
    state: Arc<RwLock<HashMap<DocumentId, DocHighlightState>>>,
    ready_notify: Arc<(Mutex<u64>, Condvar)>,
    cancelled_count: Arc<AtomicU64>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl std::fmt::Debug for SyntaxHighlighter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyntaxHighlighter")
            .field("cancelled_count", &self.cancelled_count.load(Ordering::Relaxed))
            .finish()
    }
}

impl Default for SyntaxHighlighter {
    fn default() -> Self {
        Self::new()
    }
}

impl SyntaxHighlighter {
    pub fn new() -> Self {
        Self::with_callback(None)
    }

    pub fn with_callback(on_ready: Option<HighlightReadyCallback>) -> Self {
        let (tx, rx) = mpsc::channel::<HighlightRequest>();
        let state: Arc<RwLock<HashMap<DocumentId, DocHighlightState>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let ready_notify = Arc::new((Mutex::new(0u64), Condvar::new()));
        let cancelled_count = Arc::new(AtomicU64::new(0));

        let state_bg = Arc::clone(&state);
        let notify_bg = Arc::clone(&ready_notify);
        let cancelled_bg = Arc::clone(&cancelled_count);

        let handle = std::thread::Builder::new()
            .name("aexus-doc-highlighter".to_owned())
            .spawn(move || {
                Self::worker_loop(rx, state_bg, notify_bg, cancelled_bg, on_ready);
            })
            .expect("failed to spawn aexus-doc-highlighter thread");

        Self {
            tx: Mutex::new(Some(tx)),
            state,
            ready_notify,
            cancelled_count,
            worker: Mutex::new(Some(handle)),
        }
    }

    fn worker_loop(
        rx: mpsc::Receiver<HighlightRequest>,
        state: Arc<RwLock<HashMap<DocumentId, DocHighlightState>>>,
        ready_notify: Arc<(Mutex<u64>, Condvar)>,
        cancelled_count: Arc<AtomicU64>,
        on_ready: Option<HighlightReadyCallback>,
    ) {
        let mut parsers: HashMap<SyntaxLanguage, Parser> = HashMap::new();
        let mut md_inline_parser: Option<Parser> = None;

        while let Ok(first_req) = rx.recv() {
            // Coalesce burst updates already queued in the channel: keep only the latest
            // revision per document so obsolete intermediate revisions are cancelled before parsing.
            let mut batch: HashMap<DocumentId, HighlightRequest> = HashMap::new();
            batch.insert(first_req.doc_id.clone(), first_req);
            while let Ok(next_req) = rx.try_recv() {
                if let Some(prev) = batch.get(&next_req.doc_id) {
                    if next_req.revision >= prev.revision {
                        cancelled_count.fetch_add(1, Ordering::Relaxed);
                        batch.insert(next_req.doc_id.clone(), next_req);
                    } else {
                        cancelled_count.fetch_add(1, Ordering::Relaxed);
                    }
                } else {
                    batch.insert(next_req.doc_id.clone(), next_req);
                }
            }

            for (_doc_id, req) in batch {
                // Pre-parse stale check
                let is_stale_before = {
                    let guard = state.read().unwrap();
                    guard
                        .get(&req.doc_id)
                        .is_none_or(|s| req.revision < s.latest_requested_revision)
                };
                if is_stale_before {
                    cancelled_count.fetch_add(1, Ordering::Relaxed);
                    Self::bump_notify(&ready_notify);
                    continue;
                }

                // Materialize string only after passing stale checks (O(1) on edit thread via Rope clone).
                let text = req.source.into_string();

                // Parse using cached parser for this language
                let parser = parsers.entry(req.language).or_insert_with(|| {
                    let mut p = Parser::new();
                    let _ = p.set_language(&req.language.ts_language());
                    p
                });

                let spans = if let Some(tree) = parser.parse(&text, None) {
                    let mut out = Vec::new();
                    if req.language == SyntaxLanguage::Markdown {
                        let inline = md_inline_parser.get_or_insert_with(|| {
                            let mut p = Parser::new();
                            let _ = p.set_language(&tree_sitter_md::INLINE_LANGUAGE.into());
                            p
                        });
                        collect_markdown_spans(tree.root_node(), &text, inline, &mut out);
                    } else {
                        collect_code_spans(req.language, tree.root_node(), &text, &mut out);
                    }
                    normalize_spans(&mut out);
                    out
                } else {
                    Vec::new()
                };

                let line_starts = compute_line_starts(&text);
                let total_bytes = text.len();

                // Post-parse stale check: discard if a newer revision arrived while parsing
                let committed = {
                    let mut guard = state.write().unwrap();
                    match guard.get_mut(&req.doc_id) {
                        Some(doc_state) if doc_state.latest_requested_revision == req.revision => {
                            doc_state.completed_revision = Some(req.revision);
                            doc_state.spans = spans;
                            doc_state.line_starts = line_starts;
                            doc_state.total_bytes = total_bytes;
                            true
                        }
                        _ => {
                            cancelled_count.fetch_add(1, Ordering::Relaxed);
                            false
                        }
                    }
                };

                Self::bump_notify(&ready_notify);
                if committed
                    && let Some(cb) = &on_ready {
                        cb(req.doc_id, req.revision);
                    }
            }
        }
    }

    fn bump_notify(ready_notify: &(Mutex<u64>, Condvar)) {
        let (lock, cvar) = ready_notify;
        let mut seq = lock.lock().unwrap();
        *seq = seq.wrapping_add(1);
        cvar.notify_all();
    }

    /// Schedule background syntax highlighting for `(doc_id, revision)` from a `String`.
    /// Any older in-flight or queued revision for `doc_id` is automatically cancelled.
    /// If `revision` is older than an already-requested revision, it is immediately ignored.
    pub fn schedule(
        &self,
        doc_id: DocumentId,
        revision: DocRevision,
        language: SyntaxLanguage,
        text: String,
    ) {
        self.schedule_source(doc_id, revision, language, HighlightSource::Text(text));
    }

    /// Schedule background syntax highlighting using an O(1) cloned `ropey::Rope` snapshot,
    /// avoiding any full-document string allocation on the foreground edit thread.
    pub fn schedule_rope(
        &self,
        doc_id: DocumentId,
        revision: DocRevision,
        language: SyntaxLanguage,
        rope: Rope,
    ) {
        self.schedule_source(doc_id, revision, language, HighlightSource::Rope(rope));
    }

    fn schedule_source(
        &self,
        doc_id: DocumentId,
        revision: DocRevision,
        language: SyntaxLanguage,
        source: HighlightSource,
    ) {
        {
            let mut guard = self.state.write().unwrap();
            let entry = guard.entry(doc_id.clone()).or_default();
            if revision < entry.latest_requested_revision {
                self.cancelled_count.fetch_add(1, Ordering::Relaxed);
                return;
            }
            entry.latest_requested_revision = revision;
        }

        if let Some(tx) = self.tx.lock().unwrap().as_ref() {
            let _ = tx.send(HighlightRequest {
                doc_id,
                revision,
                language,
                source,
            });
        }
    }

    /// Remove cached highlight state for a closed document.
    pub fn remove(&self, doc_id: &DocumentId) {
        self.state.write().unwrap().remove(doc_id);
    }

    /// Return the latest revision whose highlights have been committed for `doc_id`.
    pub fn completed_revision(&self, doc_id: &DocumentId) -> Option<DocRevision> {
        self.state
            .read()
            .unwrap()
            .get(doc_id)
            .and_then(|s| s.completed_revision)
    }

    /// Return the highest revision requested for `doc_id`.
    pub fn latest_requested_revision(&self, doc_id: &DocumentId) -> Option<DocRevision> {
        self.state
            .read()
            .unwrap()
            .get(doc_id)
            .map(|s| s.latest_requested_revision)
    }

    /// Number of stale highlight revisions skipped or discarded.
    pub fn cancelled_count(&self) -> u64 {
        self.cancelled_count.load(Ordering::Relaxed)
    }

    /// Block up to `timeout` until `doc_id` reaches at least `target_revision` (returns `true` if reached).
    pub fn wait_for_revision(
        &self,
        doc_id: &DocumentId,
        target_revision: DocRevision,
        timeout: Duration,
    ) -> bool {
        let deadline = Instant::now() + timeout;
        let (lock, cvar) = &*self.ready_notify;
        let mut seq = lock.lock().unwrap();
        loop {
            if self
                .completed_revision(doc_id)
                .is_some_and(|r| r >= target_revision)
            {
                return true;
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (new_seq, wait_res) = cvar.wait_timeout(seq, deadline - now).unwrap();
            seq = new_seq;
            if wait_res.timed_out() {
                return self
                    .completed_revision(doc_id)
                    .is_some_and(|r| r >= target_revision);
            }
        }
    }

    /// Fast O(log N + visible_spans) viewport query returning all highlight spans overlapping
    /// `line_range` (`start_line..end_line`, 0-based).
    pub fn highlights_for_line_range(
        &self,
        doc_id: &DocumentId,
        line_range: Range<usize>,
    ) -> Vec<HighlightSpan> {
        if line_range.start >= line_range.end {
            return Vec::new();
        }
        let guard = self.state.read().unwrap();
        let Some(doc_state) = guard.get(doc_id) else {
            return Vec::new();
        };
        if doc_state.spans.is_empty() || doc_state.line_starts.is_empty() {
            return Vec::new();
        }

        let start_byte = match doc_state.line_starts.get(line_range.start) {
            Some(&b) => b,
            None => return Vec::new(),
        };
        let end_byte = doc_state
            .line_starts
            .get(line_range.end)
            .copied()
            .unwrap_or(doc_state.total_bytes);

        if start_byte >= end_byte {
            return Vec::new();
        }

        let first_idx = doc_state
            .spans
            .partition_point(|span| span.byte_range.end <= start_byte);

        let mut out = Vec::new();
        for span in &doc_state.spans[first_idx..] {
            if span.byte_range.start >= end_byte {
                break;
            }
            out.push(span.clone());
        }
        out
    }

    /// Return all stored highlight spans for `doc_id`.
    pub fn all_highlights(&self, doc_id: &DocumentId) -> Vec<HighlightSpan> {
        self.state
            .read()
            .unwrap()
            .get(doc_id)
            .map(|s| s.spans.clone())
            .unwrap_or_default()
    }
}

impl Drop for SyntaxHighlighter {
    fn drop(&mut self) {
        if let Ok(mut tx_guard) = self.tx.lock() {
            tx_guard.take();
        }
        if let Ok(mut worker_guard) = self.worker.lock()
            && let Some(handle) = worker_guard.take() {
                let _ = handle.join();
            }
    }
}
