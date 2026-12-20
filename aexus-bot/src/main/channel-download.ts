import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {ChannelDownloadResult,ChannelFileStatus,ChannelMedia,ChannelPost} from '../shared/channels'
import {assetIndex} from './asset-index'
import {requireAppAdministrator} from './authorization'
import {loadChannelAsset} from './channel-content'
import {channelFileStatus,downloadChannelFile} from './channel-files'
import {channelFileEndpoint,getChannelPost} from './channels'
import {channelRemoteOp,channelRemoteTarget,getChannelStorage,putChannelAssetBytes,recordMigrationDelta,withChannelWriteGuard} from './channel-storage'
import {conversationFileEndpoint,sharedFilesChanged,workspaceForMember} from './conversation-workspaces'
import {workspacePath} from './files'
import {invalidateLibraryOverview} from './library'

const GENERIC_MEDIA_STEM=/^(image|img|photo|picture|pic|media|file|unnamed|untitled|screenshot|download|video|thumb|cover)[_-]?\d*$/i

function sha256Hex(data:Buffer):string{
 return createHash('sha256').update(data).digest('hex')
}

function sanitizePart(value:string,maxLength=80):string{
 const cleaned=Array.from(
  value
   .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g,' ')
   .replace(/\s+/g,' ')
   .replace(/[. ]+$/g,'')
   .trim()
 ).slice(0,maxLength).join('').trim()
 if(!cleaned||/^\.+$/.test(cleaned))return ''
 return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)?'_'+cleaned:cleaned
}

function extensionForMedia(media:ChannelMedia):string{
 const rawExt=path.extname(media.name||'').toLowerCase()
 if(/^\.[a-z0-9]{1,8}$/.test(rawExt))return rawExt
 switch(media.mimeType){
  case 'image/png':return '.png'
  case 'image/jpeg':return '.jpg'
  case 'image/gif':return '.gif'
  case 'image/webp':return '.webp'
  default:return '.bin'
 }
}

