//! IDE Search & Replace state backed by `aexus_fs::search_workspace_with_options_cancellable`
//! and `aexus_fs::CompiledLineMatcher` (zero hand-rolled regex engine!).

pub mod render;

use std::collections::{BTreeMap, HashSet};
use std::ops::Range;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aexus_contract::SearchMatch;
use aexus_fs::{CompiledLineMatcher, SearchOptions, search_workspace_with_options_cancellable};
use gpui::prelude::*;
use gpui::{AsyncApp, Context, Entity, KeyDownEvent, ScrollStrategy, Task, UniformListScrollHandle, Window};

use crate::components::{NativeTextInput, TextInputEvent, TextInputOptions};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{parse_search_path_patterns, search_path_matches_pattern};
use crate::state::{FocusTarget, UiRefreshEvent, WorkbenchContext};

const MAX_SEARCH_RESULTS: usize = 500;
const SEARCH_DEBOUNCE_MS: u64 = 160;

#[derive(Clone, Debug)]
pub enum FlatSearchItem {
    FileHeader {
        path_key: String,
        display_name: String,
        parent_dir: String,
        match_count: usize,
        collapsed: bool,
    },
    MatchLine {
        path: PathBuf,
        line: usize,
        column: usize,
        trimmed_text: String,
        highlight_ranges: Vec<Range<usize>>,
    },
}

pub struct SearchState {
    pub query_input: Entity<NativeTextInput>,
    pub replace_input: Entity<NativeTextInput>,
    pub include_input: Entity<NativeTextInput>,
    pub exclude_input: Entity<NativeTextInput>,
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub is_regex: bool,
    pub show_replace: bool,
    pub show_details: bool,
    pub is_searching: bool,
    pub is_replacing: bool,
    pub error_message: Option<String>,
    pub status_banner: Option<String>,
    pub pending_replace_all: Option<(String, usize, usize)>,
    pub raw_matches: Vec<SearchMatch>,
    pub file_count: usize,
    pub collapsed_files: HashSet<String>,
    pub hovered_key: Option<String>,
    pub selected_match: Option<usize>,
    pub flat_items: Vec<FlatSearchItem>,
    pub scroll_handle: UniformListScrollHandle,
    pub viewport_height_px: Arc<Mutex<f32>>,
    pub search_gen: u64,
    pub cancel_token: Arc<AtomicBool>,
    pub debounce_task: Option<Task<()>>,
}

impl SearchState {
    pub fn new(ctx: &Arc<WorkbenchContext>, cx: &mut Context<SidebarView>) -> Self {
        let t = ctx.theme();
        let make_input = |id: &'static str, placeholder: &'static str, clear: bool, cx: &mut Context<SidebarView>| {
            let ctx_c = Arc::clone(ctx);
            cx.new(|cx| {
                NativeTextInput::new(
                    TextInputOptions::new(id)
                        .placeholder(placeholder)
                        .height_px(24.0)
                        .radius_px(4.0)
                        .show_clear_button(clear),
                    t,
                    cx,
                )
                .with_theme_provider(Arc::new(move || ctx_c.theme()))
            })
        };

        let query_input = make_input("sidebar-search-query", "Search", true, cx);
        let replace_input = make_input("sidebar-search-replace", "Replace", false, cx);
        let include_input = make_input("sidebar-search-include", "files to include (e.g. *.rs, src/)", false, cx);
        let exclude_input = make_input("sidebar-search-exclude", "files to exclude (e.g. target/)", false, cx);

        Self {
            query_input,
            replace_input,
            include_input,
            exclude_input,
            case_sensitive: false,
            whole_word: false,
            is_regex: false,
            show_replace: false,
            show_details: false,
            is_searching: false,
            is_replacing: false,
            error_message: None,
            status_banner: None,
            pending_replace_all: None,
            raw_matches: Vec::new(),
            file_count: 0,
            collapsed_files: HashSet::new(),
            hovered_key: None,
            selected_match: None,
            flat_items: Vec::new(),
            scroll_handle: UniformListScrollHandle::new(),
            viewport_height_px: Arc::new(Mutex::new(400.0)),
            search_gen: 0,
            cancel_token: Arc::new(AtomicBool::new(false)),
            debounce_task: None,
        }
    }
}

