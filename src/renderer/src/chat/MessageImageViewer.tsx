import {useGalleryHistory,type GalleryTarget} from './useGalleryHistory'
import type {GalleryImage,GalleryQuery} from '../../../shared/messenger'
export type {GalleryImage} from '../../../shared/messenger'
import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {translate as uiText,useI18n} from '../i18n'
import {Icon} from '../components/Icon'
import {api} from '../api'
import {revealFile} from '../file-actions'
import {isEmbeddedKeyInScope,useDialogFocus} from '../office/useDialogFocus'
import {resolveScopedPortalContainer,resolveScopedRoot,useHostRuntime,usePortalContainer} from '../runtime/hostContext'
import {isSurfaceNodeActive} from './useMessageSurfaceVisible'
import {motionAllowed,playMessageMotion} from './surfaceMotion'
import {emitAmbientFeedback} from './ambientFeedback'
import {imageDragAttrs} from './nativeImageDrag'

export const galleryKey=(item:GalleryImage)=>JSON.stringify([item.employee??null,item.group??null,item.messageId??null,item.path,...(item.channel?[item.channel]:[]),...(item.worker?[item.worker]:[])])
export async function readGalleryImage(item:GalleryImage){const value=await api.call<{mimeType:string;data:string}>(item.worker?'worker.file':item.channel?'conversation.file':item.group?'chat.file':'workspace.image',item.worker?{id:item.worker,operation:'image',path:item.path}:item.channel?{conversation:'channel:'+item.channel,operation:'image',path:item.path}:item.group?{id:item.group,path:item.path,operation:'image'}:{employee:item.employee,path:item.path});return `data:${value.mimeType};base64,${value.data}`}
type Point={x:number;y:number}
type Gesture={kind:'pan'|'swipe';start:Point;offset:Point;time:number}|{kind:'pinch';distance:number;center:Point;zoom:number;offset:Point}

