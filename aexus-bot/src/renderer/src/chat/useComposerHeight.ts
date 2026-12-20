import {useCallback,useLayoutEffect,useRef,type RefObject} from 'react'

/** Text can wrap after resizing or opening a panel even when the draft did not change. */
export function useComposerHeight(input:RefObject<HTMLTextAreaElement|null>,value:string,enabled=true,identity?:string,_animated=false){
  const prevValue=useRef(value),prevIdentity=useRef<string|undefined>(undefined),lastHeight=useRef(0)
  const resize=useCallback((force=false)=>{
    const el=input.current
    if(!enabled||!el)return
    const sameIdentity=prevIdentity.current===identity
    const previous=prevValue.current
    prevValue.current=value
    prevIdentity.current=identity
    // Fast path for single-line typing when content has no newline and did not shrink:
    // skip collapsing height to 'auto' unless text actually overflowed clientHeight.
    if(!force&&sameIdentity&&lastHeight.current>0&&!value.includes('\n')&&!previous.includes('\n')&&value.length>=previous.length){
      if(el.scrollHeight<=el.clientHeight+1)return
    }
    el.style.height='auto'
    const next=Math.min(el.scrollHeight,180)
    el.style.height=next+'px'
    lastHeight.current=next
  },[input,enabled,identity,value])
  useLayoutEffect(()=>{resize(false)},[value,identity,resize])
  useLayoutEffect(()=>{
    const el=input.current;if(!enabled||!el)return
    let width=el.clientWidth
    const observer=new ResizeObserver(()=>{if(el.clientWidth!==width){width=el.clientWidth;resize(true)}})
    observer.observe(el);return()=>observer.disconnect()
  },[input,enabled,identity,resize])
}
