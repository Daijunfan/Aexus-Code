import {onPluginFlush} from '../plugins'
import {useBeforeUnloadGuard} from './useBeforeUnloadGuard'
import {useEffect,useId,useMemo,useRef,useState} from 'react'
import type {Store,StoredSession} from '../../../shared/types'
import {engineDefinition} from '../../../shared/engines'
import type {ChatGroupKind,ChatGroupView} from '../../../shared/chat-groups'
import {api} from '../api'
import {translate as t,useI18n} from '../i18n'
import {appStore,useAvatarCatalog,useEmployeesMap} from '../state/appStore'
import {AppSelect} from './AppSelect'
import {ConversationControls} from './ConversationControls'
import {EmployeePortrait} from './EmployeePortrait'
import {Icon} from './Icon'
import {MessageWorkspace,MessageWorkspaceNav} from './MessageWorkspace'
import {resolveEmployeeHost,stripTrailingSlashes} from '../../../shared/employee-host'
import {EmployeeHostBadge} from './StorageHostBadge'
import {StorageFolderFields} from './StorageFolderFields'
import {useCloudHosts} from './useCloudHosts'
import type {StorageFolderInput} from '../../../shared/storage-folder'
import '../styles/group-chat.css'
import '../styles/creation-forms.css'

const normalizeDir=stripTrailingSlashes

type Props={store?:Store;group?:ChatGroupView;kind?:ChatGroupKind;onClose:()=>void;onSaved:(group:ChatGroupView)=>void}
/** Existing groups save each management action through their own Core policy. */
export function GroupEditor(props:Props){return props.group?<ConversationControls conversation={'group:'+props.group.id} store={props.store} onClose={props.onClose}/>:<GroupCreation {...props}/>}

