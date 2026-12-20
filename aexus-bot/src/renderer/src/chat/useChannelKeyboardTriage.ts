import { useCallback, useEffect, useRef, type RefObject } from 'react'
import type { ChannelPost, ChannelSaveResult } from '../../../shared/channels'
import type { StoredSession } from '../../../shared/types'
import { api } from '../api'
import { interfaceLanguage, translate as uiText } from '../i18n'
import { openHubEntity } from '../navigation/hubRouter'
import { activeDialog } from '../office/useDialogFocus'
import {
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRuntime,
} from '../runtime/hostContext'
import { isImeComposing } from '../utils/clientPlatform'
import { emitAmbientFeedback } from './ambientFeedback'
import { askBotWithContext, type AskBotWithContextInput } from './askBotWithContext'
import { hasVisibleFloatingMenu, isSurfaceNodeActive } from './useMessageSurfaceVisible'

const CARD_SELECTOR = '.channel-news-card[data-news-id], .channel-post-card[data-news-id]'
const EDITABLE_TARGET_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [contenteditable=""], .xterm, [role="textbox"], [role="combobox"], [role="searchbox"], .channel-feed-search'
const NATIVE_INTERACTIVE_SELECTOR =
  'button, a[href], summary, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="tab"]'
const BLOCKING_OVERLAY_SELECTOR =
  '.channel-post-detail-overlay:not(.is-closing), .hub-peek-backdrop:not([data-phase="exit"]), .spotlight-backdrop:not([data-phase="exit"]), .forward-dialog'

export type ChannelKeyboardTriageOptions = {
  containerRef?: RefObject<HTMLElement | null>
  feedRef?: RefObject<HTMLElement | null>
  sectionRef?: RefObject<HTMLElement | null>
  channelId?: string
  channelName?: string
  posts?: readonly ChannelPost[]
  items?: readonly ChannelPost[]
  sessions?: readonly StoredSession[]
  enabled?: boolean
  active?: boolean
  onOpenPost?: (post: ChannelPost) => void
  onOpen?: (post: ChannelPost) => void
  onChanged?: (id: string, post: ChannelPost | null) => void
  onSave?: (post: ChannelPost) => void | Promise<unknown>
  onSaveToLibrary?: (post: ChannelPost) => void | Promise<unknown>
  onSaveToMission?: (post: ChannelPost) => void | Promise<unknown>
  onAskBot?: (post: ChannelPost) => void | Promise<unknown>
  prepareReply?: AskBotWithContextInput['prepareReply']
}

export type ChannelKeyboardTriageHandle = {
  focusedPostIdRef: RefObject<string | null>
  clearFocus: () => void
  moveFocus: (delta: 1 | -1) => HTMLElement | null
}

export type ChannelTriageRuntimeContext = {
  feedEl: HTMLElement | null
  sectionEl?: HTMLElement | null
  focusedPostIdRef: { current: string | null }
  channelId?: string
  channelName?: string
  posts?: readonly ChannelPost[]
  sessions?: readonly StoredSession[]
  onOpenPost?: (post: ChannelPost) => void
  onChanged?: (id: string, post: ChannelPost | null) => void
  onSave?: (post: ChannelPost) => void | Promise<unknown>
  onSaveToLibrary?: (post: ChannelPost) => void | Promise<unknown>
  onSaveToMission?: (post: ChannelPost) => void | Promise<unknown>
  onAskBot?: (post: ChannelPost) => void | Promise<unknown>
  prepareReply?: AskBotWithContextInput['prepareReply']
}

export function isEditableTriageTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return Boolean(target.closest(EDITABLE_TARGET_SELECTOR))
}

function hasActiveTextSelection(): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false
  const selection = window.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim().length > 0)
}

const queryActiveDialog: (scopeEl?: Element | null) => HTMLElement | undefined = activeDialog

function hasBlockingChannelOverlay(sectionEl?: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false
  const root = resolveScopedRoot(sectionEl)
  const portal = resolveScopedPortalContainer(sectionEl)
  const dialog = queryActiveDialog(sectionEl)
  if (dialog) {
    const inScopedContainers =
      root === document.documentElement ||
      root.contains(dialog) ||
      Boolean(portal && portal !== document.body && portal.contains(dialog))
    if (inScopedContainers) return true
  }
  if (hasVisibleFloatingMenu(sectionEl)) return true
  const containers: ParentNode[] = [root]
  if (portal && !root.contains(portal)) containers.push(portal)
  for (const container of containers) {
    const overlays = container.querySelectorAll<HTMLElement>(BLOCKING_OVERLAY_SELECTOR)
    for (let i = 0; i < overlays.length; i += 1) {
      if (isSurfaceNodeActive(overlays[i])) return true
    }
  }
  return false
}

