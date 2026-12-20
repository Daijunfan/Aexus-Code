import type { ProviderAdapter } from '../types'

const UI_CHROME_LINE_PATTERNS = [
  /^Copy code$/i,
  /^Copy$/i,
  /^Copied!?$/i,
  /^Edit$/i,
  /^Regenerate$/i,
  /^Good response$/i,
  /^Bad response$/i,
  /^Share$/i,
  /^More$/i,
  /^Listen$/i,
  /^Show drafts$/i,
  /^Show thinking$/i,
  /^Hide thinking$/i,
  /^Gemini 说$/,
  /^Gemini said$/i,
  /^ChatGPT 说：?$/,
  /^ChatGPT said:?$/,
  /^显示思路$/,
  /^隐藏思路$/,
  /^思考$/,
  /^正在思考$/,
  /^Thinking\.\.\.$/i,
  /^Model\s+\d{1,2}:\d{2}$/i,
  /^回答已完成$/,
  /^最新一条回复$/,
  /^复制代码$/,
  /^复制消息$/,
  /^复制$/,
  /^已复制$/,
  /^朗读$/,
  /^分享$/,
  /^编辑消息$/,
  /^编辑$/,
  /^来源$/,
  /^更多操作$/,
  /^重新生成$/,
]

const CHALLENGE_TEXT_PATTERNS = [
  /verify you are human/i,
  /just a moment\.\.\./i,
  /checking your browser/i,
  /cf-turnstile/i,
  /challenges\.cloudflare\.com/i,
  /attention required!\s*\|\s*cloudflare/i,
  /please complete the security check/i,
  /are you a robot/i,
]

export function cleanExtractedText(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return ''
  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\[(?:post|web|cite|source):\d+\]/gi, '')
    .replace(
      /(^|\n)[ \t]*(?:js|javascript|ts|typescript|jsx|tsx|py|python|bash|sh|zsh|shell|json|yaml|yml|html|xml|css|scss|sql|swift|go|golang|rust|java|kotlin|cpp|c\+\+|csharp|php|ruby|markdown|md|plaintext|text)[ \t]*\n+(?=```)/gi,
      '$1',
    )
  const lines = normalized.split('\n')
  const cleaned: string[] = []

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed && UI_CHROME_LINE_PATTERNS.some((re) => re.test(trimmed))) {
      continue
    }
    cleaned.push(line)
  }

  return cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function computeDelta(previousText: string, currentText: string): string {
  if (!currentText) return ''
  if (!previousText) return currentText
  if (currentText.startsWith(previousText)) {
    return currentText.slice(previousText.length)
  }
  let i = 0
  const maxLen = Math.min(previousText.length, currentText.length)
  while (i < maxLen && previousText.charCodeAt(i) === currentText.charCodeAt(i)) {
    i++
  }
  return currentText.slice(i)
}

export function isChallengePage(info: {
  title?: string
  url?: string
  bodyText?: string
  hasTurnstile?: boolean
} = {}): boolean {
  if (info.hasTurnstile) return true
  const combined = `${info.title || ''}\n${info.url || ''}\n${(info.bodyText || '').slice(0, 2000)}`
  return CHALLENGE_TEXT_PATTERNS.some((re) => re.test(combined))
}

export function getAllowedProviderDomains(adapter: ProviderAdapter): string[] {
  const domains = new Set<string>()
  for (const candidate of [adapter.url, adapter.newChatUrl]) {
    if (!candidate) continue
    try {
      domains.add(new URL(candidate).hostname.toLowerCase())
    } catch {}
  }
  for (const domain of adapter.allowedDomains || []) {
    if (domain && typeof domain === 'string') {
      domains.add(domain.trim().toLowerCase())
    }
  }
  return [...domains]
}

export function validateProviderUrl(adapter: ProviderAdapter, rawUrl: string): string {
  const input = String(rawUrl || '').trim()
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    throw new Error(`Invalid URL for ${adapter.id}: ${rawUrl}`)
  }
  const allowLocalCopilot = adapter.id === 'claude_code'
  const allowHttp = adapter.id === 'fixture' || allowLocalCopilot
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new Error(`Untrusted URL scheme for ${adapter.id}: ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Credentials in URL are not allowed for ${adapter.id}`)
  }
  if (allowLocalCopilot && (parsed.protocol !== 'http:' || parsed.port !== '8766')) {
    throw new Error(`Custom port is not allowed for ${adapter.id}`)
  }
  if (adapter.id !== 'fixture' && !allowLocalCopilot && parsed.port) {
    throw new Error(`Custom port is not allowed for ${adapter.id}`)
  }
  const host = parsed.hostname.toLowerCase()
  const allowed = new Set(getAllowedProviderDomains(adapter))
  if (!allowed.has(host)) {
    throw new Error(
      `Untrusted origin for ${adapter.id}: ${parsed.origin} (allowed: ${[...allowed].join(', ')})`,
    )
  }
  return parsed.toString()
}
