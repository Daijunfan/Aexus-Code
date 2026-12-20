import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react'
import type { ViewState } from '../../../shared/view'
import type { AgentsApi } from '../api'
import { api } from '../api'

export type AexusBotHandle = {
  flush: () => Promise<void>
  hasDirtyState: () => boolean
  getView: () => Promise<ViewState>
  navigate: (
    cmd: 'view.open' | 'view.select' | 'view.close',
    args?: Record<string, unknown>,
  ) => Promise<unknown>
}

export type AexusBotHostConfig = {
  mode: 'standalone' | 'embedded'
  visible?: boolean
  portalContainer?: HTMLElement | null
  chrome?: {
    showWindowHeader?: boolean
    showWorkspaceToolbar?: boolean
    showTrafficLights?: boolean
    showGlobalSearch?: boolean
  }
  themeSource?: 'self' | 'host'
  hostTheme?: 'light' | 'dark'
  shortcuts?: {
    captureCommandPalette?: boolean
    captureHistory?: boolean
    captureZoom?: boolean
    captureSettings?: boolean
  }
  transport?: AgentsApi
  callbacks?: {
    onOpenFileInEditor?: (req: { path: string; hostId?: string; line?: number }) => void
    onBadgeChange?: (badge: { unread: number; working: number }) => void
    onDirtyStateChange?: (dirty: boolean) => void
    onReloadRequested?: () => void
    onReady?: (handle: AexusBotHandle) => void
  }
}

export type ResolvedHostRuntime = {
  mode: 'standalone' | 'embedded'
  visible: boolean
  rootElement: HTMLElement | null
  portalContainer: HTMLElement | null
  chrome: {
    showWindowHeader: boolean
    showWorkspaceToolbar: boolean
    showTrafficLights: boolean
    showGlobalSearch: boolean
  }
  themeSource: 'self' | 'host'
  hostTheme?: 'light' | 'dark'
  shortcuts: {
    captureCommandPalette: boolean
    captureHistory: boolean
    captureZoom: boolean
    captureSettings: boolean
  }
  callbacks: NonNullable<AexusBotHostConfig['callbacks']>
  registerDirtyCheck: (predicate: () => boolean) => () => void
  hasDirtyState: () => boolean
}

export type DirtyCheckRegistry = {
  registerDirtyCheck: (predicate: () => boolean) => () => void
  hasDirtyState: () => boolean
  sync: () => void
}

const dirtySyncByRuntime = new WeakMap<ResolvedHostRuntime, () => void>()

export function createDirtyCheckRegistry(
  getOnDirtyStateChange?: () => ((dirty: boolean) => void) | undefined,
): DirtyCheckRegistry {
  const checks = new Set<() => boolean>()
  let lastNotified = false

  const hasDirtyState = (): boolean => {
    for (const fn of checks) {
      try {
        if (fn()) return true
      } catch {
        // Ignore predicate errors from unmounting editors.
      }
    }
    return false
  }

  const sync = (): void => {
    const next = hasDirtyState()
    if (next !== lastNotified) {
      lastNotified = next
      getOnDirtyStateChange?.()?.(next)
    }
  }

  const registerDirtyCheck = (predicate: () => boolean): (() => void) => {
    checks.add(predicate)
    sync()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      checks.delete(predicate)
      sync()
    }
  }

  return { registerDirtyCheck, hasDirtyState, sync }
}

export function notifyHostDirtyStateCheck(host: ResolvedHostRuntime): void {
  dirtySyncByRuntime.get(host)?.()
}

type MountedRootEntry = {
  token: symbol
  rootEl: HTMLElement
  portalEl?: HTMLElement | null
}

const mountedRootStack: MountedRootEntry[] = []
const customPortalByRoot = new WeakMap<HTMLElement, HTMLElement>()
const rootByCustomPortal = new WeakMap<HTMLElement, HTMLElement>()

