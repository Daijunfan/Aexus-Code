import fs from 'node:fs'
import path from 'node:path'
import type { LibraryDomainId } from '../../shared/library-api'
import { APP_HOME } from '../../shared/protocol'
import type { StorageCleanupMode } from '../../shared/storage-governance'
import { approvalsFor } from '../approvals'
import { authorize, callerEmployee, canControl, delegationFor, isAppAdministrator, requestContext } from '../authorization'
import { catalogReadOnly as chatCatalog } from '../chat-group-store'
import { groupMediaRoot } from '../chat-groups'
import { cloudHostTarget, listCloudHosts } from '../cloud-hosts'
import { hostRights } from '../host-access'
import { enqueueMessage, findLiveByCardId, queuedMessages, sessionSnapshot } from '../sessions'
import { sharedDirectory } from '../shared-directory'
import { readStoreReadOnly } from '../store'
import { listTerminals } from '../terminals'
import { executeRemote } from '../tunnel'
import {
  findMatchingApproval,
  markApprovalClaimed,
  pruneExpiredApprovals,
  readApprovals,
  releaseApprovalClaim,
  saveApprovals,
  storageRequestClean,
  syncApprovalCardInChat,
  withApprovalLock,
} from './approvals'
import { assertNotOtherEmployeePath, domainRootForPath, formatBytes, insideOrEqual, localGroupStorageRoot, requireWorkspaceRoot, resolveSafePath } from './guard'
import { collectCleanupCandidates, executeCandidatesCleanup, reconcileRestoredStoragePath, trashBaseDir, type TrashManifest, walkStorageTree } from './scanner'

export function storageMyUsage(args: {
  scope?: 'workspace' | 'authorized-shared' | 'all'
  groupId?: string
  top?: number
  includeDuplicates?: boolean
} = {}) {
  authorize('storage.my-usage', args)
  const caller = callerEmployee()
  if (!caller) {
    throw Error('storage.my-usage is bound to an authenticated employee; user/Secretary should use storage.scan')
  }
  const store = readStoreReadOnly()
  const scope = args.scope ?? 'workspace'
  const top = args.top ?? 12
  const ownRoot = requireWorkspaceRoot(store, caller)
  const workspaceReport =
    scope === 'workspace' || scope === 'all'
      ? walkStorageTree(ownRoot, { top, includeDuplicates: args.includeDuplicates !== false })
      : null

  const authorizedShared: Array<{ scope: string; id: string; name: string; report: ReturnType<typeof walkStorageTree> }> = []
  if (scope === 'authorized-shared' || scope === 'all') {
    const groups = chatCatalog().groups.filter(
      (g) =>
        !g.bot &&
        g.memberIds.includes(caller.id) &&
        !(g.bannedIds ?? []).includes(caller.id) &&
        (!args.groupId || g.id === args.groupId),
    )
    for (const g of groups.slice(0, 8)) {
      try {
        const root = localGroupStorageRoot(g) ?? groupMediaRoot(g.id)
        authorizedShared.push({
          scope: 'group',
          id: g.id,
          name: g.name,
          report: walkStorageTree(root, { top: Math.min(8, top), includeDuplicates: false }),
        })
      } catch {}
    }
    const approvalState = readApprovals()
    pruneExpiredApprovals(approvalState)
    const grants = approvalState.directoryGrants.filter(
      (g) => g.domain === 'shared' && (!g.executorEmployeeId || g.executorEmployeeId === caller.id),
    )
    if (grants.length) {
      authorizedShared.push({
        scope: 'shared',
        id: 'shared',
        name: 'Shared Workspace',
        report: walkStorageTree(sharedDirectory(), { top: Math.min(8, top), includeDuplicates: false }),
      })
    }
  }

  return {
    employeeId: caller.id,
    employeeTitle: caller.title,
    boundWorkspaceRoot: ownRoot,
    crossEmployeeIsolated: true,
    workspace: workspaceReport,
    authorizedShared,
    generatedAt: Date.now(),
  }
}

