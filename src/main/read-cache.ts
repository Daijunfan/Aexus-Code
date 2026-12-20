import fs from 'node:fs'

const stampStat=(stat:fs.BigIntStats)=>`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`

export function fileVersionFromLstat(file:string,stat:fs.BigIntStats|undefined):string {
  if(!stat)return 'missing'
  if(!stat.isSymbolicLink())return stampStat(stat)
  const target=fs.statSync(file,{bigint:true,throwIfNoEntry:false})
  return target?stampStat(stat)+':'+stampStat(target):'missing'
}

/** Detect replacement, in-place edits, removals and retargeted symlinks without reading bytes. */
export function fileVersion(file:string):string {
  return fileVersionFromLstat(file,fs.lstatSync(file,{bigint:true,throwIfNoEntry:false}))
}

export async function fileVersionAsync(file:string):Promise<string> {
  let stat:fs.BigIntStats
  try{
    stat=await fs.promises.lstat(file,{bigint:true})
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return 'missing'
    throw error
  }
  if(!stat.isSymbolicLink())return stampStat(stat)
  try{
    const target=await fs.promises.stat(file,{bigint:true})
    return stampStat(stat)+':'+stampStat(target)
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return 'missing'
    throw error
  }
}

/** Bounded derived data only. Callers must recheck authorization before consulting a cache. */
export class ReadCache<T> {
  private entries=new Map<string,{version:unknown;value:T;bytes:number}>()
  private bytes=0
  constructor(private maxEntries:number,private maxBytes:number){}
  has(key:string,version:unknown):boolean {
    const old=this.entries.get(key)
    return !!old&&old.version===version
  }
  delete(key:string):boolean {
    const old=this.entries.get(key)
    if(!old)return false
    this.entries.delete(key)
    this.bytes-=old.bytes
    return true
  }
  clear():void {
    this.entries.clear()
    this.bytes=0
  }
  set(key:string,version:unknown,value:T,bytes:number):void {
    this.delete(key)
    if(bytes<=this.maxBytes){
      this.entries.set(key,{version,value,bytes});this.bytes+=bytes
      while(this.entries.size>this.maxEntries||this.bytes>this.maxBytes)this.delete(this.entries.keys().next().value!)
    }
  }
  get(key:string,version:unknown,load:()=>T,size:(value:T)=>number):T {
    const old=this.entries.get(key)
    if(old&&old.version===version){
      this.entries.delete(key)
      this.entries.set(key,old)
      return old.value
    }
    if(old)this.delete(key)
    const value=load()
    this.set(key,version,value,size(value))
    return value
  }
}
const textCache=new ReadCache<string>(128,16*1024*1024)
export const readSourceText=(file:string)=>textCache.get(file,fileVersion(file),()=>fs.readFileSync(file,'utf8'),text=>Buffer.byteLength(text))
