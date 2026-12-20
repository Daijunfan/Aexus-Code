import type {MessageReply} from '../../../shared/types'
import type {MessageQuote} from '../../../shared/message-quotes'
import {createContext,createElement,useCallback,useContext,useEffect,useMemo,useRef,useState,useSyncExternalStore,type ReactNode} from 'react'
import {onPluginFlush} from '../plugins'
import {api} from '../api'
import {useHostRuntime} from '../runtime/hostContext'
import {consumeHubRouteTarget,useHubRouteTarget} from '../navigation/hubActivityStore'
import {createRefreshQueue,retainEqual} from '../snapshot'
import {DraftExternalStore,type LocalDraft} from '../state/draftStore'
import {mergeOrder,sameOrder,pinnedFirst} from '../../../shared/messenger-order'
import {EMPTY_MESSENGER,hasDraftContent,draftStorageArgs,messageKey,type CategoryScope,type MessengerState,type MessengerProfile,type ConversationPreferences,type MessagePreferences,type MessageDraft,type ForwardDraftInput} from '../../../shared/messenger'
import {getWebClientId} from '../web/clientId'

export type MessageTarget={conversation:string;id:string;quote?:MessageQuote}
export type ReplyDestination=MessageTarget&{text:string;images:number}
export type DirectoryState={scope:'all'|'favorites'|'archive';categoryId?:string;query:string}
const DEFAULT_DIRECTORY:DirectoryState={scope:'all',query:''}
const directoryKey=(prefix='aexus-bot-message-directory-')=>prefix+(api.mode==='web'?getWebClientId():'desktop')
function rememberedDirectory(prefix?:string):DirectoryState{
 try{
  const value=JSON.parse(localStorage.getItem(directoryKey(prefix))??'{}')
  const categoryId=typeof value.categoryId==='string'?value.categoryId:typeof value.folderId==='string'?value.folderId:Array.isArray(value.folderIds)?value.folderIds.filter((id:unknown)=>typeof id==='string').at(-1):undefined
  return {scope:categoryId?'all':['all','favorites','archive'].includes(value.scope)?value.scope:'all',categoryId,query:typeof value.query==='string'?value.query:''}
 }catch{return DEFAULT_DIRECTORY}
}

type IdleStorageJob={cancel:()=>void;flush:()=>void}
const pendingStorageJobs=new Map<string,IdleStorageJob>()
const lastPersistedSignatures=new Map<string,string>()
let unloadHookInstalled=false

function flushAllPendingStorageJobs(){
 for(const job of [...pendingStorageJobs.values()])job.flush()
}

function scheduleDeferredLocalStorage(storageKey:string,signature:string,serialize:()=>string):()=>void{
 if(lastPersistedSignatures.get(storageKey)===signature&&!pendingStorageJobs.has(storageKey)){
  return ()=>{}
 }
 pendingStorageJobs.get(storageKey)?.cancel()
 if(!unloadHookInstalled&&typeof window!=='undefined'){
  unloadHookInstalled=true
  window.addEventListener('pagehide',flushAllPendingStorageJobs)
 }
 let done=false
 let idleId:number|undefined
 let timerId:ReturnType<typeof setTimeout>|undefined
 const run=()=>{
  if(done)return
  done=true
  pendingStorageJobs.delete(storageKey)
  if(lastPersistedSignatures.get(storageKey)===signature)return
  try{
   localStorage.setItem(storageKey,serialize())
   lastPersistedSignatures.set(storageKey,signature)
  }catch{}
 }
 const cancel=()=>{
  if(done)return
  done=true
  pendingStorageJobs.delete(storageKey)
  if(idleId!==undefined&&typeof cancelIdleCallback==='function')cancelIdleCallback(idleId)
  if(timerId!==undefined)clearTimeout(timerId)
 }
 timerId=setTimeout(()=>{
  timerId=undefined
  if(typeof requestIdleCallback==='function'){
   idleId=requestIdleCallback(()=>run(),{timeout:600})
  }else{
   run()
  }
 },250)
 pendingStorageJobs.set(storageKey,{cancel,flush:()=>{if(idleId!==undefined&&typeof cancelIdleCallback==='function')cancelIdleCallback(idleId);if(timerId!==undefined)clearTimeout(timerId);run()}})
 return cancel
}

