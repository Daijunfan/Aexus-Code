import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ChatTransportMode } from '../../shared/chats'
import { getNativeWebHost } from '../bot-bridge/native-host'
import type { RelayTabOperation } from '../bot-bridge/relay-protocol'
import { isChallengePage, validateProviderUrl } from './adapters'
import type { ExtensionBridgeLike, PageInspectResult, ProviderAdapter } from './types'

export type PageOp = <T>(op: RelayTabOperation, params?: Record<string, unknown>) => Promise<T>
type Inspection = PageInspectResult & { singleSubmit?: boolean }

// Both the Chrome relay and the desktop WebContentsView use the same public DOM operations.
export class ConversationPages {
  private tabs = new Map<string, number>()
  private scripts?: string
  constructor(private dir: string, private extension: ExtensionBridgeLike | null) {}

  async open(id: string, provider: ProviderAdapter, url?: string, transport?: ChatTransportMode): Promise<PageOp> {
    if (transport === 'mac_ax') throw Error('请选择内置网页或 Chrome 扩展。')
    const target = url ? validateProviderUrl(provider, url) : undefined
    const adapter = { ...provider, localStorageAuthKey: undefined }
    const host = getNativeWebHost()
    const key = 'web:' + id
    if (transport !== 'chrome_extension' && host?.isAvailable() && host.executeChatDom) {
      await host.ensureView(key, provider.id, target)
      const run = host.executeChatDom.bind(host)
      this.scripts ??= ['dom-to-markdown.js', 'composer-options.js', 'content.js'].map(name => fs.readFileSync(path.join(this.dir, name), 'utf8')).join('\n')
      const ready = await run<boolean>(key, `Boolean(globalThis.__AEXUS_CHATS_CONTENT_LISTENER__)`)
      if (!ready) await run(key, `globalThis.__AEXUS_EMBEDDED_CHATS__ = true;\n${this.scripts}\ntrue`)
      return async <T>(op: RelayTabOperation, params = {}) => {
        if (op === 'grokReplyDocument') {
          if (!host.downloadChatDocument || !key.startsWith('web:document-')) throw Error('请从原回复打开文档。')
          const name = String((params as {name:string}).name)
          const script = fs.readFileSync(path.join(this.dir,'grok-documents.js'),'utf8')
          const bytes = await host.downloadChatDocument(key,name,() =>
            run<void>(key,`${script}\nglobalThis.aexusGrokReplyDocument(${JSON.stringify(params)})`))
          return {name,bytes} as T
        }
        const msg = JSON.stringify({op, params: { adapter, ...params }})
        const result = await run<{ok: boolean; data: T; error?: string} | null>(key,
          `globalThis.__AEXUS_CHATS_CONTENT_LISTENER__ ? new Promise(resolve => globalThis.__AEXUS_CHATS_CONTENT_LISTENER__(${msg}, null, resolve)) : null`)
        if (!result) throw Object.assign(Error('网页已重新载入。'), {code:'VIEW_NAVIGATED'})
        if (!result.ok) throw Error(result.error || 'Page operation failed')
        return result.data
      }
    }
    const ext = this.extension
    if (!ext?.connected || transport === 'native_webview') throw Error('会话的网页连接不可用。请打开桌面端或连接 Chrome 扩展。')
    let tab = this.tabs.get(id)
    if (tab === undefined) {
      tab = (await ext.createTab(target ?? provider.url)).tabId
      this.tabs.set(id, tab)
    } else if (target) {
      let current: string
      try {
        current = await ext.tabOp(tab, 'getUrl')
      } catch (error) {
        this.tabs.delete(id)
        throw error
      }
      if (current !== target) await ext.navigateTab(tab, target)
    }
    return (op, params) => ext.tabOp(tab, op, { adapter, ...params }, 45_000)
  }

  async inspect(page: PageOp, adapter: ProviderAdapter, signal?: AbortSignal): Promise<Inspection> {
    const deadline = Date.now() + 12_000
    while (true) {
      signal?.throwIfAborted()
      const info = await page<Inspection>('inspectPage')
      if (isChallengePage(info)) throw Error('网页要求完成验证，已停止发送。请打开原网页查看。')
      if (info.hasLoginPrompt) throw Error('请先在原网页登录。')
      if (/\b(?:too many requests|rate limit exceeded)\b|请求过于频繁/i.test(info.bodyText)) throw Error('网页已限流，已停止发送。')
      validateProviderUrl(adapter, info.url)
      if (info.hasInput) return info
      if (Date.now() >= deadline) throw Error('网页输入框未就绪，请检查原网页。')
      await sleep(250, undefined, { signal })
    }
  }

  async close(id: string) {
    const tab = this.tabs.get(id)
    this.tabs.delete(id)
    if (tab !== undefined) await this.extension?.closeTab(tab).catch(() => {})
    await getNativeWebHost()?.destroyView('web:' + id)
  }

  async stop() {
    await Promise.all([...this.tabs.keys()].map(id => this.close(id)))
  }
}
