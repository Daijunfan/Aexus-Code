import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import { activeModel, modelEfforts, supportsFast, mergeCommands } from '../shared/engine-commands'
import type { EffortLevel, ImageInput, ModelInfo } from '../shared/types'
import type { SharedTaskContext as ChatTaskContext } from '../shared/chat-groups'
import type { Delegation } from '../shared/management'
import type { MessageSourceView } from '../shared/message-source'
import { closeNativeCodexSession } from './codex-native'
import { patchSession } from './store'
import { clearPendingClonedContext, markEmployeeContextVerified } from './employee-context'
import { cachedLocalClaudeModels, deepSeekModel } from './claude-provider'
import { requestContext, validateDelegation } from './authorization'
import { isInitializer } from './initialization-state'
import { beginDocumentationRead, documentationReadStatus } from './documentation-tool'
import {
  discussionPolicy as chatAcknowledgmentPolicy,
  discussionTarget,
  recordDiscussionDelivery as updateChatDelivery,
} from './discussion-context'
import type { Emitter, Live, PrivateInitializationOutcome, SessionInfo, StartArgs } from './sessions'

export type SessionCommandHost = {
  requireSession(id: string): Live
  getLive(id: string): Live | undefined
  hasLive(id: string): boolean
  privateTurns: Map<string, Emitter>
  assertEmployeeControl(cardId: string, owner?: string): void
  sessionInfo(id: string): SessionInfo | undefined
  rememberMeta(id: string, meta: Partial<SessionInfo>): void
  emit: Emitter
  dispatchQueued(s: Live, id: string): void
  invokeDriverSend(s: Live, sessionId: string, prompt: string, images: ImageInput[], taskId: string | undefined): void
  startSession(args: StartArgs): Promise<{ sessionId: string; cwd: string; engine: Live['engine'] }>
  closeSession(id: string): Promise<boolean>
  backgroundProcesses(id: string, processId?: string, stop?: boolean): Promise<unknown>
  sendMessage(
    id: string,
    text: string,
    owner?: string,
    images?: string[],
    delegation?: Delegation,
    chat?: undefined,
    replyTo?: undefined,
    replyQuote?: undefined,
    crossReply?: undefined,
    files?: string[],
    privateSend?: undefined,
    sourceView?: MessageSourceView,
  ): Promise<boolean>
}

export function sessionModels(host: Pick<SessionCommandHost, 'sessionInfo'>, s: Live, sessionId: string): ModelInfo[] {
  const models = host.sessionInfo(sessionId)?.models ?? []
  if (models.length) return models
  return s.engine === 'claude' && !s.nativeRemote ? cachedLocalClaudeModels() : []
}

export async function setPlanModeWithHost(
  host: SessionCommandHost,
  id: string,
  enabled: boolean,
  owner?: string,
): Promise<boolean> {
  const s = host.requireSession(id)
  host.assertEmployeeControl(s.cardId, owner)
  if (s.running) throw new Error('请先等待当前任务结束或停止任务')
  await s.driver.setPlan(enabled)
  s.planMode = enabled
  if (!owner) patchSession(s.cardId, { planMode: enabled })
  host.rememberMeta(id, { planMode: enabled })
  return true
}

export async function setFastModeWithHost(
  host: SessionCommandHost,
  id: string,
  enabled: boolean,
  owner?: string,
): Promise<boolean> {
  const s = host.requireSession(id)
  host.assertEmployeeControl(s.cardId, owner)
  if (s.running) throw new Error('请等待当前任务结束后再切换速度')
  if (enabled && !supportsFast(s.engine, activeModel(sessionModels(host, s, id), s.model))) {
    throw new Error('当前模型未提供官方 Fast 档位')
  }
  await s.driver.setFast(enabled)
  s.fastMode = enabled
  if (!owner) patchSession(s.cardId, { fastMode: enabled })
  host.rememberMeta(id, { fastMode: enabled })
  return true
}

