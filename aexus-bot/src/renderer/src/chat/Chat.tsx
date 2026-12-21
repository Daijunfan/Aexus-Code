import {ChatQuestionCard} from '../components/ChatQuestions'
import {formatMessageClock,formatMessageDateTime} from '../message-time'
import {NativeMessageContext,NativeInputBody} from '../components/NativeInputContext'
import {MessageFile} from './MessageAttachments'
import {SOURCE_VIEW_LABELS} from '../../../shared/message-source'
import {ReplyPreview} from './ReplyPreview'
import {translate as uiText,useI18n} from '../i18n'
// Rendering one conversation: turns, and the blocks inside them.

import {emojiCount,messageLayout,type BubbleGroup} from './messagePresentation'
import {MessageBubbleTail} from './MessageBubbleTail'
import {MessageImages} from './MessageImage'
import {MessageRichBody} from './MessageRichBody'
import {MessageVisualCards} from './MessageVisualCard'
import {MessageCheckbox} from '../components/MessageSelectionBar'
import {useIsMessageHidden,useMessengerActions,useMessengerSelection} from '../components/useMessenger'
import {conversationKey} from '../../../shared/messenger'
import {MessageActions} from './MessageActions'
import {MessageReceipt} from './MessageReceipt'
import {memo,useCallback,useMemo,useRef,type RefObject} from 'react'
import {RichMessageText} from './RichMessageText'
import {useMessageRowState} from './MessageViewport'
import {Icon} from '../components/Icon'
import {EngineData,RawData} from '../components/EngineData'
import type { Block, Item } from '../../../shared/types'
import { format, summarize, truncate } from '../../../shared/transcript'
import {
  computeMessageSurfaceVisible,
  useIsMessageSurfaceVisible,
  useMessageSurfaceState,
} from './useMessageSurfaceVisible'

export const CHAT_TARGET_JUMP_EVENT = 'aexus:jump-chat-message'
export const CHAT_TARGET_JUMP_KEY = 'aexus.chatTargetJump'

export { CHAT_TARGET_JUMP_EVENT as _CHAT_JUMP_EV, computeMessageSurfaceVisible, useIsMessageSurfaceVisible, useMessageSurfaceState }

const EMPTY_IMAGE_PATHS:string[]=[]

export type UseChatTargetJumpOptions = {
  currentConversation?: string
  active?: boolean
}

export function useChatTargetJump(
  _conversation?: string,
  _containerRef?: RefObject<HTMLElement | null>,
  _options?: UseChatTargetJumpOptions,
): void {
  // Handled directly by MessengerActions & HubNavigationStore.
}

