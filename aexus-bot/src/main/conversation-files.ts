import {validateGroupDraftScope} from './group-collaboration'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {authorize,requestContext,requireAppAdministrator} from './authorization'
import {requireConversation} from './conversation-policy'
import type {ViewState} from '../shared/view'
import type {AssetPreview} from '../shared/asset-schema'
import {readChatMessages,groupMediaRoot} from './chat-groups'
import {conversationFileEndpoint,sharedFilesChanged,sharedFileIO,sharedRelativePath} from './conversation-workspaces'
import {workspaceFiles,type WorkspaceTrash} from './files'
import type {FileEndpoint} from './transfers'
import {employeeIndex} from './employee-index'
import {directoryPath,orderedDirectoryAliases} from './directory-aliases'
import {WORKSPACE_FILE_PREFIX} from '../shared/conversation-workspaces'
import {validateApiArguments} from './api-contract'
import type {SharedFile,SharedFilePage} from '../shared/conversation-files'
import type {ChatMessage} from '../shared/chat-groups'
import {fileMime,type MessageAttachment} from '../shared/message-attachments'

type FileStat={path:string;name:string;bytes:number;version:string;modifiedAt:number;regular:boolean;symlink?:boolean}
type Source={id:string;path:string;relative:string;file:MessageAttachment;message?:ChatMessage;sharedAt:number;references:number;external:boolean;stat?:FileStat;removed:WorkspaceTrash[]}
const hash=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,32)

function inventory(data:{entries:FileStat[];trash:WorkspaceTrash[]}){
 const removed=new Map<string,WorkspaceTrash[]>()
 for(const item of data.trash){
  const list=removed.get(item.path)
  if(list)list.push(item)
  else removed.set(item.path,[item])
 }
 return {active:new Map(data.entries.map(row=>[row.path,row])),removed}
}

/** A single request gets one inventory per storage root. Only visible messages
 * can introduce a legacy attachment or provide author and message references. */
async function catalog(conversation:string,filters:Record<string,any>={}){
 const scope=requireConversation(conversation)
 if(scope.kind!=='group')throw Error('Choose a group conversation')
 const external=!!scope.group?.bot,base=external?undefined:conversationFileEndpoint(conversation,'.')
 const shared=base?inventory(await sharedFileIO(base,'shared-list')):undefined
 const aliases=base&&!base.remote?orderedDirectoryAliases(base.root):[]
 const rows=new Map<string,Source>(),byPath=new Map<string,Source>()
 let media:ReturnType<typeof inventory>|undefined,mediaRoot:string|undefined
 function add(file:MessageAttachment,message?:ChatMessage){
  const workspace=file.path.startsWith(WORKSPACE_FILE_PREFIX)
  let relative=workspace?sharedRelativePath(file.path):file.path
  if(workspace&&aliases.length)relative=directoryPath(base!.root,relative,aliases)
  const key=(workspace?'workspace:':'attachment:')+relative
  let row=rows.get(key)
  if(!row){
   // Unreferenced files under the legacy media root must not enter the result.
   if(!workspace&&!external&&!media){
    mediaRoot=groupMediaRoot(scope.id)
    media=inventory(workspaceFiles(mediaRoot,'shared-list',{}))
   }
   const index=workspace?shared:media,removed=index?.removed.get(relative)??[]
   let stat=index?.active.get(relative)
   // The normal directory walk excludes dotfiles. Preserve legacy explicit references.
   if(!workspace&&mediaRoot&&!stat&&relative.split('/').some(part=>part.startsWith('.'))){
    const info=workspaceFiles(mediaRoot,'copy-info',{path:relative})
    if(info.regular)stat=info
   }
   row={id:hash(conversation+'\0'+key),file,path:file.path,relative,stat,removed,external,references:0,sharedAt:message?.createdAt??stat?.modifiedAt??removed[0]?.deletedAt??0}
   rows.set(key,row)
  }
  if(message){
   row.references++
   row.message=message
   row.file=file
   row.path=file.path
  }
  byPath.set(file.path,row)
 }
 for(const message of readChatMessages(scope.id)){
  if(message.deletedAt||!message.attachments?.length)continue
  if(filters.topicId&&(message.topicId??'general')!==filters.topicId)continue
  if(filters.authorId&&(message.author.kind==='operator'?'operator':message.author.employeeId)!==filters.authorId)continue
  if(filters.from!==undefined&&message.createdAt<filters.from||filters.to!==undefined&&message.createdAt>filters.to)continue
  for(const file of message.attachments)add(file,message)
 }
 if(shared){
  const include=(relative:string,name:string,bytes:number)=>{
   const mimeType=fileMime(name)
   add({path:WORKSPACE_FILE_PREFIX+relative,name,bytes,mimeType,kind:mimeType.startsWith('image/')?'image':'file'})
  }
  for(const entry of shared.active.values())include(entry.path,entry.name,entry.bytes)
  for(const [name,items]of shared.removed){
   const file=items.find(item=>!item.directory)
   if(file)include(name,path.posix.basename(name),file.bytes??0)
  }
 }
 requireConversation(conversation)
 return {scope,rows:[...rows.values()],byPath}
}