export async function setEffortWithHost(
  host: SessionCommandHost,
  sessionId: string,
  effort?: EffortLevel | null,
  owner?: string,
): Promise<boolean> {
  const s = host.requireSession(sessionId)
  host.assertEmployeeControl(s.cardId, owner)
  if (s.running) throw new Error('请等待当前任务结束后再切换思考强度')
  const cleared = effort === null || effort === undefined
  const choices = modelEfforts(s.engine, activeModel(sessionModels(host, s, sessionId), s.model))
  if (!cleared && !choices.includes(effort)) {
    throw new Error(`当前模型支持的思考强度：${choices.join(', ') || '无'}；也可使用 default`)
  }
  await s.driver.setEffort(cleared ? null : effort)
  s.effort = cleared ? undefined : (effort as EffortLevel)
  if (!owner) patchSession(s.cardId, { effort: s.effort })
  host.rememberMeta(sessionId, { effort: s.effort })
  return true
}

export async function setModelWithHost(
  host: SessionCommandHost,
  sessionId: string,
  model?: string,
  owner?: string,
): Promise<boolean> {
  const s = host.requireSession(sessionId)
  host.assertEmployeeControl(s.cardId, owner)
  if (s.running) throw new Error('请等待当前任务结束后再切换模型')
  if (s.provider) model = deepSeekModel(s.provider, model)
  await s.driver.setModel(model)
  s.model = model
  if (!owner) patchSession(s.cardId, { model })
  host.rememberMeta(sessionId, { model })
  const selected = activeModel(sessionModels(host, s, sessionId), model)
  if (selected && s.effort && !modelEfforts(s.engine, selected).includes(s.effort)) {
    await setEffortWithHost(host, sessionId, null, owner)
  }
  if (selected && s.fastMode && !supportsFast(s.engine, selected)) {
    await setFastModeWithHost(host, sessionId, false, owner)
  }
  return true
}

export async function setRemoteAdminWithHost(
  host: SessionCommandHost,
  id: string,
  enabled: boolean,
): Promise<boolean> {
  const s = host.requireSession(id)
  host.assertEmployeeControl(s.cardId)
  if (!s.remote || s.nativeRemote || s.workRoot || s.engine !== 'codex') {
    throw new Error('远端主机管理开关仅适用于本地运行、通过 Tunnel 工作的 Codex 员工')
  }
  if (s.running) throw new Error('请等待当前任务结束后再更改远端权限')
  s.remoteAdmin = enabled
  patchSession(s.cardId, { remoteAdmin: enabled })
  host.rememberMeta(id, { remoteAdmin: enabled })
  return true
}

export async function setPermissionModeWithHost(
  host: SessionCommandHost,
  sessionId: string,
  mode: PermissionMode,
): Promise<boolean> {
  const s = host.requireSession(sessionId)
  host.assertEmployeeControl(s.cardId)
  if (s.running) throw new Error('请等待当前任务结束后再切换权限')
  if (mode === 'plan') return setPlanModeWithHost(host, sessionId, true)
  if (!['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'].includes(mode)) {
    throw new Error(`Unknown permission mode: ${mode}`)
  }
  await s.driver.setPermission(mode)
  s.permissionMode = mode
  s.planMode = false
  patchSession(s.cardId, { permissionMode: mode, planMode: false })
  host.rememberMeta(sessionId, { permissionMode: mode, planMode: false })
  return true
}

export async function setThinkingWithHost(
  host: SessionCommandHost,
  sessionId: string,
  enabled: boolean,
  owner?: string,
): Promise<boolean> {
  const s = host.requireSession(sessionId)
  host.assertEmployeeControl(s.cardId, owner)
  await s.driver.setThinking(enabled)
  s.thinkingEnabled = enabled
  if (!owner) patchSession(s.cardId, { thinking: enabled })
  host.rememberMeta(sessionId, { thinking: enabled })
  return true
}

