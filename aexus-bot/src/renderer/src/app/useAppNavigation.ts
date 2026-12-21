import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { VIEW_MUTATIONS } from '../../../shared/app-views'
import { presentationForView, type Preferences } from '../../../shared/preferences'
import { employeeReady } from '../../../shared/types'
import type { ViewState } from '../../../shared/view'
import { api } from '../api'
import { translate as uiText } from '../i18n'
import { useHostRuntime } from '../runtime/hostContext'
import { retainEqual } from '../snapshot'
import { flushPlugins } from '../plugins'
import { appStore } from '../state/appStore'

export type AppAction = (cmd: string, args?: Record<string, unknown>, propagateError?: boolean) => Promise<any>
export type AppRefreshFn = (configuration?: boolean, detail?: boolean, status?: boolean) => Promise<void>

export type ViewController = {
  view: ViewState
  showView: (state: ViewState, force?: boolean) => void
  serverViewRevisionRef: MutableRefObject<number>
  lastConfirmedViewRef: MutableRefObject<ViewState>
  navIntentTokenRef: MutableRefObject<number>
  pendingNavCallsRef: MutableRefObject<number>
}

export function sameViewExceptRevision(a: ViewState, b: ViewState): boolean {
  if (a === b) return true
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    if (key === 'revision') continue
    const va = (a as Record<string, unknown>)[key]
    const vb = (b as Record<string, unknown>)[key]
    if (va === vb) continue
    if (key === 'returnTo' && retainEqual(va, vb) === va) continue
    return false
  }
  return true
}

export function useViewController(): ViewController {
  const [view, setView] = useState<ViewState>({ kind: 'messages', revision: 0 })
  const serverViewRevisionRef = useRef(-1)
  const lastConfirmedViewRef = useRef<ViewState>({ kind: 'messages', revision: 0 })
  const navIntentTokenRef = useRef(0)
  const pendingNavCallsRef = useRef(0)

  const showView = useCallback((state: ViewState, force = false) => {
    setView((previous) => {
      if (!force && state.revision < previous.revision) return previous
      const allowRevisionUpdate =
        (state.kind === 'settings' || state.kind === 'library') &&
        (force || (state.revision ?? 0) > (previous.revision ?? 0))
      if (!allowRevisionUpdate && sameViewExceptRevision(previous, state)) {
        return previous
      }
      return state
    })
  }, [])

  return {
    view,
    showView,
    serverViewRevisionRef,
    lastConfirmedViewRef,
    navIntentTokenRef,
    pendingNavCallsRef,
  }
}