const DEFAULT_CHANNEL_PUBLISHERS=3
function defaultChannelPublishers(sessions:readonly StoredSession[]){
 const active=sessions.filter(card=>!card.deleting)
 const nonSecretaries=active.filter(card=>card.managementRole!=='secretary')
 const pool=nonSecretaries.length>=DEFAULT_CHANNEL_PUBLISHERS?nonSecretaries:[...nonSecretaries,...active.filter(card=>card.managementRole==='secretary')]
 return pool.slice(0,DEFAULT_CHANNEL_PUBLISHERS).map(card=>card.id)
}
function GroupCreation({store:propStore,kind='group',onClose,onSaved}:Props){
 useI18n()
 useAvatarCatalog()
 const employeesMap=useEmployeesMap()
 const sessions=useMemo(()=>propStore?.sessions??Array.from(employeesMap.values()),[propStore?.sessions,employeesMap])
 const isChannel=kind==='channel'
 const formId='group-create-'+useId().replace(/:/g,''),[step,setStep]=useState('members'),inFlight=useRef(false),completed=useRef(false),attempt=useRef({signature:'',id:crypto.randomUUID()})
 const initialSelectedRef=useRef<string[]|null>(null)
 if(initialSelectedRef.current===null)initialSelectedRef.current=isChannel?defaultChannelPublishers(propStore?.sessions??Array.from(appStore.getEmployeesMap().values())):[]
 const [storage,setStorage]=useState<StorageFolderInput>({mode:'create'}),[name,setName]=useState(''),[selected,setSelected]=useState<string[]>(initialSelectedRef.current),[owner,setOwner]=useState(''),[query,setQuery]=useState(''),[busy,setBusy]=useState(false),[discard,setDiscard]=useState(false),[error,setError]=useState('')
 const {hosts,hostById}=useCloudHosts(true)
 const selectionChanged=selected.length!==initialSelectedRef.current.length||selected.some((id,index)=>id!==initialSelectedRef.current![index])
 const exitState=useRef({dirty:false,busy});exitState.current={dirty:!!name.trim()||selectionChanged||JSON.stringify(storage)!=='{"mode":"create"}',busy};useBeforeUnloadGuard(()=>!completed.current&&(exitState.current.dirty||exitState.current.busy))
 useEffect(()=>onPluginFlush(async()=>{if(!completed.current&&(exitState.current.dirty||exitState.current.busy)){setError('Finish or cancel group creation before leaving.');throw Error('Finish or cancel group creation before leaving.')}}),[])
 const cards=sessions.filter(card=>!card.deleting),needle=query.trim().toLocaleLowerCase(),shown=cards.filter(card=>{if(!needle)return true;const hi=resolveEmployeeHost(card,hostById);return [card.title,card.cwd,hi.isCloud?'cloud 云端':'local 本机',hi.hostName].filter(Boolean).join(' ').toLocaleLowerCase().includes(needle)}),ownerId=selected.includes(owner)?owner:selected[0]??''
 const close=()=>{if(inFlight.current)return;if(exitState.current.dirty)setDiscard(true);else onClose()}
 const save=async()=>{if(inFlight.current)return;inFlight.current=true;setBusy(true);setError('');try{const customFolder=storage.mode==='create'?storage.folderName?.trim()||undefined:undefined,selectedHost=storage.hostId?hosts.find(host=>host.id===storage.hostId):undefined,omitDefaultRemoteDir=storage.mode==='create'&&Boolean(storage.hostId)&&Boolean(selectedHost?.defaultDirectory)&&normalizeDir(storage.directory)===normalizeDir(selectedHost?.defaultDirectory),effectiveDirectory=omitDefaultRemoteDir?undefined:storage.directory?.trim()||undefined,values={name:name.trim(),kind,members:selected,ownerId,storage:{mode:storage.mode,...(storage.hostId?{hostId:storage.hostId}:{}),...(effectiveDirectory?{directory:effectiveDirectory}:{}),...(customFolder?{folderName:customFolder}:{})}},signature=JSON.stringify(values);if(signature!==attempt.current.signature)attempt.current={signature,id:crypto.randomUUID()};const result=await api.call<ChatGroupView>('chat.create',{...values,clientRequestId:attempt.current.id});completed.current=true;onSaved(result)}catch(cause){setError((cause as Error).message)}finally{inFlight.current=false;setBusy(false)}}
 const channelSubtitle=selected.length>0?t(selected.length===1?'{0} publisher posts independently':'{0} publishers post independently',[selected.length]):t('Publishers post independently')
 return <MessageWorkspace size="md" navLayout="tabs" className="group-creation-dialog" title={t(isChannel?'New channel':'New group')} subtitle={isChannel?channelSubtitle:t('Choose a name, members and group owner')} icon={isChannel?'megaphone':'organization'} closeLabel={t(isChannel?'Close channel editor':'Close group editor')} onClose={()=>discard?setDiscard(false):close()} busy={busy} dirty={!completed.current&&exitState.current.dirty} navigation={<MessageWorkspaceNav label={t(isChannel?'Channel creation sections':'Group creation sections')} value={step} disabled={busy||discard} items={[{id:'members',label:t(isChannel?'Channel and publishers':'Group and members'),icon:isChannel?'megaphone':'organization'},{id:'storage',label:t('Storage folder'),icon:'folder-opened'}]} onChange={setStep}/>} footer={<><span className="message-workspace-footer-note">{t(isChannel?(selected.length===1?'{0} publisher':'{0} publishers'):(selected.length===1?'{0} member':'{0} members'),[selected.length])}</span><button type="button" disabled={busy} onClick={onClose}>{t('Cancel')}</button><button form={formId} type="submit" className="primary" disabled={busy||discard||!name.trim()||!selected.length||selected.length>200||storage.hostId===''||storage.mode==='bind'&&!storage.directory}>{t(busy?'Creating…':isChannel?'Create channel':'Create group')}</button></>}>
   {discard&&<div className="creation-discard" role="alert"><p>{t('Discard unsaved form changes?')}</p><button type="button" onClick={()=>setDiscard(false)}>{t('Keep editing')}</button><button type="button" onClick={onClose}>{t('Discard changes')}</button></div>}
   <form id={formId} className="group-creation-body" inert={discard} onSubmit={event=>{event.preventDefault();if(!busy&&name.trim()&&selected.length&&selected.length<=200)void save()}}>
    <section className="group-create-members-page" hidden={step!=='members'}>
    <label>{t(isChannel?'Channel name':'Group name')}<input autoFocus name="chat-name" maxLength={80} placeholder={t(isChannel?'e.g. Daily briefing':'e.g. Product team')} disabled={busy} value={name} onChange={event=>setName(event.target.value)}/></label>
    <div className="group-creation-pair" style={{gridTemplateColumns:'1fr'}}><label>{t(isChannel?'Channel owner':'Group owner')}<AppSelect aria-label={t(isChannel?'Channel owner':'Group owner')} name="chat-owner" value={ownerId} disabled={busy||!selected.length} onChange={event=>setOwner(event.target.value)}>{!selected.length&&<option value="">{t(isChannel?'Choose publishers first':'Choose members first')}</option>}{cards.filter(card=>selected.includes(card.id)).map(card=><option key={card.id} value={card.id}>{card.title}</option>)}</AppSelect></label></div>

    <div className="group-member-heading"><strong>{t(isChannel?'Publishers':'Members')}</strong><span>{selected.length} / 200</span><button type="button" disabled={busy||!selected.length} onClick={()=>setSelected([])}>{t('Clear')}</button></div>
    <label className="management-search"><Icon name="search"/><input aria-label={t(isChannel?'Search publishers':'Search group members')} placeholder={t('Search employees')} value={query} onChange={event=>setQuery(event.target.value)}/></label>
    <div className="group-member-options group-creation-members">{shown.map(card=><label key={card.id} data-selected={selected.includes(card.id)}><input type="checkbox" checked={selected.includes(card.id)} disabled={busy||!selected.includes(card.id)&&selected.length>=200} onChange={()=>setSelected(previous=>previous.includes(card.id)?previous.filter(id=>id!==card.id):[...previous,card.id])}/><EmployeePortrait employeeId={card.id} avatar={card.avatar} color={card.color}/><span><strong style={{display:'inline-flex',alignItems:'center',gap:6,flexWrap:'wrap'}}>{card.title}<EmployeeHostBadge employee={card} hosts={hostById} size="xs"/></strong><small>{card.role||engineDefinition(card.engine).label}</small></span>{ownerId===card.id&&<em className="conversation-role-badge owner"><Icon name="star-full"/>{t(isChannel?'Channel owner':'Group owner')}</em>}</label>)}{!shown.length&&<p>{t('No employees match your search.')}</p>}</div>
    </section>
    <section className="group-create-storage-page" hidden={step!=='storage'}>
    <StorageFolderFields entityKind={isChannel?'bot-channel':'group'} value={storage} onChange={setStorage} name={name} disabled={busy}/><small className="workspace-note">{t(isChannel?'Channel publishers share the files in this folder; employee workspaces stay unchanged.':'All group members share the files in this folder; employee workspaces stay unchanged.')}</small>
    </section>
    {error&&<p className="group-error" role="alert">{t(error)}</p>}
   </form>
 </MessageWorkspace>
}
