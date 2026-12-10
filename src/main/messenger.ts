import {messageImageLabels} from '../shared/message-inline-images'
import {directPublishedEntry} from './direct-messages'
import {validateApiArguments} from './api-contract'
import {requireGroupExport} from './group-history'
import {groupContentAnnotations,validateGroupDraftScope} from './group-collaboration'
import {requireConversation} from './conversation-policy'
import {botGroup} from './bot-workers'
import {isAppAdministrator} from './application-authority'
import {all as channelRows,canonicalChannelId,revision as channelRevision} from './channel-store'
import {saveChannelContent,saveChannelMessageContent,ensureChannelContent,loadChannelPost,loadChannelMessage} from './channel-content'
import {socialElements,socialIdentity,categoryRule} from './message-categories'
import {builtinMessageCategoryPreset,conversationCategories,inCategory,isBuiltinMessageCategory,matchesConversationType,matchesConversationQuery,uniqueConversations,CONVERSATION_TYPES,type CategoryEntry,type ConversationType} from '../shared/message-categories'
import {resolveAvatar} from '../shared/avatars'
import {activeAvatarIds} from './avatar-catalog'
import {validatedImage} from './image-input'
import type {PublicMessage,MessageSource} from './message-index'
import {queryMessageIndex,removeIndexedConversation,type IndexKind,type IndexOptions,type IndexResult} from './message-index-client'
import {attachmentPaths} from '../shared/message-attachments'
import type {MessageReply} from '../shared/types'
import {quoteShape,validateQuote,type MessageQuote} from '../shared/message-quotes'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {APP_HOME} from '../shared/protocol'
import {EMPTY_MESSENGER,MESSAGE_REACTIONS,conversationKey,workDraftKey,groupDraftKey,messageKey,hasDraftContent,type MessengerState,type MessengerMessage,type ConversationPreferences,type MessagePreferences} from '../shared/messenger'
import {messageTime} from '../shared/messages'
import {mergeOrder,sameOrder,orderScope,validOrder,pinnedFirst} from '../shared/messenger-order'
import {messageSourceView} from '../shared/message-source'
import {atomicJson,readJson,readJsonImmutable} from './atomic-file'
import {authorize,requestContext,visibleEmployees,requireAppAdministrator} from './authorization'
import {readChatMessages,chatMessagesVersion,listChatGroups,getChatGroup} from './chat-groups'
import {isBotChannel} from '../shared/chat-groups'
import {directItems,directVersion,directReply} from './direct-messages'
import {getChannel,getChannelPost,queryChannelPosts,queryChannelPostPrefix,channelRequest} from './channels'
import type {ChannelPost,ChannelMessage} from '../shared/channels'
import {getChannelMessage,channelMessageSources} from './channel-discussion'
let emit:(payload:{revision:number;conversation?:string})=>void=()=>{}
export function setMessengerEmitter(handler:typeof emit){emit=handler}