/** Deterministic slash commands never become model prompts. */
export async function runSessionCommand(
  host: SessionCommandHost,
  id: string,
  text: string,
  owner?: string,
  delegation?: Delegation,
  sourceView?: MessageSourceView,
): Promise<boolean> {
  const match = text.trim().match(/^\/(\S+)(?:\s+([\s\S]*))?$/)
  if (!match) return false
  const s = host.requireSession(id)
  const meta = host.sessionInfo(id)!
  const name = match[1]
  const value = match[2]?.trim() ?? ''
  if (s.engine === 'codex' && ['compact', 'review'].includes(name)) {
    if (name === 'compact' && (!s.threadId || value)) throw new Error('用法：/compact，需要已有会话内容')
    return false
  }
  const command = mergeCommands([], s.engine, activeModel(meta.models, s.model)).find(
    (c) => c.name === name || c.aliases?.includes(name),
  )
  if (!command) {
    const native = meta.commands.find((c) => c.name === name || c.aliases?.includes(name))
    if (
      native &&
      (s.engine === 'antigravity' || (s.engine === 'claude' && !meta.terminalCommands?.includes(native.name)))
    ) {
      return false
    }
    throw new Error(`/${name} 当前不可通过此引擎的会话 API 执行。输入 /help 查看可用命令。`)
  }
  let result = ''
  switch (command.name) {
    case 'new': {
      if (value) throw new Error('用法：/new 或 /clear')
      await closeNativeCodexSession(id)
      patchSession(s.cardId, {
        nativeSessions: [],
        threadId: undefined,
        claudeSessionId: undefined,
        clineSessionId: undefined,
        piSessionId: undefined,
        piSessionFile: undefined,
        nativeOwnership: undefined,
        instructionContext: undefined,
      })
      clearPendingClonedContext(s.cardId, s)
      s.threadId = undefined
      s.sessionId = null
      s.running = false
      host.rememberMeta(id, { threadId: undefined, busy: false })
      host.emit('session:message', { sessionId: id, message: { type: 'conversation_reset' } })
      result = '已开始新的上下文，员工和工作目录保持不变。'
      break
    }
    case 'fork': {
      if (!value) {
        result = '用法：/fork 新员工名称。也可点击上方「克隆员工」选择工作目录。'
        break
      }
      if (owner) throw new Error('请通过 card.clone 在任务外克隆员工')
      const clone = await import('./employees').then((m) => m.cloneEmployee(s.cardId, { title: value }))
      result = `已克隆员工：${clone.title}\n员工 ID：${clone.id}\n工作目录：${clone.cwd}`
      break
    }
    case 'plan': {
      await setPlanModeWithHost(host, id, true, owner)
      if (value) {
        return host.sendMessage(
          id,
          value,
          owner,
          [],
          delegation,
          undefined,
          undefined,
          undefined,
          undefined,
          [],
          undefined,
          sourceView,
        )
      }
      result = '计划模式已开启。使用 /normal 返回执行模式。'
      break
    }
    case 'normal':
      await setPlanModeWithHost(host, id, false, owner)
      result = '已返回执行模式。'
      break
    case 'ps':
      result = JSON.stringify(await host.backgroundProcesses(id), null, 2)
      break
    case 'stop':
      await host.backgroundProcesses(id, undefined, true)
      result = '已停止此员工的后台终端。'
      break
    case 'skills':
    case 'mcp':
    case 'account':
    case 'usage': {
      result = JSON.stringify(await import('./engine-tools').then((m) => m.inspectEngine(id, command.name)), null, 2)
      break
    }
    case 'help':
      result = meta.commands
        .filter((c) => !meta.terminalCommands?.includes(c.name))
        .map((c) => `/${c.name} ${c.argumentHint} — ${c.description}`)
        .join('\n')
      break
    case 'status':
      result = JSON.stringify(
        {
          engine: s.engine,
          model: s.model,
          effort: s.effort ?? 'default',
          planMode: s.planMode ?? false,
          fastMode: s.fastMode ?? false,
          fastModeState: meta.fastModeState,
          fastModeDisabledReason: meta.fastModeDisabledReason,
          permission: s.permissionMode,
          cwd: s.cwd,
          nativeSessionId: s.threadId ?? s.sessionId,
        },
        null,
        2,
      )
      break
    case 'model': {
      const models = sessionModels(host, s, id)
      if (!value) {
        result = models
          .map((m) => `${m.value} — ${m.displayName}\n  effort: ${modelEfforts(s.engine, m).join(', ') || '无'}`)
          .join('\n')
        break
      }
      const [model, effort, ...extra] = value.split(/\s+/)
      if (extra.length) throw new Error('用法：/model <model> [effort]')
      const selected = activeModel(models, model)
      if (effort && !modelEfforts(s.engine, selected).includes(effort)) {
        throw new Error('所选模型不支持这个思考强度')
      }
      await setModelWithHost(host, id, model, owner)
      if (effort) await setEffortWithHost(host, id, effort as EffortLevel, owner)
      result = `模型：${model} · 思考：${s.effort ?? 'default'}`
      break
    }
    case 'effort':
      if (value) await setEffortWithHost(host, id, value === 'default' ? null : (value as EffortLevel), owner)
      result = `思考强度：${s.effort ?? 'default'}；可选：${modelEfforts(s.engine, activeModel(sessionModels(host, s, id), s.model)).join(', ')}`
      break
    case 'fast':
      if (value && !['on', 'off', 'status'].includes(value)) throw new Error('用法：/fast [on|off|status]')
      if (value !== 'status') await setFastModeWithHost(host, id, value ? value === 'on' : !s.fastMode, owner)
      result = `Fast：${s.fastMode ? '开启（更高用量）' : '关闭'}`
      break
    case 'permissions':
      if (value) {
        if (owner) throw new Error('定时任务不能更改员工权限')
        await setPermissionModeWithHost(host, id, value as PermissionMode)
      }
      result = `执行权限：${s.permissionMode}`
      break
  }
  host.emit('session:user', {
    sessionId: id,
    text,
    author: delegation?.requestedBy ?? requestContext().principal,
    ...(sourceView ? { sourceView } : {}),
  })
  host.emit('session:message', {
    sessionId: id,
    message: { type: 'system', subtype: 'local_command_output', content: result },
  })
  host.emit('session:turn-end', { sessionId: id })
  queueMicrotask(() => host.dispatchQueued(s, id))
  return true
}

