import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { BoardEngineRun, BoardEngineSpec, BoardEngineView, BoardRule } from '../../shared/board-engine'
import { WORKFLOW_LIMIT } from '../../shared/chat-workflows'
import type { ChatBoardTurn } from '../../shared/chats'
import type { RequestContext } from '../../shared/management'
import { atomicJson, readJson } from '../atomic-file'
import { authorize, requestContext, withCaller } from '../authorization'
import { onCoreEvent, onNewChannelPost } from '../core-events'
import { quickSendBoardTurn, sendBoardTurn, stopBoardRuns, syncBoardTurnLive } from './boards'
import { compileRule, recipients, renderStep, upcoming, type TriggerData } from './board-program'
import type { ChatsRuntime } from './index'
import type { ChatsEmitFn } from './types'

type Receipt = BoardEngineRun & { digest:string }
type Engine = Omit<BoardEngineView,'runs'> & { owner:RequestContext; savedAt:number; runs:Receipt[] }
type Job = { engine:Engine; run:Receipt; rule:BoardRule; plan:ReturnType<typeof compileRule>['plan']; previous:string; revision:number; controller:AbortController }
const pending = (r:BoardEngineRun)=>r.state==='running'||r.state==='queued'
const publicRun = ({digest:_,...run}:Receipt):BoardEngineRun=>structuredClone(run)
const output = (turn:ChatBoardTurn)=>turn.targetKeys.map(key=>turn.results[key]?.text).filter(Boolean).join('\n\n').slice(0,40000)
const requestOwner = ():RequestContext=>{
  const {principal,requestId,credentialHash}=requestContext()
  return {principal,requestId,credentialHash}
}

export class BoardEngines {
  private rt!: ChatsRuntime
  private readonly file:string
  private records=new Map<string,Engine>()
  private queues=new Map<string,Job[]>()
  private workers=new Map<string,Promise<void>>()
  private timer?:NodeJS.Timeout
  private off: Array<()=>void>=[]
  private closing=false
  private watching=new Set<string>()

  constructor(root:string, private emit:ChatsEmitFn) {
    this.file=path.join(root,'board-engines.json')
  }

  start(rt:ChatsRuntime) {
    this.rt=rt
    const saved=readJson<Engine[]>(this.file,()=>[],Array.isArray)
    let changed=false
    for(const item of saved){
      if(!item || typeof item !== 'object' || !rt.boards.getOptional(item.boardId)){changed=true;continue}
      item.runs = Array.isArray(item.runs) ? item.runs : []
      item.counts = item.counts && typeof item.counts === 'object' ? item.counts : {}
      item.next = item.next && typeof item.next === 'object' ? item.next : {}
      const rules = Array.isArray(item.spec?.rules) ? item.spec.rules : []
      for(const run of item.runs)if(pending(run)){
        run.state='interrupted'
        run.finishedAt=Date.now()
        delete run.nextAt
        changed=true
      }
      for(const [key, time] of Object.entries(item.next)){
        const rule = rules.find(r => r.id === key)
        if(!rule || rule.enabled === false || !Number.isFinite(Date.parse(time))){
          delete item.next[key]
          changed=true
        }
      }
      this.records.set(item.boardId,item)
    }
    if(changed)this.persist()
    this.off.push(onCoreEvent(({channel,payload})=>{
      if(channel!=='chats:changed'||payload?.kind!=='board-turn'||!payload.turnId||payload.cleared)return
      const engine=this.records.get(payload.boardId)
      if(!engine?.spec.enabled||!engine.spec.rules.some(r=>r.enabled!==false&&r.trigger.kind==='board.completed'))return
      const turn=rt.boards.getTurn(engine.boardId,payload.turnId)
      if(turn.engineRunId||turn.request||turn.createdAt<engine.savedAt||!turn.targetKeys.length)return
      if(!turn.targetKeys.every(k=>turn.results[k]?.status==='done')){
        // The normal Board CLI waits only for web replies, for at most three minutes.
        if(Object.values(turn.results).some(r=>r.status==='streaming'&&(r.sentMessageId||r.roundId&&Date.now()-turn.createdAt>=180000)))
          void this.watchReply(engine,turn)
        return
      }
      this.automatic(engine,r=>r.trigger.kind==='board.completed',{eventId:turn.id,input:turn.prompt,previous:output(turn)})
    }))
    this.off.push(onNewChannelPost((channelId,postId,title)=>{
      for(const engine of this.records.values()){
        if(engine.spec.enabled)this.automatic(engine,
          r=>r.trigger.kind==='channel.posted'&&r.trigger.channelId===channelId,{eventId:postId,input:title})
      }
    }))
    this.arm()
  }

