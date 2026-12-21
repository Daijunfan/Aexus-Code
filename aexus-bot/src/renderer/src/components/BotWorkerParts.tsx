import {useEffect,useMemo,useState,type FormEvent} from 'react'
import {createPortal} from 'react-dom'
import type {ChatGroup} from '../../../shared/chat-groups'
import type {BotProvider} from '../../../shared/bot-workers'
import {DotAvatar} from './DotAvatar'
import {translate as uiText,useI18n} from '../i18n'
import {useDialogFocus} from '../office/useDialogFocus'
import {usePortalContainer} from '../runtime/hostContext'
import {api} from '../api'
import {Icon} from './Icon'
import {MessageWorkspace} from './MessageWorkspace'
import '../styles/bot-workers.css'
export {BotAvatar,botConversationSubtitle,botProviderLabel} from './BotAvatar'

type AccessEmployee={id:string;title:string;role:string;team:string}
type AccessResult={id:string;employeeIds:string[];revision:number;employees:AccessEmployee[];automaticRoles:string[]}

export function BotAppearanceDialog({id,onClose}:{id:string;onClose:()=>void}){
 useI18n();const portalContainer=usePortalContainer();useDialogFocus('.dot-native-preview',true)
 return createPortal(<div className="group-editor-overlay" onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();onClose()}}}><div className="group-editor-backdrop" onClick={onClose}/><section className="group-editor dot-native-preview" role="dialog" aria-modal="true" aria-label={uiText('Dot native appearance')}><header><h2>{uiText('Dot native appearance')}</h2><button aria-label={uiText('Close')} onClick={onClose}><Icon name="close"/></button></header><div className="dot-native-preview-stage"><DotAvatar state="idle"/></div><strong>Codey · OpenAI</strong><p>{uiText('Dot uses the original blue computer animation from OpenAI. Its native colors and character remain fixed.')}</p></section></div>,portalContainer)

}

export function BotConnectionDialog({bot,mode,onClose,onSaved}:{bot:ChatGroup;mode:'edit'|'remove';onClose:()=>void;onSaved:()=>void}){
 useI18n();const portalContainer=usePortalContainer();useDialogFocus('.bot-connection-dialog',true)
 const [name,setName]=useState(bot.name),[busy,setBusy]=useState(false),[error,setError]=useState('')
 const save=async()=>{setBusy(true);setError('');try{await api.call(mode==='edit'?'bot.update':'bot.delete',mode==='edit'?{id:bot.id,name,expectedRevision:bot.bot!.profileRevision??1}:{id:bot.id});onSaved()}catch(cause){setError((cause as Error).message)}finally{setBusy(false)}}
 return createPortal(<div className="group-editor-overlay" onKeyDown={e=>{if(e.key==='Escape'&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229&&!busy){e.stopPropagation();onClose()}}}><div className="group-editor-backdrop" onClick={()=>!busy&&onClose()}/><section className="group-editor bot-connection-dialog" role={mode==='remove'?'alertdialog':'dialog'} aria-modal="true" aria-label={uiText(mode==='edit'?'Edit bot':'Remove bot')}><header><h2>{uiText(mode==='edit'?'Edit bot':'Remove bot')}</h2><button disabled={busy} aria-label={uiText('Close')} onClick={onClose}><Icon name="close"/></button></header>{mode==='edit'?<label>{uiText('Display name')}<input autoFocus maxLength={80} value={name} onChange={e=>setName(e.target.value)} disabled={busy}/></label>:<><strong>{bot.name}</strong><p>{uiText('Remove this connection from Aexus. The native bot and its history are retained.')}</p></>}{error&&<p className="group-error" role="alert">{error}</p>}<footer><button disabled={busy} onClick={onClose}>{uiText('Cancel')}</button><button className="primary" disabled={busy||mode==='edit'&&!name.trim()} onClick={()=>void save()}>{uiText(busy?'Saving…':mode==='edit'?'Save changes':'Remove bot')}</button></footer></section></div>,portalContainer)
}

