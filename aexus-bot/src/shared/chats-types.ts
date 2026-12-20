import { booleanSchema, nonemptySchema, objectSchema } from './api-schema.ts'
import type {
  ChatSkill,
  ChatSkillAccentId,
  ChatSkillIconId,
  ChatSkillRef,
} from './bot-skills.ts'
import type { PrincipalRef } from './management.ts'
import type { AvatarKind } from './office.ts'

export type { ChatSkill, ChatSkillAccentId, ChatSkillIconId, ChatSkillRef }

export const CHAT_PROVIDER_IDS = [
  'gemini',
  'chatgpt',
  'claude_code',
  'grok',
  'deepseek',
  'doubao',
  'qwen',
  'claude',
  'kimi',
  'perplexity',
  'aistudio',
  'fixture',
] as const

export type ChatProviderId = (typeof CHAT_PROVIDER_IDS)[number]

export function isRetiredChatProvider(id: string): boolean {
  return id === 'perplexity' || id === 'aistudio'
}

export type ChatTransportMode = 'native_webview' | 'chrome_extension' | 'mac_ax'
export type ChatTransportTrace = {
  mode: ChatTransportMode
  providerId: ChatProviderId
  continuing: boolean
  recordedAt: string
  updates: number
  steps: { phase: 'target-ready' | 'submitted' | 'first-reply' | 'complete'; ms: number }[]
}
export type ChatAxStatus = { available: boolean; trusted: boolean; chromeRunning: boolean; samples: ChatTransportTrace[] }

export type ChatConnectorItem = {
  id: string
  name: string
  label?: string
  description?: string
  providerId?: ChatProviderId
  kind?: 'mcp' | 'app' | 'plugin' | 'connector' | 'extension'
  enabled: boolean
  available?: boolean
  aliases?: string[]
  trigger?: ChatComposerTrigger
}

export type ChatToolCall = {
  id: string
  name: string
  connectorId?: string
  status: 'running' | 'done' | 'error'
  input?: string
  output?: string
  startedAt?: string
  finishedAt?: string
  durationMs?: number
}

export type ChatCitation = {
  id?: string
  title: string
  url: string
  snippet?: string
  domain?: string
}

export type ChatProtocolMetrics = {
  transport: ChatTransportMode
  protocol?: string
  ttftMs?: number
  totalMs?: number
  statusCode?: number
  chunks?: number
  endpoint?: string
  fallbackUsed?: boolean
  errorCode?: string
}

export type ChatProviderStatusKind =
  | 'unchecked'
  | 'checking'
  | 'waiting_extension'
  | 'ready'
  | 'unauthenticated'
  | 'challenge_blocked'
  | 'error'

export type ChatToolState = {
  id: string
  name: string
  icon: string
  active: boolean
  inMenu?: boolean
}

export type ChatComposerTrigger = '@' | '/'
export type ChatComposerChoice = { trigger: ChatComposerTrigger; query: string; label: string; description?: string; kind: 'app' | 'skill' | 'tool'; origin?: 'apps-menu' }

export const CHAT_COMPOSER_QUERY_FIELDS = {
  trigger: { enum: ['@', '/'] }, query: { type: 'string', maxLength: 80, pattern: '^[^\\r\\n]*$' },
}
export const CHAT_COMPOSER_OPTIONS_FIELDS = { ...CHAT_COMPOSER_QUERY_FIELDS, refresh: booleanSchema }
export const CHAT_COMPOSER_SELECTIONS_SCHEMA = {
  type: 'array', maxItems: 6, uniqueItems: true,
  items: objectSchema({ ...CHAT_COMPOSER_QUERY_FIELDS, label: { ...nonemptySchema, maxLength: 100 }, description: { type: 'string', maxLength: 180 }, kind: { enum: ['app', 'skill', 'tool'] }, origin: { enum: ['apps-menu'] } }, ['trigger', 'query', 'label', 'kind']),
}

export type ChatProviderModelOption = {
  id: string
  name: string
  description?: string
  selected?: boolean
  disabled?: boolean
}

export type ChatProviderEffortOption = {
  id: string
  name: string
  description?: string
  selected?: boolean
  disabled?: boolean
}

export type ChatChromeConversation = {
  id: string
  title: string
  url: string
  active?: boolean
}

