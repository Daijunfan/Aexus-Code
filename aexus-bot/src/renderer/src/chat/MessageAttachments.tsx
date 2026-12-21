import {MessageMedia} from './MessageMedia'
import {mediaKind} from '../../../shared/media'
import {useEffect,useRef,useState} from 'react'
import {api} from '../api'
import {Icon} from '../components/Icon'
import {MessageImage,MessageGalleryContext} from './MessageImage'
import {MotionStrip} from './MotionStrip'
import {motionAllowed,playMessageMotion,springEase} from './surfaceMotion'
import {translate as uiText,useI18n} from '../i18n'
import {attachmentSize,fileMime,type MessageAttachment} from '../../../shared/message-attachments'
import {STORAGE_MIGRATION_EVENT} from '../../../shared/storage-migration'
import {downloadFile,openLocalFile,revealFile} from '../file-actions'
import {bytesToBase64 as base64} from '../utils/base64'
import {onPluginFlush} from '../plugins'
import {resolveScopedPortalContainer,resolveScopedRoot} from '../runtime/hostContext'

type Upload={id:string;conversation:string;composerKey:string;onReady:(conversation:string,path:string,kind:'image'|'file')=>void;file:File;progress:number;state:'queued'|'uploading'|'failed';error?:string;controller:AbortController}
let uploading=0
const uploadWaiters:Array<()=>void>=[]
function uploadSlot(signal:AbortSignal):Promise<()=>void>{
 signal.throwIfAborted()
 const release=()=>{const next=uploadWaiters.shift();if(next)next();else uploading--}
 if(uploading<4){uploading++;return Promise.resolve(release)}
 return new Promise((resolve,reject)=>{const start=()=>{signal.removeEventListener('abort',cancel);resolve(release)},cancel=()=>{const index=uploadWaiters.indexOf(start);if(index>=0)uploadWaiters.splice(index,1);reject(new DOMException('Upload cancelled','AbortError'))};uploadWaiters.push(start);signal.addEventListener('abort',cancel,{once:true})})
}
const scope=(conversation:string)=>conversation.startsWith('worker:')?{worker:conversation.slice(7)}:conversation.startsWith('group:')?{group:conversation.slice(6)}:conversation.startsWith('channel:')?{channel:conversation.slice(8)}:{employee:conversation.slice(9)}
const imageFile=(file:File)=>['image/png','image/jpeg','image/gif','image/webp'].includes(file.type)&&file.size<=10*1024*1024
export function useAttachmentUploads(conversation:string,onReady:(conversation:string,path:string,kind:'image'|'file')=>void,count:number,composerKey=conversation){
 const [jobs,setJobs]=useState<Upload[]>([]),tasks=useRef(new Map<string,Upload>())
 const ready=useRef({composerKey,onReady});ready.current={composerKey,onReady}
 useEffect(()=>onPluginFlush(async()=>{if(tasks.current.size)throw Error('Finish or cancel attachment transfers before leaving.')}),[])
 const update=()=>setJobs([...tasks.current.values()])
 useEffect(()=>()=>{for(const job of tasks.current.values())job.controller.abort()},[])
 const run=async(job:Upload)=>{
  job.controller=new AbortController();job.state='queued';job.error=undefined;job.progress=0;tasks.current.set(job.id,job);update()
  let upload:{id:string;chunkBytes:number}|undefined,release:(()=>void)|undefined
  const check=()=>{if(job.controller.signal.aborted)throw new DOMException('Upload cancelled','AbortError')}
  try{
   release=await uploadSlot(job.controller.signal);check();job.state='uploading';update()
   upload=await api.call(job.conversation.startsWith('worker:')?'worker.upload-begin':'messenger.upload-begin',{...(job.conversation.startsWith('worker:')?{id:job.conversation.slice(7)}:{conversation:job.conversation}),name:job.file.name,bytes:job.file.size,...(job.conversation.startsWith('employee:')&&job.composerKey.startsWith('work:')?{scope:'work'}:{})});check()
   for(let offset=0;offset<job.file.size;offset+=upload!.chunkBytes){check();const bytes=new Uint8Array(await job.file.slice(offset,offset+upload!.chunkBytes).arrayBuffer());check();await api.call('transfer.upload-chunk',{id:upload!.id,offset,data:base64(bytes)});job.progress=(offset+bytes.length)/job.file.size;update()}
   check();const result=await api.call<{destination:string}>('transfer.upload-commit',{id:upload!.id});if(!job.controller.signal.aborted)(ready.current.composerKey===job.composerKey?ready.current.onReady:job.onReady)(job.conversation,result.destination,imageFile(job.file)?'image':'file');tasks.current.delete(job.id)
  }catch(cause){if(upload)await api.call('transfer.upload-abort',{id:upload.id}).catch(()=>{});if(job.controller.signal.aborted)tasks.current.delete(job.id);else {job.state='failed';job.error=(cause as Error).message}}
  release?.();update()
 }
 const add=(files:File[])=>{
  if(conversation.startsWith('worker:')&&count+tasks.current.size+files.length>16)throw Error(uiText('Choose at most 16 attachments'))
  if(files.some(file=>file.size>2*1024*1024*1024))throw Error(uiText('Files must be at most 2 GiB'))
  for(const original of files){
   const extension=original.type.match(/^image\/(png|jpeg|gif|webp|avif|bmp)$/)?.[1]
   const name=extension?'image.'+extension:'attachment-'+(count+tasks.current.size+1)
   const file=original.name.trim()?original:new File([original],name,{type:original.type})
   void run({id:crypto.randomUUID(),conversation,composerKey,onReady,file,progress:0,state:'uploading',controller:new AbortController()})
  }
 }
 const visible=jobs.filter(job=>job.composerKey===composerKey)
 return {add,busy:visible.some(job=>job.state!=='failed'),pending:visible.length>0,jobs:visible,cancel:(job:Upload)=>{job.controller.abort();if(job.state==='failed'){tasks.current.delete(job.id);update()}},retry:(job:Upload)=>void run(job)}
}
export function AttachmentTransfers({uploads}:{uploads:ReturnType<typeof useAttachmentUploads>}){
 useI18n()
 if(!uploads.jobs.length)return null
 return <MotionStrip className="attachment-transfers" aria-label={uiText('Attachment transfers')}>{uploads.jobs.map(job=><div className={'attachment-transfer '+job.state} key={job.id}><span className="attachment-file-icon"><Icon name="file"/></span><span className="attachment-transfer-info"><strong>{job.file.name}</strong><small role={job.state==='failed'?'alert':'status'}>{job.state==='failed'?job.error:job.state==='queued'?uiText('Queued'):uiText('Uploading {0} · {1}%',[attachmentSize(job.file.size),Math.round(job.progress*100)])}</small><progress max={1} value={job.progress} aria-label={uiText('Upload progress for {0}',[job.file.name])}/></span>{job.state==='failed'&&<button aria-label={uiText('Retry upload {0}',[job.file.name])} onClick={()=>uploads.retry(job)}><Icon name="refresh"/></button>}<button aria-label={uiText('Cancel upload {0}',[job.file.name])} onClick={()=>uploads.cancel(job)}><Icon name="close"/></button></div>)}</MotionStrip>
}
type PublishedFileInfo={exists?:boolean;regular?:boolean;directory?:boolean;symlink?:boolean;bytes?:number;remote?:boolean}
const groupFileReads=new Map<string,Promise<PublishedFileInfo>>()
function readGroupFileInfo(conversation:string,path:string){
 const key=conversation+'\0'+path,pending=groupFileReads.get(key);if(pending)return pending
 const request=api.call<PublishedFileInfo>('chat.file',{id:conversation.slice(6),path,operation:'info'});groupFileReads.set(key,request)
 void request.finally(()=>groupFileReads.delete(key)).catch(()=>{});return request
}
const THUMB_EXT_RE=/\.(pptx|ppt|key|pdf)$/i
const fileThumbCache=new Map<string,string|null>()
const fileThumbPending=new Map<string,Promise<string|null>>()
export function isPreviewableDocument(pathOrName:string){return THUMB_EXT_RE.test(pathOrName)}
export function useAttachmentThumbnail(conversation:string,filePath:string|undefined,enabled:boolean){
 const key=enabled&&filePath?conversation+'\0'+filePath:''
 const [src,setSrc]=useState<string|null>(()=>(key&&fileThumbCache.has(key)?fileThumbCache.get(key)!:null))
 useEffect(()=>{
  if(!key||!filePath){setSrc(null);return}
  if(fileThumbCache.has(key)){setSrc(fileThumbCache.get(key)!);return}
  let alive=true
  let req=fileThumbPending.get(key)
  if(!req){
   req=api.call<{supported?:boolean;mimeType?:string;data?:string}>('transfer.file-thumbnail',{from:{...scope(conversation),path:filePath}})
    .then(res=>{
     const url=res?.supported&&res.data?`data:${res.mimeType||'image/png'};base64,${res.data}`:null
     fileThumbCache.set(key,url)
     if(fileThumbCache.size>180){const oldest=fileThumbCache.keys().next().value;if(oldest)fileThumbCache.delete(oldest)}
     return url
    })
    .catch(()=>{fileThumbCache.set(key,null);return null})
    .finally(()=>{fileThumbPending.delete(key)})
   fileThumbPending.set(key,req)
  }
  void req.then(url=>{if(alive)setSrc(url)})
  return()=>{alive=false}
 },[key,conversation,filePath])
 return src
}
export function MessageFile({conversation,file,onRemove,messageId}:{messageId?:string;conversation:string;file:MessageAttachment|{path:string};onRemove?:()=>void}){
 useI18n()
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),name='name' in file?file.name:file.path.split(/[\\/]/).at(-1)!,extension=name.split('.').at(-1)?.toUpperCase()??'FILE'
 const [unavailable,setUnavailable]=useState(false)
 const [remote,setRemote]=useState(false)
 const [size,setSize]=useState<number|undefined>('bytes' in file?file.bytes:undefined)
 const groupFile=conversation.startsWith('group:')&&!file.path.startsWith('@bot/')
 const sharedWorkspace=file.path.startsWith('@workspace/')&&(conversation.startsWith('group:')||conversation.startsWith('channel:'))
 useEffect(()=>{
  let alive=true
  const read=()=>{void (groupFile?readGroupFileInfo(conversation,file.path):api.call<PublishedFileInfo>('transfer.download-info',{from:{...scope(conversation),path:file.path}})).then(info=>{if(alive){setUnavailable(info.exists===false||info.regular===false||!!info.directory||!!info.symlink);setRemote(Boolean(info.remote));if(info.bytes!==undefined)setSize(info.bytes)}}).catch(()=>{})}
  if('bytes' in file)setSize(file.bytes)
  if(!onRemove)read()
  const off=sharedWorkspace||groupFile||conversation.startsWith('channel:')||conversation.startsWith('employee:')?api.onEvent(event=>{
   if(event.channel==='client:connected'||event.channel==='conversation:files-changed'&&event.payload?.conversation===conversation){read();return}
   if(event.channel==='chat:changed'&&conversation.startsWith('group:')&&event.payload.id===conversation.slice(6)){read();return}
   if(event.channel==='channel:changed'&&conversation.startsWith('channel:')&&event.payload.kind==='channels'){read();return}
   if(event.channel===STORAGE_MIGRATION_EVENT&&event.payload?.status==='completed'){
    fileThumbCache.delete(conversation+'\0'+file.path)
    read()
   }
  }):undefined
  return()=>{alive=false;off?.()}
 },[conversation,file.path,'bytes' in file?file.bytes:undefined,groupFile,sharedWorkspace,onRemove])
 const kind=mediaKind('mimeType' in file?file.mimeType:fileMime(file.path))
 const isVirtualBot=file.path.startsWith('@bot/')
 const canOpenLocally=api.mode!=='web'&&!remote&&!unavailable&&!onRemove&&!isVirtualBot
 const canPreviewThumb=!kind&&!remote&&!unavailable&&!onRemove&&!isVirtualBot&&!conversation.startsWith('worker:')&&isPreviewableDocument(name)
 const thumbSrc=useAttachmentThumbnail(conversation,file.path,canPreviewThumb)
 const download=async()=>{setBusy(true);setError('');try{await downloadFile({...scope(conversation),path:file.path})}catch(cause){setError((cause as Error).message)}finally{setBusy(false)}}
 const openDirect=async()=>{setBusy(true);setError('');try{await openLocalFile({...scope(conversation),path:file.path})}catch(cause){setError((cause as Error).message)}finally{setBusy(false)}}
 const revealInFinder=async()=>{setBusy(true);setError('');try{await revealFile({...scope(conversation),path:file.path})}catch(cause){setError((cause as Error).message)}finally{setBusy(false)}}
 const primaryAction=onRemove??(canOpenLocally?()=>void openDirect():()=>void download())
 return <div className={'message-file-wrap'+(kind?' has-media':'')+(thumbSrc?' has-thumb':'')+(unavailable?' is-unavailable':'')}>
  {kind&&!unavailable&&!conversation.startsWith('worker:')&&<MessageMedia key={conversation+'/'+file.path} conversation={conversation} messageId={messageId} path={file.path} name={name} kind={kind}/>}
  {thumbSrc&&<button type="button" className="message-file-thumb" disabled={busy||unavailable} title={canOpenLocally?uiText('Open {0}',[name]):uiText('Download {0}',[name])} onClick={primaryAction}>
   <img src={thumbSrc} alt={name} loading="lazy" draggable={false}/>
   <span className="message-file-thumb-badge">{extension.slice(0,5)}</span>
   <span className="message-file-thumb-cta"><Icon name={canOpenLocally?'link-external':'cloud-download'}/><span>{canOpenLocally?uiText('Open'):uiText('Download')}</span></span>
  </button>}
  <div className={'message-file'+(canOpenLocally?' is-openable':'')} data-file-kind={extension.toLowerCase()}>
   {canOpenLocally
    ?<button type="button" className="message-file-main" disabled={busy||unavailable} title={uiText('Open {0}',[name])} onClick={()=>void openDirect()}>
      <span className="attachment-file-icon"><Icon name="file"/><small>{extension.slice(0,5)}</small></span>
      <span className="message-file-info"><strong title={name}>{name}</strong><small>{unavailable?uiText('Removed from shared files'):<>{size!==undefined?attachmentSize(size)+' · ':''}{extension}</>}</small></span>
     </button>
    :<><span className="attachment-file-icon"><Icon name="file"/><small>{extension.slice(0,5)}</small></span><span className="message-file-info"><strong title={name}>{name}</strong><small>{unavailable?uiText('Removed from shared files'):<>{size!==undefined?attachmentSize(size)+' · ':''}{remote?uiText('Cloud host')+' · ':''}{extension}</>}</small></span></>}
   <span className="message-file-actions">
    {onRemove
     ?<button type="button" className="message-file-action" disabled={busy||unavailable} aria-label={uiText('Remove attachment {0}',[name])} title={uiText('Remove attachment')} onClick={onRemove}><Icon name="close"/></button>
     :canOpenLocally
      ?<>
        <button type="button" className="message-file-action" data-file-action="open" disabled={busy||unavailable} aria-label={uiText('Open {0}',[name])} title={uiText('Open directly')} onClick={()=>void openDirect()}>{busy?<span className="spinner"/>:<Icon name="link-external"/>}</button>
        <button type="button" className="message-file-action is-secondary" data-file-action="reveal" disabled={busy||unavailable} aria-label={uiText('Show {0} in Finder',[name])} title={uiText('Show in Finder')} onClick={()=>void revealInFinder()}><Icon name="folder-opened"/></button>
        <button type="button" className="message-file-action is-secondary" data-file-action="download" disabled={busy||unavailable} aria-label={uiText('Download {0}',[name])} title={uiText('Save a copy')} onClick={()=>void download()}><Icon name="cloud-download"/></button>
       </>
      :<button type="button" className="message-file-action" data-file-action="download" disabled={busy||unavailable} aria-label={uiText('Download {0}',[name])} title={uiText('Download file')} onClick={()=>void download()}>{busy?<span className="spinner"/>:<Icon name="cloud-download"/>}</button>}
   </span>
  </div>
  {error&&<small className="message-file-error" role="alert">{error}</small>}
 </div>
}
function animateChipExit(target:HTMLElement|null){
 if(!target||!motionAllowed())return
 const rect=target.getBoundingClientRect()
 if(!rect.width||!rect.height)return
 const scopeRoot=resolveScopedRoot(target)
 const portal=resolveScopedPortalContainer(target)
 const isEmbedded=scopeRoot.dataset.hostMode==='embedded'
 const portalPositioned=isEmbedded&&portal.tagName!=='BODY'&&getComputedStyle(portal).position!=='static'
 const scale=isEmbedded
  ?(scopeRoot.contains(portal)?(parseFloat(scopeRoot.style.zoom)||parseFloat(getComputedStyle(scopeRoot).zoom)||1):(parseFloat(getComputedStyle(portal).zoom)||1))
  :((parseFloat(getComputedStyle(document.documentElement).zoom)||1)*(scopeRoot!==document.documentElement?(parseFloat(getComputedStyle(scopeRoot).zoom)||1):1))
 const portalRect=portalPositioned?portal.getBoundingClientRect():null
 const left=(rect.left-(portalRect?.left??0))/scale
 const top=(rect.top-(portalRect?.top??0))/scale
 const ghost=target.cloneNode(true) as HTMLElement
 ghost.inert=true;ghost.setAttribute('aria-hidden','true');ghost.dataset.attachmentExit='true'
 Object.assign(ghost.style,{position:portalPositioned?'absolute':'fixed',left:left+'px',top:top+'px',width:rect.width/scale+'px',height:rect.height/scale+'px',margin:'0',pointerEvents:'none',zIndex:'10040',animation:'none'})
 portal.append(ghost)
 playMessageMotion(ghost,[{opacity:1,transform:'scale(1)'},{opacity:0,transform:'translateY(4px) scale(.86)'}],140,()=>ghost.remove(),springEase)
}
export function DraftFiles({conversation,images,files,onRemove}:{conversation:string;images:string[];files:string[];onRemove:(path:string)=>void}){
 useI18n()
 if(!images.length&&!files.length)return null
 return <MessageGalleryContext.Provider value={{images:images.map(path=>({...scope(conversation),path}))}}><MotionStrip className="message-attachment-draft" aria-label={uiText('Attachments')}><div className="message-draft-attachments">{images.map(path=><div className="message-draft-attachment" key={path}><MessageImage {...scope(conversation)} path={path}/><div className="attachment-chips"><button aria-label={uiText('Remove attachment {0}',[path.split('/').at(-1)])} onClick={event=>{animateChipExit(event.currentTarget.closest<HTMLElement>('.message-draft-attachment'));onRemove(path)}}><Icon name="close"/></button></div><small>{path.split('/').at(-1)}</small></div>)}</div>{files.map(path=><MessageFile key={path} conversation={conversation} file={{path}} onRemove={()=>onRemove(path)}/>)}</MotionStrip></MessageGalleryContext.Provider>
}
