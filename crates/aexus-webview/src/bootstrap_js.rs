//! `WKUserScript` DocumentStart bootstrap & live VS Code CSS theme variable generator.
//!
//! Maps `aexus_design::ThemeTokens` to 60+ `--vscode-*` CSS custom properties and
//! injects a single-call `window.acquireVsCodeApi()` bridge plus host message delivery
//! and live theme update helpers.

use std::collections::BTreeMap;

use aexus_contract::ThemeKind;
use aexus_design::ThemeTokens;

/// Returns `(body_class, data_vscode_theme_kind)` for a given `ThemeKind`.
#[inline]
pub fn theme_class_and_kind(kind: ThemeKind) -> (&'static str, &'static str) {
    match kind {
        ThemeKind::Dark => ("vscode-dark", "vscode-dark"),
        ThemeKind::Light => ("vscode-light", "vscode-light"),
    }
}

/// Generates 60+ standard `--vscode-*` CSS custom properties derived directly from
/// `aexus_design::ThemeTokens`.
pub fn theme_css_vars(tokens: &ThemeTokens, kind: ThemeKind) -> BTreeMap<String, String> {
    let mut vars = BTreeMap::new();
    let mut set = |k: &str, v: String| {
        vars.insert(k.to_string(), v);
    };

    let white = "#FFFFFF".to_string();
    let is_dark = matches!(kind, ThemeKind::Dark);
    let scrollbar_slider = if is_dark {
        "rgba(121, 121, 121, 0.40)".to_string()
    } else {
        "rgba(100, 100, 100, 0.40)".to_string()
    };
    let scrollbar_slider_hover = if is_dark {
        "rgba(100, 100, 100, 0.70)".to_string()
    } else {
        "rgba(100, 100, 100, 0.65)".to_string()
    };

    // Typography & Fonts
    set(
        "--vscode-font-family",
        r#"-apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif"#
            .to_string(),
    );
    set("--vscode-font-weight", "normal".to_string());
    set("--vscode-font-size", "13px".to_string());
    set(
        "--vscode-editor-font-family",
        r#""JetBrains Mono", "SF Mono", Menlo, Monaco, "Courier New", monospace"#.to_string(),
    );
    set("--vscode-editor-font-weight", "normal".to_string());
    set("--vscode-editor-font-size", "13px".to_string());

    // Core Foreground & Backgrounds
    set("--vscode-foreground", tokens.text_primary.to_hex());
    set("--vscode-disabledForeground", tokens.text_muted.to_hex());
    set("--vscode-errorForeground", tokens.status_error.to_hex());
    set(
        "--vscode-descriptionForeground",
        tokens.text_secondary.to_hex(),
    );
    set("--vscode-icon-foreground", tokens.text_primary.to_hex());
    set("--vscode-focusBorder", tokens.border_focus.to_hex());
    set("--vscode-widget-border", tokens.border_subtle.to_hex());
    set(
        "--vscode-widget-shadow",
        if is_dark {
            "rgba(0, 0, 0, 0.36)".to_string()
        } else {
            "rgba(0, 0, 0, 0.16)".to_string()
        },
    );
    set("--vscode-selection-background", tokens.selection_bg.to_hex());

    // Editor
    set("--vscode-editor-background", tokens.editor_bg.to_hex());
    set("--vscode-editor-foreground", tokens.text_primary.to_hex());
    set(
        "--vscode-editor-selectionBackground",
        tokens.selection_bg.to_hex(),
    );
    set(
        "--vscode-editor-inactiveSelectionBackground",
        tokens.list_inactive_selection_bg.to_hex(),
    );
    set(
        "--vscode-editor-lineHighlightBackground",
        tokens.active_line_bg.to_hex(),
    );
    set(
        "--vscode-editorLineNumber-foreground",
        tokens.line_number_fg.to_hex(),
    );
    set(
        "--vscode-editorLineNumber-activeForeground",
        tokens.line_number_active_fg.to_hex(),
    );
    set(
        "--vscode-editorWidget-background",
        tokens.surface_2.to_hex(),
    );
    set(
        "--vscode-editorWidget-foreground",
        tokens.text_primary.to_hex(),
    );
    set(
        "--vscode-editorWidget-border",
        tokens.border_strong.to_hex(),
    );
    set(
        "--vscode-editorHoverWidget-background",
        tokens.tooltip_bg.to_hex(),
    );
    set(
        "--vscode-editorHoverWidget-border",
        tokens.tooltip_border.to_hex(),
    );

    // Text Links, Code Blocks & Quotes
    set("--vscode-textLink-foreground", tokens.accent.to_hex());
    set(
        "--vscode-textLink-activeForeground",
        tokens.accent.to_hex(),
    );
    set(
        "--vscode-textCodeBlock-background",
        tokens.surface_sunken.to_hex(),
    );
    set(
        "--vscode-textBlockQuote-background",
        tokens.surface_1.to_hex(),
    );
    set(
        "--vscode-textBlockQuote-border",
        tokens.border_focus.to_hex(),
    );
    set(
        "--vscode-textPreformat-foreground",
        tokens.syntax.string.to_hex(),
    );
    set(
        "--vscode-textSeparator-foreground",
        tokens.border_subtle.to_hex(),
    );

    // Sidebar, Panel, Titlebar, Status Bar, Tabs
    set("--vscode-sideBar-background", tokens.sidebar_bg.to_hex());
    set("--vscode-sideBar-foreground", tokens.text_primary.to_hex());
    set("--vscode-sideBar-border", tokens.border_subtle.to_hex());
    set(
        "--vscode-sideBarSectionHeader-background",
        tokens.sidebar_bg.to_hex(),
    );
    set(
        "--vscode-sideBarSectionHeader-foreground",
        tokens.text_primary.to_hex(),
    );
    set("--vscode-panel-background", tokens.panel_bg.to_hex());
    set("--vscode-panel-border", tokens.border_subtle.to_hex());
    set(
        "--vscode-activityBar-background",
        tokens.activity_bar_bg.to_hex(),
    );
    set(
        "--vscode-activityBar-foreground",
        tokens.activity_bar_fg.to_hex(),
    );
    set(
        "--vscode-titleBar-activeBackground",
        tokens.titlebar_bg.to_hex(),
    );
    set(
        "--vscode-titleBar-activeForeground",
        tokens.text_primary.to_hex(),
    );
    set(
        "--vscode-statusBar-background",
        tokens.status_bar_bg.to_hex(),
    );
    set(
        "--vscode-statusBar-foreground",
        tokens.status_bar_fg.to_hex(),
    );
    set(
        "--vscode-tab-activeBackground",
        tokens.tab_active_bg.to_hex(),
    );
    set(
        "--vscode-tab-inactiveBackground",
        tokens.tab_inactive_bg.to_hex(),
    );
    set("--vscode-tab-border", tokens.border_subtle.to_hex());

    // Inputs, Dropdowns, Buttons, Badges
    set("--vscode-input-background", tokens.input_bg.to_hex());
    set("--vscode-input-foreground", tokens.text_primary.to_hex());
    set("--vscode-input-border", tokens.input_border.to_hex());
    set(
        "--vscode-input-placeholderForeground",
        tokens.input_placeholder.to_hex(),
    );
    set("--vscode-dropdown-background", tokens.input_bg.to_hex());
    set("--vscode-dropdown-foreground", tokens.text_primary.to_hex());
    set("--vscode-dropdown-border", tokens.input_border.to_hex());
    set("--vscode-button-background", tokens.button_bg.to_hex());
    set("--vscode-button-foreground", white.clone());
    set(
        "--vscode-button-hoverBackground",
        tokens.button_hover_bg.to_hex(),
    );
    set(
        "--vscode-button-secondaryBackground",
        tokens.button_sec_bg.to_hex(),
    );
    set(
        "--vscode-button-secondaryForeground",
        tokens.text_primary.to_hex(),
    );
    set(
        "--vscode-button-secondaryHoverBackground",
        tokens.hover_bg.to_hex(),
    );
    set("--vscode-badge-background", tokens.button_bg.to_hex());
    set("--vscode-badge-foreground", white);

    // Lists & Menus
    set(
        "--vscode-list-hoverBackground",
        tokens.list_hover_bg.to_hex(),
    );
    set(
        "--vscode-list-activeSelectionBackground",
        tokens.list_active_selection_bg.to_hex(),
    );
    set(
        "--vscode-list-activeSelectionForeground",
        tokens.list_active_selection_fg.to_hex(),
    );
    set(
        "--vscode-list-inactiveSelectionBackground",
        tokens.list_inactive_selection_bg.to_hex(),
    );
    set("--vscode-menu-background", tokens.menu_bg.to_hex());
    set("--vscode-menu-foreground", tokens.text_primary.to_hex());
    set("--vscode-menu-border", tokens.menu_border.to_hex());
    set(
        "--vscode-menu-selectionBackground",
        tokens.list_active_selection_bg.to_hex(),
    );
    set(
        "--vscode-menu-selectionForeground",
        tokens.list_active_selection_fg.to_hex(),
    );

    // Toolbar, Keybindings, Scrollbar
    set(
        "--vscode-toolbar-hoverBackground",
        tokens.toolbar_hover_bg.to_hex(),
    );
    set(
        "--vscode-toolbar-activeBackground",
        tokens.toolbar_active_bg.to_hex(),
    );
    set("--vscode-keybindingLabel-background", tokens.kbd_bg.to_hex());
    set("--vscode-keybindingLabel-border", tokens.kbd_border.to_hex());
    set(
        "--vscode-keybindingLabel-bottomBorder",
        tokens.kbd_bottom_border.to_hex(),
    );
    set(
        "--vscode-scrollbarSlider-background",
        scrollbar_slider,
    );
    set(
        "--vscode-scrollbarSlider-hoverBackground",
        scrollbar_slider_hover,
    );

    // Semantic Status & Diff
    set(
        "--vscode-testing-iconPassed",
        tokens.success.to_hex(),
    );
    set(
        "--vscode-testing-iconFailed",
        tokens.danger.to_hex(),
    );
    set(
        "--vscode-editorWarning-foreground",
        tokens.warning.to_hex(),
    );
    set(
        "--vscode-editorError-foreground",
        tokens.status_error.to_hex(),
    );
    set(
        "--vscode-editorInfo-foreground",
        tokens.info.to_hex(),
    );
    set(
        "--vscode-diffEditor-insertedTextBackground",
        tokens.diff.added_bg.to_hex(),
    );
    set(
        "--vscode-diffEditor-removedTextBackground",
        tokens.diff.deleted_bg.to_hex(),
    );
    set(
        "--vscode-gitDecoration-addedResourceForeground",
        tokens.diff.added_fg.to_hex(),
    );
    set(
        "--vscode-gitDecoration-deletedResourceForeground",
        tokens.diff.deleted_fg.to_hex(),
    );

    // Terminal ANSI
    set(
        "--vscode-terminal-background",
        tokens.terminal.background.to_hex(),
    );
    set(
        "--vscode-terminal-foreground",
        tokens.terminal.foreground.to_hex(),
    );
    set(
        "--vscode-terminal-ansiBlack",
        tokens.terminal.black.to_hex(),
    );
    set("--vscode-terminal-ansiRed", tokens.terminal.red.to_hex());
    set(
        "--vscode-terminal-ansiGreen",
        tokens.terminal.green.to_hex(),
    );
    set(
        "--vscode-terminal-ansiYellow",
        tokens.terminal.yellow.to_hex(),
    );
    set("--vscode-terminal-ansiBlue", tokens.terminal.blue.to_hex());
    set(
        "--vscode-terminal-ansiMagenta",
        tokens.terminal.magenta.to_hex(),
    );
    set("--vscode-terminal-ansiCyan", tokens.terminal.cyan.to_hex());
    set(
        "--vscode-terminal-ansiWhite",
        tokens.terminal.white.to_hex(),
    );

    vars
}

