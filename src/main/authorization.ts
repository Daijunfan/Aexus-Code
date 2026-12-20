import { canControl, canSchedule, canDeleteEmployee } from './employee-authority'
export { canControl, canSchedule, canReadEmployee, canDeleteEmployee, visibleEmployees } from './employee-authority'
import { validateEventAccess } from './scheduler/event-access'
import { validateScheduleChannels } from './scheduler/channel-policy'
import { channelMemberIds } from './channel-members'
import { isAppAdministrator } from './application-authority'
import { hostCommandAllowed, hostRights } from './host-access'
export { isAppAdministrator, requireAppAdministrator } from './application-authority'
import { requireConversation } from './conversation-policy'
import { one as channelRow, liveChannelPost } from './channel-store'
import { EmployeeInitializationError } from './initialization-state'
import { credentialActive } from './agent-access'
import { requestContext } from './request-context'
export { requestContext, operatorContext, withCaller } from './request-context'
import { COMMANDS, COMMAND_BY_NAME } from '../shared/api-registry'
import { API_REVISION } from './api-contract'
import { RETIRED_APIS } from '../shared/api-effects'
import {
  assertManagementKind,
  hasGlobalRole,
  type Delegation,
  type RequestContext,
  type PrincipalRef,
} from '../shared/management'
import { rolePolicy, roleAllows, isSupervisor, isManagementRole, roleDescription } from '../shared/roles'
import { employeeSettings, type StoredSession, type Store } from '../shared/types'
import { centralizedWorkspacesRoot } from './workspaces'
import { readStoreReadOnly } from './store'
import { employeeIndex } from './employee-index'
import { employeeAppearance } from '../shared/avatars'
import { readApiDocument } from './api-documents'
import { catalogReadOnly as chatCatalog, chatMessageById } from './chat-group-store'
import { effectiveChatMute, isBotChannel } from '../shared/chat-groups'
import { EMPLOYEE_CHATS_COMMANDS } from '../shared/chats'

type DelegationValidator = (delegation: Delegation, target: string) => void
const delegationValidators: Partial<Record<'questionReply', DelegationValidator>> = {}
/** Stateful services register their policy without making authorization import execution services. */
export function registerDelegationValidator(kind: 'questionReply', validate: DelegationValidator) {
  delegationValidators[kind] = validate
}
function validateNotice(kind: 'questionReply', delegation: Delegation, target: string) {
  const validate = delegationValidators[kind]
  if (!validate) throw Error('Delegation validation is unavailable: ' + kind)
  validate(delegation, target)
}

export const isGlobal = (principal: PrincipalRef) =>
  principal.kind === 'operator' || hasGlobalRole(undefined, employeeIndex().get(principal.employeeId))

export function canReadHostCredentials(id: string, principal = requestContext().principal) {
  return isAppAdministrator(principal) || hostRights(id, principal).write
}

export function callerEmployee(principal = requestContext().principal) {
  if (principal.kind !== 'agent') return undefined
  const card = readStoreReadOnly().sessions.find((c) => c.id === principal.employeeId && !c.deleting)
  if (!card) throw Error('Agent identity revoked')
  return card
}

/** Identity discovery is shared by CLI and the read-only native documentation tool. */
export function callerIdentity(context = requestContext(), store: Readonly<Store> = readStoreReadOnly()) {
  const principal = context.principal
  const card =
    principal.kind === 'agent'
      ? store.sessions.find((value) => value.id === principal.employeeId && !value.deleting)
      : undefined
  if (principal.kind === 'agent' && !card) throw Error('Agent identity revoked')
  const settings = card ? employeeSettings(store, card) : undefined
  const policy = rolePolicy(card?.managementRole)
  return {
    apiRevision: API_REVISION,
    principal,
    managementRole: card?.managementRole ?? 'employee',
    roleDescription: roleDescription(card?.managementRole),
    appAdministrator: principal.kind === 'operator' || !!policy.appAdministrator,
    globalManager: principal.kind === 'operator' || hasGlobalRole(store.access, card),
    workspacesRoot: centralizedWorkspacesRoot(store),
    accessMode: card?.accessMode ?? 'trusted',
    ...(card
      ? {
          employee: {
            id: card.id,
            title: card.title,
            role: card.role,
            engine: card.engine,
            model: card.model,
            kind: card.kind ?? 'worker',
            cwd: card.cwd,
          },
          workspaceMode: settings!.mode,
          ...(settings!.pluginId ? { pluginId: settings!.pluginId } : {}),
        }
      : {}),
  }
}

