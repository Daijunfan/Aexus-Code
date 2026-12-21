import type {AppViewId} from './app-views.ts'

/** The sender's presentation at send time. */
export type MessageSourceView=AppViewId|'chats'|'library'|'company'|'plan'
/** Exact application-owned input shown only in the native Agent conversation. */
export type NativeInputContext={origin:{kind:'direct'|'group'|'channel'|'company'|'news'|'unknown';name:string;id?:string;messageId?:string};phase:'work'|'read';prompt:string;executionInstructions?:string}
// Historical clients can still label their work. These tags do not create a view or grant authority.
export const SOURCE_VIEW_LABELS:Record<MessageSourceView,string>={chats:'Chats',library:'Library',messages:'Bots',news:'News',company:'Agent',plan:'Mission'}
export const AGENT_CONTEXT_REVISION='aexus-context-1'
export const SOURCE_VIEW_SCHEMA={type:'string',enum:Object.keys(SOURCE_VIEW_LABELS),description:'Sender-declared origin for this input. messages: tagged private input, reply via direct.post. news: channel intelligence context. library: Library context. Omitted: native Agent conversation reply, without private/group tags. Not an execution target or permission. Preserve on unchanged retries.'}
export function messageSourceView(value:unknown):MessageSourceView|undefined{
 if(value===undefined)return undefined
 if(typeof value!=='string'||!Object.hasOwn(SOURCE_VIEW_LABELS,value))throw Error('Invalid sourceView: '+SOURCE_VIEW_SCHEMA.enum.join(', '))
 return value as MessageSourceView
}

export const MESSAGE_REPLY_GUIDANCE='回复按本条来源和用户明确要求决定，不继承上一条来源。Agent 原生对话与 CLI 使用原生正文；Bots 私聊使用 direct.post；群聊与频道使用 chat.post（纯文本群回复可用 aexus_bot_discussion_post）。跨会话发送仅按用户明确要求；仅 awareness 静默阅读不发言、不派生工作；mode:"work" 群任务的 acknowledgment.required:"silent-only" 仅指已读回执静默，完成后应显式在群内公开回复。不要将内部路由或消息 ID 当作答复。单消息图文排版（layout / 前后位置 / 多宫格 / 图文交替）与附件按需查 core/magazine-reading。'
