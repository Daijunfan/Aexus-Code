import type {
  ChatAttachmentDescriptor,
  ChatCharacter,
  ChatChromeConversation,
  ChatProviderId,
  ChatProviderModelOption,
  ChatToolState,
} from '../../../shared/chats'
import type { ProviderAdapter } from '../types'

export const FIXTURE_PROVIDER: ProviderAdapter = {
  id: 'fixture',
  name: 'Fixture AI',
  url: 'https://fixture.local/',
  newChatUrl: 'https://fixture.local/',
  allowedDomains: ['fixture.local', '127.0.0.1', 'localhost'],
  icon: 'sparkles',
  accentHex: '#6366F1',
  submitMode: 'button_or_enter',
  allowGuestComposer: true,
  inputSelectors: ['textarea'],
  sendSelectors: ['button[type="submit"]'],
  stopSelectors: ['button[aria-label="Stop"]'],
  streamingSelectors: [],
  responseSelectors: ['.response'],
}

const DEFAULT_FIXTURE_MODELS: Record<string, ChatProviderModelOption[]> = {
  claude_code: [
    { id: 'Claude Opus 5.5', name: 'Claude Opus 5.5', description: 'Claude · 深度分析与创作', selected: true },
    { id: 'GPT-6.1 Sol', name: 'GPT-6.1 Sol', description: 'ChatGPT · 推理、写作与代码', selected: false },
    { id: 'Copilot 自动', name: 'Copilot 自动', description: '由 Office Copilot 选择回答方式', selected: false },
  ],
  default: [
    { id: 'fixture-fast', name: 'fixture-fast', description: 'Fast deterministic fixture model', selected: true },
    { id: 'fixture-pro', name: 'fixture-pro', description: 'Pro deterministic fixture model', selected: false },
    { id: 'fixture-reason', name: 'fixture-reason', description: 'Reasoning deterministic fixture model', selected: false },
  ],
}

