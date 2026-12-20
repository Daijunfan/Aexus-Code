import {EngineMark} from './EngineMark'
import {translate as uiText,useI18n,interfaceLocale,interfaceLanguage} from '../i18n'
import {useEffect,useRef,useState} from 'react'
import {api} from '../api'
import {isOsWindowHidden} from '../chat/surfaceMotion'
import {isSurfaceNodeActive} from '../chat/useMessageSurfaceVisible'
import {resolveScopedRoot,useHostRuntime} from '../runtime/hostContext'
import type {EngineProviderCatalog} from '../../../shared/engine-providers'
import type {EngineHealth,EngineId} from '../../../shared/engines'
type Descriptor={engine:EngineId;label:string;target:string;configuration:{inheritNative?:boolean;path?:string;baseUrl?:string;model?:string;hasApiKey:boolean}}
function localizeProtocol(protocol:string|undefined):string{
  const zh=interfaceLanguage()==='zh-CN'
  switch(protocol){
    case 'compatible': return uiText('Compatible')==='Compatible'?(zh?'兼容':'Compatible'):uiText('Compatible')
    case 'incompatible': return uiText('Incompatible')==='Incompatible'?(zh?'不兼容':'Incompatible'):uiText('Incompatible')
    case 'unchecked': return uiText('Unchecked')==='Unchecked'?(zh?'未检测':'Unchecked'):uiText('Unchecked')
    case 'native': return uiText('Native')==='Native'?(zh?'原生':'Native'):uiText('Native')
    default: return protocol?uiText(protocol):'—'
  }
}
function localizeAuthStatus(status:string|undefined):string{
  const zh=interfaceLanguage()==='zh-CN'
  switch(status){
    case 'configured': return uiText('Configured')==='Configured'?(zh?'已配置':'Configured'):uiText('Configured')
    case 'not-signed-in': return uiText('Not signed in')==='Not signed in'?(zh?'未登录':'Not signed in'):uiText('Not signed in')
    case 'signed-in': return uiText('Signed in')==='Signed in'?(zh?'已登录':'Signed in'):uiText('Signed in')
    case 'ready': return uiText('Ready')==='Ready'?(zh?'就绪':'Ready'):uiText('Ready')
    case 'unknown': return uiText('Unknown')==='Unknown'?(zh?'未知':'Unknown'):uiText('Unknown')
    default: return status?uiText(status):'—'
  }
}
export function EngineSettings(){
  useI18n()

  const [engines,setEngines]=useState<Descriptor[]>([]),[error,setError]=useState('')
  const [refreshTick,setRefreshTick]=useState(0)
  useEffect(()=>{
    let active=true,lastFocusLoad=0
    const load=()=>{void api.call<Descriptor[]>('engine.list').then(value=>{if(active)setEngines(value)}).catch(cause=>{if(active)setError(cause.message)})}
    const onFocus=()=>{const now=Date.now();if(now-lastFocusLoad<10_000)return;lastFocusLoad=now;load();setRefreshTick(t=>t+1)}
    load()
    window.addEventListener('focus',onFocus)
    const off=api.onEvent(event=>{
      if(event.channel==='client:connected'||event.channel==='store:changed'){load();setRefreshTick(t=>t+1)}
    })
    return()=>{active=false;off();window.removeEventListener('focus',onFocus)}
  },[])
  return <section className="settings-section" aria-label={uiText("Coding agent engines")}><h3>{uiText("Coding agent engines")}</h3><p className="workspace-note">{uiText("Programs are installed and model requests run on the Core host. Detection does not send inference tasks; authentication and actual quota are determined by the provider.")}</p>{error&&<p role="alert">{error}</p>}<div className="engine-health">{engines.map(engine=><EngineCard key={engine.engine} descriptor={engine} refreshTick={refreshTick}/>)}</div></section>
}
function EngineCard({descriptor,refreshTick}:{descriptor:Descriptor;refreshTick:number}){
  useI18n()
  const host=useHostRuntime()
  const hostVisibleRef=useRef(host.visible);hostVisibleRef.current=host.visible
  const hostRootRef=useRef(host.rootElement);hostRootRef.current=host.rootElement

  const [health,setHealth]=useState<EngineHealth>(),[checking,setChecking]=useState(false),[error,setError]=useState('')
  const [editing,setEditing]=useState(false),[executable,setExecutable]=useState(descriptor.configuration.path??'')
  const [plan,setPlan]=useState<any>(),[job,setJob]=useState<any>(),[login,setLogin]=useState<any>(),[saving,setSaving]=useState(false)
  const [providerTick,setProviderTick]=useState(0)
  const cardRef=useRef<HTMLElement>(null)
  const connectionRevision=useRef(0)
  const connectionChanged=()=>{connectionRevision.current++;setTestResult(undefined)}
  const [testPlan,setTestPlan]=useState(false),[testing,setTesting]=useState(false),[testModel,setTestModel]=useState(''),[testResult,setTestResult]=useState<{text:string;model:string;elapsedMs:number}>()
  const probe=async()=>{const revision=connectionRevision.current;setTesting(true);setTestPlan(false);setError('');setTestResult(undefined);try{const result=await api.call('engine.probe',{engine:descriptor.engine,confirm:true,model:testModel||undefined});if(revision===connectionRevision.current)setTestResult(result);else setError(uiText('Native configuration changed. Run the test again.'))}catch(cause){setError((cause as Error).message)}finally{setTesting(false)}}
  const check=async(refreshProviders=false)=>{setChecking(true);setError('');try{setHealth(await api.call<EngineHealth>('engine.check',{engine:descriptor.engine,force:true}));if(refreshProviders)setProviderTick(t=>t+1)}catch(cause){setError((cause as Error).message)}finally{setChecking(false)}}
  useEffect(()=>{void check()},[descriptor.engine])
  useEffect(()=>{
    if(job?.state!=='running')return
    let active=true,pending=false
    const canPoll=()=>{if(document.hidden||!hostVisibleRef.current)return false;const scopedRoot=resolveScopedRoot(cardRef.current??hostRootRef.current);if(scopedRoot.dataset.windowHidden==='true'||scopedRoot.dataset.hostVisible==='false')return false;if(scopedRoot===document.documentElement&&isOsWindowHidden())return false;return !cardRef.current||isSurfaceNodeActive(cardRef.current)}
    const pollJob=()=>{if(pending||!canPoll())return;pending=true;void api.call('engine.install-status',{id:job.id}).then(value=>{if(active){setJob(value);if(value.state==='succeeded')setExecutable('');if(value.state!=='running')void check(true)}}).catch(cause=>{if(active)setError(cause.message)}).finally(()=>{pending=false})}
    const timer=setInterval(pollJob,1500)
    document.addEventListener('visibilitychange',pollJob)
    return()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',pollJob)}
  },[job?.id,job?.state])
  useEffect(()=>{
    if(login?.state!=='running')return
    let active=true,pending=false
    const canPoll=()=>{if(document.hidden||!hostVisibleRef.current)return false;const scopedRoot=resolveScopedRoot(cardRef.current??hostRootRef.current);if(scopedRoot.dataset.windowHidden==='true'||scopedRoot.dataset.hostVisible==='false')return false;if(scopedRoot===document.documentElement&&isOsWindowHidden())return false;return !cardRef.current||isSurfaceNodeActive(cardRef.current)}
    const pollLogin=()=>{if(pending||!canPoll())return;pending=true;void api.call('engine.login-status',{id:login.id}).then(value=>{if(active){setLogin(value);if(value.state!=='running')void check(true)}}).catch(cause=>{if(active)setError(cause.message)}).finally(()=>{pending=false})}
    const timer=setInterval(pollLogin,1500)
    document.addEventListener('visibilitychange',pollLogin)
    return()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',pollLogin)}
  },[login?.id,login?.state])
  useEffect(()=>{if(!editing){setExecutable(descriptor.configuration.path??'')}},[descriptor.configuration.path,editing])
  const save=async()=>{
    setSaving(true);setError('');setTestResult(undefined)
    try{await api.call('engine.configure',{engine:descriptor.engine,patch:{path:executable,inheritNative:true}});setEditing(false);await check(true)}catch(cause){setError((cause as Error).message)}finally{setSaving(false)}
  }
  const statusTone = checking
    ? 'checking'
    : testResult || health?.ready
      ? 'ready'
      : health?.installed
        ? 'warn'
        : 'missing'
  return <article ref={cardRef} data-engine-health={descriptor.engine}>
    <header>
      <EngineMark engine={descriptor.engine} size={24}/>
      <strong>{descriptor.label}</strong>
      <span className="engine-status-pill" data-status={statusTone}>{checking?uiText("Checking…"):testResult?uiText("Test call passed"):health?.ready?uiText("Configured · Call not yet verified"):health?.installed?health.protocol==='incompatible'?uiText("Incompatible version or protocol"):health.authentication==='not-signed-in'?uiText("Not authenticated"):uiText("Authentication needs checking"):uiText("Not installed")}</span>
    </header>
    <EngineProviders engine={descriptor.engine} refreshTick={refreshTick + providerTick} onChanged={connectionChanged}/>
    <div className="engine-meta-strip">
      <small>{uiText("Execution host:")} {descriptor.target}</small>
      {health?.version&&<small>{health.version}</small>}
      {health?.path&&<code>{health.path}</code>}
      {health&&<small>{uiText("Protocol:")} {localizeProtocol(health.protocol)} · {uiText("Authentication:")} {localizeAuthStatus(health.authentication)} · {uiText("Checked at")} {new Date(health.checkedAt).toLocaleString(interfaceLocale())}</small>}
    </div>
    {(error||health?.error)&&<small className="warn engine-error-note" role="alert">{error||health?.error}</small>}
    <div className="actions">
      <button type="button" className="btn settings-tonal-btn" onClick={()=>setEditing(!editing)}>{uiText("Engine settings")}</button>
      <button type="button" className="btn" disabled={checking} onClick={()=>void check(true)}>{uiText("Check again")}</button>
      <button type="button" className="btn" disabled={testing||!health?.installed} onClick={()=>setTestPlan(true)}>{testing?uiText("Testing…"):uiText("Test call")}</button>
      {!health?.installed&&<button type="button" className="btn" disabled={job?.state==='running'} onClick={()=>void api.call('engine.install-plan',{engine:descriptor.engine}).then(setPlan).catch(cause=>setError(cause.message))}>{uiText("Download / install")}</button>}
      {descriptor.engine==='codex'&&<button type="button" className="btn" disabled={!health?.installed||login?.state==='running'} onClick={()=>void api.call('engine.login',{engine:'codex'}).then(setLogin).catch(cause=>setError(cause.message))}>{uiText("Official device-code sign-in")}</button>}
    </div>
    {testPlan&&<div className="engine-inline-drawer"><p>{uiText("This will send to")} {descriptor.target} {uiText("one real model request asking only for OK. Charges may apply.")}</p><label>{uiText("Test model (leave empty for default)")}<input value={testModel} onChange={event=>setTestModel(event.target.value)}/></label><div className="engine-drawer-actions"><button type="button" className="btn primary" onClick={()=>void probe()}>{uiText("Confirm test call")}</button><button type="button" className="btn" onClick={()=>setTestPlan(false)}>{uiText("Cancel")}</button></div></div>}
    {testResult&&<p className="engine-test-passed" role="status">{uiText("Test passed ·")} {testResult.model} · {testResult.elapsedMs} {uiText("ms · Reply:")}{testResult.text}</p>}
    {editing&&<div className="engine-inline-drawer"><label>{uiText("Backend executable path (leave empty to detect)")}<input aria-label={uiText("{0} executable path",[descriptor.label])} value={executable} onChange={event=>setExecutable(event.target.value)}/></label><div className="engine-drawer-actions"><button type="button" className="btn primary" disabled={saving} onClick={()=>void save()}>{saving?uiText("Saving…"):uiText("Save configuration")}</button><button type="button" className="btn" disabled={saving} onClick={()=>setEditing(false)}>{uiText("Cancel")}</button></div></div>}
    {plan&&<div className="engine-inline-drawer"><p>{uiText("Install")} {plan.package}@{plan.version} {uiText("to the backend application directory without changing the global PATH.")}</p><code>{plan.directory}</code>{!!plan.requires?.length&&<small>{uiText("Requirements:")}{plan.requires.join('；')}</small>}<div className="engine-drawer-actions"><button type="button" className="btn primary" disabled={job?.state==='running'} onClick={()=>{setPlan(undefined);void api.call('engine.install',{engine:descriptor.engine,confirm:true}).then(setJob).catch(cause=>setError(cause.message))}}>{uiText("Confirm download and installation")}</button><button type="button" className="btn" onClick={()=>setPlan(undefined)}>{uiText("Cancel")}</button></div></div>}
    {job&&<div className="engine-inline-drawer"><small>{uiText("Installation:")}{job.state}{job.error?' · '+job.error:''}</small><pre>{job.log}</pre>{job.state==='running'&&<div className="engine-drawer-actions"><button type="button" className="btn" onClick={()=>void api.call('engine.cancel-install',{id:job.id}).then(setJob).catch(cause=>setError(cause.message))}>{uiText("Cancel installation")}</button></div>}</div>}
    {login&&<div className="engine-inline-drawer"><small>{uiText("Codex sign-in:")}{login.state}</small><pre>{login.log||uiText("Requesting a device code…")}</pre><div className="engine-drawer-actions">{login.url&&<button type="button" className="btn primary" onClick={()=>void api.openExternal(login.url)}>{uiText("Open the official authorization page")}</button>}{login.state==='running'&&<button type="button" className="btn" onClick={()=>void api.call('engine.cancel-login',{id:login.id}).then(setLogin)}>{uiText("Cancel sign-in")}</button>}</div></div>}
  </article>
}

