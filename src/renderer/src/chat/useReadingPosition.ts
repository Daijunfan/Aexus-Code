import {useCallback,useLayoutEffect,useRef,useState,type RefObject} from 'react'
import {api} from '../api'
import {BoundedLru} from '../utils/boundedLru'
import {getWebClientId} from '../web/clientId'
import type {MessageViewportHandle} from './MessageViewport'

export type ReadingPosition={following:boolean;messageId?:string;offset?:number;scrollTop?:number}
const positions=new BoundedLru<string,ReadingPosition>(256),writes=new Map<string,ReturnType<typeof setTimeout>>()
const storageKey=(identity:string)=>'aexus-reading-position-'+(api.mode==='web'?getWebClientId()||'web':'desktop')+':'+identity
export function readingPosition(identity?:string){
 if(!identity)return
 const cached=positions.get(identity)
 if(cached)return cached
 try{const value=JSON.parse(localStorage.getItem(storageKey(identity))??'null');if(value&&typeof value.following==='boolean'&&(value.following||(typeof value.messageId==='string'&&Number.isFinite(value.offset))||Number.isFinite(value.scrollTop))){positions.set(identity,value);return value as ReadingPosition}}catch{}
}
function flush(identity:string){clearTimeout(writes.get(identity));writes.delete(identity);const value=positions.get(identity);if(value)try{localStorage.setItem(storageKey(identity),JSON.stringify(value))}catch{}}
function save(identity:string,value:ReadingPosition){positions.set(identity,value);clearTimeout(writes.get(identity));writes.set(identity,setTimeout(()=>flush(identity),250))}

