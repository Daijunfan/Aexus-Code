import '../styles/message-send.css'
import '../styles/messages.css'
import {GroupAvatar} from './GroupAvatar'
export {GroupAvatar} from './GroupAvatar'
import {BotGroupAvatar} from './bots/BotGroupAvatar'
import {ConnectedBotsContext,NativeBotDirectoryContext,NativeBotManageContext,NativeBotRows,nativeBotKey,useNativeBotDirectory,type NativeBotManageOptions} from './BotDirectory'
import {botProviderLabel} from './BotAvatar'
import type {NativeBotSummary} from '../../../shared/bot-management'
import {QuestionPendingCountBadge,CollaborationHealth,useCollaborationStatus} from './ChatQuestions'
import {formatMessageClock,formatMessageDateTime,formatShortMonthDay} from '../message-time'
import {UserMessageAvatar} from './MessageIdentity'
import {conversationCategories,inCategory,isChannelCategory,uniqueConversations} from '../../../shared/message-categories'
import {useCatalog} from './useCatalog'
import {useCloudHosts} from './useCloudHosts'
import {ConversationStorageBadge,EmployeeHostBadge} from './StorageHostBadge'
import {formatHostLabel,resolveEmployeeHost,resolveStorageHost} from '../../../shared/employee-host'
import type {CloudHost} from '../../../shared/remote'
import {affectsInbox} from '../../../shared/store-changes'
import {useSortableList} from '../chat/useSortableList'
import {handleTelegramRippleClick,handleTelegramRipplePointerDown} from '../chat/telegramRipple'
import {playMessageMotion} from '../chat/surfaceMotion'
import {mergeOrder,orderedKeys,pinnedFirst} from '../../../shared/messenger-order'
import {MessageWallpaper,wallpaperColors,wallpaperIsDark} from '../chat/MessageWallpaper'
import {translate as uiText,useI18n} from '../i18n'
import {useDraftText,useMessengerActions,useMessengerDirectory,useMessengerMeta,useMessengerUI,type MessengerActions,type MessengerMeta,type MessengerUI} from './useMessenger'
import {MessageMenu,messageContextAnchor} from './MessageMenu'
import {hasVisibleModalDialog} from '../chat/useMessageSurfaceVisible'
import {resolveScopedPortalContainer,resolveScopedRoot,useHostRuntime} from '../runtime/hostContext'
import {conversationKey,plainMessagePreview,type ConversationFolder,type ConversationPreferences} from '../../../shared/messenger'
import {EmployeePortrait} from './EmployeePortrait'
import {MessageListAvatar,type MessageAvatarState} from './MessageListAvatar'
import {lazy,memo,Suspense,useCallback,useEffect,useMemo,useRef,useState,type MouseEvent as ReactMouseEvent,type ReactNode} from 'react'
import {defaultRangeExtractor,useVirtualizer} from '@tanstack/react-virtual'
import type {Store,StoredSession,Session} from '../../../shared/types'
import type {InboxEntry} from '../../../shared/messages'
import {employeeReady} from '../../../shared/types'
import {engineDefinition} from '../../../shared/engines'
import {rolePolicy} from '../../../shared/roles'
import {api} from '../api'
import {Icon} from './Icon'
import {ConversationFolders} from './ConversationFolders'
import {isBotChannel,type ChatGroupKind,type ChatGroupView} from '../../../shared/chat-groups'
import {registerHubContextActions,recordHubHistoryLocation} from '../navigation/hubActivityStore'
import {clientModSymbol,isClientMac,isImeComposing,isPrimaryModEvent} from '../utils/clientPlatform'
import {appStore} from '../state/appStore'
import {sessionStore} from '../state/sessionStore'
import {useSyncExternalStore} from 'react'

const ConversationFolderEditor=lazy(()=>import('./CategoryEditor').then(m=>({default:m.ConversationFolderEditor})))
const ConversationCategoryMembership=lazy(()=>import('./CategoryEditor').then(m=>({default:m.ConversationCategoryMembership})))
const MessageProfileEditor=lazy(()=>import('./MessageProfileEditor').then(m=>({default:m.MessageProfileEditor})))

const EmployeeProfile=lazy(()=>import('./EmployeeProfile').then(m=>({default:m.EmployeeProfile})))
const GroupEditor=lazy(()=>import('./GroupEditor').then(m=>({default:m.GroupEditor})))
const EmployeeDeleteDialog=lazy(()=>import('./EmployeeDeleteDialog').then(m=>({default:m.EmployeeDeleteDialog})))
const MessageEmployeesDialog=lazy(()=>import('./MessageEmployeesDialog').then(m=>({default:m.MessageEmployeesDialog})))
const ClearPrivateHistoryDialog=lazy(()=>import('./PrivateConversationFiles').then(m=>({default:m.ClearPrivateHistoryDialog})))
const StorageMigrationModal=lazy(()=>import('./StorageMigrationModal').then(m=>({default:m.StorageMigrationModal})))
const NativeBotManager=lazy(()=>import('./BotNativeManager').then(m=>({default:m.NativeBotManager})))
const BotConnectionDialog=lazy(()=>import('./BotWorkerParts').then(m=>({default:m.BotConnectionDialog})))
const BotAccessDialog=lazy(()=>import('./BotWorkerParts').then(m=>({default:m.BotAccessDialog})))
const BotBrowserLinkDialog=lazy(()=>import('./BotWorkerParts').then(m=>({default:m.BotBrowserLinkDialog})))

const BOTS_SIDEBAR_COLLAPSED_KEY='aexus.bots.sidebarCollapsed'

export const MessageAvatar=memo(function MessageAvatar({employee,large=false}:{employee:StoredSession;large?:boolean}){
  return <EmployeePortrait employeeId={employee.id} engine={employee.engine} avatar={employee.avatar??(employee.engine==='codex'?'robot':'cat')} color={employee.color} large={large}/>
})
export function messageStatus(card:StoredSession,session?:Session){
  if(!employeeReady(card))return card.initialization?.status==='failed'?'Initialization failed':'Getting ready…'
  if(session?.approvals?.length)return 'Needs your approval'
  if(session?.acknowledging)return 'Confirming message…'
  if(session?.busy)return session.activityPreview?.kind==='speech'?'Responding…':'Working…'
  if(card.workspaceError||session?.error)return 'Needs attention'
  return 'Ready'
}
const dateLabel=(value:number|null)=>{if(!value)return '';const date=new Date(value);return date.toDateString()===new Date().toDateString()?formatMessageClock(value):formatShortMonthDay(date)}
const compactUnreadLabel=(count:number)=>count>=1000?`${(count/1000).toFixed(count>=10000?0:1).replace(/\.0$/,'')}K`:String(count)
type CatalogEntry=
  |{kind:'group';chatKind?:ChatGroupKind;botKind?:'private'|'group';id:string;key:string;at:number;group:ChatGroupView}
  |{kind:'employee';id:string;key:string;at:number;card:StoredSession}

type ContactRowProps={
  active:boolean
  entry:CatalogEntry
  propStore?:Store
  avatarCatalog?:Store['avatarCatalog']
  session?:Session
  preview?:InboxEntry
  prefs:ConversationPreferences
  current:boolean
  draft?:string
  pendingCount:number
  activeGroupMembers?:StoredSession[]
  botLiveState?:MessageAvatarState
  authorNames:Map<string,string>
  hostById:ReadonlyMap<string,CloudHost>
  loading:boolean
  selecting:boolean
  checked:boolean
  archiveScope:boolean
  language:string
  onRowClick:(entry:CatalogEntry,prefs:ConversationPreferences)=>void
  onContext:(event:ReactMouseEvent<HTMLDivElement>,key:string)=>void
  onRestore:(key:string)=>void
  onMenu:(button:HTMLButtonElement,key:string)=>void
  rowRef?:(node:Element|null)=>void
  dataIndex?:number
}

