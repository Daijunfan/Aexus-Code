// A small labelled picker used by the session toolbar.

import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react'
import {hasVisibleFloatingMenu,hasVisibleModalDialog,isSurfaceNodeActive} from '../chat/useMessageSurfaceVisible'
import {isEmbeddedKeyInScope} from '../office/useDialogFocus'
import {resolveScopedPortalContainer,resolveScopedRoot} from '../runtime/hostContext'

const OVERLAY_BLOCKER_SELECTOR='.cmdk-backdrop, .spotlight-backdrop:not([hidden]), .spotlight-dialog[aria-modal="true"], .shortcuts-dialog[aria-modal="true"]'

export function Dropdown({

  control,
  open,
  onToggle,
  onClose,
  label,
  icon,
  width,
  children
}: {
  control?:string
  open: boolean
  onToggle: () => void
  onClose: () => void
  label: ReactNode
  icon?: ReactNode
  width: number
  children: ReactNode
}) {
  const picker=useRef<HTMLDivElement>(null),[placement,setPlacement]=useState({minWidth:width,maxWidth:width,marginLeft:0})
  useLayoutEffect(()=>{
    const el=picker.current;if(!open||!el)return
    const surface=el.closest('.conversation-dialog, .message-workspace')
    const scopedRoot=resolveScopedRoot(el)
    const scopedPortal=resolveScopedPortalContainer(el)
    const fallbackContainer=scopedRoot&&scopedRoot!==document.documentElement?scopedRoot:scopedPortal&&scopedPortal.tagName!=='BODY'?scopedPortal:null
    const boundsContainer=surface??fallbackContainer
    const place=()=>{
      const box=el.getBoundingClientRect(),scale=el.offsetWidth?box.width/el.offsetWidth:1
      const rawBounds=boundsContainer?.getBoundingClientRect()
      const portalBounds=(!rawBounds||rawBounds.width<=0)&&scopedPortal&&scopedPortal.tagName!=='BODY'?scopedPortal.getBoundingClientRect():null
      const bounds=rawBounds&&rawBounds.width>0?rawBounds:portalBounds&&portalBounds.width>0?portalBounds:undefined
      const left=Math.max(8,(bounds?.left??0)+8),right=Math.min(innerWidth-8,(bounds?.right??innerWidth)-8),size=Math.min(Math.max(width*scale,box.width),Math.max(box.width,right-left))
      setPlacement({minWidth:size/scale,maxWidth:size/scale,marginLeft:(Math.max(left,Math.min(box.left,right-size))-box.left)/scale})
    }
    place();const observer=new ResizeObserver(place);observer.observe(boundsContainer??el);window.addEventListener('resize',place)
    return()=>{observer.disconnect();window.removeEventListener('resize',place)}
  },[open,width,label])
  useEffect(()=>{
    if(!open)return
    const onKeyDown=(event:KeyboardEvent)=>{
      if(event.key!=='Escape'||event.defaultPrevented||event.isComposing||event.keyCode===229)return
      const el=picker.current
      if(!el||!isSurfaceNodeActive(el))return
      const scopedRoot=resolveScopedRoot(el)
      const scopedPortal=resolveScopedPortalContainer(el)
      if(!isEmbeddedKeyInScope(event,scopedRoot,scopedPortal,true))return
      const hostModal=el.closest<HTMLElement>('[aria-modal="true"]')
      if(hasVisibleModalDialog(hostModal,el)||hasVisibleFloatingMenu(el))return
      if(scopedRoot.querySelector(OVERLAY_BLOCKER_SELECTOR)||(scopedPortal&&!scopedRoot.contains(scopedPortal)&&scopedPortal.querySelector(OVERLAY_BLOCKER_SELECTOR)))return
      event.preventDefault();event.stopPropagation();event.stopImmediatePropagation()
      onClose()
      const trigger=el.querySelector<HTMLButtonElement>('.ctl')
      if(isSurfaceNodeActive(trigger))trigger?.focus({preventScroll:true})
    }
    window.addEventListener('keydown',onKeyDown,true)
    return()=>window.removeEventListener('keydown',onKeyDown,true)
  },[open,onClose])
  return (
    <div className="picker" data-control={control} ref={picker} onKeyDown={event=>{if(open&&event.key==='Escape'&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();event.nativeEvent.stopImmediatePropagation();onClose();picker.current?.querySelector<HTMLButtonElement>('.ctl')?.focus({preventScroll:true})}}}>
      <button className={`ctl ${open ? 'open' : ''}`} aria-expanded={open} aria-haspopup="true" onClick={onToggle}>
        {icon && <span className="ctl-icon">{icon}</span>}
        <span className="ctl-label">{label}</span>
        <span className="caret">▾</span>
      </button>
      {open && (
        <>
          <div className="scrim" onClick={onClose} />
          <div className="menu" style={placement}>
            {children}
          </div>
        </>
      )}
    </div>
  )
}