/** One internal acknowledgment turn on the existing engine, before the accepted work prompt. */
export async function acknowledgeGroupRequestWithHost(
  host: SessionCommandHost,
  state: Live,
  sessionId: string,
  chat: ChatTaskContext,
  text: string,
  images: ImageInput[],
  taskId?: string,
): Promise<void> {
  const policy = chatAcknowledgmentPolicy(chat, state.cardId)
  let failure: string | undefined
  let resolve!: () => void
  let reject!: (error: Error) => void
  const completed = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  void completed.catch(() => {})
  state.acknowledging = true
  host.privateTurns.set(sessionId, (channel, payload: any) => {
    if (channel === 'session:codex' || channel === 'session:agent') {
      const event = payload.event
      if (event.kind === 'notice' && event.level === 'error') failure = event.text
    }
    if (channel === 'session:result' && !payload.success) failure = payload.error || 'The acknowledgment turn failed'
    if (channel === 'session:error') reject(Error(payload.message))
    if (['session:closed', 'session:interrupted'].includes(channel)) {
      reject(Object.assign(Error('Group acknowledgment was interrupted; work has not started'), { name: 'AbortError' }))
    }
    if (channel === 'session:end') reject(Error('Employee session closed before group acknowledgment'))
    if (channel === 'session:turn-end') failure ? reject(Error(failure)) : resolve()
  })
  const target = discussionTarget(chat)
  const prompt =
    '[Aexus ' +
    target.conversationType +
    ' acknowledgment]\n' +
    JSON.stringify({ ...chat, ...target, employeeId: state.cardId, mode: policy.mode, required: policy.required, muted: policy.muted }) +
    '\nRead the shared context in this conversation. ' +
    (policy.mode === 'awareness' ? 'This message is for your awareness, not a work assignment. ' : 'Core dispatches your work after this reading stage. ') +
    'This stage has no tools; Core records receipt on completion.\n[Accepted request]\n' +
    text
  let ackFailed = false
  try {
    host.invokeDriverSend(state, sessionId, prompt, images, taskId)
    updateChatDelivery(state.cardId, chat, { status: 'running', sessionId, ...(taskId ? { taskId } : {}) })
    await completed
    await state.driver.whenIdle()
    if (host.getLive(sessionId) !== state || state.currentTask?.messageId !== taskId) {
      throw Error('Employee task changed before shared reading completed')
    }
    chatAcknowledgmentPolicy(chat, state.cardId)
    validateDelegation(state.currentTask?.delegation, state.cardId)
    const now = Date.now()
    updateChatDelivery(state.cardId, chat, { deliveredAt: now, readAt: now })
  } catch (error) {
    ackFailed = true
    if (state.running && (error as Error).name !== 'AbortError') await state.driver.interrupt().catch(() => {})
    await state.driver.whenIdle()
    throw error
  } finally {
    host.privateTurns.delete(sessionId)
    state.acknowledging = false
    if (host.getLive(sessionId) === state) {
      host.rememberMeta(sessionId, { busy: state.running })
      if ((ackFailed || state.currentTask?.messageId !== taskId) && !state.running && state.pendingMessages?.length) {
        queueMicrotask(() => host.dispatchQueued(state, sessionId))
      }
    }
  }
}

