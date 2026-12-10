import type {ConversationFolder} from './messenger'
/** Category membership is a projection over existing conversations, not another history. */
export const CATEGORY_INCLUDES=['local','outsource','private','groups','bot-channels','channels','telegram','x','youtube','zhihu','linkedin','reddit'] as const
export type CategoryInclude=typeof CATEGORY_INCLUDES[number]
export type CategoryEntry={key:string;kind:'employee'|'group'|'channel'|'source';chatKind?:'group'|'channel';platform?:string;enabled?:boolean;channelId?:string;sourceCount?:number;botKind?:'private'|'group'}
export type CategorySelection={conversations:readonly string[];include?:CategoryInclude;excluded?:readonly string[]}
/** Personal inbox: employee DMs and all native Bot endpoints, including Grok rooms. */
export const isPrivateConversation=(entry:CategoryEntry)=>entry.kind==='employee'||(entry.kind==='group'&&!!entry.botKind)
export const matchesCategory=(include:CategoryInclude|undefined,entry:CategoryEntry)=>(include==='youtube'||include==='x'||include==='telegram'||include==='zhihu'||include==='linkedin'||include==='reddit')?entry.kind==='channel'&&entry.platform===include:include==='local'?entry.kind==='employee':include==='outsource'?!!entry.botKind:include==='channels'?entry.kind==='channel':include==='private'?isPrivateConversation(entry):include==='bot-channels'?(entry.kind==='group'&&!entry.botKind&&entry.chatKind==='channel'):include==='groups'?(entry.kind==='group'&&!entry.botKind&&entry.chatKind!=='channel'):!!include&&entry.kind==='source'&&entry.platform===include&&entry.enabled!==false
export const inCategory=(folder:CategorySelection,entry:CategoryEntry)=>folder.conversations.includes(entry.key)||matchesCategory(folder.include,entry)&&!folder.excluded?.includes(entry.key)
export type SocialElement={id:string;key:string;channelId:string;platform:'telegram'|'x'|'youtube'|'zhihu'|'linkedin'|'reddit';name:string;locator:string;enabled:boolean;createdAt:number;unreadCount:number;postCount:number;firstUnread?:{id:string;kind:'news'};lastPost?:{id:string;title:string;publishedAt:number;sourceName:string};avatar?:{sourceId:string;sha256:string}}

/** Shared by the directory CLI and live UI; category names never confer a rule. */
export const CONVERSATION_TYPES=['all','local','outsource','private','groups','bot-channels','channels','telegram','x','youtube','zhihu','linkedin','reddit'] as const
export type ConversationType=typeof CONVERSATION_TYPES[number]
export const matchesConversationType=(type:ConversationType,entry:CategoryEntry)=>type==='all'||((type==='youtube'||type==='x'||type==='telegram'||type==='zhihu'||type==='linkedin'||type==='reddit')?entry.kind==='channel'&&entry.platform===type:type==='channels'?entry.kind==='channel':type==='local'?entry.kind==='employee':type==='outsource'?!!entry.botKind:type==='private'?isPrivateConversation(entry):type==='bot-channels'?(entry.kind==='group'&&!entry.botKind&&entry.chatKind==='channel'):type==='groups'?(entry.kind==='group'&&!entry.botKind&&entry.chatKind!=='channel'):entry.kind==='source'&&entry.platform===type)
export const matchesConversationQuery=(query:string,...values:(string|undefined)[])=>values.join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
/** Each social platform has one aggregate conversation; authors are filtered inside it. */
export function uniqueConversations<T extends CategoryEntry>(entries:T[]):T[]{
 return entries.filter(entry=>entry.kind!=='source'||!['youtube','x','telegram','zhihu','linkedin','reddit'].includes(entry.platform??''))
}
export const CONVERSATION_TYPE_LABELS:Record<ConversationType,string>={all:'All types',local:'Local Bots',outsource:'Cloud Bots',private:'Private chats',groups:'Groups','bot-channels':'Channels',channels:'News channels',telegram:'Telegram channel',x:'X channel',youtube:'YouTube channel',zhihu:'Zhihu channel',linkedin:'LinkedIn channel',reddit:'Reddit channel'}

export const CHANNEL_CATEGORY_INCLUDES:ReadonlySet<CategoryInclude>=new Set(['channels','bot-channels','telegram','x','youtube','zhihu','linkedin','reddit'])
/** Single source of truth for isolating Channels (NewsView) categories from Bots (MessageView) categories. */
export function isChannelCategory(folder:Pick<ConversationFolder,'id'|'scope'|'include'|'conversations'>,botChannelKeys?:ReadonlySet<string>):boolean{
 if(folder.scope)return folder.scope==='channels'
 if(folder.id==='type:channels'||folder.id==='type:bot-channels')return true
 if(folder.id==='type:local'||folder.id==='type:private'||folder.id==='type:groups'||folder.id==='type:outsource')return false
 if(folder.include)return CHANNEL_CATEGORY_INCLUDES.has(folder.include)
 return folder.conversations.length>0&&folder.conversations.every(key=>key.startsWith('channel:')||key.startsWith('source:')||Boolean(botChannelKeys?.has(key)))
}
/** Permanent category filters, followed by the user's editable categories. No histories are copied. */
export const MESSAGE_CATEGORY_PRESETS=[
 {id:'type:local',name:'Local Bots',include:'local'},
 {id:'type:outsource',name:'Cloud Bots',include:'outsource'},
 {id:'type:groups',name:'Groups',include:'groups'},
 {id:'type:channels',name:'Social Media',include:'channels',scope:'channels' as const},
 {id:'type:bot-channels',name:'Employees',include:'bot-channels',scope:'channels' as const}
] as const
export const isBuiltinMessageCategory=(id:string)=>MESSAGE_CATEGORY_PRESETS.some(category=>category.id===id)
export const builtinMessageCategoryPreset=(id:string)=>MESSAGE_CATEGORY_PRESETS.find(category=>category.id===id)
export function conversationCategories(folders:ConversationFolder[]=[]):ConversationFolder[]{
 const savedById=new Map(folders.map(folder=>[folder.id,folder]))
 const presets=MESSAGE_CATEGORY_PRESETS.map(preset=>{
  const saved=savedById.get(preset.id)
  if(saved)return 'scope' in preset&&!saved.scope?{...saved,scope:preset.scope}:{...saved}
  return {...preset,conversations:[],revision:0}
 })
 const custom=folders.filter(folder=>folder.id!=='type:private'&&!isBuiltinMessageCategory(folder.id))
 return [...presets,...custom]
}
