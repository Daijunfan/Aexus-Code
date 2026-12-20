import {MESSAGE_REPLY_GUIDANCE} from './message-source.ts'
import {CONVERSATION_CONTROL_GUIDANCE} from './conversation-controls.ts'
import type {MessageAttachment} from './message-attachments'
import type {AvatarKind} from './office'
import type {MessageReply} from './types'
import type {MessageQuote} from './message-quotes'
import type {PrincipalRef} from './management'
export type ChatTaskContext={groupId:string;messageId:string;topicId?:string}
export type SharedTaskContext=ChatTaskContext|import('./channels').ChannelTaskContext
export type ChatDelivery={employeeId:string;mode?:'work'|'awareness';status:'pending'|'routing'|'queued'|'running'|'completed'|'failed'|'interrupted';sessionId?:string;queueId?:string;taskId?:string;error?:string;deliveredAt?:number;readAt?:number;ackMessageId?:string;steeredAt?:number;steeredBy?:PrincipalRef;reassignedFrom?:string;reassignedTo?:string;reassignedAt?:number;reassignNote?:string;retry?:{at:number;by:PrincipalRef;attempt:number;previousError?:string}}
/** Interrupted deliveries can resume after restart. A failed delivery must never have started. */
export const retryableChatDelivery=(delivery:ChatDelivery)=>delivery.status==='interrupted'||(delivery.status==='failed'&&delivery.taskId===undefined&&delivery.deliveredAt===undefined&&delivery.readAt===undefined)
/** A queued work delivery can be promoted into the recipient's active group turn when steering is supported. */
export const steerableChatDelivery=(delivery:ChatDelivery)=>delivery.mode!=='awareness'&&delivery.status==='queued'
export type ChatAcknowledgment={acknowledged:true;groupId:string;messageId:string;employeeId:string;deliveredAt:number;readAt:number;ackMessageId?:string}
export type ChatAcknowledgmentPolicy={mode:'work'|'awareness';required:'visible'|'silent-or-visible'|'silent-only';acknowledged:boolean;muted:boolean;deliveredAt?:number;readAt?:number;ackMessageId?:string}
export type ChatMessage={reactions?:{emoji:string;count:number;names:string[];my:boolean}[];pinnedAt?:number;replyCount?:number;topicId?:string;pollId?:string;checklistId?:string;expiresAt?:number;deletedAt?:number;deletedBy?:PrincipalRef;questionId?:string;bot?:import('./bot-workers').BotPublication;notice?:import('./conversation-controls').NoticeReceipt;skills?:import('./bot-skills').ChatSkillRef[];id:string;sequence:number;createdAt:number;author:PrincipalRef;authorName:string;authorAvatar?:AvatarKind;authorColor?:string;text:string;audience?:string[];editRevision?:number;editedAt?:number;attachments?:MessageAttachment[];layout?:import('./message-layout').MessageLayout;visualCards?:import('./visual-cards').MessageVisualCard[];kind:'message'|'summary'|'decision'|'blocker'|'question'|'result';mentions:string[];broadcast?:true;acknowledgmentOf?:string;deliveries:ChatDelivery[];replyTo?:string;replyQuote?:MessageQuote;reply?:MessageReply;clientMessageId:string;fingerprint:string}
export type ChatGroupKind='group'|'channel'
export type ChatGroup={kind?:ChatGroupKind;storage?:import('./storage-folder').GroupStorage;joinReceipts?:{inviteId:string;employeeId:string}[];policyRevision?:number;bannedIds?:string[];readMessageIds?:string[];topicRead?:Record<string,number>;topicIncoming?:Record<string,number>;details?:import('./group-collaboration').GroupDetails;bot?:import('./bot-workers').BotBinding;ownerId?:string|null;adminIds?:string[];silent?:boolean;id:string;name:string;memberIds:string[];createdAt:number;updatedAt:number;revision:number;readSequence:number;lastIncomingSequence:number;mutes?:Record<string,number|null>;lastMessage?:Pick<ChatMessage,'id'|'sequence'|'text'|'createdAt'|'authorName'>&{author?:PrincipalRef;authorAgentId?:string;removed?:boolean;audience?:string[]}}
export const isBotChannel=(group?:Pick<ChatGroup,'kind'|'bot'>|null)=>Boolean(group&&!group.bot&&group.kind==='channel')
export const groupHasUnread=(group:Pick<ChatGroup,'readSequence'|'lastIncomingSequence'|'topicRead'|'topicIncoming'>)=>Object.entries(group.topicIncoming??{general:group.lastIncomingSequence}).some(([id,at])=>at>Math.max(group.readSequence,group.topicRead?.[id]??0))
/** Undefined means unmuted, null means indefinite; all/member deadlines combine without timers. */
export function effectiveChatMute(group:Pick<ChatGroup,'mutes'|'ownerId'|'adminIds'>,employeeId:string,now=Date.now()):number|null|undefined{
 const all=group.ownerId===employeeId||group.adminIds?.includes(employeeId)?undefined:group.mutes?.all,member=group.mutes?.[employeeId]
 if(all===null||member===null)return null
 const until=Math.max(all??0,member??0);return until>now?until:undefined
}
export type ChatMember={conversationRole?:import('./conversation-controls').ConversationRole;id:string;title:string;managementRole:string;avatar?:string;engine:string;mutedUntil?:number|null}
export type ChatGroupView=ChatGroup&{members:ChatMember[];unread:boolean}
export type ChatHistory={messages:ChatMessage[];nextBefore:number|null}
export type ChatRoutingSkipReason='relay-depth-exceeded'|'self-mention'|'muted'|'not-ready'|'cross-authority'|'policy-user-and-author'
export type ChatRoutingNote={employeeId:string;reason:ChatRoutingSkipReason}
export type ChatPostResponse=ChatMessage&{routingNotes?:ChatRoutingNote[]}
export const emptyAgentPost=(value:unknown)=>typeof value!=='string'||!value.trim()||/^(?:null|undefined|none)$/i.test(value.trim())
export const MAX_AGENT_RELAY_DEPTH=3
export const GROUP_PUBLISH_POLICY={maxCharacters:64000,kinds:['summary','decision','blocker','question','result'],guidance:MESSAGE_REPLY_GUIDANCE+' '+CONVERSATION_CONTROL_GUIDANCE+' Ordinary group messages reach current members. Advanced group settings can limit who can read and receive new messages. Mentions and user replies select work targets within the allowed audience. Publish with chat.post using the group and message IDs; ordinary assistant output stays only in the native Agent conversation; private user replies require direct.post. Core records reading receipts. Group membership does not grant control of other employees. Shared files are equally readable, editable, uploadable and deletable by every current group member. Use conversation.entry to inspect published attachment IDs, conversation.download to copy into your assigned workspace, poll download-status, edit there, then conversation.upload with the sourceVersion as expectedVersion for updates and poll upload-status. Publish images/files using the completed upload publishedPath in chat.post; attachment-only messages are allowed. User and Secretary may save published attachments to an explicit Mac path using conversation.download-local.'} as const
