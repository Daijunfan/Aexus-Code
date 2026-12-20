import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import {parentPort,workerData} from 'node:worker_threads'
import {DatabaseSync,type StatementSync} from 'node:sqlite'
import type {AssetOwner,AssetHost} from '../shared/asset-schema'
import {assetFileKind,assetNodeId} from '../shared/asset-presentation'
import {APP_HOME} from '../shared/core-paths'
import {assetIndexQuery} from './asset-index-query'
import {directoryPath,migrationLink} from './directory-aliases'

type Root={host?:AssetHost;id:string;root:string;remote?:boolean;readOnly?:boolean;key:string;owner:AssetOwner;members?:Record<string,string>;memberOwners?:Record<string,AssetOwner>}
type Binding={source:Root;prefix:string}
type PendingFileRow=[string,string,string,number,number,number,string,string,string]
type PendingDirRow=[string,string,number,number,number,number]
type PendingFolderRow=[string,string,string,number,number,number,string,string,string]

const ASSET_SCHEMA_VERSION=2
const MAX_CACHED_STATEMENTS=128
const BATCH_SIZE=500

// Skip heavyweight build/tooling trees during indexing.
const SKIP_DIRECTORIES=new Set(['.git','.aexus-bot','.margin-reader','.mininotion','node_modules','.venv','venv','__pycache__','target','.next','.cache','Pods','.gradle'])

const dbFile:string=workerData?.file??path.join(APP_HOME,'cache','asset-index.sqlite')
fsSync.mkdirSync(path.dirname(dbFile),{recursive:true,mode:0o700})
for(const target of [path.dirname(dbFile),dbFile,`${dbFile}-wal`,`${dbFile}-shm`]){
 try{
  if(fsSync.lstatSync(target).isSymbolicLink())throw Error('Refusing an asset index symlink')
 }catch(error){
  if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error
 }
}

const ASSET_PRAGMA_SQL=`
PRAGMA busy_timeout=5000;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA temp_store=MEMORY;
PRAGMA cache_size=-16000;
`

const ASSET_SCHEMA_SQL=`
CREATE TABLE IF NOT EXISTS root_meta(root TEXT PRIMARY KEY,owner_sig TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files(
 root TEXT NOT NULL,
 path TEXT NOT NULL,
 name TEXT NOT NULL,
 bytes INTEGER NOT NULL,
 modified REAL NOT NULL,
 hidden INTEGER NOT NULL,
 owner TEXT NOT NULL,
 kind TEXT NOT NULL DEFAULT 'other',
 search_lower TEXT NOT NULL DEFAULT '',
 PRIMARY KEY(root,path)
);
CREATE INDEX IF NOT EXISTS files_name ON files(name COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS files_root_kind ON files(root,kind);
CREATE INDEX IF NOT EXISTS files_modified ON files(modified DESC);
CREATE INDEX IF NOT EXISTS files_bytes ON files(bytes DESC);
CREATE TABLE IF NOT EXISTS directories(
 root TEXT NOT NULL,
 path TEXT NOT NULL,
 files INTEGER,
 visibleFiles INTEGER,
 folders INTEGER,
 visibleFolders INTEGER,
 PRIMARY KEY(root,path)
);
CREATE TABLE IF NOT EXISTS library_folders(
 root TEXT NOT NULL,
 path TEXT NOT NULL,
 name TEXT NOT NULL,
 bytes INTEGER NOT NULL,
 modified REAL NOT NULL,
 hidden INTEGER NOT NULL,
 owner TEXT NOT NULL,
 kind TEXT NOT NULL,
 search_lower TEXT NOT NULL DEFAULT '',
 PRIMARY KEY(root,path)
);
CREATE INDEX IF NOT EXISTS folders_name ON library_folders(name COLLATE NOCASE);
CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
 search_lower,
 content='files',
 content_rowid='rowid',
 tokenize='trigram case_sensitive 0'
);
CREATE TRIGGER IF NOT EXISTS files_ai AFTER INSERT ON files BEGIN
 INSERT INTO files_fts(rowid,search_lower) VALUES(new.rowid,new.search_lower);
END;
CREATE TRIGGER IF NOT EXISTS files_ad AFTER DELETE ON files BEGIN
 INSERT INTO files_fts(files_fts,rowid,search_lower) VALUES('delete',old.rowid,old.search_lower);
END;
CREATE TRIGGER IF NOT EXISTS files_au AFTER UPDATE ON files BEGIN
 INSERT INTO files_fts(files_fts,rowid,search_lower) VALUES('delete',old.rowid,old.search_lower);
 INSERT INTO files_fts(rowid,search_lower) VALUES(new.rowid,new.search_lower);
END;
CREATE VIRTUAL TABLE IF NOT EXISTS library_folders_fts USING fts5(
 search_lower,
 content='library_folders',
 content_rowid='rowid',
 tokenize='trigram case_sensitive 0'
);
CREATE TRIGGER IF NOT EXISTS folders_ai AFTER INSERT ON library_folders BEGIN
 INSERT INTO library_folders_fts(rowid,search_lower) VALUES(new.rowid,new.search_lower);
END;
CREATE TRIGGER IF NOT EXISTS folders_ad AFTER DELETE ON library_folders BEGIN
 INSERT INTO library_folders_fts(library_folders_fts,rowid,search_lower) VALUES('delete',old.rowid,old.search_lower);
END;
CREATE TRIGGER IF NOT EXISTS folders_au AFTER UPDATE ON library_folders BEGIN
 INSERT INTO library_folders_fts(library_folders_fts,rowid,search_lower) VALUES('delete',old.rowid,old.search_lower);
 INSERT INTO library_folders_fts(rowid,search_lower) VALUES(new.rowid,new.search_lower);
END;
PRAGMA user_version=${ASSET_SCHEMA_VERSION};
`

