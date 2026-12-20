import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { APP_HOME } from '../shared/core-paths'
import type { EmployeeKind, Engine } from '../shared/types'
import type { RemoteTarget } from '../shared/remote'
import { renderNativeSeedTurns, type CanonicalCloneContext, type NativeSeedTurn } from './clone-ir'
import {
  encodeClaudeProjectDir,
  seedRemoteClaudeSession,
  deleteRemoteClaudeSeed,
  seedRemoteCodexSession,
  deleteRemoteCodexSeed,
} from './remote-agent-process'
import { codexControlCwd } from './codex-executor'
import { processProvider } from './engines/configuration'

export type SeedTargetNativeSessionParams = {
  engine: Engine
  kind: EmployeeKind
  workspaceMode?: 'local' | 'cloud' | 'work'
  targetId: string
  cwd: string
  remote?: RemoteTarget | null
  nativeConfigRoot?: string
  model?: string
  ir: CanonicalCloneContext
  maxTotalChars?: number
}

export type NativeSeedResult =
  | {
      seeded: true
      native: {
        claudeSessionId?: string
        threadId?: string
        piSessionId?: string
        piSessionFile?: string
      }
      seededNativeId: string
      filePath?: string
      turnCount: number
      rollback: () => Promise<void>
    }
  | {
      seeded: false
      reason: string
      rollback: () => Promise<void>
    }

const noopRollback = async () => {}

/**
 * Engines & runtime modes that support deterministic zero-LLM-call native JSONL session seeding.
 * ACP engines (cline, opencode, kilo, deepseek, antigravity) use seamless continuity prompt handoff instead.
 */
export function supportsNativeSessionSeeding(
  engine: Engine,
  kind: EmployeeKind,
  _workspaceMode?: 'local' | 'cloud' | 'work',
): boolean {
  if (engine === 'claude') return kind === 'worker' || kind === 'cloud-native-worker'
  if (engine === 'codex') return kind === 'worker' || kind === 'cloud-native-worker'
  if (engine === 'pi') return kind === 'worker'
  return false
}

function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID().slice(0, 8)}.aexus-seed-tmp`)
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      fs.chmodSync(tmpPath, mode)
    } catch {
      // Best effort on platforms that ignore POSIX chmod bits.
    }
    fs.renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {}
    throw error
  }
}

function unlinkQuiet(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {}
}

function monotonicTimestamps(turns: readonly NativeSeedTurn[], baseMs: number): number[] {
  const start = baseMs > 0 ? baseMs : Date.now()
  let cursor = start - turns.length * 1000
  const result: number[] = []
  for (const turn of turns) {
    const ts =
      typeof turn.createdAt === 'number' && Number.isFinite(turn.createdAt) && turn.createdAt > cursor
        ? turn.createdAt
        : cursor + 1000
    cursor = ts
    result.push(ts)
  }
  return result
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function buildCodexRelativeSessionPath(sessionId: string, timestampMs: number): string {
  const d = new Date(timestampMs > 0 ? timestampMs : Date.now())
  const yyyy = String(d.getUTCFullYear())
  const mm = pad2(d.getUTCMonth() + 1)
  const dd = pad2(d.getUTCDate())
  const hh = pad2(d.getUTCHours())
  const min = pad2(d.getUTCMinutes())
  const ss = pad2(d.getUTCSeconds())
  return `${yyyy}/${mm}/${dd}/rollout-${yyyy}-${mm}-${dd}T${hh}-${min}-${ss}-${sessionId}.jsonl`
}

export function buildClaudeSeedJsonl(params: {
  sessionId: string
  cwd: string
  model?: string
  turns: readonly NativeSeedTurn[]
  baseTimestampMs: number
}): string {
  const { sessionId, cwd, turns, baseTimestampMs } = params
  const model = params.model && params.model !== 'default' ? params.model : 'claude-sonnet-4-5'
  const timestamps = monotonicTimestamps(turns, baseTimestampMs)
  const lines: string[] = []
  let prevUuid: string | null = null

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]
    const uuid = randomUUID()
    const timestamp = new Date(timestamps[i]).toISOString()
    if (turn.role === 'user') {
      lines.push(
        JSON.stringify({
          type: 'user',
          uuid,
          parentUuid: prevUuid,
          isSidechain: false,
          userType: 'external',
          cwd,
          sessionId,
          version: '2.1.0',
          timestamp,
          message: {
            role: 'user',
            content: turn.text,
          },
        }),
      )
    } else {
      lines.push(
        JSON.stringify({
          type: 'assistant',
          uuid,
          parentUuid: prevUuid,
          isSidechain: false,
          userType: 'external',
          cwd,
          sessionId,
          version: '2.1.0',
          timestamp,
          message: {
            id: `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
            type: 'message',
            role: 'assistant',
            model,
            content: [{ type: 'text', text: turn.text }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        }),
      )
    }
    prevUuid = uuid
  }

  return lines.join('\n') + '\n'
}

