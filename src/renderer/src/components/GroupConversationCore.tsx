import {readingPosition,useReadingPosition} from '../chat/useReadingPosition'
import {retainEqual} from '../snapshot'
import {MessageRichBody} from '../chat/MessageRichBody'
import {MessageVisualCards} from '../chat/MessageVisualCard'
import {MessageBubbleTail} from '../chat/MessageBubbleTail'
import {GroupStickerPicker} from './GroupStickerPicker'
import {GroupThread} from './GroupThread'
import {GroupPollCard,GroupChecklistCard,GroupCardComposer} from './GroupCards'
import {forwardRef,Fragment,memo,useCallback,useEffect,useImperativeHandle,useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {GroupHub} from './GroupHub'
import {hasVisibleModalDialog} from './TeamViews'
import {GROUP_COLORS,groupDetails,groupMessagePolicy,type GroupTopic} from '../../../shared/group-collaboration'
import {ChatQuestionCard,PendingQuestions} from './ChatQuestions'
import {formatMessageClock,formatMessageDateTime} from '../message-time'
import {MessageAuthorAvatar,resolveChannelPublisherFallback} from './MessageIdentity'
import {MessageListAvatar} from './MessageListAvatar'
import {GroupLiveSituationBar,resolveSessionPresence} from '../chat/LivePresenceBar'
import {AgentLivePeekDrawer} from '../chat/AgentLivePeekDrawer'
import {emitAmbientFeedback} from '../chat/ambientFeedback'
import {motionAllowed} from '../chat/surfaceMotion'
import {employeeReady} from '../../../shared/types'
import {ENGINE_DEFINITIONS,engineDefinition} from '../../../shared/engines'
import {isClientMac} from '../utils/clientPlatform'
import '../styles/group-message-layout.css'
import '../styles/group-chat.css'
import '../styles/group-cards.css'
import '../styles/group-hub.css'
import '../styles/group-stickers.css'
import '../styles/group-settings.css'
import '../styles/group-thread.css'
import '../styles/message-collaboration.css'
import {useMentionPicker,mentionLabels,mentionTargets} from '../chat/useMentionPicker'
import {pastedFiles,readNativeClipboardImage,shouldProbeNativeClipboardImage} from './bots/composer-attachments'
import {reuseDraft} from '../../../shared/message-drafts'
import type {ChatComposerChoice,ChatSkill,ChatSkillRef} from '../../../shared/bot-skills'
import {NativeComposerChips,NativeComposerOptions,useNativeComposerPicker,type NativeComposerGroupMember} from './bots/NativeComposerPicker'
import {ChatSkillBadges,ChatSkillChips,skillToRef} from './bots/ChatSkillBadges'
import {ChatsSkillModal,type ChatSkillModalDraft} from './bots/ChatsSkillModal'
import {useChatSkills} from './bots/useChatSkills'
import {MessageViewport,type MessageViewportHandle} from '../chat/MessageViewport'
import {UnreadDivider} from '../chat/UnreadDivider'
import {MessageReceipt,type DeliveryMemberInfo} from '../chat/MessageReceipt'
import {EditMessageComposer} from '../chat/EditMessageComposer'
import {emojiCount,type BubbleGroup} from '../chat/messagePresentation'
import {VoiceRecorder} from '../chat/VoiceRecorder'
import {useAttachmentUploads,AttachmentTransfers,DraftFiles,MessageFile} from '../chat/MessageAttachments'
import {MessageImages,MessageGalleryContext,messageGalleryItems} from '../chat/MessageImage'
import {useReplyReference} from '../chat/useReplyReference'
import {ReplyPreview,replyAuthor} from '../chat/ReplyPreview'
import {QuoteSelection} from '../chat/QuoteSelection'
import {highlightQuote} from '../chat/quoteTextRange'
import {validateQuote,type MessageQuote} from '../../../shared/message-quotes'
import {useComposerHeight} from '../chat/useComposerHeight'
import {useMessageChrome} from '../chat/useMessageChrome'
import {MotionStrip} from '../chat/MotionStrip'
import {messageGroups,messageLayout,useMessageMotion} from '../chat/messagePresentation'
import {ConversationNoticeBadge} from './ConversationNotice'
import {interfaceLanguage,translate as uiText,useI18n} from '../i18n'
import {isBotChannel,type ChatGroupView,type ChatHistory,type ChatMessage} from '../../../shared/chat-groups'
import type {Store,Session} from '../../../shared/types'
import {api} from '../api'
import {createRefreshQueue} from '../snapshot'
import {useVisibleReceipt,useReadAtBottom} from '../chat/useReplyRead'
import {useChatTargetJump} from '../chat/Chat'
import {hasVisibleFloatingMenu,isSurfaceNodeActive,useMessageSurfaceState} from '../chat/useMessageSurfaceVisible'
import {Icon} from './Icon'
import {GroupEditor} from './GroupEditor'
import {MessageSelectionBar,MessageCheckbox} from './MessageSelectionBar'
import {ComposerTools} from './ComposerTools'
import {PinnedMessages,SavedMessages} from './PinnedMessages'
import {useDraftEntry,useMessengerActions,useMessengerMeta,useMessengerSelection,useMessengerUI} from './useMessenger'
import {conversationKey,messageKey,groupDraftKey,plainMessagePreview,type MessengerProfile,type MessengerResults} from '../../../shared/messenger'
import {GroupAvatar} from './GroupAvatar'
import {ConversationSearch} from '../chat/ConversationSearch'
import {MessageActions,MessageDate} from '../chat/MessageActions'
import {FloatingScrollDate} from '../chat/FloatingScrollDate'
import {ChatDropOverlay,useChatFileDrop} from '../chat/ChatDropOverlay'
import {isOutboundImageDragActive} from '../chat/nativeImageDrag'
import {handleTelegramRippleClick,handleTelegramRipplePointerDown} from '../chat/telegramRipple'

export type GroupDraft={text:string;images?:string[];files?:string[];mentions:string[]|'all';composerSelections?:ChatComposerChoice[];selectedSkills?:ChatSkillRef[];clientMessageId:string;replyTo?:string;replyQuote?:MessageQuote;replyConversation?:string;replyTextOnly?:boolean}
type GroupSend={draft:GroupDraft;accepted:boolean}
export type GroupConversationProps={group:ChatGroupView;store:Store;sessions:Session[];drafts:Record<string,GroupDraft>;onBack:()=>void;onPrivate:(id:string)=>void}
export type BotConversationAdapter={
 bot:NonNullable<ChatGroupView['bot']>
 providerLabel:string
 groupMembers?:NativeComposerGroupMember[]
 webviewOpen?:boolean
 onToggleWebview?:()=>void
 renderWebview?:(overlayBlocked:boolean)=>ReactNode
 renderGroupAvatar:(group:ChatGroupView,store:Store,large?:boolean,opts?:{state?:'idle'|'working'|'responding';activeMemberId?:string})=>ReactNode
 renderAuthorAvatar:(bot:NonNullable<ChatGroupView['bot']>,opts?:{authorAgentId?:string;authorName?:string;state?:'idle'|'working'|'responding'})=>ReactNode
 resolveAuthorName?:(bot:NonNullable<ChatGroupView['bot']>,opts?:{authorAgentId?:string;authorName?:string})=>string
 renderHeaderAvatar:(waiting:boolean,onOpenAppearance:()=>void,groupAvatar:ReactNode,activeMemberId?:string,state?:'idle'|'working'|'responding')=>ReactNode
 renderHeaderSubtitle:(bot:NonNullable<ChatGroupView['bot']>)=>ReactNode
 renderBanner:(bot:NonNullable<ChatGroupView['bot']>)=>ReactNode
 renderRowNotice:(message:ChatMessage)=>ReactNode
 renderPresence:(bot:NonNullable<ChatGroupView['bot']>,opts?:{activeAgentId?:string;authorName?:string;activity?:string;liveState?:'idle'|'thinking'|'searching'|'working'|'streaming'})=>ReactNode
 renderDialogs:(opts:{group:ChatGroupView;appearanceOpen:boolean;accessOpen:boolean;onCloseAppearance:()=>void;onCloseAccess:()=>void})=>ReactNode
 onManageNative?:()=>void
 onManageMembers?:()=>void
}

const MAX_GROUP_CACHE=24
type CachedGroupScope={messages:ChatMessage[];nextBefore:number|null;unreadAfter:number|null}
const recentGroups=new Map<string,CachedGroupScope>()
const recentGroupTopics=new Map<string,(GroupTopic&{unread?:boolean})[]>()

function readGroupCache(key:string):CachedGroupScope|undefined{
 const hit=recentGroups.get(key)
 if(!hit)return undefined
 recentGroups.delete(key);recentGroups.set(key,hit)
 return hit
}
function writeGroupCache(key:string,entry:CachedGroupScope){
 recentGroups.delete(key);recentGroups.set(key,entry)
 while(recentGroups.size>MAX_GROUP_CACHE){
  const oldest=recentGroups.keys().next().value
  if(oldest===undefined)break
  recentGroups.delete(oldest)
 }
}
function readTopicCache(groupId:string){
 const hit=recentGroupTopics.get(groupId)
 if(!hit)return undefined
 recentGroupTopics.delete(groupId);recentGroupTopics.set(groupId,hit)
 return hit
}
function writeTopicCache(groupId:string,topics:(GroupTopic&{unread?:boolean})[]){
 recentGroupTopics.delete(groupId);recentGroupTopics.set(groupId,topics)
 while(recentGroupTopics.size>MAX_GROUP_CACHE){
  const oldest=recentGroupTopics.keys().next().value
  if(oldest===undefined)break
  recentGroupTopics.delete(oldest)
 }
}
function readStoredTopic(groupId:string){
 try{return sessionStorage.getItem('aexus-group-topic-'+groupId)??'all'}catch{return 'all'}
}

export function GroupConversationCore(props:GroupConversationProps&{botAdapter?:BotConversationAdapter}){
 return <GroupConversationScope {...props}/>
}

function GroupConversationScope(props:GroupConversationProps&{botAdapter?:BotConversationAdapter}){
 const actions=useMessengerActions()!,ui=useMessengerUI()!
 const [scopeTopic,setScopeTopic]=useState(()=>({groupId:props.group.id,topicId:readStoredTopic(props.group.id)}))
 const topicId=scopeTopic.groupId===props.group.id?scopeTopic.topicId:readStoredTopic(props.group.id)
 if(scopeTopic.groupId!==props.group.id){
  setScopeTopic({groupId:props.group.id,topicId})
 }
 const select=useCallback(async(id:string)=>{
  await actions.flushDrafts()
  setScopeTopic({groupId:props.group.id,topicId:id})
  try{sessionStorage.setItem('aexus-group-topic-'+props.group.id,id)}catch{}
 },[actions,props.group.id])
 useEffect(()=>{
  if((ui.jump?.conversation==='group:'+props.group.id||ui.replyIntent?.conversation==='group:'+props.group.id)&&topicId!=='all'){
   void select('all').catch(()=>{})
  }
 },[ui.jump,ui.replyIntent,props.group.id,topicId,select])
 return <GroupConversationBody {...props} topicId={topicId} onTopic={select}/>
}

type GroupMessageRowProps={
 message:ChatMessage
 group:ChatGroupView
 store:Store
 conversation:string
 botMode:boolean
 bot:ChatGroupView['bot']
 botAuthorName?:string
 renderBotAuthorAvatar?:(opts?:{authorAgentId?:string;authorName?:string;state?:'idle'|'working'|'responding'})=>ReactNode
 renderBotRowNotice?:(message:ChatMessage)=>ReactNode
 isBotReplyFlag:boolean
 bubbleGroup?:BubbleGroup
 hidden:boolean
 selecting:boolean
 selected:boolean
 isNewest:boolean
 showDate:boolean
 isFirstUnread:boolean
 hasEarlierUnread:boolean
 older:boolean
 replyTargetMessage?:ChatMessage
 names:Record<string,string>
 profile?:MessengerProfile
 canEdit:boolean
 canReply:boolean
 onLoadOlder:()=>void
 onUnhide:(id:string)=>void
 onToggleSelection:(id:string)=>void
 onNavigateReply:(reply:NonNullable<ChatMessage['reply']>,messageId:string)=>void
 onJumpReply:(message:ChatMessage)=>void
 onOpenThread:(id:string)=>void
 onWithdraw:(message:ChatMessage)=>void
 onChooseReply:(message:ChatMessage)=>void
 onStartEdit:(message:ChatMessage)=>void
 onPrivate:(id:string)=>void
 onPeekEmployee?:(id:string)=>void
 deliveryMembers:DeliveryMemberInfo[]
 memberName:(id:string)=>string
 onRetryDeliveries:(messageId:string,employeeIds:string[])=>Promise<void>
 onReassignDelivery:(messageId:string,fromEmployeeId:string,toEmployeeId:string)=>Promise<void>
 onSteerDeliveries?:(messageId:string,employeeIds?:string[])=>Promise<{steeredEmployeeIds:string[];skipped?:{employeeId:string;reason:string}[]}>
 onHandoff?:(message:ChatMessage)=>void
}

const GroupMessageRow=memo(function GroupMessageRow({
 message,group,store,conversation,botMode,bot,botAuthorName,renderBotAuthorAvatar,renderBotRowNotice,isBotReplyFlag,bubbleGroup,hidden,selecting,selected,isNewest,showDate,isFirstUnread,hasEarlierUnread,older,replyTargetMessage,names,profile,canEdit,canReply,onLoadOlder,onUnhide,onToggleSelection,onNavigateReply,onJumpReply,onOpenThread,onWithdraw,onChooseReply,onStartEdit,onPrivate,onPeekEmployee,deliveryMembers,memberName,onRetryDeliveries,onReassignDelivery,onSteerDeliveries,onHandoff,
}:GroupMessageRowProps){
 useI18n()
 const imagePaths=useMemo(()=>{
  const cardImages=new Set((message.visualCards??[]).flatMap(c=>(c.images??[]).map(img=>img.path).filter(Boolean)))
  return (message.attachments??[]).filter(file=>file.kind==='image'&&!cardImages.has(file.path)).map(file=>file.path)
 },[message.attachments,message.visualCards])
 const imageDimensions=useMemo(()=>{
  const entries=(message.attachments??[]).filter(file=>file.kind==='image'&&typeof file.width==='number'&&typeof file.height==='number').map(file=>[file.path,{width:file.width!,height:file.height!}] as const)
  return entries.length?Object.fromEntries(entries):undefined
 },[message.attachments])
 const allImagePaths=useMemo(()=>(message.attachments??[]).filter(file=>file.kind==='image').map(file=>file.path),[message.attachments])
 const fileAttachments=useMemo(()=>(message.attachments??[]).filter(file=>file.kind==='file'),[message.attachments])
 const canOpenAgent=message.author.kind==='agent'&&store.sessions.some(card=>card.id===(message.author as {employeeId:string}).employeeId&&!card.deleting)

 if(hidden){
  return <div className="message-hidden" data-chat-item={message.id}><Icon name="eye-closed"/>{uiText("Message hidden for you")}<button onClick={()=>onUnhide(message.id)}>{uiText("Show message")}</button></div>
 }
 const channelModeRow=isBotChannel(group)
 const channelFallback=channelModeRow&&message.author.kind==='agent'?resolveChannelPublisherFallback(group,store,message.authorName):undefined
 return <Fragment>
  {showDate&&<MessageDate value={message.createdAt}/>}
  {isFirstUnread&&<UnreadDivider earlier={hasEarlierUnread?onLoadOlder:undefined} loading={older}/>}
  {message.deletedAt?<div className="group-message-withdrawn" data-chat-item={message.id} data-group-message={message.id} title={formatMessageDateTime(message.deletedAt,true)}><span>{uiText(message.deletedBy?'Message withdrawn':'Message expired')}</span>{isNewest&&<span className="reply-seen-marker" data-group-read={message.id}/>}</div>:<div className={`group-message-row ${isBotReplyFlag?'is-incoming':'is-outgoing'}`} data-bubble-group={bubbleGroup}>
   {botMode&&isBotReplyFlag&&renderBotAuthorAvatar?renderBotAuthorAvatar({authorAgentId:message.bot?.authorAgentId,authorName:message.authorName,state:message.bot?.generating?'responding':'idle'}):<MessageAuthorAvatar author={message.author} authorName={message.authorName} authorAvatar={message.authorAvatar} authorColor={message.authorColor} fallbackEmployee={channelFallback} store={store} profile={profile}/>}
   <article data-message-layout={messageLayout(message.text)} data-sticker={!message.text&&message.attachments?.length===1&&message.attachments[0].kind==='image'&&message.attachments[0].name.startsWith('sticker-')||undefined} data-emoji-count={!message.reply&&!message.replyTo&&!message.attachments?.length&&!message.mentions.length?emojiCount(message.text):undefined} data-bubble-group={bubbleGroup} data-selecting={selecting||undefined} data-selected={selected||undefined} onClickCapture={event=>{if(selecting&&event.currentTarget.contains(event.target as Node)&&!(event.target as Element).closest('.message-select-toggle')){event.preventDefault();event.stopPropagation();onToggleSelection(message.id)}}} data-chat-item={message.id} className={`group-message ${isBotReplyFlag?'from-employee':'from-user'}`} data-group-message={message.id}>
    <MessageBubbleTail/><MessageCheckbox conversation={conversation} id={message.id}/><div className="group-message-heading"><strong>{botMode&&isBotReplyFlag?(botAuthorName||(bot!.kind==='private'?group.name:message.authorName)):message.author.kind==='operator'?uiText('You'):message.authorName}</strong>{!['message','summary'].includes(message.kind)&&!message.pollId&&!message.checklistId&&<span className={`group-kind kind-${message.kind}`}>{uiText(message.kind)}</span>}</div>
    {message.reply?<ReplyPreview reply={message.reply} author={replyAuthor(message.reply,'',names)} onNavigate={()=>onNavigateReply(message.reply!,message.id)}/>:message.replyTo&&(()=>{const quotedSnippet=message.replyQuote?.text??(replyTargetMessage?.text?plainMessagePreview(replyTargetMessage.text):'');const targetAuthor=replyTargetMessage?(replyTargetMessage.author.kind==='operator'?uiText('You'):botMode&&bot?.kind==='private'?group.name:replyTargetMessage.authorName):undefined;return <button className="group-reply-link" onClick={()=>onJumpReply(message)}><strong>{uiText("Replying to")} {targetAuthor??uiText("an earlier message")}</strong>{quotedSnippet&&<small>{quotedSnippet}</small>}</button>})()}
    <ConversationNoticeBadge notice={message.notice}/>{Boolean(message.skills?.length)&&<ChatSkillBadges skills={message.skills} isZh={interfaceLanguage()==='zh-CN'} theme={typeof document!=='undefined'&&(document.querySelector('.chats-view')?.getAttribute('data-theme')==='dark'||document.documentElement.getAttribute('data-theme')==='midnight'||document.documentElement.getAttribute('data-theme')==='dark')?'dark':'light'}/>}{message.pollId?<GroupPollCard groupId={group.id} id={message.pollId}/>:message.checklistId?<GroupChecklistCard group={group} id={message.checklistId}/>:message.questionId?<ChatQuestionCard id={message.questionId} fallback={message.text}/>:<MessageRichBody group={group.id} text={message.text} paths={imagePaths} layout={message.layout} dimensions={imageDimensions} messageId={message.id}/>}{!message.deletedAt&&!!message.visualCards?.length&&<MessageVisualCards cards={message.visualCards} group={group.id} messageId={message.id}/>}{!message.deletedAt&&(message.pollId||message.checklistId||message.questionId)&&<MessageImages group={group.id} paths={allImagePaths} messageId={message.id} caption={message.text}/>}{!message.deletedAt&&fileAttachments.map(file=><MessageFile messageId={message.id} key={file.path} conversation={conversation} file={file}/>)}
    {botMode&&message.bot?.delivery==='uncertain'&&<p className="bot-delivery-uncertain" role="status">{uiText('Delivery unconfirmed. Check history before resending.')}</p>}
    {botMode&&renderBotRowNotice?.(message)}
    <div className="message-time message-time-with-receipt">{message.editedAt&&<time className="message-edited" dateTime={new Date(message.editedAt).toISOString()} title={formatMessageDateTime(message.editedAt,true)}>{uiText('Edited')}</time>}<time dateTime={new Date(message.createdAt).toISOString()} title={formatMessageDateTime(message.createdAt,true)}>{formatMessageClock(message.createdAt)}</time><MessageReceipt deliveries={message.deliveries} members={deliveryMembers} messageTopicId={message.topicId??'general'} onRetry={employeeIds=>onRetryDeliveries(message.id,employeeIds)} onReassign={!botMode?(fromId,toId)=>onReassignDelivery(message.id,fromId,toId):undefined} onSteer={!botMode&&onSteerDeliveries?(employeeIds)=>onSteerDeliveries(message.id,employeeIds):undefined} canSteerMessage={!message.attachments?.length&&Boolean(message.text.trim())} onPeekRecipient={!botMode?onPeekEmployee:undefined} memberName={memberName} onOpenRecipient={onPrivate} canOpenRecipient={id=>store.sessions.some(card=>card.id===id&&!card.deleting)}/></div>
    {!botMode&&!message.deletedAt&&!!message.replyCount&&<button className="group-thread-link" aria-label={uiText('Open thread')} onClick={()=>onOpenThread(message.id)}><Icon name="comment-discussion"/>{uiText((message.replyCount??0)===1?'{0} reply':'{0} replies',[message.replyCount??0])}<Icon name="chevron-right"/></button>}
    {!message.deletedAt&&<MessageActions sharedGroup={!botMode?group.id:undefined} reactions={message.reactions} sharedPinned={!!message.pinnedAt} protectedContent={group.details?.protectedContent} onThread={!botMode?()=>onOpenThread(message.id):undefined} onRemove={!botMode?()=>onWithdraw(message):undefined} onHandoff={!botMode&&onHandoff?()=>onHandoff(message):undefined} conversation={conversation} id={message.id} images={message.attachments?.length??0} text={message.text} onReply={canReply?()=>onChooseReply(message):undefined} onEdit={canEdit&&!botMode&&!message.pollId&&!message.checklistId&&!message.questionId&&message.author.kind==='operator'?()=>onStartEdit(message):undefined} onPrivate={canOpenAgent?()=>onPrivate((message.author as {employeeId:string}).employeeId):undefined}/>}
    {isNewest&&<span className="reply-seen-marker" data-group-read={message.id}/>}
   </article></div>}
 </Fragment>
})

type GroupComposerHandle={
 focus:(options?:FocusOptions)=>void
 setReply:(message:ChatMessage,quote?:MessageQuote)=>void
 handoff:(message:ChatMessage)=>void
 attachFiles:(files:File[])=>void
 hasPendingUploads:()=>boolean
}

const GroupComposer=memo(forwardRef<GroupComposerHandle,{
 group:ChatGroupView
 store:Store
 sessions:Session[]
 conversation:string
 draftKey:string
 draftSlot:string
 topicId:string
 topicUnavailable:boolean
 botMode:boolean
 botProviderLabel?:string
 botGroupMembers?:NativeComposerGroupMember[]
 drafts:Record<string,GroupDraft>
 names:Record<string,string>
 messageToEdit:ChatMessage|null
 loadError:string
 bottomReadErrorText:string
 surfaceVisible:boolean
 blockedFocus:boolean
 composerElRef:{current:HTMLTextAreaElement|null}
 historyRef:{current:ChatMessage[]}
 historyByIdRef:{current:Map<string,ChatMessage>}
 sendingRef:{current:boolean}
 prepareMessageSend:(text:string)=>()=>void
 onAcknowledgeBottom:()=>Promise<unknown>
 onOpenStickers:()=>void
 onOpenCardComposer:(kind:'poll'|'checklist')=>void
 onStartEdit:(message:ChatMessage)=>void
 onClearEdit:()=>void
 onCancelEdit:()=>void
 onSavedEdit:(updated:ChatMessage)=>void
 onSendStart:()=>void
 onSendingChange:(sending:boolean)=>void
 onOptimisticSend?:(draft:GroupDraft)=>void
 onOptimisticResult?:(clientMessageId:string,message?:ChatMessage)=>void
 floatingRail:ReactNode
}>(function GroupComposer({
 group,store,sessions,conversation,draftKey,draftSlot,topicId,topicUnavailable,botMode,botProviderLabel,botGroupMembers,drafts,names,messageToEdit,loadError,bottomReadErrorText,surfaceVisible,blockedFocus,composerElRef,historyRef,historyByIdRef,sendingRef,prepareMessageSend,onAcknowledgeBottom,onOpenStickers,onOpenCardComposer,onStartEdit,onClearEdit,onCancelEdit,onSavedEdit,onSendStart,onSendingChange,onOptimisticSend,onOptimisticResult,floatingRail,
},ref){
 useI18n()
 const actions=useMessengerActions()!,meta=useMessengerMeta()!,ui=useMessengerUI()!
 const topicQuery=topicId==='all'?{}:{topicId}
 const scopeKey=group.id+':'+topicId
 const surfaceVisibleRef=useRef(surfaceVisible);surfaceVisibleRef.current=surfaceVisible
 const composeBoxRef=useRef<HTMLDivElement>(null),playbookWrapRef=useRef<HTMLSpanElement>(null),playbookMenuRef=useRef<HTMLDivElement>(null),mentionTriggerRef=useRef<HTMLButtonElement>(null)
 const [playbookPos,setPlaybookPos]=useState<{left:number;bottom:number}|null>(null)
 const handoffRafRef=useRef(0),playbookFocusRafRef=useRef(0)
 const cancelComposerRafs=useCallback(()=>{
  if(handoffRafRef.current){cancelAnimationFrame(handoffRafRef.current);handoffRafRef.current=0}
  if(playbookFocusRafRef.current){cancelAnimationFrame(playbookFocusRafRef.current);playbookFocusRafRef.current=0}
 },[])
 const initialAttachments=actions.getDraft(draftKey)??drafts[draftSlot]
 const [images,setImages]=useState<string[]>(initialAttachments?.images??[])
 const [files,setFiles]=useState<string[]>(initialAttachments?.files??[])
 const attachments=useRef({images,files});attachments.current={images,files}
 const attachmentInput=useRef<HTMLInputElement>(null)
 const composer=useRef<HTMLTextAreaElement>(null)
 const setComposerRef=useCallback((node:HTMLTextAreaElement|null)=>{composer.current=node;composerElRef.current=node},[composerElRef])
 const [text,setText]=useState(initialAttachments?.text??'')
 const [composerSelections,setComposerSelections]=useState<ChatComposerChoice[]>(initialAttachments?.composerSelections??[])
 const [selectedSkills,setSelectedSkills]=useState<ChatSkillRef[]>(initialAttachments?.selectedSkills??[])
 const [mentions,setMentions]=useState<string[]|'all'>(initialAttachments?.mentions??[])
 const [replyTo,setReplyTo]=useState<string|undefined>(initialAttachments?.replyTo)
 const [replyQuote,setReplyQuote]=useState<MessageQuote|undefined>(initialAttachments?.replyQuote)
 const [replyOrigin,setReplyOrigin]=useState<{conversation?:string;textOnly?:boolean}>({conversation:initialAttachments?.replyConversation,textOnly:initialAttachments?.replyTextOnly})
 const [sending,setSending]=useState(false),[sendingMode,setSendingMode]=useState<'send'|'steer'|null>(null),[preparing,setPreparing]=useState(false),[error,setError]=useState(''),[playbooksOpen,setPlaybooksOpen]=useState(false)
 const pendingSend=useRef<GroupSend|null>(null),editLookup=useRef<symbol|null>(null),editReady=useRef(false),restoreComposer=useRef(false)
 const prevScopeRef=useRef(scopeKey)
 if(prevScopeRef.current!==scopeKey){
  prevScopeRef.current=scopeKey
  cancelComposerRafs()
  const saved=actions.getDraft(draftKey)??drafts[draftSlot]
  const nextImages=saved?.images??[],nextFiles=saved?.files??[]
  attachments.current={images:nextImages,files:nextFiles}
  setImages(nextImages);setFiles(nextFiles)
  setText(saved?.text??'');setMentions(saved?.mentions??[])
  setComposerSelections(saved?.composerSelections??[])
  setSelectedSkills(saved?.selectedSkills??[])
  setReplyTo(saved?.replyTo);setReplyQuote(saved?.replyQuote)
  setReplyOrigin({conversation:saved?.replyConversation,textOnly:saved?.replyTextOnly})
  setSending(false);setSendingMode(null);setPreparing(false);setError('');setPlaybooksOpen(false)
  sendingRef.current=false;pendingSend.current=null;editLookup.current=null;restoreComposer.current=false
 }
 const crossReference=useReplyReference(replyOrigin.conversation,replyTo,replyQuote,replyOrigin.textOnly)
 const localReplySource=replyTo?historyByIdRef.current.get(replyTo):undefined
 const localQuoteChanged=useMemo(()=>{if(replyOrigin.conversation||!replyQuote||!localReplySource)return false;try{validateQuote(localReplySource.text,replyQuote);return false}catch{return true}},[replyOrigin.conversation,replyQuote,localReplySource?.text])
 useComposerHeight(composer,text,!messageToEdit,group.id,true)
 const picker=useMentionPicker(composer,text,mentionLabels(mentions,group.members)),mentionMenu=picker.open,mentionIndex=picker.index,setMentionIndex=picker.setIndex
 const liveGroupDraft=useDraftEntry(draftKey)
 useEffect(()=>{
  if(!meta.ready||drafts[draftSlot])return
  const saved=actions.getDraft(draftKey)
  if(saved){
   setImages(saved.images??[]);setFiles(saved.files??[]);setText(saved.text);setMentions(saved.mentions??[]);setReplyTo(saved.replyTo);setReplyQuote(saved.replyQuote);setReplyOrigin({conversation:saved.replyConversation,textOnly:saved.replyTextOnly})
   setComposerSelections(saved.composerSelections??[])
   setSelectedSkills(saved.selectedSkills??[])
   drafts[draftSlot]={...saved,mentions:saved.mentions??[],clientMessageId:saved.clientMessageId??crypto.randomUUID()}
  }
 },[meta.ready,group.id,draftKey,draftSlot,liveGroupDraft,text,images.length,files.length,replyTo])
 const draftFor=(value:Omit<GroupDraft,'clientMessageId'>):GroupDraft=>reuseDraft({...(botMode&&composerSelections.length?{composerSelections}:{}),...(botMode&&selectedSkills.length?{selectedSkills}:{}),...value},actions.getDraft(draftKey)??drafts[draftSlot],'group')
 const persistDraft=(value:Omit<GroupDraft,'clientMessageId'>)=>{const draft=draftFor(value);drafts[draftSlot]=draft;actions.scheduleDraft(draftKey,draft)}
 const saveDraft=(value:string,targets:string[]|'all',reply=replyTo,quote:MessageQuote|null=replyQuote??null,origin=replyOrigin)=>persistDraft({text:value,...attachments.current,mentions:targets,replyTo:reply,replyQuote:quote??undefined,replyConversation:origin.conversation,replyTextOnly:origin.textOnly})
 const nativeTarget=botMode&&surfaceVisible&&(group.bot?.browserUrl||group.bot?.transport!=='chrome_extension')?{id:group.id,binding:group.bot?.browserUrl||`native:${group.bot?.provider||'bot'}:${group.id}`,command:'bot.composer-options' as const}:undefined
 const {skills:localSkills,saveSkill,deleteSkill}=useChatSkills(botMode&&surfaceVisible)
 const [skillModal,setSkillModal]=useState<null|{mode:'browse'|'create';skillId?:string;initialDraft?:ChatSkillModalDraft|null}>(null)
 const attachLocalSkill=useCallback((skill:ChatSkill)=>{
  const ref=skillToRef(skill)
  setSelectedSkills(prev=>{
   if(prev.some(s=>s.slug.toLowerCase()===ref.slug.toLowerCase()))return prev
   const next=[...prev,ref].slice(0,10)
   persistDraft({text,...attachments.current,mentions,selectedSkills:next,replyTo,replyQuote,replyConversation:replyOrigin.conversation,replyTextOnly:replyOrigin.textOnly})
   return next
  })
 },[text,mentions,replyTo,replyQuote,replyOrigin.conversation,replyOrigin.textOnly])
 const nativePicker=useNativeComposerPicker({target:nativeTarget,input:composer,text,selections:composerSelections,update:(value,selections)=>{
  setText(value);setComposerSelections(selections)
  persistDraft({text:value,...attachments.current,mentions,composerSelections:selections,replyTo,replyQuote,replyConversation:replyOrigin.conversation,replyTextOnly:replyOrigin.textOnly})
 },localSkills:botMode?localSkills:undefined,selectedSkills:botMode?selectedSkills:[],onPickSkill:botMode?attachLocalSkill:undefined,allowLocalAt:botMode&&surfaceVisible})
 const nativePickerZh=interfaceLanguage()==='zh-CN'
 useEffect(()=>{
  const intent=ui.replyIntent
  if(intent?.conversation!==conversation||topicId!=='all')return
  onClearEdit();editLookup.current=null
  setReplyTo(intent.source.id);setReplyQuote(intent.source.quote);setReplyOrigin({conversation:intent.source.conversation,textOnly:intent.textOnly})
  persistDraft({text,...attachments.current,mentions,replyTo:intent.source.id,replyQuote:intent.source.quote,replyConversation:intent.source.conversation,replyTextOnly:intent.textOnly})
  actions.setReplyIntent(null)
 },[ui.replyIntent,conversation,topicId])
 const uploads=useAttachmentUploads(conversation,(_conversation,path,kind)=>{const next={...attachments.current,[kind==='image'?'images':'files']:[...attachments.current[kind==='image'?'images':'files'],path]};attachments.current=next;setImages(next.images);setFiles(next.files);saveDraft(text,mentions)},images.length+files.length)
 editReady.current=!messageToEdit&&!sending&&!mentionMenu&&text===''&&!replyTo&&mentions!=='all'&&!mentions.length&&!images.length&&!files.length&&!uploads.jobs.length
 useLayoutEffect(()=>{cancelComposerRafs();setPlaybooksOpen(false);picker.close()},[scopeKey,cancelComposerRafs,picker.close])
 useEffect(()=>{if(!surfaceVisible||topicUnavailable||messageToEdit){cancelComposerRafs();setPlaybooksOpen(false);picker.close()}},[surfaceVisible,topicUnavailable,messageToEdit,cancelComposerRafs,picker.close])
 useLayoutEffect(()=>{
  if(!playbooksOpen){setPlaybookPos(null);return}
  const updatePos=()=>{
   const rect=playbookWrapRef.current?.getBoundingClientRect()
   if(!rect)return
   setPlaybookPos({left:Math.max(12,Math.min(rect.left,window.innerWidth-324)),bottom:Math.max(12,window.innerHeight-rect.top+8)})
  }
  updatePos()
  window.addEventListener('resize',updatePos)
  window.addEventListener('scroll',updatePos,true)
  return()=>{window.removeEventListener('resize',updatePos);window.removeEventListener('scroll',updatePos,true)}
 },[playbooksOpen])
 useEffect(()=>{
  if(!playbooksOpen&&!mentionMenu)return
  const closeAll=()=>{setPlaybooksOpen(false);picker.close()}
  if(!surfaceVisible||hasVisibleModalDialog()){closeAll();return}
  const onPointerDown=(event:PointerEvent)=>{
   const target=event.target as Node|null
   if(playbooksOpen&&!playbookWrapRef.current?.contains(target)&&!playbookMenuRef.current?.contains(target))setPlaybooksOpen(false)
   if(mentionMenu&&!composeBoxRef.current?.contains(target)&&!mentionTriggerRef.current?.contains(target))picker.close()
  }
  const onKeyDown=(event:KeyboardEvent)=>{
   if(event.key!=='Escape'||event.isComposing||event.keyCode===229)return
   if(!isSurfaceNodeActive(composeBoxRef.current)||hasVisibleModalDialog())return
   if(hasVisibleFloatingMenu())return
   if(playbooksOpen){
    event.preventDefault();event.stopPropagation();setPlaybooksOpen(false)
    playbookWrapRef.current?.querySelector<HTMLButtonElement>('[data-group-playbooks-trigger="true"]')?.focus({preventScroll:true})
    return
   }
   if(mentionMenu&&document.activeElement!==composer.current){
    event.preventDefault();event.stopPropagation();picker.close()
   }
  }
  const syncOverlay=()=>{if(hasVisibleModalDialog())closeAll()}
  const modalObserver=typeof MutationObserver!=='undefined'&&typeof document!=='undefined'?new MutationObserver(syncOverlay):null
  modalObserver?.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-modal','hidden','inert','style']})
  document.addEventListener('pointerdown',onPointerDown,true)
  window.addEventListener('keydown',onKeyDown,true)
  window.addEventListener('shell:overlay-open',closeAll)
  return()=>{
   modalObserver?.disconnect()
   document.removeEventListener('pointerdown',onPointerDown,true)
   window.removeEventListener('keydown',onKeyDown,true)
   window.removeEventListener('shell:overlay-open',closeAll)
  }
 },[playbooksOpen,mentionMenu,surfaceVisible,picker.close])
 useEffect(()=>()=>{cancelComposerRafs();editLookup.current=null;void actions.flushDrafts().catch(()=>{})},[actions,cancelComposerRafs])
 useLayoutEffect(()=>{if(!messageToEdit&&!sending&&restoreComposer.current){restoreComposer.current=false;composer.current?.focus({preventScroll:true})}},[messageToEdit,sending])
 useEffect(()=>{
  if(topicUnavailable||messageToEdit||blockedFocus||ui.library||ui.forward||ui.replyTarget)return
  if(hasVisibleModalDialog())return
  const el=composer.current
  if(!el||el.closest('[hidden]'))return
  el.focus({preventScroll:true})
 },[group.id,topicId])
 const attachFiles=(selected:File[])=>{if(topicUnavailable){setError('This topic is archived. Reopen it from Group info to reply.');return}try{uploads.add(selected)}catch(cause){setError((cause as Error).message)}}
 const handledAttachment=useRef('')
 useEffect(()=>{const request=ui.attachmentRequest;if(!request||request.conversation!==conversation||handledAttachment.current===request.id)return;handledAttachment.current=request.id;attachFiles(request.files);actions.setAttachmentRequest(previous=>previous?.id===request.id?null:previous)},[ui.attachmentRequest,conversation])
 const removeAttachment=(path:string)=>{const next={images:images.filter(value=>value!==path),files:files.filter(value=>value!==path)};attachments.current=next;setImages(next.images);setFiles(next.files);saveDraft(text,mentions)}
 const cancelGroupReply=()=>{setReplyTo(undefined);setReplyQuote(undefined);setReplyOrigin({});persistDraft({text,...attachments.current,mentions});composer.current?.focus({preventScroll:true})}
 const chooseReply=(message:ChatMessage,quote?:MessageQuote)=>{actions.setJump(null);setReplyTo(message.id);setReplyQuote(quote);setReplyOrigin({});saveDraft(text,mentions,message.id,quote??null,{});const el=composer.current;if(el&&isSurfaceNodeActive(el)&&!hasVisibleModalDialog())el.focus({preventScroll:true})}
 const openHandoff=(message:ChatMessage)=>{
  setPlaybooksOpen(false)
  chooseReply(message)
  if(handoffRafRef.current)cancelAnimationFrame(handoffRafRef.current)
  handoffRafRef.current=requestAnimationFrame(()=>{
   handoffRafRef.current=0
   const el=composer.current
   if(!surfaceVisibleRef.current||!el||!isSurfaceNodeActive(el)||hasVisibleModalDialog())return
   picker.openMenu()
  })
 }
 useImperativeHandle(ref,()=>({
  focus:(options?:FocusOptions)=>composer.current?.focus(options),
  setReply:chooseReply,
  handoff:openHandoff,
  attachFiles,
  hasPendingUploads:()=>uploads.pending,
 }))
 const changeText=(value:string)=>{const targets=mentionTargets(value,mentions,group.members);setText(value);setMentions(targets);saveDraft(value,targets)}
 const memberName=(id:string)=>group.members.find(member=>member.id===id)?.title??store.sessions.find(card=>card.id===id)?.title??uiText('Former member')
 const messageAuthor=(id:string)=>{const message=historyByIdRef.current.get(id);return message?.author.kind==='operator'?uiText('You'):message?.authorName}
 const editLatest=async()=>{
  if(!editReady.current||editLookup.current)return
  const own=[...historyRef.current].reverse().find(message=>!message.deletedAt&&message.author.kind==='operator'&&!meta.state.messages[messageKey(conversation,message.id)]?.hidden)
  if(own){editLookup.current=null;picker.close();onStartEdit(own);return}
  const ticket=Symbol();editLookup.current=ticket
  const current=()=>editLookup.current===ticket&&editReady.current&&composer.current?.value===''&&document.activeElement===composer.current
  try{const results=await api.call<MessengerResults>('messenger.search',{conversation,...topicQuery,author:'you',limit:1}),target=results.messages[0];if(!current()||!target)return;const page=await api.call<ChatHistory>('chat.history',{id:group.id,...topicQuery,around:target.id,limit:1}),message=page.messages.find(item=>item.id===target.id);if(current()&&message?.author.kind==='operator'){editLookup.current=null;picker.close();onStartEdit(message)}}
  catch(cause){if(current())setError((cause as Error).message)}finally{if(editLookup.current===ticket)editLookup.current=null}
 }
 const acceptSend=(attempt:GroupSend)=>{
  if(attempt.accepted)return
  attempt.accepted=true
  const clearing=actions.clearDraft(draftKey,attempt.draft.clientMessageId)
  const syncDraft=()=>{
   if(drafts[draftSlot]&&drafts[draftSlot].clientMessageId!==attempt.draft.clientMessageId)return
   const remaining=actions.getDraft(draftKey)
   if(remaining)drafts[draftSlot]={...remaining,mentions:remaining.mentions??[],clientMessageId:remaining.clientMessageId??crypto.randomUUID()};else delete drafts[draftSlot]
   setText(remaining?.text??'');setImages(remaining?.images??[]);setFiles(remaining?.files??[]);setMentions(remaining?.mentions??[]);setReplyTo(remaining?.replyTo);setReplyQuote(remaining?.replyQuote);setReplyOrigin({conversation:remaining?.replyConversation,textOnly:remaining?.replyTextOnly})
   setComposerSelections(remaining?.composerSelections??[])
  }
  syncDraft()
  void clearing.then(ok=>{if(pendingSend.current!==attempt)return;if(ok)syncDraft();else setError('Message was sent, but its draft could not be cleared.')})
  if(pendingSend.current===attempt){sendingRef.current=false;onSendingChange(false);restoreComposer.current=true;setSending(false);setSendingMode(null);setPreparing(false);setError('')}
 }
 useEffect(()=>{
  const attempt=pendingSend.current
  if(attempt&&!attempt.accepted&&historyRef.current.some(message=>message.author.kind==='operator'&&message.clientMessageId===attempt.draft.clientMessageId&&(!botMode||message.bot?.delivery==='accepted')))acceptSend(attempt)
 },[historyRef.current,botMode])
 const busyTargetState=useMemo(()=>{
  if(botMode||isBotChannel(group))return {busyCount:0,steerableCount:0}
  const mentionedOnly=groupMessagePolicy(group.details?.messagePolicy).userMessages==='mentioned'
  const replySource=replyTo&&!replyOrigin.conversation?historyByIdRef.current.get(replyTo):undefined
  const replyTarget=!mentionedOnly&&replySource?.author.kind==='agent'&&group.memberIds.includes(replySource.author.employeeId)?replySource.author.employeeId:undefined
  const explicit=mentions==='all'?group.memberIds:mentions
  const targetIds=mentions==='all'?group.memberIds:explicit.length>0?[...new Set([...explicit,...(replyTarget?[replyTarget]:[])])]:replyTarget?[replyTarget]:mentionedOnly?[]:group.memberIds
  const activeScopeTopic=topicId==='all'?(replySource?.topicId??'general'):topicId
  let busyCount=0,steerableCount=0
  for(const id of targetIds){
   const live=sessions.find(item=>(item.cardId??item.id)===id)
   const ctx=live?.currentTask?.chat
   if(live?.busy&&!live.acknowledging&&!live.currentTask?.runId&&ctx&&'groupId' in ctx&&ctx.groupId===group.id&&(ctx.topicId??'general')===activeScopeTopic&&!live.currentTask?.delegation?.groupNotice&&!live.currentTask?.delegation?.channelNotice){
    busyCount++
    if(ENGINE_DEFINITIONS[live.engine]?.capabilities.steer)steerableCount++
   }
  }
  return {busyCount,steerableCount}
 },[botMode,group,topicId,mentions,replyTo,replyOrigin.conversation,sessions])
 const send=async(mode:'enqueue'|'steer'='enqueue')=>{
  if(nativePicker.open&&(nativePicker.selectedSkill||nativePicker.selected)){if(nativePicker.selectedSkill)nativePicker.pickSkill(nativePicker.selectedSkill);else if(nativePicker.selected)nativePicker.pick(nativePicker.selected);return}
  if(topicUnavailable||!text.trim()&&!images.length&&!files.length||uploads.pending||(!botMode&&sendingRef.current)||crossReference.loading)return
  if(mode==='steer'&&(images.length||files.length||!text.trim()))return
  if(localQuoteChanged){setError(uiText('Selected text changed. Choose a new quote.'));return}
  if(replyOrigin.conversation&&!crossReference.reply){setError(uiText('Original message unavailable'));return}
  if(!botMode&&picker.active){setError('Choose a member from the mention menu before sending.');return}
  const outgoingSkills=botMode&&selectedSkills.length?[...selectedSkills]:undefined
  const draft=draftFor({text,images,files,mentions,replyTo,replyQuote,replyConversation:replyOrigin.conversation,replyTextOnly:replyOrigin.textOnly});drafts[draftSlot]=draft
  if(botMode){
   // 0ms optimistic send for Dot / Grok bots: show bubble & clear/refocus composer immediately!
   setError('');onSendStart()
   onOptimisticSend?.(draft)
   setText('');setImages([]);setFiles([]);setMentions([]);setComposerSelections([]);setSelectedSkills([]);setReplyTo(undefined);setReplyQuote(undefined);setReplyOrigin({})
   attachments.current={images:[],files:[]}
   if(drafts[draftSlot]?.clientMessageId===draft.clientMessageId)delete drafts[draftSlot]
   void actions.clearDraft(draftKey,draft.clientMessageId).catch(()=>{})
   requestAnimationFrame(()=>composer.current?.focus({preventScroll:true}))
   try{
    const message=await api.call<ChatMessage>('chat.send',{id:group.id,...topicQuery,...draft,text:draft.text.trim(),...(outgoingSkills?.length?{skillIds:outgoingSkills.map(s=>s.id||s.slug)}:{})})
    onOptimisticResult?.(draft.clientMessageId,message)
    if(drafts[draftSlot]?.clientMessageId===draft.clientMessageId)delete drafts[draftSlot]
    void actions.clearDraft(draftKey,draft.clientMessageId).catch(()=>{})
   }catch(cause){
    onOptimisticResult?.(draft.clientMessageId)
    const composerStillEmpty=!composer.current?.value && !attachments.current.images.length && !attachments.current.files.length
    if(composerStillEmpty){
     const restoredImages=draft.images??[],restoredFiles=draft.files??[],restoredSelections=draft.composerSelections??[]
     attachments.current={images:restoredImages,files:restoredFiles}
     setText(draft.text);setImages(restoredImages);setFiles(restoredFiles);setMentions(draft.mentions)
     setComposerSelections(restoredSelections);if(outgoingSkills?.length)setSelectedSkills(outgoingSkills);setReplyTo(draft.replyTo);setReplyQuote(draft.replyQuote)
     setReplyOrigin({conversation:draft.replyConversation,textOnly:draft.replyTextOnly})
     persistDraft({text:draft.text,images:restoredImages,files:restoredFiles,mentions:draft.mentions,composerSelections:restoredSelections,replyTo:draft.replyTo,replyQuote:draft.replyQuote,replyConversation:draft.replyConversation,replyTextOnly:draft.replyTextOnly})
    }
    setError((cause as Error).message)
   }
   return
  }
  sendingRef.current=true;onSendingChange(true);setSending(true);setSendingMode(mode==='steer'?'steer':'send');setPreparing(true);setError('');onSendStart()
  const attempt:GroupSend={draft,accepted:false};pendingSend.current=attempt
  let cancelMotion:(()=>void)|undefined
  try{
   await actions.prepareSend(draftKey,draft)
   if(pendingSend.current===attempt)setPreparing(false)
   cancelMotion=prepareMessageSend(draft.text)
   const message=await api.call<ChatMessage>('chat.send',{id:group.id,...topicQuery,...draft,text:draft.text.trim(),...(mode==='steer'?{mode:'steer'}:{})})
   cancelMotion=undefined;acceptSend(attempt)
  }catch(cause){if(!attempt.accepted){cancelMotion?.();setError((cause as Error).message)}}finally{if(pendingSend.current===attempt&&sendingRef.current){sendingRef.current=false;onSendingChange(false);restoreComposer.current=true;setSending(false);setSendingMode(null);setPreparing(false)}}
 }
 const term=picker.query
 const choices=[{id:'all',title:'All members'},...group.members].filter(member=>member.id==='all'?!term||'all'.includes(term)||uiText('All members').toLowerCase().includes(term):member.title.toLowerCase().includes(term))
 const selectMention=(id:string)=>{const next=picker.consume(id==='all'?'all':memberName(id)),value=mentionTargets(next,id==='all'?'all':mentions==='all'?[id]:[...new Set([...mentions,id])],group.members);setText(next);setMentions(value);saveDraft(next,value)}
 const applyPlaybook=(promptText:string,mentionAll=false)=>{
  const nextText=mentionAll?`@all ${promptText}`:promptText
  const nextMentions:string[]|'all'=mentionAll?'all':mentions
  setText(nextText);setMentions(nextMentions);saveDraft(nextText,nextMentions);setPlaybooksOpen(false)
  if(playbookFocusRafRef.current)cancelAnimationFrame(playbookFocusRafRef.current)
  playbookFocusRafRef.current=requestAnimationFrame(()=>{
   playbookFocusRafRef.current=0
   const el=composer.current
   if(surfaceVisibleRef.current&&el&&isSurfaceNodeActive(el)&&!hasVisibleModalDialog())el.focus({preventScroll:true})
  })
 }
 const isZh=interfaceLanguage()==='zh-CN'
 const playbooks=[
  {id:'roundtable',title:isZh?'多 Bot 圆桌辩论（三角色）':'Multi-Bot Roundtable (3 Roles)',desc:isZh?'乐观派分析师 + 红队审稿人 + 主编汇总员，一键收敛为行动清单':'Optimist Analyst + Red-Team Reviewer + Chief Editor',prompt:isZh?'请开启【多 Bot 圆桌研判】并按以下三个角色依次发言：\n1. 【乐观派分析师】：提炼最大机会、上行催化与核心论据；\n2. 【红队审稿人】：针锋相对指出逻辑盲区、反证与最大风险；\n3. 【主编汇总员】：收敛共识与关键分歧，输出 3 条可验证的今日可执行行动项。\n\n议题：':'Let’s run a 3-role roundtable discussion in order:\n1. Optimist Analyst: highlight the strongest opportunities, upside catalysts, and supporting evidence;\n2. Red-Team Reviewer: challenge blind spots, counter-evidence, and top risks;\n3. Chief Editor: synthesize consensus and key disagreements into 3 verifiable action items for today.\n\nTopic: ',mentionAll:true},
  {id:'brainstorm',title:uiText('Brainstorm @All'),desc:uiText('Ask every member for independent ideas & trade-offs'),prompt:isZh?'请各位结合各自专业视角，独立给出 3 条核心思路与关键权衡，避免重复彼此结论：':'Please share 3 independent ideas and key trade-offs from your own perspective without repeating each other: ',mentionAll:true},
  {id:'review',title:uiText('Parallel code review'),desc:uiText('Split architecture, security & test review across teammates'),prompt:isZh?'请各位并行评审当前改动：分别聚焦架构解耦、权限/安全边界与测试覆盖，列出必须修复的问题与建议。':'Please review the current changes in parallel—focusing on architecture, security/permission boundaries, and test coverage—and list must-fix issues and recommendations.',mentionAll:true},
  {id:'debate',title:uiText('Red-team debate'),desc:uiText('Challenge assumptions with pros, cons & risks'),prompt:isZh?'请针对该方案展开正反辩论：指出最容易被忽视的 2 个风险点、替代方案以及最低成本验证方式。':'Please debate this proposal from both sides: call out the 2 most overlooked risks, viable alternatives, and the lowest-cost way to validate.',mentionAll:true},
  {id:'synthesize',title:uiText('Synthesize decisions'),desc:uiText('Turn the discussion into crisp decisions & next actions'),prompt:isZh?'请将上述讨论收敛为：1）已达成结论；2）待确认分歧；3）可执行行动清单（含负责人）。':'Please synthesize the discussion above into: 1) Agreed decisions; 2) Open questions; 3) Actionable next steps with owners.',mentionAll:false},
 ]
 return <div className="group-composer" onDragOver={event=>{if(isOutboundImageDragActive())return;if([...event.dataTransfer.items].some(item=>item.kind==='file')){event.preventDefault();event.dataTransfer.dropEffect=messageToEdit?'none':'copy'}}} onDrop={event=>{if(isOutboundImageDragActive()){event.preventDefault();return}const selected=[...event.dataTransfer.files];if(selected.length){event.preventDefault();event.stopPropagation();if(!messageToEdit)attachFiles(selected)}}}>
  {floatingRail}
  {messageToEdit?<EditMessageComposer key={messageToEdit.id} groupId={group.id} message={messageToEdit} onCancel={()=>{restoreComposer.current=true;onCancelEdit()}} onSaved={updated=>{onSavedEdit(updated);restoreComposer.current=true}}/>:<>
  {(error||loadError||bottomReadErrorText)&&<p className="group-error" role="alert">{uiText(error||loadError||bottomReadErrorText)}{bottomReadErrorText&&<button type="button" onClick={()=>void onAcknowledgeBottom()}>{uiText('Retry')}</button>}</p>}
  {replyTo&&replyOrigin.conversation?<ReplyPreview reply={crossReference.reply} author={crossReference.reply?replyAuthor(crossReference.reply,'',names):uiText('Original message')} unavailable={crossReference.loading?uiText('Loading quoted message…'):crossReference.error?uiText(crossReference.error):undefined} onNavigate={crossReference.reply?()=>void actions.navigate({conversation:replyOrigin.conversation!,id:replyTo,quote:replyQuote},undefined,conversation):undefined} onElsewhere={crossReference.reply?()=>actions.setReplyTarget({conversation:replyOrigin.conversation!,id:replyTo,quote:replyQuote,text:crossReference.reply!.text,images:(crossReference.reply!.omittedImages??0)+(crossReference.reply!.omittedFiles??0)}):undefined} onCancel={cancelGroupReply}/>:replyTo&&<MotionStrip className="group-replying"><button className="group-reply-source" aria-label={uiText('Go to original message')} onClick={()=>actions.setJump({conversation,id:replyTo,quote:replyQuote})}><strong>{replyQuote?uiText("Quoting"):uiText("Replying to")} {messageAuthor(replyTo)??uiText("a message")}</strong><small role={localQuoteChanged?'alert':undefined}>{localQuoteChanged?uiText('Selected text changed. Choose a new quote.'):replyQuote?.text??localReplySource?.text}</small></button><button className="message-reply-elsewhere" aria-label={uiText('Reply in another conversation')} title={uiText('Reply in another conversation')} onClick={()=>actions.setReplyTarget({conversation,id:replyTo,quote:replyQuote,text:replyQuote?.text??historyByIdRef.current.get(replyTo)?.text??'',images:historyByIdRef.current.get(replyTo)?.attachments?.length??0})}><Icon name="arrow-swap"/></button><button aria-label={uiText("Cancel group reply")} onClick={cancelGroupReply}>×</button></MotionStrip>}
  <DraftFiles conversation={conversation} images={images} files={files} onRemove={removeAttachment}/><AttachmentTransfers uploads={uploads}/>
  {botMode&&(selectedSkills.length>0||composerSelections.length>0)&&<div className="chats-composer-chips-row"><ChatSkillChips skills={selectedSkills} isZh={nativePickerZh} onRemove={skill=>setSelectedSkills(prev=>{const next=prev.filter(s=>s.slug.toLowerCase()!==skill.slug.toLowerCase());persistDraft({text,...attachments.current,mentions,selectedSkills:next,replyTo,replyQuote,replyConversation:replyOrigin.conversation,replyTextOnly:replyOrigin.textOnly});return next})} onInspect={skill=>setSkillModal({mode:'browse',skillId:skill.id})}/><NativeComposerChips selections={composerSelections} isZh={nativePickerZh} providerLabel={botProviderLabel} groupMembers={botGroupMembers} onRemove={nativePicker.remove}/></div>}
  {!botMode&&groupMessagePolicy(group.details?.messagePolicy).userMessages==='mentioned'&&<div className="group-audience-note" role="status"><Icon name="lock"/>{uiText(mentions==='all'?'Visible to everyone':mentions.length?'{0} mentioned employees can read this':'Visible to you · @mention to share',[mentions.length])}</div>}
  <div ref={composeBoxRef} className="group-compose-box" aria-busy={sending}>
   <NativeComposerOptions picker={nativePicker} isZh={nativePickerZh} providerLabel={botProviderLabel} groupMembers={botGroupMembers} hasDraftToSave={botMode&&Boolean(text.replace(/(?:^|\s)@[^\s]*$/,'').trim())} onSaveDraftAsSkill={botMode?()=>{const clean=text.replace(/(?:^|\s)@[^\s]*$/,'').trim();setSkillModal({mode:'create',initialDraft:clean?{instructions:clean}:null})}:undefined} onOpenSkillModal={botMode?(mode=>setSkillModal({mode})):undefined}/>
   <input ref={attachmentInput} type="file" multiple hidden aria-label={uiText('Choose attachments')} onChange={event=>{const selected=[...event.target.files??[]];event.target.value='';attachFiles(selected)}}/><button className="message-attach" aria-label={uiText('Attach files')} title={uiText('Attach files')} disabled={sending||topicUnavailable} onClick={()=>attachmentInput.current?.click()}><Icon name="attach"/></button><VoiceRecorder conversation={conversation} disabled={sending||topicUnavailable} onRecorded={file=>uploads.add([file])}/>{(nativeTarget||botMode)&&<><button type="button" className="native-composer-trigger" data-open={nativePicker.open?'true':undefined} aria-label={nativePickerZh?'选择本地技能与应用':'Choose local skills and apps'} title={nativePickerZh?'选择本地 @Skill 与应用 (@)':'Choose local @Skills & apps (@)'} onClick={()=>nativePicker.openWith('@')}>@</button><span className="native-composer-divider" aria-hidden="true"/></>}
   {!botMode&&mentionMenu&&<div className="group-mention-menu" role="listbox" aria-label={uiText("Mention group members")}><div className="group-mention-options">{choices.map((member,index)=>{const card=member.id==='all'?undefined:store.sessions.find(item=>item.id===member.id);return <button role="option" aria-selected={index===mentionIndex} key={member.id} onMouseEnter={()=>setMentionIndex(index)} onMouseDown={event=>event.preventDefault()} onClick={()=>selectMention(member.id)}><span className={`group-mention-avatar${member.id==='all'?' is-all':''}`} aria-hidden="true">{card?<MessageListAvatar avatar={card.avatar??(card.engine==='codex'?'robot':'cat')} color={card.color} state="idle"/>:<Icon name={member.id==='all'?'organization':'person'}/>}</span><span className="group-mention-copy"><strong>{member.id==='all'?uiText('All members'):member.title}</strong><small>{member.id==='all'?uiText("{0} employees",[group.members.length]):card?(card.role||engineDefinition(card.engine).label):''}</small></span></button>})}{!choices.length&&<p>{uiText("No matching members.")}</p>}</div>{choices.length>0&&<div className="group-mention-footer" aria-hidden="true"><kbd>↑↓</kbd><kbd>↵</kbd><kbd>Esc</kbd></div>}</div>}
   <textarea ref={setComposerRef} {...picker.inputProps} onPaste={event=>{const selected=pastedFiles(event.clipboardData);if(selected.length){event.preventDefault();attachFiles(selected);return}const probe=shouldProbeNativeClipboardImage(event.clipboardData);if(probe.probe){const pastedText=probe.likelyFilenameOnly?event.clipboardData.getData('text/plain'):'';void readNativeClipboardImage().then(nativeImg=>{if(!nativeImg)return;attachFiles([nativeImg]);if(pastedText){const el=composer.current;const cur=el?.value??text;if(cur.endsWith(pastedText))changeText(cur.slice(0,-pastedText.length))}})}}} aria-label={uiText(isBotChannel(group)?"Channel message":"Group message")} placeholder={botMode?uiText("Message {0}…",[group.name]):isBotChannel(group)?uiText('Message the channel…'):uiText('Message the group…')} value={text} rows={1} disabled={preparing} readOnly={topicUnavailable} onChange={event=>{changeText(event.currentTarget.value);if(botMode)nativePicker.sync(event.currentTarget);else picker.sync(event.currentTarget)}} onSelect={botMode?event=>nativePicker.sync(event.currentTarget):picker.inputProps.onSelect} onKeyDown={event=>{if(event.nativeEvent.isComposing||event.keyCode===229)return;if(nativePicker.onKeyDown(event))return;if(!botMode&&mentionMenu&&['ArrowDown','ArrowUp','Enter','Tab','Escape'].includes(event.key)){event.preventDefault();event.stopPropagation();if(event.key==='Escape')picker.close();else if((event.key==='Enter'||event.key==='Tab')&&choices[mentionIndex])selectMention(choices[mentionIndex].id);else setMentionIndex(index=>(index+(event.key==='ArrowUp'?-1:1)+choices.length)%Math.max(1,choices.length));return}if(event.key==='Escape'&&replyTo){event.preventDefault();event.stopPropagation();cancelGroupReply();return}if(!botMode&&event.key==='ArrowUp'&&!event.altKey&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&editReady.current){event.preventDefault();void editLatest();return}if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();const steerShortcut=(event.metaKey||event.ctrlKey)&&!botMode&&busyTargetState.steerableCount>0&&Boolean(text.trim())&&!images.length&&!files.length;void send(steerShortcut?'steer':'enqueue')}}}/>
   {text.length>=240&&<span className="composer-char-counter" aria-hidden="true">{text.length.toLocaleString()}</span>}
   {!botMode&&busyTargetState.steerableCount>0&&Boolean(text.trim()||sendingMode==='steer')&&<button type="button" className="group-steer-btn" data-group-steer-send="true" aria-busy={sendingMode==='steer'} aria-label={uiText('Steer now')} title={images.length||files.length?uiText('Queue attachments as a separate task'):!text.trim()?uiText('Write instructions to add to the running task'):uiText('Append instructions directly into {0} active turn(s)',[busyTargetState.steerableCount])} disabled={sending||topicUnavailable||uploads.pending||crossReference.loading||localQuoteChanged||!!(replyOrigin.conversation&&!crossReference.reply)||!text.trim()||images.length>0||files.length>0} onClick={()=>void send('steer')}>{sendingMode==='steer'?<span className="spinner"/>:<Icon name="arrow-up-right"/>}<span>{uiText('Steer now')}</span></button>}
   <button className="group-send" aria-busy={sendingMode==='send'} aria-label={uiText(busyTargetState.busyCount>0?"Queue message":"Send group message")} title={uiText(busyTargetState.busyCount>0?"Queue after current turn · Enter to queue":"Send group message")} disabled={sending||topicUnavailable||uploads.pending||crossReference.loading||localQuoteChanged||!!(replyOrigin.conversation&&!crossReference.reply)||!text.trim()&&!images.length&&!files.length} onClick={()=>void send('enqueue')}>{sendingMode==='send'?<span className="spinner"/>:<Icon name="arrow-up"/>}</button>
  </div>
  <footer><ComposerTools input={composer} value={text} onChange={changeText} disabled={sending||topicUnavailable}/>{!botMode&&<span className="group-collaboration-tools"><span ref={playbookWrapRef} className="group-playbook-wrap"><button type="button" data-group-playbooks-trigger="true" aria-expanded={playbooksOpen} aria-label={uiText('Multi-Agent playbooks')} title={uiText('Multi-Agent playbooks')} disabled={sending||topicUnavailable} onClick={()=>setPlaybooksOpen(v=>!v)}><Icon name="book"/><span>{uiText('Templates')}</span></button>{playbooksOpen&&playbookPos&&createPortal(<div ref={playbookMenuRef} className="group-playbook-menu" data-group-playbooks-menu="true" role="menu" style={{position:'fixed',left:playbookPos.left,bottom:playbookPos.bottom,zIndex:220}}><div className="group-playbook-head">{uiText('Multi-Agent playbooks')}</div>{playbooks.map(pb=><button key={pb.id} type="button" role="menuitem" className="group-playbook-item" data-group-playbook={pb.id} onClick={()=>applyPlaybook(pb.prompt,pb.mentionAll)}><strong>{pb.title}</strong><small>{pb.desc}</small></button>)}</div>,document.body)}</span><button aria-label={uiText('Stickers')} title={uiText('Local stickers')} disabled={sending||topicUnavailable} onClick={()=>{setPlaybooksOpen(false);onOpenStickers()}}><Icon name="sticker"/><span>{uiText('Stickers')}</span></button><button aria-label={uiText('New poll')} title={uiText('New poll')} disabled={sending||topicUnavailable} onClick={()=>{setPlaybooksOpen(false);onOpenCardComposer('poll')}}><Icon name="graph"/><span>{uiText('Poll')}</span></button><button aria-label={uiText('New checklist')} title={uiText('New checklist')} disabled={sending||topicUnavailable} onClick={()=>{setPlaybooksOpen(false);onOpenCardComposer('checklist')}}><Icon name="checklist"/><span>{uiText('Checklist')}</span></button></span>}{!botMode&&<><button ref={mentionTriggerRef} className="group-mention-action" aria-label={uiText("Mention a member")} title={uiText("Mention a member")} onClick={()=>{setPlaybooksOpen(false);picker.toggle()}}><span className="group-mention-glyph" aria-hidden="true">@</span><span className="group-mention-label">{uiText("@ Mention")}</span></button><button className="group-mention-action" aria-label={uiText("@ All")} title={uiText("@ All")} onClick={()=>{setPlaybooksOpen(false);selectMention('all')}}><Icon name="organization"/><span className="group-mention-label">{uiText("@ All")}</span></button></>}</footer>
  {botMode&&skillModal&&<ChatsSkillModal theme={typeof document!=='undefined'&&(document.querySelector('.chats-view')?.getAttribute('data-theme')==='dark'||document.documentElement.getAttribute('data-theme')==='midnight'||document.documentElement.getAttribute('data-theme')==='dark')?'dark':'light'} isZh={nativePickerZh} skills={localSkills} initialMode={skillModal.mode} initialSkillId={skillModal.skillId} initialDraft={skillModal.initialDraft} onSave={saveSkill} onDelete={deleteSkill} onPickSkill={skill=>{attachLocalSkill(skill);requestAnimationFrame(()=>composer.current?.focus({preventScroll:true}))}} onClose={()=>setSkillModal(null)}/>}
  </>}
 </div>
}))

