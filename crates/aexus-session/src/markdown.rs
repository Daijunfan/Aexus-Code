use std::ops::Range;
use std::sync::Arc;

use pulldown_cmark::{CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};

/// Structured top-level Markdown block produced by `IncrementalMarkdownProjector`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MarkdownBlockKind {
    Paragraph {
        text: String,
    },
    Heading {
        level: u8,
        text: String,
    },
    CodeBlock {
        lang: Option<String>,
        code: String,
        closed: bool,
    },
    List {
        ordered: bool,
        start: Option<u64>,
        items: Vec<String>,
    },
    Quote {
        text: String,
    },
    ThematicBreak,
}

/// Immutable block with a stable `block_id` for 0-jump virtualized rendering and cross-block selection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkdownBlock {
    pub block_id: u64,
    pub kind: MarkdownBlockKind,
    pub raw_source: String,
    pub byte_range: Range<usize>,
}

/// 0-jump incremental Markdown block projector (Structural Fix #5).
///
/// As streaming assistant text deltas arrive, ONLY the active tail slice is re-parsed with
/// `pulldown-cmark`. Once a top-level block is closed and followed by a subsequent block,
/// it is frozen into `finalized: Vec<Arc<MarkdownBlock>>` with a stable `block_id` and is
/// never re-parsed or re-allocated.
#[derive(Debug, Default)]
pub struct IncrementalMarkdownProjector {
    buffer: String,
    finalized: Vec<Arc<MarkdownBlock>>,
    active_tail: Vec<Arc<MarkdownBlock>>,
    finalized_end_byte: usize,
    next_block_id: u64,
    /// Stable `block_id` assigned to the first block in `active_tail` so it does not flicker
    /// as deltas stream into it.
    tail_head_block_id: Option<u64>,
}

impl IncrementalMarkdownProjector {
    pub fn new() -> Self {
        Self {
            buffer: String::new(),
            finalized: Vec::new(),
            active_tail: Vec::new(),
            finalized_end_byte: 0,
            next_block_id: 1,
            tail_head_block_id: None,
        }
    }

    /// Appends a streaming text delta and incrementally updates ONLY the active tail blocks.
    pub fn push_delta(&mut self, delta: &str) {
        if delta.is_empty() {
            return;
        }
        self.buffer.push_str(delta);
        self.reparse_tail(false);
    }

    /// Marks the stream complete and freezes all remaining tail blocks into `finalized`.
    pub fn finalize(&mut self) {
        self.reparse_tail(true);
    }

    /// Resets the projector for a new assistant turn.
    pub fn reset(&mut self) {
        self.buffer.clear();
        self.finalized.clear();
        self.active_tail.clear();
        self.finalized_end_byte = 0;
        self.tail_head_block_id = None;
    }

    /// Returns all projected blocks (`finalized` + `active_tail`) in document order.
    pub fn blocks(&self) -> Vec<Arc<MarkdownBlock>> {
        let mut out = Vec::with_capacity(self.finalized.len() + self.active_tail.len());
        out.extend(self.finalized.iter().cloned());
        out.extend(self.active_tail.iter().cloned());
        out
    }

    /// Returns only the immutable finalized historical blocks.
    pub fn finalized_blocks(&self) -> &[Arc<MarkdownBlock>] {
        &self.finalized
    }

    /// Returns the currently streaming tail block(s).
    pub fn active_tail_blocks(&self) -> &[Arc<MarkdownBlock>] {
        &self.active_tail
    }

    /// Full accumulated raw markdown text so far.
    pub fn raw_text(&self) -> &str {
        &self.buffer
    }

    fn alloc_block_id(&mut self) -> u64 {
        let id = self.next_block_id;
        self.next_block_id = self.next_block_id.saturating_add(1);
        id
    }

