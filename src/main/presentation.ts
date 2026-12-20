import { statSync } from 'node:fs'
import { join } from 'node:path'
import { APP_HOME } from '../shared/protocol'
import type { ViewState } from '../shared/view'
import { atomicJson, readJsonImmutable } from './atomic-file'
import { currentClientId } from './request-context'

type ChatsLocation = Pick<ViewState, 'chatsSubpage' | 'chatId'> & { kind: 'chats' }
type MessageLocation = Pick<ViewState, 'employee' | 'chatId'> & { kind: 'messages' }
type NewsLocation = Pick<ViewState, 'channelId' | 'sourceId' | 'chatId'> & { kind: 'news' }
type LibraryLocation = Pick<ViewState, 'librarySection' | 'libraryHostId'>

const views = new Map<string, ViewState>()
const chatsFile = join(APP_HOME, 'chats-navigation.json')
const messageFile = join(APP_HOME, 'message-navigation.json')
const newsFile = join(APP_HOME, 'news-navigation.json')
const libraryFile = join(APP_HOME, 'library-navigation.json')

type FileCache<T> = { mtimeMs: number; size: number; data: Record<string, T> }
const fileCaches = new Map<string, FileCache<any>>()

const emptyMap = () => ({})

function readCachedMap<T>(file: string, validate: (value: unknown) => value is Record<string, T>): Record<string, T> {
  try {
    const st = statSync(file)
    const hit = fileCaches.get(file)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return { ...hit.data }
    }
    const parsed = readJsonImmutable<Record<string, T>>(file, emptyMap, validate)
    fileCaches.set(file, { mtimeMs: st.mtimeMs, size: st.size, data: { ...parsed } })
    return { ...parsed }
  } catch {
    fileCaches.delete(file)
    return { ...readJsonImmutable<Record<string, T>>(file, emptyMap, validate) }
  }
}

function writeCachedMap<T>(file: string, next: Record<string, T>): void {
  atomicJson(file, next, true, 'background')
  try {
    const st = statSync(file)
    fileCaches.set(file, { mtimeMs: st.mtimeMs, size: st.size, data: { ...next } })
  } catch {
    fileCaches.delete(file)
  }
}

const isLibraryMap = (value: unknown): value is Record<string, LibraryLocation> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.values(value).every(
    (view: any) =>
      view &&
      typeof view === 'object' &&
      !Array.isArray(view) &&
      (view.librarySection === undefined ||
        ['overview', 'files', 'search', 'hosts'].includes(view.librarySection)) &&
      (view.libraryHostId === undefined || typeof view.libraryHostId === 'string'),
  )

const isChatsMap = (value: unknown): value is Record<string, ChatsLocation> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.values(value).every(
    (view: any) =>
      view?.kind === 'chats' &&
      (view.chatsSubpage === undefined || ['web', 'dot-grok', 'board'].includes(view.chatsSubpage)) &&
      (view.chatId === undefined || typeof view.chatId === 'string'),
  )

const isMessageMap = (value: unknown): value is Record<string, MessageLocation> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.values(value).every(
    (view: any) =>
      view?.kind === 'messages' &&
      ['employee', 'chatId'].every(
        (key) => view[key] === undefined || typeof view[key] === 'string',
      ),
  )

const isNewsMap = (value: unknown): value is Record<string, NewsLocation> =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.values(value).every(
    (view: any) =>
      view?.kind === 'news' &&
      ['channelId', 'sourceId', 'chatId'].every(
        (key) => view[key] === undefined || typeof view[key] === 'string',
      ),
  )

const libraries = () => readCachedMap<LibraryLocation>(libraryFile, isLibraryMap)
const chats = () => readCachedMap<ChatsLocation>(chatsFile, isChatsMap)
const messages = () => readCachedMap<MessageLocation>(messageFile, isMessageMap)
const news = () => readCachedMap<NewsLocation>(newsFile, isNewsMap)

const listeners = new Set<(state: ViewState, clientId: string) => void>()

export const getView = (): ViewState => {
  const id = currentClientId() ?? 'desktop'
  const cached = views.get(id)
  if (cached) return cached
  return {
    ...(messages()[id] ?? { kind: 'messages' as const }),
    librarySection: 'files',
    ...libraries()[id],
    revision: 0,
  }
}

export const getChatsView = (): Omit<ViewState, 'revision'> =>
  chats()[currentClientId() ?? 'desktop'] ?? { kind: 'chats', chatsSubpage: 'web' }

export const getLibraryView = (): LibraryLocation =>
  libraries()[currentClientId() ?? 'desktop'] ?? { librarySection: 'files' }

export const getMessagesView = (): Omit<ViewState, 'revision'> =>
  messages()[currentClientId() ?? 'desktop'] ?? { kind: 'messages' }

export const getNewsView = (): Omit<ViewState, 'revision'> =>
  news()[currentClientId() ?? 'desktop'] ?? { kind: 'news' }

export function setView(next: Omit<ViewState, 'revision'>): ViewState {
  const id = currentClientId() ?? 'desktop'
  const before = getView()
  const value: ViewState = {
    shared: before.shared,
    librarySection: before.librarySection ?? 'files',
    libraryHostId: before.libraryHostId,
    ...next,
    revision: before.revision + 1,
  }

  if (
    value.kind === 'library' &&
    (value.librarySection !== before.librarySection || value.libraryHostId !== before.libraryHostId)
  ) {
    const saved = libraries()
    const nextSection = value.librarySection ?? 'files'
    if (saved[id]?.librarySection !== nextSection || saved[id]?.libraryHostId !== value.libraryHostId) {
      writeCachedMap(libraryFile, {
        ...saved,
        [id]: { librarySection: nextSection, libraryHostId: value.libraryHostId },
      })
    }
  }
  if (value.kind === 'chats') {
    const saved = chats()
    const prev = saved[id]
    const nextSubpage = value.chatsSubpage ?? prev?.chatsSubpage ?? 'web'
    const nextChatId = nextSubpage === 'dot-grok' ? value.chatId : prev?.chatId
    if (
      !prev ||
      prev.kind !== 'chats' ||
      prev.chatsSubpage !== nextSubpage ||
      prev.chatId !== nextChatId
    ) {
      saved[id] = {
        kind: 'chats',
        chatsSubpage: nextSubpage,
        ...(nextChatId ? { chatId: nextChatId } : {}),
      }
      writeCachedMap(chatsFile, saved)
    }
  }
  if (value.kind === 'messages') {
    const saved = messages()
    const prev = saved[id]
    if (
      !prev ||
      prev.kind !== 'messages' ||
      prev.employee !== value.employee ||
      prev.chatId !== value.chatId
    ) {
      saved[id] = {
        kind: 'messages',
        employee: value.employee,
        chatId: value.chatId,
      }
      writeCachedMap(messageFile, saved)
    }
  }
  if (value.kind === 'news') {
    const saved = news()
    const prev = saved[id]
    if (
      !prev ||
      prev.kind !== 'news' ||
      prev.channelId !== value.channelId ||
      prev.sourceId !== value.sourceId ||
      prev.chatId !== value.chatId
    ) {
      saved[id] = {
        kind: 'news',
        channelId: value.channelId,
        sourceId: value.sourceId,
        chatId: value.chatId,
      }
      writeCachedMap(newsFile, saved)
    }
  }
  views.set(id, value)
  for (const listener of listeners) listener(value, id)
  return value
}

export function onViewChange(listener: (state: ViewState, clientId: string) => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
