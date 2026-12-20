import {authorize} from './authorization'
import {getChannelMessage} from './channel-discussion'
import {canReadChannel,readableChannelSources,requireChannelReader} from './channel-access'
import {all,one,canonicalChannelId,postSelect,projectChannelPosts,type Row} from './channel-store'
import {
 type ChannelPost,
 type ChannelTimeline,
 type ChannelTimelineEntry,
} from '../shared/channels'

const news="SELECT p.id,p.published_at AS time,'news' AS kind FROM posts p JOIN sources s ON s.id=p.source_id WHERE s.channel_id=? AND p.state='active' AND (p.saved_at IS NOT NULL OR p.expires_at>?) AND p.source_id IN (SELECT value FROM json_each(?))"
const messages="SELECT id,created_at AS time,'message' AS kind FROM channel_messages WHERE channel_id=?"
const key=(value:unknown,label:string)=>{if(typeof value!=='string'||!value||value!==value.trim())throw Error('Provide a valid '+label);return value}

export function channelTimelineScope(args:Record<string,any>){
 const id=canonicalChannelId(key(args.id,'channel ID'))
 if(!one('SELECT 1 FROM channels WHERE id=?',id))throw Error('Unknown news channel')
 const kind=args.kind??(canReadChannel(id)?'all':'news')
 if(!['all','news','message'].includes(kind))throw Error('Timeline kind must be all, news or message')
 if(kind!=='news')requireChannelReader(id)
 return {id,kind,sourceIds:readableChannelSources(id)}
}

/** Current shared content only: reading never acknowledges, replays or copies news. */
export function channelTimeline(args:Record<string,any>):ChannelTimeline{
 authorize('channel.timeline')
 for(const name of Object.keys(args))if(args[name]!==undefined&&!['id','limit','cursor','beforeEntry','kind'].includes(name))throw Error('Unknown channel timeline field: '+name)
 const {id,kind,sourceIds}=channelTimelineScope(args),limit=args.limit===undefined?20:args.limit,now=Date.now()
 if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('Timeline limit must be 1–100')
 const beforeEntry=args.beforeEntry===undefined?null:key(args.beforeEntry,'timeline entry ID')
 const where:string[]=[],newsValues=[id,now,JSON.stringify(sourceIds)],values:Array<string|number>=kind==='news'?[...newsValues]:kind==='message'?[id]:[...newsValues,id]
 const selection=kind==='news'?news:kind==='message'?messages:news+' UNION ALL '+messages
 const earlier=(time:number,entryId:string)=>{where.push('(time<? OR (time=? AND id COLLATE BINARY<?))');values.push(time,time,entryId)}
 if(beforeEntry!==null){
  const anchor=one('SELECT id,time FROM ('+selection+') WHERE id=?',...values,beforeEntry)
  if(!anchor)throw Error('Timeline entry is unavailable in this channel')
  earlier(anchor.time,anchor.id)
 }
 if(args.cursor!==undefined){
  let cursor:any
  try{if(typeof args.cursor!=='string'||!args.cursor||!/^[A-Za-z0-9_-]+$/.test(args.cursor))throw Error();cursor=JSON.parse(Buffer.from(args.cursor,'base64url').toString())}catch{throw Error('Invalid channel timeline cursor')}
  if(!Array.isArray(cursor)||cursor.length!==6||cursor[0]!==1||cursor[1]!==id||cursor[2]!==kind||cursor[3]!==beforeEntry||!Number.isSafeInteger(cursor[4])||cursor[4]<0||typeof cursor[5]!=='string'||!cursor[5]||cursor[5]!==cursor[5].trim())throw Error('Channel timeline cursor does not match this request')
  earlier(cursor[4],cursor[5])
 }
 const rows=all('SELECT id,time,kind FROM ('+selection+')'+(where.length?' WHERE '+where.join(' AND '):'')+' ORDER BY time DESC,id COLLATE BINARY DESC LIMIT ?',...values,limit+1),page=rows.slice(0,limit),last=page.at(-1)
 const ordered=page.reverse()
 const newsIds=ordered.filter(row=>row.kind!=='message').map(row=>String(row.id))
 const postsById=new Map<string,ChannelPost>()
 if(newsIds.length){
  const rawRows=all(postSelect+' WHERE p.id IN (SELECT value FROM json_each(?))',JSON.stringify(newsIds))
  const rawById=new Map<string,Row>(rawRows.map(row=>[String(row.id),row]))
  const orderedRaw=newsIds.map(id=>rawById.get(id)).filter((row):row is Row=>!!row)
  for(const post of projectChannelPosts(orderedRaw))postsById.set(post.id,post)
 }
 const entries:ChannelTimelineEntry[]=ordered.flatMap((row):ChannelTimelineEntry[]=>{
  if(row.kind==='message')return [{kind:'message',id:row.id,time:row.time,message:getChannelMessage(id,row.id)}]
  const found=postsById.get(String(row.id))
  if(!found)return []
  const {saved:_saved,savedAt:_savedAt,...post}=found
  return [{kind:'news',id:row.id,time:row.time,post}]
 })
 return {entries,nextCursor:rows.length>limit&&last?Buffer.from(JSON.stringify([1,id,kind,beforeEntry,last.time,last.id])).toString('base64url'):null,order:'chronological'}
}