function isTriageEventInEmbeddedScope(
  event: KeyboardEvent,
  anchorEl: HTMLElement | null | undefined,
  explicitEmbedded?: boolean,
  explicitPortal?: HTMLElement | null,
): boolean {
  if (typeof document === 'undefined') return false
  const scopeRoot = resolveScopedRoot(anchorEl)
  if (!scopeRoot) return false
  if (scopeRoot.dataset.hostVisible === 'false') return false
  const isEmbedded =
    explicitEmbedded === true ||
    scopeRoot.dataset.hostMode === 'embedded' ||
    (scopeRoot !== document.documentElement &&
      document.documentElement.dataset.aexusEmbedded === 'true')
  if (!isEmbedded) return true
  const portal = explicitPortal ?? resolveScopedPortalContainer(anchorEl ?? scopeRoot)
  const isTopDoc = (node: Node | null): boolean =>
    !node || node === document || node === document.body || node === document.documentElement
  const inScope = (node: Node | null): boolean =>
    Boolean(
      node &&
        !isTopDoc(node) &&
        (scopeRoot.contains(node) ||
          (portal && portal !== document.body && portal.contains(node))),
    )
  const targetNode = event.target instanceof Node ? event.target : null
  if (!isTopDoc(targetNode)) return inScope(targetNode)
  return inScope(document.activeElement)
}

function queryVisibleCards(feedEl: HTMLElement): HTMLElement[] {
  const raw = feedEl.querySelectorAll<HTMLElement>(CARD_SELECTOR)
  const cards: HTMLElement[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const card = raw[i]
    if (!card.isConnected || card.closest('[hidden],[inert],[aria-hidden="true"]')) continue
    if (card.getClientRects().length === 0) continue
    cards.push(card)
  }
  return cards
}

export function clearChannelKeyboardFocus(
  feedEl: HTMLElement | null | undefined,
  focusedPostIdRef?: { current: string | null },
): boolean {
  if (focusedPostIdRef) focusedPostIdRef.current = null
  if (!feedEl) return false
  const active = feedEl.querySelectorAll<HTMLElement>('[data-kb-focused="true"]')
  if (active.length === 0) return false
  for (let i = 0; i < active.length; i += 1) {
    delete active[i].dataset.kbFocused
  }
  return true
}

export function moveChannelKeyboardFocus(
  feedEl: HTMLElement | null | undefined,
  delta: 1 | -1,
  focusedPostIdRef: { current: string | null },
): HTMLElement | null {
  if (!feedEl) return null
  const cards = queryVisibleCards(feedEl)
  if (cards.length === 0) return null

  const currentAttrCard = feedEl.querySelector<HTMLElement>('[data-kb-focused="true"]')
  const currentId = currentAttrCard?.dataset.newsId ?? focusedPostIdRef.current
  const currentIndex = currentId ? cards.findIndex((card) => card.dataset.newsId === currentId) : -1

  let nextIndex: number
  if (currentIndex >= 0) {
    nextIndex = Math.max(0, Math.min(cards.length - 1, currentIndex + delta))
  } else if (delta > 0) {
    const feedTop = feedEl.getBoundingClientRect().top
    const firstInViewport = cards.findIndex((card) => card.getBoundingClientRect().bottom > feedTop + 28)
    nextIndex = firstInViewport >= 0 ? firstInViewport : 0
  } else {
    nextIndex = cards.length - 1
  }

  const nextCard = cards[nextIndex]
  if (!nextCard) return null

  const prevFocused = feedEl.querySelectorAll<HTMLElement>('[data-kb-focused="true"]')
  for (let i = 0; i < prevFocused.length; i += 1) {
    if (prevFocused[i] !== nextCard) delete prevFocused[i].dataset.kbFocused
  }

  nextCard.dataset.kbFocused = 'true'
  focusedPostIdRef.current = nextCard.dataset.newsId ?? null
  nextCard.scrollIntoView({ block: 'nearest', behavior: 'instant' })

  if (typeof document !== 'undefined') {
    const active = document.activeElement
    if (!active || active === document.body || !feedEl.contains(active)) {
      feedEl.focus({ preventScroll: true })
    }
  }

  return nextCard
}

