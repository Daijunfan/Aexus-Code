import type {StoredSession} from '../shared/types'
import {readStoreReadOnly} from './store'

let active:ReadonlySet<string>|undefined
let roster:StoredSession[]|undefined,cards:ReadonlyMap<string,StoredSession>|undefined
/** Derived identities only. Every use observes file replacement/in-place edits, not a cached grant. */
export function employeeIndex():ReadonlyMap<string,StoredSession>{
 const {sessions}=readStoreReadOnly()
 if(!cards||roster!==sessions){
  cards=new Map(sessions.map(card=>[card.id,card]))
  active=undefined
  roster=sessions
 }
 return cards
}

export function activeEmployeeIds():ReadonlySet<string>{
 const index=employeeIndex()
 return active??=new Set([...index.values()].filter(card=>!card.deleting).map(card=>card.id))
}
