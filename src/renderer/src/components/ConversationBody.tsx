import {lazy,Suspense} from 'react'
import type {EmployeeWorkbenchProps} from './EmployeeWorkbench'

const LazyEmployeeWorkbench=lazy(()=>import('./EmployeeWorkbench'))

/** Messages never opens a terminal or polls a file tree. The workbench remains explicit. */
export function ConversationBody({messages,...props}:{messages:boolean}&EmployeeWorkbenchProps){
 if(messages)return <div className="message-chat-body">{props.children}</div>
 return <Suspense fallback={<div className="employee-workbench"><div className="message-chat-body">{props.children}</div></div>}><LazyEmployeeWorkbench {...props}/></Suspense>
}