export function useAppNavigation(
  controller: ViewController,
  refresh: AppRefreshFn,
  setError: (msg: string) => void,
) {
  const { view, showView, serverViewRevisionRef, lastConfirmedViewRef, navIntentTokenRef, pendingNavCallsRef } =
    controller

  const host = useHostRuntime()
  const presentation = presentationForView(view)
  useLayoutEffect(() => {
    if (host.rootElement && host.rootElement.dataset.presentation !== presentation) {
      host.rootElement.dataset.presentation = presentation
    }
    if (host.mode === 'standalone' && typeof document !== 'undefined') {
      const root = document.documentElement
      if (root.dataset.presentation !== presentation) root.dataset.presentation = presentation
    }
  }, [host.mode, host.rootElement, presentation])

  const embeddedAgentConversation = view.kind === 'conversation' && view.returnTo?.kind === 'messages'
  const standaloneConversation =
    view.kind === 'conversation' && (view.returnTo?.kind === 'news' || view.returnTo?.kind === 'library')
  const standaloneAgentConversation = view.kind === 'conversation' && !embeddedAgentConversation
  const chatsActive = view.kind === 'chats'
  const newsActive = presentation === 'news' && !standaloneConversation
  const inMessageView = (presentation === 'messages' || view.kind === 'library') && !standaloneConversation

  const viewRef = useRef(view)
  viewRef.current = view

  const lastLibraryNavRef = useRef<Pick<ViewState, 'librarySection' | 'libraryHostId'>>({})
  if (view.kind === 'library') {
    lastLibraryNavRef.current = {
      librarySection: view.librarySection,
      libraryHostId: view.libraryHostId,
    }
  } else if (view.kind === 'conversation' && view.returnTo?.kind === 'library') {
    lastLibraryNavRef.current = {
      librarySection: view.returnTo.librarySection,
    }
  }

  const lastMessageNavRef = useRef<Pick<ViewState, 'employee' | 'chatId'>>({})
  if (view.kind === 'messages') {
    lastMessageNavRef.current = {
      employee: view.employee,
      chatId: view.chatId,
    }
  } else if (view.kind === 'conversation' && view.returnTo?.kind === 'messages') {
    lastMessageNavRef.current = {
      employee: view.returnTo.employee ?? view.employee,
      chatId: view.returnTo.chatId,
    }
  }

  const lastNewsNavRef = useRef<Pick<ViewState, 'channelId' | 'sourceId' | 'chatId'>>({})
  if (view.kind === 'news') {
    lastNewsNavRef.current = {
      channelId: view.channelId,
      sourceId: view.sourceId,
      chatId: view.chatId,
    }
  } else if (view.kind === 'conversation' && view.returnTo?.kind === 'news') {
    lastNewsNavRef.current = {
      channelId: view.returnTo.channelId,
      sourceId: view.returnTo.sourceId,
      chatId: view.returnTo.chatId,
    }
  }

  const act = useCallback<AppAction>(
    async (cmd, args, propagateError = false) => {
      const prevView = viewRef.current
      const isViewMutation = VIEW_MUTATIONS.has(cmd)
      let myToken = 0
      let appliedOptimistic = false

      if (
        cmd === 'settings.set' &&
        args &&
        (typeof args.shellTheme === 'string' ||
          typeof args.theme === 'string' ||
          typeof args.themeColor === 'string' ||
          typeof args.inAppLinkColor === 'string' ||
          typeof args.externalLinkColor === 'string' ||
          typeof args.language === 'string' ||
          typeof args.pageZoom === 'number' ||
          (args.viewAppearance && typeof args.viewAppearance === 'object'))
      ) {
        appStore.applyOptimisticPreferences(args)
      }

      if (isViewMutation) {
        myToken = ++navIntentTokenRef.current
        // Optimistic navigation unmounts the composer before the host can check pending uploads.
        if (prevView.kind === 'messages') {
          try {
            await flushPlugins({ nextKind: typeof args?.kind === 'string' ? args.kind : undefined })
          } catch (error) {
            if (propagateError) throw error
            if (myToken === navIntentTokenRef.current) setError((error as Error).message)
            return
          }
          if (myToken !== navIntentTokenRef.current) return
        }
        pendingNavCallsRef.current++
      }

      if (prevView.kind !== 'employee' && prevView.kind !== 'clone' && prevView.kind !== 'plugin') {
        if (cmd === 'view.select' && typeof args?.id === 'string' && !args.toggleNavigation) {
          const modeId = args.id
          const requestedSection =
            args.librarySection === 'overview' ||
            args.librarySection === 'files' ||
            args.librarySection === 'search' ||
            args.librarySection === 'hosts'
              ? args.librarySection
              : undefined
          if (
            modeId === 'library' &&
            (prevView.kind !== 'settings' ||
              prevView.settings !== 'library' ||
              (requestedSection && prevView.librarySection !== requestedSection))
          ) {
            appliedOptimistic = true
            const returnTo =
              prevView.kind === 'messages'
                ? {
                    kind: 'messages' as const,
                    employee: prevView.employee,
                    ...(prevView.chatId ? { chatId: prevView.chatId } : {}),
                  }
                : prevView.kind === 'settings'
                  ? prevView.returnTo
                  : { kind: 'messages' as const }
            showView({
              ...prevView,
              kind: 'settings',
              settings: 'library',
              librarySection:
                requestedSection ?? lastLibraryNavRef.current.librarySection ?? prevView.librarySection ?? 'files',
              libraryHostId: lastLibraryNavRef.current.libraryHostId,
              returnTo,
            })
          } else if (modeId === 'news' && prevView.kind !== 'news') {
            appliedOptimistic = true
            showView({
              ...prevView,
              kind: 'news',
              channelId: lastNewsNavRef.current.channelId,
              sourceId: lastNewsNavRef.current.sourceId,
              chatId: lastNewsNavRef.current.chatId,
              employee: undefined,
            })
          } else if (modeId === 'messages' && prevView.kind !== 'messages') {
            appliedOptimistic = true
            showView({
              ...prevView,
              kind: 'messages',
              employee: lastMessageNavRef.current.employee,
              chatId: lastMessageNavRef.current.chatId,
              channelId: undefined,
              sourceId: undefined,
            })
          }
        } else if (
          cmd === 'view.open' &&
          (args?.kind === 'library' || (args?.kind === 'settings' && args?.settings === 'library'))
        ) {
          const section =
            (args.librarySection as ViewState['librarySection']) ??
            (typeof args.libraryHostId === 'string' ? 'hosts' : prevView.librarySection ?? 'files')
          const explicitReturnTo =
            args.returnTo && typeof args.returnTo === 'object'
              ? (args.returnTo as ViewState['returnTo'])
              : undefined
          const returnTo =
            explicitReturnTo ??
            (prevView.kind === 'messages'
              ? {
                   kind: 'messages' as const,
                   employee: prevView.employee,
                   ...(prevView.chatId ? { chatId: prevView.chatId } : {}),
                 }
              : prevView.kind === 'settings' || prevView.kind === 'library'
                ? prevView.returnTo
                : { kind: 'messages' as const })
          const nextView: ViewState = {
            ...prevView,
            kind: 'settings',
            settings: 'library',
            librarySection: section,
            libraryHostId: typeof args.libraryHostId === 'string' ? args.libraryHostId : undefined,
            libraryQuery: typeof args.libraryQuery === 'string' ? args.libraryQuery : undefined,
            libraryDocument:
              args.libraryDocument && typeof args.libraryDocument === 'object'
                ? (args.libraryDocument as ViewState['libraryDocument'])
                : undefined,
            details: false,
            tools: undefined,
            returnTo,
          }
          if (!sameViewExceptRevision(prevView, nextView)) {
            appliedOptimistic = true
            showView(nextView)
          }
        } else if (cmd === 'view.open' && args?.kind === 'news') {
          const nextChannelId = typeof args.channelId === 'string' ? args.channelId : undefined
          const nextSourceId = typeof args.sourceId === 'string' ? args.sourceId : undefined
          const nextChatId = typeof args.chatId === 'string' ? args.chatId : undefined
          if (
            prevView.kind !== 'news' ||
            prevView.channelId !== nextChannelId ||
            prevView.sourceId !== nextSourceId ||
            prevView.chatId !== nextChatId
          ) {
            appliedOptimistic = true
            showView({
              ...prevView,
              kind: 'news',
              channelId: nextChannelId,
              sourceId: nextSourceId,
              chatId: nextChatId,
              employee: undefined,
              details: false,
              tools: undefined,
              settings: undefined,
              returnTo: undefined,
            })
          }
        } else if (cmd === 'view.open' && args?.kind === 'messages') {
          const nextEmployee = typeof args.employee === 'string' ? args.employee : undefined
          const nextChatId = typeof args.chatId === 'string' ? args.chatId : undefined
          if (
            prevView.kind !== 'messages' ||
            prevView.employee !== nextEmployee ||
            prevView.chatId !== nextChatId
          ) {
            appliedOptimistic = true
            showView({
              ...prevView,
              kind: 'messages',
              employee: nextEmployee,
              chatId: nextChatId,
              channelId: undefined,
              sourceId: undefined,
              details: false,
              tools: undefined,
              settings: undefined,
              returnTo: undefined,
            })
          }
        } else if (cmd === 'view.open' && args?.kind === 'conversation' && typeof args.employee === 'string') {
          const card = appStore.getEmployeeById(args.employee)
          if (card && employeeReady(card)) {
            appliedOptimistic = true
            const returnTo =
              prevView.kind === 'library'
                ? { kind: 'library' as const, librarySection: prevView.librarySection }
                : prevView.kind === 'news'
                  ? {
                      kind: 'news' as const,
                      ...(prevView.channelId
                        ? { channelId: prevView.channelId, ...(prevView.sourceId ? { sourceId: prevView.sourceId } : {}) }
                        : {}),
                    }
                  : prevView.kind === 'messages'
                    ? {
                        kind: 'messages' as const,
                        employee: prevView.employee,
                        ...(prevView.chatId ? { chatId: prevView.chatId } : {}),
                      }
                    : prevView.returnTo
            showView({
              ...prevView,
              kind: 'conversation',
              employee: card.id,
              details: !!args.details,
              chatId: undefined,
              channelId: undefined,
              sourceId: undefined,
              tools: undefined,
              settings: undefined,
              returnTo,
            })
          }
        } else if (cmd === 'view.open' && args?.kind === 'settings' && prevView.kind !== 'settings') {
          appliedOptimistic = true
          const returnTo =
            prevView.kind === 'library'
              ? { kind: 'library' as const, librarySection: prevView.librarySection }
              : prevView.kind === 'news'
                ? {
                    kind: 'news' as const,
                    ...(prevView.channelId
                      ? { channelId: prevView.channelId, ...(prevView.sourceId ? { sourceId: prevView.sourceId } : {}) }
                      : {}),
                  }
                : prevView.kind === 'messages'
                  ? {
                      kind: 'messages' as const,
                      employee: prevView.employee,
                      ...(prevView.chatId ? { chatId: prevView.chatId } : {}),
                    }
                  : prevView.returnTo
          showView({
            ...prevView,
            kind: 'settings',
            settings: typeof args.settings === 'string' ? (args.settings as any) : undefined,
            returnTo,
          })
        } else if (cmd === 'view.close') {
          appliedOptimistic = true
          const rt = prevView.returnTo
          if (rt?.kind === 'library') {
            showView({
              revision: prevView.revision,
              kind: 'messages',
              ...(prevView.shared ? { shared: prevView.shared } : {}),
            })
          } else if (rt?.kind === 'news') {
            showView({
              revision: prevView.revision,
              kind: 'news',
              ...(rt.channelId ? { channelId: rt.channelId, ...(rt.sourceId ? { sourceId: rt.sourceId } : {}) } : {}),
              ...(prevView.shared ? { shared: prevView.shared } : {}),
            })
          } else if (rt?.kind === 'messages') {
            showView({
              revision: prevView.revision,
              kind: 'messages',
              employee: rt.employee,
              ...(rt.chatId ? { chatId: rt.chatId } : {}),
              ...(prevView.shared ? { shared: prevView.shared } : {}),
            })
          } else {
            showView({
              revision: prevView.revision,
              kind: 'messages',
              ...(prevView.pluginId ? { pluginId: prevView.pluginId } : {}),
              ...(prevView.shared ? { shared: prevView.shared } : {}),
            })
          }
        }
      }

      try {
        setError('')
        const result = await api.call(cmd, args)
        if (isViewMutation) {
          if (result && typeof result === 'object' && 'kind' in result && 'revision' in result) {
            const viewResult = result as ViewState
            if (viewResult.revision >= serverViewRevisionRef.current) {
              serverViewRevisionRef.current = viewResult.revision
              lastConfirmedViewRef.current = viewResult
            }
            if (myToken === navIntentTokenRef.current) showView(viewResult, true)
          }
          return result
        }
        if (cmd === 'settings.set' && result && typeof result === 'object') {
          appStore.patchPreferences(result as Partial<Preferences>)
          return result
        }
        await refresh(true, /^(session|config|approval|commands)\./.test(cmd)).catch((err) =>
          setError(
            uiText('Change applied, but the display could not refresh: {0}', [
              (err as Error).message ?? String(err),
            ]),
          ),
        )
        return result
      } catch (e) {
        const isLatestNav = !isViewMutation || myToken === navIntentTokenRef.current
        if (appliedOptimistic && isLatestNav) {
          showView(isViewMutation ? lastConfirmedViewRef.current : prevView, true)
        }
        if (propagateError) throw e
        if (isLatestNav) setError((e as Error).message ?? String(e))
        return undefined
      } finally {
        if (isViewMutation) pendingNavCallsRef.current--
      }
    },
    [refresh, showView, serverViewRevisionRef, lastConfirmedViewRef, navIntentTokenRef, pendingNavCallsRef, setError],
  )

  const retainedMessageNav = useMemo<Pick<ViewState, 'employee' | 'chatId'>>(() => {
    if (view.kind === 'messages') {
      return {
        employee: view.employee,
        chatId: view.chatId,
      }
    }
    if (embeddedAgentConversation) {
      return { employee: view.employee }
    }
    if (standaloneAgentConversation) {
      return lastMessageNavRef.current.employee === view.employee ? {} : lastMessageNavRef.current
    }
    if (view.kind === 'initialization' && lastMessageNavRef.current.employee === view.employee) {
      return {}
    }
    return lastMessageNavRef.current
  }, [view.kind, view.employee, view.chatId, embeddedAgentConversation, standaloneAgentConversation])

  const retainedNewsNav = useMemo<Pick<ViewState, 'channelId' | 'sourceId' | 'chatId'>>(() => {
    if (view.kind === 'news') {
      return {
        channelId: view.channelId,
        sourceId: view.sourceId,
        chatId: view.chatId,
      }
    }
    return lastNewsNavRef.current
  }, [view.kind, view.channelId, view.sourceId, view.chatId])

  useEffect(() => {
    if (view.kind === 'chats' || view.kind === 'news') {
      void act('view.open', {
        kind: 'messages',
        ...(view.kind === 'news' && view.chatId ? { chatId: view.chatId } : {}),
      })
    } else if (view.kind === 'library') {
      void act('view.open', {
        kind: 'settings',
        settings: 'library',
        ...(view.librarySection ? { librarySection: view.librarySection } : {}),
        ...(view.libraryHostId ? { libraryHostId: view.libraryHostId } : {}),
        ...(view.libraryQuery ? { libraryQuery: view.libraryQuery } : {}),
        ...(view.libraryDocument ? { libraryDocument: view.libraryDocument } : {}),
        ...(view.returnTo ? { returnTo: view.returnTo } : {}),
      })
    }
  }, [
    view.kind,
    view.chatId,
    view.librarySection,
    view.libraryHostId,
    view.libraryQuery,
    view.libraryDocument,
    view.returnTo,
    act,
  ])

  return {
    act,
    presentation,
    retainedMessageNav,
    retainedNewsNav,
    embeddedAgentConversation,
    standaloneConversation,
    standaloneAgentConversation,
    chatsActive,
    newsActive,
    inMessageView,
  }
}