const file=join(APP_HOME,'messenger.json')
const profileImageFile=join(APP_HOME,'messenger-profile-image.json')
const emptyMessengerState=():MessengerState=>({...EMPTY_MESSENGER,conversations:{},messages:{},drafts:{}})
const isMessengerState=(value:unknown):boolean=>!!value&&typeof value==='object'&&(value as MessengerState).version===1&&Number.isSafeInteger((value as MessengerState).revision)&&['conversations','messages','drafts'].every(key=>!!(value as any)[key]&&typeof (value as any)[key]==='object'&&!Array.isArray((value as any)[key]))&&((value as MessengerState).orders===undefined||!!(value as MessengerState).orders&&typeof (value as MessengerState).orders==='object'&&!Array.isArray((value as MessengerState).orders)&&Object.entries((value as MessengerState).orders!).every(([scope,order])=>orderScope(scope)&&validOrder(order)))
function readDisk(immutable=false){return immutable?readJsonImmutable<MessengerState>(file,emptyMessengerState,isMessengerState):readJson<MessengerState>(file,emptyMessengerState,isMessengerState)}
type ChannelRefCache={revision:number;hasAliases:boolean;aliasGroups:Array<{targetKey:string;refs:string[]}>;sources:Map<string,string>}
let refCache:ChannelRefCache|undefined
function getChannelRefCache():ChannelRefCache{
 const rev=channelRevision('config_revision')
 if(refCache&&refCache.revision===rev)return refCache
 const aliases=channelRows('SELECT alias,channel_id FROM channel_aliases')
 if(!aliases.length){refCache={revision:rev,hasAliases:false,aliasGroups:[],sources:new Map()};return refCache}
 const sources=new Map(channelRows("SELECT id,channel_id FROM sources WHERE plugin IN ('telegram','x','youtube','zhihu','linkedin','reddit')").map(row=>['source:'+row.id,'channel:'+canonicalChannelId(row.channel_id)]))
 const byTarget=new Map<string,string[]>()
 for(const row of aliases){
  const list=byTarget.get(row.channel_id)
  if(list)list.push('channel:'+row.alias)
  else byTarget.set(row.channel_id,['channel:'+row.channel_id,'channel:'+row.alias])
 }
 const aliasGroups=[...byTarget.entries()].map(([target,refs])=>({targetKey:'channel:'+target,refs}))
 refCache={revision:rev,hasAliases:true,aliasGroups,sources}
 return refCache
}
function normalizeChannelReferences(state:MessengerState){
 const cached=getChannelRefCache()
 if(!cached.hasAliases)return state
 const reference=(key:string)=>cached.sources.get(key)??(key.startsWith('channel:')?'channel:'+canonicalChannelId(key.slice(8)):key)
 const conversations:MessengerState['conversations']={}
 for(const [key,value] of Object.entries(state.conversations)){const target=reference(key);if(target===key&&!conversations[target]){conversations[target]={...value};continue}conversations[target]={...conversations[target],...value,pinned:!!conversations[target]?.pinned||!!value.pinned,favorite:!!conversations[target]?.favorite||!!value.favorite,unread:!!conversations[target]?.unread||!!value.unread}}
 for(const group of cached.aliasGroups){if(group.refs.some(key=>state.conversations[key]))conversations[group.targetKey]={...conversations[group.targetKey],archived:group.refs.every(key=>!!state.conversations[key]?.archived)}}
 return {...state,conversations,folders:state.folders?.map(folder=>({...folder,conversations:[...new Set(folder.conversations.map(reference))],...(folder.excluded?{excluded:[...new Set(folder.excluded.map(reference))]}:{})})),orders:state.orders?Object.fromEntries(Object.entries(state.orders).map(([key,values])=>[key,[...new Set(values.map(reference))]])):undefined}
}
let channelDrafts:MessengerState['drafts']={},draftsInitialized=false
function read(immutable=false){
 const canImmutable=immutable&&draftsInitialized
 const state=normalizeChannelReferences(readDisk(canImmutable))
 if(state.draftScopes!==1||!draftsInitialized){
  const mutable=canImmutable?normalizeChannelReferences(readDisk(false)):state
  if(mutable.draftScopes!==1){
   for(const [key,draft] of Object.entries(mutable.drafts))if(key.startsWith('employee:')&&(draft.sourceView as string)==='company'&&!mutable.drafts['work:'+key]){mutable.drafts['work:'+key]=draft;delete mutable.drafts[key]}
   mutable.draftScopes=1;mutable.revision++;atomicJson(file,mutable,true)
  }
  if(!draftsInitialized){
   draftsInitialized=true;channelDrafts=Object.fromEntries(Object.entries(mutable.drafts).filter(([key])=>key.startsWith('channel:')))
   if(Object.keys(channelDrafts).length)atomicJson(file,{...mutable,drafts:Object.fromEntries(Object.entries(mutable.drafts).filter(([key])=>!key.startsWith('channel:')))})
   const previous=readJson<MessengerState|undefined>(file+'.previous',()=>undefined);if(previous&&Object.keys(previous.drafts??{}).some(key=>key.startsWith('channel:')))atomicJson(file+'.previous',{...previous,drafts:Object.fromEntries(Object.entries(previous.drafts??{}).filter(([key])=>!key.startsWith('channel:')))})
  }
  return {...mutable,categories:conversationCategories(mutable.folders),drafts:{...mutable.drafts,...channelDrafts}}
 }
 return {...state,categories:conversationCategories(state.folders),drafts:{...state.drafts,...channelDrafts}}
}
function write(state:MessengerState,conversation?:string,sync:boolean|'background'=true){state.revision++;channelDrafts=Object.fromEntries(Object.entries(state.drafts).filter(([key])=>key.startsWith('channel:')));const {categories,...persisted}=state;atomicJson(file,{...persisted,drafts:Object.fromEntries(Object.entries(state.drafts).filter(([key])=>!key.startsWith('channel:')))},true,sync);emit({revision:state.revision,conversation});return {...state,categories:conversationCategories(state.folders)}}
function resolve(input:unknown){
 if(typeof input!=='string'||!/^(employee|group|channel):[a-zA-Z0-9_-]+$/.test(input))throw Error('Choose a valid conversation')
 let value=input
 if(value.startsWith('employee:')&&botGroup(value.slice(9)))value='group:'+value.slice(9)
 const [kind,id]=(value as string).split(':')
 if(kind==='channel'){const channel=getChannel(id);return {key:'channel:'+channel.id,kind,id:channel.id,title:channel.name,platform:channel.kind}}
 if(kind==='group'){const group=getChatGroup(id);return {key:value,kind,id,title:group.name,chatKind:group.kind,botKind:group.bot?.kind}}
 const card=visibleEmployees().find(card=>card.id===id);if(!card)throw Error('Unknown employee conversation')
 return {key:value,kind,id,title:card.title,card}
}
function listIdentity(value:unknown){
 if(typeof value!=='string'||!value.startsWith('source:'))return resolve(value)
 const source=socialIdentity(value)
 return ['youtube','x','telegram','zhihu','linkedin','reddit'].includes(source.platform)?resolve('channel:'+source.channelId):source
}
function newsMessage(post:ChannelPost,state:MessengerState):MessengerMessage{const conversation=conversationKey('channel',post.channelId);return {conversation,conversationTitle:getChannel(post.channelId).name,id:post.id,author:post.authorName??post.sourceName,role:'assistant',text:[post.title,post.body,post.url].filter(Boolean).join('\n\n'),images:post.media.map(media=>post.id+'/'+media.id),createdAt:post.publishedAt,preferences:{saved:post.saved,reaction:state.messages[messageKey(conversation,post.id)]?.reaction},news:post}}
function discussionMessage(message:ChannelMessage,state:MessengerState):MessengerMessage{const conversation=conversationKey('channel',message.channelId);return {conversation,conversationTitle:getChannel(message.channelId).name,id:message.id,author:message.authorName,authorIdentity:message.author,role:message.author.kind==='operator'?'user':'assistant',text:message.text,images:message.attachments?.filter(file=>file.kind==='image').map(file=>file.path)??[],files:message.attachments?.filter(file=>file.kind==='file'),createdAt:message.createdAt,preferences:state.messages[messageKey(conversation,message.id)]??{}}}
function channelMessage(channelId:string,id:string,state:MessengerState){if(id.startsWith('cm_'))return discussionMessage(getChannelMessage(channelId,id),state);const post=getChannelPost(id);if(post.channelId!==channelId)throw Error('News item belongs to another channel');return newsMessage(post,state)}
const liveEpoch=randomUUID()
function messageSource(ref:ReturnType<typeof resolve>):MessageSource{
 if(ref.kind==='channel')return channelMessageSources(ref.id)[0]
 const version=ref.kind==='group'?chatMessagesVersion(ref.id):'direct-v1:'+directVersion(ref.id)
 const annotations=ref.kind==='group'?groupContentAnnotations(requireConversation('group:'+ref.id).group!):undefined
 return {id:ref.key,version:JSON.stringify([typeof version==='number'?[liveEpoch,version]:version,ref.card?.lastReply?.id,ref.card?.lastReply?.createdAt,ref.card?.lastReply?.itemId]),read:()=>ref.kind==='group'?readChatMessages(ref.id).filter(message=>!message.deletedAt).map(message=>({conversation:ref.key,id:message.id,author:message.authorName,authorIdentity:message.author,role:message.author.kind==='operator'?'user':'assistant',text:message.text,images:message.attachments?.filter(file=>file.kind==='image').map(file=>file.path)??[],files:message.attachments?.filter(file=>file.kind==='file'),...(message.layout?{layout:message.layout}:{}),createdAt:message.createdAt,editedAt:message.editedAt,editRevision:message.editRevision,topicId:message.topicId??'general',pinnedAt:annotations?.(message.id).pinnedAt})):directItems(ref.id).flatMap(item=>{
  if(item.role==='notice')return []
  if(item.role==='user'&&item.delivery&&['preparing','queued','interrupted'].includes(item.delivery.state))return []
  const text=item.role==='user'?item.text:item.blocks.filter(block=>block.kind==='text').map(block=>block.text).join('\n\n'),images=item.images??[]
  if(!text.trim()&&!images.length&&!item.files?.length)return []
  const authorIdentity=item.role==='user'?item.author:{kind:'agent' as const,employeeId:ref.id}
  return [{conversation:ref.key,id:item.id,author:'',authorIdentity,role:item.role,text,images,files:item.files,...(item.layout?{layout:item.layout}:{}),createdAt:messageTime(item,ref.card?.lastReply)}]
 })}
}
function presentMessages(rows:PublicMessage[],state:MessengerState):MessengerMessage[]{
 const refs=new Map([...new Set(rows.map(row=>row.conversation))].map(key=>[key,resolve(key)])),names=new Map(visibleEmployees().map(card=>[card.id,card.title]))
 return rows.map(row=>{const ref=refs.get(row.conversation)!;return {...row,conversationTitle:ref.title,author:ref.kind!=='employee'?row.author:row.role==='assistant'?ref.title:row.authorIdentity?.kind==='operator'?'You':row.authorIdentity?.kind==='agent'?names.get(row.authorIdentity.employeeId)??'Former teammate':'Original sender',preferences:{...state.messages[messageKey(row.conversation,row.id)],...(row.pinnedAt?{pinned:true}:{})}}})
}
function publicMessages(value:string,state:MessengerState,ids?:string[]):MessengerMessage[]{
 const ref=resolve(value),selected=ids&&new Set(ids),rows=messageSource(ref).read()
 return presentMessages(selected?rows.filter(row=>selected.has(row.id)):rows,state)
}
export function readMessengerMessages(conversation:string,ids?:string[]){authorize('messenger.search');const ref=resolve(conversation);if(ref.kind==='channel'&&ids){const state=read(true);return ids.map(id=>channelMessage(ref.id,id,state))};return publicMessages(conversation,read(true),ids)}
/** A user-approved excerpt can be shared; it never grants access to its source. */
export function resolveConversationReply(conversation:unknown,id:unknown,quote?:MessageQuote,textOnly?:boolean):MessageReply{
 if(typeof conversation==='string')requireGroupExport(conversation)
 authorize('messenger.reference');if(!isAppAdministrator())throw Error('Only the user or Secretary may quote another conversation')
 if(typeof id!=='string'||!id)throw Error('Choose a source message')
 if(textOnly!==undefined&&typeof textOnly!=='boolean')throw Error('textOnly must be boolean')
 const ref=resolve(conversation),state=read(true),source=ref.kind==='channel'?channelMessage(ref.id,id,state):publicMessages(ref.key,state).find(message=>message.id===id)
 if(!source||source.preferences.hidden)throw Error('Source message is unavailable or hidden')
 if((source.images.length||source.files?.length)&&!quote&&!textOnly)throw Error('Choose a text-only quote or forward the attachments explicitly')
 const selected=ref.kind!=='employee'&&quote!==undefined?validateQuote(source.text,quote):undefined
 const reply=ref.kind==='employee'?directReply(ref.id,id,quote)!:{id,role:source.role,author:source.authorIdentity,text:selected?.text??Array.from(source.text).slice(0,1200).join(''),...(selected?{quote:selected}:{}),...(!selected&&Array.from(source.text).length>1200?{truncated:true}:{})}
 const {images,files,...excerpt}=reply
 return {...excerpt,conversation:ref.key,conversationTitle:ref.title,authorName:source.author,...(source.images.length?{omittedImages:source.images.length}:{}),...(source.files?.length?{omittedFiles:source.files.length}:{})}
}
const patchFields=(patch:unknown,allowed:string[])=>{if(!patch||typeof patch!=='object'||Array.isArray(patch)||!Object.keys(patch).length)throw Error('Provide a nonempty patch');for(const [key,value] of Object.entries(patch)){if(!allowed.includes(key))throw Error('Unknown preference: '+key);if(key==='notifications'){if(!['all','direct','off'].includes(String(value)))throw Error('Choose all, direct or off notifications')}else if(key==='reaction'){if(value!==''&&!MESSAGE_REACTIONS.includes(value as any))throw Error('Choose a supported reaction')}else if(typeof value!=='boolean')throw Error(key+' must be boolean')}return patch}
const READ_ONLY_MESSENGER_COMMANDS=new Set(['messenger.profile-image','messenger.gallery','messenger.reference','messenger.social','messenger.directory','messenger.state','messenger.search'])
export async function messengerRequest(command:string,args:Record<string,any>={}){
 if(typeof args.conversation==='string'&&args.conversation.startsWith('channel:')){await ensureChannelContent();for(const id of args.ids??(args.id?[args.id]:[]))if(typeof id==='string'){if(id.startsWith('np_'))await loadChannelPost(id);else if(id.startsWith('cm_'))await loadChannelMessage(args.conversation.slice(8),id)}}
 authorize(command,args);requireAppAdministrator()
 const state=read(READ_ONLY_MESSENGER_COMMANDS.has(command))
 switch(command){
  case 'messenger.profile':{
   if(!isAppAdministrator())throw Error('Only the user or Secretary may change their message avatar')
   if(Object.keys(args).some(key=>!['avatar','image'].includes(key))||(args.avatar===undefined)===(args.image===undefined))throw Error('Choose a message avatar')
   if(args.image!==undefined){
    if(!args.image||typeof args.image!=='object'||Array.isArray(args.image)||Object.keys(args.image).some(key=>!['name','mimeType','data'].includes(key)))throw Error('Unknown avatar image field')
    const image=validatedImage(args.image)
    if(state.profile?.image?.sha256===image.sha256)return state
    atomicJson(profileImageFile,{sha256:image.sha256,name:args.image.name.trim(),mimeType:args.image.mimeType,data:image.data.toString('base64')})
    state.profile={image:{sha256:image.sha256}};return write(state)
   }
   const avatar=args.avatar===null||args.avatar==='null'?undefined:resolveAvatar({avatar:args.avatar},activeAvatarIds())
   if(!state.profile?.image&&state.profile?.avatar===avatar)return state
   state.profile=avatar?{avatar}:{};const result=write(state);atomicJson(profileImageFile,null);return result
  }
  case 'messenger.profile-image':{
   if(!isAppAdministrator())throw Error('Only the user or Secretary may read their message avatar')
   if(Object.keys(args).some(key=>key!=='sha256')||typeof args.sha256!=='string'||args.sha256!==state.profile?.image?.sha256)throw Error('Message avatar changed. Reload the profile.')
   const image=readJson<{sha256:string;name:string;mimeType:string;data:string}|null>(profileImageFile,()=>null)
   if(!image||image.sha256!==args.sha256)throw Error('Message avatar is unavailable')
   return image
  }
  case 'messenger.gallery':return galleryPage(args,state)
  case 'messenger.reference':return resolveConversationReply(args.conversation,args.id,args.quote,args.textOnly)
  case 'messenger.social':return socialElements(args)
  case 'messenger.directory':return conversationDirectory(args,state)
  case 'messenger.state':return state
  case 'messenger.reorder':{
   if(Object.keys(args).some(key=>!['scope','order','expectedOrder'].includes(key))||!orderScope(args.scope)||args.order!==null&&!validOrder(args.order)||args.expectedOrder!==undefined&&!validOrder(args.expectedOrder))throw Error('Invalid conversation order')
   const scope=args.scope,folder=state.categories?.find(value=>value.id===scope)
   if(scope.startsWith('mf_')&&!folder)throw Error('Unknown conversation folder')
   const isCategoryOrder=scope==='categories'||scope==='news:categories'
   if(args.order!==null)for(const key of args.order){
    if(isCategoryOrder){if(key!=='all'&&!state.categories?.some(value=>value.id===key))throw Error('Unknown conversation category')}
    else {const entry=listIdentity(key);if(folder&&!inCategory(folder,entry as import('../shared/message-categories').CategoryEntry))throw Error('Conversation is not in this category')}
   }
   const current=state.orders?.[scope]??[],merged=args.order===null?[]:mergeOrder(current,args.order),next=isCategoryOrder?merged:pinnedFirst(merged,key=>!!state.conversations[key]?.pinned)
   if(next.length>10000)throw Error('Choose up to 10000 conversation positions')
   if(sameOrder(current,next))return state
   if(args.expectedOrder!==undefined&&!sameOrder(current,args.expectedOrder))throw Error('Order changed in another window. Try dragging again.')
   if(next.length)(state.orders??={})[scope]=next
   else if(state.orders){delete state.orders[scope];if(!Object.keys(state.orders).length)delete state.orders}
   return write(state,undefined,'background')
  }
  case 'messenger.forward-draft':{
   if(!isAppAdministrator())throw Error('Only the user or Secretary may manage forwarding attempts')
   const {value,expectedClientMessageId}=args,current=state.pendingForward
   if(expectedClientMessageId!==undefined&&(typeof expectedClientMessageId!=='string'||!expectedClientMessageId||expectedClientMessageId.length>160))throw Error('Invalid forwarding request ID')
   if(expectedClientMessageId!==undefined&&current?.clientMessageId!==expectedClientMessageId)return state
   if(value===null){if(!current)return state;delete state.pendingForward;return write(state)}
   if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['clientMessageId','messages','to','comment','textOnly','preview','attempted'].includes(key)))throw Error('Invalid forwarding setup')
   if(typeof value.clientMessageId!=='string'||!value.clientMessageId||value.clientMessageId.length>160)throw Error('Invalid forwarding request ID')
   if(!Array.isArray(value.messages)||!value.messages.length||value.messages.length>50||value.messages.some((ref:any)=>!ref||typeof ref.conversation!=='string'||!/^(employee|group|channel):[a-zA-Z0-9_-]+$/.test(ref.conversation)||typeof ref.id!=='string'||!ref.id))throw Error('Choose 1–50 source messages')
   if(value.to!==undefined&&(typeof value.to!=='string'||!/^(employee|group):[a-zA-Z0-9_-]+$/.test(value.to)))throw Error('Choose a destination conversation')
   if(value.to?.startsWith('group:')&&isBotChannel(getChatGroup(value.to.slice(6))))throw Error('Channels are read-only for users; choose a group or private chat instead')
   if(typeof value.comment!=='string'||value.comment.length>16000||typeof value.textOnly!=='boolean'||typeof value.attempted!=='boolean'||value.attempted&&!value.to)throw Error('Invalid forwarding setup')
   if(!value.preview||typeof value.preview.text!=='string'||Array.from(value.preview.text).length>1200||!Number.isSafeInteger(value.preview.images)||value.preview.images<0)throw Error('Invalid forwarding preview')
   if(current&&current.clientMessageId!==value.clientMessageId)throw Error('Resume or discard the saved forwarding attempt first')
   const draft={clientMessageId:value.clientMessageId,messages:value.messages.map((ref:any)=>({conversation:ref.conversation,id:ref.id})),...(value.to?{to:value.to}:{}),comment:value.comment,textOnly:value.textOnly,preview:{text:value.preview.text,images:value.preview.images},attempted:value.attempted}
   if(current){const {updatedAt:_,...saved}=current;if(JSON.stringify(saved)===JSON.stringify(draft))return state;if(current.attempted)throw Error('An attempted forward cannot be changed; discard its setup to start another')}
   state.pendingForward={...draft,updatedAt:Date.now()};return write(state)
  }
  case 'messenger.folder-save':{
   if(typeof args.name!=='string'||!args.name.trim()||args.name.trim().length>80)throw Error('Folder name must be between 1 and 80 characters')
   if(!Array.isArray(args.conversations)||args.conversations.length>2000)throw Error('Choose up to 2000 conversations')
   const builtinPreset=typeof args.id==='string'?builtinMessageCategoryPreset(args.id):undefined
   if(args.id!==undefined&&(typeof args.id!=='string'||(!/^mf_[a-f0-9-]{36}$/.test(args.id)&&!builtinPreset)))throw Error('Invalid conversation folder ID')
   if(Object.keys(args).some(key=>!['id','name','conversations','expectedRevision','include','excluded','scope'].includes(key)))throw Error('Unknown category field')
   if(args.scope!==undefined&&args.scope!=='bots'&&args.scope!=='channels')throw Error('Invalid category scope')
   const conversations=[...new Set<string>(args.conversations.map((value:unknown)=>listIdentity(value).key))].sort(),folders=state.folders??=[]
   const existing=args.id===undefined?undefined:folders.find(folder=>folder.id===args.id)
   const include=categoryRule(args.include===undefined?(existing?existing.include:builtinPreset?.include):args.include) as import('../shared/message-categories').CategoryInclude|undefined,excludedInput=args.excluded??existing?.excluded??[]
   const presetScope=builtinPreset&&'scope' in builtinPreset?builtinPreset.scope:undefined
   const folderScope=(args.scope??existing?.scope??presetScope) as import('../shared/messenger').CategoryScope|undefined
   if(!Array.isArray(excludedInput)||excludedInput.length>2000||excludedInput.some((key:unknown)=>typeof key!=='string'||!/^(employee|group|channel|source):[a-zA-Z0-9_-]+$/.test(key)))throw Error('Invalid category exclusions')
   const excluded=[...new Set<string>(excludedInput)].sort()
   if(existing&&existing.name===args.name.trim()&&existing.include===include&&existing.scope===folderScope&&JSON.stringify(existing.excluded??[])===JSON.stringify(excluded)&&JSON.stringify([...existing.conversations].sort())===JSON.stringify(conversations))return state
   if(args.id!==undefined&&!existing&&!builtinPreset&&args.expectedRevision!==0)throw Error('Unknown conversation folder')
   if(args.expectedRevision!==undefined&&args.expectedRevision!==(existing?.revision??0))throw Error('Folder changed; reload before saving')
   const value={id:existing?.id??args.id??'mf_'+randomUUID(),name:args.name.trim(),conversations,revision:(existing?.revision??0)+1,...(include?{include}:{}),...(excluded.length?{excluded}:{}),...(folderScope?{scope:folderScope}:{})}
   state.folders=existing?folders.map(folder=>folder.id===existing.id?value:folder):[...folders,value]
   return write(state)
  }
  case 'messenger.folder-delete':{
   if(typeof args.id==='string'&&isBuiltinMessageCategory(args.id))throw Error('Built-in categories cannot be deleted')
   const folder=state.folders?.find(folder=>folder.id===args.id);if(!folder)throw Error('Unknown conversation folder')
   if(args.expectedRevision!==undefined&&args.expectedRevision!==folder.revision)throw Error('Folder changed; reload before saving')
   state.folders=state.folders!.filter(value=>value.id!==folder.id)
   if(state.orders){delete state.orders[folder.id];if(state.orders.categories)state.orders.categories=state.orders.categories.filter(id=>id!==folder.id);if(state.orders['news:categories'])state.orders['news:categories']=state.orders['news:categories'].filter(id=>id!==folder.id)}
   return write(state)
  }
  case 'messenger.conversation':{
   if(!Array.isArray(args.conversations)||!args.conversations.length||args.conversations.length>200)throw Error('Choose 1–200 conversations')
   const keys=[...new Set(args.conversations.map((value:unknown)=>listIdentity(value).key))],patch=patchFields(args.patch,['pinned','favorite','archived','unread','notifications']) as ConversationPreferences
   if(patch.notifications!==undefined&&keys.some(key=>!key.startsWith('group:')||getChatGroup(key.slice(6)).bot))throw Error('Choose local employee groups for notification preferences')
   for(const key of keys)state.conversations[key]={...state.conversations[key],...patch}
   return write(state,undefined,'background')
  }
  case 'messenger.message':{
   const ref=resolve(args.conversation),patch=patchFields(args.patch,['saved','pinned','hidden','reaction']) as MessagePreferences
   if(args.id!==undefined&&args.ids!==undefined)throw Error('Choose id or ids, not both')
   const ids=args.ids??[args.id];if(!Array.isArray(ids)||!ids.length||ids.length>200||ids.some((id:unknown)=>typeof id!=='string'))throw Error('Choose 1–200 message IDs')
   const syncMode=patch.saved!==undefined?true:'background'
   if(ref.kind==='channel'){
    const selected=[...new Set<string>(ids)].map(id=>channelMessage(ref.id,id,state))
    if(selected.some(message=>message.news)&&Object.keys(patch).some(key=>!['saved','reaction'].includes(key)))throw Error('Use news actions to manage a channel post')
    for(const message of selected){if(message.news){if(patch.saved!==undefined){channelRequest('channel.save',{id:message.id,saved:patch.saved});await saveChannelContent(message.id)}if(patch.reaction!==undefined){const key=messageKey(ref.key,message.id);state.messages[key]={...state.messages[key],reaction:patch.reaction}}}else {const key=messageKey(ref.key,message.id);state.messages[key]={...state.messages[key],...patch}}}
    const result=write(state,ref.key,syncMode);if(patch.saved!==undefined)for(const message of selected)if(!message.news)await saveChannelMessageContent(message.id,patch.saved);return result
   }
   const known=new Set(publicMessages(ref.key,state).map(message=>message.id));if(ids.some((id:string)=>!known.has(id)))throw Error('Unknown public message')
   for(const id of new Set<string>(ids)){const key=messageKey(ref.key,id);state.messages[key]={...state.messages[key],...patch}}
   return write(state,ref.key,syncMode)
  }
  case 'messenger.draft':{
   for(const key of Object.keys(args))if(args[key]!==undefined&&!['conversation','scope','topicId','threadId','formId','text','images','files','mentions','composerSelections','selectedSkills','replyTo','replyQuote','replyConversation','replyTextOnly','clientMessageId','viewId','sourceView','expectedClientMessageId'].includes(key))throw Error('Unknown draft field: '+key)
   const ref=resolve(args.conversation),sourceView=messageSourceView(args.sourceView)
   if(args.composerSelections!==undefined){
    if(ref.kind!=='group'||!botGroup(ref.id)||args.scope&&args.scope!=='messages')throw Error('Native apps and skills require an external Worker draft')
    validateApiArguments('chat.send',{id:ref.id,composerSelections:args.composerSelections})
   }
   if(args.selectedSkills!==undefined){
    if(!Array.isArray(args.selectedSkills)||args.selectedSkills.length>10||args.selectedSkills.some((item:unknown)=>!item||typeof item!=='object'||typeof (item as any).slug!=='string'||typeof (item as any).name!=='string'))throw Error('Invalid draft selectedSkills')
   }
   if(args.scope!==undefined&&!['messages','work','topic','thread','form'].includes(args.scope))throw Error('Choose messages or work draft scope')
   for(const [field,scope] of [['topicId','topic'],['threadId','thread'],['formId','form']])if(args[field]!==undefined&&args.scope!==scope)throw Error('Draft scope does not match '+field)
   if(args.scope==='work'&&ref.kind!=='employee')throw Error('Work drafts belong to employee conversations')
   if(['topic','thread'].includes(args.scope)){if(ref.kind!=='group')throw Error('Topic and thread drafts belong to groups');validateGroupDraftScope(ref.id,args.scope==='topic'?args.topicId:undefined,args.scope==='thread'?args.threadId:undefined)}
   else if(args.scope==='form'){const match=/^(poll|checklist)-([a-zA-Z0-9_-]+)$/.exec(args.formId??'');if(ref.kind!=='group'||!match)throw Error('Choose a group poll or checklist form');validateGroupDraftScope(ref.id,match[2])}
   else if(args.topicId!==undefined||args.threadId!==undefined||args.formId!==undefined)throw Error('Choose a topic, thread or form draft scope')
   const key=args.scope==='form'?'form:'+args.formId+':'+ref.key:args.scope==='work'?workDraftKey(ref.id):groupDraftKey(ref.key,args.scope==='topic'?args.topicId:undefined,args.scope==='thread'?args.threadId:undefined)
   if(sourceView!==undefined&&ref.kind!=='employee')throw Error('sourceView applies to private message drafts')
   if(typeof args.text!=='string'||args.text.length>100000)throw Error('Draft text must be at most 100000 characters')
   const files=attachmentPaths(args.files)
   if(ref.kind==='channel'&&(args.replyQuote!==undefined||args.replyConversation!==undefined||args.replyTextOnly!==undefined))throw Error('Channel drafts support text, mentions and a reply within this channel')
   if(args.images!==undefined&&(!Array.isArray(args.images)||args.images.some((value:unknown)=>typeof value!=='string')))throw Error('Invalid draft images')
   if(args.mentions!==undefined&&args.mentions!=='all'&&(!Array.isArray(args.mentions)||args.mentions.length>200||args.mentions.some((value:unknown)=>typeof value!=='string')))throw Error('Invalid draft mentions')
   if(args.replyTo!==undefined&&typeof args.replyTo!=='string')throw Error('Invalid draft reply')
   if(args.replyQuote!==undefined){if(!args.replyTo)throw Error('A selected quote requires a reply message');args.replyQuote=quoteShape(args.replyQuote)}
   if(args.replyConversation!==undefined){if(!args.replyTo||typeof args.replyConversation!=='string'||!/^(employee|group|channel):[a-zA-Z0-9_-]+$/.test(args.replyConversation))throw Error('A source conversation requires a valid reply')}
   if(args.replyTextOnly!==undefined&&typeof args.replyTextOnly!=='boolean')throw Error('replyTextOnly must be boolean')
   for(const key of ['clientMessageId','expectedClientMessageId'])if(args[key]!==undefined&&(typeof args[key]!=='string'||!args[key]||args[key]!==args[key].trim()||args[key].length>160))throw Error('Invalid draft '+key)
   const draft={text:args.text,images:args.images,files,mentions:args.mentions,...(args.composerSelections?.length?{composerSelections:args.composerSelections}:{}),...(args.selectedSkills?.length?{selectedSkills:args.selectedSkills}:{}),replyTo:args.replyTo,replyQuote:args.replyQuote,replyConversation:args.replyConversation,replyTextOnly:args.replyTextOnly,clientMessageId:args.clientMessageId,...(sourceView?{sourceView}:{}),updatedAt:Date.now()}
   if(args.expectedClientMessageId!==undefined&&state.drafts[key]?.clientMessageId!==args.expectedClientMessageId)return state
   if(!hasDraftContent(draft))delete state.drafts[key]
   else state.drafts[key]=draft
   return write(state,ref.key,'background')
  }
  case 'messenger.search':return searchMessages(args,state)
  default:throw Error('Unknown messenger command')
 }
}
/** Query current identities only; never start an engine or inspect a message body. */
function conversationDirectory(args:Record<string,any>,state:MessengerState){
 const {type='all',query='',folder,archived='exclude',offset=0,limit=100}=args
 if(Object.keys(args).some(key=>!['type','query','folder','archived','offset','limit'].includes(key))||!CONVERSATION_TYPES.includes(type)||typeof query!=='string'||query.length>500||!['exclude','only','include'].includes(archived)||!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>200)throw Error('Invalid conversation directory query')
 const category=folder===undefined?undefined:state.categories?.find(item=>item.id===folder)
 if(folder!==undefined&&!category)throw Error('Unknown conversation folder')
 const categoryQuery=!!category||type!=='all'
 type Entry=CategoryEntry&{id:string;title:string;description:string;channelId?:string;locator?:string;role?:string;engine?:string;archived:boolean}
 const entries:Entry[]=[
  ...visibleEmployees().filter(card=>!card.deleting).map(card=>({key:'employee:'+card.id,id:card.id,kind:'employee' as const,title:card.title,description:[card.managementRole??'employee',card.engine].join(' · '),role:card.managementRole??'employee',engine:card.engine,archived:false})),
  ...listChatGroups().map(group=>({key:'group:'+group.id,id:group.id,kind:'group' as const,chatKind:group.kind,botKind:group.bot?.kind,title:group.name,description:group.bot?(group.bot.provider==='grok'?'Grok':'Dot')+' Worker':group.members.map(member=>member.title).join(', '),archived:false})),
  ...(channelRequest('channel.list',{}) as {id:string;name:string;kind:string;sourceCount?:number}[]).map(channel=>({key:'channel:'+channel.id,id:channel.id,kind:'channel' as const,title:channel.name,description:channel.kind,platform:channel.kind,sourceCount:channel.sourceCount,archived:false})),
  ...socialElements({includeDisabled:true}).map(source=>({key:source.key,id:source.id,kind:'source' as const,title:source.name,description:source.platform+' · '+source.locator,platform:source.platform,locator:source.locator,channelId:source.channelId,enabled:source.enabled,archived:false}))
 ].map(entry=>({...entry,archived:!!state.conversations[entry.key]?.archived}))
 const found=entries.filter(entry=>(categoryQuery||archived==='include'||entry.archived===(archived==='only'))&&(!category||inCategory(category,entry))&&matchesConversationQuery(query,entry.title,entry.description))
 const counts=Object.fromEntries(CONVERSATION_TYPES.map(type=>[type,uniqueConversations(found.filter(entry=>matchesConversationType(type,entry))).length]))
 const matched=uniqueConversations(found.filter(entry=>matchesConversationType(type as ConversationType,entry))).sort((a,b)=>a.title.localeCompare(b.title)||a.key.localeCompare(b.key))
 return {entries:matched.slice(offset,offset+limit),total:matched.length,hasMore:offset+limit<matched.length,offset,counts}
}