  private async watchReply(engine:Engine,turn:ChatBoardTurn) {
    const boardId=engine.boardId
    const key=boardId+':'+turn.id
    if(this.watching.has(key))return
    this.watching.add(key)
    try{
      while(Date.now()-turn.createdAt<30*60_000){
        await sleep(1000,undefined,{ref:false})
        if(this.closing||!engine.spec.enabled||this.records.get(boardId)!==engine)return
        const latest=syncBoardTurnLive(this.rt,boardId,this.rt.boards.getTurn(boardId,turn.id))
        if(Object.values(latest.results).every(r=>r.status!=='streaming'&&r.status!=='sending')){
          this.emit('chats:changed',{kind:'board-turn',boardId,turnId:turn.id})
          return
        }
      }
    }catch(e){
      if(!['NOT_FOUND','TURN_NOT_FOUND'].includes((e as {code:string}).code))this.pause(engine,(e as Error).message)
    }finally{this.watching.delete(key)}
  }

  private persist(boardId?:string) {
    atomicJson(this.file,[...this.records.values()],true,'background')
    if(boardId)this.emit('chats:changed',{kind:'board-engine',boardId})
  }

  private require(id:string,revision?:number){
    const engine=this.records.get(id)
    if(!engine)throw Error('此 Board 尚未保存引擎。')
    if(revision!==undefined&&engine.revision!==revision)throw Error('引擎已变更，请重新读取版本。')
    return engine
  }

  get(id:string):BoardEngineView {
    this.rt.boards.get(id)
    const e=this.records.get(id)
    if(!e)return {boardId:id,revision:0,spec:{enabled:false,rules:[]},counts:{},next:{},runs:[]}
    const {owner:_,runs,savedAt:__,...view}=e
    return {...structuredClone(view),runs:runs.slice(0,10).map(publicRun)}
  }

  history(id:string,runId?:string,limit=20){
    const runs=this.require(id).runs.filter(r=>!runId||r.id===runId).slice(0,limit).map(publicRun)
    return {boardId:id,runs}
  }

  preview(id:string,spec?:BoardEngineSpec,only?:string,input='',eventId='preview') {
    const board=this.rt.boards.get(id)
    const config=spec??this.require(id).spec
    const ids=new Set<string>()
    const now=Date.now()
    const rules=config.rules.map(rule=>{
      if(ids.has(rule.id)||Object.hasOwn(Object.prototype,rule.id))throw Error('规则 ID 必须唯一且不能使用保留名称。')
      ids.add(rule.id)
      const next=upcoming(rule,now)
      const number=spec?1:(this.records.get(id)?.counts[rule.id]??0)+1
      const {plan,deliveries}=compileRule(this.rt,board,rule,{input,eventId},number)
      return {id:rule.id,next,deliveries,steps:plan.map(p=>p.preview)}
    }).filter(rule=>!only||rule.id===only)
    if(!rules.length)throw Error('未找到规则。')
    return {boardId:id,rules}
  }

