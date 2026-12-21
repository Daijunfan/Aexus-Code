import {objectSchema,nonemptySchema,booleanSchema,textSchema} from './api-schema.ts'
import type {MessageAttachment} from './message-attachments'
export const WORKSPACE_FILE_PREFIX='@workspace/'
export type ConversationWorkspace={conversation:string;name:string;root:string;folderName:string;storage?:import('./storage-folder').GroupStorage;members:{employeeId:string;name:string;directory?:string}[];memberDirectory?:string;memberPath?:string;personalWorkspace?:string;nativeAccess:boolean;policy:string}
function joinWorkspacePath(workspaceRoot:string,relativePath:string):string{
 if(!relativePath||relativePath.startsWith('/')||/^[A-Za-z]:[\\/]/.test(relativePath))return relativePath
 const sep=workspaceRoot.includes('\\')&&!workspaceRoot.includes('/')?'\\':'/'
 const cleanRoot=workspaceRoot.replace(/[\\/]+$/,'')
 const cleanRel=relativePath.replace(/^[\\/]+/,'').replace(/[\\/]/g,sep)
 return cleanRoot?cleanRoot+sep+cleanRel:cleanRel
}
function relativeWorkspacePath(file:MessageAttachment,workspaceRoot?:string):string{
 const stripRoot=(value:string)=>{
  if(!workspaceRoot)return value
  const cleanRoot=workspaceRoot.replace(/[\\/]+$/,'')
  if(cleanRoot&&(value.startsWith(cleanRoot+'/')||value.startsWith(cleanRoot+'\\')))return value.slice(cleanRoot.length+1)
  return value
 }
 if(file.workspacePath){
  const raw=file.workspacePath.startsWith(WORKSPACE_FILE_PREFIX)?file.workspacePath.slice(WORKSPACE_FILE_PREFIX.length):file.workspacePath
  return stripRoot(raw).replace(/^[\\/]+/,'')||file.name
 }
 if(file.path.startsWith(WORKSPACE_FILE_PREFIX))return file.path.slice(WORKSPACE_FILE_PREFIX.length)
 const stripped=stripRoot(file.path)
 if(!stripped.startsWith('@')&&!stripped.startsWith('/')&&!/^[A-Za-z]:[\\/]/.test(stripped))return stripped
 return file.name
}
function resolveWorkspacePath(file:MessageAttachment,relativePath:string,workspaceRoot?:string):string{
 if(file.hostWorkspacePath)return file.hostWorkspacePath
 if(workspaceRoot&&relativePath&&!relativePath.startsWith('@'))return joinWorkspacePath(workspaceRoot,relativePath)
 return file.workspacePath??file.path
}
export function sharedUploadNotice(text:string,attachments:MessageAttachment[]=[],workspaceRoot?:string){
 if(!attachments.length)return text
 const entries=attachments.map(file=>{
  const relativePath=relativeWorkspacePath(file,workspaceRoot)
  const workspacePath=resolveWorkspacePath(file,relativePath,workspaceRoot)
  return {name:file.name,path:file.path,kind:file.kind,mimeType:file.mimeType,bytes:file.bytes,relativePath,workspacePath}
 })
 return [text,'[User uploaded shared files]\n'+JSON.stringify(entries)+'\nThese files remain in this conversation folder. Inspect them through conversation.file when relevant; no file or image bytes were sent to your private chat. Use workspace.catalog to inspect your available workspaces and file permissions.'].filter(Boolean).join('\n\n')
}
export type AttachedWorkspaceNoticeInput={
 workspaceRoot?:string
 attachments:ReadonlyArray<MessageAttachment&{imageInputMode?:'native'|'workspace-path-only'|string}>
 mode?:string
}
export function buildAttachedWorkspaceNotice({workspaceRoot,attachments,mode}:AttachedWorkspaceNoticeInput):string{
 if(!attachments.length)return ''
 const entries=attachments.map(file=>{
  const relativePath=relativeWorkspacePath(file,workspaceRoot)
  const workspacePath=resolveWorkspacePath(file,relativePath,workspaceRoot)
  const imageInputMode=file.imageInputMode??(file.kind==='image'&&mode==='workspace-path-only'?'workspace-path-only':undefined)
  return {
   name:file.name,
   kind:file.kind,
   mimeType:file.mimeType,
   bytes:file.bytes,
   relativePath,
   workspacePath,
   ...(typeof file.width==='number'&&typeof file.height==='number'?{width:file.width,height:file.height}:{}),
   ...(imageInputMode?{imageInputMode}:{}),
  }
 })
 return '[User uploaded workspace attachments]\n'+JSON.stringify(entries)+'\nFiles are saved in this conversation workspace. Inspect or process them directly by workspacePath/relativePath; attaching a file never executes it.'
}
const conversation={type:'string',pattern:'^(group|channel):[a-zA-Z0-9_-]+$'},location=objectSchema({conversation,employee:nonemptySchema,path:nonemptySchema},['path'])
export const CONVERSATION_WORKSPACE_COMMANDS=[
 {cli:{positionals:['conversation']},name:'conversation.workspace',args:'CONVERSATION [--employee ID]',summary:'Read shared content paths and file rights. Groups have no per-employee folders; joining never changes the employee execution workspace. User/Secretary administer without joining.',gui:'Group / channel workspace',inputSchema:objectSchema({conversation,employee:nonemptySchema},['conversation'])},
 {cli:{},name:'conversation.workspaces',args:'[--employee ID]',summary:'List shared conversation content locations; these are not employee execution workspaces or per-member group folders',gui:'Shared content locations',inputSchema:objectSchema({employee:nonemptySchema})},
 {cli:{positionals:['conversation']},name:'conversation.file',args:'CONVERSATION --operation list|read|image|info|chunk|write|mkdir|move|trash|restore [--path PATH] [--to PATH] [--content TEXT] [--hash HASH] [--expected-version VERSION] [--create] [--hidden] [--offset N] [--id TRASH_ID]',summary:'Group members have equal shared-file rights including root and peer folder contents. No per-employee group folder is allocated. Core metadata stays protected; legacy channel members write only their own named subtree. info returns an opaque version for upload updates. Group moves preserve published attachment references; expectedVersion protects a rename against concurrent changes.',gui:'Shared file browser',inputSchema:objectSchema({conversation,operation:{enum:['list','read','image','info','chunk','write','mkdir','move','trash','restore']},path:textSchema,to:nonemptySchema,content:{type:'string',maxLength:4194304},hash:nonemptySchema,expectedVersion:nonemptySchema,create:booleanSchema,hidden:booleanSchema,offset:{type:'integer',minimum:0},id:nonemptySchema},['conversation','operation'])},
 {cli:{required:['from','to']},name:'conversation.copy',args:'--from JSON --to JSON',summary:'Copy shared files/folders between allowed shared locations and your personal workspace. Group shared content is equally writable by every member; source retained, destination never overwritten. Use conversation.upload with expectedVersion to replace an edited group file.',gui:'Shared workspace copy',inputSchema:objectSchema({from:location,to:location},['from','to'])},
 {cli:{positionals:['id']},name:'conversation.transfer',args:'ID [--cancel]',summary:'Read or cancel your shared-workspace copy; queued is not completed, and a restart does not replay copies',gui:'Shared workspace copy progress',inputSchema:objectSchema({id:nonemptySchema,cancel:booleanSchema},['id'])},
]