/** Worker IO must not return a stale personally hidden projection. */
async function indexedQuery<K extends IndexKind>(kind:K,sources:MessageSource[],state:MessengerState,options:IndexOptions<K>):Promise<{result:IndexResult<K>;state:MessengerState}>{
 for(let attempt=0;attempt<2;attempt++){
  const result=await queryMessageIndex(kind,sources,state.messages,options)
  authorize('messenger.'+kind);requireAppAdministrator()
  const current=read(true)
  if(JSON.stringify(current.messages)===JSON.stringify(state.messages))return {result,state:current}
  state=current
 }
 throw Error('Message preferences changed while reading. Retry the query.')
}
async function searchMessages(args:Record<string,any>,state:MessengerState){
   validateApiArguments('messenger.search',args)
   const filter=args.filter??'all',author=args.author??'all',offset=args.offset??0,limit=args.limit??50,query=args.query??''
   if(!['all','saved','pinned','media','audio','files','links'].includes(filter)||!['all','you','employee'].includes(author))throw Error('Invalid message search filter')
   if(!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>100||typeof query!=='string'||query.length>500)throw Error('Invalid message search pagination or query')
   const selected=args.conversation?resolve(args.conversation):undefined
   if([args.topicId,args.authorId,args.from,args.to].some(value=>value!==undefined)&&selected?.kind!=='group')throw Error('Topic, exact author and date filters require a group conversation')
   if(args.topicId!==undefined){if(selected?.kind!=='group')throw Error('Topic filtering requires a group');validateGroupDraftScope(selected.id,args.topicId)}
   if(args.from!==undefined&&args.to!==undefined&&args.from>args.to)throw Error('Choose a valid date range')
   const conversations=selected?(selected.kind==='channel'?[]:[selected.key]):[...visibleEmployees().map(card=>conversationKey('employee',card.id)),...listChatGroups().map(group=>conversationKey('group',group.id))],term=query.trim().toLocaleLowerCase()
   const sources=conversations.map(value=>messageSource(resolve(value)))
   if(!selected||selected.kind==='channel')sources.push(...channelMessageSources(selected?.id))
   const queryResult=await indexedQuery('search',sources,state,{query:term,author,filter,offset:0,limit:offset+limit,topicId:args.topicId,authorId:args.authorId,from:args.from,to:args.to}),found=queryResult.result;state=queryResult.state
   const news=author==='all'&&(!selected||selected.kind==='channel')&&['all','saved','media','links'].includes(filter)?await queryChannelPostPrefix({...(selected?{channelId:selected.id}:{}),...(term?{query:term}:{}),...(filter==='saved'?{saved:true}:filter==='media'?{media:true}:filter==='links'?{links:true}:{}),messageOrder:true,limit:offset+limit}):{posts:[],total:0}
   const combined=[...presentMessages(found.rows,state),...news.posts.map(post=>newsMessage(post,state))].sort((a,b)=>(b.createdAt??0)-(a.createdAt??0)||a.conversation.localeCompare(b.conversation)||a.id.localeCompare(b.id)),total=found.total+news.total
   return {messages:combined.slice(offset,offset+limit),total,hasMore:offset+limit<total}
}

