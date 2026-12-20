import {useCallback,useEffect,useRef,useState} from 'react'
import {api} from '../api'
import {createRefreshQueue,retainEqual} from '../snapshot'

type Event={channel:string;payload:any}
type Snapshot<T>={value:T[];ready:boolean;loading:boolean;error:string}
type Subscriber<T>={
  matches:(event:Event)=>boolean
  delay:number
  isActive:()=>boolean
  notify:(snapshot:Snapshot<T>)=>void
}
type SharedEntry<T>={
  snapshot:Snapshot<T>
  subscribers:Set<Subscriber<T>>
  refresh:()=>Promise<void>
  off:()=>void
  timer?:ReturnType<typeof setTimeout>
  staleWhileInactive?:boolean
}

const EMPTY_ARGS:Record<string,unknown>={}
const EMPTY_SNAPSHOT:Snapshot<never>={value:[],ready:false,loading:true,error:''}
const activeCatalogs=new Map<string,SharedEntry<any>>()

export function canonicalCatalogQuery(args?:Record<string,unknown>):string{
  if(!args||args===EMPTY_ARGS)return ''
  const keys=Object.keys(args)
  if(keys.length===0)return ''
  const sorted=keys.length>1?keys.slice().sort():keys
  let parts=''
  for(let i=0;i<sorted.length;i++){
    const k=sorted[i]
    const v=args[k]
    if(v===undefined)continue
    parts+=(parts?',':'')+JSON.stringify(k)+':'+JSON.stringify(v)
  }
  return parts?'{'+parts+'}':''
}

function getOrCreateEntry<T>(key:string,command:string,query:string):SharedEntry<T>{
  const existing=activeCatalogs.get(key) as SharedEntry<T>|undefined
  if(existing)return existing
  const callArgs:Record<string,unknown>=query?(JSON.parse(query) as Record<string,unknown>):EMPTY_ARGS
  const subscribers=new Set<Subscriber<T>>()
  const publish=()=>{
    const snap=entry.snapshot
    let notifiedActive=false
    for(const sub of subscribers){
      if(sub.isActive()){
        notifiedActive=true
        sub.notify(snap)
      }
    }
    if(notifiedActive)entry.staleWhileInactive=false
  }
  const runRefresh=createRefreshQueue(async()=>{
    if(!activeCatalogs.has(key))return
    try{
      const result=await api.call<T[]>(command,callArgs)
      if(!Array.isArray(result))throw Error('Invalid catalog response')
      if(!activeCatalogs.has(key))return
      entry.staleWhileInactive=false
      entry.snapshot={
        value:retainEqual(entry.snapshot.value,result),
        ready:true,
        loading:false,
        error:'',
      }
      publish()
    }catch(cause){
      if(!activeCatalogs.has(key))return
      entry.snapshot={
        ...entry.snapshot,
        loading:false,
        error:(cause as Error).message,
      }
      publish()
    }
  })
  const off=api.onEvent(event=>{
    let matched=false
    let activeMatched=false
    let minDelay=Infinity
    if(event.channel==='client:connected'){
      matched=subscribers.size>0
      for(const sub of subscribers){
        if(sub.isActive()){
          activeMatched=true
          if(sub.delay<minDelay)minDelay=sub.delay
        }
      }
    }else{
      for(const sub of subscribers){
        if(sub.matches(event)){
          matched=true
          if(sub.isActive()){
            activeMatched=true
            if(sub.delay<minDelay)minDelay=sub.delay
          }
        }
      }
    }
    if(!matched)return
    if(!activeMatched){
      entry.staleWhileInactive=true
      return
    }
    if(!entry.timer){
      const wait=Number.isFinite(minDelay)?minDelay:40
      entry.timer=setTimeout(()=>{entry.timer=undefined;void runRefresh()},wait)
    }
  })
  const entry:SharedEntry<T>={
    snapshot:EMPTY_SNAPSHOT as Snapshot<T>,
    subscribers,
    refresh:runRefresh,
    off,
    staleWhileInactive:false,
  }
  activeCatalogs.set(key,entry)
  return entry
}

/** Shared query lifecycle, not a shared permission cache. Each catalog owns its API. */
export function useCatalog<T>(command:string,enabled:boolean,matches:(event:Event)=>boolean,delay=40,args:Record<string,unknown>=EMPTY_ARGS,active=true){
  const query=canonicalCatalogQuery(args)
  const key=query?`${command}\u0000${query}`:command
  const initial=enabled?activeCatalogs.get(key)?.snapshot as Snapshot<T>|undefined:undefined
  const [snapshot,setSnapshot]=useState<Snapshot<T>>(()=>initial??(EMPTY_SNAPSHOT as Snapshot<T>))
  const filter=useRef(matches);filter.current=matches
  const activeRef=useRef(active);activeRef.current=active
  const frozenRef=useRef<Snapshot<T>>(snapshot)

  useEffect(()=>{
    if(!enabled)return
    const entry=getOrCreateEntry<T>(key,command,query)
    const subscriber:Subscriber<T>={
      matches:event=>filter.current(event),
      delay,
      isActive:()=>activeRef.current,
      notify:next=>{if(activeRef.current)setSnapshot(next)},
    }
    const firstSubscriber=entry.subscribers.size===0
    entry.subscribers.add(subscriber)
    if(activeRef.current){
      setSnapshot(prev=>prev===entry.snapshot?prev:entry.snapshot)
    }
    if(firstSubscriber&&activeRef.current)void entry.refresh()
    else if(firstSubscriber)entry.staleWhileInactive=true
    return()=>{
      entry.subscribers.delete(subscriber)
      if(entry.subscribers.size===0){
        entry.off()
        clearTimeout(entry.timer)
        activeCatalogs.delete(key)
      }
    }
  },[key,command,query,enabled,delay])

  useEffect(()=>{
    if(!enabled||!active)return
    const entry=activeCatalogs.get(key) as SharedEntry<T>|undefined
    if(!entry)return
    setSnapshot(prev=>prev===entry.snapshot?prev:entry.snapshot)
    if(entry.staleWhileInactive||(!entry.snapshot.ready&&!entry.timer)){
      entry.staleWhileInactive=false
      void entry.refresh()
    }
  },[active,enabled,key])

  const liveSnapshot=enabled?(activeCatalogs.get(key) as SharedEntry<T>|undefined)?.snapshot:undefined
  const resolved=active?(liveSnapshot??snapshot):frozenRef.current
  if(active){
    frozenRef.current=resolved
  }

  const refresh=useCallback(()=>{
    if(!enabled)return Promise.resolve()
    const entry=activeCatalogs.get(key)
    return entry?entry.refresh():Promise.resolve()
  },[enabled,key])

  return {value:resolved.value,ready:resolved.ready,loading:resolved.loading,error:resolved.error,refresh}
}