export function BotBrowserLinkDialog({group,onClose,onSaved}:{group?:ChatGroup;onClose:()=>void;onSaved:(id:string)=>void}){
 const {language}=useI18n(),zh=language==='zh-CN',portalContainer=usePortalContainer()
 useDialogFocus('.bot-browser-link-dialog',true)
 const [provider,setProvider]=useState<BotProvider>(group?.bot?.provider??'dots')
 const [kind,setKind]=useState<'private'|'group'>('private')
 const [name,setName]=useState('')
 const [url,setUrl]=useState(group?.bot?.browserUrl??'')
 const [busy,setBusy]=useState(false),[error,setError]=useState('')
 const title=zh?'关联 Chrome 会话':'Link Chrome conversation'
 const save=async(event:FormEvent)=>{
  event.preventDefault()
  if(busy)return
  setBusy(true);setError('')
  try{
   const args=group?{id:group.id,expectedRevision:group.bot?.profileRevision??1,url}:{provider,kind:provider==='dots'?'private':kind,name,url}
   const result=await api.call<{id:string}>('bot.browser-link',args)
   onSaved(result.id)
  }catch(cause){setError((cause as Error).message)}
  finally{setBusy(false)}
 }
 return createPortal(
  <div className="group-editor-overlay" onKeyDown={event=>{if(event.key==='Escape'&&!event.nativeEvent.isComposing&&!busy){event.stopPropagation();onClose()}}}>
   <div className="group-editor-backdrop" onClick={()=>!busy&&onClose()}/>
   <form className="group-editor bot-create-form bot-browser-link-dialog" role="dialog" aria-modal="true" aria-label={title} onSubmit={save}>
    <header><h2>{title}</h2><button type="button" aria-label={uiText('Close')} disabled={busy} onClick={onClose}><Icon name="close"/></button></header>
    {group?<strong>{group.name}</strong>:<>
     <label>{zh?'平台':'Provider'}<select value={provider} disabled={busy} onChange={event=>setProvider(event.target.value as BotProvider)}><option value="dots">Dot</option><option value="grok">Grok</option></select></label>
     <label>{zh?'会话名称':'Conversation name'}<input value={name} required maxLength={80} disabled={busy} onChange={event=>setName(event.target.value)}/></label>
     {provider==='grok'&&<label>{zh?'会话类型':'Conversation type'}<select value={kind} disabled={busy} onChange={event=>setKind(event.target.value as 'private'|'group')}><option value="private">{zh?'单聊':'Direct'}</option><option value="group">{zh?'群聊':'Group'}</option></select></label>}
    </>}
    <p className="bot-form-note">{zh?'在已登录的 Chrome 中打开对应 Dot 或 Grok Bot 的对话，从地址栏复制链接。':'Open the exact Dot or Grok Bot conversation in your signed-in Chrome profile and copy its address.'}</p>
    <button type="button" className="chats-toolbar-btn" disabled={busy} onClick={()=>void api.call<{mode?:string;url?:string}>('bot.auth-open',{providerId:provider==='grok'?'grokbot':'dots'}).then(res=>{if((res?.mode==='external_pkce'||res?.mode==='external_url')&&res.url)void api.openExternal(res.url).catch(()=>{})}).catch(cause=>setError((cause as Error).message))}><Icon name="link-external"/>{zh?'打开登录页面':'Sign in to platform'}</button>
    <label>{zh?'Chrome 会话链接':'Chrome conversation URL'}<input type="url" value={url} required maxLength={2048} disabled={busy} onChange={event=>setUrl(event.target.value)}/></label>
    {error&&<p className="group-error" role="alert">{error}</p>}
    <footer><button type="button" disabled={busy} onClick={onClose}>{uiText('Cancel')}</button><button type="submit" className="primary" disabled={busy||!url.trim()||!group&&!name.trim()}>{busy?uiText('Saving…'):uiText('Save')}</button></footer>
   </form>
  </div>,portalContainer)
}
export function BotAccessDialog({id,name,onClose,onRefresh}:{id:string;name?:string;onClose:()=>void;onRefresh?:()=>void}){
 useI18n()
 const [data,setData]=useState<AccessResult|null>(null),[employeeIds,setEmployeeIds]=useState<string[]>([]),[initial,setInitial]=useState<string[]>([])
 const [loading,setLoading]=useState(true),[saving,setSaving]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState(false),[discard,setDiscard]=useState(false)
 useEffect(()=>{
  let alive=true
  void api.call<AccessResult>('bot.access',{id}).then(result=>{if(!alive)return;setData(result);setEmployeeIds(result.employeeIds);setInitial(result.employeeIds)}).catch(cause=>{if(alive)setError((cause as Error).message)}).finally(()=>{if(alive)setLoading(false)})
  return()=>{alive=false}
 },[id])
 const dirty=useMemo(()=>[...employeeIds].sort().join('\n')!==[...initial].sort().join('\n'),[employeeIds,initial])
 const close=()=>{if(discard)setDiscard(false);else if(dirty)setDiscard(true);else onClose()}
 const toggle=(employeeId:string)=>setEmployeeIds(value=>value.includes(employeeId)?value.filter(item=>item!==employeeId):[...value,employeeId])
 const save=async()=>{
  if(!data||saving||!dirty)return
  setSaving(true);setError('');setSaved(false)
  try{const result=await api.call<AccessResult>('bot.access',{id,employeeIds,expectedRevision:data.revision});setData(result);setEmployeeIds(result.employeeIds);setInitial(result.employeeIds);setSaved(true);onRefresh?.()}catch(cause){setError((cause as Error).message)}finally{setSaving(false)}
 }
 return <MessageWorkspace className="bot-access-dialog" size="sm" title={uiText('Authorized people')} subtitle={name} icon="organization" closeLabel={uiText('Close')} onClose={close} busy={saving} dirty={dirty} scroll={false} footer={<><span className="message-workspace-footer-note">{uiText('Secretary is always authorized.')}</span><button disabled={saving} onClick={onClose}>{uiText('Cancel')}</button><button className="primary" disabled={saving||!data||!dirty||discard} onClick={()=>void save()}>{uiText(saving?'Saving…':'Save access')}</button></>}>
   {discard&&<div className="message-workspace-discard" role="alert"><p>{uiText('Discard unsaved access changes?')}</p><button onClick={()=>setDiscard(false)}>{uiText('Keep editing')}</button><button onClick={onClose}>{uiText('Discard changes')}</button></div>}
   <p className="bot-dialog-note">{uiText('Selected employees can message and use shared files. Secretary is always authorized.')}</p>
   {loading?<p className="bot-loading"><span className="spinner"/>{uiText('Loading…')}</p>:<div className="bot-access-list">
    <div className="bot-access-row automatic"><span><strong>{uiText('Secretary')}</strong><small>{uiText('Always authorized')}</small></span><em>{uiText('Full access')}</em></div>
    {data?.employees.filter(employee=>employee.role!=='secretary').map(employee=><label className="bot-access-row" key={employee.id}>
     <input type="checkbox" disabled={saving||discard} checked={employeeIds.includes(employee.id)} onChange={()=>toggle(employee.id)}/>
     <span><strong>{employee.title}</strong><small>{employee.team} · {uiText(employee.role==='employee'?'Employee':employee.role==='manager'?'Manager':employee.role==='governor'?'Governor':employee.role==='secretary'?'Secretary':employee.role)}</small></span>
    </label>)}
   </div>}
   {error&&<p className="group-error" role="alert">{error}</p>}
   {saved&&<p className="bot-access-saved" role="status">{uiText('Access saved')}</p>}
 </MessageWorkspace>
}