export function registerMountedRootElement(
  rootEl: HTMLElement,
  portalEl?: HTMLElement | null,
): () => void {
  const token = Symbol('aexus-mounted-root')
  mountedRootStack.push({ token, rootEl, portalEl })
  if (portalEl) {
    customPortalByRoot.set(rootEl, portalEl)
    rootByCustomPortal.set(portalEl, rootEl)
  }
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    const idx = mountedRootStack.findIndex((entry) => entry.token === token)
    if (idx !== -1) mountedRootStack.splice(idx, 1)
    if (portalEl && customPortalByRoot.get(rootEl) === portalEl) {
      customPortalByRoot.delete(rootEl)
    }
  }
}

function getActiveMountedRoot(): HTMLElement | null {
  for (let i = mountedRootStack.length - 1; i >= 0; i -= 1) {
    const candidate = mountedRootStack[i]!.rootEl
    if (candidate.isConnected) return candidate
  }
  return mountedRootStack.at(-1)?.rootEl ?? null
}

function findPortalMappedRoot(el?: Element | null): HTMLElement | null {
  let cursor: Element | null = el ?? null
  while (cursor) {
    if (cursor instanceof HTMLElement) {
      const mappedRoot = rootByCustomPortal.get(cursor)
      if (mappedRoot) return mappedRoot
    }
    cursor = cursor.parentElement
  }
  return null
}

export function resolveScopedRoot(el?: Element | null): HTMLElement {
  const closest = el?.closest?.('.aexus-bot-root')
  if (closest instanceof HTMLElement) return closest
  const portalRoot = findPortalMappedRoot(el)
  if (portalRoot) return portalRoot
  const active = getActiveMountedRoot()
  if (active && active.isConnected) return active
  if (typeof document !== 'undefined') {
    const queried = document.querySelector<HTMLElement>('.aexus-bot-root')
    if (queried) return queried
    return document.documentElement
  }
  return null as unknown as HTMLElement
}

export function resolveScopedPortalContainer(el?: Element | null): HTMLElement {
  const root = resolveScopedRoot(el)
  if (root && typeof document !== 'undefined' && root !== document.documentElement) {
    const mapped = customPortalByRoot.get(root)
    if (mapped && mapped.isConnected) return mapped
    for (let i = 0; i < root.children.length; i += 1) {
      const child = root.children[i]
      if (child instanceof HTMLElement && child.classList.contains('aexus-bot-portal-host')) {
        return child
      }
    }
    const nested = root.querySelector<HTMLElement>('.aexus-bot-portal-host')
    if (nested) return nested
    return root
  }
  return typeof document !== 'undefined' ? document.body : (null as unknown as HTMLElement)
}

export type HostRuntimeBindings = {
  rootElement?: HTMLElement | null
  portalContainer?: HTMLElement | null
  registerDirtyCheck?: (predicate: () => boolean) => () => void
  hasDirtyState?: () => boolean
  syncDirtyState?: () => void
}

const fallbackDirtyRegistry = createDirtyCheckRegistry()

export function resolveHostRuntime(
  config?: AexusBotHostConfig,
  bindings?: HostRuntimeBindings,
): ResolvedHostRuntime {
  const mode = config?.mode ?? 'standalone'
  const isStandalone = mode === 'standalone'
  const resolved: ResolvedHostRuntime = {
    mode,
    visible: config?.visible ?? true,
    rootElement: bindings?.rootElement ?? null,
    portalContainer: config?.portalContainer ?? bindings?.portalContainer ?? null,
    chrome: {
      showWindowHeader: config?.chrome?.showWindowHeader ?? isStandalone,
      showWorkspaceToolbar: config?.chrome?.showWorkspaceToolbar ?? true,
      showTrafficLights:
        config?.chrome?.showTrafficLights ??
        (isStandalone && api.mode === 'desktop' && api.platform === 'macos'),
      showGlobalSearch: config?.chrome?.showGlobalSearch ?? isStandalone,
    },
    themeSource: config?.themeSource ?? (config?.hostTheme ? 'host' : 'self'),
    hostTheme: config?.hostTheme,
    shortcuts: {
      captureCommandPalette: config?.shortcuts?.captureCommandPalette ?? isStandalone,
      captureHistory: config?.shortcuts?.captureHistory ?? isStandalone,
      captureZoom: config?.shortcuts?.captureZoom ?? isStandalone,
      captureSettings: config?.shortcuts?.captureSettings ?? isStandalone,
    },
    callbacks: config?.callbacks ?? {},
    registerDirtyCheck: bindings?.registerDirtyCheck ?? fallbackDirtyRegistry.registerDirtyCheck,
    hasDirtyState: bindings?.hasDirtyState ?? fallbackDirtyRegistry.hasDirtyState,
  }
  if (bindings?.syncDirtyState) {
    dirtySyncByRuntime.set(resolved, bindings.syncDirtyState)
  }
  return resolved
}

