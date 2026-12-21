import {formatAttachmentBytes} from './format/bytes'
export type MessageAttachment={path:string;name:string;bytes:number;mimeType:string;kind:'image'|'file';width?:number;height?:number;workspacePath?:string;hostWorkspacePath?:string}
export function attachmentPaths(value:unknown):string[]{
  if(value===undefined)return []
  if(!Array.isArray(value)||value.some(path=>typeof path!=='string'||!path))throw Error('Choose nonempty attachment paths')
  return [...new Set(value)]
}
export function fileMime(name:string){
  const extension=name.split('.').at(-1)?.toLowerCase()??''
  return ({png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',bmp:'image/bmp',avif:'image/avif',pdf:'application/pdf',txt:'text/plain',md:'text/markdown',csv:'text/csv',json:'application/json',zip:'application/zip',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',ogg:'audio/ogg',oga:'audio/ogg',opus:'audio/ogg',ogv:'video/ogg',flac:'audio/flac',aac:'audio/aac',weba:'audio/webm',mp3:'audio/mpeg',m4a:'audio/mp4',wav:'audio/wav',mp4:'video/mp4',mov:'video/quicktime',webm:'video/webm'} as Record<string,string>)[extension]??'application/octet-stream'
}
export function attachmentInfo(path:string,info:{exists?:boolean;directory?:boolean;regular?:boolean;symlink?:boolean;bytes?:number},kind:'image'|'file'='file',mimeType?:string,dimensions?:{width?:number;height?:number},extra?:{workspacePath?:string;hostWorkspacePath?:string}):MessageAttachment{
  if(!info.exists||info.directory||info.symlink||info.regular===false||!Number.isSafeInteger(info.bytes)||info.bytes!<0||info.bytes!>2*1024*1024*1024)throw Error('Choose a regular attachment file up to 2 GiB')
  const name=path.split(/[\\/]/).at(-1)!
  const hasDims=kind==='image'&&typeof dimensions?.width==='number'&&typeof dimensions?.height==='number'&&dimensions.width>0&&dimensions.height>0
  return {path,name,bytes:info.bytes!,kind,mimeType:mimeType??fileMime(name),...(hasDims?{width:dimensions!.width,height:dimensions!.height}:{}),...(extra?.workspacePath?{workspacePath:extra.workspacePath}:{}),...(extra?.hostWorkspacePath?{hostWorkspacePath:extra.hostWorkspacePath}:{})}
}
export const attachmentSize=formatAttachmentBytes
