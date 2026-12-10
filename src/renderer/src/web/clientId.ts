const WEB_CLIENT_STORAGE_KEY = 'aexus-bot-client'

/** Safely read the per-tab Web client ID from `sessionStorage`, returning `''` when unavailable. */
export function getWebClientId(): string {
  try {
    if (typeof sessionStorage === 'undefined') return ''
    return sessionStorage.getItem(WEB_CLIENT_STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}
