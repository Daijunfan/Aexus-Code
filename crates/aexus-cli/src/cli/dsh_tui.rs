//! Built-in interactive DSH TTY bridge (`aexus-code internal dsh-tui`) used as Tier 2 native PTY
//! host for DSH 0.2.2-rc.1 when no `$DSH_HOME/profiles/tui` profile is installed.
//!
//! Drives `dsh --profile acp` over JSON-RPC 2.0 stdio with automatic fallback to
//! `dsh --profile headless` if ACP initialization fails. All terminal output uses the official
//! VS Code Dark Modern / Light Modern high-contrast palette (sky blue `#4DAAFC` / `#005FB8` and
//! crisp neutral gray `#9D9D9D` / `#616161`), strictly avoiding low-contrast ANSI dark blue
//! (SGR 34 / 256-color 17..21) and muddy terminal dim (`\x1b[2m`).

use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use aexus_contract::EngineKind;
use aexus_session::{
    augmented_path_env, discover_local_sessions_for_engine, load_discovered_history,
    resolve_binary, subprocess_proxy_env,
};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// Options for the built-in DSH interactive TTY bridge.
#[derive(Debug, Clone)]
pub struct DshTuiOptions {
    pub cwd: String,
    pub session_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<String>,
}

/// Terminal color profile aligned with official VS Code Dark Modern / Light Modern tokens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DshColorMode {
    DarkModern,
    LightModern,
    NoColor,
}

/// High-contrast ANSI SGR palette for DSH TUI chrome, Markdown blocks, tool calls, and links.
#[derive(Debug, Clone, Copy)]
pub(crate) struct DshTuiPalette {
    pub(crate) mode: DshColorMode,
    pub(crate) truecolor: bool,
    pub(crate) accent: &'static str,
    pub(crate) accent_bold: &'static str,
    pub(crate) link: &'static str,
    pub(crate) code_inline: &'static str,
    pub(crate) code_block: &'static str,
    pub(crate) neutral_gray: &'static str,
    pub(crate) neutral_bold: &'static str,
    pub(crate) prompt: &'static str,
    pub(crate) warning: &'static str,
    pub(crate) error: &'static str,
    pub(crate) reset: &'static str,
}

impl DshTuiPalette {
    pub(crate) fn from_env() -> Self {
        let no_color = std::env::var_os("NO_COLOR").is_some_and(|v| !v.is_empty());
        let term = std::env::var("TERM").ok();
        let colorterm = std::env::var("COLORTERM").ok();
        let theme_hint = std::env::var("AEXUS_THEME")
            .ok()
            .or_else(|| std::env::var("VSCODE_THEME_KIND").ok())
            .or_else(|| std::env::var("TERM_THEME").ok());
        let colorfgbg = std::env::var("COLORFGBG").ok();
        Self::resolve(
            no_color,
            term.as_deref(),
            colorterm.as_deref(),
            theme_hint.as_deref(),
            colorfgbg.as_deref(),
        )
    }

    pub(crate) fn resolve(
        no_color: bool,
        term: Option<&str>,
        colorterm: Option<&str>,
        theme_hint: Option<&str>,
        colorfgbg: Option<&str>,
    ) -> Self {
        if no_color || term.is_some_and(|t| t.eq_ignore_ascii_case("dumb")) {
            return Self::no_color();
        }
        let truecolor = match colorterm {
            Some(ct) => {
                let low = ct.trim().to_ascii_lowercase();
                low != "0" && low != "ansi" && low != "16color"
            }
            None => !term.is_some_and(|t| t.eq_ignore_ascii_case("vt100")),
        };
        let is_light = detect_light_background(theme_hint, colorfgbg);
        if is_light {
            Self::light_modern(truecolor)
        } else {
            Self::dark_modern(truecolor)
        }
    }

    pub(crate) const fn dark_modern(truecolor: bool) -> Self {
        if truecolor {
            // Official VS Code Dark Modern (`#1F1F1F` / `#181818`):
            // - Accent / Link: `#4DAAFC` (7.54:1 contrast on `#1F1F1F`)
            // - Active / Code: `#6BCEFF` (10.6:1 contrast on `#1F1F1F`)
            // - Neutral Gray:  `#9D9D9D` (6.55:1 contrast on `#1F1F1F`)
            // - Warning:       `#CCA700`
            // - Error:         `#F85149`
            Self {
                mode: DshColorMode::DarkModern,
                truecolor: true,
                accent: "\x1b[38;2;77;170;252m",
                accent_bold: "\x1b[1;38;2;77;170;252m",
                link: "\x1b[4;38;2;77;170;252m",
                code_inline: "\x1b[38;2;107;206;255m",
                code_block: "\x1b[38;2;212;212;212m",
                neutral_gray: "\x1b[38;2;157;157;157m",
                neutral_bold: "\x1b[1;38;2;157;157;157m",
                prompt: "\x1b[1;38;2;77;170;252m",
                warning: "\x1b[38;2;204;167;0m",
                error: "\x1b[1;38;2;248;81;73m",
                reset: "\x1b[0m",
            }
        } else {
            // SGR 94 (bright blue) / SGR 96 (bright cyan) + SGR 37 (light neutral gray)
            Self {
                mode: DshColorMode::DarkModern,
                truecolor: false,
                accent: "\x1b[94m",
                accent_bold: "\x1b[1;94m",
                link: "\x1b[4;96m",
                code_inline: "\x1b[96m",
                code_block: "\x1b[97m",
                neutral_gray: "\x1b[37m",
                neutral_bold: "\x1b[1;37m",
                prompt: "\x1b[1;96m",
                warning: "\x1b[93m",
                error: "\x1b[1;91m",
                reset: "\x1b[0m",
            }
        }
    }

