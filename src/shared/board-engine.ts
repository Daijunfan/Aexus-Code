import { booleanSchema, nonemptySchema, objectSchema } from './api-schema.ts'
import { WORKFLOW_LIMIT } from './chat-workflows.ts'
import type { ChatBoardQuickSlot } from './chats'
import type { ScheduleRule } from './scheduler'
import type { CliSpec } from './cli-contract'

export type BoardTrigger =
  | {kind:'manual'}
  | {kind:'signal'; name:string}
  | {kind:'board.completed'}
  | {kind:'channel.posted'; channelId:string}
  | {kind:'daily'; time:string; timezone:string}
  | Exclude<ScheduleRule,{kind:'event'}>

export type BoardStep = {
  template:string
  count?:number
  start?:number
  step?:number
  values?:string[]
  delaySeconds?:number
  targetKeys?:string[]
  slots?:ChatBoardQuickSlot[]
  fresh?:boolean
  skillIds?:string[]
  usePrefix?:boolean
  when?:{field:'input'|'previous'|'n'|'i'|'run'; op:'equals'|'contains'|'notContains'|'startsWith'; value:string}
}
export type BoardRule = {
  id:string
  trigger:BoardTrigger
  steps:BoardStep[]
  enabled?:boolean
  maxRuns?:number
  until?:string
  cooldownSeconds?:number
}
export type BoardEngineSpec = { enabled:boolean; rules:BoardRule[] }
export type BoardEngineRun = {
  id:string; ruleId:string; revision:number; trigger:BoardTrigger['kind']; eventId:string
  state:'queued'|'running'|'completed'|'failed'|'stopped'|'interrupted'|'skipped'
  createdAt:number; finishedAt?:number; nextAt?:number; total:number; skipped:number
  turnIds:string[]; error?:string
}
export type BoardEngineView = {
  boardId:string; revision:number; spec:BoardEngineSpec; next:Record<string,string>
  counts:Record<string,number>; runs:BoardEngineRun[]; disabledReason?:string
}
export type BoardEnginePreview = {
  id:string; next:string[]; deliveries:number
  steps:Array<{prompt:string; recipients:string[]; delaySeconds:number; fresh:boolean; condition:'send'|'skip'|'runtime'}>
}

const integer=(minimum:number,maximum:number)=>({type:'integer',minimum,maximum})
const text=(maxLength:number)=>({...nonemptySchema,maxLength})
const key={type:'string',pattern:'^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$'}
const clock={time:text(5),timezone:text(100)}
const trigger=(kind:string,fields:Record<string,unknown>={})=>objectSchema({kind:{const:kind},...fields},['kind',...Object.keys(fields)])
const triggerSchema={oneOf:[
  trigger('manual'),trigger('signal',{name:key}),trigger('board.completed'),trigger('channel.posted',{channelId:text(200)}),
  trigger('once',{at:text(80)}),trigger('interval',{everySeconds:integer(1,31536000),anchor:text(80)}),
  trigger('daily',clock),trigger('weekly',{...clock,days:{type:'array',items:integer(1,7),minItems:1,maxItems:7,uniqueItems:true}}),
  trigger('monthly',{...clock,day:{anyOf:[integer(1,31),{const:'last'}]}}),
]}
const when=objectSchema({field:{enum:['input','previous','n','i','run']},op:{enum:['equals','contains','notContains','startsWith']},
  value:{type:'string',maxLength:2000}},['field','op','value'])
const identity={id:nonemptySchema}
const revision=integer(0,Number.MAX_SAFE_INTEGER)
const write={...identity,expectedRevision:revision}
const input={type:'string',maxLength:50000}
const eventId=text(160)
export const BOARD_ENGINE_VARIABLES=['n','i','total','run','step','board','input','eventId','previous'] as const

export function boardEngineCommands(slot:object,targets:object,skills:object) {
  const step=objectSchema({
    template:text(50000), count:integer(1,WORKFLOW_LIMIT), start:integer(-1e9,1e9), step:integer(-1e9,1e9),
    values:{type:'array',items:text(2000),minItems:1,maxItems:WORKFLOW_LIMIT},
    targetKeys:{...targets,minItems:1},slots:{type:'array',items:slot,minItems:1,maxItems:16},
    delaySeconds:integer(0,86400),usePrefix:booleanSchema,fresh:booleanSchema,skillIds:skills,when,
  },['template'])
  const rule=objectSchema({id:key,trigger:triggerSchema,enabled:booleanSchema,until:text(80),
    cooldownSeconds:integer(0,86400),maxRuns:integer(1,1000000),
    steps:{type:'array',items:step,minItems:1,maxItems:WORKFLOW_LIMIT}},['id','trigger','steps'])
  const spec=objectSchema({enabled:booleanSchema,rules:{type:'array',items:rule,minItems:1,maxItems:32}},['enabled','rules'])
  const command=(action:string,args:string,summary:string,fields:Record<string,unknown>,required:string[]=[],cli:CliSpec={})=>({
    name:'chats.board-engine-'+action,args:'ID'+(args?' '+args:''),summary,gui:'Board 引擎 · '+action,
    cli:{positionals:['id'],required:['id',...required],...cli},inputSchema:objectSchema({...identity,...fields},['id',...required]),
  })
  return [
    command('get','','Read the one Board engine, revision, next triggers and recent runs',{}),
    command('preview','[--spec JSON] [--rule ID] [--input TEXT] [--event-id ID]','Validate, resolve recipients and preview each step without sending',{spec,rule:key,input,eventId}),
    command('save','--spec JSON --expected-revision N','Replace the Board engine atomically. Use revision 0 for first save.',{...write,spec},['spec','expectedRevision']),
    command('enable','--enabled true|false --expected-revision N','Enable or pause the engine. Pausing also cancels pending sends.',{...write,enabled:booleanSchema},['enabled','expectedRevision'],{booleanValues:['enabled']}),
    command('run','--rule ID --request-id KEY --expected-revision N [--input TEXT]','Run a saved rule once with a deduplicated request key',{...write,rule:key,requestId:eventId,input},['rule','requestId','expectedRevision']),
    command('emit','--event NAME --event-id KEY [--input TEXT]','Deliver a named signal to matching rules on this Board',{event:key,eventId,input},['event','eventId']),
    command('stop','[--run-id ID]','Cancel a specific run or all active and queued runs on this Board',{runId:nonemptySchema}),
    command('history','[--run-id ID] [--limit N]','Read execution receipts and Board turn IDs',{runId:nonemptySchema,limit:integer(1,100)}),
    command('delete','--expected-revision N','Remove only the Board engine and its receipt history',write,['expectedRevision']),
  ]
}
