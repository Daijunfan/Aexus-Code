import {api} from '../api'
import {EmojiPicker} from './EmojiPicker'
import {translate as uiText,useI18n} from '../i18n'
import {formatMessageDateHeading} from '../message-time'
import {memo,useEffect,useMemo,useRef,useState} from 'react'
import {useMessageOwner} from './MessageViewport'
import {MessageMenu,messageContextAnchor,selectedMessageText} from '../components/MessageMenu'
import {useMessengerActions,useMessengerMeta} from '../components/useMessenger'
import {messageKey,MESSAGE_REACTIONS,type MessagePreferences} from '../../../shared/messenger'
import {Icon} from '../components/Icon'
import {emojiCount} from './messagePresentation'
import {useMessageExpression,type ReactionAcknowledgement} from './messageExpressionMotion'
import {useMessageCopy} from './useMessageCopy'
import {emitAmbientFeedback} from './ambientFeedback'
import {playMessageMotion,springEase} from './surfaceMotion'

const EMPTY_PREFS:MessagePreferences={}

const ReactionCount=memo(function ReactionCount({value}:{value:number}){
  const prevRef=useRef(value)
  const dir=value>prevRef.current?'up':value<prevRef.current?'down':'steady'
  useEffect(()=>{prevRef.current=value},[value])
  return <span className="message-reaction-count" data-roll={dir}><em key={value}>{value}</em></span>
})