    fn reparse_tail(&mut self, is_final: bool) {
        let tail_slice = &self.buffer[self.finalized_end_byte..];
        let parsed = parse_top_level_blocks(tail_slice, self.finalized_end_byte);

        if parsed.is_empty() {
            self.active_tail.clear();
            return;
        }

        if is_final {
            let mut first_id = self.tail_head_block_id.take();
            for p in parsed {
                let block_id = first_id.take().unwrap_or_else(|| self.alloc_block_id());
                self.finalized_end_byte = p.byte_range.end;
                self.finalized.push(Arc::new(MarkdownBlock {
                    block_id,
                    kind: p.kind,
                    raw_source: p.raw_source,
                    byte_range: p.byte_range,
                }));
            }
            self.active_tail.clear();
            return;
        }

        // Determine how many leading blocks in `parsed` are safely finalized:
        // Any block followed by another block is finalized, provided it is not an unclosed code fence.
        let finalize_count = if parsed.len() >= 2 {
            let mut count = 0;
            for p in &parsed[..parsed.len() - 1] {
                if let MarkdownBlockKind::CodeBlock { closed: false, .. } = p.kind {
                    break;
                }
                count += 1;
            }
            count
        } else {
            0
        };

        let mut iter = parsed.into_iter();
        let mut head_id = self.tail_head_block_id.take();

        for _ in 0..finalize_count {
            if let Some(p) = iter.next() {
                let block_id = head_id.take().unwrap_or_else(|| self.alloc_block_id());
                self.finalized_end_byte = p.byte_range.end;
                self.finalized.push(Arc::new(MarkdownBlock {
                    block_id,
                    kind: p.kind,
                    raw_source: p.raw_source,
                    byte_range: p.byte_range,
                }));
            }
        }

        self.active_tail.clear();
        for (idx, p) in iter.enumerate() {
            let block_id = if idx == 0 {
                let id = head_id.take().unwrap_or_else(|| self.alloc_block_id());
                self.tail_head_block_id = Some(id);
                id
            } else {
                // Secondary tail block (rare, e.g., if previous was unclosed fence)
                self.next_block_id + (idx as u64)
            };
            self.active_tail.push(Arc::new(MarkdownBlock {
                block_id,
                kind: p.kind,
                raw_source: p.raw_source,
                byte_range: p.byte_range,
            }));
        }
    }
}

struct ParsedBlock {
    kind: MarkdownBlockKind,
    raw_source: String,
    byte_range: Range<usize>,
}

enum ActiveBuilder {
    Paragraph {
        text: String,
        start: usize,
    },
    Heading {
        level: u8,
        text: String,
        start: usize,
    },
    CodeBlock {
        lang: Option<String>,
        code: String,
        start: usize,
    },
    List {
        ordered: bool,
        start_num: Option<u64>,
        items: Vec<String>,
        current_item: Option<String>,
        start: usize,
        depth: usize,
    },
    Quote {
        text: String,
        start: usize,
        depth: usize,
    },
}

