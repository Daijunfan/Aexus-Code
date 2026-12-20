import {controlChanged} from './conversation-policy'
import {revokeEphemeralChannelAccess} from './channel-content-policy'
import {all,one,run,canonicalChannelId,changeChannelConfig} from './channel-store'
import {channelMemberIds} from './channel-members'
import {activeEmployeeIds,employeeIndex} from './employee-index'
import {isAppAdministrator,requireAppAdministrator} from './application-authority'
import {requestContext} from './request-context'
import type {ChannelAccess,ChannelAccessGrant,ChannelAccessLevel} from '../shared/channels'
import type {PrincipalRef} from '../shared/management'

export function channelReaderIds(id:string){
 id=canonicalChannelId(id)
 const row=one('SELECT employee_ids FROM channel_read_access WHERE channel_id=?',id)
 const existing=activeEmployeeIds()
 return (row?JSON.parse(row.employee_ids):channelMemberIds(id)).filter((employee:string)=>existing.has(employee)) as string[]
}

export function canReadChannel(id:string,principal:PrincipalRef=requestContext().principal){
 return isAppAdministrator(principal)||principal.kind==='agent'&&channelReaderIds(id).includes(principal.employeeId)
}

function accessError(){
 return Object.assign(Error('Channel access required: ask the user or Secretary to grant access to this channel or source'),{code:'CHANNEL_ACCESS_REQUIRED',status:403})
}

export function requireChannelReader(id:string){if(!canReadChannel(id))throw accessError()}

/** Resolve one employee's access for a channel and its subscriptions from current grants. */
function sourcePolicy(id:string,principal:PrincipalRef){
 if(isAppAdministrator(principal))return {root:'write' as const,overrides:new Map<string,ChannelAccessLevel>()}
 if(principal.kind!=='agent')return {root:'none' as const,overrides:new Map<string,ChannelAccessLevel>()}
 const rules=new Map<string,ChannelAccessLevel>(all('SELECT source_id,level FROM channel_access_rules WHERE channel_id=? AND employee_id=?',id,principal.employeeId).map(row=>[row.source_id,row.level]))
 const root=rules.get('')??(channelReaderIds(id).includes(principal.employeeId)?'read':'none')
 return {root,overrides:rules}
}

export function channelSourceLevel(id:string,sourceId:string,principal:PrincipalRef=requestContext().principal){
 const {root,overrides}=sourcePolicy(canonicalChannelId(id),principal)
 return overrides.get(sourceId)??root
}

export function requireChannelSourceReader(id:string,sourceId:string){
 if(channelSourceLevel(id,sourceId)==='none')throw accessError()
}

export function readableChannelSources(id:string,requested?:string[],principal:PrincipalRef=requestContext().principal){
 id=canonicalChannelId(id)
 const {root,overrides}=sourcePolicy(id,principal)
 const sources=all('SELECT id FROM sources WHERE channel_id=?',id).map(row=>String(row.id))
 const visible=(requested??sources).filter(source=>(overrides.get(source)??root)!=='none')
 if(!visible.length&&root==='none')throw accessError()
 if(requested){
  const members=new Set(sources)
  if(visible.length!==requested.length||requested.some(source=>!members.has(source)))throw accessError()
 }
 return visible
}

// Only zero, one or several candidates matter. Recheck the chosen source at publication.
export function writableSourceCandidates(id:string){
 id=canonicalChannelId(id)
 const {root,overrides}=sourcePolicy(id,requestContext().principal)
 const writable=root==='write'
 const exceptions=[...overrides].filter(([source,level])=>source&&((level==='write')!==writable)).map(([source])=>source)
 const ids=JSON.stringify(exceptions)
 if(writable)return all('SELECT id FROM sources WHERE channel_id=? AND enabled=1 AND id NOT IN (SELECT value FROM json_each(?)) LIMIT 2',id,ids)
 // Start with the explicit grants so SQLite can seek by source ID instead of scanning the channel.
 return all('SELECT s.id FROM json_each(?) g CROSS JOIN sources s ON s.id=g.value WHERE s.enabled=1 AND s.channel_id=? LIMIT 2',ids,id)
}

export function filterReadableNewsSources<T extends {channel_id:string;id:string}>(rows:T[],principal:PrincipalRef=requestContext().principal){
 if(isAppAdministrator(principal))return rows
 const byChannel=new Map<string,ReturnType<typeof sourcePolicy>>()
 return rows.filter(row=>{
  let policy=byChannel.get(row.channel_id)
  if(!policy){policy=sourcePolicy(row.channel_id,principal);byChannel.set(row.channel_id,policy)}
  return (policy.overrides.get(row.id)??policy.root)!=='none'
 })
}

export function canDiscoverChannel(id:string,principal:PrincipalRef=requestContext().principal){
 if(canReadChannel(id,principal))return true
 return principal.kind==='agent'&&Boolean(one("SELECT 1 FROM channel_access_rules a JOIN sources s ON s.id=a.source_id AND s.channel_id=a.channel_id WHERE a.channel_id=? AND a.employee_id=? AND a.level<>'none' LIMIT 1",canonicalChannelId(id),principal.employeeId))
}

