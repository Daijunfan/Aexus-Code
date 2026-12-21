import type { EffortLevel, PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import { existsSync, realpathSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { employeeActivity } from '../../shared/activity'
import { avatarDescription, employeeAppearance, professionValue, randomAvatar, resolveAvatar } from '../../shared/avatars'
import { assertEngineWorkspace, isEngine, isNativeAcp } from '../../shared/engines'
import { assertManagementKind, hasGlobalRole } from '../../shared/management'
import { isManagementRole, managementRoles } from '../../shared/roles'
import { storageFolderName } from '../../shared/storage-folder'
import { renderTranscript } from '../../shared/transcript'
import { canBindNativeSession, employeeSettings, nativeSessionRefs, type Item, type Store, type StoredSession } from '../../shared/types'
import { agentCredential, revokeAgentCredential } from '../agent-access'
import { API_REVISION, knownApi, validateApiArguments } from '../api-contract'
import { readApiResult } from '../api-results'
import { answerApproval, approvalsFor } from '../approvals'
import { allowedCommands, apiDocumentation, authorize, callerEmployee, callerIdentity, canReadEmployee, delegationFor, isAppAdministrator, isGlobal, publicEmployee, requestContext, visibleEmployees, withCaller } from '../authorization'
import { activeAvatarIds, avatarCatalog, getAvatar, updateAvatar } from '../avatar-catalog'
import { checkCloudNative, cloudNativeTarget, readCloudNativeSession } from '../cloud-native'
import { reconcileConversationNotices } from '../conversation-notices'
import type { DomainModule } from '../core/dispatch/types'
import { directSummary } from '../direct-messages'
import { employeeProfile } from '../employee-profile'
import { cloneEmployee, previewEmployeeClone } from '../employees'
import { cardMigrationStatus, migrateEmployee } from '../card-migrate'
import { defaultEmployeeModel, engineModels } from '../engine-models'
import { workspaceFiles } from '../files'
import { hostRights } from '../host-access'
import { retryEmployeeInitialization } from '../initialization'
import { readyInitialization } from '../initialization-state'
import { bindManagement, creationAuthority, decideManagement, managementTopology, requestManagement, setGlobalManager, setManagementRole, unbindManagement } from '../management'
import { clearManagementInteraction, managementActivity, pruneManagementActivity } from '../management-activity'
import { assertConfinedLocalPath } from '../migration-job'
import { ensureEmployeeBootstrap, provisionEmployee } from '../plugins/documents'
import { acknowledgeReply } from '../reply-receipts'
import { reconcileSchedules, scheduleRequest } from '../scheduler/service'
import { assertNotRemoving, backgroundProcesses, closeSession, enqueueMessage, interrupt, listLive, newSessionId, queuedMessages, removeQueuedMessage, revokeInvalidDelegations, sendMessage, sessionCommands, sessionInfo, sessionSnapshot, setEffort, setFastMode, setModel, setPermissionMode, setPlanMode, setRemoteAdmin, setThinking, startSession, steerMessage, type StartArgs } from '../sessions'
import { ReadCache } from '../read-cache'
import { employeeFields, getPreferences, patchSession, readStoreReadOnly, updateEmployee, updateStore } from '../store'
import { deleteTranscript, seedTranscript, transcriptItems, transcriptItemsReadOnly, transcriptVersion } from '../transcripts'
import { remoteFiles, resolveEmployeeWorkspace } from '../tunnel'
import {
  assertNoLocalEntityStorageCollision,
  centralizedWorkspacesRoot,
  cloudRelative,
  employeeRoot,
  employeeWorkspace,
  executionEmployee,
  invalidateWorkspacePathCache,
  isReservedWorkspaceContainerPath,
  workspaceStatuses,
} from '../workspaces'
import { closeForNativeChange, creationFingerprint, employeeId, removeEmployees } from './shared-helpers'

const strippedThinkingCache = new WeakMap<Item, Item>()
const renderedItemTextCache = new WeakMap<Item, string | null>()
const transcriptResponseCache = new ReadCache<{ text: string; items: readonly Item[]; shown: readonly Item[] }>(48, 48 * 1024 * 1024)
const cardCreateQueues = new Map<string, Promise<void>>()

export function sanitizePublicTask<T extends { delegation?: Record<string, any> } | undefined>(task: T): T {
  if (!task || !task.delegation || typeof task.delegation !== 'object') return task
  const { credentialHash: _credentialHash, globalGrantId: _globalGrantId, ...safeDelegation } = task.delegation
  return {
    ...task,
    delegation: safeDelegation,
  } as T
}

async function acquireSingleCardCreateLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = cardCreateQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolvePromise) => {
    release = resolvePromise
  })
  const tail = prev.then(() => gate)
  cardCreateQueues.set(key, tail)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (cardCreateQueues.get(key) === tail) {
      cardCreateQueues.delete(key)
    }
  }
}

function runCardCreateLocked<T>(lockKeys: readonly string[], work: () => Promise<T>): Promise<T> {
  const callerCtx = requestContext()
  const uniqueSortedKeys = [...new Set(lockKeys.filter(Boolean))].sort()
  const runWithKeys = (index: number): Promise<T> => {
    if (index >= uniqueSortedKeys.length) return withCaller(callerCtx, work)
    return acquireSingleCardCreateLock(uniqueSortedKeys[index], () => runWithKeys(index + 1))
  }
  return runWithKeys(0)
}

function renameEmployeeRecord(id: string, title: string) {
  const updated = updateEmployee(id, { title })
  const card = updated.sessions.find((value) => value.id === id)!
  provisionEmployee(card.cwd, employeeRoot(updated, card)!, employeeSettings(updated, card))
  return updated
}

