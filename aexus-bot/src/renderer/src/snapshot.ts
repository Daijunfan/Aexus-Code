function isPlainObject(value:object):boolean {
  const proto=Object.getPrototypeOf(value)
  return proto===Object.prototype||proto===null
}

/** Reuse unchanged JSON branches after IPC; never mutate the authoritative response. */
export function retainEqual<T>(previous:T|undefined,next:T):T {
  if(Object.is(previous,next))return previous as T
  if(!previous||!next||typeof previous!=='object'||typeof next!=='object')return next
  if(Array.isArray(next)){
    if(!Array.isArray(previous))return next
    const len=next.length
    if(previous.length!==len){
      const values=new Array(len)
      for(let i=0;i<len;i++)values[i]=retainEqual(previous[i],next[i])
      return values as T
    }
    let copy:unknown[]|null=null
    for(let i=0;i<len;i++){
      const prevItem=previous[i]
      const retained=retainEqual(prevItem,next[i])
      if(copy!==null){
        copy[i]=retained
      }else if(!Object.is(retained,prevItem)){
        copy=previous.slice(0,i)
        copy.length=len
        copy[i]=retained
      }
    }
    return (copy??previous) as T
  }
  if(Array.isArray(previous)||!isPlainObject(previous)||!isPlainObject(next))return next
  const before=previous as Record<string,unknown>,after=next as Record<string,unknown>,keys=Object.keys(after),keyCount=keys.length
  let copy:Record<string,unknown>|null=null
  for(let i=0;i<keyCount;i++){
    const key=keys[i]
    const hasBefore=Object.hasOwn(before,key)
    const prevVal=hasBefore?before[key]:undefined
    const retained=retainEqual(prevVal,after[key])
    if(copy!==null){
      copy[key]=retained
    }else if(!hasBefore||!Object.is(retained,prevVal)){
      copy={}
      for(let j=0;j<i;j++){
        const k=keys[j]
        copy[k]=before[k]
      }
      copy[key]=retained
    }
  }
  if(copy!==null)return copy as T
  let beforeCount=0
  for(const key in before){
    if(Object.hasOwn(before,key))beforeCount++
  }
  if(beforeCount===keyCount)return previous as T
  const shrunk:Record<string,unknown>={}
  for(let i=0;i<keyCount;i++){
    const k=keys[i]
    shrunk[k]=before[k]
  }
  return shrunk as T
}

/** One in-flight refresh, one coalesced trailing refresh; callers await published state. */
export function createRefreshQueue(work:(configuration:boolean,conversation:boolean,status:boolean)=>Promise<void>){
  let running:Promise<void>|undefined,queued=false,configuration=false,conversation=false,status=false
  const start=():Promise<void>=>{
    running=Promise.resolve().then(async()=>{
      try{
        while(queued){
          const config=configuration,content=conversation,live=status
          queued=false;configuration=false;conversation=false;status=false
          await work(config,content,live)
        }
      }finally{
        running=undefined
        if(queued)void start().catch(()=>{})
      }
    })
    return running
  }
  return (full=true,detail=true,live=true):Promise<void>=>{
    queued=true;configuration ||= full;conversation ||= detail;status ||= live||detail
    return running??start()
  }
}