export type ChatProviderView = {
  id: ChatProviderId
  name: string
  url: string
  icon: string
  accentHex: string
  authenticated: boolean
  status: ChatProviderStatusKind
  statusDetail: string
  enabledByDefault: boolean
  currentModel: string
  models?: ChatProviderModelOption[]
  currentEffort?: string
  efforts?: ChatProviderEffortOption[]
  tools: ChatToolState[]
  toolsVerified?: boolean
  supportsUpload: boolean
  supportsTempChat: boolean
}

export type ChatAttachmentDescriptor = {
  id: string
  name: string
  storedName: string
  path: string
  mimeType: string
  size: number
  url: string
  isImage: boolean
}

export type ChatReplyDocument = {
  id: string
  name: string
  attachment?: ChatAttachmentDescriptor
}

const grokDocumentLine = /^- ([^\/\\<>]{1,160}\.(?:docx|xlsx|pptx|pdf)) · \[(?:Open in Grok|在 Grok 中打开)\]\(<https:\/\/(?:www\.)?grok\.com(\/c\/[\w-]+)\/?>\)\s*$/i

/** Render the original-thread shortcut once when attachments have their own cards. */
export function replyTextWithCards(text: string, cards?: ChatReplyDocument[]) {
  if (!cards?.length || !text.includes('grok.com/c/')) return text
  let shortcut = ''
  const lines = text.split('\n').filter(line=>{
    const m = grokDocumentLine.exec(line)
    if (!m || !cards.some(file=>file.name===m[1])) return true
    if (!shortcut) shortcut = line.slice(line.indexOf(' · [')+3)
    return false
  })
  return shortcut ? [lines.join('\n').trimEnd(),shortcut].filter(Boolean).join('\n\n') : text
}