    pub(crate) const fn light_modern(truecolor: bool) -> Self {
        if truecolor {
            // Official VS Code Light Modern (`#FFFFFF` / `#F8F8F8`):
            // - Accent / Link: `#005FB8` (6.47:1 contrast on `#FFFFFF`)
            // - Code Inline:   `#0451A5` (7.63:1 contrast on `#FFFFFF`)
            // - Neutral Gray:  `#616161` (6.28:1 contrast on `#FFFFFF`)
            // - Warning:       `#9A6700`
            // - Error:         `#D1242F`
            Self {
                mode: DshColorMode::LightModern,
                truecolor: true,
                accent: "\x1b[38;2;0;95;184m",
                accent_bold: "\x1b[1;38;2;0;95;184m",
                link: "\x1b[4;38;2;0;95;184m",
                code_inline: "\x1b[38;2;4;81;165m",
                code_block: "\x1b[38;2;59;59;59m",
                neutral_gray: "\x1b[38;2;97;97;97m",
                neutral_bold: "\x1b[1;38;2;97;97;97m",
                prompt: "\x1b[1;38;2;0;95;184m",
                warning: "\x1b[38;2;154;103;0m",
                error: "\x1b[1;38;2;209;36;47m",
                reset: "\x1b[0m",
            }
        } else {
            Self {
                mode: DshColorMode::LightModern,
                truecolor: false,
                accent: "\x1b[94m",
                accent_bold: "\x1b[1;94m",
                link: "\x1b[4;94m",
                code_inline: "\x1b[36m",
                code_block: "\x1b[30m",
                neutral_gray: "\x1b[90m",
                neutral_bold: "\x1b[1;90m",
                prompt: "\x1b[1;94m",
                warning: "\x1b[33m",
                error: "\x1b[1;31m",
                reset: "\x1b[0m",
            }
        }
    }

    pub(crate) const fn no_color() -> Self {
        Self {
            mode: DshColorMode::NoColor,
            truecolor: false,
            accent: "",
            accent_bold: "",
            link: "",
            code_inline: "",
            code_block: "",
            neutral_gray: "",
            neutral_bold: "",
            prompt: "",
            warning: "",
            error: "",
            reset: "",
        }
    }

    fn accent_sgr_params(&self) -> &'static str {
        match (self.mode, self.truecolor) {
            (DshColorMode::DarkModern, true) => "38;2;77;170;252",
            (DshColorMode::LightModern, true) => "38;2;0;95;184",
            (DshColorMode::DarkModern | DshColorMode::LightModern, false) => "94",
            (DshColorMode::NoColor, _) => "",
        }
    }

    fn neutral_gray_sgr_params(&self) -> &'static str {
        match (self.mode, self.truecolor) {
            (DshColorMode::DarkModern, true) => "38;2;157;157;157",
            (DshColorMode::LightModern, true) => "38;2;97;97;97",
            (DshColorMode::DarkModern, false) => "37",
            (DshColorMode::LightModern, false) => "90",
            (DshColorMode::NoColor, _) => "",
        }
    }

    fn safe_blue_bg_sgr_params(&self) -> &'static str {
        match (self.mode, self.truecolor) {
            (DshColorMode::NoColor, _) => "",
            (DshColorMode::DarkModern, true) => "48;2;38;79;120",
            (DshColorMode::LightModern, true) => "48;2;204;229;255",
            (DshColorMode::DarkModern | DshColorMode::LightModern, false) => "100",
        }
    }
}

fn detect_light_background(theme_hint: Option<&str>, colorfgbg: Option<&str>) -> bool {
    if let Some(hint) = theme_hint {
        let low = hint.trim().to_ascii_lowercase();
        if low.contains("light") {
            return true;
        }
        if low.contains("dark") {
            return false;
        }
    }
    if let Some(cfg) = colorfgbg
        && let Some(bg_part) = cfg.rsplit(';').next()
        && let Ok(bg_idx) = bg_part.trim().parse::<u16>()
    {
        return matches!(bg_idx, 7 | 15 | 230..=255);
    }
    false
}

/// Runs the interactive DSH TTY REPL loop.
pub async fn run_dsh_tui(opts: DshTuiOptions) -> Result<()> {
    let palette = DshTuiPalette::from_env();
    let dsh_bin = resolve_binary("dsh")
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "dsh".to_owned());

    print_banner(&opts, &palette);
    if let Some(ref sid) = opts.session_id {
        replay_local_dsh_history(sid, &palette);
    }

    let mut acp_client = match DshAcpBridge::spawn(&dsh_bin, &opts, palette).await {
        Ok(client) => Some(client),
        Err(err) => {
            let clean_err = sanitize_high_contrast_ansi(&err.to_string(), &palette);
            let _ = writeln!(
                io::stderr(),
                "{}[dsh-tui]{} {}([fallback to `dsh --profile headless`]: {clean_err}){}",
                palette.warning,
                palette.reset,
                palette.neutral_gray,
                palette.reset
            );
            None
        }
    };

    let mut current_session_id = acp_client
        .as_ref()
        .and_then(|c| c.session_id.clone())
        .or_else(|| opts.session_id.clone());

    let (line_tx, mut line_rx) = tokio::sync::mpsc::unbounded_channel::<Option<String>>();
    std::thread::spawn(move || {
        let stdin = io::stdin();
        let mut locked = stdin.lock();
        let mut buf = String::new();
        loop {
            buf.clear();
            match locked.read_line(&mut buf) {
                Ok(0) => {
                    let _ = line_tx.send(None);
                    break;
                }
                Ok(_) => {
                    let _ = line_tx.send(Some(buf.clone()));
                }
                Err(_) => {
                    let _ = line_tx.send(None);
                    break;
                }
            }
        }
    });

    loop {
        print_prompt(&palette);
        let Some(maybe_line) = line_rx.recv().await else {
            break;
        };
        let Some(raw_line) = maybe_line else {
            break;
        };
        let prompt = raw_line.trim();
        if prompt.is_empty() {
            continue;
        }
        match prompt {
            "/exit" | "/quit" => break,
            "/clear" => {
                let _ = write!(io::stdout(), "\x1b[2J\x1b[H");
                let _ = io::stdout().flush();
                continue;
            }
            _ => {}
        }

        if let Some(ref mut acp) = acp_client {
            if let Err(err) = acp.prompt(prompt).await {
                let clean_err = sanitize_high_contrast_ansi(&err.to_string(), &palette);
                let _ = writeln!(
                    io::stderr(),
                    "\n{}[dsh-tui] ACP error: {clean_err}{}",
                    palette.error,
                    palette.reset
                );
            }
            let _ = writeln!(io::stdout());
            let _ = io::stdout().flush();
        } else {
            match run_headless_turn(
                &dsh_bin,
                &opts.cwd,
                current_session_id.as_deref(),
                prompt,
                &palette,
            )
            .await
            {
                Ok(maybe_sid) => {
                    if current_session_id.is_none() {
                        current_session_id = maybe_sid;
                    }
                }
                Err(err) => {
                    let clean_err = sanitize_high_contrast_ansi(&err.to_string(), &palette);
                    let _ = writeln!(
                        io::stderr(),
                        "{}[dsh-tui] error: {clean_err}{}",
                        palette.error,
                        palette.reset
                    );
                }
            }
        }
    }

    if let Some(mut acp) = acp_client {
        acp.shutdown().await;
    }
    Ok(())
}

