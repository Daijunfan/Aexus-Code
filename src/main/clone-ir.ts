import { escapeRegExp } from '../shared/text'
import { summarize } from '../shared/transcript'
import type { Block, Item } from '../shared/types'

export type WorkspaceMemoryFile = { relativePath: string; content: string }

export type CanonicalActionKind =
  | 'file_read'
  | 'file_edit'
  | 'file_write'
  | 'file_search'
  | 'file_list'
  | 'command_run'
  | 'web_lookup'
  | 'plan_update'
  | 'aexus_capability'
  | 'delegate'
  | 'question'
  | 'other'

export type CanonicalToolAction = {
  kind: CanonicalActionKind
  summary: string
  ok: boolean
  outputSnippet?: string
}

export type CanonicalTurn = {
  index: number
  role: 'user' | 'assistant'
  text: string
  actions?: CanonicalToolAction[]
  attachments?: string[]
  createdAt?: number
}

export type CanonicalCloneContext = {
  version: 2
  clonedAt: number
  targetTitle: string
  targetCwd: string
  workspaceFilesAvailable: boolean
  turns: CanonicalTurn[]
  workspaceMemory: WorkspaceMemoryFile[]
  messageCount: number
  hasContent: boolean
}

export type NativeSeedTurn = {
  role: 'user' | 'assistant'
  text: string
  createdAt?: number
}

export type BuildCanonicalCloneContextParams = {
  clonedAt: number
  sourceCwd: string
  targetTitle: string
  targetCwd: string
  workspaceFilesAvailable: boolean
  items: readonly Item[]
  workspaceMemory: readonly WorkspaceMemoryFile[]
}

