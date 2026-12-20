import { boardEngineCommands } from './board-engine.ts'
import { WORKFLOW_LIMIT } from './chat-workflows.ts'
import { booleanSchema, nonemptySchema, objectSchema, textSchema } from './api-schema.ts'
import { CHAT_SKILL_ACCENTS, CHAT_SKILL_ICONS } from './bot-skills.ts'
import type { CliSpec } from './cli-contract.ts'
import {
  CHAT_AUTH_PROVIDER_IDS,
  CHAT_COMPOSER_OPTIONS_FIELDS,
  CHAT_COMPOSER_SELECTIONS_SCHEMA,
  CHAT_PROVIDER_IDS,
  CHATS_CATEGORY_INCLUDES,
  CHATS_CATEGORY_SCOPES,
} from './chats-types.ts'

export const providerIdSchema = { enum: [...CHAT_PROVIDER_IDS] }
export const authProviderIdSchema = { enum: [...CHAT_AUTH_PROVIDER_IDS] }
const colorHexSchema = { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' }
export const skillIconSchema = { enum: [...CHAT_SKILL_ICONS] }
export const skillAccentSchema = { enum: [...CHAT_SKILL_ACCENTS] }
export const skillIdsSchema = { type: 'array', items: nonemptySchema, maxItems: 10, uniqueItems: true }
export const quickSlotSchema = objectSchema(
  {
    providerId: providerIdSchema,
    mode: textSchema,
    count: { type: 'integer', minimum: 1, maximum: 12 },
    model: textSchema,
    effort: textSchema,
    tools: { type: 'array', items: nonemptySchema, maxItems: 20 },
    namePrefix: { type: 'string', maxLength: 40 },
  },
  ['providerId', 'count'],
)
export const boardIconSchema = { enum: ['broadcast', 'lightbulb', 'sparkle', 'layers', 'graph', 'code', 'book', 'zap', 'target', 'globe', 'robot'] }
export const boardAccentSchema = { enum: ['indigo', 'blue', 'emerald', 'amber', 'rose', 'violet', 'teal', 'slate'] }
export const boardColsSchema = { enum: ['auto', '1', '2', '3'] }
export const boardTargetKeySchema = { type: 'string', minLength: 5, maxLength: 160, pattern: '^(web|bot):\\S+$' }
export const boardTargetKeysSchema = { type: 'array', items: boardTargetKeySchema, maxItems: 50, uniqueItems: true }
export const boardGrantSchema = {
  type: 'array',
  maxItems: 200,
  items: objectSchema({ employeeId: nonemptySchema, level: { enum: ['read', 'send'] } }, ['employeeId', 'level']),
}
export const requestIdSchema = { type: 'string', minLength: 1, maxLength: 160, pattern: '\\S' }
export const pageSize = { type: 'integer', minimum: 1, maximum: 100 }
const stringListSchema = { type: 'array', items: nonemptySchema, maxItems: 30 }
export const categoryScopeSchema = { enum: [...CHATS_CATEGORY_SCOPES] }
export const categoryIncludeSchema = { type: ['string', 'null'], enum: [...CHATS_CATEGORY_INCLUDES, 'null', null] }
export const categoryMemberKindSchema = { enum: [...CHATS_CATEGORY_INCLUDES] }
export const categoryMembersSchema = { type: 'array', items: nonemptySchema, maxItems: 2000 }

const workflowProviderOptions = objectSchema({
  mode: {...nonemptySchema,maxLength:50},
  connectors: {type:'array',items:{...nonemptySchema,maxLength:100},uniqueItems:true,maxItems:6},
})
const workflowSchema = objectSchema({
  kind:{enum:['prompt','workflow']}, name:{...nonemptySchema,maxLength:80}, template:{...nonemptySchema,maxLength:50000},
  providers:{type:'array',items:providerIdSchema,uniqueItems:true,maxItems:WORKFLOW_LIMIT},
  perProvider: objectSchema(Object.fromEntries(CHAT_PROVIDER_IDS.map(id=>[id,workflowProviderOptions]))),
  count:{type:'integer',minimum:1,maximum:WORKFLOW_LIMIT}, start:{type:'integer',minimum:-1000000000,maximum:1000000000},
  step:{type:'integer',minimum:-1000000000,maximum:1000000000},
  values:{type:'array',items:{...nonemptySchema,maxLength:2000},minItems:1,maxItems:WORKFLOW_LIMIT},
  delaySeconds:{type:'integer',minimum:3,maximum:3600},
}, ['kind','name','template'])
const workflowIdentity = {id:nonemptySchema,expectedRevision:{type:'integer',minimum:1}}

export type ChatsCommandEntry = {
  name: string
  args: string
  summary: string
  gui: string
  cli: CliSpec
  inputSchema: Record<string, unknown>
}

export const CHATS_CORE_SESSION_COMMANDS: ChatsCommandEntry[] = [
  ...boardEngineCommands(quickSlotSchema,boardTargetKeysSchema,skillIdsSchema),
  {
    name:'chats.workflow-list',args:'',summary:'Read local workflows, prompts and most recent progress',gui:'工作流与提示词',
    cli:{},inputSchema:objectSchema({},[]),
  },
  {
    name:'chats.workflow-preview',args:'--spec JSON',summary:'Preview each provider, mode, application and message without opening websites',gui:'预览群发',
    cli:{required:['spec']},inputSchema:objectSchema({spec:workflowSchema},['spec']),
  },
  {
    name:'chats.workflow-save',args:'--spec JSON [--id ID --expected-revision N]',summary:'Save a prompt or a workflow with per-provider modes and applications',gui:'保存工作流或提示词',
    cli:{required:['spec']},inputSchema:objectSchema({...workflowIdentity,spec:workflowSchema},['spec']),
  },
  {
    name:'chats.workflow-delete',args:'ID --expected-revision N',summary:'Remove a saved item without deleting its chats',gui:'删除工作流或提示词',
    cli:{positionals:['id'],required:['id','expectedRevision']},inputSchema:objectSchema(workflowIdentity,['id','expectedRevision']),
  },
  {
    name:'chats.workflow-run',args:'ID --expected-revision N',summary:'Send serially to fresh chats. Stop on first failure.',gui:'运行工作流',
    cli:{positionals:['id'],required:['id','expectedRevision']},inputSchema:objectSchema(workflowIdentity,['id','expectedRevision']),
  },
  {
    name:'chats.workflow-stop',args:'RUN_ID',summary:'Stop the current workflow and cancel remaining sends',gui:'停止工作流',
    cli:{positionals:['runId'],required:['runId']},inputSchema:objectSchema({runId:nonemptySchema},['runId']),
  },
  {
    name: 'chats.status',
    args: '[--probe]',
    summary: 'User or Secretary: read Web AI relay mode, Chrome extension connection, port and provider status',
    gui: 'Chats 中继状态',
    cli: {},
    inputSchema: objectSchema({ probe: booleanSchema }, []),
  },
  {
    name: 'chats.connect',
    args: '',
    summary: 'User or Secretary: reconnect the installed Chrome relay in its existing profile',
    gui: '连接 Chrome 中继',
    cli: {},
    inputSchema: objectSchema({}, []),
  },
  {
    name: 'chats.sync',
    args: '[--provider-id ID]',
    summary: 'User or Secretary: refresh Chrome login readiness and sidebar conversation metadata across providers',
    gui: '同步 Chrome 登录态',
    cli: {},
    inputSchema: objectSchema({ providerId: providerIdSchema }, []),
  },
  {
    name: 'chats.connect-devtools',
    args: '[--port N]',
    summary: 'User or Secretary: legacy operation, use the in-app browser or extension',
    gui: '连接 Chrome DevTools',
    cli: {},
    inputSchema: objectSchema({ port: { type: 'integer', minimum: 1, maximum: 65535 } }, []),
  },
  {
    name: 'chats.providers',
    args: '[--refresh]',
    summary: 'User or Secretary: list Web AI providers and readiness status',
    gui: 'Web AI 服务列表',
    cli: {},
    inputSchema: objectSchema({ refresh: booleanSchema }, []),
  },
  {
    name: 'chats.list',
    args: '[--provider-id ID]',
    summary: 'List Web AI conversations and linked Dot/Grok rooms visible to the caller. Employees see only authorized conversations.',
    gui: 'Chats 角色列表',
    cli: {},
    inputSchema: objectSchema({ providerId: providerIdSchema }, []),
  },
  {
    name: 'chats.get',
    args: 'ID',
    summary: 'Read a Web AI conversation. Employees receive metadata for a conversation with a read or send grant.',
    gui: 'Chats 角色详情',
    cli: { positionals: ['id'], required: ['id'] },
    inputSchema: objectSchema({ id: nonemptySchema }, ['id']),
  },
  {
    name: 'chats.ax-status',
    args: '[--request-access]',
    summary: 'User or Secretary: report availability of the legacy Mac Accessibility transport',
    gui: 'Mac Accessibility mode',
    cli: {},
    inputSchema: objectSchema({ requestAccess: booleanSchema }, []),
  },
  {
    name: 'chats.claude-accounts',
    args: '',
    summary: 'User or Secretary: list account IDs and labels offered by the local Claude portal',
    gui: 'Claude 账号选择',
    cli: {},
    inputSchema: objectSchema({}, []),
  },
  {
    name: 'chats.create',
    args: '--name NAME --provider-id PROVIDER [--account-id ID] [--avatar ID | --character NAME --avatar-style STYLE] [--color #RRGGBB] [--model M] [--effort E] [--mode MODE] [--tools JSON] [--connectors JSON] [--pinned true|false] [--transport native_webview|chrome_extension|mac_ax] [--session-url URL]',
    summary: 'User or Secretary: create a 1:1 Web AI character bound to one provider session',
    gui: '创建 Chats 角色',
    cli: { required: ['name', 'providerId'], aliases: { providerMode: 'mode' }, booleanValues: ['pinned'] },
    inputSchema: objectSchema(
      {
        name: { ...nonemptySchema, maxLength: 80 },
        providerId: providerIdSchema,
        accountId: { type: 'string', minLength: 1, maxLength: 128 },
        avatar: textSchema,
        character: textSchema,
        avatarStyle: textSchema,
        color: colorHexSchema,
        model: textSchema,
        effort: textSchema,
        providerMode: textSchema,
        tools: stringListSchema,
        connectors: stringListSchema,
        pinned: booleanSchema,
        transport: { enum: ['native_webview', 'chrome_extension', 'mac_ax'] },
        sessionUrl: { type: ['string', 'null'] },
      },
      ['name', 'providerId'],
    ),
  },
  {
    name: 'chats.update',
    args: 'ID [--name NAME] [--avatar ID | --character NAME --avatar-style STYLE] [--color #RRGGBB] [--model M] [--effort E] [--mode MODE] [--tools JSON] [--connectors JSON] [--pinned true|false] [--transport native_webview|chrome_extension|mac_ax]',
    summary: 'User or Secretary: update a Web AI character profile, preferred transport, model, effort, mode, tools or connectors',
    gui: '编辑 Chats 角色',
    cli: { positionals: ['id'], required: ['id'], aliases: { providerMode: 'mode' }, booleanValues: ['pinned'] },
    inputSchema: objectSchema(
      {
        id: nonemptySchema,
        name: { ...nonemptySchema, maxLength: 80 },
        avatar: textSchema,
        character: textSchema,
        avatarStyle: textSchema,
        color: colorHexSchema,
        model: textSchema,
        effort: textSchema,
        providerMode: textSchema,
        tools: stringListSchema,
        connectors: stringListSchema,
        pinned: booleanSchema,
        transport: { enum: ['native_webview', 'chrome_extension', 'mac_ax'] },
      },
      ['id'],
    ),
  },
  {
    name: 'chats.delete',
    args: '[ID] [--ids JSON|@file]',
    summary: 'User or Secretary: remove local Web AI conversations without deleting anything on the provider website',
    gui: '移除本地网页会话',
    cli: { positionals: ['id'] },
    inputSchema: {
      ...objectSchema(
        {
          id: nonemptySchema,
          ids: { type: 'array', items: nonemptySchema, minItems: 1, maxItems: 50, uniqueItems: true },
        },
        [],
      ),
      anyOf: [{ required: ['id'] }, { required: ['ids'] }],
    },
  },
  {
    name: 'chats.new-chat',
    args: 'ID [--keep-history]',
    summary: 'User or Secretary: start a fresh remote Web AI thread for this character',
    gui: '新建 Chats 对话',
    cli: { positionals: ['id'], required: ['id'] },
    inputSchema: objectSchema({ id: nonemptySchema, keepHistory: booleanSchema }, ['id']),
  },
  {
    name: 'chats.fork',
    args: 'ID [--round-id ID] [--name NAME] [--avatar ID | --character NAME --avatar-style STYLE] [--color #RRGGBB]',
    summary: 'User or Secretary: fork a Web AI character up to a round into a brand-new independent cloned character',
    gui: 'Fork 克隆角色',
    cli: { positionals: ['id'], required: ['id'] },
    inputSchema: objectSchema(
      {
        id: nonemptySchema,
        roundId: nonemptySchema,
        name: { ...nonemptySchema, maxLength: 80 },
        avatar: textSchema,
        character: textSchema,
        avatarStyle: textSchema,
        color: colorHexSchema,
      },
      ['id'],
    ),
  },
  {
    name: 'chats.browser-inspect',
    args: 'ID [--match TEXT]',
    summary: 'User or Secretary: inspect a managed Web AI tab’s composer and reply state without returning message bodies',
    gui: 'Web AI relay diagnostics',
    cli: { positionals: ['id'] },
    inputSchema: objectSchema({ id: nonemptySchema, match: { ...nonemptySchema, maxLength: 160 } }, ['id']),
  },
  {
    name: 'chats.composer-options',
    args: 'ID --trigger @|/ [--query TEXT] [--refresh]',
    summary: 'User or Secretary: read cached native @ or slash choices, or refresh from the linked Web AI composer',
    gui: 'Native apps and skills',
    cli: { positionals: ['id'] },
    inputSchema: objectSchema({ id: nonemptySchema, ...CHAT_COMPOSER_OPTIONS_FIELDS }, ['id', 'trigger']),
  },
  {
    name: 'chats.group-save',
    args: '--name NAME --members JSON [--id ID --expected-revision N]',
    summary: 'User or Secretary: create or edit a Web AI group with separate conversations for its members',
    gui: 'Chats groups',
    cli: { aliases: { memberIds: 'members' } },
    inputSchema: objectSchema({
      id: nonemptySchema, name: { ...nonemptySchema, maxLength: 80 },
      memberIds: { type: 'array', items: nonemptySchema, minItems: 2, maxItems: 50, uniqueItems: true },
      expectedRevision: { type: 'integer', minimum: 1 },
    }, ['name', 'memberIds']),
  },
  {
    name: 'chats.group-delete',
    args: 'ID',
    summary: 'User or Secretary: delete a Web AI group and remove its hidden member sessions',
    gui: '删除 Chats 群组',
    cli: { positionals: ['id'], required: ['id'] },
    inputSchema: objectSchema({ id: nonemptySchema }, ['id']),
  },
  {
    name: 'chats.group-send',
    args: 'ID [--prompt TEXT] [--attachments JSON] [--revision N] [--async]',
    summary: 'User or Secretary: send a user message to a Web AI group and stream its individual replies',
    gui: 'Chats group composer',
    cli: { positionals: ['id'], aliases: { expectedRevision: 'revision' } },
    inputSchema: {
      ...objectSchema({
        id: nonemptySchema, prompt: { type: 'string', maxLength: 100000 },
        attachments: { type: 'array', items: nonemptySchema, maxItems: 20 },
        expectedRevision: { type: 'integer', minimum: 1 }, async: booleanSchema,
      }, ['id']),
      anyOf: [
        { required: ['prompt'], properties: { prompt: { type: 'string', pattern: '\\S' } } },
        { required: ['attachments'], properties: { attachments: { type: 'array', minItems: 1 } } },
      ],
    },
  },
  {
    name: 'chats.send',
    args: '--characters JSON [--prompt TEXT] [--attachments JSON] [--skill-ids JSON] [--composer-selections JSON] [--new-chat] [--model M] [--effort E] [--mode MODE] [--tools JSON] [--connectors JSON] [--async]',
    summary: 'User or Secretary: send a prompt or attachments concurrently to one or more 1:1 Web AI characters (with optional @skills packed onto the wire) and stream outputs',
    gui: '多角色并发发送',
    cli: { aliases: { characterIds: 'characters', providerMode: 'mode' }, required: ['characterIds'] },
    inputSchema: {
      ...objectSchema(
        {
          characterIds: { type: 'array', items: nonemptySchema, minItems: 1, maxItems: 50, uniqueItems: true },
          prompt: { type: 'string', maxLength: 100000 },
          attachments: { type: 'array', items: nonemptySchema, maxItems: 20 },
          skillIds: skillIdsSchema,
          newChat: booleanSchema,
          model: textSchema,
          effort: textSchema,
          providerMode: textSchema,
          tools: stringListSchema,
          connectors: stringListSchema,
          composerSelections: CHAT_COMPOSER_SELECTIONS_SCHEMA,
          async: booleanSchema,
        },
        ['characterIds'],
      ),
      anyOf: [
        { required: ['prompt'], properties: { prompt: { type: 'string', pattern: '\\S' } } },
        { required: ['attachments'], properties: { attachments: { type: 'array', minItems: 1 } } },
        { required: ['skillIds'], properties: { skillIds: { type: 'array', minItems: 1 } } },
      ],
    },
  },
  {
    name: 'chats.follow',
    args: '[RUN_ID] [--character ID]',
    summary: 'User or Secretary: stream live chats:stream events for an active run or character until completion',
    gui: '跟踪 Chats 流式输出',
    cli: { positionals: ['runId'], aliases: { characterId: 'character' } },
    inputSchema: {
      ...objectSchema({ runId: nonemptySchema, characterId: nonemptySchema }, []),
      anyOf: [{ required: ['runId'] }, { required: ['characterId'] }],
    },
  },
  {
    name: 'chats.stop',
    args: '[--run-id ID] [--character-id ID]',
    summary: 'User or Secretary: abort active Web AI generation and click remote Stop button when connected',
    gui: '停止 Chats 生成',
    cli: {},
    inputSchema: objectSchema({ runId: nonemptySchema, characterId: nonemptySchema }, []),
  },
  {
    name: 'chats.access',
    args: 'ID [--grants JSON|@file --expected-revision N]',
    summary: 'User or Secretary: list or replace the explicit read/send grants for one Web AI conversation',
    gui: 'Chats authorization',
    cli: { positionals: ['id'], required: ['id'] },
    inputSchema: objectSchema({
      id: nonemptySchema,
      grants: { type: 'array', maxItems: 200, items: objectSchema({ employeeId: nonemptySchema, level: { enum: ['read', 'send'] } }, ['employeeId', 'level']) },
      expectedRevision: { type: 'integer', minimum: 0 },
    }, ['id']),
  },
  {
    name: 'chats.history',
    args: 'ID [--limit N] [--before-round-id ROUND_ID]',
    summary: 'Read saved Web AI transcript rounds with cursor pagination. Employees require conversation access.',
    gui: '读取 Chats 历史',
    cli: { positionals: ['id'], required: ['id'] },
    inputSchema: objectSchema({
      id: nonemptySchema,
      limit: { type: 'integer', minimum: 1, maximum: 1000 },
      beforeRoundId: nonemptySchema,
    }, ['id']),
  },
  {
    name: 'chats.round',
    args: 'ID --round-id ROUND_ID',
    summary: 'Read one saved round in an authorized Web AI conversation',
    gui: 'Chats transcript round',
    cli: { positionals: ['id'], required: ['id', 'roundId'] },
    inputSchema: objectSchema({ id: nonemptySchema, roundId: nonemptySchema }, ['id', 'roundId']),
  },
  {
    name: 'chats.search',
    args: 'ID --query TEXT [--limit N --before-round-id ROUND_ID]',
    summary: 'Search saved prompts and replies in one authorized Web AI conversation; returns short excerpts and round IDs',
    gui: 'Chats transcript search',
    cli: { positionals: ['id'], required: ['id', 'query'] },
    inputSchema: objectSchema({
      id: nonemptySchema, query: { type: 'string', minLength: 1, maxLength: 300, pattern: '\\S' },
      limit: pageSize, beforeRoundId: nonemptySchema,
    }, ['id', 'query']),
  },
  {
    name: 'chats.attachment-read',
    args: 'ID --round-id ROUND_ID --attachment-id ID [--offset N --limit N]',
    summary: 'Read a bounded base64 chunk from an attachment in an authorized Web AI round',
    gui: 'Chats attachment',
    cli: { positionals: ['id'], required: ['id', 'roundId', 'attachmentId'] },
    inputSchema: objectSchema({
      id: nonemptySchema, roundId: nonemptySchema, attachmentId: nonemptySchema,
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 262144 },
    }, ['id', 'roundId', 'attachmentId']),
  },
  {
    name: 'chats.reply-document',
    args: 'ID --round-id ROUND_ID --file-id FILE_ID',
    summary: 'User or Secretary: export a verified Grok document or retrieve an already saved reply file',
    gui: '保存 Chats 回复文档',
    cli: { positionals: ['id'], required: ['id', 'roundId', 'fileId'] },
    inputSchema: objectSchema({
      id: nonemptySchema, roundId: nonemptySchema, fileId: { ...nonemptySchema, maxLength: 170 },
    }, ['id', 'roundId', 'fileId']),
  },
  {
    name: 'chats.request',
    args: 'ID --prompt TEXT --client-request-id KEY [--skill-ids JSON]',
    summary: 'Submit one text prompt (with optional reusable @skills) in a Web AI conversation with a send grant. Poll request-status; reuse the same key on retries.',
    gui: 'Delegated Chats request',
    cli: { positionals: ['id'], required: ['id', 'prompt', 'clientRequestId'] },
    inputSchema: objectSchema({
      id: nonemptySchema, prompt: { type: 'string', minLength: 1, maxLength: 100000, pattern: '\\S' },
      clientRequestId: requestIdSchema,
      skillIds: skillIdsSchema,
    }, ['id', 'prompt', 'clientRequestId']),
  },
  {
    name: 'chats.request-status',
    args: 'ID --client-request-id KEY [--wait-seconds N]',
    summary: 'Read the current state and saved reply of the caller’s own delegated Web AI request',
    gui: 'Delegated Chats receipt',
    cli: { positionals: ['id'], required: ['id', 'clientRequestId'] },
    inputSchema: objectSchema({ id: nonemptySchema, clientRequestId: requestIdSchema, waitSeconds: { type: 'integer', minimum: 0, maximum: 45 } }, ['id', 'clientRequestId']),
  },
  {
    name: 'chats.request-cancel',
    args: 'ID --client-request-id KEY',
    summary: 'Cancel the caller’s own active delegated Web AI request with a send grant',
    gui: 'Cancel delegated Chats request',
    cli: { positionals: ['id'], required: ['id', 'clientRequestId'] },
    inputSchema: objectSchema({ id: nonemptySchema, clientRequestId: requestIdSchema }, ['id', 'clientRequestId']),
  },
  {
    name: 'chats.models',
    args: '[--provider-id ID] [--character-id ID] [--refresh]',
    summary: 'User or Secretary: discover available models on a Web AI provider or character tab',
    gui: '读取 Web AI 模型列表',
    cli: {},
    inputSchema: objectSchema(
      {
        providerId: providerIdSchema,
        characterId: nonemptySchema,
        refresh: booleanSchema,
      },
      [],
    ),
  },
  {
    name: 'chats.model-set',
    args: 'CHARACTER_ID MODEL',
    summary: 'User or Secretary: switch active model on a Web AI character tab and persist selection',
    gui: '切换 Web AI 模型',
    cli: { positionals: ['characterId', 'model'], required: ['characterId', 'model'] },
    inputSchema: objectSchema({ characterId: nonemptySchema, model: nonemptySchema }, ['characterId', 'model']),
  },
  {
    name: 'chats.effort-set',
    args: 'CHARACTER_ID EFFORT',
    summary: 'User or Secretary: switch active thinking/reasoning effort level on a Web AI character tab and persist selection',
    gui: '切换 Web AI 思考强度',
    cli: { positionals: ['characterId', 'effort'], required: ['characterId', 'effort'] },
    inputSchema: objectSchema({ characterId: nonemptySchema, effort: nonemptySchema }, ['characterId', 'effort']),
  },
  {
    name: 'chats.tool-toggle',
    args: 'CHARACTER_ID TOOL [--enabled true|false]',
    summary: 'User or Secretary: toggle a web-native AI tool/mode (think, web_search, deep_research, image, canvas, temp_chat)',
    gui: '切换 Web AI 工具开关',
    cli: { positionals: ['characterId', 'tool'], required: ['characterId', 'tool'], booleanValues: ['enabled'] },
    inputSchema: objectSchema(
      {
        characterId: nonemptySchema,
        tool: nonemptySchema,
        enabled: booleanSchema,
      },
      ['characterId', 'tool'],
    ),
  },
  {
    name: 'chats.chrome-sessions',
    args: 'PROVIDER_ID [--refresh] [--query TEXT] [--limit N --offset N]',
    summary: 'User or Secretary: list searchable conversation entries visible in a signed-in provider sidebar',
    gui: 'Chrome 历史会话列表',
    cli: { positionals: ['providerId'], required: ['providerId'] },
    inputSchema: objectSchema({ providerId: providerIdSchema, refresh: booleanSchema, query: textSchema,
      limit: pageSize, offset: { type: 'integer', minimum: 0 } }, ['providerId']),
  },
  {
    name: 'chats.chrome-history',
    args: 'PROVIDER_ID [--url URL | --title TEXT | --character-id ID] [--limit N --before N]',
    summary: 'User or Secretary: read messages visible in one Chrome conversation without importing or sending',
    gui: '读取 Chrome 会话',
    cli: { positionals: ['providerId'], required: ['providerId'] },
    inputSchema: {
      ...objectSchema({ providerId: providerIdSchema, url: nonemptySchema, title: nonemptySchema,
        characterId: nonemptySchema, limit: pageSize, before: { type: 'integer', minimum: 1 } }, ['providerId']),
      anyOf: [{ required: ['url'] }, { required: ['title'] }, { required: ['characterId'] }],
    },
  },
  {
    name: 'chats.chrome-open',
    args: 'PROVIDER_ID [--url URL] [--title TITLE] [--character-id ID] [--name NAME] [--avatar ID | --character NAME --avatar-style STYLE]',
    summary: 'User or Secretary: open and import a Chrome sidebar conversation into a 1:1 Web AI character',
    gui: '导入 Chrome 会话',
    cli: { positionals: ['providerId'], required: ['providerId'] },
    inputSchema: objectSchema(
      {
        providerId: providerIdSchema,
        url: textSchema,
        title: textSchema,
        characterId: nonemptySchema,
        name: textSchema,
        avatar: textSchema,
        character: textSchema,
        avatarStyle: textSchema,
      },
      ['providerId'],
    ),
  },
  {
    name: 'chats.attachment-upload',
    args: '[--name NAME] [--data-base64 B64 | --path PATH] [--mime-type MIME]',
    summary: 'User or Secretary: stage an attachment in APP_HOME/chats-web/attachments for Web AI prompt upload',
    gui: '上传 Chats 附件',
    cli: {},
    inputSchema: {
      ...objectSchema(
        {
          name: textSchema,
          mimeType: textSchema,
          dataBase64: nonemptySchema,
          path: nonemptySchema,
        },
        [],
      ),
      anyOf: [{ required: ['dataBase64'] }, { required: ['path'] }],
    },
  },
  {
    name: 'chats.attachment-read-stored',
    args: 'STORED_NAME',
    summary: 'User or Secretary: read a locally staged Chats attachment by storedName for Desktop rendering',
    gui: '读取本地暂存附件',
    cli: { positionals: ['storedName'], required: ['storedName'] },
    inputSchema: objectSchema({ storedName: nonemptySchema }, ['storedName']),
  },
  {
    name: 'chats.clipboard-image',
    args: '',
    summary: 'User or Secretary: read an image or copied image file from the native OS clipboard',
    gui: '读取剪贴板图片',
    cli: {},
    inputSchema: objectSchema({}, []),
  },
  {
    name: 'chats.confirm-research',
    args: 'CHARACTER_ID',
    summary: 'User or Secretary: confirm an awaiting Deep Research plan on a Web AI character tab and stream progress',
    gui: '确认并开始深度研究',
    cli: { positionals: ['characterId'], required: ['characterId'] },
    inputSchema: objectSchema({ characterId: nonemptySchema }, ['characterId']),
  },
  {
    name: 'chats.round-action',
    args: 'CHARACTER_ID --round-id ROUND_ID --action-id ACTION_ID [--label TEXT]',
    summary: 'User or Secretary: trigger an interactive choice, approval, or confirmation button returned in a Web AI reply',
    gui: '触发回复交互按钮',
    cli: { positionals: ['characterId'], required: ['characterId', 'roundId', 'actionId'] },
    inputSchema: objectSchema(
      {
        characterId: nonemptySchema,
        roundId: nonemptySchema,
        actionId: nonemptySchema,
        label: textSchema,
      },
      ['characterId', 'roundId', 'actionId'],
    ),
  },
  {
    name: 'chats.attachment-to-bot',
    args: 'ATTACHMENT_ID GROUP_ID',
    summary: 'User or Secretary: copy a staged Chats attachment to a linked Cloud Bot conversation for sending',
    gui: 'Board 发送附件',
    cli: {positionals:['attachmentId','groupId'],required:['attachmentId','groupId']},
    inputSchema: objectSchema({attachmentId:{type:'string',format:'uuid'},groupId:nonemptySchema},['attachmentId','groupId']),
  },
]
