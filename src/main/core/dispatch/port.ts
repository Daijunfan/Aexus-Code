import { randomUUID } from 'node:crypto'
import type { RequestContext } from '../../../shared/management'
import type { Request } from '../../../shared/protocol'
import { canControl } from '../../employee-authority'
import { employeeIndex } from '../../employee-index'
import { isInside } from '../../fs/path-guard'
import { requestContext } from '../../request-context'

export type RequestDispatcher = (
  req: Request,
  context?: RequestContext & { signal?: AbortSignal },
) => Promise<any>

let activeDispatcher: RequestDispatcher | null = null

/**
 * Bind the canonical Core request pipeline once at server initialization.
 * Decouples leaf modules (api-tool, plugins/runtime) from importing `server.ts`.
 */
export function setRequestDispatcher(dispatcher: RequestDispatcher): void {
  activeDispatcher = dispatcher
}

export function dispatchCoreRequest(
  req: Request,
  context?: RequestContext & { signal?: AbortSignal },
): Promise<any> {
  if (!activeDispatcher) {
    throw Error('Core request dispatcher has not been initialized yet')
  }
  return activeDispatcher(req, context)
}

const DEFAULT_SAFE_PLUGIN_HOST_COMMANDS = new Set<string>([
  'auth.whoami',
  'plugin.list',
  'plugin.describe',
  'plugin.resources',
  'plugin.call',
  'chat.create',
])

const PERMITTED_DECLARED_PLUGIN_HOST_COMMANDS = new Set<string>([
  'chat.list',
  'chat.post',
  'messenger.state',
  'plugin.data',
  'plugin.events',
  'view.open',
])

export const SAFE_PLUGIN_HOST_COMMANDS: ReadonlySet<string> = new Set<string>([
  ...DEFAULT_SAFE_PLUGIN_HOST_COMMANDS,
  ...PERMITTED_DECLARED_PLUGIN_HOST_COMMANDS,
])

const BLOCKED_PLUGIN_HOST_EXACT = new Set<string>([
  'auth.agent-token',
  'auth.revoke',
  'host.exec',
  'host.credentials',
  'host.remove',
  'session.send',
  'session.steer',
  'session.enqueue',
  'direct.send',
  'card.create',
  'card.remove',
  'card.management-role',
  'workspace.write',
  'external.open',
  'plugin.install',
  'plugin.uninstall',
  'plugin.access',
])

const BLOCKED_PLUGIN_HOST_PREFIXES = [
  'terminal.',
  'transfer.',
  'ui.',
  'storage.',
  'governance.',
  'settings.',
  'engine.',
  'management.',
]

export function isBlockedPluginHostCommand(cmd: string): boolean {
  const normalized = typeof cmd === 'string' ? cmd.trim() : ''
  if (!normalized) return true
  if (BLOCKED_PLUGIN_HOST_EXACT.has(normalized)) return true
  if (normalized.startsWith('auth.') && normalized !== 'auth.whoami') return true
  if (BLOCKED_PLUGIN_HOST_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true
  return false
}

export function isAllowedPluginHostCommand(
  cmd: string,
  declaredHostCommands: readonly string[] = [],
  options?: { trustedBuiltIn?: boolean },
): boolean {
  const normalized = typeof cmd === 'string' ? cmd.trim() : ''
  if (!normalized || isBlockedPluginHostCommand(normalized)) return false
  if (DEFAULT_SAFE_PLUGIN_HOST_COMMANDS.has(normalized)) return true
  if (!Array.isArray(declaredHostCommands) || !declaredHostCommands.includes(normalized)) return false
  if (SAFE_PLUGIN_HOST_COMMANDS.has(normalized)) return true
  if (options?.trustedBuiltIn) {
    return false
  }
  return false
}

export type PluginHostScope = {
  pluginId: string
  workspace: string
  workspaceBase?: string
  declaredHostCommands?: readonly string[]
  trustedBuiltIn?: boolean
  allowedEmployeeId?: string
}

function isWithinPluginBoundary(candidatePath: string, scope: PluginHostScope): boolean {
  if (!candidatePath) return false
  if (isInside(scope.workspace, candidatePath, { allowEqual: true, realpath: true })) return true
  if (scope.workspaceBase && isInside(scope.workspaceBase, candidatePath, { allowEqual: true, realpath: true })) {
    return true
  }
  return false
}

/**
 * Scoped Core host bridge for plugins (`CAT2-02` / `R2-SEC-02`):
 * - Requires an active authenticated caller (`requestContext()`); never escalates to implicit `operator`.
 * - Enforces a strict allowlist (`SAFE_PLUGIN_HOST_COMMANDS`), blocking `terminal.*`, `host.exec`, `session.send`, etc.
 * - Enforces workspace containment and employee scoping on `plugin.*` commands.
 */
export async function dispatchPluginHostRequest(
  rawRequest: { cmd: string; args?: Record<string, unknown> },
  scope: PluginHostScope,
): Promise<any> {
  if (!rawRequest || typeof rawRequest !== 'object' || typeof rawRequest.cmd !== 'string' || !rawRequest.cmd.trim()) {
    throw Error('Invalid plugin host request')
  }
  const cmd = rawRequest.cmd.trim()
  if (
    rawRequest.args !== undefined &&
    (!rawRequest.args || typeof rawRequest.args !== 'object' || Array.isArray(rawRequest.args))
  ) {
    throw Error('Plugin host request args must be an object')
  }
  if (!isAllowedPluginHostCommand(cmd, scope.declaredHostCommands, { trustedBuiltIn: scope.trustedBuiltIn })) {
    throw Error(`Plugin is not permitted to invoke host command: ${cmd}`)
  }
  const caller = requestContext()
  const args = rawRequest.args ? { ...rawRequest.args } : undefined

  if (cmd.startsWith('plugin.')) {
    if (args?.workspace !== undefined) {
      if (typeof args.workspace !== 'string' || !args.workspace.trim()) {
        throw Error('Plugin host request workspace must be a non-empty string')
      }
      if (!isWithinPluginBoundary(args.workspace, scope)) {
        throw Error('Plugin host request workspace escapes allowed plugin boundary')
      }
    }
    if (args?.employee !== undefined) {
      if (typeof args.employee !== 'string' || !args.employee.trim()) {
        throw Error('Plugin host request employee must be a non-empty string')
      }
      const targetEmployeeId = args.employee.trim()
      if (scope.allowedEmployeeId !== undefined && targetEmployeeId !== scope.allowedEmployeeId) {
        throw Error('Plugin host request employee is not permitted outside assigned employee scope')
      }
      if (caller.principal.kind === 'agent') {
        if (targetEmployeeId !== caller.principal.employeeId && !canControl(caller.principal, targetEmployeeId)) {
          throw Error('Plugin host request is not permitted to impersonate another employee')
        }
      }
      const targetCard = employeeIndex().get(targetEmployeeId)
      if (!targetCard || targetCard.deleting) {
        throw Error('Unknown employee in plugin host request')
      }
      if (!targetCard.cwd || !isWithinPluginBoundary(targetCard.cwd, scope)) {
        throw Error('Plugin host request employee workspace escapes allowed plugin boundary')
      }
    }
  }

  return dispatchCoreRequest({ cmd, args }, { ...caller, requestId: randomUUID() })
}
