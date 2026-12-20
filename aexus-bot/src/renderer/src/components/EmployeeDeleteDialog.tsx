import {translate as uiText,useI18n} from '../i18n'
import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {resolveEmployeeHost} from '../../../shared/employee-host'
import type {StoredSession} from '../../../shared/types'
import {useDialogFocus} from '../office/useDialogFocus'
import {usePortalContainer} from '../runtime/hostContext'
import {EmployeeHostBadge} from './StorageHostBadge'
import {useCloudHosts} from './useCloudHosts'

export function EmployeeDeleteDialog({employee,employees,onRemove,onCancel}:{employee?:StoredSession;employees?:StoredSession[];onRemove:(deleteWorkspace:boolean)=>Promise<void>;onCancel:()=>void}){
  useI18n()
  const portalTarget=usePortalContainer()

  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  const busyRef=useRef(false)
  busyRef.current=busy
  const cards=employees??(employee?[employee]:[]),batch=!employee
  const hasRemote=cards.some(card=>Boolean(card.hostId))
  const {hostById}=useCloudHosts(hasRemote)
  const cancel=useRef<HTMLButtonElement>(null)
  useDialogFocus('.employee-delete-dialog',true)
  useEffect(()=>cancel.current?.focus(),[])
  useEffect(()=>{
    const onKeyDown=(event:KeyboardEvent)=>{
      if(event.key!=='Escape'||busyRef.current||event.isComposing||event.keyCode===229)return
      event.preventDefault()
      event.stopImmediatePropagation()
      onCancel()
    }
    window.addEventListener('keydown',onKeyDown,true)
    return()=>window.removeEventListener('keydown',onKeyDown,true)
  },[onCancel])
  const remove=async(files:boolean)=>{setBusy(true);setError('');try{await onRemove(files)}catch(cause){setError((cause as Error).message)}finally{setBusy(false)}}
  return createPortal(<div className="office-panel-wrap employee-delete-layer">
    <div className="panel-backdrop" onClick={()=>{if(!busy)onCancel()}}/>
    <section className="office-panel employee-delete-dialog" role="alertdialog" aria-modal="true" aria-labelledby="employee-delete-title" aria-describedby="employee-delete-description">
      <h2 id="employee-delete-title">{employee?uiText("Delete {0} and their conversation",[employee.title]):uiText("Delete {0} employees",[cards.length])}</h2>
      <p id="employee-delete-description">{batch?`${uiText("The selection is handled together with a single confirmation.")} `:''}{uiText("Removing employees also clears their associated conversations.")} {uiText("Also delete working folders and all files and subfolders inside?")}</p>
      <div className="employee-delete-list">{cards.map(card=>{const hostInfo=resolveEmployeeHost(card,hostById);return <div key={card.id}>
        <div style={{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap',marginBottom:4}}>
          {batch&&<strong>{card.title}</strong>}
          <EmployeeHostBadge employee={card} hosts={hostById} size="xs" showMode={hostInfo.isCloud}/>
        </div>
        <code className="employee-delete-path">{hostInfo.directory||card.cwd}</code>
      </div>})}</div>
      <p className="employee-delete-help">{uiText("Delete employee & files removes the directories above · Keep workspace files removes only the employee and conversation.")}</p>
      {error&&<p className="employee-form-error" role="alert">{error}</p>}
      {busy&&<p role="status">{uiText("Deleting…")}</p>}
      <div className="form-footer">
        <button type="button" className="btn danger employee-delete-both" disabled={busy} onClick={()=>void remove(true)}>{uiText("Delete employee & files")}</button>
        <button type="button" className="btn" disabled={busy} onClick={()=>void remove(false)}>{uiText("Keep workspace files")}</button>
        <button ref={cancel} type="button" className="btn" disabled={busy} onClick={onCancel}>{uiText("Cancel")}</button>
      </div>
    </section>
  </div>,portalTarget)
}