function initDatabase():DatabaseSync{
 let conn=new DatabaseSync(dbFile)
 try{fsSync.chmodSync(dbFile,0o600)}catch{}
 try{
  conn.exec(ASSET_PRAGMA_SQL)
  conn.exec('BEGIN IMMEDIATE')
  try{
   const ver=Number((conn.prepare('PRAGMA user_version').get() as {user_version:number}|undefined)?.user_version??0)
   if(ver!==ASSET_SCHEMA_VERSION){
    conn.exec(`
     DROP TRIGGER IF EXISTS files_ai;
     DROP TRIGGER IF EXISTS files_ad;
     DROP TRIGGER IF EXISTS files_au;
     DROP TRIGGER IF EXISTS folders_ai;
     DROP TRIGGER IF EXISTS folders_ad;
     DROP TRIGGER IF EXISTS folders_au;
     DROP TABLE IF EXISTS files_fts;
     DROP TABLE IF EXISTS library_folders_fts;
     DROP TABLE IF EXISTS files;
     DROP TABLE IF EXISTS directories;
     DROP TABLE IF EXISTS library_folders;
     DROP TABLE IF EXISTS root_meta;
    `)
   }
   conn.exec(ASSET_SCHEMA_SQL)
   conn.exec('COMMIT')
  }catch(txErr){
   try{conn.exec('ROLLBACK')}catch{}
   throw txErr
  }
 }catch{
  try{conn.close()}catch{}
  for(const suffix of ['','-wal','-shm'])fsSync.rmSync(dbFile+suffix,{force:true})
  conn=new DatabaseSync(dbFile)
  try{fsSync.chmodSync(dbFile,0o600)}catch{}
  conn.exec(ASSET_PRAGMA_SQL)
  conn.exec('BEGIN IMMEDIATE')
  conn.exec(ASSET_SCHEMA_SQL)
  conn.exec('COMMIT')
 }
 return conn
}

const db=initDatabase()
let dbClosed=false
const statements=new Map<string,StatementSync>()
function statement(sql:string):StatementSync{
 let stmt=statements.get(sql)
 if(!stmt){
  stmt=db.prepare(sql)
  if(statements.size>=MAX_CACHED_STATEMENTS){
   const oldest=statements.keys().next().value
   if(oldest!==undefined)statements.delete(oldest)
  }
  statements.set(sql,stmt)
 }
 return stmt
}

function runTx<T>(fn:()=>T):T{
 db.exec('BEGIN')
 try{
  const out=fn()
  db.exec('COMMIT')
  return out
 }catch(error){
  try{db.exec('ROLLBACK')}catch{}
  throw error
 }
}

