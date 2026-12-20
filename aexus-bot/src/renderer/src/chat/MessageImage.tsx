import {useMessageOwner,useMessageViewport,useMessageRowState} from './MessageViewport'
import {useIsMessageSurfaceVisible} from './useMessageSurfaceVisible'
import {useMessengerActions} from '../components/useMessenger'
import type {GalleryQuery} from '../../../shared/messenger'
import {translate as uiText,useI18n} from '../i18n'
import {createContext,memo,useCallback,useContext,useEffect,useMemo,useRef,useState} from 'react'
import {MessageImageViewer,readGalleryImage,galleryKey,type GalleryImage} from './MessageImageViewer'
import {imageDragAttrs} from './nativeImageDrag'
import {messageImageLabels} from '../../../shared/message-inline-images'
import type {MessageLayout} from '../../../shared/message-layout'
import {Icon} from '../components/Icon'

/** A view supplies its ordered public images; opening a gallery freezes that order. */
export const MessageGalleryContext=createContext<{images:GalleryImage[];history?:GalleryQuery}|null>(null)
export function messageGalleryItems(source:Omit<GalleryImage,'path'>,paths:string[],text:string,names?:Record<string,string>,layout?:MessageLayout){const labels=messageImageLabels(text,paths.length,layout);return paths.map((path,index)=>({...source,path,name:names?.[path]??source.name,caption:labels[index]}))}
export const MessageImages=memo(function MessageImages({worker,employee,group,channel,paths,messageId,caption}:{worker?:string;employee?:string;group?:string;channel?:string;paths:string[];messageId?:string;caption?:string}){
 const [ratios,setRatios]=useMessageRowState<Record<string,number>>('images:ratios',{}),inherited=useContext(MessageGalleryContext)
 const items=useMemo(()=>paths.map(path=>({worker,employee,group,channel,path,messageId,caption})),[worker,employee,group,channel,paths,messageId,caption])
 const galleryValue=useMemo(()=>inherited??{images:items},[inherited,items])
 const handleDimensions=useCallback((path:string,ratio:number)=>setRatios(previous=>previous[path]===ratio?previous:{...previous,[path]:ratio}),[])
 if(!paths.length)return null
 return <MessageGalleryContext.Provider value={galleryValue}><div className={paths.length>1?'message-album':'message-single-photo'} data-photo-count={paths.length} data-album-remainder={paths.length%3} data-leading-portrait={(ratios[paths[0]]??1)<.9||undefined} aria-label={paths.length>1?uiText('{0} photos',[paths.length]):undefined}>{items.map(item=><MessageImage key={item.path} {...item} onPhotoDimensions={handleDimensions}/>)}</div></MessageGalleryContext.Provider>
},(prev,next)=>prev.worker===next.worker&&prev.employee===next.employee&&prev.group===next.group&&prev.channel===next.channel&&prev.messageId===next.messageId&&prev.caption===next.caption&&prev.paths.length===next.paths.length&&prev.paths.every((p,i)=>p===next.paths[i]))
/** Scoped, lazy image reads; bytes never come from another conversation implicitly. */
export const MessageImage=memo(function MessageImage(source:GalleryImage&{onDimensions?:(ratio:number)=>void;onPhotoDimensions?:(path:string,ratio:number)=>void;onNaturalDimensions?:(path:string,width:number,height:number)=>void}){
 useI18n()
 const messenger=useMessengerActions(),{worker,employee,group,channel,path}=source,gallery=useContext(MessageGalleryContext),root=useRef<HTMLButtonElement>(null),[image,setImage]=useState(''),[error,setError]=useState(false),[attempt,setAttempt]=useState(0),[opened,setOpened]=useState<{items:GalleryImage[];index:number;history?:GalleryQuery}|null>(null)
 const surfaceVisible=useIsMessageSurfaceVisible(root)
 const viewport=useMessageViewport();useMessageOwner(!!opened)
 useEffect(()=>{if(opened&&!surfaceVisible)setOpened(null)},[opened,surfaceVisible])
 useEffect(()=>{
  setImage('');setError(false);setOpened(null)
  let active=true,started=false
  const load=()=>{if(started)return;started=true;void readGalleryImage(source).then(value=>{if(active)setImage(value)}).catch(()=>{if(active)setError(true)})}
  const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting)){load();observer.disconnect()}},{rootMargin:'120px'})
  if(root.current)observer.observe(root.current)
  return()=>{active=false;observer.disconnect()}
 },[worker,employee,group,channel,path,attempt])
 const key=galleryKey(source),name=source.name||gallery?.images.find(item=>galleryKey(item)===key)?.name||path.split(/[\\/]/).at(-1)||'Photo'
 const dragLocation=!path.startsWith('@bot/')?(worker?{worker,path}:group?{group,path}:employee?{employee,path}:channel?{channel,path}:undefined):undefined
 const origin=(item:GalleryImage)=>{const scope=root.current?.closest('.transcript,.group-transcript,.message-library-results,.message-attachment-draft')??root.current?.parentElement;return [...scope?.querySelectorAll<HTMLButtonElement>('[data-gallery-image]')??[]].find(button=>button.dataset.galleryImage===galleryKey(item))??null}
 return <><button ref={root} type="button" className="message-photo" data-gallery-image={key} aria-label={error?uiText('Retry image {0}',[name]):uiText('View image {0}',[name])} aria-busy={!image&&!error||undefined} onClick={()=>{if(error){setAttempt(value=>value+1);return}const items=gallery?.images.some(item=>galleryKey(item)===key)?gallery.images:[source];setOpened({items:[...items],index:items.findIndex(item=>galleryKey(item)===key),history:gallery?.history})}}>{image?<img alt={name} src={image} {...imageDragAttrs({name,location:dragLocation})} onLoad={event=>{const w=event.currentTarget.naturalWidth,h=event.currentTarget.naturalHeight;const ratio=w/h;source.onDimensions?.(ratio);source.onPhotoDimensions?.(path,ratio);if(w>0&&h>0)source.onNaturalDimensions?.(path,w,h)}}/>:<span><Icon name={error?'refresh':'file-media'}/>{error?uiText('Preview unavailable · Retry'):uiText('Loading image…')}</span>}</button>{opened&&<MessageImageViewer items={opened.items} initialIndex={opened.index} initialSrc={image} history={opened.history} origin={origin} prepareClose={async item=>{if(!origin(item)&&item.messageId&&gallery?.images.some(image=>galleryKey(image)===galleryKey(item)))await viewport?.scrollToMessage(item.messageId,{block:'nearest'})}} onReveal={source.worker?undefined:source.messageId&&messenger?item=>{messenger.setLibrary(null);void messenger.navigate({conversation:item.channel?'channel:'+item.channel:item.group?'group:'+item.group:'employee:'+item.employee,id:item.messageId!})}:undefined} onClose={()=>setOpened(null)}/>}</>
})
