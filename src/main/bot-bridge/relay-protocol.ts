import definition from '../../../resources/chrome-extension/relay-protocol.json'

export const relayProtocol = definition
export type RelayMethod = keyof typeof relayProtocol.methods
export type RelayTabOperation = keyof typeof relayProtocol.tabOperations
export type RelayBotOperation = keyof typeof relayProtocol.botOperations
export type RelayCapability = 'responseWatch' | 'responsePush' | 'reuseBotTab' | 'copilotConversation' | 'cookieExport'
export type RelayNotice = { version: number; extensionVersion: string; capabilities: RelayCapability[] }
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
  setConfig: { wsPort?: number | null; wsUrl?: string | null }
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
  }
}