const INSERT_FILE_SQL='INSERT OR REPLACE INTO files(root,path,name,bytes,modified,hidden,owner,kind,search_lower) VALUES(?,?,?,?,?,?,?,?,?)'
const INSERT_DIR_SQL='INSERT OR REPLACE INTO directories(root,path,files,visibleFiles,folders,visibleFolders) VALUES(?,?,?,?,?,?)'
const INSERT_FOLDER_SQL='INSERT OR REPLACE INTO library_folders(root,path,name,bytes,modified,hidden,owner,kind,search_lower) VALUES(?,?,?,?,?,?,?,?,?)'
const UPSERT_REMOTE_FILE_SQL='INSERT INTO files(root,path,name,bytes,modified,hidden,owner,kind,search_lower) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(root,path) DO UPDATE SET name=excluded.name,bytes=excluded.bytes,modified=excluded.modified,hidden=excluded.hidden,owner=excluded.owner,kind=excluded.kind,search_lower=excluded.search_lower WHERE files.bytes<>excluded.bytes OR files.modified<>excluded.modified OR files.hidden<>excluded.hidden OR files.owner<>excluded.owner OR files.name<>excluded.name OR files.kind<>excluded.kind OR files.search_lower<>excluded.search_lower'
const UPSERT_REMOTE_DIR_SQL='INSERT INTO directories(root,path,files,visibleFiles,folders,visibleFolders) VALUES(?,?,?,?,?,?) ON CONFLICT(root,path) DO UPDATE SET files=excluded.files,visibleFiles=excluded.visibleFiles,folders=excluded.folders,visibleFolders=excluded.visibleFolders WHERE directories.files IS NOT excluded.files OR directories.visibleFiles IS NOT excluded.visibleFiles OR directories.folders IS NOT excluded.folders OR directories.visibleFolders IS NOT excluded.visibleFolders'
const UPSERT_REMOTE_FOLDER_SQL='INSERT INTO library_folders(root,path,name,bytes,modified,hidden,owner,kind,search_lower) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(root,path) DO UPDATE SET name=excluded.name,bytes=excluded.bytes,modified=excluded.modified,hidden=excluded.hidden,owner=excluded.owner,kind=excluded.kind,search_lower=excluded.search_lower WHERE library_folders.modified<>excluded.modified OR library_folders.hidden<>excluded.hidden OR library_folders.owner<>excluded.owner OR library_folders.name<>excluded.name OR library_folders.search_lower<>excluded.search_lower'

type RemoteSyncTracker={
 token:string
 seenFiles:Set<string>
 seenDirs:Set<string>
 seenFolders:Set<string>
 explicitFolderMod:Map<string,number>
 derivedFolderMod:Map<string,number>
}
const remoteSyncTrackers=new Map<string,RemoteSyncTracker>()

let roots:Root[]=[],sources:Root[]=[],rootsByKey=new Map<string,Root[]>(),sourceById=new Map<string,Root>(),bindings=new Map<string,Binding>()
let generation=0,indexing=false,errors:string[]=[]
let ownerJsonCache=new WeakMap<AssetOwner,string>()
let lastScanStats={scannedFiles:0,writtenFiles:0,skippedFiles:0,deletedFiles:0}

const relative=(root:string,file:string)=>path.posix.relative(root.replaceAll('\\','/'),file.replaceAll('\\','/'))
const covers=(a:Root,b:Root)=>a.key===b.key&&(a.root===b.root||b.root.startsWith(a.root.replace(/\/$/,'')+'/'))
const owner=(root:Root,value:string)=>{
 const full=root.root.replace(/\/$/,'')+'/'+value
 const candidates=rootsByKey.get(root.key)??[]
 const matched=candidates.find(candidate=>full===candidate.root||full.startsWith(candidate.root.replace(/\/$/,'')+'/'))??root
 const member=matched.memberOwners?.[relative(matched.root,full).split('/')[0]]
 return member??matched.owner
}
const serializeOwner=(o:AssetOwner):string=>{
 let json=ownerJsonCache.get(o)
 if(!json){
  json=JSON.stringify(o)
  ownerJsonCache.set(o,json)
 }
 return json
}
const buildSearchLower=(name:string,relPath:string,ownerJson:string)=>`${name}\n${relPath}\n${ownerJson}`.toLowerCase()

function flushPendingBatch(
 token:number,
 pendingFiles:PendingFileRow[],
 pendingDirs:PendingDirRow[],
 pendingFolders:PendingFolderRow[],
):void{
 if(dbClosed||token!==generation)return
 if(!pendingFiles.length&&!pendingDirs.length&&!pendingFolders.length)return
 runTx(()=>{
  if(pendingFiles.length){
   const ins=statement(INSERT_FILE_SQL)
   for(const row of pendingFiles)ins.run(...row)
  }
  if(pendingDirs.length){
   const insDir=statement(INSERT_DIR_SQL)
   for(const row of pendingDirs)insDir.run(...row)
  }
  if(pendingFolders.length){
   const insFolder=statement(INSERT_FOLDER_SQL)
   for(const row of pendingFolders)insFolder.run(...row)
  }
 })
 pendingFiles.length=0
 pendingDirs.length=0
 pendingFolders.length=0
}

