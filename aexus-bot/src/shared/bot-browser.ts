import type { BotProvider } from './bot-workers'

export const BOT_BROWSER_HOMES: Record<BotProvider, string> = {
  dots: 'https://chatgpt.com/dots/home',
  grok: 'https://grok.com/',
}

export function botBrowserUrl(provider: BotProvider, value: string): string {
  const url = new URL(value.trim())
  const home = new URL(BOT_BROWSER_HOMES[provider])
  const firstSegment = decodeURIComponent(url.pathname).split('/').filter(Boolean)[0] ?? ''
  const privateRoute = /^(api|backend-api|backend-anon|auth|oauth|login|rest|rpc|grpc|twirp)(?:$|[-_.])/i.test(firstSegment)
  const hasCredential = [...url.searchParams.keys()].some((key) => /^(?:access_token|refresh_token|id_token|token|code|key|password)$/i.test(key))
  if (url.origin !== home.origin || url.protocol !== 'https:' || url.username || url.password || privateRoute || hasCredential) {
    throw Error('Use an official Dot or Grok webpage URL from the Chrome address bar.')
  }
  if (provider === 'dots' && url.pathname.startsWith('/dots/') && /^#(?:_r_|main(?:-content)?$|content$)/i.test(url.hash)) url.hash = ''
  return url.href
}
