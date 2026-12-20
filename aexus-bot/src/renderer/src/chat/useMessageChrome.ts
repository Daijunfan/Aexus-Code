import {useLayoutEffect,useRef,type RefObject} from 'react'
import {resolveScopedRoot} from '../runtime/hostContext'

function siblingLayoutBottom(root:HTMLElement,sibling:HTMLElement,boundsTop:number,scale:number){
 let top=root.clientTop,node:HTMLElement|null=sibling
 while(node&&node!==root){
  top+=node.offsetTop
  const parent=node.offsetParent as HTMLElement|null
  if(!parent)break
  if(parent!==root)top+=parent.clientTop
  node=parent
 }
 return node===root?boundsTop+(top+sibling.offsetHeight)*scale:sibling.getBoundingClientRect().bottom
}

type FieldLayoutCache={
 field:HTMLTextAreaElement
 minH:number
 maxH:number
 box:HTMLElement|null
 isRowFlex:boolean
 alignItems:string
 chrome:number
 boxMin:number
 borderBox:boolean
 childStretched:WeakMap<Element,boolean>
}

/** Keep one full-height transcript behind floating controls, including variable-height drafts. */
export function useMessageChrome(transcript:RefObject<HTMLDivElement|null>,identity:string|undefined,enabled:boolean,following:()=>boolean,onReading:()=>void,onScroll?:(top:number)=>void){
 const current=useRef({following,onReading,onScroll,watched:new WeakSet<Animation>()}),refresh=useRef<(()=>void)|null>(null),painted=useRef<HTMLElement|null>(null);current.current.following=following;current.current.onReading=onReading;current.current.onScroll=onScroll
 useLayoutEffect(()=>{
  const area=transcript.current,root=area?.closest<HTMLElement>('.group-conversation,.session-main')
  const previous=painted.current
  // Reading-position cleanup runs before the next setup. Do not reflow its departing transcript.
  if(previous&&(!enabled||root!==previous)){delete previous.dataset.floatingMessages;previous.style.removeProperty('--message-read-inset');previous.style.removeProperty('--message-read-bottom-inset');painted.current=null}
  if(!enabled||!area||!root)return
  const composer=root.querySelector<HTMLElement>('.group-composer,.composer');if(!composer)return
  root.dataset.floatingMessages='';painted.current=root
  const observed=new Set<Element>()
  let siblingMeta=new WeakMap<Element,{floating:boolean;marginBottom:number}>()
  let fieldLayoutCache:FieldLayoutCache|null=null
  let previousTop:number|undefined,previousBottom:number|undefined
  const field=composer.querySelector<HTMLTextAreaElement>('textarea')
  let lastFieldStyleHeight=field?.style.height??''

  const getFieldLayout=(activeField:HTMLTextAreaElement):FieldLayoutCache=>{
   if(fieldLayoutCache&&fieldLayoutCache.field===activeField)return fieldLayoutCache
   const cs=getComputedStyle(activeField)
   const minH=parseFloat(cs.minHeight)||0
   const maxH=parseFloat(cs.maxHeight)||Infinity
   const box=activeField.parentElement
   const boxStyle=box&&box!==composer?getComputedStyle(box):null
   const isRowFlex=Boolean(box&&boxStyle&&boxStyle.display.includes('flex')&&!boxStyle.flexDirection.startsWith('column'))
   const chrome=boxStyle?(parseFloat(boxStyle.paddingTop)||0)+(parseFloat(boxStyle.paddingBottom)||0)+(parseFloat(boxStyle.borderTopWidth)||0)+(parseFloat(boxStyle.borderBottomWidth)||0):0
   const boxMin=boxStyle?parseFloat(boxStyle.minHeight)||0:0
   const borderBox=boxStyle?.boxSizing==='border-box'
   const alignItems=boxStyle?.alignItems??'normal'
   fieldLayoutCache={field:activeField,minH,maxH,box:isRowFlex?box:null,isRowFlex,alignItems,chrome,boxMin,borderBox,childStretched:new WeakMap()}
   return fieldLayoutCache
  }

  const measure=()=>{
   // PHASE 1: Batch all DOM geometry & cached style reads BEFORE any DOM style writes.
   const isFollowing=current.current.following()
   const shouldClearLeading=isFollowing&&Boolean(area.style.getPropertyValue('--message-leading-space'))
   const bounds=root.getBoundingClientRect(),scale=bounds.height/root.offsetHeight||1
   const composerRect=composer.getBoundingClientRect()
   const priorScrollTop=area.scrollTop
   let edge=bounds.top

   // Private headers sit outside message-chat-body; groups keep their strips beside the feed.
   for(let node:HTMLElement|null=area;node&&node!==root;node=node.parentElement){
    for(let sibling=node.previousElementSibling;sibling;sibling=sibling.previousElementSibling){
     if(sibling.hasAttribute('data-message-spacer'))continue
     let meta=siblingMeta.get(sibling)
     if(!meta){
      const style=getComputedStyle(sibling)
      meta={floating:style.position==='absolute'||style.position==='fixed',marginBottom:parseFloat(style.marginBottom)||0}
      siblingMeta.set(sibling,meta)
     }
     if(meta.floating)continue
     observe(sibling)
     for(const a of sibling.getAnimations()){
      if(a.playState==='running'&&!current.current.watched.has(a)){
       current.current.watched.add(a)
       void a.finished.then(()=>{if(refresh.current===measure)measure()},()=>{})
      }
     }
     if(sibling instanceof HTMLElement&&(sibling.offsetHeight||sibling.offsetWidth)){
      edge=Math.max(edge,siblingLayoutBottom(root,sibling,bounds.top,scale)+meta.marginBottom*scale)
     }
    }
   }

   const activeField=composer.querySelector<HTMLTextAreaElement>('textarea')
   const running=activeField?activeField.getAnimations().filter(a=>a.playState==='running'):[]
   for(const a of running)if(!current.current.watched.has(a)){
    current.current.watched.add(a)
    void a.finished.then(()=>{if(refresh.current===measure)measure()},()=>{})
   }
   let targetDelta=0
   if(activeField?.style.height&&running.length>0){
    const layout=getFieldLayout(activeField)
    const targetH=Math.max(layout.minH,Math.min(parseFloat(activeField.style.height)||0,layout.maxH))
    const currentH=activeField.getBoundingClientRect().height/scale
    if(layout.isRowFlex&&layout.box){
     const boxRect=layout.box.getBoundingClientRect()
     let siblingFloor=0
     for(const child of layout.box.children){
      if(child===activeField)continue
      let stretched=layout.childStretched.get(child)
      if(stretched===undefined){
       const childStyle=getComputedStyle(child)
       stretched=childStyle.alignSelf==='stretch'||(childStyle.alignSelf==='auto'&&layout.alignItems==='stretch')
       layout.childStretched.set(child,stretched)
      }
      if(!stretched)siblingFloor=Math.max(siblingFloor,child.getBoundingClientRect().height/scale)
     }
     const targetContent=Math.max(targetH,siblingFloor)
     const targetBoxH=layout.borderBox?Math.max(layout.boxMin,targetContent+layout.chrome):Math.max(layout.boxMin,targetContent)+layout.chrome
     targetDelta=targetBoxH-boxRect.height/scale
    }else targetDelta=targetH-currentH
   }

   const top=Math.round((edge-bounds.top)/scale+12)
   const bottom=Math.round((bounds.bottom-composerRect.top)/scale+targetDelta+12)

   // PHASE 2: Batch all DOM style & scrollTop writes after reads are finished.
   if(shouldClearLeading)area.style.removeProperty('--message-leading-space')
   if(top===previousTop&&bottom===previousBottom)return
   const oldTop=previousTop
   root.style.setProperty('--message-read-inset',top+'px')
   root.style.setProperty('--message-read-bottom-inset',bottom+'px')
   previousTop=top;previousBottom=bottom
   if(oldTop!==undefined){
    area.scrollTop=isFollowing?area.scrollHeight:priorScrollTop+top-oldTop
    current.current.onScroll?.(area.scrollTop)
   }
  }

  // Keep sibling/composer computed-style caches intact across geometry resizes; invalidate only on theme/zoom/DOM structure changes.
  const observer=new ResizeObserver(()=>measure())
  const observe=(node:Element)=>{if(!observed.has(node)){observed.add(node);observer.observe(node)}}
  const invalidateStyleCaches=()=>{siblingMeta=new WeakMap();fieldLayoutCache=null}
  const changes=new MutationObserver(()=>{invalidateStyleCaches();measure()})
  for(let node:HTMLElement|null=area.parentElement;node;node=node.parentElement){changes.observe(node,{childList:true});if(node===root)break}
  const hostRoot=resolveScopedRoot(root)
  const themeObserver=typeof document!=='undefined'?new MutationObserver(()=>{invalidateStyleCaches();measure()}):undefined
  themeObserver?.observe(hostRoot,{attributes:true,attributeFilter:['data-theme','data-shell-theme','data-presentation','data-host-visible','style']})
  let fieldObserver:MutationObserver|undefined
  if(field){
   fieldObserver=new MutationObserver(()=>{
    const nextHeight=field.style.height
    const animating=field.getAnimations().some(a=>a.playState==='running')
    if(nextHeight===lastFieldStyleHeight&&!animating)return
    lastFieldStyleHeight=nextHeight
    measure()
   })
   fieldObserver.observe(field,{attributes:true,attributeFilter:['style']})
  }
  // A short history grows into the free leading space; hold it while the user reads/selects.
  const holdLeading=()=>{
   const beforeHeight=getComputedStyle(area,'::before').height
   area.style.setProperty('--message-leading-space',beforeHeight)
  }
  const wheel=(event:WheelEvent)=>{if(event.deltaY<0)holdLeading()}
  const selecting=()=>{const selection=getSelection();if(selection&&!selection.isCollapsed&&area.contains(selection.anchorNode)&&area.contains(selection.focusNode)){holdLeading();current.current.onReading()}}
  area.addEventListener('pointerdown',holdLeading);area.addEventListener('wheel',wheel,{passive:true})
  document.addEventListener('selectionchange',selecting)
  observe(root);observe(composer);refresh.current=measure;measure()
  return()=>{document.removeEventListener('selectionchange',selecting);area.removeEventListener('pointerdown',holdLeading);area.removeEventListener('wheel',wheel);changes.disconnect();themeObserver?.disconnect();fieldObserver?.disconnect();observer.disconnect();refresh.current=null}
 },[transcript,identity,enabled])
}
