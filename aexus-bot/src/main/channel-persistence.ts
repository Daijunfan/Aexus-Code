import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync,type StatementSync} from 'node:sqlite'

/** Only configuration/IDs and explicit user saves belong in the Mac database. */
export const CHANNEL_CONTENT_KEYS:Record<string,string>={posts:'id',media:'id',source_avatars:'source_id',channel_messages:'id',channel_message_attachments:'message_id',channel_message_notices:'message_id',channel_message_triggers:'message_id'}
export type ContentChange={table:string;key:string;sequence:number;row:Record<string,any>|null}
let disk:DatabaseSync|undefined,mem:DatabaseSync|undefined,depth=0,loading=false
let metadataFlushTimer:ReturnType<typeof setTimeout>|undefined
let checkpointTimer:ReturnType<typeof setTimeout>|undefined
const metadataDirty=new Set<string>()
const tablePrimaryKeys=new Map<string,string[]>()
const COALESCED_TABLES=new Set(['metadata','collector_activity','collector_sync'])
const CASCADED_CHILDREN:Record<string,readonly string[]>={
 channels:['channel_read_access','channel_conversation_controls','channel_access_rules','channel_storage'],
 collectors:['collector_sync'],
}
// Only heartbeats and the transient view revision can wait. Source order, settings
// and configuration revisions are user-visible writes even in the metadata table.
const canCoalesceDirty=(memory:DatabaseSync)=>[...metadataDirty].every(table=>COALESCED_TABLES.has(table))&&
 !prep(memory,"SELECT 1 FROM meta_dirty WHERE table_name='metadata' AND row_key<>'revision' LIMIT 1").get()

function clearMetadataFlush(){if(metadataFlushTimer){clearTimeout(metadataFlushTimer);metadataFlushTimer=undefined}}
function clearCheckpointTimer(){if(checkpointTimer){clearTimeout(checkpointTimer);checkpointTimer=undefined}}
function scheduleMetadataFlush(memory:DatabaseSync){
 if(metadataFlushTimer)return
 metadataFlushTimer=setTimeout(()=>{metadataFlushTimer=undefined;try{flushMetadata(memory)}catch{}},500)
 metadataFlushTimer.unref?.()
}
function flushPendingMetadata(memory?:DatabaseSync){
 clearMetadataFlush()
 const target=memory??mem
 if(target&&disk&&metadataDirty.size)flushMetadata(target)
}
export function flushChannelMetadataNow(memory?:DatabaseSync){
 flushPendingMetadata(memory)
}
export function compactChannelDatabase(pages=200){
 schedulePassiveCheckpoint(pages)
}
export function checkpointChannelWal(mode:'PASSIVE'|'TRUNCATE'='TRUNCATE'):boolean{
 if(!disk||disk.isTransaction)return false
 try{
  flushPendingMetadata()
  disk.exec(`PRAGMA wal_checkpoint(${mode})`)
  return true
 }catch{
  return false
 }
}
export function clearDiskSourceAvatarBlobs(sourceIds:string[]){
 if(!disk||!sourceIds.length)return
 disk.exec('BEGIN IMMEDIATE')
 try{
  const stmt=prep(disk,'UPDATE source_avatars SET data=? WHERE source_id=?')
  const empty=Buffer.alloc(0)
  for(const id of sourceIds)stmt.run(empty,id)
  disk.exec('COMMIT')
 }catch(error){
  disk.exec('ROLLBACK')
  throw error
 }
 schedulePassiveCheckpoint(200)
}

/**
 * Coalesced non-blocking PASSIVE WAL checkpoint on idle.
 * Never stalls the Electron main thread with synchronous TRUNCATE / full VACUUM
 * during bookmark clicks; TRUNCATE runs only on clean shutdown.
 */
function schedulePassiveCheckpoint(compactPages=0){
 if(!disk)return
 if(checkpointTimer)return
 checkpointTimer=setTimeout(()=>{
  checkpointTimer=undefined
  if(!disk)return
  try{
   disk.exec('PRAGMA wal_checkpoint(PASSIVE)')
   if(compactPages>0)disk.exec(`PRAGMA incremental_vacuum(${Math.min(500,Math.max(16,compactPages))})`)
  }catch{
   /* Another reader/writer may be active; PASSIVE will catch up on the next idle tick. */
  }
 },600)
 checkpointTimer.unref?.()
}