  private resetClock(engine:Engine) {
    engine.next={}
    if(!engine.spec.enabled)return
    const now=Date.now()
    for(const rule of engine.spec.rules){
      if(rule.enabled===false || (engine.counts[rule.id]??0)>=(rule.maxRuns??Infinity))continue
      const next=upcoming(rule,now,1)[0]
      if(next)engine.next[rule.id]=next
    }
  }

  save(id:string,spec:BoardEngineSpec,expected:number) {
    const previous=this.records.get(id)
    if((previous?.revision??0)!==expected)throw Error('引擎已变更，请重新读取版本。')
    if(this.queues.has(id))throw Error('请先停止正在执行的引擎。')
    this.preview(id,spec)
    const engine:Engine={boardId:id,revision:expected+1,spec:structuredClone(spec),owner:requestOwner(),
      savedAt:Date.now(),counts:{},next:{},runs:previous?.runs??[]}
    this.resetClock(engine)
    this.records.set(id,engine)
    this.persist(id)
    this.arm()
    return this.get(id)
  }

  enable(id:string,enabled:boolean,revision:number){
    const engine=this.require(id,revision)
    if(engine.spec.enabled===enabled)return this.get(id)
    if(enabled){
      if(this.queues.has(id))throw Error('请等待上次运行停止。')
      this.preview(id,engine.spec)
      engine.owner=requestOwner()
      engine.savedAt=Date.now()
      delete engine.disabledReason
    }else this.stop(id)
    engine.spec.enabled=enabled
    engine.revision++
    this.resetClock(engine)
    this.persist(id)
    this.arm()
    return this.get(id)
  }

  remove(id:string,revision?:number) {
    if(revision!==undefined)this.require(id,revision)
    if(this.records.has(id)){
      this.stop(id)
      this.records.delete(id)
      this.persist(id)
      this.arm()
    }
    return {boardId:id,deleted:true}
  }

  private pause(engine:Engine,message:string) {
    if(this.records.get(engine.boardId)!==engine)return
    engine.disabledReason=message
    engine.spec.enabled=false
    engine.revision++
    engine.next={}
    this.stop(engine.boardId)
    this.persist(engine.boardId)
    this.arm()
  }

  private authorize(engine:Engine) {
    authorize('chats.board-engine-run',{id:engine.boardId},undefined,engine.owner)
  }

  private accept(engine:Engine,rule:BoardRule,trigger:BoardEngineRun['trigger'],data:TriggerData){
    const id=engine.boardId
    const digest=createHash('sha256').update(JSON.stringify(data)).digest('hex')
    const previous=engine.runs.find(r=>r.ruleId===rule.id&&r.trigger===trigger&&r.eventId===data.eventId)
    if(previous){
      if(previous.digest!==digest && (trigger==='signal'||trigger==='manual'))throw Error('该请求 ID 已用于不同的输入。')
      return publicRun(previous)
    }
    if(!engine.spec.enabled||rule.enabled===false||this.closing)throw Error('引擎或规则未启用。')
    this.authorize(engine)
    const now=Date.now()
    const number=(engine.counts[rule.id]??0)+1
    const last=engine.runs.find(r=>r.ruleId===rule.id)
    const reason=rule.until&&now>=Date.parse(rule.until)?'已到截止时间':
      number>(rule.maxRuns??Infinity)?'已达到运行次数':
      last&&now-last.createdAt<(rule.cooldownSeconds??0)*1000?'规则冷却中':undefined
    if(reason)return {state:'skipped' as const,ruleId:rule.id,error:reason}
    const queue=this.queues.get(id)??[]
    if(queue.length>=20)throw Error('本板执行队列已满。')
    const board=this.rt.boards.get(id)
    const {plan}=compileRule(this.rt,board,rule,data,number,true)
    const run:Receipt={id:randomUUID(),ruleId:rule.id,revision:engine.revision,createdAt:now,state:'queued',
      trigger,eventId:data.eventId,digest,total:plan.length,skipped:0,turnIds:[]}
    engine.runs.unshift(run)
    engine.runs=engine.runs.slice(0,100)
    engine.counts[rule.id]=number
    if(number===rule.maxRuns)delete engine.next[rule.id]
    this.persist(id)
    queue.push({engine,run,rule,plan,previous:data.previous??'',revision:board.revision,controller:new AbortController()})
    this.queues.set(id,queue)
    if(!this.workers.has(id)){
      this.workers.set(id,Promise.resolve().then(()=>this.drain(id,queue)))
    }
    return publicRun(run)
  }

