import type { ChatAttachmentDescriptor } from '../../shared/chats'
import { resolveStagedAttachment, stageAttachment } from './attachments'
import { BoardEngines } from './board-engine'
import { ChatWorkflows } from './workflows'
import { ChatBoardStore } from './boards'
import { ChatCategoryStore } from './categories'
import { startBotRuntime, getBotRuntime } from '../bot-bridge/bot-runtime'
import { getChatsConfig } from './config'
import type { ExtensionBridgeServer } from '../bot-bridge/ext-ws-server'
import { RelayEngine } from './relay-engine'
import { ChatSkillStore } from '../bot-bridge/skills'
import { ChatCharacterStore } from './store'
import type { ChatsConfig, ChatsEmitFn, ChatsFollowSnapshot } from './types'

export type ChatsRuntime = {
  config: ChatsConfig
  store: ChatCharacterStore
  boardEngines: BoardEngines
  workflows: ChatWorkflows
  boards: ChatBoardStore
  categories: ChatCategoryStore
  skills: ChatSkillStore
  extBridge: ExtensionBridgeServer
  engine: RelayEngine
  pendingConnect?: Promise<boolean>
  boundExtPort: number
}

let activeRuntime: ChatsRuntime | null = null
let startupPromise: Promise<ChatsRuntime> | null = null

export async function startChatsRuntime(
  emit: ChatsEmitFn = () => {},
  overrides: Partial<ChatsConfig> = {},
): Promise<ChatsRuntime> {
  if (startupPromise) return startupPromise

  const config = getChatsConfig(overrides)
  const store = new ChatCharacterStore(config.chatsRootDir)
  store.recoverInterruptedRounds()
  const boards = new ChatBoardStore(config.chatsRootDir)
  const categories = new ChatCategoryStore(config.chatsRootDir)
  const botReady = startBotRuntime()
  const { skills, extBridge } = getBotRuntime()
  const engine = new RelayEngine(config, store, {
    extBridge,
    emit,
    skills,
  })

  const runtime: ChatsRuntime = {
    config,
    store,
    boardEngines:new BoardEngines(config.chatsRootDir,emit),
    workflows: new ChatWorkflows(config.chatsRootDir,engine,emit),
    boards,
    categories,
    skills,
    extBridge,
    engine,
    boundExtPort: 0,
  }
  activeRuntime = runtime

  startupPromise = (async () => {
    runtime.boundExtPort = (await botReady).boundExtPort
    runtime.boardEngines.start(runtime)
    return runtime
  })()

  return startupPromise
}

export async function ensureChatsRuntime(): Promise<ChatsRuntime> {
  if (startupPromise) return await startupPromise
  if (activeRuntime) return activeRuntime
  throw Error('Chats runtime is not started')
}

export async function connectChatsChrome(): Promise<boolean> {
  const rt = await ensureChatsRuntime()
  return rt.extBridge.connected
}

export async function stopChatsRuntime(): Promise<void> {
  const pending = startupPromise
  const current = activeRuntime
  startupPromise = null
  activeRuntime = null
  if (pending) {
    await pending.catch(() => {})
  }
  if (!current) return
  await Promise.all([current.workflows.close(), current.boardEngines.close()])
  await current.engine.stop().catch(() => {})
  await current.store.flush().catch(() => {})
  current.store.close()
}

export function getChatsRuntime(): ChatsRuntime {
  if (!activeRuntime) {
    throw Error('Chats runtime is not started')
  }
  return activeRuntime
}

export async function getChatsFollowSnapshot(opts: { runId?: string; characterId?: string }): Promise<ChatsFollowSnapshot> {
  const rt = await ensureChatsRuntime()
  return rt.engine.getFollowSnapshot(opts)
}

export async function stageChatsAttachment(input: {
  name?: string
  mimeType?: string
  dataBase64?: string
  path?: string
}): Promise<ChatAttachmentDescriptor> {
  const { config } = await ensureChatsRuntime()
  return stageAttachment(input, config.attachmentsDir)
}

export function resolveChatsAttachment(
  storedName: string,
  opts: { allowAbsolute?: boolean } = {},
): {
  id: string
  storedName: string
  fullPath: string
  mimeType: string
  name: string
} {
  const { config } = getChatsRuntime()
  return resolveStagedAttachment(storedName, config.attachmentsDir, opts)
}

export { getChatsConfig, resolveExtensionDir } from './config'
export { ChatCharacterStore } from './store'
export { ChatBoardStore } from './boards'
export { ChatCategoryStore } from './categories'
export { ChatSkillStore } from '../bot-bridge/skills'
export { RelayEngine } from './relay-engine'
export { stageAttachment, resolveStagedAttachment } from './attachments'
export {
  discoverChromeProfile,
  syncChromeProfile,
  copySqliteSafe,
  type DiscoveredProfileInfo,
  type DiscoverChromeProfileResult,
} from './profile-sync'
export { guessMimeType, MIME_MAP } from './web-features'
export * from './adapters/index'
