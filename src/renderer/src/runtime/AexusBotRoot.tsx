import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ViewState } from '../../../shared/view'
import App from '../App'
import { api, configureApiTransport, type AgentsApi } from '../api'
import {
  attachSurfaceMotionTransport,
  setSurfaceMotionScopeElement,
} from '../chat/surfaceMotion'
import { CollaborationProvider } from '../components/ChatQuestions'
import { ErrorBoundary } from '../components/ErrorBoundary'
import { installGlobalHubEntityEventListener } from '../navigation/hubRouter'
import { flushPlugins } from '../plugins'
import { attachSnapshotTransport } from '../readSnapshot'
import { installTransientScrollbars } from '../scrollbars'
import { attachSessionDeltaTransport } from '../state/sessionStore'
import { WebGate } from '../web/Gate'
import {
  createDirtyCheckRegistry,
  HostRuntimeProvider,
  registerMountedRootElement,
  resolveHostRuntime,
  type AexusBotHandle,
  type AexusBotHostConfig,
  type DirtyCheckRegistry,
} from './hostContext'

export type { AexusBotHandle, AexusBotHostConfig }

let embeddedMountCount = 0

function acquireEmbeddedDocumentMarker(): () => void {
  embeddedMountCount += 1
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.aexusEmbedded = 'true'
  }
  let released = false
  return () => {
    if (released) return
    released = true
    embeddedMountCount = Math.max(0, embeddedMountCount - 1)
    if (embeddedMountCount === 0 && typeof document !== 'undefined') {
      delete document.documentElement.dataset.aexusEmbedded
    }
  }
}

type EventHandler = (event: { channel: string; payload: any }) => void

type ScopedTransportController = {
  raw: AgentsApi
  transport: AgentsApi
  resume: () => void
  suspend: () => void
}

function createScopedTransport(raw: AgentsApi): ScopedTransportController {
  type SubEntry = {
    handler: EventHandler
    upstreamOff: (() => void) | null
  }
  const subs = new Set<SubEntry>()
  let active = true

  const attachEntry = (entry: SubEntry) => {
    if (!entry.upstreamOff) {
      entry.upstreamOff = raw.onEvent(entry.handler)
    }
  }

  const detachEntry = (entry: SubEntry) => {
    if (entry.upstreamOff) {
      const off = entry.upstreamOff
      entry.upstreamOff = null
      off()
    }
  }

  const resume = () => {
    active = true
    for (const entry of subs) {
      attachEntry(entry)
    }
  }

  const suspend = () => {
    active = false
    for (const entry of subs) {
      detachEntry(entry)
    }
  }

  const transport: AgentsApi = {
    get mode() {
      return raw.mode
    },
    get platform() {
      return raw.platform
    },
    filePath: (file) => raw.filePath(file),
    rendererReady: () => raw.rendererReady(),
    call: (cmd, args) => raw.call(cmd, args),
    ...(raw.snapshot ? { snapshot: (cmd, args, base) => raw.snapshot!(cmd, args, base) } : {}),
    onEvent: (handler) => {
      const entry: SubEntry = {
        handler,
        upstreamOff: active ? raw.onEvent(handler) : null,
      }
      subs.add(entry)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        subs.delete(entry)
        detachEntry(entry)
      }
    },
    onUiRequest: (handler) => raw.onUiRequest(handler),
    answerUi: (answer) => raw.answerUi(answer),
    openExternal: (url) => raw.openExternal(url),
    ...(raw.prepareImageDrag
      ? { prepareImageDrag: (req) => raw.prepareImageDrag!(req) }
      : {}),
    ...(raw.startImageDrag
      ? { startImageDrag: (req) => raw.startImageDrag!(req) }
      : {}),
    ...(raw.onImageDragEnd
      ? { onImageDragEnd: (handler) => raw.onImageDragEnd!(handler) }
      : {}),
  }

  return { raw, transport, resume, suspend }
}

/**
 * First sibling inside `AexusBotSurface` so its render and `useLayoutEffect`
 * execute strictly BEFORE any child `useLayoutEffect` / `useEffect` inside
 * `CollaborationProvider` or `<App />` — including across React 18 `<StrictMode>`
 * simulated effect unmount -> remount cycles.
 */
function RootEarlyLifecycle({
  mode,
  transport,
}: {
  mode: 'standalone' | 'embedded'
  transport?: AgentsApi
}) {
  const controllerRef = useRef<ScopedTransportController | null>(null)
  const preAppliedRef = useRef<{
    raw?: AgentsApi
    cleanup?: () => void
  }>({})

  if (transport !== controllerRef.current?.raw) {
    preAppliedRef.current.cleanup?.()
    controllerRef.current?.suspend()
    if (transport) {
      const controller = createScopedTransport(transport)
      controllerRef.current = controller
      preAppliedRef.current = {
        raw: transport,
        cleanup: configureApiTransport(controller.transport),
      }
    } else {
      controllerRef.current = null
      preAppliedRef.current = {}
    }
  }

  useLayoutEffect(() => {
    const controller = controllerRef.current
    if (!transport || !controller) return
    controller.resume()
    let cleanup: (() => void) | undefined
    if (preAppliedRef.current.raw === transport && preAppliedRef.current.cleanup) {
      cleanup = preAppliedRef.current.cleanup
      preAppliedRef.current = {}
    } else {
      cleanup = configureApiTransport(controller.transport)
    }
    return () => {
      controller.suspend()
      cleanup?.()
      if (preAppliedRef.current.raw === transport) {
        preAppliedRef.current.cleanup?.()
        preAppliedRef.current = {}
      }
    }
  }, [transport])

  useLayoutEffect(() => {
    if (mode !== 'embedded') return
    return acquireEmbeddedDocumentMarker()
  }, [mode])

  return null
}

