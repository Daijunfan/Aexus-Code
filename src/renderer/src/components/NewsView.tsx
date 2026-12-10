import {ChannelAvatar,ChannelSocialContext,channelPlatform,formatChannelAuthor} from './ChannelAvatar'
import {GroupAvatar} from './GroupAvatar'
import '../styles/message-send.css'
import '../styles/messages.css'
import {formatMessageClock,formatMessageDateTime,formatShortMonthDay} from '../message-time'
import {conversationCategories,inCategory,isChannelCategory,type CategoryEntry,type SocialElement} from '../../../shared/message-categories'
import {ConversationFolders} from './ConversationFolders'
import {useCatalog} from './useCatalog'
import {useSortableList} from '../chat/useSortableList'
import {handleTelegramRippleClick,handleTelegramRipplePointerDown} from '../chat/telegramRipple'
import {playMessageMotion} from '../chat/surfaceMotion'
import {mergeOrder,orderedKeys,pinnedFirst} from '../../../shared/messenger-order'
import {MessageWallpaper,wallpaperColors,wallpaperIsDark} from '../chat/MessageWallpaper'
import {translate as uiText,useI18n} from '../i18n'
import {useMessengerActions,useMessengerDirectory,useMessengerMeta,type MessengerActions,type MessengerMeta} from './useMessenger'
import {MessageMenu,messageContextAnchor} from './MessageMenu'
import {hasVisibleModalDialog} from './TeamViews'
import {conversationKey,plainMessagePreview,type ConversationFolder,type ConversationPreferences} from '../../../shared/messenger'
import {lazy,memo,Suspense,useCallback,useEffect,useMemo,useRef,useState,type MouseEvent as ReactMouseEvent,type ReactNode} from 'react'
import {defaultRangeExtractor,useVirtualizer} from '@tanstack/react-virtual'
import type {Session,Store,StoredSession} from '../../../shared/types'
import type {ChatGroupView} from '../../../shared/chat-groups'
import {api} from '../api'
import {Icon} from './Icon'
import type {ChannelView} from '../../../shared/channels'
import type {CloudHost} from '../../../shared/remote'
import type {StorageLocationSummary} from '../../../shared/storage-migration'
import {openHubQuickPeek,registerHubContextActions} from '../navigation/hubActivityStore'
import {openHubEntity} from '../navigation/hubRouter'
import {clientModSymbol,isImeComposing,isPrimaryModEvent} from '../utils/clientPlatform'

const ChannelSourcesDialog=lazy(()=>import('./ChannelSourcesDialog').then(m=>({default:m.ChannelSourcesDialog})))
const ConversationFolderEditor=lazy(()=>import('./CategoryEditor').then(m=>({default:m.ConversationFolderEditor})))
const ConversationCategoryMembership=lazy(()=>import('./CategoryEditor').then(m=>({default:m.ConversationCategoryMembership})))
const GroupEditor=lazy(()=>import('./GroupEditor').then(m=>({default:m.GroupEditor})))
const StorageMigrationModal=lazy(()=>import('./StorageMigrationModal').then(m=>({default:m.StorageMigrationModal})))

const NEWS_SIDEBAR_COLLAPSED_KEY='aexus.news.sidebarCollapsed'
const NEWS_DIRECTORY_STORAGE_PREFIX='aexus-bot-news-directory-'
const EMPTY_PREFS:ConversationPreferences={}
const EMPTY_BOT_CHANNELS:ChatGroupView[]=[]
const EMPTY_SESSIONS:Session[]=[]
const SIDEBAR_VIRTUALIZE_THRESHOLD=24

const dateLabel=(value:number|null)=>{if(!value)return '';const date=new Date(value);return date.toDateString()===new Date().toDateString()?formatMessageClock(value):formatShortMonthDay(date)}
const compactUnreadLabel=(count:number)=>count>=1000?`${(count/1000).toFixed(count>=10000?0:1).replace(/\.0$/,'')}K`:String(count)

type NewsEntry=
  |{kind:'bot-channel';id:string;key:string;at:number;group:ChatGroupView}
  |{kind:'source';id:string;key:string;channelId:string;platform:string;enabled:boolean;source:SocialElement;at:number;channel:ChannelView}
  |{kind:'channel';id:string;key:string;platform:ChannelView['kind'];sourceCount:number;at:number;channel:ChannelView}

const toCategoryEntry=(entry:NewsEntry):CategoryEntry=>entry.kind==='bot-channel'
  ?{key:entry.key,kind:'group',chatKind:'channel'}
  :entry.kind==='source'
    ?{key:entry.key,kind:'source',platform:entry.platform,enabled:entry.enabled,channelId:entry.channelId}
    :{key:entry.key,kind:'channel',platform:entry.platform,sourceCount:entry.sourceCount}

type NewsRowProps={
  active:boolean
  entry:NewsEntry
  store:Store
  activeGroupMembers?:StoredSession[]
  prefs:ConversationPreferences
  current:boolean
  archiveScope:boolean
  language:string
  onRowClick:(entry:NewsEntry,prefs:ConversationPreferences)=>void
  onContext:(event:ReactMouseEvent<HTMLDivElement>,key:string)=>void
  onRestore:(key:string)=>void
  onMenu:(button:HTMLButtonElement,key:string)=>void
  rowRef?:(node:Element|null)=>void
  dataIndex?:number
}