const dbStatements=new WeakMap<DatabaseSync,Map<string,StatementSync>>()
function prep(target:DatabaseSync,sql:string):StatementSync{
 let map=dbStatements.get(target)
 if(!map){map=new Map();dbStatements.set(target,map)}
 let s=map.get(sql)
 if(!s){s=target.prepare(sql);if(map.size>=128)map.delete(map.keys().next().value!);map.set(sql,s)}
 return s
}
const quoted=(name:string)=>'"'+name.replaceAll('"','""')+'"'
function insert(target:DatabaseSync,table:string,row:Record<string,any>){
 const keys=Object.keys(row)
 prep(target,'INSERT OR REPLACE INTO '+quoted(table)+'('+keys.map(quoted).join(',')+') VALUES('+keys.map(()=>'?').join(',')+')').run(...keys.map(key=>row[key]))
}
function upsert(target:DatabaseSync,table:string,pks:string[],row:Record<string,any>){
 const keys=Object.keys(row)
 const nonPk=keys.filter(k=>!pks.includes(k))
 const conflict=pks.map(quoted).join(',')
 const action=nonPk.length?'DO UPDATE SET '+nonPk.map(k=>`${quoted(k)}=excluded.${quoted(k)}`).join(','):'DO NOTHING'
 try{
  prep(target,'INSERT INTO '+quoted(table)+'('+keys.map(quoted).join(',')+') VALUES('+keys.map(()=>'?').join(',')+') ON CONFLICT('+conflict+') '+action).run(...keys.map(key=>row[key]))
 }catch{
  insert(target,table,row)
 }
}
export function memoryChannelDatabase(persistent:DatabaseSync){
 disk=persistent
 tablePrimaryKeys.clear()
 try{
  persistent.exec('PRAGMA busy_timeout=3000;PRAGMA wal_autocheckpoint=1000;')
 }catch{}
 const memory=new DatabaseSync(':memory:');mem=memory;memory.exec('PRAGMA temp_store=MEMORY;PRAGMA foreign_keys=OFF;')
 const schema=persistent.prepare("SELECT name,type,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type='index'").all() as {name:string;type:string;sql:string}[]
 for(const row of schema)memory.exec(row.sql)
 const migrated=!!persistent.prepare("SELECT 1 FROM metadata WHERE key='content_memory_migrated'").get()
 const tables=schema.filter(row=>row.type==='table')
 for(const row of tables){
  if(migrated&&CHANNEL_CONTENT_KEYS[row.name])continue
  for(const value of persistent.prepare('SELECT * FROM '+quoted(row.name)).all()){
   insert(memory,row.name,value)
  }
 }
 memory.exec('PRAGMA foreign_keys=ON;CREATE TEMP TABLE content_dirty(table_name TEXT NOT NULL,item_key TEXT NOT NULL,sequence INTEGER PRIMARY KEY AUTOINCREMENT,UNIQUE(table_name,item_key));')
 for(const [table,key] of Object.entries(CHANNEL_CONTENT_KEYS))for(const [operation,alias] of [['INSERT','NEW'],['UPDATE','NEW'],['DELETE','OLD']]){
  memory.exec(`CREATE TEMP TRIGGER dirty_${table}_${operation} AFTER ${operation} ON ${table} BEGIN INSERT INTO content_dirty(table_name,item_key) VALUES('${table}',${alias}.${key}) ON CONFLICT(table_name,item_key) DO UPDATE SET sequence=(SELECT COALESCE(MAX(sequence),0)+1 FROM content_dirty); END;`)
 }
 // Incremental row-level dirty tracking for single-PK and composite-PK metadata tables (replaces DELETE + full-table reinsert).
 memory.exec('CREATE TEMP TABLE meta_dirty(table_name TEXT NOT NULL,row_key TEXT NOT NULL,PRIMARY KEY(table_name,row_key))')
 for(const row of tables){
  if(CHANNEL_CONTENT_KEYS[row.name])continue
  const cols=memory.prepare('PRAGMA table_info('+quoted(row.name)+')').all() as {name:string;pk:number}[]
  const pks=cols.filter(c=>Number(c.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk)).map(c=>c.name)
  if(pks.length>=1){
   tablePrimaryKeys.set(row.name,pks)
   const keyExpr=(alias:string)=>pks.length===1?`CAST(${alias}.${quoted(pks[0])} AS TEXT)`:`json_array(${pks.map(pk=>`${alias}.${quoted(pk)}`).join(',')})`
   const safeTable=row.name.replaceAll("'","''")
   const trigBase=`meta_dirty_${row.name.replace(/[^a-zA-Z0-9_]/g,'_')}`
   memory.exec(`CREATE TEMP TRIGGER ${trigBase}_INSERT AFTER INSERT ON ${quoted(row.name)} BEGIN INSERT INTO meta_dirty(table_name,row_key) VALUES('${safeTable}',${keyExpr('NEW')}) ON CONFLICT(table_name,row_key) DO NOTHING; END;`)
   memory.exec(`CREATE TEMP TRIGGER ${trigBase}_UPDATE AFTER UPDATE ON ${quoted(row.name)} BEGIN INSERT INTO meta_dirty(table_name,row_key) VALUES('${safeTable}',${keyExpr('OLD')}),('${safeTable}',${keyExpr('NEW')}) ON CONFLICT(table_name,row_key) DO NOTHING; END;`)
   memory.exec(`CREATE TEMP TRIGGER ${trigBase}_DELETE AFTER DELETE ON ${quoted(row.name)} BEGIN INSERT INTO meta_dirty(table_name,row_key) VALUES('${safeTable}',${keyExpr('OLD')}) ON CONFLICT(table_name,row_key) DO NOTHING; END;`)
  }
 }
 persistent.exec('PRAGMA foreign_keys=OFF;')
 return memory
}
export function metadataMutation<T>(memory:DatabaseSync,sql:string,execute:()=>T):T{
 const table=sql.match(/^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+["`]?([a-z_]+)/i)?.[1]
 if(memory!==mem||!table||CHANNEL_CONTENT_KEYS[table]||table==='content_dirty'||table==='meta_dirty'||loading)return execute()
 const write=()=>{
  const result=execute()
  metadataDirty.add(table)
  return result
 }
 return depth?write():metadataTransaction(memory,write)
}
function flushMetadata(memory:DatabaseSync){
 if(!disk||!metadataDirty.size)return
 for(const parent of [...metadataDirty]){
  const children=CASCADED_CHILDREN[parent]
  if(!children)continue
  for(const child of children){
   if(!metadataDirty.has(child)&&prep(memory,'SELECT 1 FROM meta_dirty WHERE table_name=? LIMIT 1').get(child)){
    metadataDirty.add(child)
   }
  }
 }
 disk.exec('BEGIN IMMEDIATE')
 try{
  for(const table of metadataDirty){
   const pks=tablePrimaryKeys.get(table)
   if(pks&&pks.length>=1){
    const dirtyKeys=prep(memory,'SELECT row_key FROM meta_dirty WHERE table_name=?').all(table) as {row_key:string}[]
    if(dirtyKeys.length){
     const whereClause=pks.map(pk=>quoted(pk)+'=?').join(' AND ')
     const selectMem=prep(memory,'SELECT * FROM '+quoted(table)+' WHERE '+whereClause)
     const deleteDisk=prep(disk,'DELETE FROM '+quoted(table)+' WHERE '+whereClause)
     const toUpsert:Record<string,any>[]=[]
     for(const {row_key} of dirtyKeys){
      const keyValues=pks.length===1?[row_key]:(JSON.parse(row_key) as any[])
      const row=selectMem.get(...keyValues) as Record<string,any>|undefined
      if(row)toUpsert.push(row)
      else deleteDisk.run(...keyValues)
     }
     for(const row of toUpsert)upsert(disk,table,pks,row)
    }
    continue
   }
   // Fallback for keyless tables.
   disk.exec('DELETE FROM '+quoted(table))
   for(const row of prep(memory,'SELECT * FROM '+quoted(table)).all())insert(disk,table,row)
  }
  disk.exec('COMMIT')
 }catch(error){
  if(disk.isTransaction)disk.exec('ROLLBACK')
  throw error
 }
 // Keep the retry keys until the disk transaction has actually succeeded.
 for(const table of metadataDirty)prep(memory,'DELETE FROM meta_dirty WHERE table_name=?').run(table)
 metadataDirty.clear()
}
export function metadataTransaction<T>(memory:DatabaseSync,work:()=>T):T{
 const previous=new Set(metadataDirty)
 const nested=depth>0
 const savepoint=`meta_tx_${depth}`
 if(nested)memory.exec(`SAVEPOINT ${savepoint}`)
 else memory.exec('BEGIN IMMEDIATE')
 depth++
 try{
  const value=work()
  if(nested)memory.exec(`RELEASE SAVEPOINT ${savepoint}`)
  else{
   // A failed save must not leave a new grant or revision visible in Core.
   if(metadataDirty.size){
    if(canCoalesceDirty(memory))scheduleMetadataFlush(memory)
    else{flushMetadata(memory);clearMetadataFlush()}
   }
   memory.exec('COMMIT')
  }
  return value
 }catch(error){
  if(nested){try{memory.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);memory.exec(`RELEASE SAVEPOINT ${savepoint}`)}catch{}}
  else{try{memory.exec('ROLLBACK')}catch{}}
  metadataDirty.clear();for(const table of previous)metadataDirty.add(table);throw error
 }finally{depth--}
}
export function hasContentChanges(memory:DatabaseSync):boolean{return !!prep(memory,'SELECT 1 FROM content_dirty LIMIT 1').get()}
export function contentChanges(memory:DatabaseSync,limit?:number):ContentChange[]{
 const sql=limit!==undefined?'SELECT * FROM content_dirty ORDER BY sequence LIMIT '+Math.max(1,Math.trunc(limit)):'SELECT * FROM content_dirty ORDER BY sequence'
 return (prep(memory,sql).all() as any[]).map(change=>({table:change.table_name,key:change.item_key,sequence:change.sequence,row:prep(memory,'SELECT * FROM '+quoted(change.table_name)+' WHERE '+quoted(CHANNEL_CONTENT_KEYS[change.table_name])+'=?').get(change.item_key) as any??null}))
}
export function acknowledgeContent(memory:DatabaseSync,changes:ContentChange[]){const del=prep(memory,'DELETE FROM content_dirty WHERE table_name=? AND item_key=? AND sequence=?');for(const change of changes)del.run(change.table,change.key,change.sequence)}
/** Drop only clean RAM cache rows; these deletes never become archive mutations. */
export function forgetCachedPosts(memory:DatabaseSync,ids:string[]){
 for(const id of ids){
  const media=memory.prepare('SELECT id FROM media WHERE post_id=?').all(id) as {id:string}[]
  if(memory.prepare("SELECT 1 FROM content_dirty WHERE (table_name='posts' AND item_key=?) OR (table_name='media' AND item_key IN (SELECT id FROM media WHERE post_id=?))").get(id,id))continue
  memory.prepare('DELETE FROM media WHERE post_id=?').run(id);memory.prepare('DELETE FROM posts WHERE id=?').run(id)
  memory.prepare("DELETE FROM content_dirty WHERE table_name='posts' AND item_key=?").run(id)
  for(const row of media)memory.prepare("DELETE FROM content_dirty WHERE table_name='media' AND item_key=?").run(row.id)
 }
}
export function hydrateContent(memory:DatabaseSync,rows:{table:string;row:Record<string,any>}[]){
 loading=true;memory.exec('PRAGMA foreign_keys=OFF')
 try{for(const {table,row} of rows){if(!CHANNEL_CONTENT_KEYS[table])throw Error('Unknown remote content table');const key=String(row[CHANNEL_CONTENT_KEYS[table]]);if(memory.prepare('SELECT 1 FROM content_dirty WHERE table_name=? AND item_key=?').get(table,key))continue;insert(memory,table,row);memory.prepare('DELETE FROM content_dirty WHERE table_name=? AND item_key=?').run(table,key)}}finally{memory.exec('PRAGMA foreign_keys=ON');loading=false}
}
export function readPersistedReads(offset:number,limit:number){return disk?.prepare('SELECT * FROM channel_user_reads ORDER BY entry_id LIMIT ? OFFSET ?').all(limit,offset)??[]}
export function markChannelContent(memory:DatabaseSync){for(const [table,key] of Object.entries(CHANNEL_CONTENT_KEYS))memory.exec(`INSERT OR IGNORE INTO content_dirty(table_name,item_key) SELECT '${table}',${key} FROM ${table}`)}
export function persistSavedPost(memory:DatabaseSync,id:string,mediaDirectory?:string){
 if(!disk)throw Error('Channel database is not initialized')
 flushPendingMetadata(memory)
 const post=prep(memory,'SELECT * FROM posts WHERE id=?').get(id) as any
 const old=prep(disk,'SELECT file FROM media WHERE post_id=?').all(id) as {file:string}[]
 const mediaRows=post&&post.state==='active'&&post.saved_at!==null?prep(memory,'SELECT * FROM media WHERE post_id=?').all(id) as Record<string,any>[]:[]
 const avatar=post&&post.state==='active'&&post.saved_at!==null?prep(memory,'SELECT * FROM source_avatars WHERE source_id=?').get(post.source_id) as Record<string,any>|undefined:undefined
 const unlinkedFiles:string[]=[]
 disk.exec('BEGIN IMMEDIATE')
 try{
  prep(disk,'DELETE FROM posts WHERE id=?').run(id)
  prep(disk,'DELETE FROM media WHERE post_id=?').run(id)
  if(post&&post.state==='active'&&post.saved_at!==null){
   insert(disk,'posts',post)
   for(const row of mediaRows)insert(disk,'media',row)
   if(avatar)insert(disk,'source_avatars',avatar)
  }else if(mediaDirectory){
   for(const row of old){
    if(!prep(disk,'SELECT 1 FROM media WHERE file=?').get(row.file)){
     const file=path.resolve(mediaDirectory,row.file)
     if(path.dirname(file)===path.resolve(mediaDirectory))unlinkedFiles.push(file)
    }
   }
  }
  disk.exec('DELETE FROM source_avatars WHERE source_id NOT IN (SELECT source_id FROM posts)')
  disk.exec('COMMIT')
 }catch(error){
  disk.exec('ROLLBACK')
  throw error
 }
 for(const file of unlinkedFiles)fs.rmSync(file,{force:true})
 // Non-blocking idle WAL checkpoint instead of main-thread blocking TRUNCATE.
 schedulePassiveCheckpoint()
}
export function purgeUnsavedDiskContent(mediaDirectory:string,savedMessageIds:string[]=[]){
 if(!disk)throw Error('Channel database is not initialized')
 flushPendingMetadata()
 const obsolete=disk.prepare('SELECT file FROM media WHERE post_id NOT IN (SELECT id FROM posts WHERE saved_at IS NOT NULL)').all() as {file:string}[]
 disk.exec('BEGIN IMMEDIATE')
 try{
  disk.exec("CREATE TEMP TABLE IF NOT EXISTS saved_channel_messages(id TEXT PRIMARY KEY);DELETE FROM saved_channel_messages;")
  const addSaved=prep(disk,'INSERT OR IGNORE INTO saved_channel_messages VALUES(?)')
  for(const id of savedMessageIds)addSaved.run(id)
  disk.exec("DELETE FROM posts WHERE saved_at IS NULL;DELETE FROM media WHERE post_id NOT IN (SELECT id FROM posts);DELETE FROM source_avatars WHERE source_id NOT IN (SELECT source_id FROM posts);DELETE FROM channel_messages WHERE id NOT IN (SELECT id FROM saved_channel_messages);DELETE FROM channel_message_attachments WHERE message_id NOT IN (SELECT id FROM channel_messages);DELETE FROM channel_message_notices WHERE message_id NOT IN (SELECT id FROM channel_messages);DELETE FROM channel_message_triggers;DROP TABLE saved_channel_messages;")
  disk.exec('COMMIT')
 }catch(error){
  disk.exec('ROLLBACK')
  throw error
 }
 for(const row of obsolete){const file=path.resolve(mediaDirectory,row.file);if(path.dirname(file)===path.resolve(mediaDirectory))fs.rmSync(file,{force:true})}
 // Non-blocking incremental compaction + passive checkpoint instead of blocking full-DB VACUUM.
 schedulePassiveCheckpoint(200)
}
export function persistSavedChannelMessage(memory:DatabaseSync,id:string,saved:boolean){
 if(!disk)throw Error('Channel database is not initialized')
 flushPendingMetadata(memory)
 const message=saved?prep(memory,'SELECT * FROM channel_messages WHERE id=?').get(id) as Record<string,any>|undefined:undefined
 if(saved&&!message)throw Error('Unknown channel message')
 const attachments=saved?prep(memory,'SELECT * FROM channel_message_attachments WHERE message_id=?').all(id) as Record<string,any>[]:[]
 const notices=saved?prep(memory,'SELECT * FROM channel_message_notices WHERE message_id=?').all(id) as Record<string,any>[]:[]
 disk.exec('BEGIN IMMEDIATE')
 try{
  prep(disk,'DELETE FROM channel_message_attachments WHERE message_id=?').run(id)
  prep(disk,'DELETE FROM channel_message_notices WHERE message_id=?').run(id)
  prep(disk,'DELETE FROM channel_messages WHERE id=?').run(id)
  if(saved&&message){
   insert(disk,'channel_messages',message)
   for(const row of attachments)insert(disk,'channel_message_attachments',row)
   for(const row of notices)insert(disk,'channel_message_notices',row)
  }
  disk.exec('COMMIT')
 }catch(error){
  disk.exec('ROLLBACK')
  throw error
 }
 schedulePassiveCheckpoint()
}
export function closeChannelPersistence(memory?:DatabaseSync){
 clearMetadataFlush()
 clearCheckpointTimer()
 const target=memory??mem
 if(target&&disk&&metadataDirty.size){try{flushMetadata(target)}catch{}}
 if(disk){try{disk.exec('PRAGMA wal_checkpoint(TRUNCATE)')}catch{}}
 disk?.close();disk=undefined;mem=undefined;metadataDirty.clear();tablePrimaryKeys.clear();depth=0
}
