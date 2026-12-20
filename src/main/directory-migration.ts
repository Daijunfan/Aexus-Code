import fs from 'node:fs/promises'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {directoryName,needsDirectoryName} from '../shared/directory-names'

export type DirectoryRename={from:string;to:string;inode:number;device:number}
export type DirectoryPlan={roots:string[];renames:DirectoryRename[]}
export type DirectoryAlias={from:string;to:string}
export {needsDirectoryName} from '../shared/directory-names'

function isValidRelativeAliasPath(value:unknown):value is string{
 return typeof value==='string'&&value.length>0&&!path.isAbsolute(value)&&!value.split('/').some(part=>!part||part==='.'||part==='..'||part.toLowerCase()==='.aexus-bot')
}

async function readExistingAliases(file:string):Promise<DirectoryAlias[]>{
 try{
  const raw=await fs.readFile(file,'utf8'),data=JSON.parse(raw)
  if(data?.version!==1||!Array.isArray(data.aliases))throw Error('Invalid directory migration metadata')
  const out:DirectoryAlias[]=[]
  for(const item of data.aliases){
   if(!isValidRelativeAliasPath(item?.from)||!isValidRelativeAliasPath(item?.to))throw Error('Directory migration path is outside its workspace')
   out.push({from:item.from,to:item.to})
  }
  return out
 }catch(error){
  if((error as NodeJS.ErrnoException).code==='ENOENT')return []
  throw error
 }
}