export function delegationFor(targetId: string, context = requestContext()): Delegation {
  authorize('session.send', { id: targetId }, targetId, context)
  const globalGrantId =
    context.principal.kind === 'agent' && isGlobal(context.principal)
      ? readStoreReadOnly().access?.globalGrants?.[context.principal.employeeId]
      : undefined
  return {
    requestedBy: context.principal,
    globalGrantId,
    requestId: context.requestId,
    credentialHash: context.credentialHash,
  }
}

export function validateDelegation(delegation: Delegation | undefined, targetId: string) {
  if (!delegation) return
  const context = {
    principal: delegation.requestedBy,
    requestId: delegation.requestId,
    credentialHash: delegation.credentialHash,
  }
  if (delegation.questionReply) {
    authorize('question.get', {}, undefined, context)
    validateNotice('questionReply', delegation, targetId)
    return
  }
  if (delegation.groupRetry) {
    const retry = delegation.groupRetry
    const group = chatCatalog().groups.find((group) => group.id === retry.groupId)
    const message = chatMessageById(retry.groupId, retry.messageId)
    if (
      !isAppAdministrator(delegation.requestedBy) ||
      !group?.memberIds.includes(targetId) ||
      !message?.deliveries.some((delivery) => delivery.employeeId === targetId)
    ) {
      throw Error('Group retry authorization revoked')
    }
    authorize('chat.history', { id: retry.groupId }, undefined, context)
  }
  if (delegation.channelNotice) {
    const notice = delegation.channelNotice
    const current = channelRow('SELECT admin_ids FROM channels WHERE id=?', notice.channelId)
    const admins: string[] = current ? channelMemberIds(notice.channelId) : []
    const delivery = channelRow(
      'SELECT kind,mode FROM channel_deliveries WHERE channel_id=? AND entry_id=? AND employee_id=?',
      notice.channelId,
      notice.entryId,
      targetId,
    )
    if (
      notice.employeeId !== targetId ||
      !admins.includes(targetId) ||
      delivery?.mode !== 'awareness' ||
      !readStoreReadOnly().sessions.some((card) => card.id === targetId && !card.deleting)
    ) {
      throw Error('Channel notification is no longer authorized')
    }
    if (delivery.kind === 'news') {
      const post = liveChannelPost(notice.entryId)
      if (delegation.requestedBy.kind !== 'operator' || post.channel_id !== notice.channelId) {
        throw Error('News notification is no longer authorized')
      }
    } else {
      authorize('channel.context', {}, undefined, context)
      const message = channelRow('SELECT author FROM channel_messages WHERE channel_id=? AND id=?', notice.channelId, notice.entryId)
      const author = message && JSON.parse(message.author)
      const sender = delegation.requestedBy
      if (
        !author ||
        author.kind !== sender.kind ||
        (sender.kind === 'agent' && (author.employeeId !== sender.employeeId || !admins.includes(sender.employeeId)))
      ) {
        throw Error('Channel sender is no longer authorized')
      }
    }
    return
  }
  if (delegation.groupRelay) {
    authorize('chat.post', {}, undefined, context)
    const relay = delegation.groupRelay
    const group = chatCatalog().groups.find((group) => group.id === relay.groupId)
    const message = chatMessageById(relay.groupId, relay.messageId)
    const sender = delegation.requestedBy
    const author = message?.author
    const store = readStoreReadOnly()
    const targetCard = store.sessions.find((card) => card.id === targetId && !card.deleting)
    const targetRole = targetCard?.managementRole
    if (
      sender.kind !== 'agent' ||
      relay.employeeId !== targetId ||
      !group ||
      group.bot ||
      isBotChannel(group) ||
      !group.memberIds.includes(targetId) ||
      !group.memberIds.includes(sender.employeeId) ||
      author?.kind !== 'agent' ||
      author.employeeId !== sender.employeeId ||
      !message?.deliveries.some((delivery) => delivery.employeeId === targetId && delivery.mode === 'work') ||
      !targetCard ||
      (targetRole !== undefined && targetRole !== 'employee') ||
      isAppAdministrator({ kind: 'agent', employeeId: targetId }) ||
      effectiveChatMute(group, targetId) !== undefined ||
      (!isAppAdministrator(sender) && effectiveChatMute(group, sender.employeeId) !== undefined)
    ) {
      throw Error('Group peer relay is no longer authorized')
    }
    return
  }
  if (delegation.groupNotice) {
    authorize('chat.context', {}, undefined, context)
    const notice = delegation.groupNotice
    const group = chatCatalog().groups.find((group) => group.id === notice.groupId)
    const message = chatMessageById(notice.groupId, notice.messageId)
    const author = message?.author
    const sender = delegation.requestedBy
    if (
      notice.employeeId !== targetId ||
      !group?.memberIds.includes(targetId) ||
      !message?.deliveries.some((delivery) => delivery.employeeId === targetId && delivery.mode === 'awareness') ||
      (!delegation.groupRetry &&
        (author?.kind !== sender.kind ||
          (sender.kind === 'agent' &&
            (author?.kind !== 'agent' ||
              author.employeeId !== sender.employeeId ||
              (!isAppAdministrator(sender) && !group.memberIds.includes(sender.employeeId)))))) ||
      (!!delegation.groupRetry &&
        (delegation.groupRetry.groupId !== notice.groupId || delegation.groupRetry.messageId !== notice.messageId)) ||
      !readStoreReadOnly().sessions.some((card) => card.id === targetId && !card.deleting)
    ) {
      throw Error('Group notification is no longer authorized')
    }
    return
  }
  if (delegation.schedule) {
    authorize('schedule.create', {}, targetId, context)
    validateScheduleChannels(targetId, delegation.schedule, delegation.requestedBy)
    if (delegation.schedule.eventRule) validateEventAccess(targetId, delegation.schedule.eventRule, delegation.requestedBy)
  }
  if (delegation.selfSchedule) {
    if (delegation.requestedBy.kind !== 'agent' || delegation.requestedBy.employeeId !== targetId) {
      throw Error('Invalid self-schedule delegation')
    }
    authorize('schedule.create', {}, targetId, context)
  } else {
    authorize('session.send', { id: targetId }, targetId, context)
  }
  if (
    delegation.globalGrantId &&
    (delegation.requestedBy.kind !== 'agent' ||
      readStoreReadOnly().access?.globalGrants?.[delegation.requestedBy.employeeId] !== delegation.globalGrantId)
  ) {
    throw Error('Global delegation grant revoked')
  }
}