export const MessageActions=memo(function MessageActions({text,onReply,onEdit,onPrivate,onThread,onRemove,onHandoff,protectedContent=false,sharedGroup,reactions=[],sharedPinned,conversation,id,images=0}:{images?:number;text:string;onReply?:()=>void;onEdit?:()=>void;onPrivate?:()=>void;onThread?:()=>void;onRemove?:()=>void;onHandoff?:()=>void;protectedContent?:boolean;sharedGroup?:string;sharedPinned?:boolean;reactions?:{emoji:string;count:number;names:string[];my:boolean}[];conversation?:string;id?:string}){
  useI18n()

  const [reactionError,setReactionError]=useState(''),[emojiMenu,setEmojiMenu]=useState<(ReturnType<typeof messageContextAnchor>&{fromTrigger?:boolean})|null>(null),[busy,setBusy]=useState(false),[selectedCopy,setSelectedCopy]=useState<string|undefined>()
  const actions=useMessengerActions(),meta=useMessengerMeta(),root=useRef<HTMLDivElement>(null),pending=useRef(false),alive=useRef(true),clipboard=useMessageCopy(text),status=clipboard.status,[menu,setMenu]=useState<(ReturnType<typeof messageContextAnchor>&{fromTrigger?:boolean})|null>(null),[acknowledgement,setAcknowledgement]=useState<ReactionAcknowledgement|null>(null)
  const replyRef=useRef(onReply);replyRef.current=onReply
  useMessageOwner(!!menu||!!emojiMenu)
  const preferences=conversation&&id?meta?.state.messages[messageKey(conversation,id)]??EMPTY_PREFS:EMPTY_PREFS
  const currentReaction=sharedGroup?(reactions.find(reaction=>reaction.my&&reaction.emoji===acknowledgement?.emoji)??reactions.find(reaction=>reaction.my))?.emoji:preferences.reaction,pinned=sharedPinned||preferences.pinned
  const owner=(menu||emojiMenu)?root.current?.closest<HTMLElement>('.bubble,[data-chat-item]'):null,trigger=root.current?.querySelector<HTMLButtonElement>('.message-options-trigger'),canAnnotate=!!(actions&&conversation&&id)
  const replay=useMessageExpression(root,currentReaction,acknowledgement),isEmoji=useMemo(()=>images===0&&!!emojiCount(text),[text,images])
  useEffect(()=>{alive.current=true;return()=>{alive.current=false}},[])
  useEffect(()=>{
    const el=root.current?.closest<HTMLElement>('.bubble,[data-chat-item]')
    if(!el)return
    const open=(event:Event)=>{if(!conversation||!id)return;event.preventDefault();event.stopPropagation();setSelectedCopy(selectedMessageText(el));setEmojiMenu(null);setReactionError('');setMenu({...messageContextAnchor(event as MouseEvent),fromTrigger:false})}
    const onDblClick=(event:MouseEvent)=>{
      if(!replyRef.current)return
      const target=event.target as Element|null
      if(target?.closest('button,a,input,textarea,code,pre,img,video,audio,.message-actions,.message-annotations'))return
      if(window.getSelection()?.toString().trim())return
      replyRef.current()
      playMessageMotion(el,[{transform:'translate3d(0,0,0)'},{transform:'translate3d(-10px,0,0)'},{transform:'translate3d(0,0,0)'}],240,undefined,springEase)
    }
    if(conversation&&id)el.addEventListener('contextmenu',open)
    el.addEventListener('dblclick',onDblClick)
    return()=>{
      if(conversation&&id)el.removeEventListener('contextmenu',open)
      el.removeEventListener('dblclick',onDblClick)
    }
  },[conversation,id])
  const perform=async(work:()=>Promise<unknown>,emoji?:string,from?:DOMRect,feedback?:()=>void)=>{if(pending.current)return;pending.current=true;setBusy(true);setReactionError('');try{const accepted=await work();if(!alive.current)return;if(accepted===false){setReactionError('Update not confirmed. Check the current state before retrying.');return}setMenu(current=>current===menu?null:current);setEmojiMenu(current=>current===emojiMenu?null:current);if(emoji&&from)setAcknowledgement({emoji,from});feedback?.()}catch(cause){if(alive.current)setReactionError((cause as Error).message)}finally{pending.current=false;if(alive.current)setBusy(false)}}
  const change=(patch:MessagePreferences,from?:DOMRect)=>{
    if(!canAnnotate)return
    void perform(
      async()=>{
        if(sharedGroup&&patch.pinned!==undefined)await api.call('chat.pin',{id:sharedGroup,messageId:id,pinned:patch.pinned})
        return actions!.message(conversation!,id!,patch)
      },
      patch.reaction,
      from,
      ()=>{
        if(patch.saved!==undefined){
          emitAmbientFeedback({icon:'bookmark',tone:patch.saved?'success':'info',label:uiText(patch.saved?'Saved':'Remove from saved')})
        }else if(patch.pinned!==undefined){
          emitAmbientFeedback({icon:'pinned',tone:patch.pinned?'accent':'info',label:uiText(patch.pinned?'Pinned':'Unpinned')})
        }else if(patch.hidden===true){
          emitAmbientFeedback({
            icon:'eye-closed',
            tone:'info',
            label:uiText('Message hidden'),
            action:{label:uiText('Undo'),onClick:()=>void actions!.message(conversation!,id!,{hidden:false})},
          })
        }
      },
    )
  }
  const react=(emoji:string,from?:DOMRect)=>{if(!sharedGroup){change({reaction:preferences.reaction===emoji?'':emoji},from);return}const selected=!reactions.some(value=>value.emoji===emoji&&value.my);void perform(()=>api.call('chat.react',{id:sharedGroup,messageId:id,emoji,selected}),selected?emoji:undefined,from)}
  const copy=async(override?:string)=>{
    if(await clipboard.copy(override??selectedCopy??text)){
      setMenu(null)
      emitAmbientFeedback({icon:'check',tone:'success',label:uiText('Copied to clipboard')})
    }
  }
  const forward=()=>{if(conversation&&id)actions?.setForward({messages:[{conversation,id}],text,images});setMenu(null)}
  if(!text.trim()&&!conversation)return null
  const copied=status==='Copied'
  const quickEmojis=MESSAGE_REACTIONS.slice(0,3)
  const hasText=Boolean(text.trim())&&!protectedContent
  return <>
    <div ref={root} className="message-actions" data-open={!!menu||!!emojiMenu?'true':undefined}>
      {canAnnotate&&<span className="message-quick-reacts" role="group" aria-label={uiText('Quick reactions')}>{quickEmojis.map(emoji=>{const selected=sharedGroup?reactions.some(r=>r.emoji===emoji&&r.my):preferences.reaction===emoji;return <button key={emoji} type="button" disabled={busy} className="message-quick-emoji" data-selected={selected?'true':undefined} aria-pressed={selected} aria-label={uiText('Quick react {0}',[emoji])} title={uiText('React {0}',[emoji])} onClick={event=>{event.stopPropagation();react(emoji,event.currentTarget.getBoundingClientRect())}}><span aria-hidden="true">{emoji}</span></button>})}</span>}
      {canAnnotate&&<span className="message-actions-divider" aria-hidden="true"/>}
      {onReply&&<button type="button" className="message-quick-btn" aria-label={uiText('Quick reply')} title={uiText('Reply')} onClick={event=>{event.stopPropagation();onReply()}}><Icon name="reply"/></button>}
      {hasText&&<button type="button" className="message-quick-btn" data-copied={copied?'true':undefined} aria-label={uiText('Quick copy')} title={uiText(copied?'Copied to clipboard':'Copy text')} onClick={event=>{event.stopPropagation();void copy(text)}}><Icon name={copied?'check':'copy'}/></button>}
      {canAnnotate&&<button type="button" className="message-quick-btn" disabled={busy} data-active={preferences.saved?'true':undefined} aria-label={uiText('Quick save')} aria-pressed={!!preferences.saved} title={uiText(preferences.saved?'Remove from saved':'Save message')} onClick={event=>{event.stopPropagation();change({saved:!preferences.saved})}}><Icon name="bookmark"/></button>}
      <button type="button" className="message-options-trigger" aria-label={uiText('Message options')} title={uiText('Message options')} aria-haspopup="menu" aria-expanded={!!menu||!!emojiMenu} onClick={event=>{event.stopPropagation();const bounds=event.currentTarget.getBoundingClientRect();setSelectedCopy(undefined);setEmojiMenu(null);setReactionError('');setMenu(previous=>previous?null:{x:bounds.right+4,y:bounds.bottom+4,originX:bounds.right,originY:bounds.bottom,fromTrigger:true})}}><Icon name="ellipsis"/></button>
    </div>
    {(reactions.length||preferences.reaction||preferences.saved||pinned)&&<div className="message-annotations">{sharedGroup?reactions.map(reaction=><button key={reaction.emoji} disabled={busy} className="message-reaction" data-emoji={reaction.emoji} data-selected={reaction.my} aria-pressed={reaction.my} title={reaction.names.join(' · ')} aria-label={uiText("React {0}",[reaction.emoji])} onClick={event=>react(reaction.emoji,event.currentTarget.getBoundingClientRect())}>{reaction.emoji}<ReactionCount value={reaction.count}/></button>):preferences.reaction&&<button disabled={busy} className="message-reaction" data-emoji={preferences.reaction} data-selected="true" aria-label={uiText("Remove reaction {0}",[preferences.reaction])} onClick={()=>change({reaction:''})}>{preferences.reaction}<ReactionCount value={1}/></button>}{preferences.saved&&<span title={uiText("Saved message")}><Icon name="bookmark"/></span>}{pinned&&<button onClick={()=>actions?.setLibrary({conversation,filter:'pinned'})}><Icon name="pinned"/>  {uiText("Pinned")}</button>}</div>}
    {reactionError&&!menu&&!emojiMenu&&<p className="group-card-error" role="alert">{uiText(reactionError)}<button onClick={()=>setReactionError('')}>{uiText('Dismiss')}</button></p>}
    {emojiMenu&&<EmojiPicker anchor={emojiMenu} owner={owner} trigger={emojiMenu.fromTrigger?trigger:undefined} busy={busy} error={reactionError} onClose={()=>setEmojiMenu(null)} onSelect={react}/>}
    {menu&&<MessageMenu anchor={menu} owner={owner} trigger={menu.fromTrigger?trigger:undefined} busy={busy} label={uiText("Message options")} onClose={()=>setMenu(null)}>
      {canAnnotate&&<div className="message-reaction-picker" role="group" aria-label={uiText("React to message")} aria-description={sharedGroup?uiText("Choose up to three reactions"):undefined}>{MESSAGE_REACTIONS.map(reaction=><button disabled={busy} key={reaction} role={sharedGroup?"menuitemcheckbox":"menuitemradio"} aria-checked={sharedGroup?reactions.some(value=>value.emoji===reaction&&value.my):preferences.reaction===reaction} aria-label={uiText("React {0}",[reaction])} onClick={event=>react(reaction,event.currentTarget.getBoundingClientRect())}><span aria-hidden="true">{reaction}</span></button>)}<button disabled={busy} role="menuitem" aria-label={uiText("More reactions")} onClick={event=>{const rect=event.currentTarget.getBoundingClientRect();setEmojiMenu({...menu,originX:rect.left+rect.width/2,originY:rect.top+rect.height/2});setMenu(null)}}><Icon name="add"/></button></div>}
      {reactionError&&<p className="message-menu-error" role="alert">{uiText(reactionError)}</p>}
      {isEmoji&&!!root.current?.closest('[data-chat-item][data-emoji-count]')&&<button disabled={busy} role="menuitem" onClick={()=>{setMenu(null);replay()}}><Icon name="play"/>{uiText('Replay emoji animation')}</button>}
      {onThread&&<button disabled={busy} role="menuitem" onClick={()=>{setMenu(null);onThread()}}><Icon name="comment-discussion"/>{uiText("Open thread")}</button>}
      {onReply&&<button disabled={busy} role="menuitem" onClick={()=>{setMenu(null);onReply()}}><Icon name="reply"/>{uiText("Reply")}</button>}
      {hasText&&<button disabled={busy} role="menuitem" onClick={()=>void copy()}><Icon name="copy"/>{uiText(status&&status!=='Copied'?status:selectedCopy?'Copy selected text':'Copy text')}</button>}
      {onPrivate&&<button disabled={busy} role="menuitem" onClick={()=>{setMenu(null);onPrivate()}}><Icon name="account"/>{uiText("Open private chat")}</button>}
      {onHandoff&&<button disabled={busy} role="menuitem" data-message-action="handoff" onClick={()=>{setMenu(null);onHandoff()}}><Icon name="arrow-swap"/>{uiText("Hand off to Bot")}</button>}
      {onEdit&&<button disabled={busy} role="menuitem" onClick={()=>{setMenu(null);onEdit()}}><Icon name="edit"/>{uiText('Edit message')}</button>}
      {!protectedContent&&conversation&&id&&<button disabled={busy} role="menuitem" onClick={forward}><Icon name="arrow-right"/>{uiText("Forward message")}</button>}
      {!protectedContent&&conversation&&id&&<button disabled={busy} role="menuitem" onClick={()=>{actions?.setReplyTarget({conversation,id,text,images});setMenu(null)}}><Icon name="reply"/>{uiText('Reply in another conversation')}</button>}
      {canAnnotate&&<><button disabled={busy} role="menuitem" onClick={()=>change({saved:!preferences.saved})}><Icon name="bookmark"/>{preferences.saved?uiText("Remove from saved"):uiText("Save message")}</button>
      <button disabled={busy} role="menuitem" onClick={()=>change({pinned:!pinned})}><Icon name="pinned"/>{pinned?uiText("Unpin message"):uiText("Pin message")}</button></>}
      {conversation&&id&&<button disabled={busy} role="menuitem" onClick={()=>{actions?.setSelection({conversation,ids:[id]});setMenu(null)}}><Icon name="checklist"/>{uiText("Select message")}</button>}
      {onRemove&&<button disabled={busy} role="menuitem" data-danger="true" onClick={()=>{setMenu(null);onRemove()}}><Icon name="discard"/>{uiText("Withdraw message")}</button>}
      {canAnnotate&&<><hr/><button disabled={busy} role="menuitem" data-danger="true" onClick={()=>change({hidden:true})}><Icon name="eye-closed"/>{uiText("Hide for me")}</button></>}
    </MessageMenu>}
  </>
})

export const MessageDate=memo(function MessageDate({value}:{value:number}){
  useI18n()

  const date=new Date(value),label=formatMessageDateHeading(date)
  return <div className="message-date"><time dateTime={date.toISOString()}>{uiText(label)}</time></div>
})