function assertManagerLocalWorkspaceContained(root: string, rawCwd: string): void {
  const confined = assertConfinedLocalPath(root, rawCwd, 'Manager-created workspace must stay inside the unified workspaces root')
  if (isReservedWorkspaceContainerPath(root, confined, resolve(root, rawCwd))) {
    throw new Error('Forbidden: 员工必须使用独立的专属工作子目录')
  }
  assertNoLocalEntityStorageCollision(confined)
}

function assertAccessModeSupported(
  store: Readonly<Store>,
  target: Parameters<typeof employeeSettings>[1] & { kind?: StoredSession['kind']; engine: StoredSession['engine'] },
  mode: 'trusted' | 'isolated',
): void {
  if (
    mode === 'isolated' &&
    (target.kind === 'cloud-native-worker' || employeeSettings(store, target).mode === 'cloud' || isNativeAcp(target.engine))
  ) {
    throw Error(
      'Strict isolated execution is not supported on this target engine or cloud host; explicitly pass accessMode="trusted" to downgrade',
    )
  }
}

function stripItemThinking(item: Item): Item {
  let cached = strippedThinkingCache.get(item)
  if (cached !== undefined) return cached
  if (item.role !== 'assistant' || !item.blocks.some((b) => b.kind === 'thinking')) {
    strippedThinkingCache.set(item, item)
    return item
  }
  cached = { ...item, blocks: item.blocks.filter((b) => b.kind !== 'thinking') }
  strippedThinkingCache.set(item, cached)
  return cached
}

function renderItemsCached(items: readonly Item[]): string {
  if (!items.length) return ''
  const parts: string[] = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    let rendered = renderedItemTextCache.get(item)
    if (rendered === undefined) {
      rendered = item.role === 'assistant' && item.blocks.length === 0 ? null : renderTranscript([item])
      renderedItemTextCache.set(item, rendered)
    }
    if (rendered !== null) parts.push(rendered)
  }
  return parts.join('\n')
}