const NewsChannelRow=memo(function NewsChannelRow({
  entry,store,activeGroupMembers,prefs,current,archiveScope,onRowClick,onContext,onRestore,onMenu,rowRef,dataIndex,
}:NewsRowProps){
  if(entry.kind==='bot-channel'){
    const group=entry.group
    const timestamp=group.lastMessage?.createdAt??null
    const title=group.name
    const unread=!!prefs.unread||group.unread
    const thinkingList=activeGroupMembers??[]
    const snippet=thinkingList.length>0
      ?<><span className="message-typing" aria-hidden="true"><i/><i/><i/></span>{thinkingList.length===1?uiText('{0} is working',[thinkingList[0].title]):uiText('{0} working',[thinkingList.length])}</>
      :group.lastMessage
        ?<><b className="message-snippet-author">{group.lastMessage.author?.kind==='operator'?uiText('You'):group.lastMessage.authorName}: </b>{group.lastMessage.removed?uiText('Message withdrawn'):plainMessagePreview(group.lastMessage.text)}</>
        :<>{uiText(group.members.length===1?'{0} publisher':'{0} publishers',[group.members.length])}</>
    const rowHint=`${uiText('Channel')} · ${uiText(group.members.length===1?'{0} publisher':'{0} publishers',[group.members.length])}`

    return <div ref={rowRef} data-index={dataIndex} role="listitem" className="message-contact-wrap" data-sort-key={entry.key} data-conversation-key={entry.key} data-selected={current?'true':undefined} data-has-menu="true" onContextMenu={event=>onContext(event,entry.key)}>
      <button data-sort-start aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" aria-description={uiText('Drag to reorder. On touch screens, hold before dragging.')} title={rowHint} className={`message-contact message-group-contact message-channel-contact${current?' selected':''}`} data-chat={group.id} data-chat-kind="channel" data-unread={unread||undefined} aria-label={uiText('Open channel {0}',[title])} aria-current={current?'true':undefined} onClick={()=>onRowClick(entry,prefs)}>
        <GroupAvatar group={group} store={store}/>
        <span className="message-contact-content">
          <span className="message-contact-line">
            <strong>{title}</strong>
            {prefs.pinned&&<Icon name="pinned"/>}
            <time dateTime={timestamp?new Date(timestamp).toISOString():undefined} title={timestamp?formatMessageDateTime(timestamp,true):undefined}>{dateLabel(timestamp)}</time>
          </span>
          <span className="message-contact-line message-contact-preview">
            <span className={`message-snippet${thinkingList.length>0?' working':''}`}>{snippet}</span>
            {unread&&<i className="message-unread-dot message-unread-badge" aria-label={uiText('Unread channel posts')}>{uiText('Unread')}</i>}
          </span>
        </span>
      </button>
      {archiveScope&&<button className="message-restore-conversation" aria-label={uiText('Restore {0}',[title])} title={uiText('Move to inbox')} onClick={()=>onRestore(entry.key)}><Icon name="discard"/><span>{uiText('Restore')}</span></button>}
      <button className="message-row-menu" aria-label={uiText('Actions for {0}',[title])} onClick={event=>onMenu(event.currentTarget,entry.key)}><Icon name="ellipsis"/></button>
    </div>
  }

  const source=entry.kind==='source'?entry.source:undefined
  const channel=entry.channel
  const timestamp=Math.max(channel.lastPost?.publishedAt??0,channel.lastMessage?.createdAt??0)||null
  const title=channel.name
  const unreadCount=channel.unreadCount??0
  const unread=!!prefs.unread||unreadCount>0
  const lastPostWithText=channel.lastPost as (typeof channel.lastPost&{body?:string;excerpt?:string})|undefined
  const lastPostSnippet=plainMessagePreview(lastPostWithText?.title||'')||plainMessagePreview(lastPostWithText?.body||'')||plainMessagePreview(lastPostWithText?.excerpt||'')||uiText('New article')
  const snippet=channel.lastMessage&&channel.lastMessage.createdAt>=(channel.lastPost?.publishedAt??0)
    ?<><b className="message-snippet-author">{channel.lastMessage.author?.kind==='operator'?uiText('You'):channel.lastMessage.authorName}: </b>{plainMessagePreview(channel.lastMessage.text)}</>
    :channel.lastPost
      ?<>{channel.lastPost.sourceName&&channel.lastPost.sourceName!==channel.name&&<b className="message-snippet-author">{channel.kind==='custom'?channel.lastPost.sourceName:formatChannelAuthor(channel.kind,channel.lastPost.sourceName)}: </b>}{lastPostSnippet}</>
      :source
        ?<>{channelPlatform(source.platform)} · {source.locator}</>
        :<>{uiText(channel.kind==='reddit'?'{0} sources':channel.sourceCount===1?'{0} author':'{0} authors',[channel.sourceCount])}{channel.postCount>0?` · ${uiText(channel.postCount===1?'{0} post':'{0} posts',[channel.postCount])}`:''}</>
  const rowHint=source
    ?`${channelPlatform(source.platform)} · ${source.locator}`
    :`${uiText('Channel')} · ${uiText(channel.kind==='reddit'?'{0} sources':channel.sourceCount===1?'{0} author':'{0} authors',[channel.sourceCount])}`

  return <div ref={rowRef} data-index={dataIndex} role="listitem" className="message-contact-wrap" data-sort-key={entry.key} data-conversation-key={entry.key} data-selected={current?'true':undefined} data-has-menu="true" onContextMenu={event=>onContext(event,entry.key)}>
    <button data-sort-start aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown" aria-description={uiText('Drag to reorder. On touch screens, hold before dragging.')} title={rowHint} className={`message-contact${current?' selected':''}`} data-channel={source?undefined:channel.id} data-parent-channel={source?channel.id:undefined} data-source={source?.id} data-unread={unread||undefined} aria-label={uiText('Open channel {0}',[title])} aria-current={current?'true':undefined} onClick={()=>onRowClick(entry,prefs)}>
      <ChannelAvatar kind={channel.kind} avatar={channel.avatar} name={channel.name} social={!!source}/>
      <span className="message-contact-content">
        <span className="message-contact-line">
          <strong>{title}</strong>
          {prefs.pinned&&<Icon name="pinned"/>}
          <time dateTime={timestamp?new Date(timestamp).toISOString():undefined} title={timestamp?formatMessageDateTime(timestamp,true):undefined}>{dateLabel(timestamp)}</time>
        </span>
        <span className="message-contact-line message-contact-preview">
          <span className="message-snippet">{snippet}</span>
          {unread&&<i className="message-unread-dot message-unread-badge" data-unread-count={unreadCount>0?unreadCount:undefined} aria-label={unreadCount>0?uiText(unreadCount===1?'{0} unread update':'{0} unread updates',[unreadCount]):uiText('Unread reminder')}>{unreadCount>0?compactUnreadLabel(unreadCount):uiText('Unread')}</i>}
        </span>
      </span>
    </button>
    {archiveScope&&<button className="message-restore-conversation" aria-label={uiText('Restore {0}',[title])} title={uiText('Move to inbox')} onClick={()=>onRestore(entry.key)}><Icon name="discard"/><span>{uiText('Restore')}</span></button>}
    <button className="message-row-menu" aria-label={uiText('Actions for {0}',[title])} onClick={event=>onMenu(event.currentTarget,entry.key)}><Icon name="ellipsis"/></button>
  </div>
},(prev,next)=>{
  if(!prev.active&&!next.active)return true
  if(prev.active!==next.active||prev.current!==next.current||prev.prefs!==next.prefs||prev.archiveScope!==next.archiveScope||prev.language!==next.language||prev.dataIndex!==next.dataIndex||prev.rowRef!==next.rowRef)return false
  if(prev.entry.kind!==next.entry.kind||prev.entry.key!==next.entry.key||prev.entry.at!==next.entry.at)return false
  if(prev.entry.kind==='bot-channel'&&next.entry.kind==='bot-channel'){
    const prevMembers=prev.activeGroupMembers,nextMembers=next.activeGroupMembers
    const sameMembers=prevMembers===nextMembers||(!!prevMembers&&!!nextMembers&&prevMembers.length===nextMembers.length&&prevMembers.every((m,i)=>m===nextMembers[i]))
    return prev.entry.group===next.entry.group&&sameMembers&&prev.store.avatarCatalog===next.store.avatarCatalog&&prev.store.sessions===next.store.sessions
  }
  if(prev.entry.kind==='channel'&&next.entry.kind==='channel')return prev.entry.channel===next.entry.channel
  if(prev.entry.kind==='source'&&next.entry.kind==='source')return prev.entry.source===next.entry.source&&prev.entry.channel.unreadCount===next.entry.channel.unreadCount&&prev.entry.channel.lastPost===next.entry.channel.lastPost
  return false
})

type Props={
  active?:boolean
  autoSelectChannel?:boolean
  store:Store
  sessions?:Session[]
  channels:ChannelView[]
  botChannels?:ChatGroupView[]
  channelId?:string
  sourceId?:string
  chatId?:string
  onChannel:(id:string,sourceId?:string)=>void|Promise<unknown>
  onBotChannel?:(id:string)=>void|Promise<unknown>
  onRefresh?:()=>void
  children?:ReactNode
}

type InnerProps=Props&{language:string;actions:MessengerActions;meta:MessengerMeta}