function directorySignature(d:DirectoryState):string{
 return `${d.scope}\u0000${d.categoryId??''}\u0000${d.query}`
}

/** Local sidebar directory state — kept out of App-root MessengerContext so category/search clicks never re-render App, HomeView, Conversation, or Library. */
export function useMessengerDirectory(storagePrefix='aexus-bot-message-directory-'){
 const [directory,setDirectory]=useState<DirectoryState>(()=>rememberedDirectory(storagePrefix))
 const mountedRef=useRef(false)
 const updateDirectory=useCallback((patch:Partial<DirectoryState>)=>setDirectory(previous=>{
  const next={...previous,...patch}
  return next.scope===previous.scope&&next.categoryId===previous.categoryId&&next.query===previous.query?previous:next
 }),[])
 useEffect(()=>{
  const key=directoryKey(storagePrefix)
  const sig=directorySignature(directory)
  if(!mountedRef.current){
   mountedRef.current=true
   lastPersistedSignatures.set(key,sig)
   return
  }
  return scheduleDeferredLocalStorage(key,sig,()=>JSON.stringify(directory))
 },[directory,storagePrefix])
 return {directory,updateDirectory}
}

type FineMetaStore={
 subscribeMessages:(listener:()=>void)=>()=>void
 getMessages:()=>MessengerState['messages']
 subscribeProfile:(listener:()=>void)=>()=>void
 getProfile:()=>MessengerProfile|undefined
}

function sameNonDraftMeta(a:MessengerState,b:MessengerState):boolean{
 return (
  a.profile===b.profile&&
  a.conversations===b.conversations&&
  a.folders===b.folders&&
  a.categories===b.categories&&
  a.orders===b.orders&&
  a.messages===b.messages&&
  a.pendingForward===b.pendingForward
 )
}

type RememberedChannelView={view:'conversation'|'board'|'posts';sourceIds:string[];previousSourceIds?:string[];postsScale?:number;viewScales?:Partial<Record<'conversation'|'board'|'posts',number>>;boardColumns?:number|null;version?:3}