export const MAX_OUTPUT_SNIPPET_CHARS = 320
export const DEFAULT_NATIVE_SEED_MAX_CHARS = 120_000
export const DEFAULT_CONTINUITY_PROMPT_MAX_CHARS = 20_000

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted-private-key]'],
  [/\b(sk-ant-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[redacted-secret]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[redacted-token]'],
  [/(\b(?:AEXUS_BOT_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|DEEPSEEK_API_KEY|CLINE_API_KEY|GEMINI_API_KEY|API_KEY|SECRET_KEY|ACCESS_TOKEN)\s*[=:]\s*["']?)[^\s"']{8,}/gi, '$1[redacted]'],
  [/(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, '$1[redacted]$2'],
  [/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/g, '[image data omitted]'],
]

export function redactSecrets(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

export function wellFormedUtf16(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
}

export function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return wellFormedUtf16(text)
  if (maxChars < 80) return wellFormedUtf16(text.slice(0, Math.max(0, maxChars)))
  const head = Math.floor(maxChars * 0.65)
  const tail = Math.max(0, maxChars - head - 48)
  return wellFormedUtf16(
    `${text.slice(0, head)}\n… [${text.length - head - tail} chars omitted] …\n${tail > 0 ? text.slice(-tail) : ''}`,
  )
}

function normalizeRootPath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  // Keep drive root like C:\ intact check, otherwise strip trailing slashes.
  return trimmed.replace(/[\\/]+$/, '')
}

function isRewritableWorkspaceRoot(normalized: string): boolean {
  if (!normalized || normalized.length < 3) return false
  if (normalized === '/' || normalized === '\\') return false
  if (/^[a-zA-Z]:$/.test(normalized)) return false
  // Require at least one separator inside (e.g. /Users/foo or C:\proj)
  return normalized.includes('/') || normalized.includes('\\')
}

/**
 * Safely rewrite occurrences of `sourceCwd` (both POSIX `/` and Windows `\` variants)
 * to workspace-relative paths (or `targetCwd` for bare root references), without
 * corrupting URLs or unrelated sibling paths.
 */
export function rewriteWorkspacePaths(
  text: string,
  sourceCwd: string,
  targetCwd: string,
  _workspaceFilesAvailable = true,
): string {
  if (!text) return text
  const normSource = normalizeRootPath(sourceCwd)
  if (!isRewritableWorkspaceRoot(normSource)) return text

  const normTarget = normalizeRootPath(targetCwd)
  const variants = new Set<string>([normSource])
  if (normSource.includes('\\')) variants.add(normSource.replaceAll('\\', '/'))
  if (normSource.includes('/') && /^[a-zA-Z]:\//.test(normSource)) {
    variants.add(normSource.replaceAll('/', '\\'))
  }

  let out = text
  for (const variant of variants) {
    const escaped = escapeRegExp(variant)
    // Match `variant` when not preceded by URL scheme (`://`) or path/word char.
    // Branch 1: followed by `/` or `\` + subpath -> rewrite to workspace-relative path (`""`).
    // Branch 2: bare workspace root (optionally with trailing slash) -> rewrite to `targetCwd` (or `.`).
    const re = new RegExp(
      `(?<![A-Za-z0-9_./\\\\:-]|://)${escaped}(?:([\\\\/])(?![\\s"'\\x60)\\]},;:]|$)|[\\\\/]?(?=$|[\\s"'\\x60)\\]},;:.]))`,
      'g',
    )
    out = out.replace(re, (match, subSep: string | undefined, offset: number, full: string) => {
      // Extra guard against URLs like `https://host/Users/foo` or `file:///Users/foo`.
      const before = full.slice(Math.max(0, offset - 32), offset)
      if (/:\/\/[^\s"'`]*$/.test(before)) return match
      if (subSep) return ''
      return normTarget || '.'
    })
  }
  return out
}

/**
 * Strip prior cloned-memory envelopes, Aexus context update headers, and
 * `<system-reminder>` blocks so chained clones (`A -> B -> C`) never stack nested boilerplate.
 */
export function stripNestedCloneBoilerplate(text: string): string {
  if (!text) return ''
  let out = text
  // Iteratively strip nested/repeated blocks.
  for (let pass = 0; pass < 4; pass++) {
    const prev = out
    out = out
      .replace(/\[Aexus Cloned Memory Context\][\s\S]*?\[End of Cloned Memory Context\]\s*/gi, '')
      .replace(/\[Prior Conversation Memory\][\s\S]*?\[End of Prior Conversation Memory\]\s*/gi, '')
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/gi, '')
      .replace(/\[Aexus context update\]\r?\n\{[^\n]*\}(?:\r?\n[^\n]*)?(?:\r?\n\r?\n|\s*$)/gi, '')
      .replace(/\[Aexus context update\]\r?\n[\s\S]*?(?=\r?\n\r?\n|$)\s*/gi, '')
    if (out === prev) break
  }
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

function cleanSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return wellFormedUtf16(collapsed)
  return wellFormedUtf16(collapsed.slice(0, Math.max(0, maxChars - 1)) + '…')
}

function normalizeToolKey(rawName: string): { key: string; detail: string; server?: string } {
  const trimmed = rawName.trim()
  // Handle Cline-style `tunnel__read_file: src/app.ts`
  const colonIdx = trimmed.indexOf(':')
  const head = colonIdx > 0 ? trimmed.slice(0, colonIdx).trim() : trimmed
  const detail = colonIdx > 0 ? trimmed.slice(colonIdx + 1).trim() : ''

  // Handle Claude MCP `mcp__<server>__<tool>`
  const mcpMatch = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/i.exec(head)
  if (mcpMatch) {
    const server = mcpMatch[1].toLowerCase()
    const tool = mcpMatch[2].toLowerCase()
    return { key: tool, detail, server }
  }

  // Handle Pi/Cline `tunnel__<tool>`
  if (/^tunnel__/i.test(head)) {
    return { key: head.slice('tunnel__'.length).toLowerCase(), detail, server: 'tunnel' }
  }

  // Handle `aexus-bot_<tool>` or `aexus_bot_<tool>`
  if (/^aexus[-_]bot[-_]/i.test(head)) {
    return { key: head.toLowerCase().replaceAll('-', '_'), detail, server: 'aexus_bot' }
  }

  return { key: head.toLowerCase().replace(/[\s-]+/g, '_'), detail }
}

function extractPathFromInput(
  input: Record<string, unknown>,
  detail: string,
  sourceCwd: string,
  targetCwd: string,
  workspaceFilesAvailable: boolean,
): string {
  let raw = firstString(input, [
    'file_path',
    'filePath',
    'path',
    'target_file',
    'targetFile',
    'filename',
    'file',
    'notebook_path',
    'directory',
    'dir',
    'folder',
  ])
  if (!raw && Array.isArray(input.paths) && typeof input.paths[0] === 'string') {
    raw = input.paths[0].trim()
  }
  if (!raw && Array.isArray(input.changes) && input.changes.length > 0) {
    const first = asRecord(input.changes[0])
    raw = firstString(first, ['path', 'file_path', 'file'])
  }
  if (!raw && detail) raw = detail
  if (!raw) return ''
  return cleanSingleLine(
    rewriteWorkspacePaths(redactSecrets(raw), sourceCwd, targetCwd, workspaceFilesAvailable),
    110,
  )
}

function buildOutputSnippet(
  result: string | undefined,
  ok: boolean,
  sourceCwd: string,
  targetCwd: string,
  workspaceFilesAvailable: boolean,
): string | undefined {
  if (!result || !result.trim()) return undefined
  const cleaned = rewriteWorkspacePaths(
    stripNestedCloneBoilerplate(redactSecrets(result)),
    sourceCwd,
    targetCwd,
    workspaceFilesAvailable,
  )
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!cleaned) return undefined
  // Omit trivial noise on successful calls, but always preserve errors.
  if (ok && /^(?:ok|done|success|true|updated|saved|\{\s*\})$/i.test(cleaned)) return undefined
  return truncateChars(cleaned, MAX_OUTPUT_SNIPPET_CHARS)
}

/**
 * Convert any engine's tool block into a 100% engine-neutral canonical semantic action.
 * Never emits vendor-specific tool names (Bash, MultiEdit, TodoWrite, exec_command,
 * apply_patch, replace_in_file, mcp__tunnel__*, etc.).
 */
export function canonicalizeToolAction(
  block: Extract<Block, { kind: 'tool' }>,
  sourceCwd: string,
  targetCwd: string,
  workspaceFilesAvailable = true,
): CanonicalToolAction {
  const ok = !block.isError
  const input = asRecord(block.input)
  const { key, detail, server } = normalizeToolKey(block.name || '')
  const rw = (s: string) =>
    rewriteWorkspacePaths(redactSecrets(s), sourceCwd, targetCwd, workspaceFilesAvailable)

  const outputSnippet = buildOutputSnippet(
    block.result,
    ok,
    sourceCwd,
    targetCwd,
    workspaceFilesAvailable,
  )

  const filePath = extractPathFromInput(input, detail, sourceCwd, targetCwd, workspaceFilesAvailable)

  // 1. Aexus Bot platform capabilities
  if (
    server === 'aexus_bot' ||
    key.startsWith('aexus_bot_') ||
    (key === 'mcp_tool_call' && String(input.server ?? input.tool ?? '').toLowerCase().includes('aexus'))
  ) {
    if (key.includes('documentation') || key.includes('docs')) {
      const topic = cleanSingleLine(rw(firstString(input, ['topic', 'query', 'section', 'path']) || detail), 80)
      return {
        kind: 'aexus_capability',
        summary: topic ? `Checked Aexus documentation: ${topic}` : 'Checked Aexus documentation',
        ok,
        ...(outputSnippet ? { outputSnippet } : {}),
      }
    }
    if (key.includes('discussion')) {
      const channel = cleanSingleLine(rw(firstString(input, ['channel', 'channelId', 'discussionId']) || detail), 60)
      return {
        kind: 'aexus_capability',
        summary: channel ? `Posted to discussion (${channel})` : 'Posted to discussion',
        ok,
        ...(outputSnippet ? { outputSnippet } : {}),
      }
    }
    const op = cleanSingleLine(
      rw(firstString(input, ['command', 'operation', 'action', 'method', 'endpoint', 'tool']) || detail),
      80,
    )
    return {
      kind: 'aexus_capability',
      summary: op ? `Used Aexus API: ${op}` : 'Used Aexus API',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 2. Command execution
  if (
    key === 'bash' ||
    key === 'powershell' ||
    key === 'shell' ||
    key === 'execute' ||
    key === 'execute_command' ||
    key === 'exec_command' ||
    key === 'command_execution' ||
    key === 'commandexecution' ||
    key === 'run_command' ||
    key === 'terminal'
  ) {
    const cmd = cleanSingleLine(
      rw(firstString(input, ['command', 'cmd', 'script', 'commandLine']) || detail),
      110,
    )
    return {
      kind: 'command_run',
      summary: cmd ? `Ran command: ${cmd}` : 'Ran command',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 3. File read / image view
  if (
    key === 'read' ||
    key === 'read_file' ||
    key === 'view_file' ||
    key === 'imageview' ||
    key === 'image_view' ||
    key === 'view_image'
  ) {
    const label = key.includes('image') ? 'Inspected image' : 'Read'
    return {
      kind: 'file_read',
      summary: filePath ? `${label} ${filePath}` : `${label} file`,
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 4. File write (create / overwrite)
  if (key === 'write' || key === 'write_file' || key === 'write_to_file' || key === 'create_file') {
    return {
      kind: 'file_write',
      summary: filePath ? `Wrote ${filePath}` : 'Wrote file',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 5. File edit / patch
  if (
    key === 'edit' ||
    key === 'edit_file' ||
    key === 'multiedit' ||
    key === 'multi_edit' ||
    key === 'notebookedit' ||
    key === 'notebook_edit' ||
    key === 'replace_in_file' ||
    key === 'file_change' ||
    key === 'filechange' ||
    key === 'apply_patch' ||
    key === 'patch'
  ) {
    return {
      kind: 'file_edit',
      summary: filePath ? `Updated ${filePath}` : 'Updated file',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 6. File / code search
  if (
    key === 'grep' ||
    key === 'glob' ||
    key === 'find' ||
    key === 'search' ||
    key === 'search_files' ||
    key === 'grep_search' ||
    key === 'find_by_name' ||
    key === 'ripgrep'
  ) {
    const query = cleanSingleLine(
      rw(firstString(input, ['pattern', 'query', 'regex', 'glob', 'keyword', 'name']) || detail),
      80,
    )
    const dir = extractPathFromInput(
      { path: input.path ?? input.directory ?? input.dir },
      '',
      sourceCwd,
      targetCwd,
      workspaceFilesAvailable,
    )
    const summary = query
      ? dir
        ? `Searched for "${query}" in ${dir}`
        : `Searched for "${query}"`
      : dir
        ? `Searched in ${dir}`
        : 'Searched files'
    return {
      kind: 'file_search',
      summary,
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 7. Directory listing / symbol listing
  if (
    key === 'ls' ||
    key === 'list' ||
    key === 'list_files' ||
    key === 'list_dir' ||
    key === 'list_code_definition_names'
  ) {
    const label = key === 'list_code_definition_names' ? 'Inspected symbols in' : 'Listed'
    return {
      kind: 'file_list',
      summary: filePath ? `${label} ${filePath}` : `${label} workspace`,
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 8. Web lookup / browser
  if (
    key === 'webfetch' ||
    key === 'web_fetch' ||
    key === 'websearch' ||
    key === 'web_search' ||
    key === 'search_web' ||
    key === 'fetch' ||
    key === 'browser_action'
  ) {
    const target = cleanSingleLine(
      rw(firstString(input, ['url', 'query', 'q', 'search_term', 'action']) || detail),
      100,
    )
    return {
      kind: 'web_lookup',
      summary: target ? `Looked up ${target}` : 'Looked up web resource',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 9. Plan / todo updates
  if (key === 'todowrite' || key === 'todo_write' || key === 'todoread' || key === 'todo_read' || key === 'update_plan') {
    const count = Array.isArray(input.todos) ? input.todos.length : Array.isArray(input.plan) ? input.plan.length : 0
    return {
      kind: 'plan_update',
      summary: count > 0 ? `Updated plan (${count} items)` : 'Updated plan',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 10. User question
  if (key === 'askuserquestion' || key === 'ask_user_question' || key === 'ask_followup_question' || key === 'question') {
    const q = cleanSingleLine(rw(firstString(input, ['question', 'prompt', 'message']) || detail), 100)
    return {
      kind: 'question',
      summary: q ? `Asked user: ${q}` : 'Asked user a question',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 11. Delegation / sub-task / skill
  if (
    key === 'agent' ||
    key === 'task' ||
    key === 'skill' ||
    key === 'collabagenttoolcall' ||
    key === 'collab_agent_tool_call' ||
    key === 'subagentactivity' ||
    key === 'sub_agent_activity'
  ) {
    const desc = cleanSingleLine(
      rw(firstString(input, ['description', 'skill', 'name', 'task', 'prompt']) || detail),
      90,
    )
    return {
      kind: 'delegate',
      summary: desc ? `Delegated task: ${desc}` : 'Delegated sub-task',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  // 12. Neutral fallback (never leak vendor tool names, engine names, or mcp__/tunnel__ prefixes)
  if (key === 'enterworktree' || key === 'enter_worktree') {
    return { kind: 'other', summary: 'Entered isolated worktree', ok, ...(outputSnippet ? { outputSnippet } : {}) }
  }
  if (key === 'exitworktree' || key === 'exit_worktree') {
    return { kind: 'other', summary: 'Exited isolated worktree', ok, ...(outputSnippet ? { outputSnippet } : {}) }
  }
  if (key === 'imagegeneration' || key === 'image_generation') {
    return { kind: 'other', summary: 'Generated image', ok, ...(outputSnippet ? { outputSnippet } : {}) }
  }
  if (key === 'attempt_completion') {
    return { kind: 'other', summary: 'Completed task', ok, ...(outputSnippet ? { outputSnippet } : {}) }
  }
  if (key === 'lsp') {
    return {
      kind: 'file_search',
      summary: filePath ? `Analyzed code symbols in ${filePath}` : 'Analyzed code symbols',
      ok,
      ...(outputSnippet ? { outputSnippet } : {}),
    }
  }

  const argSummary = cleanSingleLine(rw(summarize(input) || detail), 90)
  return {
    kind: 'other',
    summary: argSummary ? `Performed action: ${argSummary}` : 'Performed workspace action',
    ok,
    ...(outputSnippet ? { outputSnippet } : {}),
  }
}

function extractThinkingTakeaway(
  thinkingTexts: readonly string[],
  sourceCwd: string,
  targetCwd: string,
  workspaceFilesAvailable: boolean,
): string {
  const combined = thinkingTexts
    .map((t) => rewriteWorkspacePaths(stripNestedCloneBoilerplate(redactSecrets(t)), sourceCwd, targetCwd, workspaceFilesAvailable))
    .filter(Boolean)
    .join('\n')
    .trim()
  if (!combined) return ''
  // Take the most conclusive tail/lines (up to 280 chars).
  const lines = combined
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const tail = lines.slice(-3).join(' ')
  return cleanSingleLine(tail || combined, 280)
}

/**
 * Build the canonical, engine-agnostic intermediate representation (IR) from
 * sanitized transcript items and workspace memory files.
 * Merges consecutive same-role fragments so turns alternate cleanly.
 */
export function buildCanonicalCloneContext(params: BuildCanonicalCloneContextParams): CanonicalCloneContext {
  const {
    clonedAt,
    sourceCwd,
    targetTitle,
    targetCwd,
    workspaceFilesAvailable,
    items,
    workspaceMemory: rawMemory,
  } = params

  const rw = (s: string) =>
    rewriteWorkspacePaths(s, sourceCwd, targetCwd, workspaceFilesAvailable)

  const workspaceMemory: WorkspaceMemoryFile[] = rawMemory
    .map((file) => ({
      relativePath: file.relativePath,
      content: wellFormedUtf16(rw(stripNestedCloneBoilerplate(redactSecrets(file.content)))).trim(),
    }))
    .filter((file) => file.content.length > 0)

  const rawTurns: Array<Omit<CanonicalTurn, 'index'>> = []

  for (const item of items) {
    if (item.role === 'notice') continue

    if (item.role === 'user') {
      const parts: string[] = []
      if (item.reply?.text?.trim()) {
        const replyLine = cleanSingleLine(rw(stripNestedCloneBoilerplate(redactSecrets(item.reply.text))), 180)
        if (replyLine) parts.push(`> [In reply to earlier message]: ${replyLine}`)
      }
      const cleanText = wellFormedUtf16(rw(stripNestedCloneBoilerplate(redactSecrets(item.text))))
      if (cleanText) parts.push(cleanText)

      const attachments: string[] = []
      for (const img of item.images ?? []) {
        const rewritten = cleanSingleLine(rw(redactSecrets(img)), 140)
        if (rewritten) attachments.push(`Image: ${rewritten}`)
      }
      for (const file of item.files ?? []) {
        const rewritten = cleanSingleLine(rw(redactSecrets(file.path)), 140)
        if (rewritten) attachments.push(`File: ${file.name} (${rewritten})`)
      }

      const text = parts.join('\n').trim()
      if (!text && attachments.length === 0) continue

      rawTurns.push({
        role: 'user',
        text,
        ...(attachments.length ? { attachments } : {}),
        ...(item.createdAt ? { createdAt: item.createdAt } : {}),
      })
      continue
    }

    // Assistant item
    const textParts: string[] = []
    const thinkingParts: string[] = []
    const actions: CanonicalToolAction[] = []

    for (const block of item.blocks) {
      if (block.kind === 'text') {
        const clean = wellFormedUtf16(rw(stripNestedCloneBoilerplate(redactSecrets(block.text))))
        if (clean) textParts.push(clean)
      } else if (block.kind === 'thinking') {
        if (block.text.trim()) thinkingParts.push(block.text)
      } else if (block.kind === 'tool') {
        actions.push(canonicalizeToolAction(block, sourceCwd, targetCwd, workspaceFilesAvailable))
      }
    }

    let text = textParts.join('\n\n').trim()
    if (text.length < 40 && thinkingParts.length > 0) {
      const takeaway = extractThinkingTakeaway(thinkingParts, sourceCwd, targetCwd, workspaceFilesAvailable)
      if (takeaway) {
        text = text ? `${text}\n(${takeaway})` : takeaway
      }
    }

    if (!text && actions.length === 0) continue

    rawTurns.push({
      role: 'assistant',
      text,
      ...(actions.length ? { actions } : {}),
      ...(item.createdAt ? { createdAt: item.createdAt } : {}),
    })
  }

  // Merge consecutive same-role fragments so synthesized turns alternate cleanly.
  const merged: CanonicalTurn[] = []
  for (const turn of rawTurns) {
    const prev = merged[merged.length - 1]
    if (prev && prev.role === turn.role) {
      if (turn.text) {
        prev.text = prev.text ? `${prev.text}\n\n${turn.text}` : turn.text
      }
      if (turn.actions?.length) {
        prev.actions = [...(prev.actions ?? []), ...turn.actions]
      }
      if (turn.attachments?.length) {
        prev.attachments = [...(prev.attachments ?? []), ...turn.attachments]
      }
      if (turn.createdAt) {
        prev.createdAt = turn.createdAt
      }
    } else {
      merged.push({
        index: merged.length,
        ...turn,
      })
    }
  }

  const messageCount = merged.length
  const hasContent = messageCount > 0 || workspaceMemory.length > 0

  return {
    version: 2,
    clonedAt,
    targetTitle,
    targetCwd,
    workspaceFilesAvailable,
    turns: merged,
    workspaceMemory,
    messageCount,
    hasContent,
  }
}

function formatActionBrief(action: CanonicalToolAction, includeSnippet: boolean): string {
  const prefix = action.ok ? '' : 'Failed: '
  let line = `${prefix}${action.summary}`
  if (includeSnippet && action.outputSnippet) {
    const shouldAttach =
      !action.ok ||
      action.kind === 'command_run' ||
      action.kind === 'web_lookup' ||
      action.kind === 'aexus_capability'
    if (shouldAttach) {
      const compact = cleanSingleLine(action.outputSnippet, 140)
      if (compact) line += ` — ${compact}`
    }
  }
  return line
}

function renderTurnTextForSeed(turn: CanonicalTurn, maxTurnChars: number): string {
  if (turn.role === 'user') {
    const parts: string[] = []
    if (turn.text) parts.push(turn.text)
    if (turn.attachments?.length) {
      parts.push(`[Attachments: ${turn.attachments.join('; ')}]`)
    }
    return truncateChars(parts.join('\n'), maxTurnChars)
  }

  const parts: string[] = []
  if (turn.text) parts.push(turn.text)
  if (turn.actions?.length) {
    const shown = turn.actions.slice(0, 10).map((a) => formatActionBrief(a, true))
    const extra = turn.actions.length > 10 ? `; +${turn.actions.length - 10} more actions` : ''
    parts.push(`[Completed: ${shown.join('; ')}${extra}]`)
  }
  return truncateChars(parts.join('\n\n') || 'Done.', maxTurnChars)
}

function normalizeAlternatingSeedTurns(turns: readonly NativeSeedTurn[]): NativeSeedTurn[] {
  const merged: NativeSeedTurn[] = []
  for (const turn of turns) {
    const text = wellFormedUtf16(turn.text).trim()
    if (!text) continue
    const prev = merged[merged.length - 1]
    if (prev && prev.role === turn.role) {
      prev.text = `${prev.text}\n\n${text}`
      if (turn.createdAt) prev.createdAt = turn.createdAt
    } else {
      merged.push({ role: turn.role, text, ...(turn.createdAt ? { createdAt: turn.createdAt } : {}) })
    }
  }
  if (merged.length > 0 && merged[0].role === 'assistant') {
    merged.unshift({
      role: 'user',
      text: 'Continue with the current project context.',
      ...(merged[0].createdAt ? { createdAt: Math.max(0, merged[0].createdAt - 1000) } : {}),
    })
  }
  return merged
}

/**
 * Render pure natural alternating `user`/`assistant` turns suitable for writing
 * directly into Claude, Codex, or Pi native JSONL session files.
 * Contains zero vendor tool names and zero mention of cloning or engine switching.
 */
export function renderNativeSeedTurns(
  ir: CanonicalCloneContext,
  maxTotalChars = DEFAULT_NATIVE_SEED_MAX_CHARS,
): NativeSeedTurn[] {
  if (!ir.hasContent || maxTotalChars <= 0) return []

  const prefixTurns: NativeSeedTurn[] = []
  let remainingBudget = maxTotalChars

  if (ir.workspaceMemory.length > 0) {
    const memoryBudget = Math.min(16_000, Math.floor(maxTotalChars * 0.25))
    const sections: string[] = ['Here are the workspace notes and project conventions to keep in mind:']
    let used = sections[0].length
    for (const file of ir.workspaceMemory) {
      const entry = `### ${file.relativePath}\n${file.content}`
      if (used + entry.length + 2 > memoryBudget) {
        const room = Math.max(0, memoryBudget - used - 2)
        if (room >= 120) {
          sections.push(truncateChars(entry, room))
          used += room
        }
        break
      }
      sections.push(entry)
      used += entry.length + 2
    }
    const memUserText = sections.join('\n\n')
    const memAssistantText = 'Understood. I will follow these workspace conventions.'
    prefixTurns.push(
      { role: 'user', text: memUserText, createdAt: ir.clonedAt },
      { role: 'assistant', text: memAssistantText, createdAt: ir.clonedAt },
    )
    remainingBudget = Math.max(2000, remainingBudget - memUserText.length - memAssistantText.length)
  }

  const perTurnCap = Math.min(12_000, Math.max(1500, Math.floor(remainingBudget / Math.max(1, Math.min(ir.turns.length, 6)))))
  const renderedConv: NativeSeedTurn[] = ir.turns.map((turn) => ({
    role: turn.role,
    text: renderTurnTextForSeed(turn, perTurnCap),
    ...(turn.createdAt ? { createdAt: turn.createdAt } : {}),
  }))

  const totalConvChars = renderedConv.reduce((sum, t) => sum + t.text.length, 0)
  if (totalConvChars <= remainingBudget) {
    return normalizeAlternatingSeedTurns([...prefixTurns, ...renderedConv])
  }

  // Keep opening turns (up to 2) and as many most-recent turns as fit within budget.
  const opening = renderedConv.slice(0, Math.min(2, renderedConv.length))
  const openingChars = opening.reduce((sum, t) => sum + t.text.length, 0)
  const tailBudget = Math.max(1000, remainingBudget - openingChars)

  const recent: NativeSeedTurn[] = []
  let recentChars = 0
  for (let i = renderedConv.length - 1; i >= opening.length; i--) {
    const candidate = renderedConv[i]
    if (recent.length > 0 && recentChars + candidate.text.length > tailBudget) break
    const bounded =
      candidate.text.length > tailBudget
        ? { ...candidate, text: truncateChars(candidate.text, tailBudget) }
        : candidate
    recent.unshift(bounded)
    recentChars += bounded.text.length
  }

  return normalizeAlternatingSeedTurns([...prefixTurns, ...opening, ...recent])
}

function formatTurnForContinuity(turn: CanonicalTurn, maxChars: number): string {
  const label = turn.role === 'user' ? 'User' : 'Assistant'
  const parts: string[] = []
  if (turn.text) parts.push(turn.text)
  if (turn.attachments?.length) {
    parts.push(`[Attachments: ${turn.attachments.join('; ')}]`)
  }
  if (turn.actions?.length) {
    const shown = turn.actions.slice(0, 10).map((a) => formatActionBrief(a, true))
    const extra = turn.actions.length > 10 ? `; +${turn.actions.length - 10} more` : ''
    parts.push(`[Actions: ${shown.join('; ')}${extra}]`)
  }
  return `[${label} #${turn.index + 1}]\n${truncateChars(parts.join('\n') || '(no text)', maxChars)}`
}

function buildCanonicalDigest(ir: CanonicalCloneContext): string {
  const activities: string[] = []
  const seen = new Set<string>()
  for (const turn of ir.turns) {
    for (const att of turn.attachments ?? []) {
      if (!seen.has(att)) {
        seen.add(att)
        activities.push(att)
      }
    }
    for (const action of turn.actions ?? []) {
      const line = formatActionBrief(action, false)
      if (!seen.has(line)) {
        seen.add(line)
        activities.push(line)
      }
    }
  }
  const sections: string[] = []
  if (activities.length) {
    sections.push('Key prior workspace activity:\n' + activities.slice(-20).map((l) => `- ${l}`).join('\n'))
  }
  if (ir.workspaceMemory.length) {
    const excerpts = ir.workspaceMemory.map(
      (file) => `File \`${file.relativePath}\`:\n${truncateChars(file.content, 700)}`,
    )
    sections.push('Workspace notes:\n' + excerpts.join('\n\n'))
  }
  return sections.join('\n\n')
}

/**
 * Render a zero-seam first-turn continuity prompt for ACP engines and as an
 * automatic fallback if native resume ever fails.
 * Never mentions "cloned", source engine, source host, or switching engines.
 */
export function renderSeamlessContinuityPrompt(
  ir: CanonicalCloneContext,
  archiveDir?: string,
  maxChars = DEFAULT_CONTINUITY_PROMPT_MAX_CHARS,
): string {
  if (!ir.hasContent) return ''

  const workspaceLine = ir.workspaceFilesAvailable
    ? 'The workspace files referenced below are present in your current directory.'
    : 'Inspect your current workspace directory before modifying files, as only the prior conversation memory below is preloaded.'

  const archiveLine = archiveDir
    ? `Detailed earlier history is also saved at \`${archiveDir}/context.md\` if you need to check full outputs.`
    : ''

  const header = [
    '[Prior Conversation Memory]',
    `Continue seamlessly as the same ongoing assistant "${ir.targetTitle}" in workspace ${ir.targetCwd}.`,
    workspaceLine,
    ...(archiveLine ? [archiveLine] : []),
    'Continue naturally using your available tools and environment without mentioning memory transfer, session transitions, or tool differences unless explicitly asked. Always follow the current turn’s message source and routing rules.',
  ].join('\n')

  const footer = '[End of Prior Conversation Memory]'
  const remainingForBody = Math.max(1000, maxChars - header.length - footer.length - 8)

  const allFormatted = ir.turns.map((turn) => formatTurnForContinuity(turn, 4000))
  const fullJoined = allFormatted.join('\n\n')

  let body: string
  if (fullJoined.length <= remainingForBody && ir.workspaceMemory.length === 0) {
    body = fullJoined
  } else if (fullJoined.length + 1200 <= remainingForBody && ir.workspaceMemory.length > 0) {
    const memOnly = ir.workspaceMemory
      .map((file) => `File \`${file.relativePath}\`:\n${truncateChars(file.content, 700)}`)
      .join('\n\n')
    const memSection = memOnly ? truncateChars(`Workspace notes:\n${memOnly}`, 2500) : ''
    body = [memSection, fullJoined].filter(Boolean).join('\n\n')
  } else {
    const openingTurns = ir.turns.slice(0, Math.min(2, ir.turns.length))
    const openingText = openingTurns.length
      ? 'Opening context:\n' +
        truncateChars(openingTurns.map((t) => formatTurnForContinuity(t, 1000)).join('\n\n'), 2000)
      : ''
    const digestRaw = buildCanonicalDigest(ir)
    const digestText = digestRaw ? truncateChars(digestRaw, 2500) : ''

    const fixedUsed = openingText.length + digestText.length + 200
    const recentBudget = Math.max(1500, remainingForBody - fixedUsed)
    const recentParts: string[] = []
    let recentUsed = 0
    for (let i = ir.turns.length - 1; i >= openingTurns.length; i--) {
      const formatted = formatTurnForContinuity(ir.turns[i], 4000)
      if (recentParts.length > 0 && recentUsed + formatted.length + 2 > recentBudget) break
      const piece = formatted.length > recentBudget ? truncateChars(formatted, recentBudget) : formatted
      recentParts.unshift(piece)
      recentUsed += piece.length + 2
    }
    const omitted = Math.max(0, ir.turns.length - openingTurns.length - recentParts.length)
    const omittedLine =
      omitted > 0
        ? `[... ${omitted} earlier turns omitted${archiveDir ? `; see \`${archiveDir}/context.md\` for full history` : ''} ...]`
        : ''

    body = [
      openingText,
      digestText,
      omittedLine,
      recentParts.length ? 'Recent conversation:\n' + recentParts.join('\n\n') : '',
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  return truncateChars(`${header}\n\n${body}\n${footer}`, maxChars)
}
