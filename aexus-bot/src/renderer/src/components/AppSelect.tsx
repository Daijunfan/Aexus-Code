import {translate as uiText,useI18n} from '../i18n'
import {Icon} from './Icon'
import {retainEqual} from '../snapshot'
import {useCallback,useId,useLayoutEffect,useRef,useState,type CSSProperties,type HTMLAttributes,type KeyboardEvent,type ReactNode,type RefObject,type SelectHTMLAttributes} from 'react'
import {createPortal} from 'react-dom'
import {inheritSurfacePalette,useSurfaceMotion} from '../chat/surfaceMotion'
import {isPresentationMismatch} from '../chat/useMessageSurfaceVisible'
import {resolveScopedPortalContainer,resolveScopedRoot,usePortalContainer} from '../runtime/hostContext'

type Choice={value:string;label:string;disabled:boolean}
type MenuPosition={left:number;top:number;width:number;maxHeight:number;transformOrigin:string;up:boolean;position?:CSSProperties['position']}

function computeMenuPosition(trigger:HTMLButtonElement|null,menu:HTMLDivElement|null,choiceCount:number,portalTarget?:HTMLElement|null):MenuPosition{
  const rect=trigger?.getBoundingClientRect()
  if(!rect)return {left:0,top:0,width:180,maxHeight:280,transformOrigin:'top left',up:false}
  const scopeRoot=resolveScopedRoot(trigger)
  const isEmbedded=scopeRoot.dataset.hostMode==='embedded'
  const scale=isEmbedded
    ?(parseFloat(scopeRoot.style.zoom)||parseFloat(getComputedStyle(scopeRoot).zoom)||1)
    :((parseFloat(getComputedStyle(document.documentElement).zoom)||1)*(scopeRoot!==document.documentElement?(parseFloat(getComputedStyle(scopeRoot).zoom)||1):1))
  const portalEl=isEmbedded?(portalTarget??resolveScopedPortalContainer(trigger)):null
  const containerBox=isEmbedded?(portalEl&&portalEl!==document.body?portalEl:scopeRoot).getBoundingClientRect():null
  const offsetX=containerBox?containerBox.left:0,offsetY=containerBox?containerBox.top:0
  const box={left:(rect.left-offsetX)/scale,top:(rect.top-offsetY)/scale,bottom:(rect.bottom-offsetY)/scale,width:rect.width/scale}
  const viewWidth=((containerBox&&containerBox.width>0?containerBox.width:innerWidth)/scale),viewHeight=((containerBox&&containerBox.height>0?containerBox.height:innerHeight)/scale)
  const width=Math.min(Math.max(box.width,180),viewWidth-16)
  const height=Math.min(280,menu?.scrollHeight??choiceCount*34+12)
  const below=Math.max(0,viewHeight-box.bottom-13)
  const above=Math.max(0,box.top-13)
  const up=below<height&&above>below
  const maxHeight=Math.min(280,up?above:below)
  return {
    left:Math.max(8,Math.min(box.left,viewWidth-width-8)),
    top:up?box.top-Math.min(height,maxHeight)-5:box.bottom+5,
    width,
    maxHeight,
    transformOrigin:up?'bottom left':'top left',
    up,
    ...(isEmbedded?{position:'var(--aexus-overlay-pos, absolute)' as CSSProperties['position']}:{}),
  }
}

