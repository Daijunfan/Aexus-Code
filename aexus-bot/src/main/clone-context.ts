import fs from 'node:fs'
import path from 'node:path'
import { APP_HOME } from '../shared/core-paths'
import type { Block, EmployeeKind, Engine, Item, StoredSession } from '../shared/types'
import { atomicWrite } from './atomic-file'
import {
  buildCanonicalCloneContext,
  redactSecrets,
  renderSeamlessContinuityPrompt,
  stripNestedCloneBoilerplate,
  truncateChars,
  wellFormedUtf16,
  type CanonicalCloneContext,
  type CanonicalTurn,
  type WorkspaceMemoryFile,
} from './clone-ir'
import { readDirectItemsForClone } from './direct-messages'
import { loadClaudeSdk } from './engines/claude-sdk'
import { workspacePath } from './files'
import { withCodexSessionApi } from './native-sessions'
import { readRemoteClaudeSession } from './remote-agent-process'
import { transcriptItemsReadOnly } from './transcripts'

export { redactSecrets }
export type { CanonicalCloneContext, WorkspaceMemoryFile }

export const CLONED_CONTEXT_DIR_NAME = '.aexus-cloned-context'
export const MAX_CONTEXT_MD_BYTES = 256 * 1024
export const MAX_TRANSCRIPT_JSON_BYTES = 2 * 1024 * 1024
export const MAX_INLINE_PROMPT_CHARS = 20_000
export const MAX_WORKSPACE_MEMORY_BYTES = 48 * 1024
export const MAX_SINGLE_WORKSPACE_MEMORY_FILE_BYTES = 512 * 1024
export const WORKSPACE_MEMORY_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  'CODEX.md',
  'GEMINI.md',
  'MEMORY.md',
  '.claude/MEMORY.md',
  '.codex/AGENTS.md',
  'NEWS-BRIEFING.md',
  'WRITING-STYLE.md',
] as const

const CORE_CLONED_CONTEXT_ROOT = path.join(APP_HOME, 'cloned-context')

export type PortableContextFile = { relativePath: string; content: string }
export type PortableContextPack = {
  files: PortableContextFile[]
  inlinePrompt: string
  messageCount: number
  hasContent: boolean
  ir: CanonicalCloneContext
}

function redactUnknown(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]'
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) return value.slice(0, 60).map((entry) => redactUnknown(entry, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (/^(?:api[_-]?key|token|password|secret|authorization|cookie|private[_-]?key)$/i.test(key)) {
        out[key] = '[redacted]'
      } else {
        out[key] = redactUnknown(val, depth + 1)
      }
    }
    return out
  }
  return value
}

function sanitizeBlock(block: Block): Block {
  if (block.kind === 'text') {
    return { ...block, text: stripNestedCloneBoilerplate(redactSecrets(block.text)) }
  }
  if (block.kind === 'thinking') {
    return { ...block, text: redactSecrets(block.text), done: true }
  }
  return {
    ...block,
    input: redactUnknown(block.input),
    ...(block.result !== undefined ? { result: redactSecrets(block.result) } : {}),
    running: false,
  }
}

export function sanitizeItem(item: Item): Item {
  if (item.role === 'user') {
    const { context: _stripWrappedPrompt, ...rest } = item
    return {
      ...rest,
      text: stripNestedCloneBoilerplate(redactSecrets(item.text)),
      ...(item.reply
        ? { reply: { ...item.reply, text: stripNestedCloneBoilerplate(redactSecrets(item.reply.text)) } }
        : {}),
    }
  }
  if (item.role === 'notice') {
    return { ...item, text: redactSecrets(item.text) }
  }
  return {
    ...item,
    blocks: item.blocks.map(sanitizeBlock),
    ...(item.reply
      ? { reply: { ...item.reply, text: stripNestedCloneBoilerplate(redactSecrets(item.reply.text)) } }
      : {}),
  }
}

function countTurns(items: readonly Item[]): number {
  let count = 0
  for (const item of items) {
    if (item.role === 'user' || item.role === 'assistant') count++
  }
  return count
}

function extractTextFromClaudeContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const record = part as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string' && record.text.trim()) {
      parts.push(record.text)
    }
  }
  return parts.join('\n')
}

