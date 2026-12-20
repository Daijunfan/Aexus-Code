import { buildNetStreamTapBody } from '../../shared/net-stream-tap'
import { DEFAULT_NAV_TIMEOUT_MS, NET_STREAM_BINDING_NAME } from './electron-host-policy'

export const GEMINI_SIGNED_OUT_DETECT_EXPR = `(() => {
  if (document.querySelector('[data-test-id="sign-out-banner"], [data-test-id="mode-picker-sign-in-button"]')) return true;
  const hasGoogleAccount = Boolean(document.querySelector('a[aria-label*="Google Account"], a[aria-label*="Google 账号"], a[aria-label*="Google 账户"], img[alt*="Google Account"], a[href*="SignOutOptions"]'));
  if (hasGoogleAccount) return false;
  const isVis = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const loginLink = [...document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"], a[href*="accounts.google.com/signin"], a[href*="accounts.google.com/InteractiveLogin"]')].find(isVis);
  if (loginLink) return true;
  const signInBtn = [...document.querySelectorAll('header a, header button, nav a, nav button, [role="navigation"] a, [role="navigation"] button, side-navigation-v2 a, side-navigation-v2 button')].find((el) => {
    if (!isVis(el)) return false;
    const t = (el.innerText || el.getAttribute('aria-label') || '').trim();
    return /^(?:sign\\s*in|log\\s*in|登录|登入)$/i.test(t);
  });
  if (signInBtn) return true;
  const bodyText = (document.body?.innerText || '').slice(0, 1200);
  return /Sign in to save activity|登录即可保存活动记录/i.test(bodyText);
})()`

export const DOM_PICK_VISIBLE_HELPER_JS = `
const isVis = (n, requirePointer = false) => {
  if (!n || !(n instanceof HTMLElement)) return false;
  const r = n.getBoundingClientRect();
  const st = getComputedStyle(n);
  if (r.width <= 0 || r.height <= 0 || st.visibility === 'hidden' || st.display === 'none') return false;
  if (parseFloat(st.opacity || '1') <= 0) return false;
  if (requirePointer && st.pointerEvents === 'none') return false;
  return !n.closest('[hidden],[inert],[aria-hidden="true"]');
};
const pickEl = (sel) => {
  if (!sel) return document.activeElement;
  const all = [...document.querySelectorAll(sel)];
  return all.find((n) => isVis(n)) || all[0] || null;
};
`

export function buildFetchStreamTapScript(): string {
  return `(() => {
    window.__aexusNetStreamTapActive = true;
    ${buildNetStreamTapBody(NET_STREAM_BINDING_NAME)}
    return true;
  })()`
}