/// Safely escapes a JSON string so it can be embedded as a JS string literal
/// inside `evaluateJavaScript:`.
pub fn escape_js_string_literal(raw: &str) -> String {
    let encoded = serde_json::to_string(raw).unwrap_or_else(|_| "\"\"".to_string());
    encoded
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
        .replace("</", "<\\/")
}

fn build_initial_state_js_expr(initial_state_json: Option<&str>) -> String {
    let Some(raw) = initial_state_json.map(str::trim).filter(|s| !s.is_empty() && *s != "undefined") else {
        return "undefined".to_string();
    };
    if serde_json::from_str::<serde_json::Value>(raw).is_ok() {
        format!("JSON.parse({})", escape_js_string_literal(raw))
    } else {
        "undefined".to_string()
    }
}

/// Builds the `WKUserScript` injected at `WKUserScriptInjectionTimeAtDocumentStart`.
pub fn build_bootstrap_script(
    tokens: &ThemeTokens,
    kind: ThemeKind,
    initial_state_json: Option<&str>,
) -> String {
    let (_, theme_kind_str) = theme_class_and_kind(kind);
    let css_vars = theme_css_vars(tokens, kind);
    let css_vars_json = serde_json::to_string(&css_vars).unwrap_or_else(|_| "{}".to_string());
    let initial_state_expr = build_initial_state_js_expr(initial_state_json);

    format!(
        r#"(() => {{
  if (window.__aexusVscodeBootstrapped) return;
  window.__aexusVscodeBootstrapped = true;

  let acquired = false;
  let fifoSeq = 0;
  let persistedState = {initial_state_expr};
  const origJsonStringify = JSON.stringify.bind(JSON);
  JSON.__aexusFifoWrapped = true;
  const hostHandler = () => window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.aexusVscode;

  function encodeBytes(val, seen) {{
    if (val === null || val === undefined) return val;
    if (typeof val === "bigint") return Number(val);
    if (typeof val !== "object") return val;
    const bytes = ArrayBuffer.isView(val)
      ? new Uint8Array(val.buffer, val.byteOffset, val.byteLength)
      : (val instanceof ArrayBuffer ? new Uint8Array(val) : null);
    if (bytes) {{
      let binary = "";
      for (let off = 0; off < bytes.length; off += 0x8000) {{
        binary += String.fromCharCode.apply(null, bytes.subarray(off, off + 0x8000));
      }}
      return {{ __aexusU8B64: btoa(binary) }};
    }}
    const visited = seen || new WeakSet();
    if (visited.has(val)) return undefined;
    visited.add(val);
    try {{
      if (typeof val.toJSON === "function") {{
        try {{
          return encodeBytes(val.toJSON(), visited);
        }} catch (_) {{}}
      }}
      if (Array.isArray(val)) {{
        let changed = false;
        const out = new Array(val.length);
        for (let i = 0; i < val.length; i++) {{
          const next = encodeBytes(val[i], visited);
          if (next !== val[i]) changed = true;
          out[i] = next;
        }}
        return changed ? out : val;
      }}
      let changed = false;
      const out = {{}};
      for (const k of Object.keys(val)) {{
        const next = encodeBytes(val[k], visited);
        if (next !== val[k]) changed = true;
        out[k] = next;
      }}
      return changed ? out : val;
    }} finally {{
      visited.delete(val);
    }}
  }}

  function reviveU8(val) {{
    if (!val || typeof val !== "object") return val;
    if (typeof val.__aexusU8B64 === "string") {{
      const bin = atob(val.__aexusU8B64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return arr;
    }}
    if (Array.isArray(val)) {{
      for (let i = 0; i < val.length; i++) val[i] = reviveU8(val[i]);
      return val;
    }}
    for (const k of Object.keys(val)) val[k] = reviveU8(val[k]);
    return val;
  }}

  const api = Object.freeze({{
    postMessage(message) {{
      const h = hostHandler();
      if (!h) return;
      const encoded = encodeBytes(message);
      h.postMessage(origJsonStringify({{
        type: "postMessage",
        payload: {{ __aexusFifoSeq: ++fifoSeq, __aexusPayload: encoded }},
      }}));
    }},
    getState() {{
      return persistedState;
    }},
    setState(newState) {{
      persistedState = newState;
      const h = hostHandler();
      if (h) {{
        const payload = newState === undefined ? null : encodeBytes(newState);
        h.postMessage(origJsonStringify({{ type: "setState", payload }}));
      }}
      return newState;
    }},
  }});

  if (typeof window.acquireVsCodeApi !== "function") {{
    Object.defineProperty(window, "acquireVsCodeApi", {{
      value: function acquireVsCodeApi() {{
        if (acquired) {{
          throw new Error("An instance of the VS Code API has already been acquired");
        }}
        acquired = true;
        return api;
      }},
      // VS Code exposes a writable global. Antigravity wraps it to share one
      // acquired API between its connection watcher and its iframe bridge.
      writable: true,
      configurable: true,
    }});
  }}

  const deliverHostMessage = (jsonStr) => {{
    const parsed = typeof jsonStr === "string" ? JSON.parse(jsonStr) : jsonStr;
    const data = reviveU8(parsed);
    const origin = window.location.origin;
    // Use WebKit's message delivery so the extension receives a browser-issued event.
    window.postMessage(data, origin === "null" ? "*" : origin);
  }};
  deliverHostMessage.__u8Wrapped = true;
  window.__aexusDeliverHostMessage = deliverHostMessage;
  window.__aexusDispatchMessage = deliverHostMessage;
  window.__aexusSetPersistedState = (jsonStr) => {{
    persistedState = jsonStr === undefined ? undefined : (typeof jsonStr === "string" ? JSON.parse(jsonStr) : jsonStr);
  }};

  {composer_helper_js}

  window.__aexusApplyTheme = (themeKind, cssVarsObj) => {{
    const root = document.documentElement;
    if (root && cssVarsObj && typeof cssVarsObj === "object") {{
      for (const [k, v] of Object.entries(cssVarsObj)) {{
        root.style.setProperty(k, v);
      }}
      if (cssVarsObj["--vscode-editor-background"]) {{
        root.style.backgroundColor = cssVarsObj["--vscode-editor-background"];
      }}
    }}
    const themeClass = themeKind === "vscode-light" ? "vscode-light" : "vscode-dark";
    const applyBody = () => {{
      if (!document.body) return;
      document.body.classList.remove("vscode-dark", "vscode-light", "vscode-high-contrast");
      document.body.classList.add(themeClass);
      document.body.dataset.vscodeThemeKind = themeClass;
      if (cssVarsObj && cssVarsObj["--vscode-editor-background"]) {{
        document.body.style.backgroundColor = cssVarsObj["--vscode-editor-background"];
      }}
    }};
    if (document.body) applyBody();
    else document.addEventListener("DOMContentLoaded", applyBody, {{ once: true }});
  }};

  window.__aexusApplyTheme({theme_kind_lit}, {css_vars_json});
}})();"#,
        initial_state_expr = initial_state_expr,
        composer_helper_js = COMPOSER_INSERT_HELPER_JS,
        theme_kind_lit = serde_json::to_string(theme_kind_str).unwrap_or_else(|_| "\"vscode-dark\"".to_string()),
        css_vars_json = css_vars_json,
    )
}

