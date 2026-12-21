import {useCallback,useEffect,useId,useMemo,useRef,useState,type FormEvent} from 'react'
import {createPortal} from 'react-dom'
import type {ChatGroup} from '../../../shared/chat-groups'
import type {BotBinding,BotProvider} from '../../../shared/bot-workers'
import type {BotCatalog,NativeBotProfile,NativeBotSummary,NativeBotAction} from '../../../shared/bot-management'
import {api} from '../api'
import {translate as t,useI18n} from '../i18n'
import {useDialogFocus} from '../office/useDialogFocus'
import {usePortalContainer} from '../runtime/hostContext'
import {GROK_OFFICIAL_COLORS,GROK_OFFICIAL_SHAPES,resolveOfficialGrokAppearance} from '../assets/bots/grok-avatar-utils'
import {Icon} from './Icon'
import {GrokAvatar} from './GrokAvatar'
import {MessageWorkspace} from './MessageWorkspace'
import {NativeBotAvatar as NativeAvatar,OfficialGrokGroupCluster,type GroupAvatarMember} from './BotDirectory'
import {BotAvatar,BotAccessDialog,BotConnectionDialog,BotAppearanceDialog,botProviderLabel} from './BotWorkerParts'
import '../styles/bot-native-manager.css'

const keyOf=(item:Pick<NativeBotProfile,'provider'|'nativeId'>)=>item.provider+':'+item.nativeId
const binding=(item:Pick<NativeBotProfile,'provider'|'nativeId'|'kind'|'grokShape'|'grokColor'|'avatarUrl'>):BotBinding=>({provider:item.provider,remoteId:item.nativeId,nativeId:item.nativeId,kind:item.kind,role:'worker',grokShape:item.grokShape,grokColor:item.grokColor,avatarUrl:item.avatarUrl})
const actionLabels:Record<string,string>={pause:'Pause bot',resume:'Resume bot',primary:'Set as primary Dot',interrupt:'Stop current task','new-conversation':'Start a fresh conversation',duplicate:'Duplicate bot'}

function GrokAvatarPicker({
 seed,
 shape,
 color,
 avatarUrl,
 disabled,
 isZh,
 onChangeShape,
 onChangeColor,
}:{
 seed?:string
 shape:string
 color:string
 avatarUrl?:string
 disabled?:boolean
 isZh:boolean
 onChangeShape:(next:string)=>void
 onChangeColor:(next:string)=>void
}){
 const [spin,setSpin]=useState(0)
 const resolved=resolveOfficialGrokAppearance(seed,shape,color)
 return (
  <div className="grok-avatar-studio" data-grok-avatar-studio="true">
   <div className="grok-avatar-studio-stage">
    <span className="grok-avatar-studio-preview">
     <GrokAvatar
      seed={seed||'preview-grok-bot'}
      shape={resolved.shape}
      color={resolved.color}
      avatarUrl={avatarUrl}
      state="idle"
      isPlaying
      isFollowingPointer
      interactive
      spinSignal={spin}
     />
    </span>
    <div className="grok-avatar-studio-meta">
     <strong>{isZh?'官方 Grok 头像与动画':'Official Grok Avatar & Animation'}</strong>
     <small>{isZh?'实时同步至官方 Grok Bot，点击头像或切换外观可触发互动动画':'Synced live with official Grok Bot; hover or click to interact'}</small>
    </div>
   </div>

   <div className="grok-avatar-studio-group">
    <span className="grok-avatar-studio-label">{isZh?'颜色':'Color'}</span>
    <div className="grok-color-swatches" role="radiogroup" aria-label={isZh?'官方头像颜色':'Official avatar color'}>
     {GROK_OFFICIAL_COLORS.map(c=>(
      <button
       key={c.id}
       type="button"
       role="radio"
       aria-checked={resolved.color===c.id}
       aria-label={c.label}
       title={c.label}
       data-grok-color-option={c.id}
       className={`grok-color-swatch${resolved.color===c.id?' is-selected':''}`}
       style={{'--swatch-hex':c.hex} as React.CSSProperties}
       disabled={disabled}
       onClick={()=>{onChangeColor(c.id);setSpin(v=>v+1)}}
      />
     ))}
    </div>
   </div>

   <div className="grok-avatar-studio-group">
    <span className="grok-avatar-studio-label">{isZh?`造型（${GROK_OFFICIAL_SHAPES.length} 种官方形态）`:`Shape (${GROK_OFFICIAL_SHAPES.length} official shapes)`}</span>
    <div className="grok-shape-grid" role="radiogroup" aria-label={isZh?'官方头像造型':'Official avatar shape'}>
     {GROK_OFFICIAL_SHAPES.map(s=>(
      <button
       key={s}
       type="button"
       role="radio"
       aria-checked={resolved.shape===s}
       aria-label={s}
       title={s}
       data-grok-shape-option={s}
       className={`grok-shape-tile${resolved.shape===s?' is-selected':''}`}
       disabled={disabled}
       onClick={()=>{onChangeShape(s);setSpin(v=>v+1)}}
      >
       <span className="grok-shape-tile-icon">
        <GrokAvatar seed={`shape-${s}`} shape={s} color={resolved.color} isPlaying={resolved.shape===s}/>
       </span>
      </button>
     ))}
    </div>
   </div>
  </div>
 )
}

