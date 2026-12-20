import {useLayoutEffect,useRef,type RefObject} from 'react'
import {playMessageMotion} from './surfaceMotion'

type Box={left:number;top:number;width:number;height:number}

function measureBox(container:HTMLElement,target:HTMLElement):Box|null{
 if(container.offsetWidth===0||(target.offsetWidth===0&&target.offsetHeight===0))return null
 // Prefer layout-true offset coordinates relative to the positioned container:
 // immune to WAAPI FLIP transforms (e.g. category reorder / drop landing), :active scale,
 // CSS zoom, and horizontal scroll offsets.
 let left=0,top=0,node:HTMLElement|null=target
 while(node&&node!==container){
  left+=node.offsetLeft
  top+=node.offsetTop
  const parent=node.offsetParent as HTMLElement|null
  if(!parent)break
  if(parent!==container){left+=parent.clientLeft;top+=parent.clientTop}
  node=parent
 }
 if(node===container)return {left,top,width:target.offsetWidth,height:target.offsetHeight}
 const box=container.getBoundingClientRect(),rect=target.getBoundingClientRect(),zoom=box.width/container.offsetWidth||1
 return {
  left:(rect.left-box.left-container.clientLeft*zoom)/zoom+container.scrollLeft,
  top:(rect.top-box.top-container.clientTop*zoom)/zoom+container.scrollTop,
  width:target.offsetWidth||rect.width/zoom,
  height:target.offsetHeight||rect.height/zoom,
 }
}

/** One compositor-driven highlight follows selection without moving or cloning content. */
export function useSelectionMotion(root:RefObject<HTMLElement|null>,selector:string,identity:string){
 const selection=useRef(selector),measure=useRef<(animate:boolean)=>void>(()=>{})
 selection.current=selector
 useLayoutEffect(()=>{
  const element=root.current;if(!element)return
  const highlight=document.createElement('span');highlight.className='message-selection-glider';highlight.setAttribute('aria-hidden','true');highlight.inert=true;element.prepend(highlight);element.dataset.selectionMotion='true'
  let positioned=false,animation:Animation|undefined,lastBox:Box|null=null,lastWidth=-1,lastHeight=-1
  const observed=new Set<Element>(),boxCache=new Map<HTMLElement,Box>()
  const warmChildren=()=>{
   if(element.childElementCount>12||element.offsetWidth===0)return
   for(const child of element.children){
    if(child===highlight||!(child instanceof HTMLElement))continue
    const box=measureBox(element,child)
    if(box)boxCache.set(child,box)
   }
  }
  const observer=new ResizeObserver(()=>{
   if(element.offsetWidth===0)return
   boxCache.clear()
   measure.current(false)
   warmChildren()
  })
  const syncObserved=()=>{
   const skipChildren=element.childElementCount>12
   for(const node of observed){
    if(node!==element&&(skipChildren||node.parentElement!==element)){observer.unobserve(node);observed.delete(node)}
   }
   if(!observed.has(element)){observer.observe(element);observed.add(element)}
   if(skipChildren)return
   for(const child of element.children){
    if(child!==highlight&&!observed.has(child)){observer.observe(child);observed.add(child)}
   }
  }
  measure.current=animate=>{
   const target=element.querySelector<HTMLElement>(selection.current)
   if(!target){if(!highlight.hidden)highlight.hidden=true;positioned=false;lastBox=null;animation?.cancel();return}
   if(element.offsetWidth===0)return
   const cached=animate?boxCache.get(target):undefined
   const nextBox=cached??measureBox(element,target)
   if(!nextBox){
    if(!highlight.hidden)highlight.hidden=true
    positioned=false;lastBox=null;animation?.cancel();return
   }
   if(!cached)boxCache.set(target,nextBox)
   const nextTransform=`translate3d(${nextBox.left}px,${nextBox.top}px,0)`
   const unchanged=lastBox&&Math.abs(lastBox.left-nextBox.left)<0.5&&Math.abs(lastBox.top-nextBox.top)<0.5&&Math.abs(lastBox.width-nextBox.width)<0.5&&Math.abs(lastBox.height-nextBox.height)<0.5
   if(unchanged&&!highlight.hidden&&positioned)return
   let previousTransform=''
   if(animate&&positioned&&lastBox&&!element.hasAttribute('data-sorting')){
    if(animation?.playState==='running'){
     const computed=getComputedStyle(highlight).transform
     const matrix=computed&&computed!=='none'?new DOMMatrix(computed):null
     const curLeft=matrix?matrix.m41:lastBox.left
     const curTop=matrix?matrix.m42:lastBox.top
     const curW=matrix?lastBox.width*Math.abs(matrix.a||1):lastBox.width
     const curH=matrix?lastBox.height*Math.abs(matrix.d||1):lastBox.height
     previousTransform=`translate3d(${curLeft}px,${curTop}px,0) scale(${curW/nextBox.width||1},${curH/nextBox.height||1})`
    }else{
     previousTransform=`translate3d(${lastBox.left}px,${lastBox.top}px,0) scale(${lastBox.width/nextBox.width||1},${lastBox.height/nextBox.height||1})`
    }
   }
   animation?.cancel()
   if(highlight.hidden)highlight.hidden=false
   highlight.style.transform=nextTransform
   if(Math.abs(lastWidth-nextBox.width)>=0.5){highlight.style.width=nextBox.width+'px';lastWidth=nextBox.width}
   if(Math.abs(lastHeight-nextBox.height)>=0.5){highlight.style.height=nextBox.height+'px';lastHeight=nextBox.height}
   if(previousTransform)animation=playMessageMotion(highlight,[{transform:previousTransform},{transform:nextTransform}],210)
   positioned=true
   lastBox=nextBox
  }
  syncObserved()
  measure.current(false)
  warmChildren()
  const mutationObserver=new MutationObserver(()=>{boxCache.clear();syncObserved();measure.current(false);warmChildren()})
  mutationObserver.observe(element,{childList:true})
  let alive=true
  void document.fonts?.ready?.then(()=>{if(alive){boxCache.clear();measure.current(false);warmChildren()}})
  return()=>{alive=false;observer.disconnect();mutationObserver.disconnect();animation?.cancel();highlight.remove();delete element.dataset.selectionMotion;measure.current=()=>{}}
 },[root])
 useLayoutEffect(()=>{measure.current(true)},[identity,selector])
}