pub(crate) fn format_banner(opts: &DshTuiOptions, p: &DshTuiPalette) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "{}Aexus DSH Interactive Bridge{}\n",
        p.accent_bold, p.reset
    ));
    out.push_str(&format!(
        "  {}cwd:{} {}  {}session:{} {}",
        p.neutral_gray,
        p.reset,
        opts.cwd,
        p.neutral_gray,
        p.reset,
        opts.session_id.as_deref().unwrap_or("(new)"),
    ));
    if let Some(ref model) = opts.model.as_deref().filter(|s| !s.trim().is_empty()) {
        out.push_str(&format!("  {}model:{} {model}", p.neutral_gray, p.reset));
    }
    out.push('\n');
    out.push_str(&format!(
        "  {}commands:{} {}/clear{}  {}/exit{}  {}(Ctrl+D to quit){}\n\n",
        p.neutral_gray,
        p.reset,
        p.accent,
        p.reset,
        p.accent,
        p.reset,
        p.neutral_gray,
        p.reset,
    ));
    out
}

fn print_banner(opts: &DshTuiOptions, p: &DshTuiPalette) {
    let rendered = format_banner(opts, p);
    let mut out = io::stdout().lock();
    let _ = write!(out, "{rendered}");
    let _ = out.flush();
}

pub(crate) fn format_prompt(p: &DshTuiPalette) -> String {
    format!("{}dsh>{} ", p.prompt, p.reset)
}

fn print_prompt(p: &DshTuiPalette) {
    let rendered = format_prompt(p);
    let mut out = io::stdout().lock();
    let _ = write!(out, "{rendered}");
    let _ = out.flush();
}

fn replay_local_dsh_history(session_id: &str, p: &DshTuiPalette) {
    let source = discover_local_sessions_for_engine(EngineKind::Dsh, None)
        .into_iter()
        .find(|session| session.external_session_id == session_id)
        .and_then(|session| session.source_path);
    if let Ok(messages) = load_discovered_history(EngineKind::Dsh, session_id, source.as_deref()) {
        let tail: Vec<_> = messages
            .iter()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        if !tail.is_empty() {
            let mut out = io::stdout().lock();
            let _ = writeln!(
                out,
                "{}─── recent history ({} messages) ───{}",
                p.neutral_gray,
                messages.len(),
                p.reset
            );
            for msg in tail {
                let role = format!("{:?}", msg.role).to_ascii_lowercase();
                let preview = msg.text.trim();
                if !preview.is_empty() {
                    let clipped: String = preview.chars().take(200).collect();
                    let role_style = if role == "user" {
                        p.accent_bold
                    } else {
                        p.neutral_bold
                    };
                    let body = style_markdown_block(&clipped, p);
                    let _ = writeln!(out, "{role_style}[{role}]{} {body}", p.reset);
                }
            }
            let _ = writeln!(
                out,
                "{}────────────────────────────────────{}\n",
                p.neutral_gray, p.reset
            );
            let _ = out.flush();
        }
    }
}