function postBaseStem(post:ChannelPost):string{
 const rawTitle=post.title?.replace(/\s+/g,' ').trim()||''
 const firstBodyLine=(post.body||'')
  .split(/\r?\n/)
  .map(line=>line.replace(/^#+\s*/,'').trim())
  .find(Boolean)||''
 const dateTag=new Date(post.publishedAt).toISOString().slice(0,10)
 const author=sanitizePart(post.authorName||post.sourceName||'Channel',36)
 const headline=sanitizePart(rawTitle||firstBodyLine,72)
 if(headline)return headline
 return sanitizePart(`${author||'Channel'} ${dateTag}`,72)||`channel-${post.id.slice(3,11)}`
}

function mediaFileName(post:ChannelPost,media:ChannelMedia,index:number,total:number):string{
 const ext=extensionForMedia(media)
 const rawBase=path.basename(media.name||'',path.extname(media.name||''))
 const cleanBase=sanitizePart(rawBase,72)
 if(cleanBase&&!GENERIC_MEDIA_STEM.test(cleanBase)){
  return `${cleanBase}${ext}`
 }
 const stem=postBaseStem(post)
 const suffix=total>1?`-${String(index+1).padStart(2,'0')}`:''
 return `${stem}${suffix}${ext}`
}

function ensureNoSymlink(root:string,fileName:string):string{
 const resolved=workspacePath(root,fileName)
 const rel=path.relative(root,resolved)
 if(!rel||rel.startsWith('..')||path.isAbsolute(rel))throw Error('Channel file path is outside the channel folder')
 let current=root
 for(const part of rel.split(path.sep).filter(Boolean)){
  current=path.join(current,part)
  try{
   if(fs.lstatSync(current).isSymbolicLink())throw Error('Channel folder cannot follow symbolic links')
  }catch(error){
   if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error
  }
 }
 return resolved
}

function sameExistingFile(fullPath:string,bytes:number,expectedHash:string):boolean{
 try{
  const stat=fs.lstatSync(fullPath)
  if(stat.isSymbolicLink()||!stat.isFile()||stat.size!==bytes)return false
  const currentHash=sha256Hex(fs.readFileSync(fullPath))
  return currentHash===expectedHash
 }catch{
  return false
 }
}

function writeChannelFileAtomic(root:string,desiredName:string,data:Buffer,expectedHash=sha256Hex(data)):{name:string;reused:boolean}{
 const ext=path.extname(desiredName)
 const stem=sanitizePart(desiredName.slice(0,desiredName.length-ext.length),84)||'channel-file'
 const safeExt=/^\.[a-zA-Z0-9]{1,10}$/.test(ext)?ext:''
 const primary=`${stem}${safeExt}`
 const primaryFull=ensureNoSymlink(root,primary)
 if(fs.existsSync(primaryFull)){
  if(sameExistingFile(primaryFull,data.byteLength,expectedHash))return {name:primary,reused:true}
 }else if(commitExclusiveBuffer(root,primaryFull,data)){
  return {name:primary,reused:false}
 }else if(sameExistingFile(primaryFull,data.byteLength,expectedHash)){
  return {name:primary,reused:true}
 }

 const shortHash=expectedHash.slice(0,8)
 for(let index=1;index<500;index++){
  const candidate=`${stem} (${shortHash}${index>1?`-${index}`:''})${safeExt}`
  const candidateFull=ensureNoSymlink(root,candidate)
  if(fs.existsSync(candidateFull)){
   if(sameExistingFile(candidateFull,data.byteLength,expectedHash))return {name:candidate,reused:true}
   continue
  }
  if(commitExclusiveBuffer(root,candidateFull,data)){
   return {name:candidate,reused:false}
  }
  if(sameExistingFile(candidateFull,data.byteLength,expectedHash)){
   return {name:candidate,reused:true}
  }
 }
 throw Error('Could not allocate a unique filename in this channel folder')
}

/** Publish staging -> destination exclusively; returns false on EEXIST so concurrent downloads never clobber. */
function commitExclusiveBuffer(root:string,destination:string,data:Buffer):boolean{
 fs.mkdirSync(root,{recursive:true,mode:0o700})
 const staging=path.join(root,`.agents-transfer-${randomUUID()}.tmp`)
 try{
  fs.writeFileSync(staging,data,{mode:0o600,flag:'wx'})
  try{
   fs.linkSync(staging,destination)
   return true
  }catch(err:any){
   if(err?.code==='EEXIST')return false
   if(['ENOTSUP','EPERM','EXDEV','ENOSYS'].includes(err?.code)){
    try{
     fs.copyFileSync(staging,destination,fs.constants.COPYFILE_EXCL)
     return true
    }catch(copyErr:any){
     if(copyErr?.code==='EEXIST')return false
     throw copyErr
    }
   }
   throw err
  }
 }finally{
  if(fs.existsSync(staging)){
   try{fs.rmSync(staging,{force:true})}catch{}
  }
 }
}

function buildPostMarkdown(post:ChannelPost,savedPhotos:Array<{media:ChannelMedia;fileName:string}>,savedDocNames:string[]):string{
 const heading=(post.title?.replace(/\s+/g,' ').trim())||postBaseStem(post)
 const author=(post.authorName||post.sourceName||'Channel').trim()
 const publishedIso=new Date(post.publishedAt).toISOString()
 const metaParts=[`**${author}**`,publishedIso]
 if(post.url)metaParts.push(`[Original source](${post.url})`)
 const sections:string[]=[`# ${heading}`,`> ${metaParts.join(' · ')}`]
 if(post.body?.trim())sections.push(post.body.trim())
 if(savedPhotos.length){
  sections.push(
   savedPhotos
    .map(({media,fileName})=>{
     const alt=(media.name||'Image').replace(/[\[\]\r\n]/g,' ').trim()||'Image'
     return `![${alt}](<${encodeURIComponent(fileName)}>)`
    })
    .join('\n\n')
  )
 }
 if(savedDocNames.length){
  sections.push(
   ['## Attachments',...savedDocNames.map(name=>`- [${name}](<${encodeURIComponent(name)}>)`)].join('\n')
  )
 }
 return sections.filter(Boolean).join('\n\n')+'\n'
}

async function settleDocumentDownload(postId:string,fileId:string,waitMs=1500):Promise<ChannelFileStatus>{
 let status=await downloadChannelFile(postId,fileId)
 const deadline=Date.now()+waitMs
 while(['queued','running'].includes(status.state)&&Date.now()<deadline){
  await new Promise(resolve=>setTimeout(resolve,80))
  status=channelFileStatus(postId,fileId)
 }
 return status
}

async function writeChannelFileRemote(channelId:string,desiredName:string,data:Buffer,expectedHash=sha256Hex(data)):Promise<{name:string;reused:boolean}>{
 const storage=getChannelStorage(channelId)
 const remote=channelRemoteTarget(storage)
 if(!storage||storage.kind!=='remote'||!storage.hostId||!remote)throw Error('Remote channel storage is unavailable')
 const ext=path.extname(desiredName)
 const stem=sanitizePart(desiredName.slice(0,desiredName.length-ext.length),84)||'channel-file'
 const safeExt=/^\.[a-zA-Z0-9]{1,10}$/.test(ext)?ext:''
 const shortHash=expectedHash.slice(0,8)
 for(let index=0;index<500;index++){
  const candidate=index===0?`${stem}${safeExt}`:`${stem} (${shortHash}${index>1?`-${index}`:''})${safeExt}`
  const info=await channelRemoteOp<{exists?:boolean;regular?:boolean;bytes?:number;sha256?:string}>(storage.hostId,remote,'copy-info',{path:candidate,sha256:true})
  if(info?.exists){
   if(info.regular&&Number(info.bytes)===data.byteLength&&info.sha256===expectedHash)return {name:candidate,reused:true}
   continue
  }
  await putChannelAssetBytes(storage,candidate,data,expectedHash)
  recordMigrationDelta(channelId,{kind:'file',assetId:candidate,relPath:candidate,data,sha256:expectedHash})
  return {name:candidate,reused:false}
 }
 throw Error('Could not allocate a unique filename in this remote channel folder')
}

async function writeChannelFile(channelId:string,target:{root:string;remote?:unknown},desiredName:string,data:Buffer,expectedHash=sha256Hex(data)):Promise<{name:string;reused:boolean}>{
 return withChannelWriteGuard(channelId,async()=>{
  if(target.remote)return writeChannelFileRemote(channelId,desiredName,data,expectedHash)
  const saved=writeChannelFileAtomic(target.root,desiredName,data,expectedHash)
  recordMigrationDelta(channelId,{kind:'file',assetId:saved.name,relPath:saved.name,data,sha256:expectedHash})
  return saved
 })
}

/**
 * Save channel post content (article Markdown, published images, and/or cloud documents)
 * directly into the channel's shared folder (`channel:<channelId>`) so it is immediately
 * visible and manageable inside Library (`Chats & Channels -> <Channel Name>`).
 */
export async function downloadChannelToFolder(args:Record<string,unknown>):Promise<ChannelDownloadResult>{
 requireAppAdministrator()
 for(const key of Object.keys(args)){
  if(args[key]!==undefined&&!['id','mediaId','fileId','mode'].includes(key)){
   throw Object.assign(Error('Unknown channel.download field: '+key),{code:'INVALID_CHANNEL_REQUEST',status:400})
  }
 }
 if(typeof args.id!=='string'||!args.id.trim()){
  throw Object.assign(Error('Provide a valid post ID'),{code:'INVALID_CHANNEL_REQUEST',status:400})
 }
 const mediaId=args.mediaId===undefined?undefined:String(args.mediaId).trim()
 const fileId=args.fileId===undefined?undefined:String(args.fileId).trim()
 const mode=(args.mode??'all') as 'all'|'media'|'article'
 if(!['all','media','article'].includes(mode)){
  throw Object.assign(Error('Choose all, media or article download mode'),{code:'INVALID_CHANNEL_REQUEST',status:400})
 }
 if(mediaId!==undefined&&!mediaId)throw Error('Provide a valid media ID')
 if(fileId!==undefined&&!fileId)throw Error('Provide a valid file ID')
 if(mediaId&&fileId)throw Error('Choose mediaId or fileId, not both')
 if((mediaId||fileId)&&args.mode!==undefined)throw Error('mode cannot be combined with mediaId or fileId')

 const post=getChannelPost(args.id.trim())
 const conversation='channel:'+post.channelId
 const workspace=workspaceForMember(conversation,undefined,true)
 const target=conversationFileEndpoint(conversation,'.',true)
 await target.validate?.('write',{path:'.'})

 const files:string[]=[]
 const pendingDocuments:ChannelFileStatus[]=[]
 let reusedCount=0

 const notifyLibrary=()=>{
  assetIndex.invalidate()
  invalidateLibraryOverview()
  sharedFilesChanged(conversation)
 }

 if(fileId){
  const status=await settleDocumentDownload(post.id,fileId)
  if(status.state==='failed')throw Error(status.error??'Channel document download failed')
  if(status.state==='completed'&&status.path)files.push(status.path)
  else pendingDocuments.push(status)
  notifyLibrary()
  return {
   channelId:post.channelId,
   conversation,
   postId:post.id,
   folderName:workspace.folderName,
   files,
   reusedCount,
   ...(pendingDocuments.length?{pendingDocuments}:{})
  }
 }

 const photos=post.media.filter(
  item=>item.id!==post.avatarMediaId&&!post.files?.some(doc=>doc.thumbnailMediaId===item.id)
 )

 if(mediaId){
  channelFileEndpoint({channelId:post.channelId,postId:post.id,mediaId})
  const mediaIndex=photos.findIndex(item=>item.id===mediaId)
  const media=mediaIndex>=0?photos[mediaIndex]:post.media.find(item=>item.id===mediaId)
  if(!media)throw Error('Channel media item is unavailable')
  const asset=await loadChannelAsset(media.id)
  const desired=mediaFileName(post,media,Math.max(0,mediaIndex),Math.max(1,photos.length))
  const saved=await writeChannelFile(post.channelId,target,desired,asset.data,media.sha256)
  files.push(saved.name)
  if(saved.reused)reusedCount++
  notifyLibrary()
  return {
   channelId:post.channelId,
   conversation,
   postId:post.id,
   folderName:workspace.folderName,
   files,
   reusedCount
  }
 }

 const savedPhotos:Array<{media:ChannelMedia;fileName:string}>=[]
 const savedDocNames:string[]=[]

 if(mode!=='article'){
  for(const [index,media] of photos.entries()){
   channelFileEndpoint({channelId:post.channelId,postId:post.id,mediaId:media.id})
   const asset=await loadChannelAsset(media.id)
   const desired=mediaFileName(post,media,index,photos.length)
   const saved=await writeChannelFile(post.channelId,target,desired,asset.data,media.sha256)
   savedPhotos.push({media,fileName:saved.name})
   files.push(saved.name)
   if(saved.reused)reusedCount++
  }
  for(const doc of post.files??[]){
   const status=await settleDocumentDownload(post.id,doc.id)
   if(status.state==='failed')throw Error(status.error??`Could not download ${doc.name}`)
   if(status.state==='completed'&&status.path){
    savedDocNames.push(status.path)
    files.push(status.path)
   }else{
    pendingDocuments.push(status)
   }
  }
 }

 const singleDocTitleOnly=Boolean(
  post.files?.length===1&&
  post.title?.trim()===post.files[0].name&&
  !post.body?.trim()
 )
 const hasArticleText=!singleDocTitleOnly&&Boolean(post.title?.trim()||post.body?.trim())
 const shouldWriteMarkdown=
  mode==='article'||
  (mode==='all'&&(hasArticleText||(!savedPhotos.length&&!savedDocNames.length&&!pendingDocuments.length)))

 if(shouldWriteMarkdown){
  const markdown=buildPostMarkdown(post,savedPhotos,savedDocNames)
  const bytes=Buffer.from(markdown,'utf8')
  const desiredMd=`${postBaseStem(post)}.md`
  const savedMd=await writeChannelFile(post.channelId,target,desiredMd,bytes)
  files.unshift(savedMd.name)
  if(savedMd.reused)reusedCount++
 }

 if(!files.length&&!pendingDocuments.length){
  throw Error('This channel post has no downloadable content')
 }

 notifyLibrary()
 return {
  channelId:post.channelId,
  conversation,
  postId:post.id,
  folderName:workspace.folderName,
  files,
  reusedCount,
  ...(pendingDocuments.length?{pendingDocuments}:{})
 }
}