const MessageContactRow=memo(function MessageContactRow({
  active,entry,propStore,session,preview,prefs,current,draft:propDraft,pendingCount,activeGroupMembers,botLiveState,authorNames,hostById,loading,selecting,checked,archiveScope,language,onRowClick,onContext,onRestore,onMenu,rowRef,dataIndex,
}:ContactRowProps){
  const liveDraft=useDraftText(entry.key,active)
  const rawDraft=(propDraft?.trim()?propDraft:undefined)??liveDraft
  const draft=rawDraft?.trim()?rawDraft:undefined
  const group=entry.kind==='group'?entry.group:undefined
  const cloudBot=group?.bot
  const channel=isBotChannel(group)
  const card=entry.kind==='employee'?entry.card:undefined
  const timestamp=group?.lastMessage?.createdAt??preview?.updatedAt??null
  const title=group?.name??card!.title
  const unread=!!prefs.unread||(group?group.unread:!!preview?.unread)
  const botDerivedState:MessageAvatarState=cloudBot
    ?(botLiveState&&botLiveState!=='idle'
      ?botLiveState
      :cloudBot.connection==='error'
        ?'attention'
        :cloudBot.liveState==='streaming'
          ?'responding'
          :cloudBot.liveState==='thinking'||cloudBot.liveState==='searching'||cloudBot.liveState==='working'
            ?'working'
            :'idle')
    :'idle'
  const state:MessageAvatarState=cloudBot
    ?botDerivedState
    :card&&(!employeeReady(card)||session?.approvals?.length||session?.error||card.workspaceError)?'attention':session?.busy?(session.activityPreview?.kind==='speech'?'responding':'working'):'idle'
  const status=cloudBot
    ?(state==='responding'?uiText('Responding…'):state==='working'?(cloudBot.liveActivity||uiText('Working…')):state==='attention'?uiText('Needs attention'):'')
    :card?uiText(messageStatus(card,session)):''
  const thinkingList=activeGroupMembers??[]
  const snippet=draft?<><em>{uiText('Draft:')} </em>{plainMessagePreview(draft)}</>:cloudBot&&(state==='working'||state==='responding')?<><span className="message-typing" aria-hidden="true"><i/><i/><i/></span>{status}</>:card&&(state!=='idle')?<>{session?.busy&&state!=='attention'&&<span className="message-typing" aria-hidden="true"><i/><i/><i/></span>}{status}</>:thinkingList.length>0?<><span className="message-typing" aria-hidden="true"><i/><i/><i/></span>{thinkingList.length===1?uiText('{0} is thinking',[thinkingList[0].title]):uiText('{0} thinking',[thinkingList.length])}</>:cloudBot?(cloudBot.connection==='error'?(cloudBot.error||uiText('Needs attention')):group!.lastMessage?<><b className="message-snippet-author">{group!.lastMessage.author?.kind==='operator'?uiText('You'):group!.lastMessage.authorName}: </b>{group!.lastMessage.removed?uiText('Message withdrawn'):plainMessagePreview(group!.lastMessage.text)}</>:(cloudBot.kind==='group'?`${botProviderLabel(cloudBot.provider)} · ${uiText('Group')}`:`${botProviderLabel(cloudBot.provider)} · ${uiText('Cloud Bot')}`)):group?(group.lastMessage?<><b className="message-snippet-author">{group.lastMessage.author?.kind==='operator'?uiText('You'):group.lastMessage.authorName}: </b>{group.lastMessage.removed?uiText('Message withdrawn'):plainMessagePreview(group.lastMessage.text)}</>:`${group.members.length} ${uiText(channel?(group.members.length===1?'publisher':'publishers'):(group.members.length===1?'member':'members'))}`):preview?.error??(preview?.text?<>{preview.role==='user'&&<b className="message-snippet-author">{preview.author?.kind==='operator'?uiText('You'):preview.author?.kind==='agent'?(authorNames.get(preview.author.employeeId)??uiText('Former teammate')):uiText('Message')}: </b>}{plainMessagePreview(preview.text)}</>:loading?uiText('Loading history…'):`${uiText(rolePolicy(card!.managementRole).label)} · ${engineDefinition(card!.engine).label}`)
  const hostInfo=cloudBot?{isCloud:false,hostName:undefined}:group?resolveStorageHost(group.storage,hostById):resolveEmployeeHost(card!,hostById)
  const isRemoteStorage=hostInfo.isCloud
  const remoteHostName=hostInfo.hostName
  const remoteBadgeTitle=isRemoteStorage?(remoteHostName?uiText('Cloud host · {0}',[remoteHostName]):uiText('Cloud host')):(card?uiText('This device'):undefined)
  const roleTag=cloudBot?(cloudBot.kind==='group'?(language==='zh-CN'?`${botProviderLabel(cloudBot.provider)} 群组`:`${botProviderLabel(cloudBot.provider)} Group`):botProviderLabel(cloudBot.provider)):channel?uiText('Channel'):card&&card.managementRole!=='employee'?uiText(rolePolicy(card.managementRole).label):undefined
  const rowHint=cloudBot?`${botProviderLabel(cloudBot.provider)} · ${cloudBot.kind==='group'?uiText('Group'):uiText('Cloud Bot')}`:group?`${uiText(channel?'Channel ·':'Group ·')} ${group.members.length} ${uiText(channel?(group.members.length===1?'publisher':'publishers'):(group.members.length===1?'member':'members'))}${remoteBadgeTitle?' · '+remoteBadgeTitle:''}`:`${uiText(rolePolicy(card!.managementRole).label)} · ${engineDefinition(card!.engine).label}${remoteBadgeTitle?' · '+remoteBadgeTitle:''}`
  const canMenu=!selecting
  return <div ref={rowRef} data-index={dataIndex} role="listitem" className="message-contact-wrap" data-sort-key={entry.key} data-conversation-key={entry.key} data-cloud-bot={cloudBot?'true':undefined} data-bot-provider={cloudBot?.provider} data-selected={current?'true':undefined} data-has-menu={canMenu?'true':undefined} onContextMenu={event=>onContext(event,entry.key)}>
    <button data-sort-start aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" aria-description={uiText('Drag to reorder. On touch screens, hold before dragging.')} title={rowHint} className={`message-contact ${group?'message-group-contact ':''}${cloudBot?'message-cloud-bot-contact ':''}${channel?'message-channel-contact ':''}${current?'selected':''}`} data-chat={group?.id} data-chat-kind={cloudBot?'cloud-bot':group?(channel?'channel':'group'):undefined} data-employee={card?.id} data-unread={unread||undefined} data-draft={draft?'true':undefined} aria-label={uiText(cloudBot?'Open Cloud Bot {0}':channel?'Open channel {0}':group?'Open group {0}':'Message {0}',[title])} aria-current={current?'true':undefined} onClick={()=>onRowClick(entry,prefs)}>
      {selecting&&<span className={`message-selection-box ${checked?'checked':''}`}><Icon name={checked?'check':'circle-outline'}/></span>}
      {cloudBot?<BotGroupAvatar group={group!} state={state}/>:group?<GroupAvatar group={group} store={propStore}/>:<span className="message-contact-avatar"><MessageListAvatar employeeId={card!.id} engine={card!.engine} avatar={card!.avatar??(card!.engine==='codex'?'robot':'cat')} color={card!.color} state={state}/><i data-state={state==='idle'?'ready':state} title={status}/></span>}
      <span className="message-contact-content"><span className="message-contact-line"><strong>{title}</strong>{roleTag&&<span className={`message-role-pill${channel?' is-channel':''}${cloudBot?' is-cloud-bot':''}`}>{roleTag}</span>}{prefs.pinned&&<Icon name="pinned"/>}<time dateTime={timestamp?new Date(timestamp).toISOString():undefined} title={timestamp?formatMessageDateTime(timestamp,true):undefined}>{dateLabel(timestamp)}</time></span><span className="message-contact-line message-contact-preview"><span className={`message-snippet ${state==='working'||state==='responding'||thinkingList.length>0?'working':''} ${draft?'draft':''}`}>{snippet}</span>{card?<EmployeeHostBadge employee={card} hosts={hostById} size="xs" className="message-contact-host-badge"/>:!cloudBot&&isRemoteStorage?<ConversationStorageBadge storage={group!.storage} hosts={hostById} size="xs" className="message-contact-host-badge"/>:null}<QuestionPendingCountBadge count={pendingCount}/>{unread&&<i className="message-unread-dot message-unread-badge" aria-label={uiText(channel?'Unread channel posts':group?'Unread group messages':'Unread reply')}>{uiText('Unread')}</i>}</span></span>
    </button>
    {archiveScope&&!selecting&&<button className="message-restore-conversation" aria-label={uiText("Restore {0}",[title])} title={uiText("Move to inbox")} onClick={()=>onRestore(entry.key)}><Icon name="discard"/><span>{uiText('Restore')}</span></button>}
    {!selecting&&<button className="message-row-menu" aria-label={uiText('Actions for {0}',[title])} onClick={event=>onMenu(event.currentTarget,entry.key)}><Icon name="ellipsis"/></button>}
  </div>
},(prev,next)=>{
  if(!prev.active&&!next.active)return true
  if(prev.active!==next.active||prev.current!==next.current||prev.prefs!==next.prefs||prev.draft!==next.draft||prev.pendingCount!==next.pendingCount||prev.selecting!==next.selecting||prev.checked!==next.checked||prev.archiveScope!==next.archiveScope||prev.loading!==next.loading||prev.language!==next.language||prev.dataIndex!==next.dataIndex||prev.rowRef!==next.rowRef||prev.authorNames!==next.authorNames||prev.hostById!==next.hostById||prev.botLiveState!==next.botLiveState)return false
  if(prev.entry.kind!==next.entry.kind||prev.entry.key!==next.entry.key||prev.entry.at!==next.entry.at)return false
  if(prev.entry.kind==='employee'&&next.entry.kind==='employee')return prev.entry.card===next.entry.card&&prev.session===next.session&&prev.preview===next.preview
  if(prev.entry.kind==='group'&&next.entry.kind==='group'){
    const prevMembers=prev.activeGroupMembers,nextMembers=next.activeGroupMembers
    const sameMembers=prevMembers===nextMembers||(!!prevMembers&&!!nextMembers&&prevMembers.length===nextMembers.length&&prevMembers.every((m,i)=>m===nextMembers[i]))
    return prev.entry.group===next.entry.group&&sameMembers&&prev.avatarCatalog===next.avatarCatalog
  }
  return false
})

const EMPTY_PREFS:ConversationPreferences={}
const SIDEBAR_VIRTUALIZE_THRESHOLD=24
const noopSub=()=>()=>{}
type StoreSlice=Pick<Store,'sessions'|'preferences'|'avatarCatalog'>
type Props={active?:boolean;store?:Store;sessions?:Session[];selectedId?:string;groupId?:string;groups:ChatGroupView[];onGroup:(id:string)=>void|Promise<unknown>;drafts:Record<string,string>;onOpen:(card:StoredSession)=>void|Promise<unknown>;onNew:()=>void;groupError?:string;onRefresh?:()=>void;children?:ReactNode}
type InnerProps=Omit<Props,'store'|'sessions'>&{propStore?:Store;store:StoreSlice;sessions:Session[];language:string;actions:MessengerActions;meta:MessengerMeta;ui:MessengerUI;pendingQuestions:Record<string,number>}