export async function loadUrlWithTimeout(
  wc: Electron.WebContents,
  targetUrl: string,
  timeoutMs = DEFAULT_NAV_TIMEOUT_MS,
): Promise<void> {
  if (wc.isDestroyed()) throw new Error('WebContents is destroyed')
  const emitter = wc as unknown as NodeJS.EventEmitter
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let committed = false
    let domReadyTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (domReadyTimer) clearTimeout(domReadyTimer)
      if (!wc.isDestroyed()) {
        wc.removeListener('did-navigate', onCommit)
        wc.removeListener('did-navigate-in-page', onInPageCommit)
        wc.removeListener('dom-ready', onDomReady)
        wc.removeListener('did-finish-load', onFinishLoad)
        wc.removeListener('did-fail-load', onFail)
        wc.removeListener('destroyed', onDestroyed)
        emitter.removeListener('aexus:navigation-blocked', onBlocked)
      }
      if (err) reject(err)
      else resolve()
    }
    const onBlocked = (blockedUrl: unknown) => {
      finish(new Error(`Blocked disallowed navigation redirect: ${String(blockedUrl ?? '')}`))
    }
    const onCommit = () => {
      committed = true
    }
    const onDomReady = () => {
      if (!committed || domReadyTimer) return
      domReadyTimer = setTimeout(() => {
        finish()
      }, 1800)
    }
    const onInPageCommit = (_e: Electron.Event, _url: string, isMainFrame: boolean) => {
      if (isMainFrame) {
        committed = true
        finish()
      }
    }
    const onFinishLoad = () => {
      if (committed) finish()
    }
    const onFail = (
      _e: Electron.Event,
      errorCode: number,
      errorDescription: string,
      _validatedURL: string,
      isMainFrame: boolean,
    ) => {
      if (!isMainFrame || errorCode === -3) return
      finish(new Error(`Navigation failed (${errorCode}): ${errorDescription}`))
    }
    const onDestroyed = () => {
      finish(new Error('WebContents destroyed during navigation'))
    }
    const timer = setTimeout(() => {
      if (committed) finish()
      else finish(new Error(`Navigation timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    wc.on('did-navigate', onCommit)
    wc.on('did-navigate-in-page', onInPageCommit)
    wc.on('dom-ready', onDomReady)
    wc.on('did-finish-load', onFinishLoad)
    wc.on('did-fail-load', onFail)
    wc.once('destroyed', onDestroyed)
    emitter.once('aexus:navigation-blocked', onBlocked)
    void wc
      .loadURL(targetUrl)
      .then(() => {
        if (committed) finish()
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('ERR_ABORTED') || msg.includes('-3')) {
          if (committed) finish()
          return
        }
        finish(err instanceof Error ? err : new Error(msg))
      })
  })
}

export async function executeJsWithGuard<T = unknown>(
  wc: Electron.WebContents,
  script: string,
  opts?: { timeoutMs?: number; abortOnNavigate?: boolean; isolatedWorld?: number },
): Promise<T> {
  if (wc.isDestroyed()) throw new Error('Native view is destroyed')
  const timeoutMs = Math.max(1000, opts?.timeoutMs ?? 30_000)
  const abortOnNavigate = opts?.abortOnNavigate !== false
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      if (!wc.isDestroyed()) {
        if (abortOnNavigate) wc.removeListener('did-navigate', onNav)
        wc.removeListener('render-process-gone', onGone)
        wc.removeListener('destroyed', onDestroyed)
      }
    }
    const finishResolve = (val: T) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(val)
    }
    const finishReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onNav = (_ev: Electron.Event, nextUrl: string) => {
      finishReject(
        Object.assign(new Error(`Native view navigated during script execution (${nextUrl})`), {
          code: 'VIEW_NAVIGATED',
          url: nextUrl,
        }),
      )
    }
    const onGone = () => {
      finishReject(
        Object.assign(new Error('Native view renderer process exited during script execution'), {
          code: 'VIEW_CRASHED',
        }),
      )
    }
    const onDestroyed = () => {
      finishReject(
        Object.assign(new Error('Native view destroyed during script execution'), {
          code: 'VIEW_DESTROYED',
        }),
      )
    }
    const timer = setTimeout(() => {
      finishReject(
        Object.assign(new Error(`Native view script execution timed out after ${timeoutMs}ms`), {
          code: 'VIEW_EXEC_TIMEOUT',
        }),
      )
    }, timeoutMs)
    if (abortOnNavigate) wc.once('did-navigate', onNav)
    wc.once('render-process-gone', onGone)
    wc.once('destroyed', onDestroyed)
    const execution = opts?.isolatedWorld
      ? wc.executeJavaScriptInIsolatedWorld(opts.isolatedWorld, [{ code: script }])
      : wc.executeJavaScript(script, true)
    execution.then(
      (res) => finishResolve(res as T),
      (err) => finishReject(err instanceof Error ? err : new Error(String(err))),
    )
  })
}

export async function sendDebuggerCommandWithTimeout<T = unknown>(
  wc: Electron.WebContents,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 10_000,
): Promise<T> {
  if (wc.isDestroyed()) throw new Error(`WebContents destroyed before CDP ${method}`)
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      if (!wc.isDestroyed()) {
        wc.removeListener('render-process-gone', onGone)
        wc.removeListener('destroyed', onDestroyed)
        wc.debugger.removeListener('detach', onDetach)
      }
    }
    const finishResolve = (val: T) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(val)
    }
    const finishReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onGone = () => finishReject(new Error(`Renderer exited during CDP ${method}`))
    const onDestroyed = () => finishReject(new Error(`WebContents destroyed during CDP ${method}`))
    const onDetach = () => finishReject(new Error(`Debugger detached during CDP ${method}`))
    const timer = setTimeout(() => {
      finishReject(Object.assign(new Error(`CDP ${method} timed out after ${timeoutMs}ms`), { code: 'CDP_TIMEOUT' }))
    }, timeoutMs)
    wc.once('render-process-gone', onGone)
    wc.once('destroyed', onDestroyed)
    wc.debugger.once('detach', onDetach)
    wc.debugger.sendCommand(method, params).then(
      (res) => finishResolve(res as T),
      (err) => finishReject(err instanceof Error ? err : new Error(String(err))),
    )
  })
}