/** Visual geometry has its own scope; it never grants task or filesystem control. */
const employeeChatsCommands = new Set<string>(EMPLOYEE_CHATS_COMMANDS)

const AGENT_ALLOWED_CHANNEL_COMMANDS = new Set([
  'channel.fetch-text',
  'channel.fetch-images',
  'channel.search',
  'channel.sources',
  'channel.source-info',
  'channel.source-image',
  'channel.source-order',
  'channel.list',
  'channel.get',
  'channel.context',
  'channel.history',
  'channel.timeline',
  'channel.post',
  'channel.image',
  'channel.message-post',
  'channel.publish',
  'channel.media-put',
  'channel.archive-media',
])

/** Strictly real-human operator commands that even Secretary cannot invoke. */
export const OPERATOR_ONLY_APIS: ReadonlySet<string> = new Set([
  ...COMMANDS.filter((command) => command.name.startsWith('ui.')).map((command) => command.name),
  'auth.agent-token',
  'question.answer',
  'storage.approve',
])

export const isOperatorOnlyCommand = (command: string): boolean =>
  OPERATOR_ONLY_APIS.has(command) || command.startsWith('ui.')

/** Application-administration and user-scoped commands (Operator + Secretary, except OPERATOR_ONLY_APIS). */
export const USER_ONLY_APIS: ReadonlySet<string> = new Set([
  ...OPERATOR_ONLY_APIS,
  ...COMMANDS.filter(
    (command) =>
      (command.name.startsWith('chats.') && !employeeChatsCommands.has(command.name)) ||
      command.name.startsWith('messenger.') ||
      (command.name.startsWith('channel.') && !AGENT_ALLOWED_CHANNEL_COMMANDS.has(command.name)),
  ).map((command) => command.name),
  // Views & settings
  'view.select',
  'view.open',
  'view.close',
  'conversation.file-open',
  'settings.set',
  // Library, storage & governance
  'library.overview',
  'library.search',
  'storage.scan',
  'storage.execute-clean',
  'team.radar',
  'governance.matrix',
  'governance.recycle',
  'notion.config',
  'host.access',
  // Plugins
  'plugin.access',
  'plugin.open',
  'plugin.view',
  'plugin.windows',
  'plugin.place',
  'plugin.mode',
  'plugin.dismiss',
  'plugin.close',
  'plugin.install',
  // Chat & migrations
  'chat.edit',
  'chat.acknowledge',
  'chat.migrate',
  'chat.migrate-status',
  // System & engines
  'system.directories',
  'engine.list',
  'engine.providers',
  'engine.check',
  'engine.configure',
  'engine.install-plan',
  'engine.install',
  'engine.install-status',
  'engine.cancel-install',
  'engine.login',
  'engine.login-status',
  'engine.cancel-login',
  // Transfers
  'transfer.upload-begin',
  'transfer.upload-chunk',
  'transfer.upload-commit',
  'transfer.upload-abort',
  'transfer.download-save',
  'transfer.open-local',
  'transfer.file-thumbnail',
  'transfer.download-info',
  'transfer.download-chunk',
  // Auth & session acknowledgments
  'auth.revoke',
  'management.global',
  'session.acknowledge',
])

