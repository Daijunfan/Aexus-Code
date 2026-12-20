/** Shared read-only classification. Unknown commands require write approval and replay protection; Core authorization is independent. */
export const READ_ONLY_APIS=new Set(`
chats.board-engine-get chats.board-engine-preview chats.board-engine-history chats.workflow-list chats.workflow-preview chats.status chats.providers chats.provider-modes chats.list chats.get chats.history chats.round chats.search chats.attachment-read chats.request-status chats.claude-accounts chats.auth-status chats.protocol-status chats.connectors chats.remote-sessions chats.remote-history chats.skill-list chats.skill-get chats.category-list chats.board-list chats.board-get chats.board-history chats.board-turn chats.board-request-status
question.get question.list question.wait
schedule.schema schedule.status schedule.list schedule.get schedule.preview schedule.history
workspace.catalog conversation.files conversation.entry conversation.download-status channel.post-trigger-list channel.post-trigger-history channel.post-trigger-batch
conversation.upload-status
direct.history direct.send-status direct.files direct.search direct.storage
conversation.policy conversation.audit conversation.notice-list conversation.notice-get conversation.notice-preview conversation.notice-history
assets.browse assets.info assets.preview assets.tree assets.children assets.locate assets.search
bot.list bot.catalog bot.profile bot.composer-options bot.follow bot.webview-status bot.auth-status bot.clipboard-image bot.skill-list bot.skill-get monitor.list monitor.read
worker.commands worker.inspect worker.background worker.history worker.list worker.read worker.snapshot
status auth.whoami api.list api.describe api.docs api.result avatar.list avatar.get management.roles management.topology management.activity
system.info system.directories settings.get engine.list engine.providers engine.check engine.capabilities engine.models engine.inspect engine.install-plan engine.install-status engine.login-status
session.list session.status session.info session.snapshot session.activity session.transcript session.inbox session.queue session.background session.search commands.list commands.complete
card.profile card.clone-preview
schedule.schema schedule.status schedule.list schedule.get schedule.preview schedule.history
library.overview library.search host.resources
capture.read storage.my-usage storage.scan storage.approvals workspace.health team.radar notion.fetch
chat.invites chat.join-requests chat.trash chat.export chat.list chat.get chat.history chat.search chat.context chat.file chat.details chat.thread chat.topic-list chat.poll-get chat.checklist-get
channel.source-info channel.fetch-text channel.fetch-images channel.search channel.subscription-status channel.list channel.get channel.sources channel.history channel.context channel.timeline channel.listSyntheses channel.read-state channel.posts channel.post channel.image channel.avatar-image channel.source-image channel.connection channel.collectors channel.collector-config channel.file-status channel.storage-info
messenger.sticker-list messenger.sticker-image messenger.directory messenger.state messenger.search messenger.gallery messenger.reference messenger.forward-status messenger.social messenger.profile-image
workspace.list workspace.read workspace.image workspace.suggest conversation.workspace conversation.workspaces
plugin.resources plugin.list plugin.describe plugin.windows host.list host.get host.fingerprints host.terminal-list host.terminal-read host.directories terminal.list terminal.read transfer.list transfer.get shared.info view.get view.list hub.search
`.trim().split(/\s+/))
export function apiReadOnly(command:string,args:Record<string,unknown>={}){
 if(command==='workspace.pdf')return args.operation!=='render'
 if(command==='worker.command'){const text=typeof args.text==='string'?args.text.trim():'';return /^\/(help|status|model|effort|permissions|skills|mcp|account|usage|config|history|export|ps)$/.test(text)||/^\/(fast|thinking)(\s+status)?$/.test(text)}
 if(command==='worker.terminal')return ['list','read'].includes(String(args.operation))
 if(command==='worker.file')return ['list','read','image','info','chunk'].includes(String(args.operation))
 if(command==='worker.export')return args.path===undefined
 if(command==='bot.list')return true
 if(command==='bot.catalog'||command==='bot.profile')return true
 if(command==='bot.members')return args.members===undefined
 if(command==='bot.access')return args.employeeIds===undefined
 if(command==='bot.appearance')return args.avatar===undefined
 if(command==='assets.naming')return !args.apply
 if(command==='conversation.file')return ['list','read','image','info','chunk'].includes(String(args.operation))
 if(command==='conversation.download-status')return !args.cancel
 if(command==='conversation.upload-status')return !args.cancel
 if(command==='conversation.transfer')return !args.cancel
 if(command==='channel.settings'||command==='channel.storage')return args.patch===undefined
 if(command==='plugin.access')return args.employees===undefined&&args.updates===undefined
 if(command==='host.access')return args.employees===undefined&&args.updates===undefined
 if(command==='host.files')return ['list','read','image','info','chunk'].includes(String(args.operation))
 if(command==='channel.source-order')return args.sourceIds===undefined
 if(command==='channel.access')return args.employeeIds===undefined&&args.grants===undefined
 if(command==='chats.access')return args.grants===undefined
 if(command==='chats.board-access')return args.grants===undefined
 if(command==='notion.config')return args.token===undefined&&args.workspaceName===undefined&&args.apiBase===undefined&&!args.clear
 if(command==='governance.matrix')return (args.operation??'read')==='read'
 if(command==='card.migrate'||command==='chat.migrate'||command==='channel.migrate')return args.dryRun===true
 if(command==='card.migrate-status'||command==='chat.migrate-status'||command==='channel.migrate-status')return args.cancel!==true
 if(command==='storage.my-clean'||command==='storage.execute-clean'||command==='governance.recycle')return args.dryRun!==false
 if((command==='capture.channel-post'||command==='capture.employee-state'||command==='capture.view'||command==='visual.board-card')&&!args.sendTo)return true
 return READ_ONLY_APIS.has(command)
}
export const RETIRED_APIS:Record<string,string>={
 'channel.message-send':'chat.send (group discussion; channels are read-only)',
 'channel.message-post':'chat.post (group replies; channels are read-only)',
 'channel.post-trigger-set':'channel.fetch-text / channel.fetch-images / channel.search',
 'channel.post-trigger-remove':'channel.fetch-text / channel.fetch-images / channel.search',
 'management.request':'management.bind','management.decide':'management.bind',
 'management.global':'card.management-role','config.engine':'card.create (new employee; existing engine stays fixed)'
}