async function scan(
 root:Root,
 token:number,
 runStats:{scannedFiles:number;writtenFiles:number;skippedFiles:number;deletedFiles:number},
){
 if(dbClosed||token!==generation)return
 const ownerSig=JSON.stringify(
  (rootsByKey.get(root.key)??[root]).map(r=>({id:r.id,root:r.root,owner:r.owner,memberOwners:r.memberOwners})),
 )
 const priorMeta=statement('SELECT owner_sig FROM root_meta WHERE root=?').get(root.id) as {owner_sig:string}|undefined
 const ownerMatch=priorMeta?.owner_sig===ownerSig

 const existingFiles=new Map<string,{bytes:number;modified:number;hidden:number}>()
 for(const row of statement('SELECT path,bytes,modified,hidden FROM files WHERE root=?').all(root.id) as Array<{path:string;bytes:number;modified:number;hidden:number}>){
  existingFiles.set(row.path,{bytes:row.bytes,modified:row.modified,hidden:row.hidden})
 }
 const existingDirs=new Map<string,{files:number;visibleFiles:number;folders:number;visibleFolders:number}>()
 for(const row of statement('SELECT path,files,visibleFiles,folders,visibleFolders FROM directories WHERE root=?').all(root.id) as Array<{path:string;files:number;visibleFiles:number;folders:number;visibleFolders:number}>){
  existingDirs.set(row.path,{files:row.files,visibleFiles:row.visibleFiles,folders:row.folders,visibleFolders:row.visibleFolders})
 }
 const existingFolders=new Map<string,{modified:number;hidden:number}>()
 for(const row of statement('SELECT path,modified,hidden FROM library_folders WHERE root=?').all(root.id) as Array<{path:string;modified:number;hidden:number}>){
  existingFolders.set(row.path,{modified:row.modified,hidden:row.hidden})
 }

 const seenFiles=new Set<string>(),seenDirs=new Set<string>()
 const pendingFiles:PendingFileRow[]=[]
 const pendingDirs:PendingDirRow[]=[]
 const pendingFolders:PendingFolderRow[]=[]

 const maybeFlush=()=>{
  if(pendingFiles.length+pendingDirs.length+pendingFolders.length>=BATCH_SIZE){
   flushPendingBatch(token,pendingFiles,pendingDirs,pendingFolders)
  }
 }

 const queueDir=(dirPath:string,count:number,visible:number,folders:number,visibleFolders:number)=>{
  const priorDir=existingDirs.get(dirPath)
  if(
   !priorDir||
   priorDir.files!==count||
   priorDir.visibleFiles!==visible||
   priorDir.folders!==folders||
   priorDir.visibleFolders!==visibleFolders
  ){
   pendingDirs.push([root.id,dirPath,count,visible,folders,visibleFolders])
  }
 }

 const walk=async(value:string,hidden:boolean):Promise<[number,number]>=>{
  if(dbClosed||token!==generation)return [0,0]
  seenDirs.add(value)
  const filename=path.join(root.root,value);let entries
  try{
   entries=await fs.readdir(filename,{withFileTypes:true})
  }catch(error){
   if((error as NodeJS.ErrnoException).code!=='ENOENT')errors.push(root.owner.label+': '+(error as Error).message)
   queueDir(value,0,0,0,0)
   maybeFlush()
   return [0,0]
  }
  let count=0,visible=0,folders=0,visibleFolders=0
  for(const entry of entries){
   if(dbClosed||token!==generation)return [0,0]
   if(SKIP_DIRECTORIES.has(entry.name)||entry.name.startsWith('.agents-transfer-')||entry.isSymbolicLink())continue
   const child=[value,entry.name].filter(Boolean).join('/'),privateEntry=hidden||entry.name.startsWith('.')
   if(entry.isDirectory()){
    const [all,shown]=await walk(child,privateEntry)
    count+=all;visible+=shown;folders+=Number(all>0);visibleFolders+=Number(shown>0)
   }else if(entry.isFile()){
    try{
     const stat=await fs.lstat(path.join(root.root,child))
     if(dbClosed||token!==generation)return [0,0]
     seenFiles.add(child)
     runStats.scannedFiles++
     const hiddenNum=Number(privateEntry)
     const prior=existingFiles.get(child)
     if(ownerMatch&&prior&&prior.bytes===stat.size&&prior.modified===stat.mtimeMs&&prior.hidden===hiddenNum){
      runStats.skippedFiles++
     }else{
      const ownerJson=serializeOwner(owner(root,child))
      pendingFiles.push([
       root.id,
       child,
       entry.name,
       stat.size,
       stat.mtimeMs,
       hiddenNum,
       ownerJson,
       assetFileKind(entry.name),
       buildSearchLower(entry.name,child,ownerJson),
      ])
      runStats.writtenFiles++
      maybeFlush()
     }
     count++
     if(!privateEntry)visible++
    }catch(error){
     if((error as NodeJS.ErrnoException).code!=='ENOENT')errors.push(root.owner.label+': '+(error as Error).message)
    }
   }
  }
  queueDir(value,count,visible,folders,visibleFolders)
  if(value){
   try{
    const st=await fs.stat(filename)
    const hiddenNum=Number(hidden)
    const priorFolder=existingFolders.get(value)
    if(!(ownerMatch&&priorFolder&&priorFolder.modified===st.mtimeMs&&priorFolder.hidden===hiddenNum)){
     const folderName=path.basename(value)
     const ownerJson=serializeOwner(owner(root,value))
     pendingFolders.push([
      root.id,
      value,
      folderName,
      0,
      st.mtimeMs,
      hiddenNum,
      ownerJson,
      'folder',
      buildSearchLower(folderName,value,ownerJson),
     ])
    }
   }catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')errors.push(root.owner.label+': '+(error as Error).message)
   }
  }
  maybeFlush()
  return [count,visible]
 }

 await walk('',false)
 if(dbClosed||token!==generation)return

 const deletedFiles:string[]=[]
 for(const p of existingFiles.keys())if(!seenFiles.has(p))deletedFiles.push(p)
 const deletedDirs:string[]=[]
 for(const p of existingDirs.keys())if(!seenDirs.has(p))deletedDirs.push(p)
 const deletedFolders:string[]=[]
 for(const p of existingFolders.keys())if(!seenDirs.has(p))deletedFolders.push(p)

 if(
  pendingFiles.length||
  pendingDirs.length||
  pendingFolders.length||
  deletedFiles.length||
  deletedDirs.length||
  deletedFolders.length||
  !ownerMatch
 ){
  runTx(()=>{
   if(pendingFiles.length){
    const ins=statement(INSERT_FILE_SQL)
    for(const row of pendingFiles)ins.run(...row)
   }
   if(pendingDirs.length){
    const insDir=statement(INSERT_DIR_SQL)
    for(const row of pendingDirs)insDir.run(...row)
   }
   if(pendingFolders.length){
    const insFolder=statement(INSERT_FOLDER_SQL)
    for(const row of pendingFolders)insFolder.run(...row)
   }
   if(deletedFiles.length){
    const delFile=statement('DELETE FROM files WHERE root=? AND path=?')
    for(const p of deletedFiles)delFile.run(root.id,p)
    runStats.deletedFiles+=deletedFiles.length
   }
   if(deletedDirs.length){
    const delDir=statement('DELETE FROM directories WHERE root=? AND path=?')
    for(const p of deletedDirs)delDir.run(root.id,p)
   }
   if(deletedFolders.length){
    const delFolder=statement('DELETE FROM library_folders WHERE root=? AND path=?')
    for(const p of deletedFolders)delFolder.run(root.id,p)
   }
   if(!ownerMatch){
    statement('INSERT OR REPLACE INTO root_meta(root,owner_sig) VALUES(?,?)').run(root.id,ownerSig)
   }
  })
 }
}

