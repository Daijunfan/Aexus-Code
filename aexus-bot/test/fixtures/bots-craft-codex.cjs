#!/usr/bin/env node
// Deterministic Codex protocol fixture for Bots View Multi-Agent Command Craft E2E:
// - Performs real initialization documentation reads
// - Emits realistic commandExecution tool calls (with optional .hold-user pause mid-tool for live Peek Drawer inspection)
// - Supports .ack-fail for deterministic delivery failure + Reassign/Retry verification
// - Supports .auto-post or .work-post.json for visible group replies via real MCP tool
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const rl = require('node:readline').createInterface({ input: process.stdin })

const control = process.env.AC_INIT_FIXTURE
if (!control) throw Error('AC_INIT_FIXTURE is required')
const employee = process.env.AEXUS_BOT_EMPLOYEE || 'catalog'
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const event = (method, params) => send({ method, params })

let thread = ''
let cwd = process.cwd()
let turn = ''
let activeTurn = false
let timer
let generation = 0
let environments = []
let discussionUrl
let enabledTools = []
let steeredPrompts = []

const note = (suffix, value) => {
  const file = path.join(control, employee + '-' + suffix + '.json')
  const tmp = file + '.' + process.pid + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, file)
}

async function nativeTool(name, input, callId = 'fixture-tool-' + crypto.randomUUID()) {
  if (!discussionUrl || !enabledTools.includes(name)) throw Error('Fixture received no enabled native ' + name)
  const mcp = async (method, params, id) => {
    const response = await fetch(discussionUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if (!response.ok) throw Error('Company MCP transport failed: ' + response.status)
    return response.json()
  }
  const list = await mcp('tools/list', {}, callId + '-list')
  if (!list.result?.tools?.some((tool) => tool.name === name)) throw Error('Tool not exposed by MCP: ' + name)
  event('item/started', { threadId: thread, turnId: turn, item: { id: callId, type: 'mcpToolCall', tool: name, arguments: input } })
  const result = await mcp('tools/call', { name, arguments: input }, callId)
  event('item/completed', {
    threadId: thread,
    turnId: turn,
    item: {
      id: callId,
      type: 'mcpToolCall',
      tool: name,
      result,
      status: result.error || result.result?.isError ? 'failed' : 'completed',
    },
  })
  return result
}

async function initialize(active) {
  const file = (suffix) => path.join(control, employee + suffix)
  while (active === generation && !fs.existsSync(file('.release')) && !fs.existsSync(path.join(control, 'release-all'))) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  if (active !== generation) return
  for (const operation of ['identity', 'index']) {
    const reply = await nativeTool('aexus_bot_documentation', { operation })
    if (reply.error || reply.result?.isError) {
      throw Error(reply.error?.message ?? reply.result?.content?.[0]?.text ?? 'Documentation tool failed')
    }
  }
}

function groupContextFromPrompt(text) {
  const marker = '[Group request]\n'
  if (!text.includes(marker)) return null
  try {
    return JSON.parse(text.split(marker)[1].split('\n')[0])
  } catch {
    return null
  }
}

async function acknowledgmentText(text, active) {
  const file = (suffix) => path.join(control, employee + suffix)
  while (active === generation && fs.existsSync(file('.hold-ack'))) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  if (active !== generation) return ''
  return 'Acknowledged.'
}

rl.on('line', (line) => {
  const request = JSON.parse(line)
  const p = request.params || {}
  const result = (value) => send({ id: request.id, result: value })
  if (request.id === undefined || !request.method) return
  switch (request.method) {
    case 'initialize':
      return result({ userAgent: 'bots-craft-fixture' })
    case 'config/read':
      return result({ config: {} })
    case 'skills/list':
      return result({ data: [{ skills: [] }] })
    case 'mcpServerStatus/list':
      return result({ data: [] })
    case 'account/read':
      return result({ account: { type: 'apiKey' }, requiresOpenaiAuth: false })
    case 'account/rateLimits/read':
      return result({ rateLimits: { primary: { usedPercent: 5 } } })
    case 'thread/name/set':
      return result({})
    case 'model/list':
      return result({
        data: [
          {
            id: 'gpt-6-luna',
            model: 'gpt-6-luna',
            displayName: 'Fixture Luna',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
            defaultReasoningEffort: 'low',
          },
        ],
        nextCursor: null,
      })
    case 'thread/fork':
      return result({ thread: { id: crypto.randomUUID(), turns: [] } })
    case 'thread/start':
    case 'thread/resume':
      thread = p.threadId || crypto.randomUUID()
      cwd = p.cwd || cwd
      discussionUrl = p.config?.['mcp_servers.aexus_bot']?.url
      enabledTools = p.config?.['mcp_servers.aexus_bot']?.enabled_tools ?? []
      environments = p.environments ?? [{ environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] }]
      return result({ thread: { id: thread, turns: [] } })
    case 'thread/backgroundTerminals/list':
      return result({ data: [], nextCursor: null })
    case 'thread/unsubscribe':
      return result({})
    case 'thread/read':
      if (thread && p.threadId === thread && p.includeTurns === false) {
        return result({ thread: { id: thread, cwd, environments, turns: [] } })
      }
      return send({ id: request.id, error: { code: -32000, message: 'thread not found' } })
    case 'turn/steer': {
      const file = (suffix) => path.join(control, employee + suffix)
      if (fs.existsSync(file('.steer-fail'))) {
        return send({ id: request.id, error: { code: -32000, message: 'fixture steer rejected' } })
      }
      if (!activeTurn || (p.expectedTurnId && p.expectedTurnId !== turn)) {
        return send({
          id: request.id,
          error: {
            code: -32000,
            message: `stale or inactive turn: expectedTurnId=${p.expectedTurnId} activeTurn=${activeTurn} turn=${turn}`,
          },
        })
      }
      steeredPrompts.push((p.input || []).map((x) => x.text || '').join(''))
      note('steer', { thread, turn, expectedTurnId: p.expectedTurnId, input: p.input, at: Date.now() })
      if (fs.existsSync(file('.race-post-during-steer'))) {
        const sCtx = groupContextFromPrompt(steeredPrompts[steeredPrompts.length - 1])
        const steerReqId = request.id
        const steerTurn = turn
        ;(async () => {
          try {
            const steerRes = sCtx
              ? await nativeTool('aexus_bot_discussion_post', {
                  conversationType: 'group',
                  conversationId: sCtx.conversationId,
                  messageId: sCtx.messageId,
                  text: `In-flight steered post for ${sCtx.messageId.slice(-6)}`,
                })
              : { error: { message: 'missing steered group context' } }
            note('steer-post-inflight', steerRes)
          } catch (err) {
            note('steer-post-inflight', { error: { message: err instanceof Error ? err.message : String(err) } })
          } finally {
            send({ id: steerReqId, result: { turnId: steerTurn } })
          }
        })()
        return
      }
      if (fs.existsSync(file('.race-complete-before-steer-reply'))) {
        const finishingTurn = turn
        generation++
        clearInterval(timer)
        activeTurn = false
        event('item/completed', { threadId: thread, turnId: finishingTurn, item: { id: 'answer', type: 'agentMessage', text: 'Done during steer' } })
        event('turn/completed', { threadId: thread, turn: { id: finishingTurn, status: 'completed' } })
        setTimeout(() => result({ turnId: finishingTurn }), 70)
        return
      }
      if (fs.existsSync(file('.race-fail-after-complete'))) {
        const finishingTurn = turn
        generation++
        clearInterval(timer)
        activeTurn = false
        event('item/completed', { threadId: thread, turnId: finishingTurn, item: { id: 'answer', type: 'agentMessage', text: 'Done before steer fail' } })
        event('turn/completed', { threadId: thread, turn: { id: finishingTurn, status: 'completed' } })
        setTimeout(() => send({ id: request.id, error: { code: -32000, message: 'turn already ended' } }), 70)
        return
      }
      return result({ turnId: turn })
    }
    case 'turn/start': {
      const file = (suffix) => path.join(control, employee + suffix)
      const startTurnNow = () => {
      turn = crypto.randomUUID()
      activeTurn = true
      steeredPrompts = []
      if (p.environments !== undefined) environments = p.environments
      const active = ++generation
      const text = (p.input || []).map((x) => x.text || '').join('')
      const hidden = text.includes('[Aexus initialization]')
      const ack = /^\[Aexus (group|channel) acknowledgment\]\n/.test(text)

      if (!hidden && !ack) {
        note('work', { thread, turn, text, at: Date.now() })
        const lastLine = text.trim().split('\n').at(-1) || ''
        fs.appendFileSync(path.join(control, employee + '-starts.log'), turn + ':' + lastLine + '\n')
      }
      result({ turn: { id: turn, status: 'inProgress' } })
      event('turn/started', { threadId: thread, turn: { id: turn } })

      let ackText = ''
      let cmdId = ''
      let cmdText = ''
      let postedReply = false

      const finishWork = async () => {
        if (cmdId) {
          event('item/completed', {
            threadId: thread,
            turnId: turn,
            item: {
              id: cmdId,
              type: 'commandExecution',
              command: cmdText,
              aggregatedOutput: 'src/main/chat-groups.ts: reassignChatMessage()\nsrc/renderer/src/chat/AgentLivePeekDrawer.tsx: Live Peek Ready\n',
              exitCode: 0,
            },
          })
          cmdId = ''
        }
        const ctx = groupContextFromPrompt(text)
        if (!postedReply && ctx && (fs.existsSync(file('.auto-post')) || fs.existsSync(path.join(control, 'auto-post-all')))) {
          postedReply = true
          const replyText = fs.existsSync(file('.reply.txt'))
            ? fs.readFileSync(file('.reply.txt'), 'utf8').trim()
            : `Completed analysis for: ${ctx.messageId.slice(-6)} (${text.includes('reassignment') ? 'Handoff accepted' : 'Primary run'})`
          try {
            await nativeTool('aexus_bot_discussion_post', {
              conversationType: 'group',
              conversationId: ctx.conversationId,
              messageId: ctx.messageId,
              text: replyText,
            })
          } catch {
            /* ignore if muted */
          }
        }
        if (fs.existsSync(file('.post-steered')) && steeredPrompts.length > 0) {
          const sCtx = groupContextFromPrompt(steeredPrompts[steeredPrompts.length - 1])
          if (sCtx) {
            try {
              const steerRes = await nativeTool('aexus_bot_discussion_post', {
                conversationType: 'group',
                conversationId: sCtx.conversationId,
                messageId: sCtx.messageId,
                text: `Steered reply for ${sCtx.messageId.slice(-6)}`,
              })
              note('steer-post', steerRes)
            } catch (err) {
              note('steer-post', { error: { message: err instanceof Error ? err.message : String(err) } })
            }
            if (fs.existsSync(file('.post-steered-check-bogus'))) {
              try {
                const bogusRes = await nativeTool('aexus_bot_discussion_post', {
                  conversationType: 'group',
                  conversationId: sCtx.conversationId,
                  messageId: 'bogus-unsteered-message-id',
                  text: 'Should be rejected by discussion tool scope',
                })
                note('steer-post-bogus', bogusRes)
              } catch (err) {
                note('steer-post-bogus', { error: { message: err instanceof Error ? err.message : String(err) } })
              }
            }
          }
        }
        const finalText = fs.existsSync(file('.reply.txt'))
          ? fs.readFileSync(file('.reply.txt'), 'utf8').trim()
          : 'Task verification complete via deterministic tool inspection.'
        event('item/completed', { threadId: thread, turnId: turn, item: { id: 'answer', type: 'agentMessage', text: finalText } })
        activeTurn = false
        event('turn/completed', { threadId: thread, turn: { id: turn, status: 'completed' } })
      }

      const complete = () => {
        if (hidden && !fs.existsSync(file('.release')) && !fs.existsSync(path.join(control, 'release-all'))) return
        if (ack && fs.existsSync(file('.hold-ack'))) return
        if (!hidden && !ack && fs.existsSync(file('.hold-user'))) return
        clearInterval(timer)
        const failure =
          (hidden && fs.existsSync(file('.fail'))) ||
          (ack && fs.existsSync(file('.ack-fail'))) ||
          (!hidden && !ack && fs.existsSync(file('.work-fail')))
        if (failure) {
          activeTurn = false
          event('turn/completed', {
            threadId: thread,
            turn: { id: turn, status: 'failed', error: { message: ack ? 'fixture acknowledgment failure' : 'fixture work failure' } },
          })
          return
        }
        if (hidden) {
          event('item/completed', { threadId: thread, turnId: turn, item: { id: 'answer', type: 'agentMessage', text: 'OK' } })
          activeTurn = false
          event('turn/completed', { threadId: thread, turn: { id: turn, status: 'completed' } })
          return
        }
        if (ack) {
          event('item/completed', { threadId: thread, turnId: turn, item: { id: 'answer', type: 'agentMessage', text: ackText } })
          activeTurn = false
          event('turn/completed', { threadId: thread, turn: { id: turn, status: 'completed' } })
          return
        }
        void finishWork()
      }

      void (ack
        ? acknowledgmentText(text, active).then((v) => {
            ackText = v
          })
        : hidden
          ? initialize(active)
          : Promise.resolve().then(() => {
              // Emit a realistic running tool immediately so the Live Tool Peek Drawer shows real tool execution!
              cmdId = 'cmd-' + crypto.randomUUID()
              cmdText = fs.existsSync(file('.tool-cmd.txt'))
                ? fs.readFileSync(file('.tool-cmd.txt'), 'utf8').trim()
                : 'rg -n "bots-command-craft" src/renderer/src/chat'
              event('item/started', {
                threadId: thread,
                turnId: turn,
                item: { id: cmdId, type: 'commandExecution', command: cmdText },
              })
              event('item/commandExecution/outputDelta', {
                threadId: thread,
                turnId: turn,
                itemId: cmdId,
                delta: 'Inspecting live multi-agent delivery receipts and tool streams...\n',
              })
            })
      ).then(
        () => {
          if (active === generation) timer = setInterval(complete, 50)
        },
        (err) => {
          if (active === generation) {
            activeTurn = false
            event('turn/completed', {
              threadId: thread,
              turn: { id: turn, status: 'failed', error: { message: err.message } },
            })
          }
        },
      )
      }
      if (fs.existsSync(file('.delay-turn-start'))) setTimeout(startTurnNow, 300)
      else startTurnNow()
      return
    }
    case 'turn/interrupt':
      generation++
      clearInterval(timer)
      activeTurn = false
      result({})
      return event('turn/completed', { threadId: thread, turn: { id: turn, status: 'interrupted' } })
    default:
      return result({})
  }
})

process.on('SIGTERM', () => {
  clearInterval(timer)
  process.exit(0)
})
rl.on('close', () => process.exit(0))