export function buildCodexSeedJsonl(params: {
  threadId: string
  cwd: string
  turns: readonly NativeSeedTurn[]
  baseTimestampMs: number
}): string {
  const { threadId, cwd, turns, baseTimestampMs } = params
  const timestamps = monotonicTimestamps(turns, baseTimestampMs)
  const startIso = new Date((timestamps[0] ?? baseTimestampMs) - 1000).toISOString()
  const lines: string[] = [
    JSON.stringify({
      timestamp: startIso,
      type: 'session_meta',
      payload: {
        id: threadId,
        timestamp: startIso,
        cwd,
        originator: 'codex_cli_rs',
        cli_version: '0.162.1',
        source: 'cli',
        model_provider: 'openai',
        history_mode: 'legacy',
      },
    }),
  ]

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]
    const iso = new Date(timestamps[i]).toISOString()
    if (turn.role === 'user') {
      lines.push(
        JSON.stringify({
          timestamp: iso,
          type: 'event_msg',
          payload: { type: 'user_message', message: turn.text },
        }),
      )
      lines.push(
        JSON.stringify({
          timestamp: iso,
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: turn.text }],
          },
        }),
      )
    } else {
      lines.push(
        JSON.stringify({
          timestamp: iso,
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: turn.text }],
          },
        }),
      )
      lines.push(
        JSON.stringify({
          timestamp: iso,
          type: 'event_msg',
          payload: { type: 'agent_message', message: turn.text },
        }),
      )
    }
  }

  return lines.join('\n') + '\n'
}

export function buildPiSeedJsonl(params: {
  sessionId: string
  cwd: string
  provider: string
  model: string
  turns: readonly NativeSeedTurn[]
  baseTimestampMs: number
}): string {
  const { sessionId, cwd, provider, model, turns, baseTimestampMs } = params
  const timestamps = monotonicTimestamps(turns, baseTimestampMs)
  const startIso = new Date((timestamps[0] ?? baseTimestampMs) - 1000).toISOString()
  const lines: string[] = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: startIso,
      cwd,
    }),
  ]

  let parentId: string | null = null
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]
    const id = `m${String(i + 1).padStart(7, '0')}`
    const ms = timestamps[i]
    const iso = new Date(ms).toISOString()
    if (turn.role === 'user') {
      lines.push(
        JSON.stringify({
          type: 'message',
          id,
          parentId,
          timestamp: iso,
          message: {
            role: 'user',
            content: [{ type: 'text', text: turn.text }],
            timestamp: ms,
          },
        }),
      )
    } else {
      lines.push(
        JSON.stringify({
          type: 'message',
          id,
          parentId,
          timestamp: iso,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: turn.text }],
            api: 'openai-completions',
            provider,
            model,
            stopReason: 'stop',
            timestamp: ms,
          },
        }),
      )
    }
    parentId = id
  }

  return lines.join('\n') + '\n'
}

async function seedClaudeSession(
  params: SeedTargetNativeSessionParams,
  turns: readonly NativeSeedTurn[],
): Promise<NativeSeedResult> {
  const sid = randomUUID()
  const isCloudNative = params.kind === 'cloud-native-worker'
  const isCloudTunnel = params.kind === 'worker' && (params.workspaceMode === 'cloud' || !!params.remote)
  // In Cloud Tunnel mode, claude-options.ts sets opts.cwd = launch.cwd = <APP_HOME>/tunnel/<targetId>.
  const effectiveCwd = isCloudNative
    ? params.remote?.directory || params.cwd
    : isCloudTunnel
      ? path.join(APP_HOME, 'tunnel', params.targetId)
      : params.cwd

  const jsonl = buildClaudeSeedJsonl({
    sessionId: sid,
    cwd: effectiveCwd,
    model: params.model,
    turns,
    baseTimestampMs: params.ir.clonedAt,
  })

  if (isCloudNative) {
    if (!params.remote) {
      return { seeded: false, reason: 'Missing remote target for cloud-native Claude seed', rollback: noopRollback }
    }
    const remote = params.remote
    const result = await seedRemoteClaudeSession(remote, effectiveCwd, sid, jsonl)
    return {
      seeded: true,
      native: { claudeSessionId: sid },
      seededNativeId: `claude:${sid}`,
      filePath: result.path,
      turnCount: turns.length,
      rollback: async () => {
        try {
          await deleteRemoteClaudeSeed(remote, effectiveCwd, sid)
        } catch {}
      },
    }
  }

  const configRoot = params.nativeConfigRoot || process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude')
  const encodedCwd = encodeClaudeProjectDir(effectiveCwd)
  const filePath = path.join(configRoot, 'projects', encodedCwd, `${sid}.jsonl`)
  writeFileAtomic(filePath, jsonl, 0o600)
  return {
    seeded: true,
    native: { claudeSessionId: sid },
    seededNativeId: `claude:${sid}`,
    filePath,
    turnCount: turns.length,
    rollback: async () => unlinkQuiet(filePath),
  }
}

