import {createContext,useCallback,useEffect,useRef,useState,type CSSProperties} from 'react'
import type {BotCatalog,NativeBotSummary} from '../../../shared/bot-management'
import type {BotBinding,BotProvider} from '../../../shared/bot-workers'
import type {ChatGroupView} from '../../../shared/chat-groups'
import {api} from '../api'
import {resolveScopedRoot,useHostRuntime} from '../runtime/hostContext'
import {createRefreshQueue,retainEqual} from '../snapshot'
import {translate as t} from '../i18n'
import {buildOfficialGroupCellMask,computeOfficialGroupCluster} from '../assets/bots/grok-avatar-utils'
import {BotAvatar,botProviderLabel} from './BotAvatar'
import type {MessageAvatarState} from './MessageListAvatar'
import {Icon} from './Icon'
import '../styles/bot-directory.css'

export type NativeBotManageOptions={initialTab?:'profile'|'members'|'actions';initialMemberIds?:string[]}
export const NativeBotDirectoryContext=createContext<NativeBotSummary[]>([])
export const ConnectedBotsContext=createContext<ChatGroupView[]>([])
export const NativeBotManageContext=createContext<((item?:Pick<NativeBotSummary,'provider'|'nativeId'>,initialCreateKind?:'private'|'group',options?:NativeBotManageOptions)=>void)|null>(null)
export const nativeBotKey=(item:Pick<NativeBotSummary,'provider'|'nativeId'>)=>item.provider+':'+item.nativeId
const binding=(item:NativeBotSummary):BotBinding=>({provider:item.provider,remoteId:item.nativeId,nativeId:item.nativeId,kind:item.kind,role:'worker',grokShape:item.grokShape,grokColor:item.grokColor,avatarUrl:item.avatarUrl,liveState:item.isRunning?'thinking':'idle',activeGroupMemberId:item.activeGroupMemberId})

export type GroupAvatarMember={
 id:string
 provider:BotProvider
 grokShape?:string
 grokColor?:string
 avatarUrl?:string
 liveState?:'idle'|'thinking'|'searching'|'working'|'streaming'
}

/**
 * 1:1 official Grok Bot overlapping cutout cluster avatar for Groups (1/2/3/4+ members),
 * with live animated Grok characters and active-speaker animation state.
 */
export function OfficialGrokGroupCluster({
 members,
 state='idle',
 groupLiveState,
 activeMemberId,
 interactive=false,
}:{
 members:GroupAvatarMember[]
 state?:MessageAvatarState
 groupLiveState?:'idle'|'thinking'|'searching'|'working'|'streaming'
 activeMemberId?:string
 interactive?:boolean
}){
 const visible=members.slice(0,4)
 if(!visible.length){
  return <span className="native-bot-group-avatar" data-member-count="0"><Icon name="organization"/></span>
 }
 const cells=computeOfficialGroupCluster(visible.length)
 return (
  <span
   className="native-bot-group-avatar is-official-cluster"
   data-member-count={visible.length}
   data-active-member={activeMemberId||undefined}
   data-cluster-state={state}
  >
   {visible.map((member,index)=>{
    const cell=cells[index]??cells[0]
    const mask=buildOfficialGroupCellMask(index,cells)
    const isActive=Boolean(activeMemberId&&member.id===activeMemberId)
    const memberState:MessageAvatarState=isActive?(state==='responding'?'responding':'working'):(!activeMemberId&&state!=='idle'&&index===0?state:'idle')
    const cellStyle:CSSProperties={
     left:`${cell.x}%`,
     top:`${cell.y}%`,
     width:`${cell.size}%`,
     height:`${cell.size}%`,
     zIndex:index+1,
     ...(mask?{maskImage:mask,WebkitMaskImage:mask,maskSize:'100% 100%',WebkitMaskSize:'100% 100%'}:{}),
    }
    const effectiveMemberLiveState=isActive&&groupLiveState&&groupLiveState!=='idle'?groupLiveState:member.liveState
    const memberBinding:BotBinding={
     provider:member.provider,
     remoteId:member.id,
     nativeId:member.id,
     kind:'private',
     role:'worker',
     grokShape:member.grokShape,
     grokColor:member.grokColor,
     avatarUrl:member.avatarUrl,
     liveState:effectiveMemberLiveState,
    }
    return (
     <span
      key={member.id}
      className={`native-bot-group-cell${isActive?' is-speaking':''}`}
      data-native-member={member.id}
      style={cellStyle}
     >
      <BotAvatar provider={member.provider} bot={memberBinding} state={memberState} interactive={interactive}/>
     </span>
    )
   })}
  </span>
 )
}

