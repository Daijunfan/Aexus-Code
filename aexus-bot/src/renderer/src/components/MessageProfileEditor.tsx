import {useRef,useState} from 'react'
import {CHANNEL_IMAGE_LIMIT} from '../../../shared/channels'
import type {ProfileImageInput} from '../../../shared/messenger'
import {api} from '../api'
import {translate as uiText,useI18n} from '../i18n'
import {Icon} from './Icon'
import {UserMessageAvatar} from './MessageIdentity'
import {MessageWorkspace} from './MessageWorkspace'
import {useMessengerActions,useMessengerMeta} from './useMessenger'

export function MessageProfileEditor({onClose}:{onClose:()=>void}){
 useI18n()
 const [discard,setDiscard]=useState(false)
 const actions=useMessengerActions()!,meta=useMessengerMeta()!,input=useRef<HTMLInputElement>(null),[draft,setDraft]=useState<ProfileImageInput|null>(null),[changed,setChanged]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('')
 const [photo,setPhoto]=useState<ProfileImageInput|null>(null),[crop,setCrop]=useState({zoom:1,x:0,y:0}),[size,setSize]=useState({width:0,height:0}),picture=useRef<HTMLImageElement>(null),drag=useRef<{id:number;x:number;y:number;crop:typeof crop}|null>(null)
 const choose=(value:ProfileImageInput|null)=>{setDraft(value);setChanged(true);setError('');setPhoto(null)}
 const editPhoto=(value:ProfileImageInput)=>{choose(value);setPhoto(value);setCrop({zoom:1,x:0,y:0});setSize({width:0,height:0})}
 const moveCrop=(value:typeof crop)=>{const min=Math.min(size.width,size.height)||1;setCrop({...value,x:Math.max(-(size.width/min*value.zoom-1)/2,Math.min((size.width/min*value.zoom-1)/2,value.x)),y:Math.max(-(size.height/min*value.zoom-1)/2,Math.min((size.height/min*value.zoom-1)/2,value.y))})}
 const upload=async(file?:File)=>{
  if(!file)return;setBusy(true);setError('')
  try{
   if(!['image/png','image/jpeg','image/gif','image/webp'].includes(file.type)||!file.size||file.size>CHANNEL_IMAGE_LIMIT)throw Error('Upload a PNG, JPEG, GIF or WebP image up to 8 MiB')
   const data=await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(Error('Could not read the selected image'));reader.readAsDataURL(file)})
   editPhoto({name:file.name,mimeType:file.type,data})
  }catch(cause){setError((cause as Error).message)}finally{setBusy(false)}
 }
 const save=async()=>{setBusy(true);setError('');try{let value=draft;if(photo&&(crop.zoom!==1||crop.x!==0||crop.y!==0)){const image=picture.current;if(!image?.naturalWidth)throw Error('Could not read the selected image');const canvas=document.createElement('canvas');canvas.width=canvas.height=512;const context=canvas.getContext('2d')!,scale=512/Math.min(image.naturalWidth,image.naturalHeight)*crop.zoom;context.drawImage(image,256-image.naturalWidth*scale/2+crop.x*512,256-image.naturalHeight*scale/2+crop.y*512,image.naturalWidth*scale,image.naturalHeight*scale);value={name:'avatar.png',mimeType:'image/png',data:canvas.toDataURL('image/png').split(',')[1]}}await api.call('messenger.profile',value?{image:value}:{avatar:null});await actions.refresh();onClose()}catch(cause){setError((cause as Error).message)}finally{setBusy(false)}}
 const profile=changed?{}:meta.state.profile
 const close=()=>{if(discard)setDiscard(false);else if(changed)setDiscard(true);else onClose()}
 return <MessageWorkspace className="message-profile-editor" size="md" title={uiText('Your message profile')} subtitle={uiText('Your avatar appears beside your private, group and channel messages.')} icon="person" closeLabel={uiText('Close')} onClose={close} busy={busy} dirty={changed} footer={<><button disabled={busy} onClick={onClose}>{uiText('Cancel')}</button><button className="primary" disabled={busy||!changed||!!photo&&!size.width||discard} onClick={()=>void save()}>{uiText(busy?'Saving…':'Save changes')}</button></>}>
  {discard&&<div className="message-workspace-discard" role="alert"><p>{uiText('Discard unsaved profile changes?')}</p><button onClick={()=>setDiscard(false)}>{uiText('Keep editing')}</button><button onClick={onClose}>{uiText('Discard changes')}</button></div>}
  <div className="message-identity-content image" inert={discard}>
   <div className="message-profile-preview"><UserMessageAvatar profile={profile} preview={changed&&draft?draft:undefined}/><strong>{uiText('You')}</strong><p>{uiText('Your avatar appears beside your private, group and channel messages.')}</p></div>
   <input ref={input} type="file" hidden accept="image/png,image/jpeg,image/gif,image/webp" aria-label={uiText('Upload your avatar')} disabled={busy} onChange={event=>{void upload(event.target.files?.[0]);event.target.value=''}}/>
   <div className="message-profile-actions"><button className="primary" disabled={busy} onClick={()=>input.current?.click()}><Icon name="cloud-upload"/>{uiText('Upload your avatar')}</button>{meta.state.profile?.image&&!photo&&<button disabled={busy} onClick={async()=>{setBusy(true);try{editPhoto(await api.call<ProfileImageInput>('messenger.profile-image',{sha256:meta.state.profile!.image!.sha256}))}catch(cause){setError((cause as Error).message)}finally{setBusy(false)}}}><Icon name="edit"/>{uiText('Edit uploaded image')}</button>}<button disabled={busy} onClick={()=>choose(null)}>{uiText('Use default image')}</button></div>
   {photo&&<div className="message-profile-crop"><div className="message-profile-crop-area" aria-label={uiText('Drag to position your avatar')} onPointerDown={event=>{if(busy||!size.width)return;event.currentTarget.setPointerCapture(event.pointerId);drag.current={id:event.pointerId,x:event.clientX,y:event.clientY,crop};event.preventDefault()}} onPointerMove={event=>{const start=drag.current;if(!start||start.id!==event.pointerId)return;const width=event.currentTarget.getBoundingClientRect().width;moveCrop({...start.crop,x:start.crop.x+(event.clientX-start.x)/width,y:start.crop.y+(event.clientY-start.y)/width})}} onPointerUp={()=>{drag.current=null}} onPointerCancel={()=>{drag.current=null}}><img ref={picture} draggable={false} alt={uiText('Avatar crop preview')} src={`data:${photo.mimeType};base64,${photo.data}`} onLoad={event=>setSize({width:event.currentTarget.naturalWidth,height:event.currentTarget.naturalHeight})} onError={()=>setError(uiText('Could not read the selected image'))} style={{width:size.width?size.width/Math.min(size.width,size.height)*crop.zoom*100+'%':'100%',left:50+crop.x*100+'%',top:50+crop.y*100+'%'}}/></div><label><Icon name="zoom-in"/><input type="range" aria-label={uiText('Avatar zoom')} min="1" max="3" step=".05" value={crop.zoom} disabled={busy||!size.width} onChange={event=>moveCrop({...crop,zoom:Number(event.target.value)})}/><output>{Math.round(crop.zoom*100)}%</output></label><small>{uiText('Drag to position. Cropped images are saved as PNG.')}</small></div>}
   <small className="message-profile-hint">PNG · JPEG · GIF · WebP · {uiText('Up to 8 MiB')}</small>
   {error&&<p className="group-error" role="alert">{uiText(error)}</p>}
  </div>
 </MessageWorkspace>
}
