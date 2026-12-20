import {all,one,run,changed,transaction,canonicalChannelId} from './channel-store'
import {readableChannelSources} from './channel-access'
import {requireAppAdministrator} from './application-authority'
import type {ChannelSourceOrder} from '../shared/channels'
import {orderedKeys} from '../shared/messenger-order'

export function orderedChannelSources(id:string,existing:string[]):ChannelSourceOrder{
 const saved=one('SELECT value FROM metadata WHERE key=?','source_order:'+id)
 if(!saved)return {id,revision:0,sourceIds:existing}
 const order:ChannelSourceOrder=JSON.parse(saved.value)
 return {id,revision:order.revision,sourceIds:orderedKeys(existing,order.sourceIds)}
}
export function channelSourceOrder(args:{id:string;sourceIds?:string[];expectedRevision?:number}){
 const id=canonicalChannelId(args.id);if(!one('SELECT 1 FROM channels WHERE id=?',id))throw Error('Unknown news channel')
 const current=orderedChannelSources(id,all('SELECT id FROM sources WHERE channel_id=? ORDER BY created_at,id',id).map(row=>String(row.id)))
 if(args.sourceIds===undefined){
  const allowed=new Set(readableChannelSources(id))
  return {...current,sourceIds:current.sourceIds.filter(source=>allowed.has(source))}
 }
 requireAppAdministrator()
 if(args.expectedRevision!==current.revision)throw Error('Source order changed; reload before saving')
 const members=new Set(current.sourceIds)
 if(!Array.isArray(args.sourceIds)||args.sourceIds.some(id=>!members.delete(id)))throw Error('Choose unique sources belonging to this channel')
 const next={id,revision:current.revision+1,sourceIds:[...args.sourceIds,...members]}
 transaction(()=>run('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value','source_order:'+id,JSON.stringify(next)))
 changed('source-order',{channelIds:[id]});return next
}