function EngineProviders({engine,refreshTick,onChanged}:{engine:EngineId;refreshTick:number;onChanged?:()=>void}){
 const previousConnection=useRef(''),changed=useRef(onChanged);changed.current=onChanged
 const [catalog,setCatalog]=useState<EngineProviderCatalog>(),[error,setError]=useState(''),[saving,setSaving]=useState(false)
 useEffect(()=>{
  let active=true,pending=false
  const load=async()=>{
   if(pending)return;pending=true
   try{
    const result=await api.call<EngineProviderCatalog>('engine.providers',{engine})
    if(active){
     const signature=JSON.stringify({activeModel:result.activeModel,endpoint:result.endpoint,profiles:result.profiles})
     if(previousConnection.current&&previousConnection.current!==signature)changed.current?.()
     previousConnection.current=signature;setCatalog(result);setError('')
    }
   }catch(cause){if(active)setError((cause as Error).message)}
   finally{pending=false}
  }
  void load()
  return()=>{active=false}
 },[engine,refreshTick])
 if(error)return <p className="engine-provider-error" role="alert">{error}</p>
 if(!catalog)return <small>{uiText('Loading services…')}</small>
 const active=catalog.profiles.find(profile=>profile.active),live=catalog.profiles.filter(profile=>profile.source!=='saved'),saved=catalog.profiles.filter(profile=>profile.source==='saved')
 const rows=(profiles:typeof live)=>profiles.map(profile=><div className="engine-provider-row" data-provider-id={profile.id} data-active={profile.active||undefined} key={profile.id}><span><strong>{profile.name}</strong>{profile.active&&<b>{uiText('Current')}</b>}<code title={profile.baseUrl}>{profile.baseUrl??uiText('Native default')}</code>{profile.models.length>1?<details><summary>{uiText('{0} models',[profile.models.length])}</summary><small>{profile.models.join(' · ')}</small></details>:profile.models[0]&&<small>{profile.models[0]}</small>}</span><span className="engine-provider-credential" title={profile.credential.fingerprint}>{uiText(profile.credential.kind==='login'?'Native sign-in':profile.credential.configured?'Key configured':'Key not configured')}{profile.credential.fingerprint&&<small>{profile.credential.fingerprint}</small>}</span></div>)
 return <section className="engine-provider-catalog" aria-label={uiText('{0} services',[engine])}>
  <header><strong>{uiText(catalog.source==='native'?'Shared native configuration':'Application override')}</strong><span>{uiText(live.length===1?'{0} service':'{0} services',[live.length])}</span></header>
  <p>{active?.name??uiText('Native default')}{catalog.activeModel&&<small> · {catalog.activeModel}</small>}</p>
  {rows(live)}{saved.length>0&&<details className="engine-saved-providers"><summary>{uiText('Saved profiles ({0})',[saved.length])}</summary>{rows(saved)}</details>}
  <details className="engine-provider-files"><summary>{uiText('Configuration sources')}</summary>{catalog.files.map(file=><code key={file}>{file}</code>)}<small>CLI · {uiText(catalog.clients.cli)}<br/>VS Code · {uiText(catalog.clients.vscode)}</small></details>
  {catalog.source==='app'&&<button type="button" className="btn" disabled={saving} onClick={async()=>{setSaving(true);try{await api.call('engine.configure',{engine,patch:{inheritNative:true}});setCatalog(await api.call('engine.providers',{engine}))}catch(cause){setError((cause as Error).message)}finally{setSaving(false)}}}>{uiText('Use shared native configuration')}</button>}
 </section>
}
