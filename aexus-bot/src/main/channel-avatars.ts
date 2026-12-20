import {type ChannelSourceAvatarInput} from '../shared/channels'
import {validatedImage as validatedChannelImage} from './image-input'
export {validatedChannelImage}
import {one,run,archiveAvatars} from './channel-store'
import {
 channelAvatarRelPath,
 getAssetLocation,
 getChannelStorage,
 mimeExtension,
 putChannelAssetBytes,
 putChannelAssetBytesLocalSync,
 readChannelAssetBytes,
 readChannelAssetBytesLocalSync,
 recordMigrationDelta,
 setAssetLocation,
 withChannelWriteGuard,
} from './channel-storage'

const fail=(message:string,code='INVALID_CHANNEL_REQUEST',status=400)=>Object.assign(Error(message),{code,status})
/** Authorization and source capability checks belong to the channel dispatcher. */
export function putSourceAvatar(args:ChannelSourceAvatarInput):{sourceId:string;sha256:string}{
 const image=validatedChannelImage(args),previous=one('SELECT sha256 FROM source_avatars WHERE source_id=?',args.sourceId)
 const src=one('SELECT channel_id FROM sources WHERE id=?',args.sourceId)
 const channelId=src?String(src.channel_id):undefined
 const storage=channelId?getChannelStorage(channelId):undefined
 const name=args.name.trim()
 if(storage?.kind==='local'&&channelId){
  const rel=channelAvatarRelPath('source',args.sourceId,mimeExtension(args.mimeType))
  putChannelAssetBytesLocalSync(storage,rel,image.data,image.sha256)
  setAssetLocation({kind:'source_avatar',assetId:args.sourceId,channelId,storageRel:rel,sha256:image.sha256,bytes:image.data.length,mimeType:args.mimeType,name})
  recordMigrationDelta(channelId,{kind:'source_avatar',assetId:args.sourceId,relPath:rel,data:image.data,mimeType:args.mimeType,name,sha256:image.sha256})
  if(previous?.sha256!==image.sha256){
   run('INSERT INTO source_avatars(source_id,name,mime_type,data,sha256,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET name=excluded.name,mime_type=excluded.mime_type,data=excluded.data,sha256=excluded.sha256,updated_at=excluded.updated_at',args.sourceId,name,args.mimeType,Buffer.alloc(0),image.sha256,Date.now())
  }
 }else if(previous?.sha256!==image.sha256){
  run('INSERT INTO source_avatars(source_id,name,mime_type,data,sha256,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET name=excluded.name,mime_type=excluded.mime_type,data=excluded.data,sha256=excluded.sha256,updated_at=excluded.updated_at',args.sourceId,name,args.mimeType,image.data,image.sha256,Date.now())
  if(channelId){
   const rel=channelAvatarRelPath('source',args.sourceId,mimeExtension(args.mimeType))
   recordMigrationDelta(channelId,{kind:'source_avatar',assetId:args.sourceId,relPath:rel,data:image.data,mimeType:args.mimeType,name,sha256:image.sha256})
  }
 }
 archiveAvatars.set(args.sourceId,{sha256:image.sha256,name,mimeType:args.mimeType,bytes:image.data.length})
 return {sourceId:args.sourceId,sha256:image.sha256}
}
export async function putSourceAvatarAsync(args:ChannelSourceAvatarInput):Promise<{sourceId:string;sha256:string}>{
 const src=one('SELECT channel_id FROM sources WHERE id=?',args.sourceId)
 const channelId=src?String(src.channel_id):undefined
 const storage=channelId?getChannelStorage(channelId):undefined
 if(!storage||storage.kind==='local'||!channelId)return putSourceAvatar(args)
 return withChannelWriteGuard(channelId,async()=>{
  const image=validatedChannelImage(args),previous=one('SELECT sha256 FROM source_avatars WHERE source_id=?',args.sourceId)
  const name=args.name.trim()
  const rel=channelAvatarRelPath('source',args.sourceId,mimeExtension(args.mimeType))
  await putChannelAssetBytes(storage,rel,image.data,image.sha256)
  setAssetLocation({kind:'source_avatar',assetId:args.sourceId,channelId,storageRel:rel,sha256:image.sha256,bytes:image.data.length,mimeType:args.mimeType,name})
  recordMigrationDelta(channelId,{kind:'source_avatar',assetId:args.sourceId,relPath:rel,data:image.data,mimeType:args.mimeType,name,sha256:image.sha256})
  if(previous?.sha256!==image.sha256){
   run('INSERT INTO source_avatars(source_id,name,mime_type,data,sha256,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET name=excluded.name,mime_type=excluded.mime_type,data=excluded.data,sha256=excluded.sha256,updated_at=excluded.updated_at',args.sourceId,name,args.mimeType,Buffer.alloc(0),image.sha256,Date.now())
  }
  archiveAvatars.set(args.sourceId,{sha256:image.sha256,name,mimeType:args.mimeType,bytes:image.data.length})
  return {sourceId:args.sourceId,sha256:image.sha256}
 })
}
export function sourceAvatar(sourceId:string):{sha256:string;name:string;mimeType:string;bytes:number}|undefined{
 const row=one('SELECT sha256,name,mime_type,length(data) AS bytes FROM source_avatars WHERE source_id=?',sourceId)
 if(!row)return archiveAvatars.get(sourceId)
 const loc=Number(row.bytes)===0?getAssetLocation('source_avatar',sourceId):undefined
 return {sha256:row.sha256,name:row.name,mimeType:row.mime_type,bytes:loc?.bytes??Number(row.bytes)}
}
export function readSourceAvatar(sourceId:string):{data:string;mimeType:string;name:string}{
 const row=one('SELECT data,mime_type,name FROM source_avatars WHERE source_id=?',sourceId)
 if(!row)throw fail('Source avatar is unavailable','SOURCE_AVATAR_NOT_FOUND',404)
 const blob=row.data?Buffer.from(row.data):Buffer.alloc(0)
 if(blob.length>0)return {data:blob.toString('base64'),mimeType:row.mime_type,name:row.name}
 const loc=getAssetLocation('source_avatar',sourceId)
 const storage=loc?getChannelStorage(loc.channelId):undefined
 if(loc&&storage?.kind==='local'){
  const asset=readChannelAssetBytesLocalSync(storage,loc.storageRel,row.mime_type)
  return {data:asset.data.toString('base64'),mimeType:asset.mimeType,name:row.name}
 }
 throw fail('Source avatar is unavailable','SOURCE_AVATAR_NOT_FOUND',404)
}
export async function readSourceAvatarAsync(sourceId:string,maxEdge?:number):Promise<{data:string;mimeType:string;name:string}>{
 const row=one('SELECT data,mime_type,name,sha256 FROM source_avatars WHERE source_id=?',sourceId)
 if(!row)throw fail('Source avatar is unavailable','SOURCE_AVATAR_NOT_FOUND',404)
 const loc=getAssetLocation('source_avatar',sourceId)
 const storage=loc?getChannelStorage(loc.channelId):undefined
 if(loc&&storage){
  try{
   const asset=await readChannelAssetBytes(storage,loc.storageRel,{...(maxEdge?{maxEdge}:{}),mimeType:row.mime_type,sha256:row.sha256})
   return {data:asset.data.toString('base64'),mimeType:asset.mimeType,name:row.name}
  }catch{
   /* Fall back to SQLite BLOB if still present */
  }
 }
 const blob=row.data?Buffer.from(row.data):Buffer.alloc(0)
 if(blob.length>0)return {data:blob.toString('base64'),mimeType:row.mime_type,name:row.name}
 throw fail('Source avatar is unavailable','SOURCE_AVATAR_NOT_FOUND',404)
}