export function NativeBotAvatar({
 item,
 items,
 state='idle',
 activeMemberId,
 interactive=false,
}:{
 item:NativeBotSummary
 items:NativeBotSummary[]
 state?:MessageAvatarState
 activeMemberId?:string
 interactive?:boolean
}){
 if(item.kind!=='group'){
  const effectiveState:MessageAvatarState=state!=='idle'?state:item.isRunning?'working':'idle'
  return <BotAvatar provider={item.provider} bot={binding(item)} state={effectiveState} interactive={interactive}/>
 }
 const members:GroupAvatarMember[]=item.members.slice(0,4).map(id=>{
  const found=items.find(value=>value.provider===item.provider&&(value.nativeId===id||value.messagingId===id))
  return {
   id,
   provider:item.provider,
   grokShape:found?.grokShape,
   grokColor:found?.grokColor,
   avatarUrl:found?.avatarUrl,
   liveState:found?.isRunning?'thinking':'idle',
  }
 })
 return (
  <OfficialGrokGroupCluster
   members={members}
   state={state!=='idle'?state:item.isRunning?'working':'idle'}
   activeMemberId={activeMemberId||item.activeGroupMemberId}
   interactive={interactive}
  />
 )
}

type DirectorySubscriber={
 isActive:()=>boolean
 getRoot:()=>Element|null|undefined
 notify:()=>void
}

let cachedBotCatalog:BotCatalog|null=null
let cachedBotError=''
let cachedBotLoading=true
let cachedBotCheckedAt=0
let moduleListenerBound=false
const directorySubscribers=new Set<DirectorySubscriber>()
const directoryVisible=(el?:Element|null)=>{
 if(typeof document==='undefined')return true
 if(document.hidden)return false
 const root=resolveScopedRoot(el)
 return root.dataset.windowHidden!=='true'&&root.dataset.hostVisible!=='false'
}
const directoryFocused=(el?:Element|null)=>directoryVisible(el)&&document.hasFocus()
const canRefreshDirectory=()=>[...directorySubscribers].some(subscriber=>subscriber.isActive()&&directoryVisible(subscriber.getRoot()))

function isValidBotCatalog(value:unknown):value is BotCatalog{
 if(!value||typeof value!=='object')return false
 const candidate=value as BotCatalog
 return Array.isArray(candidate.providers)&&Array.isArray(candidate.items)&&Boolean(candidate.totals)
}

function notifyActiveBotSubscribers(){
 for(const sub of directorySubscribers){
  if(sub.isActive())sub.notify()
 }
}

const runSharedBotRefresh=createRefreshQueue(async()=>{
 cachedBotLoading=cachedBotCatalog===null
 notifyActiveBotSubscribers()
 try{
  const value=await api.call<BotCatalog>('bot.catalog')
  if(isValidBotCatalog(value)){
   cachedBotCatalog=cachedBotCatalog?retainEqual(cachedBotCatalog,value):value
   cachedBotError=''
   cachedBotCheckedAt=Date.now()
  }
 }catch(cause){
  cachedBotError=(cause as Error).message
 }finally{
  cachedBotLoading=false
  notifyActiveBotSubscribers()
 }
})

function ensureBotDirectoryListener(){
 if(moduleListenerBound||typeof window==='undefined')return
 moduleListenerBound=true
 api.onEvent(event=>{
  if(event.channel==='bot:changed'){
   if(isValidBotCatalog(event.payload)){
    cachedBotCatalog=cachedBotCatalog?retainEqual(cachedBotCatalog,event.payload):event.payload
    cachedBotError=''
    cachedBotLoading=false
    cachedBotCheckedAt=Date.now()
    notifyActiveBotSubscribers()
   }else if(canRefreshDirectory()){
    void runSharedBotRefresh()
   }
  }else if(event.channel==='client:connected'&&canRefreshDirectory()){
   void runSharedBotRefresh()
  }
 })
}

