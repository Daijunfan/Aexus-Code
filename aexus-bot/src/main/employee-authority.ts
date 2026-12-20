import {rolePolicy} from '../shared/roles'
import type {PrincipalRef} from '../shared/management'
import type {StoredSession} from '../shared/types'
import {readStoreReadOnly} from './store'
import {requestContext} from './request-context'
import {employeeIndex} from './employee-index'
import {isAppAdministrator} from './application-authority'

/** Read-only employee scope policy; independent of execution and event dispatch. */
function controls(caller?:StoredSession,target?:StoredSession){
  if(!caller||caller.deleting||!target||target.deleting)return false
  const policy=rolePolicy(caller.managementRole)
  return policy.controls.includes(target.managementRole??'employee')&&(policy.scope==='global'||policy.scope==='role')
}

export function canControl(principal:PrincipalRef,targetId:string){
  if(principal.kind==='operator')return true
  const index=employeeIndex()
  return controls(index.get(principal.employeeId),index.get(targetId))
}

/** Evaluate the whole list against one current, immutable roster. */
export function visibleEmployees(principal=requestContext().principal){
  const {sessions}=readStoreReadOnly()
  if(principal.kind==='operator')return sessions.filter(card=>!card.deleting)
  const caller=sessions.find(card=>card.id===principal.employeeId)
  return sessions.filter(card=>!card.deleting&&(card.id===principal.employeeId||controls(caller,card)))
}

/** Secretary administers the user's plans; other employees schedule self or subordinates. */
export function canSchedule(principal:PrincipalRef,targetId:string){
  if(principal.kind==='operator'||isAppAdministrator(principal))return true
  const index=employeeIndex(),caller=index.get(principal.employeeId),target=index.get(targetId)
  return !!caller&&!caller.deleting&&!!target&&!target.deleting&&(caller.id===target.id||rolePolicy(caller.managementRole).schedules.includes(target.managementRole??'employee')&&controls(caller,target))
}

export function canReadEmployee(principal:PrincipalRef,id:string){return principal.kind==='operator'||principal.employeeId===id||canControl(principal,id)}
export function canDeleteEmployee(principal:PrincipalRef,id:string){
  if(principal.kind==='operator')return true
  const index=employeeIndex(),caller=index.get(principal.employeeId),target=index.get(id)
  return !!caller&&!!target&&!rolePolicy(target.managementRole).userManaged&&rolePolicy(caller.managementRole).removes.includes(target.managementRole??'employee')&&controls(caller,target)
}