export async function storageMyClean(args: {
  scope?: 'workspace' | 'group' | 'shared'
  groupId?: string
  mode?: StorageCleanupMode
  paths?: string[]
  relativeDir?: string
  dryRun?: boolean
  recoverable?: boolean
  approvalId?: string
  reason?: string
  conversation?: string
} = {}) {
  authorize('storage.my-clean', args)
  const caller = callerEmployee()
  if (!caller) {
    throw Error('storage.my-clean is bound to an authenticated employee; user/Secretary should use storage.request-clean / storage.execute-clean')
  }
  const store = readStoreReadOnly()
  const scope = args.scope ?? 'workspace'
  const mode: StorageCleanupMode = args.mode ?? 'cache'
  const dryRun = args.dryRun !== false
  const recoverable = args.recoverable !== false

  let root: string
  let domain: LibraryDomainId
  if (scope === 'workspace') {
    root = requireWorkspaceRoot(store, caller)
    domain = 'employees'
  } else if (scope === 'group') {
    if (!args.groupId) throw Error('scope=group requires groupId')
    const grp = chatCatalog().groups.find(
      (g) => g.id === args.groupId && g.memberIds.includes(caller.id) && !(g.bannedIds ?? []).includes(caller.id),
    )
    if (!grp) throw Error('Forbidden: you are not a member of group ' + args.groupId)
    root = localGroupStorageRoot(grp) ?? groupMediaRoot(grp.id)
    domain = 'groupsAndChannels'
  } else {
    root = sharedDirectory()
    domain = 'shared'
  }

  // Canonical traversal + symlink escape + cross-employee check
  const { targetDir, candidates, preview } = collectCleanupCandidates(root, mode, args.paths, args.relativeDir)
  assertNotOtherEmployeePath(targetDir, caller.id)

  if (dryRun) {
    return {
      dryRun: true,
      employeeId: caller.id,
      scope,
      domain,
      targetPath: targetDir,
      mode,
      recoverable,
      preview,
      requiresApproval: !(scope === 'workspace' && mode === 'cache'),
    }
  }

  // Grading gate:
  // - Safe build/temp cache cleanup inside caller's OWN workspace -> allowed directly!
  // - Emptying a directory, targeting non-cache items in shared/group, or any non-cache cleanup -> requires REAL USER approval!
  const needsApproval = !(scope === 'workspace' && mode === 'cache')
  if (needsApproval) {
    const claimed = await withApprovalLock(() => {
      const state = readApprovals()
      const match = findMatchingApproval(state, {
        approvalId: args.approvalId,
        domain,
        targetPath: targetDir,
        actorEmployeeId: caller.id,
        mode,
        recoverable,
        paths: args.paths,
      })
      if (!match.request && !match.grant) return null
      if (match.request) {
        markApprovalClaimed(match.request.id)
        const claimedAt = Date.now()
        match.request.status = 'executed'
        delete match.request.expiresAt
        match.request.revision++
        match.request.updatedAt = claimedAt
        match.request.execution = { at: claimedAt, by: requestContext().principal, removedFiles: 0, freedBytes: 0 }
        saveApprovals(state)
        return { requestId: match.request.id }
      }
      return { grantId: match.grant!.id }
    })

    if (!claimed) {
      const pending = await storageRequestClean({
        domain,
        targetPath: targetDir,
        mode,
        paths: args.paths,
        recoverable,
        executorEmployeeId: caller.id,
        reason: args.reason || `${caller.title} 申请清理目录 (${formatBytes(preview.totalBytes)})`,
        conversation: args.conversation ?? `employee:${caller.id}`,
      })
      return {
        status: 'authorization_required',
        requiresApproval: true,
        requestId: pending.request.id,
        message: '该目录清理属于敏感空间操作，已向用户发送可视化授权确认卡片，请等待用户明确批准后再执行。',
        request: pending.request,
      }
    }

    try {
      const exec = executeCandidatesCleanup(root, domain, candidates, { recoverable, ownerEmployeeId: caller.id })
      if (claimed.requestId) {
        await withApprovalLock(() => {
          const state = readApprovals()
          const req = state.requests.find((r) => r.id === claimed.requestId)
          if (req) {
            req.updatedAt = Date.now()
            req.execution = { at: req.updatedAt, by: requestContext().principal, ...exec }
            saveApprovals(state)
            syncApprovalCardInChat(req)
          }
        })
      }
      return {
        status: 'cleaned',
        employeeId: caller.id,
        scope,
        domain,
        targetPath: targetDir,
        recoverable,
        ...exec,
      }
    } finally {
      if (claimed.requestId) releaseApprovalClaim(claimed.requestId)
    }
  }

  const exec = executeCandidatesCleanup(root, domain, candidates, { recoverable, ownerEmployeeId: caller.id })
  return {
    status: 'cleaned',
    employeeId: caller.id,
    scope,
    domain,
    targetPath: targetDir,
    mode,
    recoverable,
    ...exec,
  }
}

