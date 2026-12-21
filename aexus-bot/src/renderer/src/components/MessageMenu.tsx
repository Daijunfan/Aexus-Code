import {inheritSurfacePalette,useSurfaceMotion} from '../chat/surfaceMotion'
import {useEffect,useLayoutEffect,useRef,useState,type CSSProperties,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {activeDialog,dialogFocusables} from '../office/useDialogFocus'
import {resolveScopedRoot,usePortalContainer} from '../runtime/hostContext'

export const messageContextAnchor=(event:Pick<MouseEvent,'clientX'|'clientY'|'currentTarget'|'target'>)=>{
 const target=event.currentTarget instanceof HTMLElement?event.currentTarget:event.target instanceof Element?event.target.closest<HTMLElement>('.bubble,[data-chat-item],article'):null
 const box=!event.clientX&&!event.clientY?target?.getBoundingClientRect():undefined
 const x=box?box.left+Math.min(24,box.width/2):event.clientX,y=box?box.top+Math.min(24,box.height/2):event.clientY
 return {x:x+4,y:y+4,originX:x,originY:y}
}
export function selectedMessageText(owner:Element){const selection=getSelection(),text=selection?.toString();return text?.trim()&&selection?.anchorNode&&selection.focusNode&&owner.contains(selection.anchorNode)&&owner.contains(selection.focusNode)?text:undefined}

function isMenuAnchorVisible(el:HTMLElement|null|undefined):boolean{
 if(!el||!el.isConnected)return false
 if(el.closest('[hidden], [inert], [data-view-frozen="true"], [data-host-visible="false"]'))return false
 for(let cur:HTMLElement|null=el;cur;cur=cur.parentElement){
  if(cur.style.display==='none')return false
 }
 return true
}
function isMenuSurfaceActive(el:HTMLElement|null|undefined):boolean{
 if(!isMenuAnchorVisible(el))return false
 const scopeRoot=resolveScopedRoot(el)
 if(scopeRoot.dataset.hostVisible==='false')return false
 if(el!.closest('.message-view')){
  const presentation=scopeRoot.dataset.presentation
  if(presentation&&presentation!=='messages')return false
 }
 return true
}

/** Shared pointer/keyboard menu for conversation and message actions. */
export function MessageMenu({anchor,onClose,label,children,className='',motion='menu',nativeKeys=false,role='menu',trigger,owner,busy=false}:{anchor:{x:number;y:number;originX?:number;originY?:number};onClose:()=>void;label:string;children:ReactNode;className?:string;motion?:'menu'|'file-menu';nativeKeys?:boolean;role?:'menu'|'dialog';trigger?:HTMLElement|null;owner?:HTMLElement|null;busy?:boolean}){
 const portalTarget=usePortalContainer()
 const previous=useRef(document.activeElement as HTMLElement),root=useSurfaceMotion<HTMLDivElement>(motion),[point,setPoint]=useState({x:anchor.x,y:anchor.y,scale:1,viewWidth:typeof window!=='undefined'?innerWidth:1024,viewHeight:typeof window!=='undefined'?innerHeight:768,offsetX:0,offsetY:0,isEmbedded:false}),close=useRef(onClose);close.current=onClose
 const mountHitRef=useRef<HTMLElement|null>(null)
 if(mountHitRef.current===null&&!trigger&&!owner&&typeof document!=='undefined'){
  const prev=previous.current
  if(prev&&prev!==document.body&&prev!==document.documentElement)mountHitRef.current=prev
  else if(typeof document.elementFromPoint==='function'){
   const hit=document.elementFromPoint(anchor.originX??anchor.x,anchor.originY??anchor.y)
   if(hit instanceof HTMLElement&&hit!==document.body&&hit!==document.documentElement)mountHitRef.current=hit
  }
 }
 const hostAnchor=trigger??owner??mountHitRef.current
 useLayoutEffect(()=>{
  const el=root.current;if(!el)return
  if(owner){owner.dataset.messageContext='true';inheritSurfacePalette(el,owner)}
  const place=()=>{
   const scopeRoot=resolveScopedRoot(hostAnchor??portalTarget)
   const isEmbedded=scopeRoot.dataset.hostMode==='embedded'
   const scale=isEmbedded
    ?(parseFloat(scopeRoot.style.zoom)||parseFloat(getComputedStyle(scopeRoot).zoom)||1)
    :((parseFloat(getComputedStyle(document.documentElement).zoom)||1)*(scopeRoot!==document.documentElement?(parseFloat(getComputedStyle(scopeRoot).zoom)||1):1))
   const portalRect=isEmbedded&&portalTarget!==document.body?portalTarget.getBoundingClientRect():null
   const offsetX=portalRect?portalRect.left:0,offsetY=portalRect?portalRect.top:0
   const width=el.offsetWidth,height=el.offsetHeight
   const viewWidth=((portalRect&&portalRect.width>0?portalRect.width:innerWidth)/scale)
   const viewHeight=((portalRect&&portalRect.height>0?portalRect.height:innerHeight)/scale)
   let x=(anchor.x-offsetX)/scale,y=(anchor.y-offsetY)/scale
   if(anchor.originX!==undefined&&x+width>viewWidth-8)x=(anchor.originX-offsetX-4)/scale-width
   if(anchor.originY!==undefined&&y+height>viewHeight-8)y=(anchor.originY-offsetY-4)/scale-height
   setPoint({x:Math.max(8,Math.min(x,viewWidth-width-8)),y:Math.max(8,Math.min(y,viewHeight-height-8)),scale,viewWidth,viewHeight,offsetX,offsetY,isEmbedded})
  }
  place();const resize=new ResizeObserver(place);resize.observe(el);window.addEventListener('resize',place)
  const first=el.querySelector<HTMLElement>('input:not(:disabled):not([hidden]):not([type=hidden]),textarea:not(:disabled):not([hidden])')??el.querySelector<HTMLElement>('button[aria-checked=true]:not(:disabled)')??el.querySelector<HTMLElement>('button:not(:disabled)');first?.focus({preventScroll:true})
  return()=>{resize.disconnect();window.removeEventListener('resize',place);if(owner)delete owner.dataset.messageContext;if(el.contains(document.activeElement)){const target=trigger??previous.current;if(isMenuSurfaceActive(target))target!.focus({preventScroll:true})}}
 },[anchor,owner,trigger,hostAnchor,portalTarget])
 useEffect(()=>{
  const scopeRoot=typeof document!=='undefined'?resolveScopedRoot(hostAnchor??portalTarget):null
  const initialPresentation=scopeRoot?.dataset.presentation
  let wasHostVisible=scopeRoot?.dataset.hostVisible!=='false'
  const isAnchorVisiblyInDOM=()=>{
   if(!hostAnchor)return true
   if(!hostAnchor.isConnected)return false
   const hiddenAnc=hostAnchor.closest('[hidden], [inert], [data-view-frozen="true"]')
   if(hiddenAnc)return false
   const hvAnc=hostAnchor.closest('[data-host-visible="false"]')
   if(hvAnc&&hvAnc!==scopeRoot)return false
   for(let cur:HTMLElement|null=hostAnchor;cur;cur=cur.parentElement){
    if(cur.style.display==='none')return false
   }
   return true
  }
  const checkSurface=()=>{
   const hostHidden=scopeRoot?.dataset.hostVisible==='false'
   if(!hostHidden)wasHostVisible=true
   else if(wasHostVisible){close.current();return}
   if(initialPresentation!==undefined&&scopeRoot?.dataset.presentation!==initialPresentation){close.current();return}
   if(hostAnchor&&!isAnchorVisiblyInDOM())close.current()
  }
  if(typeof document!=='undefined'&&hostAnchor&&!isAnchorVisiblyInDOM()){close.current();return}
  const onOverlayOpen=()=>close.current()
  const observer=typeof MutationObserver!=='undefined'?new MutationObserver(checkSurface):null
  if(observer&&scopeRoot){
   observer.observe(scopeRoot,{attributes:true,attributeFilter:['data-presentation','data-host-visible']})
   for(let cur:HTMLElement|null=hostAnchor;cur&&cur!==scopeRoot&&cur!==document.documentElement;cur=cur.parentElement){
    observer.observe(cur,{attributes:true,attributeFilter:['hidden','inert','data-view-frozen']})
   }
  }
  // Nested pickers are portals too. Ownership follows aria-controls, not the body.
  const nested=()=>[...root.current?.querySelectorAll<HTMLElement>('[aria-expanded=true][aria-controls]')??[]].flatMap(control=>{const id=control.getAttribute('aria-controls')!,esc=typeof CSS!=='undefined'&&typeof CSS.escape==='function'?CSS.escape(id):id,popup=portalTarget?.querySelector<HTMLElement>('#'+esc)??scopeRoot?.querySelector<HTMLElement>('#'+esc)??document.getElementById(id);return popup?[{control,popup}]:[]})
  const owns=(target:Node)=>!!root.current?.contains(target)||!!trigger?.contains(target)||nested().some(({popup})=>popup.contains(target))
  const outside=(event:Event)=>{if(!owns(event.target as Node))close.current()}
  const scroll=(event:Event)=>{if(!root.current?.contains(event.target as Node)&&!nested().some(({popup})=>popup.contains(event.target as Node)))close.current()}
  const key=(event:KeyboardEvent)=>{
   if(nested().some(({control,popup})=>control.contains(event.target as Node)||popup.contains(event.target as Node)))return
   if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();close.current();const dialog=activeDialog(),target=trigger??previous.current;if(dialog&&!dialog.contains(target))dialogFocusables(dialog)[0]?.focus({preventScroll:true});else if(isMenuSurfaceActive(target))target!.focus({preventScroll:true})}
   else if(event.key==='Tab'&&!nativeKeys)close.current()
   else if(!nativeKeys&&!(event.target instanceof HTMLElement&&(event.target.matches('input,textarea,select')||event.target.isContentEditable))){
    const buttons=[...root.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[]],current=document.activeElement as HTMLButtonElement,strip=current?.closest('.message-reaction-picker')
    if(strip&&['ArrowLeft','ArrowRight'].includes(event.key)){event.preventDefault();const choices=[...strip.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];choices[(choices.indexOf(current)+(event.key==='ArrowRight'?1:-1)+choices.length)%choices.length]?.focus()}
    else if(['ArrowUp','ArrowDown','Home','End'].includes(event.key)){event.preventDefault();const options=buttons.filter(button=>!button.closest('.message-reaction-picker')),quick=buttons.find(button=>button.closest('.message-reaction-picker')),index=options.indexOf(current);if(event.key==='Home')buttons[0]?.focus();else if(event.key==='End')buttons.at(-1)?.focus();else if(strip)(event.key==='ArrowDown'?options[0]:options.at(-1))?.focus();else if(quick&&(event.key==='ArrowUp'&&index===0||event.key==='ArrowDown'&&index===options.length-1))quick.focus();else options[(index+(event.key==='ArrowDown'?1:-1)+options.length)%options.length]?.focus()}
   }
  }
  window.addEventListener('shell:overlay-open',onOverlayOpen);document.addEventListener('pointerdown',outside,true);document.addEventListener('focusin',outside);document.addEventListener('wheel',scroll,{capture:true,passive:true});document.addEventListener('touchmove',scroll,{capture:true,passive:true});window.addEventListener('keydown',key,true)
  return()=>{observer?.disconnect();window.removeEventListener('shell:overlay-open',onOverlayOpen);document.removeEventListener('pointerdown',outside,true);document.removeEventListener('focusin',outside);document.removeEventListener('wheel',scroll,true);document.removeEventListener('touchmove',scroll,true);window.removeEventListener('keydown',key,true)}
 },[trigger,owner,hostAnchor,nativeKeys,portalTarget])
 return createPortal(<div ref={root} className={`messenger-menu ${className}`} data-message-context-menu={owner?'true':undefined} role={role} aria-label={label} aria-busy={busy||undefined} style={{left:point.x,top:point.y,maxWidth:point.viewWidth-16,maxHeight:point.viewHeight-16,transformOrigin:`${Math.max(0,((anchor.originX??anchor.x)-point.offsetX)/point.scale-point.x)}px ${Math.max(0,((anchor.originY??anchor.y)-point.offsetY)/point.scale-point.y)}px`,...(point.isEmbedded?{position:'var(--aexus-overlay-pos, absolute)' as CSSProperties['position']}:{})}} onClick={event=>event.stopPropagation()} onContextMenu={event=>event.preventDefault()}>{children}</div>,portalTarget)
}