fn parse_top_level_blocks(input: &str, base_offset: usize) -> Vec<ParsedBlock> {
    let options =
        Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    let parser = Parser::new_ext(input, options).into_offset_iter();

    let mut out = Vec::new();
    let mut active: Option<ActiveBuilder> = None;

    for (event, range) in parser {
        match event {
            Event::Start(tag) => match (&mut active, tag) {
                (None, Tag::Paragraph) => {
                    active = Some(ActiveBuilder::Paragraph {
                        text: String::new(),
                        start: range.start,
                    });
                }
                (None, Tag::Heading { level, .. }) => {
                    active = Some(ActiveBuilder::Heading {
                        level: heading_level_to_u8(level),
                        text: String::new(),
                        start: range.start,
                    });
                }
                (None, Tag::CodeBlock(kind)) => {
                    let lang = match kind {
                        CodeBlockKind::Fenced(info) => {
                            let s = info.split_whitespace().next().unwrap_or("").trim();
                            if s.is_empty() {
                                None
                            } else {
                                Some(s.to_owned())
                            }
                        }
                        CodeBlockKind::Indented => None,
                    };
                    active = Some(ActiveBuilder::CodeBlock {
                        lang,
                        code: String::new(),
                        start: range.start,
                    });
                }
                (None, Tag::List(start_num)) => {
                    active = Some(ActiveBuilder::List {
                        ordered: start_num.is_some(),
                        start_num,
                        items: Vec::new(),
                        current_item: None,
                        start: range.start,
                        depth: 1,
                    });
                }
                (Some(ActiveBuilder::List { depth, .. }), Tag::List(_)) => {
                    *depth += 1;
                }
                (
                    Some(ActiveBuilder::List {
                        current_item,
                        depth,
                        ..
                    }),
                    Tag::Item,
                ) => {
                    if *depth == 1 {
                        *current_item = Some(String::new());
                    } else if let Some(item) = current_item.as_mut()
                        && !item.is_empty()
                    {
                        item.push('\n');
                    }
                }
                (None, Tag::BlockQuote(_)) => {
                    active = Some(ActiveBuilder::Quote {
                        text: String::new(),
                        start: range.start,
                        depth: 1,
                    });
                }
                (Some(ActiveBuilder::Quote { depth, .. }), Tag::BlockQuote(_)) => {
                    *depth += 1;
                }
                _ => {}
            },
            Event::End(tag_end) => match (&mut active, tag_end) {
                (Some(ActiveBuilder::Paragraph { .. }), TagEnd::Paragraph) => {
                    if let Some(ActiveBuilder::Paragraph { text, start }) = active.take() {
                        let raw = input.get(start..range.end).unwrap_or("").to_owned();
                        out.push(ParsedBlock {
                            kind: MarkdownBlockKind::Paragraph { text },
                            raw_source: raw,
                            byte_range: (base_offset + start)..(base_offset + range.end),
                        });
                    }
                }
                (Some(ActiveBuilder::Heading { .. }), TagEnd::Heading(_)) => {
                    if let Some(ActiveBuilder::Heading { level, text, start }) = active.take() {
                        let raw = input.get(start..range.end).unwrap_or("").to_owned();
                        out.push(ParsedBlock {
                            kind: MarkdownBlockKind::Heading { level, text },
                            raw_source: raw,
                            byte_range: (base_offset + start)..(base_offset + range.end),
                        });
                    }
                }
                (Some(ActiveBuilder::CodeBlock { .. }), TagEnd::CodeBlock) => {
                    if let Some(ActiveBuilder::CodeBlock { lang, code, start }) = active.take() {
                        let raw = input.get(start..range.end).unwrap_or("").to_owned();
                        let closed = is_code_block_closed(&raw);
                        out.push(ParsedBlock {
                            kind: MarkdownBlockKind::CodeBlock { lang, code, closed },
                            raw_source: raw,
                            byte_range: (base_offset + start)..(base_offset + range.end),
                        });
                    }
                }
                (
                    Some(ActiveBuilder::List {
                        items,
                        current_item,
                        depth,
                        ..
                    }),
                    TagEnd::Item,
                ) => {
                    if *depth == 1
                        && let Some(item) = current_item.take()
                    {
                        items.push(item.trim().to_owned());
                    }
                }
                (Some(ActiveBuilder::List { depth, .. }), TagEnd::List(_)) => {
                    *depth -= 1;
                    if *depth == 0
                        && let Some(ActiveBuilder::List {
                            ordered,
                            start_num,
                            items,
                            start,
                            ..
                        }) = active.take()
                    {
                        let raw = input.get(start..range.end).unwrap_or("").to_owned();
                        out.push(ParsedBlock {
                            kind: MarkdownBlockKind::List {
                                ordered,
                                start: start_num,
                                items,
                            },
                            raw_source: raw,
                            byte_range: (base_offset + start)..(base_offset + range.end),
                        });
                    }
                }
                (Some(ActiveBuilder::Quote { depth, .. }), TagEnd::BlockQuote(_)) => {
                    *depth -= 1;
                    if *depth == 0
                        && let Some(ActiveBuilder::Quote { text, start, .. }) = active.take()
                    {
                        let raw = input.get(start..range.end).unwrap_or("").to_owned();
                        out.push(ParsedBlock {
                            kind: MarkdownBlockKind::Quote {
                                text: text.trim().to_owned(),
                            },
                            raw_source: raw,
                            byte_range: (base_offset + start)..(base_offset + range.end),
                        });
                    }
                }
                (Some(ActiveBuilder::Quote { text, .. }), TagEnd::Paragraph)
                    if !text.is_empty() && !text.ends_with('\n') =>
                {
                    text.push('\n');
                }
                _ => {}
            },
            Event::Rule if active.is_none() => {
                let raw = input.get(range.start..range.end).unwrap_or("---").to_owned();
                out.push(ParsedBlock {
                    kind: MarkdownBlockKind::ThematicBreak,
                    raw_source: raw,
                    byte_range: (base_offset + range.start)..(base_offset + range.end),
                });
            }
            Event::Text(t) => append_text(&mut active, &t),
            Event::Code(c) => {
                let inline = format!("`{c}`");
                append_text(&mut active, &inline);
            }
            Event::SoftBreak => append_text(&mut active, "\n"),
            Event::HardBreak => append_text(&mut active, "\n"),
            Event::Html(h) | Event::InlineHtml(h) => append_text(&mut active, &h),
            _ => {}
        }
    }

    out
}

fn append_text(active: &mut Option<ActiveBuilder>, s: &str) {
    match active {
        Some(ActiveBuilder::Paragraph { text, .. })
        | Some(ActiveBuilder::Heading { text, .. })
        | Some(ActiveBuilder::Quote { text, .. }) => text.push_str(s),
        Some(ActiveBuilder::CodeBlock { code, .. }) => code.push_str(s),
        Some(ActiveBuilder::List { current_item, .. }) => {
            if let Some(item) = current_item.as_mut() {
                item.push_str(s);
            }
        }
        None => {}
    }
}

