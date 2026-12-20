import {one,run,canonicalChannelId} from './channel-store'
import {activeEmployeeIds} from './employee-index'

/** A missing membership row is a legacy channel: its existing publishers remain Admins. */
export function channelOffices(id:string){
 id=canonicalChannelId(id)
 const channel=one('SELECT admin_ids FROM channels WHERE id=?',id)
 if(!channel)throw Error('Unknown news channel')
 const saved=one('SELECT owner_id,member_ids FROM channel_membership WHERE channel_id=?',id)
 const existing=activeEmployeeIds()
 const adminIds=(JSON.parse(channel.admin_ids) as string[]).filter(id=>existing.has(id))
 const memberIds=[...new Set<string>([...(saved?JSON.parse(saved.member_ids):[]),...adminIds])].filter(id=>existing.has(id))
 const ownerId=saved?.owner_id&&memberIds.includes(saved.owner_id)?String(saved.owner_id):null
 return {memberIds,adminIds:[...new Set([...adminIds,...(ownerId?[ownerId]:[])])],ownerId}
}
export const channelMemberIds=(id:string)=>channelOffices(id).memberIds
export function saveChannelOffices(id:string,value:{memberIds:string[];adminIds:string[];ownerId:string|null}){
 id=canonicalChannelId(id)
 run('INSERT INTO channel_membership VALUES(?,?,?) ON CONFLICT(channel_id) DO UPDATE SET owner_id=excluded.owner_id,member_ids=excluded.member_ids',id,value.ownerId,JSON.stringify(value.memberIds))
 run('UPDATE channels SET admin_ids=? WHERE id=?',JSON.stringify(value.adminIds.filter(id=>value.memberIds.includes(id))),id)
}
