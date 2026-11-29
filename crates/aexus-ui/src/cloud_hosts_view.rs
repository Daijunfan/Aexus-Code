//! Cloud Host Studio (`CloudHostsView`).
//!
//! Renders an authentic VS Code-styled Cloud Host Studio editor tab on `editor_bg`
//! (`#1F1F1F` / `#FFFFFF`) with:
//! - Compact 36px single-line header (`24×24` cloud badge + title + count pill +
//!   `Test All`, `Import`, `+ New Host` primary `#0078D4` CTA)
//! - Compact 26px filter strip (search input + `All | Linux | macOS | Windows` +
//!   `Connected | Failing | Untested` status dot chips)
//! - Responsive host card grid with crisp `18×18` OS vector SVGs (`icon::OS_MACOS`,
//!   `icon::OS_WINDOWS`, `icon::OS_LINUX`), monospace endpoint + `icon::COPY`,
//!   SVG action buttons (`icon::TERMINAL`, `icon::REFRESH`, `icon::FOLDER`,
//!   `icon::EDIT`, `icon::TRASH`), and SVG `icon::FOLDER`/`icon::FILE` SFTP preview.

use std::collections::HashMap;
use std::time::Duration;

use aexus_contract::{
    FileEntry, HostId, HostProbeResult, HostSource, HostSpec, OsKind, ResourceId,
};
use aexus_design::OsIconKind;
use aexus_terminal::SpawnTerminalRequest;
use gpui::prelude::*;
use gpui::{
    App, AsyncApp, ClipboardItem, Context, FocusHandle, Focusable, FontWeight, KeyDownEvent,
    ScrollHandle, SharedString, Window, div, px, rgb,
};

use crate::assets::{codicon, color_svg_icon, icon, os_icon_path};
use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OsFilter {
    All,
    Linux,
    MacOs,
    Windows,
}

impl OsFilter {
    const ALL: [Self; 4] = [Self::All, Self::Linux, Self::MacOs, Self::Windows];