  run(id:string,ruleId:string,revision:number,requestId:string,input=''){
    const engine=this.require(id,revision)
    const rule=engine.spec.rules.find(r=>r.id===ruleId)
    if(!rule)throw Error('未找到规则。')
    return this.accept(engine,rule,'manual',{input,eventId:requestId})
  }

  emitSignal(id:string,name:string,eventId:string,input=''){
    const engine=this.require(id)
    const rules=engine.spec.rules.filter(r=>r.trigger.kind==='signal'&&r.trigger.name===name&&r.enabled!==false)
    if(!rules.length)throw Error('未找到匹配的具名事件。')
    return {runs:rules.map(r=>this.accept(engine,r,'signal',{eventId,input}))}
  }

  private automatic(engine:Engine,match:(r:BoardRule)=>boolean,data:TriggerData) {
    try {
      for(const rule of engine.spec.rules)if(rule.enabled!==false&&match(rule))this.accept(engine,rule,rule.trigger.kind,data)
    } catch(e) {this.pause(engine,(e as Error).message)}
  }

  private arm() {
    clearTimeout(this.timer)
    if(this.closing)return
    let due=Infinity
    for(const engine of this.records.values()){
      if(!engine.spec?.enabled)continue
      for(const next of Object.values(engine.next)){
        const parsed=Date.parse(next)
        if(Number.isFinite(parsed))due=Math.min(due,parsed)
      }
    }
    if(Number.isFinite(due)){
      this.timer=setTimeout(()=>this.tick(),Math.min(2_147_000_000,Math.max(0,due-Date.now())))
      this.timer.unref()
    }
  }

  private tick(){
    const now=Date.now()
    for(const engine of this.records.values()){
      try {
        for(const [key,time] of Object.entries(engine.next)){
          const rule=engine.spec.rules.find(r=>r.id===key)
          if(!rule){
            delete engine.next[key]
            this.persist(engine.boardId)
            continue
          }
          const parsedTime=Date.parse(time)
          if(!Number.isFinite(parsedTime)){
            const recovered=engine.spec.enabled&&rule.enabled!==false?upcoming(rule,now,1)[0]:undefined
            if(recovered)engine.next[key]=recovered
            else delete engine.next[key]
            this.persist(engine.boardId)
            continue
          }
          if(!engine.spec.enabled||parsedTime>now)continue
          if(rule.enabled===false){
            delete engine.next[key]
            this.persist(engine.boardId)
            continue
          }
          const next=upcoming(rule,now,1)[0]
          if(next)engine.next[key]=next
          else delete engine.next[key]
          // No catch-up flood after sleep and no stacking overlapping intervals.
          if(now-parsedTime<=60000 && !this.queues.get(engine.boardId)?.some(j=>j.rule.id===key))
            this.automatic(engine,r=>r===rule,{eventId:time,input:time})
          this.persist(engine.boardId)
        }
      } catch(error) {
        this.pause(engine,(error as Error)?.message||String(error))
      }
    }
    this.arm()
  }

  private async drain(id:string,queue:Job[]) {
    try {
      while(queue.length){
        const job=queue[0]
        const {run,engine,controller}=job
        try {
          controller.signal.throwIfAborted()
          run.state='running'
          this.persist(id)
          await withCaller({...engine.owner,requestId:run.id},()=>this.execute(job))
          run.state=run.skipped===run.total?'skipped':'completed'
        } catch(error){
          run.state=this.closing?'interrupted':controller.signal.aborted?'stopped':'failed'
          if(run.state==='failed'){
            run.error=(error as Error).message
            this.pause(engine,run.error)
          }
        } finally {
          run.finishedAt=Date.now()
          delete run.nextAt
          queue.shift()
          this.persist(id)
        }
      }
    } finally {
      this.queues.delete(id)
      this.workers.delete(id)
    }
  }