function useMessengerInternal(enabled:boolean){
 const [attachmentRequest,setAttachmentRequest]=useState<{id:string;conversation:string;files:File[]}|null>(null)
 const [channelViews,setChannelViews]=useState<Record<string,RememberedChannelView>>(()=>{try{const saved=JSON.parse(localStorage.getItem(directoryKey()+'-feeds')??'{}')??{};return Object.fromEntries(Object.entries(saved).map(([key,value])=>{const entry=value as RememberedChannelView&{source?:string};const cols=typeof entry.boardColumns==='number'&&Number.isInteger(entry.boardColumns)&&entry.boardColumns>=1&&entry.boardColumns<=8?entry.boardColumns:null;return [key,{view:entry.view==='posts'&&!entry.version?'board':entry.view,sourceIds:entry.sourceIds??(entry.source?[entry.source.slice(entry.source.indexOf(':')+1)]:[]),previousSourceIds:entry.previousSourceIds??[],postsScale:entry.postsScale,viewScales:entry.viewScales,boardColumns:cols,version:3}]}))}catch{return {}}})
 const channelViewsMountedRef=useRef(false)
 const channelViewsRevRef=useRef(0)
 useEffect(()=>{
  const key=directoryKey()+'-feeds'
  if(!channelViewsMountedRef.current){
   channelViewsMountedRef.current=true
   lastPersistedSignatures.set(key,'init:0')
   return
  }
  const sig='rev:'+(++channelViewsRevRef.current)
  return scheduleDeferredLocalStorage(key,sig,()=>JSON.stringify(channelViews))
 },[channelViews])
 const rememberChannelView=useCallback((key:string,value:Partial<RememberedChannelView>)=>setChannelViews(previous=>{
  const current:RememberedChannelView=previous[key]??{view:'conversation',sourceIds:key.startsWith('source:')?[key.slice('source:'.length)]:[]}
  const nextViewScales=value.viewScales?retainEqual(current.viewScales,{...current.viewScales,...value.viewScales}):current.viewScales
  const candidate:RememberedChannelView={...current,...value,viewScales:nextViewScales,version:3}
  const retained=retainEqual(previous[key],candidate)
  if(retained===previous[key])return previous
  return {...previous,[key]:retained}
 }),[])

 const [replyTarget,setReplyTarget]=useState<ReplyDestination|null>(null),[replyIntent,setReplyIntent]=useState<{conversation:string;source:MessageTarget;reply:MessageReply;textOnly?:boolean}|null>(null)
 const [navigationReturn,setNavigationReturn]=useState<{from:MessageTarget;viewing:string}|null>(null)
 const [selection,setSelection]=useState<{conversation:string;ids:string[]}|null>(null)
 const [forward,setForward]=useState<{messages:{conversation:string;id:string}[];text:string;images:number}|null>(null)
 const [library,setLibrary]=useState<{conversation?:string;filter?:string;query?:string;topicId?:string}|null>(null),[jump,setJump]=useState<{conversation:string;id:string;returnTo?:string;quote?:MessageQuote}|null>(null)
 const [metaState,setMetaState]=useState<MessengerState>(EMPTY_MESSENGER),[ready,setReady]=useState(false),[error,setError]=useState('')
 const serverState=useRef(EMPTY_MESSENGER),pendingDrafts=useRef(new Map<string,LocalDraft>()),draftTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),writing=useRef<Promise<void>|undefined>(undefined)

 const draftStoreRef=useRef<DraftExternalStore|null>(null)
 if(!draftStoreRef.current)draftStoreRef.current=new DraftExternalStore()
 const draftStore=draftStoreRef.current
 const {mode,registerDirtyCheck}=useHostRuntime()
 useEffect(()=>{
  if(mode==='embedded')return registerDirtyCheck(()=>Object.values(draftStore.getAll()).some(hasDraftContent))
 },[mode,registerDirtyCheck,draftStore])

 const messagesListeners=useRef(new Set<()=>void>())
 const profileListeners=useRef(new Set<()=>void>())
 const lastMessagesRef=useRef(EMPTY_MESSENGER.messages)
 const lastProfileRef=useRef<MessengerProfile|undefined>(EMPTY_MESSENGER.profile)

 const fineMetaStore=useMemo<FineMetaStore>(()=>({
  subscribeMessages:(listener)=>{messagesListeners.current.add(listener);return()=>{messagesListeners.current.delete(listener)}},
  getMessages:()=>lastMessagesRef.current,
  subscribeProfile:(listener)=>{profileListeners.current.add(listener);return()=>{profileListeners.current.delete(listener)}},
  getProfile:()=>lastProfileRef.current,
 }),[])

 const syncDraftStore=useCallback(()=>{
  draftStore.sync(serverState.current.drafts,pendingDrafts.current)
 },[draftStore])

 const projectMeta=useCallback(()=>{
  syncDraftStore()
  const cur=serverState.current
  if(lastMessagesRef.current!==cur.messages){
   lastMessagesRef.current=cur.messages
   for(const listener of messagesListeners.current)listener()
  }
  if(lastProfileRef.current!==cur.profile){
   lastProfileRef.current=cur.profile
   for(const listener of profileListeners.current)listener()
  }
  // Draft-only persistence (300ms flushDrafts / messenger:changed for drafts) NEVER updates global metaState.
  setMetaState(previous=>sameNonDraftMeta(previous,cur)?previous:cur)
 },[syncDraftStore])

 const getDraft=useCallback((conversation:string)=>{const value=pendingDrafts.current.get(conversation);if(!value)return serverState.current.drafts[conversation];const {expectedClientMessageId:_,...draft}=value;return hasDraftContent(draft)?draft:undefined},[])
 const accept=useCallback((next:MessengerState)=>{if(next.revision>=serverState.current.revision)serverState.current=retainEqual(serverState.current,next);projectMeta();setReady(true)},[projectMeta])
 const refresh=useMemo(()=>createRefreshQueue(async()=>{try{accept(await api.call<MessengerState>('messenger.state'));setError('')}catch(cause){setError((cause as Error).message)}}),[accept])
 const applyMessengerDelta=useCallback((payload:any):boolean=>{
  if(!payload||typeof payload!=='object')return false
  const rev=payload.revision
  const cur=serverState.current
  if(typeof rev!=='number'||rev!==cur.revision+1)return false
  const convId=typeof payload.conversationId==='string'?payload.conversationId:typeof payload.conversation==='string'?payload.conversation:undefined
  const convPatch=payload.conversationPatch??payload.patch
  if(convId&&convPatch&&typeof convPatch==='object'&&!Array.isArray(convPatch)&&!payload.messageId&&!payload.draft){
   const nextState:MessengerState={
    ...cur,
    revision:rev,
    conversations:{...cur.conversations,[convId]:{...cur.conversations[convId],...convPatch}},
   }
   accept(nextState)
   return true
  }
  if(convId&&typeof payload.messageId==='string'&&payload.messagePatch&&typeof payload.messagePatch==='object'){
   const mKey=messageKey(convId,payload.messageId)
   const nextState:MessengerState={
    ...cur,
    revision:rev,
    messages:{...cur.messages,[mKey]:{...cur.messages[mKey],...payload.messagePatch}},
   }
   accept(nextState)
   return true
  }
  if(typeof payload.draftKey==='string'&&('draft' in payload)){
   const nextDrafts={...cur.drafts}
   if(payload.draft&&hasDraftContent(payload.draft))nextDrafts[payload.draftKey]=payload.draft
   else delete nextDrafts[payload.draftKey]
   accept({...cur,revision:rev,drafts:nextDrafts})
   return true
  }
  return false
 },[accept])
 useEffect(()=>{
  if(!enabled)return
  let coalesceTimer:ReturnType<typeof setTimeout>|undefined
  const scheduleRefresh=()=>{
   if(coalesceTimer)return
   coalesceTimer=setTimeout(()=>{coalesceTimer=undefined;void refresh()},40)
  }
  void refresh()
  const off=api.onEvent(event=>{
   if(event.channel==='client:connected'){
    clearTimeout(coalesceTimer);coalesceTimer=undefined
    void refresh()
   }else if(event.channel==='messenger:changed'){
    const rev=event.payload?.revision
    if(typeof rev==='number'&&rev<=serverState.current.revision)return
    if(applyMessengerDelta(event.payload))return
    scheduleRefresh()
   }
  })
  return()=>{
   off()
   clearTimeout(coalesceTimer)
  }
 },[enabled,refresh,applyMessengerDelta])
 const mutate=useCallback(async(command:string,args:Record<string,unknown>)=>{try{const next=await api.call<MessengerState>(command,args);accept(next);setError('');return true}catch(cause){setError((cause as Error).message);return false}},[accept])
 const conversations=useCallback((ids:string[],patch:ConversationPreferences)=>mutate('messenger.conversation',{conversations:ids,patch}),[mutate])
 const message=useCallback((conversation:string,id:string,patch:MessagePreferences)=>mutate('messenger.message',{conversation,id,patch}),[mutate])
 const reorder=useCallback(async(scope:string,order:string[]|null,expectedOrder:string[])=>{
  try{accept(await api.call<MessengerState>('messenger.reorder',{scope,order,expectedOrder}));setError('');return true}
  catch(cause){const message=(cause as Error).message;try{const current=await api.call<MessengerState>('messenger.state');accept(current);const saved=current.orders?.[scope]??[];const isCategoryOrder=scope==='categories'||scope==='news:categories';if(order===null?!saved.length:sameOrder(isCategoryOrder?mergeOrder(saved,order):pinnedFirst(mergeOrder(saved,order),key=>!!current.conversations[key]?.pinned),saved)){setError('');return true}}catch{}setError(message);return false}
 },[accept])
 const saveFolder=useCallback(async(values:{id:string;name:string;conversations:string[];expectedRevision:number;include?:import('../../../shared/message-categories').CategoryInclude|null;excluded?:string[];scope?:CategoryScope})=>{const next=await api.call<MessengerState>('messenger.folder-save',values);accept(next);setError('');return next},[accept])
 const deleteFolder=useCallback(async(id:string,expectedRevision:number)=>{const next=await api.call<MessengerState>('messenger.folder-delete',{id,expectedRevision});accept(next);setError('');return next},[accept])
 const saveForward=useCallback(async(value:ForwardDraftInput|null,expectedClientMessageId?:string)=>{const next=await api.call<MessengerState>('messenger.forward-draft',{value,expectedClientMessageId});accept(next);return next.pendingForward},[accept])
 const flushDrafts=useCallback(async()=>{
  clearTimeout(draftTimer.current)
  while(pendingDrafts.current.size||writing.current){
   const work=writing.current??(writing.current=(async()=>{
    while(pendingDrafts.current.size){
     const [conversation,value]=pendingDrafts.current.entries().next().value!,{updatedAt:_,...payload}=value
     let next:MessengerState
     try{next=await api.call<MessengerState>('messenger.draft',{...draftStorageArgs(conversation),...payload})}
     catch(cause){if(pendingDrafts.current.get(conversation)!==value)continue;setError((cause as Error).message);throw Error('Your draft could not be saved. Try again before leaving.')}
     if(pendingDrafts.current.get(conversation)===value)pendingDrafts.current.delete(conversation)
     accept(next);setError('')
    }
   })())
   try{await work}finally{if(writing.current===work)writing.current=undefined}
  }
 },[accept])
 // Live typing updates external draftStore for this conversationKey only (zero global metaState cascade).
 const queueDraft=useCallback((conversation:string,value:Omit<LocalDraft,'updatedAt'>)=>{pendingDrafts.current.set(conversation,{...value,updatedAt:Date.now()});syncDraftStore()},[syncDraftStore])
 const scheduleDraft=useCallback((conversation:string,value:Omit<MessageDraft,'updatedAt'>)=>{queueDraft(conversation,value);clearTimeout(draftTimer.current);draftTimer.current=setTimeout(()=>void flushDrafts().catch(()=>{}),300)},[flushDrafts,queueDraft])
 const messages=useCallback((conversation:string,ids:string[],patch:MessagePreferences)=>mutate('messenger.message',{conversation,ids,patch}),[mutate])
 const toggleSelection=useCallback((conversation:string,id:string)=>setSelection(previous=>({conversation,ids:previous?.conversation===conversation?previous.ids.includes(id)?previous.ids.filter(value=>value!==id):[...previous.ids,id]:[id]})),[])
 const draft=useCallback(async(conversation:string,value:Omit<MessageDraft,'updatedAt'>,expectedClientMessageId?:string)=>{if(expectedClientMessageId!==undefined&&getDraft(conversation)?.clientMessageId!==expectedClientMessageId)return true;queueDraft(conversation,{...value,...(expectedClientMessageId!==undefined?{expectedClientMessageId}:{})});try{await flushDrafts();return true}catch{return false}},[flushDrafts,queueDraft,getDraft])
 const clearDraft=useCallback((conversation:string,clientMessageId:string)=>draft(conversation,{text:''},clientMessageId),[draft])
 const prepareSend=useCallback(async(conversation:string,value:Omit<MessageDraft,'updatedAt'>)=>{
  if(!await draft(conversation,value))throw Error('Your draft could not be saved. Try again before leaving.')
  if(getDraft(conversation)?.clientMessageId!==value.clientMessageId)throw Object.assign(Error('Draft changed before sending. Review it and try again.'),{code:'DRAFT_CHANGED'})
 },[draft,getDraft])
 const navigate=useCallback(async(target:MessageTarget,from?:MessageTarget,current=from?.conversation)=>{try{
  if(target.conversation!==current){const [kind,id]=target.conversation.split(':');await api.call('view.open',kind==='channel'?{kind:'news',channelId:id}:{kind:'messages',...(kind==='group'?{chatId:id}:{employee:id})})}
  setNavigationReturn(from?{from,viewing:target.conversation}:null);setJump(target)
 }catch(cause){setError((cause as Error).message)}},[])

 // Bridge cross-view hub deep-links (`aexus://news/<channelId>/<postId>` and `aexus://chat/...`) into messenger jump state.
 const pendingNewsRoute=useHubRouteTarget('news')
 const pendingBotsRoute=useHubRouteTarget('bots')
 useEffect(()=>{
  const intent=pendingNewsRoute??pendingBotsRoute
  if(!intent||intent.openSplit)return
  const ref=intent.entityRef
  if(ref.kind!=='chat'||!ref.messageId||ref.conversation==='channel:__resolve__')return
  const quoteText=intent.highlightQuote??ref.quote
  setJump({
   conversation:ref.conversation,
   id:ref.messageId,
   ...(quoteText?{quote:{text:quoteText,offset:ref.quoteOffset??0}}:{}),
  })
  consumeHubRouteTarget(intent.domain,intent.intentId)
 },[pendingNewsRoute,pendingBotsRoute])
 const prepareReply=useCallback(async(to:string,source:MessageTarget,textOnly?:boolean)=>{
  await flushDrafts()
  const reply=await api.call<MessageReply>('messenger.reference',{conversation:source.conversation,id:source.id,quote:source.quote,textOnly})
  const latest=await api.call<MessengerState>('messenger.state');accept(latest)
  const saved:Omit<MessageDraft,'updatedAt'>=getDraft(to)??{text:''}
  const changed=JSON.stringify([saved.replyTo,saved.replyQuote,saved.replyConversation,saved.replyTextOnly])!==JSON.stringify([source.id,source.quote,source.conversation,textOnly])
  if(!await draft(to,{...saved,...(changed?{clientMessageId:crypto.randomUUID(),viewId:undefined}:{}),replyTo:source.id,replyQuote:source.quote,replyConversation:source.conversation,replyTextOnly:textOnly}))throw Error('The reply draft could not be saved')
  setReplyIntent({conversation:to,source,reply,textOnly})
  const [kind,id]=to.split(':');await api.call('view.open',{kind:'messages',...(kind==='group'?{chatId:id}:kind==='channel'?{channelId:id}:{employee:id})})
 },[flushDrafts,draft,accept,getDraft])
 useEffect(()=>onPluginFlush(flushDrafts),[flushDrafts])
 useEffect(()=>()=>{clearTimeout(draftTimer.current);void flushDrafts().catch(()=>{})},[flushDrafts])

 // Expose live drafts getter on state for full backwards-compatibility (including direct test hooks).
 const state=useMemo(()=>Object.defineProperty({...metaState},'drafts',{enumerable:true,configurable:true,get:()=>draftStore.getAll()}) as MessengerState,[metaState,draftStore])

 const actions=useMemo(()=>({
  getDraft,draft,scheduleDraft,clearDraft,prepareSend,flushDrafts,refresh,
  conversations,reorder,message,messages,saveFolder,deleteFolder,saveForward,
  navigate,prepareReply,rememberChannelView,
  setLibrary,setJump,setForward,setReplyTarget,setReplyIntent,setSelection,toggleSelection,setAttachmentRequest,
 }),[getDraft,draft,scheduleDraft,clearDraft,prepareSend,flushDrafts,refresh,conversations,reorder,message,messages,saveFolder,deleteFolder,saveForward,navigate,prepareReply,rememberChannelView])

 const meta=useMemo(()=>({state,ready,error}),[state,ready,error])

 const ui=useMemo(()=>({
  attachmentRequest,setAttachmentRequest,channelViews,rememberChannelView,
  replyTarget,setReplyTarget,replyIntent,setReplyIntent,navigationReturn,
  library,setLibrary,jump,setJump,forward,setForward,
  selection,setSelection,toggleSelection,
 }),[attachmentRequest,channelViews,rememberChannelView,replyTarget,replyIntent,navigationReturn,library,jump,forward,selection,toggleSelection])

 const selectionSlice=useMemo(()=>({selection,setSelection,toggleSelection}),[selection,toggleSelection])

 const controller=useMemo(()=>({
  attachmentRequest,setAttachmentRequest,channelViews,rememberChannelView,replyTarget,setReplyTarget,replyIntent,setReplyIntent,prepareReply,navigationReturn,navigate,state,ready,error,conversations,reorder,message,saveFolder,deleteFolder,saveForward,draft,scheduleDraft,getDraft,clearDraft,prepareSend,flushDrafts,refresh,library,setLibrary,jump,setJump,forward,setForward,selection,setSelection,toggleSelection,messages,
 }),[attachmentRequest,channelViews,rememberChannelView,replyTarget,replyIntent,prepareReply,navigationReturn,navigate,state,ready,error,conversations,reorder,message,saveFolder,deleteFolder,saveForward,draft,scheduleDraft,getDraft,clearDraft,prepareSend,flushDrafts,refresh,library,jump,forward,selection,toggleSelection,messages])

 return {controller,actions,meta,ui,selectionSlice,draftStore,fineMetaStore}
}

