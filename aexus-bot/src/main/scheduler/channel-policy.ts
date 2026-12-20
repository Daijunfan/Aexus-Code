import {canReadChannel,canDiscoverChannel,channelSourceLevel} from '../channel-access'
import {isAppAdministrator} from '../application-authority'
import {all,canonicalChannelId,one} from '../channel-store'
import {ruleReferencedChannelIds,ruleReferencedSourceIds} from '../../shared/news-events'
import type {Delegation,PrincipalRef} from '../../shared/management'

/** Channel participation is separate from management authority; both must remain valid. */
export function validateScheduleChannels(employeeId:string,scope:NonNullable<Delegation['schedule']>,principal:PrincipalRef){
 const target:PrincipalRef={kind:'agent',employeeId}
 const admins=(id:string)=>{
  const row=one('SELECT admin_ids FROM channels WHERE id=?',id)
  if(!row)throw Error('Scheduled channel is unavailable')
  const members=JSON.parse(row.admin_ids) as string[]
  if(!members.includes(employeeId))throw Error('Scheduled employee is no longer a channel member')
  return members
 }
 const destChannel=scope.channelId?canonicalChannelId(scope.channelId):undefined
 if(scope.channelId){
  admins(scope.channelId)
  const row=one('SELECT config FROM channel_engines WHERE channel_id=?',scope.channelId)
  if(!row||JSON.parse(row.config).kind!=='employees')throw Error('Publishing schedules require an employee channel')
 }
 if(scope.eventChannelId){
  const canonical=canonicalChannelId(scope.eventChannelId)
  if(!one('SELECT id FROM channels WHERE id=?',canonical))throw Error('Scheduled channel is unavailable')
  if(!canReadChannel(canonical,target)||!canReadChannel(canonical,principal))throw Error('Channel event source requires current reading access for planner and target')
  if(destChannel&&destChannel===canonical)throw Error('A publishing schedule cannot listen to its own destination channel')
 }
 const rule=scope.eventRule
 if(rule?.kind==='event'&&(rule.event==='news.arrived'||rule.event==='channel.posted')){
  const refChannels=ruleReferencedChannelIds(rule)
  for(const rawId of refChannels){
   const canonical=canonicalChannelId(rawId)
   if(!one('SELECT id FROM channels WHERE id=?',canonical))throw Error('Scheduled channel is unavailable: '+rawId)
   if(!canReadChannel(canonical,target)||!canReadChannel(canonical,principal))throw Error('Channel event source requires current reading access for planner and target')
   if(destChannel&&destChannel===canonical)throw Error('A publishing schedule cannot listen to its own destination channel')
  }
  const refSources=ruleReferencedSourceIds(rule)
  for(const sourceId of refSources){
   const src=one('SELECT id,channel_id FROM sources WHERE id=?',sourceId)
   if(!src)throw Error('Scheduled news source is unavailable: '+sourceId)
   const canonical=canonicalChannelId(String(src.channel_id))
   if(channelSourceLevel(canonical,sourceId,target)==='none'||channelSourceLevel(canonical,sourceId,principal)==='none')throw Error('News source event requires current reading access for planner and target')
   if(destChannel&&destChannel===canonical)throw Error('A publishing schedule cannot listen to its own destination channel')
  }
  // Global/broad news.arrived without explicit channelIds/sourceIds: non-admin actors must currently have read access to at least one channel.
  if(rule.event==='news.arrived'&&!refChannels.length&&!refSources.length){
   const channelIds=all('SELECT id FROM channels WHERE id NOT IN (SELECT alias FROM channel_aliases)').map(row=>String(row.id))
   if(!isAppAdministrator(target)&&!channelIds.some(id=>canDiscoverChannel(id,target))){
    throw Error('Channel event source requires current reading access for planner and target')
   }
   if(!isAppAdministrator(principal)&&!channelIds.some(id=>canDiscoverChannel(id,principal))){
    throw Error('Channel event source requires current reading access for planner and target')
   }
  }
 }
}