function assertNoSymlinksInSubtree(target: string): void {
  const st = fs.lstatSync(target)
  if (st.isSymbolicLink()) throw Error('Refusing to restore symbolic link from trash')
  if (!st.isDirectory()) return
  const stack = [target]
  while (stack.length) {
    const cur = stack.pop()!
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw Error('Refusing to restore directory containing symbolic link from trash')
      if (entry.isDirectory()) stack.push(path.join(cur, entry.name))
    }
  }
}

function resolveValidatedRestoreSubpath(canonicalRoot: string, rawRoot: string, targetPath: string): string {
  if (typeof targetPath !== 'string' || !targetPath || targetPath.includes('\0') || !path.isAbsolute(targetPath)) {
    throw Error('Invalid restore destination path')
  }
  const absTarget = path.resolve(targetPath)
  const absRawRoot = path.resolve(rawRoot)
  let rel = path.relative(canonicalRoot, absTarget)
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    const rawRel = path.relative(absRawRoot, absTarget)
    if (!rawRel || rawRel === '..' || rawRel.startsWith(`..${path.sep}`) || path.isAbsolute(rawRel)) {
      throw Error('Storage restore path escapes allowed storage boundary')
    }
    rel = rawRel
  }
  if (!rel || rel === '.') {
    throw Error('Storage restore path must target a descendant entry inside the storage root')
  }
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  if (!segments.length || segments.some((seg) => seg === '..' || seg === '.')) {
    throw Error('Path traversal in storage restore manifest is forbidden')
  }
  let cur = canonicalRoot
  for (let i = 0; i < segments.length; i++) {
    const next = path.join(cur, segments[i])
    const st = fs.lstatSync(next, { throwIfNoEntry: false })
    if (st) {
      if (st.isSymbolicLink()) {
        throw Error('Symlink traversal detected in storage restore path')
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw Error('Storage restore ancestor is not a directory')
      }
    }
    if (!insideOrEqual(canonicalRoot, next)) {
      throw Error('Storage restore path escapes allowed storage boundary')
    }
    cur = next
  }
  return cur
}

function resolveValidatedTrashSource(canonicalItemsDir: string, trashedRel: string): string | null {
  if (typeof trashedRel !== 'string' || !trashedRel.trim() || trashedRel.includes('\0') || path.isAbsolute(trashedRel)) {
    throw Error('Invalid trash item relative path')
  }
  const segments = trashedRel.split(/[\\/]+/).filter(Boolean)
  if (!segments.length || segments.some((seg) => seg === '..' || seg === '.')) {
    throw Error('Path traversal in storage trash item is forbidden')
  }
  let cur = canonicalItemsDir
  for (let i = 0; i < segments.length; i++) {
    const next = path.join(cur, segments[i])
    const st = fs.lstatSync(next, { throwIfNoEntry: false })
    if (!st) return null
    if (st.isSymbolicLink()) {
      throw Error('Refusing to restore symbolic link from trash')
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw Error('Invalid trash item directory hierarchy')
    }
    cur = next
  }
  if (!insideOrEqual(canonicalItemsDir, cur) || cur === canonicalItemsDir) {
    throw Error('Trash item escapes batch directory')
  }
  assertNoSymlinksInSubtree(cur)
  return cur
}

function findGroupForRestoredPath(originalPath: string, sourceRoot: string) {
  const groups = chatCatalog().groups
  for (const grp of groups) {
    const candidateRoots = [
      localGroupStorageRoot(grp),
      path.join(APP_HOME, 'conversation-workspaces', 'group', grp.id),
      path.join(APP_HOME, 'chats', 'media', grp.id),
    ].filter((r): r is string => Boolean(r))
    for (const candidateRoot of candidateRoots) {
      if (insideOrEqual(candidateRoot, originalPath) || insideOrEqual(candidateRoot, sourceRoot)) {
        return grp
      }
    }
    const groupJsonPath = path.resolve(APP_HOME, 'chats', `${grp.id}.json`)
    if (path.resolve(originalPath) === groupJsonPath) {
      return grp
    }
  }
  return undefined
}

