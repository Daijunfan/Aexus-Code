import {canSchedule,isAppAdministrator,requestContext} from '../authorization'
import {readStoreReadOnly} from '../store'
import type {ScheduledJob,ScheduleRun} from '../../shared/scheduler'

/** Managing an orphaned record must not grant authority to run a missing employee. */
export function scheduleAccess(item:ScheduledJob|ScheduleRun){
 const principal=requestContext().principal,administrator=isAppAdministrator(principal)
 const exists=readStoreReadOnly().sessions.some(card=>card.id===item.action.employeeId&&!card.deleting)
 const execute=exists&&canSchedule(principal,item.action.employeeId)
 return {read:administrator||execute,maintain:execute||administrator&&!exists,execute,exists}
}