export const HUMAN_ONLY_APIS: ReadonlySet<string> = new Set([
  'conversation.download-local',
  'channel.aggregate',
  'channel.save',
  'channel.export',
  'channel.download',
  'channel.file-download',
  'channel.acknowledge',
  'workspace.reveal',
  // Assets
  'assets.naming',
  'assets.info',
  'assets.preview',
  'assets.browse',
  'assets.tree',
  'assets.children',
  'assets.locate',
  'assets.search',
  'assets.file',
  // Transfers
  'transfer.upload-begin',
  'transfer.upload-chunk',
  'transfer.upload-commit',
  'transfer.upload-abort',
  'transfer.download-save',
  'transfer.open-local',
  'transfer.file-thumbnail',
  'transfer.download-info',
  'transfer.download-chunk',
  // Auth & acknowledgments
  'auth.agent-token',
  'auth.revoke',
  'session.acknowledge',
  'chat.acknowledge',
  'chat.edit',
  // Messenger
  'messenger.message',
  'messenger.state',
  'messenger.profile',
  'messenger.profile-image',
  'messenger.forward',
  'messenger.forward-draft',
  'messenger.forward-status',
  'messenger.reference',
  'messenger.media-open',
  'messenger.media-info',
  'messenger.media-read',
  'messenger.media-close',
  // UI controls
  'ui.dom',
  'ui.text',
  'ui.screenshot',
  'ui.click',
  'ui.type',
  'ui.drag',
  'ui.wheel',
])

const humanOnly = (command: string) => HUMAN_ONLY_APIS.has(command) || command.startsWith('messenger.upload-')

/** Explicit non-filesystem, non-credential organizational/layout commands permitted to a global Governor. */
const GOVERNOR_OPERATOR_COMMANDS: ReadonlySet<string> = new Set([
  'card.management-role',
  'card.clone',
  'card.migrate',
  'card.migrate-status',
  'session.new',
  'office.layout',
  'room.bounds',
  'card.place',
  'group.add',
  'group.remove',
])