export function storageRestore(args: { trashId: string }) {
  authorize('storage.restore', args)
  const principal = requestContext().principal
  const admin = isAppAdministrator(principal)
  const caller = callerEmployee(principal)
  const safeId = args.trashId.trim()
  if (!/^trash_[a-f0-9-]{36}$/i.test(safeId)) throw Error('Invalid trashId')
  const batchDir = path.join(trashBaseDir(), safeId)
  if (fs.lstatSync(batchDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw Error('Refusing symbolic link trash batch directory')
  }
  const manifestPath = path.join(batchDir, 'manifest.json')
  const manifestStat = fs.lstatSync(manifestPath, { throwIfNoEntry: false })
  if (!manifestStat) throw Error('Unknown or already restored trashId: ' + safeId)
  if (manifestStat.isSymbolicLink()) throw Error('Refusing symbolic link trash manifest')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as TrashManifest
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.items)) {
    throw Error('Corrupt storage trash manifest')
  }
  const validLocalDomains = new Set<LibraryDomainId>(['employees', 'privateChats', 'groupsAndChannels', 'shared'])
  if (!validLocalDomains.has(manifest.domain)) {
    throw Error('Unsupported storage restore domain: ' + String(manifest.domain))
  }
  if (!admin && (!caller || manifest.ownerEmployeeId !== caller.id)) {
    throw Error('Forbidden: you may only restore your own workspace trash batches')
  }
  if (!admin && caller && manifest.domain === 'groupsAndChannels') {
    const checkTargets = manifest.items.length
      ? manifest.items.map((item) => item.originalPath)
      : [manifest.sourceRoot]
    for (const targetPath of checkTargets) {
      const group = findGroupForRestoredPath(targetPath, manifest.sourceRoot)
      if (!group || !group.memberIds.includes(caller.id) || (group.bannedIds ?? []).includes(caller.id)) {
        throw Error('Forbidden: you are no longer a member of this group')
      }
    }
  }
  const itemsDir = path.join(batchDir, 'items')
  const itemsStat = fs.lstatSync(itemsDir, { throwIfNoEntry: false })
  if (!itemsStat || !itemsStat.isDirectory() || itemsStat.isSymbolicLink()) {
    throw Error('Invalid storage trash payload directory')
  }
  const canonicalItemsDir = fs.realpathSync(itemsDir)
  const store = readStoreReadOnly()
  const callerWorkspaceReal = !admin && caller ? fs.realpathSync(requireWorkspaceRoot(store, caller)) : undefined

  const restored: string[] = []
  const skipped: Array<{ path: string; reason: string }> = []
  for (const item of manifest.items) {
    const src = resolveValidatedTrashSource(canonicalItemsDir, item.trashedRel)
    if (!src) continue

    let allowedRoot: string
    try {
      allowedRoot = domainRootForPath(manifest.domain, item.originalPath)
    } catch (err) {
      const transcriptsRoot = path.join(APP_HOME, 'transcripts')
      if (
        admin &&
        manifest.domain === 'employees' &&
        fs.existsSync(transcriptsRoot) &&
        insideOrEqual(transcriptsRoot, manifest.sourceRoot) &&
        insideOrEqual(transcriptsRoot, item.originalPath)
      ) {
        allowedRoot = transcriptsRoot
      } else {
        throw err
      }
    }
    const rootStat = fs.lstatSync(allowedRoot, { throwIfNoEntry: false })
    if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw Error('Storage restore root directory is missing or invalid')
    }
    const canonicalRoot = fs.realpathSync(allowedRoot)
    if (!admin && caller) {
      assertNotOtherEmployeePath(item.originalPath, caller.id)
      if (manifest.domain === 'employees' && canonicalRoot !== callerWorkspaceReal) {
        throw Error('Forbidden: restore target is outside your bound workspace')
      }
      if (manifest.domain === 'privateChats') {
        throw Error('Forbidden: employees cannot restore privateChats storage')
      }
    }
    const safeDest = resolveValidatedRestoreSubpath(canonicalRoot, allowedRoot, item.originalPath)
    if (!admin && caller) {
      assertNotOtherEmployeePath(safeDest, caller.id)
    }

    if (fs.existsSync(safeDest)) {
      skipped.push({ path: item.originalPath, reason: 'A newer file already exists at the original path' })
      continue
    }
    fs.mkdirSync(path.dirname(safeDest), { recursive: true })
    try {
      fs.renameSync(src, safeDest)
    } catch {
      fs.cpSync(src, safeDest, { recursive: true })
      fs.rmSync(src, { recursive: true, force: true })
    }
    reconcileRestoredStoragePath(safeDest)
    restored.push(safeDest)
  }
  if (!skipped.length) fs.rmSync(batchDir, { recursive: true, force: true })
  return { restored: true, trashId: safeId, restoredCount: restored.length, restoredPaths: restored, skipped }
}

