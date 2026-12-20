import path from 'node:path'
import {APP_HOME} from '../shared/protocol'
import {messageKey} from '../shared/messenger'
import type {ChannelPost} from '../shared/channels'
import type {PrincipalRef} from '../shared/management'
import {readJson} from './atomic-file'
import {canonicalChannelId,one} from './channel-store'
import {requestContext} from './request-context'

const EPHEMERAL_GRANT_MAX_ENTRIES=512
const EPHEMERAL_GRANT_DEFAULT_TTL_MS=24*60*60*1000

type EphemeralEntryGrant={
 channelId:string
 entryId:string
 expiresAt:number
 grantees:Set<string>
 snapshot?:ChannelPost
}

// RAM-only temporary read grants created automatically when the user or Secretary
// quotes or forwards a channel entry to specific employees/groups.
// Never persisted to channels.sqlite or messenger.json, never sets saved_at,
// and never grants blanket access to the rest of the channel.
const ephemeralGrants=new Map<string,EphemeralEntryGrant>()

const grantKey=(channelId:string,entryId:string)=>`${canonicalChannelId(channelId)}/${entryId}`

function pruneExpiredGrants(now=Date.now()){
 for(const [key,grant] of ephemeralGrants){
  if(grant.expiresAt<=now)ephemeralGrants.delete(key)
 }
}

/**
 * Grant scoped, RAM-only read access to one specific channel entry (and its
 * attachments/snapshot) for the explicitly targeted employee recipients.
 * Does NOT permanently bookmark or persist the channel post to disk.
 */
export function grantEphemeralChannelEntryAccess(options:{
 channelId:string
 entryId:string
 grantees:string[]
 snapshot?:ChannelPost
 ttlMs?:number
}){
 const employeeIds=options.grantees.filter((id):id is string=>typeof id==='string'&&id.length>0)
 if(!employeeIds.length)return
 const now=Date.now()
 pruneExpiredGrants(now)
 const channelId=canonicalChannelId(options.channelId)
 const key=grantKey(channelId,options.entryId)
 const expiresAt=now+Math.max(1000,options.ttlMs??EPHEMERAL_GRANT_DEFAULT_TTL_MS)
 const existing=ephemeralGrants.get(key)
 if(existing){
  ephemeralGrants.delete(key)
  for(const id of employeeIds)existing.grantees.add(id)
  existing.expiresAt=Math.max(existing.expiresAt,expiresAt)
  if(options.snapshot)existing.snapshot=structuredClone(options.snapshot)
  ephemeralGrants.set(key,existing)
 }else{
  while(ephemeralGrants.size>=EPHEMERAL_GRANT_MAX_ENTRIES){
   const oldest=ephemeralGrants.keys().next().value
   if(oldest===undefined)break
   ephemeralGrants.delete(oldest)
  }
  ephemeralGrants.set(key,{
   channelId,
   entryId:options.entryId,
   expiresAt,
   grantees:new Set(employeeIds),
   ...(options.snapshot?{snapshot:structuredClone(options.snapshot)}:{}),
  })
 }
}

export function hasEphemeralChannelEntryAccess(
 channelId:string,
 entryId:string,
 principal:PrincipalRef=requestContext().principal,
):boolean{
 if(principal.kind!=='agent')return false
 const now=Date.now()
 const key=grantKey(channelId,entryId)
 const grant=ephemeralGrants.get(key)
 if(!grant)return false
 if(grant.expiresAt<=now){
  ephemeralGrants.delete(key)
  return false
 }
 return grant.grantees.has(principal.employeeId)
}

export function ephemeralChannelPostSnapshot(entryId:string):ChannelPost|undefined{
 const now=Date.now()
 for(const [key,grant] of ephemeralGrants){
  if(grant.expiresAt<=now){ephemeralGrants.delete(key);continue}
  if(grant.entryId===entryId&&grant.snapshot)return structuredClone(grant.snapshot)
 }
 return undefined
}

export function ephemeralProtectedPostIds():Set<string>{
 const now=Date.now()
 const ids=new Set<string>()
 for(const [key,grant] of ephemeralGrants){
  if(grant.expiresAt<=now){ephemeralGrants.delete(key);continue}
  if(grant.entryId.startsWith('np_'))ids.add(grant.entryId)
 }
 return ids
}

export function clearEphemeralChannelEntryAccess(){
 ephemeralGrants.clear()
}

/** Immediately prune RAM-only ephemeral grants for employees removed from a channel's read access. */
export function revokeEphemeralChannelAccess(channelId:string,retained:(employeeId:string,sourceId?:string)=>boolean){
 const canonical=canonicalChannelId(channelId)
 for(const [key,grant] of ephemeralGrants){
  if(grant.channelId!==canonical)continue
  const sourceId=grant.snapshot?.sourceId??one('SELECT source_id FROM posts WHERE id=?',grant.entryId)?.source_id
  for(const empId of [...grant.grantees]){
   if(!retained(empId,sourceId))grant.grantees.delete(empId)
  }
  if(!grant.grantees.size)ephemeralGrants.delete(key)
 }
}

export function channelEntrySaved(channelId:string,id:string){
 if(id.startsWith('np_'))return one('SELECT saved_at FROM posts WHERE id=?',id)?.saved_at!=null
 return savedChannelMessages().ids.has(messageKey('channel:'+channelId,id))
}

export function savedChannelMessages(){
 const state=readJson<any>(path.join(APP_HOME,'messenger.json'),()=>({messages:{}}))
 return {
  version:String(state.revision??0),
  ids:new Set(Object.entries(state.messages??{}).filter(([key,value])=>key.startsWith('channel:')&&(value as any)?.saved===true).map(([key])=>key)),
 }
}

export function channelEntryReadable(channelId:string,id:string,principal:PrincipalRef=requestContext().principal){
 return channelEntrySaved(channelId,id)||hasEphemeralChannelEntryAccess(channelId,id,principal)
}

export function requireSavedChannelEntry(channelId:string,id:string){
 if(!channelEntryReadable(channelId,id))throw Error('这条频道内容未获得读取授权。请先引用、转发给该员工或授予频道读取权限。')
}
