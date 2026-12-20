import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {ReadCache,fileVersion,fileVersionFromLstat} from './read-cache'

const validatedJson=new ReadCache<true>(4096,256*1024)
type CachedJsonRecord={rawText?:string;parsed?:unknown;bytes:number;validators:WeakSet<Function>}
// Keep small ledgers across a full inbox scan while retaining the existing byte budget.
const parsedJsonCache=new ReadCache<CachedJsonRecord>(2048,48*1024*1024)
const textSize=(text:string)=>Buffer.byteLength(text)
const defaultValid=()=>true

export function deepFreeze<T>(value:T):T{
  if(!value||typeof value!=='object'||Object.isFrozen(value))return value
  Object.freeze(value)
  if(Array.isArray(value)){
    for(let i=0;i<value.length;i++)deepFreeze(value[i])
  }else{
    for(const key of Object.keys(value))deepFreeze((value as Record<string,unknown>)[key])
  }
  return value
}

const pendingAsyncFsync=new Map<string,ReturnType<typeof setTimeout>>()
const flushHooks=new Set<()=>void>()
const invalidationHooks=new Set<(file:string)=>void>()

/** Register a synchronous pre-shutdown flush hook for coalesced in-memory writers. */
export function registerFlushHook(fn:()=>void):()=>void{
  flushHooks.add(fn)
  return ()=>{flushHooks.delete(fn)}
}

/** Register an invalidation listener invoked whenever a cached JSON file is invalidated. */
export function registerJsonInvalidationHook(fn:(file:string)=>void):()=>void{
  invalidationHooks.add(fn)
  return ()=>{invalidationHooks.delete(fn)}
}

export function scheduleBackgroundSync(file:string):void{
  if(pendingAsyncFsync.has(file))return
  const timer=setTimeout(()=>{
    pendingAsyncFsync.delete(file)
    fs.promises
      .open(file,'r')
      .then(async handle=>{
        try{await handle.datasync()}finally{await handle.close()}
      })
      .catch(()=>{})
  },350)
  timer.unref?.()
  pendingAsyncFsync.set(file,timer)
}

export function clearBackgroundSync(file:string):void{
  const timer=pendingAsyncFsync.get(file)
  if(timer){clearTimeout(timer);pendingAsyncFsync.delete(file)}
}

/** Evict cached JSON parse/validation state and pending datasync for a removed or rolled-back file. */
export function invalidateCachedJsonFile(file:string):void{
  clearBackgroundSync(file)
  validatedJson.delete(file)
  parsedJsonCache.delete(file)
  const prev=`${file}.previous`
  clearBackgroundSync(prev)
  validatedJson.delete(prev)
  parsedJsonCache.delete(prev)
  for(const hook of invalidationHooks){
    try{hook(file)}catch{}
  }
}

/** Flush any pending coalesced writes and background datasync operations synchronously before shutdown. */
export function flushBackgroundSyncsSync():void{
  for(const hook of flushHooks){
    try{hook()}catch(error){console.error('[Atomic flush hook]',error)}
  }
  for(const [file,timer] of [...pendingAsyncFsync.entries()]){
    clearTimeout(timer)
    pendingAsyncFsync.delete(file)
    try{
      const fd=fs.openSync(file,'r')
      try{fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
    }catch{
      /* File may have been removed or rotated cleanly before shutdown. */
    }
  }
}

/** Atomically persist UTF-8 text or binary bytes without replacing symlinks or leaving torn writes. */
export function atomicWrite(
  file: string,
  content: string | Buffer | Uint8Array,
  options: { mode?: number; dirMode?: number; fsync?: boolean | 'background'; allowSymlink?: boolean } = {},
) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: options.dirMode ?? 0o700 })
  if (!options.allowSymlink && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw Error('Refusing to overwrite symlink: ' + file)
  }
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    const fd = fs.openSync(temp, 'wx', options.mode ?? 0o600)
    try {
      if (typeof content === 'string') fs.writeFileSync(fd, content, 'utf8')
      else fs.writeFileSync(fd, content)
      if (options.fsync !== false && options.fsync !== 'background') {
        clearBackgroundSync(file)
        fs.fsyncSync(fd)
      }
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, file)
    if (options.fsync === 'background') scheduleBackgroundSync(file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

/**
 * Persist pre-serialized JSON text atomically with zero structuredClone / deepFreeze on write.
 * Materialization in parsedJsonCache is deferred lazily until a read actually requests it.
 */
export function atomicWriteSerializedJson(
  file:string,
  contentsWithNewline:string,
  previous=false,
  sync:boolean|'background'=true,
  preparsedFrozen?:unknown,
):string{
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
  const initialStat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false})
  if(initialStat?.isSymbolicLink())throw Error('Refusing a state-file symlink')
  const temp=file+'.'+randomUUID()+'.tmp',old=file+'.previous',oldTemp=previous&&initialStat?old+'.'+randomUUID()+'.tmp':''
  try{
    const fd=fs.openSync(temp,'wx',0o600)
    try{
      fs.writeFileSync(fd,contentsWithNewline,'utf8')
      if(sync===true){
        clearBackgroundSync(file)
        fs.fsyncSync(fd)
      }
    }finally{fs.closeSync(fd)}
    if(previous&&initialStat){
      const oldVer=fileVersionFromLstat(file,initialStat)
      if(!isKnownValidJsonVersion(file,oldVer)){
        const current=fs.readFileSync(file,'utf8')
        JSON.parse(current)
        validatedJson.set(file,oldVer,true,1)
      }
      try{fs.linkSync(file,oldTemp)}catch{fs.copyFileSync(file,oldTemp,fs.constants.COPYFILE_EXCL)}
      fs.renameSync(oldTemp,old)
    }
    fs.renameSync(temp,file)
    if(sync==='background')scheduleBackgroundSync(file)
    const newVer=fileVersion(file)
    const bytes=textSize(contentsWithNewline)
    validatedJson.set(file,newVer,true,1)
    if(preparsedFrozen!==undefined){
      parsedJsonCache.set(file,newVer,{parsed:preparsedFrozen,bytes,validators:new WeakSet()},bytes)
    }else{
      parsedJsonCache.set(file,newVer,{rawText:contentsWithNewline,parsed:undefined,bytes,validators:new WeakSet()},bytes)
    }
    return newVer
  }finally{
    fs.rmSync(temp,{force:true})
    if(oldTemp)fs.rmSync(oldTemp,{force:true})
  }
}