/** One ordered gallery, bounded nearby reads, and a return transition to the selected photo. */
export function MessageImageViewer({items:initialItems,initialIndex,initialSrc,history,origin,onClose,onReveal,onSaveToChannel,onOpenLibrary,prepareClose,readImage=readGalleryImage}:{items:GalleryImage[];initialIndex:number;initialSrc:string;history?:GalleryQuery;prepareClose?:(item:GalleryImage)=>Promise<void>;onReveal?:(image:GalleryImage)=>void;onSaveToChannel?:(image:GalleryImage)=>Promise<void>;onOpenLibrary?:()=>void;origin:(item:GalleryImage)=>HTMLButtonElement|null;onClose:()=>void;readImage?:(item:GalleryImage)=>Promise<string>}){
 useI18n()
 const host=useHostRuntime()
 const portalTarget=usePortalContainer()
 const overlay=useRef<HTMLDivElement>(null),viewport=useRef<HTMLDivElement>(null),photo=useRef<HTMLImageElement>(null),closing=useRef(false),entered=useRef(false),direction=useRef(0),animations=useRef(new Set<Animation>())
 const gallery=useGalleryHistory(initialItems,initialIndex,history),{images:items,index}=gallery.page
 const [zoom,setZoom]=useState(1),[offset,setOffset]=useState<Point>({x:0,y:0}),[swipe,setSwipe]=useState<Point>({x:0,y:0}),[dragging,setDragging]=useState(false),[dimensions,setDimensions]=useState(''),[attempt,setAttempt]=useState(0),[savingChannel,setSavingChannel]=useState<Record<string,boolean>>({}),[savedChannel,setSavedChannel]=useState<Record<string,boolean>>({}),[saveErrors,setSaveErrors]=useState<Record<string,string>>({}),[copiedImage,setCopiedImage]=useState(false)
 const cache=useRef(new Map<string,Promise<string>>(initialSrc?[[galleryKey(initialItems[initialIndex]),Promise.resolve(initialSrc)]]:[])),[images,setImages]=useState<Record<string,string>>(initialSrc?{[galleryKey(initialItems[initialIndex])]:initialSrc}:{}),[errors,setErrors]=useState<Record<string,boolean>>({})
 const wheelLast=useRef(0),pointers=useRef(new Map<number,Point>()),gesture=useRef<Gesture|null>(null)
 const backdropPress=useRef<{id:number;start:Point;blank:boolean}|null>(null)
 const item=items[index],key=galleryKey(item),src=images[key],name=item.name??item.path.split(/[\\/]/).at(-1)??'Photo',first=Math.max(0,Math.min(index-3,items.length-7)),nearby=items.slice(first,first+7).map((item,offset)=>({item,index:first+offset}))
 const localImageLocation=api.mode!=='web'&&!onSaveToChannel&&!item.path.startsWith('@bot/')?(item.worker?{worker:item.worker,path:item.path}:item.group?{group:item.group,path:item.path}:item.employee?{employee:item.employee,path:item.path}:item.channel?{channel:item.channel,path:item.path}:undefined):undefined
 const dragLocationFor=(entry:GalleryImage)=>!entry.path.startsWith('@bot/')?(entry.worker?{worker:entry.worker,path:entry.path}:entry.group?{group:entry.group,path:entry.path}:entry.employee?{employee:entry.employee,path:entry.path}:entry.channel?(entry.messageId?.startsWith('np_')&&entry.path.startsWith('nm_')?{channel:entry.channel,path:`${entry.messageId}/${entry.path.split('/')[0]}`}:{channel:entry.channel,path:entry.path}):undefined):undefined
 const revealCurrentImage=async()=>{
  if(!localImageLocation)return
  try{
   await revealFile(localImageLocation)
  }catch(cause){
   setSaveErrors(prev=>({...prev,[key]:(cause as Error).message||String(cause)}))
  }
 }
 useDialogFocus('.message-image-overlay:not([data-message-image-exit]) .message-image-dialog',true,()=>{const el=origin(items[index]);return el&&isSurfaceNodeActive(el)?el:document.createElement('span')},undefined,overlay)
 const play=(el:Element,frames:Keyframe[],duration:number,done?:()=>void)=>{let animation:Animation|undefined;animation=playMessageMotion(el,frames,duration,()=>{if(animation)animations.current.delete(animation);done?.()});if(animation)animations.current.add(animation)}
 const settle=()=>{for(const animation of animations.current)if(animation.playState==='running')animation.finish()}
 useEffect(()=>{
  let active=true;const keys=new Set(nearby.map(({item})=>galleryKey(item)))
  for(const entry of cache.current.keys())if(!keys.has(entry))cache.current.delete(entry)
  setImages(previous=>Object.fromEntries(Object.entries(previous).filter(([entry])=>keys.has(entry))))
  for(const {item} of nearby){const id=galleryKey(item);let work=cache.current.get(id);if(!work){work=readImage(item);cache.current.set(id,work)}void work.then(value=>{if(active&&!closing.current){setImages(previous=>({...previous,[id]:value}));setErrors(previous=>({...previous,[id]:false}))}}).catch(()=>{if(active&&!closing.current)setErrors(previous=>({...previous,[id]:true}))})}
  return()=>{active=false}
 },[items,index,attempt])
 const pageScale=()=>{const area=viewport.current;return area?area.getBoundingClientRect().width/area.offsetWidth:1}
 const thumbnailTransform=()=>{
  const el=photo.current,area=viewport.current,source=origin(item)?.getBoundingClientRect()
  if(!el?.offsetWidth||!el.offsetHeight||!area?.offsetWidth||!source)return null
  const scopeRoot=resolveScopedRoot(area)
  const portalPositioned=portalTarget.tagName!=='BODY'&&getComputedStyle(portalTarget).position!=='static'
  const boundsRect=scopeRoot.dataset.hostMode==='embedded'?(portalPositioned?portalTarget.getBoundingClientRect():(overlay.current?.getBoundingClientRect()??scopeRoot.getBoundingClientRect())):{left:0,top:0,right:innerWidth,bottom:innerHeight}
  if(source.bottom<=boundsRect.top||source.top>=boundsRect.bottom||source.right<=boundsRect.left||source.left>=boundsRect.right)return null
  const box=area.getBoundingClientRect(),factor=pageScale(),x=(source.left+source.width/2-box.left-box.width/2)/factor,y=(source.top+source.height/2-box.top-box.height/2)/factor
  return `translate(${x}px,${y}px) scale(${source.width/el.offsetWidth/factor},${source.height/el.offsetHeight/factor})`
 }
 const close=async(after?:()=>void)=>{
  if(closing.current)return;closing.current=true;gallery.cancel();settle();if(!after)await prepareClose?.(item).catch(()=>{})
  const node=overlay.current;if(!node)return
  try{
   const originEl=origin(item);if(originEl&&isSurfaceNodeActive(originEl))originEl.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'})
   if(!motionAllowed())return
   // Closing releases the real dialog immediately. Only an inert snapshot animates.
   const nodeRect=node.getBoundingClientRect()
   const transform=thumbnailTransform(),copy=node.cloneNode(true) as HTMLDivElement,copyPhoto=copy.querySelector<HTMLImageElement>('.message-image-viewport>img:not([data-gallery-exit])')
   const exitHost=resolveScopedPortalContainer(node)??portalTarget
   const scopeRoot=resolveScopedRoot(node)
   const isEmbedded=scopeRoot.dataset.hostMode==='embedded'
   const exitHostPositioned=isEmbedded&&exitHost.tagName!=='BODY'&&getComputedStyle(exitHost).position!=='static'
   copy.inert=true;copy.setAttribute('aria-hidden','true');copy.dataset.messageImageExit='true';copy.style.pointerEvents='none'
   if(exitHostPositioned){
    const exitRect=exitHost.getBoundingClientRect()
    const scale=scopeRoot.contains(exitHost)?(parseFloat(scopeRoot.style.zoom)||parseFloat(getComputedStyle(scopeRoot).zoom)||1):(parseFloat(getComputedStyle(exitHost).zoom)||1)
    Object.assign(copy.style,{position:'absolute',inset:'auto',left:(nodeRect.left-exitRect.left)/scale+'px',top:(nodeRect.top-exitRect.top)/scale+'px',width:nodeRect.width/scale+'px',height:nodeRect.height/scale+'px'})
   }else{
    const scale=parseFloat(getComputedStyle(exitHost).zoom)||1
    Object.assign(copy.style,{position:'fixed',inset:'auto',left:nodeRect.left/scale+'px',top:nodeRect.top/scale+'px',width:nodeRect.width/scale+'px',height:nodeRect.height/scale+'px'})
   }
   exitHost.append(copy)
   if(copyPhoto)playMessageMotion(copyPhoto,[{transform:photo.current?getComputedStyle(photo.current).transform:'none',opacity:1},{transform:transform??`translate(${offset.x}px,${offset.y}px) scale(${zoom*.96})`,opacity:transform?1:0}],250)
   playMessageMotion(copy,[{opacity:1},{opacity:0}],250,()=>copy.remove())
  }finally{onClose();after?.()}
 }
 const enter=()=>{
  const el=photo.current;if(!el||entered.current||closing.current)return;entered.current=true;setDimensions(`${el.naturalWidth} × ${el.naturalHeight}`)
  const transform=direction.current?`translateX(${direction.current*65}px) scale(.985)`:thumbnailTransform()??'scale(.96)'
  play(el,[{transform,opacity:.25},{transform:'none',opacity:1}],direction.current?220:250)
 }
 const clampOffset=(next:Point,scale=zoom)=>{const el=photo.current,area=viewport.current;if(!el||!area)return {x:0,y:0};const maxX=Math.max(0,(el.offsetWidth*scale-area.clientWidth)/2),maxY=Math.max(0,(el.offsetHeight*scale-area.clientHeight)/2);return {x:Math.max(-maxX,Math.min(maxX,next.x)),y:Math.max(-maxY,Math.min(maxY,next.y))}}
 const changeZoom=(next:number,focalClient?:Point)=>{if(closing.current||!src||errors[key])return;settle();const value=Math.max(1,Math.min(4,next));let nextOffset=offset;if(value===1){nextOffset={x:0,y:0}}else if(focalClient&&viewport.current&&value!==zoom){const box=viewport.current.getBoundingClientRect(),factor=pageScale(),cx=(focalClient.x-(box.left+box.width/2))/factor,cy=(focalClient.y-(box.top+box.height/2))/factor,ratio=value/zoom;nextOffset={x:cx-(cx-offset.x)*ratio,y:cy-(cy-offset.y)*ratio}}setZoom(value);setOffset(clampOffset(nextOffset,value));setSwipe({x:0,y:0})}
 const navigate=(next:GalleryTarget)=>{
  if(closing.current)return
  gallery.select(next,way=>{
  settle();direction.current=way;const el=photo.current,area=viewport.current
  if(el&&area&&motionAllowed()){const copy=el.cloneNode(true) as HTMLImageElement,rect=el.getBoundingClientRect(),box=area.getBoundingClientRect(),factor=pageScale();copy.removeAttribute('alt');copy.setAttribute('aria-hidden','true');copy.dataset.galleryExit='true';Object.assign(copy.style,{position:'absolute',left:(rect.left-box.left)/factor+'px',top:(rect.top-box.top)/factor+'px',width:rect.width/factor+'px',height:rect.height/factor+'px',maxWidth:'none',maxHeight:'none',pointerEvents:'none',transform:'none'});area.append(copy);play(copy,[{transform:'none',opacity:1},{transform:`translateX(${-direction.current*65}px) scale(.985)`,opacity:0}],180,()=>copy.remove())}
  entered.current=false;setDimensions('');setZoom(1);setOffset({x:0,y:0});setSwipe({x:0,y:0});gesture.current=null;pointers.current.clear();setDragging(false)
  })
 }
 useEffect(()=>{const area=viewport.current;if(!area)return;const observer=new ResizeObserver(()=>setOffset(current=>clampOffset(current)));observer.observe(area);return()=>observer.disconnect()},[zoom,index])
 useEffect(()=>{if(overlay.current)play(overlay.current,[{opacity:0},{opacity:1}],200);return()=>{for(const animation of animations.current)animation.cancel();cache.current.clear()}},[])
 useEffect(()=>{
  const key=(event:KeyboardEvent)=>{
   if(host.visible===false)return
   const scopeRoot=host.rootElement??resolveScopedRoot(overlay.current)
   const portalRoot=host.portalContainer??portalTarget
   if(!isEmbeddedKeyInScope(event,scopeRoot,portalRoot,Boolean(overlay.current?.isConnected)))return
   if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();void close()}
   else if(['+','=','-','0','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)){event.preventDefault();event.stopImmediatePropagation();if(event.key==='0')changeZoom(1);else if(event.key==='Home'||event.key==='End')navigate(event.key==='Home'?'first':'last');else if(event.key==='-'||event.key==='+'||event.key==='=')changeZoom(zoom+(event.key==='-'?-.5:.5));else if(zoom===1&&(event.key==='ArrowLeft'||event.key==='ArrowRight'))navigate(event.key==='ArrowLeft'?'previous':'next');else if(zoom>1)setOffset(clampOffset({x:offset.x+(event.key==='ArrowLeft'?60:event.key==='ArrowRight'?-60:0),y:offset.y+(event.key==='ArrowUp'?60:event.key==='ArrowDown'?-60:0)}))}
  };window.addEventListener('keydown',key,true);return()=>window.removeEventListener('keydown',key,true)
 },[items,index,zoom,offset,swipe,gallery.loading,gallery.ready,host.visible,host.rootElement,host.portalContainer,portalTarget])
 useEffect(()=>{const area=viewport.current;if(!area)return;const wheel=(event:WheelEvent)=>{if(event.ctrlKey||event.metaKey){event.preventDefault();changeZoom(zoom+(event.deltaY<0?.25:-.25),{x:event.clientX,y:event.clientY})}else if(zoom>1){event.preventDefault();setOffset(current=>clampOffset({x:current.x-event.deltaX/pageScale(),y:current.y-event.deltaY/pageScale()}))}else if(Math.abs(event.deltaX)>Math.abs(event.deltaY)&&Math.abs(event.deltaX)>25){event.preventDefault();const now=Date.now(),quiet=now-wheelLast.current>180;wheelLast.current=now;if(quiet)navigate(event.deltaX>0?'next':'previous')}};area.addEventListener('wheel',wheel,{passive:false});return()=>area.removeEventListener('wheel',wheel)},[items,index,zoom,offset,gallery.loading,gallery.ready])
 const pointerDown=(event:React.PointerEvent<HTMLDivElement>)=>{
  if(closing.current||event.button!==0||(event.target as HTMLElement).closest('button')||!src||event.pointerType==='mouse'&&zoom===1)return
  event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);pointers.current.set(event.pointerId,{x:event.clientX,y:event.clientY});settle();setDragging(true)
  const points=[...pointers.current.values()]
  if(points.length===2){const [a,b]=points;gesture.current={kind:'pinch',distance:Math.hypot(b.x-a.x,b.y-a.y),center:{x:(a.x+b.x)/2,y:(a.y+b.y)/2},zoom,offset};setSwipe({x:0,y:0})}
  else gesture.current={kind:zoom>1?'pan':'swipe',start:points[0],offset,time:Date.now()}
 }
 const pointerMove=(event:React.PointerEvent<HTMLDivElement>)=>{
  if(!pointers.current.has(event.pointerId)||!gesture.current)return;pointers.current.set(event.pointerId,{x:event.clientX,y:event.clientY});const start=gesture.current
  if(start.kind==='pinch'){const [a,b]=[...pointers.current.values()];if(!b)return;const scale=Math.max(1,Math.min(4,start.zoom*Math.hypot(b.x-a.x,b.y-a.y)/Math.max(1,start.distance))),box=event.currentTarget.getBoundingClientRect(),center={x:box.left+box.width/2,y:box.top+box.height/2},factor=pageScale();setZoom(scale);setOffset(clampOffset({x:((a.x+b.x)/2-center.x-(start.center.x-center.x-start.offset.x*factor)*scale/start.zoom)/factor,y:((a.y+b.y)/2-center.y-(start.center.y-center.y-start.offset.y*factor)*scale/start.zoom)/factor},scale))}
  else if(start.kind==='pan')setOffset(clampOffset({x:start.offset.x+(event.clientX-start.start.x)/pageScale(),y:start.offset.y+(event.clientY-start.start.y)/pageScale()}))
  else{const x=event.clientX-start.start.x,y=event.clientY-start.start.y;setSwipe({x:(((!gallery.previous&&x>0)||(!gallery.next&&x<0))?x*.25:x)/pageScale(),y:Math.abs(y)>Math.abs(x)?y*.6/pageScale():0})}
 }
 const pointerEnd=(event:React.PointerEvent<HTMLDivElement>,cancel=false)=>{
  const start=gesture.current;pointers.current.delete(event.pointerId)
  if(pointers.current.size===1){gesture.current={kind:'pan',start:[...pointers.current.values()][0],offset,time:Date.now()};return}
  gesture.current=null;setDragging(false);setSwipe({x:0,y:0})
  if(!cancel&&start?.kind==='swipe'&&Date.now()-start.time<900){const x=event.clientX-start.start.x,y=event.clientY-start.start.y;if(Math.abs(x)>48&&Math.abs(x)>Math.abs(y)*1.2)navigate(x<0?'next':'previous');else if(Math.abs(y)>110&&Math.abs(y)>Math.abs(x)*1.4)close()}
 }
 const retry=()=>{cache.current.delete(key);setErrors(previous=>({...previous,[key]:false}));setAttempt(value=>value+1)}
 const copyCurrentImage=async()=>{
  if(!src||errors[key])return
  try{
   const img=photo.current
   let blob:Blob
   if(img&&img.complete&&img.naturalWidth>0){
    const canvas=document.createElement('canvas')
    canvas.width=img.naturalWidth;canvas.height=img.naturalHeight
    const ctx=canvas.getContext('2d');if(ctx)ctx.drawImage(img,0,0)
    blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('toBlob failed')),'image/png'))
   }else{
    const resp=await fetch(src);blob=await resp.blob()
   }
   await navigator.clipboard.write([new ClipboardItem({'image/png':blob})])
   setCopiedImage(true)
   emitAmbientFeedback({icon:'check',tone:'success',label:uiText('Copied image'),detail:name})
   setTimeout(()=>setCopiedImage(false),1800)
  }catch{}
 }
 const blankTarget=(target:EventTarget|null)=>target===overlay.current||target===viewport.current||target instanceof HTMLElement&&target.matches('.message-image-dialog,.message-image-dialog>header,.message-image-dialog>footer')
 return createPortal(<div ref={overlay} className="message-image-overlay" style={{zIndex:10200,isolation:'isolate',background:'rgba(9,13,22,0.88)',backdropFilter:'blur(14px)',WebkitBackdropFilter:'blur(14px)'}} onPointerDownCapture={event=>{
  if(event.button!==0){backdropPress.current=null;return}
  if(!event.isPrimary){if(backdropPress.current)backdropPress.current.blank=false;return}
  backdropPress.current={id:event.pointerId,start:{x:event.clientX,y:event.clientY},blank:blankTarget(event.target)}
 }} onPointerMoveCapture={event=>{
  const press=backdropPress.current
  if(press&&event.pointerId===press.id&&Math.hypot(event.clientX-press.start.x,event.clientY-press.start.y)>5)press.blank=false
 }} onPointerCancelCapture={()=>{backdropPress.current=null}} onClickCapture={event=>{
  const press=backdropPress.current;backdropPress.current=null
  if(!press?.blank||!blankTarget(event.target))return
  const rect=photo.current?.getBoundingClientRect()
  if(event.target===viewport.current&&rect&&event.clientX>=rect.left&&event.clientX<=rect.right&&event.clientY>=rect.top&&event.clientY<=rect.bottom)return
  event.stopPropagation();void close()
 }}>
  <section className={`message-image-dialog${items.length>1?' has-filmstrip':''}`} role="dialog" aria-modal="true" aria-label={uiText('Image preview')} onClick={event=>event.stopPropagation()}>
   <header><span className="message-image-file"><Icon name="file-media"/><span><strong>{name}</strong><small>{dimensions||uiText(errors[key]?'Preview unavailable':'Loading image…')}{item.conversationTitle&&' · '+item.conversationTitle}</small></span></span>{(history||items.length>1)&&<output className="message-gallery-count" aria-live="polite" aria-label={uiText('Image position')}>{gallery.ready?uiText('Image {0} of {1}',[gallery.page.offset+index+1,gallery.page.total]):uiText(gallery.loading?'Loading gallery…':'Loaded images')}</output>}{onSaveToChannel&&(savedChannel[key]&&onOpenLibrary?<button type="button" className="message-image-channel-save is-saved" aria-label={uiText('Open in Library')} title={uiText('Open channel folder in Library')} onClick={()=>void close(onOpenLibrary)}><Icon name="folder-library"/><span>{uiText('Open in Library')}</span></button>:<button type="button" className="message-image-channel-save" disabled={!!savingChannel[key]||!src||!!errors[key]} aria-label={uiText('Save to channel folder')} title={uiText('Save to channel folder in Library')} onClick={()=>{if(savingChannel[key])return;setSavingChannel(prev=>({...prev,[key]:true}));setSaveErrors(prev=>{const next={...prev};delete next[key];return next});void onSaveToChannel(item).then(()=>setSavedChannel(prev=>({...prev,[key]:true}))).catch((cause:unknown)=>setSaveErrors(prev=>({...prev,[key]:(cause as Error).message||String(cause)}))).finally(()=>setSavingChannel(prev=>({...prev,[key]:false})))}}><Icon name={savingChannel[key]?'loading':'cloud-download'}/><span>{uiText(savingChannel[key]?'Saving…':'Save to Library')}</span></button>)}{localImageLocation&&<button type="button" className="message-image-reveal" data-file-action="reveal" aria-label={uiText('Show {0} in Finder',[name])} title={uiText('Show in Finder')} onClick={()=>void revealCurrentImage()}><Icon name="folder-opened"/></button>}<button type="button" className="message-image-copy" disabled={!src||!!errors[key]} data-copied={copiedImage?'true':undefined} aria-label={uiText('Copy image')} title={uiText(copiedImage?'Copied image':'Copy image')} onClick={()=>void copyCurrentImage()}><Icon name={copiedImage?'check':'copy'}/></button><a className="message-image-download" href={src&&!errors[key]?src:undefined} download={name} aria-disabled={!src||!!errors[key]} tabIndex={!src||errors[key]?-1:0} aria-label={uiText('Download image')} title={uiText('Download image')}><Icon name="desktop-download"/></a>{onReveal&&item.messageId&&<button aria-label={uiText('Go to image message')} title={uiText('Go to image message')} onClick={()=>close(()=>onReveal(item))}><Icon name="go-to-file"/></button>}<button aria-label={uiText('Close image preview')} title={uiText('Close image preview')} onClick={()=>close()}><Icon name="close"/></button></header>
   <div ref={viewport} className={`message-image-viewport ${zoom>1?'zoomed':''} ${dragging?'dragging':''}`} onDoubleClick={event=>{if(!(event.target as HTMLElement).closest('button'))changeZoom(zoom>1?1:2.25,{x:event.clientX,y:event.clientY})}} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={event=>pointerEnd(event)} onPointerCancel={event=>pointerEnd(event,true)}>
    {src&&!errors[key]?<img key={key} ref={photo} src={src} alt={name} {...imageDragAttrs({name,location:dragLocationFor(item),enabled:api.mode!=='web'&&zoom===1})} onLoad={enter} onError={()=>setErrors(previous=>({...previous,[key]:true}))} style={{transform:`translate(${offset.x+swipe.x}px,${offset.y+swipe.y}px) scale(${zoom})`}}/>:<div className="message-gallery-placeholder" role="status"><Icon name={errors[key]?'file-media':'loading'}/><strong>{uiText(errors[key]?'Preview unavailable':'Loading image…')}</strong>{errors[key]&&<button onClick={retry}>{uiText('Retry preview')}</button>}</div>}
    {gallery.page.total>1&&<><button className="message-gallery-arrow previous" aria-label={uiText('Previous image')} title={uiText('Previous image')} disabled={!gallery.previous||gallery.loading&&gallery.ready} onClick={()=>navigate('previous')}><Icon name="chevron-left"/></button><button className="message-gallery-arrow next" aria-label={uiText('Next image')} title={uiText('Next image')} disabled={!gallery.next||gallery.loading&&gallery.ready} onClick={()=>navigate('next')}><Icon name="chevron-right"/></button></>}
   </div>
   {(gallery.loading||gallery.error)&&<div className="message-gallery-history-status" role={gallery.error?'alert':'status'}>{gallery.error?uiText('Gallery history could not be loaded. Your current image is kept.'):uiText('Loading gallery…')}{gallery.error&&<button onClick={()=>void gallery.refresh()} title={gallery.error}>{uiText('Retry gallery history')}</button>}</div>}
   {saveErrors[key]&&<p role="alert" className="message-gallery-history-status">{saveErrors[key]}</p>}
   {item.caption&&<p className="message-gallery-caption">{item.caption}</p>}
   {items.length>1&&<nav className="message-gallery-filmstrip" aria-label={uiText('Gallery thumbnails')}>{nearby.map(({item,index:position})=>{const id=galleryKey(item),thumbName=item.name??item.path.split(/[\\/]/).at(-1)??'Photo';return <button key={id} className={position===index?'selected':''} disabled={gallery.loading&&gallery.ready} aria-current={position===index?'true':undefined} aria-label={uiText('Show image {0}: {1}',[gallery.page.offset+position+1,thumbName])} onClick={()=>navigate(position)}>{images[id]&&!errors[id]?<img src={images[id]} alt="" {...imageDragAttrs({name:thumbName,location:dragLocationFor(item),enabled:api.mode!=='web'})}/>:<Icon name="file-media"/>}<span>{gallery.page.offset+position+1}</span></button>})}</nav>}
   <footer><span>{uiText('Double-click to zoom · Drag to explore')}</span><div className="message-image-zoom" role="toolbar" aria-label={uiText('Image zoom')}><button aria-label={uiText('Zoom out')} title={uiText('Zoom out')} disabled={zoom===1||!src} onClick={()=>changeZoom(zoom-.5)}><Icon name="remove"/></button><output aria-label={uiText('Zoom level')}>{Math.round(zoom*100)}%</output><button aria-label={uiText('Zoom in')} title={uiText('Zoom in')} disabled={zoom===4||!src} onClick={()=>changeZoom(zoom+.5)}><Icon name="add"/></button><i/><button className="message-image-fit" aria-label={uiText('Fit image')} title={uiText('Fit image')} onClick={()=>changeZoom(1)}><Icon name="screen-full"/></button></div><span className="message-image-key">{gallery.page.total>1?'← → · ':''}Esc · {uiText('Close')}</span></footer>
  </section>
 </div>,portalTarget)
}
