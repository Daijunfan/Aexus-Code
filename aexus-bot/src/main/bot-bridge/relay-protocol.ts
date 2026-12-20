import definition from '../../../resources/chrome-extension/relay-protocol.json'

export const relayProtocol = definition
export const CHROME_RELAY_AUTH_REQUIRED = 'CHROME_RELAY_AUTH_REQUIRED' as const
export type RelayMethod = keyof typeof relayProtocol.methods
export type RelayTabOperation = keyof typeof relayProtocol.tabOperations
export type RelayBotOperation = keyof typeof relayProtocol.botOperations
export type RelayCapability = 'responseWatch' | 'responsePush' | 'reuseBotTab' | 'copilotConversation' | 'cookieExport'
export type RelayNotice = { version: number; extensionVersion: string; capabilities: RelayCapability[] }
export type RelayChallengeMessage = {
  type: 'challenge'
  serverNonce: string
  protocolVersion: number
}
export type RelayHelloMessage = {
  type: 'hello'
  client: string
  version: string
  protocolVersion: number
  implementation?: number
  capabilities?: RelayCapability[]
  clientNonce?: string
  authNonce?: string
  authProof?: string
  authToken?: string
}
export type RelayHelloAckMessage = {
  type: 'helloAck'
  serverProof: string
  protocolVersion?: number
}
export type RelayCookie = {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  sameSite: string
  expirationDate?: number
  hostOnly: boolean
  session: boolean
}
export type RelayParams = {
  ping: Record<string, never>
  setConfig: { wsPort?: number | null; wsUrl?: string | null; pairingToken?: string | null }
  createTab: { url: string }
  navigateTab: { tabId: number; url: string; waitMs?: number; maxLoadWaitMs?: number }
  closeTab: { tabId: number }
  cleanupTabs: Record<string, never>
  reloadExtension: Record<string, never>
  tabOp: { tabId: number; op: RelayTabOperation; params: Record<string, unknown> }
  openBotPage: { provider: 'dots' | 'grok'; url: string }
  botPage: { provider: 'dots' | 'grok'; url: string; operation: RelayBotOperation; args: Record<string, unknown> }
  fetchImageDataUrl: { url: string; tabId?: number }
  confirmResearch: { tabId: number; providerId?: string }
  getCookies: { domains: string[] }
}

export class ChromeRelayError extends Error {
  constructor(public readonly code: string, message: string, public readonly status = 503) {
    super(message)
    this.name = 'ChromeRelayError'
  }
}

export function isChromeRelayAuthRequiredError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === CHROME_RELAY_AUTH_REQUIRED) return true
  const message =
    typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : ''
  return (
    message.includes(CHROME_RELAY_AUTH_REQUIRED) ||
    /relay authentication (?:failed|required)/i.test(message)
  )
}
