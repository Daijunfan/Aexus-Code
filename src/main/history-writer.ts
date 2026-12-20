import fs from 'node:fs'
import {dirname} from 'node:path'
import {randomUUID} from 'node:crypto'
import {
  invalidateCachedJsonFile, isKnownValidJsonVersion, markValidJsonVersion,
  recordValidatedJsonWrite, registerFlushHook, scheduleBackgroundSync,
} from './atomic-file'
import {fileVersionAsync} from './read-cache'

type Revision = {generation:number; dirty:boolean; diskVer:string}
type History<T extends Revision> = {
  records: Map<string,T>
  file: (id:string)=>string
  serialize: (record:T)=>string
  writeSync: (id:string,record:T)=>void
  frozen?: (record:T)=>unknown
  generation: (id:string)=>number
  deleted: (id:string)=>boolean
  deletedSince: (id:string,generation:number)=>boolean
  cancelled?: (id:string)=>boolean
}

const discard=(file:string)=>fs.promises.rm(file,{force:true}).catch(()=>{})
const ensuredDirs=new Set<string>()
const registeredWriters=new Set<{flush:()=>Promise<void>;flushHistoryId:(id:string)=>Promise<void>}>()

async function lstatOrNullAsync(file:string):Promise<fs.BigIntStats|undefined>{
  try{
    return await fs.promises.lstat(file,{bigint:true})
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined
    throw error
  }
}

/** Flush a single entity ID across all registered history writers. */
export async function flushHistoryId(id:string):Promise<void>{
  await Promise.all([...registeredWriters].map(writer=>writer.flushHistoryId(id)))
}

/** Flush all pending dirty revisions across all registered history writers. */
export async function flushAll():Promise<void>{
  await Promise.all([...registeredWriters].map(writer=>writer.flush()))
}