export const Turn=memo(function Turn({ item,queuePosition,worker,replyId,messageEmployee,messageAuthor,timestamp,onReply,onRetry,bubbleGroup,conversationEmployee,replyAuthor,requestAuthor,streaming }: { item: Item;queuePosition?:number;worker?:string;conversationEmployee?:string;replyAuthor?:string;requestAuthor?:string;bubbleGroup?:BubbleGroup;replyId?:string;messageEmployee?:string;messageAuthor?:string;timestamp?:number|null;onReply?:(item:Item)=>void;onRetry?:(item:Extract<Item,{role:'user'}>)=>Promise<void>;streaming?:boolean }) {
  useI18n()

  const actions=useMessengerActions(),selectionSlice=useMessengerSelection()
  const conversation=messageEmployee?conversationKey('employee',messageEmployee):undefined
  const hiddenForUser=useIsMessageHidden(conversation,item.id)
  const selecting=!!conversation&&selectionSlice?.selection?.conversation===conversation,selected=selecting&&!!selectionSlice?.selection?.ids.includes(item.id)
  const onReplyRef=useRef(onReply);onReplyRef.current=onReply
  const handleReply=useCallback(()=>{onReplyRef.current?.(item)},[item])
  const looseImages=useMemo(()=>{
    if(item.role!=='user'&&item.role!=='assistant')return EMPTY_IMAGE_PATHS
    if(!item.images?.length)return EMPTY_IMAGE_PATHS
    const cardImagePaths=new Set((item.visualCards??[]).flatMap(c=>(c.images??[]).map(img=>img.path).filter(Boolean)))
    return cardImagePaths.size?item.images.filter(p=>!cardImagePaths.has(p)):item.images
  },[item])
  const select=(event:React.MouseEvent)=>{if(selecting&&event.currentTarget.contains(event.target as Node)&&!(event.target as Element).closest('.message-select-toggle')){event.preventDefault();event.stopPropagation();actions?.toggleSelection?.(conversation!,item.id)}}
  if(conversation&&hiddenForUser)return <div className="message-hidden" data-chat-item={item.id}><Icon name="eye-closed"/>{uiText("Message hidden for you")}<button onClick={()=>void actions?.message(conversation,item.id,{hidden:false})}>{uiText("Show message")}</button></div>
  const clock=timestamp?{dateTime:new Date(timestamp).toISOString(),title:formatMessageDateTime(timestamp,true),label:formatMessageClock(timestamp)}:null
  const time=clock?<time className="message-time" dateTime={clock.dateTime} title={clock.title}>{clock.label}</time>:null
  if (item.role === 'user') {
    return (
      <div className="turn user" data-message-layout={messageEmployee?messageLayout(item.text):undefined} data-source-view={item.sourceView} title={item.sourceView?uiText('Sent from {0} view',[uiText(SOURCE_VIEW_LABELS[item.sourceView])]):undefined} data-emoji-count={messageEmployee&&!item.reply&&!item.images?.length&&!item.files?.length&&!item.visualCards?.length?emojiCount(item.text):undefined} data-bubble-group={bubbleGroup} data-selecting={selecting||undefined} data-selected={selected||undefined} onClickCapture={select} data-chat-item={item.id}>
        <div className="bubble">
          {messageEmployee&&<MessageBubbleTail/>}
          {messageEmployee&&!requestAuthor&&<div className="message-row-heading">{uiText('You')}</div>}{!messageEmployee&&item.context&&<NativeMessageContext context={item.context} text={item.text}/>}<MessageCheckbox conversation={conversation} id={item.id}/>{requestAuthor&&<span className="message-request-author">{uiText('From {0}',[requestAuthor])}</span>}{item.reply&&<ReplyPreview reply={item.reply} author={replyAuthor??uiText('Original message')} onNavigate={()=>conversationEmployee&&actions?.navigate?.({conversation:item.reply!.conversation??conversationKey('employee',conversationEmployee),id:item.reply!.id,quote:item.reply!.quote},{conversation:conversationKey('employee',conversationEmployee),id:item.id})}/>}{messageEmployee?<MessageRichBody employee={messageEmployee} text={item.text} buildApiMentions paths={looseImages} files={item.files} layout={item.layout} dimensions={item.imageDimensions} messageId={item.id}/>:<NativeInputBody text={item.text} context={item.context}/>}{messageEmployee&&item.visualCards?.length?<MessageVisualCards cards={item.visualCards} employee={messageEmployee} messageId={item.id}/>:null}{worker?<MessageImages worker={worker} paths={item.images??[]} messageId={item.id} caption={item.text}/>:messageEmployee?null:item.images?.map(path=><div className="message-image-label" key={path}>🖼 {path}</div>)}{worker&&item.files?.map(file=><MessageFile key={file.path} conversation={'worker:'+worker} messageId={item.id} file={file}/>)}{!messageEmployee&&conversationEmployee&&item.files?.map(file=><MessageFile messageId={item.id} key={file.path} conversation={conversationKey('employee',conversationEmployee)} file={file}/>)}{messageEmployee?<span className="message-time message-time-with-receipt">
          {clock&&<time dateTime={clock.dateTime} title={clock.title}>{clock.label}</time>}
          <MessageReceipt queuePosition={queuePosition} sentAt={item.createdAt??timestamp??undefined} delivery={item.delivery} outbound={item.outbound}
            onRetry={onRetry && item.author?.kind !== 'agent' ? () => onRetry(item) : undefined}/>
        </span>:time}{messageEmployee&&<MessageActions conversation={conversation} id={item.id} images={(item.images?.length??0)+(item.files?.length??0)} text={item.text} onReply={onReply?handleReply:undefined}/>}</div>
      </div>
    )
  }
  if (item.role === 'notice') {
    return <div className={`turn notice ${item.tone}`}>{item.text}</div>
  }
  const blocks=messageEmployee?item.blocks.filter(block=>block.kind==='text'&&block.text.trim()):item.blocks
  if(messageEmployee&&!blocks.length&&!item.images?.length&&!item.files?.length&&!item.visualCards?.length)return null
  const lastBlock=blocks.at(-1)
  const streamingText=!!streaming&&lastBlock?.kind==='text'
  const assistantText=item.blocks.filter(block=>block.kind==='text').map(block=>block.text).join('\n\n')
  const assistantAuthorLabel=messageAuthor??uiText('Teammate')
  return (
    <div className="turn assistant" data-streaming={streamingText?'true':undefined} data-message-layout={messageEmployee?messageLayout(blocks.filter(block=>block.kind==='text').map(block=>block.text).join('\n\n')):undefined} data-emoji-count={messageEmployee&&!item.images?.length&&!item.files?.length&&!item.visualCards?.length&&item.blocks.length===1&&item.blocks[0].kind==='text'?emojiCount(item.blocks[0].text):undefined} data-bubble-group={bubbleGroup} data-selecting={selecting||undefined} data-selected={selected||undefined} onClickCapture={select} data-chat-item={item.id}>
      {messageEmployee&&<MessageBubbleTail/>}
      <MessageCheckbox conversation={conversation} id={item.id}/>{messageEmployee&&<div className="message-row-heading">{assistantAuthorLabel}</div>}
      {messageEmployee&&item.questionId?<ChatQuestionCard id={item.questionId} fallback={blocks.filter(block=>block.kind==='text').map(block=>block.text).join('\n')}/>:messageEmployee?<MessageRichBody employee={messageEmployee} text={blocks.filter(block=>block.kind==='text').map(block=>block.text).join('\n\n')} paths={looseImages} files={item.files} layout={item.layout} dimensions={item.imageDimensions} messageId={item.id}/>:blocks.map((b, i) => (
        <BlockView key={i} block={b} english={!!messageEmployee} plainText={!!messageEmployee} stateKey={b.id??String(i)} streaming={streamingText&&i===blocks.length-1}/>
      ))}
      {messageEmployee&&item.visualCards?.length?<MessageVisualCards cards={item.visualCards} employee={messageEmployee} messageId={item.id}/>:null}
      {messageEmployee&&item.questionId&&<MessageImages employee={messageEmployee} paths={item.images??[]} messageId={item.id} caption={item.blocks.filter(b=>b.kind==='text').map(b=>b.text).join('\n')}/>}
      {messageEmployee&&item.questionId&&item.files?.map(file=><MessageFile key={file.path} messageId={item.id} conversation={conversationKey('employee',messageEmployee)} file={file}/>)}
      {replyId&&<span className="reply-seen-marker" data-reply-id={replyId} aria-hidden="true"/>}{time}
      {messageEmployee&&<MessageActions conversation={conversation} id={item.id} images={(item.images?.length??0)+(item.files?.length??0)} text={assistantText} onReply={onReply&&(item.blocks.some(block=>block.kind==='text'&&block.text.trim())||!!item.images?.length||!!item.files?.length)?handleReply:undefined}/>}
    </div>
  )
})

