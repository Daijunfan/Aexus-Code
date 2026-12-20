import type {
  ChatChromeConversation,
  ChatComposerChoice,
  ChatComposerTrigger,
  ChatConnectorItem,
  ChatInteractiveAction,
  ChatProtocolMetrics,
  ChatProviderModelOption,
} from '../../../shared/chats'
import { normalizeConnectorKey } from '../../../shared/chats-capabilities'
import type { NativeAuthStatus, NativeWebHost } from '../../bot-bridge/native-host'
import { DOM_IS_VISIBLE_SNIPPET, DOM_TO_MARKDOWN_SNIPPET } from './dom-snippets'
import {
  buildGeminiUrl,
  createGeminiStreamGenerateParser,
  DEFAULT_GEMINI_MODELS,
  DEFAULT_GEMINI_TOOLS,
  extractGeminiConversationId,
  GEMINI_APP_URL,
  GEMINI_AUTH_REQUIRED_MSG,
  GEMINI_INPUT_SELECTORS,
  GEMINI_ORIGIN,
  GEMINI_SIGNED_OUT_JS,
  GEMINI_STOP_BUTTON_SELECTORS,
  GEMINI_STOP_SELECTORS_LIST,
  GEMINI_STREAM_ENDPOINT,
  GEMINI_TURN_SELECTORS,
} from './gemini-protocol'
import { runGeminiConfirmResearch } from './gemini-research'
import { runGeminiSendPrompt } from './gemini-send'
import { runNativeInteractiveAction, type NativeDriverStreamState } from './interactive-action'
import { buildViewIife, safeJsInt } from './js-eval'
import {
  stageNativeGeneratedImage,
  stageNativeGeneratedImageData,
  type NativeConversationHistory,
  type NativeConversationMessage,
  type NativeMetaAndModels,
  type NativeProtocolDiagnostics,
  type NativeProviderDriver,
  type NativeSendCallbacks,
  type NativeSendRequest,
  type NativeSendResult,
} from './types'
import { discoverComposerOptionsInNativeView } from './webview-helper'

export { createGeminiStreamGenerateParser }

/**
 * Gemini Native Driver (`gemini.google.com`, `persist:chats-gemini`).
 * Supports Chat, Task Mode (`任务模式`), Deep Research, Canvas, Gems, Temp Chat,
 * and `@djf_mac` / `@djf_gpu` Connectors. Honors macOS system proxy via `ElectronNativeWebHost`.
 */
export class GeminiNativeDriver implements NativeProviderDriver {
  readonly providerId = 'gemini' as const
  private lastMetrics: ChatProtocolMetrics | undefined
  private lastUpdatedAt: string | undefined
  private cachedModels: { at: number; models: ChatProviderModelOption[]; currentModel: string } | null = null
  private cachedAtChoices: { at: number; items: ChatComposerChoice[] } | null = null
  private activeStreams = 0
  private readonly activeStops = new Map<string, () => Promise<void>>()

  private viewKey(characterId?: string): string {
    return characterId ? `gemini:${characterId}` : 'gemini:pool'
  }

  private streamState(host: NativeWebHost, viewKey: string): NativeDriverStreamState {
    return {
      incrementActiveStreams: () => {
        this.activeStreams += 1
      },
      decrementActiveStreams: () => {
        this.activeStreams = Math.max(0, this.activeStreams - 1)
      },
      activeStops: this.activeStops,
      onMetrics: (metrics) => {
        this.lastMetrics = metrics
        this.lastUpdatedAt = new Date().toISOString()
      },
      onStop: async () => {
        await host
          .executeInView(
            viewKey,
            buildViewIife(
              `(stopSel) => {
                const btn = document.querySelector(stopSel);
                btn?.click();
              }`,
              GEMINI_STOP_BUTTON_SELECTORS,
            ),
          )
          .catch(() => {})
      },
    }
  }

  clearAuthCache(): void {
    this.cachedModels = null
    this.cachedAtChoices = null
  }