export function requireDiscoverableChannel(id:string){if(!canDiscoverChannel(id))throw accessError()}

function explicitGrants(id:string){
 const root=channelReaderIds(id)
 const employees=employeeIndex()
 const eligible=(id:string)=>{const card=employees.get(id);return card&&!card.deleting&&card.managementRole!=='secretary'}
 const rows=all("SELECT a.* FROM channel_access_rules a LEFT JOIN sources s ON s.id=a.source_id AND s.channel_id=a.channel_id WHERE a.channel_id=? AND (a.source_id='' OR s.id IS NOT NULL) ORDER BY a.source_id,a.employee_id",id)
 const writers=new Set(rows.filter(row=>row.source_id===''&&row.level==='write').map(row=>row.employee_id))
 return [
  ...root.filter(eligible).map((employeeId):ChannelAccessGrant=>({employeeId,level:writers.has(employeeId)?'write':'read'})),
  ...rows.filter(row=>row.source_id&&eligible(row.employee_id)).map((row):ChannelAccessGrant=>({employeeId:row.employee_id,sourceId:row.source_id,level:row.level})),
 ]
}

export function channelAccess(args:{id:string;employeeIds?:string[];grants?:ChannelAccessGrant[];expectedRevision?:number}):ChannelAccess{
 requireAppAdministrator()
 const id=canonicalChannelId(args.id),current=one('SELECT revision FROM channels WHERE id=?',id)
 if(!current)throw Error('Unknown news channel')
 if(args.employeeIds!==undefined||args.grants!==undefined){
  if(args.employeeIds!==undefined&&args.grants!==undefined)throw Error('Choose employeeIds or grants')
  if(args.expectedRevision!==current.revision)throw Error('Channel changed; reload before saving')
  const previous=explicitGrants(id),cards=employeeIndex()
  const legacyLevels=new Map(previous.filter(grant=>!grant.sourceId).map(grant=>[grant.employeeId,grant.level]))
  const next=args.grants??[
   ...(args.employeeIds??[]).map((employeeId):ChannelAccessGrant=>({employeeId,level:legacyLevels.get(employeeId)??'read'})),
   ...previous.filter(grant=>grant.sourceId),
  ]
  const sources=new Set(all('SELECT id FROM sources WHERE channel_id=?',id).map(row=>row.id))
  const byScope=new Map<string,Set<string>>(),grants:ChannelAccessGrant[]=[]
  for(const grant of next){
   const card=cards.get(grant.employeeId),scope=grant.sourceId??''
   if(!card||card.deleting)throw Error('Unknown employee: '+grant.employeeId)
   if(scope&&!sources.has(scope))throw Error('Source does not belong to this channel')
   if(!['read','write',...(scope?['none']:[])].includes(grant.level))throw Error('Invalid channel access level')
   if(card.managementRole==='secretary')continue
   const seen=byScope.get(scope)??new Set<string>()
   if(seen.has(grant.employeeId)||seen.size>=200)throw Error('Choose up to 200 unique employees per scope')
   seen.add(grant.employeeId);byScope.set(scope,seen);grants.push(grant)
  }
  const readers=grants.filter(grant=>!grant.sourceId).map(grant=>grant.employeeId),now=Date.now()
  changeChannelConfig('channels',()=>{
   run('INSERT INTO channel_read_access VALUES(?,?) ON CONFLICT(channel_id) DO UPDATE SET employee_ids=excluded.employee_ids',id,JSON.stringify(readers))
   run('DELETE FROM channel_access_rules WHERE channel_id=?',id)
   for(const grant of grants)if(grant.sourceId||grant.level==='write')run('INSERT INTO channel_access_rules VALUES(?,?,?,?)',id,grant.sourceId??'',grant.employeeId,grant.level)
   run('UPDATE channels SET revision=revision+1,updated_at=? WHERE id=?',now,id)
   run('INSERT INTO conversation_audit(conversation,actor,action,details,created_at) VALUES(?,?,?,?,?)','channel:'+id,JSON.stringify(requestContext().principal),'access',JSON.stringify({grants}),now)
   return [id]
  })
  const adminIds=[...cards.values()].filter(card=>!card.deleting&&card.managementRole==='secretary').map(card=>card.id)
  revokeEphemeralChannelAccess(id,(employee,sourceId)=>adminIds.includes(employee)||(sourceId?channelSourceLevel(id,sourceId,{kind:'agent',employeeId:employee})!=='none':readers.includes(employee)))
  controlChanged('channel:'+id)
 }
 return {id,employeeIds:channelReaderIds(id),revision:Number(one('SELECT revision FROM channels WHERE id=?',id)!.revision),automaticRoles:['secretary'],grants:explicitGrants(id)}
}
