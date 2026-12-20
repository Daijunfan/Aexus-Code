import {fileVersion,readSourceText} from './read-cache'
import fs from 'node:fs'
import path from 'node:path'
import {APP_HOME} from '../shared/protocol'
import {applicationRoot} from './resources'
import {atomicWrite} from './atomic-file'
import {listPlugins,pluginFile} from './plugins/registry'

const coreDocuments=[
 ['core/agent-context','docs/AGENT_CONTEXT.md'],
 ['core/api','API.md'],['core/permissions','PERMISSIONS.md'],
 ['core/avatars','docs/AVATARS.md'],
 ['core/library','docs/LIBRARY.md'],
 ['core/chats','docs/CHATS_API.md'],
 ['core/architecture','ARCHITECTURE.md'],
 ['core/conversation-workspaces','docs/CONVERSATION_WORKSPACES.md'],
 ['core/message-media','docs/MESSAGE_MEDIA.md'],
 ['core/magazine-reading','docs/MAGAZINE_READING.md'],
 ['core/conversation-controls','docs/CONVERSATION_CONTROLS.md'],
 ['core/group-collaboration','docs/GROUP_COLLABORATION.md'],
 ['core/message-collaboration','docs/MESSAGE_COLLABORATION.md'],
 ['core/bot-workers','docs/BOT_WORKERS.md'],
 ['core/channels','docs/CHANNELS.md'],['core/channel-filters','docs/CHANNEL_FILTERS.md'],
 ['core/knowledge-channels','docs/KNOWLEDGE_CHANNELS.md'],
 ['core/secretary-api','docs/SECRETARY_API_PARITY.md'],
 ['core/scheduler','docs/SCHEDULER.md'],
 ['core/visual-and-storage','docs/VISUAL_AND_STORAGE_API.md']
] as const

type DocumentEntry={file:string;text:string}
type Catalog={root:string;documents:Map<string,DocumentEntry>;methods:Map<string,unknown>}
let cached:(Catalog&{sourceVersion:string;projectionVersion:string})|undefined
const projectionVersion=(catalog:Catalog)=>JSON.stringify([...catalog.documents.values()].map(entry=>fileVersion(path.join(catalog.root,entry.file))))