export function useMessengerState(enabled:boolean){
 return useMessengerInternal(enabled).controller
}

export type MessengerController=ReturnType<typeof useMessengerState>
export type MessengerActions=ReturnType<typeof useMessengerInternal>['actions']
export type MessengerMeta=ReturnType<typeof useMessengerInternal>['meta']
export type MessengerUI=ReturnType<typeof useMessengerInternal>['ui']
export type MessengerSelectionSlice=ReturnType<typeof useMessengerInternal>['selectionSlice']

export const MessengerContext=createContext<MessengerController|null>(null)
const MessengerActionsContext=createContext<MessengerActions|null>(null)
const MessengerMetaContext=createContext<MessengerMeta|null>(null)
const MessengerUIContext=createContext<MessengerUI|null>(null)
const MessengerSelectionContext=createContext<MessengerSelectionSlice|null>(null)
const MessengerDraftStoreContext=createContext<DraftExternalStore|null>(null)
const MessengerFineMetaContext=createContext<FineMetaStore|null>(null)

export function MessengerProvider({enabled=true,children}:{enabled?:boolean;children:ReactNode}){
 const {controller,actions,meta,ui,selectionSlice,draftStore,fineMetaStore}=useMessengerInternal(enabled)
 return createElement(
  MessengerActionsContext.Provider,
  {value:actions},
  createElement(
   MessengerMetaContext.Provider,
   {value:meta},
   createElement(
    MessengerDraftStoreContext.Provider,
    {value:draftStore},
    createElement(
     MessengerFineMetaContext.Provider,
     {value:fineMetaStore},
     createElement(
      MessengerUIContext.Provider,
      {value:ui},
      createElement(
       MessengerSelectionContext.Provider,
       {value:selectionSlice},
       createElement(MessengerContext.Provider,{value:controller},children)
      )
     )
    )
   )
  )
 )
}

