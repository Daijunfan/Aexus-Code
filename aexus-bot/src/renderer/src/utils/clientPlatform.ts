/**
 * Zero-dependency client OS & keyboard input helpers.
 * Fixes cross-platform Web sessions where `api.platform` reflects the Core server OS
 * rather than the user's physical client keyboard (`⌘` vs `Ctrl+`), and centralizes CJK IME guards.
 */

let cachedIsMac: boolean | null = null

export function isClientMac(): boolean {
  if (cachedIsMac !== null) return cachedIsMac
  if (typeof navigator === 'undefined') return false
  const uaDataPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
  const raw = `${uaDataPlatform ?? ''} ${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`
  cachedIsMac = /mac|iphone|ipad|ipod/i.test(raw)
  return cachedIsMac
}

export const isAppleClient = isClientMac

export function clientModSymbol(): '⌘' | 'Ctrl+' {
  return isClientMac() ? '⌘' : 'Ctrl+'
}

export function clientPrimaryModifierKey(): 'Meta' | 'Control' {
  return isClientMac() ? 'Meta' : 'Control'
}

export function isPrimaryModEvent(event: {
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
}): boolean {
  if (event.altKey) return false
  return isClientMac() ? Boolean(event.metaKey && !event.ctrlKey) : Boolean(event.ctrlKey && !event.metaKey)
}

export function isImeComposing(event: {
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}): boolean {
  return Boolean(
    event.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.isComposing ||
      event.nativeEvent?.keyCode === 229,
  )
}
