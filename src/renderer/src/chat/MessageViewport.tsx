import {createContext,Fragment,useCallback,useContext,useEffect,useLayoutEffect,useMemo,useRef,useState,type Dispatch,type ReactNode,type RefObject,type SetStateAction} from 'react'
import {defaultRangeExtractor,elementScroll,useVirtualizer,type Range,type Virtualizer} from '@tanstack/react-virtual'
import {motionAllowed} from './surfaceMotion'
import '../styles/message-viewport.css'

export type MessageViewportHandle={
 readonly managed:boolean
 cancelNavigation:()=>void
 scrollToMessage:(id:string,options?:{block?:'start'|'center'|'end'|'nearest';offset?:number;signal?:AbortSignal})=>Promise<HTMLElement|null>
 scrollToEnd:(options?:{behavior?:ScrollBehavior})=>void
}
type OwnerContext={handle:MessageViewportHandle;pin:(id:string)=>()=>void;state:Map<string,Map<string,unknown>>}
const ViewportContext=createContext<OwnerContext|null>(null),RowContext=createContext<string|null>(null)
export function useMessageViewport(){return useContext(ViewportContext)?.handle??null}
/** Open media and menus retain only their owning row, even outside the visible range. */
export function useMessageOwner(active:boolean){
 const viewport=useContext(ViewportContext),id=useContext(RowContext)
 useLayoutEffect(()=>{if(active&&id&&viewport?.handle.managed)return viewport.pin(id)},[active,id,viewport])
}
/** Preserve changed row controls across recycling without keeping their DOM mounted. */
export function useMessageRowState<T,>(slot:string,initial:T):[T,Dispatch<SetStateAction<T>>]{
 const viewport=useContext(ViewportContext),id=useContext(RowContext)
 const [value,setValue]=useState<T>(()=>id&&viewport?.state.get(id)?.has(slot)?viewport.state.get(id)!.get(slot) as T:initial)
 const update=useCallback<Dispatch<SetStateAction<T>>>(next=>setValue(previous=>{
  const value=typeof next==='function'?(next as (previous:T)=>T)(previous):next
  if(id&&viewport?.handle.managed){let values=viewport.state.get(id);if(!values)viewport.state.set(id,values=new Map());values.set(slot,value)}
  return value
 }),[id,slot,viewport])
 return [value,update]
}

