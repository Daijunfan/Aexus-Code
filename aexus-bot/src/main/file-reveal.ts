import {lstatSync,statSync} from 'node:fs'
import {workspacePath} from './files'
import {requestContext} from './request-context'
import type {FileEndpoint} from './transfers'

let reveal:((path:string)=>void)|undefined
let openLocal:((path:string)=>Promise<string>|string)|undefined
export function setFileRevealer(value:(path:string)=>void){reveal=value}
export function setFileOpener(value:(path:string)=>Promise<string>|string){openLocal=value}
/** Resolve and authorize in Core before asking the local desktop to reveal a path. */
export async function revealWorkspaceFile(endpoint:FileEndpoint){
 if(requestContext().clientId?.startsWith('web-'))throw Error('The browser cannot open Finder on this device. Download a file, then use the browser downloads list to show it in Finder.')
 if(endpoint.remote)throw Error('This item is on a remote host. Download the file, or copy the folder to Shared, then open the local copy in Finder.')
 await endpoint.validate?.('copy-info',{path:endpoint.path})
 const file=workspacePath(endpoint.root,endpoint.path)
 statSync(file)
 if(!reveal)throw Error('Open the desktop app on the Core host to reveal this item in its file manager.')
 reveal(file)
 return {path:file,revealed:true}
}
/** Resolve and authorize in Core before directly opening a local Core-host file in the OS default app. */
export async function openLocalWorkspaceFile(endpoint:FileEndpoint){
 if(requestContext().clientId?.startsWith('web-'))throw Error('The browser cannot open local apps directly. Download the file instead.')
 if(endpoint.remote)throw Error('This file is on a remote cloud host. Download it first before opening.')
 await endpoint.validate?.('copy-info',{path:endpoint.path})
 const file=workspacePath(endpoint.root,endpoint.path)
 const st=lstatSync(file)
 if(st.isSymbolicLink()||!st.isFile())throw Error('Choose a regular local file to open.')
 if(!openLocal)throw Error('Open the desktop app on the Core host to open local files directly.')
 const err=await openLocal(file)
 if(err)throw Error(err)
 return {path:file,opened:true}
}