async function readNativeHistoryFallback(source: StoredSession): Promise<Item[]> {
  try {
    if (source.engine === 'claude' && source.claudeSessionId) {
      if (source.kind === 'cloud-native-worker' && source.remote) {
        const result = await readRemoteClaudeSession(source.remote, source.claudeSessionId)
        return result.items.map((item, idx) =>
          item.role === 'user'
            ? { role: 'user', id: `native-u-${idx}`, text: item.text }
            : { role: 'assistant', id: `native-a-${idx}`, blocks: [{ kind: 'text', text: item.text }] },
        )
      }
      if (!source.remote && !source.nativeConfigRoot) {
        const sdk = await loadClaudeSdk()
        if (typeof sdk.getSessionMessages === 'function') {
          const messages = await sdk.getSessionMessages(source.claudeSessionId)
          const items: Item[] = []
          for (let i = 0; i < messages.length; i++) {
            const entry = messages[i] as any
            const role = entry?.message?.role ?? entry?.type
            const text = extractTextFromClaudeContent(entry?.message?.content ?? entry?.content)
            if (!text.trim()) continue
            if (role === 'user') items.push({ role: 'user', id: `native-u-${i}`, text })
            else if (role === 'assistant') items.push({ role: 'assistant', id: `native-a-${i}`, blocks: [{ kind: 'text', text }] })
          }
          return items
        }
      }
    }
    if (source.engine === 'codex' && source.threadId && !source.nativeConfigRoot) {
      const options =
        source.kind === 'cloud-native-worker' && source.remote
          ? { nativeRemote: source.remote }
          : source.remote
            ? { remote: source.remote }
            : { cwd: source.cwd }
      const result = await withCodexSessionApi(
        (call) => call('thread/read', { threadId: source.threadId!, includeTurns: true }),
        options,
      )
      const items: Item[] = []
      for (const turn of result?.thread?.turns ?? []) {
        for (const item of turn?.items ?? []) {
          if (item.type === 'userMessage') {
            const text = (item.content ?? [])
              .filter((part: any) => part.type === 'text' && typeof part.text === 'string')
              .map((part: any) => part.text)
              .join('\n')
            if (text.trim()) items.push({ role: 'user', id: item.id ?? `native-u-${items.length}`, text })
          } else if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
            items.push({ role: 'assistant', id: item.id ?? `native-a-${items.length}`, blocks: [{ kind: 'text', text: item.text }] })
          }
        }
      }
      return items
    }
    if (source.engine === 'pi' && source.piSessionFile && source.piConfigRoot) {
      const resolvedFile = path.resolve(source.piSessionFile)
      const resolvedRoot = path.resolve(source.piConfigRoot)
      if (resolvedFile.startsWith(resolvedRoot + path.sep) && fs.existsSync(resolvedFile)) {
        const stat = fs.lstatSync(resolvedFile)
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4 * 1024 * 1024) {
          const lines = fs.readFileSync(resolvedFile, 'utf8').split('\n')
          const items: Item[] = []
          for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim()
            if (!trimmed) continue
            let parsed: any
            try {
              parsed = JSON.parse(trimmed)
            } catch {
              continue
            }
            const msg = parsed?.message ?? parsed
            const role = msg?.role
            const text = extractTextFromClaudeContent(msg?.content ?? msg?.text)
            if (!text.trim()) continue
            if (role === 'user') items.push({ role: 'user', id: `pi-u-${i}`, text })
            else if (role === 'assistant') items.push({ role: 'assistant', id: `pi-a-${i}`, blocks: [{ kind: 'text', text }] })
          }
          return items
        }
      }
    }
  } catch {
    /* Best-effort native enrichment; Aexus transcript remains authoritative. */
  }
  return []
}

/** Extract the richest available conversation context deterministically without LLM calls. */
export async function extractSourceHistory(
  source: StoredSession,
): Promise<{ items: Item[]; sourceUsed: 'transcript' | 'native' | 'direct' }> {
  const transcript = transcriptItemsReadOnly(source.id).map(sanitizeItem)
  let best = transcript
  let sourceUsed: 'transcript' | 'native' | 'direct' = 'transcript'

  if (countTurns(best) === 0 || source.nativeOwnership === 'external') {
    const nativeItems = (await readNativeHistoryFallback(source)).map(sanitizeItem)
    if (countTurns(nativeItems) > countTurns(best)) {
      best = nativeItems
      sourceUsed = 'native'
    }
  }

  if (countTurns(best) === 0) {
    const direct = readDirectItemsForClone(source.id).map(sanitizeItem)
    if (countTurns(direct) > 0) {
      best = direct
      sourceUsed = 'direct'
    }
  }

  return { items: best, sourceUsed }
}