function GroupConversationBody({group,store,sessions,drafts,onBack,onPrivate,topicId,onTopic,botAdapter}:GroupConversationProps&{topicId:string;onTopic:(id:string)=>Promise<void>;botAdapter?:BotConversationAdapter}){
  useI18n()
 const bot=botAdapter?.bot,botMode=!!botAdapter,channelMode=isBotChannel(group)
 const thinkingMembers=useMemo(()=>bot?[]:group.members.flatMap(member=>{
  const session=sessions.find(item=>{
   const context=item.currentTask?.chat
   return (item.cardId??item.id)===member.id&&(item.busy||item.acknowledging)&&!item.approvals?.length&&context&&'groupId' in context&&context.groupId===group.id
  })
  const employee=session?store.sessions.find(card=>card.id===member.id&&!card.deleting):undefined
  return employee&&session?[{employee,session}]:[]
 }),[bot,group.id,group.members,sessions,store.sessions])
 const presenceEntries=useMemo(()=>thinkingMembers.map(({employee,session})=>({id:employee.id,title:employee.title,employee,...resolveSessionPresence(session)})),[thinkingMembers])
 const [accessOpen,setAccessOpen]=useState(false),[appearanceOpen,setAppearanceOpen]=useState(false)

 const actions=useMessengerActions()!,meta=useMessengerMeta()!,ui=useMessengerUI()!,selectionSlice=useMessengerSelection()
 const conversation=conversationKey('group',group.id)
 const draftKey=groupDraftKey(conversation,topicId),draftSlot=draftKey===conversation?group.id:draftKey,topicQuery=topicId==='all'?{}:{topicId}
 const scopeKey=group.id+':'+topicId
 const savedReading=useMemo(()=>readingPosition(draftKey),[draftKey])
 const anchorId=!savedReading?.following?savedReading?.messageId:undefined
 const initialCached=readGroupCache(scopeKey)
 const initialHasAnchor=!!initialCached&&(!anchorId||initialCached.messages.some(m=>m.id===anchorId))
 const [stickersOpen,setStickersOpen]=useState(false),[threadId,setThreadId]=useState<string|null>(null),[groupInfoOpen,setGroupInfoOpen]=useState<'overview'|'topics'|null>(null),[topics,setTopics]=useState<(GroupTopic&{unread?:boolean})[]>(()=>readTopicCache(group.id)??[]),[cardComposer,setCardComposer]=useState<'poll'|'checklist'|null>(null)
 const [peekEmployeeId,setPeekEmployeeId]=useState<string|null>(null)
 const [filterOpen,setFilterOpen]=useState(false)
 const [messageFilter,setMessageFilter]=useState<'all'|'decisions'|'blockers'|'media'>('all')
 const [memberFilter,setMemberFilter]=useState<string|null>(null)
 const topicUnavailable=!!topics.find(topic=>topic.id===topicId)?.archived
 const scopeReadSequence=Math.max(group.readSequence,topicId==='all'?0:group.topicRead?.[topicId]??0)
 const scopeUnread=topicId==='all'?group.unread:(group.topicIncoming?.[topicId]??(topicId==='general'?group.lastIncomingSequence:0))>scopeReadSequence
 const [returnToMessage,setReturnToMessage]=useState<string|undefined>(undefined)
 const [unreadAfter,setUnreadAfter]=useState<number|null>(()=>(initialCached?.unreadAfter??null)),positioned=useRef(!!savedReading)
 const prependAnchor=useRef<{id:string;top:number}|null>(null)
 const [search,setSearch]=useState(false),[awayFromLatest,setAwayFromLatest]=useState(false),[unseenBelow,setUnseenBelow]=useState(0)
 const unseenAnchor=useRef<string|undefined>(initialCached?.messages.at(-1)?.id)
 const [messageToEdit,setMessageToEdit]=useState<ChatMessage|null>(null),[withdrawTarget,setWithdrawTarget]=useState<ChatMessage|null>(null),[withdrawBusy,setWithdrawBusy]=useState(false),[sendingBusy,setSendingBusy]=useState(false)
 const [history,setHistory]=useState<ChatMessage[]>(()=>initialCached?.messages??[]),[before,setBefore]=useState<number|null>(()=>initialCached?.nextBefore??null),[loading,setLoading]=useState(()=>!initialHasAnchor),[loadError,setLoadError]=useState(''),[editing,setEditing]=useState(false),[older,setOlder]=useState(false)
 const [optimisticMessages,setOptimisticMessages]=useState<ChatMessage[]>([])
 const [liveBotStream,setLiveBotStream]=useState<{thinking?:boolean;text:string;status?:string;liveState?:'thinking'|'searching'|'working'|'streaming';messageId?:string;activeAgentId?:string;authorName?:string;activity?:string}|null>(null)
 const [settledBotOutgoingId,setSettledBotOutgoingId]=useState<string|null>(null)
 const [botGraceTick,setBotGraceTick]=useState(0)
 const latestBotOutgoingIdRef=useRef<string|null>(null)
 const beforeRef=useRef(before);beforeRef.current=before
 const unreadAfterRef=useRef(unreadAfter);unreadAfterRef.current=unreadAfter
 const loadedHistory=useRef(history),readOrder=useRef(0),messageReadOrder=useRef(new Map<string,number>());loadedHistory.current=history
 const scopeEpochRef=useRef(0),prevScopeRef=useRef(scopeKey),prevGroupIdRef=useRef(group.id)
 const follow=useRef(savedReading?.following??true),scrollTarget=useRef<number|null>(null),sendingRef=useRef(false),loadedInitial=useRef(initialHasAnchor)
 const viewport=useRef<MessageViewportHandle|null>(null),transcript=useRef<HTMLDivElement>(null),composerHandle=useRef<GroupComposerHandle|null>(null),composerProxy=useRef<HTMLTextAreaElement|null>(null)
 const setJump=actions.setJump
 const activeJumpHighlightRef=useRef<{target:NonNullable<typeof ui.jump>;cancel:()=>void}|null>(null)
 const {visible:surfaceVisible,activationEpoch:surfaceActivationEpoch}=useMessageSurfaceState(transcript),[jumpRetryTick,setJumpRetryTick]=useState(0)
 useLayoutEffect(()=>()=>{
  activeJumpHighlightRef.current?.cancel()
  activeJumpHighlightRef.current=null
  setJump(current=>current?.conversation===conversation?null:current)
 },[conversation,setJump])
 useEffect(()=>{
  if(!surfaceVisible){
   if(activeJumpHighlightRef.current){
    const landedTarget=activeJumpHighlightRef.current.target
    activeJumpHighlightRef.current.cancel()
    activeJumpHighlightRef.current=null
    setJump(current=>current===landedTarget?null:current)
   }
   setPeekEmployeeId(null);setThreadId(null);setStickersOpen(false);setCardComposer(null);setGroupInfoOpen(null);setEditing(false);setAppearanceOpen(false);setAccessOpen(false);setFilterOpen(false);setWithdrawTarget(null)
  }
 },[surfaceVisible,setJump])
 useChatTargetJump(conversation,transcript)
 if(prevGroupIdRef.current!==group.id){
  prevGroupIdRef.current=group.id
  setTopics(readTopicCache(group.id)??[])
  setPeekEmployeeId(null);setFilterOpen(false);setMessageFilter('all');setMemberFilter(null)
 }
 if(prevScopeRef.current!==scopeKey){
  prevScopeRef.current=scopeKey
  const cached=readGroupCache(scopeKey)
  const hasAnchor=!!cached&&(!anchorId||cached.messages.some(m=>m.id===anchorId))
  loadedInitial.current=hasAnchor
  readOrder.current++
  messageReadOrder.current.clear()
  positioned.current=!!savedReading
  follow.current=savedReading?.following??true
  scrollTarget.current=null
  prependAnchor.current=null
  unseenAnchor.current=cached?.messages.at(-1)?.id
  sendingRef.current=false
  const nextMsgs=cached?.messages??[],nextBefore=cached?.nextBefore??null,nextUnreadAfter=cached?.unreadAfter??null
  loadedHistory.current=nextMsgs
  beforeRef.current=nextBefore;unreadAfterRef.current=nextUnreadAfter
  setHistory(nextMsgs);setBefore(nextBefore);setLoading(!hasAnchor);setUnreadAfter(nextUnreadAfter)
  setOptimisticMessages([]);setLiveBotStream(null);setSettledBotOutgoingId(null)
  setAwayFromLatest(false);setUnseenBelow(0);setSearch(false);setFilterOpen(false);setThreadId(null);setGroupInfoOpen(null);setCardComposer(null);setMessageToEdit(null);setWithdrawTarget(null);setReturnToMessage(undefined);setLoadError('');setOlder(false);setSendingBusy(false)
 }
 const namesRef=useRef<Record<string,string>>({})
 const names=useMemo(()=>{const next=Object.fromEntries(store.sessions.map(card=>[card.id,card.title]));const retained=retainEqual(namesRef.current,next);namesRef.current=retained;return retained},[store.sessions])
 const historyById=useMemo(()=>new Map(history.map(message=>[message.id,message])),[history])
 const historyByIdRef=useRef(historyById);historyByIdRef.current=historyById
 const historyRef=useRef(history);historyRef.current=history
 const mergeHistory=useCallback((messages:ChatMessage[],order:number,cacheScope?:string,cacheBefore?:number|null,cacheUnreadAfter?:number|null)=>{
  setHistory(previous=>{
   const map=new Map(previous.map(message=>[message.id,message]))
   for(const message of messages){
    if((messageReadOrder.current.get(message.id)??0)>order||(message.editRevision??0)<(map.get(message.id)?.editRevision??0))continue
    messageReadOrder.current.set(message.id,order);map.set(message.id,message)
   }
   const next=[...map.values()].sort((a,b)=>a.sequence-b.sequence)
   if(cacheScope)writeGroupCache(cacheScope,{messages:next,nextBefore:cacheBefore??null,unreadAfter:cacheUnreadAfter??null})
   return next
  })
 },[])
 useMessageChrome(transcript,draftKey,true,()=>follow.current,()=>{follow.current=false},top=>{scrollTarget.current=top})
 const filterActive=!botMode&&(messageFilter!=='all'||!!memberFilter)
 const combinedHistory=useMemo(()=>{
  if(!optimisticMessages.length)return history
  const confirmedClientIds=new Set(history.map(m=>m.clientMessageId).filter(Boolean))
  const pending=optimisticMessages.filter(m=>!m.clientMessageId||!confirmedClientIds.has(m.clientMessageId))
  return pending.length?[...history,...pending]:history
 },[history,optimisticMessages])
 const displayedHistory=useMemo(()=>{
  if(!filterActive)return combinedHistory
  return combinedHistory.filter(message=>{
   if(memberFilter){
    if(memberFilter==='operator'){if(message.author.kind!=='operator')return false}
    else if(message.author.kind!=='agent'||message.author.employeeId!==memberFilter)return false
   }
   if(messageFilter==='all')return true
   if(messageFilter==='decisions'){
    return message.kind==='decision'||message.kind==='result'||message.kind==='summary'||!!message.pollId||!!message.checklistId||(message.visualCards?.length??0)>0||(message.author.kind==='agent'&&message.text.trim().length>0)||/决策|结论|总结|方案|完成|通过|decision|summary|conclusion|approved/i.test(message.text)
   }
   if(messageFilter==='blockers'){
    return message.kind==='blocker'||message.kind==='question'||!!message.questionId||!!message.deliveries?.some(d=>d.status==='failed'||d.status==='interrupted')||/[?？]|阻塞|失败|报错|风险|需要确认|blocker|error|failed|stuck/i.test(message.text)
   }
   if(messageFilter==='media'){
    return (message.attachments?.length??0)>0||(message.visualCards?.length??0)>0||!!message.pollId||!!message.checklistId||!!message.questionId
   }
   return true
  })
 },[combinedHistory,filterActive,messageFilter,memberFilter])
 const reading=useReadingPosition({identity:draftKey,initial:savedReading,ready:surfaceVisible&&!loading,items:history,root:transcript,viewport,skip:ui.jump?.conversation===conversation,onRestore:following=>{positioned.current=true;follow.current=following;const el=transcript.current;setAwayFromLatest(!following&&!!el&&el.scrollHeight-el.clientHeight-el.scrollTop>80)}})
 useEffect(()=>{const el=transcript.current;if(!el)return;const observer=new ResizeObserver(()=>{if(follow.current)viewport.current?.scrollToEnd();setAwayFromLatest(el.scrollHeight-el.clientHeight-el.scrollTop>80)});observer.observe(el);return()=>observer.disconnect()},[group.id,topicId])
 const conversationJump=ui.jump?.conversation===conversation?ui.jump:undefined
 const jumpInHistory=!!conversationJump&&history.some(message=>message.id===conversationJump.id)
 const jumpLoaded=!!conversationJump&&displayedHistory.some(message=>message.id===conversationJump.id)
 const interruptGroupJump=useCallback(()=>{
  positioned.current=true
  viewport.current?.cancelNavigation()
  activeJumpHighlightRef.current?.cancel()
  activeJumpHighlightRef.current=null
  setJump(current=>current?.conversation===conversation?null:current)
 },[setJump,conversation])
 useLayoutEffect(()=>{
  const target=conversationJump
  if(!target){
   activeJumpHighlightRef.current?.cancel()
   activeJumpHighlightRef.current=null
   return
  }
  if(!surfaceVisible)return
  if(!isSurfaceNodeActive(transcript.current)){
   let frame=0,cancelled=false,attempts=0
   const retry=()=>{
    if(cancelled)return
    if(isSurfaceNodeActive(transcript.current)){setJumpRetryTick(tick=>tick+1);return}
    if(++attempts<20)frame=requestAnimationFrame(retry)
   }
   frame=requestAnimationFrame(retry)
   return()=>{cancelled=true;if(frame)cancelAnimationFrame(frame)}
  }
  if(activeJumpHighlightRef.current?.target===target)return
  if(activeJumpHighlightRef.current){
   activeJumpHighlightRef.current.cancel()
   activeJumpHighlightRef.current=null
  }
  if(jumpInHistory&&!jumpLoaded&&(messageFilter!=='all'||memberFilter!==null)){
   setMessageFilter('all')
   setMemberFilter(null)
   return
  }
  if(!jumpInHistory){
   if(loading)return
   if(!before){
    setJump(current=>current===target?null:current)
    return
   }
  }
  const controller=new AbortController()
  follow.current=false
  void (async()=>{
   if(!jumpInHistory){
    const order=++readOrder.current,page=await api.call<ChatHistory>('chat.history',{id:group.id,...topicQuery,before,limit:100})
    if(controller.signal.aborted)return
    mergeHistory(page.messages,order,scopeKey,page.nextBefore,unreadAfterRef.current)
    beforeRef.current=page.nextBefore
    setBefore(page.nextBefore)
    if(!page.nextBefore&&!page.messages.some(message=>message.id===target.id)){
     setJump(current=>current===target?null:current)
    }
    return
   }
   if(!jumpLoaded)return
   const el=await viewport.current?.scrollToMessage(target.id,{block:'center',signal:controller.signal})
   if(controller.signal.aborted)return
   if(!el){
    setJump(current=>current===target?null:current)
    return
   }
   setReturnToMessage(target.returnTo);el.dataset.messageJump='true';el.dataset.replyHighlight='true'
   const source=loadedHistory.current.find(message=>message.id===target.id);const clearQuote=target.quote&&source?highlightQuote(el,source.text,target.quote):()=>{}
   scrollTarget.current=transcript.current?.scrollTop??null
   const cleanupDom=()=>{clearQuote();delete el.dataset.messageJump;delete el.dataset.replyHighlight}
   const timer=setTimeout(()=>{
    cleanupDom()
    if(activeJumpHighlightRef.current?.target===target)activeJumpHighlightRef.current=null
    setJump(current=>current===target?null:current)
   },2400)
   activeJumpHighlightRef.current={
    target,
    cancel:()=>{clearTimeout(timer);cleanupDom()},
   }
  })().catch(cause=>{if(!controller.signal.aborted){setLoadError((cause as Error).message);setJump(current=>current===target?null:current)}})
  return()=>{controller.abort()}
 },[conversationJump,jumpInHistory,jumpLoaded,loading,messageFilter,memberFilter,group.id,topicId,before,conversation,surfaceVisible,surfaceActivationEpoch,jumpRetryTick,setJump])
 const memberName=useCallback((id:string)=>group.members.find(member=>member.id===id)?.title??store.sessions.find(card=>card.id===id)?.title??uiText('Former member'),[group.members,store.sessions])
 const withdrawals=useRef(new Set<string>())
 const withdraw=useCallback(async(message:ChatMessage)=>{
  if(withdrawals.current.has(message.id))return
  withdrawals.current.add(message.id);setLoadError('')
  try{await api.call('chat.message-trash',{id:group.id,messages:[{id:message.id,expectedRevision:message.editRevision??0}]})}
  catch(cause){
   try{const order=++readOrder.current,page=await api.call<ChatHistory>('chat.history',{id:group.id,...topicQuery,around:message.id,limit:1});mergeHistory(page.messages,order,scopeKey,beforeRef.current,unreadAfterRef.current);if(!page.messages.find(item=>item.id===message.id)?.deletedAt)throw cause}
   catch{setLoadError((cause as Error).message);return}
  }finally{withdrawals.current.delete(message.id)}
  setMessageToEdit(current=>current?.id===message.id?null:current)
 },[group.id,topicId,scopeKey,mergeHistory])
 const confirmWithdraw=useCallback(async()=>{
  if(!withdrawTarget||withdrawBusy)return
  setWithdrawBusy(true)
  try{
   await withdraw(withdrawTarget)
   setWithdrawTarget(null)
  }finally{
   setWithdrawBusy(false)
  }
 },[withdrawTarget,withdrawBusy,withdraw])
 const selectTopic=async(id:string)=>{if(composerHandle.current?.hasPendingUploads())throw Error('Wait for attachments to finish uploading before switching topics.');if(id!==topicId&&activeJumpHighlightRef.current)interruptGroupJump();await onTopic(id)}
 useEffect(()=>{
  const myScope=scopeKey,myGroupId=group.id,myTopic=topicId,myTopicQuery=myTopic==='all'?{}:{topicId:myTopic}
  const myEpoch=++scopeEpochRef.current
  let alive=true,timer:ReturnType<typeof setTimeout>|undefined,messageTimer:ReturnType<typeof setTimeout>|undefined
  const changed=new Set<string>()
  const isCurrent=()=>alive&&scopeEpochRef.current===myEpoch
  const refreshChanged=createRefreshQueue(async()=>{
   if(!isCurrent())return
   const ids=[...changed];changed.clear()
   await Promise.all(ids.map(async id=>{
    const order=messageReadOrder.current.get(id)!
    try{
     const page=await api.call<ChatHistory>('chat.history',{id:myGroupId,...myTopicQuery,around:id,limit:1})
     if(isCurrent())mergeHistory(page.messages,order,myScope,beforeRef.current,unreadAfterRef.current)
    }catch(cause){if(isCurrent()&&messageReadOrder.current.get(id)===order)setLoadError((cause as Error).message)}
   }))
  })
  const hasGroupUnreadMeta=typeof group.unread==='boolean'&&typeof group.readSequence==='number'
  const derivedUnreadAfter=scopeUnread?scopeReadSequence:null
  const refresh=createRefreshQueue(async()=>{
   if(!isCurrent())return
   try{
    const order=++readOrder.current
    const needMeta=!loadedInitial.current&&!hasGroupUnreadMeta
    const [page,reading]=await Promise.all([
     api.call<ChatHistory>('chat.history',{id:myGroupId,...myTopicQuery,...(!loadedInitial.current&&!savedReading?.following&&savedReading?.messageId?{around:savedReading.messageId}:{}),limit:100}).catch(cause=>{
      if(!loadedInitial.current&&savedReading?.messageId&&cause.message==='Unknown group message')return api.call<ChatHistory>('chat.history',{id:myGroupId,...myTopicQuery,limit:100})
      throw cause
     }),
     needMeta?api.call<ChatGroupView>('chat.get',{id:myGroupId,...myTopicQuery}):Promise.resolve(null),
    ])
    if(!isCurrent())return
    const nextUnreadAfter=loadedInitial.current?unreadAfterRef.current:(reading?(reading.unread?reading.readSequence:null):derivedUnreadAfter)
    const nextBefore=loadedInitial.current?beforeRef.current:page.nextBefore
    mergeHistory(page.messages,order,myScope,nextBefore,nextUnreadAfter)
    if(!loadedInitial.current){
     beforeRef.current=page.nextBefore
     unreadAfterRef.current=nextUnreadAfter
     setBefore(page.nextBefore)
     setUnreadAfter(nextUnreadAfter)
     loadedInitial.current=true
    }
    setLoadError('')
   }catch(cause){if(isCurrent())setLoadError((cause as Error).message)}
   finally{if(isCurrent())setLoading(false)}
  })
  void refresh()
  const off=api.onEvent(event=>{
   if(event.channel==='client:connected'){void refresh();return}
   if(event.channel!=='chat:changed'||event.payload.id!==myGroupId)return
   const evTopic=(event.payload as {topicId?:string}).topicId
   if(evTopic&&myTopic!=='all'&&evTopic!==myTopic)return
   const id=event.payload.kind==='published'?undefined:event.payload.editedMessageId??event.payload.messageId
   if(id){if(!loadedHistory.current.some(message=>message.id===id))return;messageReadOrder.current.set(id,++readOrder.current);changed.add(id);if(!messageTimer)messageTimer=setTimeout(()=>{messageTimer=undefined;void refreshChanged()},35);return}
   if(!timer)timer=setTimeout(()=>{timer=undefined;void refresh()},35)
  })
  return()=>{alive=false;scopeEpochRef.current++;off();clearTimeout(timer);clearTimeout(messageTimer)}
 },[group.id,topicId])
 useEffect(()=>{
  if(!botMode)return
  const myGroupId=group.id
  return api.onEvent(event=>{
   if(event.channel!=='bot:stream')return
   const payload=event.payload as {botId?:string;kind?:string;text?:string;messageId?:string;status?:string;error?:string;activeAgentId?:string;authorName?:string;activity?:string}
   if(!payload||payload.botId!==myGroupId)return
   const isActiveStatus=payload.kind==='thinking'||(payload.kind==='status'&&(payload.status==='thinking'||payload.status==='searching'||payload.status==='working'||payload.status==='streaming'))
   if(isActiveStatus){
    const nextLiveState=(payload.status==='searching'||payload.status==='working'||payload.status==='streaming'||payload.status==='thinking')?payload.status:undefined
    // Never latch outgoing user messageId or transport connection statuses (`connected` / `reconnecting`) as thinking.
    setLiveBotStream(prev=>({thinking:payload.status!=='streaming',text:prev?.text??'',status:payload.activity||payload.status,liveState:nextLiveState??prev?.liveState,messageId:prev?.messageId,activeAgentId:payload.activeAgentId??prev?.activeAgentId,authorName:payload.authorName??prev?.authorName,activity:payload.activity!==undefined?payload.activity:(prev?.thinking?prev.activity:undefined)}))
   }else if(payload.kind==='delta'){
    setLiveBotStream(prev=>({thinking:false,text:(prev?.text??'')+(payload.text??''),status:payload.status,liveState:'streaming',messageId:payload.messageId??prev?.messageId,activeAgentId:payload.activeAgentId??prev?.activeAgentId,authorName:payload.authorName??prev?.authorName,activity:payload.activity??prev?.activity}))
   }else if(payload.kind==='message'){
    setLiveBotStream({thinking:false,text:payload.text??'',status:payload.status,liveState:'streaming',messageId:payload.messageId,activeAgentId:payload.activeAgentId,authorName:payload.authorName})
   }else if(payload.kind==='done'||payload.kind==='error'){
    setLiveBotStream(null)
    if(latestBotOutgoingIdRef.current)setSettledBotOutgoingId(latestBotOutgoingIdRef.current)
   }
  })
 },[botMode,group.id])
 // Native replies carry no outgoing delivery marker; employee messages sent through Aexus do not.
 const isBotReply=useCallback((message:ChatMessage)=>!!botMode&&!message.bot?.delivery&&(!!message.bot?.remoteId||message.author.kind==='agent'&&message.author.employeeId===group.id),[botMode,group.id])
 useEffect(()=>{
  if(!liveBotStream?.messageId)return
  if(history.some(m=>isBotReply(m)&&(m.id===liveBotStream.messageId||m.bot?.remoteId===liveBotStream.messageId))){
   setLiveBotStream(null)
  }
 },[history,liveBotStream?.messageId,isBotReply])
 const firstUnread=unreadAfter===null?undefined:history.find(message=>message.sequence>Math.max(unreadAfter,scopeReadSequence)&&message.author.kind==='agent'&&!meta.state.messages[messageKey(conversation,message.id)]?.hidden)?.id
 useEffect(()=>{if(loadedInitial.current&&unreadAfter===null&&group.unread&&!follow.current){unreadAfterRef.current=group.readSequence;setUnreadAfter(group.readSequence)}},[group.unread,group.lastIncomingSequence,group.readSequence,unreadAfter])
 useLayoutEffect(()=>{
  if(!surfaceVisible||loading||positioned.current||!history.length)return
  if(!firstUnread||conversationJump){positioned.current=true;reading.remember();return}
  const controller=new AbortController();follow.current=false
  void viewport.current?.scrollToMessage(firstUnread,{block:'start',signal:controller.signal}).then(row=>{const el=transcript.current;if(controller.signal.aborted||!row||!el)return;const marker=(row.closest('.group-message-row')??row).previousElementSibling;if(marker?.matches('[data-unread-boundary]')){const box=el.getBoundingClientRect(),style=getComputedStyle(el),scale=box.height/el.offsetHeight||1;el.scrollTop+=(marker.getBoundingClientRect().top-box.top)/scale-(parseFloat(style.paddingTop)||0)-14}scrollTarget.current=el.scrollTop;positioned.current=true;setAwayFromLatest(el.scrollHeight-el.clientHeight-el.scrollTop>80);reading.remember()})
  return()=>controller.abort()
 },[surfaceVisible,loading,firstUnread,!!history.length,conversationJump])
 useLayoutEffect(()=>{const el=transcript.current;if(!el||!surfaceVisible)return;if(follow.current&&!conversationJump)viewport.current?.scrollToEnd();setAwayFromLatest(el.scrollHeight-el.clientHeight-el.scrollTop>80)},[combinedHistory,liveBotStream?.text,loading,surfaceVisible,conversationJump])
 useEffect(()=>{
  const lastId=history.at(-1)?.id
  if(!awayFromLatest){unseenAnchor.current=lastId;setUnseenBelow(0);return}
  const prevId=unseenAnchor.current
  if(lastId&&prevId&&lastId!==prevId){
   const idx=history.findIndex(message=>message.id===prevId)
   if(idx>=0){const added=history.slice(idx+1).filter(message=>!message.deletedAt).length;if(added>0)setUnseenBelow(count=>count+added)}
   unseenAnchor.current=lastId
  }else if(lastId&&!prevId){unseenAnchor.current=lastId}
 },[awayFromLatest,history])
 const bubbleGroups=useMemo(()=>messageGroups(combinedHistory.map(message=>({id:message.id,author:(message.author.kind==='agent'?(botMode&&bot?.kind==='group'?(message.bot?.authorAgentId||message.authorName||message.author.employeeId):message.author.employeeId):'operator')+':'+message.kind,time:message.createdAt,breakBefore:message.id===firstUnread,break:!!message.deletedAt||!!meta.state.messages[messageKey(conversation,message.id)]?.hidden||!!message.replyTo}))),[combinedHistory,meta.state.messages,conversation,firstUnread,botMode,bot?.kind])
 const motionItems=useMemo(()=>history.map(message=>({id:message.id,outgoing:message.author.kind==='operator',text:message.text})),[history])
 const markLatestRead=async(passive=false)=>{const last=loadedHistory.current.at(-1);if(last){const result=await api.call<{acknowledged:boolean}>('chat.acknowledge',{id:group.id,...topicQuery,messageId:last.id});if(!result.acknowledged){if(passive)return;throw Error(uiText('Activate this window before marking messages as read.'))}}if(!await actions.conversations([conversation],{unread:false}) )throw Error(uiText('Could not update the unread reminder. Try again.'));unreadAfterRef.current=null;setUnreadAfter(null)}
 const bottomReadError=useReadAtBottom(transcript,group.id+':'+topicId,!loading&&!reading.restoring&&!threadId&&!groupInfoOpen&&!editing&&!search&&!ui.library&&!ui.forward&&!conversationJump&&!!(scopeUnread||meta.state.conversations[conversation]?.unread),markLatestRead)
 const prepareMessageSend=useMessageMotion({conversation,ready:!loading,items:motionItems,transcript,composer:composerProxy,following:()=>follow.current})
 const galleryImages=useMemo(()=>history.filter(message=>!message.deletedAt&&!meta.state.messages[messageKey(conversation,message.id)]?.hidden).flatMap(message=>messageGalleryItems({group:group.id,messageId:message.id},(message.attachments??[]).filter(file=>file.kind==='image').map(file=>file.path),message.text,Object.fromEntries((message.attachments??[]).filter(file=>file.kind==='image').map(file=>[file.path,file.name])),message.layout)),[history,group.id,meta.state.messages])
 const galleryValue=useMemo(()=>({images:galleryImages,history:{conversation}}),[galleryImages,conversation])
 const searchItems=useMemo(()=>history.map(message=>({id:message.id,text:message.text,images:message.attachments?.map(file=>file.path)})),[history])
 const newest=history.at(-1)
 const hasGeneratingBotReply=Boolean(botMode&&combinedHistory.some(message=>isBotReply(message)&&message.bot?.generating))
 const botActiveFromBinding=Boolean(botMode&&bot?.liveState&&bot.liveState!=='idle'&&bot?.issue?.code!=='GROK_BOT_TURN_FAILURE_CODE_USAGE_LIMIT')
 const latestBotOutgoing=useMemo(()=>{
  if(!botMode)return undefined
  return [...combinedHistory].reverse().find(message=>!isBotReply(message)&&(message.author.kind==='operator'||message.author.kind==='agent'))
 },[botMode,combinedHistory,isBotReply])
 latestBotOutgoingIdRef.current=latestBotOutgoing?.id??null
 const botGraceWindowMs=bot?.provider==='grok'&&bot?.transport!=='chrome_extension'?12_000:60_000
 const pendingLocalBotOutgoing=useMemo(()=>{
  void botGraceTick
  if(!botMode||bot?.issue?.code==='GROK_BOT_TURN_FAILURE_CODE_USAGE_LIMIT')return null
  const outgoing=latestBotOutgoing
  if(!outgoing||outgoing.bot?.failure||outgoing.bot?.stoppedAt||settledBotOutgoingId===outgoing.id)return null
  const delivery=outgoing.bot?.delivery
  if(delivery!=='sending'&&delivery!=='accepted')return null
  const answered=combinedHistory.some(message=>isBotReply(message)&&(outgoing.bot?.turnId&&message.bot?.turnId?message.bot.turnId===outgoing.bot.turnId:message.sequence>outgoing.sequence))
  if(answered)return null
  if(delivery==='sending')return {outgoing,expiresAt:null as number|null}
  // Never infer active thinking from remotely-imported historical prompts or stale accepted messages when live status is idle.
  if(outgoing.clientMessageId?.startsWith('remote:'))return null
  const expiresAt=outgoing.createdAt+botGraceWindowMs
  if(Date.now()>=expiresAt)return null
  return {outgoing,expiresAt}
 },[botMode,bot?.issue?.code,latestBotOutgoing,settledBotOutgoingId,combinedHistory,isBotReply,botGraceWindowMs,botGraceTick])
 useEffect(()=>{
  const expiresAt=pendingLocalBotOutgoing?.expiresAt
  if(!expiresAt)return
  const remaining=Math.max(50,expiresAt-Date.now()+20)
  const timer=setTimeout(()=>setBotGraceTick(v=>v+1),remaining)
  return()=>clearTimeout(timer)
 },[pendingLocalBotOutgoing?.outgoing.id,pendingLocalBotOutgoing?.expiresAt])
 const botWaiting=Boolean(liveBotStream?.thinking||liveBotStream?.text||hasGeneratingBotReply||botActiveFromBinding||pendingLocalBotOutgoing)
 useVisibleReceipt(transcript,newest&&scopeUnread?{key:group.id+':'+topicId+':'+newest.id,selector:`[data-group-read="${newest.id}"]`,command:'chat.acknowledge',args:{id:group.id,...topicQuery,messageId:newest.id}}:undefined,meta.ready&&!reading.restoring&&!threadId&&!groupInfoOpen&&!editing&&!ui.library,group.id+':'+topicId)
 // Prefixes can move out of the old first row; retain its visible message after measurements settle.
 useLayoutEffect(()=>{
  const anchor=prependAnchor.current,el=transcript.current;if(!anchor||!el)return
  let frame=requestAnimationFrame(()=>{frame=requestAnimationFrame(()=>{
   prependAnchor.current=null
   const row=Array.from(el.querySelectorAll<HTMLElement>('[data-chat-item]')).find(row=>row.dataset.chatItem===anchor.id)
   if(row){const box=el.getBoundingClientRect(),scale=box.height/parseFloat(getComputedStyle(el).height)||1;el.scrollTop+=(row.getBoundingClientRect().top-box.top)/scale-anchor.top;scrollTarget.current=el.scrollTop}
  })});return()=>cancelAnimationFrame(frame)
 },[history])
 const loadOlder=useCallback(async()=>{if(!before||older)return;setOlder(true);const el=transcript.current,top=el?.scrollTop??0,height=el?.scrollHeight??0;follow.current=false;try{const order=++readOrder.current,page=await api.call<ChatHistory>('chat.history',{id:group.id,...topicQuery,before,limit:100});if(el&&viewport.current?.managed){const box=el.getBoundingClientRect(),scale=box.height/parseFloat(getComputedStyle(el).height)||1,row=Array.from(el.querySelectorAll<HTMLElement>('[data-chat-item]')).find(row=>row.getBoundingClientRect().bottom>box.top);if(row)prependAnchor.current={id:row.dataset.chatItem!,top:(row.getBoundingClientRect().top-box.top)/scale}}mergeHistory(page.messages,order,scopeKey,page.nextBefore,unreadAfterRef.current);beforeRef.current=page.nextBefore;setBefore(page.nextBefore);setLoadError('');if(!viewport.current?.managed)requestAnimationFrame(()=>{if(el)el.scrollTop=top+el.scrollHeight-height})}catch(cause){setLoadError((cause as Error).message)}finally{setOlder(false)}},[before,older,group.id,topicId,scopeKey,mergeHistory])
 const handleLoadOlder=useCallback(()=>{void loadOlder()},[loadOlder])
 useEffect(()=>{
  if(botMode)return
  let active=true
  const myGroupId=group.id
  const refresh=createRefreshQueue(async()=>{
   const value=await api.call<GroupTopic[]>('chat.topic-list',{id:myGroupId,includeArchived:true})
   if(active){writeTopicCache(myGroupId,value);setTopics(value)}
  })
  void refresh().catch(cause=>{if(active)setLoadError(cause.message)})
  const off=api.onEvent(event=>{if(event.channel==='chat:changed'&&event.payload.id===myGroupId)void refresh().catch(cause=>{if(active)setLoadError(cause.message)})})
  return()=>{active=false;off()}
 },[group.id,botMode])
 const groupDrop=useChatFileDrop({enabled:!channelMode&&!messageToEdit&&!topicUnavailable,onDropFiles:selected=>composerHandle.current?.attachFiles(selected)})
 const handleUnhide=useCallback((id:string)=>{void actions.message(conversation,id,{hidden:false})},[actions,conversation])
 const handleToggleSelection=useCallback((id:string)=>{selectionSlice?.toggleSelection?.(conversation,id)},[selectionSlice,conversation])
 const handleNavigateReply=useCallback((reply:NonNullable<ChatMessage['reply']>,messageId:string)=>{void actions.navigate({conversation:reply.conversation!,id:reply.id,quote:reply.quote},{conversation,id:messageId})},[actions,conversation])
 const handleJumpReply=useCallback((message:ChatMessage)=>{actions.setJump({conversation,id:message.replyTo!,returnTo:message.id,quote:message.replyQuote})},[actions,conversation])
 const handleChooseReply=useCallback((message:ChatMessage)=>{composerHandle.current?.setReply(message)},[])
 const handleRetryDeliveries=useCallback(async(messageId:string,employeeIds:string[])=>{const result=await api.call<{message:ChatMessage;retriedEmployeeIds:string[];skippedEmployeeIds:string[]}>('chat.retry',{id:group.id,messageId,employeeIds});mergeHistory([result.message],++readOrder.current,scopeKey,beforeRef.current,unreadAfterRef.current);if(!result.retriedEmployeeIds.length&&result.skippedEmployeeIds.length)throw Error(uiText('Some deliveries may have already started. Open their private conversations before sending again.'))},[group.id,scopeKey,mergeHistory])
 const handleReassignDelivery=useCallback(async(messageId:string,fromEmployeeId:string,toEmployeeId:string)=>{const result=await api.call<{message:ChatMessage;fromEmployeeId:string;toEmployeeId:string}>('chat.reassign',{id:group.id,messageId,fromEmployeeId,toEmployeeId});mergeHistory([result.message],++readOrder.current,scopeKey,beforeRef.current,unreadAfterRef.current)},[group.id,scopeKey,mergeHistory])
 const handleSteerDeliveries=useCallback(async(messageId:string,employeeIds?:string[])=>{const result=await api.call<{message:ChatMessage;steeredEmployeeIds:string[];skippedEmployeeIds:string[];skipped:{employeeId:string;reason:string}[]}>('chat.steer',{id:group.id,messageId,...(employeeIds?.length?{employeeIds}:{})});mergeHistory([result.message],++readOrder.current,scopeKey,beforeRef.current,unreadAfterRef.current);return result},[group.id,scopeKey,mergeHistory])
 const handleInterruptAll=useCallback(async()=>{const targets=thinkingMembers.map(entry=>entry.session);if(!targets.length)return;await Promise.allSettled(targets.map(session=>api.call('session.interrupt',{id:session.id,expectedMessageId:session.currentTask?.messageId})));emitAmbientFeedback({icon:'primitive-square',tone:'info',label:uiText('Interrupted {0} active turn(s)',[targets.length])})},[thinkingMembers])
 const resolveGroupMessageAuthor=useCallback((message:ChatMessage)=>message.author.kind==='operator'?uiText('You'):botMode?(botAdapter?.resolveAuthorName?.(bot!,{authorAgentId:message.bot?.authorAgentId,authorName:message.authorName})??(bot!.kind==='private'?group.name:message.authorName)):memberName(message.author.employeeId),[botMode,bot,botAdapter,group.name,memberName])
 const quoteMessages=useMemo(()=>history.map(message=>({id:message.id,source:message.text,authorName:resolveGroupMessageAuthor(message)})),[history,resolveGroupMessageAuthor])
 const handleHandoff=useCallback((message:ChatMessage)=>{composerHandle.current?.handoff(message)},[])
 const deliveryMembersRef=useRef<DeliveryMemberInfo[]>([])
 const deliveryMembers=useMemo<DeliveryMemberInfo[]>(()=>{const next=group.members.map(member=>{const card=store.sessions.find(item=>item.id===member.id&&!item.deleting);const live=sessions.find(item=>(item.cardId??item.id)===member.id);const ctx=live?.currentTask?.chat;const canSteer=Boolean(live?.busy&&!live.acknowledging&&!live.currentTask?.runId&&ENGINE_DEFINITIONS[live.engine]?.capabilities.steer&&ctx&&'groupId' in ctx&&ctx.groupId===group.id&&!live.currentTask?.delegation?.groupNotice&&!live.currentTask?.delegation?.channelNotice);const steerTopicId=canSteer&&ctx&&'groupId' in ctx?(ctx.topicId??'general'):undefined;return {id:member.id,title:card?.title??member.title,color:card?.color,ready:card?employeeReady(card):false,busy:!!(live?.busy||live?.acknowledging),canSteer,steerTopicId}});const retained=retainEqual(deliveryMembersRef.current,next);deliveryMembersRef.current=retained;return retained},[group.id,group.members,store.sessions,sessions])
 const handlePeekRowEmployee=useCallback((id:string)=>setPeekEmployeeId(id),[])
 const handleQuote=useCallback((id:string,quote:MessageQuote)=>{const message=historyByIdRef.current.get(id);if(!message)return;if(channelMode){actions.setReplyTarget({conversation,id,quote,text:quote.text||message.text,images:message.attachments?.length??0});return}composerHandle.current?.setReply(message,quote)},[actions,channelMode,conversation])
 const handleSendStart=useCallback(()=>{follow.current=true;viewport.current?.scrollToEnd()},[])
 const handleOptimisticSend=useCallback((draft:GroupDraft)=>{
  const lastSeq=loadedHistory.current.at(-1)?.sequence??0
  const now=Date.now()
  const optimistic:ChatMessage={
   id:`optimistic:${draft.clientMessageId}`,
   sequence:lastSeq+0.5,
   kind:'message',
   author:{kind:'operator'},
   authorName:uiText('You'),
   text:draft.text.trim(),
   mentions:[],
   deliveries:[],
   fingerprint:draft.clientMessageId,
   createdAt:now,
   clientMessageId:draft.clientMessageId,
   bot:{delivery:'sending',remoteId:'',revision:'0'},
  }
  setOptimisticMessages(prev=>[...prev,optimistic])
  requestAnimationFrame(()=>{if(follow.current)viewport.current?.scrollToEnd()})
 },[group.id])
 const handleOptimisticResult=useCallback((clientMessageId:string,message?:ChatMessage)=>{
  if(message){
   mergeHistory([message],++readOrder.current,scopeKey,beforeRef.current,unreadAfterRef.current)
  }
  setOptimisticMessages(prev=>prev.filter(item=>item.clientMessageId!==clientMessageId))
 },[mergeHistory,scopeKey])
 const handleSavedEdit=useCallback((updated:ChatMessage)=>{
  setHistory(previous=>{
   const next=previous.map(message=>message.id===updated.id&&(message.editRevision??0)<=(updated.editRevision??0)?updated:message)
   writeGroupCache(scopeKey,{messages:next,nextBefore:beforeRef.current,unreadAfter:unreadAfterRef.current})
   return next
  })
  setMessageToEdit(null)
 },[scopeKey])
 const selecting=selectionSlice?.selection?.conversation===conversation
 useEffect(()=>{
  if(!filterOpen||filterActive)return
  const closeFilter=()=>setFilterOpen(false)
  const onKeyDown=(event:KeyboardEvent)=>{
   if(event.key!=='Escape'||event.isComposing||event.keyCode===229)return
   if(!isSurfaceNodeActive(transcript.current)||hasVisibleModalDialog()||search||selecting)return
   if(hasVisibleFloatingMenu()||document.querySelector('[data-group-playbooks-menu="true"], .group-mention-menu'))return
   event.preventDefault();event.stopPropagation();setFilterOpen(false)
  }
  window.addEventListener('keydown',onKeyDown)
  window.addEventListener('shell:overlay-open',closeFilter)
  return()=>{window.removeEventListener('keydown',onKeyDown);window.removeEventListener('shell:overlay-open',closeFilter)}
 },[filterOpen,filterActive,search,selecting])
 const selectedIds=useMemo(()=>selecting?new Set(selectionSlice?.selection?.ids??[]):new Set<string>(),[selecting,selectionSlice?.selection?.ids])
 const hasLiveBotReply=Boolean(botMode&&(liveBotStream?.text||hasGeneratingBotReply))
 const showFloatingRail=botWaiting||ui.navigationReturn?.viewing===conversation||!!returnToMessage||history.length>0||awayFromLatest
 const floatingRailNode=showFloatingRail?<div className="composer-floating-rail" onPointerDownCapture={event=>handleTelegramRipplePointerDown(event,'.message-jump-latest, .live-presence-pill')} onClickCapture={event=>handleTelegramRippleClick(event,'.message-jump-latest, .live-presence-pill')}>
  {botWaiting&&bot&&botAdapter?(
   <>
    {!hasLiveBotReply&&botAdapter.renderPresence(bot,{activeAgentId:liveBotStream?.activeAgentId||bot.activeGroupMemberId,authorName:liveBotStream?.authorName,activity:liveBotStream?.activity??bot.liveActivity,liveState:liveBotStream?.liveState??bot.liveState})}
    <button
     type="button"
     className="message-jump-latest bot-stop-btn"
     data-bot-stop-generating="true"
     onClick={()=>{setLiveBotStream(null);if(latestBotOutgoingIdRef.current)setSettledBotOutgoingId(latestBotOutgoingIdRef.current);void api.call('bot.stop',{id:group.id}).catch(()=>{})}}
    >
     <Icon name="debug-stop"/>
     <span>{interfaceLanguage()==='zh-CN'?'停止生成':'Stop'}</span>
    </button>
   </>
  ):null}
  {ui.navigationReturn?.viewing===conversation?<button className="message-jump-latest message-return-reply" onClick={()=>void actions.navigate(ui.navigationReturn!.from,undefined,conversation)}><Icon name="arrow-left"/> {uiText('Back to reply')}</button>:returnToMessage?<button className="message-jump-latest message-return-reply" onClick={()=>{actions.setJump({conversation,id:returnToMessage});setReturnToMessage(undefined)}}><Icon name="arrow-left"/> {uiText('Back to reply')}</button>:<button className="message-jump-latest" data-visible={awayFromLatest?'true':'false'} aria-hidden={!awayFromLatest||undefined} tabIndex={awayFromLatest?0:-1} disabled={!awayFromLatest} data-has-unread={unseenBelow>0?'true':undefined} onClick={()=>{follow.current=true;viewport.current?.scrollToEnd(motionAllowed()?{behavior:'smooth'}:undefined);setAwayFromLatest(false);setUnseenBelow(0);void bottomReadError.acknowledge()}}><Icon name="arrow-down"/><span>{uiText("Latest messages")}</span>{unseenBelow>0&&<span className="message-jump-badge" aria-hidden="true">{unseenBelow>99?'99+':unseenBelow}</span>}</button>}
 </div>:null
 const activeBotSpeakerId=liveBotStream?.activeAgentId||bot?.activeGroupMemberId
 const activeBotAvatarState:'idle'|'working'|'responding'=hasLiveBotReply?'responding':(botWaiting||bot?.liveState==='thinking'||bot?.liveState==='searching'||bot?.liveState==='working')?'working':bot?.liveState==='streaming'?'responding':'idle'
 const renderBotAuthorAvatar=useMemo(()=>bot&&botAdapter?(opts?:{authorAgentId?:string;authorName?:string;state?:'idle'|'working'|'responding'})=>botAdapter.renderAuthorAvatar(bot,opts):undefined,[bot,botAdapter])
 const renderGroupOrBotAvatar=useCallback((large=false)=>botAdapter?botAdapter.renderGroupAvatar(group,store,large,{state:activeBotAvatarState,activeMemberId:activeBotSpeakerId}):<GroupAvatar group={group} store={store} large={large}/>,[botAdapter,group,store,activeBotAvatarState,activeBotSpeakerId])

 return <div className={`group-conversation${channelMode?' is-bot-channel':''}`} data-group-id={group.id} data-chat-kind={botMode?'bot':channelMode?'channel':'group'} data-dragging={groupDrop.dragging?'true':undefined} style={!botMode?{'--group-accent':GROUP_COLORS[groupDetails(group.details,group.id).color]} as CSSProperties:undefined} {...groupDrop.dropProps}>
  <ChatDropOverlay active={groupDrop.dragging} targetName={group.name}/>
  <FloatingScrollDate scrollRef={transcript} active={!loading&&history.length>0}/>
  <header className="message-thread-header" onPointerDownCapture={event=>handleTelegramRipplePointerDown(event,'.message-thread-actions > button')} onClickCapture={event=>handleTelegramRippleClick(event,'.message-thread-actions > button')}><button className="message-back" aria-label={uiText("Back to conversations")} onClick={onBack}><Icon name="arrow-left"/></button>{botAdapter?botAdapter.renderHeaderAvatar(botWaiting||activeBotAvatarState!=='idle',()=>setAppearanceOpen(true),renderGroupOrBotAvatar(false),activeBotSpeakerId,activeBotAvatarState):<button className="group-header-profile" aria-label={uiText(channelMode?'Channel info':'Group info')} title={uiText(channelMode?'Channel info':'Group info')} onClick={()=>setGroupInfoOpen('overview')}><GroupAvatar group={group} store={store}/></button>}<button className="group-title" title={botMode?(bot!.kind==='group'?(interfaceLanguage()==='zh-CN'?'点击管理 Grok 群组成员与设置':'Click to manage Grok group members & settings'):undefined):channelMode?uiText(group.details?.messagePolicy?.employeeMessages==='everyone'?'Channel · Publishers post independently and can read each other’s published messages':'Channel · Publishers post independently without seeing each other’s messages'):uiText(group.details?.messagePolicy?.employeeMessages==='user-and-author'||group.details?.messagePolicy?.userMessages==='mentioned'?'This group uses advanced message visibility':"Everyone receives every message. Replies and mentions identify the main participants; public replies are optional.")} onClick={()=>{if(botMode){if(bot!.kind==='group'&&(botAdapter?.onManageMembers||botAdapter?.onManageNative))(botAdapter.onManageMembers??botAdapter.onManageNative)!();else setAccessOpen(true)}else setGroupInfoOpen('overview')}}><strong>{group.name}</strong><small>{botAdapter?botAdapter.renderHeaderSubtitle(bot!):<><span className="group-header-meta">{channelMode?`${uiText('Channel')} · ${uiText(group.members.length===1?"{0} publisher":"{0} publishers",[group.members.length])}`:uiText(group.members.length===1?"{0} member":"{0} members",[group.members.length])}{group.ownerId&&<> · {uiText(channelMode?"Channel owner":"Group owner")}: {store.sessions.find(card=>card.id===group.ownerId)?.title??"—"}</>}</span>{thinkingMembers.length>0&&<span className="group-header-live"><i aria-hidden="true"/>{thinkingMembers.length===1?uiText('{0} is thinking',[thinkingMembers[0].employee.title]):uiText('{0} thinking',[thinkingMembers.length])}</span>}</>}</small></button><div className="message-thread-actions">{botAdapter?.onManageMembers&&<button type="button" className="chats-toolbar-btn dot-grok-group-members-btn" data-grok-group-members="true" aria-label={interfaceLanguage()==='zh-CN'?'管理群组成员':'Manage group members'} title={interfaceLanguage()==='zh-CN'?'添加或移除 Grok 群组成员':'Add or remove Grok group members'} onClick={botAdapter.onManageMembers}><Icon name="organization"/><span>{interfaceLanguage()==='zh-CN'?'成员':'Members'}</span></button>}{botAdapter?.onToggleWebview&&<button type="button" className={`chats-toolbar-btn dot-grok-webview-btn${botAdapter.webviewOpen?' is-active':''}`} aria-pressed={botAdapter.webviewOpen} title={interfaceLanguage()==='zh-CN'?'切换内置官方网页端视图':'Toggle embedded official web view'} onClick={botAdapter.onToggleWebview}><Icon name="globe"/><span>{interfaceLanguage()==='zh-CN'?'网页端':'Web'}</span></button>}{botAdapter?.onManageNative&&<button aria-label={uiText('Native bot settings')} title={uiText('Native bot settings')} onClick={botAdapter.onManageNative}><Icon name="settings-gear"/></button>}{!botMode&&<button type="button" data-group-filter-toggle="true" aria-pressed={filterOpen||filterActive} aria-label={uiText('Filter messages')} title={uiText('Filter messages')} onClick={()=>setFilterOpen(v=>!v)}><Icon name="filter"/></button>}<button data-message-search-trigger aria-label={uiText("Search conversation")} title={uiText("Search conversation · {0} F",[isClientMac()?'⌘':uiText("Ctrl")])} aria-expanded={search} onClick={()=>setSearch(!search)}><Icon name="search"/></button><button aria-label={uiText("Group shared content")} title={uiText("Shared media, files and links")} onClick={()=>actions.setLibrary({conversation,filter:'files'})}><Icon name="file-text"/></button>{botMode?<button aria-label={uiText('Authorized people')} title={uiText('Employee access permissions')} aria-expanded={accessOpen} aria-haspopup="dialog" onClick={()=>setAccessOpen(true)}><Icon name="person"/></button>:<button type="button" className="group-manage" aria-label={uiText(channelMode?"Manage channel":"Manage group")} title={uiText(channelMode?"Channel settings":"Group settings")} aria-expanded={editing} aria-haspopup="dialog" onClick={()=>setEditing(true)}><Icon name="settings-gear"/></button>}</div></header>
  {!botMode&&presenceEntries.length>0&&<GroupLiveSituationBar entries={presenceEntries} peekEmployeeId={peekEmployeeId} onPeekEmployee={id=>setPeekEmployeeId(current=>current===id?null:id)} onInterruptAll={handleInterruptAll}/>}
  {!botMode&&(filterOpen||filterActive)&&<div className="group-filter-bar" data-group-filter-bar="true" role="toolbar" aria-label={uiText('Filter messages')}>
   {([['all','All'],['decisions','Decisions & results'],['blockers','Blockers & questions'],['media','Cards & files']] as const).map(([key,label])=><button key={key} type="button" className={`group-filter-chip${messageFilter===key?' is-active':''}`} data-group-filter-chip={key} onClick={()=>setMessageFilter(key)}>{uiText(label)}</button>)}
   {group.members.length>0&&<span className="group-filter-divider" aria-hidden="true"/>}
   {group.members.slice(0,6).map(member=><button key={member.id} type="button" className={`group-filter-chip${memberFilter===member.id?' is-active':''}`} data-group-filter-member={member.id} onClick={()=>setMemberFilter(cur=>cur===member.id?null:member.id)}>{member.title}</button>)}
   {filterActive&&<span className="group-filter-count">{uiText('Showing {0} of {1} messages',[displayedHistory.length,history.length])}</span>}
   {filterActive&&<button type="button" className="group-filter-chip" data-group-filter-clear="true" onClick={()=>{setMessageFilter('all');setMemberFilter(null)}}>{uiText('Clear filter')}</button>}
  </div>}
  {!botMode&&<PendingQuestions conversation={conversation}/>}
  <MessageSelectionBar conversation={conversation} messages={searchItems}/>
  <PinnedMessages conversation={conversation}/>
  <SavedMessages conversation={conversation}/>
  {!botMode&&(group.details?.topicsEnabled||topicId!=='all')&&<nav className="group-topic-bar" aria-label={uiText('Group topics')} onPointerDownCapture={event=>handleTelegramRipplePointerDown(event,'.group-topic-bar > button')} onClickCapture={event=>handleTelegramRippleClick(event,'.group-topic-bar > button')}><button aria-pressed={topicId==='all'} onClick={()=>void selectTopic('all').catch(cause=>setLoadError(cause.message))}><Icon name="list-unordered"/>{uiText('All topics')}</button>{topics.filter(topic=>!topic.archived||topic.id===topicId).map(topic=><button key={topic.id} aria-label={topic.id==='general'&&topic.name==='General'?uiText('General'):topic.name} aria-pressed={topicId===topic.id} style={{'--topic-color':GROUP_COLORS[topic.color]} as CSSProperties} onClick={()=>void selectTopic(topic.id).catch(cause=>setLoadError(cause.message))}><span>{topic.icon}</span>{topic.id==='general'&&topic.name==='General'?uiText('General'):topic.name}{topic.closed&&<Icon name="lock"/>}{topic.unread&&<i aria-label={uiText('Unread')}/>}</button>)}<button className="group-topic-manage" type="button" aria-label={uiText('Manage topics')} title={uiText('Manage topics')} onClick={()=>setGroupInfoOpen('topics')}><Icon name="add"/></button></nav>}
  {topicUnavailable&&<div className="group-context-note"><Icon name="lock"/><span>{uiText('This topic is archived. Reopen it from Group info to reply.')}</span><button onClick={()=>setGroupInfoOpen('overview')}>{uiText('Group info')}</button></div>}
  {botAdapter?botAdapter.renderBanner(bot!):null}
  {botAdapter?.webviewOpen && botAdapter.renderWebview ? botAdapter.renderWebview(editing||!!groupInfoOpen||stickersOpen||!!cardComposer||accessOpen||appearanceOpen||!!threadId||search||!!peekEmployeeId||!!withdrawTarget||!!ui.library||!!ui.forward||!!ui.replyTarget) : null}
  <div style={{ display: botAdapter?.webviewOpen && botAdapter.renderWebview ? 'none' : 'contents' }}>
  <ConversationSearch key={scopeKey} topicId={topicId!=='all'?topicId:undefined} conversation={conversation} open={search} onOpen={setSearch} items={searchItems} transcript={transcript} onReveal={async(id,signal)=>{follow.current=false;return await viewport.current?.scrollToMessage(id,{block:'center',signal})??null}} onNavigate={gap=>{follow.current=gap<5;if(gap<5)scrollTarget.current=transcript.current?.scrollTop??null;setAwayFromLatest(gap>80)}}/>
  <MessageGalleryContext.Provider value={galleryValue}><div className="group-transcript" data-reading-key={draftKey} aria-busy={loading||reading.restoring} ref={transcript} tabIndex={0} onPointerDown={event=>{if((event.target as Element|null)?.closest('button, a, input, textarea, select, [role="button"], .message-actions, .message-annotations, .message-photo, .group-reply-link, .group-thread-link'))return;follow.current=false;interruptGroupJump()}} onTouchStart={()=>{follow.current=false;interruptGroupJump()}} onKeyDown={event=>{if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key)&&!(event.target as Element).closest('input,textarea,[contenteditable=true]')){if(['ArrowUp','PageUp','Home'].includes(event.key))follow.current=false;else if(event.key==='End')follow.current=true;interruptGroupJump()}}} aria-label={uiText('Group messages')} onScroll={event=>{const el=event.currentTarget;const gap=el.scrollHeight-el.clientHeight-el.scrollTop;if(!reading.restoring&&!conversationJump&&positioned.current&&Math.abs(el.scrollTop-(scrollTarget.current??-Infinity))>1)follow.current=gap<5;if(gap<5&&follow.current)scrollTarget.current=el.scrollTop;setAwayFromLatest(!follow.current&&gap>80);reading.remember()}} onWheel={event=>{interruptGroupJump();if(event.deltaY<0)follow.current=false}}>
   {before&&<button className="group-load-older" disabled={older} onClick={()=>void loadOlder()}>{older?uiText("Loading…"):uiText("Load earlier messages")}</button>}
   {!combinedHistory.length&&!liveBotStream&&<div className="group-empty">{renderGroupOrBotAvatar(true)}<h2>{loading?uiText("Loading conversation…"):uiText("Welcome to {0}",[group.name])}</h2><p>{botMode?uiText('No messages yet. Send a message to start.'):channelMode?uiText(group.details?.messagePolicy?.employeeMessages==='everyone'?'Channel · Publishers post independently and can read each other’s published messages':'Channel · Publishers post independently without seeing each other’s messages'):<>{uiText("Share an update, ask a question, or mention a teammate.")}<br/>{uiText("Everyone stays informed. Reply or @mention to address someone.")}</>}</p></div>}
   {combinedHistory.length>0&&filterActive&&!displayedHistory.length&&<div className="group-filter-empty"><p>{uiText('No matching messages')}</p><button type="button" className="group-filter-chip is-active" onClick={()=>{setMessageFilter('all');setMemberFilter(null)}}>{uiText('Clear filter')}</button></div>}
   <MessageViewport key={scopeKey} items={displayedHistory} scrollRef={transcript} apiRef={viewport} renderAllBelow={24} following={()=>follow.current} onProgrammaticScroll={top=>{scrollTarget.current=top;const el=transcript.current;if(el)setAwayFromLatest(!follow.current&&el.scrollHeight-el.clientHeight-el.scrollTop>80);reading.remember()}} renderItem={(message,index)=>{
    const msgHidden=!!meta.state.messages[messageKey(conversation,message.id)]?.hidden
    const showDate=!index||new Date(displayedHistory[index-1].createdAt).toDateString()!==new Date(message.createdAt).toDateString()
    const replyTargetMessage=message.replyTo?historyById.get(message.replyTo):undefined
    return <GroupMessageRow
     key={message.id}
     message={message}
     group={group}
     store={store}
     conversation={conversation}
     botMode={botMode}
     bot={bot}
     botAuthorName={botMode&&bot?(botAdapter?.resolveAuthorName?.(bot,{authorAgentId:message.bot?.authorAgentId,authorName:message.authorName})??(bot.kind==='private'?group.name:message.authorName)):undefined}
     renderBotAuthorAvatar={renderBotAuthorAvatar}
     renderBotRowNotice={botAdapter?.renderRowNotice}
     isBotReplyFlag={botMode?isBotReply(message):message.author.kind==='agent'}
     bubbleGroup={bubbleGroups.get(message.id)}
     hidden={msgHidden}
     selecting={!!selecting}
     selected={selectedIds.has(message.id)}
     isNewest={message.id===newest?.id}
     showDate={showDate}
     isFirstUnread={message.id===firstUnread}
     hasEarlierUnread={before!==null&&unreadAfter!==null&&!!history[0]&&history[0].sequence>unreadAfter+1}
     older={older}
     replyTargetMessage={replyTargetMessage}
     names={names}
     profile={meta.state.profile}
     canEdit={!channelMode&&!sendingBusy&&!messageToEdit}
     canReply={!channelMode&&!messageToEdit}
     onLoadOlder={handleLoadOlder}
     onUnhide={handleUnhide}
     onToggleSelection={handleToggleSelection}
     onNavigateReply={handleNavigateReply}
     onJumpReply={handleJumpReply}
     onOpenThread={setThreadId}
     onWithdraw={setWithdrawTarget}
     onChooseReply={handleChooseReply}
     onStartEdit={setMessageToEdit}
     onPrivate={onPrivate}
     onPeekEmployee={handlePeekRowEmployee}
     deliveryMembers={deliveryMembers}
     memberName={memberName}
     onRetryDeliveries={handleRetryDeliveries}
     onReassignDelivery={handleReassignDelivery}
     onSteerDeliveries={!botMode?handleSteerDeliveries:undefined}
     onHandoff={botMode||channelMode?undefined:handleHandoff}
    />
   }}/>
   {botMode&&liveBotStream&&liveBotStream.text&&(
    <div className="group-message-row is-incoming is-live-stream" data-bot-live-stream="true">
     {renderBotAuthorAvatar?.({authorAgentId:liveBotStream.activeAgentId,authorName:liveBotStream.authorName,state:'responding'})}
     <article className="group-message from-employee is-streaming">
      <MessageBubbleTail/>
      <div className="group-message-heading">
       <strong>{bot&&botAdapter?.resolveAuthorName?botAdapter.resolveAuthorName(bot,{authorAgentId:liveBotStream.activeAgentId,authorName:liveBotStream.authorName}):(bot?.kind==='private'?group.name:liveBotStream.authorName||botAdapter?.providerLabel)}</strong>
       <span className="chats-streaming-dot" aria-hidden="true"/>
      </div>
      <MessageRichBody group={group.id} text={liveBotStream.text} paths={[]}/>
     </article>
    </div>
   )}
  </div></MessageGalleryContext.Provider>
  {!messageToEdit&&<QuoteSelection container={transcript} messages={quoteMessages} conversation={conversation} sourceTitle={group.name} identity={group.id} enabled={surfaceVisible&&!group.details?.protectedContent&&!editing&&!groupInfoOpen&&!stickersOpen&&!cardComposer&&!accessOpen&&!appearanceOpen&&!threadId&&!peekEmployeeId&&!withdrawTarget&&!ui.library&&!ui.forward&&!ui.replyTarget} onQuote={handleQuote}/>}
  {channelMode?<div className="group-composer is-channel-readonly" data-channel-readonly="true">
   {floatingRailNode}
   {(loadError||bottomReadError.error)&&<p className="group-error" role="alert">{uiText(loadError||bottomReadError.error)}{bottomReadError.error&&<button type="button" onClick={()=>void bottomReadError.acknowledge()}>{uiText('Retry')}</button>}</p>}
   <div className="channel-readonly-bar" role="status"><Icon name="megaphone"/><span>{uiText('Channel · Only publishers post here. Use a group or private chat to message them.')}</span></div>
  </div>:<GroupComposer
   ref={composerHandle}
   group={group}
   store={store}
   sessions={sessions}
   conversation={conversation}
   draftKey={draftKey}
   draftSlot={draftSlot}
   topicId={topicId}
   topicUnavailable={topicUnavailable}
   botMode={botMode}
   botProviderLabel={botAdapter?.providerLabel}
   botGroupMembers={botAdapter?.groupMembers}
   drafts={drafts}
   names={names}
   messageToEdit={messageToEdit}
   loadError={loadError}
   bottomReadErrorText={bottomReadError.error}
   surfaceVisible={surfaceVisible}
   blockedFocus={editing||!!groupInfoOpen||stickersOpen||!!cardComposer||accessOpen||appearanceOpen||!!threadId||search||!!peekEmployeeId||!!withdrawTarget}
   composerElRef={composerProxy}
   historyRef={historyRef}
   historyByIdRef={historyByIdRef}
   sendingRef={sendingRef}
   prepareMessageSend={prepareMessageSend}
   onAcknowledgeBottom={bottomReadError.acknowledge}
   onOpenStickers={()=>setStickersOpen(true)}
   onOpenCardComposer={setCardComposer}
   onStartEdit={setMessageToEdit}
   onClearEdit={()=>setMessageToEdit(null)}
   onCancelEdit={()=>setMessageToEdit(null)}
   onSavedEdit={handleSavedEdit}
   onSendStart={handleSendStart}
   onSendingChange={setSendingBusy}
   onOptimisticSend={handleOptimisticSend}
   onOptimisticResult={handleOptimisticResult}
   floatingRail={floatingRailNode}
  />}
  </div>
  {surfaceVisible&&!botMode&&peekEmployeeId&&<AgentLivePeekDrawer employeeId={peekEmployeeId} employees={store.sessions} sessions={sessions} groupMembers={group.memberIds} onSelectEmployee={setPeekEmployeeId} onOpenPrivate={onPrivate} onOpenWorkbench={id=>void api.call('view.open',{kind:'conversation',employee:id})} onClose={()=>setPeekEmployeeId(null)}/>}
  {surfaceVisible&&threadId&&<GroupThread key={threadId} group={group} messageId={threadId} store={store} onClose={()=>setThreadId(null)}/>}
  {surfaceVisible&&!channelMode&&stickersOpen&&<GroupStickerPicker onClose={()=>setStickersOpen(false)} onSelect={file=>composerHandle.current?.attachFiles([file])}/>}
  {surfaceVisible&&!channelMode&&cardComposer&&<GroupCardComposer group={group} kind={cardComposer} topicId={topicId} onClose={()=>setCardComposer(null)}/>}
  {surfaceVisible&&!botMode&&groupInfoOpen&&<GroupHub group={group} store={store} initialTab={groupInfoOpen} onClose={()=>setGroupInfoOpen(null)} onManage={()=>setEditing(true)} onPrivate={onPrivate} onTopic={selectTopic}/>}
  {surfaceVisible&&!botMode&&editing&&<GroupEditor group={group} store={store} onClose={()=>setEditing(false)} onSaved={()=>setEditing(false)}/>}
  {surfaceVisible&&withdrawTarget&&createPortal(<div className="office-panel-wrap message-withdraw-layer" onClick={()=>{if(!withdrawBusy)setWithdrawTarget(null)}} onKeyDown={event=>{if(event.key==='Escape'&&!withdrawBusy){event.preventDefault();event.stopPropagation();setWithdrawTarget(null)}}}>
   <div className="panel-backdrop"/>
   <section className="office-panel message-withdraw-dialog" role="alertdialog" aria-modal="true" aria-labelledby="message-withdraw-title" aria-describedby="message-withdraw-desc" onClick={event=>event.stopPropagation()}>
    <h2 id="message-withdraw-title">{interfaceLanguage()==='zh-CN'?'确认撤回此消息？':'Withdraw message?'}</h2>
    <p id="message-withdraw-desc">{interfaceLanguage()==='zh-CN'?'此操作将为会话中的所有成员永久撤回该消息，且无法恢复。':'This permanently removes the message for everyone in this conversation. This action cannot be undone.'}</p>
    {!!plainMessagePreview(withdrawTarget.text)&&<div className="message-withdraw-preview">{plainMessagePreview(withdrawTarget.text)}</div>}
    <div className="message-withdraw-footer">
     <button type="button" autoFocus disabled={withdrawBusy} onClick={()=>setWithdrawTarget(null)}>{uiText('Cancel')}</button>
     <button type="button" className="message-withdraw-confirm" data-danger="true" disabled={withdrawBusy} onClick={()=>void confirmWithdraw()}>{withdrawBusy?(interfaceLanguage()==='zh-CN'?'正在撤回…':'Withdrawing…'):(interfaceLanguage()==='zh-CN'?'确认撤回':'Withdraw message')}</button>
    </div>
   </section>
  </div>,document.body)}
  {surfaceVisible&&botAdapter?.renderDialogs({group,appearanceOpen,accessOpen,onCloseAppearance:()=>setAppearanceOpen(false),onCloseAccess:()=>setAccessOpen(false)})}
 </div>
}