const AexusBotSurface = forwardRef<AexusBotHandle, { host?: AexusBotHostConfig }>(
  function AexusBotSurface({ host }, ref) {
    const rootRef = useRef<HTMLDivElement>(null)
    const portalRef = useRef<HTMLDivElement>(null)
    const [domNodes, setDomNodes] = useState<{
      rootElement: HTMLElement | null
      portalContainer: HTMLElement | null
    }>({
      rootElement: null,
      portalContainer: null,
    })

    const callbacksRef = useRef(host?.callbacks)
    callbacksRef.current = host?.callbacks

    const dirtyRegistryRef = useRef<DirtyCheckRegistry | null>(null)
    if (!dirtyRegistryRef.current) {
      dirtyRegistryRef.current = createDirtyCheckRegistry(
        () => callbacksRef.current?.onDirtyStateChange,
      )
    }
    const dirtyRegistry = dirtyRegistryRef.current

    const resolvedPreview = resolveHostRuntime(host)
    const effectivePortalContainer = host?.portalContainer ?? domNodes.portalContainer

    const handle = useMemo<AexusBotHandle>(
      () => ({
        flush: () => flushPlugins(),
        hasDirtyState: () => dirtyRegistry.hasDirtyState(),
        getView: () => api.call<ViewState>('view.get'),
        navigate: (cmd, args) => api.call(cmd, args),
      }),
      [dirtyRegistry],
    )

    useImperativeHandle(ref, () => handle, [handle])

    useLayoutEffect(() => {
      const rootEl = rootRef.current
      const portalEl = host?.portalContainer ?? portalRef.current
      setDomNodes((prev) =>
        prev.rootElement === rootEl && prev.portalContainer === portalEl
          ? prev
          : { rootElement: rootEl, portalContainer: portalEl },
      )
      const unregisterRoot = rootEl ? registerMountedRootElement(rootEl, portalEl) : undefined
      const detachSessionDelta = attachSessionDeltaTransport(api)
      const detachMotionScope = setSurfaceMotionScopeElement(rootEl)
      const detachMotion = attachSurfaceMotionTransport(api, rootEl)
      const detachSnapshot = attachSnapshotTransport(api, rootEl)
      const detachScrollbars = installTransientScrollbars(rootEl)
      const detachHub = installGlobalHubEntityEventListener()

      const scheduleDirtySync = () => {
        queueMicrotask(() => dirtyRegistry.sync())
      }
      rootEl?.addEventListener('input', scheduleDirtySync, true)
      rootEl?.addEventListener('change', scheduleDirtySync, true)

      return () => {
        rootEl?.removeEventListener('input', scheduleDirtySync, true)
        rootEl?.removeEventListener('change', scheduleDirtySync, true)
        detachHub()
        detachScrollbars()
        detachSnapshot()
        detachMotion()
        detachMotionScope()
        detachSessionDelta()
        unregisterRoot?.()
      }
    }, [host?.transport, host?.portalContainer, dirtyRegistry])

    useLayoutEffect(() => {
      callbacksRef.current?.onReady?.(handle)
    }, [handle])

    return (
      <div
        ref={rootRef}
        className="aexus-bot-root"
        data-host-mode={resolvedPreview.mode}
        data-host-visible={resolvedPreview.visible ? 'true' : 'false'}
      >
        <RootEarlyLifecycle mode={resolvedPreview.mode} transport={host?.transport} />
        <HostRuntimeProvider
          host={host}
          rootElement={domNodes.rootElement}
          portalContainer={effectivePortalContainer}
          dirtyRegistry={dirtyRegistry}
        >
          <CollaborationProvider>
            <ErrorBoundary
              onReload={
                resolvedPreview.mode === 'embedded'
                  ? resolvedPreview.callbacks.onReloadRequested
                  : undefined
              }
              embedded={resolvedPreview.mode === 'embedded'}
            >
              <App />
            </ErrorBoundary>
          </CollaborationProvider>
          <div ref={portalRef} className="aexus-bot-portal-host" />
        </HostRuntimeProvider>
      </div>
    )
  },
)

export const AexusBotRoot = forwardRef<AexusBotHandle, { host?: AexusBotHostConfig }>(
  function AexusBotRoot({ host }, ref) {
    const mode = host?.mode ?? 'standalone'
    const content = <AexusBotSurface ref={ref} host={host} />

    if (!host?.transport && api.mode === 'web') {
      return <WebGate embedded={mode === 'embedded'}>{content}</WebGate>
    }

    return content
  },
)