/** Reading cameras stay on this client; only message IDs and viewport offsets are retained. */
export function useReadingPosition({identity,initial,ready,items,root,viewport,skip=false,activationEpoch=0,anchor='bottom',itemSelector='[data-chat-item]',itemAttr='chatItem',monotonic=true,onRestore}:{identity?:string;initial?:ReadingPosition;ready:boolean;items:readonly{id:string}[];root:RefObject<HTMLDivElement|null>;viewport?:RefObject<MessageViewportHandle|null>;skip?:boolean;activationEpoch?:number;anchor?:'bottom'|'top';itemSelector?:string;itemAttr?:string;monotonic?:boolean;onRestore:(following:boolean)=>void}){
 const [status,setStatus]=useState({identity,epoch:activationEpoch,done:false})
 if(status.identity!==identity||status.epoch!==activationEpoch)setStatus({identity,epoch:activationEpoch,done:false})
 const effectiveInitial=activationEpoch>0&&identity?readingPosition(identity)??initial:initial
 const restoring=!!identity&&!!effectiveInitial&&!skip&&(status.identity!==identity||status.epoch!==activationEpoch||!status.done)
 const callbacks=useRef({ready,restoring,onRestore});callbacks.current={ready,restoring,onRestore}
 const rememberRaf=useRef(0)
 const rememberNow=useCallback(()=>{
  if(rememberRaf.current){cancelAnimationFrame(rememberRaf.current);rememberRaf.current=0}
  const el=root.current,current=callbacks.current
  if(!identity||!el||el.dataset.readingKey!==identity||!current.ready||current.restoring)return
  const box=el.getBoundingClientRect()
  if(!el.offsetHeight||!box.height)return
  if(anchor==='bottom'){
   if(el.scrollHeight-el.clientHeight-el.scrollTop<6){save(identity,{following:true});return}
  }else if(el.scrollTop<6){
   save(identity,{following:true,scrollTop:0});return
  }
  const style=getComputedStyle(el),scale=box.height/parseFloat(style.height)||1,fade=(parseFloat(style.getPropertyValue('--message-read-inset'))||0)*scale
  const minBottom=box.top+el.clientTop*scale+fade+1
  const nodes=el.querySelectorAll<HTMLElement>(itemSelector)
  let row:HTMLElement|undefined
  if(monotonic&&nodes.length>16){
   // Binary-search monotonically ordered transcript rows to avoid O(N) layout forced reads per scroll frame.
   let lo=0,hi=nodes.length-1,candidate=-1
   while(lo<=hi){
    const mid=(lo+hi)>>1,rect=nodes[mid].getBoundingClientRect()
    if(rect.bottom>minBottom){candidate=mid;hi=mid-1}
    else lo=mid+1
   }
   if(candidate>=0){
    const rect=nodes[candidate].getBoundingClientRect()
    if(rect.top<box.bottom)row=nodes[candidate]
   }
  }else if(monotonic){
   for(let i=0;i<nodes.length;i++){const rect=nodes[i].getBoundingClientRect();if(rect.bottom>minBottom&&rect.top<box.bottom){row=nodes[i];break}}
  }else{
   let bestTop=Infinity
   for(let i=0;i<nodes.length;i++){const rect=nodes[i].getBoundingClientRect();if(rect.bottom>minBottom&&rect.top<box.bottom&&rect.top<bestTop){bestTop=rect.top;row=nodes[i]}}
  }
  const itemId=row?.dataset[itemAttr]
  if(itemId)save(identity,{following:false,messageId:itemId,offset:(row!.getBoundingClientRect().top-box.top)/scale-el.clientTop,...(anchor==='top'?{scrollTop:el.scrollTop}:{})})
  else if(anchor==='top')save(identity,{following:false,scrollTop:el.scrollTop})
 },[identity,root,anchor,itemSelector,itemAttr,monotonic])
 const remember=useCallback(()=>{
  if(rememberRaf.current)return
  rememberRaf.current=requestAnimationFrame(()=>{rememberRaf.current=0;rememberNow()})
 },[rememberNow])
 const anchorPresent=!!effectiveInitial?.messageId&&items.some(item=>item.id===effectiveInitial.messageId)
 useLayoutEffect(()=>{
  if(!identity)return
  if(skip||!effectiveInitial){if(!status.done)setStatus({identity,epoch:activationEpoch,done:true});return}
  if(!ready||!restoring)return
  const controller=new AbortController()
  const done=()=>{if(!controller.signal.aborted)setStatus({identity,epoch:activationEpoch,done:true})}
  const attrName='data-'+itemAttr.replace(/[A-Z]/g,c=>'-'+c.toLowerCase())
  if(anchor==='bottom'){
   callbacks.current.onRestore(effectiveInitial.following||!anchorPresent)
   if(effectiveInitial.following||!anchorPresent){if(viewport?.current)viewport.current.scrollToEnd();else if(root.current)root.current.scrollTop=root.current.scrollHeight;done()}
   else if(viewport?.current)void viewport.current.scrollToMessage(effectiveInitial.messageId!,{block:'start',offset:effectiveInitial.offset,signal:controller.signal}).then(done)
   else requestAnimationFrame(()=>{
    if(controller.signal.aborted)return
    // Let the restored unread boundary commit before measuring this non-virtual row.
    const area=root.current,node=area?.querySelector<HTMLElement>(`[${attrName}="${CSS.escape(effectiveInitial.messageId!)}"]`)
    if(area&&node){const scale=area.getBoundingClientRect().height/area.offsetHeight||1;area.scrollTop+=(node.getBoundingClientRect().top-area.getBoundingClientRect().top)/scale-(effectiveInitial.offset??0)-area.clientTop}
    done()
   })
  }else{
   callbacks.current.onRestore(effectiveInitial.following)
   if(effectiveInitial.following){if(root.current)root.current.scrollTop=0;done()}
   else if(anchorPresent&&viewport?.current)void viewport.current.scrollToMessage(effectiveInitial.messageId!,{block:'start',offset:effectiveInitial.offset,signal:controller.signal}).then(done)
   else if(anchorPresent)requestAnimationFrame(()=>{
    if(controller.signal.aborted)return
    const area=root.current,node=area?.querySelector<HTMLElement>(`[${attrName}="${CSS.escape(effectiveInitial.messageId!)}"]`)
    if(area&&node){const scale=area.getBoundingClientRect().height/area.offsetHeight||1;area.scrollTop+=(node.getBoundingClientRect().top-area.getBoundingClientRect().top)/scale-(effectiveInitial.offset??0)-area.clientTop}
    else if(area&&Number.isFinite(effectiveInitial.scrollTop))area.scrollTop=effectiveInitial.scrollTop!
    done()
   })
   else{if(root.current)root.current.scrollTop=Number.isFinite(effectiveInitial.scrollTop)?effectiveInitial.scrollTop!:0;done()}
  }
  return()=>controller.abort()
 },[identity,ready,effectiveInitial,skip,restoring,anchorPresent,viewport,activationEpoch,anchor,itemAttr])
 useLayoutEffect(()=>{if(ready&&!restoring)remember()},[identity,ready,restoring,items,remember])
 useLayoutEffect(()=>{
  const el=root.current;if(!identity||!el)return
  const leave=()=>{rememberNow();flush(identity)}
  const action=(event:Event)=>{if(!el.contains(event.target as Node))rememberNow()}
  const key=(event:KeyboardEvent)=>{if(['Enter',' '].includes(event.key)&&!(event.target as Element)?.closest('input,textarea,[contenteditable=true]'))action(event)}
  window.addEventListener('pagehide',leave)
  document.addEventListener('pointerdown',action,true);document.addEventListener('keydown',key,true)
  return()=>{if(rememberRaf.current){cancelAnimationFrame(rememberRaf.current);rememberRaf.current=0}rememberNow();window.removeEventListener('pagehide',leave);document.removeEventListener('pointerdown',action,true);document.removeEventListener('keydown',key,true);flush(identity)}
 },[identity,ready,root,rememberNow])
 const cancelRestore=useCallback(()=>{
  if(callbacks.current.restoring)setStatus({identity,epoch:activationEpoch,done:true})
 },[identity,activationEpoch])
 return {restoring,remember,rememberNow,cancelRestore}
}