async function seedCodexSession(
  params: SeedTargetNativeSessionParams,
  turns: readonly NativeSeedTurn[],
): Promise<NativeSeedResult> {
  const tid = randomUUID()
  const isCloudNative = params.kind === 'cloud-native-worker'
  const effectiveCwd = isCloudNative
    ? params.remote?.directory || params.cwd
    : params.remote
      ? codexControlCwd(params.cwd, params.remote)
      : params.cwd

  const relativeSessionPath = buildCodexRelativeSessionPath(tid, params.ir.clonedAt || Date.now())
  const jsonl = buildCodexSeedJsonl({
    threadId: tid,
    cwd: effectiveCwd,
    turns,
    baseTimestampMs: params.ir.clonedAt,
  })

  if (isCloudNative) {
    if (!params.remote) {
      return { seeded: false, reason: 'Missing remote target for cloud-native Codex seed', rollback: noopRollback }
    }
    const remote = params.remote
    const result = await seedRemoteCodexSession(remote, tid, relativeSessionPath, jsonl)
    return {
      seeded: true,
      native: { threadId: tid },
      seededNativeId: `codex:${tid}`,
      filePath: result.path,
      turnCount: turns.length,
      rollback: async () => {
        try {
          await deleteRemoteCodexSeed(remote, relativeSessionPath)
        } catch {}
      },
    }
  }

  const codexHome = params.nativeConfigRoot || process.env.CODEX_HOME || path.join(homedir(), '.codex')
  const filePath = path.join(codexHome, 'sessions', ...relativeSessionPath.split('/'))
  writeFileAtomic(filePath, jsonl, 0o600)
  return {
    seeded: true,
    native: { threadId: tid },
    seededNativeId: `codex:${tid}`,
    filePath,
    turnCount: turns.length,
    rollback: async () => unlinkQuiet(filePath),
  }
}

async function seedPiSession(
  params: SeedTargetNativeSessionParams,
  turns: readonly NativeSeedTurn[],
): Promise<NativeSeedResult> {
  if (params.kind !== 'worker') {
    return { seeded: false, reason: 'Pi native seeding is only supported for worker employees', rollback: noopRollback }
  }
  const sid = randomUUID()
  const isCloudTunnel = params.workspaceMode === 'cloud' || !!params.remote
  const effectiveCwd = isCloudTunnel ? path.join(APP_HOME, 'tunnel', params.targetId) : params.cwd

  const piProvider = processProvider('pi')
  const provider = piProvider.provider || 'deepseek'
  const model = params.model && params.model !== 'default' ? params.model : piProvider.model || 'deepseek-chat'

  const piRoot = path.join(APP_HOME, 'agent-access', params.targetId, 'pi')
  const stamp = new Date(params.ir.clonedAt || Date.now()).toISOString().replace(/[:.]/g, '-')
  const filePath = path.join(piRoot, 'sessions', `${stamp}_${sid}.jsonl`)
  if (!path.resolve(filePath).startsWith(path.resolve(piRoot) + path.sep)) {
    return { seeded: false, reason: 'Pi session path escaped employee profile root', rollback: noopRollback }
  }

  const jsonl = buildPiSeedJsonl({
    sessionId: sid,
    cwd: effectiveCwd,
    provider,
    model,
    turns,
    baseTimestampMs: params.ir.clonedAt,
  })
  writeFileAtomic(filePath, jsonl, 0o600)
  return {
    seeded: true,
    native: { piSessionId: sid, piSessionFile: filePath },
    seededNativeId: `pi:${sid}`,
    filePath,
    turnCount: turns.length,
    rollback: async () => unlinkQuiet(filePath),
  }
}

/**
 * Deterministically seed a target engine's native JSONL session from canonical IR with zero LLM calls.
 * Never throws: on any failure, rolls back partial state and returns `{ seeded: false, reason }`.
 */
export async function seedTargetNativeSession(params: SeedTargetNativeSessionParams): Promise<NativeSeedResult> {
  if (!supportsNativeSessionSeeding(params.engine, params.kind, params.workspaceMode)) {
    return { seeded: false, reason: `Engine ${params.engine} (${params.kind}) does not support native session seeding`, rollback: noopRollback }
  }
  if (params.ir.turns.length === 0 && params.ir.workspaceMemory.length === 0) {
    return { seeded: false, reason: 'No conversation turns or workspace memory to seed', rollback: noopRollback }
  }
  const turns = renderNativeSeedTurns(params.ir, params.maxTotalChars)
  if (turns.length === 0) {
    return { seeded: false, reason: 'Rendered native seed turns are empty', rollback: noopRollback }
  }

  try {
    if (params.engine === 'claude') return await seedClaudeSession(params, turns)
    if (params.engine === 'codex') return await seedCodexSession(params, turns)
    if (params.engine === 'pi') return await seedPiSession(params, turns)
    return { seeded: false, reason: `Unsupported engine: ${params.engine}`, rollback: noopRollback }
  } catch (error) {
    return {
      seeded: false,
      reason: error instanceof Error ? error.message : String(error),
      rollback: noopRollback,
    }
  }
}
