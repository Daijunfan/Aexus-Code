import {onPluginFlush} from '../plugins'
import {useBeforeUnloadGuard} from './useBeforeUnloadGuard'
import {CONVERSATION_ROLE_LABELS} from '../../../shared/conversation-controls'
import {useEffect,useId,useLayoutEffect,useRef,useState,lazy,Suspense} from 'react'
import {employeeReady,type Store,type StoredSession} from '../../../shared/types'
import {resolveEmployeeHost} from '../../../shared/employee-host'
import type {EmployeeProfileData,ProfileMembership} from '../../../shared/employee-profile'
import {rolePolicy} from '../../../shared/roles'
import {ENGINE_DEFINITIONS} from '../../../shared/engines'
import {affectsMembers} from '../../../shared/store-changes'
import {api} from '../api'
import {createRefreshQueue,retainEqual} from '../snapshot'
import {interfaceLanguage,translate as uiText,useI18n} from '../i18n'
import {EmployeeForm} from '../office/OfficeForms'
import {activeDialog,isEmbeddedKeyInScope} from '../office/useDialogFocus'
import {hasVisibleFloatingMenu,isSurfaceNodeActive} from '../chat/useMessageSurfaceVisible'
import {resolveScopedPortalContainer,resolveScopedRoot} from '../runtime/hostContext'
import {isImeComposing} from '../utils/clientPlatform'
import {EmployeePortrait} from './EmployeePortrait'
import {EngineMark} from './EngineMark'
import {ConversationWorkspace} from './ConversationWorkspace'
import {StorageHostBadge} from './StorageHostBadge'
import {useCloudHosts} from './useCloudHosts'
import '../styles/employee-profile.css'
import '../styles/storage-migration.css'
import {useMessenger} from './useMessenger'
import {BackButton} from './BackButton'
import {Icon} from './Icon'
import {MessageWorkspace,MessageWorkspaceNav} from './MessageWorkspace'

const StorageMigrationModal=lazy(()=>import('./StorageMigrationModal').then(m=>({default:m.StorageMigrationModal})))

type ProfileView='agent'|'messages'
type Section=ProfileView|'edit'
const tabs=[['agent','Overview','概览','person'],['messages','Chats & Groups','会话与群组','comment-discussion']] as const