    const fn label(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Linux => "Linux",
            Self::MacOs => "macOS",
            Self::Windows => "Windows",
        }
    }

    fn matches(self, os: OsKind) -> bool {
        match self {
            Self::All => true,
            Self::Linux => matches!(
                os,
                OsKind::Linux | OsKind::Ubuntu | OsKind::Debian | OsKind::Kali | OsKind::Unknown
            ),
            Self::MacOs => matches!(os, OsKind::MacOs),
            Self::Windows => matches!(os, OsKind::Windows),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StatusFilter {
    All,
    Connected,
    Failing,
    Untested,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ActiveInputField {
    Filter,
    EditAlias,
    EditName,
    EditHostname,
    EditPort,
    EditUser,
    EditDefaultDir,
    EditProxyJump,
}

impl ActiveInputField {
    const EDITOR_FIELDS: [Self; 7] = [
        Self::EditAlias,
        Self::EditName,
        Self::EditHostname,
        Self::EditPort,
        Self::EditUser,
        Self::EditDefaultDir,
        Self::EditProxyJump,
    ];

    fn cycle_editor(self, reverse: bool) -> Self {
        let len = Self::EDITOR_FIELDS.len();
        let idx = Self::EDITOR_FIELDS
            .iter()
            .position(|&f| f == self)
            .unwrap_or(if reverse { 0 } else { len - 1 });
        let next = if reverse {
            (idx + len - 1) % len
        } else {
            (idx + 1) % len
        };
        Self::EDITOR_FIELDS[next]
    }
}

#[derive(Debug, Clone)]
struct HostEditorDraft {
    editing_id: Option<HostId>,
    alias: String,
    name: String,
    hostname: String,
    port: String,
    user: String,
    default_dir: String,
    proxy_jump: String,
    os: OsKind,
}

impl HostEditorDraft {
    fn blank() -> Self {
        Self {
            editing_id: None,
            alias: String::new(),
            name: String::new(),
            hostname: String::new(),
            port: "22".to_owned(),
            user: "root".to_owned(),
            default_dir: "~".to_owned(),
            proxy_jump: String::new(),
            os: OsKind::Ubuntu,
        }
    }

    fn from_spec(spec: &HostSpec) -> Self {
        Self {
            editing_id: Some(spec.id.clone()),
            alias: spec.alias.clone(),
            name: spec.name.clone(),
            hostname: spec.hostname.clone(),
            port: spec.port.to_string(),
            user: spec.user.clone().unwrap_or_default(),
            default_dir: spec.default_dir.clone().unwrap_or_default(),
            proxy_jump: spec.proxy_jump.clone().unwrap_or_default(),
            os: spec.os,
        }
    }

    fn to_spec(&self) -> Result<HostSpec, String> {
        let alias = self.alias.trim();
        let hostname = self.hostname.trim();
        if alias.is_empty() {
            return Err("Alias is required".to_owned());
        }
        if hostname.is_empty() {
            return Err("Hostname is required".to_owned());
        }
        let port = self
            .port
            .trim()
            .parse::<u16>()
            .ok()
            .filter(|&p| p > 0)
            .unwrap_or(22);
        let id = self
            .editing_id
            .clone()
            .unwrap_or_else(|| HostId::new(alias));
        let name = if self.name.trim().is_empty() {
            alias.to_owned()
        } else {
            self.name.trim().to_owned()
        };
        let user = {
            let u = self.user.trim();
            if u.is_empty() { None } else { Some(u.to_owned()) }
        };
        let default_dir = {
            let d = self.default_dir.trim();
            if d.is_empty() { None } else { Some(d.to_owned()) }
        };
        let proxy_jump = {
            let p = self.proxy_jump.trim();
            if p.is_empty() { None } else { Some(p.to_owned()) }
        };

        Ok(HostSpec {
            id,
            alias: alias.to_owned(),
            name,
            hostname: hostname.to_owned(),
            port,
            user,
            identity_file: None,
            os: self.os,
            default_dir,
            source: HostSource::User,
            proxy_jump,
        })
    }
}

#[derive(Debug, Clone)]
enum BrowseState {
    Loading,
    Loaded {
        path: String,
        entries: Vec<FileEntry>,
    },
    Error(String),
}

/// GPUI Cloud Host Studio tab view with VS Code-styled header, filter strip, and SVG host cards.
pub struct CloudHostsView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    scroll_handle: ScrollHandle,
    os_filter: OsFilter,
    status_filter: StatusFilter,
    filter_query: String,
    active_field: ActiveInputField,
    select_all_active: bool,
    probes: HashMap<HostId, HostProbeResult>,
    probing_hosts: HashMap<HostId, bool>,
    probing_all: bool,
    browse_results: HashMap<HostId, BrowseState>,
    editor_draft: Option<HostEditorDraft>,
    status_notice: Option<String>,
}

impl CloudHostsView {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let scroll_handle = ScrollHandle::new();

        // Listen for HostsChanged / ThemeChanged events
        let sub_ctx = ctx.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let mut rx = sub_ctx.ui_events.subscribe();
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(120))
                    .await;
                let mut dirty = false;
                while let Ok(ev) = rx.try_recv() {
                    if matches!(ev, UiRefreshEvent::HostsChanged | UiRefreshEvent::ThemeChanged) {
                        dirty = true;
                    }
                }
                if dirty
                    && this
                        .update(cx, |_view, cx| {
                            cx.notify();
                        })
                        .is_err()
                {
                    break;
                }
            }
        })
        .detach();

        Self {
            ctx,
            focus_handle,
            scroll_handle,
            os_filter: OsFilter::All,
            status_filter: StatusFilter::All,
            filter_query: String::new(),
            active_field: ActiveInputField::Filter,
            select_all_active: false,
            probes: HashMap::new(),
            probing_hosts: HashMap::new(),
            probing_all: false,
            browse_results: HashMap::new(),
            editor_draft: None,
            status_notice: None,
        }
    }

    fn probe_single_host(&mut self, host_id: HostId, cx: &mut Context<Self>) {
        self.probing_hosts.insert(host_id.clone(), true);
        let remote = self.ctx.remote.clone();
        let hid = host_id.clone();
        let handle = self.ctx.tokio.spawn(async move { remote.probe_host(&hid).await });

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok(res) = handle.await {
                let _ = this.update(cx, |view, cx| {
                    view.probing_hosts.remove(&host_id);
                    match res {
                        Ok(probe) => {
                            view.probes.insert(host_id, probe);
                        }
                        Err(err) => {
                            view.probes.insert(
                                host_id.clone(),
                                HostProbeResult {
                                    host: host_id,
                                    reachable: false,
                                    latency_ms: None,
                                    os_detected: None,
                                    remote_home: None,
                                    error: Some(err.to_string()),
                                },
                            );
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
        cx.notify();
    }

    fn probe_all_hosts(&mut self, cx: &mut Context<Self>) {
        if self.probing_all {
            return;
        }
        self.probing_all = true;
        let remote = self.ctx.remote.clone();
        let handle = self.ctx.tokio.spawn(async move { remote.probe_all().await });

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok(results) = handle.await {
                let _ = this.update(cx, |view, cx| {
                    view.probing_all = false;
                    let ok_count = results.iter().filter(|r| r.reachable).count();
                    let total = results.len();
                    for r in results {
                        view.probes.insert(r.host.clone(), r);
                    }
                    view.status_notice = Some(format!("Tested {total} hosts ({ok_count} connected)"));
                    cx.notify();
                });
            }
        })
        .detach();
        cx.notify();
    }

    fn import_ssh_config(&mut self, cx: &mut Context<Self>) {
        match self.ctx.remote.reload_ssh_config(None) {
            Ok(count) => {
                self.status_notice = Some(format!("Imported {count} hosts from ~/.ssh/config"));
                self.ctx.notify_ui(UiRefreshEvent::HostsChanged);
            }
            Err(err) => {
                self.status_notice = Some(format!("Import failed: {err}"));
            }
        }
        cx.notify();
    }

    fn open_ssh_terminal(&mut self, host: HostSpec, cx: &mut Context<Self>) {
        let spawn_res = self
            .ctx
            .terminals
            .write()
            .map_err(|_| "terminal registry lock poisoned".to_owned())
            .and_then(|mut reg| {
                reg.register_host_spec(host.clone());
                let total = reg.grid().cell_count();
                let open_cell = (0..total)
                    .find(|&idx| !reg.grid().cells.iter().any(|a| a.cell_index == idx))
                    .unwrap_or(0);
                reg.spawn(SpawnTerminalRequest {
                    host: host.id.clone(),
                    cwd: host.default_dir.clone(),
                    title: Some(host.alias.clone()),
                    cols: 80,
                    rows: 24,
                    cell_index: Some(open_cell),
                    ..Default::default()
                })
                .map_err(|e| e.to_string())
            });

        if let Ok(mut active) = self.ctx.active_host.write() {
            *active = host.id.clone();
        }
        if let Ok(mut layout) = self.ctx.layout.write() {
            layout.active_memory_mut().bottom_open = true;
            layout.bump_epoch();
        }
        self.ctx.persist_layout();
        self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);

        match spawn_res {
            Ok(summary) => {
                self.status_notice = Some(format!("Opened SSH terminal for {}", summary.title));
            }
            Err(err) => {
                self.status_notice = Some(format!("SSH spawn failed: {err}"));
            }
        }
        cx.notify();
    }

    fn browse_host_dir(&mut self, host: HostSpec, cx: &mut Context<Self>) {
        if self.browse_results.contains_key(&host.id) {
            self.browse_results.remove(&host.id);
            cx.notify();
            return;
        }
        let dir = host
            .default_dir
            .clone()
            .filter(|d| !d.trim().is_empty())
            .unwrap_or_else(|| "/".to_owned());
        let host_id = host.id.clone();
        self.browse_results
            .insert(host_id.clone(), BrowseState::Loading);

        let remote = self.ctx.remote.clone();
        let res_id = ResourceId::remote(host_id.as_str(), dir.clone());
        let handle = self.ctx.tokio.spawn(async move { remote.ls(&res_id).await });

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok(ls_res) = handle.await {
                let _ = this.update(cx, |view, cx| {
                    match ls_res {
                        Ok(entries) => {
                            view.browse_results
                                .insert(host_id, BrowseState::Loaded { path: dir, entries });
                        }
                        Err(err) => {
                            view.browse_results
                                .insert(host_id, BrowseState::Error(err.to_string()));
                        }
                    }
                    cx.notify();
                });
            }
        })
        .detach();
        cx.notify();
    }

    fn save_editor_draft(&mut self, cx: &mut Context<Self>) {
        let Some(ref draft) = self.editor_draft else {
            return;
        };
        match draft.to_spec() {
            Ok(spec) => {
                let _ = self.ctx.store.upsert_cloud_host(&spec);
                self.ctx.remote.upsert_host(spec.clone());
                if let Ok(mut reg) = self.ctx.terminals.write() {
                    reg.register_host_spec(spec.clone());
                }
                self.status_notice = Some(format!("Saved host '{}'", spec.alias));
                self.editor_draft = None;
                self.active_field = ActiveInputField::Filter;
                self.ctx.notify_ui(UiRefreshEvent::HostsChanged);
            }
            Err(err) => {
                self.status_notice = Some(err);
            }
        }
        cx.notify();
    }

    fn delete_host(&mut self, host_id: HostId, cx: &mut Context<Self>) {
        let _ = self.ctx.store.delete_cloud_host(&host_id);
        self.ctx.remote.remove_host(&host_id);
        if let Ok(mut reg) = self.ctx.terminals.write() {
            reg.remove_host_spec(&host_id);
        }
        self.probes.remove(&host_id);
        self.browse_results.remove(&host_id);
        self.status_notice = Some(format!("Removed host '{}'", host_id.as_str()));
        self.ctx.notify_ui(UiRefreshEvent::HostsChanged);
        cx.notify();
    }

    fn cycle_draft_os(&mut self, cx: &mut Context<Self>) {
        if let Some(ref mut draft) = self.editor_draft {
            draft.os = match draft.os {
                OsKind::Ubuntu => OsKind::Debian,
                OsKind::Debian => OsKind::Kali,
                OsKind::Kali => OsKind::Linux,
                OsKind::Linux => OsKind::MacOs,
                OsKind::MacOs => OsKind::Windows,
                OsKind::Windows | OsKind::Unknown => OsKind::Ubuntu,
            };
        }
        cx.notify();
    }

    fn active_field_mut(&mut self) -> Option<&mut String> {
        match self.active_field {
            ActiveInputField::Filter => Some(&mut self.filter_query),
            ActiveInputField::EditAlias => self.editor_draft.as_mut().map(|d| &mut d.alias),
            ActiveInputField::EditName => self.editor_draft.as_mut().map(|d| &mut d.name),
            ActiveInputField::EditHostname => self.editor_draft.as_mut().map(|d| &mut d.hostname),
            ActiveInputField::EditPort => self.editor_draft.as_mut().map(|d| &mut d.port),
            ActiveInputField::EditUser => self.editor_draft.as_mut().map(|d| &mut d.user),
            ActiveInputField::EditDefaultDir => {
                self.editor_draft.as_mut().map(|d| &mut d.default_dir)
            }
            ActiveInputField::EditProxyJump => {
                self.editor_draft.as_mut().map(|d| &mut d.proxy_jump)
            }
        }
    }

    fn active_field_str(&self) -> Option<&str> {
        match self.active_field {
            ActiveInputField::Filter => Some(self.filter_query.as_str()),
            ActiveInputField::EditAlias => self.editor_draft.as_ref().map(|d| d.alias.as_str()),
            ActiveInputField::EditName => self.editor_draft.as_ref().map(|d| d.name.as_str()),
            ActiveInputField::EditHostname => {
                self.editor_draft.as_ref().map(|d| d.hostname.as_str())
            }
            ActiveInputField::EditPort => self.editor_draft.as_ref().map(|d| d.port.as_str()),
            ActiveInputField::EditUser => self.editor_draft.as_ref().map(|d| d.user.as_str()),
            ActiveInputField::EditDefaultDir => {
                self.editor_draft.as_ref().map(|d| d.default_dir.as_str())
            }
            ActiveInputField::EditProxyJump => {
                self.editor_draft.as_ref().map(|d| d.proxy_jump.as_str())
            }
        }
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let mods = ev.keystroke.modifiers;
        let key = ev.keystroke.key.as_str();

        if mods.platform {
            match key {
                "a" if self.active_field_str().is_some_and(|s| !s.is_empty()) => {
                    self.select_all_active = true;
                    cx.notify();
                }
                "c" => {
                    if let Some(val) = self.active_field_str()
                        && !val.is_empty()
                    {
                        cx.write_to_clipboard(ClipboardItem::new_string(val.to_owned()));
                    }
                }
                "x" => {
                    let val = self.active_field_str().map(ToOwned::to_owned);
                    if let Some(val) = val
                        && !val.is_empty()
                    {
                        cx.write_to_clipboard(ClipboardItem::new_string(val));
                        if let Some(buf) = self.active_field_mut() {
                            buf.clear();
                        }
                        self.select_all_active = false;
                        cx.notify();
                    }
                }
                "v" => {
                    if let Some(item) = cx.read_from_clipboard()
                        && let Some(text) = item.text()
                    {
                        let replace = self.select_all_active;
                        if let Some(buf) = self.active_field_mut() {
                            if replace {
                                buf.clear();
                            }
                            buf.push_str(text.trim());
                            self.select_all_active = false;
                            cx.notify();
                        }
                    }
                }
                _ => {}
            }
            return;
        }

        match key {
            "tab" => {
                if self.editor_draft.is_some() {
                    self.active_field = self.active_field.cycle_editor(mods.shift);
                    self.select_all_active = false;
                    cx.notify();
                }
            }
            "backspace" => {
                let replace = self.select_all_active;
                if let Some(buf) = self.active_field_mut() {
                    if replace {
                        buf.clear();
                    } else {
                        buf.pop();
                    }
                    self.select_all_active = false;
                    cx.notify();
                }
            }
            "escape" => {
                self.select_all_active = false;
                if self.editor_draft.is_some() {
                    self.editor_draft = None;
                    self.active_field = ActiveInputField::Filter;
                } else {
                    self.filter_query.clear();
                }
                cx.notify();
            }
            "enter" => {
                self.select_all_active = false;
                if self.editor_draft.is_some() {
                    self.save_editor_draft(cx);
                }
            }
            _ => {
                if let Some(ref ch) = ev.keystroke.key_char
                    && !ch.is_empty()
                    && !mods.control
                    && !mods.alt
                {
                    let replace = self.select_all_active;
                    if let Some(buf) = self.active_field_mut() {
                        if replace {
                            buf.clear();
                        }
                        buf.push_str(ch);
                        self.select_all_active = false;
                        cx.notify();
                    }
                }
            }
        }
    }

    fn matches_status_filter(&self, host_id: &HostId) -> bool {
        match self.status_filter {
            StatusFilter::All => true,
            StatusFilter::Connected => self.probes.get(host_id).is_some_and(|p| p.reachable),
            StatusFilter::Failing => self.probes.get(host_id).is_some_and(|p| !p.reachable),
            StatusFilter::Untested => !self.probes.contains_key(host_id),
        }
    }

    fn render_header(&self, hosts: &[HostSpec], cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let total = hosts.len();
        let hover_bg = rgba_color(t.list_hover_bg);

        let left = div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                div()
                    .w(px(24.0))
                    .h(px(24.0))
                    .rounded(px(6.0))
                    .bg(rgba_color(t.cloud_pill_bg))
                    .border_1()
                    .border_color(rgba_color(t.cloud_pill_border))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(codicon(icon::CLOUD, 14.0, hsla_color(t.cloud_pill_fg))),
            )
            .child(
                div()
                    .text_size(px(15.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(t.text_strong))
                    .child("Cloud Host Studio"),
            )
            .child(
                div()
                    .h(px(18.0))
                    .px(px(7.0))
                    .rounded(px(999.0))
                    .bg(rgba_color(t.cloud_pill_bg))
                    .border_1()
                    .border_color(rgba_color(t.cloud_pill_border))
                    .flex()
                    .items_center()
                    .text_size(px(10.0))
                    .text_color(rgba_color(t.cloud_pill_fg))
                    .child(format!("{total}")),
            );

        let right = div()
            .flex()
            .items_center()
            .gap(px(6.0))
            .child(
                div()
                    .id("cloud-hosts-probe-all")
                    .h(px(26.0))
                    .px(px(8.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .hover(move |s| s.bg(hover_bg))
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .cursor_pointer()
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_click(cx.listener(|this, _, _w, cx| this.probe_all_hosts(cx)))
                    .child(codicon(icon::REFRESH, 13.0, hsla_color(t.text_muted)))
                    .child(if self.probing_all {
                        "Testing…"
                    } else {
                        "Test All"
                    }),
            )
            .child(
                div()
                    .id("cloud-hosts-import-ssh")
                    .h(px(26.0))
                    .px(px(8.0))
                    .rounded(px(4.0))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .hover(move |s| s.bg(hover_bg))
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_click(cx.listener(|this, _, _w, cx| this.import_ssh_config(cx)))
                    .child("Import"),
            )
            .child(
                div()
                    .id("cloud-hosts-add-btn")
                    .h(px(26.0))
                    .px(px(10.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(t.accent_primary_button))
                    .hover(|s| s.bg(rgba_color(t.accent_primary_button_hover)))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .text_size(px(11.0))
                    .text_color(rgb(0xFFFFFF))
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.editor_draft = Some(HostEditorDraft::blank());
                        this.active_field = ActiveInputField::EditAlias;
                        window.focus(&this.focus_handle);
                        cx.notify();
                    }))
                    .child(codicon(icon::ADD, 13.0, rgb(0xFFFFFF)))
                    .child("New Host"),
            );

        div()
            .id("cloud-hosts-header")
            .min_h(px(36.0))
            .w_full()
            .px(px(16.0))
            .py(px(6.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .bg(rgba_color(t.editor_bg))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .child(left)
            .child(right)
    }

    fn render_filter_strip(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let hover_bg = rgba_color(t.list_hover_bg);
        let filter_active = self.active_field == ActiveInputField::Filter;
        let filter_display = if self.filter_query.is_empty() {
            "Search hosts…".to_owned()
        } else {
            self.filter_query.clone()
        };

        let mut bar = div()
            .id("cloud-hosts-filter-strip")
            .w_full()
            .px(px(16.0))
            .py(px(6.0))
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(6.0))
            .bg(rgba_color(t.editor_bg))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle));

        // Search input (26px height)
        bar = bar.child(
            div()
                .id("cloud-hosts-filter-input")
                .w(px(220.0))
                .h(px(26.0))
                .px(px(8.0))
                .rounded(px(6.0))
                .bg(rgba_color(t.input_bg))
                .border_1()
                .border_color(if filter_active {
                    rgba_color(t.border_focus)
                } else {
                    rgba_color(t.input_border)
                })
                .flex()
                .items_center()
                .gap(px(6.0))
                .cursor_text()
                .on_click(cx.listener(|this, _, window, cx| {
                    this.active_field = ActiveInputField::Filter;
                    window.focus(&this.focus_handle);
                    cx.notify();
                }))
                .child(codicon(
                    icon::SEARCH,
                    12.0,
                    hsla_color(t.input_placeholder),
                ))
                .child(
                    div()
                        .text_size(px(12.0))
                        .text_color(if self.filter_query.is_empty() {
                            rgba_color(t.input_placeholder)
                        } else {
                            rgba_color(t.text_primary)
                        })
                        .truncate()
                        .child(filter_display),
                ),
        );

        // OS filter chips: All | Linux | macOS | Windows
        for filter in OsFilter::ALL {
            let active = self.os_filter == filter;
            bar = bar.child(
                div()
                    .id(SharedString::from(format!("os-filter-{}", filter.label())))
                    .h(px(24.0))
                    .px(px(8.0))
                    .rounded(px(6.0))
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .text_size(px(11.0))
                    .border_1()
                    .border_color(if active {
                        rgba_color(t.border_focus)
                    } else {
                        rgba_color(t.border_subtle)
                    })
                    .when(active, |el| {
                        el.bg(rgba_color(t.border_focus.with_alpha(0.14)))
                    })
                    .when(!active, |el| el.hover(move |s| s.bg(hover_bg)))
                    .text_color(if active {
                        rgba_color(t.text_strong)
                    } else {
                        rgba_color(t.text_muted)
                    })
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.os_filter = filter;
                        cx.notify();
                    }))
                    .child(filter.label()),
            );
        }

        // Divider
        bar = bar.child(
            div()
                .w(px(1.0))
                .h(px(14.0))
                .mx(px(2.0))
                .bg(rgba_color(t.border_subtle)),
        );

        // Status dot chips: Connected, Failing, Untested
        let status_items = [
            (StatusFilter::Connected, "Connected", Some(t.success)),
            (StatusFilter::Failing, "Failing", Some(t.danger)),
            (StatusFilter::Untested, "Untested", None),
        ];

        for (kind, label, dot_color) in status_items {
            let active = self.status_filter == kind;
            let dot = match dot_color {
                Some(c) => div().w(px(6.0)).h(px(6.0)).rounded_full().bg(rgba_color(c)),
                None => div()
                    .w(px(6.0))
                    .h(px(6.0))
                    .rounded_full()
                    .border_1()
                    .border_color(rgba_color(t.text_muted)),
            };

            bar = bar.child(
                div()
                    .id(SharedString::from(format!("status-filter-{label}")))
                    .h(px(24.0))
                    .px(px(8.0))
                    .rounded(px(6.0))
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .cursor_pointer()
                    .text_size(px(11.0))
                    .border_1()
                    .border_color(if active {
                        rgba_color(t.border_focus)
                    } else {
                        rgba_color(t.border_subtle)
                    })
                    .when(active, |el| {
                        el.bg(rgba_color(t.border_focus.with_alpha(0.14)))
                    })
                    .when(!active, |el| el.hover(move |s| s.bg(hover_bg)))
                    .text_color(if active {
                        rgba_color(t.text_strong)
                    } else {
                        rgba_color(t.text_muted)
                    })
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.status_filter = if this.status_filter == kind {
                            StatusFilter::All
                        } else {
                            kind
                        };
                        cx.notify();
                    }))
                    .child(dot)
                    .child(label),
            );
        }

        bar
    }

    fn render_editor_panel(
        &self,
        draft: &HostEditorDraft,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let draft_os_kind = OsIconKind::resolve(draft.os.as_str(), None);
        let title = if draft.editing_id.is_some() {
            "Edit Cloud Host"
        } else {
            "New Cloud Host"
        };

        let make_field = |id: &'static str,
                          label: &'static str,
                          val: &str,
                          field: ActiveInputField,
                          cx: &mut Context<Self>| {
            let active = self.active_field == field;
            let selected_all = active && self.select_all_active;
            div()
                .flex()
                .flex_col()
                .gap(px(3.0))
                .min_w(px(136.0))
                .child(
                    div()
                        .text_size(px(11.0))
                        .text_color(rgba_color(t.text_muted))
                        .child(label),
                )
                .child(
                    div()
                        .id(id)
                        .h(px(26.0))
                        .px(px(8.0))
                        .flex()
                        .items_center()
                        .rounded(px(4.0))
                        .bg(if selected_all {
                            rgba_color(t.selection_bg)
                        } else {
                            rgba_color(t.input_bg)
                        })
                        .border_1()
                        .border_color(if active {
                            rgba_color(t.border_focus)
                        } else {
                            rgba_color(t.input_border)
                        })
                        .font(mono_font())
                        .text_size(px(12.0))
                        .text_color(rgba_color(t.text_primary))
                        .cursor_text()
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.active_field = field;
                            this.select_all_active = false;
                            window.focus(&this.focus_handle);
                            cx.notify();
                        }))
                        .child(if val.is_empty() {
                            "—".to_owned()
                        } else {
                            val.to_owned()
                        }),
                )
        };

        div()
            .w_full()
            .px(px(16.0))
            .py(px(12.0))
            .bg(rgba_color(t.surface_1))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(13.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(t.text_strong))
                            .child(title),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .id("host-draft-os")
                                    .h(px(24.0))
                                    .px(px(8.0))
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(rgba_color(t.border_subtle))
                                    .bg(rgba_color(t.surface_2))
                                    .flex()
                                    .items_center()
                                    .gap(px(4.0))
                                    .cursor_pointer()
                                    .text_size(px(11.0))
                                    .text_color(rgba_color(t.text_primary))
                                    .on_click(cx.listener(|this, _, _w, cx| {
                                        this.cycle_draft_os(cx);
                                    }))
                                    .child(color_svg_icon(
                                        os_icon_path(draft_os_kind, is_dark),
                                        14.0,
                                    ))
                                    .child(format!("OS: {}", draft.os.as_str()))
                                    .child(codicon(
                                        icon::CHEVRON_DOWN,
                                        11.0,
                                        hsla_color(t.text_muted),
                                    )),
                            )
                            .child(
                                div()
                                    .id("host-draft-save")
                                    .h(px(24.0))
                                    .px(px(10.0))
                                    .rounded(px(4.0))
                                    .bg(rgba_color(t.accent_primary_button))
                                    .flex()
                                    .items_center()
                                    .cursor_pointer()
                                    .text_size(px(11.0))
                                    .text_color(rgb(0xFFFFFF))
                                    .on_click(cx.listener(|this, _, _w, cx| {
                                        this.save_editor_draft(cx);
                                    }))
                                    .child("Save"),
                            )
                            .child(
                                div()
                                    .id("host-draft-cancel")
                                    .h(px(24.0))
                                    .px(px(8.0))
                                    .rounded(px(4.0))
                                    .border_1()
                                    .border_color(rgba_color(t.border_subtle))
                                    .flex()
                                    .items_center()
                                    .cursor_pointer()
                                    .text_size(px(11.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .on_click(cx.listener(|this, _, _w, cx| {
                                        this.editor_draft = None;
                                        this.active_field = ActiveInputField::Filter;
                                        cx.notify();
                                    }))
                                    .child("Cancel"),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap(px(8.0))
                    .child(make_field(
                        "draft-alias",
                        "Alias",
                        &draft.alias,
                        ActiveInputField::EditAlias,
                        cx,
                    ))
                    .child(make_field(
                        "draft-name",
                        "Display Name",
                        &draft.name,
                        ActiveInputField::EditName,
                        cx,
                    ))
                    .child(make_field(
                        "draft-hostname",
                        "Hostname / IP",
                        &draft.hostname,
                        ActiveInputField::EditHostname,
                        cx,
                    ))
                    .child(make_field(
                        "draft-port",
                        "Port",
                        &draft.port,
                        ActiveInputField::EditPort,
                        cx,
                    ))
                    .child(make_field(
                        "draft-user",
                        "User",
                        &draft.user,
                        ActiveInputField::EditUser,
                        cx,
                    ))
                    .child(make_field(
                        "draft-dir",
                        "Default Dir",
                        &draft.default_dir,
                        ActiveInputField::EditDefaultDir,
                        cx,
                    ))
                    .child(make_field(
                        "draft-proxy",
                        "ProxyJump",
                        &draft.proxy_jump,
                        ActiveInputField::EditProxyJump,
                        cx,
                    )),
            )
    }

    fn render_host_card(&self, host: &HostSpec, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let card_bg = if is_dark { rgb(0x242424) } else { rgb(0xF8F8F8) };
        let hover_bg = rgba_color(t.command_center_hover_bg);

        let os_kind = OsIconKind::resolve(host.os.as_str(), Some(&host.name));
        let os_desc = os_kind.descriptor();
        let os_bg = os_desc.badge_bg(t.appearance);
        let os_border = os_desc.badge_border(t.appearance);

        let user_prefix = host
            .user
            .as_deref()
            .filter(|u| !u.is_empty())
            .map(|u| format!("{u}@"))
            .unwrap_or_default();
        let endpoint = format!("{user_prefix}{}:{}", host.hostname, host.port);
        let endpoint_copy = endpoint.clone();

        let is_probing = self.probing_hosts.contains_key(&host.id);
        let (status_text, status_color, hollow_dot) = if is_probing {
            ("Testing…".to_owned(), t.info, false)
        } else if let Some(probe) = self.probes.get(&host.id) {
            if probe.reachable {
                let rtt = probe
                    .latency_ms
                    .map(|ms| format!("{ms} ms"))
                    .unwrap_or_else(|| "Online".to_owned());
                (rtt, t.success, false)
            } else {
                ("Failing".to_owned(), t.danger, false)
            }
        } else {
            ("Untested".to_owned(), t.text_muted, true)
        };

        let source_tag = match host.source {
            HostSource::User => "AEXUS",
            HostSource::SshConfig => "SSH_CONFIG",
            HostSource::LegacyImport => "IMPORTED",
        };

        let host_for_ssh = host.clone();
        let host_for_browse = host.clone();
        let host_for_edit = host.clone();
        let id_for_test = host.id.clone();
        let id_for_delete = host.id.clone();

        let status_dot = if hollow_dot {
            div()
                .w(px(6.0))
                .h(px(6.0))
                .rounded_full()
                .border_1()
                .border_color(rgba_color(status_color))
        } else {
            div()
                .w(px(6.0))
                .h(px(6.0))
                .rounded_full()
                .bg(rgba_color(status_color))
        };

        let mut card = div()
            .id(SharedString::from(format!("host-card-{}", host.id)))
            .w(px(340.0))
            .px(px(14.0))
            .py(px(12.0))
            .rounded(px(10.0))
            .bg(card_bg)
            .border_1()
            .border_color(rgba_color(t.border_subtle))
            .hover(|s| s.border_color(rgba_color(t.accent.with_alpha(0.36))))
            .flex()
            .flex_col()
            .gap(px(8.0));

        // Row 1: 18×18 OS vector SVG + alias + source badge + status dot & latency
        let row1 = div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .min_w_0()
                    .flex_1()
                    .child(
                        div()
                            .w(px(28.0))
                            .h(px(28.0))
                            .rounded(px(7.0))
                            .flex_shrink_0()
                            .bg(rgba_color(os_bg))
                            .border_1()
                            .border_color(rgba_color(os_border))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(color_svg_icon(os_icon_path(os_kind, is_dark), 20.0)),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .min_w_0()
                            .child(
                                div()
                                    .text_size(px(13.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgba_color(t.text_strong))
                                    .truncate()
                                    .child(host.alias.clone()),
                            )
                            .child(
                                div()
                                    .px(px(5.0))
                                    .py(px(1.0))
                                    .rounded(px(3.0))
                                    .flex_shrink_0()
                                    .bg(rgba_color(t.surface_sunken))
                                    .text_size(px(10.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(source_tag),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .flex_shrink_0()
                    .child(status_dot)
                    .child(
                        div()
                            .text_size(px(11.0))
                            .text_color(rgba_color(status_color))
                            .child(status_text),
                    ),
            );

        // Row 2: Monospace endpoint + SVG copy button
        let row2 = div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(6.0))
            .child(
                div()
                    .font(mono_font())
                    .text_size(px(12.0))
                    .text_color(rgba_color(t.text_muted))
                    .truncate()
                    .child(endpoint),
            )
            .child(
                div()
                    .id(SharedString::from(format!("host-copy-{}", host.id)))
                    .w(px(20.0))
                    .h(px(20.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .flex_shrink_0()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(move |_this, _, _w, cx| {
                        cx.write_to_clipboard(ClipboardItem::new_string(endpoint_copy.clone()));
                    }))
                    .child(codicon(icon::COPY, 13.0, hsla_color(t.text_muted))),
            );

        card = card.child(row1).child(row2);

        // Optional ProxyJump pill
        if let Some(ref jump) = host.proxy_jump
            && !jump.trim().is_empty()
        {
            card = card.child(
                div().flex().items_center().child(
                    div()
                        .px(px(6.0))
                        .py(px(1.0))
                        .rounded(px(4.0))
                        .bg(rgba_color(t.cloud_pill_bg))
                        .text_size(px(10.5))
                        .text_color(rgba_color(t.cloud_pill_fg))
                        .child(format!("ProxyJump: {jump}")),
                ),
            );
        }

        // Row 3: Clean SVG action row (SSH Terminal, Test, Browse, Edit, Trash)
        card = card.child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(6.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(5.0))
                        .child(
                            div()
                                .id(SharedString::from(format!("host-ssh-{}", host.id)))
                                .h(px(24.0))
                                .px(px(8.0))
                                .rounded(px(4.0))
                                .bg(rgba_color(t.accent_primary_button))
                                .hover(|s| s.bg(rgba_color(t.accent_primary_button_hover)))
                                .flex()
                                .items_center()
                                .gap(px(5.0))
                                .cursor_pointer()
                                .text_size(px(11.0))
                                .text_color(rgb(0xFFFFFF))
                                .on_click(cx.listener(move |this, _, _w, cx| {
                                    this.open_ssh_terminal(host_for_ssh.clone(), cx);
                                }))
                                .child(codicon(icon::TERMINAL, 13.0, rgb(0xFFFFFF)))
                                .child("SSH Terminal"),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("host-test-{}", host.id)))
                                .h(px(24.0))
                                .px(px(7.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(rgba_color(t.border_subtle))
                                .hover(move |s| s.bg(hover_bg))
                                .flex()
                                .items_center()
                                .gap(px(4.0))
                                .cursor_pointer()
                                .text_size(px(11.0))
                                .text_color(rgba_color(t.text_primary))
                                .on_click(cx.listener(move |this, _, _w, cx| {
                                    this.probe_single_host(id_for_test.clone(), cx);
                                }))
                                .child(codicon(icon::REFRESH, 12.0, hsla_color(t.text_muted)))
                                .child("Test"),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("host-browse-{}", host.id)))
                                .h(px(24.0))
                                .px(px(7.0))
                                .rounded(px(4.0))
                                .border_1()
                                .border_color(rgba_color(t.border_subtle))
                                .hover(move |s| s.bg(hover_bg))
                                .flex()
                                .items_center()
                                .gap(px(4.0))
                                .cursor_pointer()
                                .text_size(px(11.0))
                                .text_color(rgba_color(t.text_primary))
                                .on_click(cx.listener(move |this, _, _w, cx| {
                                    this.browse_host_dir(host_for_browse.clone(), cx);
                                }))
                                .child(codicon(icon::FOLDER, 12.0, hsla_color(t.text_muted)))
                                .child("Browse"),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(2.0))
                        .child(
                            div()
                                .id(SharedString::from(format!("host-edit-{}", host.id)))
                                .w(px(24.0))
                                .h(px(24.0))
                                .rounded(px(4.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .hover(move |s| s.bg(hover_bg))
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.editor_draft =
                                        Some(HostEditorDraft::from_spec(&host_for_edit));
                                    this.active_field = ActiveInputField::EditHostname;
                                    window.focus(&this.focus_handle);
                                    cx.notify();
                                }))
                                .child(codicon(icon::EDIT, 13.0, hsla_color(t.text_muted))),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("host-del-{}", host.id)))
                                .w(px(24.0))
                                .h(px(24.0))
                                .rounded(px(4.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .hover(move |s| s.bg(hover_bg))
                                .on_click(cx.listener(move |this, _, _w, cx| {
                                    this.delete_host(id_for_delete.clone(), cx);
                                }))
                                .child(codicon(icon::TRASH, 13.0, hsla_color(t.text_muted))),
                        ),
                ),
        );

        // Inline remote directory preview using 14×14 SVG icons (ZERO emojis!)
        if let Some(browse) = self.browse_results.get(&host.id) {
            let preview = match browse {
                BrowseState::Loading => div()
                    .p(px(8.0))
                    .rounded(px(6.0))
                    .bg(rgba_color(t.editor_bg))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .text_size(px(11.5))
                    .text_color(rgba_color(t.text_muted))
                    .child("Listing remote directory via SFTP…"),
                BrowseState::Error(err) => div()
                    .p(px(8.0))
                    .rounded(px(6.0))
                    .bg(rgba_color(t.danger.with_alpha(0.12)))
                    .border_1()
                    .border_color(rgba_color(t.danger.with_alpha(0.35)))
                    .text_size(px(11.5))
                    .text_color(rgba_color(t.danger))
                    .child(format!("Browse error: {err}")),
                BrowseState::Loaded { path, entries } => {
                    let mut list = div()
                        .p(px(8.0))
                        .rounded(px(6.0))
                        .bg(rgba_color(t.editor_bg))
                        .border_1()
                        .border_color(rgba_color(t.border_subtle))
                        .flex()
                        .flex_col()
                        .gap(px(3.0))
                        .font(mono_font())
                        .text_size(px(11.5))
                        .child(
                            div()
                                .text_color(rgba_color(t.accent))
                                .child(format!("{path} ({} entries)", entries.len())),
                        );
                    for entry in entries.iter().take(10) {
                        let (entry_icon, entry_icon_color) = if entry.is_dir {
                            (icon::FOLDER, hsla_color(t.accent))
                        } else {
                            (icon::FILE, hsla_color(t.text_muted))
                        };
                        list = list.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .text_color(rgba_color(t.text_primary))
                                .child(codicon(entry_icon, 14.0, entry_icon_color))
                                .child(entry.name.clone()),
                        );
                    }
                    if entries.len() > 10 {
                        list = list.child(
                            div()
                                .text_color(rgba_color(t.text_muted))
                                .child(format!("… and {} more", entries.len() - 10)),
                        );
                    }
                    list
                }
            };
            card = card.child(preview);
        }

        card
    }
}