export function MessageViewport<T extends{id:string}>({items,scrollRef,apiRef,renderItem,enabled=true,renderAllBelow=24,contentScale=1,following,onProgrammaticScroll}:{
 items:readonly T[];scrollRef:RefObject<HTMLDivElement|null>;apiRef:RefObject<MessageViewportHandle|null>;renderItem:(item:T,index:number)=>ReactNode;enabled?:boolean;renderAllBelow?:number;contentScale?:number;following:()=>boolean;onProgrammaticScroll:(top:number)=>void
}){
 const root=useRef<HTMLDivElement>(null),rows=useRef(new Map<string,HTMLDivElement>()),owners=useRef(new Map<string,number>()),rowState=useRef(new Map<string,Map<string,unknown>>()),detailsDefaults=useRef(new WeakMap<HTMLDetailsElement,boolean>()),alive=useRef(true),pendingEnd=useRef(false),navigation=useRef<{cancel:()=>void}|null>(null)
 const rowRefs=useRef(new Map<string,(node:HTMLDivElement|null)=>void>())
 const userScrolled=useRef(false),writtenTop=useRef<number|null>(null),smoothEndActive=useRef(false),smoothEndTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
 const scaleRef=useRef(contentScale>0?contentScale:1);scaleRef.current=contentScale>0?contentScale:1
 const reobserveRectRef=useRef<(()=>void)|null>(null)
 const reobserveOffsetRef=useRef<(()=>void)|null>(null)
 const clearSmoothEnd=useCallback(()=>{smoothEndActive.current=false;if(smoothEndTimer.current!==undefined){clearTimeout(smoothEndTimer.current);smoothEndTimer.current=undefined}},[])
 const markUserScroll=()=>{userScrolled.current=true}
 const cancelNavigation=useCallback(()=>{pendingEnd.current=false;clearSmoothEnd();navigation.current?.cancel();userScrolled.current=true},[clearSmoothEnd])
 const [ownerVersion,setOwnerVersion]=useState(0),[activeOwners,setActiveOwners]=useState<string[]>([]),[margin,setMargin]=useState(0),[scrollElement,setScrollElement]=useState<HTMLDivElement|null>(null)
 const callbacks=useRef({following,onProgrammaticScroll});callbacks.current={following,onProgrammaticScroll}
 const indices=useMemo(()=>new Map(items.map((item,index)=>[item.id,index])),[items]),currentIndices=useRef(indices);currentIndices.current=indices
 // Sync scrollElement immediately when already attached, with effect fallback for parent ref order.
 useLayoutEffect(()=>{if(scrollRef.current&&scrollElement!==scrollRef.current)setScrollElement(scrollRef.current)},[scrollRef,enabled,scrollElement])
 useEffect(()=>{if(scrollElement!==scrollRef.current)setScrollElement(scrollRef.current)},[scrollRef,enabled,scrollElement])
 useEffect(()=>{for(const id of rowState.current.keys())if(!indices.has(id))rowState.current.delete(id);for(const id of rowRefs.current.keys())if(!indices.has(id))rowRefs.current.delete(id)},[indices])
 const pin=useCallback((id:string)=>{
  const count=owners.current.get(id)??0;owners.current.set(id,count+1);if(!count&&alive.current)setOwnerVersion(value=>value+1)
  let released=false
  return()=>{if(released)return;released=true;const count=owners.current.get(id)??0;if(count>1)owners.current.set(id,count-1);else{owners.current.delete(id);if(alive.current)setOwnerVersion(value=>value+1)}}
 },[])
 const rememberDetails=useCallback((id:string,details:HTMLDetailsElement,index:number)=>{
  const slot='details:'+index,values=rowState.current.get(id)??new Map()
  if(details.open===detailsDefaults.current.get(details))values.delete(slot);else values.set(slot,details.open)
  if(values.size)rowState.current.set(id,values);else rowState.current.delete(id)
 },[])
 const rangeExtractor=useCallback((range:Range)=>{
  if(items.length<=renderAllBelow)return items.map((_,index)=>index)
  const result=new Set(defaultRangeExtractor(range))
  for(const id of [...owners.current.keys(),...activeOwners]){const index=indices.get(id);if(index!==undefined)result.add(index)}
  if(callbacks.current.following())for(let index=Math.max(0,items.length-6);index<items.length;index++)result.add(index)
  return [...result].sort((a,b)=>a-b)
 },[items,indices,ownerVersion,activeOwners,renderAllBelow])
 const selection=getSelection(),readingSelection=!!selection&&!selection.isCollapsed&&!!scrollRef.current?.contains(selection.anchorNode)&&!!scrollRef.current?.contains(selection.focusNode)
 const normalAnchor=useRef<'start'|'end'>('end');normalAnchor.current=readingSelection?'start':'end'
 const observeElementRect=useCallback((instance:Virtualizer<HTMLDivElement,HTMLDivElement>,cb:(rect:{width:number;height:number})=>void)=>{
  const element=instance.scrollElement
  if(!element)return
  const emit=()=>{
   const s=scaleRef.current||1
   cb({width:Math.round(element.clientWidth/s),height:Math.round(element.clientHeight/s)})
  }
  reobserveRectRef.current=emit
  emit()
  const observer=new ResizeObserver(emit)
  observer.observe(element)
  return()=>{if(reobserveRectRef.current===emit)reobserveRectRef.current=null;observer.disconnect()}
 },[])
 const observeElementOffset=useCallback((instance:Virtualizer<HTMLDivElement,HTMLDivElement>,cb:(offset:number,isScrolling:boolean)=>void)=>{
  const element=instance.scrollElement
  if(!element)return
  let idleTimer:ReturnType<typeof setTimeout>|undefined
  const read=()=>element.scrollTop/(scaleRef.current||1)
  const emit=(isScrolling:boolean)=>{cb(read(),isScrolling)}
  const onScroll=()=>{
   if(element.dataset.channelZooming)return
   emit(true)
   clearTimeout(idleTimer)
   idleTimer=setTimeout(()=>emit(false),instance.options.isScrollingResetDelay)
  }
  const sync=()=>{emit(false)}
  reobserveOffsetRef.current=sync
  sync()
  element.addEventListener('scroll',onScroll,{passive:true})
  return()=>{
   if(reobserveOffsetRef.current===sync)reobserveOffsetRef.current=null
   clearTimeout(idleTimer)
   element.removeEventListener('scroll',onScroll)
  }
 },[])
 const measureElement=useCallback((element:HTMLDivElement,entry:ResizeObserverEntry|undefined)=>{
  const box=entry?.borderBoxSize?.[0]
  if(box)return Math.round(box.blockSize)
  return Math.round(element.offsetHeight)
 },[])
 const virtual=useVirtualizer<HTMLDivElement,HTMLDivElement>({
  count:items.length,getScrollElement:()=>scrollElement,getItemKey:useCallback((index:number)=>items[index].id,[items]),estimateSize:()=>180,
  enabled,overscan:10,rangeExtractor,scrollMargin:margin,anchorTo:normalAnchor.current,followOnAppend:!readingSelection&&callbacks.current.following(),useFlushSync:false,
  observeElementRect,observeElementOffset,measureElement,
  scrollToFn:(offset,options,instance)=>{
   // A previous scrollToEnd may still reconcile measurements after a real gesture.
   // Rebase that command before it can pull them back; ordinary anchor corrections
   // (behavior undefined) keep their measured offset.
   const s=scaleRef.current||1
   if(userScrolled.current&&options.behavior!==undefined&&!navigation.current&&!callbacks.current.following()&&scrollRef.current){userScrolled.current=false;instance.scrollToOffset(scrollRef.current.scrollTop/s);return}
   elementScroll(offset*s,options,instance);if(scrollRef.current){writtenTop.current=scrollRef.current.scrollTop;callbacks.current.onProgrammaticScroll(scrollRef.current.scrollTop)}
  }
 })
 useLayoutEffect(()=>{
  if(!enabled)return
  reobserveRectRef.current?.()
  reobserveOffsetRef.current?.()
 },[enabled,contentScale])
 useLayoutEffect(()=>{if(!enabled)pendingEnd.current=false;else if(scrollElement&&pendingEnd.current){pendingEnd.current=false;virtual.scrollToEnd()}},[enabled,scrollElement,virtual])
 useLayoutEffect(()=>{
  if(!enabled||!root.current||!scrollRef.current)return
  const element=root.current,scroll=scrollRef.current
  const measure=()=>{
   const stage=element.closest<HTMLElement>('.channel-zoom-stage')
   const sizer=stage?.parentElement
   if(stage&&sizer&&scroll.contains(sizer)){
    const s=scaleRef.current||1
    const next=sizer.offsetTop/s+element.offsetTop
    setMargin(previous=>Math.abs(previous-next)<.5?previous:next)
    return
   }
   const box=scroll.getBoundingClientRect(),scale=box.height/scroll.offsetHeight||1,next=(element.getBoundingClientRect().top-box.top)/scale+scroll.scrollTop-scroll.clientTop
   setMargin(previous=>Math.abs(previous-next)<.5?previous:next)
  }
  measure();const observer=new ResizeObserver(measure);observer.observe(element);observer.observe(scroll)
  return()=>observer.disconnect()
 },[enabled,items.length,scrollRef,scrollElement,contentScale])
 useEffect(()=>{
  if(!enabled||!scrollRef.current)return
  const scroll=scrollRef.current
  const owner=(node:Node|null)=>{const element=node instanceof Element?node:node?.parentElement;return element&&scroll.contains(element)?element.closest<HTMLElement>('[data-message-owner]')?.dataset.messageOwner:undefined}
  const update=()=>{if(!alive.current)return;const selection=getSelection(),ids=[owner(document.activeElement),...(!selection?.isCollapsed?[owner(selection?.anchorNode??null),owner(selection?.focusNode??null)]:[])],next=[...new Set(ids.filter((id):id is string=>!!id))];setActiveOwners(previous=>previous.length===next.length&&previous.every((id,index)=>id===next[index])?previous:next)}
  const blur=()=>queueMicrotask(update)
  const cancel=cancelNavigation
  const cancelWheel=(event:WheelEvent)=>{if(!event.ctrlKey)cancel()}
  const cancelPointer=(event:PointerEvent)=>{if((event.target as Element|null)?.closest('button, a, input, textarea, select, [role="button"], .message-actions, .message-annotations, .message-photo, .group-reply-link, .group-thread-link'))return;cancel()}
  const manual=()=>{
   if(smoothEndActive.current){
    writtenTop.current=scroll.scrollTop
    callbacks.current.onProgrammaticScroll(scroll.scrollTop)
    if(scroll.scrollHeight-scroll.clientHeight-scroll.scrollTop<=2)clearSmoothEnd()
    return
   }
   if(writtenTop.current===null||Math.abs(scroll.scrollTop-writtenTop.current)>1)markUserScroll()
  }
  const onScrollEnd=()=>{if(smoothEndActive.current)clearSmoothEnd()}
  const key=(event:KeyboardEvent)=>{if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key)&&!(event.target as Element)?.closest('input,textarea,[contenteditable=true]'))cancel()}
  const toggle=(event:Event)=>{const details=event.target;if(!(details instanceof HTMLDetailsElement))return;const row=details.closest<HTMLElement>('[data-message-owner]'),id=row?.dataset.messageOwner;if(row&&id)rememberDetails(id,details,Array.from(row.querySelectorAll('details')).indexOf(details))}
  scroll.addEventListener('focusin',update);scroll.addEventListener('focusout',blur);document.addEventListener('selectionchange',update)
  scroll.addEventListener('wheel',cancelWheel,{passive:true});scroll.addEventListener('touchstart',cancel,{passive:true});scroll.addEventListener('pointerdown',cancelPointer,{passive:true});scroll.addEventListener('scroll',manual,{passive:true});scroll.addEventListener('scrollend',onScrollEnd,{passive:true});scroll.addEventListener('keydown',key);scroll.addEventListener('toggle',toggle,true)
  return()=>{scroll.removeEventListener('focusin',update);scroll.removeEventListener('focusout',blur);document.removeEventListener('selectionchange',update);scroll.removeEventListener('wheel',cancelWheel);scroll.removeEventListener('touchstart',cancel);scroll.removeEventListener('pointerdown',cancelPointer);scroll.removeEventListener('scroll',manual);scroll.removeEventListener('scrollend',onScrollEnd);scroll.removeEventListener('keydown',key);scroll.removeEventListener('toggle',toggle,true);clearSmoothEnd();userScrolled.current=false}
 },[enabled,scrollRef,scrollElement,rememberDetails,clearSmoothEnd,cancelNavigation])
 const handle=useMemo<MessageViewportHandle>(()=>({
  managed:enabled,
  cancelNavigation,
  scrollToEnd(options){
   userScrolled.current=false;navigation.current?.cancel();clearSmoothEnd()
   const useSmooth=options?.behavior==='smooth'&&motionAllowed()
   if(useSmooth){
    smoothEndActive.current=true
    smoothEndTimer.current=setTimeout(clearSmoothEnd,900)
   }
   if(enabled){
    pendingEnd.current=!virtual.scrollElement
    if(!pendingEnd.current)virtual.scrollToEnd(useSmooth?{behavior:'smooth'}:undefined)
   }else if(scrollRef.current){
    if(useSmooth)scrollRef.current.scrollTo({top:scrollRef.current.scrollHeight,behavior:'smooth'})
    else scrollRef.current.scrollTop=scrollRef.current.scrollHeight
    callbacks.current.onProgrammaticScroll(scrollRef.current.scrollTop)
   }
  },
  scrollToMessage(id,{block='center',offset,signal}={}){
   pendingEnd.current=false;userScrolled.current=false
   navigation.current?.cancel()
   if(signal?.aborted||!currentIndices.current.has(id)||!scrollRef.current)return Promise.resolve(null)
   return new Promise(resolve=>{
    let frame=0,frames=0,done=false,stable=0,startedIndex:number|undefined,last:number[]|undefined
    let cachedFallbackInsets:{top:number;bottom:number}|null=null
    const readScrollInsets=(scroll:HTMLDivElement):{top:number;bottom:number}=>{
     const chromeRoot=scroll.closest<HTMLElement>('[data-floating-messages]')
     if(chromeRoot){
      const t=parseFloat(chromeRoot.style.getPropertyValue('--message-read-inset'))
      const b=parseFloat(chromeRoot.style.getPropertyValue('--message-read-bottom-inset'))
      if(Number.isFinite(t)||Number.isFinite(b)){
       return {top:Number.isFinite(t)?t:0,bottom:Number.isFinite(b)?b:0}
      }
     }
     if(!cachedFallbackInsets){
      const style=getComputedStyle(scroll)
      cachedFallbackInsets={
       top:parseFloat(style.getPropertyValue('--message-read-inset'))||0,
       bottom:parseFloat(style.getPropertyValue('--message-read-bottom-inset'))||0,
      }
     }
     return cachedFallbackInsets
    }
    const release=enabled?pin(id):()=>{}
    const finish=(node:HTMLElement|null)=>{if(done)return;done=true;cancelAnimationFrame(frame);signal?.removeEventListener('abort',cancel);if(navigation.current?.cancel===cancel)navigation.current=null;release();resolve(node)}
    const cancel=()=>{if(enabled&&alive.current&&scrollRef.current)virtual.scrollToOffset(scrollRef.current.scrollTop/(scaleRef.current||1));finish(null)}
    navigation.current={cancel};signal?.addEventListener('abort',cancel,{once:true})
    const step=()=>{
     const scroll=scrollRef.current,index=currentIndices.current.get(id)
     if(!alive.current||signal?.aborted||!scroll?.isConnected||index===undefined){finish(null);return}
     if(++frames>90){
      const fallback=enabled?rows.current.get(id):[...scroll.querySelectorAll<HTMLElement>('[data-chat-item]')].find(node=>node.dataset.chatItem===id)
      finish((fallback?.matches('[data-chat-item]')?fallback:fallback?.querySelector<HTMLElement>('[data-chat-item]'))??null)
      return
     }
     if((enabled&&!virtual.scrollElement)||scroll.clientHeight===0){frame=requestAnimationFrame(step);return}
     const wrapper=enabled?rows.current.get(id):[...scroll.querySelectorAll<HTMLElement>('[data-chat-item]')].find(node=>node.dataset.chatItem===id)
     if(startedIndex!==index||(enabled&&!wrapper&&frames%2===0)){startedIndex=index;if(enabled)virtual.scrollToIndex(index,{align:block==='nearest'?'auto':block,behavior:'auto'});else{wrapper?.scrollIntoView({block,behavior:'instant'});callbacks.current.onProgrammaticScroll(scroll.scrollTop)}}
     const message=wrapper?.matches('[data-chat-item]')?wrapper:wrapper?.querySelector<HTMLElement>('[data-chat-item]')
     if(wrapper&&!message){finish(null);return}
     if(wrapper&&message){
      const rect=(offset===undefined?wrapper:message).getBoundingClientRect(),box=scroll.getBoundingClientRect(),insets=readScrollInsets(scroll),scale=box.height/scroll.offsetHeight||1,top=box.top+(scroll.clientTop+(offset===undefined?insets.top:0))*scale,bottom=box.top+(scroll.clientTop+scroll.clientHeight-(offset===undefined?insets.bottom:0))*scale,position=[rect.top,rect.height,scroll.scrollTop]
      stable=last&&position.every((value,index)=>Math.abs(value-last![index])<.5)?stable+1:0;last=position
      if(stable>=2){
       const remembered=offset!==undefined&&offset<=-rect.height/scale?insets.top:offset
       const inset=remembered===undefined?0:Math.min(remembered,(bottom-top)/scale-24)*scale
       const delta=block==='start'?rect.top-top-inset:block==='end'?rect.bottom-bottom:block==='center'?(rect.top+rect.bottom-top-bottom)/2:rect.top<top&&rect.bottom>bottom?0:rect.top<top?rect.top-top:rect.bottom>bottom?rect.bottom-bottom:0
       const maxScroll=Math.max(0,scroll.scrollHeight-scroll.clientHeight)
       const target=Math.max(0,Math.min(maxScroll,scroll.scrollTop+delta/scale))
       // Consume pending anchor corrections before handing the row to quote/highlight navigation.
       if(Math.abs(target-scroll.scrollTop)>1){if(enabled)virtual.scrollToOffset(target/(scaleRef.current||1));else{scroll.scrollTop=target;callbacks.current.onProgrammaticScroll(scroll.scrollTop)}stable=0;last=undefined}
       else{finish(message);return}
      }
     }
     frame=requestAnimationFrame(step)
    }
    frame=requestAnimationFrame(step)
   })
  }
 }),[enabled,pin,scrollRef,virtual,cancelNavigation,clearSmoothEnd])
 // Stable owner refs keep receipt-only updates from detaching and remeasuring every row.
 const refFor=(id:string)=>{
  let attach=rowRefs.current.get(id)
  if(!attach){attach=node=>{if(node){rows.current.set(id,node);node.querySelectorAll('details').forEach((details,index)=>{if(detailsDefaults.current.has(details))return;detailsDefaults.current.set(details,details.open);const state=rowState.current.get(id),slot='details:'+index;if(state?.has(slot))details.open=state.get(slot) as boolean})}else{rows.current.get(id)?.querySelectorAll('details').forEach((details,index)=>rememberDetails(id,details,index));rows.current.delete(id);rowRefs.current.delete(id)}virtual.measureElement(node)};rowRefs.current.set(id,attach)}
  return attach
 }
 const context=useMemo(()=>({handle,pin,state:rowState.current}),[handle,pin])
 useLayoutEffect(()=>{apiRef.current=handle;return()=>{if(apiRef.current===handle)apiRef.current=null}},[apiRef,handle])
 useLayoutEffect(()=>{alive.current=true;return()=>{alive.current=false;clearSmoothEnd();navigation.current?.cancel();rowState.current.clear();rowRefs.current.clear()}},[clearSmoothEnd])
 if(!enabled)return <ViewportContext.Provider value={context}>{items.map((item,index)=><Fragment key={item.id}>{renderItem(item,index)}</Fragment>)}</ViewportContext.Provider>
 const visible=virtual.getVirtualItems(),children:ReactNode[]=[];let end=margin
 for(const row of visible){
  const item=items[row.index],gap=Math.max(0,row.start-end);end=row.end
  children.push(<Fragment key={item.id}>{gap>0&&<div className="message-viewport-spacer" aria-hidden="true" style={{height:gap}}/>}<RowContext.Provider value={item.id}><div className="message-viewport-row" data-message-owner={item.id} data-message-last={row.index===items.length-1||undefined} data-index={row.index} ref={refFor(item.id)}>{renderItem(item,row.index)}</div></RowContext.Provider></Fragment>)
 }
 const total=virtual.getTotalSize(),tail=Math.max(0,total-(end-margin))
 return <ViewportContext.Provider value={context}><div ref={root} className="message-viewport" data-message-count={items.length} style={{height:total}}>{children}{tail>0&&<div className="message-viewport-spacer" aria-hidden="true" style={{height:tail}}/>}</div></ViewportContext.Provider>
}