/** Shared employee profile in Agent workbench and Messages. Discovery never starts an engine. */
export function EmployeeProfile({employee,store:_deprecatedStore,onBack,onWorkspace,backLabel='Back to conversation',workspace=false}:{employee:StoredSession;store?:Store;onBack:()=>void;onWorkspace:()=>void;backLabel?:string;workspace?:boolean}){
 useI18n()
 const isZh=interfaceLanguage()==='zh-CN'
 const tabText=(en:string,zh:string)=>isZh?zh:en
 const messenger=useMessenger(),[data,setData]=useState<EmployeeProfileData|null>(null),[error,setError]=useState(''),[section,setSection]=useState<Section>('agent'),[reload,setReload]=useState(0),[loading,setLoading]=useState(true)
 const [shared,setShared]=useState<{conversation:string;folder:string}|null>(null),[dirty,setDirty]=useState(false),[saving,setSaving]=useState(false),[discard,setDiscard]=useState(false),[migrating,setMigrating]=useState(false)
 const {hostById}=useCloudHosts(true)
 const hostInfo=resolveEmployeeHost(employee,hostById,data?.workspace.host)
 const discardAction=useRef<(()=>void)|null>(null),surface=useRef<HTMLDivElement>(null),pending=useRef(0),refresh=()=>setReload(n=>n+1)
 const edit=section==='edit',tabId=useId(),returnSection=useRef<ProfileView>('agent')
 // Edit replaces its trigger inside the same dialog, so the initial dialog focus won't run again.
 useLayoutEffect(()=>{
  if(edit)surface.current?.focus({preventScroll:true})
 },[edit])
 useEffect(()=>{
  let alive=true,timer:ReturnType<typeof setTimeout>|undefined
  const load=createRefreshQueue(async()=>{try{const result=await api.call<EmployeeProfileData>('card.profile',{id:employee.id});if(alive){setData(previous=>retainEqual(previous,result));setError('')}}catch(cause){if(alive){setData(null);setError((cause as Error).message)}}finally{if(alive)setLoading(false)}})
  setLoading(true);void load()
  const off=api.onEvent(event=>{if((event.channel==='store:changed'?affectsMembers(event.payload):['chat:changed','client:connected'].includes(event.channel)||event.channel==='channel:changed'&&!['reads','deliveries'].includes(event.payload?.kind))&&!timer)timer=setTimeout(()=>{timer=undefined;void load()},100)})
  return()=>{alive=false;off();clearTimeout(timer)}
 },[employee.id,reload])
 useEffect(()=>()=>{pending.current++},[employee.id])
 const exitState=useRef({dirty,saving});exitState.current={dirty,saving}
 useBeforeUnloadGuard(()=>exitState.current.dirty||exitState.current.saving)
 const leaveEditor=()=>{exitState.current={dirty:false,saving:false};setDirty(false);setSaving(false);setDiscard(false);setSection(returnSection.current)}
 useEffect(()=>onPluginFlush(async()=>{if(exitState.current.saving)throw Error('Wait for profile changes to finish saving.');if(exitState.current.dirty){discardAction.current=leaveEditor;setDiscard(true);throw Error('Save or discard profile changes before leaving.')}}),[employee.id])
 const guardLeave=(action:()=>void)=>{if(saving)return;if(dirty){discardAction.current=action;setDiscard(true)}else action()}
 const back=()=>guardLeave(edit?leaveEditor:onBack)
 useLayoutEffect(()=>{
  const node=surface.current
  if(workspace||shared||migrating||!node)return
  const panel=node.closest('.employee-profile-panel')
  const key=(event:KeyboardEvent)=>{
   if(event.key!=='Escape'||event.defaultPrevented||isImeComposing(event)||!isSurfaceNodeActive(node))return
   const scopeRoot=resolveScopedRoot(node),portalRoot=resolveScopedPortalContainer(node)
   if(!isEmbeddedKeyInScope(event,scopeRoot,portalRoot,true)||hasVisibleFloatingMenu(node))return
   if((activeDialog(node)??null)!==node.closest('[aria-modal="true"]'))return
   event.preventDefault()
   event.stopPropagation()
   if(panel)guardLeave(onBack)
   else back()
  }
  // Only the sidebar dialog owns BODY keys. The inline workbench handles its own subtree.
  if(panel){
   window.addEventListener('keydown',key,true)
   return()=>window.removeEventListener('keydown',key,true)
  }
  node.addEventListener('keydown',key)
  return()=>node.removeEventListener('keydown',key)
 },[workspace,shared,migrating,back])
 const configure=()=>guardLeave(()=>void api.call('view.open',{kind:'settings'}).catch(cause=>setError(cause.message)))
 const choose=(next:Section)=>{pending.current++;if(!edit)returnSection.current=section;setSection(next);surface.current?.querySelector('.profile-scroll')?.scrollTo({top:0});setError('')}
 const openConversation=(membership?:ProfileMembership)=>{pending.current++;void api.call('view.open',membership?(membership.kind==='group'?{kind:'messages',chatId:membership.id}:{kind:'news',channelId:membership.id}):{kind:'messages',employee:employee.id}).catch(cause=>setError(cause.message))}
 const openShared=(member:ProfileMembership,own=true)=>{if(member.workspace)setShared({conversation:member.conversation,folder:own?member.workspace.memberDirectory??'':''})}
 const person=data?.employee??employee
 const cloneEmployee=()=>guardLeave(()=>void api.call('view.open',{kind:'clone',employee:employee.id}).catch(cause=>setError(cause.message)))
 const conversationWorkspaceNote='Employees use their assigned workspace. Group files remain shared; authorized channel access is read-only. Joining does not create another employee folder.'
 const membershipRow=(member:ProfileMembership)=><button type="button" key={member.conversation} className="profile-row" data-profile-membership={member.conversation} onClick={()=>openConversation(member)}><span className={'profile-row-icon '+member.kind}><Icon name={member.kind==='group'?'organization':'radio-tower'}/></span><span className="profile-row-copy"><strong>{member.name}</strong><small>{uiText(member.kind==='group'?'Group':'Channel')} · {member.role==='reader'?uiText('Authorized reader'):uiText(CONVERSATION_ROLE_LABELS[member.role==='administrator'?'admin':member.role])}{member.muted?' · '+uiText('Muted'):''}</small></span><Icon name="chevron-right"/></button>
 const content=<div className="employee-profile-page" ref={surface} tabIndex={edit?-1:undefined} data-profile-employee={employee.id} data-profile-view={section}>
  {!workspace&&<header className="employee-profile-header"><BackButton disabled={saving} label={edit?'Back to employee profile':backLabel} onClick={back}/><strong>{uiText(edit?'Edit employee':'Employee details')}</strong><button type="button" className="profile-icon-button" aria-label={uiText('Refresh employee profile')} title={uiText('Refresh employee profile')} disabled={loading||saving} onClick={refresh}><Icon name="refresh"/></button></header>}
  {error&&<div className="profile-error" role="alert"><Icon name="info"/><span>{error}</span><button onClick={refresh}>{uiText('Retry')}</button></div>}
  {discard&&<div className="profile-discard" role="alert"><p>{uiText('Discard unsaved profile changes?')}</p><button onClick={()=>setDiscard(false)}>{uiText('Keep editing')}</button><button onClick={()=>{setDiscard(false);setDirty(false);exitState.current.dirty=false;const action=discardAction.current;discardAction.current=null;action?.()}}>{uiText('Discard changes')}</button></div>}
  {edit?<div className="profile-scroll profile-edit"><EmployeeForm key={section} employee={employee} onDirtyChange={setDirty} onSavingChange={setSaving} onConfigure={configure} onMigrate={()=>guardLeave(()=>setMigrating(true))} onSave={async fields=>{await api.call('card.update',{id:employee.id,patch:{title:fields.title,avatar:fields.avatar,color:fields.color,accessory:fields.accessory,role:fields.role}});setDirty(false);setSection(returnSection.current);refresh();return true}} onBound={()=>{setSection(returnSection.current);refresh()}}/></div>:<>
   <div className="profile-hero"><div className="profile-portrait"><EmployeePortrait employeeId={person.id} engine={person.engine} avatar={person.avatar} color={person.color} large/></div><div className="profile-hero-copy"><span className="profile-eyebrow">{uiText('YOUR TEAMMATE')}</span><h1>{person.title}</h1><p>{person.role||uiText('Your AI teammate')}</p><div className="profile-badges"><StorageHostBadge location={hostInfo.location} hostId={hostInfo.hostId} hostName={hostInfo.hostName} hostAddress={hostInfo.hostAddress} os={hostInfo.os} distribution={hostInfo.distribution} executionKind={hostInfo.executionKind} path={data?.workspace.cwd??employee.cwd} size="sm" showMode={hostInfo.isCloud}/><span title={uiText('Read-only in employee details')}><Icon name="lock"/>{uiText(rolePolicy(person.managementRole).label)}</span><span title={uiText('Engine fixed at creation')}><EngineMark engine={person.engine} size={16}/>{ENGINE_DEFINITIONS[person.engine].label}</span></div></div></div>
   <div className="profile-quick-actions"><button type="button" onClick={()=>openConversation()}><Icon name="comment-discussion"/>{uiText('Message')}</button><button type="button" disabled={!data?.canEditProfile||!employeeReady(employee)} onClick={cloneEmployee}><Icon name="git-branch"/>{uiText('Clone')}</button><button type="button" disabled={!data?.canEditProfile} onClick={()=>choose('edit')}><Icon name="edit"/>{uiText('Edit profile')}</button></div>
   {!workspace&&<nav className="profile-tabs" role="tablist" aria-label={uiText('Employee profile sections')}>{tabs.map(([id,labelEn,labelZh,icon],index)=><button type="button" role="tab" key={id} id={tabId+'-'+id} data-profile-tab={id} aria-label={tabText(labelEn,labelZh)} aria-selected={section===id} aria-controls={tabId+'-panel'} tabIndex={section===id?0:-1} onClick={()=>choose(id)} onKeyDown={event=>{if(event.nativeEvent.isComposing||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();const next=event.key==='Home'?0:event.key==='End'?tabs.length-1:(index+(event.key==='ArrowLeft'?-1:1)+tabs.length)%tabs.length;choose(tabs[next][0]);event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus()}}><Icon name={icon}/><span>{tabText(labelEn,labelZh)}</span>{id==='messages'&&!!data?.memberships.length&&<b>{data.memberships.length}</b>}</button>)}</nav>}
   <div className="profile-scroll" role="tabpanel" id={tabId+'-panel'} aria-labelledby={tabId+'-'+section} tabIndex={0} aria-busy={loading}>
    {!data&&!error&&<Empty icon="loading" text="Loading employee profile…"/>}
    {data&&<>
     {section==='agent'&&<>
      <section className="profile-section"><header><h2>{uiText('Agent identity')}</h2><span>{uiText(hostInfo.isCloud?'Cloud workspace':'Local workspace')}</span></header><div className="profile-card"><div className="profile-company-identity"><span className="profile-row-icon company"><Icon name="person"/></span><div><strong>{person.title}</strong><small>{uiText(rolePolicy(person.managementRole).label)} · {data.workspace.mode==='work'?uiText('Plugin workspace'):hostInfo.isCloud?tabText('Cloud','云端'):tabText('Local','本机')}</small></div></div><p className="profile-role-description">{uiText(rolePolicy(person.managementRole).description)}</p><dl className="profile-facts"><div><dt>{uiText('Role')}</dt><dd>{uiText(rolePolicy(person.managementRole).label)}<Icon name="lock"/></dd></div><div><dt>{uiText('Coding agent')}</dt><dd>{ENGINE_DEFINITIONS[person.engine].label}<Icon name="lock"/></dd></div><div><dt>{uiText('Model')}</dt><dd>{person.model||uiText('Configured default')}</dd></div><div><dt>{uiText('Execution location')}</dt><dd><StorageHostBadge location={hostInfo.location} hostId={hostInfo.hostId} hostName={hostInfo.hostName} hostAddress={hostInfo.hostAddress} os={hostInfo.os} distribution={hostInfo.distribution} executionKind={hostInfo.executionKind} path={data.workspace.cwd} size="sm" showMode={hostInfo.isCloud}/></dd></div></dl></div></section>
      <section className="profile-section"><header><h2>{uiText('Agent workspace')}</h2><StorageHostBadge location={hostInfo.location} hostId={hostInfo.hostId} hostName={hostInfo.hostName} hostAddress={hostInfo.hostAddress} os={hostInfo.os} distribution={hostInfo.distribution} executionKind={hostInfo.executionKind} path={data.workspace.cwd} compact/></header><div className="profile-card"><button type="button" className="profile-row" onClick={onWorkspace}><span className="profile-row-icon company"><Icon name="files"/></span><span className="profile-row-copy"><strong>{uiText('Personal workspace')}</strong><code>{data.workspace.cwd}</code><small>{hostInfo.isCloud?(hostInfo.hostName?`${tabText('On cloud host','位于云端主机')} · ${hostInfo.hostName}`:tabText('On cloud host','位于云端主机')):tabText('This device','本机')}</small></span><Icon name="chevron-right"/></button>{data.canEditProfile&&<div className="profile-workspace-card-actions"><small>{tabText('Move workspace files and execution host between this device and cloud hosts.','可在本机与云端主机之间迁移工作区文件与运行位置。')}</small><button type="button" className="storage-migrate-trigger" data-employee-migrate-trigger="true" disabled={!employeeReady(employee)} onClick={()=>setMigrating(true)}><Icon name="arrow-swap"/><span>{uiText('Migrate host / storage…')}</span></button></div>}</div></section>
     </>}
     {section==='messages'&&<>
      <section className="profile-section"><header><h2>{uiText('Conversation identities')}</h2></header><div className="profile-card"><button type="button" className="profile-row profile-private-chat" onClick={()=>openConversation()}><span className="profile-row-icon messages"><Icon name="comment-discussion"/></span><span className="profile-row-copy"><strong>{uiText('Private conversation')}</strong><small>{person.title} · {uiText('Direct messages with you')}</small></span><Icon name="chevron-right"/></button></div></section>
      <section className="profile-section"><header><h2>{uiText('Groups and channels')}</h2><span>{uiText('{0} groups · {1} channels',[data.memberships.filter(member=>member.kind==='group').length,data.memberships.filter(member=>member.kind==='channel').length])}</span></header><div className="profile-card">{data.memberships.length?data.memberships.map(membershipRow):<Empty icon="organization" text="No group or channel memberships"/>}</div></section>
      {!!data.memberships.some(member=>member.workspace)&&<section className="profile-section"><header><h2>{uiText('Conversation workspaces')}</h2></header><p className="profile-section-note">{uiText(conversationWorkspaceNote)}</p>{data.memberships.filter(member=>member.workspace).map(member=><article className="profile-card profile-folder-card" key={member.conversation}><header><span className={'profile-row-icon '+member.kind}><Icon name={member.kind==='group'?'organization':'radio-tower'}/></span><div><h3>{member.name}</h3><small>{member.role==='reader'?uiText('Authorized reader'):uiText(CONVERSATION_ROLE_LABELS[member.role==='administrator'?'admin':member.role])}</small></div></header>{member.workspace?<><button type="button" className="profile-row" disabled={!member.canOpenWorkspace} onClick={()=>openShared(member,false)}><Icon name="file-media"/><span className="profile-row-copy"><strong>{uiText('User originals')}</strong><code>{member.workspace.root}</code><small>{uiText(member.kind==='group'?'Editable by every member · You and the Secretary administer':'Read-only for employees · Editable by you')}</small></span><Icon name="chevron-right"/></button><button type="button" className="profile-row profile-member-folder" disabled={!member.canOpenWorkspace} onClick={()=>openShared(member)}><Icon name="folder"/><span className="profile-row-copy"><strong>{member.workspace.memberDirectory}</strong><code>{member.workspace.memberPath}</code><small>{member.kind==='group'?tabText('Shared group files','群组共享文件'):tabText('Personal work folder','个人工作目录')}</small></span><Icon name="chevron-right"/></button></>:<p className="profile-error">{member.workspaceError}</p>}</article>)}</section>}
      {messenger&&<section className="profile-section"><header><h2>{uiText('Shared in this private chat')}</h2></header><div className="profile-content-links">{[['files','Files','file-text'],['media','Media','file-media'],['links','Links','link'],['saved','Saved','bookmark'],['pinned','Pinned','pinned']].map(([filter,label,icon])=><button key={filter} onClick={()=>{messenger.setLibrary({conversation:'employee:'+employee.id,filter});onBack()}}><Icon name={icon}/>{uiText(label)}</button>)}</div></section>}
     </>}
    </>}
   </div>
  </>}
  {shared&&<ConversationWorkspace conversation={shared.conversation} initialFolder={shared.folder} backLabel="Back to employee profile" onClose={()=>setShared(null)}/>}
  {migrating&&<Suspense fallback={null}><StorageMigrationModal entityKind="employee" entityId={employee.id} entityName={person.title} employee={employee} current={{kind:hostInfo.location,hostId:hostInfo.hostId,hostName:hostInfo.hostName,os:hostInfo.os,directory:data?.workspace.cwd??employee.cwd,executionKind:hostInfo.executionKind}} onClose={()=>setMigrating(false)} onMigrated={()=>refresh()}/></Suspense>}
 </div>
 return workspace?<MessageWorkspace className="message-profile profile-sheet" size="md" navLayout="tabs" title={uiText(edit?'Edit employee':'Employee details')} subtitle={person.title+' · '+uiText(rolePolicy(person.managementRole).label)} icon={<EmployeePortrait employeeId={person.id} engine={person.engine} avatar={person.avatar} color={person.color}/>} label={uiText('Employee information')} closeLabel={uiText(edit?'Back to employee profile':backLabel)} onClose={back} onEscape={()=>guardLeave(onBack)} busy={saving} dirty={dirty} scroll={false} actions={<button type="button" className="profile-icon-button" aria-label={uiText('Refresh employee profile')} title={uiText('Refresh employee profile')} disabled={loading||saving||dirty} onClick={refresh}><Icon name="refresh"/></button>} navigation={!edit&&<MessageWorkspaceNav label={uiText('Employee profile sections')} value={section} disabled={saving} items={tabs.map(([id,labelEn,labelZh,icon])=>({id,label:tabText(labelEn,labelZh),icon}))} onChange={id=>choose(id as Section)}/>}>
  {content}
 </MessageWorkspace>:content
}
function Empty({icon,text}:{icon:string;text:string}){return <div className="profile-empty"><Icon name={icon}/><p>{uiText(text)}</p></div>}
