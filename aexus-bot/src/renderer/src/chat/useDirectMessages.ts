import {useCallback,useEffect,useRef,useState} from 'react'
import type {Item} from '../../../shared/types'
import type {DirectHistory} from '../../../shared/direct-messages'
import {api} from '../api'
import {retainEqual} from '../snapshot'

const LIMIT=200,MAX_ITEMS=1200,MAX_CACHE=16
type CachedDirect={items:Item[];nextBefore:number|null;latestIncoming?:DirectHistory['latestIncoming'];readSequence:number;hasLatest:boolean}
const directCache=new Map<string,CachedDirect>()
function readCachedDirect(id:string|undefined):CachedDirect|undefined{
 if(!id)return undefined
 const hit=directCache.get(id)
 if(!hit)return undefined
 directCache.delete(id);directCache.set(id,hit)
 return hit
}
function writeCachedDirect(id:string,entry:CachedDirect){
 if(directCache.has(id))directCache.delete(id)
 directCache.set(id,entry)
 while(directCache.size>MAX_CACHE){
  const oldest=directCache.keys().next().value
  if(!oldest)break
  directCache.delete(oldest)
 }
}

const order=(item:Item)=>'directSequence' in item?item.directSequence??0:0
function mergeSorted(current:Item[],incoming:Item[]){
 const byId=new Map(current.map(item=>[item.id,item]))
 for(const item of incoming)byId.set(item.id,item)
 return [...byId.values()].sort((left,right)=>order(left)-order(right)||left.id.localeCompare(right.id))
}
const reason=(cause:unknown)=>cause instanceof Error?cause.message:String((cause as {message?:unknown})?.message??cause)
const EMPTY_ITEMS:Item[]=[]

