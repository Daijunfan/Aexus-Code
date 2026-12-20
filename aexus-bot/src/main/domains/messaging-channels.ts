import { WORKSPACE_FILE_PREFIX } from '../../shared/conversation-workspaces'
import { validateApiArguments } from '../api-contract'
import { botGroup } from '../bot-workers'
import { loadChannelAsset } from '../channel-content'
import { downloadChannelToFolder } from '../channel-download'
import { exportChannelPost } from '../channel-export'
import { channelIngressStatus, syncChannelIngress } from '../channel-ingress'
import { channelFileEndpoint, channelRequest } from '../channels'
import type { DomainModule } from '../core/dispatch/types'
import { directUploadDirectory } from '../direct-messages'
import { closeMedia, mediaInfo, openMedia, readMedia } from '../media'
import { forwardMessages, forwardStatus } from '../message-forwarding'
import { messengerRequest } from '../messenger'
import { beginUpload } from '../uploads'
import { attachmentDirectory, fileEndpoint } from './shared-helpers'

export const messagingChannelsDomain: DomainModule = {
  name: 'messaging-channels',
  handlers: {
    'channel.image': async ({ args: a, s }) => {
      const file = channelFileEndpoint({ channelId: s(a.channelId), postId: a.postId, mediaId: a.mediaId })
      const asset = await loadChannelAsset(s(a.mediaId), a.maxEdge)
      channelFileEndpoint({ channelId: s(a.channelId), postId: a.postId, mediaId: a.mediaId })
      return { data: asset.data.toString('base64'), mimeType: asset.mimeType, name: file.name }
    },
    'channel.export': ({ args: a, s }) => exportChannelPost(s(a.id)),
    'channel.download': ({ args: a }) => downloadChannelToFolder(a),
    'channel.settings': async ({ cmd, args: a }) => {
      const settings = await channelRequest(cmd, a)
      await syncChannelIngress().catch(() => {})
      return { ...settings, runtime: channelIngressStatus() }
    },
    'messenger.media-open': ({ args: a }) => {
      if (typeof a.conversation !== 'string' || !/^(employee|group|channel):[a-zA-Z0-9_-]+$/.test(a.conversation) || typeof a.path !== 'string' || !a.path) {
        throw Error('Choose a conversation media file')
      }
      const [kind, id] = a.conversation.split(':')
      return openMedia(() => fileEndpoint({ ...(kind === 'group' ? { group: id } : kind === 'channel' ? { channel: id } : { employee: id }), path: a.path }, false))
    },
    'messenger.media-info': ({ args: a, s }) => mediaInfo(s(a.id)),
    'messenger.media-read': ({ args: a, s }) => readMedia(s(a.id), Number(a.offset)),
    'messenger.media-close': ({ args: a, s }) => closeMedia(s(a.id)),
    'messenger.forward': ({ args: a, handleRequest }) => forwardMessages(a, (cmd, args) => handleRequest({ cmd, args })),
    'messenger.forward-status': ({ args: a }) => forwardStatus(a),
    'messenger.upload-begin': async ({ cmd, args: a, s }) => {
      validateApiArguments(cmd, a)
      const rawConv = s(a.conversation)
      const conv = rawConv.startsWith('employee:') && botGroup(rawConv.slice(9)) ? 'group:' + rawConv.slice(9) : rawConv
      if (conv.startsWith('employee:') && a.scope !== 'work') {
        const to = directUploadDirectory(conv.slice(9))
        const end = { root: to.root, path: '.', referencePrefix: to.referencePrefix }
        const upload = await beginUpload({ conversation: conv, path: to.referencePrefix }, end, s(a.name), Number(a.bytes), true)
        return { ...upload, path: to.referencePrefix + '/' + upload.name }
      }
      const to = await attachmentDirectory(conv)
      const end = fileEndpoint(to, true)
      if (to.conversation) end.referencePrefix = WORKSPACE_FILE_PREFIX.slice(0, -1)
      const upload = await beginUpload(to, end, s(a.name), Number(a.bytes), !!to.conversation)
      return { ...upload, path: to.conversation ? WORKSPACE_FILE_PREFIX + upload.name : to.path + '/' + upload.name }
    },
    'messenger.profile': ({ args: a }) => messengerRequest('messenger.profile', a),
    'messenger.profile-image': ({ args: a }) => messengerRequest('messenger.profile-image', a),
    'messenger.directory': ({ args: a }) => messengerRequest('messenger.directory', a),
    'messenger.social': ({ args: a }) => messengerRequest('messenger.social', a),
    'messenger.forward-draft': ({ args: a }) => messengerRequest('messenger.forward-draft', a),
    'messenger.gallery': ({ args: a }) => messengerRequest('messenger.gallery', a),
    'messenger.reference': ({ args: a }) => messengerRequest('messenger.reference', a),
    'messenger.state': ({ args: a }) => messengerRequest('messenger.state', a),
    'messenger.reorder': ({ args: a }) => messengerRequest('messenger.reorder', a),
    'messenger.folder-save': ({ args: a }) => messengerRequest('messenger.folder-save', a),
    'messenger.folder-delete': ({ args: a }) => messengerRequest('messenger.folder-delete', a),
    'messenger.conversation': ({ args: a }) => messengerRequest('messenger.conversation', a),
    'messenger.message': ({ args: a }) => messengerRequest('messenger.message', a),
    'messenger.draft': ({ args: a }) => messengerRequest('messenger.draft', a),
    'messenger.search': ({ args: a }) => messengerRequest('messenger.search', a),
  },
}