fn heading_level_to_u8(level: HeadingLevel) -> u8 {
    match level {
        HeadingLevel::H1 => 1,
        HeadingLevel::H2 => 2,
        HeadingLevel::H3 => 3,
        HeadingLevel::H4 => 4,
        HeadingLevel::H5 => 5,
        HeadingLevel::H6 => 6,
    }
}

/// Checks whether a fenced code block has its closing fence line in `raw`.
fn is_code_block_closed(raw: &str) -> bool {
    let mut lines = raw.lines();
    let Some(first) = lines.next() else {
        return true;
    };
    let trimmed_first = first.trim_start();
    let fence_char = if trimmed_first.starts_with("```") {
        '`'
    } else if trimmed_first.starts_with("~~~") {
        '~'
    } else {
        // Indented code block
        return true;
    };
    let fence_len = trimmed_first
        .chars()
        .take_while(|&c| c == fence_char)
        .count();

    for line in lines {
        let t = line.trim();
        if t.len() >= fence_len && t.chars().all(|c| c == fence_char) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incremental_projector_keeps_finalized_arc_blocks_immutable_and_stable() {
        let mut proj = IncrementalMarkdownProjector::new();

        proj.push_delta("# Title\n\nFirst paragraph");
        let snap1 = proj.blocks();
        assert_eq!(snap1.len(), 2);
        assert_eq!(proj.finalized_blocks().len(), 1);
        let heading_arc_1 = Arc::clone(&snap1[0]);
        let para_id_1 = snap1[1].block_id;
        assert_eq!(
            heading_arc_1.kind,
            MarkdownBlockKind::Heading {
                level: 1,
                text: "Title".to_owned()
            }
        );

        // Stream more text into the active paragraph — heading Arc MUST be pointer-equal and para block_id stable!
        proj.push_delta(" continues smoothly.");
        let snap2 = proj.blocks();
        assert_eq!(snap2.len(), 2);
        assert!(Arc::ptr_eq(&heading_arc_1, &snap2[0]));
        assert_eq!(snap2[1].block_id, para_id_1);

        // Now start a fenced code block — paragraph becomes finalized!
        proj.push_delta("\n\n```rust\nfn main() {\n");
        let snap3 = proj.blocks();
        assert_eq!(snap3.len(), 3);
        assert!(Arc::ptr_eq(&heading_arc_1, &snap3[0]));
        let para_arc_3 = Arc::clone(&snap3[1]);
        assert_eq!(para_arc_3.block_id, para_id_1);
        let code_id_3 = snap3[2].block_id;
        assert!(matches!(
            snap3[2].kind,
            MarkdownBlockKind::CodeBlock {
                lang: Some(ref l),
                closed: false,
                ..
            } if l == "rust"
        ));

        // Close the code block and add a list
        proj.push_delta("    println!(\"hi\");\n}\n```\n\n- item 1\n- item 2\n");
        proj.finalize();
        let snap4 = proj.blocks();
        assert_eq!(snap4.len(), 4);
        assert!(Arc::ptr_eq(&heading_arc_1, &snap4[0]));
        assert!(Arc::ptr_eq(&para_arc_3, &snap4[1]));
        assert_eq!(snap4[2].block_id, code_id_3);
        assert!(matches!(
            snap4[2].kind,
            MarkdownBlockKind::CodeBlock { closed: true, .. }
        ));
        assert_eq!(
            snap4[3].kind,
            MarkdownBlockKind::List {
                ordered: false,
                start: None,
                items: vec!["item 1".to_owned(), "item 2".to_owned()]
            }
        );
        assert!(proj.active_tail_blocks().is_empty());
    }

    #[test]
    fn parses_quote_and_thematic_break() {
        let mut proj = IncrementalMarkdownProjector::new();
        proj.push_delta("> quoted line\n\n---\n\nafter");
        proj.finalize();
        let blocks = proj.blocks();
        assert_eq!(blocks.len(), 3);
        assert_eq!(
            blocks[0].kind,
            MarkdownBlockKind::Quote {
                text: "quoted line".to_owned()
            }
        );
        assert_eq!(blocks[1].kind, MarkdownBlockKind::ThematicBreak);
        assert_eq!(
            blocks[2].kind,
            MarkdownBlockKind::Paragraph {
                text: "after".to_owned()
            }
        );
    }
}
