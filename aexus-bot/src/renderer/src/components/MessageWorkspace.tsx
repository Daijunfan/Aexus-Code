import {useId,useLayoutEffect,useRef,useState,type CSSProperties,type HTMLAttributes,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {translate as t,useI18n} from '../i18n'
import {isEmbeddedKeyInScope,useDialogFocus} from '../office/useDialogFocus'
import {useSurfaceMotion} from '../chat/surfaceMotion'
import {hasVisibleFloatingMenu,isSurfaceNodeActive} from '../chat/useMessageSurfaceVisible'
import {resolveScopedRoot,useHostRootElement,usePortalContainer} from '../runtime/hostContext'
import {Icon} from './Icon'
import '../styles/message-workspace.css'

export type MessageWorkspaceSize='sm'|'md'|'lg'|'xl'
export type MessageWorkspaceNavLayout='sidebar'|'tabs'

type Props=Omit<HTMLAttributes<HTMLElement>,'title'|'children'>&{title:string;label?:string;subtitle?:string;icon?:string|ReactNode;className?:string;style?:CSSProperties;closeLabel?:string;onClose:()=>void;onEscape?:()=>void;closeDisabled?:boolean;busy?:boolean;dirty?:boolean;compact?:boolean;size?:MessageWorkspaceSize;navLayout?:MessageWorkspaceNavLayout;navigation?:ReactNode;actions?:ReactNode;footer?:ReactNode;scroll?:boolean;initialFocus?:string;children:ReactNode}

function isWorkspaceHostActive(hostParent:HTMLElement|null|undefined,scopeRoot?:HTMLElement|null):boolean{
 if(typeof document==='undefined')return false
 const root=scopeRoot??resolveScopedRoot(hostParent)
 if(root.dataset.hostVisible==='false')return false
 if(hostParent)return isSurfaceNodeActive(hostParent)
 const presentation=root.dataset.presentation
 return !presentation||presentation==='messages'
}

/** One predictable surface for Message tools. Feature state and Core policy stay with the caller. */
export function MessageWorkspace({title,label=title,subtitle,icon='comment-discussion',className='',style,closeLabel,onClose,onEscape=onClose,closeDisabled=false,busy=false,dirty=false,compact=false,size,navLayout='sidebar',navigation,actions,footer,scroll=true,initialFocus,children,...attributes}:Props){
 useI18n()
 const portalTarget=usePortalContainer(),hostRoot=useHostRootElement()
 const resolvedSize:MessageWorkspaceSize=size??(compact?'md':'xl')
 const isCompactChrome=resolvedSize!=='xl'
 const id='message-workspace-'+useId().replace(/:/g,''),surface=useSurfaceMotion<HTMLElement>('dialog')
 const hostProbeRef=useRef<HTMLSpanElement>(null)
 const openerRef=useRef<HTMLElement|null>(typeof document!=='undefined'?document.activeElement as HTMLElement|null:null)
 const onCloseRef=useRef(onClose);onCloseRef.current=onClose
 const closedBySurfaceRef=useRef(false)
 const initialPresentationRef=useRef<string|undefined>(undefined)
 const capturedInitialRef=useRef(false)
 const wasHostVisibleRef=useRef(true)
 const [surfaceActive,setSurfaceActive]=useState(true)
 useLayoutEffect(()=>{
  const scopeRoot=hostRoot??resolveScopedRoot(hostProbeRef.current)
  if(!capturedInitialRef.current){
   capturedInitialRef.current=true
   initialPresentationRef.current=scopeRoot.dataset.presentation
   wasHostVisibleRef.current=scopeRoot.dataset.hostVisible!=='false'
  }
  const check=()=>{
   const hostParent=hostProbeRef.current?.parentElement
   const hostHidden=scopeRoot.dataset.hostVisible==='false'
   if(!hostHidden)wasHostVisibleRef.current=true
   const presentation=scopeRoot.dataset.presentation
   const presentationMismatch=Boolean(hostParent&&!hostParent.closest('.message-view')&&initialPresentationRef.current&&presentation&&presentation!==initialPresentationRef.current)
   const parentActive=hostParent?isSurfaceNodeActive(hostParent):(!presentation||presentation==='messages')
   const activeNow=!hostHidden&&parentActive&&!presentationMismatch
   setSurfaceActive(activeNow)
   if(hostHidden&&!wasHostVisibleRef.current&&!presentationMismatch){
    return
   }
   if(!activeNow&&!closedBySurfaceRef.current){
    closedBySurfaceRef.current=true
    onCloseRef.current()
   }else if(activeNow){
    closedBySurfaceRef.current=false
   }
  }
  check()
  const observer=typeof MutationObserver!=='undefined'?new MutationObserver(check):null
  if(observer&&typeof document!=='undefined'){
   observer.observe(scopeRoot,{attributes:true,attributeFilter:['data-presentation','data-host-visible']})
   for(let cur:HTMLElement|null=hostProbeRef.current?.parentElement??null;cur&&cur!==scopeRoot&&cur!==document.documentElement;cur=cur.parentElement){
    observer.observe(cur,{attributes:true,attributeFilter:['hidden','inert','data-view-frozen','style']})
   }
  }
  return()=>{
   observer?.disconnect()
  }
 },[hostRoot])
 useDialogFocus(
  '#'+id,
  surfaceActive,
  ()=>{
   const op=openerRef.current
   return op&&isSurfaceNodeActive(op)?op:document.createElement('span')
  },
  initialFocus,
 )
 const close=()=>{if(!busy&&!closeDisabled)onClose()}
 useLayoutEffect(()=>{
  if(!surfaceActive)return
  const key=(event:KeyboardEvent)=>{
   if(event.key!=='Escape'||event.defaultPrevented||event.isComposing||event.keyCode===229)return
   const scopeRoot=hostRoot??resolveScopedRoot(hostProbeRef.current)
   if(!isEmbeddedKeyInScope(event,scopeRoot,portalTarget,true))return
   if(!isWorkspaceHostActive(hostProbeRef.current?.parentElement,scopeRoot))return
   if(surface.current?.querySelector('.picker .ctl.open, .picker > .menu')||hasVisibleFloatingMenu(surface.current))return
   const queryInScope=<T extends Element>(sel:string):T[]=>{const out=[...scopeRoot.querySelectorAll<T>(sel)];if(portalTarget&&!scopeRoot.contains(portalTarget))for(const item of portalTarget.querySelectorAll<T>(sel))if(!out.includes(item))out.push(item);return out}
   if(queryInScope('.cmdk-backdrop, .spotlight-backdrop:not([hidden]), .spotlight-dialog[aria-modal="true"], .shortcuts-dialog[aria-modal="true"]').length>0)return
   const top=queryInScope<HTMLElement>('[aria-modal="true"]').filter(el=>isSurfaceNodeActive(el)&&!el.closest('[aria-hidden="true"]')&&getComputedStyle(el).visibility!=='hidden'&&el.getBoundingClientRect().height>0).at(-1)
   if(top?.id!==id)return
   event.preventDefault();event.stopPropagation();if(!busy&&!closeDisabled)onEscape()
  }
  // Handle focused dialog keys before host shortcuts can consume them at window.
  const dialog=surface.current
  dialog?.addEventListener('keydown',key)
  window.addEventListener('keydown',key)
  return()=>{dialog?.removeEventListener('keydown',key);window.removeEventListener('keydown',key)}
 },[surfaceActive,id,busy,closeDisabled,onEscape,hostRoot,portalTarget])
 return <><span ref={hostProbeRef} hidden data-workspace-host-probe="true" aria-hidden="true"/>{surfaceActive?createPortal(<div className="message-workspace-overlay">
  <div className="message-workspace-backdrop" onClick={close}/>
  <section {...attributes} ref={surface} id={id} data-size={resolvedSize} data-nav-layout={navLayout} className={'message-workspace '+className+' is-size-'+resolvedSize+(isCompactChrome?' is-compact':'')+(navLayout==='tabs'?' has-tabs-nav':'')} style={style} role="dialog" aria-modal="true" aria-label={label} aria-busy={busy}>
   <header className="message-workspace-header">
    <button type="button" className="message-workspace-back" disabled={busy||closeDisabled} aria-label={closeLabel??t('Back to conversation')} title={closeLabel??t('Back to conversation')} onClick={close}><Icon name="arrow-left"/></button>
    <span className={'message-workspace-mark'+(typeof icon==='string'?'':' has-avatar')}>{typeof icon==='string'?<Icon name={icon}/>:icon}</span>
    <div className="message-workspace-title"><h2>{title}</h2>{subtitle&&<p>{subtitle}</p>}</div>
    <div className="message-workspace-actions">{busy?<span className="message-workspace-progress" role="status"><span className="spinner"/>{t('Working…')}</span>:dirty?<span className="message-workspace-progress" role="status">{t('Unsaved changes')}</span>:null}{actions}</div>
   </header>
   <div className={'message-workspace-layout'+(navigation?' has-navigation':'')+(navigation&&navLayout==='tabs'?' is-tabs':'')}>
    {navigation}
    <main className={'message-workspace-content'+(!scroll?' has-own-scroll':'')}>{children}</main>
   </div>
   {footer&&<footer className="message-workspace-footer">{footer}</footer>}
  </section>
 </div>,portalTarget):null}</>
}

export type MessageWorkspaceSection={id:string;label:string;icon:string|ReactNode;count?:number}
export function MessageWorkspaceNav({items,value,onChange,label,className='',disabled=false}:{items:MessageWorkspaceSection[];value:string;onChange:(id:string)=>void;label:string;className?:string;disabled?:boolean}){
 return <nav className={'message-workspace-navigation '+className} aria-label={label}>{items.map(item=><button key={item.id} type="button" aria-label={item.label} title={item.count===undefined?item.label:item.label+' · '+item.count} aria-current={value===item.id?'page':undefined} aria-pressed={value===item.id} disabled={disabled} onClick={()=>onChange(item.id)}>{typeof item.icon==='string'?<Icon name={item.icon}/>:item.icon}<span>{item.label}</span>{item.count!==undefined&&<small aria-hidden="true">{item.count}</small>}</button>)}</nav>
}
