import {SOURCE_VIEW_LABELS,type NativeInputContext as NativeInputContextData} from '../../../shared/message-source'
import {useMessageRowState} from '../chat/MessageViewport'
import {translate as uiText,useI18n} from '../i18n'
import '../styles/native-input-context.css'

function sourceLabel(origin:NativeInputContextData['origin']){
 const {kind,name}=origin
 if(kind==='group')return name||uiText('Group')
 if(kind==='direct')return name?`${uiText('Private')} · ${name}`:uiText('Private')
 if(kind==='channel')return name?`${uiText('Channel')} · ${name}`:uiText('Channel')
 if(kind==='company')return uiText(SOURCE_VIEW_LABELS.company)
 if(kind==='news')return uiText(SOURCE_VIEW_LABELS.news)
 return name?`${uiText('Unknown')} · ${name}`:uiText('Unknown')
}

/** Compact provenance for the exact native input shown only in the full Team conversation. */
export function NativeMessageContext({context}:{context:NativeInputContextData;text?:string}){
 useI18n()
 const [open,setOpen]=useMessageRowState('native-wrapper-prompt',false)
 const source=sourceLabel(context.origin)
 return <section className="native-input-context" data-origin-kind={context.origin.kind} data-phase={context.phase}>
  <div className="native-input-context-head">
   <span className="native-input-context-source" title={source}>{uiText('From {0}',[source])}</span>
   {context.phase==='read'&&<span className="native-input-context-read">{uiText('Read silently')}</span>}
  </div>
  <details className="native-input-context-prompt" open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
   <summary>{uiText('Message details')}</summary>
   {open&&<pre className="native-input-context-code">{context.prompt}</pre>}
   {open&&context.executionInstructions&&<>
    <span className="native-input-context-label">{uiText('Execution instructions')}</span>
    <pre className="native-input-context-code">{context.executionInstructions}</pre>
   </>}
  </details>
 </section>
}

export function NativeInputBody({text}:{text:string;context?:NativeInputContextData}){
 return <span data-quote-text>{text}</span>
}