function resolveActionTargetCard(
  feedEl: HTMLElement,
  focusedPostIdRef: { current: string | null },
  eventTarget: EventTarget | null,
): HTMLElement | null {
  const explicit = feedEl.querySelector<HTMLElement>('[data-kb-focused="true"]')
  if (explicit && explicit.dataset.newsId) return explicit

  if (focusedPostIdRef.current) {
    const remembered = feedEl.querySelector<HTMLElement>(
      `${CARD_SELECTOR.split(', ')
        .map((sel) => `${sel.replace('[data-news-id]', '')}[data-news-id="${CSS.escape(focusedPostIdRef.current!)}"]`)
        .join(', ')}`,
    )
    if (remembered) {
      remembered.dataset.kbFocused = 'true'
      return remembered
    }
  }

  if (eventTarget instanceof HTMLElement) {
    const fromTarget = eventTarget.closest<HTMLElement>(CARD_SELECTOR)
    if (fromTarget && feedEl.contains(fromTarget)) return fromTarget
  }

  try {
    const hovered = feedEl.querySelector<HTMLElement>(
      '.channel-news-card[data-news-id]:hover, .channel-post-card[data-news-id]:hover',
    )
    if (hovered) return hovered
  } catch {
    /* ignore environments without :hover selector support */
  }

  return null
}

function extractFallbackCardData(card: HTMLElement, channelIdFallback?: string, channelNameFallback?: string) {
  const id = card.dataset.newsId ?? ''
  const title =
    card.querySelector<HTMLElement>('h2, .channel-post-details h3')?.textContent?.trim() ?? ''
  const body =
    card.querySelector<HTMLElement>('.channel-news-body, .channel-post-text')?.textContent?.trim() ?? ''
  const author =
    card.querySelector<HTMLElement>('.channel-author strong, .channel-post-author > span:last-child')?.textContent?.trim() ??
    channelNameFallback ??
    'Channel'
  const saved = Boolean(
    card.querySelector('[data-active="true"][aria-pressed="true"], .channel-post-saved'),
  )
  return {
    id,
    channelId: card.dataset.channelId || channelIdFallback || '',
    title,
    body,
    author,
    saved,
  }
}

async function resolveFullChannelPost(
  postId: string,
  ctx: ChannelTriageRuntimeContext,
  card: HTMLElement,
): Promise<ChannelPost | null> {
  const known = ctx.posts?.find((entry) => entry.id === postId)
  if (known && !known.bodyTruncated) return known
  try {
    const fetched = await api.call<ChannelPost>('channel.post', { id: postId })
    if (fetched) return fetched
  } catch {
    /* fall back to known or DOM snapshot */
  }
  if (known) return known
  const dom = extractFallbackCardData(card, ctx.channelId, ctx.channelName)
  if (!dom.id || !dom.channelId) return null
  const now = Date.now()
  return {
    id: dom.id,
    channelId: dom.channelId,
    sourceId: '',
    sourceName: ctx.channelName || dom.author,
    plugin: (card.dataset.platform as ChannelPost['plugin']) || 'x',
    externalId: dom.id,
    publishedAt: now,
    receivedAt: now,
    updatedAt: now,
    expiresAt: now + 7 * 24 * 60 * 60 * 1000,
    contentHash: '',
    title: dom.title,
    body: dom.body,
    bodyTruncated: false,
    url: '',
    authorName: dom.author,
    saved: dom.saved,
    media: [],
  }
}