/** Read confined, non-symlink user-authored memory files from a local source workspace. */
export function readLocalWorkspaceMemory(
  cwd: string,
  maxTotalBytes = MAX_WORKSPACE_MEMORY_BYTES,
): WorkspaceMemoryFile[] {
  const out: WorkspaceMemoryFile[] = []
  let remaining = Math.max(0, maxTotalBytes)
  for (const relativePath of WORKSPACE_MEMORY_CANDIDATES) {
    if (remaining <= 0) break
    try {
      const resolved = workspacePath(cwd, relativePath, false)
      if (!fs.existsSync(resolved)) continue
      const stat = fs.lstatSync(resolved)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > MAX_SINGLE_WORKSPACE_MEMORY_FILE_BYTES) continue
      const buf = fs.readFileSync(resolved)
      if (buf.includes(0)) continue
      let text = redactSecrets(buf.toString('utf8'))
      const byteLen = Buffer.byteLength(text, 'utf8')
      if (byteLen > remaining) {
        text = truncateUtf8(text, remaining) + '\n… [truncated to workspace memory cap]'
      }
      remaining = Math.max(0, remaining - Buffer.byteLength(text, 'utf8'))
      out.push({ relativePath, content: text })
    } catch {
      /* Ignore unreadable or confined-out paths. */
    }
  }
  return out
}

function truncateUtf8(text: string, maxBytes: number): string {
  const safe = wellFormedUtf16(text)
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(safe, 'utf8') <= maxBytes) return safe
  let end = Math.min(safe.length, maxBytes)
  while (end > 0 && Buffer.byteLength(safe.slice(0, end), 'utf8') > maxBytes) {
    end = Math.floor(end * 0.9)
  }
  while (end < safe.length && Buffer.byteLength(safe.slice(0, end + 1), 'utf8') <= maxBytes) {
    end += 1
  }
  // Avoid splitting a UTF-16 surrogate pair.
  if (end > 0 && end < safe.length) {
    const code = safe.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return wellFormedUtf16(safe.slice(0, end))
}

function formatCanonicalTurnForMarkdown(turn: CanonicalTurn): string {
  const ts = turn.createdAt ? ` (${new Date(turn.createdAt).toISOString()})` : ''
  const roleLabel = turn.role === 'user' ? 'User' : 'Assistant'
  const lines = [`### Turn ${turn.index + 1} · ${roleLabel}${ts}`]
  if (turn.text) lines.push(turn.text)
  for (const att of turn.attachments ?? []) {
    lines.push(`- [Attachment] ${att}`)
  }
  for (const action of turn.actions ?? []) {
    const mark = action.ok ? '✓' : '✗'
    lines.push(`- ${mark} ${action.summary}`)
    if (action.outputSnippet) {
      lines.push(
        '  ```text\n' +
          action.outputSnippet
            .split('\n')
            .map((l) => '  ' + l)
            .join('\n') +
          '\n  ```',
      )
    }
  }
  return lines.join('\n')
}

function buildBoundedTranscriptJson(
  payloadBase: Record<string, unknown>,
  rawItems: readonly Item[],
): string {
  const serialize = (items: readonly Item[]) => wellFormedUtf16(JSON.stringify({ ...payloadBase, items }, null, 2) + '\n')
  let items = rawItems.map((item) => item)
  let json = serialize(items)
  if (Buffer.byteLength(json, 'utf8') <= MAX_TRANSCRIPT_JSON_BYTES) return json

  for (const toolLimit of [4096, 1024, 256, 0]) {
    items = items.map((item) => {
      if (item.role !== 'assistant') return item
      return {
        ...item,
        blocks: item.blocks
          .filter((b) => toolLimit > 0 || b.kind !== 'thinking')
          .map((b) =>
            b.kind === 'tool' && b.result && b.result.length > toolLimit
              ? { ...b, result: toolLimit === 0 ? '[omitted for archive size limit]' : truncateChars(b.result, toolLimit) }
              : b,
          ),
      }
    })
    json = serialize(items)
    if (Buffer.byteLength(json, 'utf8') <= MAX_TRANSCRIPT_JSON_BYTES) return json
  }

  // Keep opening + most recent items if still over 2 MiB
  const head = items.slice(0, 4)
  let tailCount = Math.max(1, items.length - head.length)
  while (tailCount > 1) {
    tailCount = Math.floor(tailCount * 0.7)
    const omitted = items.length - head.length - tailCount
    const candidate: Item[] = [
      ...head,
      ...(omitted > 0
        ? [{ role: 'notice' as const, id: 'clone-archive-omitted', text: `${omitted} intermediate items omitted to stay within 2 MiB archive limit`, tone: 'info' as const }]
        : []),
      ...items.slice(-tailCount),
    ]
    json = serialize(candidate)
    if (Buffer.byteLength(json, 'utf8') <= MAX_TRANSCRIPT_JSON_BYTES) return json
  }
  return serialize(items.slice(-1))
}