/** Record an async atomic JSON write's resulting version in validation & lazy-parse caches. */
export function recordValidatedJsonWrite(file:string,newVer:string,contentsWithNewline:string,preparsedFrozen?:unknown):void{
  if(newVer==='missing')return
  const bytes=textSize(contentsWithNewline)
  validatedJson.set(file,newVer,true,1)
  if(preparsedFrozen!==undefined){
    parsedJsonCache.set(file,newVer,{parsed:preparsedFrozen,bytes,validators:new WeakSet()},bytes)
  }else{
    parsedJsonCache.set(file,newVer,{rawText:contentsWithNewline,parsed:undefined,bytes,validators:new WeakSet()},bytes)
  }
}

/** Check whether `(file, ver)` is already known to contain valid JSON without reading bytes. */
export function isKnownValidJsonVersion(file:string,ver:string):boolean{
  return validatedJson.has(file,ver)||parsedJsonCache.has(file,ver)
}

/** Mark `(file, ver)` as validated JSON. */
export function markValidJsonVersion(file:string,ver:string):void{
  if(ver!=='missing')validatedJson.set(file,ver,true,1)
}

/** Never overwrite a live state file. The previous inode remains recoverable. */
export function atomicJson(file:string,value:unknown,previous=false,sync:boolean|'background'=true){
  const text=JSON.stringify(value)
  if(text===undefined)throw Error('Cannot persist undefined JSON')
  atomicWriteSerializedJson(file,text+'\n',previous,sync)
}

function readCachedEntry<T>(file:string,missing:()=>T,valid:(value:unknown)=>boolean):{hit:true;parsed:T}|{hit:false;value:T}{
  const ver=fileVersion(file)
  if(ver==='missing')return {hit:false,value:missing()}
  try{
    const entry=parsedJsonCache.get(
      file,
      ver,
      ()=>{
        const text=fs.readFileSync(file,'utf8')
        const parsed=deepFreeze(JSON.parse(text))
        validatedJson.set(file,ver,true,1)
        return {parsed,bytes:Buffer.byteLength(text),validators:new WeakSet()}
      },
      item=>item.bytes,
    )
    if(entry.parsed===undefined){
      entry.parsed=deepFreeze(JSON.parse(entry.rawText!))
      entry.rawText=undefined
    }
    if(!entry.validators.has(valid)){
      if(!valid(entry.parsed))throw Error('Invalid data shape')
      entry.validators.add(valid)
    }
    return {hit:true,parsed:entry.parsed as T}
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return {hit:false,value:missing()}
    throw Object.assign(Error('State file is corrupt; it was not replaced: '+file+(fs.existsSync(file+'.previous')?'. A previous copy is available at '+file+'.previous':'')),{code:'STATE_CORRUPT'})
  }
}

export function readJson<T>(file:string,missing:()=>T,valid:(value:unknown)=>boolean=defaultValid):T{
  const result=readCachedEntry(file,missing,valid)
  return result.hit?structuredClone(result.parsed):result.value
}

export function readJsonImmutable<T>(file:string,missing:()=>T,valid:(value:unknown)=>boolean=defaultValid):T{
  const result=readCachedEntry(file,missing,valid)
  return result.hit?result.parsed:deepFreeze(result.value)
}