const COMPOSER_INSERT_HELPER_JS: &str = r#"window.__aexusInsertComposerText = (rawText) => {
    const text = String(rawText ?? "");
    if (!text.trim()) return false;
    const candidates = [];
    const collect = (root) => {
      if (!root || !root.querySelectorAll) return;
      const selector = 'textarea:not([disabled]):not([readonly]), [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]:not([aria-disabled="true"]), input[type="text"]:not([disabled]):not([readonly])';
      for (const el of root.querySelectorAll(selector)) {
        const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
        const st = win.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8) continue;
        candidates.push(el);
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) collect(el.shadowRoot);
        if (el.tagName === "IFRAME") {
          try {
            if (el.contentDocument) collect(el.contentDocument);
          } catch (_) {}
        }
      }
    };
    collect(document);
    if (candidates.length === 0) return false;
    const score = (el) => {
      let s = 0;
      const doc = el.ownerDocument || document;
      if (doc.activeElement === el) s += 1000;
      if (el.tagName === "TEXTAREA") s += 400;
      else if (el.isContentEditable || el.getAttribute("contenteditable") === "true" || el.getAttribute("contenteditable") === "plaintext-only") s += 350;
      else if (el.getAttribute("role") === "textbox") s += 300;
      const hint = ((el.placeholder || "") + " " + (el.getAttribute("aria-label") || "") + " " + (el.className || "")).toLowerCase();
      if (/search|filter|find/.test(hint)) s -= 500;
      if (/ask|message|prompt|chat|follow|reply|composer|input/.test(hint)) s += 200;
      const rect = el.getBoundingClientRect();
      s += Math.min(200, Math.max(0, rect.top * 0.2));
      return s;
    };
    candidates.sort((a, b) => score(b) - score(a));
    const target = candidates[0];
    const doc = target.ownerDocument || document;
    const win = doc.defaultView || window;
    target.focus();
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") {
      const cur = target.value || "";
      const start = typeof target.selectionStart === "number" ? target.selectionStart : cur.length;
      const end = typeof target.selectionEnd === "number" ? target.selectionEnd : cur.length;
      const before = cur.slice(0, start);
      const after = cur.slice(end);
      const sep = before.length > 0 && !/\s$/.test(before) ? "\n" : "";
      const ins = sep + text;
      const nextVal = before + ins + after;
      const proto = target.tagName === "TEXTAREA" ? win.HTMLTextAreaElement?.prototype : win.HTMLInputElement?.prototype;
      const setter = proto && Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(target, nextVal);
      else target.value = nextVal;
      const caret = before.length + ins.length;
      try { target.setSelectionRange(caret, caret); } catch (_) {}
      target.dispatchEvent(new win.InputEvent("input", { bubbles: true, cancelable: false, inputType: "insertText", data: ins }));
      return true;
    }
    const curText = target.textContent || "";
    const sep = curText.length > 0 && !/\s$/.test(curText) ? "\n" : "";
    const ins = sep + text;
    const sel = win.getSelection ? win.getSelection() : null;
    if (sel && (!sel.rangeCount || !target.contains(sel.anchorNode))) {
      const range = doc.createRange();
      range.selectNodeContents(target);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    let inserted = false;
    try {
      inserted = Boolean(doc.execCommand && doc.execCommand("insertText", false, ins));
    } catch (_) {}
    if (!inserted) {
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const node = doc.createTextNode(ins);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      } else {
        target.textContent = curText + ins;
      }
      target.dispatchEvent(new win.InputEvent("input", { bubbles: true, cancelable: false, inputType: "insertText", data: ins }));
    }
    return true;
  };"#;

