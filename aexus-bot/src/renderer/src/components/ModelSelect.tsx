import {translate as uiText,useI18n} from '../i18n'
import {useEffect,useRef,useState} from 'react'
import {isNativeAcp} from '../../../shared/engines'
import type {Engine,EmployeeKind,ModelInfo} from '../../../shared/types'
import {api} from '../api'
import {AppSelect} from './AppSelect'

export type ModelCatalogSnapshot={models:ModelInfo[];defaultModel?:string;loading:boolean;error:string}

export function ModelSelect({
  engine,
  kind='worker',
  hostId,
  remoteDir,
  value='',
  onChange,
  label,
  preference=false,
  discoverSelectedModel=false,
  onCatalogChange,
}:{
  engine:Engine
  kind?:EmployeeKind
  hostId?:string
  remoteDir?:string
  value?:string
  onChange:(value:string)=>void
  label?:string
  preference?:boolean
  discoverSelectedModel?:boolean
  onCatalogChange?:(snapshot:ModelCatalogSnapshot)=>void
}){
  useI18n()

  const [catalog,setCatalog]=useState<{models:ModelInfo[];defaultModel?:string}>({models:[]}),[loading,setLoading]=useState(true),[error,setError]=useState(''),[retry,setRetry]=useState(0)
  const onCatalogRef=useRef(onCatalogChange)
  onCatalogRef.current=onCatalogChange
  const lastScopeRef=useRef('')
  const selectedAcpModel=discoverSelectedModel&&isNativeAcp(engine)&&value?value:undefined
  const scopeKey=`${engine}|${kind}|${hostId??''}|${kind==='cloud-native-worker'?remoteDir??'':''}`

  useEffect(()=>{
    let active=true
    const scopeChanged=lastScopeRef.current!==scopeKey
    lastScopeRef.current=scopeKey
    if(scopeChanged)setCatalog({models:[]})
    setError('')
    if(kind==='cloud-native-worker'&&!hostId){
      setLoading(false)
      onCatalogRef.current?.({models:[],defaultModel:undefined,loading:false,error:''})
      return
    }
    setLoading(true)
    onCatalogRef.current?.({models:scopeChanged?[]:catalog.models,defaultModel:scopeChanged?undefined:catalog.defaultModel,loading:true,error:''})
    const args:Record<string,unknown>={
      engine,
      kind,
      ...(hostId?{hostId}:{}),
      ...(kind==='cloud-native-worker'&&remoteDir?{remoteDir}:{}),
      ...(selectedAcpModel?{model:selectedAcpModel}:{}),
    }
    void api
      .call<{models:ModelInfo[];defaultModel?:string}>('engine.models',args)
      .then(result=>{
        if(!active)return
        setCatalog(result)
        onCatalogRef.current?.({models:result.models,defaultModel:result.defaultModel,loading:false,error:''})
      })
      .catch(cause=>{
        if(!active)return
        const message=(cause as Error).message
        setError(message)
        onCatalogRef.current?.({models:[],defaultModel:undefined,loading:false,error:message})
      })
      .finally(()=>{
        if(active)setLoading(false)
      })
    return()=>{active=false}
  },[scopeKey,engine,kind,hostId,remoteDir,selectedAcpModel,retry])

  const initialLoading=loading&&!catalog.models.length
  return <label>{label??uiText('Model')}<AppSelect name={preference?`default-${engine}-model`:'model'} value={value} onChange={event=>onChange(event.target.value)} disabled={initialLoading||kind==='cloud-native-worker'&&!hostId}>
    <option value="">{initialLoading?uiText("Loading available models…"):preference?uiText("Use system default"):uiText("Default {0}",[catalog.defaultModel?` · ${catalog.models.find(model=>model.value===catalog.defaultModel)?.displayName??catalog.defaultModel}`:''])}</option>
    {value&&!catalog.models.some(model=>model.value===value)&&<option value={value}>{value} {uiText("(Current configuration)")}</option>}
    {catalog.models.map(model=><option key={model.value} value={model.value}>{model.displayName}</option>)}
  </AppSelect>{error&&<small className="model-catalog-error" role="alert"><span>{uiText("Unable to load models. Check the engine’s installation and configuration.")}</span><details><summary>{uiText("Technical details")}</summary><pre>{error}</pre></details><button type="button" onClick={()=>setRetry(value=>value+1)}>{uiText("Reload")}</button></small>}</label>
}