function stats(id:string,value='',hidden=false){
 const binding=bindings.get(id);if(!binding)return {}
 const prefix=[binding.prefix,value==='.'?'':value].filter(Boolean).join('/')
 const row=statement('SELECT * FROM directories WHERE root=? AND path=?').get(binding.source.id,prefix) as any
 return row&&row.files!==null?{fileCount:hidden?row.files:row.visibleFiles,nonemptyFolders:hidden?row.folders:row.visibleFolders}:{}
}

parentPort!.on('message',async({id,operation,args})=>{
 try{
  if(operation==='close'){
   generation++
   indexing=false
   remoteSyncTrackers.clear()
   if(!dbClosed){
    dbClosed=true
    statements.clear()
    try{db.exec('PRAGMA wal_checkpoint(TRUNCATE)')}catch{}
    try{db.close()}catch{}
   }
   parentPort!.postMessage({id,result:{closed:true}})
   try{parentPort!.close()}catch{}
   return
  }
  if(dbClosed)throw Error('Asset index worker closed')

  let result:unknown
  if(operation==='configure'){
   roots=args.roots;sources=[];rootsByKey=new Map();sourceById=new Map();bindings=new Map();errors=[];ownerJsonCache=new WeakMap();remoteSyncTrackers.clear();const token=++generation
   for(const root of [...roots].sort((a,b)=>b.root.length-a.root.length)){const list=rootsByKey.get(root.key)??[];list.push(root);rootsByKey.set(root.key,list)}
   for(const root of [...roots].sort((a,b)=>a.root.length-b.root.length)){let source=sources.find(source=>covers(source,root));if(!source){source=root;sources.push(root);sourceById.set(root.id,root)}bindings.set(root.id,{source,prefix:relative(source.root,root.root)})}
   runTx(()=>{
    const activeSourceIds=new Set(sources.map(source=>source.id))
    for(const table of ['files','directories','library_folders','root_meta']){
     const existingRoots=statement(`SELECT DISTINCT root FROM ${table}`).all() as Array<{root:string}>
     const delRoot=statement(`DELETE FROM ${table} WHERE root=?`)
     for(const row of existingRoots)if(!activeSourceIds.has(row.root))delRoot.run(row.root)
    }
   })
   indexing=true;parentPort!.postMessage({id,result:{indexing:true,generation:token,remoteSources:sources.filter(root=>root.remote).map(root=>root.id)}})
   const localSources=sources.filter(root=>!root.remote)
   setImmediate(()=>{
    void (async()=>{
     const runStats={scannedFiles:0,writtenFiles:0,skippedFiles:0,deletedFiles:0}
     try{
      for(const root of localSources){if(dbClosed||token!==generation)return;await scan(root,token,runStats)}
     }catch(error){
      errors.push((error as Error).message)
     }finally{
      if(!dbClosed&&token===generation){
       lastScanStats=runStats
       indexing=false
       parentPort!.postMessage({event:'complete',generation:token,errors,lastScanStats})
      }
     }
    })()
   })
   return
  }else if(operation==='status'){
   result={indexing,errors,lastScanStats}
  }else if(operation==='stats'){
   result=args.nodes.map((node:any)=>{
    if(args.filters?.employee||args.filters?.conversation){
     const {where,values}=assetIndexQuery({...args.filters,hidden:args.hidden,scopes:[{id:node.location.asset,path:node.location.path}]},sources,bindings,{ftsTable:'files_fts'})
     const row=statement('SELECT COUNT(*) AS count FROM files'+where).get(...values) as any
     return {...node,fileCount:row.count,nonemptyFolders:undefined}
    }
    return {...node,...stats(node.location.asset,node.location.path,args.hidden)}
   })
  }else if(operation==='children'){
   const root=roots.find(root=>root.id===args.root);if(!root||root.remote)throw Error('Unknown local asset workspace')
   const base=await fs.realpath(root.root),folder=await fs.realpath(path.resolve(base,directoryPath(base,args.path??'.'))),part=path.relative(base,folder)
   if(part==='..'||part.startsWith('..'+path.sep)||path.isAbsolute(part))throw Error('Asset path is outside its workspace')
   let entries=(await fs.readdir(folder,{withFileTypes:true})).filter(entry=>(args.hidden||!entry.name.startsWith('.'))&&(args.hidden||!migrationLink(base,path.relative(base,path.join(folder,entry.name))))&&!['.aexus-bot','.margin-reader','.mininotion'].includes(entry.name)&&!entry.name.startsWith('.agents-transfer-')&&!args.exclude?.includes(path.relative(base,path.join(folder,entry.name)).split(path.sep).join('/'))).sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory())||a.name.localeCompare(b.name))
   let preloadedStats:Map<string,import('node:fs').Stats|undefined>|undefined
   if(args.sort==='modified'||args.sort==='size'){preloadedStats=new Map(await Promise.all(entries.map(async e=>[e.name,await fs.lstat(path.join(folder,e.name)).catch(()=>undefined)] as const)));entries.sort((a,b)=>Number(b.isDirectory())-Number(a.isDirectory())||(args.sort==='modified'?(preloadedStats!.get(b.name)?.mtimeMs??0)-(preloadedStats!.get(a.name)?.mtimeMs??0):(preloadedStats!.get(b.name)?.size??0)-(preloadedStats!.get(a.name)?.size??0))||a.name.localeCompare(b.name))}
   const selected=entries.slice(args.offset??0,(args.offset??0)+(args.limit??500))
   const page=(await Promise.all(selected.map(async entry=>{const file=path.join(folder,entry.name);try{const stat=preloadedStats?.get(entry.name)??await fs.lstat(file);return {name:entry.name,path:path.relative(base,file).split(path.sep).join('/'),directory:entry.isDirectory(),symlink:entry.isSymbolicLink(),bytes:stat.size,modifiedAt:stat.mtimeMs}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}}))).filter(Boolean)
   result={entries:page,total:entries.length,nextOffset:(args.offset??0)+selected.length<entries.length?(args.offset??0)+selected.length:null}
  }else if(operation==='remote'){
   const binding=bindings.get(args.root);if(!binding)throw Error('Remote workspace changed')
   const syncScopeKey=`${binding.source.id}\0${binding.prefix}`
   const syncToken=typeof args.syncToken==='string'?args.syncToken:''
   const isReset=Boolean(args.reset)||(!syncToken&&args.cursor===0)
   const isDone=typeof args.done==='boolean'
    ?args.done
    :(args.cursor===-1||args.nextCursor===-1||(args.nextCursor===null&&Object.prototype.hasOwnProperty.call(args,'nextCursor')))
   let tracker=remoteSyncTrackers.get(syncScopeKey)
   if(!tracker||isReset||(syncToken&&tracker.token!==syncToken)){
    tracker={
     token:syncToken,
     seenFiles:new Set<string>(),
     seenDirs:new Set<string>(),
     seenFolders:new Set<string>(),
     explicitFolderMod:new Map<string,number>(),
     derivedFolderMod:new Map<string,number>(),
    }
    remoteSyncTrackers.set(syncScopeKey,tracker)
   }
   const activeTracker=tracker
   const remoteEntries=Array.isArray(args.entries)?args.entries:[]
   const remoteDirs=Array.isArray(args.directories)?args.directories:[]
   const insFile=statement(UPSERT_REMOTE_FILE_SQL)
   const insDir=statement(UPSERT_REMOTE_DIR_SQL)
   const insFolder=statement(UPSERT_REMOTE_FOLDER_SQL)
   const updDerivedFolderMod=statement('UPDATE library_folders SET modified=? WHERE root=? AND path=? AND modified<>?')
   let deletedFiles=0,deletedDirectories=0,deletedFolders=0
   runTx(()=>{
    for(const entry of remoteEntries){
     if(!entry.symlink){
      const relPath=[binding.prefix,entry.path].filter(Boolean).join('/')
      if(!relPath)continue
      activeTracker.seenFiles.add(relPath)
      const rawFileMod=entry.modifiedAt??entry.modified??entry.mtimeMs
      const fileMod=typeof rawFileMod==='number'&&Number.isFinite(rawFileMod)?rawFileMod:0
      if(fileMod>0){
       const parts=relPath.split('/')
       for(let i=1;i<parts.length;i++){
        const anc=parts.slice(0,i).join('/')
        if(!binding.prefix||anc===binding.prefix||anc.startsWith(binding.prefix+'/')){
         const prevMod=activeTracker.derivedFolderMod.get(anc)??0
         if(fileMod>prevMod)activeTracker.derivedFolderMod.set(anc,fileMod)
        }
       }
      }
      const ownerJson=serializeOwner(owner(binding.source,relPath))
      insFile.run(
       binding.source.id,
       relPath,
       entry.name,
       entry.bytes,
       fileMod,
       Number(relPath.split('/').some((part:string)=>part.startsWith('.'))),
       ownerJson,
       assetFileKind(entry.name),
       buildSearchLower(entry.name,relPath,ownerJson),
      )
     }
    }
    for(const row of remoteDirs){
     const rawDirPath=row.path==='.'?'':String(row.path??'')
     const part=[binding.prefix,rawDirPath].filter(Boolean).join('/')
     activeTracker.seenDirs.add(part)
     insDir.run(binding.source.id,part,row.files,row.visibleFiles,row.folders,row.visibleFolders)
     if(part){
      activeTracker.seenFolders.add(part)
      const rawExplicit=row.modifiedAt??row.modified??row.mtimeMs
      const explicitMod=typeof rawExplicit==='number'&&Number.isFinite(rawExplicit)&&rawExplicit>0?rawExplicit:undefined
      if(explicitMod!==undefined)activeTracker.explicitFolderMod.set(part,explicitMod)
      const resolvedMod=explicitMod??activeTracker.derivedFolderMod.get(part)??0
      const folderName=part.split('/').at(-1)!
      const ownerJson=serializeOwner(owner(binding.source,part))
      insFolder.run(
       binding.source.id,
       part,
       folderName,
       0,
       resolvedMod,
       Number(part.split('/').some((p:string)=>p.startsWith('.'))),
       ownerJson,
       'folder',
       buildSearchLower(folderName,part,ownerJson),
      )
     }
    }
    for(const [folderPath,derivedMod] of activeTracker.derivedFolderMod.entries()){
     if(derivedMod>0&&activeTracker.seenFolders.has(folderPath)&&!activeTracker.explicitFolderMod.has(folderPath)){
      updDerivedFolderMod.run(derivedMod,binding.source.id,folderPath,derivedMod)
     }
    }
    if(isDone){
     const inScope=(p:string)=>!binding.prefix||p===binding.prefix||p.startsWith(binding.prefix+'/')
     const existingFileRows=statement('SELECT path FROM files WHERE root=?').all(binding.source.id) as Array<{path:string}>
     const delFile=statement('DELETE FROM files WHERE root=? AND path=?')
     for(const r of existingFileRows){
      if(inScope(r.path)&&!activeTracker.seenFiles.has(r.path)){
       delFile.run(binding.source.id,r.path)
       deletedFiles++
      }
     }
     const existingDirRows=statement('SELECT path FROM directories WHERE root=?').all(binding.source.id) as Array<{path:string}>
     const delDir=statement('DELETE FROM directories WHERE root=? AND path=?')
     for(const r of existingDirRows){
      if(inScope(r.path)&&!activeTracker.seenDirs.has(r.path)){
       delDir.run(binding.source.id,r.path)
       deletedDirectories++
      }
     }
     const existingFolderRows=statement('SELECT path FROM library_folders WHERE root=?').all(binding.source.id) as Array<{path:string}>
     const delFolder=statement('DELETE FROM library_folders WHERE root=? AND path=?')
     for(const r of existingFolderRows){
      if(inScope(r.path)&&!activeTracker.seenFolders.has(r.path)){
       delFolder.run(binding.source.id,r.path)
       deletedFolders++
      }
     }
    }
   })
   if(isDone)remoteSyncTrackers.delete(syncScopeKey)
   result={indexed:remoteEntries.length,deletedFiles,deletedDirectories,deletedFolders}
  }else if(operation==='search'){
   if(!sources.length){
    result={entries:[],total:0,offset:args.offset??0,indexing,errors}
   }else{
    let total:number
    let rawRows:any[]
    if(args.folders){
     const qFiles=assetIndexQuery(args,sources,bindings,{ftsTable:'files_fts'})
     const qFolders=assetIndexQuery(args,sources,bindings,{ftsTable:'library_folders_fts'})
     const cols='root,path,name,bytes,modified,hidden,owner,kind'
     const unionSql=`(SELECT ${cols} FROM files${qFiles.where} UNION ALL SELECT ${cols} FROM library_folders${qFolders.where})`
     const unionValues=[...qFiles.values,...qFolders.values]
     total=(statement(`SELECT COUNT(*) AS count FROM ${unionSql}`).get(...unionValues) as any).count
     rawRows=statement(`SELECT * FROM ${unionSql} ORDER BY ${qFiles.order} LIMIT ? OFFSET ?`).all(...unionValues,args.limit??100,args.offset??0) as any[]
    }else{
     const {where,values,order}=assetIndexQuery(args,sources,bindings,{ftsTable:'files_fts'})
     total=(statement('SELECT COUNT(*) AS count FROM files'+where).get(...values) as any).count
     rawRows=statement('SELECT root,path,name,bytes,modified,hidden,owner,kind FROM files'+where+' ORDER BY '+order+' LIMIT ? OFFSET ?').all(...values,args.limit??100,args.offset??0) as any[]
    }
    const entries=rawRows.flatMap(row=>{
     const source=sourceById.get(row.root)??sources.find(root=>root.id===row.root)
     if(!source)return []
     const full=source.root.replace(/\/$/,'')+'/'+row.path
     const candidates=rootsByKey.get(source.key)??[]
     const target=candidates.find(root=>full===root.root||full.startsWith(root.root.replace(/\/$/,'')+'/'))??source,value=relative(target.root,full)
     return [{_orderKey:[row.name.replace(/[A-Z]/g,(char:string)=>char.toLowerCase()),row.root,row.path],id:assetNodeId(target.id,value),name:row.name,kind:row.kind,directory:row.kind==='folder',host:target.host,locked:!!target.readOnly||row.kind==='folder'&&(!value||Object.hasOwn(target.members??{},value)),readOnly:!!target.readOnly,storage:source.remote?'remote':'local',bytes:row.bytes,modifiedAt:row.modified,owner:JSON.parse(row.owner),location:{asset:target.id,path:value}}]
    })
    result={entries,total,offset:args.offset??0,indexing,errors}
   }
  }else throw Error('Unknown asset index operation')
  parentPort!.postMessage({id,result})
 }catch(error){parentPort!.postMessage({id,error:(error as Error).message})}
})
