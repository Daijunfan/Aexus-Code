import {translate as uiText,useI18n} from '../i18n'
import {useEffect,useState} from 'react'
import type {StoredSession} from '../../../shared/types'
import {api} from '../api'
import {useDialogFocus} from '../office/useDialogFocus'
import '../styles/creation-forms.css'

export function EmployeeInitialization({employee,onClose}:{employee:StoredSession;onClose:()=>void}){
  useI18n()

  const [error,setError]=useState(''),[retrying,setRetrying]=useState(false),[entering,setEntering]=useState(false)
  const status=employee.initialization?.status??'ready',failed=status==='failed'
  useDialogFocus('.initialization-dialog',true)
  useEffect(()=>{if(status==='ready')onClose()},[employee.id,status])
  const enterDirectly=async()=>{
    setEntering(true);setError('')
    try{
      await api.call('card.initialize',{id:employee.id,skipProbe:true})
      await api.call('view.open',{kind:'messages',employee:employee.id})
    }catch(cause){
      setError((cause as Error).message)
    }finally{
      setEntering(false)
    }
  }
  return <div className="office-panel-wrap initialization-layer">
    <div className="panel-backdrop" onClick={onClose}/>
    <section className="office-panel initialization-dialog" role="dialog" aria-modal="true" aria-label={uiText("Employee initialization")} aria-busy={!failed}>
      <header className="panel-header"><h2>{failed?uiText("Initialization failed"):uiText("Initializing")}</h2><button className="panel-close" aria-label={uiText("Close initialization status")} onClick={onClose}>×</button></header>
      <div className="initialization-status" role="status">
        {!failed&&<span className="spinner" aria-hidden="true"/>}<strong>{employee.title}</strong>
        <p>{failed?uiText("Warm-up probe did not complete. You can enter the chat directly, configure the model/API key, or retry warm-up."):uiText("Running optional connection warm-up. You can wait or enter the chat directly.")}</p>
        {status==='pending'&&<small>{uiText("Waiting for an initialization slot…")}</small>}
        {failed&&<p className="employee-form-error">{employee.initialization?.error}</p>}
        {error&&<p role="alert">{error}</p>}
      </div>
      <div className="form-footer">
        <button type="button" onClick={onClose}>{uiText("Back to Bots")}</button>
        {failed&&<button type="button" onClick={()=>void api.call('view.open',{kind:'employee',employee:employee.id})}>{uiText("Configure employee")}</button>}
        {failed&&<button type="button" disabled={retrying||entering} onClick={async()=>{setRetrying(true);setError('');try{await api.call('card.initialize',{id:employee.id})}catch(cause){setError((cause as Error).message)}finally{setRetrying(false)}}}>{retrying?uiText("Preparing to retry…"):uiText("Retry initialization")}</button>}
        <button type="button" className="btn primary" data-enter-chat-directly="true" disabled={entering||retrying} onClick={()=>void enterDirectly()}>{entering?uiText("Entering chat…"):uiText("Enter chat directly")}</button>
      </div>
    </section>
  </div>
}
