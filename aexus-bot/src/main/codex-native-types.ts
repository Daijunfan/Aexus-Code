import type { ChildProcess } from 'node:child_process'
import type { RemoteTarget } from '../shared/remote'
import type { ImageInput } from '../shared/types'
import type { CodexEvent, SandboxMode } from './codex'

export const nativeExecutionConfig = () => [
  '-c',
  'mcp_servers={}',
  '-c',
  'skills.include_instructions=false',
  '-c',
  'skills.bundled.enabled=false',
  '-c',
  'include_apps_instructions=false',
  '-c',
  'memories.use_memories=false',
  '-c',
  'memories.generate_memories=false',
  '--disable',
  'memories',
  '--disable',
  'apps',
  '--disable',
  'hooks',
  '--disable',
  'plugins',
  '--disable',
  'chronicle',
  '--disable',
  'multi_agent',
]

export type Args = {
  nativeWorker?: boolean
  onProcess?: (child: ChildProcess) => void
  employeeId?: string
  buildApiGranted?: boolean
  connectionId?: string
  prompt: string
  images?: ImageInput[]
  cwd: string
  workRoot?: string
  permissionRoot?: string
  remote?: RemoteTarget | null
  nativeRemote?: RemoteTarget
  remoteAdmin?: boolean
  model?: string
  effort?: string
  serviceTier?: string
  planMode?: boolean
  resumeId?: string
  sandbox: SandboxMode
  signal: AbortSignal
  onEvent: (event: CodexEvent) => void
  onRequest?: (method: string, params: any, signal: AbortSignal) => Promise<unknown>
  approvalPolicy?: string
  acknowledging?: boolean
  initializing?: boolean
  discussionUrl?: string
}

export class RemoteStartupError extends Error {}

export type WaitingTurnState = {
  turnId?: string
  acceptedTurnId?: string
  processing: Set<string>
  delivered?: boolean
  read?: boolean
  onTurnReady?: () => void
  resolve: () => void
  reject: (error: Error) => void
}

export type StartingTurnGate = {
  promise: Promise<void>
  ready: () => void
}

export interface NativeConnection {
  close: () => Promise<void>
  call: (method: string, params: unknown) => Promise<any>
  pid: () => number | undefined
  threadId: () => string
  turnId: () => string
  alive: () => boolean
  busy: () => boolean
  run: (next: Args, onTurnReady?: () => void) => Promise<void>
}