/// Builds the JS expression that delivers a JSON message payload to the WebView.
pub fn build_deliver_message_js(payload_json: &str) -> String {
    let escaped = escape_js_string_literal(payload_json);
    format!("window.__aexusDeliverHostMessage && window.__aexusDeliverHostMessage({escaped});")
}

/// Builds the JS expression that inserts non-submitting composer text into the active WebView.
pub fn build_insert_composer_text_js(text: &str) -> String {
    let escaped = escape_js_string_literal(text);
    format!("window.__aexusInsertComposerText && window.__aexusInsertComposerText({escaped});")
}

/// Builds the JS expression that pushes a live theme update without reloading the WebView.
pub fn build_apply_theme_js(tokens: &ThemeTokens, kind: ThemeKind) -> String {
    let (_, theme_kind_str) = theme_class_and_kind(kind);
    let css_vars = theme_css_vars(tokens, kind);
    let css_vars_json = serde_json::to_string(&css_vars).unwrap_or_else(|_| "{}".to_string());
    let kind_lit = serde_json::to_string(theme_kind_str).unwrap_or_else(|_| "\"vscode-dark\"".to_string());
    format!("window.__aexusApplyTheme && window.__aexusApplyTheme({kind_lit}, {css_vars_json});")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn theme_css_vars_generates_over_sixty_properties_for_dark_and_light() {
        let dark = theme_css_vars(&ThemeTokens::dark(), ThemeKind::Dark);
        let light = theme_css_vars(&ThemeTokens::light(), ThemeKind::Light);
        assert!(
            dark.len() >= 60,
            "expected >= 60 CSS variables, got {}",
            dark.len()
        );
        assert_eq!(dark.len(), light.len());
        assert_eq!(
            dark.get("--vscode-editor-background").map(String::as_str),
            Some("#1F1F1F")
        );
        assert_eq!(
            light.get("--vscode-editor-background").map(String::as_str),
            Some("#FFFFFF")
        );
        assert_eq!(
            dark.get("--vscode-foreground").map(String::as_str),
            Some("#CCCCCC")
        );
        assert_eq!(
            light.get("--vscode-foreground").map(String::as_str),
            Some("#3B3B3B")
        );
        assert!(dark.keys().all(|k| k.starts_with("--vscode-")));
    }

    #[test]
    fn bootstrap_script_contains_acquire_api_and_helpers() {
        let script = build_bootstrap_script(&ThemeTokens::dark(), ThemeKind::Dark, None);
        assert!(script.contains("acquireVsCodeApi"));
        assert!(script.contains("window.webkit.messageHandlers.aexusVscode"));
        assert!(script.contains("window.__aexusDeliverHostMessage"));
        assert!(script.contains("window.__aexusApplyTheme"));
        assert!(script.contains("vscode-dark"));
        assert!(script.contains("--vscode-editor-background"));
    }

    #[test]
    fn deliver_message_js_escapes_special_characters() {
        let js = build_deliver_message_js("{\"text\":\"a</script>\u{2028}\u{2029}\"}");
        assert!(!js.contains("</script>"));
        assert!(!js.contains('\u{2028}'));
        assert!(!js.contains('\u{2029}'));
        assert!(js.starts_with("window.__aexusDeliverHostMessage"));
    }

    #[test]
    fn bootstrap_script_embeds_persisted_state_and_binary_fifo_bridge() {
        let state = r#"{"draft":"</script>hello","scroll":42}"#;
        let script = build_bootstrap_script(&ThemeTokens::dark(), ThemeKind::Dark, Some(state));
        assert!(!script.contains("</script>"));
        assert!(script.contains("JSON.parse("));
        assert!(script.contains("__aexusU8B64"));
        assert!(script.contains("__aexusFifoSeq"));
        assert!(script.contains("__u8Wrapped = true"));

        let invalid = build_bootstrap_script(&ThemeTokens::dark(), ThemeKind::Dark, Some("{broken"));
        assert!(invalid.contains("let persistedState = undefined;"));
    }

    #[test]
    fn composer_insert_helper_has_valid_js_escaping_and_zero_submit() {
        assert!(COMPOSER_INSERT_HELPER_JS.contains(r#"!/\s$/.test(before) ? "\n" : """#));
        assert!(COMPOSER_INSERT_HELPER_JS.contains(r#"!/\s$/.test(curText) ? "\n" : """#));
        assert!(!COMPOSER_INSERT_HELPER_JS.contains("?\n"));
        assert!(!COMPOSER_INSERT_HELPER_JS.contains("? \"\n"));
        assert!(!COMPOSER_INSERT_HELPER_JS.contains("requestSubmit"));
        assert!(!COMPOSER_INSERT_HELPER_JS.contains("Enter"));

        let script = build_bootstrap_script(&ThemeTokens::dark(), ThemeKind::Dark, None);
        assert!(script.contains("window.__aexusInsertComposerText ="));

        let call_js = build_insert_composer_text_js("line1\n</script>\u{2028}line2");
        assert!(call_js.starts_with("window.__aexusInsertComposerText"));
        assert!(!call_js.contains("</script>"));
        assert!(!call_js.contains('\n'));
        assert!(!call_js.contains('\u{2028}'));
    }
}