function authorizeAccess(command: string, args: Record<string, any> = {}, targetId?: string, context = requestContext()) {
  const policy = COMMAND_BY_NAME.get(command)
  if (!policy) throw Error('Unknown API command')
  const principal = context.principal
  if (principal.kind === 'agent' && context.credentialHash && !credentialActive(principal.employeeId, context.credentialHash)) {
    throw Error('Agent credential revoked')
  }
  const caller = callerEmployee(principal)
  if (caller) {
    assertManagementKind(caller, isGlobal(principal), employeeSettings(readStoreReadOnly(), caller).mode === 'cloud')
    if (caller.initialization && caller.initialization.status !== 'ready') {
      const reading =
        [
          'card.profile',
          'avatar.list',
          'avatar.get',
          'engine.capabilities',
          'auth.whoami',
          'api.list',
          'api.describe',
          'api.docs',
          'management.roles',
          'management.topology',
          'host.list',
          'host.resources',
          'plugin.list',
          'plugin.describe',
          'session.status',
          'session.info',
        ].includes(command) ||
        (['workspace.list', 'workspace.read'].includes(command) && args.employee === caller.id)
      if (!reading) throw new EmployeeInitializationError(caller.initialization.status === 'failed')
    }
  }
  if (principal.kind === 'operator') return
  if (command.startsWith('ui.')) {
    throw Error('Forbidden: only the user may run UI automation; Secretary cannot operate desktop/web UI controls')
  }
  if (command === 'question.answer') {
    throw Error('Only the real user may answer a saved question; Secretary cannot impersonate the user')
  }
  if (command === 'storage.approve') {
    throw Error('Only the real user may approve or deny sensitive storage cleanup requests; Secretary cannot impersonate the user')
  }
  if (command === 'auth.agent-token') {
    throw Error('Only the user may issue another Agent identity; Secretary uses its own authenticated identity')
  }
  if (['direct.send', 'direct.history', 'direct.send-status'].includes(command)) {
    const bot = chatCatalog().groups.find((g) => g.id === args.employee && g.bot)
    if (bot) {
      if (!isAppAdministrator(principal) && !bot.memberIds.includes(caller!.id)) throw Error('External Worker access required')
      return
    }
  }
  if (['chat.update', 'chat.mute', 'chat.delete'].includes(command)) {
    requireConversation('group:' + args.id, command === 'chat.delete' ? 'owner' : 'admin', principal)
    return
  }
  const administrator = isAppAdministrator(principal)
  if (command.startsWith('host.') && !administrator) {
    if (hostCommandAllowed(command, args, principal)) return
    throw Error('Host content authorization required: ask the user or Secretary to grant this host')
  }
  if (!administrator && (humanOnly(command) || USER_ONLY_APIS.has(command) || isOperatorOnlyCommand(command))) {
    throw Error('Only the user or a Secretary may call ' + command)
  }
  if (!roleAllows(caller!.managementRole, policy.permission)) throw Error('Forbidden: ' + command)
  assertRoleBoundaries(command, args, targetId, caller!)
  // Worker ownership stays stable; Secretary administers them on the user's behalf.
  if (policy.permission === 'worker') {
    if (!administrator && args.employee && args.employee !== caller!.id) {
      throw Error('Forbidden: only directly owned Workers may be controlled')
    }
    return
  }
  if (administrator) return
  if (policy.permission === 'plugin') {
    if (['plugin.list', 'plugin.describe', 'plugin.resources'].includes(command)) return
    if (command === 'plugin.call' && (!args.employee || args.employee === caller!.id)) return
    throw Error('Plugin pages require explicit content authorization')
  }
  const deny = () => {
    throw Error('Forbidden: ' + command)
  }
  const own = targetId === caller!.id
  switch (policy.permission) {
    case 'chat':
    case 'identity':
    case 'topology':
      return
    case 'host.read':
      if (canReadHostCredentials(String(args.id), principal)) return
      return deny()
    case 'relation':
      if (isSupervisor(caller!.managementRole)) return
      return deny()
    case 'employee.read':
      if (
        command === 'session.list' ||
        command === 'session.inbox' ||
        (command === 'session.status' && !args.employee && !args.id) ||
        own ||
        (targetId && canControl(principal, targetId))
      ) {
        return
      }
      return deny()
    case 'employee.message':
    case 'employee.configure':
      if (targetId && canControl(principal, targetId)) return
      return deny()
    case 'employee.create':
      if (rolePolicy(caller!.managementRole).creates.includes(args.managementRole ?? 'employee')) return
      return deny()
    case 'employee.delete':
      if (targetId && canDeleteEmployee(principal, targetId)) return
      return deny()
    case 'workspace':
      if (args.employee === caller!.id && !args.shared) return
      return deny()
    case 'schedule':
      if (!targetId || canSchedule(principal, targetId)) return
      return deny()
    default:
      if (isGlobal(principal)) {
        if (targetId && !own && !canControl(principal, targetId)) throw Error('Forbidden employee target')
        if (GOVERNOR_OPERATOR_COMMANDS.has(command)) return
        if (command === 'card.update' && targetId && canControl(principal, targetId)) return
      }
      return deny()
  }
}

export function authorize(command: string, args: Record<string, any> = {}, targetId?: string, context = requestContext()) {
  authorizeAccess(command, args, targetId, context)
}

export function authorizeSlash(text: string, targetId: string, delegation: Delegation | undefined) {
  if (!text.startsWith('/') || !delegation) return
  const name = text.trim().split(/\s/)[0].slice(1)
  const commands: Record<string, string> = {
    model: 'config.model',
    effort: 'config.effort',
    fast: 'config.fast',
    plan: 'config.plan',
    normal: 'config.plan',
    permissions: 'config.permission',
    fork: 'card.clone',
    new: 'card.native-bind',
    clear: 'card.native-bind',
    help: 'session.info',
    status: 'session.info',
    skills: 'engine.inspect',
    mcp: 'engine.inspect',
    account: 'engine.inspect',
    usage: 'engine.inspect',
    stop: 'session.background-stop',
    ps: 'session.background',
  }
  const context = {
    principal: delegation.requestedBy,
    requestId: delegation.requestId,
    credentialHash: delegation.credentialHash,
  }
  if (!commands[name] && !isGlobal(context.principal)) throw Error('Manager messages cannot invoke unscoped slash commands')
  if (commands[name]) authorize(commands[name], { id: targetId }, targetId, context)
}

