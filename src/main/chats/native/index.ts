import type { ChatProviderId } from '../../../shared/chats'
import type { NativeWebHost } from '../../bot-bridge/native-host'
import { ChatGptNativeDriver } from './chatgpt-driver'
import { ClaudeCodeNativeDriver } from './claude-code-driver'
import { ClaudeNativeDriver } from './claude-driver'
import { DeepSeekNativeDriver } from './deepseek-driver'
import { DoubaoNativeDriver } from './doubao-driver'
import { GeminiNativeDriver } from './gemini-driver'
import { GrokNativeDriver } from './grok-driver'
import { KimiNativeDriver } from './kimi-driver'
import { QwenNativeDriver } from './qwen-driver'
import type { NativeProtocolDiagnostics, NativeProviderDriver, NativeProviderId } from './types'

export * from './js-eval'
export * from './types'
export * from './dom-snippets'
export * from './interactive-action'
export { ChatGptNativeDriver } from './chatgpt-driver'
export { GrokNativeDriver } from './grok-driver'
export { GeminiNativeDriver } from './gemini-driver'
export { ClaudeCodeNativeDriver } from './claude-code-driver'
export { DoubaoNativeDriver } from './doubao-driver'
export { QwenNativeDriver } from './qwen-driver'
export { KimiNativeDriver } from './kimi-driver'
export { ClaudeNativeDriver } from './claude-driver'
export { DeepSeekNativeDriver } from './deepseek-driver'

/** All active Web AI providers supported natively. */
export const NATIVE_PROVIDER_IDS: readonly NativeProviderId[] = [
  'gemini',
  'chatgpt',
  'grok',
  'claude_code',
  'doubao',
  'qwen',
  'kimi',
  'claude',
  'deepseek',
] as const

const NATIVE_PROVIDER_SET = new Set<string>(NATIVE_PROVIDER_IDS)

export function isNativeDriverSupported(providerId: string): providerId is NativeProviderId {
  return NATIVE_PROVIDER_SET.has(providerId)
}

export class NativeDriverRegistry {
  private readonly drivers: Record<NativeProviderId, NativeProviderDriver>

  constructor() {
    this.drivers = {
      gemini: new GeminiNativeDriver(),
      chatgpt: new ChatGptNativeDriver(),
      grok: new GrokNativeDriver(),
      claude_code: new ClaudeCodeNativeDriver(),
      doubao: new DoubaoNativeDriver(),
      qwen: new QwenNativeDriver(),
      kimi: new KimiNativeDriver(),
      claude: new ClaudeNativeDriver(),
      deepseek: new DeepSeekNativeDriver(),
    }
  }

  get(providerId: ChatProviderId): NativeProviderDriver | undefined {
    if (!isNativeDriverSupported(providerId)) return undefined
    return this.drivers[providerId]
  }

  list(): NativeProviderDriver[] {
    return NATIVE_PROVIDER_IDS.map((id) => this.drivers[id])
  }

  getDiagnostics(host: NativeWebHost | null): Record<NativeProviderId, NativeProtocolDiagnostics> {
    return {
      gemini: this.drivers.gemini.getProtocolDiagnostics(host),
      chatgpt: this.drivers.chatgpt.getProtocolDiagnostics(host),
      grok: this.drivers.grok.getProtocolDiagnostics(host),
      claude_code: this.drivers.claude_code.getProtocolDiagnostics(host),
      doubao: this.drivers.doubao.getProtocolDiagnostics(host),
      qwen: this.drivers.qwen.getProtocolDiagnostics(host),
      kimi: this.drivers.kimi.getProtocolDiagnostics(host),
      claude: this.drivers.claude.getProtocolDiagnostics(host),
      deepseek: this.drivers.deepseek.getProtocolDiagnostics(host),
    }
  }
}
