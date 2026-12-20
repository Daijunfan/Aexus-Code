import type {ConversationFolder} from './messenger'
/** Category membership is a projection over existing conversations, not another history. */
export const CATEGORY_INCLUDES=['local','outsource','private','groups','bot-channels','channels','telegram','x','youtube','zhihu','linkedin','reddit'] as const
export type CategoryInclude=typeof CATEGORY_INCLUDES[number]
export type CategoryEntry={key:string;kind:'employee'|'group'|'channel'|'source';chatKind?:'group'|'channel';platform?:string;enabled?:boolean;channelId?:string;sourceCount?:number;botKind?:'private'|'group'}
export type CategorySelection={conversations:readonly string[];include?:CategoryInclude;excluded?:readonly string[]}
/** Personal inbox: employee DMs and all native Bot endpoints, including Grok rooms. */
export const isPrivateConversation=(entry:CategoryEntry)=>entry.kind==='employee'||(entry.kind==='group'&&!!entry.botKind)
export function matchesCategory(include:CategoryInclude|undefined,entry:CategoryEntry){
 switch(include){
  case undefined:return false
  case 'local':return entry.kind==='employee'
  case 'outsource':return !!entry.botKind
  case 'private':return isPrivateConversation(entry)
  case 'groups':case 'bot-channels':return entry.kind==='group'&&!entry.botKind&&(entry.chatKind==='channel')===(include==='bot-channels')
  case 'channels':return entry.kind==='channel'
  default:return entry.kind==='channel'&&entry.platform===include
 }
}
export const inCategory=(folder:CategorySelection,entry:CategoryEntry)=>folder.conversations.includes(entry.key)||matchesCategory(folder.include,entry)&&!folder.excluded?.includes(entry.key)
export type SocialElement={id:string;key:string;channelId:string;platform:'telegram'|'x'|'youtube'|'zhihu'|'linkedin'|'reddit';name:string;locator:string;enabled:boolean;createdAt:number;unreadCount:number;postCount:number;firstUnread?:{id:string;kind:'news'};lastPost?:{id:string;title:string;publishedAt:number;sourceName:string};avatar?:{sourceId:string;sha256:string}}

/** Shared by the directory CLI and live UI; category names never confer a rule. */
export const CONVERSATION_TYPES=['all',...CATEGORY_INCLUDES] as const
export type ConversationType=typeof CONVERSATION_TYPES[number]
export const matchesConversationType=(type:ConversationType,entry:CategoryEntry)=>type==='all'||matchesCategory(type,entry)
export const matchesConversationQuery=(query:string,...values:(string|undefined)[])=>values.join(' ').toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
/** Each social platform has one aggregate conversation; authors are filtered inside it. */
export function uniqueConversations<T extends CategoryEntry>(entries:T[]):T[]{
 return entries.filter(entry=>entry.kind!=='source'||!['youtube','x','telegram','zhihu','linkedin','reddit'].includes(entry.platform??''))
}
export const CONVERSATION_TYPE_LABELS:Record<ConversationType,string>={all:'All types',local:'Local Bots',outsource:'Cloud Bots',private:'Private chats',groups:'Groups','bot-channels':'Channels',channels:'News channels',telegram:'Telegram channel',x:'X channel',youtube:'YouTube channel',zhihu:'Zhihu channel',linkedin:'LinkedIn channel',reddit:'Reddit channel'}

export const CHANNEL_CATEGORY_INCLUDES:ReadonlySet<CategoryInclude>=new Set(['channels','telegram','x','youtube','zhihu','linkedin','reddit'])
/** Legacy external social-media channel categories only; Bot Channels live alongside Groups inside Bots. */
export function isChannelCategory(folder:Pick<ConversationFolder,'id'|'scope'|'include'|'conversations'>,_botChannelKeys?:ReadonlySet<string>):boolean{
 if(folder.id==='type:bot-channels'||folder.include==='bot-channels')return false
 if(folder.id==='type:channels')return true
 if(folder.scope==='channels')return true
 if(folder.id==='type:local'||folder.id==='type:private'||folder.id==='type:groups'||folder.id==='type:outsource')return false
 if(folder.include)return CHANNEL_CATEGORY_INCLUDES.has(folder.include)
 return folder.conversations.length>0&&folder.conversations.every(key=>key.startsWith('channel:')||key.startsWith('source:'))
}
/** Permanent category filters, followed by the user's editable categories. No histories are copied. */
export const MESSAGE_CATEGORY_PRESETS=[
 {id:'type:local',name:'Local Bots',shortName:'Local',include:'local'},
 {id:'type:outsource',name:'Cloud Bots',shortName:'Cloud',include:'outsource'},
 {id:'type:groups',name:'Groups',shortName:'Groups',include:'groups'},
 {id:'type:bot-channels',name:'Channels',shortName:'Channels',include:'bot-channels'}
] as const
export const isBuiltinMessageCategory=(id:string)=>!!builtinMessageCategoryPreset(id)
// Legacy API filters retained for backward-compatible parsing without adding UI tabs.
const legacyPrivate={id:'type:private',name:'Private chats',include:'private'} as const
const legacyChannels={id:'type:channels',name:'Social Media',include:'channels',scope:'channels' as const} as const
export const builtinMessageCategoryPreset=(id:string)=>id===legacyPrivate.id?legacyPrivate:id===legacyChannels.id?legacyChannels:MESSAGE_CATEGORY_PRESETS.find(category=>category.id===id)
export function conversationCategories(folders:ConversationFolder[]=[]):ConversationFolder[]{
 const savedById=new Map(folders.map(folder=>[folder.id,folder]))
 const presets=MESSAGE_CATEGORY_PRESETS.map(preset=>{
  const saved=savedById.get(preset.id)
  if(saved){
   const {scope:_dropScope,...rest}=saved
   return preset.id==='type:bot-channels'&&saved.name==='Employees'?{...rest,name:preset.name}:rest
  }
  return {...preset,conversations:[],revision:0}
 })
 const custom=folders.filter(folder=>!isBuiltinMessageCategory(folder.id))
 return [...presets,...custom]
}