export function publicEmployee(card: StoredSession) {
  const settings = employeeSettings(undefined, card)
  return {
    id: card.id,
    title: card.title,
    kind: card.kind ?? 'worker',
    workspaceMode:
      card.workspaceMode ?? (settings.mode === 'cloud' ? 'cloud' : settings.mode === 'work' ? 'work' : 'local'),
    hostId: card.hostId,
    cwd: card.cwd,
    engine: card.engine,
    ...employeeAppearance(card),
    managementRole: card.managementRole ?? 'employee',
    createdBy: card.createdBy ?? null,
    createdAt: card.createdAt,
    deleting: !!card.deleting,
    initialization: card.initialization,
    ...(card.clonedFrom ? { clonedFrom: card.clonedFrom } : {}),
    ...(card.clonedContext ? { clonedContext: card.clonedContext } : {}),
  }
}

/** Full documentation discovery never changes execution authorization. */
export function allowedCommands(context = requestContext(), store: Readonly<Store> = readStoreReadOnly(), all = false) {
  if (typeof all !== 'boolean') throw Error('all must be boolean')
  const principal = context.principal
  const card =
    principal.kind === 'agent'
      ? store.sessions.find((c) => c.id === principal.employeeId && !c.deleting)
      : undefined
  if (principal.kind === 'agent' && !card) return []
  if (all) return COMMANDS
  return COMMANDS.filter((command) => !Object.hasOwn(RETIRED_APIS, command.name)).filter(
    (command) =>
      principal.kind === 'operator' ||
      (!isOperatorOnlyCommand(command.name) &&
        (!!rolePolicy(card?.managementRole).appAdministrator ||
          (!humanOnly(command.name) &&
            !USER_ONLY_APIS.has(command.name) &&
            roleAllows(card?.managementRole, command.permission)))),
  )
}

export function apiDocumentation(
  context = requestContext(),
  store: Readonly<Store> = readStoreReadOnly(),
  document?: string,
) {
  if (
    context.principal.kind === 'agent' &&
    !store.sessions.some(
      (card) => card.id === (context.principal as { employeeId: string }).employeeId && !card.deleting,
    )
  ) {
    throw Error('Unknown employee for API documentation')
  }
  return readApiDocument(document)
}

export function permissionDocumentation(_context: RequestContext, _store: Readonly<Store>) {
  return readApiDocument('core/permissions').markdown
}

/** All lifecycle entrances share these boundaries, before side effects or global shortcuts. */
function assertRoleBoundaries(
  command: string,
  args: Record<string, any>,
  targetId: string | undefined,
  caller: StoredSession,
) {
  const store = readStoreReadOnly()
  const policy = rolePolicy(caller.managementRole)
  const target = store.sessions.find((card) => card.id === targetId)
  const deny = () => {
    throw Error('Forbidden: Secretary 的任免仅允许用户；Governor 的任免需要用户或 Secretary')
  }
  if (command === 'card.create' || command === 'session.new') {
    const role = args.managementRole ?? 'employee'
    if (!isManagementRole(role)) throw Error('Invalid management role')
    if (rolePolicy(role).userManaged) deny()
    if (!policy.creates.includes(role)) throw Error('Forbidden: cannot create this employee role')
  }
  if (command === 'card.remove' && target && !canDeleteEmployee({ kind: 'agent', employeeId: caller.id }, target.id)) {
    deny()
  }
  if (command === 'card.management-role') {
    if (!isManagementRole(args.role)) throw Error('Invalid management role')
    if (rolePolicy(args.role).userManaged || (target && rolePolicy(target.managementRole).userManaged)) deny()
    if (
      !policy.assigns.includes(args.role) ||
      !target ||
      !policy.assigns.includes(target.managementRole ?? 'employee') ||
      !canControl({ kind: 'agent', employeeId: caller.id }, target.id)
    ) {
      throw Error('Forbidden: cannot assign this employee role')
    }
  }
}