function clickEnabledCardControl(card: HTMLElement, selector: string): boolean {
  const btn = card.querySelector<HTMLElement>(selector)
  if (!btn || btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true') return false
  btn.click()
  return true
}

async function runCardAction(
  action: 'open' | 'peek' | 'save' | 'bot',
  card: HTMLElement,
  ctx: ChannelTriageRuntimeContext,
): Promise<void> {
  const postId = card.dataset.newsId
  if (!postId) return

  if (action === 'open') {
    if (clickEnabledCardControl(card, '.channel-post-open')) return
    if (clickEnabledCardControl(card, '.channel-read-more')) return
    const post = await resolveFullChannelPost(postId, ctx, card)
    if (post && ctx.onOpenPost) {
      ctx.onOpenPost(post)
      return
    }
    if (post?.channelId) {
      await openHubEntity(
        {
          kind: 'chat',
          conversation: `channel:${post.channelId}`,
          messageId: post.id,
          title: post.title || post.sourceName || ctx.channelName,
        },
        { mode: 'peek' },
      )
    }
    return
  }

  if (action === 'peek') {
    const post = await resolveFullChannelPost(postId, ctx, card)
    const channelId = post?.channelId || ctx.channelId
    if (channelId) {
      await openHubEntity(
        {
          kind: 'chat',
          conversation: `channel:${channelId}`,
          messageId: postId,
          title: post?.title || post?.sourceName || ctx.channelName,
        },
        { mode: 'peek' },
      )
    } else {
      clickEnabledCardControl(card, '.channel-post-open, .channel-read-more')
    }
    return
  }

  if (action === 'save') {
    if (
      clickEnabledCardControl(
        card,
        '[data-channel-action="save"], [data-triage-action="bookmark"], button[aria-label="Quick save article"], button[aria-label="Save article"], button[aria-label="Remove from saved"]',
      )
    ) {
      return
    }
    const post = await resolveFullChannelPost(postId, ctx, card)
    if (post && ctx.onSave) {
      await ctx.onSave(post)
      return
    }
    const dom = extractFallbackCardData(card, ctx.channelId, ctx.channelName)
    const nextSaved = !(post?.saved ?? dom.saved)
    const saved = await api.call<ChannelSaveResult>('channel.save', { id: postId, saved: nextSaved })
    ctx.onChanged?.(postId, 'expired' in saved ? null : saved)
    emitAmbientFeedback({
      icon: 'bookmark',
      tone: nextSaved ? 'success' : 'info',
      label: uiText(nextSaved ? 'Saved article' : 'Remove from saved'),
    })
    return
  }

  if (action === 'bot') {
    if (
      clickEnabledCardControl(
        card,
        '[data-channel-action="ask-bot"], [data-hub-action="ask-bot"], [data-triage-action="ask-bot"]',
      )
    ) {
      return
    }
    const post = await resolveFullChannelPost(postId, ctx, card)
    if (!post) return
    if (ctx.onAskBot) {
      await ctx.onAskBot(post)
      return
    }
    const text = [post.title, post.body].filter(Boolean).join('\n\n').trim()
    if (!text) return
    await askBotWithContext({
      title: post.title?.trim() || undefined,
      text,
      url: post.url || undefined,
      channelPost: post,
      onChannelPostSaved: (savedPost) => ctx.onChanged?.(savedPost.id, savedPost),
      sessions: ctx.sessions,
      prepareReply: ctx.prepareReply,
      sourceRef: post.channelId
        ? {
            kind: 'chat',
            conversation: `channel:${post.channelId}`,
            messageId: post.id,
            title: post.title || post.sourceName || ctx.channelName,
          }
        : undefined,
    })
  }
}

export function triageChannelKeydown(event: KeyboardEvent, ctx: ChannelTriageRuntimeContext): boolean {
  const feedEl = ctx.feedEl
  const anchorEl = ctx.sectionEl ?? feedEl
  if (!feedEl || !isSurfaceNodeActive(anchorEl)) return false
  if (!isTriageEventInEmbeddedScope(event, anchorEl)) return false
  if (event.defaultPrevented || isImeComposing(event)) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  if (isEditableTriageTarget(event.target)) return false
  if (hasBlockingChannelOverlay(anchorEl)) return false

  if (event.key === 'Escape') {
    if (clearChannelKeyboardFocus(feedEl, ctx.focusedPostIdRef)) {
      event.preventDefault()
      return true
    }
    return false
  }

  if (hasActiveTextSelection()) return false

  const lower = event.key.length === 1 ? event.key.toLowerCase() : event.key

  if (lower === 'j' || lower === 'k') {
    const moved = moveChannelKeyboardFocus(feedEl, lower === 'j' ? 1 : -1, ctx.focusedPostIdRef)
    if (moved) {
      event.preventDefault()
      return true
    }
    return false
  }

  // Respect native button/link activation when user explicitly Tabbed onto an inner control.
  if (
    (event.key === 'Enter' || event.key === ' ') &&
    event.target instanceof HTMLElement &&
    event.target !== feedEl &&
    event.target.closest(NATIVE_INTERACTIVE_SELECTOR)
  ) {
    return false
  }

  if (event.key === ' ') {
    // Only intercept Space when a card was explicitly J/K focused so normal Space page-scroll stays intact.
    const explicitFocused = feedEl.querySelector<HTMLElement>('[data-kb-focused="true"]')
    if (!explicitFocused) return false
    event.preventDefault()
    void runCardAction('peek', explicitFocused, ctx).catch((err) => {
      const isZh = interfaceLanguage() === 'zh-CN'
      emitAmbientFeedback({
        source: 'error',
        tone: 'error',
        icon: 'warning',
        label: err instanceof Error ? err.message : isZh ? '速览失败' : 'Could not preview post',
      })
    })
    return true
  }

  const actionMap: Record<string, 'open' | 'save' | 'bot'> = {
    Enter: 'open',
    o: 'open',
    s: 'save',
    b: 'bot',
  }
  const mapped = actionMap[event.key === 'Enter' ? 'Enter' : lower]
  if (!mapped) return false

  const targetCard = resolveActionTargetCard(feedEl, ctx.focusedPostIdRef, event.target)
  if (!targetCard) return false

  event.preventDefault()
  targetCard.dataset.kbFocused = 'true'
  ctx.focusedPostIdRef.current = targetCard.dataset.newsId ?? null
  void runCardAction(mapped, targetCard, ctx).catch((err) => {
    const isZh = interfaceLanguage() === 'zh-CN'
    emitAmbientFeedback({
      source: 'error',
      tone: 'error',
      icon: 'warning',
      label: err instanceof Error ? err.message : isZh ? '操作未能完成' : 'Action could not complete',
    })
  })
  return true
}

function normalizeHookArgs(
  targetOrOptions: RefObject<HTMLElement | null> | ChannelKeyboardTriageOptions,
  maybeOptions?: Omit<ChannelKeyboardTriageOptions, 'containerRef'>,
): ChannelKeyboardTriageOptions {
  if (targetOrOptions && typeof targetOrOptions === 'object' && 'current' in targetOrOptions) {
    return {
      ...maybeOptions,
      containerRef: targetOrOptions,
    }
  }
  return targetOrOptions
}

let globalFallbackCleanup: (() => void) | null = null
const globalFocusedByChannel = new Map<string, { current: string | null }>()

/**
 * Installs a zero-overhead delegated fallback listener on `window` so active `.channel-conversation`
 * surfaces automatically gain `J/K/Enter/Space/O/S/L/M/B/Esc` triage even when no explicit hook is mounted.
 * Yields automatically whenever an explicit `useChannelKeyboardTriage` hook marks `[data-channel-triage-hook="true"]`.
 */
export function ensureGlobalChannelKeyboardTriage(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {}
  if (globalFallbackCleanup) return globalFallbackCleanup

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
    if (isImeComposing(event) || isEditableTriageTarget(event.target)) return

    const sections = document.querySelectorAll<HTMLElement>('.channel-conversation')
    let activeSection: HTMLElement | null = null
    for (let i = 0; i < sections.length; i += 1) {
      const candidate = sections[i]
      const scopeRoot = resolveScopedRoot(candidate)
      if (scopeRoot?.dataset.hostVisible === 'false') continue
      if (!isSurfaceNodeActive(candidate)) continue
      if (!isTriageEventInEmbeddedScope(event, candidate)) continue
      activeSection = candidate
      break
    }
    if (!activeSection || activeSection.dataset.channelTriageHook === 'true') return

    const feedEl = activeSection.querySelector<HTMLElement>('.channel-feed')
    if (!feedEl) return

    const channelId =
      activeSection.dataset.channelId ||
      activeSection
        .querySelector<HTMLElement>('[data-channel-event-triggers]')
        ?.getAttribute('data-channel-event-triggers') ||
      undefined
    const channelName =
      activeSection.querySelector<HTMLElement>('.channel-person strong')?.textContent?.trim() || undefined
    const stateKey = channelId || activeSection.getAttribute('aria-label') || 'default'
    let ref = globalFocusedByChannel.get(stateKey)
    if (!ref) {
      ref = { current: null }
      globalFocusedByChannel.set(stateKey, ref)
    }

    triageChannelKeydown(event, {
      feedEl,
      sectionEl: activeSection,
      focusedPostIdRef: ref,
      channelId,
      channelName,
    })
  }

  window.addEventListener('keydown', onKeyDown)
  globalFallbackCleanup = () => {
    window.removeEventListener('keydown', onKeyDown)
    globalFallbackCleanup = null
  }
  return globalFallbackCleanup
}

