import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync,type SQLInputValue,type StatementSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {APP_HOME} from '../shared/core-paths'
import type {MessengerMessage,MessagePreferences} from '../shared/messenger'

export type PublicMessage=Omit<MessengerMessage,'conversationTitle'|'preferences'>
export type MessageSource={id:string;version:string;read:()=>PublicMessage[]}
export type IndexUpdate=Pick<MessageSource,'id'|'version'>&{rows:PublicMessage[]}
export type MessageSyncStats={
 sourcesSynced:number
 tokenizedRows:number
 upsertedRows:number
 reorderedRows:number
 skippedRows:number
 deletedRows:number
}

const directory=path.join(APP_HOME,'cache'),file=path.join(directory,'message-index.sqlite')
const INDEX_SCHEMA_VERSION=3
const CJK_CHAR_RE=/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
const CJK_RUN_RE=/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/g
const WORD_RUN_RE=/[a-z0-9_]+/g

let lastSyncStats:MessageSyncStats={
 sourcesSynced:0,
 tokenizedRows:0,
 upsertedRows:0,
 reorderedRows:0,
 skippedRows:0,
 deletedRows:0,
}

export function getLastMessageSyncStats():MessageSyncStats{
 return {...lastSyncStats}
}

/**
 * Hybrid tokenizer for CJK unigrams/bigrams + lowercase normalized Latin/digit words.
 * Enables sub-millisecond FTS5 index hits on high-frequency 1-char & 2-char Chinese queries
 * (e.g. "算力", "财报", "芯片", "周报") as well as case-insensitive English queries.
 */
export function tokenizeHybridSearchText(input:string):string{
 const lower=input.toLocaleLowerCase()
 const tokens:string[]=[]
 for(const match of lower.matchAll(CJK_RUN_RE)){
  const chars=Array.from(match[0])
  for(let i=0;i<chars.length;i++){
   tokens.push(chars[i])
   if(i+1<chars.length)tokens.push(chars[i]+chars[i+1])
  }
 }
 for(const match of lower.matchAll(WORD_RUN_RE)){
  tokens.push(match[0])
 }
 return tokens.join(' ')
}

/** Extract deterministic FTS5 query tokens for hybrid CJK/Latin candidate narrowing. */
export function buildHybridQueryTerms(queryLower:string):string[]{
 const terms:string[]=[]
 const seen=new Set<string>()
 const add=(token:string)=>{if(token&&!seen.has(token)){seen.add(token);terms.push(token)}}
 for(const match of queryLower.matchAll(CJK_RUN_RE)){
  const chars=Array.from(match[0])
  if(chars.length===1){
   add(chars[0])
  }else{
   for(let i=0;i+1<chars.length;i++)add(chars[i]+chars[i+1])
  }
 }
 return terms
}

