import type { ChildProcess } from 'node:child_process'
import type { Args, WaitingTurnState } from './codex-native-types'
import { safeWriteJsonLine, type JsonlPendingMap } from './protocol-lines'

export type CodexLineHandlerContext = {
  getArgs: () => Args
  getWaiting: () => WaitingTurnState | undefined
  receipt: () => void
  getThreadId: () => string
  setThreadId: (threadId: string) => void
  getTurnId: () => string
  setTurnId: (turnId: string) => void
  setLoaded: (loaded: boolean) => void
  setWorking: (working: boolean) => void
  getCompact: () => boolean
  incoming: Map<string | number, AbortController>
  lifetime: AbortController
  child: ChildProcess
  requests: JsonlPendingMap
}

export function createCodexLineHandler(ctx: CodexLineHandlerContext): (line: string) => void {
  return (line: string) => {
    let event: any
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    const args = ctx.getArgs()
    const waiting = ctx.getWaiting()
    if (event.id !== undefined && event.method) {
      if (
        waiting &&
        typeof event.params?.turnId === 'string' &&
        [
          'item/commandExecution/requestApproval',
          'item/fileChange/requestApproval',
          'tool/requestUserInput',
        ].includes(event.method)
      ) {
        waiting.processing.add(event.params.turnId)
        ctx.receipt()
      }
      const controller = new AbortController()
      const parent = waiting ? args.signal : ctx.lifetime.signal
      const cancel = () => controller.abort()
      ctx.incoming.set(event.id, controller)
      parent.addEventListener('abort', cancel, { once: true })
      if (parent.aborted) cancel()
      const reply = (value: unknown) => {
        if (ctx.incoming.get(event.id) === controller) {
          safeWriteJsonLine(ctx.child.stdin, value)
        }
      }
      const cleanup = () => {
        if (ctx.incoming.get(event.id) === controller) ctx.incoming.delete(event.id)
        parent.removeEventListener('abort', cancel)
      }
      if (args.onRequest) {
        void args
          .onRequest(event.method, event.params, controller.signal)
          .then(
            (result) => reply({ id: event.id, result }),
            (error) => reply({ id: event.id, error: { code: -32000, message: String(error) } }),
          )
          .finally(cleanup)
      } else {
        reply({ id: event.id, error: { code: -32601, message: 'Interactive requests are unavailable' } })
        cleanup()
      }
      return
    }
    if (ctx.requests.resolveResponse(event)) return

    const p = event.params ?? {}
    const item = p.item
    if (event.method === 'serverRequest/resolved') {
      const controller = ctx.incoming.get(p.requestId)
      ctx.incoming.delete(p.requestId)
      controller?.abort()
    }
    if (event.method === 'thread/started' && (!ctx.getThreadId() || p.thread?.id === ctx.getThreadId())) {
      ctx.setThreadId(p.thread.id)
      args.onEvent({ kind: 'thread', threadId: ctx.getThreadId() })
    }
    if (p.threadId && ctx.getThreadId() && p.threadId !== ctx.getThreadId()) return
    if (event.method === 'thread/closed') {
      ctx.setLoaded(false)
      ctx.setWorking(false)
      ctx.setTurnId('')
      ctx.getWaiting()?.reject(new Error('原生会话已关闭，请重试连接'))
    }
    const processing =
      (typeof p.delta === 'string' &&
        p.delta.length > 0 &&
        ['item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/summaryTextDelta'].includes(
          event.method,
        )) ||
      (event.method === 'item/started' &&
        item &&
        [
          'commandExecution',
          'fileChange',
          'mcpToolCall',
          'webSearch',
          'collabAgentToolCall',
          'dynamicToolCall',
          'imageGeneration',
          'imageView',
          'subAgentActivity',
        ].includes(item.type)) ||
      (event.method === 'item/completed' &&
        item &&
        ((['agentMessage', 'plan'].includes(item.type) && !!item.text) ||
          (item.type === 'reasoning' && !![...(item.summary ?? []), ...(item.content ?? [])].join(''))))
    const activeWaiting = ctx.getWaiting()
    if (activeWaiting && typeof p.turnId === 'string' && processing) {
      activeWaiting.processing.add(p.turnId)
      ctx.receipt()
    }
    const id = (value: string | undefined) => (value ? `${p.turnId ?? ctx.getTurnId()}:${value}` : undefined)
    if (event.method === 'item/agentMessage/delta' || event.method === 'item/plan/delta') {
      args.onEvent({ kind: 'text-delta', id: id(p.itemId)!, text: p.delta })
    }
    if (event.method === 'item/reasoning/summaryTextDelta') {
      args.onEvent({ kind: 'reasoning-delta', id: id(p.itemId)!, text: p.delta })
    }
    if (event.method === 'item/commandExecution/outputDelta') {
      args.onEvent({ kind: 'tool-delta', id: id(p.itemId)!, output: p.delta })
    }
    const extraTool =
      item &&
      [
        'mcpToolCall',
        'webSearch',
        'collabAgentToolCall',
        'dynamicToolCall',
        'imageGeneration',
        'imageView',
        'subAgentActivity',
      ].includes(item.type)
    if (event.method === 'item/started' && extraTool) {
      args.onEvent({
        kind: 'tool-start',
        id: id(item.id)!,
        name: item.tool || item.type,
        command: JSON.stringify(item.arguments ?? item.action ?? item),
      })
    }
    if (event.method === 'item/completed' && extraTool) {
      args.onEvent({
        kind: 'tool-end',
        id: id(item.id)!,
        name: item.tool || item.type,
        command: JSON.stringify(item.arguments ?? item.action ?? {}),
        output: JSON.stringify(item.result ?? item.contentItems ?? item.error ?? item),
        exitCode: item.status === 'failed' || item.error ? 1 : 0,
      })
      if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') {
        for (const childId of item.receiverThreadIds ?? []) {
          args.onEvent({ kind: 'child-thread', threadId: childId })
        }
      }
    }
    if (event.method === 'thread/tokenUsage/updated') {
      args.onEvent({ kind: 'usage', usage: p.tokenUsage })
    }
    if (event.method === 'turn/started' && p.turn) {
      const startedTurnId = p.turn.id ?? ''
      ctx.setTurnId(startedTurnId)
      ctx.setWorking(true)
      const w = ctx.getWaiting()
      if (w) {
        w.turnId ??= startedTurnId
        w.onTurnReady?.()
      } else {
        args.onEvent({ kind: 'background-turn', busy: true })
      }
      args.onEvent({ kind: 'turn-start' })
    }
    if (event.method === 'item/started' && ['commandExecution', 'fileChange'].includes(item?.type)) {
      args.onEvent({
        kind: 'tool-start',
        id: id(item.id)!,
        name: item.type === 'fileChange' ? 'file_change' : undefined,
        command: item.command || 'apply_patch',
      })
    }
    if (event.method === 'item/completed') {
      if (['agentMessage', 'plan'].includes(item.type) && item.text) {
        args.onEvent({
          kind: 'text',
          id: id(item.id),
          text: item.text,
          phase: item.type === 'plan' ? 'commentary' : (item.phase ?? undefined),
        })
      }
      if (item.type === 'exitedReviewMode' && item.review) {
        args.onEvent({
          kind: 'text',
          id: id(item.id),
          text: typeof item.review === 'string' ? item.review : JSON.stringify(item.review, null, 2),
        })
      }
      if (item.type === 'reasoning') {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join('\n')
        if (text) args.onEvent({ kind: 'reasoning', id: id(item.id), text })
      }
      if (item.type === 'commandExecution') {
        args.onEvent({
          kind: 'tool-end',
          id: id(item.id)!,
          command: item.command,
          output: item.aggregatedOutput ?? '',
          exitCode: item.exitCode ?? null,
        })
      }
      if (item.type === 'fileChange') {
        args.onEvent({
          kind: 'tool-end',
          id: id(item.id)!,
          name: 'file_change',
          command: 'apply_patch',
          output: JSON.stringify(item.changes),
          exitCode: item.status === 'failed' ? 1 : 0,
        })
      }
    }
    if (
      ctx.getCompact() &&
      (event.method === 'thread/compacted' ||
        (event.method === 'item/completed' && item?.type === 'contextCompaction'))
    ) {
      ctx.setWorking(false)
      args.onEvent({ kind: 'notice', level: 'info', text: '上下文压缩完成' })
      ctx.getWaiting()?.resolve()
    }
    if (event.method === 'turn/completed') {
      ctx.setWorking(false)
      const w = ctx.getWaiting()
      if (w && (!p.turn?.id || !w.turnId || w.turnId === p.turn.id)) {
        ctx.setTurnId('')
        if (p.turn?.status === 'failed') {
          w.reject(new Error(p.turn.error?.message || 'Turn failed'))
        } else {
          w.resolve()
        }
      } else {
        ctx.setTurnId('')
        args.onEvent({ kind: 'background-turn', busy: false })
      }
    }
    if (event.method === 'error') {
      if (p.willRetry) {
        args.onEvent({
          kind: 'notice',
          level: 'info',
          text: p.error?.message || 'Codex 连接中断，正在重试…',
        })
      } else {
        const error = new Error(p.error?.message || 'Engine error')
        const w = ctx.getWaiting()
        if (w) w.reject(error)
        else args.onEvent({ kind: 'notice', level: 'error', text: error.message })
      }
    }
  }
}
