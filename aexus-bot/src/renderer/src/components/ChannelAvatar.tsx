import {createContext,memo,useEffect,useRef,useState} from 'react'
import '../styles/channel-avatar.css'
import '../styles/avatar-surfaces.css'
import type {ChannelPost,ChannelView} from '../../../shared/channels'
import {CHANNEL_PLATFORM_NAMES,isChannelSocialPlugin} from '../../../shared/channels'
import type {SocialElement} from '../../../shared/message-categories'
import {api} from '../api'
import {translate as uiText} from '../i18n'
import {Icon} from './Icon'
import xLogo from '../assets/channel-icons/x.svg'
import youtubeLogo from '../assets/channel-icons/youtube.png'
import telegramLogo from '../assets/channel-icons/telegram.svg'
import linkedinLogo from '../assets/channel-icons/linkedin.jpg'
import zhihuLogo from '../assets/channel-icons/zhihu.jpg'
import redditLogo from '../assets/channel-icons/reddit.png'

const platformIcons={telegram:telegramLogo,x:xLogo,youtube:youtubeLogo,linkedin:linkedinLogo,zhihu:zhihuLogo,reddit:redditLogo}

export const ChannelSocialContext=createContext<{value:SocialElement[];ready:boolean}|null>(null)

export const channelPlatform=(kind:ChannelView['kind'])=>isChannelSocialPlugin(kind)?uiText(CHANNEL_PLATFORM_NAMES[kind]):kind==='employee'?uiText('Employee'):kind==='process'?uiText('External process'):uiText('Channel')

const imageCache=new Map<string,{src:string;bytes:number}>(),imagePending=new Map<string,Promise<string>>()
let imageBytes=0,imageActive=0
const imageWaiters:(()=>void)[]=[],IMAGE_BYTES=16*1024*1024
export async function cachedChannelImage(key:string,read:()=>Promise<{data:string;mimeType:string}>){
 const cached=imageCache.get(key);if(cached){imageCache.delete(key);imageCache.set(key,cached);return cached.src}
 const pending=imagePending.get(key);if(pending)return pending
 const request=(async()=>{if(imageActive>=8)await new Promise<void>(resolve=>imageWaiters.push(resolve));else imageActive++;try{const value=await read(),src=`data:${value.mimeType};base64,${value.data}`,bytes=src.length*2;imageCache.set(key,{src,bytes});imageBytes+=bytes;while(imageBytes>IMAGE_BYTES&&imageCache.size>1){const first=imageCache.keys().next().value!;imageBytes-=imageCache.get(first)!.bytes;imageCache.delete(first)}return src}finally{const wake=imageWaiters.shift();if(wake)wake();else imageActive--}})().finally(()=>imagePending.delete(key));imagePending.set(key,request);return request
}

export function invalidateChannelImageCache(channelId?:string){
 for(const [key,entry] of [...imageCache.entries()]){
  if(!channelId||key.startsWith(channelId+':')||key.startsWith('avatar:channel:'+channelId+':')){
   imageBytes=Math.max(0,imageBytes-entry.bytes)
   imageCache.delete(key)
  }
 }
}

function readSourceImage(avatar:NonNullable<ChannelView['avatar']>){
 const identity=avatar.channelId?'channel:'+avatar.channelId:avatar.sourceId
 return cachedChannelImage('avatar:'+identity+':'+avatar.sha256,()=>api.call<{data:string;mimeType:string}>(avatar.channelId?'channel.avatar-image':'channel.source-image',avatar.channelId?{id:avatar.channelId}:{sourceId:avatar.sourceId}))
}