export function replyDocumentsForRound(round: Pick<ChatRound, 'replyDocuments' | 'sessionUrl' | 'assistantText'>): ChatReplyDocument[] {
  const documents = new Map((round.replyDocuments ?? []).map(file => [file.id, file]))
  if (round.sessionUrl) {
    const source = /^https:\/\/(?:www\.)?grok\.com(\/c\/[\w-]+)\/?(?:[?#].*)?$/.exec(round.sessionUrl)?.[1]
    if (source) {
      // Older Grok rounds recorded the verified file card as a link in the reply.
      for (const line of round.assistantText.split('\n')) {
        const match = grokDocumentLine.exec(line)
        if (match && match[2] === source && !documents.has(match[1])) {
          documents.set(match[1], { id: match[1], name: match[1] })
        }
      }
    }
  }
  return [...documents.values()].filter(doc => !doc.attachment?.isImage || !round.assistantText.includes(doc.attachment.url))
}

export function mayHaveLateReply(text: string | undefined, error?: string) {
  if (
    error &&
    (/已收到消息，但尚未返回完整回复|尚未返回回复或独立会话链接|响应超时|response timed out|did not detect message submission|did not start generating/i.test(
      error,
    ))
  ) {
    return true
  }
  const value = (text ?? '').trim()
  if (isChatGptResearchPlaceholder(value)) return true
  if (/^(?:I've completed your research|I[’']ve finished your research|您的研究已完成|研究已完成)[.。！!]?$/i.test(value)) return true
  if (value.startsWith('这是该主题的研究方案') && /分析结果\s+生成报告\s+只需要几分钟就可以准备好$/.test(value)) return true
  return /^(?:(?:正在)?(?:生成|制定)研究计划|(?:正在)(?:创建|生成)(?:您|你)?(?:的)?(?:图片|图像)|(?:generating|creating|preparing)(?: an?| your| the)? (?:research plan|image|picture))[.。…\s]*$/i.test(value)
}

export function isChatGptResearchPlaceholder(text: string) {
  return /^\*{0,2}(?:已启动\s*\*{0,2}\s*(?:深度研究|Deep Research)|(?:I(?:['’]ve| have)\s+)?started deep research|starting deep research)\*{0,2}(?:[\s,.，。:：]|$)/i.test(text.trim())
}

export type ChatRoundStatus = 'streaming' | 'done' | 'error' | 'interrupted'

export type ChatsResearchStage = 'clarifying' | 'plan_ready' | 'researching' | 'completed'

export type ChatsResearchState = {
  stage: ChatsResearchStage
  title?: string
  questions?: string[]
  planSummary?: string
  canConfirm?: boolean
  sourcesCount?: number
  steps?: string[]
}

export type ChatImageGenState = {
  status: 'generating' | 'partial' | 'done'
  progress?: number
  previewUrl?: string
  prompt?: string
  aspectRatio?: string
}

export type ChatInteractiveActionKind =
  | 'confirm_research'
  | 'approve'
  | 'reject'
  | 'choice'
  | 'followup'
  | 'open_webview'

export type ChatInteractiveAction = {
  id: string
  label: string
  kind: ChatInteractiveActionKind
  /** Text sent as follow-up reply when clicking a choice/followup button. */
  replyText?: string
  /** Native button text/aria-label hint when clicking directly inside the warm WebView. */
  nativeLabel?: string
  description?: string
  primary?: boolean
  disabled?: boolean
  /** Marked true once the user clicks this interactive button. */
  selected?: boolean
}

export type ChatAccessLevel = 'read' | 'send'
export type ChatAccess = { revision: number; grants: { employeeId: string; level: ChatAccessLevel }[] }
export type ChatRequestOrigin = { principal: PrincipalRef; clientRequestId: string; runId: string }

export type ChatRound = {
  id: string
  prompt: string
  attachments: ChatAttachmentDescriptor[]
  replyDocuments?: ChatReplyDocument[]
  assistantText: string
  thinkingText?: string
  researchState?: ChatsResearchState
  imageGen?: ChatImageGenState
  /** Clickable interactive buttons / choices / approvals returned by the AI provider. */
  interactiveActions?: ChatInteractiveAction[]
  status: ChatRoundStatus
  statusPhase?: string
  requestedEffort?: string
  error?: string
  accountId?: string
  model?: string
  effort?: string
  providerMode?: string
  tools?: string[]
  connectors?: string[]
  composerSelections?: ChatComposerChoice[]
  /** Local Aexus Skills packaged into the wire prompt while rendered cleanly as plugin badges in UI. */
  skills?: ChatSkillRef[]
  /** Compiled wire prompt (including packed local skills) actually submitted to the remote LLM. */
  wirePrompt?: string
  /** Selection labels confirmed in the provider's composer immediately before sending. */
  nativeSelections?: string[]
  toolCalls?: ChatToolCall[]
  citations?: ChatCitation[]
  editedFromRoundId?: string
  regeneratedFromRoundId?: string
  protocolMetrics?: ChatProtocolMetrics
  groupTurnId?: string
  sessionUrl?: string | null
  latencyMs?: number
  providerHistoryVerified?: true
  request?: ChatRequestOrigin
  createdAt: string
  updatedAt: string
}

export type ClaudeAccount = {
  id: string
  label: string
  imageStatus?: 'ready' | 'verify-login' | 'recover-on-send' | 'unavailable'
}

export type ChatCharacter = {
  id: string
  groupId?: string
  boardId?: string
  transport?: ChatTransportMode
  name: string
  avatar: AvatarKind
  customAvatar?: true
  color?: string
  providerId: ChatProviderId
  accountId?: string
  sessionUrl: string | null
  remoteConversationId?: string
  model?: string
  effort?: string
  providerMode?: string
  tools: string[]
  connectors?: string[]
  pinned?: boolean
  forkedFromId?: string
  forkedAtRoundId?: string
  createdAt: string
  updatedAt: string
  rounds: ChatRound[]
  retiredRequestKeys?: string[]
  access?: ChatAccess
}

export type ChatCharacterSummary = {
  id: string
  groupId?: string
  boardId?: string
  transport?: ChatTransportMode
  name: string
  avatar: AvatarKind
  customAvatar?: true
  color?: string
  providerId: ChatProviderId
  accountId?: string
  sessionUrl: string | null
  remoteConversationId?: string
  model?: string
  effort?: string
  providerMode?: string
  tools: string[]
  connectors?: string[]
  pinned?: boolean
  forkedFromId?: string
  forkedAtRoundId?: string
  roundCount: number
  access?: ChatAccess
  lastRoundStatus?: ChatRoundStatus
  lastPrompt?: string
  lastAssistantPreview?: string
  createdAt: string
  updatedAt: string
}

export type WebAiChatGroup = {
  id: string
  name: string
  revision: number
  memberIds: string[]
  sessions: { characterId: string; sessionId: string }[]
}

export type WebAiChatGroupView = WebAiChatGroup & { conversations: ChatCharacterSummary[] }

export type ChatBoardGridCols = 'auto' | '1' | '2' | '3'
export type ChatBoardIconId =
  | 'broadcast'
  | 'lightbulb'
  | 'sparkle'
  | 'layers'
  | 'graph'
  | 'code'
  | 'book'
  | 'zap'
  | 'target'
  | 'globe'
  | 'robot'
export type ChatBoardAccentId =
  | 'indigo'
  | 'blue'
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'violet'
  | 'teal'
  | 'slate'
export type ChatBoardTargetStatus = 'idle' | 'sending' | 'streaming' | 'done' | 'error' | 'stopped'
export type ChatBoardSynthesisMode = 'compare' | 'best' | 'code_review' | 'custom'

export type ChatBoardTargetSummary = {
  key: string
  kind: 'web' | 'bot'
  id: string
  name: string
  vendorId: string
  vendorLabel?: string
  model?: string
  providerMode?: string
  muted?: boolean
}

export type ChatBoardQuickSlot = {
  providerId: ChatProviderId
  /** Cloud-native mode ID or alias (e.g. chat, task/work for Gemini; chat, builder, think, deep_search for Grok). */
  mode?: string
  count: number
  model?: string
  effort?: string
  tools?: string[]
  namePrefix?: string
}

export type ChatBoardTargetResult = {
  status: ChatBoardTargetStatus
  text: string
  thinkingText?: string
  toolCalls?: ChatToolCall[]
  citations?: ChatCitation[]
  interactiveActions?: ChatInteractiveAction[]
  nativeSelections?: string[]
  statusText?: string
  error?: string
  roundId?: string
  runId?: string
  latencyMs?: number
  sentAfterSequence?: number
  sentMessageId?: string
  replyMessageId?: string
  replyDocuments?: ChatReplyDocument[]
  researchState?: ChatsResearchState
  imageGen?: ChatImageGenState
  targetName?: string
  vendorId?: string
  updatedAt: number
}

export type ChatBoardTurnKind = 'broadcast' | 'critique' | 'peer-review'

export type ChatBoardQuotedRef = {
  sourceKey: string
  sourceName: string
  sourceVendor?: string
  turnId: string
  turnNum: number
  excerpt: string
  fullText: string
  intent?: 'build' | 'critique' | 'verify'
}

export type ChatBoardTurn = {
  engineRunId?: string
  id: string
  boardId: string
  prompt: string
  wirePrompt?: string
  turnKind?: ChatBoardTurnKind
  quotedRef?: ChatBoardQuotedRef
  winnerKey?: string
  appliedPrefix?: string
  skills?: ChatSkillRef[]
  targetKeys: string[]
  results: Record<string, ChatBoardTargetResult>
  request?: { principal: PrincipalRef; clientRequestId: string }
  createdAt: number
  updatedAt: number
}

export type ChatBoardDefinition = {
  id: string
  name: string
  description?: string
  icon: ChatBoardIconId
  accent: ChatBoardAccentId
  targetKeys: string[]
  mutedKeys?: string[]
  /** Persistent fresh-spawn launch configuration (provider × mode × count × model × effort). */
  defaultSlots?: ChatBoardQuickSlot[]
  /** When true, every Board send auto-spawns fresh sessions from defaultSlots instead of continuing existing Board cards. */
  freshPerSend?: boolean
  columns: ChatBoardGridCols
  systemPrefix?: string
  pinned?: boolean
  revision: number
  access?: ChatAccess
  createdAt: number
  updatedAt: number
}

export type ChatBoardView = ChatBoardDefinition & {
  turnCount: number
  latestTurnId: string | null
  targets: ChatBoardTargetSummary[]
}

export const CHATS_CATEGORY_SCOPES = ['all', 'web', 'dot-grok', 'board'] as const
export type ChatsCategoryScope = typeof CHATS_CATEGORY_SCOPES[number]
export const CHATS_CATEGORY_INCLUDES = ['web', 'dot-grok', 'board'] as const
export type ChatsCategoryInclude = typeof CHATS_CATEGORY_INCLUDES[number]

export const CHATS_CATEGORY_PRESETS = [
  { id: 'type:web', name: 'Web AI', include: 'web' as const },
  { id: 'type:board', name: 'Board', include: 'board' as const },
] as const

export function isBuiltinChatsCategory(id: string): boolean {
  return CHATS_CATEGORY_PRESETS.some((preset) => preset.id === id)
}

export function builtinChatsCategoryPreset(id: string) {
  return CHATS_CATEGORY_PRESETS.find((preset) => preset.id === id)
}

export function inferChatsEntryKind(id: string): ChatsCategoryInclude {
  if (id.startsWith('cc_') || id.startsWith('wcg_')) return 'web'
  if (id.startsWith('cg_')) return 'dot-grok'
  return 'board'
}

export function inChatsCategory(
  category: { members: readonly string[]; include?: ChatsCategoryInclude; excluded?: readonly string[] },
  entry: { id: string; kind: ChatsCategoryInclude },
): boolean {
  if (category.members.includes(entry.id)) return true
  if (!category.include || category.include !== entry.kind) return false
  return !(category.excluded ?? []).includes(entry.id)
}

export type ChatCategoryDefinition = {
  id: string
  scope: ChatsCategoryScope
  name: string
  members: string[]
  include?: ChatsCategoryInclude
  excluded?: string[]
  builtin?: boolean
  revision: number
  createdAt: number
  updatedAt: number
}

export type ChatsCategoryListResult = {
  revision: number
  categories: ChatCategoryDefinition[]
  unified: ChatCategoryDefinition[]
  scopes: Record<ChatsCategoryScope, ChatCategoryDefinition[]>
}

export type ChatsStreamEvent =
  | {
      runId: string
      characterId: string
      roundId: string
      providerId: ChatProviderId
      event: 'start'
      timestamp: number
    }
  | {
      runId: string
      characterId: string
      roundId: string
      providerId: ChatProviderId
      event: 'status'
      phase: string
      thinkingText?: string
      researchState?: ChatsResearchState
      imageGen?: ChatImageGenState
    }
  | {
      runId: string
      characterId: string
      roundId: string
      providerId: ChatProviderId
      event: 'chunk'
      delta: string
      fullText: string
      thinkingText?: string
      researchState?: ChatsResearchState
      imageGen?: ChatImageGenState
      interactiveActions?: ChatInteractiveAction[]
      toolCalls?: ChatToolCall[]
      citations?: ChatCitation[]
    }
  | {
      runId: string
      characterId: string
      roundId: string
      providerId: ChatProviderId
      event: 'done'
      fullText: string
      currentUrl: string
      latencyMs: number
      thinkingText?: string
      researchState?: ChatsResearchState
      interactiveActions?: ChatInteractiveAction[]
      nativeSelections?: string[]
      replyDocuments?: ChatReplyDocument[]
      toolCalls?: ChatToolCall[]
      citations?: ChatCitation[]
    }
  | {
      runId: string
      characterId: string
      roundId: string
      providerId: ChatProviderId
      event: 'error'
      error: string
    }
  | {
      runId: string
      characterId?: string
      roundId?: string
      event: 'complete'
      completedCount: number
      failedCount: number
      aborted?: boolean
    }

export type ChatStatusSnapshot = {
  mode: string
  relayMode: string
  macAxAvailable?: boolean
  nativeWebViewAvailable?: boolean
  activeWebView?: {
    target: 'web' | 'bot'
    id: string
    providerId?: string
    visible: boolean
    url?: string
  } | null
  nativeAuth?: Record<
    string,
    {
      authenticated: boolean
      state: string
      accountLabel?: string
      url?: string
      checkedAt?: string
    }
  >
  extensionConnected: boolean
  transportConnected?: boolean
  extensionListenError?: string
  extensionProtocol?: { version: number; extensionVersion: string; capabilities: string[] }
  extensionNeedsUpdate?: boolean
  extensionActivity?: { managedTabs: number; relayWindows: number }
  extensionDir: string
  extensionPort: number
  extensionHost: string
  accountEmail: string
  profileDir: string
  providers: ChatProviderView[]
}

export const CHAT_AUTH_PROVIDER_IDS = [...CHAT_PROVIDER_IDS, 'dots', 'grokbot'] as const
export type ChatAuthProviderId = (typeof CHAT_AUTH_PROVIDER_IDS)[number]