/** Explicit published private history only; refresh merges by ID, paging stays in memory, and warm conversations hydrate instantaneously via LRU cache. */
export function useDirectMessages(employeeId:string|undefined,enabled:boolean,around?:string,initialAround?:string){
 const targetAround=around??initialAround
 const initialCached=enabled?readCachedDirect(employeeId):undefined
 const initialCanReady=!!initialCached&&(targetAround?initialCached.items.some(item=>item.id===targetAround):initialCached.hasLatest)
 const [items,setItems]=useState<Item[]>(()=>initialCached?.items??EMPTY_ITEMS)
 const [ready,setReady]=useState(()=>initialCanReady)
 const [error,setError]=useState('')
 const [owner,setOwner]=useState(employeeId)
 const [latestIncoming,setLatestIncoming]=useState<DirectHistory['latestIncoming']>(()=>initialCached?.latestIncoming)
 const [readSequence,setReadSequence]=useState(()=>initialCached?.readSequence??0)
 const [nextBefore,setNextBefore]=useState<number|null>(()=>initialCached?.nextBefore??null)
 const loaded=useRef<Item[]>(items),before=useRef<number|null>(nextBefore),anchor=useRef(targetAround),hasLatest=useRef<boolean>(initialCached?.hasLatest??!targetAround),request=useRef(0),older=useRef(false),active=useRef(employeeId)
 active.current=employeeId
 const load=useCallback(async(mode:'initial'|'refresh'|'older'|'latest')=>{
  if(!employeeId)return
  if(mode==='older'&&(before.current==null||older.current))return
  const id=employeeId,token=++request.current,cursor=mode==='older'?before.current:undefined
  const jump=mode==='refresh'&&!hasLatest.current?anchor.current:undefined
  const aroundId=mode==='initial'?anchor.current:jump
  if(mode==='older')older.current=true
  const args:Record<string,unknown>={employee:id,limit:LIMIT}
  if(mode==='older')args.before=cursor
  else if(aroundId)args.around=aroundId
  try{
   let history:DirectHistory
   try{history=await api.call<DirectHistory>('direct.history',args)}catch(cause){
    if(mode!=='initial'||!aroundId||reason(cause)!=='Private message is unavailable'||token!==request.current||active.current!==id)throw cause
    anchor.current=undefined;hasLatest.current=true;delete args.around;history=await api.call<DirectHistory>('direct.history',args)
   }
   if(token!==request.current||active.current!==id)return
   const prevFirstId=loaded.current[0]?.id
   const replace=mode==='initial'||mode==='latest'
   let rawNext:Item[]
   let evictedTail=false
   if(replace){
    rawNext=history.items.slice(-MAX_ITEMS)
    const reachedLatest=!args.around||history.hasNewer===false
    hasLatest.current=reachedLatest
    if(reachedLatest)anchor.current=undefined
   }else{
    const merged=mergeSorted(loaded.current,history.items)
    if(mode==='older'){
     evictedTail=merged.length>MAX_ITEMS
     rawNext=evictedTail?merged.slice(0,MAX_ITEMS):merged
     if(evictedTail){
      hasLatest.current=false
      anchor.current=rawNext[0]?.id
     }
    }else{
     rawNext=merged.slice(-MAX_ITEMS)
     if(!args.around||history.hasNewer===false){
      hasLatest.current=true
      anchor.current=undefined
     }
    }
   }
   const next=retainEqual(loaded.current,rawNext)
   loaded.current=next
   if(!next.length){
    before.current=null
   }else if(replace){
    before.current=next[0].id===history.items[0]?.id?history.nextBefore:order(next[0])
   }else if(mode==='older'){
    before.current=next[0].id===history.items[0]?.id?history.nextBefore:prevFirstId&&next[0].id===prevFirstId?before.current:order(next[0])
   }else{
    before.current=next[0].id===history.items[0]?.id?history.nextBefore:prevFirstId&&next[0].id===prevFirstId?before.current:order(next[0])
   }
   writeCachedDirect(id,{items:next,nextBefore:before.current,latestIncoming:history.latestIncoming,readSequence:history.readSequence,hasLatest:hasLatest.current})
   setOwner(id);setItems(previous=>retainEqual(previous,next));setNextBefore(before.current);setLatestIncoming(previous=>retainEqual(previous,history.latestIncoming));setReadSequence(history.readSequence);setReady(true);setError('')
  }catch(cause){if(token===request.current&&active.current===id)setError(reason(cause))}
  finally{if(mode==='older')older.current=false}
 },[employeeId])
 const refresh=useCallback(()=>void load('refresh'),[load])
 const loadOlder=useCallback(()=>void load('older'),[load])
 const loadLatest=useCallback(()=>{if(hasLatest.current&&!anchor.current)return;anchor.current=undefined;hasLatest.current=true;void load('latest')},[load])
 useEffect(()=>{
  request.current++;anchor.current=around??initialAround
  const cached=enabled&&employeeId?readCachedDirect(employeeId):undefined
  hasLatest.current=anchor.current?false:(cached?.hasLatest??true)
  const canReady=!!cached&&(anchor.current?cached.items.some(item=>item.id===anchor.current):cached.hasLatest)
  if(cached){
   loaded.current=cached.items;before.current=cached.nextBefore
   setOwner(employeeId);setItems(cached.items);setNextBefore(cached.nextBefore);setLatestIncoming(cached.latestIncoming);setReadSequence(cached.readSequence);setReady(canReady);setError('')
  }else{
   loaded.current=EMPTY_ITEMS;before.current=null
   setOwner(employeeId);setItems(EMPTY_ITEMS);setNextBefore(null);setLatestIncoming(undefined);setReadSequence(0);setReady(false);setError('')
  }
  if(!employeeId||!enabled)return
  void load('initial')
  let timer:ReturnType<typeof setTimeout>|undefined
  const off=api.onEvent(event=>{
   const payload=event.payload as {employee?:string}|undefined
   if(event.channel!=='client:connected'&&(event.channel!=='direct:changed'||payload?.employee!==employeeId))return
   clearTimeout(timer);timer=setTimeout(()=>{if(active.current===employeeId)void load('refresh')},32)
  })
  return()=>{clearTimeout(timer);off();request.current++}
 },[employeeId,enabled,load])
 useEffect(()=>{
  if(!enabled||!around||loaded.current.some(item=>item.id===around))return
  const prior=anchor.current,priorHasLatest=hasLatest.current
  anchor.current=around;hasLatest.current=false
  const completion=load('initial'),token=request.current;let pending=true
  void completion.then(()=>{pending=false})
  return()=>{if(!pending||request.current!==token)return;request.current++;anchor.current=prior===around?undefined:prior;hasLatest.current=priorHasLatest;if(active.current===employeeId&&!loaded.current.length)void load('initial')}
 },[around,employeeId,enabled,load])
 if(enabled&&owner!==employeeId){
  const syncCached=readCachedDirect(employeeId)
  const syncReady=!!syncCached&&(targetAround?syncCached.items.some(item=>item.id===targetAround):syncCached.hasLatest)
  return {items:syncCached?.items??EMPTY_ITEMS,ready:syncReady,error:'',latestIncoming:syncCached?.latestIncoming,readSequence:syncCached?.readSequence??0,nextBefore:syncCached?.nextBefore??null,refresh,loadOlder,loadLatest}
 }
 const current=enabled&&owner===employeeId;return {items:current?items:EMPTY_ITEMS,ready:current&&ready,error:current?error:'',latestIncoming:current?latestIncoming:undefined,readSequence:current?readSequence:0,nextBefore:current?nextBefore:null,refresh,loadOlder,loadLatest}
}