const NewsViewInner=memo(function NewsViewInner({
  active=true,autoSelectChannel=true,language,actions,meta,store,sessions=EMPTY_SESSIONS,channels,botChannels=EMPTY_BOT_CHANNELS,channelId,sourceId,chatId,onChannel,onBotChannel,onRefresh,children,
}:InnerProps){
  const isZh=language==='zh-CN'
  const stageRef=useRef<HTMLDivElement>(null)
  const search=useRef<HTMLInputElement>(null)
  const [sidebarCollapsed,setSidebarCollapsed]=useState<boolean>(()=>{try{return typeof localStorage!=='undefined'&&localStorage.getItem(NEWS_SIDEBAR_COLLAPSED_KEY)==='1'}catch{return false}})
  const {directory,updateDirectory:patchDirectory}=useMessengerDirectory(NEWS_DIRECTORY_STORAGE_PREFIX)
  const {scope,categoryId,query}=directory
  const [unreadOnly,setUnreadOnly]=useState(false)
  const [folderEditor,setFolderEditor]=useState<'new'|{initialKey:string}|ConversationFolder|null>(null)
  const [organizeKey,setOrganizeKey]=useState<string|null>(null)
  const [channelManager,setChannelManager]=useState<{channelId?:string;initialSection?:'settings'|'deployment'|'connection'|'create'}|null>(null)
  const [newBotChannelOpen,setNewBotChannelOpen]=useState(false)
  const [editingBotChannel,setEditingBotChannel]=useState<ChatGroupView|null>(null)
  const [migratingTarget,setMigratingTarget]=useState<{entityKind:'channel'|'bot-channel';entityId:string;entityName:string;expectedRevision?:number;current:StorageLocationSummary}|null>(null)
  const [addMenu,setAddMenu]=useState<{x:number;y:number}|null>(null)
  const [listMenu,setListMenu]=useState<{x:number;y:number}|null>(null)
  const [context,setContext]=useState<ReturnType<typeof messageContextAnchor>&{key:string;owner:HTMLElement|null}|null>(null)
  const [error,setError]=useState('')
  const chooseScope=useCallback((next:'all'|'favorites'|'archive')=>{patchDirectory({scope:next,categoryId:undefined});setListMenu(null)},[patchDirectory])
  const chooseCategory=useCallback((id?:string)=>{patchDirectory({scope:'all',categoryId:id});setListMenu(null)},[patchDirectory])
  const chooseAllCategory=useCallback(()=>chooseCategory(undefined),[chooseCategory])
  const openCreateCategory=useCallback(()=>setFolderEditor('new'),[])

  const activeKey=chatId?conversationKey('group',chatId):channelId?(sourceId?'source:'+sourceId:conversationKey('channel',channelId)):''
  const hasSelection=Boolean(channelId||chatId)

  const toggleSidebar=useCallback((force?:boolean)=>{
    setSidebarCollapsed(prev=>{
      const next=typeof force==='boolean'?force:!prev
      if(next===prev)return prev
      try{localStorage.setItem(NEWS_SIDEBAR_COLLAPSED_KEY,next?'1':'0')}catch{}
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
    if(!active&&wasActive){
      setAddMenu(null);setListMenu(null);setContext(null);setFolderEditor(null);setOrganizeKey(null);setChannelManager(null);setNewBotChannelOpen(false);setEditingBotChannel(null);setMigratingTarget(null)
    }
  },[active])

  const {value:social,ready:socialReady,error:socialError,refresh:refreshSocial}=useCatalog<SocialElement>('messenger.social',true,event=>event.channel==='channel:changed',80,{includeDisabled:true},active)
  const socialContextValue=useMemo(()=>({value:social,ready:socialReady}),[social,socialReady])
  const hasRemoteEntries=useMemo(()=>botChannels.some(g=>g.storage?.kind==='remote')||channels.some(c=>c.storage?.kind==='remote'),[botChannels,channels])
  const {value:hosts}=useCatalog<CloudHost>('host.list',hasRemoteEntries,event=>event.channel==='store:changed'||event.channel==='hosts:changed',120,undefined,active)
  const hostNameById=useMemo(()=>new Map(hosts.map(h=>[h.id,h.name])),[hosts])

  const groupThinking=useMemo(()=>{
    const map=new Map<string,StoredSession[]>()
    for(const session of sessions){
      if(!(session.busy||session.acknowledging)||session.approvals?.length)continue
      const cardId=session.cardId??session.id
      const card=store.sessions.find(item=>item.id===cardId&&!item.deleting)
      if(!card)continue
      const chat=session.currentTask?.chat
      if(chat&&'groupId' in chat){
        const list=map.get(chat.groupId)??[]
        if(!list.some(item=>item.id===card.id))list.push(card)
        map.set(chat.groupId,list)
      }else{
        for(const group of botChannels){
          if(group.members.some(m=>m.id===card.id)){
            const list=map.get(group.id)??[]
            if(!list.some(item=>item.id===card.id))list.push(card)
            map.set(group.id,list)
          }
        }
      }
    }
    return map
  },[sessions,store.sessions,botChannels])

  const preferences=(key:string)=>meta.state.conversations[key]??EMPTY_PREFS
  const update=useCallback((keys:string[],patch:ConversationPreferences)=>{
    void actions.conversations(keys,patch).then(ok=>{
      if(ok){
        setContext(null)
        if(patch.pinned===true)requestAnimationFrame(()=>contacts.current?.scrollTo({top:0,behavior:'instant'}))
      }
    })
  },[actions.conversations])

  const markChannelRead=async(id:string,sid?:string)=>{
    setContext(null)
    try{
      const result=await api.call<{acknowledged:boolean;reason?:string}>('channel.acknowledge',{id,all:true,...(sid?{sourceId:sid}:{})})
      if(!result.acknowledged)throw Error(uiText('Activate this window before marking messages as read.'))
      setError('')
      onRefresh?.()
    }catch(cause){
      setError((cause as Error).message)
    }
  }

  const catalog=useMemo<NewsEntry[]>(()=>{
    const botRows:NewsEntry[]=botChannels.map(group=>({
      kind:'bot-channel' as const,
      id:group.id,
      key:conversationKey('group',group.id),
      at:group.lastMessage?.createdAt??group.createdAt,
      group,
    }))
    const socialRows:NewsEntry[]=social
      .filter(source=>!['youtube','x','telegram','zhihu','linkedin','reddit'].includes(source.platform)&&channels.some(channel=>channel.id===source.channelId))
      .map(source=>({
        kind:'source' as const,
        id:source.id,
        key:'source:'+source.id,
        channelId:source.channelId,
        platform:source.platform,
        enabled:source.enabled,
        source,
        at:source.lastPost?.publishedAt??source.createdAt,
        channel:{
          ...channels.find(channel=>channel.id===source.channelId)!,
          name:source.name,
          kind:source.platform,
          sourceCount:1,
          avatar:source.avatar,
          lastMessage:undefined,
          lastPost:source.lastPost,
          unreadCount:source.unreadCount,
          firstUnread:source.firstUnread,
        },
      }))
    const channelRows:NewsEntry[]=channels.map(channel=>({
      kind:'channel' as const,
      id:channel.id,
      key:conversationKey('channel',channel.id),
      platform:channel.kind,
      sourceCount:channel.sourceCount,
      at:Math.max(channel.lastPost?.publishedAt??0,channel.lastMessage?.createdAt??0,channel.createdAt),
      channel,
    }))
    return [...botRows,...socialRows,...channelRows].sort(
      (a,b)=>Number(!!meta.state.conversations[b.key]?.pinned)-Number(!!meta.state.conversations[a.key]?.pinned)||b.at-a.at||a.id.localeCompare(b.id),
    )
  },[botChannels,social,channels,meta.state.conversations])

  const botChannelKeys=useMemo(()=>new Set(botChannels.map(group=>conversationKey('group',group.id))),[botChannels])
  const folders=useMemo(()=>(meta.state.categories??conversationCategories(meta.state.folders)).filter(folder=>isChannelCategory(folder,botChannelKeys)),[meta.state.categories,meta.state.folders,botChannelKeys])
  const activeFolder=scope==='all'?folders.find(folder=>folder.id===categoryId):undefined
  const allInbox=scope==='all'&&!activeFolder
  useEffect(()=>{if(meta.ready&&categoryId&&!folders.some(folder=>folder.id===categoryId))patchDirectory({categoryId:undefined,scope:'all'})},[meta.ready,categoryId,folders,patchDirectory])

  const archived=useMemo(()=>catalog.filter(entry=>meta.state.conversations[entry.key]?.archived),[catalog,meta.state.conversations])
  useEffect(()=>{if(meta.ready&&scope==='archive'&&!archived.length)patchDirectory({scope:'all'})},[meta.ready,scope,archived.length,patchDirectory])
  useEffect(()=>{if(scope==='archive'&&unreadOnly)setUnreadOnly(false)},[scope,unreadOnly])

  const categoryUnread=useMemo(()=>{
    const unreadKeys=new Set<string>()
    for(const entry of catalog){
      const prefs=meta.state.conversations[entry.key]
      if(prefs?.archived)continue
      if(entry.kind==='bot-channel'){
        if(prefs?.unread||entry.group.unread)unreadKeys.add(entry.key)
      }else if(prefs?.unread||(entry.channel.unreadCount??0)>0){
        unreadKeys.add(entry.key)
      }
    }
    const counts:Record<string,number>={}
    for(const folder of folders){
      let total=0
      for(const entry of catalog){
        if(unreadKeys.has(entry.key)&&inCategory(folder,toCategoryEntry(entry)))total++
      }
      counts[folder.id]=total
    }
    return {all:unreadKeys.size,counts,unreadKeys}
  },[catalog,folders,meta.state.conversations])
  const unreadKeys=categoryUnread.unreadKeys

  const needle=query.trim().toLocaleLowerCase()
  const searchHaystackByKey=useMemo(()=>{
    const map=new Map<string,string>()
    for(const entry of catalog){
      const raw=entry.kind==='bot-channel'
        ?[entry.group.name,entry.group.lastMessage?.text,entry.group.lastMessage?.authorName,...entry.group.members.map(m=>m.title)].filter(Boolean).join(' ')
        :[
          entry.channel.name,
          entry.channel.lastPost?.title,
          entry.channel.lastPost?.sourceName,
          entry.channel.lastMessage?.text,
          entry.channel.lastMessage?.authorName,
          ...(entry.kind==='source'?[entry.source.locator,entry.source.platform]:[]),
        ].filter(Boolean).join(' ')
      map.set(entry.key,raw.toLocaleLowerCase())
    }
    return map
  },[catalog])

  const orderingScope=activeFolder?.id??`news:${scope}`
  const savedOrder=meta.state.orders?.[orderingScope]??[]
  const byKey=useMemo(()=>new Map(catalog.map(entry=>[entry.key,entry])),[catalog])
  const orderingKeys=useMemo(()=>pinnedFirst(
    orderedKeys(
      catalog
        .filter(entry=>(scope==='archive'?meta.state.conversations[entry.key]?.archived:scope==='favorites'?!meta.state.conversations[entry.key]?.archived&&meta.state.conversations[entry.key]?.favorite:activeFolder?true:!meta.state.conversations[entry.key]?.archived)&&(!activeFolder||inCategory(activeFolder,toCategoryEntry(entry))))
        .map(entry=>entry.key),
      savedOrder,
    ),
    key=>!!meta.state.conversations[key]?.pinned,
  ),[catalog,scope,activeFolder,savedOrder,meta.state.conversations])
  const activeUnreadCount=scope==='archive'?0:activeFolder?(categoryUnread.counts[activeFolder.id]??0):scope==='favorites'?orderingKeys.filter(key=>unreadKeys.has(key)).length:categoryUnread.all

  const visibleEntries=useMemo(()=>orderingKeys.map(key=>byKey.get(key)!).filter(entry=>{
    if(!entry)return false
    if(unreadOnly&&scope!=='archive'&&!unreadKeys.has(entry.key))return false
    if(!needle)return true
    return Boolean(searchHaystackByKey.get(entry.key)?.includes(needle))
  }),[orderingKeys,byKey,unreadOnly,scope,unreadKeys,needle,searchHaystackByKey])

  const entryKeys=useMemo(()=>visibleEntries.map(entry=>entry.key),[visibleEntries])
  const sortIdentity=useMemo(()=>orderingScope+'\n'+needle+'\n'+(unreadOnly?'unread':'all')+'\n'+orderingKeys.filter(key=>preferences(key).pinned).join('\n'),[orderingScope,needle,unreadOnly,orderingKeys,meta.state.conversations])
  const sorting=useSortableList({
    keys:entryKeys,
    identity:sortIdentity,
    axis:'y',
    disabled:!active||!meta.ready||unreadOnly||!!context||!!listMenu||!!addMenu||!!folderEditor||!!organizeKey||!!channelManager||newBotChannelOpen||!!editingBotChannel||!!migratingTarget,
    animate:active&&meta.ready,
    label:key=>{
      const e=byKey.get(key)
      return e?.kind==='bot-channel'?e.group.name:e?.channel.name??key
    },
    save:order=>actions.reorder(orderingScope,pinnedFirst(mergeOrder(orderingKeys,order),key=>!!preferences(key).pinned),savedOrder),
  })
  const contacts=sorting.root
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

  const rowHandlersRef=useRef({onChannel,onBotChannel,conversations:actions.conversations})
  rowHandlersRef.current={onChannel,onBotChannel,conversations:actions.conversations}
  const handleRowClick=useCallback((entry:NewsEntry,prefs:ConversationPreferences)=>{
    if(prefs.unread)void rowHandlersRef.current.conversations([entry.key],{unread:false})
    if(entry.kind==='bot-channel'){
      void rowHandlersRef.current.onBotChannel?.(entry.group.id)
      return
    }
    void rowHandlersRef.current.onChannel(entry.channel.id,entry.kind==='source'?entry.source.id:undefined)
  },[])
  const handleRowContext=useCallback((event:ReactMouseEvent<HTMLDivElement>,key:string)=>{
    event.preventDefault()
    setContext({...messageContextAnchor(event),key,owner:event.currentTarget})
  },[])
  const handleRowRestore=useCallback((key:string)=>{update([key],{archived:false})},[update])
  const handleRowMenu=useCallback((button:HTMLButtonElement,key:string)=>{
    const box=button.getBoundingClientRect()
    setContext({key,x:box.right+4,y:box.bottom+4,originX:box.right,originY:box.bottom,owner:button.closest<HTMLElement>('.message-contact-wrap')})
  },[])

  const displayEntriesRef=useRef(displayEntries);displayEntriesRef.current=displayEntries
  const conversationsPrefsRef=useRef(meta.state.conversations);conversationsPrefsRef.current=meta.state.conversations

  const userBackedRef=useRef(false)
  const prevSelectionRef=useRef(hasSelection)
  useEffect(()=>{
    if(!active){
      userBackedRef.current=false
    }else if(prevSelectionRef.current&&!hasSelection){
      userBackedRef.current=true
    }else if(hasSelection){
      userBackedRef.current=false
    }
    prevSelectionRef.current=hasSelection
  },[active,hasSelection])

  useEffect(()=>{
    if(!active||!autoSelectChannel||hasSelection||userBackedRef.current||(!channels.length&&!botChannels.length)||channelManager||newBotChannelOpen||hasVisibleModalDialog())return
    const first=displayEntries[0]
    if(first?.kind==='bot-channel'){
      void onBotChannel?.(first.group.id)
    }else if(first?.kind==='channel'){
      void onChannel(first.channel.id)
    }else if(first?.kind==='source'){
      void onChannel(first.channel.id,first.source.id)
    }else if(botChannels[0]){
      void onBotChannel?.(botChannels[0].id)
    }else if(channels[0]){
      void onChannel(channels[0].id)
    }
  },[active,autoSelectChannel,hasSelection,channels,botChannels,displayEntries,channelManager,newBotChannelOpen,onChannel,onBotChannel])

  useEffect(()=>{
    if(!active)return
    const mod=clientModSymbol()
    return registerHubContextActions('news-shell',[
      {
        id:'news:toggle-unread',
        title:unreadOnly?(isZh?'显示全部频道':'Show all channels'):(isZh?'仅看未读频道':'Filter unread channels'),
        icon:'mail',
        badge:unreadKeys.size>0?compactUnreadLabel(unreadKeys.size):'Channels',
        keywords:'unread channels news filter 未读 筛选 频道',
        run:()=>setUnreadOnly(v=>!v),
      },
      {
        id:'news:toggle-sidebar',
        title:sidebarCollapsed?(isZh?'展开频道侧边栏':'Expand Channels sidebar'):(isZh?'收起频道侧边栏':'Collapse Channels sidebar'),
        icon:sidebarCollapsed?'layout-sidebar-left':'layout-sidebar-left-off',
        shortcut:`${mod}\\`,
        badge:'Channels',
        keywords:'sidebar collapse zen wide 侧边栏 折叠 沉浸',
        run:()=>toggleSidebar(),
      },
      {
        id:'news:new-bot-channel',
        title:isZh?'新建 AI 员工频道':'New Bot channel',
        icon:'megaphone',
        badge:'Channels',
        keywords:'new bot channel publisher 新建 频道 发布员',
        run:()=>setNewBotChannelOpen(true),
      },
      {
        id:'news:manage-subscriptions',
        title:isZh?'添加或管理外部频道订阅':'Add / Manage external channels & sources',
        icon:'add',
        badge:'Channels',
        keywords:'channels rss telegram youtube x reddit zhihu 频道 订阅',
        run:()=>setChannelManager({}),
      },
    ])
  },[active,unreadOnly,sidebarCollapsed,unreadKeys.size,isZh,toggleSidebar])

  useEffect(()=>{
    if(!active)return
    const onKeyDown=(event:KeyboardEvent)=>{
      if(event.defaultPrevented||isImeComposing(event))return
      if(isPrimaryModEvent(event)&&!event.shiftKey&&event.key==='\\'){
        if(hasVisibleModalDialog())return
        event.preventDefault()
        toggleSidebar()
        return
      }
      if(!event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return
      if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return
      const target=event.target instanceof HTMLElement?event.target:null
      if(!target||target.closest('[data-sort-start]')||target.closest('input, textarea, select, [contenteditable="true"], [aria-modal="true"], .messenger-menu')||hasVisibleModalDialog())return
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
  },[active,activeKey,handleRowClick,toggleSidebar])

  const renderChannelRow=(entry:NewsEntry,rowRef?:(node:Element|null)=>void,dataIndex?:number)=>{
    return <NewsChannelRow
      key={entry.key}
      active={active}
      entry={entry}
      store={store}
      activeGroupMembers={entry.kind==='bot-channel'?groupThinking.get(entry.group.id):undefined}
      prefs={preferences(entry.key)}
      current={activeKey===entry.key}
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

  const totalChannels=botChannels.length+channels.length
  const contextEntry=context?byKey.get(context.key):undefined
  const domShellTheme=typeof document!=='undefined'?document.documentElement.dataset.shellTheme:undefined
  const msgThemeDark=domShellTheme==='dark'||store.preferences?.shellTheme==='dark'||(domShellTheme!=='light'&&['default','black','space','midnight','sage'].includes(store.preferences?.viewAppearance?.news?.theme??store.preferences?.theme??''))
  const wp=store.preferences?.messageWallpaper
  const wallpaperPalette=wallpaperColors(wp,msgThemeDark)
  const customWpDark=wallpaperIsDark(wallpaperPalette,msgThemeDark)
  const resetOrder=(key:string)=>{setListMenu(null);void actions.reorder(key,null,meta.state.orders?.[key]??[])}

  return <ChannelSocialContext.Provider value={socialContextValue}>
    <div className={`message-view news-view${hasSelection?' has-conversation':''}${sidebarCollapsed?' is-sidebar-collapsed':''}`} hidden={!active} inert={!active} data-view-frozen={!active?'true':undefined} style={!active?{contain:'layout style paint'}:undefined} data-wallpaper-tone={wallpaperPalette.length?(customWpDark?'dark':'light'):undefined}>
      <MessageWallpaper settings={wp} dark={msgThemeDark}/>
      <aside className="message-sidebar" aria-label={isZh?'频道':'Channels'} onPointerDownCapture={event=>handleTelegramRipplePointerDown(event,'.message-contact, .message-archive-entry')} onClickCapture={event=>handleTelegramRippleClick(event,'.message-contact, .message-archive-entry')}>
        <header className="message-list-heading">
          <div className="message-heading-copy" style={{paddingLeft:4}}>
            <h1 title={`${isZh?'频道':'Channels'} · ${totalChannels}`}>
              <span className="message-heading-title">{isZh?'频道':'Channels'}</span>
              <span className="message-heading-count">{totalChannels}</span>
            </h1>
          </div>
          <button type="button" onClick={()=>openHubQuickPeek({ref:{kind:'library',section:'saved-clips',title:isZh?'已收藏情报 · Saved Clips':'Saved Clips'}})} aria-label={uiText('Saved messages')} title={isZh?'已收藏情报 · Saved Clips':'Saved Clips (Library)'}><Icon name="bookmark"/></button>
          <button type="button" aria-label={isZh?'添加频道':'Add channel'} title={isZh?'新建或添加频道':'Add / Create Channel'} aria-expanded={!!addMenu} onClick={event=>{const box=event.currentTarget.getBoundingClientRect();setAddMenu(addMenu?null:{x:box.right-220,y:box.bottom+6})}}><Icon name="add"/></button>
          <button type="button" className="message-directory-settings" aria-label={isZh?'频道列表选项':'Channels list options'} title={isZh?'频道选项':'Channels options'} aria-expanded={!!listMenu} onClick={event=>{const box=event.currentTarget.getBoundingClientRect();setListMenu(listMenu?null:{x:box.right-240,y:box.bottom+6})}}><Icon name="settings-gear"/></button>
        </header>

        <label className="message-search">
          <Icon name="search"/>
          <input
            ref={search}
            aria-label={isZh?'搜索频道与订阅源':'Search channels'}
            placeholder={isZh?'搜索频道…':'Search channels…'}
            value={query}
            onChange={event=>patchDirectory({query:event.target.value})}
            onKeyDown={event=>{
              if(isImeComposing(event))return
              if(event.key==='Enter'&&query.trim()&&displayEntries.length){
                event.preventDefault()
                const firstEntry=displayEntries[0]
                handleRowClick(firstEntry,preferences(firstEntry.key))
              }else if(event.key==='Escape'){
                event.preventDefault()
                if(query)patchDirectory({query:''})
                else if(unreadOnly)setUnreadOnly(false)
                else search.current?.blur()
              }
            }}
          />
          {query&&<button type="button" aria-label={uiText('Clear search')} onClick={event=>{event.preventDefault();patchDirectory({query:''});search.current?.focus()}}><Icon name="close"/></button>}
          {scope!=='archive'&&(activeUnreadCount>0||unreadOnly)&&<button type="button" className="message-unread-filter" data-unread-filter="true" aria-pressed={unreadOnly} aria-label={isZh?'仅看未读频道':'Filter unread channels'} title={isZh?'仅看未读频道':'Filter unread channels'} onClick={event=>{event.preventDefault();event.stopPropagation();setUnreadOnly(v=>!v)}}><i className="message-unread-filter-dot" aria-hidden="true"/><span>{unreadOnly?(activeUnreadCount>0?`${isZh?'未读':'Unread'} ${compactUnreadLabel(activeUnreadCount)}`:(isZh?'未读':'Unread')):compactUnreadLabel(activeUnreadCount)}</span></button>}
        </label>

        <ConversationFolders
          folders={folders}
          selectedId={activeFolder?.id}
          allSelected={allInbox}
          allUnread={categoryUnread.all}
          unreadCounts={categoryUnread.counts}
          orderScope="news:categories"
          idPrefix="news-folder"
          allLabel={uiText('All channels')}
          groupLabel={uiText('Channel categories')}
          onSelect={chooseCategory}
          onAll={chooseAllCategory}
          onCreate={openCreateCategory}
          onEdit={setFolderEditor}
        />

        {scope==='archive'
          ?<div className="message-archive-heading"><button type="button" aria-label={uiText('Back to inbox')} onClick={()=>chooseScope('all')}><Icon name="arrow-left"/></button><span><strong>{isZh?'已归档频道':'Archived channels'}</strong><small>{isZh?'恢复频道至频道列表':'Restore any channel to Channels'}</small></span><b>{archived.length}</b></div>
          :scope==='favorites'
            ?<div className="message-archive-heading"><button type="button" aria-label={uiText('Back to inbox')} onClick={()=>chooseScope('all')}><Icon name="arrow-left"/></button><span><strong>{uiText('Favorites')}</strong><small>{isZh?'已加星标的频道':'Starred channels'}</small></span><b>{visibleEntries.length}</b></div>
            :allInbox&&archived.length>0
              ?<button type="button" className="message-archive-entry" aria-label={isZh?'已归档频道':'Archived channels'} onClick={()=>chooseScope('archive')}><span className="message-archive-icon"><Icon name="archive"/></span><span><strong>{isZh?'已归档频道':'Archived channels'}</strong><small>{isZh?`${archived.length} 个已归档频道`:`${archived.length} archived channels`}</small></span><b>{archived.length}</b><Icon name="chevron-right"/></button>
              :null}

        {(error||socialError||meta.error)&&<p className="message-list-error" role="alert">{error||socialError||meta.error}</p>}
        <span className="message-sort-status" role="status" aria-live="polite">{sorting.announcement}</span>

        <div ref={contacts} {...sorting.bindings} onFocusCapture={event=>{const k=(event.target as Element|null)?.closest<HTMLElement>('[data-conversation-key]')?.dataset.conversationKey;if(k)focusedSidebarKeyRef.current=k}} onBlurCapture={event=>{if(!event.currentTarget.contains(event.relatedTarget as Node|null))focusedSidebarKeyRef.current=null}} className="message-contacts message-sortable" aria-label={isZh?'频道列表':'Channels'} aria-busy={sorting.phase==='saving'} role="list">
          {!virtualizeSidebar?displayEntries.map(entry=>renderChannelRow(entry)):(()=>{
            const vRows=sidebarVirtual.getVirtualItems(),nodes:ReactNode[]=[];let end=0
            for(const vRow of vRows){
              const entry=displayEntries[vRow.index]
              if(!entry)continue
              const gap=Math.max(0,vRow.start-end);end=vRow.end
              if(gap>0)nodes.push(<div key={'gap-'+vRow.index} className="message-contacts-spacer" aria-hidden="true" style={{height:gap,flex:'none'}}/>)
              nodes.push(renderChannelRow(entry,sidebarVirtual.measureElement,vRow.index))
            }
            const tail=Math.max(0,sidebarVirtual.getTotalSize()-end)
            if(tail>0)nodes.push(<div key="gap-tail" className="message-contacts-spacer" aria-hidden="true" style={{height:tail,flex:'none'}}/>)
            return nodes
          })()}

          {!visibleEntries.length&&<div className="message-no-results hub-empty-state">
            <Icon name={unreadOnly?'pass':activeFolder?'folder':'radio-tower'}/>
            <strong>{unreadOnly?(activeFolder&&categoryUnread.all>0?(isZh?'当前分类暂无未读频道':'No unread in this category'):(isZh?'全部频道已读':'All channels caught up')):activeFolder&&!needle?uiText('No channels in this category'):catalog.length?(isZh?'未找到匹配频道':'No channels found'):(isZh?'暂无频道':'No channels yet')}</strong>
            <p>{unreadOnly?(activeFolder&&categoryUnread.all>0?(isZh?'其他分类还有未读频道，可切换至“全部”查看。':'Other categories still have unread channels.'):(isZh?'当前没有未读的频道更新。':'No unread channel updates remain.')):activeFolder&&!needle?(isZh?'可编辑此分类自由勾选任意社交媒体或员工频道。':'Edit this category to include any social media or employee channels.'):catalog.length?(isZh?'尝试其他关键词或查看全部频道。':'Try another keyword or clear search.'):(isZh?'点击上方 + 新建 Bot 频道或添加订阅源。':'Use + above to create a Bot channel or add a feed.')}</p>
            {unreadOnly?(activeFolder&&categoryUnread.all>0?<button type="button" onClick={chooseAllCategory}>{isZh?'查看全部未读':'Show all unread'}</button>:<button type="button" onClick={()=>setUnreadOnly(false)}>{isZh?'显示全部频道':'Show all channels'}</button>):activeFolder&&!needle?<button type="button" onClick={()=>setFolderEditor(activeFolder)}>{uiText('Add channels')}</button>:catalog.length?<button type="button" onClick={()=>{patchDirectory({query:'',scope:'all',categoryId:undefined})}}>{isZh?'显示全部频道':'Show all channels'}</button>:<button type="button" onClick={()=>setNewBotChannelOpen(true)}><Icon name="megaphone"/> {isZh?'新建频道':'New channel'}</button>}
          </div>}
        </div>
      </aside>

      {addMenu&&<MessageMenu className="message-list-menu news-add-menu" anchor={addMenu} label={isZh?'添加频道':'Add channel'} onClose={()=>setAddMenu(null)}>
        <button role="menuitem" onClick={()=>{setAddMenu(null);setNewBotChannelOpen(true)}}><Icon name="megaphone"/>{isZh?'新建 AI 员工频道':'New Bot channel'}</button>
        <button role="menuitem" onClick={()=>{setAddMenu(null);setChannelManager({})}}><Icon name="radio-tower"/>{isZh?'管理外部订阅源':'Manage external sources'}</button>
      </MessageMenu>}

      {listMenu&&<MessageMenu className="message-list-menu" anchor={listMenu} label={isZh?'频道选项':'Channels options'} onClose={()=>setListMenu(null)}>
        <button role="menuitem" onClick={()=>{setListMenu(null);setNewBotChannelOpen(true)}}><Icon name="megaphone"/>{isZh?'新建 AI 员工频道':'New Bot channel'}</button>
        <button role="menuitem" onClick={()=>{setListMenu(null);setChannelManager({})}}><Icon name="radio-tower"/>{uiText('Manage channels and authors')}</button>
        <button role="menuitemcheckbox" aria-checked={(wp?.pattern??'none')==='none'} onClick={()=>{setListMenu(null);void api.call('settings.set',{messageWallpaper:{pattern:(wp?.pattern??'none')==='none'?'telegram':'none'}}).catch(()=>{})}}><Icon name="color-mode"/>{uiText('Pure gradient wallpaper')}</button>
        <button role="menuitem" onClick={()=>{setListMenu(null);toggleSidebar()}}><Icon name={sidebarCollapsed?'layout-sidebar-left':'layout-sidebar-left-off'}/>{sidebarCollapsed?(isZh?'展开侧边栏':'Expand sidebar'):(isZh?`收起侧边栏 (${clientModSymbol()}\\)`:`Collapse sidebar (${clientModSymbol()}\\)`)}</button>
        {scope!=='archive'&&<button role="menuitemcheckbox" aria-checked={unreadOnly} onClick={()=>{setListMenu(null);setUnreadOnly(v=>!v)}}><Icon name="mail"/>{isZh?'仅看未读频道':'Unread channels only'}</button>}
        <hr/>
        {(scope!=='all'||!!activeFolder||unreadOnly)&&<button role="menuitem" onClick={()=>{setUnreadOnly(false);chooseScope('all');void refreshSocial();onRefresh?.()}}><Icon name="arrow-left"/>{uiText('Back to inbox')}</button>}
        <button role="menuitem" onClick={()=>chooseScope('favorites')}><Icon name="star"/>{uiText('Favorites')}</button>
        {allInbox&&archived.length>0&&<button role="menuitem" onClick={()=>chooseScope('archive')}><Icon name="archive"/>{uiText('Archived')}</button>}
        {savedOrder.length>0&&<button role="menuitem" onClick={()=>resetOrder(orderingScope)}><Icon name="history"/>{uiText('Restore recent conversation order')}</button>}
        {!!meta.state.orders?.['news:categories']?.length&&<button role="menuitem" onClick={()=>resetOrder('news:categories')}><Icon name="list-ordered"/>{uiText('Restore category order')}</button>}
        <hr/>
        <button role="menuitem" onClick={()=>{setListMenu(null);setFolderEditor('new')}}><Icon name="add"/>{uiText('Create category')}</button>
        {activeFolder&&<button role="menuitem" onClick={()=>{setListMenu(null);setFolderEditor(activeFolder)}}><Icon name="edit"/>{uiText('Edit category')}</button>}
      </MessageMenu>}

      {context&&<MessageMenu anchor={context} owner={context.owner} label={isZh?'频道操作':'Channel actions'} onClose={()=>setContext(null)}>
        <span className="messenger-menu-label">{isZh?'频道':'CHANNEL'}</span>
        <button role="menuitem" onClick={()=>{const key=context.key;setContext(null);setOrganizeKey(key)}}><Icon name="tag"/>{isZh?'加入分类':'Add to category'}</button>
        {contextEntry?.kind==='bot-channel'&&<>
          <button role="menuitem" onClick={()=>{setContext(null);setEditingBotChannel(contextEntry.group)}}><Icon name="settings-gear"/>{uiText('Manage channel')}</button>
          <button role="menuitem" onClick={()=>{const g=contextEntry.group;setContext(null);setMigratingTarget({entityKind:'bot-channel',entityId:g.id,entityName:g.name,expectedRevision:g.revision,current:{kind:g.storage?.kind??'local',hostId:g.storage?.hostId,hostName:g.storage?.hostId?hostNameById.get(g.storage.hostId):undefined,directory:g.storage?.directory??''}})}}><Icon name="arrow-swap"/>{uiText('Migrate storage…')}</button>
          <hr/>
        </>}
        {contextEntry?.kind==='channel'&&<>
          <button role="menuitem" onClick={()=>{const ch=contextEntry.channel;setContext(null);setChannelManager({channelId:ch.id,initialSection:'settings'})}}><Icon name="settings-gear"/>{uiText('Channel settings')}</button>
          <button role="menuitem" onClick={()=>{const ch=contextEntry.channel;setContext(null);setMigratingTarget({entityKind:'channel',entityId:ch.id,entityName:ch.name,expectedRevision:ch.revision,current:{kind:ch.storage?.kind??'local',hostId:ch.storage?.hostId,hostName:ch.storage?.hostName,directory:ch.storage?.directory??'',managed:ch.storage?.managed}})}}><Icon name="arrow-swap"/>{uiText('Migrate storage…')}</button>
          <hr/>
        </>}
        <button role="menuitem" onClick={()=>update([context.key],{pinned:!preferences(context.key).pinned})}><Icon name="pinned"/>{preferences(context.key).pinned?uiText('Unpin conversation'):uiText('Pin conversation')}</button>
        <button role="menuitem" onClick={()=>update([context.key],{favorite:!preferences(context.key).favorite})}><Icon name="star"/>{preferences(context.key).favorite?uiText('Remove from favorites'):uiText('Add to favorites')}</button>
        {(context.key.startsWith('channel:')&&channels.some(channel=>context.key==='channel:'+channel.id&&channel.unreadCount>0)||social.some(source=>context.key===source.key&&source.unreadCount>0))&&<button role="menuitem" onClick={()=>void markChannelRead(social.find(source=>source.key===context.key)?.channelId??context.key.slice(8),social.find(source=>source.key===context.key)?.id)}><Icon name="check-all"/>{uiText('Mark as read')}</button>}
        {(preferences(context.key).unread||(contextEntry?.kind==='bot-channel'?!contextEntry.group.unread:(contextEntry?.channel.unreadCount??0)===0))&&<button role="menuitem" onClick={()=>update([context.key],{unread:!preferences(context.key).unread})}><Icon name="mail"/>{preferences(context.key).unread?uiText('Clear unread reminder'):uiText('Mark as unread')}</button>}
        {!context.key.startsWith('source:')&&<button role="menuitem" onClick={()=>{void openHubEntity({kind:'library',section:'search'});setContext(null)}}><Icon name="search"/>{uiText('Search conversation history')}</button>}
        <hr/>
        <button role="menuitem" onClick={()=>update([context.key],{archived:!preferences(context.key).archived})}><Icon name="archive"/>{preferences(context.key).archived?uiText('Move to inbox'):uiText('Archive conversation')}</button>
      </MessageMenu>}

      {active&&folderEditor&&<Suspense fallback={null}><ConversationFolderEditor categoryScope="channels" folder={folderEditor==='new'||'initialKey' in folderEditor?undefined:folderEditor} initialConversationKey={typeof folderEditor==='object'&&'initialKey' in folderEditor?folderEditor.initialKey:undefined} conversations={catalog.map(entry=>entry.kind==='bot-channel'?{key:entry.key,title:entry.group.name,kind:'group' as const,chatKind:'channel' as const,description:`${uiText('Employees')} · ${uiText(entry.group.members.length===1?'{0} publisher':'{0} publishers',[entry.group.members.length])}`,avatar:<GroupAvatar group={entry.group} store={store}/>,archived:preferences(entry.key).archived}:entry.kind==='source'?{key:entry.key,title:entry.channel.name,kind:'source' as const,platform:entry.platform,enabled:entry.enabled,description:`${channelPlatform(entry.source.platform)} · ${entry.source.locator}`,avatar:<ChannelAvatar kind={entry.channel.kind} avatar={entry.channel.avatar} name={entry.channel.name} social/>,archived:preferences(entry.key).archived}:{key:entry.key,title:entry.channel.name,kind:'channel' as const,platform:entry.platform,description:`${uiText('Social Media')} · ${uiText(entry.channel.kind==='reddit'?'{0} sources':entry.channel.sourceCount===1?'{0} author':'{0} authors',[entry.channel.sourceCount])}`,avatar:<ChannelAvatar kind={entry.channel.kind} avatar={entry.channel.avatar} name={entry.channel.name}/>,archived:preferences(entry.key).archived})} onClose={()=>setFolderEditor(null)} onSaved={id=>{const creating=folderEditor==='new'||(typeof folderEditor==='object'&&'initialKey' in folderEditor);setFolderEditor(null);if(creating)chooseCategory(id)}}/></Suspense>}
      {active&&organizeKey&&(()=>{const entry=byKey.get(organizeKey);if(!entry)return null;const item=entry.kind==='bot-channel'?{key:entry.key,title:entry.group.name,kind:'group' as const,chatKind:'channel' as const,description:uiText(entry.group.members.length===1?'{0} publisher':'{0} publishers',[entry.group.members.length]),avatar:<GroupAvatar group={entry.group} store={store}/>,archived:preferences(entry.key).archived}:entry.kind==='source'?{key:entry.key,title:entry.channel.name,kind:'source' as const,platform:entry.platform,enabled:entry.enabled,description:`${channelPlatform(entry.source.platform)} · ${entry.source.locator}`,avatar:<ChannelAvatar kind={entry.channel.kind} avatar={entry.channel.avatar} name={entry.channel.name} social/>,archived:preferences(entry.key).archived}:{key:entry.key,title:entry.channel.name,kind:'channel' as const,platform:entry.platform,description:uiText(entry.channel.kind==='reddit'?'{0} sources':entry.channel.sourceCount===1?'{0} author':'{0} authors',[entry.channel.sourceCount]),avatar:<ChannelAvatar kind={entry.channel.kind} avatar={entry.channel.avatar} name={entry.channel.name}/>,archived:preferences(entry.key).archived};return <Suspense fallback={null}><ConversationCategoryMembership categoryScope="channels" conversation={item} folders={folders} onClose={()=>setOrganizeKey(null)} onCreate={()=>{const key=organizeKey;setOrganizeKey(null);setFolderEditor({initialKey:key})}}/></Suspense>})()}
      {active&&channelManager&&<Suspense fallback={null}><ChannelSourcesDialog channelId={channelManager.channelId} initialSection={channelManager.initialSection} onClose={()=>{setChannelManager(null);onRefresh?.()}}/></Suspense>}
      {active&&newBotChannelOpen&&<Suspense fallback={null}><GroupEditor kind="channel" store={store} onClose={()=>setNewBotChannelOpen(false)} onSaved={group=>{setNewBotChannelOpen(false);onRefresh?.();void onBotChannel?.(group.id)}}/></Suspense>}
      {active&&editingBotChannel&&<Suspense fallback={null}><GroupEditor group={editingBotChannel} store={store} onClose={()=>setEditingBotChannel(null)} onSaved={()=>{setEditingBotChannel(null);onRefresh?.()}}/></Suspense>}
      {active&&migratingTarget&&<Suspense fallback={null}><StorageMigrationModal entityKind={migratingTarget.entityKind} entityId={migratingTarget.entityId} entityName={migratingTarget.entityName} expectedRevision={migratingTarget.expectedRevision} current={migratingTarget.current} onClose={()=>setMigratingTarget(null)} onMigrated={()=>{onRefresh?.()}}/></Suspense>}

      <div ref={stageRef} className="message-stage">
        {sidebarCollapsed&&<button type="button" className="message-sidebar-expand" data-sidebar-expand="true" aria-label={isZh?'展开频道侧边栏':'Expand Channels sidebar'} title={`${isZh?'展开侧边栏':'Expand sidebar'} (${clientModSymbol()}\\)`} onClick={()=>toggleSidebar(false)}><Icon name="layout-sidebar-left"/>{unreadKeys.size>0&&<span className="message-sidebar-expand-badge">{compactUnreadLabel(unreadKeys.size)}</span>}</button>}
        {children??<div className="message-welcome hub-news-welcome">
          <div className="message-welcome-mark hub-news-welcome-emblem" aria-hidden="true">
            <Icon name="radio-tower"/>
          </div>
          <h2>{totalChannels?(isZh?'选择一个频道':'Choose a channel'):(isZh?'开始搭建你的情报频道':'Set up your first channel')}</h2>
          <p>{totalChannels?(isZh?'在左侧选择任意频道，浏览 AI 员工发布或外部订阅内容。':'Select a channel on the left to read publisher briefings, articles, and subscribed feeds.'):(isZh?'创建 AI 员工发布频道，或订阅 X、Telegram、YouTube、Reddit、知乎等高信噪比信息源。':'Create an AI publisher channel or subscribe to X, Telegram, YouTube, Reddit, LinkedIn and Zhihu.')}</p>
          {totalChannels===0&&<button type="button" className="btn primary" onClick={()=>setNewBotChannelOpen(true)}><Icon name="megaphone"/> {isZh?'新建频道':'New channel'}</button>}
        </div>}
      </div>
    </div>
  </ChannelSocialContext.Provider>
},(prev,next)=>{
  if(prev.active===false&&next.active===false)return true
  return (
    prev.active===next.active&&
    prev.autoSelectChannel===next.autoSelectChannel&&
    prev.language===next.language&&
    prev.actions===next.actions&&
    prev.meta===next.meta&&
    prev.store===next.store&&
    prev.sessions===next.sessions&&
    prev.channels===next.channels&&
    prev.botChannels===next.botChannels&&
    prev.channelId===next.channelId&&
    prev.sourceId===next.sourceId&&
    prev.chatId===next.chatId&&
    prev.onChannel===next.onChannel&&
    prev.onBotChannel===next.onBotChannel&&
    prev.onRefresh===next.onRefresh&&
    prev.children===next.children
  )
})

export const NewsView=memo(function NewsView(props:Props){
  const {language}=useI18n()
  const actions=useMessengerActions()!,meta=useMessengerMeta()!
  return <NewsViewInner {...props} language={language} actions={actions} meta={meta}/>
})
