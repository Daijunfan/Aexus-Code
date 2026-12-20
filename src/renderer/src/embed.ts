import './runtime/embedStyles'

import { createElement, forwardRef, useLayoutEffect, useMemo } from 'react'
import type { NativeImageDragEndEvent } from '../../shared/native-drag'
import type { ViewState } from '../../shared/view'
import { configureApiTransport, type AgentsApi } from './api'
import { setInterfaceLanguage } from './i18n'
import {
  AexusBotRoot as BaseAexusBotRoot,
  HostRuntimeContext,
  HostRuntimeProvider,
  resolveHostRuntime,
  resolveScopedPortalContainer,
  resolveScopedRoot,
  useHostRootElement,
  useHostRuntime,
  usePortalContainer,
  type AexusBotHandle,
  type AexusBotHostConfig,
  type ResolvedHostRuntime,
} from './runtime'
import { createWebApi, getWebClientId, initializeWeb } from './web/transport'

type ManagedTransportController = {
  transport: AgentsApi
  activate: () => void
  deactivate: () => void
}

function createManagedTransport(rawTransport: AgentsApi): ManagedTransportController {
  type EventHandler = Parameters<AgentsApi['onEvent']>[0]
  type UiRequestHandler = Parameters<AgentsApi['onUiRequest']>[0]
  type ImageDragEndHandler = (event: NativeImageDragEndEvent) => void

  const eventHandlers = new Set<EventHandler>()
  const uiHandlers = new Set<UiRequestHandler>()
  const dragEndHandlers = new Set<ImageDragEndHandler>()

  let active = true
  let upstreamEventOff: (() => void) | null = null
  let upstreamUiOff: (() => void) | null = null
  let upstreamDragOff: (() => void) | null = null

  const syncUpstream = (): void => {
    if (!active) return
    if (!upstreamEventOff && eventHandlers.size > 0) {
      upstreamEventOff = rawTransport.onEvent((event) => {
        for (const fn of [...eventHandlers]) fn(event)
      })
    }
    if (!upstreamUiOff && uiHandlers.size > 0) {
      upstreamUiOff = rawTransport.onUiRequest((request) => {
        for (const fn of [...uiHandlers]) fn(request)
      })
    }
    if (!upstreamDragOff && dragEndHandlers.size > 0 && rawTransport.onImageDragEnd) {
      upstreamDragOff = rawTransport.onImageDragEnd((event) => {
        for (const fn of [...dragEndHandlers]) fn(event)
      })
    }
  }

  const disconnectUpstream = (): void => {
    upstreamEventOff?.()
    upstreamEventOff = null
    upstreamUiOff?.()
    upstreamUiOff = null
    upstreamDragOff?.()
    upstreamDragOff = null
  }

  const transport: AgentsApi = {
    get mode() {
      return rawTransport.mode
    },
    get platform() {
      return rawTransport.platform
    },
    filePath: (file) => rawTransport.filePath(file),
    rendererReady: () => rawTransport.rendererReady(),
    call: (cmd, args) => rawTransport.call(cmd, args),
    ...(rawTransport.snapshot
      ? {
          snapshot: (cmd: string, args: Parameters<NonNullable<AgentsApi['snapshot']>>[1], base?: string) =>
            rawTransport.snapshot!(cmd, args, base),
        }
      : {}),
    onEvent: (handler) => {
      eventHandlers.add(handler)
      syncUpstream()
      return () => {
        eventHandlers.delete(handler)
        if (eventHandlers.size === 0 && upstreamEventOff) {
          upstreamEventOff()
          upstreamEventOff = null
        }
      }
    },
    onUiRequest: (handler) => {
      uiHandlers.add(handler)
      syncUpstream()
      return () => {
        uiHandlers.delete(handler)
        if (uiHandlers.size === 0 && upstreamUiOff) {
          upstreamUiOff()
          upstreamUiOff = null
        }
      }
    },
    answerUi: (answer) => rawTransport.answerUi(answer),
    openExternal: (url) => rawTransport.openExternal(url),
    ...(rawTransport.prepareImageDrag
      ? { prepareImageDrag: (req: Parameters<NonNullable<AgentsApi['prepareImageDrag']>>[0]) => rawTransport.prepareImageDrag!(req) }
      : {}),
    ...(rawTransport.startImageDrag
      ? { startImageDrag: (req: Parameters<NonNullable<AgentsApi['startImageDrag']>>[0]) => rawTransport.startImageDrag!(req) }
      : {}),
    ...(rawTransport.onImageDragEnd
      ? {
          onImageDragEnd: (handler: ImageDragEndHandler) => {
            dragEndHandlers.add(handler)
            syncUpstream()
            return () => {
              dragEndHandlers.delete(handler)
              if (dragEndHandlers.size === 0 && upstreamDragOff) {
                upstreamDragOff()
                upstreamDragOff = null
              }
            }
          },
        }
      : {}),
  }

  return {
    transport,
    activate: () => {
      active = true
      syncUpstream()
    },
    deactivate: () => {
      active = false
      disconnectUpstream()
    },
  }
}

export const AexusBotRoot = forwardRef<AexusBotHandle, { host?: AexusBotHostConfig }>(
  function AexusBotEmbedRoot({ host }, ref) {
    const rawTransport = host?.transport
    const managed = useMemo(
      () => (rawTransport ? createManagedTransport(rawTransport) : null),
      [rawTransport],
    )

    useLayoutEffect(() => {
      if (!managed) return
      managed.activate()
      return () => {
        managed.deactivate()
      }
    }, [managed])

    const effectiveHost = useMemo<AexusBotHostConfig | undefined>(
      () => (host && managed ? { ...host, transport: managed.transport } : host),
      [host, managed],
    )

    return createElement(BaseAexusBotRoot, { ref, host: effectiveHost })
  },
)

export {
  HostRuntimeContext,
  HostRuntimeProvider,
  configureApiTransport,
  createWebApi,
  getWebClientId,
  initializeWeb,
  resolveHostRuntime,
  resolveScopedPortalContainer,
  resolveScopedRoot,
  setInterfaceLanguage,
  useHostRootElement,
  useHostRuntime,
  usePortalContainer,
  type AexusBotHandle,
  type AexusBotHostConfig,
  type AgentsApi,
  type ResolvedHostRuntime,
  type ViewState,
}
