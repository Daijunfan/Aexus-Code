import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { atomicJson, readJson } from '../atomic-file'
import { DEFAULT_DELAY_SECONDS, WORKFLOW_LIMIT, workflowSteps, type SavedWorkflow, type WorkflowLibrary, type WorkflowRun, type WorkflowSpec } from '../../shared/chat-workflows'
import type { ChatProviderId } from '../../shared/chats'
import { getProviderProfile, normalizeConnectorKey, resolveProviderMode } from '../../shared/chats-capabilities'
import { getProviderById } from './adapters'
import type { RelayEngine } from './relay-engine'
import type { ChatsEmitFn } from './types'

/** A single small queue owned by Core. No browser timer, automatic replay, or parallel fan-out. */
export class ChatWorkflows {
  private readonly file: string
  private library: WorkflowLibrary
  private active?: { controller: AbortController; done: Promise<void> }

  constructor(root: string, private engine: RelayEngine, private emit: ChatsEmitFn) {
    this.file = path.join(root,'workflows.json')
    this.library = readJson<WorkflowLibrary>(this.file, () => ({ items: [] }), x => Array.isArray((x as WorkflowLibrary)?.items))
    if (this.library.run?.state === 'running') {
      this.library.run.state = 'interrupted'
      delete this.library.run.nextAt
      this.save(this.library)
    }
  }

  list() { return this.library }

  private save(library: WorkflowLibrary) {
    atomicJson(this.file,library,true,'background')
    this.library = library
    this.emit('chats:changed',{ kind:'workflows' })
  }

  private get(id: string, revision: number) {
    const current = this.library.items.find(w => w.id === id)
    if (!current || current.revision !== revision) throw Error('内容已更新或删除，请重新打开。')
    return current
  }

  private normalize(spec: WorkflowSpec): WorkflowSpec {
    if (!spec.perProvider) return spec
    const settings: WorkflowSpec['perProvider'] = {}
    for (const provider of Object.keys(spec.perProvider) as ChatProviderId[]) {
      if (spec.kind !== 'workflow' || !spec.providers?.includes(provider)) throw Error('设置中包含未选择的服务。')
      const {mode,connectors} = spec.perProvider[provider]!
      const option = mode ? resolveProviderMode(provider,mode) : null
      if (mode && !option) throw Error(`${provider} 不支持模式 ${mode}。`)
      const apps = (connectors ?? []).map(normalizeConnectorKey)
      if (apps.length && !getProviderProfile(provider).supportsNativeMentions) throw Error(`${provider} 不支持 @ 应用。`)
      if (apps.some(id=>!id) || apps.length !== new Set(apps).size) throw Error('应用名称不能为空或重复。')
      settings[provider] = {...(option ? {mode:option.id} : {}), ...(apps.length ? {connectors:apps} : {})}
    }
    return {...spec,perProvider:settings}
  }

  private prepare(original: WorkflowSpec) {
    const spec = this.normalize(original)
    if (!spec.template.trim()) throw Error('请填写提示词。')
    const steps = workflowSteps(spec)
    if (spec.kind === 'workflow') {
      if (!steps.length) throw Error(`选择服务并确保本次共 1 至 ${WORKFLOW_LIMIT} 个会话。`)
      if (steps.some(s => !s.value.trim() || !s.prompt.trim() || s.prompt.length > 100000)) throw Error('请检查变量和消息长度。')
      if (steps.some(s => !getProviderById(s.providerId) || (s.providerId === 'fixture' && !this.engine.config.fixtureMode))) throw Error('选择可用的网页服务。')
    }
    return {spec, steps, delaySeconds: spec.delaySeconds ?? DEFAULT_DELAY_SECONDS}
  }

  preview(input: WorkflowSpec) {
    const {steps,delaySeconds} = this.prepare(input)
    return {steps,delaySeconds}
  }

  upsert(spec: WorkflowSpec, id?: string, expectedRevision?: number) {
    if (!spec.name.trim()) throw Error('请输入名称。')
    const prepared = this.prepare(spec)
    const current = id ? this.get(id,expectedRevision ?? -1) : undefined
    const item: SavedWorkflow = {...prepared.spec, name:spec.name.trim(), id:current?.id ?? randomUUID(), revision:(current?.revision ?? 0)+1}
    this.save({...this.library,items:[item,...this.library.items.filter(w => w.id !== item.id)]})
    return item
  }

  remove(id: string, revision: number) {
    this.get(id,revision)
    if (this.active && this.library.run?.workflowId === id) throw Error('请先停止本次工作流。')
    this.save({...this.library,items:this.library.items.filter(w => w.id !== id)})
    return {deleted:true, id}
  }

  run(id: string, revision: number) {
    const item = this.get(id,revision)
    if (item.kind !== 'workflow') throw Error('提示词只能插入草稿。')
    if (this.active) throw Error('已有一批消息正在执行。')
    const {spec,steps,delaySeconds} = this.prepare(item)
    // Check all selected names before creating the first chat. Actual activation still requires a live receipt.
    for (const pid of spec.providers ?? []) {
      const requested = spec.perProvider?.[pid]?.connectors
      if (!requested?.length) continue
      const known = new Set(this.engine.providerApps(pid).map(choice=>normalizeConnectorKey(choice.label)))
      const missing = requested.filter(id=>!known.has(id))
      if (missing.length) throw Error(`请同步 ${getProviderProfile(pid).shortLabel} 的网页应用并确认 ${missing.join('、')}，本批尚未发送。`)
    }
    const run: WorkflowRun = {id:randomUUID(),workflowId:id,name:item.name,state:'running',completed:0,total:steps.length,characterIds:[]}
    const controller = new AbortController()
    const {signal} = controller
    const publish = () => this.save({...this.library,run:structuredClone(run)})
    publish()
    const execute = async () => {
      try {
        for (const step of steps) {
          if (run.completed) {
            run.nextAt = Date.now()+delaySeconds*1000
            publish()
            await sleep(delaySeconds*1000,undefined,{signal})
            delete run.nextAt
          }
          signal.throwIfAborted()
          const mode = step.mode ? resolveProviderMode(step.providerId,step.mode) : null
          const char = await this.engine.store.create({
            providerMode:mode?.applyProviderMode ?? undefined,
            tools:mode?.applyTools ? [...mode.applyTools] : undefined,
            effort:mode?.applyEffort,
            name:`${item.name.slice(0,52)} · ${run.completed+1} · ${step.providerId}`, providerId:step.providerId,
          })
          run.characterIds.push(char.id)
          publish()
          signal.throwIfAborted()
          const result = await this.engine.sendToCharacters({
            characterIds:[char.id],prompt:step.prompt,connectors:step.connectors,signal,
          })
          signal.throwIfAborted()
          const reply = result.results[0]
          if (!reply?.ok) throw Error(reply?.error || '网页没有确认本条消息。')
          run.completed++
        }
        run.state = 'completed'
      } catch (error) {
        run.state = signal.aborted ? 'stopped' : 'failed'
        if (!signal.aborted) run.error = (error as Error).message
      } finally {
        delete run.nextAt
        this.active = undefined
        publish()
      }
    }
    this.active = { controller, done: Promise.resolve().then(execute) }
    return this.library.run
  }

  stop(runId: string) {
    if (this.library.run?.id !== runId) throw Error('这批发送已结束。')
    this.active?.controller.abort()
    return {stopping:Boolean(this.active)}
  }

  async close() {
    this.active?.controller.abort()
    await this.active?.done
  }
}