export const useMessenger=()=>useContext(MessengerContext)

export function useMessengerActions():MessengerActions|null{
 const actions=useContext(MessengerActionsContext)
 const full=useFallbackMessenger(actions!==null)
 return actions??full
}

export function useMessengerMeta():MessengerMeta|null{
 const meta=useContext(MessengerMetaContext)
 const full=useFallbackMessenger(meta!==null)
 return meta??(full?{state:full.state,ready:full.ready,error:full.error}:null)
}

export function useMessengerUI():MessengerUI|null{
 const ui=useContext(MessengerUIContext)
 const full=useFallbackMessenger(ui!==null)
 return ui??full
}

export function useMessengerSelection():MessengerSelectionSlice|null{
 const slice=useContext(MessengerSelectionContext)
 const full=useFallbackMessenger(slice!==null)
 return slice??(full?{selection:full.selection,setSelection:full.setSelection,toggleSelection:full.toggleSelection}:null)
}

const EMPTY_DRAFTS:Record<string,MessageDraft>={}
const noopUnsubscribe=()=>{}
const noopSubscribe=()=>noopUnsubscribe
const emptyDraftsSnapshot=()=>EMPTY_DRAFTS

function useFallbackMessenger(hasStore:boolean):MessengerController|null{
 // Only subscribe to MessengerContext in standalone unit-test harnesses that omit MessengerProvider.
 return hasStore?null:useContext(MessengerContext)
}