/** Cursors refer to public message identities, never to a mutable UI page number. */
async function galleryPage(args:Record<string,any>,state:MessengerState):Promise<import('../shared/messenger').MessengerGalleryPage>{
 validateApiArguments('messenger.gallery',args)
 const limit=args.limit??40,query=args.query??'',author=args.author??'all',order=args.order??'oldest',direction=args.direction??(args.anchor?'around':'last')
 if(!Number.isInteger(limit)||limit<1||limit>100||typeof query!=='string'||query.length>500||!['all','you','employee'].includes(author)||!['oldest','newest'].includes(order)||!['around','before','after','first','last'].includes(direction))throw Error('Invalid gallery query or page size')
 const cursor=(value:unknown)=>{if(!value||typeof value!=='object'||typeof (value as any).messageId!=='string'||!(value as any).messageId||typeof (value as any).path!=='string'||!(value as any).path)throw Error('A gallery cursor requires messageId and path');const source=(value as any).conversation??args.conversation;if(typeof source!=='string'||!/^(employee|group|channel):[a-zA-Z0-9_-]+$/.test(source))throw Error('A gallery cursor requires its source conversation');return {conversation:source,messageId:(value as any).messageId,path:(value as any).path}}
 const anchor=args.anchor===undefined?undefined:cursor(args.anchor),boundary=args.through===undefined?undefined:cursor(args.through)
 if(['around','before','after'].includes(direction)!==!!anchor)throw Error('Choose an anchor for around/before/after, or an unanchored first/last page')
 const scope=args.conversation?resolve(args.conversation):undefined;if([args.topicId,args.authorId,args.from,args.to].some(value=>value!==undefined)&&scope?.kind!=='group')throw Error('Topic, exact author and date filters require a group conversation');if(args.topicId)validateGroupDraftScope(scope!.id,args.topicId);if(args.from!==undefined&&args.to!==undefined&&args.from>args.to)throw Error('Choose a valid date range')
 const refs=args.conversation?[resolve(args.conversation).key]:[...visibleEmployees().map(card=>conversationKey('employee',card.id)),...listChatGroups().map(group=>conversationKey('group',group.id)),...(channelRequest('channel.list',{}) as {id:string}[]).map((channel:{id:string})=>conversationKey('channel',channel.id))]
 const {result:page}=await indexedQuery('gallery',refs.map(value=>messageSource(resolve(value))),state,{conversation:args.conversation,anchor,through:boundary,order,direction,query:query.trim().toLocaleLowerCase(),author,limit,topicId:args.topicId,authorId:args.authorId,from:args.from,to:args.to})
 const titles=new Map(refs.map(key=>[key,resolve(key).title])),labels=new Map<string,string[]>(),names=new Map<string,Map<string,string>>()
 return {...page,images:page.images.map(({message,path})=>{const key=message.conversation+'\n'+message.id;if(!labels.has(key))labels.set(key,messageImageLabels(message.text,message.images.length));if(message.conversation.startsWith('employee:')&&!names.has(key)){try{names.set(key,new Map(directPublishedEntry(message.conversation.slice(9),message.id).attachments.map(file=>[file.path,file.name])))}catch{names.set(key,new Map())}}return ({...(message.conversation.startsWith('employee:')?{employee:message.conversation.slice(9)}:message.conversation.startsWith('channel:')?{channel:message.conversation.slice(8)}:{group:message.conversation.slice(6)}),messageId:message.id,path,name:names.get(key)?.get(path)??path.split(/[\\/]/).at(-1),caption:labels.get(key)![message.images.indexOf(path)]??'',editRevision:message.editRevision,conversationTitle:titles.get(message.conversation)!})})}
}
export function clearDirectMessengerState(employee:string){
 const key='employee:'+employee,prefix=key+'/',current=read()
 let changed=false
 for(const k of Object.keys(current.messages))if(k.startsWith(prefix)){delete current.messages[k];changed=true}
 if(current.drafts[key]){delete current.drafts[key];changed=true}
 removeIndexedConversation(key)
 if(changed)write(current,key)
 else emit({revision:current.revision,conversation:key})
}