export function NativeBotManager({
 onClose,
 onRefresh,
 onOpen,
 initialTarget,
 initialCreateKind,
 initialTab,
 initialMemberIds,
 initialCatalog,
 initialConnections,
}:{
 onClose:()=>void
 onRefresh?:()=>void
 onOpen:(id:string)=>void
 initialTarget?:Pick<NativeBotSummary,'provider'|'nativeId'>
 initialCreateKind?:'private'|'group'
 initialTab?:'profile'|'members'|'actions'
 initialMemberIds?:string[]
 initialCatalog?:BotCatalog|null
 initialConnections?:ChatGroup[]
}){
 const {language}=useI18n()
 const portalContainer=usePortalContainer()
 const isZh=language==='zh-CN'
 const formId=useId(),targetOpened=useRef(false)
 const [catalog,setCatalog]=useState<BotCatalog|null>(initialCatalog??null),[connections,setConnections]=useState<(ChatGroup&{removed?:boolean})[]>(initialConnections??[]),[loading,setLoading]=useState(!initialCatalog),[error,setError]=useState(''),[notice,setNotice]=useState('')
 const [provider,setProvider]=useState<'all'|BotProvider>('all'),[kind,setKind]=useState<'all'|'private'|'group'>('all'),[query,setQuery]=useState(''),[selected,setSelected]=useState<string|null>(null),[profile,setProfile]=useState<NativeBotProfile|null>(null),[profileLoading,setProfileLoading]=useState(false),[busy,setBusy]=useState(false),[operationUncertain,setOperationUncertain]=useState(false),[tab,setTab]=useState<'profile'|'members'|'actions'>(initialTab??'profile')
 const [draft,setDraft]=useState({name:'',description:'',title:'',grokShape:'blob',grokColor:'black'}),[memberIds,setMemberIds]=useState<string[]>([]),[memberQuery,setMemberQuery]=useState(''),[createMemberQuery,setCreateMemberQuery]=useState(''),[memberLoading,setMemberLoading]=useState(false)
 const [creating,setCreating]=useState(Boolean(initialCreateKind)),[create,setCreate]=useState({provider:'grok' as BotProvider,kind:(initialCreateKind??'private') as 'private'|'group',name:'',description:'',title:'',grokShape:'blob',grokColor:'blue',members:initialCreateKind==='group'&&initialMemberIds?.length?[...new Set(initialMemberIds)]:[] as string[]}),[confirmation,setConfirmation]=useState<'delete'|'new-conversation'|null>(null)
 const [dedicatedCreate,setDedicatedCreate]=useState(Boolean(initialCreateKind))
 const [access,setAccess]=useState<{id:string;name:string}|null>(null),[local,setLocal]=useState<{bot:ChatGroup;mode:'edit'|'remove'}|null>(null),[appearance,setAppearance]=useState<string|null>(null)
 const request=useRef<{fingerprint:string;id:string}|null>(null),creationKeys=useRef(new Map<string,string>()),loadOrder=useRef(0),profileOrder=useRef(0),pkceUuidRef=useRef<string|null>(null),drafts=useRef(new Map<string,{profile:NativeBotProfile;fields:typeof draft;members:string[]}>()),detailRef=useRef<HTMLElement>(null)
 useEffect(()=>{if(detailRef.current)detailRef.current.scrollTop=0},[selected,tab,creating])
 const refresh=useCallback(async()=>{const order=++loadOrder.current;setLoading(true);try{const [next,list]=await Promise.all([api.call<BotCatalog>('bot.catalog'),api.call<(ChatGroup&{removed?:boolean})[]>('bot.list',{includeRemoved:true})]);if(order===loadOrder.current){setCatalog(next);setConnections(list);if(next.totals.complete)setNotice(value=>value===(isZh?'已创建，目录同步中…':'Created; directory sync is pending.')?(isZh?'Bot 已创建':'Bot created'):value)}}catch(cause){if(order===loadOrder.current)setError((cause as Error).message)}finally{if(order===loadOrder.current)setLoading(false)}},[isZh])
 useEffect(()=>{
  void refresh()
  const off=api.onEvent(event=>{
   if(event.channel!=='bot:changed')return
   const payload=event.payload as {kind?:string;state?:string;error?:string;providerId?:string;uuid?:string}|undefined
   if(payload?.kind==='auth'){
    if(payload.uuid&&pkceUuidRef.current&&payload.uuid!==pkceUuidRef.current)return
    pkceUuidRef.current=null
    if(payload.state==='error'&&payload.error){setError(payload.error);setNotice('')}
    else if(payload.state==='ready'){setError('');setNotice(isZh?'授权完成，已刷新目录':'Sign-in completed; refreshed directory')}
   }
   void refresh()
   onRefresh?.()
  })
  return()=>{off?.();loadOrder.current++;profileOrder.current++}
 },[isZh,onRefresh,refresh])
 const openProviderSignIn=useCallback((targetProvider:BotProvider)=>{
  setError('')
  const providerId=targetProvider==='dots'?'dots':'grokbot'
  void api.call<{opened?:boolean;mode?:string;url?:string;uuid?:string}>('bot.auth-open',{providerId}).then(res=>{
   if(res?.mode==='external_pkce'&&res.url){
    pkceUuidRef.current=res.uuid??null
    void api.openExternal(res.url).catch(()=>{})
    setNotice(isZh?'已在浏览器打开 Grok Bot 登录页，等待授权完成…':'Sign in to Grok Bot in your browser; syncing will resume automatically…')
   }else if(res?.mode==='external_url'&&res.url){
    void api.openExternal(res.url).catch(()=>{})
    setNotice(
     targetProvider==='dots'
      ?(isZh?'已在浏览器打开 OpenAI Dot 登录页，完成后请点击刷新…':'Sign in to OpenAI Dot in your browser, then refresh…')
      :(isZh?'已在浏览器打开登录页，完成后请点击刷新…':'Sign in in your browser, then refresh…'),
    )
   }
  }).catch(cause=>setError((cause as Error).message))
 },[isZh])
 const openGrokSignIn=useCallback(()=>openProviderSignIn('grok'),[openProviderSignIn])
 const items=catalog?.items??[],visible=useMemo(()=>items.filter(item=>(provider==='all'||item.provider===provider)&&(kind==='all'||item.kind===kind)&&(!query.trim()||(item.name+' '+item.descriptionPreview).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))),[catalog,provider,kind,query])
 const active=items.find(item=>keyOf(item)===selected)??(profile&&keyOf(profile)===selected?{...profile,descriptionPreview:profile.description.slice(0,180)}:undefined),connected=active?.connectionId?connections.find(value=>value.id===active.connectionId&&!value.removed):undefined

 // Merge catalog Grok bots + connected local Grok bots so group member picker is always complete!
 const candidates=useMemo(()=>{
  const byId=new Map<string,NativeBotSummary>()
  for(const item of items){
   if(item.provider==='grok'&&item.kind==='private')byId.set(item.nativeId,item)
  }
  for(const conn of connections){
   if(!conn.removed&&conn.bot?.provider==='grok'&&conn.bot.kind==='private'){
    const nid=conn.bot.nativeId||conn.bot.remoteId
    if(nid&&!nid.startsWith('browser_')&&!byId.has(nid)){
     byId.set(nid,{
      provider:'grok',
      nativeId:nid,
      messagingId:nid,
      name:conn.name,
      kind:'private',
      members:[],
      title:conn.bot.title,
      grokShape:conn.bot.grokShape,
      grokColor:conn.bot.grokColor,
      avatarUrl:conn.bot.avatarUrl,
      canManage:true,
      actions:[],
      version:'',
      descriptionPreview:conn.bot.description?.slice(0,180)??'',
      connectionId:conn.id,
     })
    }
   }
  }
  return [...byId.values()]
 },[items,connections])

 const memberCandidates=candidates.filter(item=>!memberQuery.trim()||(item.name+' '+(item.title??'')+' '+item.descriptionPreview).toLocaleLowerCase().includes(memberQuery.trim().toLocaleLowerCase()))
 const createMemberCandidates=candidates.filter(item=>!createMemberQuery.trim()||(item.name+' '+(item.title??'')+' '+item.descriptionPreview).toLocaleLowerCase().includes(createMemberQuery.trim().toLocaleLowerCase()))

 const buildClusterMembers=useCallback((ids:string[]):GroupAvatarMember[]=>ids.map(id=>{
  const found=candidates.find(c=>c.nativeId===id)
  return {id,provider:'grok',grokShape:found?.grokShape,grokColor:found?.grokColor,avatarUrl:found?.avatarUrl}
 }),[candidates])

 const loadProfile=useCallback(async(item:NativeBotSummary,known?:NativeBotProfile,preferredTab:'profile'|'members'|'actions'='profile')=>{const order=++profileOrder.current;setSelected(keyOf(item));setProfile(null);setProfileLoading(true);setCreating(false);setDedicatedCreate(false);setTab(preferredTab);setError('');setNotice('');try{const value=known??await api.call<NativeBotProfile>('bot.profile',{provider:item.provider,nativeId:item.nativeId});if(profileOrder.current!==order)return;const cached=drafts.current.get(keyOf(item));const resolved=resolveOfficialGrokAppearance(value.nativeId,value.grokShape,value.grokColor);setProfile(cached?.profile??value);setDraft(cached?.fields??{name:value.name,description:value.description,title:value.title??'',grokShape:resolved.shape,grokColor:resolved.color});setMemberIds(cached?.members??value.members);setMemberQuery('');if(preferredTab==='members'&&!value.actions.includes('members'))setTab('profile');if(cached&&cached.profile.version!==value.version)setNotice(isZh?'云端设置已更新，已保留你的未保存草稿。请重新加载后再合并修改。':t('Cloud settings changed; your unsaved draft is retained. Reload before merging changes.'))}catch(cause){if(profileOrder.current===order)setError((cause as Error).message)}finally{if(profileOrder.current===order)setProfileLoading(false)}},[isZh])
 useEffect(()=>{
  if(!catalog||!initialTarget||targetOpened.current)return
  targetOpened.current=true
  const item=catalog.items.find(item=>keyOf(item)===keyOf(initialTarget))
  if(item)void loadProfile(item,undefined,initialTab??'profile')
  else setError(isZh?'所选 Bot 或群组暂不可用，请刷新列表。':'The selected bot or group is unavailable. Refresh the list.')
 },[catalog,initialTarget,initialTab,isZh,loadProfile])
 const startCreate=(nextKind:'private'|'group')=>{
  const preferred=provider==='all'?'grok':provider,nextProvider=nextKind==='group'?'grok':catalog?.providers.find(value=>value.provider===preferred&&value.canCreateBot)?.provider??catalog?.providers.find(value=>value.canCreateBot)?.provider??preferred
  profileOrder.current++;setProfileLoading(false);setSelected(null);setProfile(null);setCreating(true);setQuery('');setCreateMemberQuery('');setError('');setNotice('')
  setCreate(value=>value.provider===nextProvider&&value.kind===nextKind?value:{provider:nextProvider,kind:nextKind,name:'',description:'',title:'',grokShape:'blob',grokColor:'blue',members:[]})
 }
 const initialCreateMembers=useMemo(()=>initialCreateKind==='group'&&initialMemberIds?.length?[...new Set(initialMemberIds)].sort():[],[initialCreateKind,initialMemberIds])
 const createDirty=creating&&Boolean(create.name.trim()||create.description.trim()||create.title.trim()||JSON.stringify([...create.members].sort())!==JSON.stringify(initialCreateMembers))
 const close=()=>{if(!busy){if(drafts.current.size||createDirty){setError(t('Save or discard your current drafts before closing.'));return}onClose()}}
 const cancelCreate=()=>{if(busy)return;if(dedicatedCreate){onClose();return}setCreating(false)}
 const invoke=async(work:()=>Promise<void>)=>{if(busy)return;setBusy(true);setError('');setNotice('');setOperationUncertain(false);try{await work()}catch(cause){setError((cause as Error).message);setOperationUncertain((cause as {code?:string}).code==='NATIVE_BOT_UNCERTAIN')}finally{setBusy(false)}}
 const getRequest=(values:unknown)=>{const fingerprint=JSON.stringify(values);if(!request.current||request.current.fingerprint!==fingerprint)request.current={fingerprint,id:crypto.randomUUID()};return request.current.id}
 const open=async(item:NativeBotSummary)=>{if(drafts.current.size){setError(t('Save or discard your current drafts before opening a conversation.'));return}return invoke(async()=>{const value=await api.call<ChatGroup>('bot.connect',{provider:item.provider,nativeId:item.nativeId});onRefresh?.();onOpen(value.id);onClose()})}
 const save=async()=>{if(!profile)return;await invoke(async()=>{const patch:Record<string,string>={};const resolvedCurrent=resolveOfficialGrokAppearance(profile.nativeId,profile.grokShape,profile.grokColor);for(const name of profile.provider==='dots'?['name']:['name','description','title','grokShape','grokColor']){const base=name==='grokShape'?resolvedCurrent.shape:name==='grokColor'?resolvedCurrent.color:((profile as any)[name]??'');if(draft[name as keyof typeof draft]!==base)patch[name]=draft[name as keyof typeof draft]}if(!Object.keys(patch).length)return;const value=await api.call<NativeBotProfile>('bot.configure',{provider:profile.provider,nativeId:profile.nativeId,expectedVersion:profile.version,patch});const nextRes=resolveOfficialGrokAppearance(value.nativeId,value.grokShape,value.grokColor);setProfile(value);setDraft({name:value.name,description:value.description,title:value.title??'',grokShape:nextRes.shape,grokColor:nextRes.color});setNotice(isZh?'设置已保存':'Settings saved');await refresh();onRefresh?.()})}
 const saveMembers=async()=>{if(!profile)return;await invoke(async()=>{const value=await api.call<{profile:NativeBotProfile}>('bot.members',{provider:profile.provider,nativeId:profile.nativeId,members:memberIds,expectedVersion:profile.version});setProfile(value.profile);setMemberIds(value.profile.members);setNotice(isZh?'群组成员已保存':'Group members saved');await refresh();onRefresh?.()})}
 const showMembers=async()=>{if(!profile)return;setTab('members');setMemberLoading(false)}
 const act=async(action:NativeBotAction)=>{if(!profile)return;if(dirty||membersDirty){setError(isZh?'请先保存或放弃当前修改。':'Save or discard edits first.');return}if(action==='new-conversation'){setConfirmation(action);return}await control(action)}
 const control=async(action:NativeBotAction)=>{if(!profile)return;await invoke(async()=>{const values={provider:profile.provider,nativeId:profile.nativeId,action,expectedVersion:profile.version,...(action==='new-conversation'?{confirmNativeId:profile.nativeId}:{})},value=await api.call<NativeBotProfile>('bot.control',{...values,clientRequestId:getRequest(values)});setConfirmation(null);setNotice(isZh?'操作已确认':'Action confirmed');await refresh();if(action==='duplicate')await loadProfile({...value,descriptionPreview:value.description.slice(0,180)});else setProfile(value);onRefresh?.()})}
 const remove=async()=>{if(!profile)return;await invoke(async()=>{const values={provider:profile.provider,nativeId:profile.nativeId,expectedVersion:profile.version,confirmNativeId:profile.nativeId};await api.call('bot.native-delete',{...values,clientRequestId:getRequest(values)});setConfirmation(null);setSelected(null);setProfile(null);drafts.current.delete(keyOf(profile));setNotice(isZh?'已删除，本地记录已保留':'Deleted; Aexus history retained');await refresh();onRefresh?.()})}
 const submitCreate=async(event:FormEvent)=>{event.preventDefault();if(!create.name.trim())return;await invoke(async()=>{
  const values={
   provider:create.provider,
   kind:create.kind,
   name:create.name.trim(),
   description:create.description,
   members:create.kind==='group'?create.members:[],
   ...(create.provider==='grok'&&create.kind==='private'?{
    ...(create.title.trim()?{title:create.title.trim()}:{}),
    grokShape:create.grokShape,
    grokColor:create.grokColor,
   }:{}),
  }
  const fingerprint=JSON.stringify(values)
  if(!creationKeys.current.has(fingerprint))creationKeys.current.set(fingerprint,crypto.randomUUID())
  const value=await api.call<NativeBotProfile>('bot.native-create',{...values,clientRequestId:creationKeys.current.get(fingerprint)})
  creationKeys.current.delete(fingerprint);setCreating(false);setCreate({...create,name:'',description:'',title:'',members:[]});setProvider('all');setKind('all');setQuery('')
  // Immediately connect & open the newly created Grok Group or Bot so usage matches official Grok Bot 1:1!
  try{
   const connectedGroup=await api.call<ChatGroup>('bot.connect',{provider:value.provider,nativeId:value.nativeId})
   onRefresh?.()
   onOpen(connectedGroup.id)
   return
  }catch{
   // Fall back to showing the created profile in the manager if connect fails transiently.
  }
  if(value.directorySyncPending){await loadProfile({...value,descriptionPreview:value.description.slice(0,180)},value);void refresh()}
  else{await refresh();await loadProfile({...value,descriptionPreview:value.description.slice(0,180)})}
  setNotice(value.directorySyncPending?(isZh?'已创建，目录同步中…':'Created; directory sync is pending.'):(isZh?'Bot 已创建':'Bot created'));onRefresh?.()
 })}
 const localAccess=async()=>{if(!active)return;await invoke(async()=>{const value=connected??await api.call<ChatGroup>('bot.connect',{provider:active.provider,nativeId:active.nativeId});setAccess({id:value.id,name:value.name});await refresh();onRefresh?.()})}
 const resolvedProfileApp=profile?resolveOfficialGrokAppearance(profile.nativeId,profile.grokShape,profile.grokColor):null
 const dirty=!!profile&&(profile.provider==='dots'?draft.name!==profile.name:(draft.name!==profile.name||draft.description!==profile.description||draft.title!==(profile.title??'')||draft.grokShape!==(resolvedProfileApp?.shape??'blob')||draft.grokColor!==(resolvedProfileApp?.color??'black'))),membersDirty=!!profile&&JSON.stringify(memberIds.slice().sort())!==JSON.stringify(profile.members.slice().sort())
 useEffect(()=>{if(!profile||selected!==keyOf(profile))return;if(dirty||membersDirty)drafts.current.set(selected,{profile,fields:draft,members:memberIds});else drafts.current.delete(selected)},[profile,selected,draft,memberIds,dirty,membersDirty])
 useDialogFocus('.native-management-confirm>section',!!confirmation)
 useEffect(()=>{if(!confirmation)return;const key=(event:KeyboardEvent)=>{if(event.key==='Escape'&&!event.defaultPrevented&&!event.isComposing){event.preventDefault();if(!busy)setConfirmation(null)}};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[confirmation,busy])
 const canCreateGrokGroup=Boolean(catalog?.providers.some(value=>value.canCreateGroup&&value.complete)||candidates.length>0)
 const isCreatingGroup=creating&&create.kind==='group'
 const isDedicatedCreate=dedicatedCreate&&creating
 const visibleProviderErrors=(catalog?.providers??[]).filter(value=>value.error&&(!isCreatingGroup||value.provider==='grok'))
 const needsGrokSignIn=/BOT_SESSION_LOGIN_REQUIRED|BOT_AUTH_REQUIRED|Sign in|客户端授权|未登录/i.test(error)||visibleProviderErrors.some(value=>value.provider==='grok'&&/BOT_SESSION_LOGIN_REQUIRED|BOT_AUTH_REQUIRED|Sign in|客户端授权|未登录/i.test(value.error??''))
 const selectedCreateMemberNames=useMemo(()=>create.members.map(id=>candidates.find(c=>c.nativeId===id)?.name).filter(Boolean) as string[],[create.members,candidates])
 const footer=creating?<><span className="message-workspace-footer-note">{create.kind==='group'?(isZh?'创建并立即同步到官方 Grok 群组':'Creates & syncs directly with official Grok group'):(isZh?'新建 Bot 或群组':'Create Bot or Group')}</span><button type="button" disabled={busy} onClick={cancelCreate}>{t('Cancel')}</button><button type="submit" form={formId+'-create'} className="primary" data-native-create-submit="true" disabled={busy||!create.name.trim()||create.kind==='group'&&!create.members.length}>{busy?t('Creating…'):create.kind==='group'?(isZh?'创建并打开群聊':'Create & open group'):t('Create')}</button></>:profile&&active&&profile.canManage&&tab==='profile'?<><span className="message-workspace-footer-note">{profile.name}</span><button type="button" disabled={busy||!dirty} onClick={()=>{drafts.current.delete(keyOf(active!));void loadProfile(active!)}}>{isZh?'放弃修改并重载':'Discard edits and reload'}</button><button type="submit" form={formId+'-profile'} className="primary" disabled={busy||!dirty||!draft.name.trim()}>{busy?t('Saving…'):(isZh?'保存设置':'Save settings')}</button></>:profile&&active&&tab==='members'?<><span className="message-workspace-footer-note">{memberIds.length?t('{0} selected',[memberIds.length]):(isZh?'至少选择 1 位 Grok Bot':'Select at least 1 Grok Bot')}</span><button className="primary" disabled={busy||memberLoading||!membersDirty||!memberIds.length} onClick={()=>void saveMembers()}>{busy?t('Saving…'):(isZh?'保存成员':'Save members')}</button></>:undefined
  return <>
  <MessageWorkspace className={`bot-workers-dialog native-bot-manager${isDedicatedCreate?' is-dedicated-create':''}`} label={t('Bots')} title={isCreatingGroup?(isZh?'新建 Grok 群组':'Create Grok Group'):creating?(isZh?'新建 Bot':'New Bot'):(isZh?'Bot 与群组':'Bots and Groups')} icon={isCreatingGroup?'organization':'robot'} onClose={close} closeLabel={t('Close')} busy={busy} dirty={isDedicatedCreate?false:(dirty||membersDirty||drafts.current.size>0||createDirty)} scroll={false} footer={footer} actions={<div className="native-manager-header-actions"><button title={isZh?'刷新列表':'Refresh list'} aria-label={isZh?'刷新列表':'Refresh list'} disabled={loading||busy} onClick={()=>void refresh()}><Icon name="refresh"/></button>{isDedicatedCreate?<button type="button" className="native-manager-switch-all" disabled={busy} onClick={()=>{setDedicatedCreate(false);setCreating(false)}}><Icon name="robot"/>{isZh?'全部管理':'Manage all'}</button>:!creating&&<><button className="native-manager-new" data-native-new-bot="true" disabled={busy} onClick={()=>startCreate('private')}><Icon name="robot"/>{isZh?'新建 Bot':'New bot'}</button><button className="native-manager-new native-manager-new-group" data-native-new-group="true" disabled={busy||!canCreateGrokGroup} onClick={()=>startCreate('group')}><Icon name="organization"/>{isZh?'新建群组':'New group'}</button></>}</div>}>
   {!isCreatingGroup&&<>
    <div className="native-provider-cards">{(['dots','grok'] as BotProvider[]).map(id=>{const status=catalog?.providers.find(value=>value.provider===id);return <button key={id} className="native-provider-card" data-provider={id} aria-pressed={provider===id} onClick={()=>setProvider(provider===id?'all':id)}><span className="native-provider-icon"><BotAvatar provider={id}/></span><span><strong>{id==='dots'?'OpenAI Dot':'Grok Bot'}</strong><small>{status?.bots===undefined?t('Not synced'):t(status.bots===1?'{0} bot':'{0} bots',[status.bots])}{status?.groups!==undefined&&<> · {t(status.groups===1?'{0} group':'{0} groups',[status.groups])}</>}</small></span><em title={status?.checkedAt?new Date(status.checkedAt).toLocaleString():undefined}>{!status?t('Loading…'):status.stale?t('Last synced'):status.available?status.complete?t('Up to date'):t('Partial directory'):t('Unavailable')}</em></button>})}</div>
    <div className="native-manager-stats" role="status"><strong>{catalog?t(catalog.totals.complete?'{0} bots · {1} groups':'Available: {0} bots · {1} groups',[catalog.totals.bots,catalog.totals.groups]):(isZh?'正在同步列表…':'Syncing list…')}</strong><span>{catalog?t('{0} connected to Aexus',[catalog.totals.connected]):''}</span>{catalog&&!catalog.totals.complete&&<span>{isZh?'部分平台结果暂不可用':'Some results are currently unavailable'}</span>}</div>
   </>}
   {visibleProviderErrors.map(value=><div className="native-provider-error" role="status" key={value.provider}><span><b>{botProviderLabel(value.provider)}</b> {t(value.error!)}</span><button type="button" className="native-provider-signin-btn" disabled={busy} onClick={()=>openProviderSignIn(value.provider)}>{value.provider==='dots'?(isZh?'登录 OpenAI Dot':'Sign in to OpenAI Dot'):(isZh?'登录 Grok Bot':'Sign in to Grok Bot')}</button></div>)}
   {(catalog?.providers??[]).filter(value=>!value.available&&!value.error&&(!isCreatingGroup||value.provider==='grok')).map(value=><div className="native-provider-error" role="status" key={`${value.provider}-auth`}><span><b>{botProviderLabel(value.provider)}</b> {value.provider==='dots'?(isZh?'需要登录以启用 OpenAI Dot':'Sign in to enable OpenAI Dot'):(isZh?'需要登录以启用 Grok Bot':'Sign in to enable Grok Bot')}</span><button type="button" className="native-provider-signin-btn" disabled={busy} onClick={()=>openProviderSignIn(value.provider)}>{value.provider==='dots'?(isZh?'登录 OpenAI Dot':'Sign in to OpenAI Dot'):(isZh?'登录 Grok Bot':'Sign in to Grok Bot')}</button></div>)}
   {error&&!confirmation&&<div className="group-error native-manager-message"><p role="alert">{error}</p><div className="native-manager-message-actions">{needsGrokSignIn&&<button type="button" onClick={openGrokSignIn}>{isZh?'登录 Grok Bot':'Sign in to Grok Bot'}</button>}{(drafts.current.size>0||createDirty)&&<button type="button" onClick={()=>{drafts.current.clear();onClose()}}>{t('Discard drafts and close')}</button>}</div></div>}{notice&&<p className="native-manager-message native-manager-notice" role="status">{notice}</p>}
   <div className={`native-manager-workspace${isDedicatedCreate?' is-single-pane':''}`} data-detail-open={!!selected||creating}>
    {!isDedicatedCreate&&<aside className="native-directory"><label className="native-directory-search"><Icon name="search"/><input aria-label={isZh?'搜索 Bot 与群组':'Search bots and groups'} placeholder={t('Search bots and groups…')} value={query} onChange={event=>setQuery(event.target.value)}/></label><nav className="native-directory-filters" aria-label={isZh?'类型筛选':'Filter by type'}>{(['all','private','group'] as const).map(value=><button key={value} aria-pressed={kind===value} onClick={()=>setKind(value)}>{value==='all'?(isZh?'全部':'All'):value==='private'?(isZh?'Bot':'Bots'):(isZh?'群组':'Groups')}</button>)}</nav>
     <div className="native-directory-list">{loading&&!catalog?<div className="native-manager-empty"><span className="spinner"/>{t('Loading…')}</div>:visible.length?visible.map(item=><button className="native-directory-row" key={keyOf(item)} data-native-id={item.nativeId} data-native-kind={item.kind} aria-pressed={selected===keyOf(item)} disabled={busy} onClick={()=>void loadProfile(item)}><span className="native-directory-avatar"><NativeAvatar item={item} items={items}/></span><span><strong>{item.name}</strong><small>{item.kind==='group'?(isZh?`${item.members.length} 位成员`:`${item.members.length} ${item.members.length===1?'member':'members'}`):botProviderLabel(item.provider)}{item.paused&&<> · {t('Paused')}</>}{item.primary&&<> · {t('Primary')}</>}</small></span><i data-connected={!!item.connectionId&&!item.removed} title={t(item.connectionId&&!item.removed?'Connected to Aexus':item.removed?'Disconnected from Aexus':'Available to connect')}/></button>):<div className="native-manager-empty"><Icon name="robot"/>{t('No matching bots or groups')}</div>}</div>
     {!!connections.some(value=>value.removed)&&<details className="native-local-archives"><summary>{t('Aexus archived connections')}</summary>{connections.filter(value=>value.removed).map(value=><div key={value.id}><span>{value.name}</span><button disabled={busy} onClick={()=>void invoke(async()=>{await api.call('bot.restore',{id:value.id});await refresh();onRefresh?.()})}>{t('Restore')}</button></div>)}</details>}
    </aside>}
    <main className="native-manager-detail" ref={detailRef}>
     {creating?<form id={formId+'-create'} className="native-create-form" data-native-create-form={create.kind} onSubmit={submitCreate}>{!isDedicatedCreate&&<button type="button" className="native-detail-back" disabled={busy} onClick={()=>setCreating(false)}><Icon name="arrow-left"/>{t('Directory')}</button>}
      {create.kind==='group'?(
       <p className="native-field-note">{isZh?'Grok Bot · 勾选成员并命名即可立即创建并同步到官方群组':'Grok Bot · Pick members and enter a name to create & sync live'}</p>
      ):(
       <div>
        <h3>{isZh?'新建 Bot':'Create Bot'}</h3>
       </div>
      )}
      {create.kind==='group'&&(
       <div className="grok-group-preview-banner" data-grok-group-preview="true">
        <span className="grok-group-preview-cluster">
         <OfficialGrokGroupCluster members={buildClusterMembers(create.members)} interactive/>
        </span>
        <div>
         <strong>{create.name.trim()||(isZh?'新 Grok 群组':'New Grok Group')}</strong>
         <small>{create.members.length?(isZh?`已选 ${create.members.length} 个 Grok Bot：${selectedCreateMemberNames.slice(0,4).join('、')}${selectedCreateMemberNames.length>4?` 等 ${selectedCreateMemberNames.length} 位`:''}`:`${create.members.length} Grok Bots selected: ${selectedCreateMemberNames.slice(0,4).join(', ')}${selectedCreateMemberNames.length>4?` +${selectedCreateMemberNames.length-4}`:''}`):(isZh?'勾选下方 Grok Bots 成员，立即预览官方动态群头像':'Select Grok Bots below to preview the official animated group avatar')}</small>
        </div>
       </div>
      )}
      {create.kind!=='group'&&<div className="native-form-grid"><label>{t('Provider')}<select aria-label={t('Provider')} disabled={busy} value={create.provider} onChange={event=>setCreate({...create,provider:event.target.value as BotProvider,kind:'private',members:[]})}><option value="grok">Grok Bot</option><option value="dots">OpenAI Dot</option></select></label><label>{t('Type')}<select aria-label={t('Type')} disabled={busy} value={create.kind} onChange={event=>setCreate({...create,kind:event.target.value as 'private'|'group'})}><option value="private">{isZh?'Bot':'Bot'}</option>{create.provider==='grok'&&<option value="group">{isZh?'群组':'Group'}</option>}</select></label></div>}
      <label>{t('Name')}<input autoFocus aria-label={t('Name')} placeholder={create.kind==='group'?(isZh?'例如：科研讨论组 / 运维值班群':'e.g. Research Squad'):(isZh?'输入 Bot 名称':'Bot name')} disabled={busy} maxLength={100} value={create.name} onChange={event=>setCreate({...create,name:event.target.value})}/></label>
      {create.provider==='grok'&&create.kind==='private'&&<label>{t('Role title')}<input aria-label={t('Role title')} placeholder={isZh?'例如：全栈工程师 / 架构师（可选）':'e.g. Research Assistant (optional)'} disabled={busy} maxLength={100} value={create.title} onChange={event=>setCreate({...create,title:event.target.value})}/></label>}
      {create.provider==='grok'&&create.kind==='private'&&(
       <GrokAvatarPicker
        seed={create.name||'new-grok-bot'}
        shape={create.grokShape}
        color={create.grokColor}
        disabled={busy}
        isZh={isZh}
        onChangeShape={grokShape=>setCreate(v=>({...v,grokShape}))}
        onChangeColor={grokColor=>setCreate(v=>({...v,grokColor}))}
       />
      )}
      {create.kind==='group'&&<fieldset className="native-member-picker"><legend>{isZh?'选择 Grok Bot 成员':'Choose Grok Bot members'}</legend><div className="native-member-picker-bar"><span className="native-member-picker-count">{candidates.length?(isZh?`已选 ${create.members.length} / ${candidates.length} 位`:`${create.members.length} / ${candidates.length} selected`):''}</span><button type="button" className="native-select-all-btn" disabled={busy||!candidates.length} onClick={()=>setCreate({...create,members:create.members.length===candidates.length?[]:candidates.map(item=>item.nativeId)})}>{t(create.members.length===candidates.length?'Clear selection':'Select all')}</button></div>{candidates.length>5&&<input type="search" className="native-member-search-input" aria-label={isZh?'搜索 Grok Bot 成员':'Filter Grok Bot members'} placeholder={isZh?'搜索 Grok Bot…':'Filter Grok Bots…'} value={createMemberQuery} onChange={event=>setCreateMemberQuery(event.target.value)}/>}{loading&&!candidates.length?<div className="native-member-loading"><span className="spinner"/><span>{isZh?'正在同步 Grok Bots…':'Loading Grok Bots…'}</span></div>:createMemberCandidates.length?createMemberCandidates.map(item=><label key={item.nativeId}><input type="checkbox" data-member-checkbox={item.nativeId} disabled={busy} checked={create.members.includes(item.nativeId)} onChange={()=>setCreate({...create,members:create.members.includes(item.nativeId)?create.members.filter(id=>id!==item.nativeId):[...create.members,item.nativeId]})}/><span className="native-member-avatar"><BotAvatar provider="grok" bot={binding(item)}/></span><span className="native-member-meta"><strong>{item.name}</strong>{(item.title||item.descriptionPreview)&&<small>{item.title||item.descriptionPreview}</small>}</span></label>):candidates.length?<p className="native-field-note">{isZh?'没有匹配的 Grok Bot':'No matching Grok Bots'}</p>:<div className="native-member-empty"><p className="native-field-note">{isZh?'暂无可用的 Grok Bot，请先同步或创建一个 Grok Bot。':'No Grok Bots available yet. Sync or create a Grok Bot first.'}</p><div className="native-member-empty-actions"><button type="button" disabled={busy||loading} onClick={()=>void refresh()}>{isZh?'重新同步':'Refresh'}</button><button type="button" disabled={busy} onClick={()=>{setDedicatedCreate(false);startCreate('private')}}>{isZh?'新建 Grok Bot':'Create Grok Bot'}</button>{needsGrokSignIn&&<button type="button" onClick={openGrokSignIn}>{isZh?'登录 Grok Bot':'Sign in to Grok Bot'}</button>}</div></div>}</fieldset>}
      <label>{t('Description')}<textarea aria-label={t('Description')} placeholder={create.kind==='group'?(isZh?'描述这个群组的协作目标与规则（可选）':'Describe the group purpose & rules (optional)'):(isZh?'输入 Bot 指令或职责描述':'Instructions or description')} disabled={busy} rows={2} maxLength={8000} value={create.description} onChange={event=>setCreate({...create,description:event.target.value})}/></label>
      <p className="native-field-note">{isZh?'将直接同步到你的官方账号。Aexus 员工访问权限可单独管理。':'Syncs directly to your account. Aexus employee permissions are managed separately.'}{create.provider==='dots'&&<> {isZh?'额外 Dot 的创建配额取决于你的账号权限。':'Additional Dot creation depends on your account availability.'}</>}</p></form>:profileLoading?<div className="native-manager-empty"><span className="spinner"/>{isZh?'正在加载设置…':'Loading settings…'}</div>:profile&&active?<>
      <div className="native-detail-heading"><button type="button" className="native-detail-back" disabled={busy} onClick={()=>{setSelected(null);setProfile(null)}}><Icon name="arrow-left"/>{t('Directory')}</button><div className="native-detail-title"><span className="native-detail-avatar"><NativeAvatar item={active} items={items} interactive/></span><div><h3>{profile.name}</h3><p>{profile.provider==='dots'?'OpenAI Dot':'Grok Bot'} · {profile.kind==='group'?(isZh?'群组':'Group'):'Bot'}{!profile.canManage&&<> · {t('View only')}</>}</p></div></div><button className="primary native-open-conversation" disabled={busy} onClick={()=>void open(active)}>{t('Open conversation')}</button>{profile.actions.includes('delete')&&<button className="native-delete-shortcut native-danger-button" disabled={busy} title={isZh?'从账号删除':'Delete from account'} aria-label={isZh?'删除 Bot 或群组':'Delete bot or group'} onClick={()=>{setError('');setOperationUncertain(false);setConfirmation('delete')}}><Icon name="trash"/></button>}</div>
      <nav className="native-detail-tabs" aria-label={isZh?'设置分区':'Settings sections'}><button aria-pressed={tab==='profile'} onClick={()=>setTab('profile')}>{t('Profile')}</button>{profile.actions.includes('members')&&<button aria-pressed={tab==='members'} onClick={()=>void showMembers()}>{t('Members')} <small>{profile.members.length}</small></button>}<button aria-pressed={tab==='actions'} onClick={()=>setTab('actions')}>{t('Manage')}</button></nav>
      {tab==='profile'?<form id={formId+'-profile'} className="native-profile-form" onSubmit={event=>{event.preventDefault();void save()}}><p className="native-field-note">{isZh?'修改后将同步至官方平台。':'Changes sync directly to the official platform.'}</p>
       {profile.provider==='grok'&&profile.kind==='private'&&(
        <GrokAvatarPicker
         seed={profile.nativeId}
         shape={draft.grokShape}
         color={draft.grokColor}
         avatarUrl={profile.avatarUrl}
         disabled={busy||!profile.canManage}
         isZh={isZh}
         onChangeShape={grokShape=>setDraft(v=>({...v,grokShape}))}
         onChangeColor={grokColor=>setDraft(v=>({...v,grokColor}))}
        />
       )}
       <label>{t('Name')}<input aria-label={t('Name')} maxLength={100} readOnly={busy||!profile.actions.includes('rename')} value={draft.name} onChange={event=>setDraft({...draft,name:event.target.value})}/></label>{profile.provider==='grok'&&profile.kind==='private'&&<label>{t('Role title')}<input aria-label={t('Role title')} maxLength={100} readOnly={busy||!profile.canManage} value={draft.title} onChange={event=>setDraft({...draft,title:event.target.value})}/></label>}<label>{t('Description / instructions')}<textarea aria-label={t('Description')} rows={3} maxLength={8000} readOnly={busy||!profile.actions.includes('configure')} value={draft.description} onChange={event=>setDraft({...draft,description:event.target.value})}/></label>{profile.provider==='dots'&&<p className="native-field-note">{isZh?'Dot 描述当前为只读显示；可在此修改名称与运行控制。':'Dot descriptions are read-only. Name, primary selection and runtime controls are available here.'}</p>}
       </form>:tab==='members'?<section className="native-members-section">
       <div className="grok-group-preview-banner">
        <span className="grok-group-preview-cluster">
         <OfficialGrokGroupCluster members={buildClusterMembers(memberIds)} interactive/>
        </span>
        <div>
         <strong>{profile.name}</strong>
         <small>{isZh?`当前已选 ${memberIds.length} 位 Grok Bot 成员（保存后实时同步到官方 Grok 群组）`:`${memberIds.length} Grok Bot members selected (syncs live to official Grok group on save)`}</small>
        </div>
       </div>
       <p className="native-field-note">{isZh?'勾选要加入该群组的 Grok Bot，点击底部「保存成员」一次性同步。':'Select Grok Bots for this group, then click Save members.'}</p><input aria-label={isZh?'搜索成员':'Search members'} placeholder={t('Search bots…')} value={memberQuery} onChange={event=>setMemberQuery(event.target.value)}/><div className="native-member-selection"><span>{t('{0} selected',[memberIds.length])}</span><button disabled={memberLoading||busy} onClick={()=>setMemberIds(memberIds.length===candidates.length?[]:candidates.map(item=>item.nativeId))}>{t(memberIds.length===candidates.length?'Clear selection':'Select all')}</button></div><div className="native-member-picker">{memberLoading?<span className="spinner"/>:memberCandidates.map(item=><label key={item.nativeId}><input type="checkbox" data-member-checkbox={item.nativeId} disabled={busy} checked={memberIds.includes(item.nativeId)} onChange={()=>setMemberIds(memberIds.includes(item.nativeId)?memberIds.filter(id=>id!==item.nativeId):[...memberIds,item.nativeId])}/><span className="native-member-avatar"><BotAvatar provider="grok" bot={binding(item)}/></span><span className="native-member-meta"><strong>{item.name}</strong>{(item.title||item.descriptionPreview)&&<small>{item.title||item.descriptionPreview}</small>}</span></label>)}</div></section>:<section className="native-actions-section"><h4>{isZh?'账号与运行控制':'Account & Runtime Controls'}</h4><div className="native-action-grid">{profile.actions.filter(action=>actionLabels[action]&&!(action==='pause'&&profile.paused)&&!(action==='resume'&&!profile.paused)&&!(action==='primary'&&profile.primary)).map(action=><button key={action} disabled={busy} onClick={()=>void act(action)}><Icon name={action==='pause'?'debug-pause':action==='resume'?'play':action==='duplicate'?'copy':'refresh'}/>{t(actionLabels[action])}</button>)}</div><h4>{t('Aexus connection')}</h4><button disabled={busy} onClick={()=>void localAccess()}><Icon name="person"/>{t('Authorized people')}</button>{connected&&<><button disabled={busy} onClick={()=>setLocal({bot:connected,mode:'edit'})}><Icon name="edit"/>{t('Aexus display alias')}</button><button disabled={busy} onClick={()=>setLocal({bot:connected,mode:'remove'})}>{t('Disconnect from Aexus')}</button></>}{profile.provider==='dots'&&<button onClick={()=>setAppearance(profile.nativeId)}>{isZh?'查看外观':'Appearance'}</button>}
       {profile.actions.includes('delete')&&<div className="native-danger-zone"><h4>{isZh?'从账号删除':'Delete from account'}</h4><p>{isZh?'此操作会从官方账号中移除该 Bot 或群组（不仅断开 Aexus 连接）。现有本地文字记录会保留。':'This removes the bot or group from your account, not only its Aexus connection. Existing Aexus text history is retained.'}</p></div>}</section>}
     </>:<div className="native-manager-welcome"><Icon name="robot"/><h3>{isZh?'集中管理你的 Bot 与群组':'All your Bots & Groups, together'}</h3><p>{isZh?'在左侧选择任意 Bot 或群组，即可打开对话、编辑设置、管理成员或控制连接。':'Choose a bot or group to open its conversation, edit settings, manage group members or control its connection.'}</p></div>}
    </main>
   </div>
  </MessageWorkspace>
  {createPortal(<div className="native-manager-overlays" onKeyDown={event=>{if(event.key==='Escape'&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();if(!busy){if(confirmation)setConfirmation(null);else close()}}}}>
  {confirmation&&profile&&<div className="native-management-confirm"><div className="native-confirm-shade"/><section role="alertdialog" aria-modal="true" aria-label={confirmation==='delete'?(isZh?'删除 Bot 或群组':'Delete bot or group'):(isZh?'开启全新对话':'Start a fresh conversation')}><h3>{confirmation==='delete'?(isZh?'删除 Bot 或群组':'Delete bot or group'):(isZh?'开启全新对话':'Start a fresh conversation')}</h3><strong>{profile.name}</strong>{error&&<p className="native-confirm-error" role="alert">{t(error)}</p>}<p>{confirmation==='delete'?(isZh?'该 Bot 或群组及其远端记录将被移除，Aexus 会保留现有本地文字记录。':'This bot or group and its remote history will be removed. Aexus retains its existing text records.'):(isZh?'将开启一段全新对话，现有本地历史记录会保留。':'The bot will begin a new conversation. Existing Aexus history is retained.')}</p><footer><button disabled={busy} onClick={()=>setConfirmation(null)}>{t('Cancel')}</button><button className={confirmation==='delete'?'native-danger-button':'primary'} disabled={busy} onClick={()=>void(confirmation==='delete'?remove():control('new-conversation'))}>{busy?t('Saving…'):operationUncertain?t('Verify result'):confirmation==='delete'?(isZh?'确认删除':'Delete'):(isZh?'开启新对话':'Start new conversation')}</button></footer></section></div>}
  {access&&<BotAccessDialog id={access.id} name={access.name} onClose={()=>setAccess(null)} onRefresh={onRefresh}/>}
  {local&&<BotConnectionDialog {...local} onClose={()=>setLocal(null)} onSaved={()=>{setLocal(null);void refresh();onRefresh?.()}}/>}
  {appearance&&<BotAppearanceDialog id={appearance} onClose={()=>setAppearance(null)}/>}
 </div>,portalContainer)}
 </>
}