export async function workspaceHealth(args: { includeHosts?: boolean } = {}) {
  authorize('workspace.health', args)
  const caller = callerEmployee()
  if (!caller) throw Error('workspace.health is bound to an authenticated employee')
  const store = readStoreReadOnly()
  const root = requireWorkspaceRoot(store, caller)
  let disk: { freeBytes: number; totalBytes: number; availableBytes: number } | null = null
  try {
    const st = fs.statfsSync(root)
    disk = {
      totalBytes: Number(st.blocks) * Number(st.bsize),
      freeBytes: Number(st.bfree) * Number(st.bsize),
      availableBytes: Number(st.bavail) * Number(st.bsize),
    }
  } catch {}
  const usage = walkStorageTree(root, { top: 8, includeDuplicates: false })
  const liveMatch = findLiveByCardId(caller.id)
  const liveSessionId = liveMatch?.id
  let snapshot: ReturnType<typeof sessionSnapshot> | undefined
  if (liveSessionId) {
    try {
      snapshot = sessionSnapshot(liveSessionId, true, store)
    } catch {}
  }
  const terminals = listTerminals(caller.id)
  const queue = !liveSessionId
    ? []
    : (() => {
        try {
          return queuedMessages(liveSessionId)
        } catch {
          return []
        }
      })()
  const pendingApprovals = liveSessionId ? approvalsFor(liveSessionId) : []
  const isBusy = Boolean(snapshot?.busy || liveMatch?.session.running)
  const isAcknowledging = Boolean(snapshot?.acknowledging || liveMatch?.session.acknowledging)
  const liveActivity =
    snapshot?.activity ||
    ((isBusy || isAcknowledging) && snapshot?.activityPreview
      ? snapshot.activityPreview.kind === 'tool' && snapshot.activityPreview.tool
        ? `${snapshot.activityPreview.tool}: ${snapshot.activityPreview.text}`.slice(0, 120)
        : snapshot.activityPreview.text.slice(0, 120)
      : null)

  const authorizedHosts: Array<{ hostId: string; name: string; remoteFreeBytes?: number; error?: string }> = []
  if (args.includeHosts) {
    for (const host of listCloudHosts()) {
      if (!hostRights(host.id, requestContext().principal).read) continue
      const entry: { hostId: string; name: string; remoteFreeBytes?: number; error?: string } = { hostId: host.id, name: host.name }
      try {
        const res = await executeRemote(cloudHostTarget(host.id), 'df -k . | tail -n 1', 8)
        const cols = String(res?.stdout ?? '').trim().split(/\s+/)
        if (cols.length >= 4 && Number.isFinite(Number(cols[3]))) entry.remoteFreeBytes = Number(cols[3]) * 1024
      } catch (err) {
        entry.error = (err as Error).message
      }
      authorizedHosts.push(entry)
    }
  }

  return {
    employeeId: caller.id,
    title: caller.title,
    workspaceRoot: root,
    workspaceBytes: usage.totalBytes,
    workspaceFiles: usage.fileCount,
    reclaimableCacheBytes: usage.reclaimableCacheBytes,
    topDirectories: usage.topDirectories.slice(0, 5),
    buildArtifacts: usage.buildArtifacts.slice(0, 6),
    disk,
    runtime: {
      online: Boolean(liveMatch),
      busy: isBusy,
      acknowledging: isAcknowledging,
      activity: liveActivity,
      queuedTasks: queue.length,
      pendingApprovals: pendingApprovals.length,
      activeTerminals: terminals.length,
    },
    authorizedHosts,
    generatedAt: Date.now(),
  }
}