const MessageViewInner=memo(function MessageViewInner({active=true,language,actions,meta,ui,pendingQuestions,propStore,store,sessions,selectedId,groupId,groups,onGroup,drafts,onOpen,onNew,groupError,onRefresh,children}:InnerProps){
  const isZh=language==='zh-CN',host=useHostRuntime(),[,setThemeTick]=useState(0)
  const stageRef=useRef<HTMLDivElement>(null)
  useEffect(()=>{if(store.preferences?.shellTheme!=='system'||typeof MutationObserver==='undefined'||typeof document==='undefined')return;const target=host.rootElement??resolveScopedRoot(stageRef.current);const mo=new MutationObserver(()=>setThemeTick(v=>v+1));mo.observe(target,{attributes:true,attributeFilter:['data-shell-theme','data-theme']});return()=>mo.disconnect()},[host.rootElement,store.preferences?.shellTheme])
  const [sidebarCollapsed,setSidebarCollapsed]=useState<boolean>(()=>{try{return typeof localStorage!=='undefined'&&localStorage.getItem(BOTS_SIDEBAR_COLLAPSED_KEY)==='1'}catch{return false}})
  const [unreadOnly,setUnreadOnly]=useState(false)
  const toggleSidebar=useCallback((force?:boolean)=>{
   setSidebarCollapsed(prev=>{
    const next=typeof force==='boolean'?force:!prev
    if(next===prev)return prev
    try{localStorage.setItem(BOTS_SIDEBAR_COLLAPSED_KEY,next?'1':'0')}catch{}
    const stage=stageRef.current
    if(stage){
     playMessageMotion(stage,[{opacity:.94,transform:next?'translate3d(-6px,0,0)':'translate3d(6px,0,0)'},{opacity:1,transform:'translate3d(0,0,0)'}],140)
    }
    return next
   })
  },[])

  const prevActiveRef=useRef(active)
  useEffect(()=>{
   const wasActive=prevActiveRef.current
   prevActiveRef.current=active
   if(!active){
    void actions.flushDrafts().catch(()=>{})
    if(wasActive){
     if(ui.library)actions.setLibrary(null)
     if(ui.forward)actions.setForward(null)
     if(ui.replyTarget)actions.setReplyTarget(null)
     setListMenu(null);setCreateMenu(null);setContext(null);setProfileOpen(false);setFolderEditor(null);setOrganizeKey(null);setNewGroupKind(null);setEmployeesOpen(false);setDeleteEmployee(null);setClearPrivateCard(null);setEditingGroup(null);setMigratingTarget(null);setBotManager(null);setBotDialog(null);setBotAccess(null);setBotBrowserLink(null)
    }
   }
  },[active,actions,ui.library,ui.forward,ui.replyTarget])
  const {directory,updateDirectory:patchDirectory}=useMessengerDirectory()
  const {scope,categoryId,query}=directory
  const committedKey=groupId?conversationKey('group',groupId):selectedId?conversationKey('employee',selectedId):undefined
  const activeKey=committedKey
  const [folderEditor,setFolderEditor]=useState<ConversationFolder|'new'|{initialKey:string}|null>(null),[organizeKey,setOrganizeKey]=useState<string|null>(null),[listMenu,setListMenu]=useState<{x:number;y:number}|null>(null),[createMenu,setCreateMenu]=useState<{x:number;y:number}|null>(null),[selecting,setSelecting]=useState(false),[selected,setSelected]=useState<string[]>([]),[context,setContext]=useState<ReturnType<typeof messageContextAnchor>&{key:string;owner:HTMLElement|null}|null>(null)
  const preferences=(key:string)=>meta.state.conversations[key]??EMPTY_PREFS
  const toggle=useCallback((key:string)=>setSelected(previous=>previous.includes(key)?previous.filter(id=>id!==key):[...previous,key]),[])
  const update=useCallback((keys:string[],patch:ConversationPreferences)=>{void actions.conversations(keys,patch).then(ok=>{if(ok){setContext(null);setSelected([]);setSelecting(false);if(patch.pinned===true)requestAnimationFrame(()=>contacts.current?.scrollTo({top:0,behavior:'instant'}))}})},[actions.conversations])
  const [newGroupKind,setNewGroupKind]=useState<ChatGroupKind|null>(null),[profileOpen,setProfileOpen]=useState(false)
  const [employeesOpen,setEmployeesOpen]=useState(false),[deleteEmployee,setDeleteEmployee]=useState<StoredSession|null>(null),[clearPrivateCard,setClearPrivateCard]=useState<StoredSession|null>(null),[editingGroup,setEditingGroup]=useState<ChatGroupView|null>(null),[migratingTarget,setMigratingTarget]=useState<{kind:'employee';card:StoredSession}|{kind:'group';group:ChatGroupView}|null>(null)
  const [botManager,setBotManager]=useState<{target?:Pick<NativeBotSummary,'provider'|'nativeId'>;createKind?:'private'|'group';options?:NativeBotManageOptions}|null>(null)
  const [botDialog,setBotDialog]=useState<{bot:ChatGroupView;mode:'edit'|'remove'}|null>(null)
  const [botAccess,setBotAccess]=useState<{id:string;name:string}|null>(null)
  const [botBrowserLink,setBotBrowserLink]=useState<{group?:ChatGroupView}|null>(null)
  const [openingNativeKey,setOpeningNativeKey]=useState<string|null>(null)
  const [botLiveStates,setBotLiveStates]=useState<Record<string,MessageAvatarState>>({})
  const nativeBots=useNativeBotDirectory(active)
  const nativeDirectoryItems=nativeBots.catalog?.items??[]
  const openBotManager=useCallback((target?:Pick<NativeBotSummary,'provider'|'nativeId'>,initialCreateKind?:'private'|'group',options?:NativeBotManageOptions)=>{
   setBotManager({target,createKind:initialCreateKind,options})
  },[])
  useEffect(()=>{
   if(!active){
    setBotLiveStates(prev=>Object.keys(prev).length?{}:prev)
    return
   }
   return api.onEvent(event=>{
    if(event.channel!=='bot:stream')return
    const payload=event.payload as {botId?:string;kind?:string;status?:string}|undefined
    if(!payload?.botId)return
    const botId=payload.botId
    setBotLiveStates(prev=>{
     // Never treat transport connection statuses (`connected` / `reconnecting`) as working.
     if(payload.kind==='status'&&payload.status==='connected'){
      if(prev[botId]!=='attention')return prev
      const copy={...prev};delete copy[botId];return copy
     }
     let nextState:MessageAvatarState|undefined
     if(payload.kind==='delta'||payload.kind==='chunk'||payload.status==='streaming')nextState='responding'
     else if(payload.kind==='thinking'||(payload.kind==='status'&&(payload.status==='thinking'||payload.status==='searching'||payload.status==='working')))nextState='working'
     else if(payload.kind==='error')nextState='attention'
     else if(payload.kind==='done'||(payload.kind==='status'&&payload.status==='idle'))nextState='idle'
     if(!nextState)return prev
     if(nextState==='idle'){
      if(!(botId in prev))return prev
      const copy={...prev};delete copy[botId];return copy
     }
     if(prev[botId]===nextState)return prev
     return {...prev,[botId]:nextState}
    })
   })
  },[active])
  const [error,setError]=useState('')
  const {value:inbox,loading,error:loadError,refresh:refreshInbox}=useCatalog<InboxEntry>('session.inbox',true,event=>event.channel==='store:changed'?affectsInbox(event.payload):['direct:changed','session:user','session:turn-start','session:turn-end','session:closed','session:error'].includes(event.channel),80,{},active)
  const {hostById}=useCloudHosts(true,active,120)
  const search=useRef<HTMLInputElement>(null)
  const authorNamesRef=useRef(new Map<string,string>())
  const authorNames=useMemo(()=>{
    const prev=authorNamesRef.current
    if(prev.size===store.sessions.length&&store.sessions.every(card=>prev.get(card.id)===card.title))return prev
    const next=new Map(store.sessions.map(card=>[card.id,card.title]))
    authorNamesRef.current=next
    return next
  },[store.sessions])
  const live=useMemo(()=>new Map(sessions.map(session=>[session.cardId??session.id,session])),[sessions])
  const groupThinking=useMemo(()=>{
    const map=new Map<string,StoredSession[]>()
    for(const session of sessions){
      if(!(session.busy||session.acknowledging)||session.approvals?.length)continue
      const chat=session.currentTask?.chat
      if(!chat||!('groupId' in chat))continue
      const card=store.sessions.find(item=>item.id===(session.cardId??session.id)&&!item.deleting)
      if(!card)continue
      const list=map.get(chat.groupId)??[]
      if(!list.some(item=>item.id===card.id))list.push(card)
      map.set(chat.groupId,list)
    }
    return map
  },[sessions,store.sessions])
  const previews=useMemo(()=>new Map(inbox.map(entry=>[entry.employeeId,entry])),[inbox])
  const cards=useMemo(()=>store.sessions.filter(card=>!card.deleting).sort((a,b)=>(previews.get(b.id)?.updatedAt??b.createdAt)-(previews.get(a.id)?.updatedAt??a.createdAt)||a.id.localeCompare(b.id)),[store.sessions,previews])
  const visibleGroups=groups
  const cloudBots=useMemo(()=>visibleGroups.filter(group=>!!group.bot),[visibleGroups])
  const pureGroups=useMemo(()=>visibleGroups.filter(group=>!group.bot&&!isBotChannel(group)),[visibleGroups])
  const botChannels=useMemo(()=>visibleGroups.filter(group=>!group.bot&&isBotChannel(group)),[visibleGroups])
  const folders=useMemo(()=>(meta.state.categories??conversationCategories(meta.state.folders)).filter(folder=>!isChannelCategory(folder)),[meta.state.categories,meta.state.folders]),activeFolder=scope==='all'?folders.find(folder=>folder.id===categoryId):undefined,editableFolder=activeFolder,allInbox=scope==='all'&&!activeFolder,archiveAvailable=!activeFolder,needle=query.trim().toLocaleLowerCase()
  useEffect(()=>{if(meta.ready&&categoryId&&!folders.some(folder=>folder.id===categoryId))patchDirectory({categoryId:undefined,scope:'all'})},[meta.ready,categoryId,folders])
  useEffect(()=>{if(scope==='archive'&&unreadOnly)setUnreadOnly(false)},[scope,unreadOnly])
  const catalog=useMemo<CatalogEntry[]>(()=>[...visibleGroups.map(group=>({kind:'group' as const,chatKind:group.kind,botKind:group.bot?.kind,id:group.id,at:group.lastMessage?.createdAt??group.createdAt,group})),...cards.map(card=>({kind:'employee' as const,id:card.id,at:previews.get(card.id)?.updatedAt??card.createdAt,card}))].map(entry=>({...entry,key:conversationKey(entry.kind,entry.id)})).sort((a,b)=>Number(!!meta.state.conversations[b.key]?.pinned)-Number(!!meta.state.conversations[a.key]?.pinned)||b.at-a.at||a.id.localeCompare(b.id)),[visibleGroups,cards,previews,meta.state.conversations])
  const archived=useMemo(()=>catalog.filter(entry=>meta.state.conversations[entry.key]?.archived),[catalog,meta.state.conversations])
  useEffect(()=>{if(meta.ready&&!loading&&scope==='archive'&&!archived.length)patchDirectory({scope:'all'})},[scope,archived.length])
  const categoryUnread=useMemo(()=>{
    const unreadKeys=new Set<string>()
    for(const entry of catalog){
      const prefs=meta.state.conversations[entry.key]
      if(prefs?.archived)continue
      const isUnread=!!prefs?.unread||(entry.kind==='group'?!!entry.group.unread:!!previews.get(entry.card.id)?.unread)
      if(isUnread)unreadKeys.add(entry.key)
    }
    const counts:Record<string,number>={}
    for(const folder of folders){
      let total=0
      for(const entry of catalog){
        if(unreadKeys.has(entry.key)&&inCategory(folder,entry))total++
      }
      counts[folder.id]=total
    }
    return {all:unreadKeys.size,counts,unreadKeys}
  },[catalog,folders,previews,meta.state.conversations])
  const searchHaystackByKey=useMemo(()=>{
    const map=new Map<string,string>()
    for(const entry of catalog){
      const raw=entry.kind==='group'
        ?(()=>{
          if(entry.group.bot){
            return [entry.group.name,botProviderLabel(entry.group.bot.provider),entry.group.bot.provider,'cloud bot 云端机器人',entry.group.bot.kind==='group'?'group 群组':'',entry.group.lastMessage?.text].filter(Boolean).join(' ')
          }
          const st=resolveStorageHost(entry.group.storage,hostById)
          return [entry.group.name,isBotChannel(entry.group)?'channel 频道 广播':'group 群组',st.isCloud?'cloud 云端':'local 本机',st.hostName,...entry.group.members.map(member=>member.title)].filter(Boolean).join(' ')
        })()
        :(()=>{const hi=resolveEmployeeHost(entry.card,hostById);return [entry.card.title,entry.card.role,entry.card.engine,entry.card.model,entry.card.cwd,hi.isCloud?'cloud 云端':'local 本机',hi.hostName,hi.hostAddress,entry.card.clonedContext?.sourceTitle,entry.card.clonedContext?.sourceEngine,entry.card.clonedContext?.sourceHostName,previews.get(entry.card.id)?.text].filter(Boolean).join(' ')})()
      map.set(entry.key,raw.toLocaleLowerCase())
    }
    return map
  },[catalog,previews,hostById])
  const orderingScope=activeFolder?.id??scope,savedOrder=meta.state.orders?.[orderingScope]??[],byKey=useMemo(()=>new Map(catalog.map(entry=>[entry.key,entry])),[catalog])
  const orderingKeys=useMemo(()=>pinnedFirst(orderedKeys(catalog.filter(entry=>(scope==='archive'?meta.state.conversations[entry.key]?.archived:scope==='favorites'?!meta.state.conversations[entry.key]?.archived&&meta.state.conversations[entry.key]?.favorite:activeFolder?true:!meta.state.conversations[entry.key]?.archived)&&(!activeFolder||inCategory(activeFolder,entry))).map(entry=>entry.key),savedOrder),key=>!!meta.state.conversations[key]?.pinned),[catalog,scope,activeFolder,savedOrder,meta.state.conversations])
  const scopeKeys=orderingKeys
  const activeUnreadCount=scope==='archive'?0:activeFolder?(categoryUnread.counts[activeFolder.id]??0):scope==='favorites'?scopeKeys.filter(key=>categoryUnread.unreadKeys.has(key)).length:categoryUnread.all
  const conversations=useMemo(()=>uniqueConversations(scopeKeys.map(key=>byKey.get(key)!).filter(entry=>{
    if(!entry)return false
    if(unreadOnly&&scope!=='archive'&&!categoryUnread.unreadKeys.has(entry.key))return false
    if(!needle)return true
    return Boolean(searchHaystackByKey.get(entry.key)?.includes(needle))
  })),[scopeKeys,byKey,unreadOnly,scope,categoryUnread.unreadKeys,needle,searchHaystackByKey])
  const headingCount=useMemo(()=>unreadOnly&&scope!=='archive'?activeUnreadCount:uniqueConversations(scopeKeys.map(key=>byKey.get(key)!)).length,[unreadOnly,scope,activeUnreadCount,scopeKeys,byKey])
  const chooseCategory=useCallback((id?:string)=>{patchDirectory({categoryId:id,scope:'all',query:''});setContext(null);setListMenu(null);setSelecting(false);setSelected([])},[patchDirectory])
  const chooseAllCategory=useCallback(()=>chooseCategory(),[chooseCategory])
  const openCreateCategory=useCallback(()=>setFolderEditor('new'),[])
  const chooseScope=(value:'all'|'favorites'|'archive')=>{patchDirectory({query:'',scope:value,categoryId:undefined});if(value==='all'||value==='archive')setUnreadOnly(false);setListMenu(null);setSelecting(false);setSelected([]);if(value==='all'){void refreshInbox();onRefresh?.()}}
  const conversationKeys=useMemo(()=>conversations.map(entry=>entry.key),[conversations])
  const sortIdentity=useMemo(()=>orderingScope+'\n'+(categoryId??'')+'\n'+needle+'\n'+(unreadOnly?'unread':'all')+'\n'+orderingKeys.filter(key=>preferences(key).pinned).join('\n'),[orderingScope,categoryId,needle,unreadOnly,orderingKeys,meta.state.conversations])
  const sorting=useSortableList({keys:conversationKeys,identity:sortIdentity,axis:'y',disabled:!active||!meta.ready||selecting||unreadOnly||!!context||!!listMenu||!!folderEditor||!!organizeKey||!!newGroupKind,animate:active&&meta.ready,label:key=>{const entry=byKey.get(key);return entry?.kind==='group'?entry.group.name:entry?.card.title??key},save:order=>actions.reorder(orderingScope,pinnedFirst(mergeOrder(orderingKeys,order),key=>!!preferences(key).pinned),savedOrder)}),contacts=sorting.root
  const displayEntries=useMemo(()=>pinnedFirst(sorting.keys,key=>!!preferences(key).pinned).map(key=>byKey.get(key)!).filter(Boolean),[sorting.keys,meta.state.conversations,byKey])
  const virtualizeSidebar=displayEntries.length>SIDEBAR_VIRTUALIZE_THRESHOLD
  const focusedSidebarKeyRef=useRef<string|null>(null)
  const sidebarVirtual=useVirtualizer({
   count:displayEntries.length,
   getScrollElement:()=>contacts.current,
   estimateSize:()=>62,
   overscan:8,
   enabled:virtualizeSidebar,
   getItemKey:index=>displayEntries[index].key,
   rangeExtractor:range=>{
    const indices=new Set(defaultRangeExtractor(range))
    for(const pinnedKey of [activeKey,context?.key,focusedSidebarKeyRef.current]){
     if(!pinnedKey)continue
     const idx=displayEntries.findIndex(e=>e.key===pinnedKey)
     if(idx>=0)indices.add(idx)
    }
    return [...indices].sort((a,b)=>a-b)
   },
  })
  const resetOrder=(key:string)=>{setListMenu(null);void actions.reorder(key,null,meta.state.orders?.[key]??[])}
  const contextEntry=context?byKey.get(context.key):undefined
  const editEmployee=(card:StoredSession)=>void api.call('view.open',{kind:'employee',employee:card.id})
  const selectingRef=useRef(selecting);selectingRef.current=selecting
  const rowHandlersRef=useRef({onGroup,onOpen,conversations:actions.conversations})
  rowHandlersRef.current={onGroup,onOpen,conversations:actions.conversations}
  const searchHistory=()=>{
    const q=query.trim()
    if(!displayEntries.length)patchDirectory({query:''})
    actions.setLibrary(q?{query:q}:{})
  }
  const handleRowClick=useCallback((entry:CatalogEntry,prefs:ConversationPreferences)=>{
    if(selectingRef.current){toggle(entry.key);return}
    if(prefs.unread)void rowHandlersRef.current.conversations([entry.key],{unread:false})
    if(entry.kind==='group'){void rowHandlersRef.current.onGroup(entry.group.id)}
    else{void rowHandlersRef.current.onOpen(entry.card)}
  },[toggle])
  const displayEntriesRef=useRef(displayEntries);displayEntriesRef.current=displayEntries
  const conversationsPrefsRef=useRef(meta.state.conversations);conversationsPrefsRef.current=meta.state.conversations

  useEffect(()=>{
   if(!active)return
   if(selectedId){
    const card=store.sessions.find(c=>c.id===selectedId)
    recordHubHistoryLocation({kind:'chat',conversation:`employee:${selectedId}`,title:card?.title})
   }else if(groupId){
    const grp=visibleGroups.find(g=>g.id===groupId)
    recordHubHistoryLocation({kind:'chat',conversation:`group:${groupId}`,title:grp?.name})
   }
  },[active,selectedId,groupId,store.sessions,visibleGroups])

  useEffect(()=>{
   if(!active)return
   const mod=clientModSymbol()
   return registerHubContextActions('bots-shell',[
    {
     id:'bots:toggle-unread',
     title:unreadOnly?(isZh?'显示全部会话（退出仅看未读）':'Show all conversations'):(isZh?'仅看未读会话':'Filter unread conversations'),
     icon:'mail',
     badge:categoryUnread.all>0?compactUnreadLabel(categoryUnread.all):uiText('Bots'),
     keywords:'unread inbox filter 未读 筛选',
     run:()=>setUnreadOnly(v=>!v),
    },
    {
     id:'bots:toggle-sidebar',
     title:sidebarCollapsed?(isZh?'展开机器人会话侧边栏':'Expand Bots sidebar'):(isZh?'收起机器人会话侧边栏（沉浸宽屏）':'Collapse Bots sidebar'),
     icon:sidebarCollapsed?'layout-sidebar-left':'layout-sidebar-left-off',
     shortcut:`${mod}\\`,
     badge:uiText('Bots'),
     keywords:'sidebar collapse zen wide 侧边栏 折叠 沉浸',
     run:()=>toggleSidebar(),
    },
    {
     id:'bots:saved-messages',
     title:isZh?'打开已收藏消息':'Open saved messages',
     icon:'bookmark',
     badge:uiText('Bots'),
     keywords:'saved bookmarks clips 收藏 书签',
     run:()=>actions.setLibrary({filter:'saved'}),
    },
   ])
  },[active,unreadOnly,sidebarCollapsed,categoryUnread.all,isZh,toggleSidebar,actions])

  useEffect(()=>{
   if(!active||(host.mode==='embedded'&&!host.visible))return
   const onKeyDown=(event:KeyboardEvent)=>{
    if(event.defaultPrevented||isImeComposing(event))return
    const scopeRoot=host.rootElement??resolveScopedRoot(stageRef.current)
    if(scopeRoot?.dataset.hostVisible==='false')return
    if(host.mode==='embedded'||scopeRoot?.dataset.hostMode==='embedded'){
     if(!host.visible)return
     const portalRoot=host.portalContainer??resolveScopedPortalContainer(scopeRoot)
     const isTop=(n:Node|null)=>!n||n===document||n===document.body||n===document.documentElement
     const inScope=(n:Node|null)=>Boolean(n&&!isTop(n)&&(scopeRoot?.contains(n)||(portalRoot&&portalRoot!==document.body&&portalRoot.contains(n))))
     const t=event.target instanceof Node?event.target:null
     if(!(!isTop(t)?inScope(t):inScope(document.activeElement)))return
    }
    if(isPrimaryModEvent(event)&&!event.shiftKey&&event.key==='\\'){
     if(hasVisibleModalDialog(undefined,scopeRoot))return
     event.preventDefault()
     toggleSidebar()
     return
    }
    if(!event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return
    if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return
    const target=event.target instanceof HTMLElement?event.target:null
    if(!target||target.closest('[data-sort-start]')||target.closest('input, textarea, select, [contenteditable="true"], [aria-modal="true"], .messenger-menu')||hasVisibleModalDialog(undefined,scopeRoot))return
    if(selectingRef.current)return
    const list=displayEntriesRef.current
    if(!list.length)return
    const currentIndex=activeKey?list.findIndex(e=>e.key===activeKey):-1
    const nextIndex=event.key==='ArrowDown'?(currentIndex<0?0:Math.min(list.length-1,currentIndex+1)):(currentIndex<0?list.length-1:Math.max(0,currentIndex-1))
    const nextEntry=list[nextIndex]
    if(nextEntry&&nextEntry.key!==activeKey){
     event.preventDefault()
     handleRowClick(nextEntry,conversationsPrefsRef.current[nextEntry.key]??EMPTY_PREFS)
    }
   }
   window.addEventListener('keydown',onKeyDown)
   return()=>window.removeEventListener('keydown',onKeyDown)
  },[active,activeKey,handleRowClick,host.mode,host.portalContainer,host.rootElement,host.visible,toggleSidebar])
  const handleRowContext=useCallback((event:ReactMouseEvent<HTMLDivElement>,key:string)=>{
    event.preventDefault()
    setContext({...messageContextAnchor(event),key,owner:event.currentTarget})
  },[])
  const handleRowRestore=useCallback((key:string)=>{update([key],{archived:false})},[update])
  const handleRowMenu=useCallback((button:HTMLButtonElement,key:string)=>{
    const box=button.getBoundingClientRect()
    setContext({key,x:box.right+4,y:box.bottom+4,originX:box.right,originY:box.bottom,owner:button.closest<HTMLElement>('.message-contact-wrap')})
  },[])
  const renderContactRow=(entry:CatalogEntry,rowRef?:(node:Element|null)=>void,dataIndex?:number)=>{
   const card=entry.kind==='employee'?entry.card:undefined
   const group=entry.kind==='group'?entry.group:undefined
   const rawDraft=card?drafts[card.id]:undefined
   const draft=rawDraft?.trim()?rawDraft:undefined
   return <MessageContactRow
    key={entry.key}
    active={active}
    entry={entry}
    propStore={propStore}
    avatarCatalog={store.avatarCatalog}
    session={card?live.get(card.id):undefined}
    preview={card?previews.get(card.id):undefined}
    prefs={preferences(entry.key)}
    current={activeKey===entry.key}
    draft={draft}
    pendingCount={pendingQuestions[entry.key]??0}
    activeGroupMembers={group&&!group.bot?groupThinking.get(group.id):undefined}
    botLiveState={group?.bot?botLiveStates[group.id]:undefined}
    authorNames={authorNames}
    hostById={hostById}
    loading={loading}
    selecting={selecting}
    checked={selectedSet.has(entry.key)}
    archiveScope={scope==='archive'}
    language={language}
    onRowClick={handleRowClick}
    onContext={handleRowContext}
    onRestore={handleRowRestore}
    onMenu={handleRowMenu}
    rowRef={rowRef}
    dataIndex={dataIndex}
   />
  }
  const unlinkedNativeBots=useMemo(()=>{
   if(scope!=='all'||unreadOnly)return []
   if(activeFolder&&activeFolder.include!=='outsource'&&activeFolder.id!=='type:outsource')return []
   return nativeDirectoryItems.filter(item=>{
    if(item.connectionId&&!item.removed)return false
    if(cloudBots.some(g=>g.bot?.provider===item.provider&&(g.bot.nativeId===item.nativeId||g.bot.remoteId===item.messagingId)))return false
    if(!needle)return true
    return `${item.name} ${botProviderLabel(item.provider)} ${item.provider} ${item.descriptionPreview??''}`.toLocaleLowerCase().includes(needle)
   })
  },[scope,unreadOnly,activeFolder,nativeDirectoryItems,cloudBots,needle])
  const openUnlinkedNativeBot=useCallback(async(item:NativeBotSummary)=>{
   const k=nativeBotKey(item)
   setOpeningNativeKey(k);setError('')
   try{
    if(item.connectionId&&item.removed){
     await api.call('bot.restore',{id:item.connectionId})
     onRefresh?.()
     void onGroup(item.connectionId)
    }else{
     const group=await api.call<{id:string}>('bot.connect',{provider:item.provider,nativeId:item.nativeId})
     void nativeBots.refresh()
     onRefresh?.()
     void onGroup(group.id)
    }
   }catch(cause){
    setError((cause as Error).message)
   }finally{
    setOpeningNativeKey(prev=>prev===k?null:prev)
   }
  },[nativeBots,onGroup,onRefresh])
  const selectedSet=useMemo(()=>new Set(selected),[selected])
  const readyBotCount=useMemo(()=>cards.filter(card=>employeeReady(card)).length,[cards])
  const hasConversation=Boolean(selectedId||groupId)
  const msgThemeDark=host.themeSource==='host'&&host.hostTheme?host.hostTheme==='dark':(['black','space','midnight','sage'].includes(store.preferences?.viewAppearance?.messages?.theme??store.preferences?.theme??'')||store.preferences?.shellTheme==='dark'||(store.preferences?.shellTheme==='system'&&typeof document!=='undefined'&&(host.rootElement??resolveScopedRoot(stageRef.current)).dataset.shellTheme==='dark'))
  const wp=store.preferences?.messageWallpaper
  const wallpaperPalette=wallpaperColors(wp,msgThemeDark)
  const customWpDark=wallpaperIsDark(wallpaperPalette,msgThemeDark)
  return <NativeBotDirectoryContext.Provider value={nativeDirectoryItems}><ConnectedBotsContext.Provider value={cloudBots}><NativeBotManageContext.Provider value={openBotManager}><div className={`message-view${hasConversation?' has-conversation':''}${sidebarCollapsed?' is-sidebar-collapsed':''}`} hidden={!active} inert={!active} data-view-frozen={!active?'true':undefined} style={!active?{contain:'layout style paint'}:undefined} data-wallpaper-tone={wallpaperPalette.length?(customWpDark?'dark':'light'):undefined}>
    <MessageWallpaper settings={wp} dark={msgThemeDark}/>
    <aside className="message-sidebar" aria-label={uiText("Conversations")} onPointerDownCapture={event=>handleTelegramRipplePointerDown(event,'.message-contact, .message-archive-entry')} onClickCapture={event=>handleTelegramRippleClick(event,'.message-contact, .message-archive-entry')}>
      <header className="message-list-heading"><button className="message-profile-open" aria-label={uiText('Your message profile')} title={uiText('Your message profile')} onClick={()=>setProfileOpen(true)}><UserMessageAvatar profile={meta.state.profile}/></button><div className="message-heading-copy"><h1 title={uiText('Conversations')+' · '+headingCount}><span className="message-heading-title">{uiText('Bots')}</span><span className="message-heading-count">{headingCount}</span></h1></div><button className="message-directory-create" data-bots-quick-create="true" aria-label={isZh?'新建':'New'} title={isZh?'新建机器人、群组或频道':'New Bot, group or channel'} aria-expanded={!!createMenu} onClick={event=>{const box=event.currentTarget.getBoundingClientRect();setListMenu(null);setCreateMenu(createMenu?null:{x:box.right-220,y:box.bottom+6})}}><Icon name="add"/></button><button onClick={()=>actions.setLibrary({filter:'saved'})} aria-label={uiText("Saved messages")} title={uiText("Saved messages")}><Icon name="bookmark"/></button><button className="message-directory-settings" aria-label={uiText("Conversation list options")} title={uiText("Bots settings and options")} aria-expanded={!!listMenu} onClick={event=>{const box=event.currentTarget.getBoundingClientRect();setCreateMenu(null);setListMenu(listMenu?null:{x:box.right-260,y:box.bottom+6})}}><Icon name="settings-gear"/></button></header>
      <label className="message-search"><Icon name="search"/><input ref={search} aria-label={uiText("Search conversations")} placeholder={uiText("Search conversations…")} value={query} onChange={event=>patchDirectory({query:event.target.value})} onKeyDown={event=>{if(isImeComposing(event))return;if(event.key==='ArrowDown'){if(!displayEntries.length)return;event.preventDefault();if(virtualizeSidebar){const targetKey=displayEntries[0].key;focusedSidebarKeyRef.current=targetKey;sidebarVirtual.scrollToIndex(0,{align:'auto'});requestAnimationFrame(()=>{const btn=contacts.current?.querySelector<HTMLButtonElement>(`[data-conversation-key="${CSS.escape(targetKey)}"] .message-contact`);btn?.focus({preventScroll:true})})}else{const first=contacts.current?.querySelector<HTMLButtonElement>('.message-contact:not(:disabled)');if(first){first.focus();first.scrollIntoView({block:'nearest'})}}}else if(event.key==='Enter'&&query.trim()){event.preventDefault();const first=displayEntries[0];if(first)handleRowClick(first,preferences(first.key));else searchHistory()}else if(event.key==='Escape'){event.preventDefault();if(query){patchDirectory({query:''})}else if(unreadOnly){setUnreadOnly(false)}else{search.current?.blur()}}}}/>{query&&<button type="button" aria-label={uiText("Clear search")} onClick={event=>{event.preventDefault();patchDirectory({query:''});search.current?.focus()}}><Icon name="close"/></button>}{scope!=='archive'&&(activeUnreadCount>0||unreadOnly)&&<button type="button" className="message-unread-filter" data-unread-filter="true" aria-pressed={unreadOnly} aria-label={isZh?'仅看未读会话':'Filter unread conversations'} title={isZh?'仅看未读会话':'Filter unread conversations'} onClick={event=>{event.preventDefault();event.stopPropagation();setUnreadOnly(v=>!v)}}><i className="message-unread-filter-dot" aria-hidden="true"/><span>{unreadOnly?(activeUnreadCount>0?`${isZh?'未读':'Unread'} ${compactUnreadLabel(activeUnreadCount)}`:(isZh?'未读':'Unread')):compactUnreadLabel(activeUnreadCount)}</span></button>}</label>
      <ConversationFolders folders={folders} selectedId={activeFolder?.id} allSelected={!activeFolder&&scope==='all'} allUnread={categoryUnread.all} unreadCounts={categoryUnread.counts} onSelect={chooseCategory} onAll={chooseAllCategory} onCreate={openCreateCategory} onEdit={setFolderEditor}/>
      {query&&<button className="message-search-history" onClick={searchHistory}><Icon name="search"/><span>{uiText("Search all messages for “")}{query}”</span><Icon name="arrow-right"/></button>}
      {scope==='archive'?<div className="message-archive-heading"><button aria-label={uiText("Back to inbox")} onClick={()=>chooseScope('all')}><Icon name="arrow-left"/></button><span><strong>{uiText("Archived chats")}</strong><small>{uiText("Restore any conversation to your inbox")}</small></span><b>{archived.length}</b></div>:scope==='favorites'?<div className="message-archive-heading"><button aria-label={uiText("Back to inbox")} onClick={()=>chooseScope('all')}><Icon name="arrow-left"/></button><span><strong>{uiText("Favorites")}</strong><small>{isZh?'已加星标的会话':'Starred conversations'}</small></span><b>{conversations.length}</b></div>:allInbox&&archived.length>0?<button className="message-archive-entry" aria-label={uiText("Archived chats")} onClick={()=>chooseScope('archive')}><span className="message-archive-icon"><Icon name="archive"/></span><span><strong>{uiText("Archived chats")}</strong><small>{uiText("Private chats and groups")}</small></span><b>{archived.length}</b><Icon name="chevron-right"/></button>:null}

      {(error||groupError||loadError||meta.error)&&<p className="message-list-error" role="alert">{error||groupError||loadError||meta.error}</p>}
      {selecting&&<div className="message-bulk-actions" role="toolbar" aria-label={uiText("Selected conversation actions")}><span>{uiText('{0} selected',[selected.length])}</span><button disabled={!selected.length} onClick={()=>update(selected,{pinned:true})} aria-label={uiText("Pin selected conversations")}><Icon name="pinned"/></button>{archiveAvailable&&<button disabled={!selected.length} onClick={()=>update(selected,{archived:scope!=='archive'})} aria-label={scope==='archive'?uiText("Restore selected conversations"):uiText("Archive selected conversations")}><Icon name="archive"/></button>}<button disabled={!selected.length} onClick={()=>update(selected,{unread:true})} aria-label={uiText("Mark selected conversations unread")}><Icon name="mail"/></button><button onClick={()=>{setSelecting(false);setSelected([])}} aria-label={uiText("Cancel conversation selection")}><Icon name="close"/></button></div>}
      <span className="message-sort-status" role="status" aria-live="polite">{sorting.announcement}</span>
      <div ref={contacts} {...sorting.bindings} onFocusCapture={event=>{const k=(event.target as Element|null)?.closest<HTMLElement>('[data-conversation-key]')?.dataset.conversationKey;if(k)focusedSidebarKeyRef.current=k}} onBlurCapture={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null))focusedSidebarKeyRef.current=null}} onKeyDown={event=>{if(event.defaultPrevented||isImeComposing(event)||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;const currentButton=(event.target as HTMLElement|null)?.closest<HTMLButtonElement>('.message-contact');if(!currentButton||!contacts.current?.contains(currentButton))return;const currentKey=currentButton.closest<HTMLElement>('[data-conversation-key]')?.dataset.conversationKey;const idx=currentKey?displayEntries.findIndex(e=>e.key===currentKey):-1;if(idx<0)return;event.preventDefault();if(event.key==='ArrowUp'&&idx===0){search.current?.focus();return}const nextIdx=event.key==='Home'?0:event.key==='End'?displayEntries.length-1:event.key==='ArrowDown'?Math.min(displayEntries.length-1,idx+1):Math.max(0,idx-1);const targetEntry=displayEntries[nextIdx];if(!targetEntry)return;focusedSidebarKeyRef.current=targetEntry.key;if(virtualizeSidebar){sidebarVirtual.scrollToIndex(nextIdx,{align:'auto'});requestAnimationFrame(()=>{const btn=contacts.current?.querySelector<HTMLButtonElement>(`[data-conversation-key="${CSS.escape(targetEntry.key)}"] .message-contact`);btn?.focus({preventScroll:true})})}else{const targetRow=contacts.current?.querySelector<HTMLButtonElement>(`[data-conversation-key="${CSS.escape(targetEntry.key)}"] .message-contact`);if(targetRow){targetRow.focus();targetRow.scrollIntoView({block:'nearest'})}}}} className="message-contacts message-sortable" data-selecting={selecting?'true':undefined} aria-label={uiText("Conversations")} aria-busy={sorting.phase==='saving'} role="list">
        {!virtualizeSidebar?displayEntries.map(entry=>renderContactRow(entry)):(()=>{
         const vRows=sidebarVirtual.getVirtualItems(),nodes:ReactNode[]=[];let end=0
         for(const vRow of vRows){
          const entry=displayEntries[vRow.index]
          if(!entry)continue
          const gap=Math.max(0,vRow.start-end);end=vRow.end
          if(gap>0)nodes.push(<div key={'gap-'+vRow.index} className="message-contacts-spacer" aria-hidden="true" style={{height:gap,flex:'none'}}/>)
          nodes.push(renderContactRow(entry,sidebarVirtual.measureElement,vRow.index))
         }
         const tail=Math.max(0,sidebarVirtual.getTotalSize()-end)
         if(tail>0)nodes.push(<div key="gap-tail" className="message-contacts-spacer" aria-hidden="true" style={{height:tail,flex:'none'}}/>)
         return nodes
        })()}
        {unlinkedNativeBots.length>0&&<NativeBotRows items={unlinkedNativeBots} directory={nativeDirectoryItems} opening={openingNativeKey} disabled={selecting} onOpen={item=>void openUnlinkedNativeBot(item)} onManage={item=>openBotManager(item)}/>}
        {!conversations.length&&!unlinkedNativeBots.length&&<div className="message-no-results hub-empty-state"><Icon name={unreadOnly?'pass':activeFolder?'folder':catalog.length?'search':'robot'}/><strong>{unreadOnly?(activeFolder&&categoryUnread.all>0?(isZh?'当前分类暂无未读会话':'No unread in this category'):(isZh?'全部未读消息已清零':'All unread updates triaged')):activeFolder&&!needle?uiText('No conversations in this category'):catalog.length?uiText("No conversations found"):uiText("Your team starts here")}</strong><p>{unreadOnly?(activeFolder&&categoryUnread.all>0?(isZh?'其他分类还有未读会话，可切换至“全部”查看。':'Other categories still have unread conversations.'):(isZh?'当前筛选下没有待处理的未读会话。':'No unread conversations remain in this view.')):editableFolder&&!needle?uiText('Choose any conversations to keep together.'):activeFolder&&!needle?uiText('New matching conversations are included automatically.'):catalog.length?uiText("Try another name or select All."):uiText("Add an employee to start a direct conversation.")}</p>{unreadOnly?(activeFolder&&categoryUnread.all>0?<button onClick={chooseAllCategory}>{isZh?'查看全部未读':'Show all unread'}</button>:<button onClick={()=>setUnreadOnly(false)}>{isZh?'显示全部会话':'Show all conversations'}</button>):editableFolder&&!needle?<button onClick={()=>setFolderEditor(editableFolder)}>{uiText('Add conversations')}</button>:catalog.length?<button onClick={()=>{chooseCategory()}}>{uiText('All conversations')}</button>:<button onClick={onNew}>{uiText("Add Employee")}</button>}</div>}
      </div>
    </aside>
    {createMenu&&<MessageMenu className="message-create-menu" anchor={createMenu} label={isZh?'快速新建':'Quick create'} onClose={()=>setCreateMenu(null)}><button role="menuitem" onClick={()=>{setCreateMenu(null);onNew()}}><Icon name="robot"/>{uiText('Add Employee')}</button><button role="menuitem" onClick={()=>{setCreateMenu(null);setNewGroupKind('group')}}><Icon name="organization"/>{uiText('New group')}</button><button role="menuitem" onClick={()=>{setCreateMenu(null);setNewGroupKind('channel')}}><Icon name="megaphone"/>{isZh?'新建频道':'New channel'}</button><hr/><button role="menuitem" onClick={()=>{setCreateMenu(null);openBotManager()}}><Icon name="hubot"/>{isZh?'云端机器人与 Grok 群组':'Cloud Bots & Grok Groups'}</button></MessageMenu>}
    {listMenu&&<MessageMenu className="message-list-menu" anchor={listMenu} label={uiText('Conversation list options')} onClose={()=>setListMenu(null)}><button role="menuitem" onClick={()=>{setListMenu(null);void api.call('view.open',{kind:'settings'}).catch(cause=>setError(cause.message))}}><Icon name="gear"/>{uiText('Bots settings')}</button><button role="menuitem" onClick={()=>{setListMenu(null);toggleSidebar()}}><Icon name={sidebarCollapsed?'layout-sidebar-left':'layout-sidebar-left-off'}/>{sidebarCollapsed?(isZh?'展开侧边栏':'Expand sidebar'):(isZh?`收起侧边栏 (${clientModSymbol()}\\) `:`Collapse sidebar (${clientModSymbol()}\\)`)}</button>{scope!=='archive'&&<button role="menuitemcheckbox" aria-checked={unreadOnly} onClick={()=>{setListMenu(null);setUnreadOnly(v=>!v)}}><Icon name="mail"/>{isZh?'仅看未读会话':'Unread conversations only'}</button>}<hr/>{(scope!=='all'||!!activeFolder||unreadOnly)&&<button role="menuitem" onClick={()=>chooseScope('all')}><Icon name="arrow-left"/>{uiText('Back to inbox')}</button>}<button role="menuitem" onClick={()=>chooseScope('favorites')}><Icon name="star"/>{uiText('Favorites')}</button>{allInbox&&archived.length>0&&<button role="menuitem" onClick={()=>chooseScope('archive')}><Icon name="archive"/>{uiText('Archived')}</button>}{savedOrder.length>0&&<button role="menuitem" onClick={()=>resetOrder(orderingScope)}><Icon name="history"/>{uiText('Restore recent conversation order')}</button>}{!!meta.state.orders?.categories?.length&&<button role="menuitem" onClick={()=>resetOrder('categories')}><Icon name="list-ordered"/>{uiText('Restore category order')}</button>}<hr/><button role="menuitem" onClick={()=>{setListMenu(null);setEmployeesOpen(true)}}><Icon name="person"/>{uiText('Manage employees')}</button><button role="menuitem" onClick={()=>{setListMenu(null);openBotManager()}}><Icon name="hubot"/>{isZh?'管理云端机器人 (Dot & Grok)':'Manage Cloud Bots (Dot & Grok)'}</button><button role="menuitem" onClick={()=>{setListMenu(null);setBotBrowserLink({})}}><Icon name="link"/>{isZh?'关联 Chrome 机器人会话':'Link Chrome Bot session'}</button><hr/><button role="menuitem" onClick={()=>{setListMenu(null);setSelecting(!selecting);setSelected([])}}><Icon name="checklist"/>{uiText('Select conversations')}</button><button role="menuitem" onClick={()=>{setListMenu(null);setFolderEditor('new')}}><Icon name="add"/>{uiText('Create category')}</button>{editableFolder&&<button role="menuitem" onClick={()=>{setListMenu(null);setFolderEditor(editableFolder)}}><Icon name="edit"/>{uiText('Edit category')}</button>}</MessageMenu>}
    {profileOpen&&<Suspense fallback={null}><MessageProfileEditor onClose={()=>setProfileOpen(false)}/></Suspense>}
    {folderEditor&&<Suspense fallback={null}><ConversationFolderEditor categoryScope="bots" folder={folderEditor==='new'||'initialKey' in folderEditor?undefined:folderEditor} initialConversationKey={typeof folderEditor==='object'&&'initialKey' in folderEditor?folderEditor.initialKey:undefined} conversations={catalog.map(entry=>entry.kind==='group'?{key:entry.key,title:entry.group.name,kind:entry.kind,chatKind:entry.group.kind,botKind:entry.group.bot?.kind,description:entry.group.bot?`${botProviderLabel(entry.group.bot.provider)} · ${entry.group.bot.kind==='group'?uiText('Group'):uiText('Cloud Bot')}`:uiText(isBotChannel(entry.group)?'Channel ·':'Group ·')+' '+entry.group.members.length+' '+uiText(isBotChannel(entry.group)?(entry.group.members.length===1?'publisher':'publishers'):(entry.group.members.length===1?'member':'members')),avatar:entry.group.bot?<BotGroupAvatar group={entry.group}/>:<GroupAvatar group={entry.group} store={propStore}/>,archived:preferences(entry.key).archived}:{key:entry.key,title:entry.card.title,kind:entry.kind,description:uiText(rolePolicy(entry.card.managementRole).label)+' · '+engineDefinition(entry.card.engine).label,avatar:<MessageAvatar employee={entry.card}/>,archived:preferences(entry.key).archived})} onClose={()=>setFolderEditor(null)} onSaved={id=>{const creating=folderEditor==='new'||(typeof folderEditor==='object'&&'initialKey' in folderEditor);setFolderEditor(null);if(creating)chooseCategory(id)}}/></Suspense>}
    {organizeKey&&(()=>{const entry=byKey.get(organizeKey);if(!entry)return null;const item=entry.kind==='group'?{key:entry.key,title:entry.group.name,kind:entry.kind,chatKind:entry.group.kind,botKind:entry.group.bot?.kind,description:entry.group.bot?`${botProviderLabel(entry.group.bot.provider)} · ${uiText('Cloud Bot')}`:uiText(isBotChannel(entry.group)?'Channel ·':'Group ·')+' '+entry.group.members.length,avatar:entry.group.bot?<BotGroupAvatar group={entry.group}/>:<GroupAvatar group={entry.group} store={propStore}/>,archived:preferences(entry.key).archived}:{key:entry.key,title:entry.card.title,kind:entry.kind,description:uiText(rolePolicy(entry.card.managementRole).label)+' · '+engineDefinition(entry.card.engine).label,avatar:<MessageAvatar employee={entry.card}/>,archived:preferences(entry.key).archived};return <Suspense fallback={null}><ConversationCategoryMembership categoryScope="bots" conversation={item} folders={folders} onClose={()=>setOrganizeKey(null)} onCreate={()=>{const key=organizeKey;setOrganizeKey(null);setFolderEditor({initialKey:key})}}/></Suspense>})()}
    {context&&<MessageMenu anchor={context} owner={context.owner} label={uiText("Conversation actions")} onClose={()=>setContext(null)}>
      <span className="messenger-menu-label">{uiText("CONVERSATION")}</span>
      <button role="menuitem" onClick={()=>{const key=context.key;setContext(null);setOrganizeKey(key)}}><Icon name="tag"/>{isZh?'加入分类':'Add to category'}</button>
      {contextEntry?.kind==='employee'&&<><button role="menuitem" onClick={()=>{const id=contextEntry.card.id;setContext(null);void api.call('view.open',{kind:'conversation',employee:id})}}><Icon name="agent-conversation"/>{isZh?'打开工作台':'Open Workbench'}</button><button role="menuitem" onClick={()=>{actions.setLibrary({conversation:context.key,filter:'files'});setContext(null)}}><Icon name="file-text"/>{uiText('Private files and history')}</button><button role="menuitem" data-danger="true" onClick={()=>{setClearPrivateCard(contextEntry.card);setContext(null)}}><Icon name="trash"/>{uiText('Clear private history…')}</button><button role="menuitem" onClick={()=>{setContext(null);editEmployee(contextEntry.card)}}><Icon name="edit"/>{uiText('Edit employee')}</button><button role="menuitem" disabled={!employeeReady(contextEntry.card)} onClick={()=>{setMigratingTarget({kind:'employee',card:contextEntry.card});setContext(null)}}><Icon name="arrow-swap"/>{uiText('Migrate host / storage…')}</button><button role="menuitem" disabled={!employeeReady(contextEntry.card)} onClick={()=>{const id=contextEntry.card.id;setContext(null);void api.call('view.open',{kind:'clone',employee:id})}}><Icon name="git-branch"/>{uiText('Clone employee')}</button><button role="menuitem" data-danger="true" onClick={()=>{setContext(null);setDeleteEmployee(contextEntry.card)}}><Icon name="trash"/>{uiText('Delete employee')}</button><hr/></>}
      {contextEntry?.kind==='group'&&!contextEntry.group.bot&&<><button role="menuitem" onClick={()=>{setContext(null);setEditingGroup(contextEntry.group)}}><Icon name="settings-gear"/>{uiText(isBotChannel(contextEntry.group)?'Manage channel':'Manage group')}</button><button role="menuitem" onClick={()=>{setMigratingTarget({kind:'group',group:contextEntry.group});setContext(null)}}><Icon name="arrow-swap"/>{uiText('Migrate storage…')}</button><hr/></>}
      {contextEntry?.kind==='group'&&contextEntry.group.bot&&<><button role="menuitem" onClick={()=>{const g=contextEntry.group;setContext(null);openBotManager({provider:g.bot!.provider,nativeId:g.bot!.nativeId||g.bot!.remoteId})}}><Icon name="hubot"/>{isZh?'管理云端机器人':'Manage Cloud Bot'}</button><button role="menuitem" onClick={()=>{const g=contextEntry.group;setContext(null);setBotAccess({id:g.id,name:g.name})}}><Icon name="organization"/>{uiText('Authorized people')}</button><button role="menuitem" onClick={()=>{const g=contextEntry.group;setContext(null);setBotBrowserLink({group:g})}}><Icon name="link"/>{isZh?'关联 Chrome 会话':'Link Chrome conversation'}</button><button role="menuitem" onClick={()=>{const g=contextEntry.group;setContext(null);setBotDialog({bot:g,mode:'edit'})}}><Icon name="edit"/>{uiText('Edit bot')}</button><button role="menuitem" data-danger="true" onClick={()=>{const g=contextEntry.group;setContext(null);setBotDialog({bot:g,mode:'remove'})}}><Icon name="trash"/>{uiText('Remove bot')}</button><hr/></>}
      <button role="menuitem" onClick={()=>update([context.key],{pinned:!preferences(context.key).pinned})}><Icon name="pinned"/>{preferences(context.key).pinned?uiText("Unpin conversation"):uiText("Pin conversation")}</button>
      <button role="menuitem" onClick={()=>update([context.key],{favorite:!preferences(context.key).favorite})}><Icon name="star"/>{preferences(context.key).favorite?uiText("Remove from favorites"):uiText("Add to favorites")}</button>
      <button role="menuitem" onClick={()=>update([context.key],{unread:!preferences(context.key).unread})}><Icon name="mail"/>{preferences(context.key).unread?uiText("Clear unread reminder"):uiText("Mark as unread")}</button>
      <button role="menuitem" onClick={()=>{actions.setLibrary({conversation:context.key});setContext(null)}}><Icon name="search"/>{uiText("Search conversation history")}</button>
      {archiveAvailable&&<><hr/><button role="menuitem" onClick={()=>update([context.key],{archived:!preferences(context.key).archived})}><Icon name="archive"/>{preferences(context.key).archived?uiText("Move to inbox"):uiText("Archive conversation")}</button></>}
      <button role="menuitem" onClick={()=>{setSelecting(true);setSelected([context.key]);setContext(null)}}><Icon name="checklist"/>{uiText("Select conversations")}</button>
    </MessageMenu>}
    {active&&newGroupKind&&<Suspense fallback={null}><GroupEditor kind={newGroupKind} store={propStore} onClose={()=>setNewGroupKind(null)} onSaved={group=>{setNewGroupKind(null);chooseScope('all');onGroup(group.id)}}/></Suspense>}
    {active&&employeesOpen&&<Suspense fallback={null}><MessageEmployeesDialog store={propStore} onClose={()=>setEmployeesOpen(false)} onNew={onNew} onOpen={onOpen} onEdit={editEmployee} onClone={card=>{setEmployeesOpen(false);void api.call('view.open',{kind:'clone',employee:card.id})}} onMigrate={card=>{setEmployeesOpen(false);setMigratingTarget({kind:'employee',card})}} onRemove={card=>{setEmployeesOpen(false);setDeleteEmployee(card)}}/></Suspense>}
    {active&&deleteEmployee&&<Suspense fallback={null}><EmployeeDeleteDialog employee={deleteEmployee} onCancel={()=>setDeleteEmployee(null)} onRemove={async deleteWorkspace=>{await api.call('card.remove',{ids:[deleteEmployee.id],deleteWorkspace});if(selectedId===deleteEmployee.id)await api.call('view.open',{kind:'messages'});setDeleteEmployee(null);onRefresh?.()}}/></Suspense>}
    {active&&clearPrivateCard&&<Suspense fallback={null}><ClearPrivateHistoryDialog employeeId={clearPrivateCard.id} employeeTitle={clearPrivateCard.title} workspacePath={clearPrivateCard.cwd} onClose={()=>setClearPrivateCard(null)} onCleared={()=>{void refreshInbox();onRefresh?.()}}/></Suspense>}
    {active&&editingGroup&&<Suspense fallback={null}><GroupEditor group={editingGroup} store={propStore} onClose={()=>setEditingGroup(null)} onSaved={()=>{setEditingGroup(null);onRefresh?.()}}/></Suspense>}
    {active&&migratingTarget&&<Suspense fallback={null}>{migratingTarget.kind==='employee'?(()=>{const hi=resolveEmployeeHost(migratingTarget.card,hostById);return <StorageMigrationModal entityKind="employee" entityId={migratingTarget.card.id} entityName={migratingTarget.card.title} employee={migratingTarget.card} current={{kind:hi.location,hostId:hi.hostId,hostName:hi.hostName,os:hi.os,directory:migratingTarget.card.cwd,executionKind:hi.executionKind}} onClose={()=>setMigratingTarget(null)} onMigrated={()=>{void refreshInbox();onRefresh?.()}}/>})():(()=>{const si=resolveStorageHost(migratingTarget.group.storage,hostById);return <StorageMigrationModal entityKind={isBotChannel(migratingTarget.group)?'bot-channel':'group'} entityId={migratingTarget.group.id} entityName={migratingTarget.group.name} expectedRevision={migratingTarget.group.revision} current={{kind:si.location,hostId:si.hostId,hostName:si.hostName,os:si.os,directory:si.directory}} onClose={()=>setMigratingTarget(null)} onMigrated={()=>{onRefresh?.()}}/>})()}</Suspense>}
    {active&&botManager&&<Suspense fallback={null}><NativeBotManager initialTarget={botManager.target} initialCreateKind={botManager.createKind} initialTab={botManager.options?.initialTab} initialMemberIds={botManager.options?.initialMemberIds} initialCatalog={nativeBots.catalog} initialConnections={cloudBots} onClose={()=>setBotManager(null)} onRefresh={()=>{void nativeBots.refresh();onRefresh?.()}} onOpen={id=>{setBotManager(null);void onGroup(id)}}/></Suspense>}
    {active&&botDialog&&<Suspense fallback={null}><BotConnectionDialog bot={botDialog.bot} mode={botDialog.mode} onClose={()=>setBotDialog(null)} onSaved={()=>{setBotDialog(null);void nativeBots.refresh();onRefresh?.()}}/></Suspense>}
    {active&&botAccess&&<Suspense fallback={null}><BotAccessDialog id={botAccess.id} name={botAccess.name} onClose={()=>setBotAccess(null)} onRefresh={()=>onRefresh?.()}/></Suspense>}
    {active&&botBrowserLink&&<Suspense fallback={null}><BotBrowserLinkDialog group={botBrowserLink.group} onClose={()=>setBotBrowserLink(null)} onSaved={id=>{setBotBrowserLink(null);void nativeBots.refresh();onRefresh?.();void onGroup(id)}}/></Suspense>}
    <div ref={stageRef} className="message-stage">
      {sidebarCollapsed&&<button type="button" className="message-sidebar-expand" data-sidebar-expand="true" aria-label={isZh?'展开会话侧边栏':'Expand conversations sidebar'} title={`${isZh?'展开侧边栏':'Expand sidebar'} (${clientModSymbol()}\\)`} onClick={()=>toggleSidebar(false)}><Icon name="layout-sidebar-left"/>{categoryUnread.all>0&&<span className="message-sidebar-expand-badge">{compactUnreadLabel(categoryUnread.all)}</span>}</button>}
      {children??<div className="message-welcome is-team-overview" data-team-overview="true">
        <div className="team-overview-card">
          <header className="team-overview-head">
            <span className="team-overview-eyebrow">{isZh?'AEXUS · 团队工作台':'AEXUS · TEAM WORKBENCH'}</span>
            <h2>{catalog.length===0?(isZh?'创建你的第一个机器人':uiText('Create your first Bot')):(isZh?'团队概览':'Team Overview')}</h2>
            <p>{isZh?'选择左侧会话开始协作，或直接创建本地/云端员工、群组与发布频道。':'Select a conversation on the left, or start a new Bot, group, channel, or Cloud Bot.'}</p>
          </header>
          <div className="message-welcome-stats team-overview-stats" aria-label={isZh?'机器人实时概览':'Bots overview'}>
            <span className="message-welcome-stat"><Icon name="robot"/><b>{readyBotCount}</b> {isZh?'就绪机器人':readyBotCount===1?'Ready Bot':'Ready Bots'}</span>
            <span className="message-welcome-stat"><Icon name="organization"/><b>{pureGroups.length}</b> {isZh?'群组':pureGroups.length===1?'Group':'Groups'}</span>
            <span className="message-welcome-stat"><Icon name="megaphone"/><b>{botChannels.length}</b> {isZh?'频道':botChannels.length===1?'Channel':'Channels'}</span>
            <span className="message-welcome-stat"><Icon name="hubot"/><b>{cloudBots.length}</b> {isZh?'云端机器人':cloudBots.length===1?'Cloud Bot':'Cloud Bots'}</span>
          </div>
          <div className="message-welcome-actions team-overview-actions">
            <button type="button" className="is-primary" onClick={onNew}><Icon name="add"/><span>{uiText("Add Employee")}</span></button>
            <button type="button" onClick={()=>setNewGroupKind('group')}><Icon name="organization"/><span>{uiText("New group")}</span></button>
            <button type="button" onClick={()=>setNewGroupKind('channel')}><Icon name="megaphone"/><span>{isZh?'新建频道':'New channel'}</span></button>
            <button type="button" onClick={()=>openBotManager()}><Icon name="hubot"/><span>{isZh?'云端机器人':'Cloud Bots'}</span></button>
          </div>
        </div>
      </div>}
    </div>
  </div></NativeBotManageContext.Provider></ConnectedBotsContext.Provider></NativeBotDirectoryContext.Provider>
},(prev,next)=>{
  if(prev.active===false&&next.active===false)return true
  return (
    prev.active===next.active&&
    prev.language===next.language&&
    prev.actions===next.actions&&
    prev.meta===next.meta&&
    prev.ui===next.ui&&
    prev.pendingQuestions===next.pendingQuestions&&
    prev.store===next.store&&
    prev.sessions===next.sessions&&
    prev.selectedId===next.selectedId&&
    prev.groupId===next.groupId&&
    prev.groups===next.groups&&
    prev.onGroup===next.onGroup&&
    prev.onOpen===next.onOpen&&
    prev.onNew===next.onNew&&
    prev.groupError===next.groupError&&
    prev.onRefresh===next.onRefresh&&
    prev.children===next.children
  )
})