/** Optional warm-up probe: keeps native context hidden from public history and never hard-fails on skipped doc tool calls. */
export async function runPrivateInitializationWithHost(
  host: SessionCommandHost,
  employeeId: string,
  prompt: string,
  signal: AbortSignal,
): Promise<PrivateInitializationOutcome> {
  if (!isInitializer(employeeId)) throw Error('Initialization requires the private Core job context')
  signal.throwIfAborted()
  const { sessionId } = await host.startSession({ cardId: employeeId })
  if (signal.aborted) {
    await host.closeSession(sessionId)
    signal.throwIfAborted()
  }
  const state = host.requireSession(sessionId)
  state.privateInitialization = true
  if (state.running) throw Error('Cannot initialize an active user turn')
  const closeDocumentation = beginDocumentationRead(state)
  let resolve!: (outcome: PrivateInitializationOutcome) => void
  let reject!: (error: Error) => void
  const completed = new Promise<PrivateInitializationOutcome>((yes, no) => {
    resolve = yes
    reject = no
  })
  void completed.catch(() => {})
  host.privateTurns.set(sessionId, (channel, payload: any) => {
    try {
      if (channel === 'session:message') {
        const message = payload.message
        if (message.type === 'result' && (message.is_error || String(message.subtype).startsWith('error'))) {
          reject(Error('引擎初始化失败：' + (message.errors?.join('; ') || message.result || message.subtype)))
          return
        }
      }
      if (channel === 'session:codex' || channel === 'session:agent') {
        if (payload.event.kind === 'notice' && payload.event.level === 'error') {
          reject(Error(payload.event.text))
          return
        }
      }
      if (channel === 'session:result' && payload.success === false) reject(Error(payload.error || '引擎初始化失败'))
      if (channel === 'session:error') reject(Error(payload.message))
      if (['session:end', 'session:closed', 'session:interrupted'].includes(channel)) {
        reject(Error('初始化尚未完成，引擎连接已结束。'))
      }
      if (channel === 'session:turn-end') {
        const docStatus = documentationReadStatus(state)
        const missingDocs = [...(!docStatus.identity ? ['identity'] : []), ...(!docStatus.index ? ['index'] : [])]
        resolve({
          docsVerified: docStatus.complete,
          missingDocs,
          ...(docStatus.complete ? {} : { warning: '模型首轮未调用只读文档工具，已自动放行并在首次对话注入上下文。' }),
        })
      }
    } catch (error) {
      reject(error as Error)
    }
  })
  const cancel = () => reject(signal.reason instanceof Error ? signal.reason : Error('初始化已取消。'))
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    await host.sendMessage(sessionId, prompt)
    const outcome = await completed
    await state.driver.whenIdle()
    signal.throwIfAborted()
    if (!host.hasLive(sessionId)) throw Error('初始化连接已关闭。')
    if (outcome.docsVerified) markEmployeeContextVerified(state)
    return outcome
  } catch (error) {
    await host.closeSession(sessionId).catch(() => {})
    throw error
  } finally {
    closeDocumentation()
    signal.removeEventListener('abort', cancel)
    host.privateTurns.delete(sessionId)
    state.privateInitialization = false
    state.currentTask = undefined
    if (host.hasLive(sessionId)) host.rememberMeta(sessionId, { currentTask: undefined, busy: false })
  }
}
