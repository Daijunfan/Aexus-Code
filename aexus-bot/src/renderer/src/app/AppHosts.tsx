import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type RefObject,
} from 'react'
import { isBotChannel, type ChatGroupView } from '../../../shared/chat-groups'
import type { Store } from '../../../shared/types'
import { useAudioPlayback } from '../chat/AudioPlayback'
import type { GroupDraft } from '../components/GroupConversation'
import { HomeView } from '../components/HomeView'
import { PrivateConversation } from '../components/PrivateConversation'
import { useMessengerSelection, useMessengerUI } from '../components/useMessenger'
import { useHubQuickPeek } from '../navigation/hubActivityStore'
import { useSessionByCardId } from '../state/sessionStore'

let cachedBotChannelConversation: ComponentType<any> | null = null
let cachedGroupConversation: ComponentType<any> | null = null
let cachedDotGrokConversation: ComponentType<any> | null = null

let botChannelPromise: Promise<{ default: ComponentType<any> }> | null = null
let groupPromise: Promise<{ default: ComponentType<any> }> | null = null
let dotGrokPromise: Promise<{ default: ComponentType<any> }> | null = null

const loadBotChannelConversation = () =>
  (botChannelPromise ??= import('../components/BotChannelConversation').then((m) => {
    cachedBotChannelConversation = m.BotChannelConversation
    return { default: m.BotChannelConversation }
  }))
const loadGroupConversation = () =>
  (groupPromise ??= import('../components/GroupConversation').then((m) => {
    cachedGroupConversation = m.GroupConversation
    return { default: m.GroupConversation }
  }))
const loadDotGrokConversation = () =>
  (dotGrokPromise ??= import('../components/bots/DotGrokConversation').then((m) => {
    cachedDotGrokConversation = m.DotGrokConversation
    return { default: m.DotGrokConversation }
  }))

export const LazyBotChannelConversation = lazy(loadBotChannelConversation)
export const LazyGroupConversation = lazy(loadGroupConversation)
export const LazyDotGrokConversation = lazy(loadDotGrokConversation)
export const LazyForwardMessageDialog = lazy(() =>
  import('../components/ForwardMessageDialog').then((m) => ({ default: m.ForwardMessageDialog })),
)
export const LazyHubQuickPeekDrawer = lazy(() => import('../components/HubQuickPeekDrawer'))
export const LazyMessageLibrary = lazy(() =>
  import('../components/MessageLibrary').then((module) => ({ default: module.MessageLibrary })),
)

export function useResolvedConversationComponents({
  activeGroup,
}: {
  activeGroup: ChatGroupView | undefined
}) {
  const botChannelCompRef = useRef<ComponentType<any> | null>(null)
  const groupCompRef = useRef<ComponentType<any> | null>(null)
  const dotGrokCompRef = useRef<ComponentType<any> | null>(null)

  if (isBotChannel(activeGroup) && !botChannelCompRef.current) {
    botChannelCompRef.current = cachedBotChannelConversation ?? LazyBotChannelConversation
  }
  if (activeGroup && !activeGroup.bot && !isBotChannel(activeGroup) && !groupCompRef.current) {
    groupCompRef.current = cachedGroupConversation ?? LazyGroupConversation
  }
  if (activeGroup?.bot && !dotGrokCompRef.current) {
    dotGrokCompRef.current = cachedDotGrokConversation ?? LazyDotGrokConversation
  }

  return {
    BotChannelComp: botChannelCompRef.current ?? LazyBotChannelConversation,
    GroupComp: groupCompRef.current ?? LazyGroupConversation,
    DotGrokComp: dotGrokCompRef.current ?? LazyDotGrokConversation,
  }
}

export function ForwardDialogHost({ groups }: { groups: ChatGroupView[] }) {
  const ui = useMessengerUI()
  if (!ui?.forward && !ui?.replyTarget) return null
  return (
    <Suspense fallback={null}>
      <LazyForwardMessageDialog key={ui.replyTarget ? 'reply' : 'forward'} groups={groups} />
    </Suspense>
  )
}

export function MessageLibraryHost() {
  const library = useMessengerUI()?.library
  if (!library) return null
  const libraryKey = `${library.conversation ?? ''}\u0000${library.filter ?? ''}\u0000${library.query ?? ''}\u0000${library.topicId ?? ''}`
  return (
    <Suspense fallback={null}>
      <LazyMessageLibrary key={libraryKey} />
    </Suspense>
  )
}

export function DeferredHubQuickPeekHost() {
  const activePeek = useHubQuickPeek()
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    if (activePeek) setMounted(true)
  }, [activePeek])
  if (!mounted && !activePeek) return null
  return (
    <Suspense fallback={null}>
      <LazyHubQuickPeekDrawer />
    </Suspense>
  )
}

export function AudioDockShellObserver({ appRef }: { appRef: RefObject<HTMLDivElement | null> }) {
  const active = Boolean(useAudioPlayback()?.selected)
  useLayoutEffect(() => {
    const el = appRef.current
    if (!el) return
    if (active) el.dataset.audioDock = 'true'
    else delete el.dataset.audioDock
  }, [appRef, active])
  return null
}

export function MessengerShellState({ appRef }: { appRef: RefObject<HTMLDivElement | null> }) {
  const library = Boolean(useMessengerUI()?.library)
  const selecting = Boolean(useMessengerSelection()?.selection)
  useLayoutEffect(() => {
    const el = appRef.current
    if (!el) return
    if (library) el.dataset.messageLibrary = 'true'
    else delete el.dataset.messageLibrary
  }, [appRef, library])
  useLayoutEffect(() => {
    const el = appRef.current
    if (!el) return
    if (selecting) el.dataset.messageSelecting = 'true'
    else delete el.dataset.messageSelecting
  }, [appRef, selecting])
  return null
}

export const ViewedPrivateConversation = memo(function ViewedPrivateConversation(
  props: Omit<ComponentProps<typeof PrivateConversation>, 'liveSession'>,
) {
  const liveSession = useSessionByCardId(props.employee.id)
  return <PrivateConversation {...props} liveSession={liveSession} />
})

/**
 * Decoupled Wave 3a/3b view hosts: zero root store snapshot subscriptions.
 * Each downstream view consumes granular `appStore` / `sessionStore` selectors directly,
 * while retaining optional `store?: Store` prop compatibility.
 */
export const HomeViewHost = memo(function HomeViewHost(props: ComponentProps<typeof HomeView>) {
  return <HomeView {...props} />
})

export const BotChannelConversationHost = memo(function BotChannelConversationHost({
  Comp,
  ...props
}: {
  Comp: ComponentType<any>
  group: ChatGroupView
  store?: Store
  onBack: () => void
  onPrivate: (id: string) => void
}) {
  return <Comp {...props} />
})

export const DotGrokConversationHost = memo(function DotGrokConversationHost({
  Comp,
  ...props
}: {
  Comp: ComponentType<any>
  active: boolean
  nativeWebViewAvailable: boolean
  group: ChatGroupView
  drafts: Record<string, GroupDraft>
  store?: Store
  onBack: () => void
  onPrivate: (id: string) => void
}) {
  return <Comp {...props} />
})

export function StageUnavailableNotice({
  title,
  error,
  actionLabel,
  onAction,
}: {
  title: string
  error?: string
  actionLabel: string
  onAction: () => void
}) {
  return (
    <div className="message-welcome">
      <h2>{title}</h2>
      <p>{error}</p>
      <button onClick={onAction}>{actionLabel}</button>
    </div>
  )
}
