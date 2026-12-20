import { useEffect, useRef } from 'react'
import { flushPlugins } from '../plugins'
import { notifyHostDirtyStateCheck, useHostRuntime } from '../runtime/hostContext'

/** Browser reload/close must not bypass the same save guards used by in-app navigation. */
export function useBeforeUnloadGuard(dirty: boolean | (() => boolean)) {
  const host = useHostRuntime()
  const current = useRef(dirty)
  current.current = dirty

  useEffect(() => {
    const check = () => (typeof current.current === 'function' ? Boolean(current.current()) : Boolean(current.current))
    const unregister = host.registerDirtyCheck(check)
    if (host.mode !== 'standalone') {
      return unregister
    }
    const before = (event: BeforeUnloadEvent) => {
      if (!check()) return
      event.preventDefault()
      event.returnValue = ''
      void flushPlugins().catch(() => {})
    }
    window.addEventListener('beforeunload', before)
    return () => {
      window.removeEventListener('beforeunload', before)
      unregister()
    }
  }, [host.mode, host.registerDirtyCheck])

  useEffect(() => {
    notifyHostDirtyStateCheck(host)
  })
}