impl Focusable for CloudHostsView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for CloudHostsView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let all_hosts = self.ctx.remote.list_hosts();
        let query = self.filter_query.trim().to_ascii_lowercase();

        let filtered: Vec<HostSpec> = all_hosts
            .iter()
            .filter(|h| self.os_filter.matches(h.os))
            .filter(|h| self.matches_status_filter(&h.id))
            .filter(|h| {
                if query.is_empty() {
                    return true;
                }
                h.alias.to_ascii_lowercase().contains(&query)
                    || h.name.to_ascii_lowercase().contains(&query)
                    || h.hostname.to_ascii_lowercase().contains(&query)
                    || h.user
                        .as_deref()
                        .is_some_and(|u| u.to_ascii_lowercase().contains(&query))
            })
            .cloned()
            .collect();

        let mut root = div()
            .id("cloud-hosts-studio-root")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(t.editor_bg))
            .font(ui_font())
            .child(self.render_header(&all_hosts, cx))
            .child(self.render_filter_strip(cx));

        if let Some(ref draft) = self.editor_draft {
            root = root.child(self.render_editor_panel(draft, cx));
        }

        if let Some(ref notice) = self.status_notice {
            root = root.child(
                div()
                    .w_full()
                    .px(px(16.0))
                    .py(px(4.0))
                    .bg(rgba_color(t.surface_1))
                    .border_b_1()
                    .border_color(rgba_color(t.border_subtle))
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(notice.clone()),
            );
        }

        let mut grid = div()
            .id("cloud-hosts-card-grid")
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.scroll_handle)
            .px(px(16.0))
            .py(px(12.0))
            .flex()
            .flex_wrap()
            .items_start()
            .gap(px(10.0));

        if filtered.is_empty() {
            grid = grid.child(
                div()
                    .w_full()
                    .py(px(40.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(8.0))
                    .child(codicon(
                        icon::CLOUD,
                        28.0,
                        hsla_color(t.text_muted.with_alpha(0.5)),
                    ))
                    .child(
                        div()
                            .text_size(px(13.0))
                            .text_color(rgba_color(t.text_primary))
                            .child("No matching cloud hosts"),
                    )
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(rgba_color(t.text_muted))
                            .child("Click Import or New Host above to configure SSH targets"),
                    ),
            );
        } else {
            for host in &filtered {
                grid = grid.child(self.render_host_card(host, cx));
            }
        }

        root.child(grid)
    }
}
