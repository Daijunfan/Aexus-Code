import {canDiscoverChannel} from './channel-access'
import {groupRole} from '../shared/conversation-controls'
import {conversationMuted} from './conversation-policy'
import {authorize,requestContext,isAppAdministrator} from './authorization'
import {readStoreReadOnly} from './store'
import {employeeIndex} from './employee-index'
import {catalog} from './chat-group-store'
import {all} from './channel-store'
import {effectiveChatMute} from '../shared/chat-groups'
import {employeeSettings} from '../shared/types'
import {resolveEmployeeHost} from '../shared/employee-host'
import {findCloudHost} from './cloud-hosts'
import {centralizedWorkspacesRoot} from './workspaces'
import type {EmployeeProfileData,ProfileMembership} from '../shared/employee-profile'

/** Compose current identities, never a second membership or workspace registry. */
export async function employeeProfile(args:Record<string,unknown>):Promise<EmployeeProfileData>{
 for(const key of Object.keys(args))if(!['id','offset','limit'].includes(key))throw Error('Unknown profile field: '+key)
 const {id,offset=0,limit=12}=args
 if(typeof id!=='string'||!id||!Number.isSafeInteger(offset)||Number(offset)<0||!Number.isSafeInteger(limit)||Number(limit)<1||Number(limit)>100)throw Error('Choose an employee ID, nonnegative offset and limit 1–100')
 authorize('card.profile',args,id)
 const store=readStoreReadOnly(),found=employeeIndex().get(id),card=found&&!found.deleting?found:undefined
 if(!card)throw Error('Employee no longer exists')
 const principal=requestContext().principal,admin=isAppAdministrator(),settings=employeeSettings(store,card)
 const registeredHost=findCloudHost(card.hostId)
 const hostInfo=resolveEmployeeHost(card,registeredHost?[registeredHost]:undefined,settings.remote?.host)
 const groups=catalog().groups.filter(g=>g.memberIds.includes(id)&&(isAppAdministrator(principal)||principal.kind==='agent'&&g.memberIds.includes(principal.employeeId))).map(g=>({id:g.id,name:g.name,kind:'group' as const,role:groupRole(g,id)!,muted:effectiveChatMute(g,id)!==undefined,canOpenWorkspace:false}))
 const channels=all('SELECT id,name FROM channels').filter(c=>canDiscoverChannel(c.id,{kind:'agent',employeeId:id})&&canDiscoverChannel(c.id,principal)).map(c=>({id:c.id as string,name:c.name as string,kind:'channel' as const,role:'reader' as const,muted:conversationMuted('channel:'+c.id,id)!==undefined,canOpenWorkspace:false}))
 const memberships:ProfileMembership[]=[...groups,...channels].map(item=>({...item,conversation:item.kind+':'+item.id,workspace:null}))
 return {employee:{id:card.id,title:card.title,avatar:card.avatar,color:card.color,accessory:card.accessory,role:card.role,engine:card.engine,model:card.model,managementRole:card.managementRole??'employee',kind:card.kind??'worker',createdAt:card.createdAt,...(card.clonedFrom?{clonedFrom:card.clonedFrom}:{}),...(card.clonedContext?{clonedContext:card.clonedContext}:{})},workspace:{mode:hostInfo.isCloud?'cloud':settings.mode,workspacesRoot:centralizedWorkspacesRoot(store),cwd:card.cwd,location:hostInfo.isCloud?'remote':'core',host:hostInfo.isCloud?hostInfo.hostName??hostInfo.hostAddress??null:null},memberships,canEditProfile:admin}
}
