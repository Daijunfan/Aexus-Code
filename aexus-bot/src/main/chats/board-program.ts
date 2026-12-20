import type { BoardEnginePreview, BoardRule, BoardStep, BoardTrigger } from '../../shared/board-engine'
import { BOARD_ENGINE_VARIABLES } from '../../shared/board-engine'
import { seriesValues, WORKFLOW_LIMIT } from '../../shared/chat-workflows'
import { getProviderProfile } from '../../shared/chats-capabilities'
import type { ChatBoardDefinition } from '../../shared/chats'
import type { ScheduleRule } from '../../shared/scheduler'
import { instant, preview, validateRule } from '../scheduler/time'
import { resolveBoardTargets, validateQuickSlots } from './boards'
import type { ChatsRuntime } from './index'

export function timeRule(t:BoardTrigger): ScheduleRule|undefined {
  switch (t.kind) {
    case 'manual': case 'signal': case 'board.completed': case 'channel.posted': return
    case 'daily': return validateRule({...t,kind:'weekly',days:[1,2,3,4,5,6,7]})
    default: return validateRule(t)
  }
}

export function upcoming(rule:BoardRule, after:number, limit=3) {
  const schedule=timeRule(rule.trigger)
  const until=rule.until ? instant(rule.until) : undefined
  return schedule ? preview({rule:schedule,until},after,limit) : []
}

export type TriggerData={eventId:string;input:string;previous?:string}
type Variables=Record<typeof BOARD_ENGINE_VARIABLES[number],string>
export function renderStep(step:BoardStep, fields:Variables) {
  const prompt=step.template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g,(_,name:string)=>{
    if(!Object.hasOwn(fields,name))throw Error('未知的模板变量 '+name)
    return fields[name as keyof Variables]
  })
  const test=step.when
  if(!test)return {prompt,send:true}
  const value=fields[test.field]
  const send=test.op==='equals'?value===test.value:test.op==='startsWith'?value.startsWith(test.value)
    :test.op==='contains'?value.includes(test.value):!value.includes(test.value)
  return {prompt,send}
}

export function recipients(rt:ChatsRuntime,board:ChatBoardDefinition,step:BoardStep) {
  if (step.targetKeys && (step.fresh || step.slots) || step.slots && step.fresh===false)
    throw Error('新会话和指定现有成员不能同时使用。')
  const fresh=step.slots || step.fresh===true || (step.fresh!==false && !step.targetKeys && board.defaultSlots?.length &&
    (board.freshPerSend || !board.targetKeys.length))
  if (fresh) {
    const slots=step.slots ?? board.defaultSlots
    if(!slots?.length)throw Error('新建会话需要配置 Board 方案或提供 slots。')
    const names=validateQuickSlots(slots).flatMap(({slot,count,modeOption})=>{
      if(slot.providerId==='fixture' && !rt.config.fixtureMode)throw Error('服务或模式不可用 '+slot.providerId)
      return Array<string>(count).fill([getProviderProfile(slot.providerId).shortLabel,modeOption.id,slot.effort].filter(Boolean).join(' · '))
    })
    return {names,slots,keys:undefined}
  }
  const requested=new Set(step.targetKeys ?? board.targetKeys.filter(k=>!board.mutedKeys?.includes(k)))
  const selected=resolveBoardTargets(rt,board).filter(t=>requested.has(t.key)&&!t.muted)
  if (!selected.length || selected.length!==requested.size) throw Error('请配置 Board 成员，已静音或不在本板的成员不能自动发送。')
  return {names:selected.map(t=>t.name),keys:selected.map(t=>t.key),slots:undefined}
}

export function compileRule(rt:ChatsRuntime,board:ChatBoardDefinition,rule:BoardRule,data:TriggerData,run:number,executing=false) {
  const plan:Array<{step:BoardStep;fields:Variables;preview:BoardEnginePreview['steps'][number]}>=[]
  let deliveries=0
  let lastFresh:string[]|undefined
  for(const [index,step] of rule.steps.entries()){
    if (!step.template.trim()) throw Error('请填写消息模板。')
    if(step.values && (step.count!==undefined || step.step!==undefined || step.start!==undefined))
      throw Error('values 与数字序列二选一。')
    const values=seriesValues(step)
    if(!values.length || values.some(s=>!s.trim())) throw Error('请输入有效的序列。')
    if(step.skillIds?.length)rt.skills.resolveRefs(step.skillIds)
    // After a fresh send, a follow-up to the current members uses those new sessions.
    const follow=lastFresh && !step.slots && !step.targetKeys && (step.fresh===false || step.fresh===undefined&&!board.freshPerSend)
    const target=follow ? {names:lastFresh!,slots:undefined} : recipients(rt,board,step)
    if(target.slots)lastFresh=target.names
    deliveries+=values.length*target.names.length
    if(deliveries>WORKFLOW_LIMIT)throw Error(`每次运行最多发送 ${WORKFLOW_LIMIT} 条消息，包含所有接收者。`)
    for(const [i,n] of values.entries()){
      const fields={n,i:String(i+1),total:String(values.length),step:String(index+1),run:String(run),
        board:board.name,input:data.input,eventId:data.eventId,previous:plan.length?'{{previous}}':data.previous??''}
      const {prompt,send}=renderStep(step,fields)
      const condition=step.when?.field==='previous'&&plan.length?'runtime' as const:send?'send' as const:'skip' as const
      if(executing&&condition==='send'&&!prompt.trim())throw Error('消息内容为空，请补充输入或更改模板。')
      const delaySeconds=step.delaySeconds ?? (plan.length?3:0)
      const prefix=step.usePrefix===false?'':board.systemPrefix?.trim()
      const preview={prompt:prefix?`${prefix}\n\n${prompt}`:prompt,recipients:target.names,delaySeconds,
        fresh:Boolean(target.slots),condition}
      plan.push({step,fields,preview})
    }
  }
  return {plan,deliveries}
}
