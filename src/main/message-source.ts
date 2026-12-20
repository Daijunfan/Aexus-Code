import {SOURCE_VIEW_LABELS,type MessageSourceView} from '../shared/message-source'

/** Only this message's routing facts; stable rules are delivered by employee-context. */
export function messageSourcePrompt(sourceView:MessageSourceView|undefined,text:string){
 const direct=sourceView==='messages'
 return '[Aexus message source]\n'+JSON.stringify({view:SOURCE_VIEW_LABELS[sourceView??'company'],conversationType:direct?'private':'native',replyVia:direct?'direct.post':'native'})+'\n\n'+text
}