/// Structured ACP `session/update` rendering event for readable multi-step terminal output.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AcpDisplayEvent<'a> {
    MessageChunk(&'a str),
    ThoughtChunk(&'a str),
    ToolUpdate {
        call_id: String,
        title: String,
        status: Option<String>,
    },
}

pub(crate) fn classify_acp_session_update(msg: &Value) -> Option<AcpDisplayEvent<'_>> {
    if msg.get("method").and_then(Value::as_str) != Some("session/update") {
        return None;
    }
    let update = msg.get("params")?.get("update")?;
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    match kind {
        "agent_message_chunk" | "assistant_delta" => update
            .get("content")
            .and_then(|c| c.get("text"))
            .or_else(|| update.get("text"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(AcpDisplayEvent::MessageChunk),
        "agent_thought_chunk" => update
            .get("content")
            .and_then(|c| c.get("text"))
            .or_else(|| update.get("text"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(AcpDisplayEvent::ThoughtChunk),
        "tool_call" | "tool_call_update" => {
            let call_id = update
                .get("toolCallId")
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            let title = update
                .get("title")
                .or_else(|| update.get("name"))
                .or_else(|| update.get("toolName"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .trim()
                .to_owned();
            let status = update
                .get("status")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            Some(AcpDisplayEvent::ToolUpdate {
                call_id,
                title,
                status,
            })
        }
        _ => None,
    }
}

pub(crate) fn format_tool_update_line(
    title: &str,
    status: Option<&str>,
    p: &DshTuiPalette,
) -> String {
    let clean_title = sanitize_high_contrast_ansi(title, p);
    match status {
        Some(st) if st.eq_ignore_ascii_case("failed") || st.eq_ignore_ascii_case("error") => {
            format!(
                "  {}● {clean_title}{} {}[{st}]{}\n",
                p.accent_bold, p.reset, p.error, p.reset
            )
        }
        Some(st) => format!(
            "  {}● {clean_title}{} {}[{st}]{}\n",
            p.accent_bold, p.reset, p.neutral_gray, p.reset
        ),
        None => format!("  {}● {clean_title}{}\n", p.accent_bold, p.reset),
    }
}

/// Stateful streaming renderer for ACP turns so thoughts, tool calls, code blocks, headings,
/// and links render with crisp VS Code Modern contrast without delaying prose chunks.
#[derive(Default)]
struct AcpTurnStreamRenderer {
    in_thought: bool,
    at_line_start: bool,
    in_code_block: bool,
    buffered_special_line: Option<String>,
    seen_tool_states: HashMap<String, String>,
}

impl AcpTurnStreamRenderer {
    fn new() -> Self {
        Self {
            in_thought: false,
            at_line_start: true,
            in_code_block: false,
            buffered_special_line: None,
            seen_tool_states: HashMap::new(),
        }
    }

    fn on_event(&mut self, ev: AcpDisplayEvent<'_>, p: &DshTuiPalette) -> String {
        let mut out = String::new();
        match ev {
            AcpDisplayEvent::ThoughtChunk(chunk) => {
                self.flush_special_line(&mut out, p);
                if !self.in_thought {
                    if !self.at_line_start {
                        out.push('\n');
                    }
                    out.push_str(&format!("{}[thinking]{} ", p.neutral_bold, p.reset));
                    self.in_thought = true;
                    self.at_line_start = false;
                }
                let clean = sanitize_high_contrast_ansi(chunk, p);
                out.push_str(p.neutral_gray);
                out.push_str(&clean);
                out.push_str(p.reset);
                self.at_line_start = clean.ends_with('\n');
            }
            AcpDisplayEvent::ToolUpdate {
                call_id,
                title,
                status,
            } => {
                let state_sig = format!("{}|{}", title, status.as_deref().unwrap_or(""));
                if !call_id.is_empty() {
                    if self.seen_tool_states.get(&call_id) == Some(&state_sig) {
                        return out;
                    }
                    self.seen_tool_states.insert(call_id, state_sig);
                }
                self.finish_thought_if_needed(&mut out, p);
                self.flush_special_line(&mut out, p);
                if !self.at_line_start {
                    out.push('\n');
                }
                out.push_str(&format_tool_update_line(&title, status.as_deref(), p));
                self.at_line_start = true;
            }
            AcpDisplayEvent::MessageChunk(chunk) => {
                self.finish_thought_if_needed(&mut out, p);
                self.push_message_chunk(chunk, &mut out, p);
            }
        }
        out
    }

    fn finish_turn(&mut self, p: &DshTuiPalette) -> String {
        let mut out = String::new();
        self.finish_thought_if_needed(&mut out, p);
        self.flush_special_line(&mut out, p);
        if self.in_code_block {
            self.in_code_block = false;
            out.push_str(p.reset);
        }
        out
    }

    fn finish_thought_if_needed(&mut self, out: &mut String, p: &DshTuiPalette) {
        if self.in_thought {
            self.in_thought = false;
            out.push_str(p.reset);
            if !self.at_line_start {
                out.push('\n');
                self.at_line_start = true;
            }
        }
    }

    fn flush_special_line(&mut self, out: &mut String, p: &DshTuiPalette) {
        if let Some(line) = self.buffered_special_line.take() {
            out.push_str(&style_single_markdown_line(
                &line,
                &mut self.in_code_block,
                p,
            ));
            self.at_line_start = false;
        }
    }

    fn push_message_chunk(&mut self, chunk: &str, out: &mut String, p: &DshTuiPalette) {
        for segment in chunk.split_inclusive('\n') {
            let has_nl = segment.ends_with('\n');
            let body = segment.strip_suffix('\n').unwrap_or(segment);

            if let Some(mut buf) = self.buffered_special_line.take() {
                buf.push_str(body);
                if has_nl {
                    out.push_str(&style_single_markdown_line(&buf, &mut self.in_code_block, p));
                    out.push('\n');
                    self.at_line_start = true;
                } else {
                    self.buffered_special_line = Some(buf);
                }
                continue;
            }

            let trimmed_start = body.trim_start();
            let may_be_special = self.at_line_start
                && (trimmed_start.starts_with('#')
                    || trimmed_start.starts_with("```")
                    || trimmed_start == "`"
                    || trimmed_start == "``");

            if may_be_special && !has_nl {
                self.buffered_special_line = Some(body.to_owned());
                self.at_line_start = false;
                continue;
            }

            if self.at_line_start && has_nl {
                out.push_str(&style_single_markdown_line(
                    body,
                    &mut self.in_code_block,
                    p,
                ));
                out.push('\n');
                self.at_line_start = true;
            } else {
                if self.in_code_block {
                    let clean = sanitize_high_contrast_ansi(body, p);
                    out.push_str(p.code_block);
                    out.push_str(&clean);
                    out.push_str(p.reset);
                } else {
                    out.push_str(&style_inline_markdown_and_links(body, p));
                }
                if has_nl {
                    out.push('\n');
                    self.at_line_start = true;
                } else if !body.is_empty() {
                    self.at_line_start = false;
                }
            }
        }
    }
}

struct DshAcpBridge {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    session_id: Option<String>,
    palette: DshTuiPalette,
}

impl DshAcpBridge {
    async fn spawn(dsh_bin: &str, opts: &DshTuiOptions, palette: DshTuiPalette) -> Result<Self> {
        let mut cmd = Command::new(dsh_bin);
        cmd.args(["--profile", "acp"])
            .env_remove("CLAUDECODE")
            .env("PATH", augmented_path_env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for (k, v) in subprocess_proxy_env() {
            cmd.env(k, v);
        }
        if Path::new(&opts.cwd).is_dir() {
            cmd.current_dir(&opts.cwd);
        }
        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn `{dsh_bin} --profile acp`"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing dsh stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing dsh stdout"))?;

        let mut bridge = Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
            session_id: None,
            palette,
        };

        let init_req = build_acp_request(
            bridge.take_id(),
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": { "name": "aexus-code", "version": env!("CARGO_PKG_VERSION") }
            }),
        );
        let _ = bridge.rpc_call(init_req, Duration::from_secs(10)).await?;

        let sid = if let Some(ref existing) = opts.session_id {
            let load_req = build_acp_request(
                bridge.take_id(),
                "session/load",
                json!({ "sessionId": existing, "cwd": opts.cwd, "mcpServers": [] }),
            );
            bridge.rpc_call(load_req, Duration::from_secs(10)).await?;
            existing.clone()
        } else {
            bridge.create_new_session(&opts.cwd).await?
        };
        bridge.session_id = Some(sid.clone());

        if let Some(ref model) = opts.model {
            let req = build_acp_request(
                bridge.take_id(),
                "session/set_config_option",
                json!({ "sessionId": sid, "configId": "model", "value": model }),
            );
            let _ = bridge.rpc_call(req, Duration::from_secs(5)).await;
        }
        if let Some(ref effort) = opts.effort {
            let req = build_acp_request(
                bridge.take_id(),
                "session/set_config_option",
                json!({ "sessionId": sid, "configId": "effort", "value": effort }),
            );
            let _ = bridge.rpc_call(req, Duration::from_secs(5)).await;
        }
        if let Some(ref mode) = opts.mode {
            let req = build_acp_request(
                bridge.take_id(),
                "session/set_mode",
                json!({ "sessionId": sid, "modeId": mode }),
            );
            let _ = bridge.rpc_call(req, Duration::from_secs(5)).await;
        }

        Ok(bridge)
    }

    fn take_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    async fn create_new_session(&mut self, cwd: &str) -> Result<String> {
        let req = build_acp_request(
            self.take_id(),
            "session/new",
            json!({ "cwd": cwd, "mcpServers": [] }),
        );
        let res = self.rpc_call(req, Duration::from_secs(10)).await?;
        res.get("sessionId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| anyhow::anyhow!("ACP session/new returned no sessionId"))
    }

    async fn rpc_call(&mut self, req: Value, timeout: Duration) -> Result<Value> {
        let req_id = req.get("id").and_then(Value::as_u64).unwrap_or(0);
        let mut encoded = serde_json::to_string(&req)?;
        encoded.push('\n');
        self.stdin.write_all(encoded.as_bytes()).await?;
        self.stdin.flush().await?;

        let palette = self.palette;
        let fut = async {
            let mut line = String::new();
            let mut stream_renderer = AcpTurnStreamRenderer::new();
            loop {
                line.clear();
                let n = self.stdout.read_line(&mut line).await?;
                if n == 0 {
                    let tail = stream_renderer.finish_turn(&palette);
                    if !tail.is_empty() {
                        let mut out = io::stdout().lock();
                        let _ = write!(out, "{tail}");
                        let _ = out.flush();
                    }
                    bail!("dsh ACP process exited unexpectedly");
                }
                let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                if let Some(ev) = classify_acp_session_update(&msg) {
                    let rendered = stream_renderer.on_event(ev, &palette);
                    if !rendered.is_empty() {
                        let mut out = io::stdout().lock();
                        let _ = write!(out, "{rendered}");
                        let _ = out.flush();
                    }
                }
                if msg.get("id").and_then(Value::as_u64) == Some(req_id) {
                    let tail = stream_renderer.finish_turn(&palette);
                    if !tail.is_empty() {
                        let mut out = io::stdout().lock();
                        let _ = write!(out, "{tail}");
                        let _ = out.flush();
                    }
                    if let Some(err) = msg.get("error") {
                        bail!("ACP error: {err}");
                    }
                    return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        };
        tokio::time::timeout(timeout, fut)
            .await
            .map_err(|_| anyhow::anyhow!("timed out waiting for dsh ACP response"))?
    }

    async fn prompt(&mut self, text: &str) -> Result<()> {
        let sid = self
            .session_id
            .clone()
            .ok_or_else(|| anyhow::anyhow!("no active ACP session"))?;
        let req = build_acp_request(
            self.take_id(),
            "session/prompt",
            json!({
                "sessionId": sid,
                "prompt": [{ "type": "text", "text": text }]
            }),
        );
        let _ = self.rpc_call(req, Duration::from_secs(600)).await?;
        Ok(())
    }

    async fn shutdown(&mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

async fn run_headless_turn(
    dsh_bin: &str,
    cwd: &str,
    session_id: Option<&str>,
    prompt: &str,
    palette: &DshTuiPalette,
) -> Result<Option<String>> {
    let mut cmd = Command::new(dsh_bin);
    cmd.args(["--profile", "headless"])
        .env_remove("CLAUDECODE")
        .env("PATH", augmented_path_env())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in subprocess_proxy_env() {
        cmd.env(k, v);
    }
    if Path::new(cwd).is_dir() {
        cmd.current_dir(cwd);
    }
    if let Some(sid) = session_id {
        cmd.args(["--session-id", sid]);
    }
    cmd.arg(prompt);

    let output = cmd
        .output()
        .await
        .with_context(|| format!("failed to spawn `{dsh_bin} --profile headless`"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stdout.is_empty() {
        let rendered = style_markdown_block(stdout.trim_end(), palette);
        let _ = writeln!(io::stdout(), "{rendered}");
    }
    if !output.status.success() {
        bail!(
            "dsh headless exited with {:?}: {}",
            output.status.code(),
            sanitize_high_contrast_ansi(stderr.trim(), palette)
        );
    }
    Ok(session_id.map(ToOwned::to_owned))
}

/// Styles a multi-line Markdown/terminal text block with VS Code Modern high-contrast headings,
/// fenced code blocks, inline code, and links while scrubbing any raw low-contrast ANSI dark blues.
pub(crate) fn style_markdown_block(input: &str, p: &DshTuiPalette) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut in_code_block = false;
    let mut out = String::with_capacity(input.len() + 32);
    for (idx, line) in input.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(&style_single_markdown_line(line, &mut in_code_block, p));
    }
    out
}

fn style_single_markdown_line(line: &str, in_code_block: &mut bool, p: &DshTuiPalette) -> String {
    let sanitized = sanitize_high_contrast_ansi(line, p);
    let trimmed = sanitized.trim_start();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let lang = rest.trim();
        *in_code_block = !*in_code_block;
        if *in_code_block && !lang.is_empty() {
            return format!(
                "{}─── code ({lang}) ───{}",
                p.neutral_gray, p.reset
            );
        }
        return format!("{}────────────────────{}", p.neutral_gray, p.reset);
    }
    if *in_code_block {
        return format!("{}{sanitized}{}", p.code_block, p.reset);
    }
    if is_markdown_heading(trimmed) {
        return format!("{}{sanitized}{}", p.accent_bold, p.reset);
    }
    style_inline_markdown_and_links(&sanitized, p)
}

fn is_markdown_heading(trimmed: &str) -> bool {
    let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
    (1..=6).contains(&hashes) && trimmed.as_bytes().get(hashes) == Some(&b' ')
}

fn style_inline_markdown_and_links(input: &str, p: &DshTuiPalette) -> String {
    let sanitized = sanitize_high_contrast_ansi(input, p);
    if p.mode == DshColorMode::NoColor || sanitized.contains("\x1b[") {
        return sanitized;
    }
    let mut out = String::with_capacity(sanitized.len() + 24);
    let mut rest = sanitized.as_str();
    while !rest.is_empty() {
        let next_tick = rest.find('`');
        let next_md_link = find_markdown_link(rest);
        let next_bare_url = find_bare_url(rest);

        let earliest = [
            next_tick.map(|pos| (pos, 0u8)),
            next_md_link.map(|(pos, _, _, _)| (pos, 1u8)),
            next_bare_url.map(|(pos, _)| (pos, 2u8)),
        ]
        .into_iter()
        .flatten()
        .min_by_key(|(pos, prio)| (*pos, *prio));

        let Some((pos, kind)) = earliest else {
            out.push_str(rest);
            break;
        };

        out.push_str(&rest[..pos]);
        match kind {
            0 => {
                let after_open = &rest[pos + 1..];
                if let Some(end_rel) = after_open.find('`')
                    && end_rel > 0
                {
                    let code_span = &after_open[..end_rel];
                    out.push_str(&format!("{}`{code_span}`{}", p.code_inline, p.reset));
                    rest = &after_open[end_rel + 1..];
                } else {
                    out.push('`');
                    rest = after_open;
                }
            }
            1 => {
                let (_, total_len, label, url) = next_md_link.expect("matched markdown link");
                out.push_str(&format!(
                    "{}{label}{} {}({}){}{}",
                    p.accent_bold, p.reset, p.neutral_gray, p.link, url, p.neutral_gray
                ));
                out.push_str(p.reset);
                rest = &rest[pos + total_len..];
            }
            _ => {
                let (_, url_len) = next_bare_url.expect("matched bare url");
                let url = &rest[pos..pos + url_len];
                out.push_str(&format!("{}{url}{}", p.link, p.reset));
                rest = &rest[pos + url_len..];
            }
        }
    }
    out
}

fn find_markdown_link(s: &str) -> Option<(usize, usize, &str, &str)> {
    let mut offset = 0usize;
    while let Some(rel_open) = s[offset..].find('[') {
        let open = offset + rel_open;
        let after_bracket = &s[open + 1..];
        let Some(close_bracket) = after_bracket.find("](") else {
            return None;
        };
        let label = &after_bracket[..close_bracket];
        if !label.is_empty() && !label.contains('\n') && !label.contains('[') {
            let url_start = open + 1 + close_bracket + 2;
            if let Some(close_paren) = s[url_start..].find(')') {
                let url = &s[url_start..url_start + close_paren];
                if (url.starts_with("https://") || url.starts_with("http://"))
                    && !url.contains(char::is_whitespace)
                {
                    let total_len = (url_start + close_paren + 1) - open;
                    return Some((open, total_len, label, url));
                }
            }
        }
        offset = open + 1;
    }
    None
}

fn find_bare_url(s: &str) -> Option<(usize, usize)> {
    let pos = ["https://", "http://"]
        .into_iter()
        .filter_map(|scheme| s.find(scheme))
        .min()?;
    let tail = &s[pos..];
    let mut len = tail
        .find(|c: char| c.is_whitespace() || matches!(c, '>' | '"' | '\'' | '`'))
        .unwrap_or(tail.len());
    while len > 8
        && tail[..len]
            .chars()
            .next_back()
            .is_some_and(|c| matches!(c, '.' | ',' | ';' | ':' | ')' | ']'))
    {
        let last = tail[..len].chars().next_back().unwrap();
        len -= last.len_utf8();
    }
    (len > 8).then_some((pos, len))
}

/// Rewrites incoming ANSI CSI SGR sequences so low-contrast dark blues (`34`, `38;5;17..21`,
/// `38;5;24..27`, dark RGB navy) and muddy SGR faint/dim (`2`) are deterministically upgraded to
/// VS Code Modern high-contrast sky blue (`#4DAAFC` / `#005FB8`) and crisp neutral gray.
pub(crate) fn sanitize_high_contrast_ansi(input: &str, p: &DshTuiPalette) -> String {
    if !input.contains('\x1b') {
        return input.to_owned();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len() + 16);
    let mut i = 0usize;
    let mut copied_up_to = 0usize;

    while i < bytes.len() {
        if bytes[i] == 0x1b && bytes.get(i + 1) == Some(&b'[') {
            let mut j = i + 2;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || matches!(bytes[j], b';' | b':')) {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'm' {
                out.push_str(&input[copied_up_to..i]);
                let raw_params = &input[i + 2..j];
                out.push_str(&rewrite_sgr_sequence(raw_params, p));
                i = j + 1;
                copied_up_to = i;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&input[copied_up_to..]);
    out
}

fn rewrite_sgr_sequence(raw_params: &str, p: &DshTuiPalette) -> String {
    if p.mode == DshColorMode::NoColor {
        return String::new();
    }
    if raw_params.is_empty() {
        return "\x1b[0m".to_owned();
    }
    let tokens: Vec<&str> = raw_params.split(';').collect();
    let mut rewritten: Vec<String> = Vec::with_capacity(tokens.len() + 4);
    let mut idx = 0usize;

    while idx < tokens.len() {
        let tok = tokens[idx].trim();
        let Ok(code) = tok.parse::<u16>() else {
            if !tok.is_empty() {
                rewritten.push(tok.to_owned());
            }
            idx += 1;
            continue;
        };

        match code {
            // SGR 2 (faint/dim) renders at muddy ~50% alpha in terminals -> replace with crisp neutral gray.
            2 => {
                let gray = p.neutral_gray_sgr_params();
                if !gray.is_empty() {
                    rewritten.push(gray.to_owned());
                }
                idx += 1;
            }
            // Pure ANSI dark blue (SGR 34) is ~2.1:1 on `#1F1F1F` -> upgrade to VS Code Modern sky blue.
            34 => {
                let acc = p.accent_sgr_params();
                if !acc.is_empty() {
                    rewritten.push(acc.to_owned());
                }
                idx += 1;
            }
            // Pure ANSI dark blue background (SGR 44) -> readable VS Code selection slate.
            44 => {
                let bg = p.safe_blue_bg_sgr_params();
                if !bg.is_empty() {
                    rewritten.push(bg.to_owned());
                }
                idx += 1;
            }
            // Extended foreground `38;5;N` or `38;2;R;G;B`
            38 if idx + 1 < tokens.len() => {
                match tokens[idx + 1].trim() {
                    "5" if idx + 2 < tokens.len() => {
                        if let Ok(n) = tokens[idx + 2].trim().parse::<u16>() {
                            if matches!(n, 4 | 17..=21 | 24..=27) {
                                rewritten.push(p.accent_sgr_params().to_owned());
                            } else if p.mode == DshColorMode::DarkModern
                                && matches!(n, 0 | 8 | 232..=242)
                            {
                                rewritten.push(p.neutral_gray_sgr_params().to_owned());
                            } else if p.mode == DshColorMode::LightModern
                                && matches!(n, 7 | 15 | 250..=255)
                            {
                                rewritten.push(p.neutral_gray_sgr_params().to_owned());
                            } else {
                                rewritten.push(format!("38;5;{n}"));
                            }
                            idx += 3;
                            continue;
                        }
                    }
                    "2" if idx + 4 < tokens.len() => {
                        if let (Ok(r), Ok(g), Ok(b)) = (
                            tokens[idx + 2].trim().parse::<u16>(),
                            tokens[idx + 3].trim().parse::<u16>(),
                            tokens[idx + 4].trim().parse::<u16>(),
                        ) {
                            if p.mode == DshColorMode::DarkModern && b >= 110 && r < 55 && g < 110 {
                                rewritten.push(p.accent_sgr_params().to_owned());
                            } else if p.mode == DshColorMode::DarkModern
                                && r < 95
                                && g < 95
                                && b < 95
                            {
                                rewritten.push(p.neutral_gray_sgr_params().to_owned());
                            } else if p.mode == DshColorMode::LightModern
                                && r > 165
                                && g > 165
                                && b > 165
                            {
                                rewritten.push(p.neutral_gray_sgr_params().to_owned());
                            } else if p.mode == DshColorMode::LightModern
                                && b >= 200
                                && g >= 145
                                && r >= 45
                            {
                                rewritten.push(p.accent_sgr_params().to_owned());
                            } else {
                                rewritten.push(format!("38;2;{r};{g};{b}"));
                            }
                            idx += 5;
                            continue;
                        }
                    }
                    _ => {}
                }
                rewritten.push("38".to_owned());
                idx += 1;
            }
            _ => {
                rewritten.push(tok.to_owned());
                idx += 1;
            }
        }
    }

    if rewritten.is_empty() {
        String::new()
    } else {
        format!("\x1b[{}m", rewritten.join(";"))
    }
}

/// Builds a JSON-RPC 2.0 ACP request frame.
pub fn build_acp_request(id: u64, method: &str, params: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    })
}

/// Extracts assistant text delta chunks from an ACP `session/update` notification frame.
pub fn extract_acp_text_delta(msg: &Value) -> Option<&str> {
    if msg.get("method").and_then(Value::as_str) != Some("session/update") {
        return None;
    }
    let update = msg.get("params")?.get("update")?;
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !matches!(
        kind,
        "agent_message_chunk" | "assistant_delta" | "agent_thought_chunk"
    ) {
        return None;
    }
    update
        .get("content")
        .and_then(|c| c.get("text"))
        .or_else(|| update.get("text"))
        .and_then(Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_no_forbidden_low_contrast_sgr(rendered: &str) {
        assert!(
            !rendered.contains("\x1b[34m")
                && !rendered.contains("\x1b[0;34m")
                && !rendered.contains("\x1b[1;34m"),
            "must never emit pure ANSI dark blue SGR 34: {rendered:?}"
        );
        assert!(
            !rendered.contains("\x1b[2m") && !rendered.contains(";2m"),
            "must never emit muddy terminal SGR 2 dim: {rendered:?}"
        );
        for n in 17..=21 {
            assert!(
                !rendered.contains(&format!("38;5;{n}m"))
                    && !rendered.contains(&format!("38;5;{n};")),
                "must never emit 256-color dark navy {n}: {rendered:?}"
            );
        }
    }

    #[test]
    fn palette_resolves_dark_light_16color_and_no_color() {
        let dark = DshTuiPalette::resolve(false, Some("xterm-256color"), Some("truecolor"), None, Some("15;0"));
        assert_eq!(dark.mode, DshColorMode::DarkModern);
        assert!(dark.accent.contains("38;2;77;170;252"));
        assert!(dark.neutral_gray.contains("38;2;157;157;157"));

        let light = DshTuiPalette::resolve(false, Some("xterm-256color"), Some("truecolor"), None, Some("0;15"));
        assert_eq!(light.mode, DshColorMode::LightModern);
        assert!(light.accent.contains("38;2;0;95;184"));
        assert!(light.neutral_gray.contains("38;2;97;97;97"));

        let hint_light = DshTuiPalette::resolve(
            false,
            Some("xterm-256color"),
            Some("truecolor"),
            Some("vscode-light"),
            Some("15;0"),
        );
        assert_eq!(hint_light.mode, DshColorMode::LightModern);

        let ansi16 = DshTuiPalette::resolve(false, Some("xterm"), Some("16color"), None, None);
        assert_eq!(ansi16.accent, "\x1b[94m");
        assert_eq!(ansi16.prompt, "\x1b[1;96m");

        let plain = DshTuiPalette::resolve(true, Some("xterm-256color"), Some("truecolor"), None, None);
        assert_eq!(plain.mode, DshColorMode::NoColor);
        assert!(plain.accent.is_empty() && plain.reset.is_empty());
    }

    #[test]
    fn sanitizer_upgrades_dark_blue_sgr34_256_navy_and_dim_to_vscode_modern() {
        let dark = DshTuiPalette::dark_modern(true);
        let raw = "\x1b[34mlink\x1b[0m \x1b[1;34mheader\x1b[0m \x1b[38;5;19mnavy\x1b[0m \x1b[2mfaint\x1b[0m \x1b[38;2;0;0;238mwebblue\x1b[0m";
        let cleaned = sanitize_high_contrast_ansi(raw, &dark);
        assert_no_forbidden_low_contrast_sgr(&cleaned);
        assert!(cleaned.contains("\x1b[38;2;77;170;252mlink"));
        assert!(cleaned.contains("\x1b[1;38;2;77;170;252mheader"));
        assert!(cleaned.contains("\x1b[38;2;77;170;252mnavy"));
        assert!(cleaned.contains("\x1b[38;2;157;157;157mfaint"));
        assert!(cleaned.contains("\x1b[38;2;77;170;252mwebblue"));

        let light = DshTuiPalette::light_modern(true);
        let light_cleaned = sanitize_high_contrast_ansi(
            "\x1b[34mlink\x1b[0m \x1b[38;2;77;170;252mpale_sky\x1b[0m \x1b[38;2;210;210;210mpale_gray\x1b[0m",
            &light,
        );
        assert_no_forbidden_low_contrast_sgr(&light_cleaned);
        assert!(light_cleaned.contains("\x1b[38;2;0;95;184mlink"));
        assert!(light_cleaned.contains("\x1b[38;2;0;95;184mpale_sky"));
        assert!(light_cleaned.contains("\x1b[38;2;97;97;97mpale_gray"));
    }

    #[test]
    fn banner_prompt_markdown_and_acp_stream_never_emit_low_contrast_codes() {
        for palette in [
            DshTuiPalette::dark_modern(true),
            DshTuiPalette::dark_modern(false),
            DshTuiPalette::light_modern(true),
            DshTuiPalette::light_modern(false),
        ] {
            let banner = format_banner(
                &DshTuiOptions {
                    cwd: "/Users/djf/develop/CS/Aexus-Code".to_owned(),
                    session_id: Some("dsh-sess-1".to_owned()),
                    model: Some("deepseek-r1".to_owned()),
                    effort: None,
                    mode: None,
                },
                &palette,
            );
            let prompt = format_prompt(&palette);
            let md = style_markdown_block(
                "## Analysis\nCheck `main.rs` and [Docs](https://code.visualstudio.com/api) or https://example.com.\n```rust\nfn main() {}\n```",
                &palette,
            );
            assert_no_forbidden_low_contrast_sgr(&banner);
            assert_no_forbidden_low_contrast_sgr(&prompt);
            assert_no_forbidden_low_contrast_sgr(&md);
            assert!(md.contains("https://code.visualstudio.com/api"));
            assert!(md.contains("fn main() {}"));

            let mut renderer = AcpTurnStreamRenderer::new();
            let t1 = renderer.on_event(AcpDisplayEvent::ThoughtChunk("Inspecting WAL..."), &palette);
            let t2 = renderer.on_event(
                AcpDisplayEvent::ToolUpdate {
                    call_id: "tc-1".to_owned(),
                    title: "read_file crates/lib.rs".to_owned(),
                    status: Some("in_progress".to_owned()),
                },
                &palette,
            );
            let t2_dup = renderer.on_event(
                AcpDisplayEvent::ToolUpdate {
                    call_id: "tc-1".to_owned(),
                    title: "read_file crates/lib.rs".to_owned(),
                    status: Some("in_progress".to_owned()),
                },
                &palette,
            );
            assert!(t2_dup.is_empty(), "duplicate tool state must be coalesced");
            let t3 = renderer.on_event(
                AcpDisplayEvent::MessageChunk("### Result\nAll clear at https://aexus.dev\n"),
                &palette,
            );
            let t4 = renderer.finish_turn(&palette);
            let combined = format!("{t1}{t2}{t3}{t4}");
            assert_no_forbidden_low_contrast_sgr(&combined);
            assert!(combined.contains("[thinking]"));
            assert!(combined.contains("read_file crates/lib.rs"));
            assert!(combined.contains("### Result"));
        }
    }
}
