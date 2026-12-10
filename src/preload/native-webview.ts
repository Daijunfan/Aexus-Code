// Sandboxed document-start preload for managed Chats WebContentsViews.
// Exposes ZERO host/Node/IPC APIs to third-party web origins.
// 1. Keeps requestAnimationFrame alive (~22fps fallback) when a WebContentsView is unattached or in a hidden window,
//    yielding 100% to native 60/120Hz vsync whenever the view is attached and visible.
// 2. Installs dormant fetch/XHR stream tap wrappers BEFORE page scripts (Angular/Zone.js/Closure) cache raw references.
import { webFrame } from 'electron'
import { buildNetStreamTapBody } from '../shared/net-stream-tap'

const EARLY_HOOK_SCRIPT = `(() => {
  try {
    if (!window.__aexusRafPumpInstalled && typeof window.requestAnimationFrame === 'function') {
      window.__aexusRafPumpInstalled = true;
      const origRaf = window.requestAnimationFrame.bind(window);
      const origCaf = typeof window.cancelAnimationFrame === 'function' ? window.cancelAnimationFrame.bind(window) : () => {};
      let nextId = 1;
      const pending = new Map();
      window.requestAnimationFrame = function(cb) {
        if (typeof cb !== 'function') return origRaf(cb);
        const id = nextId++;
        const entry = { done: false, nativeId: 0, timerId: 0 };
        const run = (ts) => {
          if (entry.done) return;
          entry.done = true;
          pending.delete(id);
          if (entry.nativeId) { try { origCaf(entry.nativeId); } catch {} }
          if (entry.timerId) clearTimeout(entry.timerId);
          cb(typeof ts === 'number' ? ts : performance.now());
        };
        entry.nativeId = origRaf(run);
        // Native vsync (~8-16ms when visible) cancels this timer; when unattached/hidden, timer pumps frames cleanly.
        entry.timerId = setTimeout(() => run(performance.now()), 45);
        pending.set(id, entry);
        return id;
      };
      window.cancelAnimationFrame = function(id) {
        const entry = pending.get(id);
        if (!entry) return origCaf(id);
        entry.done = true;
        pending.delete(id);
        if (entry.nativeId) { try { origCaf(entry.nativeId); } catch {} }
        if (entry.timerId) clearTimeout(entry.timerId);
      };
    }

    ${buildNetStreamTapBody('__aexusNativeNetStreamBridge')}
  } catch {}
})()`

void webFrame.executeJavaScript(EARLY_HOOK_SCRIPT, false).catch(() => {})