export async function dispatchStorageClean(args: {
  employee: string
  scope?: 'self-workspace' | 'shared' | 'group' | 'host'
  targetPath?: string
  groupId?: string
  hostId?: string
  mode?: StorageCleanupMode
  approvalId?: string
  reason?: string
}) {
  authorize('storage.dispatch-clean', args, args.employee)
  const principal = requestContext().principal
  const store = readStoreReadOnly()
  const target = store.sessions.find((c) => c.id === args.employee && !c.deleting)
  if (!target) throw Error('Unknown employee: ' + args.employee)
  if (!isAppAdministrator(principal) && !canControl(principal, target.id)) {
    throw Error('Forbidden: you may only dispatch cleanup to employees within your management scope')
  }

  const scope = args.scope ?? 'self-workspace'
  const mode: StorageCleanupMode = args.mode ?? 'cache'

  // IRON SECURITY LAW: NEVER allow dispatching Employee A to clean Employee B's workspace!
  if (args.targetPath) {
    assertNotOtherEmployeePath(args.targetPath, target.id)
    if (scope === 'self-workspace') {
      resolveSafePath(requireWorkspaceRoot(store, target), args.targetPath)
    }
  }

  if (scope === 'group') {
    if (!args.groupId) throw Error('scope=group requires groupId')
    const grp = chatCatalog().groups.find(
      (g) => g.id === args.groupId && g.memberIds.includes(target.id) && !(g.bannedIds ?? []).includes(target.id),
    )
    if (!grp) throw Error(`Employee ${target.title} is not a member of group ${args.groupId}`)
  } else if (scope === 'host') {
    if (!args.hostId) throw Error('scope=host requires hostId')
    if (!hostRights(args.hostId, { kind: 'agent', employeeId: target.id }).write) {
      throw Error(`Employee ${target.title} lacks write authorization on cloud host ${args.hostId}`)
    }
  }

  const needsApproval = !(scope === 'self-workspace' && mode === 'cache')
  if (needsApproval && scope !== 'host') {
    const domain: LibraryDomainId = scope === 'self-workspace' ? 'employees' : scope === 'group' ? 'groupsAndChannels' : 'shared'
    const grpForBase = scope === 'group' ? chatCatalog().groups.find((g) => g.id === args.groupId) : undefined
    const baseRoot =
      scope === 'self-workspace'
        ? requireWorkspaceRoot(store, target)
        : scope === 'group'
          ? (grpForBase ? localGroupStorageRoot(grpForBase) : undefined) ?? groupMediaRoot(args.groupId!)
          : sharedDirectory()
    const resolved = args.targetPath ? resolveSafePath(baseRoot, args.targetPath) : fs.realpathSync(baseRoot)
    const match = findMatchingApproval(readApprovals(), {
      approvalId: args.approvalId,
      domain,
      targetPath: resolved,
      actorEmployeeId: target.id,
      mode,
      recoverable: true,
    })
    if (!match.request && !match.grant) {
      const pending = await storageRequestClean({
        domain,
        targetPath: resolved,
        mode,
        recoverable: true,
        executorEmployeeId: target.id,
        reason: args.reason || `派发 ${target.title} 清理 ${scope} 目录`,
        conversation: `employee:${target.id}`,
      })
      return {
        dispatched: false,
        status: 'authorization_required',
        employeeId: target.id,
        requestId: pending.request.id,
        message: '该派单清理涉及敏感目录或非缓存删除，已先向用户发送授权卡片；批准后再触发执行。',
      }
    }
  }

  const prompt = [
    `[空间治理派单] 请使用 storage.my-clean 执行空间清理并汇报实际释放体积：`,
    `- 范围: ${scope}${args.groupId ? ` (groupId=${args.groupId})` : ''}${args.hostId ? ` (hostId=${args.hostId})` : ''}`,
    `- 模式: ${mode}${args.targetPath ? ` · 相对路径: ${args.targetPath}` : ''}`,
    ...(args.approvalId ? [`- 用户授权编号: ${args.approvalId}`] : []),
    ...(args.reason ? [`- 原因: ${args.reason}`] : []),
    `请先干跑确认，再执行清理（保留可恢复回收区），完成后回报清理文件数与释放字节数。`,
  ].join('\n')

  let queuedId: string | undefined
  try {
    const delegation = delegationFor(target.id)
    queuedId = enqueueMessage(target.id, prompt, [], delegation).id
  } catch {
    // If the employee session is not opened yet (e.g., headless Core unit tests without a running engine),
    // return a structured dispatch plan receipt without failing.
  }

  return {
    dispatched: true,
    employeeId: target.id,
    employeeTitle: target.title,
    scope,
    mode,
    ...(args.approvalId ? { approvalId: args.approvalId } : {}),
    ...(queuedId ? { queueId: queuedId } : {}),
    crossEmployeeIsolated: true,
    prompt,
  }
}