/** One serialized write queue per ledger. Owners retain their data format and deletion policy. */
export function createHistoryWriter<T extends Revision>(history:History<T>){
  const {records,deleted,cancelled}=history
  const timers=new Map<string,ReturnType<typeof setTimeout>>()
  const inFlight=new Map<string,Promise<void>>()
  const inactive=(id:string)=>deleted(id)||cancelled?.(id)

  function cancel(id:string){
    clearTimeout(timers.get(id))
    timers.delete(id)
  }

  async function write(id:string,record:T){
    const file=history.file(id),dir=dirname(file),generation=record.generation
    const current=()=>history.generation(id)===generation&&!inactive(id)
    const temp=file+'.'+randomUUID()+'.tmp',old=file+'.previous',oldTemp=old+'.'+randomUUID()+'.tmp'
    if(!ensuredDirs.has(dir)){
      await fs.promises.mkdir(dir,{recursive:true,mode:0o700})
      ensuredDirs.add(dir)
    }
    const preStat=await lstatOrNullAsync(file)
    if(preStat?.isSymbolicLink())throw Error('Refusing a state-file symlink')
    if(!current())return
    const contents=history.serialize(record)
    try{
      try{
        await fs.promises.writeFile(temp,contents,{encoding:'utf8',flag:'wx',mode:0o600})
      }catch(error){
        if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error
        ensuredDirs.delete(dir)
        await fs.promises.mkdir(dir,{recursive:true,mode:0o700})
        ensuredDirs.add(dir)
        await fs.promises.writeFile(temp,contents,{encoding:'utf8',flag:'wx',mode:0o600})
      }
      if(!current())return
      const postWriteStat=await lstatOrNullAsync(file)
      if(postWriteStat?.isSymbolicLink())throw Error('Refusing a state-file symlink')
      const version=postWriteStat?await fileVersionAsync(file):'missing',existed=version!=='missing'
      let backedUp=false
      if(existed){
        let valid=(record.diskVer!=='missing'&&record.diskVer===version)||isKnownValidJsonVersion(file,version)
        if(!valid){
          try{
            JSON.parse(await fs.promises.readFile(file,'utf8'))
            markValidJsonVersion(file,version)
            valid=true
          }catch{ /* A corrupt file must not replace a recoverable previous revision. */ }
          if(!current())return
        }
        if(valid){
          try{await fs.promises.link(file,oldTemp)}
          catch{await fs.promises.copyFile(file,oldTemp,fs.constants.COPYFILE_EXCL)}
          if(!current())return
          await fs.promises.rename(oldTemp,old)
          backedUp=true
        }
      }
      if(!current())return
      await fs.promises.rename(temp,file)
      const asyncDiskVer=await fileVersionAsync(file)
      const latest=records.get(id)
      if(!current()){
        // A deletion, cancellation or synchronous save can land while rename is in flight.
        invalidateCachedJsonFile(file)
        if(deleted(id)||(cancelled?.(id)&&!existed)||
           (history.deletedSince(id,generation)&&(!latest||latest.dirty))){
          await discard(file)
          await discard(old)
        }else if(cancelled?.(id)){
          if(backedUp)await fs.promises.rename(old,file)
        }else if(latest&&(latest.dirty||asyncDiskVer!==latest.diskVer)){
          latest.dirty=true
          schedule(id)
        }
        return
      }
      scheduleBackgroundSync(file)
      recordValidatedJsonWrite(file,asyncDiskVer,contents,history.frozen?.(record))
      if(latest){
        latest.diskVer=asyncDiskVer
        if(latest===record)latest.dirty=false
      }
    }finally{
      await Promise.all([discard(temp),discard(oldTemp)])
    }
  }

  function enqueue(id:string,immediate=false){
    const previous=inFlight.get(id)??Promise.resolve()
    const task=previous.catch(()=>{}).then(async()=>{
      while(!inactive(id)){
        const record=records.get(id)
        if(!record?.dirty||record.generation!==history.generation(id))return
        await write(id,record)
        if(!immediate&&timers.has(id))return
      }
    }).finally(()=>{if(inFlight.get(id)===task)inFlight.delete(id)})
    inFlight.set(id,task)
    return task
  }

  function schedule(id:string,delay=16){
    if(timers.has(id))return
    const timer=setTimeout(()=>{
      timers.delete(id)
      void enqueue(id).catch(error=>console.error('[History save]',id,error.message))
    },delay)
    timer.unref()
    timers.set(id,timer)
  }

  function remove(id:string){
    cancel(id)
    const file=history.file(id),old=file+'.previous'
    invalidateCachedJsonFile(file)
    fs.rmSync(file,{force:true})
    fs.rmSync(old,{force:true})
    const current=inFlight.get(id)
    if(!current)return
    const cleanup=current.catch(()=>{}).then(async()=>{
      if(deleted(id)){
        invalidateCachedJsonFile(file)
        await discard(file)
        await discard(old)
      }
    }).finally(()=>{if(inFlight.get(id)===cleanup)inFlight.delete(id)})
    inFlight.set(id,cleanup)
  }

  async function flushTarget(id:string){
    for(;;){
      cancel(id)
      const record=records.get(id)
      if(record?.dirty&&!inactive(id)&&record.generation===history.generation(id)&&!inFlight.has(id)){
        enqueue(id,true)
      }
      const pending=inFlight.get(id)
      if(!pending){
        if(!timers.has(id))return
        continue
      }
      await pending
    }
  }

  async function flush(){
    for(;;){
      for(const id of timers.keys())cancel(id)
      for(const [id,record] of records){
        if(record.dirty&&!inactive(id)&&record.generation===history.generation(id)&&!inFlight.has(id))enqueue(id,true)
      }
      if(!inFlight.size)return
      // Reject on a persistent I/O failure instead of requeueing the same revision forever.
      await Promise.all(inFlight.values())
    }
  }

  function flushSync(target?:string){
    if(target===undefined){
      for(const id of timers.keys())cancel(id)
      // A sync commit can replace its entry and move it to the end of the map.
      for(const id of [...records.keys()])flushSync(id)
      return
    }
    cancel(target)
    const record=records.get(target)
    if(record?.dirty&&!inactive(target))history.writeSync(target,record)
  }

  function flushIfIdle(id:string){
    if(!inFlight.has(id))flushSync(id)
  }

  registerFlushHook(flushSync)
  const writer={timers,inFlight,cancel,enqueue,schedule,remove,flush,flushAll:flush,flushHistoryId:flushTarget,flushSync,flushIfIdle}
  registeredWriters.add(writer)
  return writer
}