/** A styled picker backed by a real select for forms, React handlers and CLI-owned settings. */
export function AppSelect({children,className='',onChange,renderChoice,menuClassName='',...props}:SelectHTMLAttributes<HTMLSelectElement>&{renderChoice?:(value:string,label:string)=>ReactNode;menuClassName?:string}){
  useI18n()
  const portalTarget=usePortalContainer()

  const native=useRef<HTMLSelectElement>(null),trigger=useRef<HTMLButtonElement>(null),menu=useRef<HTMLDivElement>(null)
  const typeahead=useRef<{buffer:string;timer?:ReturnType<typeof setTimeout>}>({buffer:''})
  const menuId=useId()
  const [choices,setChoices]=useState<Choice[]>([]),[open,setOpen]=useState(false),[active,setActive]=useState(0)
  const [position,setPosition]=useState<MenuPosition>({left:0,top:0,width:180,maxHeight:280,transformOrigin:'top left',up:false})
  useLayoutEffect(()=>{setChoices(previous=>retainEqual(previous,Array.from(native.current?.options??[]).map(option=>({value:option.value,label:option.textContent?.trim()||option.value,disabled:option.disabled}))))},[children,props.value])
  const value=String(props.value??native.current?.value??''),selected=choices.find(choice=>choice.value===value)
  const place=useCallback(()=>{setPosition(computeMenuPosition(trigger.current,menu.current,choices.length,portalTarget))},[choices.length,portalTarget])
  useLayoutEffect(()=>{
    if(!open)return
    if(menu.current&&trigger.current)inheritSurfacePalette(menu.current,trigger.current)
    place()
    let raf=0
    const schedulePlace=()=>{
      if(raf)return
      raf=requestAnimationFrame(()=>{raf=0;place()})
    }
    const onScroll=(event:Event)=>{
      if(event.target instanceof Node&&menu.current?.contains(event.target))return
      schedulePlace()
    }
    const scopeRoot=resolveScopedRoot(trigger.current)
    let wasHostVisible=scopeRoot.dataset.hostVisible!=='false'
    const isTriggerDomVisible=()=>{
      const el=trigger.current
      if(!el||!el.isConnected)return false
      if(el.closest('[hidden], [inert], [data-view-frozen="true"]'))return false
      const hvAnc=el.closest('[data-host-visible="false"]')
      if(hvAnc&&hvAnc!==scopeRoot)return false
      for(let cur:HTMLElement|null=el;cur;cur=cur.parentElement){
        if(cur.style.display==='none')return false
      }
      if(isPresentationMismatch(el))return false
      return true
    }
    const isTriggerActive=()=>{
      const hostHidden=scopeRoot.dataset.hostVisible==='false'
      if(!hostHidden)wasHostVisible=true
      else if(wasHostVisible)return false
      return isTriggerDomVisible()
    }
    if(!isTriggerDomVisible()){setOpen(false);return}
    const checkSurface=()=>{if(!isTriggerActive())setOpen(false)}
    const observer=typeof MutationObserver!=='undefined'?new MutationObserver(checkSurface):null
    if(observer){
      observer.observe(scopeRoot,{attributes:true,attributeFilter:['data-presentation','data-host-visible']})
      for(let cur:HTMLElement|null=trigger.current;cur&&cur!==scopeRoot&&cur!==document.documentElement;cur=cur.parentElement){
        observer.observe(cur,{attributes:true,attributeFilter:['hidden','inert','data-view-frozen','style']})
      }
    }
    const outside=(event:PointerEvent)=>{const target=event.target as Node;if(!trigger.current?.contains(target)&&!menu.current?.contains(target))setOpen(false)}
    const onOverlay=()=>setOpen(false)
    const onKeyCapture=(event:globalThis.KeyboardEvent)=>{
      if(event.key==='Escape'&&!event.isComposing&&event.keyCode!==229){
        if(!isTriggerActive()){setOpen(false);return}
        event.preventDefault();event.stopPropagation();setOpen(false);trigger.current?.focus({preventScroll:true})
      }
    }
    document.addEventListener('pointerdown',outside)
    window.addEventListener('resize',schedulePlace)
    window.addEventListener('scroll',onScroll,true)
    window.addEventListener('shell:overlay-open',onOverlay)
    window.addEventListener('keydown',onKeyCapture,true)
    return()=>{
      observer?.disconnect()
      if(raf)cancelAnimationFrame(raf)
      document.removeEventListener('pointerdown',outside)
      window.removeEventListener('resize',schedulePlace)
      window.removeEventListener('scroll',onScroll,true)
      window.removeEventListener('shell:overlay-open',onOverlay)
      window.removeEventListener('keydown',onKeyCapture,true)
      clearTimeout(typeahead.current.timer);typeahead.current.buffer=''
    }
  },[open,place])
  useLayoutEffect(()=>{if(open)menu.current?.querySelectorAll<HTMLElement>('[role=option]')[active]?.scrollIntoView({block:'nearest'})},[open,active])
  const show=()=>{if(props.disabled)return;setPosition(computeMenuPosition(trigger.current,null,choices.length,portalTarget));setActive(Math.max(0,choices.findIndex(choice=>choice.value===value)));setOpen(true)}
  const choose=(choice:Choice)=>{if(choice.disabled)return;const select=native.current!;select.value=choice.value;select.dispatchEvent(new Event('change',{bubbles:true}));setOpen(false);trigger.current?.focus({preventScroll:true})}
  const key=(event:KeyboardEvent)=>{
    if(event.key==='Escape'&&open){event.preventDefault();event.stopPropagation();setOpen(false);trigger.current?.focus({preventScroll:true});return}
    if(event.key==='Tab'&&open){setOpen(false);trigger.current?.focus({preventScroll:true});return}
    if(!choices.length||choices.every(choice=>choice.disabled))return
    if(open&&(event.key==='Home'||event.key==='End')){event.preventDefault();setActive(event.key==='Home'?choices.findIndex(choice=>!choice.disabled):choices.reduce((last,choice,index)=>choice.disabled?last:index,-1));return}
    if(open&&(event.key==='ArrowDown'||event.key==='ArrowUp')){event.preventDefault();let next=active;do{next=(next+(event.key==='ArrowDown'?1:-1)+choices.length)%choices.length}while(choices[next]?.disabled&&next!==active);setActive(next);return}
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();show();return}
    if(event.key==='Enter'||event.key===' '){event.preventDefault();if(open&&choices[active])choose(choices[active]);else show();return}
    if(open&&event.key.length===1&&!event.metaKey&&!event.ctrlKey&&!event.altKey){
      clearTimeout(typeahead.current.timer)
      const nextBuffer=(typeahead.current.buffer+event.key).toLowerCase()
      typeahead.current.buffer=nextBuffer
      typeahead.current.timer=setTimeout(()=>{typeahead.current.buffer=''},600)
      const hit=choices.findIndex(choice=>!choice.disabled&&choice.label.toLowerCase().startsWith(nextBuffer))
      if(hit>=0){event.preventDefault();setActive(hit)}
    }
  }
  const {up,...menuStyle}=position
  const activeOptionId=open&&choices[active]?`${menuId}-opt-${active}`:undefined
  return <span className={`app-select ${className}`}>
    <select {...props} inert ref={native} className="app-select-native" tabIndex={-1} aria-hidden="true" onChange={onChange}>{children}</select>
    <button ref={trigger} type="button" className="app-select-trigger" disabled={props.disabled} title={props.title} aria-label={props['aria-label']} aria-haspopup="listbox" aria-controls={open?menuId:undefined} aria-activedescendant={activeOptionId} aria-expanded={open} onClick={()=>open?setOpen(false):show()} onKeyDown={key}><span>{selected?(renderChoice?renderChoice(selected.value,selected.label):selected.label):uiText("Please choose")}</span><Icon name="chevron-down"/></button>
    {open&&<SelectMenu root={menu} portalTarget={portalTarget} id={menuId} className={`app-select-menu ${menuClassName}`} data-placement={up?'top':'bottom'} role="listbox" aria-label={props['aria-label']} aria-activedescendant={activeOptionId} style={menuStyle} onKeyDown={key}>{choices.map((choice,index)=><button id={`${menuId}-opt-${index}`} type="button" tabIndex={-1} role="option" aria-label={choice.label} aria-selected={choice.value===value} key={`${choice.value}-${index}`} className={index===active?'active':''} disabled={choice.disabled} onPointerEnter={()=>setActive(index)} onClick={()=>choose(choice)}><span className="app-select-option-label">{renderChoice?renderChoice(choice.value,choice.label):choice.label}</span>{choice.value===value&&<Icon name="check" className="app-select-check"/>}</button>)}</SelectMenu>}
  </span>
}
function SelectMenu({root,portalTarget,...props}:HTMLAttributes<HTMLDivElement>&{root:RefObject<HTMLDivElement|null>;portalTarget:HTMLElement}){const surface=useSurfaceMotion<HTMLDivElement>('file-menu');return createPortal(<div {...props} ref={node=>{root.current=node;surface.current=node}}/>,portalTarget)}
