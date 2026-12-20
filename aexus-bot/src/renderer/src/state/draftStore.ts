import { EMPTY_MESSENGER, hasDraftContent, type MessageDraft } from '../../../shared/messenger'
import { retainEqual } from '../snapshot'

export type LocalDraft = MessageDraft & { expectedClientMessageId?: string }

/**
 * Per-conversation external draft store.
 * Typing and 300ms disk flushes notify ONLY subscribers of the changed conversationKey,
 * keeping global MessengerMetaContext, sibling sidebar rows, and message Turns untouched.
 */
export class DraftExternalStore {
  private snapshot: Record<string, MessageDraft> = EMPTY_MESSENGER.drafts
  private readonly keyListeners = new Map<string, Set<() => void>>()
  private readonly allListeners = new Set<() => void>()

  subscribeAll = (listener: () => void): (() => void) => {
    this.allListeners.add(listener)
    return () => {
      this.allListeners.delete(listener)
    }
  }

  subscribeKey = (conversationKey: string, listener: () => void): (() => void) => {
    let bucket = this.keyListeners.get(conversationKey)
    if (!bucket) {
      bucket = new Set()
      this.keyListeners.set(conversationKey, bucket)
    }
    bucket.add(listener)
    return () => {
      const current = this.keyListeners.get(conversationKey)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.keyListeners.delete(conversationKey)
    }
  }

  getAll = (): Record<string, MessageDraft> => this.snapshot

  getDraft = (conversationKey: string): MessageDraft | undefined => this.snapshot[conversationKey]

  getDraftText = (conversationKey: string): string => this.snapshot[conversationKey]?.text ?? ''

  sync(
    serverDrafts: Record<string, MessageDraft>,
    pendingDrafts: ReadonlyMap<string, LocalDraft>,
  ): boolean {
    let nextDrafts = serverDrafts
    for (const [key, value] of pendingDrafts) {
      const { expectedClientMessageId: _, ...draft } = value
      if (!hasDraftContent(draft)) {
        if (Object.hasOwn(nextDrafts, key)) {
          if (nextDrafts === serverDrafts) nextDrafts = { ...serverDrafts }
          delete nextDrafts[key]
        }
        continue
      }
      const retained = retainEqual(nextDrafts[key], draft)
      if (!Object.hasOwn(nextDrafts, key) || retained !== nextDrafts[key]) {
        if (nextDrafts === serverDrafts) nextDrafts = { ...serverDrafts }
        nextDrafts[key] = retained
      }
    }

    const prev = this.snapshot
    if (prev === nextDrafts) return false

    const changedKeys: string[] = []
    for (const key of Object.keys(prev)) {
      if (!Object.hasOwn(nextDrafts, key) || prev[key] !== nextDrafts[key]) {
        changedKeys.push(key)
      }
    }
    for (const key of Object.keys(nextDrafts)) {
      if (!Object.hasOwn(prev, key)) {
        changedKeys.push(key)
      }
    }

    if (changedKeys.length === 0) return false

    this.snapshot = nextDrafts
    for (const key of changedKeys) {
      const listeners = this.keyListeners.get(key)
      if (listeners) {
        for (const listener of listeners) listener()
      }
    }
    for (const listener of this.allListeners) listener()
    return true
  }
}