export const BlockView=memo(function BlockView({ block,english=false,plainText=false,stateKey='body',streaming=false }: { block: Block;english?:boolean;plainText?:boolean;stateKey?:string;streaming?:boolean }) {
  useI18n()

  if (block.kind === 'text') {
    // JSON replies remain intact in the CLI transcript; the UI adds a readable view.
    let data:unknown
    try { if(!plainText&&block.text.trim().startsWith('{'))data=JSON.parse(block.text) } catch {}
    if(data&&typeof data==='object')return <details className="command-data" open><summary>{english?uiText("Result"):uiText("Result")}</summary><EngineData data={data}/><RawData data={data}/></details>
    return <RichMessageText className={streaming?'text is-streaming':'text'} text={block.text} quoteText stateKey={stateKey} streaming={streaming}/>
  }
  if (block.kind === 'thinking') return <Thinking text={block.text} done={block.done} stateKey={stateKey}/>
  return <ToolCall block={block} />
})

export function Thinking({ text, done,stateKey='thinking' }: { text: string; done: boolean;stateKey?:string }) {
  useI18n()

  const [open, setOpen] = useMessageRowState('thinking:'+stateKey,false)
  const streaming = !done
  const expanded = open || streaming
  return (
    <div className={`thinking ${streaming ? 'streaming' : ''}`} data-open={expanded ? 'true' : 'false'}>
      <button className="thinking-head" aria-expanded={expanded} onClick={() => setOpen((v) => !v)}>
        <span className="chev" aria-hidden="true">▸</span>
        <span className="thinking-label">
          {streaming ? uiText("Thinking…") : uiText("Thought")}
          {streaming && <span className="ellipsis" />}
        </span>
      </button>
      {expanded && <div className="thinking-body">{text}</div>}
    </div>
  )
}

export function ToolCall({ block }: { block: Block }) {
  useI18n()

  if (block.kind !== 'tool') return null
  const [open, setOpen] = useMessageRowState('tool:'+block.id,false)
  const detail = summarize(block.input)
  return (
    <div className={`tool ${block.running ? 'running' : ''} ${block.isError ? 'errored' : ''}`} data-open={open ? 'true' : 'false'}>
      <button className="tool-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className={`status ${block.running ? 'spin' : block.isError ? 'bad' : 'good'}`}>
          {block.running ? '◐' : block.isError ? '✕' : '✓'}
        </span>
        <span className="tool-name">{block.name}</span>
        <span className="tool-arg">{detail}</span>
        {block.running && block.elapsed !== undefined && (
          <span className="tool-elapsed">{block.elapsed}{uiText("s")}</span>
        )}
        <span className="chev" aria-hidden="true">▸</span>
      </button>
      {open && (
        <div className="tool-detail">
          {block.input && Object.keys(block.input).length > 0 && (
            <pre className="tool-io">{format(block.input)}</pre>
          )}
          {block.result !== undefined && (
            <pre className={`tool-io result ${block.isError ? 'bad' : ''}`}>
              {truncate(block.result)}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}