const persistentSchema=`PRAGMA journal_mode=WAL;PRAGMA synchronous=NORMAL;PRAGMA temp_store=MEMORY;PRAGMA busy_timeout=3000;PRAGMA foreign_keys=ON;PRAGMA secure_delete=ON;
CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,version TEXT NOT NULL,hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS messages(source TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,id TEXT NOT NULL,ordinal INTEGER NOT NULL,tie INTEGER NOT NULL,created INTEGER NOT NULL,author TEXT,media INTEGER NOT NULL,audio INTEGER NOT NULL,files INTEGER NOT NULL,links INTEGER NOT NULL,search TEXT NOT NULL,tokens TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(source,id));
CREATE TABLE IF NOT EXISTS images(source TEXT NOT NULL,id TEXT NOT NULL,path TEXT NOT NULL,position INTEGER NOT NULL,PRIMARY KEY(source,id,path),FOREIGN KEY(source,id) REFERENCES messages(source,id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS messages_order ON messages(source,created DESC,tie);
CREATE VIRTUAL TABLE IF NOT EXISTS message_text_tok USING fts5(tokens,content='messages',content_rowid='rowid',tokenize='unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS message_text_tri USING fts5(search,content='messages',content_rowid='rowid',tokenize='trigram case_sensitive 0');
CREATE TRIGGER IF NOT EXISTS message_insert AFTER INSERT ON messages BEGIN
 INSERT INTO message_text_tok(rowid,tokens) VALUES(new.rowid,new.tokens);
 INSERT INTO message_text_tri(rowid,search) VALUES(new.rowid,new.search);
END;
CREATE TRIGGER IF NOT EXISTS message_delete AFTER DELETE ON messages BEGIN
 INSERT INTO message_text_tok(message_text_tok,rowid,tokens) VALUES('delete',old.rowid,old.tokens);
 INSERT INTO message_text_tri(message_text_tri,rowid,search) VALUES('delete',old.rowid,old.search);
END;
CREATE TRIGGER IF NOT EXISTS message_update AFTER UPDATE OF search,tokens ON messages WHEN new.search<>old.search OR new.tokens<>old.tokens BEGIN
 INSERT INTO message_text_tok(message_text_tok,rowid,tokens) VALUES('delete',old.rowid,old.tokens);
 INSERT INTO message_text_tri(message_text_tri,rowid,search) VALUES('delete',old.rowid,old.search);
 INSERT INTO message_text_tok(rowid,tokens) VALUES(new.rowid,new.tokens);
 INSERT INTO message_text_tri(rowid,search) VALUES(new.rowid,new.search);
END;
PRAGMA user_version=${INDEX_SCHEMA_VERSION};`

const tempSchema=`
CREATE TEMP TABLE IF NOT EXISTS allowed(source TEXT PRIMARY KEY,rank INTEGER NOT NULL);
CREATE TEMP TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY,saved INTEGER NOT NULL,pinned INTEGER NOT NULL,hidden INTEGER NOT NULL);
CREATE TEMP TABLE IF NOT EXISTS ephemeral_sources(id TEXT PRIMARY KEY,version TEXT NOT NULL,hash TEXT NOT NULL);
CREATE TEMP TABLE IF NOT EXISTS ephemeral_messages(source TEXT NOT NULL,id TEXT NOT NULL,ordinal INTEGER NOT NULL,tie INTEGER NOT NULL,created INTEGER NOT NULL,author TEXT,media INTEGER NOT NULL,audio INTEGER NOT NULL,files INTEGER NOT NULL,links INTEGER NOT NULL,search TEXT NOT NULL,tokens TEXT NOT NULL,body TEXT NOT NULL,UNIQUE(source,id));
CREATE TEMP TABLE IF NOT EXISTS ephemeral_images(source TEXT NOT NULL,id TEXT NOT NULL,path TEXT NOT NULL,position INTEGER NOT NULL,PRIMARY KEY(source,id,path));
CREATE INDEX IF NOT EXISTS temp.ephemeral_messages_order ON ephemeral_messages(source,created DESC,tie);
`

/** Ephemeral channel feeds stay strictly in RAM TEMP tables so unsaved news never touches Mac disk. */
const isEphemeralSource=(id:string)=>id.startsWith('channel:')

let connection:DatabaseSync|undefined
let persistentMode=false
const statements=new Map<string,StatementSync>()
let scopeKey='',preferencesKey=''

function assertNotSymlink(target:string){
 try{
  if(fs.lstatSync(target).isSymbolicLink())throw Error('Message index cannot use a symlink')
 }catch(error){
  if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error
 }
}

type MigratedEphemeralSnapshot={
 sources:Array<{id:string;version:string;hash:string}>
 messages:Array<{
  source:string
  id:string
  ordinal:number
  tie:number
  created:number
  author:string|null
  media:number
  audio:number
  files:number
  links:number
  search:string
  tokens:string
  body:string
 }>
 images:Array<{source:string;id:string;path:string;position:number}>
 allowed:Array<{source:string;rank:number}>
 preferences:Array<{key:string;saved:number;pinned:number;hidden:number}>
 scopeKey:string
 preferencesKey:string
}

