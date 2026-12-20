export type CoreEvent={channel:string;payload:any;clientId?:string}
const listeners=new Set<(event:CoreEvent)=>void>()
export function onCoreEvent(listener:(event:CoreEvent)=>void){listeners.add(listener);return()=>{listeners.delete(listener)}}
export function emitCoreEvent(event:CoreEvent){for(const listener of listeners)try{listener(event)}catch(error){console.error('Event subscriber failed:',(error as Error).message)}}

// Internal notifications are not forwarded to renderer or web clients.
type PostListener=(channelId:string,postId:string,title:string)=>void
const postListeners=new Set<PostListener>()
export function onNewChannelPost(listener:PostListener){
  postListeners.add(listener)
  return ()=>postListeners.delete(listener)
}
export function notifyNewChannelPost(channelId:string,postId:string,title:string){
  for(const fn of postListeners)try{fn(channelId,postId,title)}catch(error){console.error('Channel subscriber failed:',(error as Error).message)}
}