  private async execute({engine,run,controller,plan,previous,revision}:Job) {
    const {signal}=controller
    const boardId=engine.boardId
    const rt=this.rt
    const guard=()=>{
      signal.throwIfAborted()
      if(engine.revision!==run.revision||this.records.get(boardId)!==engine)throw Error('引擎已变更。')
      this.authorize(engine)
      if(rt.boards.get(boardId).revision!==revision)throw Error('Board 配置已变更，请重新预览后再运行。')
    }
    let remaining=WORKFLOW_LIMIT
    for(const {step,fields,preview} of plan) {
      guard()
      const {prompt,send}=renderStep(step,{...fields,previous})
      if(!send){run.skipped++;continue}
      if(!prompt.trim()||prompt.length>100000)throw Error('展开后的消息为空或超过长度限制。')
      if(preview.delaySeconds) {
        run.nextAt=Date.now()+preview.delaySeconds*1000
        this.persist(boardId)
        await sleep(preview.delaySeconds*1000,undefined,{signal})
        delete run.nextAt
      }
      guard()
      const target=recipients(rt,rt.boards.get(boardId),step)
      remaining-=target.names.length
      if(remaining<0)throw Error('超过本次运行的发送上限。')
      const opts={boardId,prompt,async:true,engineRunId:run.id,usePrefix:step.usePrefix,
        skills:step.skillIds?.length?rt.skills.resolveRefs(step.skillIds):undefined,
        assertBoardAccess:guard,publishEvent:this.emit}
      const sent=target.slots
        ? await quickSendBoardTurn(rt,{...opts,slots:target.slots,replaceTargets:true,onReplace:rev=>{revision=rev}})
        : await sendBoardTurn(rt,{...opts,targetKeys:target.keys,spawnFresh:false})
      run.turnIds.push(sent.turnId)
      this.persist(boardId)
      const stop=()=>stopBoardRuns(rt,boardId,{turnId:sent.turnId,publishEvent:this.emit})
      try {
        const timeout=Date.now()+30*60_000
        while(true){
          guard()
          const turn=syncBoardTurnLive(rt,boardId,rt.boards.getTurn(boardId,sent.turnId))
          const results=Object.values(turn.results)
          const failed=results.find(r=>r.status==='error'||r.status==='stopped')
          if(failed)throw Error(failed.error||'接收者已停止。')
          if(results.length && results.every(r=>r.status==='done')){
            previous=output(turn)
            break
          }
          if(Date.now()>=timeout)throw Error('本轮等待超时，未自动重发。')
          await sleep(250,undefined,{signal})
        }
      }catch(error){
        if(rt.boards.getOptional(boardId))stop()
        throw error
      }finally{
        this.emit('chats:changed',{kind:'board-turn',boardId,turnId:sent.turnId})
      }
    }
  }

  stop(id:string,runId?:string) {
    const queue=this.queues.get(id)??[]
    const jobs=queue.filter(job=>!runId||job.run.id===runId)
    for(const job of jobs){
      job.controller.abort()
      if(job.run.state==='queued'){
        job.run.state=this.closing?'interrupted':'stopped'
        job.run.finishedAt=Date.now()
        queue.splice(queue.indexOf(job),1)
      }
    }
    if(jobs.length)this.persist(id)
    return {boardId:id,stopped:jobs.map(job=>job.run.id)}
  }

  async close(){
    this.closing=true
    clearTimeout(this.timer)
    for(const off of this.off)off()
    for(const id of this.queues.keys())this.stop(id)
    await Promise.all(this.workers.values())
  }
}
