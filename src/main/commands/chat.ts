import {GROUP_COLLABORATION_APIS} from '../../shared/group-collaboration'
import {groupCollaborationRequest} from '../group-collaboration'
import {requestContext} from '../request-context'
import {botGroup,sendBotMessage} from '../bot-workers'
import { listChatGroups,getChatGroup,createChatGroup,updateChatGroup,muteChatMember,deleteChatGroup,chatHistory,chatSearch,chatContext,sendChatMessage,retryChatMessage,steerChatGroupMessage,reassignChatMessage,editChatMessage,postChatMessage,acknowledgeChat,groupAttachment } from '../chat-groups'
import { chatMigrationStatus, migrateChatStorage } from '../chat-migrate'
import { validateApiArguments } from '../api-contract'
import { getView,setView } from '../presentation'
export async function chatRequest(command:string,a:Record<string,any>){
 if(['chat.send','chat.post'].includes(command)&&botGroup(a.id))return (await sendBotMessage(a)).message
 if(a.composerSelections?.length)throw Error('Native apps and skills require a linked external Worker conversation.')
 if(GROUP_COLLABORATION_APIS.has(command))return groupCollaborationRequest(command,a,(args,card)=>requestContext().principal.kind==='operator'?sendChatMessage(args,undefined,undefined,card):postChatMessage({...args,kind:'question'},false,undefined,card))
 const s=(value:unknown)=>String(value)
 switch(command){
    case 'chat.list': return listChatGroups(a)
    case 'chat.create': return createChatGroup(a)
    case 'chat.update': return updateChatGroup(a)
    case 'chat.delete': {
      const result = deleteChatGroup(a.id)
      const cur = getView()
      if (cur.chatId === a.id) {
        setView({ kind: 'messages' })
      }
      return result
    }
    case 'chat.get': return getChatGroup(a.id,a.topicId)
    case 'chat.history': return chatHistory(a)
    case 'chat.search': return chatSearch(a)
    case 'chat.context': return chatContext(a)
    case 'chat.file': return groupAttachment(a)
    case 'chat.send': return sendChatMessage(a)
    case 'chat.retry': return retryChatMessage(a)
    case 'chat.steer': return steerChatGroupMessage(a)
    case 'chat.reassign': return reassignChatMessage(a)
    case 'chat.edit': return editChatMessage(a)
    case 'chat.mute': return muteChatMember(a)
    case 'chat.post': return postChatMessage(a)
    case 'chat.acknowledge': return acknowledgeChat(a)
    case 'chat.migrate': {
      const clean = Object.fromEntries(Object.entries(a).filter(([, value]) => value !== undefined))
      validateApiArguments('chat.migrate', clean)
      return migrateChatStorage(clean as any)
    }
    case 'chat.migrate-status': {
      const clean = Object.fromEntries(Object.entries(a).filter(([, value]) => value !== undefined))
      validateApiArguments('chat.migrate-status', clean)
      return chatMigrationStatus(clean as any)
    }
 default:throw Error('Unknown chat command')
 }
}