export const employeesSessionsDomain: DomainModule = {
  name: 'employees-sessions',
  handlers: {
    'auth.whoami': () => callerIdentity(),
    'auth.agent-token': ({ args: a, s }) => agentCredential(s(a.id)),
    'auth.revoke': ({ args: a, s, publishEvent }) => {
      const result = revokeAgentCredential(s(a.id))
      clearManagementInteraction(s(a.id))
      pruneManagementActivity()
      revokeInvalidDelegations()
      reconcileSchedules()
      reconcileConversationNotices()
      publishEvent('access:changed', {})
      return result
    },
    'api.list': ({ args: a }) => {
      validateApiArguments('api.list', a)
      const commands = allowedCommands(requestContext(), readStoreReadOnly() as any, a.all).filter(
        (command) =>
          (!a.prefix || command.name.startsWith(a.prefix)) &&
          (!a.search || [command.name, command.summary, command.gui].join(' ').toLowerCase().includes(a.search.toLowerCase())),
      )
      if (!a.compact) {
        if (a.offset !== undefined || a.limit !== undefined) throw Error('API pagination requires compact=true')
        return commands
      }
      const offset = a.offset ?? 0
      const limit = a.limit ?? 40
      const selected = commands.slice(offset, offset + limit)
      return {
        apiRevision: API_REVISION,
        total: commands.length,
        offset,
        nextOffset: offset + selected.length < commands.length ? offset + selected.length : null,
        commands: selected.map(({ name, summary, readOnly, permission }) => ({ name, summary, readOnly, permission })),
      }
    },
    'api.describe': ({ args: a }) => {
      validateApiArguments('api.describe', a)
      knownApi(a.command)
      const command = allowedCommands(requestContext(), readStoreReadOnly() as any, a.all).find((value) => value.name === a.command)
      if (!command) throw Error('API not available to this caller: ' + a.command)
      return { ...command, apiRevision: API_REVISION }
    },
    'api.docs': ({ args: a }) => ({ ...apiDocumentation(requestContext(), readStoreReadOnly() as any, a.document), apiRevision: API_REVISION }),
    'api.result': ({ args: a }) => {
      validateApiArguments('api.result', a)
      return readApiResult(requestContext(), a)
    },
    'avatar.list': ({ args: a }) => avatarCatalog(a),
    'avatar.get': ({ args: a, s }) => getAvatar(s(a.id)),
    'avatar.update': ({ args: a, s }) => updateAvatar({ id: s(a.id), enabled: a.enabled, expectedRevision: a.expectedRevision }),
    'management.topology': ({ args: a }) => managementTopology(a.creator),
    'management.activity': () => managementActivity(),
    'management.roles': () => managementRoles(),
    'management.request': ({ args: a, s }) => requestManagement(s(a.employee), a.manager),
    'management.decide': ({ args: a, s }) => decideManagement(s(a.id), s(a.decision)),
    'management.bind': ({ args: a }) => bindManagement(a),
    'management.unbind': ({ args: a }) => unbindManagement(a),
    'management.global': ({ args: a, s }) => {
      if (typeof a.enabled !== 'boolean') throw Error('enabled must be boolean')
      return setGlobalManager(s(a.id), a.enabled)
    },
    'schedule.schema': ({ args: a }) => scheduleRequest('schema', a),
    'schedule.status': ({ args: a }) => scheduleRequest('status', a),
    'schedule.list': ({ args: a }) => scheduleRequest('list', a),
    'schedule.get': ({ args: a }) => scheduleRequest('get', a),
    'schedule.create': ({ args: a }) => scheduleRequest('create', a),
    'schedule.update': ({ args: a }) => scheduleRequest('update', a),
    'schedule.pause': ({ args: a }) => scheduleRequest('pause', a),
    'schedule.resume': ({ args: a }) => scheduleRequest('resume', a),
    'schedule.delete': ({ args: a }) => scheduleRequest('delete', a),
    'schedule.preview': ({ args: a }) => scheduleRequest('preview', a),
    'schedule.run': ({ args: a }) => scheduleRequest('run', a),
    'schedule.history': ({ args: a }) => scheduleRequest('history', a),
    'schedule.cancel': ({ args: a }) => scheduleRequest('cancel', a),
    'schedule.trigger': ({ args: a }) => scheduleRequest('trigger', a),
    'session.acknowledge': ({ args: a, s }) => acknowledgeReply(s(a.employee ?? employeeId(a.id)), a.replyId),
    'session.status': ({ args: a }) => {
      const cards = a.employee ? readStoreReadOnly().sessions.filter((c) => c.id === a.employee) : visibleEmployees()
      const liveByCard = new Map<string, { id: string; state: ReturnType<typeof sessionInfo> }>()
      for (const item of listLive()) {
        const info = sessionInfo(item.id)
        if (info?.cardId && !liveByCard.has(info.cardId)) liveByCard.set(info.cardId, { id: item.id, state: info })
      }
      return cards.map((card) => {
        const live = liveByCard.get(card.id)
        const state = live?.state
        return {
          ...publicEmployee(card),
          lastReply: card.lastReply,
          sessionId: live?.id,
          busy: state?.busy ?? false,
          acknowledging: state?.acknowledging ?? false,
          currentTask: sanitizePublicTask(state?.currentTask),
          activityPreview: state?.activityPreview,
          waitingApproval: live ? approvalsFor(live.id).length > 0 : false,
        }
      })
    },
    'session.list': ({ args: a }) => {
      const store = readStoreReadOnly() as Store
      const principal = requestContext().principal
      if (a.live) {
        const snapshots = listLive().map((sess) => {
          const snap = sessionSnapshot(sess.id, !!a.summary, store)
          return snap.currentTask ? { ...snap, currentTask: sanitizePublicTask(snap.currentTask) } : snap
        })
        if (principal.kind === 'operator') return snapshots
        const visibleIds = new Set(visibleEmployees(principal).map((card) => card.id))
        const filtered = snapshots.filter((item) => item.cardId && visibleIds.has(item.cardId))
        if (isAppAdministrator(principal)) return filtered
        return filtered.map((item) => ({
          id: item.id,
          cardId: item.cardId,
          title: item.title,
          busy: item.busy,
          currentTask: sanitizePublicTask(item.currentTask),
          initialization: item.initialization,
        }))
      }
      if (principal.kind === 'operator') {
        return { ...store, sessions: workspaceStatuses(store) }
      }
      const statusesById = new Map(workspaceStatuses(store).map((item) => [item.id, item]))
      const sessions = visibleEmployees(principal).map((card) => {
        const statusCard = statusesById.get(card.id)
        return {
          ...publicEmployee(card),
          ...(statusCard?.workspaceError !== undefined ? { workspaceError: statusCard.workspaceError } : {}),
        }
      })
      return {
        ...(store.revision !== undefined ? { revision: store.revision } : {}),
        sessions,
      }
    },
    'session.inbox': () =>
      visibleEmployees().map((card) => {
        try {
          return { ...directSummary(card.id), employeeId: card.id }
        } catch {
          return { employeeId: card.id, text: '', role: null, updatedAt: null, hasMessages: false, unread: false, error: 'History unavailable' }
        }
      }),
    'session.new': ({ args: a, s }) => {
      const principal = requestContext().principal
      if (!a.cardId && !isAppAdministrator(principal)) {
        const rawHostId = typeof a.hostId === 'string' ? a.hostId.trim() : a.hostId ? s(a.hostId).trim() : ''
        if (rawHostId && !hostRights(rawHostId, principal).write) {
          throw new Error('Forbidden: Host write authorization required to create an employee on this cloud host')
        }
        const callerMode = callerEmployee(principal)?.accessMode ?? 'trusted'
        if (callerMode === 'isolated') {
          throw new Error('Forbidden: only the user or Secretary may downgrade an isolated employee to trusted execution')
        }
        if (!rawHostId && a.cwd) {
          assertManagerLocalWorkspaceContained(centralizedWorkspacesRoot(readStoreReadOnly() as Store), s(a.cwd))
        }
      }
      return startSession(a as StartArgs)
    },
    'session.open': ({ args: a, s }) => startSession({ cardId: s(a.cardId), delegation: delegationFor(s(a.cardId)) }),
    'session.activity': ({ args: a }) => {
      validateApiArguments('session.activity', a)
      const id = employeeId(a.id), store = readStoreReadOnly() as Store
      const card = store.sessions.find((c) => c.id === id)
      if (!card) throw Error('Unknown employee/session; read session.status and use employee or id')
      const live = listLive().find((item) => sessionInfo(item.id, card)?.cardId === card.id)
      return employeeActivity(card, live ? sessionSnapshot(live.id, false, store) : undefined)
    },
    'session.snapshot': ({ args: a, s }) => {
      const snap = sessionSnapshot(s(a.id), Boolean(a.summary), readStoreReadOnly() as Store, a.limit !== undefined ? Number(a.limit) : undefined)
      return snap.currentTask ? { ...snap, currentTask: sanitizePublicTask(snap.currentTask) } : snap
    },
    'approval.list': ({ args: a, s }) => approvalsFor(s(a.id)),
    'approval.respond': ({ args: a, s }) => {
      if (!['allow', 'deny'].includes(a.decision)) throw new Error('Decision must be allow or deny')
      return { answered: answerApproval(s(a.id), s(a.requestId), a.decision === 'allow', a.answers, a.form) }
    },
    'session.search': ({ args: a, s }) => {
      const q = s(a.query ?? '').toLowerCase()
      return readStoreReadOnly().sessions.filter((card) =>
        [card.title, card.engine, card.cwd, card.remote?.directory, card.remote?.host].some((v) => v?.toLowerCase().includes(q)),
      )
    },
    'session.steer': async ({ args: a, s }) => ({ sent: await steerMessage(s(a.id), s(a.text), a.sourceView) }),
    'session.background': ({ args: a, s }) => backgroundProcesses(s(a.id)),
    'session.background-stop': ({ args: a, s }) => backgroundProcesses(s(a.id), a.processId, true),
    'session.review': async ({ args: a, s }) => {
      const modes = [a.base, a.commit, a.instructions].filter((v) => v !== undefined)
      if (modes.length > 1) throw new Error('Choose only one review target')
      if (sessionInfo(s(a.id))?.engine !== 'codex') throw new Error('Claude 审查请使用其命令列表中的 code-review 或 review')
      const suffix = a.base ? ' --base ' + s(a.base) : a.commit ? ' --commit ' + s(a.commit) : a.instructions ? ' ' + s(a.instructions) : ''
      return { sent: await sendMessage(s(a.id), '/review' + suffix) }
    },
    'session.enqueue': ({ args: a, s, privateSend }) =>
      enqueueMessage(s(a.id), s(a.text ?? ''), a.images, a.delegation, undefined, a.replyTo, a.replyQuote, a.crossReply, a.files, privateSend, a.sourceView),
    'session.queue': ({ args: a, s }) => queuedMessages(s(a.id)),
    'session.dequeue': ({ args: a, s }) => removeQueuedMessage(s(a.id), s(a.messageId)),
    'session.export': ({ args: a, s }) => {
      const id = s(a.id)
      const store = readStoreReadOnly() as Store
      const card = store.sessions.find((c) => c.id === id) ?? store.sessions.find((c) => c.id === sessionSnapshot(id, true, store).cardId)!
      const format = s(a.format ?? 'markdown')
      if (!['markdown', 'json'].includes(format)) throw new Error('Use markdown|json')
      const items = transcriptItemsReadOnly(id) as Item[]
      const content = format === 'json' ? JSON.stringify(items, null, 2) : renderItemsCached(items)
      if (a.path) {
        const employee = executionEmployee(store, card)
        const args = { path: s(a.path), content, create: true }
        return employee.remote ? remoteFiles(card.id, employee.remote, 'write', args) : workspaceFiles(employeeWorkspace(store, card.cwd, card.id), 'write', args)
      }
      return { format, content }
    },
    'session.send': async ({ args: a, s, privateSend }) => {
      const sent = await sendMessage(s(a.id), s(a.text ?? ''), undefined, a.images, a.delegation, undefined, a.replyTo, a.replyQuote, a.crossReply, a.files, privateSend, a.sourceView)
      return { sent, messageId: sessionInfo(s(a.id))?.currentTask?.messageId }
    },
    'session.transcript': ({ args: a, s }) => {
      const id = s(a.id)
      const ver = transcriptVersion(id)
      const limitNum = a.limit ? Math.max(1, Math.min(1000, Number(a.limit))) : 0
      const offsetNum = a.offset !== undefined ? Math.max(0, Math.floor(Number(a.offset))) : -1
      const wantThinking = Boolean(a.thinking)
      const includeText = a.includeText !== false && !a.omitText
      const cacheKey = `${id}|${limitNum}|${offsetNum}|${wantThinking ? 1 : 0}|${includeText ? 1 : 0}`
      return transcriptResponseCache.get(
        cacheKey,
        ver,
        () => {
          const allItems = transcriptItemsReadOnly(id)
          let items: readonly Item[] = allItems
          if (offsetNum >= 0) {
            items = limitNum > 0 ? allItems.slice(offsetNum, offsetNum + limitNum) : allItems.slice(offsetNum)
          } else if (limitNum > 0 && allItems.length > limitNum) {
            items = allItems.slice(-limitNum)
          }
          let shown: readonly Item[] = items
          if (!wantThinking && items.length > 0) {
            let changed = false
            const mapped = new Array<Item>(items.length)
            for (let i = 0; i < items.length; i++) {
              const stripped = stripItemThinking(items[i])
              if (stripped !== items[i]) changed = true
              mapped[i] = stripped
            }
            shown = changed ? mapped : items
          }
          return {
            text: includeText ? renderItemsCached(shown) : '',
            // The raw native transcript exposes the shared-file notice. Keep stored and shown text clean.
            items: items.map(item => {
              if (item.role !== 'user' || item.context?.origin.kind !== 'group') return item
              const notice = item.context.prompt.match(/\n\[User uploaded shared files\]\n[^\n]+\n[^\n]+/)
              return notice ? { ...item, text: item.text + '\n' + notice[0] } : item
            }),
            shown,
          }
        },
        (val) => Math.max(256, val.text.length * 2 + val.items.length * 64),
      )
    },
    'session.info': ({ args: a, s }) => {
      if (!a.id) throw Error('Choose id or employee; session.status returns stable employee IDs and current sessionId')
      const store = readStoreReadOnly()
      const info = sessionInfo(s(a.id))
      if (!info) {
        const card = store.sessions.find((c) => c.id === a.id)
        if (card) return { ...publicEmployee(card), lastReply: card.lastReply, busy: false, sessionId: null }
        throw new Error(`unknown session ${s(a.id)}`)
      }
      const card = store.sessions.find((c) => c.id === info.cardId)
      return { ...info, currentTask: sanitizePublicTask(info.currentTask), ...(card ? employeeAppearance(card) : {}) }
    },
    'session.interrupt': async ({ args: a, s }) => {
      const task = sessionInfo(s(a.id))?.currentTask
      if (a.expectedMessageId && task?.messageId !== a.expectedMessageId) throw Error('Current message changed; interruption rejected')
      if (task?.runId) await scheduleRequest('cancel', { id: task.runId })
      else await interrupt(s(a.id))
      return { interrupted: true }
    },
    'session.close': async ({ args: a, s }) => ({ closed: await closeSession(s(a.id)) }),
    'session.rename': ({ args: a, s }) => {
      const id = readStoreReadOnly().sessions.some((c) => c.id === a.id) ? s(a.id) : sessionSnapshot(s(a.id), true).cardId
      if (!id) throw new Error('Unknown employee session')
      return renameEmployeeRecord(id, s(a.title))
    },
    'config.engine': () => {
      throw new Error('员工引擎创建后固定；如需使用其他引擎，请删除员工后重新添加')
    },
    'config.model': async ({ args: a, s }) => ({ ok: await setModel(s(a.id), a.model ? s(a.model) : undefined) }),
    'config.remote-admin': async ({ args: a, s }) => {
      if (typeof a.enabled !== 'boolean') throw new Error('enabled 必须为布尔值')
      return { ok: await setRemoteAdmin(s(a.id), a.enabled) }
    },
    'config.permission': async ({ args: a, s }) => ({ ok: await setPermissionMode(s(a.id), a.mode as PermissionMode) }),
    'config.plan': async ({ args: a, s }) => {
      if (typeof a.enabled !== 'boolean') throw new Error('enabled must be boolean')
      return { ok: await setPlanMode(s(a.id), a.enabled) }
    },
    'config.fast': async ({ args: a, s }) => {
      if (typeof a.enabled !== 'boolean') throw new Error('enabled must be boolean')
      return { ok: await setFastMode(s(a.id), a.enabled) }
    },
    'config.thinking': async ({ args: a, s }) => ({ ok: await setThinking(s(a.id), a.enabled === true || a.enabled === 'on') }),
    'config.effort': async ({ args: a, s }) => ({
      ok: await setEffort(s(a.id), !a.effort || a.effort === 'default' ? null : (a.effort as EffortLevel)),
    }),
    'commands.run': async ({ args: a, s }) => {
      const text = s(a.text)
      if (!text.startsWith('/')) throw new Error('Command must start with /')
      return { sent: await sendMessage(s(a.id), text) }
    },
    'commands.list': ({ args: a, s }) => {
      const all = sessionCommands(s(a.id))
      const f = String(a.filter ?? '').toLowerCase()
      const hidden = new Set(sessionInfo(s(a.id))?.terminalCommands ?? [])
      return all
        .filter((c) => (a.all ? true : !hidden.has(c.name)))
        .filter((c) => !f || c.name.toLowerCase().includes(f) || (c.description ?? '').toLowerCase().includes(f))
    },
    'commands.complete': ({ args: a, s }) => {
      const name = s(a.name).replace(/^\//, '')
      const all = sessionCommands(s(a.id))
      const hit = all.find((c) => c.name === name || c.aliases?.includes(name))
      if (!hit) throw new Error(`no such command '/${name}'`)
      const hint = hit.argumentHint ? ' ' : ''
      return { completion: `/${hit.name}${hint}`, command: hit }
    },
    'card.initialize': ({ args: a, s }) => retryEmployeeInitialization(s(a.id), { model: a.model, effort: a.effort, skipProbe: a.skipProbe === true }),
    'card.management-role': ({ args: a, s }) => setManagementRole(s(a.id), a.role),
    'card.access-mode': async ({ args: a, s }) => {
      if (!['trusted', 'isolated'].includes(a.mode)) throw Error('Use trusted or isolated')
      const checkMode = (st: Readonly<Store>) => {
        const c = st.sessions.find((item) => item.id === a.id)
        if (!c) throw Error('Unknown employee')
        if ((c.threadId || c.claudeSessionId || nativeSessionRefs(c).length > 0) && c.accessMode !== a.mode) {
          throw Error('Execution isolation is fixed once native history exists; create a new employee')
        }
        assertAccessModeSupported(st, c, a.mode)
        return c
      }
      checkMode(readStoreReadOnly())
      await closeForNativeChange(s(a.id))
      return updateStore((store) => {
        checkMode(store).accessMode = a.mode
      })
    },
    'card.profile': ({ args: a }) => employeeProfile(a),
    'card.clone': ({ args: a, s }) => {
      const clean = Object.fromEntries(Object.entries(a).filter(([, value]) => value !== undefined))
      validateApiArguments('card.clone', clean)
      const { title, folderName, cwd, directoryMode, engine, kind, hostId, remoteDir, model, effort, thinking, permissionMode, accessMode, contextMode, includeWorkspaceMemory, copyWorkspaceFiles } = a
      return cloneEmployee(s(a.id), { title: s(title), folderName, cwd, directoryMode, engine, kind, hostId, remoteDir, model, effort, thinking, permissionMode, accessMode, contextMode, includeWorkspaceMemory, copyWorkspaceFiles })
    },
    'card.clone-preview': ({ args: a, s }) => {
      const clean = Object.fromEntries(Object.entries(a).filter(([, value]) => value !== undefined))
      validateApiArguments('card.clone-preview', clean)
      const { engine, kind, hostId, remoteDir, title, folderName, directoryMode, cwd, includeWorkspaceMemory } = a
      return previewEmployeeClone(s(a.id), { engine, kind, hostId, remoteDir, title, folderName, directoryMode, cwd, includeWorkspaceMemory })
    },
    'card.migrate': ({ args: a }) => {
      const clean = Object.fromEntries(Object.entries(a).filter(([, value]) => value !== undefined))
      validateApiArguments('card.migrate', clean)
      return migrateEmployee(clean as any)
    },
    'card.migrate-status': ({ args: a }) => {
      const clean = Object.fromEntries(Object.entries(a).filter(([, value]) => value !== undefined))
      validateApiArguments('card.migrate-status', clean)
      return cardMigrationStatus(clean as any)
    },
    'card.native-bind': async ({ args: a, s }) => {
      const sessionId = s(a.sessionId)
      const bindable = () => {
        const card = readStoreReadOnly().sessions.find((value) => value.id === a.id && !value.deleting)
        if (!card || card.kind !== 'cloud-native-worker') throw Error('只有 Cloud Native Worker 可以绑定远端原生会话')
        if (!canBindNativeSession(card) || transcriptItems(card.id).length) throw Error('员工已有会话，不能覆盖；请新建员工绑定另一条会话')
        if (nativeSessionRefs(card).some((ref) => ref.id === sessionId && ref.ownership !== 'external')) {
          throw Error('不能把本员工拥有的原生会话重新标记为外部会话')
        }
        return card
      }
      const card = bindable()
      const { origin } = cloudNativeTarget(card)
      const config = employeeSettings(readStoreReadOnly() as Store, card)
      await checkCloudNative(card.hostId!, card.engine, cloudRelative(config, card.cwd))
      if (readStoreReadOnly().sessions.some((other) => other.id !== card.id && nativeSessionRefs(other).some((ref) => ref.engine === card.engine && ref.id === sessionId && JSON.stringify(ref.origin ?? null) === JSON.stringify(origin)))) {
        throw Error('此远端原生会话已属于另一名员工')
      }
      const items = await readCloudNativeSession(card, sessionId)
      bindable()
      await closeForNativeChange(card.id)
      const current = bindable()
      if (JSON.stringify(cloudNativeTarget(current).origin) !== JSON.stringify(origin)) throw Error('云主机身份已变化，请重新读取原生会话')
      if (readStoreReadOnly().sessions.some((other) => other.id !== card.id && nativeSessionRefs(other).some((ref) => ref.engine === card.engine && ref.id === sessionId && JSON.stringify(ref.origin ?? null) === JSON.stringify(origin)))) {
        throw Error('此远端原生会话已属于另一名员工')
      }
      seedTranscript(card.id, items)
      try {
        const store = patchSession(card.id, {
          nativeSessions: nativeSessionRefs(current),
          ...(card.engine === 'codex' ? { threadId: sessionId } : { claudeSessionId: sessionId }),
          nativeOwnership: 'external',
          initialization: readyInitialization({ mode: 'local', docsVerified: false }),
        })
        return { card: store.sessions.find((value) => value.id === card.id), imported: items.length }
      } catch (error) {
        deleteTranscript(card.id)
        throw error
      }
    },
    'card.create': async ({ args: a, s }) => {
      if (a.position !== undefined || a.seatNumber !== undefined) throw Error('Coordinates and seats were removed')
      let requestKey: string | undefined
      let requestFingerprint: string | undefined
      if (a.clientRequestId !== undefined) {
        const key = a.clientRequestId
        if (typeof key !== 'string' || !key.trim() || key.length > 160) throw Error('clientRequestId must be 1–160 characters')
        const fields = Object.fromEntries(
          ['title', 'folderName', 'hostId', 'remoteDir', 'character', 'avatarStyle', 'avatar', 'accessory', 'color', 'profession', 'role', 'engine', 'kind', 'model', 'effort', 'thinking', 'permissionMode', 'accessMode', 'directoryMode', 'cwd', 'managementRole'].map((name) => [
            name,
            name === 'title' ? String(a.title ?? '').trim() : a[name],
          ]),
        )
        requestKey = key
        requestFingerprint = creationFingerprint(fields)
      }
      if (a.thinking !== undefined && typeof a.thinking !== 'boolean') throw Error('thinking must be a boolean; CLI uses --thinking on|off')
      if (a.accessMode !== undefined && !['trusted', 'isolated'].includes(a.accessMode)) throw Error('Invalid process access mode')
      if (a.managementRole !== undefined && !isManagementRole(a.managementRole)) throw Error('Invalid management role')
      const kind = a.kind ?? 'worker'
      assertManagementKind({ kind, managementRole: a.managementRole ?? 'employee' })
      if (!['worker', 'cloud-native-worker'].includes(kind)) throw new Error('Only Local or Cloud Native Worker employees are supported')
      if (a.chatProvider !== undefined || a.chatMode !== undefined || a.chromeProfile !== undefined) throw new Error('Web chat employees are no longer supported')
      if (a.permissionMode !== undefined && !['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'].includes(a.permissionMode)) {
        throw new Error('Invalid engine permission mode')
      }
      const engine = a.engine ?? 'codex'
      if (!isEngine(engine)) throw new Error('Unknown engine')
      if (!String(a.title ?? '').trim()) throw new Error('Employee name is required')
      if (a.remote !== undefined) throw new Error('请先在 Cloud Hosts 中登记云主机，再通过 hostId 绑定员工')

      const initialPrincipal = requestContext().principal
      const rawHostIdForLock = typeof a.hostId === 'string' ? a.hostId.trim() : a.hostId ? s(a.hostId).trim() : ''
      const hostIdForLock = rawHostIdForLock || undefined
      const remoteDirForLock = a.remoteDir ?? a.directory ? s(a.remoteDir ?? a.directory) : undefined
      const reqLockKey = requestKey !== undefined ? `req:${JSON.stringify(initialPrincipal)}:${requestKey}` : ''
      let targetLockKey: string
      if (hostIdForLock) {
        targetLockKey = `cloud:${hostIdForLock}:${remoteDirForLock || a.cwd || a.folderName || String(a.title ?? '').trim().toLowerCase()}`
      } else {
        const wsRoot = centralizedWorkspacesRoot(readStoreReadOnly() as Store)
        const rawFolder = a.folderName?.trim() ? s(a.folderName.trim()) : s(a.title).trim()
        const safeSlug = (() => {
          try {
            return storageFolderName(rawFolder)
          } catch {
            return rawFolder.toLowerCase()
          }
        })()
        const localHint = a.cwd ? resolve(wsRoot, s(a.cwd)) : resolve(wsRoot, safeSlug || 'employee')
        const canonicalHint = existsSync(localHint) ? realpathSync(localHint) : localHint
        targetLockKey = `local:${canonicalHint}`
      }

      return runCardCreateLocked([reqLockKey, targetLockKey], async () => {
        const principal = requestContext().principal
        const checkIdempotentCreation = (st: Store) => {
          if (requestKey === undefined || requestFingerprint === undefined) return undefined
          const previous = Object.entries(st.employeeCreations ?? {}).find(
            ([, value]) => value.key === requestKey && JSON.stringify(value.caller) === JSON.stringify(principal),
          )
          if (!previous) return undefined
          if (previous[1].fingerprint !== requestFingerprint) throw Error('clientRequestId already used with different employee settings')
          const card = st.sessions.find((c) => c.id === previous[0] && !c.deleting)
          if (!card || !canReadEmployee(principal, card.id)) throw Error('Created employee is no longer available')
          return executionEmployee(st, card)
        }

        const store = readStoreReadOnly() as Store
        const existingCreated = checkIdempotentCreation(store)
        if (existingCreated) return existingCreated

        const creation: NonNullable<Store['employeeCreations']>[string] | undefined =
          requestKey !== undefined && requestFingerprint !== undefined
            ? { caller: principal, key: requestKey, fingerprint: requestFingerprint }
            : undefined

        let model = a.model || defaultEmployeeModel(engine, kind)
        const avatar = resolveAvatar(a, activeAvatarIds()) ?? randomAvatar(activeAvatarIds())
        const appearance = employeeFields({ ...a, avatar, color: a.color ?? avatarDescription(avatar).color, role: professionValue(a) })
        const rawHostId = typeof a.hostId === 'string' ? a.hostId.trim() : a.hostId ? s(a.hostId).trim() : ''
        const hostId = rawHostId || undefined
        const remoteDir = a.remoteDir ?? a.directory ? s(a.remoteDir ?? a.directory) : undefined
        const workspaceMode = hostId ? 'cloud' : 'local'
        const config = employeeSettings(store, { workspaceMode, hostId, remoteRoot: remoteDir, directoryMode: a.directoryMode })
        assertEngineWorkspace(engine, config.mode, kind)
        assertManagementKind({ kind, managementRole: a.managementRole ?? 'employee' }, false, config.mode === 'cloud')
        authorize('card.create', a)
        if (hostId && !isAppAdministrator(principal) && !hostRights(hostId, principal).write) {
          throw new Error('Forbidden: Host write authorization required to create an employee on this cloud host')
        }
        const resolveCreatedAccessMode = (): 'trusted' | 'isolated' => {
          const admin = isAppAdministrator(principal)
          const callerMode = admin ? 'trusted' : (callerEmployee(principal)?.accessMode ?? 'trusted')
          if (!admin && callerMode === 'isolated' && a.accessMode === 'trusted') {
            throw new Error('Forbidden: only the user or Secretary may downgrade an isolated employee to trusted execution')
          }
          return !admin && callerMode === 'isolated' ? 'isolated' : (a.accessMode ?? callerMode)
        }
        const effectiveAccessMode = resolveCreatedAccessMode()
        assertAccessModeSupported(store, { kind, engine, workspaceMode, hostId, remoteRoot: remoteDir, directoryMode: a.directoryMode }, effectiveAccessMode)

        if (!isAppAdministrator(principal) && workspaceMode === 'local' && a.cwd) {
          assertManagerLocalWorkspaceContained(centralizedWorkspacesRoot(store), s(a.cwd))
        }
        if (kind === 'cloud-native-worker') {
          if (!hostId) throw new Error('Cloud Native Worker 需要选择已注册的云主机')
          await checkCloudNative(hostId, engine, remoteDir)
          if (!a.model) model = (await engineModels(engine, kind, hostId)).defaultModel
          await resolveEmployeeWorkspace(store, { title: s(a.title), folderName: a.folderName, cwd: a.cwd, directoryMode: a.directoryMode, preview: true, hostId, remoteDir })
        }

        const effectiveDirMode = a.directoryMode ?? (a.cwd ? 'bind' : 'default')
        const createdNewLocalDir =
          workspaceMode === 'local' && (effectiveDirMode === 'default' || (effectiveDirMode as string) === 'create')
        const resolved = await resolveEmployeeWorkspace(store, { title: s(a.title), folderName: a.folderName, cwd: a.cwd, directoryMode: a.directoryMode, hostId, remoteDir })

        try {
          const latest = readStoreReadOnly() as Store
          const racedCreated = checkIdempotentCreation(latest)
          if (racedCreated) {
            if (createdNewLocalDir && resolved.cwd !== racedCreated.cwd) {
              try {
                rmSync(resolved.cwd, { recursive: true, force: true })
                invalidateWorkspacePathCache(resolved.cwd)
              } catch {}
            }
            return racedCreated
          }
          authorize('card.create', a)
          if (hostId && !isAppAdministrator(principal) && !hostRights(hostId, principal).write) {
            throw new Error('Forbidden: Host write authorization required to create an employee on this cloud host')
          }
          const finalAccessMode = resolveCreatedAccessMode()
          assertAccessModeSupported(latest, { kind, engine, workspaceMode, hostId, remoteRoot: remoteDir, directoryMode: a.directoryMode }, finalAccessMode)
          if (!isAppAdministrator(principal) && workspaceMode === 'local') {
            assertManagerLocalWorkspaceContained(centralizedWorkspacesRoot(latest), resolved.cwd)
          }
          if (workspaceMode === 'local') {
            const canonicalResolved = existsSync(resolved.cwd) ? realpathSync(resolved.cwd) : resolve(resolved.cwd)
            if (isReservedWorkspaceContainerPath(centralizedWorkspacesRoot(latest), canonicalResolved, resolved.cwd)) {
              throw new Error('Forbidden: 员工必须使用独立的专属工作子目录')
            }
            const collision = latest.sessions.some(
              (other) =>
                !other.deleting &&
                employeeSettings(latest, other).mode !== 'cloud' &&
                (existsSync(other.cwd) ? realpathSync(other.cwd) : resolve(other.cwd)) === canonicalResolved,
            )
            if (collision) {
              throw new Error('一个工作文件夹只能对应一名员工，请更换文件夹名称或选择其他目录')
            }
            assertNoLocalEntityStorageCollision(canonicalResolved)
          }

          const id = newSessionId()
          const origin =
            kind === 'cloud-native-worker'
              ? { kind: 'cloud' as const, hostId: hostId!, host: resolved.remote!.host, os: resolved.remote!.os, directory: resolved.cwd }
              : undefined
          const employee: StoredSession = {
            ...appearance,
            ...creationAuthority(principal),
            managementRole: isGlobal(principal) ? a.managementRole ?? 'employee' : 'employee',
            accessMode: finalAccessMode,
            id,
            title: s(a.title).trim(),
            engine,
            kind,
            workspaceMode,
            ...(hostId ? { hostId } : {}),
            ...(resolved.remoteRoot ? { remoteRoot: resolved.remoteRoot } : {}),
            ...(a.folderName?.trim() ? { folderName: storageFolderName(s(a.folderName.trim())) } : {}),
            directoryMode: effectiveDirMode,
            nativeOrigin: origin,
            cwd: resolved.cwd,
            createdAt: Date.now(),
            model,
            thinking: a.thinking ?? false,
            effort: engine === 'cline' || engine === 'pi' ? undefined : a.effort ?? 'low',
            permissionMode: a.permissionMode ?? getPreferences().defaultPermissionMode ?? 'bypassPermissions',
          }
          employee.initialization = readyInitialization({ mode: 'local', docsVerified: false })
          ensureEmployeeBootstrap(employee, latest)
          const saved = patchSession(id, employee, creation)
          return executionEmployee(saved, saved.sessions.find((c) => c.id === id)!)
        } catch (error) {
          if (createdNewLocalDir && resolved?.cwd) {
            try {
              rmSync(resolved.cwd, { recursive: true, force: true })
              invalidateWorkspacePathCache(resolved.cwd)
            } catch {}
          }
          throw error
        }
      })
    },
    'card.avatar': ({ args: a }) => {
      const card = readStoreReadOnly().sessions.find((c) => c.id === a.id && !c.deleting)
      if (!card) throw Error('Unknown employee')
      const avatar = resolveAvatar(a, activeAvatarIds()) ?? randomAvatar(activeAvatarIds())
      assertNotRemoving(card.id)
      const saved = patchSession(card.id, { avatar, color: avatarDescription(avatar).color }).sessions.find((c) => c.id === card.id)!
      return { id: saved.id, ...employeeAppearance(saved) }
    },
    'card.update': ({ args: a }) => {
      if (a.patch?.buildApiGranted !== undefined || a.patch?.buildApiGrantedAt !== undefined) throw Error('Build API access requires an operator @Build-API mention')
      for (const key of Object.keys(a)) {
        if (!['id', 'patch'].includes(key)) throw Error('Unknown card.update field: ' + key + '; put profile fields inside patch, e.g. {id,patch:{profession:"..."}}')
      }
      if (!a.patch || typeof a.patch !== 'object' || Array.isArray(a.patch) || !Object.keys(a.patch).length) {
        throw Error('card.update requires a nonempty patch object, e.g. {id,patch:{profession:"..."}}')
      }
      const store = readStoreReadOnly() as Store
      const card = store.sessions.find((c) => c.id === a.id)
      if (!card) throw new Error('Unknown employee')
      if (
        (a.patch?.cwd !== undefined && a.patch.cwd !== card.cwd) ||
        a.patch?.directoryMode !== undefined ||
        (a.patch?.folderName !== undefined && a.patch.folderName !== card.folderName) ||
        (a.patch?.hostId !== undefined && a.patch.hostId !== card.hostId)
      ) {
        throw new Error('员工工作目录和宿主创建后不能更换')
      }
      assertManagementKind(card, hasGlobalRole(store.access, card), employeeSettings(store, card).mode === 'cloud')
      const patch = { ...a.patch }
      const unchangedAvatar = patch.avatar === card.avatar && patch.character === undefined && patch.avatarStyle === undefined
      const avatar = unchangedAvatar ? patch.avatar : resolveAvatar(patch, activeAvatarIds())
      if (avatar !== undefined) patch.avatar = avatar
      if (patch.profession !== undefined) patch.role = professionValue(patch)
      if (patch.accessMode !== undefined) throw Error('Use card.access-mode')
      if (patch.kind !== undefined && patch.kind !== (card.kind ?? 'worker')) throw new Error('员工职位创建后不可更改')
      if (patch.chatProvider !== undefined || patch.chatMode !== undefined || patch.chromeProfile !== undefined) throw new Error('Web chat employees are no longer supported')
      if (patch.position !== undefined || patch.seatNumber !== undefined) throw Error('Coordinates and seats were removed')
      if (!Object.keys(employeeFields(patch, card)).length) throw Error('No editable profile fields in patch; use title, profession, role, avatar, accessory or color')
      assertEngineWorkspace(patch.engine ?? card.engine, employeeSettings(store, card).mode)
      if (patch.remote !== undefined) throw new Error('云主机连接不能在更新时修改')
      if (card.kind === 'cloud-native-worker') cloudNativeTarget(card)
      authorize('card.update', a, card.id)
      const updated = updateEmployee(card.id, patch)
      const next = updated.sessions.find((c) => c.id === card.id)!
      provisionEmployee(next.cwd, employeeRoot(updated, next)!, employeeSettings(updated, next))
      return updated
    },
    'card.rename': ({ args: a, s }) => renameEmployeeRecord(s(a.cardId), s(a.title)),
    'card.remove': ({ args: a }) => removeEmployees(a.ids, a.deleteWorkspace === true),
  },
}