async function atomicWriteText(file:string,content:string):Promise<void>{
 const dir=path.dirname(file),tmp=path.join(dir,`.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
 await fs.mkdir(dir,{recursive:true})
 try{
  await fs.writeFile(tmp,content,{encoding:'utf8',mode:0o600})
  await fs.rename(tmp,file)
 }catch(error){
  try{await fs.unlink(tmp)}catch{}
  throw error
 }
}

/** Atomically merge and deduplicate relative directory aliases inside `<root>/.aexus-bot/directory-renames.json`. */
export async function mergeDirectoryRenameAliases(root:string,additions:readonly DirectoryAlias[]):Promise<DirectoryAlias[]>{
 const file=path.join(root,'.aexus-bot','directory-renames.json')
 const existing=await readExistingAliases(file)
 const rebaseTo=(target:string)=>{
  for(const add of additions){
   if(target===add.from)target=add.to
   else if(target.startsWith(add.from+'/'))target=add.to+target.slice(add.from.length)
  }
  return target
 }
 const byFrom=new Map<string,string>()
 for(const item of existing){
  const nextTo=rebaseTo(item.to)
  if(item.from!==nextTo)byFrom.set(item.from,nextTo)
 }
 for(const add of additions){
  if(!isValidRelativeAliasPath(add.from)||!isValidRelativeAliasPath(add.to))throw Error('Directory migration path is outside its workspace')
  if(add.from!==add.to)byFrom.set(add.from,add.to)
 }
 const merged=[...byFrom.entries()].map(([from,to])=>({from,to}))
 if(merged.length){
  await atomicWriteText(file,JSON.stringify({version:1,aliases:merged},null,2)+'\n')
 }
 return merged
}

async function rollbackRenameItem(item:DirectoryRename):Promise<void>{
 let canRestore=false
 try{
  const stat=await fs.lstat(item.from)
  if(stat.isSymbolicLink()){
   await fs.unlink(item.from)
   canRestore=true
  }
 }catch(error){
  if((error as NodeJS.ErrnoException).code==='ENOENT')canRestore=true
 }
 if(!canRestore)return
 try{await fs.rename(item.to,item.from)}catch{}
}

export async function planDirectoryNames(input:string[],preserved:string[]=[]):Promise<DirectoryPlan>{
 const roots:string[]=[]
 for(const value of input){try{const root=await fs.realpath(value);if(!roots.includes(root))roots.push(root)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}}
 const sources=roots.filter(root=>!roots.some(parent=>parent!==root&&root.startsWith(parent+path.sep))),directories:string[]=[]
 const walk=async(folder:string)=>{if(preserved.some(root=>folder===root||folder.startsWith(root+path.sep)))return;if(!preserved.some(root=>root.startsWith(folder+path.sep)))directories.push(folder);for(const entry of await fs.readdir(folder,{withFileTypes:true}))if(entry.isDirectory()&&entry.name.toLowerCase()!=='.aexus-bot'&&!entry.name.toLowerCase().startsWith('.agents-transfer-'))await walk(path.join(folder,entry.name))}
 for(const root of sources)await walk(root)
 const siblings=new Map<string,Set<string>>(),renames:DirectoryRename[]=[]
 for(const from of directories.sort((a,b)=>b.length-a.length)){
  const name=path.basename(from);if(!needsDirectoryName(name,from))continue
  const parent=path.dirname(from);let used=siblings.get(parent)
  if(!used){used=new Set((await fs.readdir(parent)).map(name=>process.platform==='linux'?name:name.toLowerCase()));siblings.set(parent,used)}
  const base=directoryName(name),fold=(name:string)=>process.platform==='linux'?name:name.toLowerCase();let next=base,index=0
  while(used.has(fold(next)))next=base+'-'+createHash('sha256').update(from).digest('hex').slice(0,8)+(index++?'-'+index:'')
  used.add(fold(next));const stat=await fs.lstat(from);renames.push({from,to:path.join(parent,next),inode:stat.ino,device:stat.dev})
 }
 return {roots,renames}
}

/** Rebase stored paths through a deepest-first rename plan, without touching logical identities. */
export function migratedPath(value:string,plan:DirectoryPlan){
 for(const item of plan.renames)if(value===item.from||value.startsWith(item.from+path.sep))value=item.to+value.slice(item.from.length)
 return value
}

export async function rollbackDirectoryNames(plan:DirectoryPlan){
 for(const item of [...plan.renames].reverse())await rollbackRenameItem(item)
}

export async function applyDirectoryNames(plan:DirectoryPlan,options?:{persistAliases?:boolean}){
 const completed:DirectoryRename[]=[]
 const savedAliasFiles=new Map<string,string|null>()
 const topRoots=plan.roots.filter(root=>!plan.roots.some(parent=>parent!==root&&root.startsWith(parent+path.sep)))
 if(options?.persistAliases){
  for(const root of topRoots){
   const aliasFile=path.join(root,'.aexus-bot','directory-renames.json')
   try{savedAliasFiles.set(root,await fs.readFile(aliasFile,'utf8'))}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')savedAliasFiles.set(root,null);else throw error}
  }
 }
 try{
  for(const item of plan.renames){
   const stat=await fs.lstat(item.from);if(!stat.isDirectory()||stat.isSymbolicLink()||stat.ino!==item.inode||stat.dev!==item.device)throw Error('Directory changed since migration preview: '+item.from)
   try{await fs.lstat(item.to);throw Error('Migration target already exists: '+item.to)}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
   await fs.rename(item.from,item.to)
   try{await fs.symlink(path.basename(item.to),item.from,'dir')}catch(error){try{await fs.rename(item.to,item.from)}catch{}throw error}
   completed.push(item)
  }
  if(options?.persistAliases){
   for(const root of topRoots){
    const nextRoot=migratedPath(root,plan)
    const rows=plan.renames
     .filter(item=>item.from.startsWith(root+path.sep))
     .map(item=>({from:path.relative(root,item.from).split(path.sep).join('/'),to:path.relative(nextRoot,migratedPath(item.from,plan)).split(path.sep).join('/')}))
    if(rows.length)await mergeDirectoryRenameAliases(nextRoot,rows)
   }
  }
  return {renamed:completed.length,paths:plan.roots.map(from=>({from,to:migratedPath(from,plan)}))}
 }catch(error){
  if(options?.persistAliases){
   for(const [root,prior]of savedAliasFiles){
    const currentFile=path.join(migratedPath(root,plan),'.aexus-bot','directory-renames.json')
    try{
     if(prior===null)await fs.rm(currentFile,{force:true})
     else await atomicWriteText(currentFile,prior)
    }catch{}
   }
  }
  for(const item of [...completed].reverse())await rollbackRenameItem(item)
  throw error
 }
}