  async checkAuth(host: NativeWebHost): Promise<NativeAuthStatus> {
    const base = await host.getAuthStatus('gemini')
    if (!base.authenticated) return base
    try {
      const probe = await host.executeInView<{ signedOut?: boolean; url?: string }>(
        this.viewKey(),
        buildViewIife(`() => ({ signedOut: Boolean(${GEMINI_SIGNED_OUT_JS}), url: location.href })`),
      )
      if (probe?.signedOut) {
        return {
          providerId: 'gemini',
          authenticated: false,
          state: 'login_required',
          url: probe.url || GEMINI_APP_URL,
          checkedAt: new Date().toISOString(),
          detail: GEMINI_AUTH_REQUIRED_MSG,
        }
      }
    } catch {
      // View not yet loaded; preserve cookie-level host auth status.
    }
    return base
  }

  async getMetaAndModels(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; fresh?: boolean },
  ): Promise<NativeMetaAndModels> {
    const auth = await host.getAuthStatus('gemini')
    if (!auth.authenticated) {
      throw Object.assign(new Error(GEMINI_AUTH_REQUIRED_MSG), {
        code: 'NATIVE_AUTH_REQUIRED',
        status: 401,
      })
    }

    const viewKey = this.viewKey(opts?.characterId)
    const cacheValid = !opts?.fresh && this.cachedModels && Date.now() - this.cachedModels.at < 60_000
    let models = cacheValid
      ? this.cachedModels!.models.map((m) => ({ ...m }))
      : DEFAULT_GEMINI_MODELS.map((m) => ({ ...m }))
    let currentModel = cacheValid ? this.cachedModels!.currentModel : (models[0]?.name || 'Fast')
    let currentUrl = opts?.sessionUrl || GEMINI_APP_URL

    if (opts?.fresh || (!cacheValid && host.isAvailable())) {
      try {
        await host.ensureView(viewKey, 'gemini', currentUrl)
        const probed = await host.executeInView<{
          currentModel?: string
          models?: Array<{ id: string; name: string; description?: string; selected?: boolean }>
          url?: string
          signedOut?: boolean
        }>(
          viewKey,
          buildViewIife(`async () => {
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const isVis = ${DOM_IS_VISIBLE_SNIPPET};
            const signedOut = Boolean(${GEMINI_SIGNED_OUT_JS});
            if (signedOut) return { signedOut: true, url: location.href };
            const btn = document.querySelector('button[data-test-id="bard-mode-menu-button"], bard-mode-switcher button, button.input-area-switch');
            const label = (btn?.innerText || btn?.getAttribute('aria-label') || '').trim().split('\\n')[0]?.trim() || '';
            const scraped = [];
            if (btn && isVis(btn)) {
              const beforeExpanded = btn.getAttribute('aria-expanded') === 'true';
              if (!beforeExpanded) {
                btn.click();
                await sleep(240);
              }
              const opts = Array.from(document.querySelectorAll(
                'gem-menu-item[role="menuitemradio"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container .bard-mode-list-button, .cdk-overlay-container button.mat-mdc-menu-item'
              )).filter(isVis);
              const seen = new Set();
              for (const node of opts) {
                const lines = (node.innerText || node.getAttribute('aria-label') || '')
                  .split('\\n')
                  .map((s) => s.trim())
                  .filter(Boolean);
                const name = lines[0] || '';
                if (!name || name.length > 60 || /^(?:upgrade|sign\\s*in|get\\s+google|升级|登录)/i.test(name)) continue;
                const key = name.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                const desc = lines.slice(1).join(' · ').slice(0, 120);
                const rawTestId = (node.getAttribute('data-test-id') || '').trim();
                const slug = key.replace(/[^a-z0-9\\u4e00-\\u9fa5]+/g, '-').replace(/^-+|-+$/g, '') || rawTestId || key;
                const selected =
                  node.getAttribute('aria-checked') === 'true' ||
                  node.getAttribute('aria-selected') === 'true' ||
                  (Boolean(label) && key === label.toLowerCase());
                scraped.push({ id: slug, name, ...(desc ? { description: desc } : {}), selected });
              }
              if (!beforeExpanded) {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                const backdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-backdrop');
                if (backdrop && isVis(backdrop)) {
                  try { backdrop.click(); } catch {}
                }
                await sleep(80);
              }
            }
            return { currentModel: label, models: scraped, url: location.href, signedOut: false };
          }`),
        )
        if (probed?.signedOut) {
          throw Object.assign(new Error(GEMINI_AUTH_REQUIRED_MSG), {
            code: 'NATIVE_AUTH_REQUIRED',
            status: 401,
          })
        }
        if (probed?.models && probed.models.length > 0) {
          models = probed.models.map((m, idx) => ({
            id: m.id,
            name: m.name,
            description: m.description || '',
            selected: probed.models!.some((x) => x.selected) ? Boolean(m.selected) : idx === 0,
          }))
          currentModel = probed.currentModel || models.find((m) => m.selected)?.name || models[0].name
          this.cachedModels = { at: Date.now(), models: models.map((m) => ({ ...m })), currentModel }
        } else if (probed?.currentModel) {
          currentModel = probed.currentModel
          const matched = models.find(
            (m) => m.name.toLowerCase() === currentModel.toLowerCase() || m.id.toLowerCase() === currentModel.toLowerCase(),
          )
          if (matched) {
            models = models.map((m) => ({ ...m, selected: m.id === matched.id }))
          }
        }
        if (probed?.url) currentUrl = probed.url
      } catch (err) {
        if ((err as any)?.code === 'NATIVE_AUTH_REQUIRED') throw err
        // Keep graceful defaults if view is not yet hydrated.
      }
    }

    const connectors = await this.getConnectors(host, {
      characterId: opts?.characterId,
      sessionUrl: currentUrl,
      fresh: opts?.fresh,
    }).catch(() => [])

    return {
      providerId: 'gemini',
      currentModel,
      models,
      tools: DEFAULT_GEMINI_TOOLS.map((t) => ({ ...t })),
      toolsVerified: true,
      connectors,
      supportsUpload: true,
      supportsTempChat: true,
      currentUrl,
    }
  }

  async getConnectors(
    host: NativeWebHost,
    opts?: { characterId?: string; sessionUrl?: string | null; activeIds?: readonly string[]; fresh?: boolean },
  ): Promise<ChatConnectorItem[]> {
    const activeSet = new Set((opts?.activeIds ?? []).map((id) => normalizeConnectorKey(id).toLowerCase()))
    const discovered = new Map<string, ChatConnectorItem>()

    if (this.cachedAtChoices && Date.now() - this.cachedAtChoices.at < 5 * 60_000) {
      for (const choice of this.cachedAtChoices.items) {
        if (choice.kind !== 'app') continue
        const normId = normalizeConnectorKey(choice.label)
        const key = normId.toLowerCase()
        if (!key) continue
        discovered.set(key, {
          id: normId,
          name: choice.label,
          label: normId,
          description: choice.description,
          providerId: 'gemini',
          kind: 'mcp',
          enabled: activeSet.has(key),
          available: true,
          aliases: [choice.label, normId],
          trigger: '@',
        })
      }
    }

    if ((opts?.fresh || discovered.size === 0) && host.isAvailable()) {
      try {
        const viewKey = this.viewKey(opts?.characterId)
        await host.ensureView(viewKey, 'gemini', opts?.sessionUrl || GEMINI_APP_URL)
        const liveChoices = await discoverComposerOptionsInNativeView(host, viewKey, {
          providerId: 'gemini',
          inputSelectors: [
            'rich-textarea .ql-editor[contenteditable="true"]',
            '.ql-editor[contenteditable="true"]',
            '[role="textbox"][contenteditable="true"]',
          ],
          trigger: '@',
          query: '',
        })
        if (liveChoices.length > 0) {
          this.cachedAtChoices = { at: Date.now(), items: liveChoices }
        }
        for (const choice of liveChoices) {
          if (choice.kind !== 'app') continue
          const normId = normalizeConnectorKey(choice.label)
          const key = normId.toLowerCase()
          if (!key) continue
          discovered.set(key, {
            id: normId,
            name: choice.label,
            label: choice.label,
            description: choice.description,
            providerId: 'gemini',
            kind: 'mcp',
            enabled: activeSet.has(key),
            available: true,
            aliases: [choice.label, normId],
            trigger: '@',
          })
        }
        const liveItems = await host.executeInView<Array<{ name: string; description?: string }>>(
          viewKey,
          buildViewIife(`() => {
            const items = [];
            for (const el of document.querySelectorAll('[data-extension-name], [data-app-name]')) {
              const name = (el.getAttribute('data-extension-name') || el.getAttribute('data-app-name') || el.textContent || '').trim();
              if (name) items.push({ name });
            }
            return items.slice(0, 40);
          }`),
        )
        for (const item of liveItems ?? []) {
          const normId = normalizeConnectorKey(item.name)
          const key = normId.toLowerCase()
          if (discovered.has(key)) continue
          discovered.set(key, {
            id: normId,
            name: item.name,
            label: normId,
            description: item.description,
            providerId: 'gemini',
            kind: 'extension',
            enabled: activeSet.has(key),
            available: true,
            aliases: [item.name, normId],
            trigger: '@',
          })
        }
      } catch {
        // Ignore live probe errors when view is not hydrated.
      }
    }

    return [...discovered.values()]
  }

  async getComposerOptions(
    host: NativeWebHost,
    opts: {
      characterId: string
      sessionUrl?: string | null
      trigger: ChatComposerTrigger
      query: string
      refresh?: boolean
    },
  ): Promise<ChatComposerChoice[]> {
    const term = opts.query.trim().toLowerCase()
    if (opts.trigger === '@') {
      const merged = new Map<string, ChatComposerChoice>()
      const addChoice = (choice: ChatComposerChoice) => {
        const key = `${choice.kind}:${choice.label.toLowerCase()}`
        if (!merged.has(key)) merged.set(key, choice)
      }

      if (!opts.refresh && this.cachedAtChoices && Date.now() - this.cachedAtChoices.at < 60_000) {
        for (const item of this.cachedAtChoices.items) addChoice({ ...item, query: opts.query })
      } else if (host.isAvailable()) {
        try {
          const viewKey = this.viewKey(opts.characterId)
          await host.ensureView(viewKey, 'gemini', opts.sessionUrl || GEMINI_APP_URL)
          const liveChoices = await discoverComposerOptionsInNativeView(host, viewKey, {
            providerId: 'gemini',
            inputSelectors: GEMINI_INPUT_SELECTORS,
            trigger: '@',
            query: '',
          })
          if (liveChoices.length > 0) {
            this.cachedAtChoices = { at: Date.now(), items: liveChoices }
            for (const item of liveChoices) addChoice({ ...item, query: opts.query })
          }
        } catch {
          // Fall back to canonical connectors below.
        }
      }

      const connectors = await this.getConnectors(host, {
        characterId: opts.characterId,
        sessionUrl: opts.sessionUrl,
        fresh: false,
      })
      for (const item of connectors) {
        const label = item.id === 'djf-mac' ? 'djf_mac' : item.id === 'djf-GPU' ? 'djf_gpu' : item.name
        addChoice({
          trigger: '@' as const,
          query: opts.query,
          label,
          description: item.description,
          kind: 'app' as const,
          origin: 'apps-menu' as const,
        })
      }

      return [...merged.values()].filter(
        (item) =>
          !term ||
          item.label.toLowerCase().includes(term) ||
          (item.description || '').toLowerCase().includes(term) ||
          item.label.toLowerCase().replace(/[-_]/g, '').includes(term.replace(/[-_]/g, '')),
      )
    }
    return DEFAULT_GEMINI_TOOLS.filter((tool) => !term || tool.name.toLowerCase().includes(term) || tool.id.includes(term)).map(
      (tool) => ({
        trigger: '/' as const,
        query: opts.query,
        label: tool.name,
        kind: 'tool' as const,
      }),
    )
  }

  async listConversations(
    host: NativeWebHost,
    opts?: { limit?: number; offset?: number; query?: string },
  ): Promise<ChatChromeConversation[]> {
    const viewKey = this.viewKey()
    await host.ensureView(viewKey, 'gemini', GEMINI_APP_URL)
    const raw = await host.executeInView<Array<{ id: string; title: string; url: string }>>(
      viewKey,
      buildViewIife(`async () => {
        const readLinks = () => {
          const seen = new Set();
          const out = [];
          for (const a of document.querySelectorAll('a[href*="/app/"]')) {
            const href = a.href || '';
            const m = /\\/app\\/([a-zA-Z0-9_-]{8,})/.exec(href);
            if (!m || seen.has(m[1])) continue;
            seen.add(m[1]);
            const title = (a.innerText || a.getAttribute('aria-label') || '').trim().split('\\n')[0] || 'Gemini Chat';
            out.push({ id: m[1], title: title.slice(0, 120), url: href });
          }
          return out;
        };
        let out = readLinks();
        if (!out.length) {
          const navToggle = document.querySelector('button[aria-label*="Main menu"], button[aria-label*="主菜单"], button[data-test-id="side-nav-menu-button"]');
          if (navToggle instanceof HTMLElement) {
            const expanded = navToggle.getAttribute('aria-expanded');
            if (expanded === 'false') navToggle.click();
          }
          for (let i = 0; i < 16; i++) {
            await new Promise((r) => setTimeout(r, 150));
            out = readLinks();
            if (out.length) break;
          }
        }
        return out;
      }`),
    )
    const term = (opts?.query || '').trim().toLowerCase()
    const filtered = (raw ?? []).filter((item) => !term || item.title.toLowerCase().includes(term))
    const offset = safeJsInt(opts?.offset, 0, 0, 100_000)
    const limit = safeJsInt(opts?.limit, 40, 1, 200)
    return filtered.slice(offset, offset + limit)
  }

  async readConversation(
    host: NativeWebHost,
    opts: { url?: string; remoteConversationId?: string; title?: string },
  ): Promise<NativeConversationHistory> {
    let targetUrl = opts.url || (opts.remoteConversationId ? buildGeminiUrl(opts.remoteConversationId) : undefined)
    if (!targetUrl && opts.title) {
      const list = await this.listConversations(host, { limit: 50, query: opts.title })
      const exact = list.find((c) => c.title.toLowerCase() === opts.title!.trim().toLowerCase()) ?? list[0]
      targetUrl = exact?.url
    }
    if (!targetUrl) {
      throw new Error('Provide a valid Gemini conversation URL or title.')
    }

    const viewKey = this.viewKey()
    await host.ensureView(viewKey, 'gemini', targetUrl)
    const data = await host.executeInView<{
      title: string
      url: string
      messages: Array<NativeConversationMessage & { imageUrls?: string[] }>
    }>(
      viewKey,
      buildViewIife(`async () => {
        for (let i = 0; i < 30; i++) {
          if (document.querySelector('user-query, model-response')) break;
          await new Promise(r => setTimeout(r, 150));
        }
        const toMarkdown = ${DOM_TO_MARKDOWN_SNIPPET};
        const messages = [];
        const thoughtSkipSel = 'model-thoughts, thinking-overlay, .thoughts-content, [data-test-id*="thought"]';
        for (const node of document.querySelectorAll('user-query, model-response')) {
          const isUser = node.tagName.toLowerCase() === 'user-query';
          let text = '';
          const imageUrls = [];
          if (isUser) {
            const qEl = node.querySelector('.query-text') || node;
            text = (qEl?.innerText || '').replace(/^(?:你说|You said)\\s*[\\r\\n]+/i, '').trim();
          } else {
            const candidates = [...node.querySelectorAll('message-content .markdown, message-content.model-response-text .markdown, .model-response-text, message-content')]
              .filter(el => !el.closest(thoughtSkipSel));
            let bestNode = null;
            for (const cand of candidates) {
              const t = (cand.innerText || '').trim();
              if (t.length > text.length) { text = t; bestNode = cand; }
            }
            if (bestNode) text = toMarkdown(bestNode);
            if (!text) {
              const clone = node.cloneNode(true);
              for (const skip of clone.querySelectorAll(thoughtSkipSel + ', button, mat-icon, .response-footer, message-actions, .cdk-visually-hidden')) {
                skip.remove();
              }
              text = (clone.innerText || clone.textContent || '').trim();
            }
            for (const img of node.querySelectorAll('generated-image img, single-image img, message-content img, [class*="generated-image"] img')) {
              const src = (img.currentSrc || img.src || '').trim();
              if (!src) continue;
              if (img.closest('[class*="avatar" i], [class*="favicon" i], [class*="icon" i]')) continue;
              const nw = img.naturalWidth || 0;
              if (nw > 0 && nw <= 48) continue;
              if (src.startsWith('blob:')) {
                try {
                  let dataUrl = '';
                  if (img.complete && img.naturalWidth >= 48) {
                    const c = document.createElement('canvas');
                    c.width = img.naturalWidth;
                    c.height = img.naturalHeight;
                    const ctx = c.getContext('2d');
                    if (ctx) {
                      ctx.drawImage(img, 0, 0);
                      dataUrl = c.toDataURL('image/png');
                    }
                  }
                  if (!dataUrl) {
                    const resp = await fetch(src);
                    if (resp.ok) {
                      const blob = await resp.blob();
                      dataUrl = await new Promise((resolve) => {
                        const fr = new FileReader();
                        fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : '');
                        fr.onerror = () => resolve('');
                        fr.readAsDataURL(blob);
                      });
                    }
                  }
                  if (dataUrl && dataUrl.startsWith('data:image/') && !imageUrls.includes(dataUrl)) {
                    imageUrls.push(dataUrl);
                  }
                } catch {}
              } else if ((/^https?:\\/\\//i.test(src) || src.startsWith('data:image/')) && !imageUrls.includes(src)) {
                imageUrls.push(src);
              }
            }
          }
          if (!text && !imageUrls.length) continue;
          messages.push({ role: isUser ? 'user' : 'assistant', text, ...(imageUrls.length ? { imageUrls } : {}) });
        }
        return {
          title: (document.title || 'Gemini Chat').replace(/\\s*-\\s*Google Gemini$/i, '').trim() || 'Gemini Chat',
          url: location.href,
          messages,
        };
      }`),
    )

    const stagedMessages: NativeConversationMessage[] = []
    for (const msg of data?.messages ?? []) {
      let text = msg.text
      for (const imgUrl of msg.imageUrls ?? []) {
        const staged = imgUrl.startsWith('data:image/')
          ? stageNativeGeneratedImageData('gemini', imgUrl)
          : await stageNativeGeneratedImage(host, 'gemini', imgUrl, { Referer: `${GEMINI_ORIGIN}/` })
        if (staged) {
          if (text.includes(imgUrl)) text = text.split(imgUrl).join(staged)
          else if (!text.includes(staged)) text = `${text ? `${text}\n\n` : ''}![image](${staged})`
        }
      }
      stagedMessages.push({ role: msg.role, text })
    }

    const convId = extractGeminiConversationId(data?.url || targetUrl)
    return {
      providerId: 'gemini',
      title: data?.title || 'Gemini Chat',
      url: data?.url || targetUrl,
      ...(convId ? { remoteConversationId: convId } : {}),
      messages: stagedMessages,
    }
  }

  async sendPrompt(
    host: NativeWebHost,
    req: NativeSendRequest,
    callbacks: NativeSendCallbacks,
  ): Promise<NativeSendResult> {
    const viewKey = this.viewKey(req.characterId)
    return runGeminiSendPrompt({
      host,
      viewKey,
      req,
      callbacks,
      driverState: this.streamState(host, viewKey),
    })
  }

  async confirmResearch(
    host: NativeWebHost,
    opts: { characterId: string; sessionUrl?: string | null; signal: AbortSignal },
    callbacks: NativeSendCallbacks,
  ): Promise<{ confirmed: boolean; aborted?: boolean; result?: NativeSendResult; error?: string }> {
    const viewKey = this.viewKey(opts.characterId)
    return runGeminiConfirmResearch({
      host,
      viewKey,
      opts,
      callbacks,
      driverState: this.streamState(host, viewKey),
    })
  }

  async triggerInteractiveAction(
    host: NativeWebHost,
    opts: {
      characterId: string
      sessionUrl?: string | null
      action: ChatInteractiveAction
      signal: AbortSignal
    },
    callbacks: NativeSendCallbacks,
  ): Promise<{ triggered: boolean; aborted?: boolean; result?: NativeSendResult; error?: string }> {
    if (opts.action.kind === 'confirm_research') {
      const res = await this.confirmResearch(host, opts, callbacks)
      return {
        triggered: res.confirmed,
        ...(res.aborted ? { aborted: true } : {}),
        ...(res.result ? { result: res.result } : {}),
        ...(res.error ? { error: res.error } : {}),
      }
    }
    const viewKey = this.viewKey(opts.characterId)
    return runNativeInteractiveAction({
      host,
      viewKey,
      providerId: 'gemini',
      providerLabel: 'Gemini',
      protocolName: 'gemini-action',
      streamEndpoint: `${GEMINI_ORIGIN}${GEMINI_STREAM_ENDPOINT}`,
      defaultUrl: GEMINI_APP_URL,
      opts,
      callbacks,
      extractConvId: extractGeminiConversationId,
      reuseWarmViewIfSameConv: true,
      turnSelectors: GEMINI_TURN_SELECTORS,
      extraContainerSelectors: [
        'deep-research-confirmation-widget',
        '[data-test-id*="confirmation" i]',
        '[data-test-id*="approval" i]',
      ],
      stopSelectors: GEMINI_STOP_SELECTORS_LIST,
      timeoutMs: 300_000,
      responseEvalScript: buildViewIife(`() => {
        const isVis = ${DOM_IS_VISIBLE_SNIPPET};
        const responses = [...document.querySelectorAll('model-response')];
        const last = responses[responses.length - 1];
        const md = last?.querySelector('message-content .markdown, .model-response-text, message-content') || last;
        const stop = Array.from(document.querySelectorAll('button[aria-label="Stop response" i], button[aria-label="Stop generating" i], button[aria-label="停止生成"], button[aria-label="停止回答"]')).some(isVis);
        return { text: (md?.innerText || '').trim(), generating: Boolean(stop), url: location.href };
      }`),
      driverState: this.streamState(host, viewKey),
    })
  }

  async stop(
    host: NativeWebHost,
    opts: { characterId: string; sessionUrl?: string | null; remoteConversationId?: string },
  ): Promise<void> {
    const fn = this.activeStops.get(opts.characterId)
    if (fn) {
      await fn().catch(() => {})
      return
    }
    const viewKey = this.viewKey(opts.characterId)
    await host
      .executeInView(
        viewKey,
        buildViewIife(
          `(stopSel) => {
            const btn = document.querySelector(stopSel);
            btn?.click();
          }`,
          GEMINI_STOP_BUTTON_SELECTORS,
        ),
      )
      .catch(() => {})
  }

  getProtocolDiagnostics(host: NativeWebHost | null): NativeProtocolDiagnostics {
    return {
      providerId: 'gemini',
      transport: 'native_webview',
      available: Boolean(host?.isAvailable()),
      ...(this.lastMetrics ? { lastMetrics: this.lastMetrics } : {}),
      ...(this.lastUpdatedAt ? { lastUpdatedAt: this.lastUpdatedAt } : {}),
      activeStreams: this.activeStreams,
    }
  }
}
