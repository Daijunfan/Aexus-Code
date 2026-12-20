import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {DatabaseSync,type SQLInputValue,type StatementSync} from 'node:sqlite'
import {APP_HOME} from '../shared/protocol'
import {formatNewsPostUri} from '../shared/hub-entity'
import {memoryChannelDatabase,metadataMutation,metadataTransaction,closeChannelPersistence} from './channel-persistence'
import type {ChannelEvent,ChannelPost,ChannelMedia,ChannelDocument} from '../shared/channels'
import type {HubAgentPresetId,HubPostSynthesis} from '../shared/hub-agent'
import {withoutSummaryHeading} from '../shared/channel-filter'
export const directory=path.join(APP_HOME,'channels'),mediaDirectory=path.join(directory,'media')
export const DEFAULT_MAX_UNSAVED_POSTS_PER_CHANNEL=50_000
let maxUnsavedPostsOverride:number|null|undefined
export function setMaxUnsavedPostsPerChannel(cap:number|null|undefined):void{
 maxUnsavedPostsOverride=cap
}
export function getMaxUnsavedPostsPerChannel():number|null{
 if(maxUnsavedPostsOverride!==undefined)return maxUnsavedPostsOverride
 const raw=process.env.AEXUS_BOT_MAX_UNSAVED_POSTS_PER_CHANNEL
 if(raw!==undefined&&raw.trim()!==''){
  const parsed=Number(raw)
  if(Number.isSafeInteger(parsed)&&parsed>=1)return parsed
  if(parsed===0)return null
 }
 return DEFAULT_MAX_UNSAVED_POSTS_PER_CHANNEL
}
export type Row=Record<string,any>
export const archiveSources=new Map<string,Row>(),archiveAvatars=new Map<string,{sha256:string;name:string;mimeType:string;bytes:number}>()
let connection:DatabaseSync|undefined,emit:(event:ChannelEvent)=>void=()=>{}
const statementCache=new Map<string,StatementSync>()
function stmt(sql:string):StatementSync{
 const memory=db()
 let cached=statementCache.get(sql)
 if(!cached){
  cached=memory.prepare(sql)
  if(statementCache.size>=160)statementCache.delete(statementCache.keys().next().value!)
  statementCache.set(sql,cached)
 }
 return cached
}
export function setChannelStoreEmitter(handler:typeof emit){emit=handler}
export function closeChannelStore(){closeChannelPersistence(connection);statementCache.clear();connection?.close();connection=undefined;emit=()=>{}}
export function db(){
 if(connection)return connection
 fs.mkdirSync(mediaDirectory,{recursive:true,mode:0o700});const file=path.join(directory,'channels.sqlite');connection=new DatabaseSync(file);fs.chmodSync(file,0o600)
 connection.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
 INSERT OR IGNORE INTO metadata VALUES('revision','0'),('settings','{"enabled":false,"host":"127.0.0.1","port":5152}');
 INSERT OR IGNORE INTO metadata SELECT 'config_revision',value FROM metadata WHERE key='revision';
 CREATE TABLE IF NOT EXISTS channels(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,admin_ids TEXT NOT NULL DEFAULT '[]',revision INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE IF NOT EXISTS channel_read_access(channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,employee_ids TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS channel_aliases(alias TEXT PRIMARY KEY,channel_id TEXT NOT NULL REFERENCES channels(id));
 CREATE TABLE IF NOT EXISTS channel_post_rules(id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,employee_id TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(channel_id,employee_id));
 CREATE TABLE IF NOT EXISTS channel_post_events(post_id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,created_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS channel_post_batches(id TEXT PRIMARY KEY,rule_id TEXT NOT NULL,channel_id TEXT NOT NULL,employee_id TEXT NOT NULL,data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS channel_post_batches_scope ON channel_post_batches(channel_id,employee_id);
 CREATE INDEX IF NOT EXISTS channel_post_batches_pending ON channel_post_batches(json_extract(data,'$.state'));
 CREATE TABLE IF NOT EXISTS channel_message_triggers(message_id TEXT PRIMARY KEY REFERENCES channel_messages(id),metadata TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS conversation_downloads(id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS channel_membership(channel_id TEXT PRIMARY KEY REFERENCES channels(id),owner_id TEXT,member_ids TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS conversation_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,conversation TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,details TEXT NOT NULL,created_at INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS conversation_audit_scope ON conversation_audit(conversation,id);
 CREATE TABLE IF NOT EXISTS channel_conversation_controls(channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,mutes TEXT NOT NULL DEFAULT '{}',silent INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,plugin TEXT NOT NULL,target_id TEXT NOT NULL,locator TEXT NOT NULL,name TEXT NOT NULL,enabled INTEGER NOT NULL,poll_seconds INTEGER NOT NULL,channel_id TEXT NOT NULL REFERENCES channels(id),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(plugin,target_id));
 CREATE TABLE IF NOT EXISTS channel_access_rules(channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,source_id TEXT NOT NULL,employee_id TEXT NOT NULL,level TEXT NOT NULL,PRIMARY KEY(channel_id,employee_id,source_id));
 CREATE INDEX IF NOT EXISTS sources_channel ON sources(channel_id);
 CREATE TABLE IF NOT EXISTS posts(id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES sources(id),external_id TEXT NOT NULL,state TEXT NOT NULL,title TEXT,body TEXT,url TEXT,author_name TEXT,author_url TEXT,avatar_media_id TEXT,published_at INTEGER NOT NULL,received_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,saved_at INTEGER,content_hash TEXT NOT NULL,payload_hash TEXT NOT NULL,media_ids TEXT NOT NULL DEFAULT '[]',forget_at INTEGER,UNIQUE(source_id,external_id));
 CREATE INDEX IF NOT EXISTS posts_source_time ON posts(source_id,published_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS posts_time ON posts(state,published_at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS posts_expiry ON posts(state,expires_at);
 CREATE TABLE IF NOT EXISTS media(id TEXT PRIMARY KEY,post_id TEXT NOT NULL,source_id TEXT NOT NULL REFERENCES sources(id),media_key TEXT NOT NULL,name TEXT NOT NULL,mime_type TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,file TEXT NOT NULL,expires_at INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS media_post ON media(post_id);
 CREATE TABLE IF NOT EXISTS collectors(id TEXT PRIMARY KEY,name TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,source_ids TEXT NOT NULL,created_at INTEGER NOT NULL,revoked_at INTEGER);
 CREATE TABLE IF NOT EXISTS source_avatars(source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,name TEXT NOT NULL,mime_type TEXT NOT NULL,data BLOB NOT NULL,sha256 TEXT NOT NULL,updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS channel_messages(id TEXT PRIMARY KEY,channel_id TEXT NOT NULL REFERENCES channels(id),sequence INTEGER NOT NULL,created_at INTEGER NOT NULL,author TEXT NOT NULL,author_name TEXT NOT NULL,text TEXT NOT NULL,kind TEXT NOT NULL,mentions TEXT NOT NULL,reply_to TEXT,request_id TEXT,acknowledgment_of TEXT,client_message_id TEXT NOT NULL,fingerprint TEXT NOT NULL,UNIQUE(channel_id,sequence));
 CREATE TABLE IF NOT EXISTS channel_message_notices(message_id TEXT PRIMARY KEY REFERENCES channel_messages(id) ON DELETE CASCADE,metadata TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS channel_message_attachments(message_id TEXT PRIMARY KEY REFERENCES channel_messages(id) ON DELETE CASCADE,attachments TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS channel_messages_time ON channel_messages(channel_id,sequence);
 CREATE INDEX IF NOT EXISTS channel_messages_created ON channel_messages(channel_id,created_at DESC,id DESC);
 CREATE TABLE IF NOT EXISTS channel_deliveries(channel_id TEXT NOT NULL REFERENCES channels(id),entry_id TEXT NOT NULL,kind TEXT NOT NULL,employee_id TEXT NOT NULL,mode TEXT NOT NULL,status TEXT NOT NULL,session_id TEXT,queue_id TEXT,task_id TEXT,error TEXT,delivered_at INTEGER,read_at INTEGER,ack_message_id TEXT,PRIMARY KEY(channel_id,entry_id,employee_id));
 CREATE TABLE IF NOT EXISTS channel_user_reads(entry_id TEXT PRIMARY KEY,read_at INTEGER);
 CREATE TABLE IF NOT EXISTS channel_engines(channel_id TEXT PRIMARY KEY REFERENCES channels(id),config TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS channel_source_owners(source_id TEXT PRIMARY KEY REFERENCES sources(id),employee_id TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS channel_avatars(channel_id TEXT PRIMARY KEY REFERENCES channels(id),name TEXT NOT NULL,mime_type TEXT NOT NULL,data BLOB NOT NULL,sha256 TEXT NOT NULL,updated_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS collector_activity(collector_id TEXT PRIMARY KEY REFERENCES collectors(id),last_seen_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS collector_sync(collector_id TEXT PRIMARY KEY REFERENCES collectors(id) ON DELETE CASCADE,delivered_revision INTEGER NOT NULL,applied_revision INTEGER,applied_at INTEGER);
 CREATE TABLE IF NOT EXISTS channel_stats(channel_id TEXT PRIMARY KEY,enabled_source_count INTEGER NOT NULL DEFAULT 0,active_post_count INTEGER NOT NULL DEFAULT 0,saved_post_count INTEGER NOT NULL DEFAULT 0,unread_count INTEGER NOT NULL DEFAULT 0,first_unread_id TEXT,first_unread_kind TEXT,last_post_id TEXT,last_post_title TEXT,last_post_at INTEGER,last_post_source_name TEXT,last_msg_id TEXT,updated_at INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS post_syntheses(id TEXT PRIMARY KEY,post_id TEXT NOT NULL,channel_id TEXT NOT NULL,employee_id TEXT NOT NULL,employee_name TEXT,session_id TEXT,preset TEXT,summary_md TEXT NOT NULL,status TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS post_syntheses_post_updated ON post_syntheses(post_id,updated_at DESC);
`)
 const columns=new Set((connection.prepare('PRAGMA table_info(channels)').all() as {name:string}[]).map(row=>row.name));if(!columns.has('admin_ids'))connection.exec("ALTER TABLE channels ADD COLUMN admin_ids TEXT NOT NULL DEFAULT '[]'");if(!columns.has('revision'))connection.exec('ALTER TABLE channels ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
 // Existing content has unknown user-reading history, not fabricated timestamps or retroactive unread.
 if(!one("SELECT 1 FROM metadata WHERE key='user_reads_initialized'"))transaction(()=>{
  run("INSERT OR IGNORE INTO channel_user_reads SELECT id,NULL FROM posts WHERE state='active' AND (saved_at IS NOT NULL OR expires_at>?)",Date.now())
  run("INSERT OR IGNORE INTO channel_user_reads SELECT id,NULL FROM channel_messages WHERE json_extract(author,'$.kind')='agent'")
  run("INSERT INTO metadata VALUES('user_reads_initialized','1')")
 })
 const postColumns=new Set((connection.prepare('PRAGMA table_info(posts)').all() as {name:string}[]).map(row=>row.name));if(!postColumns.has('remote_files'))connection.exec("ALTER TABLE posts ADD COLUMN remote_files TEXT NOT NULL DEFAULT '[]'");if(!postColumns.has('telegram'))connection.exec('ALTER TABLE posts ADD COLUMN telegram TEXT');
 connection.exec(`
  CREATE TABLE IF NOT EXISTS channel_file_imports(post_id TEXT NOT NULL,file_id TEXT NOT NULL,sha256 TEXT NOT NULL,path TEXT NOT NULL,saved_at INTEGER NOT NULL,PRIMARY KEY(post_id,file_id));
  CREATE TABLE IF NOT EXISTS channel_storage(channel_id TEXT PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,config TEXT NOT NULL,updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS channel_asset_locations(asset_key TEXT PRIMARY KEY,kind TEXT NOT NULL,asset_id TEXT NOT NULL,channel_id TEXT NOT NULL,storage_rel TEXT NOT NULL,sha256 TEXT,bytes INTEGER,mime_type TEXT,name TEXT,updated_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS channel_asset_locations_channel ON channel_asset_locations(channel_id,kind);
  CREATE INDEX IF NOT EXISTS channel_asset_locations_lookup ON channel_asset_locations(kind,asset_id);
  CREATE TABLE IF NOT EXISTS channel_migrations(id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,client_request_id TEXT,fingerprint TEXT,state TEXT NOT NULL,progress TEXT NOT NULL,cleanup_pending INTEGER NOT NULL DEFAULT 0,cleanup_plan TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS channel_migrations_channel ON channel_migrations(channel_id,updated_at DESC);
  CREATE INDEX IF NOT EXISTS channel_migrations_req ON channel_migrations(client_request_id);
 `);
 connection=memoryChannelDatabase(connection)
 statementCache.clear() // Prepared statements belong to the connection that compiled them.
 connection.exec("UPDATE posts SET expires_at=9007199254740991 WHERE state='active' AND (expires_at IS NULL OR expires_at<=0);UPDATE media SET expires_at=9007199254740991 WHERE expires_at IS NULL OR expires_at<=0;")
 connection.exec(`
  CREATE TEMP TRIGGER IF NOT EXISTS stats_channel_insert AFTER INSERT ON channels BEGIN
   INSERT OR IGNORE INTO channel_stats(channel_id,enabled_source_count,active_post_count,saved_post_count,unread_count,updated_at) VALUES(NEW.id,0,0,0,0,NEW.created_at);
  END;
  CREATE TEMP TRIGGER IF NOT EXISTS stats_channel_message_insert AFTER INSERT ON channel_messages BEGIN
   INSERT OR IGNORE INTO channel_stats(channel_id,enabled_source_count,active_post_count,saved_post_count,unread_count,updated_at) VALUES(NEW.channel_id,0,0,0,0,NEW.created_at);
   UPDATE channel_stats
   SET
    last_msg_id=NEW.id,
    unread_count=unread_count+CASE WHEN json_extract(NEW.author,'$.kind')='agent' AND NOT EXISTS(SELECT 1 FROM channel_user_reads r WHERE r.entry_id=NEW.id) THEN 1 ELSE 0 END,
    first_unread_id=CASE WHEN first_unread_id IS NULL AND json_extract(NEW.author,'$.kind')='agent' AND NOT EXISTS(SELECT 1 FROM channel_user_reads r WHERE r.entry_id=NEW.id) THEN NEW.id ELSE first_unread_id END,
    first_unread_kind=CASE WHEN first_unread_id IS NULL AND json_extract(NEW.author,'$.kind')='agent' AND NOT EXISTS(SELECT 1 FROM channel_user_reads r WHERE r.entry_id=NEW.id) THEN 'message' ELSE first_unread_kind END,
    updated_at=NEW.created_at
   WHERE channel_id=NEW.channel_id;
  END;
 `)
 backfillChannelStats(connection)
 connection.exec('DELETE FROM content_dirty')
 return connection
}
export const one=(sql:string,...values:SQLInputValue[])=>stmt(sql).get(...values) as Row|undefined
export const all=(sql:string,...values:SQLInputValue[])=>stmt(sql).all(...values) as Row[]
export const canonicalChannelId=(id:string)=>String(one('SELECT channel_id FROM channel_aliases WHERE alias=?',id)?.channel_id??id)
export const run=(sql:string,...values:SQLInputValue[])=>metadataMutation(db(),sql,()=>stmt(sql).run(...values))
export const revision=(key='revision')=>Number(one('SELECT value FROM metadata WHERE key=?',key)!.value)
export function transaction<T>(work:()=>T):T{return metadataTransaction(db(),work)}
const advanceConfig=()=>run("UPDATE metadata SET value=CAST(value AS INTEGER)+1 WHERE key IN ('revision','config_revision')")
// Save a user configuration and its collector revision together. No listener
// should receive the change (or see a new revision) before both are durable.
export function changeChannelConfig(kind:'sources'|'channels'|'settings',write:()=>string[]|void){
 const channelIds=transaction(()=>{
  const ids=write()
  advanceConfig()
  return ids
 })
 emit({kind,revision:revision('config_revision'),...(channelIds?{channelIds}:{})})
}
export function changed(kind:ChannelEvent['kind'],details:Omit<ChannelEvent,'kind'|'revision'>={}){
 const content=['posts','messages','reads','avatars','source-order','syntheses'].includes(kind)
 if(content)run("UPDATE metadata SET value=CAST(value AS INTEGER)+1 WHERE key='revision'")
 else advanceConfig()
 emit({kind,revision:revision(content?'revision':'config_revision'),...details})
}

const channelFailure=(message:string,code:string,status:number)=>Object.assign(Error(message),{code,status})
const channelKey=(id:unknown)=>{if(typeof id!=='string'||!id.trim()||id!==id.trim())throw Error('Provide a valid post ID');return id}
export function channelMedia(row:Row):ChannelMedia{return {id:row.id,name:row.name,mimeType:row.mime_type,bytes:row.bytes,sha256:row.sha256}}
function channelIsRemoteStorage(channelId:unknown):boolean{
 if(typeof channelId!=='string'||!channelId)return false
 const row=one('SELECT config FROM channel_storage WHERE channel_id=?',channelId)
 if(!row?.config)return false
 try{return JSON.parse(String(row.config))?.kind==='remote'}catch{return false}
}
export function projectChannelDocuments(row:Row,existsCache=new Map<string,boolean>()){
 const docs=row.remote_files&&row.remote_files!=='[]'?(JSON.parse(row.remote_files) as ChannelDocument[]):[]
 if(!docs.length)return []
 const importsByKey=new Map<string,string>()
 for(const item of all('SELECT file_id,sha256,path FROM channel_file_imports WHERE post_id=?',row.id)){
  importsByKey.set(`${item.file_id}\n${item.sha256}`,String(item.path))
 }
 if(!importsByKey.size)return docs
 const isRemote=channelIsRemoteStorage(row.channel_id)
 const remoteLocByKey=new Map<string,string>()
 if(isRemote){
  const assetKeys=docs.map(file=>`file_import:${row.id}:${file.id}`)
  for(const loc of all('SELECT asset_key,storage_rel FROM channel_asset_locations WHERE asset_key IN (SELECT value FROM json_each(?))',JSON.stringify(assetKeys))){
   remoteLocByKey.set(String(loc.asset_key),String(loc.storage_rel))
  }
 }
 const fileExists=(target:string)=>{let ok=existsCache.get(target);if(ok===undefined){ok=fs.existsSync(target);existsCache.set(target,ok)}return ok}
 return docs.map(file=>{
  const savedPath=importsByKey.get(`${file.id}\n${file.sha256??''}`)
  if(!savedPath)return file
  if(isRemote){
   const rel=remoteLocByKey.get(`file_import:${row.id}:${file.id}`)??(path.isAbsolute(savedPath)?path.basename(savedPath):savedPath)
   return {...file,savedPath:rel}
  }
  return {...file,...(fileExists(savedPath)?{savedPath:path.basename(savedPath)}:{})}
 })
}
function assembleChannelPost(row:Row,documents:ChannelDocument[],files:Row[],avatarSha256?:string):ChannelPost{
 const source=row.plugin==='youtube'?{...row,title:withoutSummaryHeading(row.title??''),body:withoutSummaryHeading(row.body??'')}:row
 return {...(source.telegram?{telegram:JSON.parse(source.telegram)}:{}),...(documents.length?{files:documents}:{}),...(avatarSha256?{sourceAvatar:{sourceId:source.source_id,sha256:avatarSha256}}:{}),id:source.id,sourceId:source.source_id,externalId:source.external_id,channelId:source.channel_id,appLink:formatNewsPostUri(source.channel_id,source.id),sourceName:source.source_name,plugin:source.plugin,title:source.title,body:source.body,...(source.url?{url:source.url}:{}),...(source.author_name?{authorName:source.author_name}:{}),...(source.author_url?{authorUrl:source.author_url}:{}),...(source.avatar_media_id?{avatarMediaId:source.avatar_media_id}:{}),publishedAt:source.published_at,receivedAt:source.received_at,updatedAt:source.updated_at,expiresAt:source.expires_at,contentHash:source.content_hash,saved:source.saved_at!==null,...(source.saved_at!==null?{savedAt:source.saved_at}:{}),media:files.map(channelMedia)}
}
export function projectChannelPost(row:Row):ChannelPost{
 return projectChannelPosts([row])[0]
}
export function projectChannelPosts(rows:Row[]):ChannelPost[]{
 if(!rows.length)return []
 const mediaPostIds:string[]=[],filePostIds:string[]=[],sourceIds=new Set<string>()
 const parsedMediaIds=new Map<string,string[]>(),parsedDocs=new Map<string,ChannelDocument[]>()
 for(const row of rows){
  sourceIds.add(String(row.source_id))
  const ids=row.media_ids&&row.media_ids!=='[]'?(JSON.parse(row.media_ids) as string[]):[]
  parsedMediaIds.set(row.id,ids)
  if(ids.length)mediaPostIds.push(row.id)
  const docs=row.remote_files&&row.remote_files!=='[]'?(JSON.parse(row.remote_files) as ChannelDocument[]):[]
  parsedDocs.set(row.id,docs)
  if(docs.length)filePostIds.push(row.id)
 }
 const mediaByPost=new Map<string,Map<string,Row>>()
 if(mediaPostIds.length){
  for(const item of all('SELECT * FROM media WHERE post_id IN (SELECT value FROM json_each(?))',JSON.stringify(mediaPostIds))){
   let map=mediaByPost.get(item.post_id)
   if(!map){map=new Map();mediaByPost.set(item.post_id,map)}
   map.set(String(item.id),item)
  }
 }
 const importsByKey=new Map<string,string>()
 const remoteLocByKey=new Map<string,string>()
 const remoteChannels=new Set<string>()
 if(filePostIds.length){
  for(const item of all('SELECT post_id,file_id,sha256,path FROM channel_file_imports WHERE post_id IN (SELECT value FROM json_each(?))',JSON.stringify(filePostIds))){
   importsByKey.set(`${item.post_id}\n${item.file_id}\n${item.sha256}`,String(item.path))
  }
  if(importsByKey.size){
   const channelIds=[...new Set(rows.filter(r=>parsedDocs.get(r.id)?.length).map(r=>String(r.channel_id)))]
   if(channelIds.length){
    for(const st of all('SELECT channel_id,config FROM channel_storage WHERE channel_id IN (SELECT value FROM json_each(?))',JSON.stringify(channelIds))){
     try{if(JSON.parse(String(st.config))?.kind==='remote')remoteChannels.add(String(st.channel_id))}catch{}
    }
   }
   if(remoteChannels.size){
    const remoteAssetKeys:string[]=[]
    for(const row of rows){
     if(!remoteChannels.has(String(row.channel_id)))continue
     for(const doc of parsedDocs.get(row.id)??[])remoteAssetKeys.push(`file_import:${row.id}:${doc.id}`)
    }
    if(remoteAssetKeys.length){
     for(const loc of all('SELECT asset_key,storage_rel FROM channel_asset_locations WHERE asset_key IN (SELECT value FROM json_each(?))',JSON.stringify(remoteAssetKeys))){
      remoteLocByKey.set(String(loc.asset_key),String(loc.storage_rel))
     }
    }
   }
  }
 }
 const avatars=new Map<string,string>()
 for(const item of all('SELECT source_id,sha256 FROM source_avatars WHERE source_id IN (SELECT value FROM json_each(?))',JSON.stringify([...sourceIds]))){
  avatars.set(String(item.source_id),String(item.sha256))
 }
 const existsCache=new Map<string,boolean>()
 const fileExists=(target:string)=>{let ok=existsCache.get(target);if(ok===undefined){ok=fs.existsSync(target);existsCache.set(target,ok)}return ok}
 return rows.map(row=>{
  const isRemote=remoteChannels.has(String(row.channel_id))
  const docs=(parsedDocs.get(row.id)??[]).map(file=>{
   const savedPath=importsByKey.get(`${row.id}\n${file.id}\n${file.sha256??''}`)
   if(!savedPath)return file
   if(isRemote){
    const rel=remoteLocByKey.get(`file_import:${row.id}:${file.id}`)??(path.isAbsolute(savedPath)?path.basename(savedPath):savedPath)
    return {...file,savedPath:rel}
   }
   return {...file,...(fileExists(savedPath)?{savedPath:path.basename(savedPath)}:{})}
  })
  const ids=parsedMediaIds.get(row.id)??[],postMedia=mediaByPost.get(row.id)
  const files=postMedia?ids.map(id=>postMedia.get(id)).filter((value):value is Row=>!!value):[]
  const avatarSha256=avatars.get(String(row.source_id))??archiveAvatars.get(row.source_id)?.sha256
  return assembleChannelPost(row,docs,files,avatarSha256)
 })
}
export const postSelect='SELECT p.*,s.channel_id,s.name AS source_name,s.plugin FROM posts p JOIN sources s ON s.id=p.source_id'
export function liveChannelPost(id:unknown){const row=one(postSelect+' WHERE p.id=?',channelKey(id));if(!row)throw channelFailure('Unknown news item','POST_NOT_FOUND',404);if(row.state!=='active'||row.saved_at===null&&row.expires_at<=Date.now())throw channelFailure('This news item was deleted or expired','POST_GONE',410);return row}

const BACKFILL_CHANNEL_STATS_SQL=`
  INSERT OR REPLACE INTO channel_stats(
   channel_id,enabled_source_count,active_post_count,saved_post_count,unread_count,
   first_unread_id,first_unread_kind,last_post_id,last_post_title,last_post_at,
   last_post_source_name,last_msg_id,updated_at
  )
  WITH
   src_counts AS (
    SELECT channel_id,SUM(CASE WHEN enabled=1 THEN 1 ELSE 0 END) AS enabled_source_count
    FROM sources GROUP BY channel_id
   ),
   post_agg AS (
    SELECT channel_id,active_post_count,saved_post_count,id AS last_post_id,title AS last_post_title,published_at AS last_post_at,source_name AS last_post_source_name
    FROM (
     SELECT
      s.channel_id,
      COUNT(*) OVER (PARTITION BY s.channel_id) AS active_post_count,
      SUM(CASE WHEN p.saved_at IS NOT NULL THEN 1 ELSE 0 END) OVER (PARTITION BY s.channel_id) AS saved_post_count,
      ROW_NUMBER() OVER (PARTITION BY s.channel_id ORDER BY p.published_at DESC,p.id DESC) AS rn,
      p.id,p.title,p.published_at,s.name AS source_name
     FROM posts p JOIN sources s ON s.id=p.source_id
     WHERE p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?)
    ) WHERE rn=1
   ),
   unread_agg AS (
    SELECT channel_id,unread_count,id AS first_unread_id,kind AS first_unread_kind
    FROM (
     SELECT
      channel_id,id,kind,time,
      COUNT(*) OVER (PARTITION BY channel_id) AS unread_count,
      ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY time ASC,id COLLATE BINARY ASC) AS rn
     FROM (
      SELECT s.channel_id,p.id,'news' AS kind,p.published_at AS time
      FROM posts p JOIN sources s ON s.id=p.source_id
      LEFT JOIN channel_user_reads r ON r.entry_id=p.id
      WHERE p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND r.entry_id IS NULL
      UNION ALL
      SELECT m.channel_id,m.id,'message' AS kind,m.created_at AS time
      FROM channel_messages m
      LEFT JOIN channel_user_reads r ON r.entry_id=m.id
      WHERE json_extract(m.author,'$.kind')='agent' AND r.entry_id IS NULL
     )
    ) WHERE rn=1
   ),
   msg_agg AS (
    SELECT channel_id,id AS last_msg_id
    FROM (
     SELECT channel_id,id,ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY sequence DESC) AS rn
     FROM channel_messages
    ) WHERE rn=1
   )
  SELECT
   c.id,
   COALESCE(sc.enabled_source_count,0),
   COALESCE(pa.active_post_count,0),
   COALESCE(pa.saved_post_count,0),
   COALESCE(ua.unread_count,0),
   ua.first_unread_id,
   ua.first_unread_kind,
   pa.last_post_id,
   pa.last_post_title,
   pa.last_post_at,
   pa.last_post_source_name,
   ma.last_msg_id,
   ?
  FROM channels c
  LEFT JOIN src_counts sc ON sc.channel_id=c.id
  LEFT JOIN post_agg pa ON pa.channel_id=c.id
  LEFT JOIN unread_agg ua ON ua.channel_id=c.id
  LEFT JOIN msg_agg ma ON ma.channel_id=c.id
 `

/** Backfill materialized channel_stats in a single batch SQL pass on DB open/migration. */
export function backfillChannelStats(target?:DatabaseSync,now=Date.now()):void{
 if(!target||target===connection){stmt(BACKFILL_CHANNEL_STATS_SQL).run(now,now,now);return}
 target.prepare(BACKFILL_CHANNEL_STATS_SQL).run(now,now,now)
}

const RECOMPUTE_CHANNEL_STATS_SQL=`
 INSERT OR REPLACE INTO channel_stats(
  channel_id,enabled_source_count,active_post_count,saved_post_count,unread_count,
  first_unread_id,first_unread_kind,last_post_id,last_post_title,last_post_at,
  last_post_source_name,last_msg_id,updated_at
 )
 WITH
  active_posts AS (
   SELECT
    p.id,p.title,p.published_at,s.name AS source_name,
    COUNT(*) OVER () AS active_count,
    SUM(CASE WHEN p.saved_at IS NOT NULL THEN 1 ELSE 0 END) OVER () AS saved_count,
    ROW_NUMBER() OVER (ORDER BY p.published_at DESC,p.id DESC) AS rn
   FROM posts p JOIN sources s ON s.id=p.source_id
   WHERE s.channel_id=?1 AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?2)
  ),
  last_post AS (
   SELECT active_count,saved_count,id,title,published_at,source_name
   FROM active_posts WHERE rn=1
  ),
  unread AS (
   SELECT id,kind,COUNT(*) OVER () AS count
   FROM (
    SELECT p.id,'news' AS kind,p.published_at AS time
    FROM posts p JOIN sources s ON s.id=p.source_id
    LEFT JOIN channel_user_reads r ON r.entry_id=p.id
    WHERE s.channel_id=?1 AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?2) AND r.entry_id IS NULL
    UNION ALL
    SELECT m.id,'message' AS kind,m.created_at AS time
    FROM channel_messages m
    LEFT JOIN channel_user_reads r ON r.entry_id=m.id
    WHERE m.channel_id=?1 AND json_extract(m.author,'$.kind')='agent' AND r.entry_id IS NULL
   )
   ORDER BY time ASC,id COLLATE BINARY ASC LIMIT 1
  )
 SELECT
  ?1,
  COALESCE((SELECT SUM(CASE WHEN enabled=1 THEN 1 ELSE 0 END) FROM sources WHERE channel_id=?1),0),
  COALESCE((SELECT active_count FROM last_post),0),
  COALESCE((SELECT saved_count FROM last_post),0),
  COALESCE((SELECT count FROM unread),0),
  (SELECT id FROM unread),
  (SELECT kind FROM unread),
  (SELECT id FROM last_post),
  (SELECT title FROM last_post),
  (SELECT published_at FROM last_post),
  (SELECT source_name FROM last_post),
  (SELECT id FROM channel_messages WHERE channel_id=?1 ORDER BY sequence DESC LIMIT 1),
  ?2
`

/** Recompute materialized stats for a single channel (used on head/tail removal or channel consolidation). */
export function recomputeChannelStats(channelId:string,now=Date.now()):void{
 stmt(RECOMPUTE_CHANNEL_STATS_SQL).run(channelId,now)
}

function entryTimeForStats(entryId:string,kind:string):number|null{
 if(kind==='message'){
  const row=stmt('SELECT created_at AS time FROM channel_messages WHERE id=?').get(entryId) as Row|undefined
  return row?Number(row.time):null
 }
 const row=stmt('SELECT published_at AS time FROM posts WHERE id=?').get(entryId) as Row|undefined
 return row?Number(row.time):null
}

/** O(1) incremental channel_stats update on post insert or update. */
export function onChannelStatsPostUpsert(args:{channelId:string;postId:string;title:string;publishedAt:number;sourceName:string;isNew:boolean;now?:number}):void{
 const now=args.now??Date.now()
 const current=stmt('SELECT * FROM channel_stats WHERE channel_id=?').get(args.channelId) as Row|undefined
 if(!current){recomputeChannelStats(args.channelId,now);return}
 if(!args.isNew){
  if(current.last_post_id===args.postId){
   stmt('UPDATE channel_stats SET last_post_title=?,last_post_source_name=?,updated_at=? WHERE channel_id=?').run(args.title,args.sourceName,now,args.channelId)
  }
  return
 }
 const updateLast=!current.last_post_id||args.publishedAt>Number(current.last_post_at)||(args.publishedAt===Number(current.last_post_at)&&args.postId>String(current.last_post_id))
 let nextFirstId=current.first_unread_id as string|null
 let nextFirstKind=current.first_unread_kind as string|null
 if(!nextFirstId){
  nextFirstId=args.postId
  nextFirstKind='news'
 }else{
  const firstTime=entryTimeForStats(nextFirstId,String(nextFirstKind??'news'))
  if(firstTime===null||args.publishedAt<firstTime||(args.publishedAt===firstTime&&args.postId<nextFirstId)){
   nextFirstId=args.postId
   nextFirstKind='news'
  }
 }
 stmt(`UPDATE channel_stats SET
  active_post_count=active_post_count+1,
  unread_count=unread_count+1,
  first_unread_id=?,
  first_unread_kind=?,
  last_post_id=?,
  last_post_title=?,
  last_post_at=?,
  last_post_source_name=?,
  updated_at=?
  WHERE channel_id=?`).run(
  nextFirstId,
  nextFirstKind,
  updateLast?args.postId:current.last_post_id,
  updateLast?args.title:current.last_post_title,
  updateLast?args.publishedAt:current.last_post_at,
  updateLast?args.sourceName:current.last_post_source_name,
  now,
  args.channelId
 )
}

/** Incremental channel_stats update on post delete/expiry. */
export function onChannelStatsPostRemoved(channelId:string,postId:string,wasSaved:boolean,wasUnread:boolean,now=Date.now()):void{
 const current=stmt('SELECT last_post_id,first_unread_id FROM channel_stats WHERE channel_id=?').get(channelId) as Row|undefined
 if(!current||current.last_post_id===postId||(wasUnread&&current.first_unread_id===postId)){
  recomputeChannelStats(channelId,now)
  return
 }
 stmt('UPDATE channel_stats SET active_post_count=MAX(0,active_post_count-1),saved_post_count=MAX(0,saved_post_count-?),unread_count=MAX(0,unread_count-?),updated_at=? WHERE channel_id=?').run(
  wasSaved?1:0,
  wasUnread?1:0,
  now,
  channelId
 )
}

/** O(1) incremental channel_stats update on post save toggle. */
export function onChannelStatsSaveToggle(channelId:string,savedDelta:number,now=Date.now()):void{
 if(!savedDelta)return
 const res=stmt('UPDATE channel_stats SET saved_post_count=MAX(0,saved_post_count+?),updated_at=? WHERE channel_id=?').run(savedDelta,now,channelId)
 if(!res.changes)recomputeChannelStats(channelId,now)
}

/** Incremental channel_stats update on source add/toggle/rename/move. */
export function onChannelStatsSourceChange(channelId:string,now=Date.now(),sourceRenamed?:{sourceId:string;name:string}):void{
 const current=stmt('SELECT last_post_id FROM channel_stats WHERE channel_id=?').get(channelId) as Row|undefined
 if(!current){recomputeChannelStats(channelId,now);return}
 const enabled=Number((stmt('SELECT COUNT(*) AS n FROM sources WHERE channel_id=? AND enabled=1').get(channelId) as Row)?.n??0)
 if(sourceRenamed&&current.last_post_id){
  const match=stmt('SELECT 1 FROM posts WHERE id=? AND source_id=?').get(current.last_post_id,sourceRenamed.sourceId)
  if(match){
   stmt('UPDATE channel_stats SET enabled_source_count=?,last_post_source_name=?,updated_at=? WHERE channel_id=?').run(enabled,sourceRenamed.name,now,channelId)
   return
  }
 }
 stmt('UPDATE channel_stats SET enabled_source_count=?,updated_at=? WHERE channel_id=?').run(enabled,now,channelId)
}

/** Incremental channel_stats update on user read acknowledgment. */
export function onChannelStatsAcknowledge(channelId:string,summary:{unreadCount:number;firstUnread?:{id:string;kind:'news'|'message'}},now=Date.now()):void{
 const res=stmt('UPDATE channel_stats SET unread_count=?,first_unread_id=?,first_unread_kind=?,updated_at=? WHERE channel_id=?').run(
  summary.unreadCount,
  summary.firstUnread?.id??null,
  summary.firstUnread?.kind??null,
  now,
  channelId
 )
 if(!res.changes)recomputeChannelStats(channelId,now)
}

function projectPostSynthesis(row:Row):HubPostSynthesis{
 return {
  id:String(row.id),
  postId:String(row.post_id),
  channelId:String(row.channel_id),
  employeeId:String(row.employee_id),
  ...(row.employee_name?{employeeName:String(row.employee_name)}:{}),
  ...(row.session_id?{sessionId:String(row.session_id)}:{}),
  ...(row.preset?{preset:String(row.preset) as HubAgentPresetId}:{}),
  summaryMd:String(row.summary_md),
  status:row.status as HubPostSynthesis['status'],
  createdAt:Number(row.created_at),
  updatedAt:Number(row.updated_at),
 }
}

export type UpsertPostSynthesisInput={
 id?:string
 postId:string
 channelId:string
 employeeId:string
 employeeName?:string
 sessionId?:string
 preset?:HubAgentPresetId
 summaryMd:string
 status:'streaming'|'done'|'error'
}

export function upsertPostSynthesis(input:UpsertPostSynthesisInput):HubPostSynthesis{
 const now=Date.now()
 const id=input.id&&input.id.trim()?input.id.trim():'syn_'+randomUUID()
 const existing=one('SELECT created_at FROM post_syntheses WHERE id=?',id)
 const createdAt=existing?Number(existing.created_at):now
 run(
  `INSERT INTO post_syntheses(id,post_id,channel_id,employee_id,employee_name,session_id,preset,summary_md,status,created_at,updated_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?)
   ON CONFLICT(id) DO UPDATE SET
    employee_id=excluded.employee_id,
    employee_name=COALESCE(excluded.employee_name,post_syntheses.employee_name),
    session_id=COALESCE(excluded.session_id,post_syntheses.session_id),
    preset=COALESCE(excluded.preset,post_syntheses.preset),
    summary_md=excluded.summary_md,
    status=excluded.status,
    updated_at=excluded.updated_at`,
  id,
  input.postId,
  input.channelId,
  input.employeeId,
  input.employeeName??null,
  input.sessionId??null,
  input.preset??null,
  input.summaryMd,
  input.status,
  createdAt,
  now
 )
 return projectPostSynthesis(one('SELECT * FROM post_syntheses WHERE id=?',id)!)
}

export function listPostSyntheses(postId:string):HubPostSynthesis[]{
 return all('SELECT * FROM post_syntheses WHERE post_id=? ORDER BY updated_at DESC,id DESC',postId).map(projectPostSynthesis)
}