const DEFAULT_FIXTURE_TOOLS: ChatToolState[] = [
  { id: 'think', name: '深度思考', icon: 'brain', active: false },
  { id: 'web_search', name: '联网搜索', icon: 'globe', active: false },
  { id: 'deep_research', name: '深度研究', icon: 'doc.text.magnifyingglass', active: false },
  { id: 'image', name: '生成图片', icon: 'photo', active: false },
  { id: 'canvas', name: 'Canvas', icon: 'rectangle.and.pencil.and.ellipsis', active: false },
  { id: 'temp_chat', name: '临时对话', icon: 'eye.slash', active: false },
]

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class FixtureRelayDriver {
  private modelsByProvider = new Map<string, ChatProviderModelOption[]>()
  private currentModelByScope = new Map<string, string>()
  private toolsByScope = new Map<string, ChatToolState[]>()
  private turnSeq = new Map<string, number>()

  private scopeKey(providerId: ChatProviderId, characterId?: string): string {
    return characterId ? `char:${characterId}` : `prov:${providerId}`
  }

  getModels(providerId: ChatProviderId, characterId?: string): ChatProviderModelOption[] {
    const scope = this.scopeKey(providerId, characterId)
    const preset = DEFAULT_FIXTURE_MODELS[providerId]
    const active = this.currentModelByScope.get(scope) || preset?.[0]?.name || `${providerId}-fast`
    const base = this.modelsByProvider.get(providerId) ?? preset ?? [
      { id: `${providerId}-fast`, name: `${providerId}-fast`, description: 'Fast model', selected: true },
      { id: `${providerId}-pro`, name: `${providerId}-pro`, description: 'Pro model', selected: false },
      ...DEFAULT_FIXTURE_MODELS.default,
    ]
    return base.map((m) => ({
      ...m,
      selected: m.name.toLowerCase() === active.toLowerCase() || m.id.toLowerCase() === active.toLowerCase(),
    }))
  }

  getCurrentModel(providerId: ChatProviderId, characterId?: string): string {
    const scope = this.scopeKey(providerId, characterId)
    return this.currentModelByScope.get(scope) || DEFAULT_FIXTURE_MODELS[providerId]?.[0]?.name || `${providerId}-fast`
  }

  getTools(providerId: ChatProviderId, characterId?: string, enabledIds?: string[]): ChatToolState[] {
    const scope = this.scopeKey(providerId, characterId)
    const existing = this.toolsByScope.get(scope)
    if (existing) return existing.map((t) => ({ ...t }))
    const activeSet = new Set(enabledIds ?? [])
    const initial = DEFAULT_FIXTURE_TOOLS.map((t) => ({
      ...t,
      active: activeSet.has(t.id) || activeSet.has(t.name),
    }))
    this.toolsByScope.set(scope, initial)
    return initial.map((t) => ({ ...t }))
  }

  getConversations(providerId: ChatProviderId): ChatChromeConversation[] {
    return [
      {
        id: `https://fixture.local/${providerId}/c/alpha`,
        title: `${providerId} Alpha Session`,
        url: `https://fixture.local/${providerId}/c/alpha`,
        active: false,
      },
      {
        id: `https://fixture.local/${providerId}/c/beta`,
        title: `${providerId} Beta Session`,
        url: `https://fixture.local/${providerId}/c/beta`,
        active: false,
      },
    ]
  }

  switchModel(providerId: ChatProviderId, modelName: string, characterId?: string): {
    ok: true
    providerId: ChatProviderId
    currentModel: string
    matched: string
  } {
    const models = this.getModels(providerId, characterId)
    const needle = modelName.trim().toLowerCase()
    const picked =
      models.find((m) => m.name.toLowerCase() === needle || m.id.toLowerCase() === needle) ||
      models.find((m) => m.name.toLowerCase().includes(needle))
    if (!picked) {
      throw new Error(`未在 ${providerId} 模型列表中找到「${modelName}」`)
    }
    const scope = this.scopeKey(providerId, characterId)
    this.currentModelByScope.set(scope, picked.name)
    return {
      ok: true,
      providerId,
      currentModel: picked.name,
      matched: picked.name,
    }
  }

  toggleTool(
    providerId: ChatProviderId,
    toolIdOrName: string,
    characterId?: string,
    enabled?: boolean,
    initialToolIds?: string[],
  ): {
    ok: true
    providerId: ChatProviderId
    tool: string
    tools: ChatToolState[]
    currentModel: string
  } {
    const scope = this.scopeKey(providerId, characterId)
    const tools = this.getTools(providerId, characterId, initialToolIds)
    const needle = toolIdOrName.trim().toLowerCase()
    const idx = tools.findIndex(
      (t) => t.id.toLowerCase() === needle || t.name.toLowerCase() === needle,
    )
    if (idx < 0) {
      throw new Error(`${providerId} 当前未找到功能「${toolIdOrName}」`)
    }
    const nextActive = enabled !== undefined ? Boolean(enabled) : !tools[idx].active
    tools[idx] = { ...tools[idx], active: nextActive }
    this.toolsByScope.set(scope, tools)
    return {
      ok: true,
      providerId,
      tool: tools[idx].name,
      tools: tools.map((t) => ({ ...t })),
      currentModel: this.getCurrentModel(providerId, characterId),
    }
  }

  openConversation(
    providerId: ChatProviderId,
    opts: { url?: string; title?: string },
  ): {
    ok: true
    providerId: ChatProviderId
    url: string
    title: string
    currentModel: string
    messages: { role: 'user' | 'assistant'; text: string }[]
  } {
    const resolvedTitle = opts.title?.trim() || `${providerId} Imported Chat`
    const resolvedUrl =
      opts.url && /^https?:\/\//i.test(opts.url)
        ? opts.url
        : `https://fixture.local/${providerId}/c/${encodeURIComponent(resolvedTitle.toLowerCase().replace(/\s+/g, '-'))}`
    return {
      ok: true,
      providerId,
      url: resolvedUrl,
      title: resolvedTitle,
      currentModel: this.getCurrentModel(providerId),
      messages: [
        { role: 'user', text: `Imported question for ${resolvedTitle}` },
        { role: 'assistant', text: `Imported answer from ${providerId} (${resolvedTitle}).` },
      ],
    }
  }

  newChat(providerId: ChatProviderId, characterId?: string): {
    ok: true
    providerId: ChatProviderId
    currentModel: string
    conversations: ChatChromeConversation[]
    tools: ChatToolState[]
    currentUrl: string
  } {
    return {
      ok: true,
      providerId,
      currentModel: this.getCurrentModel(providerId, characterId),
      conversations: this.getConversations(providerId),
      tools: this.getTools(providerId, characterId),
      currentUrl: `https://fixture.local/${providerId}/new`,
    }
  }

  async runPrompt(params: {
    character: ChatCharacter
    prompt: string
    attachments: ChatAttachmentDescriptor[]
    newChat: boolean
    model?: string
    tools?: string[]
    signal?: AbortSignal
    onStatus: (phase: string) => void
    onChunk: (delta: string, fullText: string) => void
  }): Promise<{ fullText: string; currentUrl: string }> {
    const { character, prompt, attachments, newChat, model, tools, signal, onStatus, onChunk } = params
    const checkAborted = () => {
      if (signal?.aborted) {
        throw new Error('Stopped by user')
      }
    }

    checkAborted()
    if (prompt.includes('[[error]]')) {
      throw new Error(`Fixture simulated error for ${character.name}`)
    }

    const seq = (this.turnSeq.get(character.id) ?? 0) + 1
    this.turnSeq.set(character.id, seq)

    const effectiveModel = model || character.model || this.getCurrentModel(character.providerId, character.id)
    const activeTools = tools ?? character.tools ?? []
    const slow = prompt.includes('[[slow]]')
    const tickMs = slow ? 60 : 12

    if (activeTools.includes('think')) {
      onStatus('正在深度推理思考…')
      await sleep(tickMs)
      checkAborted()
    } else {
      onStatus('正在生成回复…')
    }

    const attachTag =
      attachments.length > 0
        ? ` [attachments:${attachments.map((a) => `${a.name}(${a.mimeType})`).join(',')}]`
        : ''
    const chunks = slow
      ? [
          `[${character.name}/${character.providerId}] `,
          `model=${effectiveModel} `,
          `turn=${seq} `,
          `step1 `,
          `step2 `,
          `step3 `,
          `prompt="${prompt}"${attachTag}`,
        ]
      : [
          `[${character.name}/${character.providerId}] `,
          `model=${effectiveModel} `,
          `turn=${seq}: `,
          `${prompt || '(attachment)'}${attachTag}`,
        ]

    let fullText = ''
    for (const part of chunks) {
      await sleep(tickMs)
      checkAborted()
      fullText += part
      onChunk(part, fullText)
    }

    const sessionUrl =
      !newChat && character.sessionUrl
        ? character.sessionUrl
        : `https://fixture.local/${character.providerId}/c/${character.id}-${seq}`
    return { fullText, currentUrl: sessionUrl }
  }
}