export const MessageView=memo(function MessageView({store:propStore,sessions:propSessions,active=true,...props}:Props){
  const {language}=useI18n()
  const preferences=useSyncExternalStore(active&&!propStore?appStore.subscribePreferences:noopSub,appStore.getPreferences,appStore.getPreferences)
  const employeesMap=useSyncExternalStore(active&&!propStore?appStore.subscribeEmployeesMap:noopSub,appStore.getEmployeesMap,appStore.getEmployeesMap)
  const avatarCatalog=useSyncExternalStore(active&&!propStore?appStore.subscribeAvatarCatalog:noopSub,appStore.getAvatarCatalog,appStore.getAvatarCatalog)
  const liveSessions=useSyncExternalStore(active&&!propSessions?sessionStore.subscribeSummaries:noopSub,sessionStore.getSummaryList,sessionStore.getSummaryList)
  const storeSlice=useMemo<StoreSlice>(()=>propStore??{sessions:Array.from(employeesMap.values()),preferences,avatarCatalog},[propStore,employeesMap,preferences,avatarCatalog])
  const actions=useMessengerActions()!,meta=useMessengerMeta()!,ui=useMessengerUI()!
  const {pending}=useCollaborationStatus()
  return <MessageViewInner {...props} active={active} propStore={propStore} store={storeSlice} sessions={propSessions??liveSessions} language={language} actions={actions} meta={meta} ui={ui} pendingQuestions={pending}/>
})