/** Metadata only. No histories, connections, model turns or remote mutations on listing. */
export function useNativeBotDirectory(surfaceActive=true,scopeEl?:Element|null){
 ensureBotDirectoryListener()
 const host=useHostRuntime()
 const effectiveActive=surfaceActive&&host.visible
 const [,setVersion]=useState(0)
 const surfaceRef=useRef(effectiveActive)
 surfaceRef.current=effectiveActive
 const rootRef=useRef<Element|null|undefined>(scopeEl??host.rootElement)
 rootRef.current=scopeEl??host.rootElement
 const frozenRef=useRef<{catalog:BotCatalog|null;loading:boolean;error:string}>({
  catalog:cachedBotCatalog,
  loading:cachedBotLoading,
  error:cachedBotError,
 })

 useEffect(()=>{
  const subscriber:DirectorySubscriber={
   isActive:()=>surfaceRef.current,
   getRoot:()=>rootRef.current,
   notify:()=>setVersion(v=>v+1),
  }
  directorySubscribers.add(subscriber)
  if(surfaceRef.current&&!cachedBotCheckedAt&&directoryVisible(rootRef.current)){
   void runSharedBotRefresh()
  }
  const focus=()=>{
   if(!surfaceRef.current)return
   if(directoryFocused(rootRef.current)&&Date.now()-cachedBotCheckedAt>30_000){
    void runSharedBotRefresh()
   }
  }
  window.addEventListener('focus',focus)
  return()=>{
   directorySubscribers.delete(subscriber)
   window.removeEventListener('focus',focus)
  }
 },[])

 const wasActiveRef=useRef(effectiveActive)
 useEffect(()=>{
  const becameActive=!wasActiveRef.current&&effectiveActive
  wasActiveRef.current=effectiveActive
  if(effectiveActive&&(becameActive||!cachedBotCheckedAt)&&directoryVisible(rootRef.current)){
   void runSharedBotRefresh()
  }
 },[effectiveActive])

 const resolved=effectiveActive
  ?{catalog:cachedBotCatalog,loading:cachedBotLoading,error:cachedBotError}
  :frozenRef.current
 if(effectiveActive){
  frozenRef.current=resolved
 }

 const refresh=useCallback(()=>runSharedBotRefresh(),[])
 return {catalog:resolved.catalog,loading:resolved.loading,error:resolved.error,refresh}
}

export function NativeBotRows({items,directory,opening,disabled,onOpen,onManage}:{items:NativeBotSummary[];directory:NativeBotSummary[];opening:string|null;disabled?:boolean;onOpen:(item:NativeBotSummary)=>void;onManage:(item:NativeBotSummary)=>void}){
 return <>{items.map(item=><div key={nativeBotKey(item)} role="listitem" className="message-contact-wrap message-native-contact" data-native-key={nativeBotKey(item)}>
  <button className="message-contact" data-native-id={item.nativeId} data-native-provider={item.provider} disabled={disabled||opening===nativeBotKey(item)} aria-label={t('Open native conversation {0}',[item.name])} onClick={()=>onOpen(item)}>
   <span className="message-native-avatar"><NativeBotAvatar item={item} items={directory}/></span>
   <span className="message-contact-content"><span className="message-contact-line"><strong>{item.name}</strong><span className="message-role-pill">{botProviderLabel(item.provider)}</span></span><span className="message-contact-line message-contact-preview"><span className="message-snippet">{t(opening===nativeBotKey(item)?'Opening…':item.removed?'Disconnected from Aexus':item.kind==='group'?'Native group':'Native bot')}{item.kind==='group'&&<> · {t(item.members.length===1?'{0} native bot member':'{0} native bot members',[item.members.length])}</>}</span></span></span>
  </button>
  <button className="message-row-menu" disabled={opening===nativeBotKey(item)} aria-label={t('Manage native {0}',[item.name])} title={t('Native bot settings')} onClick={()=>onManage(item)}><Icon name="settings-gear"/></button>
 </div>)}</>
}
