import {useLayoutEffect,useRef,type RefObject} from 'react'
import {motionAllowed} from './surfaceMotion'

type MotionMessage={id:string;outgoing:boolean;text?:string}
type SendOrigin={box:DOMRect;text:string;time:number}

/** Only new, visible appends enter. Streaming, history loads and restores never replay. */
export function useMessageMotion({conversation,ready,items,transcript,composer,following}:{conversation?:string;ready:boolean;items:MotionMessage[];transcript:RefObject<HTMLDivElement|null>;composer:RefObject<HTMLTextAreaElement|null>;following:()=>boolean}){
 const previous=useRef<{conversation?:string;ids:string[]}|null>(null),origin=useRef<SendOrigin|null>(null)
 const running=useRef(new Set<Animation>()),pending=useRef(new Map<string,MotionMessage>()),frame=useRef(0)
 const current=useRef({following,transcript});current.current={following,transcript}
 const cancel=()=>{cancelAnimationFrame(frame.current);frame.current=0;pending.current.clear();for(const animation of running.current)animation.cancel();running.current.clear()}
 useLayoutEffect(()=>{
  if(!motionAllowed())return
  const last=previous.current
  if(ready&&last&&last.conversation===conversation&&last.ids.length===items.length&&last.ids.at(-1)===items.at(-1)?.id)return
  const ids=items.map(item=>item.id);previous.current=ready?{conversation,ids}:null
  if(!ready||!conversation||last?.conversation!==conversation){origin.current=null;cancel();return}
  const oldEnd=last.ids.at(-1),position=oldEnd?ids.indexOf(oldEnd):-1
  if(oldEnd&&position<0)return
  const seen=new Set(last.ids),added=items.slice(position+1).filter(item=>!seen.has(item.id))
  if(!added.length)return
  if(!motionAllowed()||!following()){origin.current=null;return}
  for(const item of added.slice(-6))pending.current.set(item.id,item)
  if(frame.current)return
  let attempts=0
  const enter=()=>{
   frame.current=0
   const el=current.current.transcript.current
   if(!el||!motionAllowed()||!current.current.following()){cancel();return}
   const bounds=el.getBoundingClientRect(),nodes=new Map([...el.querySelectorAll<HTMLElement>('[data-chat-item]')].map(node=>[node.dataset.chatItem,node]))
   for(const [id,item] of pending.current){
    const row=nodes.get(id),bubble=row?.querySelector<HTMLElement>(':scope > .bubble')??row
    if(!bubble)continue
    if(row?.classList.contains('message-hidden')||row?.classList.contains('group-message-withdrawn')){pending.current.delete(id);continue}
    const rect=bubble.getBoundingClientRect();if(rect.bottom<=bounds.top||rect.top>=bounds.bottom)continue
    pending.current.delete(id)
    const from=origin.current,isSend=!!(item.outgoing&&from&&Date.now()-from.time<3000&&item.text?.trim()===from.text),short=rect.height<240
    if(isSend)origin.current=null
    const x=isSend&&short?Math.max(-14,Math.min(14,from!.box.right-rect.right)):0,y=isSend&&short?Math.max(10,Math.min(30,from!.box.bottom-rect.bottom)):12
    const scale=isSend&&short?' scale(.972)':short?' scale(.988)':''
    const animation=bubble.animate([{transform:`translate3d(${x}px,${y}px,0)${scale}`,opacity:0,transformOrigin:item.outgoing?'bottom right':'bottom left'},{transform:'none',opacity:1}],{duration:isSend?250:235,easing:isSend?'cubic-bezier(.22,1.06,.36,1)':'cubic-bezier(.22,1,.36,1)'})
    running.current.add(animation);const cleanup=()=>running.current.delete(animation);animation.addEventListener('finish',cleanup,{once:true});animation.addEventListener('cancel',cleanup,{once:true})
    row!.dataset.messageArrival=isSend?'send':'incoming'
   }
   // Virtual rows may mount a frame after their parent commits and follows the append.
   if(pending.current.size&&++attempts<6)frame.current=requestAnimationFrame(enter);else pending.current.clear()
  }
  frame.current=requestAnimationFrame(enter)
 },[conversation,ready,items])
 return (text:string)=>{
  if(!motionAllowed())return()=>{}
  const box=composer.current?.closest('.composer-box,.group-compose-box')?.getBoundingClientRect(),ticket=box?{box,text:text.trim(),time:Date.now()}:null
  origin.current=ticket;return()=>{if(origin.current===ticket)origin.current=null}
 }
}
