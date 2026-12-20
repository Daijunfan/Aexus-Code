import type { BotBinding, BotFile, BotLiveState, BotProvider } from '../../shared/bot-workers'
import type { ChatComposerChoice } from '../../shared/bot-skills'

export type BotStreamEventKind = 'thinking' | 'delta' | 'chunk' | 'message' | 'status' | 'done' | 'error'

export type BotStreamEvent = {
  botId: string
  kind: BotStreamEventKind
  text?: string
  delta?: string
  messageId?: string
  status?: string
  error?: string
  activeAgentId?: string
  authorName?: string
  activity?: string
  timestamp: number
}

export type BotTransportDirectoryItem = {
  nativeId: string
  messagingId: string
  name: string
  kind: 'private' | 'group'
  url: string
  description?: string
  title?: string
  grokShape?: string
  grokColor?: string
  avatarUrl?: string
  members?: string[]
  primary?: boolean
  paused?: boolean
  canManage?: boolean
  updatedAtMs?: number
  isRunning?: boolean
  activeGroupMemberId?: string
}

export type BotTransportAgentLiveStatus = {
  agentId: string
  isRunning: boolean
  isComposingMessage?: boolean
  activeGroupMemberId?: string
  activity?: string
  liveState?: BotLiveState
  updatedAtMs?: number
}

export type BotTransportMessage = {
  generating?: boolean
  version?: number
  id: string
  revision: string
  cursor: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
  visibleTimestamp?: boolean
  authorName?: string
  authorAgentId?: string
  toAgent?: string
  fromAgent?: string
  requestId?: string
  turnId?: string
  files: BotFile[]
}

export type BotTransportUploadSource = {
  name: string
  bytes: number
  mimeType?: string
  read: (offset: number, length: number) => Promise<Buffer>
}

export type BotTransportSendFile = {
  path: string
  name: string
}

export type BotTransportWatchOptions = {
  knownIds?: Set<string>
  onMessages?: (messages: BotTransportMessage[]) => void
  onStream?: (event: BotStreamEvent) => void
  onError?: (error: Error) => void
  signal?: AbortSignal
}

export type BotTransportControlAction =
  | 'interrupt'
  | 'pause'
  | 'resume'
  | 'primary'
  | 'new-conversation'
  | 'duplicate'

export type BotTransportConfigurePatch = {
  name?: string
  description?: string
  title?: string
  grokShape?: string
  grokColor?: string
}

export interface BotTransport {
  readonly id: string
  supports(platform: BotProvider): boolean
  isReady(platform: BotProvider): Promise<boolean> | boolean
  directory(platform: BotProvider, opts?: { fresh?: boolean }): Promise<BotTransportDirectoryItem[]>
  statuses?(platform: BotProvider, agentIds: string[]): Promise<BotTransportAgentLiveStatus[]>
  surface(binding: BotBinding): Promise<void>
  history(binding: BotBinding, known?: Set<string>, reuseOnly?: boolean, repairIds?: Set<string>): Promise<BotTransportMessage[]>
  send(
    binding: BotBinding,
    text: string,
    requestId: string,
    files: BotTransportSendFile[],
    replyTo?: string,
    selections?: ChatComposerChoice[],
  ): Promise<{ id: string; accepted: true }>
  stop(binding: BotBinding): Promise<{ stopped: boolean }>
  upload(binding: BotBinding, source: BotTransportUploadSource): Promise<string>
  readAttachment(
    binding: BotBinding,
    file: BotFile,
  ): Promise<{ bytes: Buffer; mimeType?: string; name?: string }>
  composerOptions(
    binding: BotBinding,
    trigger: '@' | '/',
    query?: string,
    refresh?: boolean,
  ): Promise<ChatComposerChoice[]>
  watch(binding: BotBinding, options: BotTransportWatchOptions): Promise<() => void>
  supportedActions?(platform: BotProvider, item: BotTransportDirectoryItem): BotTransportControlAction[]
  create?(
    platform: BotProvider,
    input: {
      name: string
      description: string
      kind: 'private' | 'group'
      members: string[]
      requestId: string
      title?: string
      grokShape?: string
      grokColor?: string
    },
  ): Promise<BotTransportDirectoryItem>
  delete?(binding: BotBinding): Promise<void>
  configure?(binding: BotBinding, patch: BotTransportConfigurePatch): Promise<void>
  setMembers?(binding: BotBinding, members: string[]): Promise<void>
  control?(
    binding: BotBinding,
    action: BotTransportControlAction,
    requestId: string,
  ): Promise<BotTransportDirectoryItem | void>
}