impl SidebarView {
    pub(crate) fn bind_search_input_subscriptions(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let q = self.search.query_input.clone();
        let replace = self.search.replace_input.clone();
        let inc = self.search.include_input.clone();
        let exc = self.search.exclude_input.clone();

        self._subs.push(cx.subscribe_in(&q, window, |this, _, ev: &TextInputEvent, _, cx| {
            match ev {
                TextInputEvent::Changed(_) => {
                    this.search.pending_replace_all = None;
                    this.search.selected_match = None;
                    this.schedule_debounced_search(cx);
                }
                TextInputEvent::Submitted(_) => {
                    this.search.pending_replace_all = None;
                    this.trigger_search(cx);
                }
                _ => {}
            }
        }));
        self._subs.push(cx.subscribe_in(&replace, window, |this, _, ev: &TextInputEvent, _, cx| {
            if matches!(ev, TextInputEvent::Changed(_)) && this.search.pending_replace_all.take().is_some() {
                cx.notify();
            }
        }));
        self._subs.push(cx.subscribe_in(&inc, window, |this, _, ev: &TextInputEvent, _, cx| {
            if matches!(ev, TextInputEvent::Changed(_) | TextInputEvent::Submitted(_)) {
                this.schedule_debounced_search(cx);
            }
        }));
        self._subs.push(cx.subscribe_in(&exc, window, |this, _, ev: &TextInputEvent, _, cx| {
            if matches!(ev, TextInputEvent::Changed(_) | TextInputEvent::Submitted(_)) {
                this.schedule_debounced_search(cx);
            }
        }));
    }

    pub(crate) fn apply_find_in_folder(&mut self, folder_rel: String, window: &mut Window, cx: &mut Context<Self>) {
        self.search.show_details = true;
        self.search.include_input.update(cx, |inp, cx| inp.set_text(folder_rel, cx));
        self.search.query_input.read(cx).focus(window);
        self.search.query_input.update(cx, |inp, cx| inp.select_all(cx));
        self.trigger_search(cx);
        cx.notify();
    }

    /// Invalidate the visible result set before either a debounced or explicit
    /// search. A stale result must never be actionable against a new matcher.
    fn invalidate_search_results(&mut self) {
        self.search.cancel_token.store(true, Ordering::Relaxed);
        self.search.search_gen = self.search.search_gen.wrapping_add(1);
        self.search.pending_replace_all = None;
        self.search.selected_match = None;
        self.search.hovered_key = None;
        self.search.status_banner = None;
        self.search.error_message = None;
        self.search.raw_matches.clear();
        self.search.flat_items.clear();
        self.search.file_count = 0;
    }

    pub(crate) fn schedule_debounced_search(&mut self, cx: &mut Context<Self>) {
        self.invalidate_search_results();
        let generation = self.search.search_gen;
        self.search.is_searching = !self.search.query_input.read(cx).text().trim().is_empty();
        self.search.debounce_task = Some(cx.spawn(async move |this, cx: &mut AsyncApp| {
            cx.background_executor().timer(Duration::from_millis(SEARCH_DEBOUNCE_MS)).await;
            let _ = this.update(cx, |view, cx| {
                if view.search.search_gen == generation {
                    view.trigger_search(cx);
                }
            });
        }));
        cx.notify();
    }