/** Split an X author string like "Mistral AI @MistralAI" into clean displayName + handle without duplication. */
export function parseXAuthor(value:string,authorUrl?:string,locator?:string):{displayName:string;handle?:string}{
 const raw=value.trim()
 const urlHandle=authorUrl?.match(/(?:x\.com|twitter\.com)\/@?([^/?#]+)/i)?.[1]?.replace(/^@+/,'')
 const locatorHandle=locator?.trim().replace(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\//i,'').replace(/^@+/,'').split(/[/?#]/)[0]
 const trailing=raw.match(/^(.+?)\s+\(?@([A-Za-z0-9_.-]+)\)?$/)
 if(trailing){
  return {displayName:trailing[1].trim(),handle:trailing[2]||urlHandle||locatorHandle||undefined}
 }
 if(/^@[A-Za-z0-9_.-]+$/.test(raw)){
  const h=raw.slice(1)
  return {displayName:raw,handle:h}
 }
 return {displayName:raw,handle:urlHandle||locatorHandle||undefined}
}

/** Strip redundant leading slash on Reddit handles/subreddits or duplicate trailing @handle on X names. */
export function formatChannelAuthor(plugin:ChannelPost['plugin'],value:string){
 if(plugin==='reddit')return value.trim().replace(/^\/(?=(?:u|r)\/)/i,'')
 if(plugin==='x')return parseXAuthor(value).displayName
 return value
}

/** Derive readable 1-2 character avatar monograms without falling back to platform prefixes or '/'. */
export function avatarInitials(name:string){
 const raw=name.trim();if(!raw)return 'T'
 const cleaned=raw.replace(/^(?:\/?(?:r|u|user)\/+|@+)/i,'').replace(/^[^\p{L}\p{N}]+/u,'')||raw
 const parts=cleaned.split(/[\s_./-]+/).map(token=>token.replace(/^[^\p{L}\p{N}]+/u,'')).filter(Boolean)
 if(parts.length>=2)return (Array.from(parts[0])[0]??'')+(Array.from(parts[1])[0]??'')
 if(parts.length===1){
  const word=parts[0],humps=word.match(/[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+/g)
  if(humps&&humps.length>=2)return humps[0][0]+humps[1][0]
  if(/^[A-Za-z\d]+$/.test(word))return word.slice(0,2)
  return Array.from(word)[0]??'T'
 }
 return Array.from(raw.replace(/^[^\p{L}\p{N}]+/u,''))[0]??'T'
}

function avatarTone(kind:ChannelView['kind'],name:string){
 const key=kind+':'+name.trim().replace(/^(?:\/?(?:r|u|user)\/+|@+)/i,'').toLowerCase()
 let hash=2166136261
 for(let i=0;i<key.length;i++){hash^=key.charCodeAt(i);hash=Math.imul(hash,16777619)}
 return String((hash>>>0)%8)
}

const avatarListeners=new Map<Element,(visible:boolean)=>void>()
let avatarObserver:IntersectionObserver|undefined
function watchChannelAvatar(element:Element,update:(visible:boolean)=>void){
 avatarObserver??=new IntersectionObserver(entries=>{
  for(const entry of entries)avatarListeners.get(entry.target)?.(entry.isIntersecting)
 },{rootMargin:'160px'})
 avatarListeners.set(element,update)
 avatarObserver.observe(element)
 return()=>{
  avatarObserver?.unobserve(element)
  avatarListeners.delete(element)
  if(!avatarListeners.size){avatarObserver?.disconnect();avatarObserver=undefined}
 }
}

export const ChannelAvatar=memo(function ChannelAvatar({kind,avatar,name='',social=false}:{kind:ChannelView['kind'];avatar?:ChannelView['avatar'];name?:string;social?:boolean}){
 const box=useRef<HTMLSpanElement>(null)
 const custom=!!avatar?.channelId,brand=!social&&!avatar&&isChannelSocialPlugin(kind),identity=!!avatar||social,placeholder=!brand&&!custom&&!avatar&&(social||kind==='employee'),key=String(social)+':'+kind+':'+(avatar?(avatar.channelId??avatar.sourceId)+':'+avatar.sha256:''),[visible,setVisible]=useState(false),[attempt,setAttempt]=useState(0),[image,setImage]=useState({key:'',src:'',failed:false}),src=image.key===key?image.src:'',failed=image.key===key&&image.failed
 useEffect(()=>{
  const el=box.current;if(!el)return
  return watchChannelAvatar(el,setVisible)
 },[])
 useEffect(()=>{
  if(!avatar)return
  const off=api.onEvent(event=>{
   if(event.channel==='client:connected'||event.channel==='hosts:changed'){
    setImage(prev=>{if(prev.key===key&&prev.failed){setAttempt(n=>n+1);return {key,src:'',failed:false}}return prev})
   }
  })
  const onInvalidate=(ev:Event)=>{
   const detail=(ev as CustomEvent<{entityId?:string}>).detail
   if(!detail?.entityId||avatar.channelId===detail.entityId){
    invalidateChannelImageCache(avatar.channelId)
    setImage({key,src:'',failed:false})
    setAttempt(n=>n+1)
   }
  }
  window.addEventListener('aexus:channel-media-invalidate',onInvalidate)
  return()=>{off();window.removeEventListener('aexus:channel-media-invalidate',onInvalidate)}
 },[key,avatar?.channelId,avatar?.sourceId])
 useEffect(()=>{
  let active=true
  setImage({key,src:'',failed:false})
  if(!visible||!identity||!avatar)return
  void readSourceImage(avatar).then(loaded=>{if(active)setImage({key,src:loaded,failed:false})}).catch(()=>{if(active)setImage({key,src:'',failed:true})})
  return()=>{active=false}
 },[key,visible,attempt])
 const initials=avatarInitials(name)
 return <span ref={box} className="channel-avatar" data-platform={kind} data-avatar-kind={brand?'brand':custom?'custom':avatar?'photo':'placeholder'} data-avatar-tone={placeholder?avatarTone(kind,name):undefined} data-avatar-state={identity?(src?'ready':avatar?(failed?'error':'loading'):'placeholder'):undefined} aria-hidden="true">{src?<img className="channel-identity-image" src={src} alt="" decoding="async" draggable={false} onError={()=>setImage({key,src:'',failed:true})}/>:identity&&avatar?<Icon name={failed?'error':'loading'}/>:brand?kind==='x'?<span className="channel-brand-icon channel-brand-x" style={{maskImage:`url("${xLogo}")`,WebkitMaskImage:`url("${xLogo}")`}}/>:<img className="channel-brand-icon" src={platformIcons[kind]} alt="" draggable={false}/>:social||kind==='employee'?<span className="channel-avatar-initials">{initials}</span>:<Icon name={kind==='process'?'server':'radio-tower'}/>}</span>
})
