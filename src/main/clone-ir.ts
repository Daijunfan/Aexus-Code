import { summarize } from '../shared/transcript'
import type { Block } from '../shared/types'
import {
  DEFAULT_CONTINUITY_PROMPT_MAX_CHARS,
  DEFAULT_NATIVE_SEED_MAX_CHARS,
  MAX_OUTPUT_SNIPPET_CHARS,
  cleanSingleLine,
  redactSecrets,
  renderNativeSeedTurns,
  renderSeamlessContinuityPrompt,
  rewriteWorkspacePaths,
  stripNestedCloneBoilerplate,
  truncateChars,
  wellFormedUtf16,
  type BuildCanonicalCloneContextParams,
  type CanonicalActionKind,
  type CanonicalCloneContext,
  type CanonicalToolAction,
  type CanonicalTurn,
  type NativeSeedTurn,
  type WorkspaceMemoryFile,
} from './clone-ir-format'

export {
  DEFAULT_CONTINUITY_PROMPT_MAX_CHARS,
  DEFAULT_NATIVE_SEED_MAX_CHARS,
  MAX_OUTPUT_SNIPPET_CHARS,
  redactSecrets,
  renderNativeSeedTurns,
  renderSeamlessContinuityPrompt,
  rewriteWorkspacePaths,
  stripNestedCloneBoilerplate,
  truncateChars,
  wellFormedUtf16,
  type BuildCanonicalCloneContextParams,
  type CanonicalActionKind,
  type CanonicalCloneContext,
  type CanonicalToolAction,
  type CanonicalTurn,
  type NativeSeedTurn,
  type WorkspaceMemoryFile,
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