if (typeof window !== 'undefined') {
  ensureGlobalChannelKeyboardTriage()
}

export function useChannelKeyboardTriage(
  targetOrOptions: RefObject<HTMLElement | null> | ChannelKeyboardTriageOptions,
  maybeOptions?: Omit<ChannelKeyboardTriageOptions, 'containerRef'>,
): ChannelKeyboardTriageHandle {
  const host = useHostRuntime()
  const hostRef = useRef(host)
  hostRef.current = host
  const options = normalizeHookArgs(targetOrOptions, maybeOptions)
  const focusedPostIdRef = useRef<string | null>(null)
  const latestOptionsRef = useRef(options)
  latestOptionsRef.current = options

  const resolveFeed = useCallback((): HTMLElement | null => {
    const opts = latestOptionsRef.current
    const direct = opts.feedRef?.current ?? opts.containerRef?.current
    if (direct) {
      return direct.classList.contains('channel-feed')
        ? direct
        : direct.querySelector<HTMLElement>('.channel-feed') ?? direct
    }
    return opts.sectionRef?.current?.querySelector<HTMLElement>('.channel-feed') ?? null
  }, [])

  const clearFocus = useCallback(() => {
    clearChannelKeyboardFocus(resolveFeed(), focusedPostIdRef)
  }, [resolveFeed])

  const moveFocus = useCallback(
    (delta: 1 | -1) => moveChannelKeyboardFocus(resolveFeed(), delta, focusedPostIdRef),
    [resolveFeed],
  )

  const enabled = (options.enabled ?? true) && (options.active ?? true) && host.visible !== false

  useEffect(() => {
    focusedPostIdRef.current = null
    const feedEl = resolveFeed()
    if (feedEl) clearChannelKeyboardFocus(feedEl, focusedPostIdRef)
  }, [options.channelId, resolveFeed])

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return
    const feedEl = resolveFeed()
    const hostSection =
      latestOptionsRef.current.sectionRef?.current ??
      feedEl?.closest<HTMLElement>('.channel-conversation') ??
      feedEl
    if (hostSection) {
      hostSection.dataset.channelTriageHook = 'true'
      hostSection.dataset.externalTriageBound = 'true'
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const currentHost = hostRef.current
      if (currentHost.visible === false) return
      const opts = latestOptionsRef.current
      if ((opts.enabled ?? true) === false || (opts.active ?? true) === false) return
      const currentFeed = resolveFeed()
      if (!currentFeed) return
      const currentSection =
        opts.sectionRef?.current ?? currentFeed.closest<HTMLElement>('.channel-conversation') ?? currentFeed
      if (
        !isTriageEventInEmbeddedScope(
          event,
          currentHost.rootElement ?? currentSection,
          currentHost.mode === 'embedded',
          currentHost.portalContainer,
        )
      ) {
        return
      }

      triageChannelKeydown(event, {
        feedEl: currentFeed,
        sectionEl: currentSection,
        focusedPostIdRef,
        channelId: opts.channelId,
        channelName: opts.channelName,
        posts: opts.posts ?? opts.items,
        sessions: opts.sessions,
        onOpenPost: opts.onOpenPost ?? opts.onOpen,
        onChanged: opts.onChanged,
        onSave: opts.onSave,
        onSaveToLibrary: opts.onSaveToLibrary,
        onSaveToMission: opts.onSaveToMission,
        onAskBot: opts.onAskBot,
        prepareReply: opts.prepareReply,
      })
    }

    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (hostSection?.isConnected) {
        delete hostSection.dataset.channelTriageHook
        delete hostSection.dataset.externalTriageBound
      }
    }
  }, [enabled, resolveFeed])

  return { focusedPostIdRef, clearFocus, moveFocus }
}
