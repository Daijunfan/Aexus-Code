import {knowledgeSource} from '../shared/knowledge-sources'
import {safeJsonParse} from '../shared/text'
import {CHANNEL_FETCH_APIS} from '../shared/channel-fetch'
import {CHANNEL_FILTER_FIELDS,normalizeChannelFilter} from '../shared/channel-filter'
import {appendChannelFilters,validateChannelSources} from './channel-filters'
import {channelSourceOrder,orderedChannelSources} from './channel-source-order'
import {fetchChannelMessages} from './channel-fetch'
import {clearEphemeralChannelEntryAccess,ephemeralChannelPostSnapshot,hasEphemeralChannelEntryAccess} from './channel-content-policy'
import {channelAccess,channelReaderIds,canReadChannel,requireChannelReader,channelSourceLevel,requireChannelSourceReader,readableChannelSources,canDiscoverChannel,requireDiscoverableChannel,filterReadableNewsSources} from './channel-access'
import {channelMemberIds,channelOffices} from './channel-members'
import {requireConversation} from './conversation-policy'
import {controlChanged} from './conversation-policy'
import {channelDocuments,channelFileStatus,cloudDocumentSource,downloadChannelFile} from './channel-files'
import {notifyNewsArrived,reconcileSchedules} from './scheduler/service'
import {validatedChannelImage,putSourceAvatar,putSourceAvatarAsync,sourceAvatar,readSourceAvatar,readSourceAvatarAsync} from './channel-avatars'
import {channelEngine,validateChannelEngine,storeChannelEngine,syncEmployeeSources,createProcessSource,employeePublishingSource,sourceEmployee,collectorAllowsSource,authorizeSourcePublisher,assertExternalChannel,recordCollectorActivity,channelConnection,putChannelAvatar,putChannelAvatarAsync,customChannelAvatar,readChannelAvatar,readChannelAvatarAsync} from './channel-engines'
import {
 channelMediaRelPath,
 channelRemoteTarget,
 closeChannelStoragePool,
 deleteAssetLocation,
 deleteChannelAssetRelPaths,
 effectiveChannelStorage,
 getAssetLocation,
 getChannelStorage,
 getChannelStorageInfo,
 listAllChannelStorage,
 mimeExtension,
 normalizeChannelStorageInput,
 parseChannelStorage,
 prepareChannelStorage,
 prepareChannelStorageLocalSync,
 putChannelAssetBytes,
 putChannelAssetBytesLocalSync,
 recordMigrationDelta,
 setAssetLocation,
 setChannelStorage,
 withChannelWriteGuard,
} from './channel-storage'
import {getChannelMigrationStatus,migrateChannelStorage} from './channel-migration'
import {readStoreReadOnly} from './store'
import type {ChannelEngineInput} from '../shared/channels'
import {updateChannelAdmins,channelAdminIds,freezeChannelNews,deliverChannelNews,channelHistory,channelContext,sendChannelMessage,postChannelMessage,getChannelMessage} from './channel-discussion'
import {channelTimeline,channelTimelineScope} from './channel-timeline'
import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import type {SQLInputValue} from 'node:sqlite'
import type {ChannelReadSummary,ChannelReadState,ChannelReadEntry,ChannelAcknowledgment} from '../shared/channels'
import type {HubAgentPresetId} from '../shared/hub-agent'
import {authorize,requestContext,isAppAdministrator,requireAppAdministrator} from './authorization'
import {CHANNEL_PLUGINS,CHANNEL_PLATFORM_NAMES,CHANNEL_POLL_SECONDS,CHANNEL_IMAGE_LIMIT,NEWS_RETENTION_MS,type ChannelSettings,type ChannelRecord,type ChannelSource,type ChannelPost,type ChannelView,type ChannelPostPage,type ChannelMedia,type ChannelSourceInput,type ChannelSourcePatch,type ChannelPublishInput,type ChannelPublishResult,type ChannelMediaInput,type ChannelCollector,type CollectorConfig,type ChannelEvent,type ChannelFileRef} from '../shared/channels'