const DEFAULT_HOST_RUNTIME = resolveHostRuntime({ mode: 'standalone' })

export const HostRuntimeContext = createContext<ResolvedHostRuntime>(DEFAULT_HOST_RUNTIME)

export function HostRuntimeProvider({
  host,
  rootElement = null,
  portalContainer = null,
  dirtyRegistry,
  children,
}: {
  host?: AexusBotHostConfig
  rootElement?: HTMLElement | null
  portalContainer?: HTMLElement | null
  dirtyRegistry?: DirtyCheckRegistry
  children: ReactNode
}) {
  const callbacksRef = useRef(host?.callbacks)
  callbacksRef.current = host?.callbacks

  const internalRegistryRef = useRef<DirtyCheckRegistry | null>(null)
  if (!internalRegistryRef.current) {
    internalRegistryRef.current = createDirtyCheckRegistry(
      () => callbacksRef.current?.onDirtyStateChange,
    )
  }
  const activeRegistry = dirtyRegistry ?? internalRegistryRef.current

  useEffect(() => {
    activeRegistry.sync()
  }, [activeRegistry, host?.callbacks?.onDirtyStateChange])

  const stableCallbacks = useMemo<NonNullable<AexusBotHostConfig['callbacks']>>(
    () => ({
      ...(host?.callbacks?.onOpenFileInEditor
        ? { onOpenFileInEditor: host.callbacks.onOpenFileInEditor }
        : {}),
      ...(host?.callbacks?.onBadgeChange ? { onBadgeChange: host.callbacks.onBadgeChange } : {}),
      ...(host?.callbacks?.onDirtyStateChange
        ? { onDirtyStateChange: host.callbacks.onDirtyStateChange }
        : {}),
      ...(host?.callbacks?.onReloadRequested
        ? { onReloadRequested: host.callbacks.onReloadRequested }
        : {}),
      ...(host?.callbacks?.onReady ? { onReady: host.callbacks.onReady } : {}),
    }),
    [
      host?.callbacks?.onOpenFileInEditor,
      host?.callbacks?.onBadgeChange,
      host?.callbacks?.onDirtyStateChange,
      host?.callbacks?.onReloadRequested,
      host?.callbacks?.onReady,
    ],
  )

  const resolved = useMemo(
    () =>
      resolveHostRuntime(
        {
          ...host,
          mode: host?.mode ?? 'standalone',
          callbacks: stableCallbacks,
        },
        {
          rootElement,
          portalContainer: host?.portalContainer ?? portalContainer,
          registerDirtyCheck: activeRegistry.registerDirtyCheck,
          hasDirtyState: activeRegistry.hasDirtyState,
          syncDirtyState: activeRegistry.sync,
        },
      ),
    [
      host?.mode,
      host?.visible,
      host?.portalContainer,
      rootElement,
      portalContainer,
      host?.chrome?.showWindowHeader,
      host?.chrome?.showWorkspaceToolbar,
      host?.chrome?.showTrafficLights,
      host?.chrome?.showGlobalSearch,
      host?.themeSource,
      host?.hostTheme,
      host?.shortcuts?.captureCommandPalette,
      host?.shortcuts?.captureHistory,
      host?.shortcuts?.captureZoom,
      host?.shortcuts?.captureSettings,
      stableCallbacks,
      activeRegistry,
    ],
  )
  return <HostRuntimeContext.Provider value={resolved}>{children}</HostRuntimeContext.Provider>
}

export function useHostRuntime(): ResolvedHostRuntime {
  return useContext(HostRuntimeContext)
}

export function useHostRootElement(): HTMLElement | null {
  return useContext(HostRuntimeContext).rootElement
}

export function usePortalContainer(): HTMLElement {
  const host = useContext(HostRuntimeContext)
  return host.portalContainer ?? resolveScopedPortalContainer(host.rootElement)
}