function open(requirePersistent=false){
 if(connection&&(persistentMode||!requirePersistent))return connection
 let migrated:MigratedEphemeralSnapshot|undefined
 if(connection&&!persistentMode&&requirePersistent){
  // Upgrade from ephemeral RAM-only connection to real persistent WAL on first durable source
  // while preserving in-RAM temp.ephemeral_* channel search/gallery rows.
  const prev=connection
  migrated={
   sources:prev.prepare('SELECT id,version,hash FROM temp.ephemeral_sources').all() as MigratedEphemeralSnapshot['sources'],
   messages:prev.prepare('SELECT source,id,ordinal,tie,created,author,media,audio,files,links,search,tokens,body FROM temp.ephemeral_messages').all() as MigratedEphemeralSnapshot['messages'],
   images:prev.prepare('SELECT source,id,path,position FROM temp.ephemeral_images').all() as MigratedEphemeralSnapshot['images'],
   allowed:prev.prepare('SELECT source,rank FROM temp.allowed').all() as MigratedEphemeralSnapshot['allowed'],
   preferences:prev.prepare('SELECT key,saved,pinned,hidden FROM temp.preferences').all() as MigratedEphemeralSnapshot['preferences'],
   scopeKey,
   preferencesKey,
  }
  connection=undefined;statements.clear();scopeKey='';preferencesKey=''
  prev.close()
 }
 if(requirePersistent||fs.existsSync(file)){
  fs.mkdirSync(directory,{recursive:true,mode:0o700})
  for(const target of [directory,file,file+'-wal',file+'-shm'])assertNotSymlink(target)
  const create=()=>{const db=new DatabaseSync(file);try{fs.chmodSync(file,0o600)}catch{}return db}
  let db=create()
  try{
   const version=Number(db.prepare('PRAGMA user_version').get()!.user_version)
   if(version!==0&&version!==INDEX_SCHEMA_VERSION)throw Object.assign(Error('Obsolete message index'),{errcode:26})
   db.exec(persistentSchema)
  }catch(error){
   db.close()
   if(![11,26].includes((error as {errcode?:number}).errcode??0))throw error
   for(const suffix of ['','-wal','-shm'])fs.rmSync(file+suffix,{force:true})
   db=create()
   db.exec(persistentSchema)
  }
  db.exec(tempSchema)
  if(migrated){
   db.exec('BEGIN')
   try{
    if(migrated.sources.length){
     const insSrc=db.prepare('INSERT OR REPLACE INTO temp.ephemeral_sources(id,version,hash) VALUES(?,?,?)')
     for(const r of migrated.sources)insSrc.run(r.id,r.version,r.hash)
    }
    if(migrated.messages.length){
     const insMsg=db.prepare('INSERT OR REPLACE INTO temp.ephemeral_messages(source,id,ordinal,tie,created,author,media,audio,files,links,search,tokens,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
     for(const r of migrated.messages){
      insMsg.run(r.source,r.id,r.ordinal,r.tie,r.created,r.author,r.media,r.audio,r.files,r.links,r.search,r.tokens,r.body)
     }
    }
    if(migrated.images.length){
     const insImg=db.prepare('INSERT OR REPLACE INTO temp.ephemeral_images(source,id,path,position) VALUES(?,?,?,?)')
     for(const r of migrated.images)insImg.run(r.source,r.id,r.path,r.position)
    }
    if(migrated.allowed.length){
     const insAllowed=db.prepare('INSERT OR REPLACE INTO temp.allowed(source,rank) VALUES(?,?)')
     for(const r of migrated.allowed)insAllowed.run(r.source,r.rank)
    }
    if(migrated.preferences.length){
     const insPref=db.prepare('INSERT OR REPLACE INTO temp.preferences(key,saved,pinned,hidden) VALUES(?,?,?,?)')
     for(const r of migrated.preferences)insPref.run(r.key,r.saved,r.pinned,r.hidden)
    }
    db.exec('COMMIT')
    scopeKey=migrated.scopeKey
    preferencesKey=migrated.preferencesKey
   }catch(error){
    try{db.exec('ROLLBACK')}catch{}
    db.close()
    throw error
   }
  }
  connection=db;persistentMode=true;return db
 }
 // Pure ephemeral channel-only session before any durable conversation is indexed: keep zero disk footprint.
 const db=new DatabaseSync(':memory:')
 db.exec('PRAGMA temp_store=MEMORY;')
 db.exec(persistentSchema)
 db.exec(tempSchema)
 connection=db;persistentMode=false;return db
}

function statement(sql:string,requirePersistent=false){
 const db=open(requirePersistent)
 let value=statements.get(sql)
 if(!value){value=db.prepare(sql);if(statements.size>=96)statements.delete(statements.keys().next().value!);statements.set(sql,value)}
 return value
}

function transaction<T>(work:()=>T,requirePersistent=false){
 const db=open(requirePersistent)
 db.exec('BEGIN')
 try{const value=work();db.exec('COMMIT');return value}catch(error){db.exec('ROLLBACK');throw error}
}

export function closeMessageIndex(){
 const conn=connection
 connection=undefined;persistentMode=false;statements.clear();scopeKey='';preferencesKey=''
 if(!conn)return
 try{conn.exec('PRAGMA wal_checkpoint(TRUNCATE)')}catch{}
 try{conn.close()}catch{}
}
export function messageIndexPath(){return file}

export function removeIndexedConversation(id:string){
 if(!connection&&!fs.existsSync(file))return
 try{
  if(isEphemeralSource(id)){
   if(!connection)return
   statement('DELETE FROM temp.ephemeral_sources WHERE id=?').run(id)
   statement('DELETE FROM temp.ephemeral_messages WHERE source=?').run(id)
   statement('DELETE FROM temp.ephemeral_images WHERE source=?').run(id)
  }else{
   statement('DELETE FROM sources WHERE id=?',true).run(id)
  }
 }catch(error){console.error('[Message index invalidation]',(error as Error).message)}
}

/** Only caller-authorized public projections enter the disposable, rebuildable index. */
export function syncMessageIndex(sources:MessageSource[],preferences?:Record<string,MessagePreferences>){
 const hasDurable=sources.some(source=>!isEphemeralSource(source.id))
 const stats:MessageSyncStats={
  sourcesSynced:0,
  tokenizedRows:0,
  upsertedRows:0,
  reorderedRows:0,
  skippedRows:0,
  deletedRows:0,
 }
 transaction(()=>{
  for(const source of sources){
   const ephemeral=isEphemeralSource(source.id)
   const srcTable=ephemeral?'temp.ephemeral_sources':'sources'
   const msgTable=ephemeral?'temp.ephemeral_messages':'messages'
   const imgTable=ephemeral?'temp.ephemeral_images':'images'
   const previous=statement(`SELECT version,hash FROM ${srcTable} WHERE id=?`,!ephemeral).get(source.id) as {version:string;hash:string}|undefined
   if(previous?.version===source.version)continue

   const rows=source.read()
   const rowBodies=new Array<string>(rows.length)
   const hasher=createHash('sha256')
   hasher.update('[')
   for(let i=0;i<rows.length;i++){
    if(i>0)hasher.update(',')
    const serialized=JSON.stringify(rows[i])
    rowBodies[i]=serialized
    hasher.update(serialized)
   }
   hasher.update(']')
   const hash=hasher.digest('hex')

   statement(`INSERT INTO ${srcTable} VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,hash=excluded.hash`,!ephemeral).run(source.id,source.version,hash)
   if(previous?.hash===hash)continue
   stats.sourcesSynced++

   const existingById=new Map<string,{ordinal:number;tie:number;body:string}>()
   if(previous){
    const existingRows=statement(`SELECT id,ordinal,tie,body FROM ${msgTable} WHERE source=?`,!ephemeral).all(source.id) as Array<{id:string;ordinal:number;tie:number;body:string}>
    for(const r of existingRows){
     existingById.set(String(r.id),{ordinal:Number(r.ordinal),tie:Number(r.tie),body:String(r.body)})
    }
   }else if(ephemeral){
    statement('DELETE FROM temp.ephemeral_messages WHERE source=?').run(source.id)
    statement('DELETE FROM temp.ephemeral_images WHERE source=?').run(source.id)
   }

   const order=new Map([...rows].sort((a,b)=>a.id.localeCompare(b.id)).map((row,index)=>[row.id,index]))
   const upsert=statement(`INSERT INTO ${msgTable}(source,id,ordinal,tie,created,author,media,audio,files,links,search,tokens,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,id) DO UPDATE SET ordinal=excluded.ordinal,tie=excluded.tie,created=excluded.created,author=excluded.author,media=excluded.media,audio=excluded.audio,files=excluded.files,links=excluded.links,search=excluded.search,tokens=excluded.tokens,body=excluded.body WHERE ${msgTable}.body<>excluded.body OR ${msgTable}.tie<>excluded.tie OR ${msgTable}.ordinal<>excluded.ordinal`,!ephemeral)
   const updateOrderOnly=statement(`UPDATE ${msgTable} SET ordinal=?,tie=? WHERE source=? AND id=?`,!ephemeral)
   const delImages=statement(`DELETE FROM ${imgTable} WHERE source=? AND id=?`,!ephemeral)
   const insImage=statement(`INSERT INTO ${imgTable} VALUES(?,?,?,?)`,!ephemeral)

   for(let index=0;index<rows.length;index++){
    const row=rows[index]
    const rowBody=rowBodies[index]
    const tie=order.get(row.id)!
    const prior=existingById.get(row.id)
    if(prior){
     existingById.delete(row.id)
     if(prior.body===rowBody){
      if(prior.ordinal===index&&prior.tie===tie){
       stats.skippedRows++
      }else{
       updateOrderOnly.run(index,tie,source.id,row.id)
       stats.reorderedRows++
      }
      continue
     }
    }
    const searchText=[row.text,...(row.files??[]).map(f=>f.name)].join(' ').toLocaleLowerCase()
    const tokenText=ephemeral?'':tokenizeHybridSearchText(searchText)
    if(!ephemeral)stats.tokenizedRows++
    const result=upsert.run(
     source.id,row.id,index,tie,row.createdAt??0,row.authorIdentity?.kind??null,
     Number(!!row.images.length||!!row.files?.some(f=>f.mimeType.startsWith('video/'))),
     Number(!!row.files?.some(f=>f.mimeType.startsWith('audio/'))),
     Number(!!row.files?.length),
     Number(/https?:\/\/\S+/i.test(row.text)),
     searchText,tokenText,rowBody,
    )
    if(Number(result.changes)){
     stats.upsertedRows++
     delImages.run(source.id,row.id)
     ;[...new Set(row.images)].forEach((image,position)=>insImage.run(source.id,row.id,image,position))
    }
   }

   if(previous&&existingById.size>0){
    const delMsg=statement(`DELETE FROM ${msgTable} WHERE source=? AND id=?`,!ephemeral)
    for(const removedId of existingById.keys()){
     delMsg.run(source.id,removedId)
     if(ephemeral)delImages.run(source.id,removedId)
     stats.deletedRows++
    }
   }else if(!previous&&!ephemeral&&rows.length===0){
    statement('DELETE FROM messages WHERE source=?',true).run(source.id)
   }
  }
 },hasDurable)
 lastSyncStats=stats
 if(preferences)setMessageScope(sources.map(source=>source.id),preferences)
}

export function indexVersions(ids:string[]):Record<string,string>{
 const durableIds=ids.filter(id=>!isEphemeralSource(id))
 const ephemeralIds=ids.filter(isEphemeralSource)
 const out:Record<string,string>={}
 if(durableIds.length){
  open(true)
  for(const row of statement('SELECT id,version FROM sources WHERE id IN (SELECT value FROM json_each(?))',true).all(JSON.stringify(durableIds))){
   out[String(row.id)]=String(row.version)
  }
 }
 if(ephemeralIds.length&&connection){
  for(const row of statement('SELECT id,version FROM temp.ephemeral_sources WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ephemeralIds))){
   out[String(row.id)]=String(row.version)
  }
 }
 return out
}

let scopeChangeCount=0,preferencesUpdateCount=0

export function getMessageScopeStats(){
 return {scopeChangeCount,preferencesUpdateCount}
}

function buildRelevantPreferences(
 preferences:Record<string,MessagePreferences>|undefined,
):{signature:string;rows:Array<[string,number,number,number]>}{
 const rows:Array<[string,number,number,number]>=[]
 if(preferences&&typeof preferences==='object'){
  for(const key in preferences){
   if(!Object.prototype.hasOwnProperty.call(preferences,key))continue
   const value=preferences[key]
   if(!value)continue
   const saved=value.saved?1:0
   const pinned=value.pinned?1:0
   const hidden=value.hidden?1:0
   if(saved|pinned|hidden){
    rows.push([key,saved,pinned,hidden])
   }
  }
 }
 if(rows.length===0)return {signature:'0',rows}
 if(rows.length>1)rows.sort((a,b)=>(a[0]<b[0]?-1:a[0]>b[0]?1:0))
 let signature=`${rows.length}:`
 for(let i=0;i<rows.length;i++){
  const r=rows[i]
  signature+=`${r[0]}\t${(r[1]<<2)|(r[2]<<1)|r[3]}\n`
 }
 return {signature,rows}
}

export function setMessageScope(ids:string[],preferences:Record<string,MessagePreferences>){
 const hasDurable=ids.some(id=>!isEphemeralSource(id))
 if(hasDurable)open(true)
 const scope=`${ids.length}:${ids.join('\0')}`
 const {signature:prefs,rows}=buildRelevantPreferences(preferences)
 if(scope!==scopeKey)transaction(()=>{open(hasDurable).exec('DELETE FROM temp.allowed');const add=statement('INSERT INTO temp.allowed VALUES(?,?)',hasDurable);[...ids].sort((a,b)=>a.localeCompare(b)).forEach((id,index)=>add.run(id,index));scopeKey=scope;scopeChangeCount++},hasDurable)
 if(prefs!==preferencesKey)transaction(()=>{open(hasDurable).exec('DELETE FROM temp.preferences');if(rows.length>0){const add=statement('INSERT INTO temp.preferences VALUES(?,?,?,?)',hasDurable);for(let i=0;i<rows.length;i++){const [key,saved,pinned,hidden]=rows[i];add.run(key,saved,pinned,hidden)}}preferencesKey=prefs;preferencesUpdateCount++},hasDurable)
}

function searchFilter(query:string,author:string,filter:string,extra:{topicId?:string;authorId?:string;from?:number;to?:number}={},usePersistentFts=true){
 const where=['COALESCE(p.hidden,0)=0'],values:SQLInputValue[]=[]
 const needle=query.toLocaleLowerCase()
 if(needle){
  if(usePersistentFts&&!needle.includes('\0')){
   const cjkTerms=buildHybridQueryTerms(needle)
   if(cjkTerms.length>0){
    // CJK 1-char, 2-char ("算力", "财报", "芯片", "周报"), and 3+ char phrases hit message_text_tok FTS5 directly.
    const ftsExpr=cjkTerms.map(t=>'"'+t.replaceAll('"','""')+'"').join(' AND ')
    where.push('m.rowid IN (SELECT rowid FROM message_text_tok WHERE message_text_tok MATCH ?)')
    values.push(ftsExpr)
   }
   // Pure non-CJK or mixed >=3-char substrings also narrow via case-insensitive trigram FTS5.
   if(!CJK_CHAR_RE.test(needle)&&Array.from(needle).length>=3){
    where.push('m.rowid IN (SELECT rowid FROM message_text_tri WHERE message_text_tri MATCH ?)')
    values.push('"'+needle.replaceAll('"','""')+'"')
   }
  }
  where.push('instr(m.search,?)>0');values.push(needle)
 }
 if(extra.topicId!==undefined){where.push("COALESCE(json_extract(m.body,'$.topicId'),'general')=?");values.push(extra.topicId)}
 if(extra.authorId!==undefined){where.push("CASE WHEN m.author='operator' THEN 'operator' ELSE json_extract(m.body,'$.authorIdentity.employeeId') END=?");values.push(extra.authorId)}
 if(extra.from!==undefined){where.push('m.created>=?');values.push(extra.from)}
 if(extra.to!==undefined){where.push('m.created<=?');values.push(extra.to)}
 if(author!=='all'){where.push('m.author=?');values.push(author==='you'?'operator':'agent')}
 if(filter==='pinned')where.push("(p.pinned=1 OR json_extract(m.body,'$.pinnedAt') IS NOT NULL)")
 else if(filter==='saved')where.push('p.saved=1')
 else if(filter!=='all')where.push('m.'+({media:'media',audio:'audio',files:'files',links:'links'} as Record<string,string>)[filter]+'=1')
 return {where,values}
}

function hasEphemeralAllowed():boolean{
 if(!connection)return false
 return !!statement("SELECT 1 FROM temp.allowed WHERE source LIKE 'channel:%' LIMIT 1").get()
}

type SearchOptions={query:string;author:string;filter:string;offset:number;limit:number;topicId?:string;authorId?:string;from?:number;to?:number}

/** Only durable rows have FTS. Channel bodies and images never leave SQLite TEMP storage. */
function scopedRows(options:Omit<SearchOptions,'limit'|'offset'>,gallery=false){
 const values:SQLInputValue[]=[]
 function select(prefix:string){
  const filter=searchFilter(options.query,options.author,options.filter,options,!prefix)
  values.push(...filter.values)
  const matches=filter.where.join(' AND ')
  const from=`FROM ${prefix}messages m JOIN temp.allowed a ON a.source=m.source
    LEFT JOIN temp.preferences p ON p.key=m.source||'/'||m.id`
  if(!gallery)return `SELECT m.body,m.created,a.rank,m.tie ${from} WHERE ${matches}`
  // Preserve hidden/non-matching anchors until the snapshot boundary has been resolved.
  return `SELECT m.source,m.id,m.ordinal AS seq,m.created,a.rank,m.tie,i.path,i.position AS imagePosition,
    (${matches}) AS matched ${from} JOIN ${prefix}images i ON i.source=m.source AND i.id=m.id`
 }
 const durable=select('')
 return {sql:hasEphemeralAllowed()?durable+' UNION ALL '+select('temp.ephemeral_'):durable,values}
}

export function searchMessageIndex(options:SearchOptions){
 const {sql,values}=scopedRows(options)
 const rows=statement(sql+' ORDER BY created DESC,rank,tie LIMIT ? OFFSET ?').all(...values,options.limit,options.offset)
 const total=options.offset===0&&rows.length<options.limit?rows.length:Number(statement('SELECT count(*) AS n FROM ('+sql+')').get(...values)!.n)
 return {rows:rows.map(row=>JSON.parse(row.body as string) as PublicMessage),total}
}

type ImageCursor={conversation:string;messageId:string;path:string}
export function galleryMessageIndex(options:{topicId?:string;authorId?:string;from?:number;to?:number;conversation?:string;anchor?:ImageCursor;through?:ImageCursor;order:string;direction:string;query:string;author:string;limit:number}){
 const {conversation,anchor,through,order,direction,limit}=options
 const {sql,values}=scopedRows({...options,filter:'all'},true)
 const baseOrder=conversation?'seq,imagePosition':'created,rank DESC,tie DESC,imagePosition'
 const position=order==='newest'?'row_number() OVER (ORDER BY b.created DESC,b.rank,b.tie,b.imagePosition)-1':'b.ordinal'
 const boundaryClause=through
  ?'SELECT source,id,path,ordinal FROM base WHERE source=? AND id=? AND path=? LIMIT 1'
  :'SELECT source,id,path,ordinal FROM base ORDER BY ordinal DESC LIMIT 1'
 const targetClause=anchor
  ?'SELECT position FROM bounded WHERE source=? AND id=? AND path=? LIMIT 1'
  :'SELECT -1 AS position'

 const pageParams:SQLInputValue[]=[]
 let offsetExpr='0'
 if(direction==='around'){
  offsetExpr='MAX(0,MIN((CASE WHEN selectedCount>0 THEN preceding ELSE -1 END)-?,total-?))'
  pageParams.push(Math.floor(limit/2),limit)
 }else if(direction==='last'){
  offsetExpr='MAX(0,total-?)'
  pageParams.push(limit)
 }else if(direction==='before'){
  offsetExpr='MAX(0,preceding-?)'
  pageParams.push(limit)
 }else if(direction==='after'){
  offsetExpr='preceding+(CASE WHEN selectedCount>0 THEN 1 ELSE 0 END)'
 }
 const countExpr=direction==='before'?'MIN(?,preceding-pageOffset)':'?'
 pageParams.push(limit)

 const cte=`
  WITH base AS MATERIALIZED (
   SELECT *,row_number() OVER (ORDER BY ${baseOrder})-1 AS ordinal FROM (${sql})
  ),
  boundary AS MATERIALIZED (${boundaryClause}),
  bounded AS MATERIALIZED (
   SELECT b.*,${position} AS position FROM base b JOIN boundary bnd ON b.ordinal<=bnd.ordinal
  ),
  target AS MATERIALIZED (${targetClause}),
  visible AS MATERIALIZED (
   SELECT *,row_number() OVER (ORDER BY position)-1 AS vis_idx FROM bounded WHERE matched
  ),
  raw_meta AS MATERIALIZED (
   SELECT
    (SELECT count(*) FROM boundary) AS boundaryFound,
    (SELECT source FROM boundary) AS bSource,
    (SELECT id FROM boundary) AS bId,
    (SELECT path FROM boundary) AS bPath,
    (SELECT count(*) FROM target) AS targetFound,
    (SELECT count(*) FROM visible) AS total,
    (SELECT count(*) FROM visible WHERE position<COALESCE((SELECT position FROM target),-1)) AS preceding,
    (SELECT count(*) FROM visible WHERE position=COALESCE((SELECT position FROM target),-1)) AS selectedCount
  ),
  meta AS MATERIALIZED (
   SELECT *,${offsetExpr} AS pageOffset FROM raw_meta
  ),
  paged_meta AS MATERIALIZED (
   SELECT *,${countExpr} AS pageCount FROM meta
  )
  SELECT
   pm.boundaryFound,pm.bSource,pm.bId,pm.bPath,pm.targetFound,pm.total,pm.preceding,pm.selectedCount,pm.pageOffset,
   v.vis_idx,v.path,
   CASE WHEN v.source IS NULL THEN NULL ELSE COALESCE(
    (SELECT body FROM messages WHERE source=v.source AND id=v.id),
    (SELECT body FROM temp.ephemeral_messages WHERE source=v.source AND id=v.id)
   ) END AS body
  FROM paged_meta pm
  LEFT JOIN visible v ON v.vis_idx>=pm.pageOffset AND v.vis_idx<pm.pageOffset+pm.pageCount
  ORDER BY v.vis_idx
 `
 const queryParams:SQLInputValue[]=[...values]
 if(through)queryParams.push(through.conversation,through.messageId,through.path)
 if(anchor)queryParams.push(anchor.conversation,anchor.messageId,anchor.path)
 queryParams.push(...pageParams)

 const resultRows=statement(cte).all(...queryParams)
 const meta=resultRows[0]!
 if(through&&!Number(meta.boundaryFound))throw Error('Gallery boundary is unavailable; refresh the gallery')
 if(anchor&&!Number(meta.targetFound))throw Error('Unknown gallery image cursor')
 const total=Number(meta.total),preceding=Number(meta.preceding),selected=Number(meta.selectedCount)>0?preceding:-1
 if(direction==='around'&&selected<0)throw Error('Image is unavailable or hidden')
 const offset=Number(meta.pageOffset)
 const tail=Number(meta.boundaryFound)?{conversation:String(meta.bSource),messageId:String(meta.bId),path:String(meta.bPath)}:null
 const images=resultRows
  .filter(row=>row.vis_idx!==null&&row.vis_idx!==undefined&&row.body!==null&&row.body!==undefined)
  .map(row=>({message:JSON.parse(row.body as string) as PublicMessage,path:String(row.path)}))
 return {
  images,
  offset,
  total,
  index:direction==='around'?selected-offset:direction==='before'||direction==='last'?Math.max(0,images.length-1):0,
  through:tail,
 }
}