/** Public reference material only. Reading a document never grants execution authority. */
function materialize(){
 const root=path.join(APP_HOME,'api-docs'),source=applicationRoot(),plugins=listPlugins()
 const inputs=[...coreDocuments.map(([,file])=>path.join(source,file)),...plugins.flatMap(plugin=>[pluginFile(plugin.directory,plugin.documentation),pluginFile(plugin.directory,plugin.schema)])]
 const sourceVersion=JSON.stringify([source,plugins,inputs.map(fileVersion)])
 if(cached?.root===root&&cached.sourceVersion===sourceVersion&&cached.projectionVersion===projectionVersion(cached))return cached
 const documents=new Map<string,DocumentEntry>(),methods=new Map<string,unknown>()
 for(const [id,file] of coreDocuments){
  const full=path.join(source,file)
  if(fs.existsSync(full))documents.set(id,{file:path.join('core',file),text:readSourceText(full)})
 }
 for(const plugin of plugins){
  const prefix='plugin/'+plugin.id+'/',directory=path.join('plugins',plugin.id),schema=readSourceText(pluginFile(plugin.directory,plugin.schema))
  documents.set(prefix+'api',{file:path.join(directory,'API.md'),text:readSourceText(pluginFile(plugin.directory,plugin.documentation))})
  documents.set(prefix+'schema',{file:path.join(directory,'schema.json'),text:schema})
  const commands=JSON.parse(schema).commands as {method:string;description:string}[]
  for(const command of commands)methods.set(prefix+'command/'+command.method,command)
  documents.set(prefix+'index',{file:path.join(directory,'README.md'),text:[
   '# '+plugin.name+' API 方法索引 ('+plugin.version+')','',
   '先选择方法，再用 `agents api docs '+prefix+'command/METHOD` 读取该方法的完整真实 schema（参数、说明与示例）；不必加载整册 API。读取文档不授予操作权限。','',
   ...commands.map(command=>'- `'+command.method+'` — '+command.description.replace(/\s+/g,' ').slice(0,160)), '',
   '完整参考：[API](API.md) / [schema](schema.json)。',''
  ].join('\n')})
 }
 documents.set('index',{file:'README.md',text:[
  '# Aexus Bot API 文档索引','',
  '初始化只读 identity 和本索引。后续按当前任务选择一个文档或方法，不重复加载整册。身份和权限以 Core 实时校验为准。','',
  '| 视图 | 内容 | Core API |','| --- | --- | --- |',
  '| Library | 统一资料存储管理、超级搜索、云主机管理、全栈空间治理 | `library.*`、`storage.*`、`host.*`、`assets.*` |',
  '| Bots | 员工创建与私聊、群组、云端机器人（Dot & Grok）、共享文件与附件下载、外部 Worker、原样截屏与富视觉卡片 | `card.*`、`session.*`、`workspace.*`、`direct.*`、`chat.*`、`conversation.*`、`bot.*`、`capture.*`、`visual.*`、`team.radar`、`governance.*` |',
  '| News | 资讯频道、来源筛选、外刊与媒体归档 | `channel.*` |',
  '| Scheduler | 定时任务与实时事件驱动（频道/新闻计数阈值、多源合并/共振、消息、会话完成、脚本监控） | `schedule.*`、`monitor.*`（详阅 `core/scheduler`） |','',
  'Library 的云主机用 `host.resources` 查已授权云主机；外部扩展插件用 `plugin.resources`。','',
  '查询入口：`api.list {prefix}` 缩小命令范围；`describe` 查询 Core 命令 schema；第三方插件读 `plugin/ID/index`。`--all` 只扩展公开文档，不增加执行权。','',
  '## Core 文档','',
  ...coreDocuments.map(([id])=>'- `'+id+'`'),'',
  '消息来源、回复位置、身份更新与固定规则见 `core/agent-context`；多图与四/九宫格排版见 `core/message-media`；Library 资料库见 `core/library`；外刊 PDF 见 `core/magazine-reading`。','',
  '## 已安装插件','',
  ...plugins.map(plugin=>'- **'+plugin.name+'** (`'+plugin.id+'`, '+plugin.version+') — `plugin/'+plugin.id+'/index`'),
  ...(plugins.length?[]:['当前没有额外外部插件。']),''
 ].join('\n')})
 for(const {file,text} of documents.values()){
  const target=path.join(root,file)
  fs.mkdirSync(path.dirname(target),{recursive:true})
  if(fs.existsSync(target)&&fs.lstatSync(target).isSymbolicLink())throw Error('Cannot replace an API document symlink')
  if(fs.existsSync(target)&&fs.readFileSync(target,'utf8')===text)continue
  atomicWrite(target,text,{mode:0o644,fsync:false})
 }
 const catalog={root,documents,methods}
 cached={...catalog,sourceVersion,projectionVersion:projectionVersion(catalog)}
 return cached
}

export function ensureApiDocuments():string{return materialize().root}

export function readApiDocument(document='index'){
 const {root,documents,methods}=materialize()
 let entry=documents.get(document)
 const single=document.match(/^plugin\/([^/]+)\/command\/(.+)$/)
 if(!entry&&single){
  const schema=documents.get('plugin/'+single[1]+'/schema')
  if(schema){
   const command=methods.get(document)
   if(!command)throw Error('Unknown plugin command: '+single[1]+'/'+single[2])
   entry={file:schema.file,text:JSON.stringify(command,null,2)+'\n'}
  }
 }
 if(!entry)throw Error('Unknown API document: '+document)
 return {markdown:entry.text,document,path:path.join(root,entry.file),catalogRoot:root}
}