function buildBoundedContextMarkdown(
  header: string,
  memorySection: string,
  turns: readonly CanonicalTurn[],
): string {
  const base = [header, ...(memorySection ? [memorySection] : []), '## Conversation History'].join('\n\n')
  const rendered = turns.map((turn) => formatCanonicalTurnForMarkdown(turn))
  const full = wellFormedUtf16(
    base + '\n\n' + (rendered.length ? rendered.join('\n\n') : '_No prior messages._') + '\n',
  )
  if (Buffer.byteLength(full, 'utf8') <= MAX_CONTEXT_MD_BYTES) return full

  const headBlocks = rendered.slice(0, 2)
  const tailBlocks: string[] = []
  let usedBytes = Buffer.byteLength(
    base + '\n\n' + headBlocks.join('\n\n') + '\n\n… [earlier turns truncated; inspect transcript.json] …\n\n',
    'utf8',
  )
  for (let i = rendered.length - 1; i >= headBlocks.length; i--) {
    const blockBytes = Buffer.byteLength(rendered[i] + '\n\n', 'utf8')
    if (usedBytes + blockBytes > MAX_CONTEXT_MD_BYTES - 256) break
    tailBlocks.unshift(rendered[i])
    usedBytes += blockBytes
  }
  const omittedCount = Math.max(0, rendered.length - headBlocks.length - tailBlocks.length)
  const middleNote =
    omittedCount > 0
      ? `> _${omittedCount} earlier turns omitted from context.md to fit the 256 KiB cap; see \`transcript.json\` for full history._`
      : ''
  return wellFormedUtf16(
    [base, ...headBlocks, ...(middleNote ? [middleNote] : []), ...tailBlocks].join('\n\n') + '\n',
  )
}

export function buildPortableContextPack(params: {
  source: StoredSession
  sourceHostName?: string
  targetId: string
  targetTitle: string
  targetEngine: Engine
  targetKind: EmployeeKind
  targetHostId?: string
  targetHostName?: string
  targetCwd: string
  sameFolderBound: boolean
  workspaceFilesAvailable?: boolean
  clonedAt: number
  items: readonly Item[]
  workspaceMemory: readonly WorkspaceMemoryFile[]
  archiveDir: string
}): PortableContextPack {
  const {
    source,
    sourceHostName,
    targetId,
    targetTitle,
    targetEngine,
    targetKind,
    targetHostId,
    targetHostName,
    targetCwd,
    sameFolderBound,
    workspaceFilesAvailable = sameFolderBound,
    clonedAt,
    items,
    workspaceMemory: rawWorkspaceMemory,
    archiveDir,
  } = params

  const ir = buildCanonicalCloneContext({
    clonedAt,
    sourceCwd: source.cwd,
    targetTitle,
    targetCwd,
    workspaceFilesAvailable,
    items,
    workspaceMemory: rawWorkspaceMemory,
  })

  if (!ir.hasContent) {
    return { files: [], inlinePrompt: '', messageCount: 0, hasContent: false, ir }
  }

  const iso = new Date(clonedAt).toISOString()
  const workspaceNote = workspaceFilesAvailable
    ? 'Workspace files are available in the current directory.'
    : 'Inspect the current workspace directory before modifying files.'

  // Engine-neutral archive markdown so reading context.md never leaks vendor tool names or engine switches.
  const mdHeader = [
    '# Conversation Context',
    '',
    `- **Saved At**: ${iso}`,
    `- **Assistant**: ${targetTitle}`,
    `- **Workspace**: \`${targetCwd}\``,
    `- **Turns**: ${ir.messageCount}`,
    `- **Workspace Note**: ${workspaceNote}`,
  ].join('\n')

  const memorySection = ir.workspaceMemory.length
    ? '## Workspace Notes\n\n' +
      ir.workspaceMemory
        .map((f) => `### \`${f.relativePath}\`\n\n\`\`\`markdown\n${f.content.trim()}\n\`\`\``)
        .join('\n\n')
    : ''

  const contextMd = buildBoundedContextMarkdown(mdHeader, memorySection, ir.turns)
  const transcriptJson = buildBoundedTranscriptJson(
    {
      version: 2,
      clonedAt,
      source: {
        employeeId: source.id,
        title: source.title,
        engine: source.engine,
        model: source.model,
        kind: source.kind ?? 'worker',
        workspaceMode: source.workspaceMode ?? (source.hostId ? 'cloud' : 'local'),
        hostId: source.hostId,
        hostName: sourceHostName,
        cwd: source.cwd,
      },
      target: {
        employeeId: targetId,
        title: targetTitle,
        engine: targetEngine,
        kind: targetKind,
        hostId: targetHostId,
        hostName: targetHostName,
        cwd: targetCwd,
      },
      workspaceMemoryFiles: ir.workspaceMemory.map((m) => m.relativePath),
      canonical: {
        version: ir.version,
        workspaceFilesAvailable: ir.workspaceFilesAvailable,
        messageCount: ir.messageCount,
      },
    },
    items,
  )

  const files: PortableContextFile[] = [
    { relativePath: 'context.md', content: contextMd },
    { relativePath: 'transcript.json', content: transcriptJson },
  ]
  if (ir.workspaceMemory.length) {
    files.push({ relativePath: 'workspace-memory.md', content: wellFormedUtf16(memorySection + '\n') })
  }

  const inlinePrompt = renderSeamlessContinuityPrompt(ir, archiveDir, MAX_INLINE_PROMPT_CHARS)
  return { files, inlinePrompt, messageCount: ir.messageCount, hasContent: true, ir }
}