// File mutations always resolve a fresh endpoint and revalidate the binding and version.
function targetFile(conversation:string,source:Source):FileEndpoint{
 if(source.external)throw Error('File deletion is not supported by this native chat connector')
 if(source.path.startsWith(WORKSPACE_FILE_PREFIX))return conversationFileEndpoint(conversation,source.path)
 return {root:groupMediaRoot(conversation.slice(6)),path:source.path,validate:()=>{requireConversation(conversation)}}
}
function info(source:Source,conversation:string,trash?:WorkspaceTrash,actorNames?:Map<string,string>):SharedFile{
 const stat=source.stat,state=trash?'trashed':source.external?'external':stat?.regular?'available':source.removed.length?'trashed':'missing'
 return {id:source.id+(trash?'~'+trash.id:''),path:source.path,name:source.file.name,bytes:trash?.bytes??stat?.bytes??source.file.bytes,mimeType:source.file.mimeType,kind:source.file.kind,version:trash?.version??stat?.version??(source.external?hash(source.path):'missing'),state,referenceCount:source.references,...(source.message?{messageId:source.message.id,authorIdentity:source.message.author}:{}),author:source.message?.authorName??'',sharedAt:source.sharedAt,canTrash:state==='available'&&!stat?.symlink,canRestore:!!trash&&!trash.directory,...(state==='available'?{previewId:(source.path.startsWith('@workspace/')?conversation:'published:'+conversation)+'|'+encodeURIComponent(source.relative)}:{}),...(trash?{trashId:trash.id,deletedAt:trash.deletedAt,...(trash.by?{deletedBy:trash.by,...(trash.by.kind==='agent'&&actorNames?.get(trash.by.employeeId)?{deletedByName:actorNames.get(trash.by.employeeId)}:{})}:{})}:{})}
}
export async function listConversationFiles(args:Record<string,any>):Promise<SharedFilePage>{
 authorize('conversation.files',args);validateApiArguments('conversation.files',args);if(args.from!==undefined&&args.to!==undefined&&args.from>args.to)throw Error('Choose a valid date range');if(args.topicId)validateGroupDraftScope(args.conversation.slice(6),args.topicId)
 const names=args.state==='trash'?new Map([...employeeIndex()].map(([id,card])=>[id,card.title])):undefined,data=await catalog(args.conversation,args),list=data.rows.flatMap(source=>args.state==='trash'?source.removed.map(item=>info(source,args.conversation,item,names)):[info(source,args.conversation)]).filter(file=>file.state!=='trashed'||args.state==='trash').filter(file=>(!args.query||file.name.toLocaleLowerCase().includes(args.query.trim().toLocaleLowerCase()))&&(args.author===undefined||args.author==='all'||(args.author==='you'?file.authorIdentity?.kind==='operator':file.authorIdentity?.kind==='agent'))&&!( !file.messageId&&(args.topicId||args.authorId||args.from!==undefined&&file.sharedAt<args.from||args.to!==undefined&&file.sharedAt>args.to)))
 list.sort((a,b)=>args.sort==='name'?a.name.localeCompare(b.name)||a.id.localeCompare(b.id):args.sort==='size'?b.bytes-a.bytes||a.name.localeCompare(b.name):(b.deletedAt??b.sharedAt)-(a.deletedAt??a.sharedAt)||a.id.localeCompare(b.id))
 const offset=args.offset??0,limit=args.limit??40;return {files:list.slice(offset,offset+limit),total:list.length,totalBytes:list.reduce((n,file)=>n+file.bytes,0),nextOffset:offset+limit<list.length?offset+limit:null,readOnly:!!data.scope.group?.bot}
}
export async function sharedPdf(args:Record<string,any>,preview:(id:string)=>Promise<AssetPreview>){
 requireAppAdministrator()
 validateApiArguments('conversation.file-open',args)
 const {conversation,path,version}=args
 const {byPath,scope}=await catalog(conversation)
 const source=byPath.get(path)
 if(!source||source.external||!source.stat?.regular||source.stat.symlink||!/[.]pdf$/i.test(source.relative))throw Error('Choose a current shared PDF')
 if(source.stat.version!==version)throw Error('File changed; refresh before opening')
 const end=targetFile(conversation,source),assetRoot=path.startsWith(WORKSPACE_FILE_PREFIX)?conversation:'published:'+conversation
 const assetId=assetRoot+'|'+encodeURIComponent(end.path)
 const cover=await preview(assetId)
 if(cover.kind!=='image'||!cover.pageCount)throw Error(cover.reason||'Cannot open this PDF')
 const current=await sharedFileIO(end,'copy-info',{path:end.path})
 if(!current.regular||current.symlink||current.version!==version)throw Error('File changed; refresh before opening')
 const name=path.split('/').at(-1)!
 const document:NonNullable<ViewState['libraryDocument']>={id:source.id,assetId,assetRoot,path:end.path,version,title:name,name,bytes:current.bytes,pageCount:cover.pageCount,remote:!!end.remote}
 return {document,returnTo:{kind:'messages' as const,chatId:scope.id}}
}
export async function trashConversationFiles(args:Record<string,any>){
 authorize('conversation.file-trash',args);validateApiArguments('conversation.file-trash',args);const data=await catalog(args.conversation),keys=new Set<string>(),planned:{source:Source;end:FileEndpoint;version:string;existing?:WorkspaceTrash}[]=[]
 for(const target of args.files){
  const source=data.byPath.get(target.path);if(!source)throw Error('Choose a shared file from conversation.files');if(keys.has(source.id))throw Error('Choose each shared file only once');keys.add(source.id)
  const end=targetFile(args.conversation,source),current=await sharedFileIO(end,'copy-info',{path:end.path})
  if(current.exists){if(!current.regular||current.symlink)throw Error('Choose regular shared files');if(current.version!==target.version)throw Error('File changed; refresh before deleting')}
  else{const previous=source.removed.find(item=>item.version===target.version&&!item.directory);if(!previous)throw Error('File is no longer available; refresh the list');planned.push({source,end,version:target.version,existing:previous});continue}
  planned.push({source,end,version:target.version})
 }
 const moved=new Map<FileEndpoint,string>()
 try{for(const item of planned)if(!item.existing){const result=await sharedFileIO(item.end,'trash',{path:item.end.path,by:requestContext().principal,expectedVersion:item.version});moved.set(item.end,result.id)}}
 catch(error){let failed=false;for(const [end,id]of [...moved].reverse())try{await sharedFileIO(end,'restore',{id})}catch{failed=true};sharedFilesChanged(args.conversation);if(failed)throw Error('Some files remain recoverable in Trash. Refresh before trying again.');throw error}
 sharedFilesChanged(args.conversation);return {trashed:planned.map(item=>({path:item.source.path,trashId:item.existing?.id??moved.get(item.end)!})),count:planned.length}
}
export async function restoreConversationFiles(args:Record<string,any>){
 authorize('conversation.file-restore',args);validateApiArguments('conversation.file-restore',args);const data=await catalog(args.conversation),keys=new Set<string>(),planned:{source:Source;end:FileEndpoint;id:string;already:boolean}[]=[]
 for(const target of args.files){
  const source=data.byPath.get(target.path);if(!source||source.external)throw Error('Choose a recoverable shared group file');if(keys.has(source.id))throw Error('Several removed versions share the same filename. Restore one version at a time.');keys.add(source.id)
  const end=targetFile(args.conversation,source),receipt=await sharedFileIO(end,'trash-info',{id:target.trashId});if(receipt.path!==end.path||receipt.directory)throw Error('Trash receipt belongs to another file');if(!receipt.already&&!receipt.available)throw Error('Trash content is unavailable');if(!receipt.already&&receipt.originalExists)throw Error('A file already uses this name. It was not overwritten; the removed file remains in Trash.');planned.push({source,end,id:target.trashId,already:receipt.already})
 }
 const restored:typeof planned=[]
 try{for(const item of planned)if(!item.already){await sharedFileIO(item.end,'restore',{id:item.id,keepReceipt:true});restored.push(item)}}catch(error){let failed=false;for(const item of restored.reverse())try{await sharedFileIO(item.end,'restore-rollback',{id:item.id})}catch{failed=true};sharedFilesChanged(args.conversation);if(failed)throw Error('Some files were restored. Refresh to inspect their current locations before retrying.');throw error}
 sharedFilesChanged(args.conversation);return {restored:planned.map(item=>({path:item.source.path,trashId:item.id})),count:planned.length}
}