    pub(crate) fn trigger_search(&mut self, cx: &mut Context<Self>) {
        self.invalidate_search_results();
        let cancel = Arc::new(AtomicBool::new(false));
        self.search.cancel_token = Arc::clone(&cancel);
        let generation = self.search.search_gen;

        let query = self.search.query_input.read(cx).text().to_owned();
        if query.trim().is_empty() {
            self.search.is_searching = false;
            self.search.error_message = None;
            self.search.raw_matches.clear();
            self.search.file_count = 0;
            self.search.flat_items.clear();
            cx.notify();
            return;
        }

        let options = SearchOptions::new(query.clone(), self.search.is_regex, MAX_SEARCH_RESULTS)
            .with_case_sensitive(Some(self.search.case_sensitive))
            .with_whole_word(self.search.whole_word);

        if let Err(err) = CompiledLineMatcher::from_options(&options) {
            self.search.is_searching = false;
            self.search.error_message = Some(err.to_string());
            self.search.raw_matches.clear();
            self.search.flat_items.clear();
            cx.notify();
            return;
        }

        let roots: Vec<PathBuf> = self
            .ctx
            .visible_workspaces()
            .into_iter()
            .filter(|w| w.root.is_local())
            .map(|w| PathBuf::from(w.root.path))
            .collect();

        if roots.is_empty() {
            self.search.is_searching = false;
            self.search.error_message = None;
            self.search.raw_matches.clear();
            self.search.flat_items.clear();
            cx.notify();
            return;
        }

        let inc_pats = parse_search_path_patterns(self.search.include_input.read(cx).text());
        let exc_pats = parse_search_path_patterns(self.search.exclude_input.read(cx).text());
        let tokio_rt = self.ctx.tokio_rt.clone();
        self.search.is_searching = true;
        self.search.error_message = None;
        cx.notify();

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let result = tokio_rt
                .spawn_blocking(move || -> Result<Vec<SearchMatch>, String> {
                    let mut all = Vec::new();
                    for root in roots {
                        if cancel.load(Ordering::Relaxed) {
                            break;
                        }
                        let mut found = search_workspace_with_options_cancellable(&root, &options, Some(&cancel))
                            .map_err(|e| e.to_string())?;
                        if !inc_pats.is_empty() || !exc_pats.is_empty() {
                            found.retain(|m| {
                                let rel = PathBuf::from(&m.resource.path)
                                    .strip_prefix(&root)
                                    .map(|p| p.to_string_lossy().into_owned())
                                    .unwrap_or_else(|_| m.resource.path.clone());
                                let inc_ok = inc_pats.is_empty()
                                    || inc_pats.iter().any(|p| search_path_matches_pattern(&rel, p));
                                let exc_hit = exc_pats.iter().any(|p| search_path_matches_pattern(&rel, p));
                                inc_ok && !exc_hit
                            });
                        }
                        all.extend(found);
                        if all.len() >= MAX_SEARCH_RESULTS {
                            all.truncate(MAX_SEARCH_RESULTS);
                            break;
                        }
                    }
                    Ok(all)
                })
                .await;

            let _ = this.update(cx, |view, cx| {
                if view.search.search_gen != generation {
                    return;
                }
                view.search.is_searching = false;
                match result {
                    Ok(Ok(matches)) => {
                        view.search.error_message = None;
                        view.search.raw_matches = matches;
                        view.rebuild_search_items(cx);
                    }
                    Ok(Err(err)) => {
                        view.search.error_message = Some(err);
                        view.search.raw_matches.clear();
                        view.search.flat_items.clear();
                    }
                    Err(err) => {
                        view.search.error_message = Some(format!("Search failed: {err}"));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn rebuild_search_items(&mut self, cx: &mut Context<Self>) {
        let query = self.search.query_input.read(cx).text().to_owned();
        let matcher = CompiledLineMatcher::new(
            &query,
            self.search.is_regex,
            Some(self.search.case_sensitive),
            self.search.whole_word,
        )
        .ok();

        let workspaces = self.ctx.visible_workspaces();
        let mut grouped: BTreeMap<String, Vec<&SearchMatch>> = BTreeMap::new();
        for m in &self.search.raw_matches {
            grouped.entry(m.resource.path.clone()).or_default().push(m);
        }
        self.search.file_count = grouped.len();

        let mut items = Vec::with_capacity(self.search.raw_matches.len() + grouped.len());
        for (path_key, matches) in grouped {
            let pb = PathBuf::from(&path_key);
            let display_name = pb
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&path_key)
                .to_owned();
            let rel_display = self.ctx.resource_parent_label(&matches[0].resource, workspaces.len() > 1);
            let collapsed = self.search.collapsed_files.contains(&path_key);

            items.push(FlatSearchItem::FileHeader {
                path_key: path_key.clone(),
                display_name,
                parent_dir: rel_display,
                match_count: matches.len(),
                collapsed,
            });
            if !collapsed {
                for m in matches {
                    let trimmed = m.line_text.trim_start().to_owned();
                    let ranges = matcher
                        .as_ref()
                        .map(|cm| cm.find_ranges_capped(&trimmed, 16))
                        .unwrap_or_default();
                    items.push(FlatSearchItem::MatchLine {
                        path: PathBuf::from(&m.resource.path),
                        line: m.line,
                        column: m.column,
                        trimmed_text: trimmed,
                        highlight_ranges: ranges,
                    });
                }
            }
        }
        self.search.flat_items = items;
        self.search.selected_match = None;
    }

    pub(crate) fn handle_search_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let mods = ev.keystroke.modifiers;
        if mods.platform || mods.control || mods.alt || mods.shift || self.context_menu.is_some() || self.confirm_modal.is_some() {
            return;
        }
        let query_focused = self.search.query_input.read(cx).is_focused(window);
        let list_focused = self.focus_handle.is_focused(window);
        if !query_focused && !list_focused {
            return;
        }
        match ev.keystroke.key.as_str() {
            key @ ("up" | "down") => {
                let items = &self.search.flat_items;
                let pick = |idx: &usize| matches!(items[*idx], FlatSearchItem::MatchLine { .. });
                let selected = self.search.selected_match.filter(|_| list_focused);
                let next = if key == "down" {
                    (selected.map_or(0, |idx| idx + 1)..items.len()).find(pick)
                } else {
                    (0..selected.unwrap_or(items.len())).rev().find(pick)
                };
                if let Some(idx) = next {
                    cx.stop_propagation();
                    self.search.selected_match = Some(idx);
                    self.search.scroll_handle.scroll_to_item(idx, ScrollStrategy::Top);
                    self.ctx.set_focused_target(FocusTarget::LeftSidebar);
                    window.focus(&self.focus_handle);
                    cx.notify();
                }
            }
            "enter" if list_focused => {
                if let Some(idx) = self.search.selected_match {
                    cx.stop_propagation();
                    self.open_search_match(idx, cx);
                }
            }
            "escape" if list_focused && self.search.selected_match.take().is_some() => {
                cx.stop_propagation();
                self.search.query_input.read(cx).focus(window);
                cx.notify();
            }
            _ => {}
        }
    }

    pub(super) fn open_search_match(&mut self, idx: usize, cx: &mut Context<Self>) {
        if let Some(FlatSearchItem::MatchLine { path, line, column, .. }) = self.search.flat_items.get(idx) {
            if let Ok(mut ui) = self.ctx.ui_state.write() {
                ui.cursor_status.pending_jump_col = Some(*column);
            }
            if let Err(err) = self.ctx.open_file_at_line(path, Some(*line)) {
                self.ctx.set_status_notice(format!("Couldn't open search result: {err}"), true);
            } else {
                self.search.selected_match = Some(idx);
            }
            cx.notify();
        }
    }

    pub(crate) fn replace_single_search_match(
        &mut self,
        path: PathBuf,
        line_1based: usize,
        col_1based: usize,
        cx: &mut Context<Self>,
    ) {
        if self.search.is_searching || self.search.is_replacing || !self.search.raw_matches.iter().any(|m| {
            m.line == line_1based && m.column == col_1based && PathBuf::from(&m.resource.path) == path
        }) {
            return;
        }
        let query = self.search.query_input.read(cx).text().to_owned();
        if query.is_empty() {
            return;
        }
        let Ok(matcher) = CompiledLineMatcher::new(
            &query,
            self.search.is_regex,
            Some(self.search.case_sensitive),
            self.search.whole_word,
        ) else {
            return;
        };
        let replacement = self.search.replace_input.read(cx).text().to_owned();
        let tokio_rt = self.ctx.tokio_rt.clone();
        let docs = Arc::clone(&self.ctx.doc_store);
        self.invalidate_search_results();
        self.search.is_replacing = true;
        self.search.is_searching = false;
        cx.notify();

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let p_clone = path.clone();
            let replaced = tokio_rt
                .spawn_blocking(move || -> bool {
                    let Ok(raw) = std::fs::read_to_string(&p_clone) else {
                        return false;
                    };
                    let mut out = String::with_capacity(raw.len() + replacement.len());
                    let mut changed = false;
                    let target_col_0 = col_1based.saturating_sub(1);
                    for (idx, chunk) in raw.split_inclusive('\n').enumerate() {
                        if !changed && idx + 1 == line_1based {
                            let body = chunk.trim_end_matches(['\r', '\n']);
                            let ranges = matcher.find_ranges(body);
                            let picked = ranges.iter().find(|r| r.start == target_col_0);
                            if let Some(r) = picked {
                                out.push_str(&chunk[..r.start]);
                                out.push_str(&replacement);
                                out.push_str(&chunk[r.end..]);
                                changed = true;
                                continue;
                            }
                        }
                        out.push_str(chunk);
                    }
                    changed && std::fs::write(&p_clone, out).is_ok()
                })
                .await
                .unwrap_or(false);

            if replaced {
                let res = aexus_contract::ResourceId::local(path.to_string_lossy().into_owned());
                if docs.find_by_resource(&res).is_some() {
                    let _ = docs.open_local(&path);
                }
            }
            let _ = this.update(cx, |view, cx| {
                view.search.is_replacing = false;
                view.trigger_search(cx);
                view.search.status_banner = Some(if replaced {
                    "Replaced 1 occurrence.".to_owned()
                } else {
                    "No occurrence replaced; the file may have changed or be unavailable.".to_owned()
                });
                if replaced {
                    view.refresh_scm(cx);
                    view.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                    view.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn request_or_execute_replace_all(&mut self, cx: &mut Context<Self>) {
        let query = self.search.query_input.read(cx).text().to_owned();
        if self.search.is_searching || self.search.is_replacing || query.is_empty() || self.search.raw_matches.is_empty() {
            self.search.pending_replace_all = None;
            cx.notify();
            return;
        }
        let cand = (query.clone(), self.search.raw_matches.len(), self.search.file_count.max(1));
        if self.search.pending_replace_all.as_ref() != Some(&cand) {
            self.search.pending_replace_all = Some(cand);
            cx.notify();
            return;
        }
        self.search.pending_replace_all = None;

        let Ok(matcher) = CompiledLineMatcher::new(
            &query,
            self.search.is_regex,
            Some(self.search.case_sensitive),
            self.search.whole_word,
        ) else {
            return;
        };
        let replacement = self.search.replace_input.read(cx).text().to_owned();
        let unique_files: Vec<PathBuf> = self
            .search
            .raw_matches
            .iter()
            .map(|m| PathBuf::from(&m.resource.path))
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let tokio_rt = self.ctx.tokio_rt.clone();
        let docs = Arc::clone(&self.ctx.doc_store);
        self.invalidate_search_results();
        self.search.is_replacing = true;
        self.search.is_searching = false;
        cx.notify();

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let (total_replacements, touched) = tokio_rt
                .spawn_blocking(move || {
                    let mut total = 0usize;
                    let mut changed_files = Vec::new();
                    for path in unique_files {
                        let Ok(raw) = std::fs::read_to_string(&path) else {
                            continue;
                        };
                        let (updated, count) = matcher.replace_all_literal(&raw, &replacement);
                        if count > 0 && std::fs::write(&path, updated).is_ok() {
                            total += count;
                            changed_files.push(path);
                        }
                    }
                    (total, changed_files)
                })
                .await
                .unwrap_or((0, Vec::new()));

            for path in &touched {
                let res = aexus_contract::ResourceId::local(path.to_string_lossy().into_owned());
                if docs.find_by_resource(&res).is_some() {
                    let _ = docs.open_local(path);
                }
            }
            let _ = this.update(cx, |view, cx| {
                view.search.is_replacing = false;
                view.trigger_search(cx);
                view.search.status_banner = Some(format!(
                    "Replaced {total_replacements} occurrence(s) in {} file(s).",
                    touched.len()
                ));
                view.refresh_scm(cx);
                view.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                view.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                cx.notify();
            });
        })
        .detach();
    }
}