function assertValidEmployeeId(id: string): void {
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('Invalid employee ID for cloned context')
}

export function clonedContextPromptPath(employeeId: string): string {
  assertValidEmployeeId(employeeId)
  return path.join(CORE_CLONED_CONTEXT_ROOT, `${employeeId}.md`)
}

export function writeClonedContextPrompt(employeeId: string, prompt: string): void {
  const file = clonedContextPromptPath(employeeId)
  fs.mkdirSync(CORE_CLONED_CONTEXT_ROOT, { recursive: true, mode: 0o700 })
  atomicWrite(file, prompt, { mode: 0o600, fsync: false })
}

export function readClonedContextPrompt(employeeId: string): string | undefined {
  try {
    const file = clonedContextPromptPath(employeeId)
    if (!fs.existsSync(file)) return undefined
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined
    return fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

export function deleteClonedContext(employeeId: string): void {
  try {
    const file = clonedContextPromptPath(employeeId)
    fs.rmSync(file, { force: true })
  } catch {
    /* ignore cleanup errors */
  }
}

export function writeLocalClonedContext(
  cwd: string,
  targetId: string,
  files: readonly PortableContextFile[],
): { writtenPaths: string[]; contextDirRelative: string; createdBaseDir: boolean } {
  const basePath = workspacePath(cwd, CLONED_CONTEXT_DIR_NAME, true)
  const baseExisted = fs.existsSync(basePath)
  const contextDirRelative = baseExisted ? `${CLONED_CONTEXT_DIR_NAME}/${targetId}` : CLONED_CONTEXT_DIR_NAME
  const dirPath = workspacePath(cwd, contextDirRelative, true)
  if (fs.existsSync(dirPath) && fs.lstatSync(dirPath).isSymbolicLink()) {
    throw new Error('Cannot write cloned context into a symlink')
  }
  fs.mkdirSync(dirPath, { recursive: true })
  const writtenPaths: string[] = []
  try {
    for (const file of files) {
      const rel = `${contextDirRelative}/${file.relativePath}`
      const full = workspacePath(cwd, rel, true)
      if (fs.existsSync(full) && fs.lstatSync(full).isSymbolicLink()) {
        throw new Error('Refusing to overwrite symlink in cloned context directory')
      }
      fs.mkdirSync(path.dirname(full), { recursive: true })
      atomicWrite(full, file.content, { mode: 0o644, fsync: false })
      writtenPaths.push(rel)
    }
    return { writtenPaths, contextDirRelative, createdBaseDir: !baseExisted }
  } catch (error) {
    rollbackLocalClonedContext(cwd, contextDirRelative, !baseExisted)
    throw error
  }
}

export function rollbackLocalClonedContext(
  cwd: string,
  contextDirRelative: string,
  createdBaseDir: boolean,
): void {
  try {
    const dirPath = workspacePath(cwd, contextDirRelative, true)
    if (fs.existsSync(dirPath) && !fs.lstatSync(dirPath).isSymbolicLink()) {
      fs.rmSync(dirPath, { recursive: true, force: true })
    }
    if (createdBaseDir) {
      const basePath = workspacePath(cwd, CLONED_CONTEXT_DIR_NAME, true)
      if (fs.existsSync(basePath) && !fs.lstatSync(basePath).isSymbolicLink()) {
        try {
          fs.rmdirSync(basePath)
        } catch {
          /* non-empty; leave intact */
        }
      }
    }
  } catch {
    /* best-effort rollback */
  }
}