import {directory,mediaDirectory,db,one,all,run,revision,transaction,changed,closeChannelStore,archiveSources,archiveAvatars,canonicalChannelId,type Row,channelMedia as media,projectChannelPost as projected,projectChannelPosts as projectedMany,postSelect,liveChannelPost as livePost,recomputeChannelStats,onChannelStatsPostUpsert,onChannelStatsPostRemoved,onChannelStatsSaveToggle,onChannelStatsSourceChange,onChannelStatsAcknowledge,upsertPostSynthesis,listPostSyntheses} from './channel-store'
import {collectorReceived,collectorDelivery,acknowledgeSubscriptions,subscriptionStatus} from './channel-subscription-sync'
import {cloudHostTarget,listCloudHosts} from './cloud-hosts'
import {channelStorageSettings,channelStorageRpc,configureChannelStorage,exchangeChannelStorage,completeChannelStorage} from './channel-storage-transport'
import {beforeChannelRequest,flushChannelContent,cacheChannelAsset,channelAsset,loadChannelAsset,ensureChannelContent,channelArchivePage,channelArchiveTimeline,refreshChannelSummaries,invalidateChannelSummaries,channelContentStatus,clearAbsentChannelPost} from './channel-content'
import {discoveryPosts} from './channel-discovery'
export {setChannelStoreEmitter as setChannelsEmitter} from './channel-store'
let timer:ReturnType<typeof setInterval>|undefined,channelLifecycleGen=0,pruningNews=false,summariesWarmed=false,archiveSummariesDirty=true
const fail=(message:string,code='INVALID_CHANNEL_REQUEST',status=400)=>Object.assign(Error(message),{code,status})
const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
const postId=(sourceId:string,externalId:string)=>'np_'+hash(JSON.stringify([sourceId,externalId]))
const fields=(value:Record<string,unknown>,allowed:string[])=>{for(const key of Object.keys(value))if(value[key]!==undefined&&!allowed.includes(key))throw fail('Unknown channel field: '+key)}
const text=(value:unknown,label:string,max=500)=>{if(typeof value!=='string'||!value.trim()||value.length>max)throw fail('Provide a valid '+label);return value.trim()}
const optionalText=(value:unknown,label:string,max=500)=>value===undefined?undefined:text(value,label,max)
const webUrl=(value:unknown)=>{if(value===undefined||value==='')return undefined;const url=new URL(text(value,'HTTP URL',4096));if(!['http:','https:'].includes(url.protocol))throw fail('Use an HTTP or HTTPS URL');return url.href}
const timestamp=(value:unknown,now=Date.now())=>{if(!Number.isSafeInteger(value)||Number(value)<0||Number(value)>now+300000)throw fail('publishedAt must be Unix milliseconds, not a future date');return Number(value)}
const positive=(value:unknown,label:string)=>{if(!Number.isSafeInteger(value)||Number(value)<1)throw fail('Provide a positive '+label);return Number(value)}
export function getChannelSettings():ChannelSettings{return JSON.parse(one("SELECT value FROM metadata WHERE key='settings'")!.value)}
function settings(patch?:Record<string,unknown>){
 const current=getChannelSettings();if(patch===undefined)return current
 fields(patch,['enabled','port']);if(patch.enabled!==undefined&&typeof patch.enabled!=='boolean')throw fail('enabled must be boolean')
 if(patch.port!==undefined&&(!Number.isInteger(patch.port)||Number(patch.port)<1024||Number(patch.port)>65535))throw fail('Choose a listener port from 1024 to 65535')
 const next={...current,...patch,host:'127.0.0.1' as const};run("UPDATE metadata SET value=? WHERE key='settings'",JSON.stringify(next));changed('settings');return next
}
function channelRow(id:unknown){const row=one('SELECT * FROM channels WHERE id=?',canonicalChannelId(text(id,'channel ID')));if(!row)throw fail('Unknown news channel','CHANNEL_NOT_FOUND',404);return row}
function sourceRow(id:unknown){const row=one('SELECT * FROM sources WHERE id=?',text(id,'source ID'));if(!row)throw fail('Unknown news source','SOURCE_NOT_FOUND',404);return row}
const record=(row:Row):ChannelRecord=>({...channelOffices(row.id),readerIds:channelReaderIds(row.id),id:row.id,name:row.name,kind:row.kind,createdAt:row.created_at,updatedAt:row.updated_at,adminIds:channelAdminIds(row.id),revision:row.revision,engine:channelEngine(row.id)})
const cmpBin=(a:string,b:string)=>a<b?-1:a>b?1:0
const unreadEntries="SELECT p.id,'news' AS kind,p.published_at AS time FROM posts p JOIN sources s ON s.id=p.source_id LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND r.entry_id IS NULL UNION ALL SELECT m.id,'message' AS kind,m.created_at AS time FROM channel_messages m LEFT JOIN channel_user_reads r ON r.entry_id=m.id WHERE m.channel_id=? AND json_extract(m.author,'$.kind')='agent' AND r.entry_id IS NULL"
function readSummary(id:string,now=Date.now()):ChannelReadSummary{
 if(archiveSources.size){
  const archIds=all('SELECT id FROM sources WHERE channel_id=?',id).map(row=>String(row.id)).filter(sid=>archiveSources.has(sid))
  if(archIds.length){
   const archJson=JSON.stringify(archIds)
   const localFirst=one("SELECT id,kind,time,COUNT(*) OVER() AS count FROM (SELECT p.id,'news' AS kind,p.published_at AS time FROM posts p JOIN sources s ON s.id=p.source_id LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.source_id NOT IN (SELECT value FROM json_each(?)) AND r.entry_id IS NULL UNION ALL SELECT m.id,'message' AS kind,m.created_at AS time FROM channel_messages m LEFT JOIN channel_user_reads r ON r.entry_id=m.id WHERE m.channel_id=? AND json_extract(m.author,'$.kind')='agent' AND r.entry_id IS NULL) ORDER BY time ASC,id COLLATE BINARY ASC LIMIT 1",id,now,archJson,id)
   const summaries=archIds.map(sid=>archiveSources.get(sid)!)
   const firstArch=summaries.flatMap(row=>row.firstUnread?[row.firstUnread]:[]).sort((a,b)=>a.published_at-b.published_at||cmpBin(String(a.id),String(b.id)))[0]
   const cands=[...(localFirst?[{id:String(localFirst.id),kind:localFirst.kind as 'news'|'message',time:Number(localFirst.time)}]:[]),...(firstArch?[{id:String(firstArch.id),kind:'news' as const,time:Number(firstArch.published_at)}]:[])].sort((a,b)=>a.time-b.time||cmpBin(a.id,b.id))
   return {unreadCount:Number(localFirst?.count??0)+summaries.reduce((n,row)=>n+row.unread,0),...(cands[0]?{firstUnread:{id:cands[0].id,kind:cands[0].kind}}:{})}
  }
 }
 const first=one('SELECT id,kind,COUNT(*) OVER() AS count FROM ('+unreadEntries+') ORDER BY time,id COLLATE BINARY LIMIT 1',id,now,id)
 return {unreadCount:Number(first?.count??0),...(first?{firstUnread:{id:first.id,kind:first.kind}}:{})}
}
function readEntryIds(input:unknown){if(!Array.isArray(input)||input.length>200||input.some(id=>typeof id!=='string'||!id||id!==id.trim()))throw fail('Choose up to 200 channel entry IDs');return [...new Set(input)] as string[]}
/** Resolve current routing and retention without reading bodies or touching Agent receipts. */
function userReadEntries(channelId:string,ids:string[],now:number):Row[]{
 if(!ids.length)return []
 const postIds:string[]=[],msgIds:string[]=[]
 for(const id of ids)(id.startsWith('np_')?postIds:msgIds).push(id)
 const byId=new Map<string,Row>()
 if(postIds.length){
  for(const row of all("SELECT p.id,s.channel_id,p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AS visible,1 AS incoming,r.entry_id AS known,r.read_at FROM posts p JOIN sources s ON s.id=p.source_id LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE p.id IN (SELECT value FROM json_each(?))",now,JSON.stringify(postIds))){
   byId.set(String(row.id),row)
  }
 }
 if(msgIds.length){
  for(const row of all("SELECT m.id,m.channel_id,1 AS visible,json_extract(m.author,'$.kind')='agent' AS incoming,r.entry_id AS known,r.read_at FROM channel_messages m LEFT JOIN channel_user_reads r ON r.entry_id=m.id WHERE m.id IN (SELECT value FROM json_each(?))",JSON.stringify(msgIds))){
   byId.set(String(row.id),row)
  }
 }
 const result:Row[]=[]
 for(const id of ids){
  const row=byId.get(id)
  if(!row||!row.visible)continue
  if(row.channel_id!==channelId)throw fail('Entry belongs to another channel','CHANNEL_ENTRY_SCOPE_MISMATCH',403)
  result.push(row)
 }
 return result
}
function channelReadState(args:Record<string,any>):ChannelReadState{
 fields(args,['id','entryIds']);const channel=channelRow(args.id),ids=readEntryIds(args.entryIds),now=Date.now()
 const rows=userReadEntries(channel.id,ids,now)
 const entries:ChannelReadEntry[]=rows.map(row=>({id:row.id,state:!row.incoming?'read':!row.known?'unread':row.read_at===null?'unknown':'read',...(row.incoming&&row.read_at!==null?{readAt:row.read_at}:{})}))
 return {id:channel.id,entries,...readSummary(channel.id,now)}
}
function acknowledgeChannel(args:Record<string,any>,notify=true,readAt=Date.now()):ChannelAcknowledgment{
 requireAppAdministrator()
 fields(args,['id','entryIds','all','sourceId','sourceIds']);if((args.sourceId!==undefined||args.sourceIds!==undefined)&&args.all!==true)throw fail('Source reading requires explicit all:true');if(args.all!==undefined&&args.all!==true||args.all===true&&args.entryIds!==undefined||args.all===undefined&&args.entryIds===undefined)throw fail('Choose entryIds or all:true')
 const channel=channelRow(args.id),ids=args.all?[]:readEntryIds(args.entryIds),now=readAt
 const selected=normalizeChannelFilter({sourceId:args.sourceId,sourceIds:args.sourceIds});validateChannelSources(selected,channel.id)
 let changedIds:string[]=[]
 const result=transaction(()=>{
  if(selected.sourceIds){const count=Number(run("INSERT INTO channel_user_reads(entry_id,read_at) SELECT p.id,? FROM posts p LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE p.source_id IN (SELECT value FROM json_each(?)) AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.received_at<=? AND r.entry_id IS NULL",now,JSON.stringify(selected.sourceIds),now,now).changes);const sum=readSummary(channel.id,now);onChannelStatsAcknowledge(channel.id,sum,now);return {acknowledged:true as const,id:channel.id,all:true as const,acknowledgedCount:count,...sum}}
  if(args.all){const count=Number(run('INSERT INTO channel_user_reads(entry_id,read_at) SELECT id,? FROM ('+unreadEntries+") WHERE id NOT IN (SELECT id FROM posts WHERE received_at>?) AND (kind<>'message' OR time<=?)",now,channel.id,now,channel.id,now,now).changes);const sum=readSummary(channel.id,now);onChannelStatsAcknowledge(channel.id,sum,now);return {acknowledged:true as const,id:channel.id,all:true as const,acknowledgedCount:count,...sum}}
  const entries=userReadEntries(channel.id,ids,now)
  changedIds=entries.filter(row=>row.incoming&&(!row.known||row.read_at===null)).map(row=>String(row.id))
  if(changedIds.length)run('INSERT INTO channel_user_reads(entry_id,read_at) SELECT value,? FROM json_each(?) WHERE 1 ON CONFLICT(entry_id) DO UPDATE SET read_at=excluded.read_at WHERE channel_user_reads.read_at IS NULL',now,JSON.stringify(changedIds))
  const sum=readSummary(channel.id,now);onChannelStatsAcknowledge(channel.id,sum,now)
  return {acknowledged:true as const,id:channel.id,entryIds:entries.map(row=>row.id),acknowledgedCount:changedIds.length,...sum}
 })
 if(notify&&result.acknowledgedCount)changed('reads',{channelIds:[channel.id],...(args.all?{}:{entryIds:changedIds})})
 return result
}
function sourceProfileUrl(row:Row){
 if(row.plugin==='zhihu'||row.plugin==='linkedin'||row.plugin==='reddit')return knowledgeSource(row.plugin,row.locator).url
 if(row.plugin==='x')return 'https://x.com/'+sourceIdentity('x',row.locator)
 if(row.plugin==='youtube'){const target=sourceIdentity('youtube',row.locator);return 'https://www.youtube.com/'+(target.startsWith('UC')?'channel/'+target:target.startsWith('@')?target:'@'+target)}
 if(row.plugin==='telegram'){if(/^https:\/\/t\.me\//i.test(row.locator))return row.locator;if(/^@?[a-zA-Z_][a-zA-Z0-9_]*$/.test(row.locator))return 'https://t.me/'+row.locator.replace(/^@/,'')}
 return undefined
}
function source(row:Row):ChannelSource{
 const avatar=one("SELECT id,avatar_media_id,author_url FROM posts WHERE source_id=? AND state='active' AND (saved_at IS NOT NULL OR expires_at>?) AND avatar_media_id IS NOT NULL ORDER BY published_at DESC,id DESC LIMIT 1",row.id,Date.now())
 const native=sourceAvatar(row.id)
 return {...(sourceProfileUrl(row)?{authorUrl:sourceProfileUrl(row)}:{}),...(native?{sourceAvatar:{sourceId:row.id,sha256:native.sha256}}:{}),id:row.id,plugin:row.plugin,targetId:row.target_id,locator:row.locator,name:row.name,enabled:!!row.enabled,pollSeconds:row.poll_seconds,channelId:row.channel_id,createdAt:row.created_at,updatedAt:row.updated_at,...(avatar?{avatar:{postId:avatar.id,mediaId:avatar.avatar_media_id},...(avatar.author_url?{authorUrl:avatar.author_url}:{})}:{})}
}
function sourcesBatch(rows:Row[]):ChannelSource[]{
 if(!rows.length)return []
 if(rows.length===1)return [source(rows[0])]
 const now=Date.now(),idsJson=JSON.stringify(rows.map(row=>String(row.id)))
 const postAvatarBySource=new Map<string,Row>()
 for(const item of all("SELECT source_id,id,avatar_media_id,author_url FROM (SELECT source_id,id,avatar_media_id,author_url,ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY published_at DESC,id DESC) AS rn FROM posts WHERE source_id IN (SELECT value FROM json_each(?)) AND state='active' AND (saved_at IS NOT NULL OR expires_at>?) AND avatar_media_id IS NOT NULL) WHERE rn=1",idsJson,now)){
  postAvatarBySource.set(String(item.source_id),item)
 }
 const nativeShaBySource=new Map<string,string>()
 for(const item of all('SELECT source_id,sha256 FROM source_avatars WHERE source_id IN (SELECT value FROM json_each(?))',idsJson)){
  nativeShaBySource.set(String(item.source_id),String(item.sha256))
 }
 return rows.map(row=>{
  const profileUrl=sourceProfileUrl(row)
  const avatar=postAvatarBySource.get(String(row.id))
  const nativeSha=nativeShaBySource.get(String(row.id))??archiveAvatars.get(row.id)?.sha256
  return {...(profileUrl?{authorUrl:profileUrl}:{}),...(nativeSha?{sourceAvatar:{sourceId:row.id,sha256:nativeSha}}:{}),id:row.id,plugin:row.plugin,targetId:row.target_id,locator:row.locator,name:row.name,enabled:!!row.enabled,pollSeconds:row.poll_seconds,channelId:row.channel_id,createdAt:row.created_at,updatedAt:row.updated_at,...(avatar?{avatar:{postId:avatar.id,mediaId:avatar.avatar_media_id},...(avatar.author_url?{authorUrl:avatar.author_url}:{})}:{})}
 })
}
function compactPostExcerpt(raw:unknown):string|undefined{
 if(typeof raw!=='string')return undefined
 const cleaned=raw.replace(/\s+/g,' ').trim()
 return cleaned?cleaned.slice(0,160):undefined
}
function channelView(row:Row):ChannelView{
 const now=Date.now()
 const chSources=all('SELECT id,name FROM sources WHERE channel_id=?',row.id)
 const remote:Row[]=archiveSources.size?chSources.flatMap(src=>{const value=archiveSources.get(src.id);return value?[{...value,name:src.name}]:[]}):[]
 const archJson=remote.length?JSON.stringify(chSources.map(s=>String(s.id)).filter(sid=>archiveSources.has(sid))):null
 const counts=one("SELECT COUNT(*) AS count,SUM(p.saved_at IS NOT NULL) AS saved FROM posts p JOIN sources s ON s.id=p.source_id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND (? IS NULL OR p.source_id NOT IN (SELECT value FROM json_each(?)))",row.id,now,archJson,archJson)!
 const last=one("SELECT p.id,p.title,substr(p.body,1,240) AS body,p.published_at,p.telegram,s.name FROM posts p JOIN sources s ON s.id=p.source_id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND (? IS NULL OR p.source_id NOT IN (SELECT value FROM json_each(?))) ORDER BY p.published_at DESC,p.id DESC LIMIT 1",row.id,now,archJson,archJson)
 const customAvatar=customChannelAvatar(row.id)
 const avatarSource=row.kind==='telegram'&&Number(one('SELECT COUNT(*) n FROM sources WHERE channel_id=?',row.id)!.n)===1?one("SELECT id FROM sources WHERE channel_id=? AND plugin='telegram' ORDER BY created_at LIMIT 1",row.id):undefined;const nativeAvatar=avatarSource?sourceAvatar(avatarSource.id):undefined;const avatar=avatarSource&&nativeAvatar?{id:avatarSource.id,sha256:nativeAvatar.sha256}:undefined
 const lastMessage=one('SELECT id,text,created_at,author_name,author FROM channel_messages WHERE channel_id=? ORDER BY sequence DESC LIMIT 1',row.id)
 const latest=remote.filter(value=>value.last).sort((a,b)=>b.last.published_at-a.last.published_at||cmpBin(String(b.last.id),String(a.last.id)))[0]
 const postCount=Number(counts.count??0)+remote.reduce((n,value)=>n+value.total,0)
 const savedCount=Number(counts.saved??0)+remote.reduce((n,value)=>n+value.saved,0)
 const useRemoteLast=Boolean(latest&&(!last||latest.last.published_at>last.published_at||(latest.last.published_at===last.published_at&&cmpBin(String(latest.last.id),String(last.id))>0)))
 const localSub=safeJsonParse<{subscriberCount?:number}>(last?.telegram,{}).subscriberCount
 const archSub=safeJsonParse<{subscriberCount?:number}>(latest?.last.telegram,{}).subscriberCount
 const remoteSubscribers=useRemoteLast?(archSub??localSub):(localSub??archSub)
 const storage=effectiveChannelStorage(row.id,row.name).storage
 const lastExcerpt=useRemoteLast?compactPostExcerpt(latest.last.excerpt??latest.last.body):compactPostExcerpt(last?.body)
 return {...(remoteSubscribers!==undefined?{subscriberCount:remoteSubscribers}:{}),...record(row),storage,...readSummary(row.id,now),...(lastMessage?{lastMessage:{id:lastMessage.id,text:lastMessage.text,createdAt:lastMessage.created_at,authorName:lastMessage.author_name,author:safeJsonParse(lastMessage.author,{kind:'operator' as const})}}:{}),...(customAvatar?{avatar:customAvatar}:avatar?{avatar:{sourceId:avatar.id,sha256:avatar.sha256}}:{}),sourceCount:Number(one('SELECT COUNT(*) AS count FROM sources WHERE channel_id=? AND enabled=1',row.id)!.count),postCount,savedCount,...(useRemoteLast?{lastPost:{id:latest.last.id,title:latest.last.title,...(lastExcerpt?{excerpt:lastExcerpt}:{}),publishedAt:latest.last.published_at,sourceName:latest.name}}:last?{lastPost:{id:last.id,title:last.title,...(lastExcerpt?{excerpt:lastExcerpt}:{}),publishedAt:last.published_at,sourceName:last.name}}:{})}
}
function createChannel(name:string,kind:ChannelRecord['kind']='custom',explicitId?:string){
 const now=Date.now(),id=explicitId??('nc_'+randomUUID());run('INSERT INTO channels(id,name,kind,created_at,updated_at) VALUES(?,?,?,?,?)',id,name,kind,now,now);return channelRow(id)
}
function configurePublishingEngine(id:string,input:ChannelEngineInput){
 const previous=channelEngine(id)
 storeChannelEngine(id,input)
 if(input.kind==='employees')return undefined
 const sources=all('SELECT id FROM sources WHERE channel_id=?',id).map(row=>String(row.id))
 if(!sources.length)sources.push(createProcessSource(id,input.name))
 const collectorId=input.collectorId??(previous.kind==='external'?previous.collectorId:undefined)
 const issued=collectorId?undefined:addCollector({name:input.name,sourceIds:sources})
 storeChannelEngine(id,{...input,collectorId:collectorId??issued!.collector.id})
 return issued?{collectorId:issued.collector.id,token:issued.token}:undefined
}
function createConfiguredChannel(args:Record<string,any>){
 fields(args,['name','engine','avatar','storage','hostId','storageDir','folderName']);const name=text(args.name,'channel name'),engine=validateChannelEngine(args.engine)
 const storageInput=normalizeChannelStorageInput({storage:args.storage,hostId:args.hostId,storageDir:args.storageDir,folderName:args.folderName})
 if(storageInput?.hostId)throw fail('Remote channel storage requires the asynchronous channel dispatcher')
 const id='nc_'+randomUUID()
 const preparedStorage=storageInput?prepareChannelStorageLocalSync(id,name,storageInput):undefined
 const result=transaction(()=>{
  const row=createChannel(name,'custom',id)
  if(preparedStorage)setChannelStorage(row.id,preparedStorage)
  const setup=configurePublishingEngine(row.id,engine)
  if(engine.kind==='employees'){run('UPDATE channels SET admin_ids=? WHERE id=?',JSON.stringify(engine.employeeIds),row.id);syncEmployeeSources(row.id)}
  if(args.avatar!==undefined)putChannelAvatar(row.id,args.avatar)
  return {...channelView(channelRow(row.id)),...(setup?{setup}:{})}
 })
 changed('channels',{channelIds:[result.id]});return result
}
async function createConfiguredChannelAsync(args:Record<string,any>){
 fields(args,['name','engine','avatar','storage','hostId','storageDir','folderName']);const name=text(args.name,'channel name'),engine=validateChannelEngine(args.engine)
 const storageInput=normalizeChannelStorageInput({storage:args.storage,hostId:args.hostId,storageDir:args.storageDir,folderName:args.folderName})
 if(!storageInput?.hostId)return createConfiguredChannel(args)
 if(args.avatar!==undefined)validatedChannelImage(args.avatar)
 const id='nc_'+randomUUID()
 const preparedStorage=await prepareChannelStorage(id,name,storageInput)
 const setup=transaction(()=>{
  const row=createChannel(name,'custom',id)
  setChannelStorage(row.id,preparedStorage)
  const issued=configurePublishingEngine(row.id,engine)
  if(engine.kind==='employees'){run('UPDATE channels SET admin_ids=? WHERE id=?',JSON.stringify(engine.employeeIds),row.id);syncEmployeeSources(row.id)}
  return issued
 })
 if(args.avatar!==undefined)await putChannelAvatarAsync(id,args.avatar)
 const result={...channelView(channelRow(id)),...(setup?{setup}:{})}
 changed('channels',{channelIds:[result.id]});return result
}
function updateConfiguredChannel(args:Record<string,any>){
 if(args.storage!==undefined||args.hostId!==undefined||args.storageDir!==undefined){
  throw fail('Use channel.migrate to change a channel storage host or folder','STORAGE_MIGRATE_REQUIRED',400)
 }
 fields(args,['id','name','adminIds','engine','avatar','expectedRevision']);const row=channelRow(args.id)
 if(args.expectedRevision!==undefined&&args.expectedRevision!==row.revision)throw Error('Channel changed; reload before saving')
 if(['name','adminIds','engine','avatar'].every(key=>args[key]===undefined))throw fail('Provide a channel name, avatar, engine or administrators')
 const name=args.name===undefined?row.name:text(args.name,'channel name'),engine=args.engine===undefined?undefined:validateChannelEngine(args.engine)
 if(engine?.kind==='employees'&&args.adminIds!==undefined)throw fail('Choose engine employeeIds or adminIds, not both')
 if(args.adminIds!==undefined)throw fail('Channels do not have employee members','CHANNEL_READ_ONLY',403)
 const adminIds=engine?.kind==='employees'?engine.employeeIds:args.adminIds
 const result=transaction(()=>{
  const setup=engine?configurePublishingEngine(row.id,engine):undefined
  if(adminIds!==undefined)updateChannelAdmins(row.id,adminIds,args.expectedRevision)
  run('UPDATE channels SET name=?,updated_at=?,revision=revision+? WHERE id=?',name,Date.now(),adminIds===undefined?1:0,row.id)
  syncEmployeeSources(row.id)
  if(args.avatar!==undefined)putChannelAvatar(row.id,args.avatar)
  return {...channelView(channelRow(row.id)),...(setup?{setup}:{})}
 })
 changed('channels',{channelIds:[row.id]});controlChanged('channel:'+row.id);return result
}
async function updateConfiguredChannelAsync(args:Record<string,any>){
 if(args.storage!==undefined||args.hostId!==undefined||args.storageDir!==undefined){
  throw fail('Use channel.migrate to change a channel storage host or folder','STORAGE_MIGRATE_REQUIRED',400)
 }
 fields(args,['id','name','adminIds','engine','avatar','expectedRevision']);const row=channelRow(args.id)
 const storage=getChannelStorage(row.id)
 if(args.avatar===undefined||storage?.kind!=='remote')return updateConfiguredChannel(args)
 if(args.expectedRevision!==undefined&&args.expectedRevision!==row.revision)throw Error('Channel changed; reload before saving')
 const name=args.name===undefined?row.name:text(args.name,'channel name'),engine=args.engine===undefined?undefined:validateChannelEngine(args.engine)
 if(engine?.kind==='employees'&&args.adminIds!==undefined)throw fail('Choose engine employeeIds or adminIds, not both')
 if(args.adminIds!==undefined)throw fail('Channels do not have employee members','CHANNEL_READ_ONLY',403)
 if(args.avatar!==null)validatedChannelImage(args.avatar)
 await putChannelAvatarAsync(row.id,args.avatar)
 const result=transaction(()=>{
  const setup=engine?configurePublishingEngine(row.id,engine):undefined
  run('UPDATE channels SET name=?,updated_at=?,revision=revision+1 WHERE id=?',name,Date.now(),row.id)
  syncEmployeeSources(row.id)
  return {...channelView(channelRow(row.id)),...(setup?{setup}:{})}
 })
 changed('channels',{channelIds:[row.id]});controlChanged('channel:'+row.id);return result
}
function defaultChannel(plugin:ChannelSourceInput['plugin'],name:string){return one('SELECT * FROM channels WHERE kind=? AND id NOT IN (SELECT alias FROM channel_aliases) ORDER BY created_at LIMIT 1',plugin)??createChannel(CHANNEL_PLATFORM_NAMES[plugin],plugin)}
async function aggregateChannels(args:Record<string,any>){
 requireAppAdministrator();fields(args,['plugin'])
 if(!CHANNEL_PLUGINS.includes(args.plugin))throw fail('Choose a social platform')
 const rows=all('SELECT * FROM channels WHERE kind=? AND id NOT IN (SELECT alias FROM channel_aliases) ORDER BY created_at,id',args.plugin)
 if(!rows.length)throw fail('This platform has no channel')
 const target=rows.find(row=>{const engine=channelEngine(row.id);return engine.kind==='external'&&engine.fileStorage})??rows[0],engine=channelEngine(target.id),others=rows.filter(row=>row.id!==target.id),readers=[...new Set<string>(rows.flatMap(row=>channelReaderIds(row.id)))]
 for(const row of others){
  const previous=channelEngine(row.id)
  if(one('SELECT 1 FROM channel_access_rules WHERE channel_id=? LIMIT 1',row.id))throw fail('Review scoped permissions before consolidating this channel')
  if(channelMemberIds(row.id).length||one('SELECT 1 FROM channel_messages WHERE channel_id=? LIMIT 1',row.id)||one('SELECT 1 FROM channel_post_rules WHERE channel_id=? LIMIT 1',row.id)||one('SELECT 1 FROM sources WHERE channel_id=? AND plugin<>? LIMIT 1',row.id,args.plugin))throw fail('Channel has independent members, discussion or publishing rules; preserve it until those are moved explicitly')
  if(previous.kind!=='external'||engine.kind!=='external'||previous.collectorId!==engine.collectorId)throw fail('Platform channels have different publishing credentials')
 }
 if(channelStorageSettings())for(const row of others){const history=await channelStorageRpc<any>('history-page',{id:row.id,limit:1});if(history.rows.length)throw fail('Channel has retained discussions; move them before consolidating')}
 transaction(()=>{
  run('INSERT INTO channel_read_access VALUES(?,?) ON CONFLICT(channel_id) DO UPDATE SET employee_ids=excluded.employee_ids',target.id,JSON.stringify(readers))
  for(const row of others){run('UPDATE sources SET channel_id=?,updated_at=? WHERE channel_id=?',target.id,Date.now(),row.id);run('INSERT INTO channel_aliases VALUES(?,?)',row.id,target.id);run('UPDATE channel_aliases SET channel_id=? WHERE channel_id=?',target.id,row.id)}
  run('UPDATE channels SET name=?,revision=revision+1,updated_at=? WHERE id=?',CHANNEL_PLATFORM_NAMES[args.plugin as ChannelSourceInput['plugin']],Date.now(),target.id)
  recomputeChannelStats(target.id)
  for(const row of others)recomputeChannelStats(row.id)
 })
 invalidateChannelSummaries();if(channelStorageSettings())await refreshChannelSummaries(true)
 changed('sources',{channelIds:[target.id,...others.map(row=>row.id)]})
 return {channel:channelView(channelRow(target.id)),aliases:others.map(row=>row.id)}
}
function sourceIdentity(plugin:ChannelSourceInput['plugin'],locator:string){
 if(plugin==='zhihu'||plugin==='linkedin'||plugin==='reddit')return knowledgeSource(plugin,locator).identity
 const value=locator.trim().replace(/\/+$/,'');if(plugin==='telegram'){const link=value.match(/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\/(?:s\/)?([a-z\d_]+)(?:\/\d+)?(?:[?#].*)?$/i);if(link&&!['c','joinchat','addlist'].includes(link[1].toLowerCase()))return link[1].toLowerCase();return /^@?[a-z\d_]+$/i.test(value)?value.replace(/^@/,'').toLowerCase():value}
 const url=value.match(/^https?:\/\/([^/?#]+)(\/[^?#]*)?(?:[?#].*)?$/i),hosts=plugin==='x'?['x.com','www.x.com','twitter.com','www.twitter.com','mobile.twitter.com']:['youtube.com','www.youtube.com','m.youtube.com']
 const invalid=()=>fail(plugin==='x'?'Use a valid X author handle or profile URL':'Use a YouTube author handle or channel homepage URL','INVALID_SOURCE_LOCATOR')
 if(url&&!hosts.includes(url[1].toLowerCase()))throw invalid()
 let target=url?(url[2]??'').replace(/^\/|\/+$/g,''):value
 if(plugin==='x'){
  target=target.replace(/^@/,'').toLowerCase()
  if(!/^[a-z\d_]{1,15}$/.test(target)||['home','explore','search','settings','notifications','messages','i','intent','share','login','signup','compose'].includes(target))throw invalid()
  return target
 }
 if(!url&&!value.startsWith('@'))throw invalid()
 target=target.replace(/\/(videos|shorts|streams|featured|about|playlists|community)$/,'')
 const creator=target.match(/^(?:@([\p{L}\p{N}_.-]+)|channel\/(UC[\p{L}\p{N}_-]+)|(?:c\/|user\/)?([\p{L}\p{N}_.-]+))$/u)
 if(!creator||['watch','playlist','shorts','live','feed'].includes(target.toLowerCase()))throw invalid()
 return creator[1]?'@'+creator[1].toLowerCase():creator[2]??target
}
function addSource(args:ChannelSourceInput):ChannelSource{
 fields(args as any,['plugin','targetId','locator','name','enabled','pollSeconds','channelId']);if(!CHANNEL_PLUGINS.includes(args.plugin))throw fail('Choose Telegram, X, YouTube, Zhihu, LinkedIn or Reddit')
 const locator=text(args.locator,'source locator',4096),targetId=optionalText(args.targetId,'target ID',4096)??args.plugin+':'+locator.replace(/\/$/,''),name=optionalText(args.name,'source name')??locator
 if(args.enabled!==undefined&&typeof args.enabled!=='boolean')throw fail('enabled must be boolean')
 const identity=sourceIdentity(args.plugin,locator),existing=one('SELECT * FROM sources WHERE plugin=? AND target_id=?',args.plugin,targetId)??all('SELECT * FROM sources WHERE plugin=?',args.plugin).find(row=>sourceIdentity(args.plugin,row.locator)===identity)
 if(existing){if(sourceIdentity(args.plugin,existing.locator)!==identity)throw fail('An existing source cannot change authors; follow a new source instead','SOURCE_ID_CONFLICT',409);return updateSource(existing.id,{...(args.name!==undefined?{name}:{}),enabled:args.enabled??true,...(args.pollSeconds!==undefined?{pollSeconds:args.pollSeconds}:{}),...(args.channelId?{channelId:args.channelId}:{})})}
 if(one('SELECT id FROM sources WHERE target_id=?',targetId))throw fail('Target ID is already used by another source','SOURCE_ID_CONFLICT',409)
 if(args.channelId)assertExternalChannel(args.channelId)
 const row=transaction(()=>{const channel=args.channelId?channelRow(args.channelId):defaultChannel(args.plugin,name),now=Date.now(),id='ns_'+randomUUID();run('INSERT INTO sources VALUES(?,?,?,?,?,?,?,?,?,?)',id,args.plugin,targetId,locator,name,Number(args.enabled??true),args.pollSeconds===undefined?CHANNEL_POLL_SECONDS[args.plugin]:positive(args.pollSeconds,'poll interval'),channel.id,now,now);onChannelStatsSourceChange(channel.id,now);return sourceRow(id)})
 changed('sources',{channelIds:[row.channel_id]});return source(row)
}
function updateSource(id:unknown,patch:ChannelSourcePatch):ChannelSource{
 if(!patch||typeof patch!=='object'||Array.isArray(patch))throw fail('Provide a source patch');fields(patch as any,['name','locator','enabled','pollSeconds','channelId']);const row=sourceRow(id)
 if(row.plugin==='employee')throw fail('Manage publishing employees through channel membership, not source settings')
 if(row.plugin==='process'&&(patch.locator!==undefined||patch.channelId!==undefined&&patch.channelId!==row.channel_id))throw fail('A process source keeps its configured identity and channel')
 if(patch.enabled!==undefined&&typeof patch.enabled!=='boolean')throw fail('enabled must be boolean')
 if(patch.locator!==undefined&&sourceIdentity(row.plugin,text(patch.locator,'source locator',4096))!==sourceIdentity(row.plugin,row.locator))throw fail('An existing source cannot change authors; follow a new source instead','SOURCE_ID_CONFLICT',409)
 if(patch.channelId!==undefined){const target=canonicalChannelId(patch.channelId);channelRow(target);assertExternalChannel(target);patch={...patch,channelId:target}}
 const nextName=patch.name===undefined?row.name:text(patch.name,'source name')
 const nextChannelId=patch.channelId??row.channel_id
 const now=Date.now()
 transaction(()=>{
  run('UPDATE sources SET name=?,locator=?,enabled=?,poll_seconds=?,channel_id=?,updated_at=? WHERE id=?',nextName,patch.locator===undefined?row.locator:text(patch.locator,'source locator',4096),patch.enabled===undefined?row.enabled:Number(patch.enabled),patch.pollSeconds===undefined?row.poll_seconds:positive(patch.pollSeconds,'poll interval'),nextChannelId,now,row.id)
  if(nextChannelId!==row.channel_id){
   run('DELETE FROM channel_access_rules WHERE channel_id=? AND source_id=?',row.channel_id,row.id)
   run('UPDATE channels SET revision=revision+1 WHERE id IN (?,?)',row.channel_id,nextChannelId)
   recomputeChannelStats(row.channel_id,now)
   recomputeChannelStats(nextChannelId,now)
  }else{
   onChannelStatsSourceChange(row.channel_id,now,patch.name!==undefined?{sourceId:row.id,name:nextName}:undefined)
  }
 })
 changed('sources',{channelIds:[...new Set([row.channel_id,nextChannelId])]});return source(sourceRow(row.id))
}
export function getChannelPost(id:unknown):ChannelPost{
 try{
  const row=livePost(id)
  if(!hasEphemeralChannelEntryAccess(row.channel_id,row.id))requireChannelSourceReader(row.channel_id,row.source_id)
  return projected(row)
 }catch(error){
  if(typeof id==='string'){
   const snapshot=ephemeralChannelPostSnapshot(id)
   if(snapshot&&sourceRow(snapshot.sourceId).channel_id===snapshot.channelId&&(hasEphemeralChannelEntryAccess(snapshot.channelId,snapshot.id)||channelSourceLevel(snapshot.channelId,snapshot.sourceId)!=='none'))return snapshot
  }
  throw error
 }
}
function memberRecord(row:Row):ChannelRecord{const value=record(row);if(value.engine?.kind==='external')value.engine={kind:'external',location:value.engine.location};return value}
export function getChannel(id:unknown):ChannelRecord{const row=channelRow(id);requireDiscoverableChannel(row.id);return isAppAdministrator()?channelView(row):memberRecord(row)}
const activeEmployeeIdSetCache=new WeakMap<object,Set<string>>()
function activeEmployeeIdSet():Set<string>{
 const sessions=readStoreReadOnly().sessions
 let cached=activeEmployeeIdSetCache.get(sessions)
 if(!cached){
  cached=new Set(sessions.filter(card=>!card.deleting).map(card=>card.id))
  activeEmployeeIdSetCache.set(sessions,cached)
 }
 return cached
}
const CHANNEL_LIST_BATCH_SQL=`
SELECT
 c.id,c.name,c.kind,c.created_at,c.updated_at,c.admin_ids,c.revision,
 cst.config AS storage_config,
 cm.owner_id AS mem_owner_id,
 cm.member_ids AS mem_member_ids,
 cra.employee_ids AS read_employee_ids,
 ce.config AS engine_config,
 ca.sha256 AS custom_avatar_sha256,
 cs.channel_id AS stats_channel_id,
 cs.enabled_source_count,
 cs.active_post_count,
 cs.saved_post_count,
 cs.unread_count,
 cs.first_unread_id,
 cs.first_unread_kind,
 cs.last_post_id,
 cs.last_post_title,
 cs.last_post_at,
 cs.last_post_source_name,
 cs.last_msg_id,
 substr(lp.body,1,240) AS last_post_body,
 lp.telegram AS last_post_telegram,
 lm.text AS last_msg_text,
 lm.created_at AS last_msg_created_at,
 lm.author_name AS last_msg_author_name,
 lm.author AS last_msg_author,
 (CASE WHEN c.kind='telegram' AND ca.sha256 IS NULL AND cs.enabled_source_count<=1 AND (SELECT COUNT(*) FROM sources s2 WHERE s2.channel_id=c.id)=1
  THEN (SELECT s3.id || ':' || COALESCE(sa.sha256,'') FROM sources s3 LEFT JOIN source_avatars sa ON sa.source_id=s3.id WHERE s3.channel_id=c.id AND s3.plugin='telegram' ORDER BY s3.created_at LIMIT 1)
  ELSE NULL END) AS tg_single_source_avatar
FROM channels c
LEFT JOIN channel_aliases al ON al.alias=c.id
LEFT JOIN channel_storage cst ON cst.channel_id=c.id
LEFT JOIN channel_membership cm ON cm.channel_id=c.id
LEFT JOIN channel_read_access cra ON cra.channel_id=c.id
LEFT JOIN channel_engines ce ON ce.channel_id=c.id
LEFT JOIN channel_avatars ca ON ca.channel_id=c.id
LEFT JOIN channel_stats cs ON cs.channel_id=c.id
LEFT JOIN posts lp ON lp.id=cs.last_post_id
LEFT JOIN channel_messages lm ON lm.id=cs.last_msg_id
WHERE al.alias IS NULL
ORDER BY c.created_at,c.id
`
export function listChannels():ChannelRecord[]{
 const principal=requestContext().principal,adminPrincipal=isAppAdministrator(principal)
 const existing=activeEmployeeIdSet()
 const hostNameMap=adminPrincipal?new Map<string,string>(listCloudHosts().map(h=>[h.id,h.name])):undefined
 // Fast single-query materialized path when no remote archive sources are attached.
 if(!archiveSources.size){
  let rows=all(CHANNEL_LIST_BATCH_SQL)
  if(!rows.length)return []
  // Lazily backfill any channel missing a materialized stats row.
  const missingStats=rows.filter(r=>r.stats_channel_id==null)
  if(missingStats.length){
   for(const r of missingStats)recomputeChannelStats(String(r.id))
   rows=all(CHANNEL_LIST_BATCH_SQL)
  }
  const results:ChannelRecord[]=[]
  for(let i=0;i<rows.length;i++){
   const row=rows[i]
   const chId=String(row.id)
   const rawAdmins=row.admin_ids==='[]'?[]:safeJsonParse<string[]>(row.admin_ids,[]).filter(id=>existing.has(id))
   const memberIds=!row.mem_member_ids||row.mem_member_ids==='[]'?rawAdmins:[...new Set<string>([...safeJsonParse<string[]>(row.mem_member_ids,[]),...rawAdmins])].filter(id=>existing.has(id))
   const ownerId=row.mem_owner_id&&memberIds.includes(row.mem_owner_id)?String(row.mem_owner_id):null
   const adminIds=ownerId&&!rawAdmins.includes(ownerId)?[...rawAdmins,ownerId]:rawAdmins
   const readerIds=row.read_employee_ids?(row.read_employee_ids==='[]'?[]:safeJsonParse<string[]>(row.read_employee_ids,[]).filter(id=>existing.has(id))):memberIds
   if(!adminPrincipal&&!canDiscoverChannel(row.id,principal))continue
   const parsedEngine=safeJsonParse<any>(row.engine_config,{kind:'external',location:'unconfigured'})
   const fullEngine=parsedEngine.kind==='employees'?{kind:'employees' as const,employeeIds:rawAdmins}:parsedEngine
   const base:ChannelRecord={memberIds,adminIds,ownerId,readerIds,id:chId,name:row.name,kind:row.kind,createdAt:row.created_at,updatedAt:row.updated_at,revision:row.revision,engine:fullEngine}
   if(!adminPrincipal){
    results.push({...base,engine:base.engine?.kind==='external'?{kind:'external',location:base.engine.location}:base.engine})
    continue
   }
   const customAvatar=row.custom_avatar_sha256?{channelId:chId,sourceId:chId,sha256:String(row.custom_avatar_sha256)}:undefined
   let tgAvatar:{sourceId:string;sha256:string}|undefined
   if(!customAvatar&&typeof row.tg_single_source_avatar==='string'){
    const sep=row.tg_single_source_avatar.indexOf(':')
    if(sep>0){
     const sid=row.tg_single_source_avatar.slice(0,sep)
     const sha=row.tg_single_source_avatar.slice(sep+1)||archiveAvatars.get(sid)?.sha256
     if(sha)tgAvatar={sourceId:sid,sha256:sha}
    }
   }
   const localSub=safeJsonParse<{subscriberCount?:number}>(row.last_post_telegram,{}).subscriberCount
   const storage=parseChannelStorage(row.storage_config,hostNameMap)??effectiveChannelStorage(chId,String(row.name)).storage
   const localExcerpt=compactPostExcerpt(row.last_post_body)
   const view:ChannelView={
    ...(localSub!==undefined?{subscriberCount:localSub}:{}),
    ...base,
    storage,
    unreadCount:Number(row.unread_count??0),
    ...(row.first_unread_id?{firstUnread:{id:String(row.first_unread_id),kind:(row.first_unread_kind==='message'?'message':'news') as 'news'|'message'}}:{}),
    ...(row.last_msg_id&&row.last_msg_author?{lastMessage:{id:String(row.last_msg_id),text:String(row.last_msg_text??''),createdAt:Number(row.last_msg_created_at??0),authorName:String(row.last_msg_author_name??''),author:safeJsonParse<any>(row.last_msg_author,undefined)}}:{}),
    ...(customAvatar?{avatar:customAvatar}:tgAvatar?{avatar:tgAvatar}:{}),
    sourceCount:Number(row.enabled_source_count??0),
    postCount:Number(row.active_post_count??0),
    savedCount:Number(row.saved_post_count??0),
    ...(row.last_post_id?{lastPost:{id:String(row.last_post_id),title:String(row.last_post_title??''),...(localExcerpt?{excerpt:localExcerpt}:{}),publishedAt:Number(row.last_post_at??0),sourceName:String(row.last_post_source_name??'')}}:{}),
   }
   results.push(view)
  }
  return results
 }
 // Remote-archive merge path when archiveSources are active.
 const rows=all('SELECT * FROM channels WHERE id NOT IN (SELECT alias FROM channel_aliases) ORDER BY created_at,id')
 if(!rows.length)return []
 const membershipByChannel=new Map<string,Row>(all('SELECT channel_id,owner_id,member_ids FROM channel_membership').map(r=>[String(r.channel_id),r]))
 const readAccessByChannel=new Map<string,Row>(all('SELECT channel_id,employee_ids FROM channel_read_access').map(r=>[String(r.channel_id),r]))
 const engineByChannel=new Map<string,string>(all('SELECT channel_id,config FROM channel_engines').map(r=>[String(r.channel_id),String(r.config)]))
 const storageByChannel=adminPrincipal?listAllChannelStorage():undefined
 const visible:{row:Row;base:ChannelRecord}[]=[]
 for(const row of rows){
  const rawAdmins=safeJsonParse<string[]>(row.admin_ids,[]).filter(id=>existing.has(id))
  const savedMem=membershipByChannel.get(String(row.id))
  const memberIds=[...new Set<string>([...safeJsonParse<string[]>(savedMem?.member_ids,[]),...rawAdmins])].filter(id=>existing.has(id))
  const ownerId=savedMem?.owner_id&&memberIds.includes(savedMem.owner_id)?String(savedMem.owner_id):null
  const adminIds=[...new Set([...rawAdmins,...(ownerId?[ownerId]:[])])]
  const accessRow=readAccessByChannel.get(String(row.id))
  const readerIds=(accessRow?safeJsonParse<string[]>(accessRow.employee_ids,[]):memberIds).filter(id=>existing.has(id))
  if(!adminPrincipal&&!canDiscoverChannel(row.id,principal))continue
  const storedCfg=engineByChannel.get(String(row.id))
  const parsedEngine=safeJsonParse<any>(storedCfg,{kind:'external',location:'unconfigured'})
  const fullEngine=parsedEngine.kind==='employees'?{kind:'employees' as const,employeeIds:rawAdmins}:parsedEngine
  visible.push({row,base:{memberIds,adminIds,ownerId,readerIds,id:row.id,name:row.name,kind:row.kind,createdAt:row.created_at,updatedAt:row.updated_at,revision:row.revision,engine:fullEngine}})
 }
 if(!visible.length)return []
 if(!adminPrincipal){
  return visible.map(({base})=>({...base,engine:base.engine?.kind==='external'?{kind:'external',location:base.engine.location}:base.engine}))
 }
 const now=Date.now()
 const sourcesByChannel=new Map<string,Row[]>()
 for(const src of all('SELECT id,channel_id,plugin,name,enabled FROM sources ORDER BY created_at,id')){
  const key=String(src.channel_id)
  let list=sourcesByChannel.get(key)
  if(!list){list=[];sourcesByChannel.set(key,list)}
  list.push(src)
 }
 const customAvatarByChannel=new Map<string,string>(all('SELECT channel_id,sha256 FROM channel_avatars').map(r=>[String(r.channel_id),String(r.sha256)]))
 const sourceAvatarBySource=new Map<string,string>(all('SELECT source_id,sha256 FROM source_avatars').map(r=>[String(r.source_id),String(r.sha256)]))
 const lastMessageByChannel=new Map<string,Row>(all('SELECT channel_id,id,text,created_at,author_name,author FROM (SELECT channel_id,id,text,created_at,author_name,author,ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY sequence DESC) AS rn FROM channel_messages) WHERE rn=1').map(r=>[String(r.channel_id),r]))
 const archJson=JSON.stringify([...archiveSources.keys()].map(String))
 const postStatsByChannel=new Map<string,Row>(all("SELECT channel_id,count,saved,id,title,body,published_at,telegram,name FROM (SELECT s.channel_id,COUNT(*) OVER (PARTITION BY s.channel_id) AS count,SUM(p.saved_at IS NOT NULL) OVER (PARTITION BY s.channel_id) AS saved,ROW_NUMBER() OVER (PARTITION BY s.channel_id ORDER BY p.published_at DESC,p.id DESC) AS rn,p.id,p.title,substr(p.body,1,240) AS body,p.published_at,p.telegram,s.name FROM posts p JOIN sources s ON s.id=p.source_id WHERE p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.source_id NOT IN (SELECT value FROM json_each(?))) WHERE rn=1",now,archJson).map(r=>[String(r.channel_id),r]))
 const unreadByChannel=new Map<string,Row>(all("SELECT channel_id,id,kind,time,count FROM (SELECT channel_id,id,kind,time,COUNT(*) OVER (PARTITION BY channel_id) AS count,ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY time ASC,id COLLATE BINARY ASC) AS rn FROM (SELECT s.channel_id,p.id,'news' AS kind,p.published_at AS time FROM posts p JOIN sources s ON s.id=p.source_id LEFT JOIN channel_user_reads r ON r.entry_id=p.id WHERE p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.source_id NOT IN (SELECT value FROM json_each(?)) AND r.entry_id IS NULL UNION ALL SELECT m.channel_id,m.id,'message' AS kind,m.created_at AS time FROM channel_messages m LEFT JOIN channel_user_reads r ON r.entry_id=m.id WHERE json_extract(m.author,'$.kind')='agent' AND r.entry_id IS NULL)) WHERE rn=1",now,archJson).map(r=>[String(r.channel_id),r]))
 return visible.map(({row,base}):ChannelView=>{
  const chId=String(row.id)
  const chSources=sourcesByChannel.get(chId)??[]
  const postStat=postStatsByChannel.get(chId)
  const lastMsg=lastMessageByChannel.get(chId)
  const customSha=customAvatarByChannel.get(chId)
  const customAvatar=customSha?{channelId:chId,sourceId:chId,sha256:customSha}:undefined
  const singleTgSrc=row.kind==='telegram'&&chSources.length===1&&chSources[0].plugin==='telegram'?chSources[0]:undefined
  const nativeSha=singleTgSrc?(sourceAvatarBySource.get(String(singleTgSrc.id))??archiveAvatars.get(String(singleTgSrc.id))?.sha256):undefined
  const remote:Row[]=chSources.flatMap(src=>{const value=archiveSources.get(src.id);return value?[{...value,name:src.name}]:[]})
  const latest=remote.filter(value=>value.last).sort((a,b)=>b.last.published_at-a.last.published_at||cmpBin(String(b.last.id),String(a.last.id)))[0]
  const postCount=Number(postStat?.count??0)+remote.reduce((n,value)=>n+value.total,0)
  const savedCount=Number(postStat?.saved??0)+remote.reduce((n,value)=>n+value.saved,0)
  const useRemoteLast=Boolean(latest&&(!postStat||latest.last.published_at>postStat.published_at||(latest.last.published_at===postStat.published_at&&cmpBin(String(latest.last.id),String(postStat.id))>0)))
  const localSub=safeJsonParse<{subscriberCount?:number}>(postStat?.telegram,{}).subscriberCount
  const archSub=safeJsonParse<{subscriberCount?:number}>(latest?.last.telegram,{}).subscriberCount
  const remoteSubscribers=useRemoteLast?(archSub??localSub):(localSub??archSub)
  const u=unreadByChannel.get(chId)
  const firstArch=remote.flatMap(s=>s.firstUnread?[s.firstUnread]:[]).sort((a,b)=>a.published_at-b.published_at||cmpBin(String(a.id),String(b.id)))[0]
  const firstCand=[...(u?[{id:String(u.id),kind:u.kind as 'news'|'message',time:Number(u.time)}]:[]),...(firstArch?[{id:String(firstArch.id),kind:'news' as const,time:Number(firstArch.published_at)}]:[])].sort((a,b)=>a.time-b.time||cmpBin(a.id,b.id))[0]
  const readSum:ChannelReadSummary={unreadCount:Number(u?.count??0)+remote.reduce((n,s)=>n+s.unread,0),...(firstCand?{firstUnread:{id:firstCand.id,kind:firstCand.kind}}:{})}
  const storage=storageByChannel?.get(chId)??effectiveChannelStorage(chId,String(row.name)).storage
  const lastExcerpt=useRemoteLast?compactPostExcerpt(latest.last.excerpt??latest.last.body):compactPostExcerpt(postStat?.body)
  return {
   ...(remoteSubscribers!==undefined?{subscriberCount:remoteSubscribers}:{}),
   ...base,
   storage,
   ...readSum,
   ...(lastMsg?{lastMessage:{id:lastMsg.id,text:lastMsg.text,createdAt:lastMsg.created_at,authorName:lastMsg.author_name,author:safeJsonParse<any>(lastMsg.author,undefined)}}:{}),
   ...(customAvatar?{avatar:customAvatar}:singleTgSrc&&nativeSha?{avatar:{sourceId:String(singleTgSrc.id),sha256:nativeSha}}:{}),
   sourceCount:chSources.reduce((n,s)=>n+(s.enabled?1:0),0),
   postCount,
   savedCount,
   ...(useRemoteLast?{lastPost:{id:latest.last.id,title:latest.last.title,...(lastExcerpt?{excerpt:lastExcerpt}:{}),publishedAt:latest.last.published_at,sourceName:latest.name}}:postStat?{lastPost:{id:postStat.id,title:postStat.title,...(lastExcerpt?{excerpt:lastExcerpt}:{}),publishedAt:postStat.published_at,sourceName:postStat.name}}:{}),
  }
 })
}
function channelReadingContext(args:Record<string,any>){
 fields(args,['id','entryId']);const channel=getChannel(args.id)
 const sources=listChannelSources({channelId:channel.id}).map(row=>({id:row.id,name:row.name,platform:row.plugin,locator:row.locator,authorUrl:row.authorUrl}))
 const selected=args.entryId?getChannelPost(args.entryId):undefined;if(selected&&selected.channelId!==channel.id)throw Error('News item belongs to another channel')
 return {channel,sources,...(selected?{entry:{kind:'news',post:selected}}:{}),reading:{text:'channel.fetch-text',images:'channel.fetch-images',search:'channel.search',sources:'channel.sources',sourceInfo:'channel.source-info',args:{id:channel.id,limit:20},optional:[...CHANNEL_FILTER_FIELDS,'cursor'],maxLimit:100},guidance:'Use channel.sources with query to find authors, then select sourceIds (OR). since/until and timeRanges filter publication time; use ISO timestamps with explicit UTC offsets and [since,until) bounds. timeRanges combines separate days/windows with OR. keywordsAll requires every literal term; keywordsAny requires at least one; excludeKeywords removes matches. Combine groups with AND. Use system.info clock as the Core time/timeZone reference, honor an explicit user timezone, and resolve relative dates and “around 3 PM” using the user’s timezone and state the chosen window. Follow nextCursor with the same filters; do not summarize only the first page. Every returned item includes appLink (aexus://news/<channelId>/<postId>) for direct in-app Channels navigation plus mediaCount/mediaIds when images exist (read via channel.image). When citing an item, use ONE single classic Markdown link whose text is the source/title itself pointing directly to appLink — e.g. [Source Name](aexus://news/<channelId>/<postId>) — with NO extra pill, NO "站内原文" suffix, and NO external URL (the UI visually distinguishes in-app vs external links by color; use in-app links only unless the user explicitly asks for external links). When a single message contains multiple news items, attach AT MOST ONE in-app citation per news item, placed directly below the end of that news item’s body (on the line immediately following that item) before continuing to the next news item — do NOT scatter multiple links mid-body, and NEVER collect or lump sources together in a separate trailing "核心来源" / "参考来源" / "References" section at the end of the message. Reading does not save news, mark user reads or start tasks. Secretary can manage all channels without a grant.'}
}
export function listChannelSources(args:{channelId?:string;plugin?:string;includeDisabled?:boolean;query?:string}={}):ChannelSource[]{
 fields(args as any,['channelId','plugin','includeDisabled','query']);const where:string[]=[],values:SQLInputValue[]=[]
 if(args.channelId){requireDiscoverableChannel(args.channelId);where.push('channel_id=?');values.push(canonicalChannelId(args.channelId))}
 if(args.plugin){where.push('plugin=?');values.push(args.plugin)}if(!args.includeDisabled)where.push('enabled=1')
 const rows=filterReadableNewsSources(all('SELECT * FROM sources'+(where.length?' WHERE '+where.join(' AND '):'')+' ORDER BY created_at,id',...values) as (Row&{id:string;channel_id:string})[])
 const orders=new Map([...new Set(rows.map(row=>String(row.channel_id)))].map(id=>[id,orderedChannelSources(id).sourceIds]))
 return sourcesBatch(rows.filter(row=>!args.query||[row.name,row.locator,row.target_id,row.plugin].join(' ').toLowerCase().includes(args.query.trim().toLowerCase())).sort((a,b)=>a.channel_id.localeCompare(b.channel_id)||orders.get(a.channel_id)!.indexOf(a.id)-orders.get(b.channel_id)!.indexOf(b.id)))
}
function sourceInfo(args:Record<string,any>){
 fields(args,['id']);const row=sourceRow(args.id);requireChannelSourceReader(row.channel_id,row.id)
 const summary=archiveSources.get(row.id),local=one("SELECT COUNT(*) total,MAX(published_at) last_at FROM posts WHERE source_id=? AND state='active'",row.id)!,latest=summary?.last,telegram=safeJsonParse<any>(latest?.telegram,undefined)
 return {...source(row),channelName:channelRow(row.channel_id).name,postCount:Number(summary?.total??local.total),...((latest?.published_at??local.last_at)!==null?{lastPublishedAt:latest?.published_at??local.last_at}:{}),...(telegram?.subscriberCount!==undefined?{subscriberCount:telegram.subscriberCount}:{}),canManage:isAppAdministrator()}
}
export function queryChannelPosts(args:Record<string,any>={}):ChannelPostPage{
 if(!isAppAdministrator())args={...args,saved:true}
 requireAppAdministrator();fields(args,['channelId',...CHANNEL_FILTER_FIELDS,'saved','query','media','links','messageOrder','cursor','offset','limit','order','seed','snapshot','avoidFirst']);const limit=args.limit??50,offset=args.offset??0;if(!Number.isSafeInteger(limit)||limit<1||!Number.isSafeInteger(offset)||offset<0)throw fail('Invalid news limit or offset')
 const where=["p.state='active'",'(p.saved_at IS NOT NULL OR p.expires_at>?)'],values:SQLInputValue[]=[Date.now()]
 const principal=requestContext().principal;if(!isAppAdministrator(principal)){where.push('s.channel_id IN (SELECT value FROM json_each(?))');values.push(JSON.stringify(all('SELECT id FROM channels').map(row=>String(row.id)).filter(id=>canReadChannel(id,principal))))}
 if(args.channelId!==undefined){channelRow(args.channelId);where.push('s.channel_id=?');values.push(args.channelId)}
 const filter=normalizeChannelFilter(args);validateChannelSources(filter,args.channelId);appendChannelFilters(where,values,filter)
 if(args.saved!==undefined){if(typeof args.saved!=='boolean')throw fail('saved must be boolean');where.push('p.saved_at IS '+(args.saved?'NOT ':'')+'NULL')}
 if(args.media)where.push('json_array_length(p.media_ids)>0')
 if(args.links)where.push("(p.url LIKE 'http%' OR p.body LIKE '%http://%' OR p.body LIKE '%https://%')")
 if(args.messageOrder&&args.cursor)throw fail('Message ordering cannot use a news cursor')
 if(args.query!==undefined){const query=text(args.query,'search text',500);where.push("(p.title LIKE ? ESCAPE '\\' OR p.body LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\')");const term='%'+query.replace(/[\\%_]/g,'\\$&')+'%';values.push(term,term,term)}
 if(args.order!==undefined&&!['newest','discovery'].includes(args.order))throw fail('Unknown feed ordering')
 if(args.order==='discovery'){if(typeof args.seed!=='string'||!Number.isSafeInteger(args.snapshot))throw fail('Discovery requires a refresh seed and snapshot');if(args.messageOrder||offset)throw fail('Discovery uses its own refresh cursor');where.push('p.received_at<=?');values.push(args.snapshot);const page=discoveryPosts(all(postSelect+' WHERE '+where.join(' AND '),...values),args,limit);return {posts:projectedMany(page.rows),nextCursor:page.nextCursor,total:page.total}}
 const total=Number(one('SELECT COUNT(*) AS count FROM posts p JOIN sources s ON s.id=p.source_id WHERE '+where.join(' AND '),...values)!.count)
 if(args.cursor){if(offset)throw fail('Choose a cursor or offset, not both');let cursor:any;try{cursor=JSON.parse(Buffer.from(args.cursor,'base64url').toString())}catch{throw fail('Invalid news cursor')};if(!Array.isArray(cursor)||cursor.length!==2||!Number.isSafeInteger(cursor[0])||typeof cursor[1]!=='string')throw fail('Invalid news cursor');where.push('(p.published_at<? OR (p.published_at=? AND p.id<?))');values.push(cursor[0],cursor[0],cursor[1])}
 const order=args.messageOrder?'p.published_at DESC,s.channel_id ASC,p.id ASC':'p.published_at DESC,p.id DESC',rows=all(postSelect+' WHERE '+where.join(' AND ')+' ORDER BY '+order+' LIMIT ? OFFSET ?',...values,limit+1,offset),page=rows.slice(0,limit),last=page.at(-1)
 return {posts:projectedMany(page),nextCursor:!args.messageOrder&&rows.length>limit&&last?Buffer.from(JSON.stringify([last.published_at,last.id])).toString('base64url'):null,total}
}
function expire(row:Row,state:'deleted'|'expired',now=Date.now()){
 const wasSaved=row.saved_at!==null
 const wasUnread=!one('SELECT 1 FROM channel_user_reads WHERE entry_id=?',row.id)
 const channelId=row.channel_id??one('SELECT channel_id FROM sources WHERE id=?',row.source_id)?.channel_id
 const remoteCleanup:string[]=[]
 const chStorage=channelId?getChannelStorage(String(channelId)):undefined
 transaction(()=>{
  run("UPDATE posts SET state=?,title=NULL,body=NULL,url=NULL,author_name=NULL,author_url=NULL,avatar_media_id=NULL,saved_at=NULL,media_ids='[]',forget_at=?,updated_at=? WHERE id=?",state,now+NEWS_RETENTION_MS,now,row.id)
  for(const asset of all('SELECT * FROM media WHERE post_id=?',row.id)){
   fs.rmSync(path.join(mediaDirectory,asset.file),{force:true})
   const loc=getAssetLocation('media',String(asset.id))
   if(loc){
    remoteCleanup.push(loc.storageRel)
    deleteAssetLocation('media',String(asset.id))
   }
   run('DELETE FROM media WHERE id=?',asset.id)
  }
  run('DELETE FROM channel_user_reads WHERE entry_id=?',row.id)
  if(channelId)onChannelStatsPostRemoved(String(channelId),String(row.id),wasSaved,wasUnread,now)
 })
 if(chStorage&&remoteCleanup.length){
  void deleteChannelAssetRelPaths(chStorage,remoteCleanup).catch(()=>{})
 }
}
function savePost(id:unknown,saved:unknown){
 if(typeof saved!=='boolean')throw fail('saved must be boolean');const row=livePost(id),wasSaved=row.saved_at!==null,now=Date.now()
 if(saved){
  transaction(()=>{run('UPDATE posts SET saved_at=COALESCE(saved_at,?) WHERE id=?',now,row.id);if(!wasSaved)onChannelStatsSaveToggle(row.channel_id,1,now)})
 }else{
  let expiredNow=false
  transaction(()=>{
   run('UPDATE posts SET saved_at=NULL WHERE id=?',row.id)
   if(row.expires_at<=now){expiredNow=true}
   else if(wasSaved){onChannelStatsSaveToggle(row.channel_id,-1,now)}
  })
  if(expiredNow){expire(row,'expired',now);changed('posts',{channelIds:[row.channel_id],postIds:[row.id]});return {id:row.id,saved:false,expired:true}}
 }
 changed('posts',{channelIds:[row.channel_id],postIds:[row.id]});return projected(livePost(row.id))
}
function deletePost(id:unknown){const row=one(postSelect+' WHERE p.id=?',text(id,'post ID'));if(row&&row.state==='active'){expire(row,'deleted');changed('posts',{channelIds:[row.channel_id],postIds:[row.id]})};return {id,deleted:true}}
function activeSource(id:unknown,collector?:ChannelCollector){
 const sourceId=text(id,'source ID'),row=sourceRow(sourceId)
 if(collector){
  if(!collectorAllowsSource(row,collector))throw fail('Collector cannot publish this source','SOURCE_FORBIDDEN',403)
 }else if(row.plugin==='employee'||isAppAdministrator()){
  authorizeSourcePublisher(row)
 }else if(channelSourceLevel(row.channel_id,row.id)!=='write'){
  throw fail('Write access is required for this news source','CHANNEL_PUBLISH_FORBIDDEN',403)
 }
 if(!row.enabled)throw fail('Source is disabled; refresh collector configuration','SOURCE_DISABLED',409);return row
}
function publicationSource(args:{sourceId?:string;channelId?:string},collector?:ChannelCollector){
 if((args.sourceId===undefined)===(args.channelId===undefined))throw fail('Choose sourceId or channelId, not both')
 if(args.sourceId!==undefined)return activeSource(args.sourceId,collector)
 if(collector)throw fail('Collector publication requires its sourceId','SOURCE_FORBIDDEN',403)
 const channel=channelRow(args.channelId)
 if(channelEngine(channel.id).kind==='employees')return activeSource(employeePublishingSource(channel.id).id)
 const writable=all('SELECT id FROM sources WHERE channel_id=? AND enabled=1 ORDER BY created_at,id',channel.id).filter(row=>channelSourceLevel(channel.id,row.id)==='write')
 if(writable.length===0)throw fail('Write access is required for this news channel','CHANNEL_PUBLISH_FORBIDDEN',403)
 if(writable.length>1)throw fail('Choose a writable source with sourceId')
 return activeSource(writable[0].id)
}
function publicationTarget(args:Pick<ChannelPublishInput,'sourceId'|'channelId'|'externalId'>,collector?:ChannelCollector){
 const src=publicationSource(args,collector)
 const externalId=text(args.externalId,'external item ID',1024)
 const principal=collector?undefined:requestContext().principal
 const employeeId=!collector&&src.plugin!=='employee'&&principal?.kind==='agent'&&!isAppAdministrator(principal)?principal.employeeId:undefined
 if(employeeId)return {src,employeeId,externalId:'aexus-employee:'+hash(JSON.stringify([employeeId,externalId]))}
 if(externalId.startsWith('aexus-employee:'))throw fail('This item ID is reserved for employee publications')
 return {src,employeeId,externalId}
}
function itemState(sourceId:string,externalId:string,publishedAt:number){sourceRow(sourceId);const id=postId(sourceId,externalId),row=one('SELECT * FROM posts WHERE id=?',id),now=Date.now(),expiresAt=Number.MAX_SAFE_INTEGER;if(row&&row.published_at!==publishedAt)throw fail('An existing item cannot change its publishedAt','POST_ID_CONFLICT',409);return {id,row,now,expiresAt}}
function telegramInfo(value:unknown,plugin:string):import('../shared/channels').TelegramPostInfo|undefined{
 if(value===undefined)return undefined
 if(plugin!=='telegram'||!value||typeof value!=='object'||Array.isArray(value))throw fail('Telegram metadata requires a Telegram source')
 const input=value as Record<string,any>;fields(input,['groupId','views','subscriberCount','reactions'])
 if(input.groupId!==undefined&&(typeof input.groupId!=='string'||!/^\d{1,30}$/.test(input.groupId)))throw fail('Invalid Telegram album ID')
 for(const field of ['views','subscriberCount'])if(input[field]!==undefined&&(!Number.isSafeInteger(input[field])||input[field]<0))throw fail('Invalid Telegram count')
 if(input.reactions!==undefined&&(!Array.isArray(input.reactions)||input.reactions.length>32||input.reactions.some((reaction:any)=>!reaction||typeof reaction.emoji!=='string'||reaction.emoji.length>64||!Number.isSafeInteger(reaction.count)||reaction.count<0)))throw fail('Invalid Telegram reactions')
 return input
}
function publish(args:ChannelPublishInput,collector?:ChannelCollector,batchChanged?:{channelIds:Set<string>;postIds:string[]}):ChannelPublishResult{
 fields(args as any,['sourceId','channelId','externalId','publishedAt','title','body','url','authorName','authorUrl','avatarMediaId','mediaIds','files','telegram','contentHash'])
 const {src,employeeId:scopedAuthor,externalId}=publicationTarget(args,collector),publishedAt=timestamp(args.publishedAt),item=itemState(src.id,externalId,publishedAt)
 if(scopedAuthor&&(args.authorUrl!==undefined||args.avatarMediaId!==undefined||args.telegram!==undefined||args.files?.length))throw fail('Employee publications support text, links and uploaded images','CHANNEL_PUBLISH_FORBIDDEN',403)
 if(typeof args.title!=='string'||args.title.length>1000||typeof args.body!=='string'||Buffer.byteLength(args.body)>1024*1024)throw fail('News requires a title up to 1000 characters and a body up to 1 MiB')
 const telegram=telegramInfo(args.telegram,src.plugin);
 const files=channelDocuments(args.files),engine=channelEngine(src.channel_id);if(files.length&&!channelStorageSettings()&&(engine.kind!=='external'||!engine.fileStorage))throw fail('Configure cloud file storage before publishing document metadata');
 const ids=args.mediaIds??[];if(!Array.isArray(ids)||ids.length>16||ids.some(id=>typeof id!=='string')||new Set(ids).size!==ids.length)throw fail('Choose up to 16 unique uploaded images')
 const employeeId=scopedAuthor??sourceEmployee(src.id),employeeName=employeeId?readStoreReadOnly().sessions.find(card=>card.id===employeeId)?.title:undefined
 if(employeeId&&args.authorName!==undefined&&args.authorName!==employeeName)throw fail('Cannot publish as another author','CHANNEL_PUBLISH_FORBIDDEN',403)
 const title=args.title.trim(),body=args.body,url=webUrl(args.url),authorName=employeeName??optionalText(args.authorName,'author name'),authorUrl=webUrl(args.authorUrl),avatar=optionalText(args.avatarMediaId,'avatar media ID'),payloadHash=hash(JSON.stringify([title,body,url??null,authorName??null,authorUrl??null,avatar??null,ids,...(files.length?[files]:[]),...(telegram?[telegram]:[])])),contentHash=optionalText(args.contentHash,'content hash',128)??payloadHash
 if(!title&&!body.trim()&&!ids.some(id=>id!==avatar)&&!files.length&&!url)throw fail('News requires text, a body image or a source URL')
 const result=(status:ChannelPublishResult['status'],storedHash=contentHash):ChannelPublishResult=>({id:item.id,channelId:src.channel_id,status,contentHash:storedHash,expiresAt:item.expiresAt})
 if(item.row&&['deleted','expired'].includes(item.row.state))return result(item.row.state,item.row.content_hash)
 if(item.row?.state==='active'&&item.row.saved_at===null&&item.expiresAt<=item.now){expire(item.row,'expired');if(batchChanged){batchChanged.channelIds.add(src.channel_id);batchChanged.postIds.push(item.id)}else changed('posts',{channelIds:[src.channel_id],postIds:[item.id]});return result('expired',item.row.content_hash)}
 if(item.row?.state==='active'&&item.row.payload_hash===payloadHash&&item.row.content_hash===contentHash)return result('duplicate')
 if(item.expiresAt<=item.now)return result('expired',item.row?.content_hash??contentHash)
 for(const file of files)if(file.thumbnailMediaId&&!ids.includes(file.thumbnailMediaId))throw fail('Document thumbnail must be an uploaded image in this item');
 for(const id of [...ids,...(avatar?[avatar]:[])])if(!one('SELECT id FROM media WHERE id=? AND post_id=? AND source_id=?',id,item.id,src.id))throw fail('Media is not an uploaded image for this source item','MEDIA_SCOPE_MISMATCH',403)
 if(item.row?.content_hash===contentHash&&item.row.payload_hash!==payloadHash)throw fail('Content hash was reused for a different payload','CONTENT_HASH_CONFLICT',409)
 transaction(()=>{run(`INSERT INTO posts(id,source_id,external_id,state,title,body,url,author_name,author_url,avatar_media_id,published_at,received_at,updated_at,expires_at,saved_at,content_hash,payload_hash,media_ids,forget_at) VALUES(?,?,?,'active',?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,NULL)
 ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,url=excluded.url,author_name=excluded.author_name,author_url=excluded.author_url,avatar_media_id=excluded.avatar_media_id,updated_at=excluded.updated_at,content_hash=excluded.content_hash,payload_hash=excluded.payload_hash,media_ids=excluded.media_ids`,item.id,src.id,externalId,title,body,url??null,authorName??null,authorUrl??null,avatar??null,publishedAt,item.now,item.now,item.expiresAt,contentHash,payloadHash,JSON.stringify(ids));run('UPDATE posts SET remote_files=?,telegram=? WHERE id=?',JSON.stringify(files),telegram?JSON.stringify(telegram):null,item.id);onChannelStatsPostUpsert({channelId:src.channel_id,postId:item.id,title,publishedAt,sourceName:src.name,isNew:!item.row,now:item.now});if(!item.row)freezeChannelNews(src.channel_id,item.id,sourceEmployee(src.id))})
 clearAbsentChannelPost(item.id)
 if(batchChanged){batchChanged.channelIds.add(src.channel_id);batchChanged.postIds.push(item.id)}else changed('posts',{channelIds:[src.channel_id],postIds:[item.id]})
 if(!item.row){const channelName=one('SELECT name FROM channels WHERE id=?',src.channel_id)?.name;notifyNewsArrived({id:item.id,channelId:src.channel_id,channelName:typeof channelName==='string'?channelName:undefined,sourceId:src.id,sourceName:src.name,sourceLocator:src.locator,sourceTargetId:src.target_id,plugin:src.plugin,authorName,authorUrl,title,body,url,hasMedia:ids.some(id=>id!==avatar),hasLinks:Boolean(url||/https?:\/\//i.test(body)),publishedAt,receivedAt:item.now},employeeId);deliverChannelNews(src.channel_id,item.id)}return result(item.row?'updated':'created')
}
async function publishBatch(args:Record<string,any>,collector:ChannelCollector){
 if(collector.id!==channelStorageSettings()?.collectorId||collector.sourceIds!=='all')throw fail('Only the configured archive collector can batch-publish server items','SOURCE_FORBIDDEN',403)
 fields(args,['items'])
 if(!Array.isArray(args.items)||!args.items.length||args.items.length>100)throw fail('Choose 1 to 100 batch items')
 type PreparedMedia={id:string;postId:string;sourceId:string;key:string;name:string;mimeType:string;bytes:number;sha256:string;extension:string;isAvatar:boolean;isThumbnail:boolean}
 const results:Array<{ok:true;data:ChannelPublishResult}|{ok:false;error:string;code:string}>=new Array(args.items.length)
 const prepared=new Map<number,{post:Record<string,any>;media:PreparedMedia[]}>()
 const toImport=new Map<string,{id:string;sha256:string;bytes:number;mimeType:string}>()
 for(let index=0;index<args.items.length;index++){
  const entry=args.items[index]
  try{
   if(!entry||typeof entry!=='object'||Array.isArray(entry))throw fail('Invalid batch item')
   fields(entry,['media','post'])
   if(!entry.post||typeof entry.post!=='object'||Array.isArray(entry.post))throw fail('Invalid batch post')
   const mediaList=entry.media??[]
   if(!Array.isArray(mediaList)||mediaList.length>17)throw fail('Choose up to 17 batch media descriptors per item')
   const mediaPrepared:PreparedMedia[]=[]
   for(const raw of mediaList){
    if(!raw||typeof raw!=='object'||Array.isArray(raw))throw fail('Invalid server image metadata')
    fields(raw,['sourceId','externalId','publishedAt','mediaKey','name','mimeType','sha256','bytes','avatar','thumbnail'])
    const src=activeSource(raw.sourceId,collector),item=itemState(src.id,text(raw.externalId,'external item ID',1024),timestamp(raw.publishedAt)),key=text(raw.mediaKey,'media key',1024),name=text(raw.name,'image filename',255),extension=({'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif'} as Record<string,string>)[raw.mimeType]
    if(!extension||!Number.isSafeInteger(raw.bytes)||raw.bytes<1||raw.bytes>8*1024*1024||typeof raw.sha256!=='string'||!/^[a-f0-9]{64}$/.test(raw.sha256)||/[\\/\x00-\x1f]/.test(name))throw fail('Invalid server image metadata')
    if(item.row?.state==='deleted')throw fail('News was deleted; do not replay it','POST_DELETED',410)
    const id='nm_'+hash(JSON.stringify([item.id,key,raw.sha256]))
    if(!one('SELECT 1 FROM media WHERE id=?',id)&&!toImport.has(id))toImport.set(id,{id,sha256:raw.sha256,bytes:raw.bytes,mimeType:raw.mimeType})
    mediaPrepared.push({id,postId:item.id,sourceId:src.id,key,name,mimeType:raw.mimeType,bytes:raw.bytes,sha256:raw.sha256,extension,isAvatar:!!raw.avatar,isThumbnail:!!raw.thumbnail})
   }
   prepared.set(index,{post:{...entry.post},media:mediaPrepared})
  }catch(cause){
   const error=cause as Error&{code?:string}
   results[index]={ok:false,error:error.message,code:error.code??'INVALID_CHANNEL_REQUEST'}
  }
 }
 const missing=new Set<string>()
 const assets=[...toImport.values()]
 for(let offset=0;offset<assets.length;offset+=200){
  const linked=await channelStorageRpc<{missing:string[]}>('assets-import',{verifyImage:true,assets:assets.slice(offset,offset+200)})
  for(const id of linked.missing)missing.add(id)
 }
 transaction(()=>{
  for(const {media} of prepared.values()){
   for(const m of media){
    if(missing.has(m.id)||one('SELECT 1 FROM media WHERE id=?',m.id))continue
    run('INSERT OR REPLACE INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',m.id,m.postId,m.sourceId,m.key,m.name,m.mimeType,m.bytes,m.sha256,m.id+'.'+m.extension,Number.MAX_SAFE_INTEGER)
   }
  }
 })
 const batchChanged={channelIds:new Set<string>(),postIds:[] as string[]}
 for(const [index,{post,media}] of prepared){
  if(media.some(m=>missing.has(m.id))){
   results[index]={ok:false,error:'The original server image was not found or failed verification',code:'SOURCE_ASSET_MISSING'}
   continue
  }
  try{
   const mediaIds:string[]=[]
   let avatarMediaId:string|undefined=post.avatarMediaId
   let thumbnailMediaId:string|undefined
   for(const m of media){
    if(m.isThumbnail)thumbnailMediaId=m.id
    if(m.isAvatar)avatarMediaId=m.id
    else mediaIds.push(m.id)
   }
   const nextPost:Record<string,any>={...post}
   if(media.length){
    nextPost.mediaIds=[...(Array.isArray(post.mediaIds)?post.mediaIds:[]),...mediaIds]
    if(avatarMediaId)nextPost.avatarMediaId=avatarMediaId
    if(thumbnailMediaId&&Array.isArray(nextPost.files)&&nextPost.files.length){
     nextPost.files=[{...nextPost.files[0],thumbnailMediaId},...nextPost.files.slice(1)]
    }
   }
   results[index]={ok:true,data:publish(nextPost as ChannelPublishInput,collector,batchChanged)}
  }catch(cause){
   const error=cause as Error&{code?:string}
   results[index]={ok:false,error:error.message,code:error.code??'INVALID_CHANNEL_REQUEST'}
  }
 }
 if(batchChanged.postIds.length)changed('posts',{channelIds:[...batchChanged.channelIds],postIds:batchChanged.postIds})
 return {results}
}
function mediaPut(args:ChannelMediaInput,collector?:ChannelCollector){
 fields(args as any,['sourceId','channelId','externalId','publishedAt','mediaKey','name','mimeType','data']);const {src,externalId}=publicationTarget(args,collector),publishedAt=timestamp(args.publishedAt),item=itemState(src.id,externalId,publishedAt),key=text(args.mediaKey,'media key',1024),name=text(args.name,'image filename',255)
 if(item.row?.state==='deleted')throw fail('News was deleted; do not replay it','POST_DELETED',410)
 if(item.row?.state==='expired'||item.expiresAt<=item.now)throw fail('News is outside the 7-day receive window','POST_EXPIRED',410)
 const {data,sha256,extension}=validatedChannelImage(args),id='nm_'+hash(JSON.stringify([item.id,key,sha256])),old=one('SELECT * FROM media WHERE id=?',id)
 const chStorage=getChannelStorage(String(src.channel_id))
 if(old&&(channelAsset(id)||getAssetLocation('media',id)))return {media:media(old),duplicate:true}
 const file=id+'.'+extension
 if(chStorage?.kind==='local'){
  const rel=channelMediaRelPath(id,sha256,extension)
  putChannelAssetBytesLocalSync(chStorage,rel,data,sha256)
  setAssetLocation({kind:'media',assetId:id,channelId:String(src.channel_id),storageRel:rel,sha256,bytes:data.length,mimeType:args.mimeType,name})
  recordMigrationDelta(String(src.channel_id),{kind:'media',assetId:id,relPath:rel,data,mimeType:args.mimeType,name,sha256})
  cacheChannelAsset(id,data,args.mimeType,Boolean(channelStorageSettings()))
 }else{
  cacheChannelAsset(id,data,args.mimeType,true)
  const rel=channelMediaRelPath(id,sha256,extension)
  recordMigrationDelta(String(src.channel_id),{kind:'media',assetId:id,relPath:rel,data,mimeType:args.mimeType,name,sha256})
  if(chStorage?.kind==='remote'){
   const chId=String(src.channel_id),mime=args.mimeType
   void withChannelWriteGuard(chId,async()=>{
    await putChannelAssetBytes(chStorage,rel,data,sha256)
    setAssetLocation({kind:'media',assetId:id,channelId:chId,storageRel:rel,sha256,bytes:data.length,mimeType:mime,name})
   }).catch(()=>{})
  }
 }
 run('INSERT OR REPLACE INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',id,item.id,src.id,key,name,args.mimeType,data.length,sha256,file,item.expiresAt)
 return {media:media(one('SELECT * FROM media WHERE id=?',id)!),duplicate:false}
}
async function mediaPutAsync(args:ChannelMediaInput,collector?:ChannelCollector){
 fields(args as any,['sourceId','channelId','externalId','publishedAt','mediaKey','name','mimeType','data']);const {src,externalId}=publicationTarget(args,collector)
 const chStorage=getChannelStorage(String(src.channel_id))
 if(!chStorage||chStorage.kind==='local')return mediaPut(args,collector)
 return withChannelWriteGuard(String(src.channel_id),async()=>{
  const publishedAt=timestamp(args.publishedAt),item=itemState(src.id,externalId,publishedAt),key=text(args.mediaKey,'media key',1024),name=text(args.name,'image filename',255)
  if(item.row?.state==='deleted')throw fail('News was deleted; do not replay it','POST_DELETED',410)
  if(item.row?.state==='expired'||item.expiresAt<=item.now)throw fail('News is outside the 7-day receive window','POST_EXPIRED',410)
  const {data,sha256,extension}=validatedChannelImage(args),id='nm_'+hash(JSON.stringify([item.id,key,sha256])),old=one('SELECT * FROM media WHERE id=?',id)
  if(old&&getAssetLocation('media',id))return {media:media(old),duplicate:true}
  const file=id+'.'+extension,rel=channelMediaRelPath(id,sha256,extension)
  await putChannelAssetBytes(chStorage,rel,data,sha256)
  setAssetLocation({kind:'media',assetId:id,channelId:String(src.channel_id),storageRel:rel,sha256,bytes:data.length,mimeType:args.mimeType,name})
  recordMigrationDelta(String(src.channel_id),{kind:'media',assetId:id,relPath:rel,data,mimeType:args.mimeType,name,sha256})
  cacheChannelAsset(id,data,args.mimeType,Boolean(channelStorageSettings()))
  run('INSERT OR REPLACE INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',id,item.id,src.id,key,name,args.mimeType,data.length,sha256,file,item.expiresAt)
  return {media:media(one('SELECT * FROM media WHERE id=?',id)!),duplicate:false}
 })
}
async function mediaRegister(args:Record<string,any>,collector:ChannelCollector){
 if(collector.id!==channelStorageSettings()?.collectorId||collector.sourceIds!=='all')throw fail('Only the configured archive collector can register server images','SOURCE_FORBIDDEN',403)
 fields(args,['sourceId','externalId','publishedAt','mediaKey','name','mimeType','sha256','bytes'])
 const src=activeSource(args.sourceId,collector),item=itemState(src.id,text(args.externalId,'external item ID',1024),timestamp(args.publishedAt)),key=text(args.mediaKey,'media key',1024),name=text(args.name,'image filename',255),extension=({'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif'} as Record<string,string>)[args.mimeType]
 if(!extension||!Number.isSafeInteger(args.bytes)||args.bytes<1||args.bytes>8*1024*1024||typeof args.sha256!=='string'||!/^[a-f0-9]{64}$/.test(args.sha256)||/[\\/\x00-\x1f]/.test(name))throw fail('Invalid server image metadata')
 if(item.row?.state==='deleted')throw fail('News was deleted; do not replay it','POST_DELETED',410)
 const id='nm_'+hash(JSON.stringify([item.id,key,args.sha256])),old=one('SELECT * FROM media WHERE id=?',id)
 if(old)return {media:media(old),duplicate:true}
 const linked=await channelStorageRpc<{missing:string[]}>('assets-import',{verifyImage:true,assets:[{id,sha256:args.sha256,bytes:args.bytes,mimeType:args.mimeType}]})
 if(linked.missing.length)throw fail('The original server image was not found or failed verification','SOURCE_ASSET_MISSING',409)
 run('INSERT OR REPLACE INTO media(id,post_id,source_id,media_key,name,mime_type,bytes,sha256,file,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',id,item.id,src.id,key,name,args.mimeType,args.bytes,args.sha256,id+'.'+extension,Number.MAX_SAFE_INTEGER)
 return {media:media(one('SELECT * FROM media WHERE id=?',id)!),duplicate:false}
}
function collectorRecord(row:Row):ChannelCollector{return {id:row.id,name:row.name,sourceIds:safeJsonParse<string[]>(row.source_ids,[]),createdAt:row.created_at,...(row.revoked_at!==null?{revokedAt:row.revoked_at}:{})}}
function addCollector(args:Record<string,any>):{collector:ChannelCollector;token:string}{
 fields(args,['name','sourceIds','channelId']);const name=text(args.name,'collector name')
 if(args.channelId!==undefined){
  if(args.sourceIds!==undefined)throw fail('Choose channelId or sourceIds, not both')
  const channel=channelRow(args.channelId);assertExternalChannel(channel.id)
  const result=transaction(()=>{const sources=all('SELECT id FROM sources WHERE channel_id=?',channel.id).map(row=>String(row.id));if(!sources.length)sources.push(createProcessSource(channel.id,name));const issued=addCollector({name,sourceIds:sources}),engine=channelEngine(channel.id);if(engine.kind!=='external')throw fail('Choose an external channel');storeChannelEngine(channel.id,{...engine,collectorId:issued.collector.id});run('UPDATE channels SET revision=revision+1,updated_at=? WHERE id=?',Date.now(),channel.id);return issued})
  changed('channels',{channelIds:[channel.id]});return result
 }
 const sourceIds=args.sourceIds??'all';if(sourceIds!=='all'&&(!Array.isArray(sourceIds)||!sourceIds.length||sourceIds.some((id:unknown)=>typeof id!=='string')))throw fail('Choose all or explicit source IDs')
 if(sourceIds!=='all')for(const id of sourceIds)if(sourceRow(id).plugin==='employee')throw fail('Collector credentials cannot include employee publishing sources')
 const id='ncc_'+randomUUID(),token='news_'+randomBytes(32).toString('hex');run('INSERT INTO collectors VALUES(?,?,?,?,?,NULL)',id,name,hash(token),JSON.stringify(sourceIds==='all'?'all':[...new Set(sourceIds)]),Date.now());return {collector:collectorRecord(one('SELECT * FROM collectors WHERE id=?',id)!),token}
}
function authenticateCollector(token:unknown):ChannelCollector{if(typeof token!=='string'||token.length>512)throw fail('Invalid collector token','COLLECTOR_UNAUTHORIZED',401);const row=one('SELECT * FROM collectors WHERE token_hash=? AND revoked_at IS NULL',hash(token));if(!row)throw fail('Invalid or revoked collector token','COLLECTOR_UNAUTHORIZED',401);return collectorRecord(row)}
function collectorConfig(args:Record<string,any>,collector?:ChannelCollector):CollectorConfig{
 fields(args,['sinceRevision']);const current=revision('config_revision');if(args.sinceRevision!==undefined&&!Number.isSafeInteger(args.sinceRevision))throw fail('Invalid configuration revision')
 if(args.sinceRevision===current&&(!collector||(collectorDelivery(collector.id)??-1)>=current))return {revision:current,changed:false}
 if(collector)collectorReceived(collector.id,current)
 const engineCache=new Map<string,ReturnType<typeof channelEngine>>()
 const cachedEngine=(channelId:string)=>{let hit=engineCache.get(channelId);if(!hit){hit=channelEngine(channelId);engineCache.set(channelId,hit)}return hit}
 return {revision:current,changed:true,targets:all('SELECT * FROM sources ORDER BY created_at,id').filter(row=>row.plugin!=='employee'&&(!collector||collectorAllowsSource(row,collector))).map(row=>{const eng=cachedEngine(String(row.channel_id));return {...(eng.kind==='external'&&(eng as import('../shared/channels').ChannelEngineInput&{fileStorage?:unknown}).fileStorage?{collectFiles:true}:{}),sourceId:row.id,targetId:row.target_id,plugin:row.plugin,locator:row.locator,name:row.name,enabled:!!row.enabled,pollSeconds:row.poll_seconds}})}
}
function loadAndProjectPosts(ids:string[]):ChannelPost[]{
 if(!ids.length)return []
 const rows=all(postSelect+' WHERE p.id IN (SELECT value FROM json_each(?))',JSON.stringify(ids))
 const byId=new Map<string,Row>(rows.map(row=>[String(row.id),row]))
 const now=Date.now(),checked=new Set<string>(),ordered:Row[]=[]
 for(const id of ids){
  const row=byId.get(id)
  if(!row||row.state!=='active'||row.saved_at===null&&row.expires_at<=now)livePost(id)
  if(!checked.has(row!.source_id)){requireChannelSourceReader(row!.channel_id,row!.source_id);checked.add(row!.source_id)}
  ordered.push(row!)
 }
 return projectedMany(ordered)
}

/** This capability never becomes an operator/employee principal or enters the general dispatcher. */
export async function channelCollectorRequest(token:unknown,command:string,args:Record<string,any>={}){
 const collector=authenticateCollector(token)
 const execute=async()=>{
 if(command==='channel.collector-config')return collectorConfig(args,collector)
 if(command==='channel.collector-ack')return acknowledgeSubscriptions(collector,args)
 if(command==='channel.storage-exchange')return exchangeChannelStorage(collector,args)
 if(command==='channel.storage-result')return completeChannelStorage(collector,args)
 if(command==='channel.media-put')return mediaPutAsync(args as ChannelMediaInput,collector)
 if(command==='channel.media-register')return mediaRegister(args,collector)
 if(command==='channel.publish-batch')return publishBatch(args,collector)
 if(command==='channel.publish')return publish(args as ChannelPublishInput,collector)
 if(command==='channel.source-avatar-put'){fields(args,['sourceId','name','mimeType','data']);const src=activeSource(args.sourceId,collector),before=sourceAvatar(src.id),result=await putSourceAvatarAsync(args as any);if(before?.sha256!==result.sha256)changed('avatars',{channelIds:[src.channel_id]});return result}
 throw fail('Collector tokens only permit source configuration reads and news/image submission','COLLECTOR_FORBIDDEN',403)
 }
 if(!['channel.storage-exchange','channel.storage-result','channel.collector-config','channel.collector-ack'].includes(command))await beforeChannelRequest(command,args)
 const result=await execute();recordCollectorActivity(collector.id);if(!['channel.storage-exchange','channel.storage-result','channel.collector-config','channel.collector-ack'].includes(command)){archiveSummariesDirty=true;await flushChannelContent()}return result
}

/** Archive IO stays asynchronous; the existing dispatcher retains local/fixture compatibility. */
export async function channelOperation(command:string,args:Record<string,any>={}){
 if(CHANNEL_FETCH_APIS.has(command))return fetchChannelMessages(command,args)
 if(command==='channel.aggregate'){const res=await aggregateChannels(args);archiveSummariesDirty=false;summariesWarmed=true;return res}
 if(command==='channel.source-info')await ensureChannelContent()
 args={...args,...(typeof args.id==='string'?{id:canonicalChannelId(args.id)}:{}),...(typeof args.channelId==='string'?{channelId:canonicalChannelId(args.channelId)}:{})}
 if(command==='channel.storage-info'){
  authorize(command,args);requireAppAdministrator();fields(args,['id'])
  return getChannelStorageInfo(args.id)
 }
 if(command==='channel.migrate'){
  authorize(command,args);requireAppAdministrator()
  fields(args,['id','hostId','storageDir','directory','folderName','mode','keepSource','materializeCollectorAssets','expectedRevision','dryRun','wait','clientRequestId'])
  return migrateChannelStorage(args as any)
 }
 if(command==='channel.migrate-status'){
  authorize(command,args);requireAppAdministrator()
  fields(args,['jobId','id','channelId','entityId','cancel'])
  return getChannelMigrationStatus(args as any)
 }
 if(command==='channel.create'){
  authorize(command,args);requireAppAdministrator()
  return createConfiguredChannelAsync(args)
 }
 if(command==='channel.update'){
  authorize(command,args);requireAppAdministrator()
  return updateConfiguredChannelAsync(args)
 }
 if(command==='channel.source-image'){
  authorize(command,args);fields(args,['sourceId','maxEdge'])
  const row=sourceRow(args.sourceId);requireChannelSourceReader(row.channel_id,row.id)
  if(channelStorageSettings())await beforeChannelRequest(command,args)
  return readSourceAvatarAsync(row.id,typeof args.maxEdge==='number'?args.maxEdge:undefined)
 }
 if(command==='channel.avatar-image'){
  authorize(command,args);requireAppAdministrator();fields(args,['id'])
  channelRow(args.id)
  return readChannelAvatarAsync(args.id)
 }
 if(command==='channel.media-put'){
  authorize(command,args)
  if(channelStorageSettings()){const {src,externalId}=publicationTarget(args as ChannelPublishInput);await beforeChannelRequest(command,{sourceId:src.id,externalId})}
  return mediaPutAsync(args as ChannelMediaInput)
 }
 if(command==='channel.source-avatar-put'){
  authorize(command,args);requireAppAdministrator();fields(args,['sourceId','name','mimeType','data'])
  const src=activeSource(args.sourceId),before=sourceAvatar(src.id),result=await putSourceAvatarAsync(args as any)
  if(before?.sha256!==result.sha256)changed('avatars',{channelIds:[src.channel_id]})
  return result
 }
 if(!channelStorageSettings())return channelRequest(command,args)
 if(['channel.list','channel.get','channel.sources'].includes(command)){
  await ensureChannelContent()
  if(!summariesWarmed||archiveSummariesDirty||!archiveSources.size){
   await refreshChannelSummaries()
   summariesWarmed=true
   archiveSummariesDirty=false
  }else{
   void refreshChannelSummaries().catch(()=>{})
  }
  return channelRequest(command,args)
 }
 if(command==='channel.read-state'){
  requireAppAdministrator();fields(args,['id','entryIds']);channelRow(args.id);const ids=readEntryIds(args.entryIds);await ensureChannelContent()
  const sources=all('SELECT id FROM sources WHERE channel_id=?',args.id),states=await channelStorageRpc<{entries:ChannelReadEntry[]}>('read-states',{ids:ids.filter(id=>id.startsWith('np_')),sourceIds:sources.map(row=>row.id)})
  const local=channelReadState({...args,entryIds:ids.filter(id=>!id.startsWith('np_'))})
  return {...local,entries:[...states.entries,...local.entries]}
 }
 if(command==='channel.acknowledge'){
  requireAppAdministrator()
  fields(args,['id','entryIds','all','sourceId','sourceIds']);channelRow(args.id)
  if((args.sourceId!==undefined||args.sourceIds!==undefined)&&args.all!==true||args.all!==undefined&&args.all!==true||args.all===true&&args.entryIds!==undefined||args.all===undefined&&args.entryIds===undefined)throw fail('Choose entryIds or all:true')
  const selected=normalizeChannelFilter({sourceId:args.sourceId,sourceIds:args.sourceIds});validateChannelSources(selected,args.id)
  const ids=args.all?[]:readEntryIds(args.entryIds);await ensureChannelContent()
  const previous=readSummary(args.id),stamp=Date.now()
  if(args.all){
   const sources=all('SELECT id FROM sources WHERE channel_id=?'+(selected.sourceIds?' AND id IN (SELECT value FROM json_each(?))':''),args.id,...(selected.sourceIds?[JSON.stringify(selected.sourceIds)]:[]))
   const marked=await channelStorageRpc<{marked:number}>('read-mark',{all:true,sourceIds:sources.map(row=>row.id),readAt:stamp})
   acknowledgeChannel(args,false,stamp);invalidateChannelSummaries();await refreshChannelSummaries(true);summariesWarmed=true;archiveSummariesDirty=false
   if(marked.marked||previous.unreadCount!==readSummary(args.id).unreadCount)changed('reads',{channelIds:[args.id]})
   return {acknowledged:true,id:args.id,all:true,acknowledgedCount:marked.marked,...readSummary(args.id)}
  }
  const states=await channelOperation('channel.read-state',{id:args.id,entryIds:ids}) as ChannelReadState,accepted=states.entries.filter(row=>row.state!=='read')
  await channelStorageRpc('read-mark',{entries:accepted.map(row=>({entry_id:row.id,read_at:stamp}))})
  if(accepted.length)transaction(()=>{run('INSERT INTO channel_user_reads(entry_id,read_at) SELECT value,? FROM json_each(?) WHERE 1 ON CONFLICT(entry_id) DO UPDATE SET read_at=excluded.read_at',stamp,JSON.stringify(accepted.map(row=>row.id)))})
  invalidateChannelSummaries();await refreshChannelSummaries(true);summariesWarmed=true;archiveSummariesDirty=false
  if(accepted.length||previous.unreadCount!==readSummary(args.id).unreadCount)changed('reads',{channelIds:[args.id],entryIds:states.entries.map(row=>row.id)})
  return {acknowledged:true,id:args.id,entryIds:states.entries.map(row=>row.id),acknowledgedCount:accepted.length,...readSummary(args.id)}
 }
 if(command==='channel.timeline'){
  fields(args,['id','limit','cursor','beforeEntry','kind']);authorize(command,args)
  const scope=channelTimelineScope(args)
  const page=await channelArchiveTimeline({...args,kind:scope.kind,sourceIds:scope.sourceIds})
  authorize(command,args)
  if(scope.kind!=='news')requireChannelReader(args.id)
  readableChannelSources(args.id,scope.sourceIds)
  const newsIds=page.entries.filter((entry:any)=>entry.kind!=='message').map((entry:any)=>String(entry.id))
  const postsById=new Map(loadAndProjectPosts(newsIds).map(post=>[post.id,post]))
  return {entries:page.entries.map((entry:any)=>{if(entry.kind==='message')return {...entry,message:getChannelMessage(args.id,entry.id)};const {saved:_,savedAt:__,...post}=postsById.get(String(entry.id))!;return {...entry,post}}),nextCursor:page.nextCursor,order:page.order}
 }
 if(command==='channel.posts'){
  requireAppAdministrator();fields(args,['channelId',...CHANNEL_FILTER_FIELDS,'saved','query','media','links','messageOrder','cursor','offset','limit','order','seed','snapshot','avoidFirst'])
  const limit=args.limit??50,offset=args.offset??0
  if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(offset)||offset<0||args.saved!==undefined&&typeof args.saved!=='boolean'||args.query!==undefined&&(typeof args.query!=='string'||args.query.length>500)||args.order!==undefined&&!['newest','discovery'].includes(args.order))throw fail('Invalid archive page')
  if(args.channelId)channelRow(args.channelId);if(args.sourceId)sourceRow(args.sourceId)
  const filter=normalizeChannelFilter(args);validateChannelSources(filter,args.channelId)
  const principal=requestContext().principal,sources=all('SELECT id,channel_id FROM sources').filter(row=>(!args.channelId||row.channel_id===args.channelId)&&(!filter.sourceIds||filter.sourceIds.includes(row.id))&&canReadChannel(row.channel_id,principal))
  const page=await channelArchivePage({...args,...filter,limit,offset,...(!isAppAdministrator(principal)?{saved:true}:{}),sourceIds:sources.map(row=>row.id)})
  const posts=loadAndProjectPosts(page.postIds).map(post=>(post.body?.length??0)>4096?{...post,body:post.body.slice(0,4096),bodyTruncated:true}:post)
  return {posts,total:page.total,nextCursor:page.nextCursor}
 }
 if(command==='channel.publish'||command==='channel.media-put'){
  authorize(command,args)
  const {src,externalId}=publicationTarget(args as ChannelPublishInput)
  await beforeChannelRequest(command,{sourceId:src.id,externalId})
 }else await beforeChannelRequest(command,args)
 const result=channelRequest(command,args)
 if(command==='channel.storage'){
  if(!args.patch){
   try{return {...result,memory:channelContentStatus(),capacity:await channelStorageRpc('capacity-status'),available:true}}
   catch(error){return {...result,memory:channelContentStatus(),capacity:null,available:false,error:(error as Error).message}}
  }
  summariesWarmed=false;archiveSummariesDirty=true
 }
 if(['channel.save','channel.delete','channel.source-add','channel.source-update','channel.source-remove'].includes(command))archiveSummariesDirty=true
 if(['channel.source-add','channel.source-update','channel.source-remove'].includes(command)){invalidateChannelSummaries();void refreshChannelSummaries().then(()=>{summariesWarmed=true;archiveSummariesDirty=false}).catch(()=>{})}
 return result
}
/** The Messenger merge retains its existing ordering while archive reads remain paged. */
export async function queryChannelPostPrefix(args:Record<string,any>){
 if(!channelStorageSettings())return queryChannelPosts(args)
 const wanted=args.limit??50,posts:ChannelPost[]=[],snapshot=Date.now();let total=0
 while(posts.length<wanted){const page=await channelOperation('channel.posts',{...args,snapshot,limit:Math.min(100,wanted-posts.length),offset:posts.length}) as ChannelPostPage;total=page.total;if(!page.posts.length)break;posts.push(...page.posts);if(posts.length>=total)break}
 return {posts,total,nextCursor:null}
}
export function channelFileEndpoint(ref:Partial<ChannelFileRef>):import('./transfers').FileEndpoint&{name:string;mimeType:string;bytes:number}{
 const parts=ref.path?.split('/')
 ref={...ref,channelId:canonicalChannelId(String(ref.channelId))}
 const resolvedChannelId=channelRow(ref.channelId).id
 // Document streaming path: `<postId>/doc/<fileId>`
 if(parts?.length===3&&parts[1]==='doc'){
  const post=livePost(parts[0]),fileId=parts[2]
  if(post.channel_id!==resolvedChannelId)throw fail('Document is not published in this channel','MEDIA_SCOPE_MISMATCH',403)
  if(!hasEphemeralChannelEntryAccess(resolvedChannelId,post.id))requireChannelSourceReader(resolvedChannelId,post.source_id)
  const doc=projected(post).files?.find(f=>f.id===fileId)
  if(!doc)throw fail('Channel document is unavailable','MEDIA_NOT_FOUND',404)
  const chStorage=getChannelStorage(resolvedChannelId)
  const docLoc=getAssetLocation('file_import',`${post.id}:${fileId}`)
  if(chStorage&&docLoc){
   const remote=channelRemoteTarget(chStorage)
   return {root:chStorage.directory,path:docLoc.storageRel,...(remote?{remote}:{}),allowManagedChannel:true,name:doc.name,mimeType:doc.mimeType,bytes:doc.bytes}
  }
  const imported=one('SELECT path FROM channel_file_imports WHERE post_id=? AND file_id=?',post.id,fileId)
  if(imported?.path&&path.isAbsolute(String(imported.path))&&fs.existsSync(String(imported.path))){
   return {root:path.dirname(String(imported.path)),path:path.basename(String(imported.path)),name:doc.name,mimeType:doc.mimeType,bytes:doc.bytes}
  }
  const cloud=cloudDocumentSource(post,doc)
  return {...cloud,name:doc.name,mimeType:doc.mimeType,bytes:doc.bytes}
 }
 const id=ref.postId??parts?.[0],mediaId=ref.mediaId??parts?.[1],post=livePost(id)
 if(post.channel_id!==resolvedChannelId||!mediaId||!(safeJsonParse<string[]>(post.media_ids,[]).includes(mediaId)||post.avatar_media_id===mediaId))throw fail('Image is not published in this channel item','MEDIA_SCOPE_MISMATCH',403)
 const asset=one('SELECT * FROM media WHERE id=? AND post_id=?',mediaId,post.id);if(!asset)throw fail('News image is unavailable','MEDIA_NOT_FOUND',404)
 if(!hasEphemeralChannelEntryAccess(resolvedChannelId,post.id))requireChannelSourceReader(resolvedChannelId,post.source_id)
 // Per-channel dedicated storage (Local or Cloud Host) takes precedence when materialized
 const chStorage=getChannelStorage(resolvedChannelId)
 const mediaLoc=getAssetLocation('media',String(asset.id))
 if(chStorage&&mediaLoc){
  const remote=channelRemoteTarget(chStorage)
  return {root:chStorage.directory,path:mediaLoc.storageRel,...(remote?{remote}:{}),allowManagedChannel:true,name:asset.name,mimeType:asset.mime_type,bytes:asset.bytes}
 }
 const storage=channelStorageSettings();if(post.saved_at===null&&storage){const remote=cloudHostTarget(storage.hostId,storage.directory);return {root:remote.directory,path:'assets/'+hash(asset.id),remote,name:asset.name,mimeType:asset.mime_type,bytes:asset.bytes}}
 // Unsaved local news images live only in the bounded RAM cache. An explicit
 // download can stream them without first writing a hidden Mac disk copy.
 const read=post.saved_at===null?async(operation:string,args:Record<string,any>)=>{
  const current=livePost(id);if(!hasEphemeralChannelEntryAccess(current.channel_id,current.id))requireChannelSourceReader(current.channel_id,current.source_id)
  if(args.path!==asset.file)throw Error('Choose the published channel image')
  if(operation==='copy-info')return {exists:true,directory:false,regular:true,symlink:false,bytes:asset.bytes,modifiedAt:asset.expires_at,mode:0o600}
  if(!Number.isSafeInteger(args.offset)||args.offset<0||!Number.isInteger(args.length)||args.length<1||args.length>262144)throw Error('Invalid image download range')
  const data=(await loadChannelAsset(asset.id)).data.subarray(args.offset,args.offset+args.length)
  return {data:data.toString('base64'),bytes:data.length}
 }:undefined
 return {root:mediaDirectory,path:asset.file,name:asset.name,mimeType:asset.mime_type,bytes:asset.bytes,...(read?{read}:{})}
}
export function channelRequest(command:string,args:Record<string,any>={}){
 authorize(command,args)
 if(['channel.message-send','channel.message-post'].includes(command))throw fail('Channels are read-only feeds; use group chat for discussion','CHANNEL_READ_ONLY',403)
 if(command==='channel.history')requireChannelReader(args.id)
 if(command==='channel.timeline')return channelTimeline(args)
 if(command==='channel.listSyntheses'){fields(args,['postId']);const postIdVal=text(args.postId,'post ID');return listPostSyntheses(postIdVal)}
 if(command==='channel.saveSynthesis'){
  fields(args,['id','postId','channelId','employeeId','employeeName','sessionId','preset','summaryMd','status'])
  const postIdVal=text(args.postId,'post ID')
  const channelIdVal=canonicalChannelId(text(args.channelId,'channel ID'))
  const employeeIdVal=text(args.employeeId,'employee ID')
  if(typeof args.summaryMd!=='string')throw fail('summaryMd must be a string')
  if(!['streaming','done','error'].includes(String(args.status)))throw fail('status must be streaming, done or error')
  const saved=upsertPostSynthesis({
   id:typeof args.id==='string'?args.id:undefined,
   postId:postIdVal,
   channelId:channelIdVal,
   employeeId:employeeIdVal,
   employeeName:optionalText(args.employeeName,'employee name'),
   sessionId:optionalText(args.sessionId,'session ID'),
   preset:args.preset as HubAgentPresetId|undefined,
   summaryMd:args.summaryMd,
   status:args.status,
  })
  changed('syntheses',{channelIds:[saved.channelId],postIds:[saved.postId]})
  return saved
 }
 if(command==='channel.sources')return listChannelSources(args)
 if(command==='channel.source-info')return sourceInfo(args)
 if(command==='channel.source-image'){fields(args,['sourceId','maxEdge']);const row=sourceRow(args.sourceId);requireChannelSourceReader(row.channel_id,row.id);return readSourceAvatar(row.id)}
 if(command==='channel.source-order'){fields(args,['id','sourceIds','expectedRevision']);return channelSourceOrder(args as any)}
 switch(command){case 'channel.list':fields(args,[]);return listChannels();case 'channel.get':fields(args,['id']);return getChannel(args.id);case 'channel.history':return channelHistory(args);case 'channel.context':return channelReadingContext(args);case 'channel.message-send':return sendChannelMessage(args);case 'channel.message-post':return postChannelMessage(args)}
 if(command==='channel.publish')return publish(args as ChannelPublishInput)
 if(command==='channel.media-put')return mediaPut(args as ChannelMediaInput)
 if(command==='channel.post'){fields(args,['id']);return getChannelPost(args.id)}
 requireAppAdministrator()
 switch(command){
  case 'channel.access':{fields(args,['id','employeeIds','grants','expectedRevision']);const res=channelAccess(args as any);if(args.employeeIds!==undefined||args.grants!==undefined)reconcileSchedules();return res}
  case 'channel.file-download':fields(args,['postId','fileId']);return downloadChannelFile(text(args.postId,'post ID'),text(args.fileId,'file ID'))
  case 'channel.file-status':fields(args,['postId','fileId']);return channelFileStatus(text(args.postId,'post ID'),text(args.fileId,'file ID'))
  case 'channel.connection':fields(args,['id']);channelRow(args.id);return channelConnection(args.id,getChannelSettings())
  case 'channel.avatar-image':fields(args,['id']);channelRow(args.id);return readChannelAvatar(args.id)
  case 'channel.read-state':return channelReadState(args)
  case 'channel.acknowledge':return acknowledgeChannel(args)
  case 'channel.settings':fields(args,['patch']);return settings(args.patch)
  case 'channel.sources':return listChannelSources(args)
  case 'channel.aggregate':throw fail('Use the asynchronous channel dispatcher')
  case 'channel.download':throw fail('Use the asynchronous channel dispatcher')
  case 'channel.migrate':throw fail('Use the asynchronous channel dispatcher')
  case 'channel.storage-info':fields(args,['id']);return getChannelStorageInfo(args.id)
  case 'channel.migrate-status':fields(args,['jobId','id','channelId','entityId','cancel']);return getChannelMigrationStatus(args as any)
  case 'channel.create':return createConfiguredChannel(args)
  case 'channel.update':return updateConfiguredChannel(args)
  case 'channel.source-add':return addSource(args as ChannelSourceInput)
  case 'channel.source-update':fields(args,['id','patch']);return updateSource(args.id,args.patch)
  case 'channel.source-remove':fields(args,['id']);return updateSource(args.id,{enabled:false})
  case 'channel.posts':fields(args,['channelId',...CHANNEL_FILTER_FIELDS,'saved','query','cursor','limit','order','seed','snapshot','avoidFirst']);if(args.limit!==undefined&&(!Number.isInteger(args.limit)||args.limit<1||args.limit>100))throw fail('News page limit must be 1–100');return queryChannelPosts(args)
  case 'channel.post':fields(args,['id']);return getChannelPost(args.id)
  case 'channel.save':fields(args,['id','saved']);archiveSummariesDirty=true;return savePost(args.id,args.saved)
  case 'channel.delete':fields(args,['id']);archiveSummariesDirty=true;return deletePost(args.id)
  case 'channel.collector-add':return addCollector(args)
  case 'channel.collectors':fields(args,[]);return all('SELECT * FROM collectors ORDER BY created_at,id').map(collectorRecord)
  case 'channel.collector-revoke':fields(args,['id']);{const id=text(args.id,'collector ID');run('UPDATE collectors SET revoked_at=COALESCE(revoked_at,?) WHERE id=?',Date.now(),id);changed('sources');return {id,revoked:true}}
  case 'channel.collector-config':return collectorConfig(args)
  case 'channel.collector-ack':throw fail('Only a collector capability can acknowledge applied subscriptions','COLLECTOR_REQUIRED',403)
  case 'channel.subscription-status':return subscriptionStatus(args)
  case 'channel.storage':fields(args,['patch']);return configureChannelStorage(args.patch)
  case 'channel.storage-exchange':case 'channel.storage-result':throw fail('Storage transport requires its dedicated collector capability','COLLECTOR_REQUIRED',403)
  case 'channel.media-put':return mediaPut(args as ChannelMediaInput)
  case 'channel.media-register':throw fail('Server image registration requires its archive collector capability','COLLECTOR_REQUIRED',403)
  case 'channel.source-image':fields(args,['sourceId','maxEdge']);sourceRow(args.sourceId);return readSourceAvatar(args.sourceId)
  case 'channel.source-avatar-put':{fields(args,['sourceId','name','mimeType','data']);const src=activeSource(args.sourceId),before=sourceAvatar(src.id),result=putSourceAvatar(args as any);if(before?.sha256!==result.sha256)changed('avatars',{channelIds:[src.channel_id]});return result}
  case 'channel.publish':return publish(args as ChannelPublishInput)
  default:throw fail('Unknown channel operation')
 }
}
/** Only local channel storage is reclaimed; collector/remote retention is never changed. */
export function pruneChannelNews(now=Date.now()){
 if(channelStorageSettings()&&!one("SELECT value FROM metadata WHERE key='content_memory_migrated'"))return {expired:0}
 const expired=all("SELECT p.*,s.channel_id FROM posts p JOIN sources s ON s.id=p.source_id WHERE p.state='active' AND p.saved_at IS NULL AND p.expires_at<=?",now)
 for(const row of expired)expire(row,'expired',now)
 for(const asset of all('SELECT m.*,p.state,p.saved_at,p.expires_at AS post_expiry,p.media_ids,p.avatar_media_id FROM media m LEFT JOIN posts p ON p.id=m.post_id')){
  const referenced=asset.state==='active'&&(asset.saved_at!==null||asset.post_expiry>now)&&(safeJsonParse<string[]>(asset.media_ids,[]).includes(asset.id)||asset.avatar_media_id===asset.id)
  if(!referenced&&asset.expires_at<=now){
   fs.rmSync(path.join(mediaDirectory,asset.file),{force:true})
   const loc=getAssetLocation('media',String(asset.id))
   if(loc){
    const st=getChannelStorage(loc.channelId)
    if(st)void deleteChannelAssetRelPaths(st,[loc.storageRel]).catch(()=>{})
    deleteAssetLocation('media',String(asset.id))
   }
   run('DELETE FROM media WHERE id=?',asset.id)
  }
 }
 run("DELETE FROM posts WHERE state IN ('deleted','expired') AND forget_at<=?",now)
 run("DELETE FROM channel_deliveries WHERE kind='news' AND NOT EXISTS(SELECT 1 FROM posts WHERE posts.id=channel_deliveries.entry_id)")
 run("DELETE FROM channel_user_reads WHERE NOT EXISTS(SELECT 1 FROM posts p WHERE p.id=channel_user_reads.entry_id AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?)) AND NOT EXISTS(SELECT 1 FROM channel_messages m WHERE m.id=channel_user_reads.entry_id)",now)
 const known=new Set(all('SELECT file FROM media').map(row=>row.file));for(const name of fs.readdirSync(mediaDirectory))if(!known.has(name))fs.rmSync(path.join(mediaDirectory,name),{force:true})
 if(expired.length){db().exec('PRAGMA wal_checkpoint(TRUNCATE)');changed('posts',{channelIds:[...new Set(expired.map(row=>row.channel_id))]})}
 return {expired:expired.length}
}
export async function pruneChannelNewsAsync(now=Date.now(),gen=channelLifecycleGen){
 if(pruningNews||gen!==channelLifecycleGen)return {expired:0}
 pruningNews=true
 try{
  if(channelStorageSettings()&&!one("SELECT value FROM metadata WHERE key='content_memory_migrated'"))return {expired:0}
  const filesToDelete:string[]=[]
  const channelRelsToDelete=new Map<string,string[]>()
  const queueChannelAssetDelete=(mediaId:string)=>{
   const loc=getAssetLocation('media',mediaId)
   if(!loc)return
   let list=channelRelsToDelete.get(loc.channelId)
   if(!list){list=[];channelRelsToDelete.set(loc.channelId,list)}
   list.push(loc.storageRel)
   deleteAssetLocation('media',mediaId)
  }
  const expired=all("SELECT p.*,s.channel_id FROM posts p JOIN sources s ON s.id=p.source_id WHERE p.state='active' AND p.saved_at IS NULL AND p.expires_at<=?",now)
  const expiredChannels=new Set<string>()
  for(const row of expired){
   expiredChannels.add(String(row.channel_id))
   run("UPDATE posts SET state='expired',title=NULL,body=NULL,url=NULL,author_name=NULL,author_url=NULL,avatar_media_id=NULL,saved_at=NULL,media_ids='[]',forget_at=?,updated_at=? WHERE id=?",now+NEWS_RETENTION_MS,now,row.id)
   for(const asset of all('SELECT * FROM media WHERE post_id=?',row.id)){filesToDelete.push(path.join(mediaDirectory,asset.file));queueChannelAssetDelete(String(asset.id));run('DELETE FROM media WHERE id=?',asset.id)}
   run('DELETE FROM channel_user_reads WHERE entry_id=?',row.id)
  }
  for(const cid of expiredChannels)recomputeChannelStats(cid,now)
  for(const asset of all('SELECT m.*,p.state,p.saved_at,p.expires_at AS post_expiry,p.media_ids,p.avatar_media_id FROM media m LEFT JOIN posts p ON p.id=m.post_id')){
   const referenced=asset.state==='active'&&(asset.saved_at!==null||asset.post_expiry>now)&&(safeJsonParse<string[]>(asset.media_ids,[]).includes(asset.id)||asset.avatar_media_id===asset.id)
   if(!referenced&&asset.expires_at<=now){filesToDelete.push(path.join(mediaDirectory,asset.file));queueChannelAssetDelete(String(asset.id));run('DELETE FROM media WHERE id=?',asset.id)}
  }
  run("DELETE FROM posts WHERE state IN ('deleted','expired') AND forget_at<=?",now)
  run("DELETE FROM channel_deliveries WHERE kind='news' AND NOT EXISTS(SELECT 1 FROM posts WHERE posts.id=channel_deliveries.entry_id)")
  run("DELETE FROM channel_user_reads WHERE NOT EXISTS(SELECT 1 FROM posts p WHERE p.id=channel_user_reads.entry_id AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?)) AND NOT EXISTS(SELECT 1 FROM channel_messages m WHERE m.id=channel_user_reads.entry_id)",now)
  const known=new Set(all('SELECT file FROM media').map(row=>row.file))
  if(expired.length){db().exec('PRAGMA wal_checkpoint(TRUNCATE)');changed('posts',{channelIds:[...new Set(expired.map(row=>row.channel_id))]})}
  const dir=mediaDirectory
  const entries=await fs.promises.readdir(dir).catch(()=>[] as string[])
  for(const name of entries){
   if(gen!==channelLifecycleGen)return {expired:expired.length}
   if(!known.has(name)&&!one('SELECT 1 FROM media WHERE file=?',name))filesToDelete.push(path.join(dir,name))
  }
  for(let i=0;i<filesToDelete.length;i+=32){
   await Promise.all(filesToDelete.slice(i,i+32).map(target=>fs.promises.rm(target,{force:true}).catch(()=>{})))
  }
  for(const [cid,rels] of channelRelsToDelete){
   const st=getChannelStorage(cid)
   if(st)await deleteChannelAssetRelPaths(st,rels).catch(()=>{})
  }
  return {expired:expired.length}
 }finally{pruningNews=false}
}
export function startChannels(){
 db()
 const gen=++channelLifecycleGen
 setImmediate(()=>{
  if(channelLifecycleGen!==gen)return
  void pruneChannelNewsAsync(Date.now(),gen).catch(error=>console.error('[Channels cleanup]',(error as Error).message))
 })
 if(!timer){
  timer=setInterval(()=>{
   if(channelLifecycleGen!==gen)return
   void pruneChannelNewsAsync(Date.now(),gen).catch(error=>console.error('[Channels cleanup]',(error as Error).message))
  },60000)
  timer.unref()
 }
}
export function closeChannels(){channelLifecycleGen++;summariesWarmed=false;archiveSummariesDirty=true;if(timer)clearInterval(timer);timer=undefined;clearEphemeralChannelEntryAccess();closeChannelStoragePool();closeChannelStore()}