export function useMessengerDrafts():Record<string,MessageDraft>{
 const store=useContext(MessengerDraftStoreContext)
 const full=useFallbackMessenger(Boolean(store))
 const subscribe=useCallback((listener:()=>void)=>store?store.subscribeAll(listener):noopSubscribe(),[store])
 const getSnapshot=useCallback(()=>store?store.getAll():full?.state.drafts??emptyDraftsSnapshot(),[store,full])
 return useSyncExternalStore(subscribe,getSnapshot,emptyDraftsSnapshot)
}

export function useDraftEntry(conversationKey?:string):MessageDraft|undefined{
 const store=useContext(MessengerDraftStoreContext)
 const full=useFallbackMessenger(Boolean(store))
 const subscribe=useCallback((listener:()=>void)=>store&&conversationKey?store.subscribeKey(conversationKey,listener):noopSubscribe(),[store,conversationKey])
 const getSnapshot=useCallback(()=>{
  if(!conversationKey)return undefined
  return store?store.getDraft(conversationKey):full?.state.drafts?.[conversationKey]
 },[store,full,conversationKey])
 return useSyncExternalStore(subscribe,getSnapshot,()=>undefined)
}

export function useDraftText(conversationKey?:string,active=true):string{
 const store=useContext(MessengerDraftStoreContext)
 const full=useFallbackMessenger(Boolean(store))
 const frozenRef=useRef('')
 const subscribe=useCallback((listener:()=>void)=>active&&store&&conversationKey?store.subscribeKey(conversationKey,listener):noopSubscribe(),[active,store,conversationKey])
 const getSnapshot=useCallback(()=>{
  if(!conversationKey)return ''
  if(!active)return frozenRef.current
  const live=store?store.getDraftText(conversationKey):full?.state.drafts?.[conversationKey]?.text??''
  frozenRef.current=live
  return live
 },[active,store,full,conversationKey])
 return useSyncExternalStore(subscribe,getSnapshot,()=>'')
}

export function useIsMessageHidden(conversation?:string,id?:string):boolean{
 const fine=useContext(MessengerFineMetaContext)
 const full=useFallbackMessenger(Boolean(fine))
 const subscribe=useCallback((listener:()=>void)=>fine&&conversation&&id?fine.subscribeMessages(listener):noopSubscribe(),[fine,conversation,id])
 const getSnapshot=useCallback(()=>{
  if(!conversation||!id)return false
  const map=fine?fine.getMessages():full?.state.messages
  return Boolean(map?.[messageKey(conversation,id)]?.hidden)
 },[fine,full,conversation,id])
 return useSyncExternalStore(subscribe,getSnapshot,()=>false)
}

export function useMessengerProfile():MessengerProfile|undefined{
 const fine=useContext(MessengerFineMetaContext)
 const full=useFallbackMessenger(Boolean(fine))
 const subscribe=useCallback((listener:()=>void)=>fine?fine.subscribeProfile(listener):noopSubscribe(),[fine])
 const getSnapshot=useCallback(()=>fine?fine.getProfile():full?.state.profile,[fine,full])
 return useSyncExternalStore(subscribe,getSnapshot,()=>undefined)
}