function MessageHeaderAvatar({employee,state}:{employee:StoredSession;state:MessageAvatarState}){
  return <span className="message-header-avatar">
    <MessageListAvatar employeeId={employee.id} engine={employee.engine} avatar={employee.avatar} color={employee.color} state={state}/>
  </span>
}

export function MessageHeader({employee,session,opening,settings,search,peekOpen,onPeek,onSearch,onFiles,onSettings,onBack,onWorkspace,onProfile}:{employee:StoredSession;session?:Session;opening:boolean;settings:boolean;search:boolean;peekOpen?:boolean;onPeek?:()=>void;onSearch:()=>void;onFiles?:()=>void;onSettings:()=>void;onBack:()=>void;onWorkspace:()=>void;onProfile:()=>void}){
  const {language}=useI18n()
  const isZh=language==='zh-CN'
  const {hostById}=useCloudHosts(Boolean(employee.hostId))
  const hostInfo=resolveEmployeeHost(employee,hostById)
  const hostText=formatHostLabel(hostInfo,{isZh,includeCloudPrefix:true})
  const status=messageStatus(employee,session)
  const state:MessageAvatarState=status==='Initialization failed'||status==='Needs your approval'||status==='Needs attention'?'attention':session?.busy?'working':'idle'
  const statusLabel=opening?'Connecting…':status
  const statusMark=opening||status==='Getting ready…'?'connecting':state
  return <header className="message-thread-header">
    <button className="message-back" aria-label={uiText("Back to conversations")} onClick={onBack}><Icon name="arrow-left"/></button>
    <div className="message-person">
      <MessageHeaderAvatar key={employee.id} employee={employee} state={state}/>
      <button type="button" className="message-person-info" onClick={onProfile} aria-label={uiText('Employee profile')} title={`${employee.title} · ${hostText}${hostInfo.directory?' · '+hostInfo.directory:''}`}>
        <strong>{employee.title}</strong>
        <small><i className={statusMark}/><span>{uiText(statusLabel)}</span><b>·</b><span className="message-person-team">{uiText(rolePolicy(employee.managementRole).label)}</span><b>·</b><EmployeeHostBadge employee={employee} hosts={hostById} size="xs"/></small>
      </button>
    </div>
    <div className="message-thread-actions" onPointerDownCapture={event=>handleTelegramRipplePointerDown(event,'.message-thread-actions > button')} onClickCapture={event=>handleTelegramRippleClick(event,'.message-thread-actions > button')}><CollaborationHealth/>{onPeek&&<button type="button" className={`private-peek-trigger${session?.busy?' is-busy':''}`} data-private-peek-toggle="true" title={uiText("Peek live tools")} aria-label={uiText("Peek live tools")} aria-expanded={peekOpen} onClick={onPeek}><Icon name="tools"/></button>}<button data-message-search-trigger title={uiText("Search conversation · {0} F",[isClientMac()?'⌘':uiText("Ctrl")])} aria-label={uiText("Search conversation")} aria-expanded={search} onClick={onSearch}><Icon name="search"/></button>{onFiles&&<button title={uiText("Private files and history")} aria-label={uiText("Private files and history")} onClick={onFiles}><Icon name="file-text"/></button>}<span className="message-action-divider"/><button title={uiText("Conversation settings")} aria-label={uiText("Conversation settings")} aria-expanded={settings} onClick={onSettings}><Icon name="settings-gear"/></button><button title={isZh?'打开工作台':'Open Workbench'} aria-label={isZh?'打开工作台':'Open Workbench'} onClick={onWorkspace}><Icon name="agent-conversation"/></button></div>
  </header>
}
export function MessageProfile({employee,store,onClose,onWorkspace}:{employee:StoredSession;store?:Store;onClose:()=>void;onWorkspace:()=>void;onEdit?:()=>void}){
 return <Suspense fallback={null}><EmployeeProfile key={employee.id} employee={employee} store={store} onBack={onClose} onWorkspace={onWorkspace} workspace/></Suspense>
}
