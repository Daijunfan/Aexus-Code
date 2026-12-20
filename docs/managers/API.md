# Aexus Bot Manager CLI 完整手册

## 开始工作

这是由根 API 和注册表生成的全局参考手册，不是权限凭据。所有角色初始化只读取真实身份和 `agents api docs` 的共享短索引；之后按需用 `agents api describe COMMAND --all --json` 或 `agents api docs DOCUMENT` 阅读，不把整册手册自动载入上下文。Core 的 Library、Bots、News 三大主视图与可选外部插件分列，执行权限仍由 Core 检查。

Secretary / Governor / Manager / Employee 是员工自身的职位。Secretary 是全局软件助手，使用本人身份管理软件；其任免仅由用户掌握。Manager 可管理 Employee；Governor 可全局管理 Employee、Manager 以及其他 Governor 的授权范围内任务，Governor 的任免由用户或 Secretary 操作；Governor 自己不能借批量删除或克隆绕过。

Manager/Governor 的职位与执行位置独立，可在本机统一工作空间运行，或创建为云端节点并绑定云主机与远端目录，已支持的原生云端引擎也允许这两个职位；Secretary 保留 Core 本地要求。目录名、群组角色与视图筛选不会授予权限。

Aexus Bot 员工通过 `agents card create` 在 Bots 中统一创建，本地员工工作空间集中保存在统一工作空间根目录（默认 `~/Aexus-bot-workspaces/<文件夹名>`，可通过 `agents settings set --employee-workspaces-root` 配置）。所有职位都完成简短隐藏初始化，待 ready 后再派发任务；不执行文档示例或预加载全部 API。固定员工 ID 与临时 sessionId 从 `session.status` 获取；按单命令 schema 选择 `employee` 或 `id`。引擎内置子 Agent 不替代注册员工。

员工可改显示名，既有目录与 ID 保持固定。所有管理操作走已认证的 Core API（原生 `aexus_bot_api` 或同一 CLI），不直接修改宿主 JSON。`api.list` 紧凑目录 → `api.describe` 单命令 schema → 执行 → 回读；升级后用 `apiRevision` 确认契约。大结果按 `api.result` 续读，不为获取结果重复写入。返回发送成功只表示请求已接受，完成状态需继续查询。错误恢复与参数示例见 `core/secretary-api`。

按操作系统创建云端员工先使用 `host list --summary --json`，按 os / distribution 选择已登记主机，在 `agents card create --title NAME --host-id ID --remote-dir DIR` 中直接绑定云主机与远端目录；职位名称不代表操作系统，也无需先建团队。私聊记录与附件储存在独立的本机 `APP_HOME/direct/` 中，与员工自身 `cwd` 工作空间完全解耦。

每条输入独立选择回复位置：原生会话、CLI 或没有私聊/群聊来源标签时直接用原生正文；Message 私聊来源使用 `direct.post`，群聊来源显式向原群 `chat.post` 或调用 `aexus_bot_discussion_post`。用户本条明确要求其他目的地时再切换，不沿用历史来源。不要给自己调用 `session.send/enqueue` 冒充私聊。旁观消息静默阅读，不自动续聊。Messages 私聊仅展示显式发布的回复，完整原生对话在嵌入的 Agent 工作台会话中保留。

## 根项目 API 全文

# CLI and Core API

## Reddit 订阅

`channel.source-add` 接受 `plugin: "reddit"` 与社区或用户主页，例如 `r/MachineLearning`、`https://www.reddit.com/r/MachineLearning/`、`https://www.reddit.com/user/author/`。别名与大小写归一到同一来源，帖子链接与混合社区聚合地址不能作为来源。默认归入 Reddit 频道，默认每 1800 秒检查一次，实际请求还受采集服务统一节流和失败冷却约束。

新增、停用、恢复、搜索、分类、频道授权和服务器应用回执沿用现有接口与 Secretary CLI。当前适配器读取服务器可访问的公开 Atom 内容，保留作者、原始时间与帖子链接；RSS 不提供完整评论树或可靠投票计数，不虚构这些字段。详见 [Reddit 频道](../../docs/REDDIT_CHANNELS.md)。

## Message context actions

`messenger.message` accepts `reaction` for a channel news item as a personal Aexus annotation, using the existing reaction enum; `""` removes it. It does not modify imported Telegram reaction counts, original content, source timestamps or read receipts. News still rejects personal hide/pin patches. `saved` continues to use canonical `channel.save` storage. The desktop and Web context menus use these same authenticated operations.

## 知乎与 LinkedIn 频道

`channel.source-add/sources/source-update/source-remove` 和 `messenger.social/directory/folder-save` 接受 `zhihu`、`linkedin`，沿用原用户/Secretary 管理权限及频道读取授权。公开来源的真实采集范围、候选身份核验与访问错误见 [知识频道](../../docs/KNOWLEDGE_CHANNELS.md)。订阅确认不等于内容采集成功；新平台不借用其他平台凭据。



## 聊天选择题与用户决策

`question.ask/get/list/wait/answer/cancel` 是私聊/群聊中的应用选择卡，独立于原生引擎审批。选项数量不固定，自动增加 `other` 自由文本；有限等待必须声明 fallback，`timeoutSeconds:null` 一直等待用户。只有真实用户能 answer。新消息、连接关闭和重启都不会覆盖 pending 记录。`question.wait` 每次最长 25 秒，pending 时让出当前任务，不用循环模型轮次等待。

## Native bot and group CRUD

Dot and Grok Bot actions use the authenticated Core and the signed-in Chrome webpage. The Bot profile exposes verified browser controls, and unavailable controls return explicit errors. See [Dot & Grok Chrome relay](../../docs/BOT_WORKERS.md).

## Published group files

`conversation.files {conversation:"group:ID",state?:"active"|"trash",query?,author?,sort?,offset?,limit?}`
projects unique published files, with full names, current size/version, latest source
message, reference count and available actions. Search matches filenames; sort is
`newest`, `name` or `size`. It reads metadata only and never marks messages read.
Multiple posts sharing one mutable workspace path produce one file row. Trashed
versions have separate receipt IDs. Native Dot/Grok files are explicitly read-only.

`conversation.file-trash {conversation,files:[{path,version}]}` moves 1–100 published
files to recoverable trash. It validates the whole batch before moving anything,
checks versions again at each move, rejects symlinks/non-files and records the real
actor. The same old-version retry returns the existing trash receipt. A restored or
replaced file has a new version and cannot be removed with an old request.

`conversation.file-restore {conversation,files:[{path,trashId}]}` restores the original
locations. It preflights the batch, rejects mismatched receipts, and never overwrites
a newly created same-name file. Restore receipts support retries after lost replies.
Filesystem errors roll back completed moves where possible; remaining recoverable
state is reported explicitly. Trash metadata is persisted atomically before a move.

Every current group member has the existing equal shared-content rights; user and
Secretary administer without joining. Membership is rechecked on every operation.
Original posts, author identities, task inputs and read/delivery receipts are retained.
Message attachment cards show unavailable/removed state and stop offering a broken
download after removal, then reconnect after restoration. There is no permanent purge
operation in this interface. Generic workspace trash/restore remains compatible.

```sh
agents conversation files group:GROUP_ID --query report --sort size --json
agents conversation file-trash group:GROUP_ID --files @selected-versions.json --json
agents conversation files group:GROUP_ID --state trash --json
agents conversation file-restore group:GROUP_ID --files @trash-receipts.json --json
```

## Group delivery recovery

Group publication and recipient execution are separate. A persisted post/PDF stays in
the group even when a recipient has not received it. Direct execution and configuration changes still require normal control.

`chat.retry {id,messageId,employeeIds?}` is an explicit user/Secretary operation.
An interrupted recipient can be retried after a restart even when a task ID or
receipt exists. Check for earlier effects before retrying. A failed recipient is
eligible only if it has no task ID, delivery/read receipt or matching recorded input.
Core preserves the original post, attachments and sender, records the retry actor,
and rechecks membership, credentials, current role and control at dispatch.
Completed recipients are excluded. The result reports `message`, `retriedEmployeeIds` and
`skippedEmployeeIds`. CLI: `agents chat retry GROUP_ID --message MESSAGE_ID`.
Closing/Stop/restart preserves truthful interruption states; it does not silently
rerun old messages. The receipt details provide an explicit recovery control.

`chat.send` also accepts optional User/Secretary `mode:"enqueue"|"steer"` (default
`"enqueue"`, CLI `--mode steer`) and `chat.steer {id,messageId,employeeIds?}`
(CLI `agents chat steer GROUP_ID --message MESSAGE_ID [--members JSON]`) promotes
an already-queued text group message directly into currently running steer-capable
work turns in the same group and topic (removing the queued entry before steering so
it never runs twice, deferring queued dispatch while steering is in flight, and
restoring it to its original queue position if the engine rejects the steer).
Attachments and read-only channels require `enqueue`/reject steering; idle or
non-steering recipients remain cleanly queued or start immediately without error.
The result of `chat.steer` reports `message`, `steeredEmployeeIds`,
`skippedEmployeeIds` and per-recipient `skipped` reasons. Delivery receipts record
`steeredAt`/`steeredBy` and settle alongside the active turn when it completes,
fails, or is interrupted (including if the turn finishes while `steer` is in flight).

## Native tool discovery and large results

Use `api.list {compact:true,prefix:"channel.",offset:0,limit:40}` for paged summaries,
then `api.describe {command:"channel.list"}` for the exact schema. Native tools
default to compact discovery; Core/CLI retain their complete array by default.
Identity, discovery and schema responses include `apiRevision`. Native argument
preflight uses these canonical schemas without coercion or automatic field aliases;
domain and authorization checks still run in Core. Unknown commands and malformed
arguments return actionable errors without dispatching an operation.

Oversized native text responses return a successful `api-result-page`. The source
operation already completed. Follow `nextCall` with `api.result`, retaining `path`
when supplied, or select a JSON Pointer such as `/data/items/0`. Concatenated
`content` pages recover the original JSON. Results are scoped to the same principal,
credential and client, expire after 15 minutes, and are cleared on restart or
capacity eviction (32 responses / 64 MiB total). Never repeat a write merely to
retrieve its response: read its record or receipt first. Images remain native
image blocks; their continuations contain text/metadata, with no duplicate base64.
See `core/secretary-api` for parameter examples and recovery rules.

## Reply destination

Native session, CLI and untagged native inputs use the Coding Agent's ordinary text response.
They do not call `direct.post` just because the reply is addressed to the user.
Message private inputs carry a current-message source tag and use `direct.post`;
group inputs carry their group name/ID and use `chat.post` or the scoped discussion
tool. A user's explicit cross-conversation request overrides that default. Each
input has its own source; never inherit the preceding input's reply destination.
Native reasoning, tools and all exact application wrappers remain in the native Agent conversation.

## Live character catalog

The default catalog includes Fate, Attack on Titan, Hunter × Hunter, Demon Slayer and The Garden of Sinners chibi companions.
Earlier portraits retain their catalog IDs in the archive. For example,
`agents avatar list --query Eren --json` finds `titan-eren-chibi`. The personal profile can use an active avatar or a
profile photo shared across private, group and channel messages.

Use `avatar.list` for currently enabled characters, `avatar.list --status archived`
for archived entries and `avatar.get ID` for availability, usage and revision.
User/Secretary `avatar.update ID --enabled true|false` changes availability for
portraits in the active series. Omit appearance in `card.create`, or call `card.avatar ID` without
appearance fields, for a random current enabled character. Query instead of keeping
a hard-coded list. See `agents api docs core/avatars` for the full contract.

## File workspace browser and ownership filters

The Files/Assets panel projects the existing Library, Bots and News workspaces.
Display names come from live employee/conversation identities; physical names,
workspace bindings and message histories are not renamed or copied when filtering.

```sh
agents assets tree --view Messages --employee EMPLOYEE_ID --json
agents assets children 'group:GROUP_ID' --employee EMPLOYEE_ID --limit 100 --json
agents assets search --kind document --sort modified --json
agents assets search --employee EMPLOYEE_ID --view Messages --storage local --json
agents assets locate 'WORKSPACE_ID|ENCODED_RELATIVE_PATH' --json
```

`assets.tree` includes current `facets` (stable employee IDs plus names, hosts, and
conversations). `assets.tree/children/search` accept optional `view`, `host`,
`employee` and `conversation` filters. An employee scope includes that employee's
personal files, named group/channel subfolders and related user originals; it does
not attribute peer-owned files to that employee. Filters never grant file permission.
`assets.search` also accepts `kind` (all/document/image/audio/video/code/archive/other),
`storage` (local/remote/cloud) and `sort` (name/modified/size). Query text treats `%`
and `_` literally. `offset/limit`, current ownership and read-only flags remain in
the response. Search results contain real source references, not duplicate copies.

`assets.locate {id}` resolves a returned asset ID to `node`, `workspace`, `parent`,
`breadcrumbs` and `canReveal`. This read-only human operation does not launch Finder
or download cloud documents. The UI folder button uses it to open the source folder
inside the application. Virtual view nodes have no filesystem target. Finder is a
separate desktop-only action for physical local files; remote files keep their
original host. Cloud-only records locate their channel, and only an explicit
open/download action calls `channel.file-download`.

For `assets.file`, use a node's `location.asset/path`, or a returned encoded nested
asset ID. Published channel image references include `postId/mediaId`; old
media-ID-only references remain compatible. All original workspace/conversation
checks, read-only published attachments, optimistic file hashes and copy semantics
remain in effect. File operations and downloads do not mark messages read or run Agents.


Start `npm run serve` (no window), or open the desktop. Both expose the same
Core over a private Unix socket on macOS/Linux or a data-directory-scoped named
pipe on Windows. The default data directory is `~/AgentsCompany`.
Run `node bin/agents help` for help. Every data command accepts `--json`.
Aexus Bot also provides `node bin/anexus` (or installed `anexus`); it is an alias of
`agents` with the same commands, authentication, data directory and API protocol.

## Native API execution and focused discovery

Two native tools cover application work: `agents_company_documentation` reads the
identity/index/exact schema, and `agents_company_api {command,args?}` executes an
existing Core command using the current employee identity. It uses the same dispatcher
as desktop, browser and CLI, with no shell or operator token.

`api.list {prefix?,search?,all?}` narrows the catalog without changing its permission
filter. `api.describe {command,all?}` returns the exact command contract. Deprecated
`management.request/decide` and `config.engine` are absent from normal
API discovery; `--all` describes their replacement or retained compatibility behavior.
No second task store, duplicated CRUD tool family or nested `api.call` Core route exists.

```sh
agents api list --prefix channel. --json
agents api describe channel.list --all --json
agents api call library.search --args '{"query":"report","limit":20}' --json
```

`agents api call` is a CLI spelling for a raw existing command payload, including
parameters without a short flag. It uses the same authenticated transport and returns
the same result/error. It neither launches a service nor grants execution permission.

Native read-only calls require no extra approval. Writes require a user decision in
Ask/acceptEdits/auto, are permitted without another prompt in Full access, and are
rejected in dontAsk or native planning mode. Mixed/unknown operations default to writes;
`conversation.file` read operations and unpatched `channel.settings` are classified
from their arguments. Initialization and private shared-message reading cannot use
the executor. Credential, current turn and permissions are checked again after waiting
for approval. Native permission is independent of application role authority.

Errors are returned as tool errors; successful calls contain `{ok:true,data}`.
There is no automatic write retry. Read back after an uncertain response and use the
existing request keys/revision checks instead of guessing whether a mutation occurred.

The full GUI/API comparison is available as `core/secretary-api`
(`docs/SECRETARY_API_PARITY.md`).

## Google Antigravity

Stable engine ID `antigravity` uses the official `agy acp` stdio protocol. It is available in Settings, employee/Worker creation and the same authenticated CLI/API. Native model, `thought_level`, default/plan mode, commands, images, approvals, cancellation and resume use the existing ACP adapter. Workers receive no employee prompt, initialization turn or Core MCP tools; employee MCP calls retain the real employee principal. Core-local workspaces are supported; unsupported remote/strict-isolation operations fail explicitly.

```sh
agents engine check --engine antigravity --json
agents engine models --engine antigravity --json
agents engine models --engine antigravity --model NATIVE_MODEL_ID --json
agents engine providers --engine antigravity --json
agents engine install-plan --engine antigravity --json
agents engine install --engine antigravity --confirm --json
agents card create --title Analyst --engine antigravity --json
agents worker create --engine antigravity --cwd /path/to/project --title Google --json
```

`engine.models` accepts optional `model` for native ACP engines to inspect the selected model's current reasoning options without inference. Google uses its native sign-in/configuration, not an application URL/key override. If sign-in is missing, run the configured executable with `acp --login` once on the Core host; discovery never launches OAuth. A configured native API key may authenticate through `gemini-api-key`; native credentials are never exposed in responses. CLI 1.5.9 downloads are pinned to Google's official Storage objects and SHA-512. Native account eligibility, provider availability and quota are separate from protocol/configuration checks. See [adapter boundaries](../../docs/ENGINE_ADAPTERS.md#google-antigravity).

## DeepSeek Harness

The stable engine ID is `deepseek`; the native executable is `dsh`. The adapter uses
Harness's official ACP profile and the same authenticated Core operations as other
employees. Programs and inference run on the Core host; cloud-native execution is
unsupported and never falls back to another host. Existing native `DSH_HOME`
(default `~/.dsh`) providers and credentials remain authoritative. No provider key
or second model connection is stored in Aexus Bot.

```sh
agents engine check --engine deepseek --json
agents engine models --engine deepseek --json
agents engine providers --engine deepseek --json
agents card create --title Engineer --engine deepseek --permission acceptEdits
agents worker create --engine deepseek --cwd /path/to/existing/project --title Harness
agents engine install-plan --engine deepseek --json
```

Model IDs use the provider/model values returned by `engine.models`, for example
`deepseek-official/deepseek-v4-flash`; wire tuple IDs stay inside the adapter.
`config.effort` uses native choices (`none`, `low`, `high`, `max` for the official
DeepSeek route). `default` queries a fresh native session's default without inference.

Read only / Workspace write / Full access map to Harness's native permission presets.
Idle permission changes resume the same native session and apply the selected preset
through the native permission service; persisted native permissions cannot silently
survive a requested downgrade. Tool and Core approvals remain caller-scoped. Core
employees use separate native session/storage directories and cannot launch native
child Agents or independent native Goal continuations; use Core delegation instead.
Worker runs the original Harness ACP engine through a small terminal client with no
Aexus principal, onboarding or Aexus MCP tools. Multiline tasks stay one message;
`:help`, `:models`, `:model provider/model`, `:effort off|low|high|max`, `:allow`, `:deny`
and `:exit` control that native terminal. Work files and native history survive removal.

ACP `session/resume` restores persisted native identity; Core's own transcript supplies
history because Harness does not replay it. Images, native Plan mode, cloning, steering
and native background-process administration are not advertised. Unsupported operations
fail explicitly. Credential parse failures identify the source file without echoing its
contents or breaking the other engines' discovery.

The optional managed installer downloads the fixed official npm launcher with SHA-512
verification, uses the committed dependency lock, and disables lifecycle scripts.
It requires Node.js >=24.9 and npm; an existing Desktop-provided `dsh` can use its own
bundled runtime. Installation never changes global PATH or replaces existing native
credentials. Native validation uses loopback model fixtures; real-provider verification
is a separate explicitly authorized `engine.probe` call.

## Chats, Bots and News: primary views and centralized workspaces

Three primary Core views exist: **Chats** (`chats`), **Bots** (`messages`), and **News** (`news`). Chats hosts Web AI conversations, Web AI groups and Boards. Bots hosts Dot and Grok Cloud Bots, employee creation, direct messaging, group chats and embedded native Agent workbenches. Legacy Chats links to `dot-grok` open Bots. News hosts subscribed channels (`channel.*`). **Library** is accessible inside Settings (`view.open { kind: 'settings', settings: 'library' }`, or backward-compatible `view.open { kind: 'library' }`) and hosts the folder shelf, Saved Clips, workspaces, basic file viewing, global search and Cloud Hosts.

### 内置网页、会话存档和发送间隔

桌面版 Chats 的 Focus 区显示本地时间线，Web 区打开同一服务的网页。内置网页由用户在应用内登录。可选的 Chrome 扩展使用独立连接。升级后如需使用扩展，请在 Chrome 重新加载 `chats.status.extensionDir` 对应的扩展。`chats.connect` 查询是否已连接。`chats.sync-chrome-auth` 保留旧命令名，仅刷新连接状态。不会从外部浏览器导入凭据。旧的 DevTools 和 macOS 辅助功能传输已停用。

“从本机移除”（兼容接口 `chats.delete`）仅移除本地会话，不删除网站对话或注销账号。本地目录 `APP_HOME/chats-web` 保存会话、轮次、网页链接、讨论板和已上传附件。生成中定期保存已有文本，重启后未完成的轮次标为中断。内置网页在查看及离开时读取已加载、生成完毕的对话。重复导入时保留原有轮次与附件。新建空对话前，原有记录另存为可读会话。网页提供的可读内嵌位图独立保存，使用 `chats.history` 的 `replyDocuments[].attachment` 和 `chats.attachment-read` 读取。外部网站上未打开的会话、需另行下载的文件和外链资源不保证离线可用。使用 `chats.remote-sessions` 和 `chats.remote-open` 选择导入网页可见的历史会话。

在同一 Core 进程中，Chats、群组、Board 和共用发送器的 Cloud Bot 按厂商串行提交。每次提交结束后等待 500 至 520 毫秒才允许下一次同厂商提交。等待期间取消不会解除前一条的锁。不同厂商可并发。使用 `chats.protocol-status` 的 `vendorRateLimit` 检查最近 32 次调度。网站自行处理的手动操作不经过 Core 队列。

网页需要登录、要求验证、限流或无法确认回复时，检查原网页，应用不自动重发。网页支持的模型、工具和历史取决于当前页面可见的操作。外部连接器的首次授权和专用账号选择在对应网站完成。

- **Bot 流式跟踪**：`bot.follow ID` 订阅 `bot:stream` 事件流，实时输出 Dot/Grok Bot 的思考、增量与完成状态。

A Worker is a separate native runtime (`worker.*`) and never passes through employee onboarding, role instructions or Aexus message wrappers. Only explicit Worker input enters its own native conversation; native user configuration and its own history remain. Existing Worker IDs, workspaces and native sessions are not migrated or replaced.

```sh
agents view select chats --subpage web --json
agents view open settings --setting library --json
agents view select messages --json
agents view select news --json
agents view open news --channel CHANNEL_ID --json
agents view open library --section hosts --json
agents worker create --engine codex --cwd /path/to/existing/project --title Worker --json
```

Selecting an already active primary view is idempotent and uses the ordinary exit guard. Presentation writes remain ordered per client in both UI transport and Core. Rapid navigation and a following Settings/file-detail action cannot overtake one another; reads, draft saves and other clients remain available during an exit guard.

### Multi-AI Board 管理、广播发送与独立授权

Multi-AI Board 定义、历史轮次与员工授权统一持久化在 Core（`APP_HOME/chats-web/boards.json` 与 `boards/<id>.json`），界面操作与 CLI 完全对齐。用户与 Secretary 可通过完整 `chats.board-*` 接口全权管理与发送：

- **管理与新建发送配置**：`chats.board-list`、`chats.board-get ID`、`chats.board-save --name NAME [--id ID --expected-revision N --default-slots JSON --fresh-per-send true|false --targets JSON --muted JSON --columns auto|1|2|3 --system-prefix TEXT --pinned true|false]`（支持持久化默认新建群发槽位 `defaultSlots` 与 `freshPerSend`；新建的 Board 专属会话带 `boardId` 标记，与独立 1:1 单聊隔离）、`chats.board-member-add ID --targets JSON`、`chats.board-member-remove ID --targets JSON`（仅移出 Board，不删除原 1:1 会话或 Bot）、`chats.board-delete ID`（仅删 Board 定义/历史/授权，不删底层会话）。
- **广播发送、一键自动建会话群发与综合裁决**：`chats.board-send ID [--prompt TEXT] [--attachments JSON] [--skill-ids JSON] [--composer-selections JSON] [--targets JSON] [--spawn-fresh true|false] [--use-prefix true|false] [--async]`、`chats.board-quick-send --slots JSON [--board-id ID | --board-name NAME] [--prompt TEXT] [--attachments JSON] [--skill-ids JSON] [--composer-selections JSON] [--replace-targets true|false] [--include-existing true|false] [--async]`（无需提前新建会话，按厂商 × 聊天/任务模式 × 模型/推理强度 × 数量自动新建专属会话并群发；Node Core 全局兜底同一 LLM 厂商任意两会话间隔 `>= 500ms` ±10ms，并在首包前的瞬时限流/提交冲突下自动触发延迟重试兜底）、`chats.board-stop ID [--turn-id T --target-key KEY]`、`chats.board-history ID [--limit N --before-turn-id T]`、`chats.board-turn ID --turn-id T`、`chats.board-turn-save ID --turn-id T [--prompt TEXT --wire-prompt TEXT --turn-kind broadcast|critique|peer-review --quoted-ref JSON --winner-key KEY|null --results JSON]`（跨桌面端与 Web 端实时同步轮次与最佳回答标记）、`chats.board-clear-history ID [--turn-id T]`、`chats.board-synthesize ID --turn-id T --synthesizer-id CHAR_ID [--mode compare|best|code_review|custom]`。
- **Board 引擎**　每个 Board 保存一份声明式规则，仅用户与 Secretary 可用。通过 `agents chats board-engine-get ID` 读取，`board-engine-preview` 预览，`board-engine-save` 整体替换，`board-engine-enable` 启停，`board-engine-run` 手动执行，`board-engine-emit` 发送事件，`board-engine-history` 查看回执，`board-engine-stop` 取消运行，`board-engine-delete` 删除引擎。完整示例和定时、变量、条件语法见 `agents api docs core/chats`。通过 `agents api describe chats.board-engine-save` 查看 schema。
- **Board 独立员工授权（与 1:1 单聊与私有员工严格隔离）**：`chats.board-access ID [--grants JSON|@file --expected-revision N]` 单独授予或撤销员工对指定 Board 的 `read` / `send` 权限。即使员工拥有该 Board 内全部网页会话的个人 `chats.access` 授权，未获 `chats.board-access` 仍无法发现、读取或操作该 Board；反之，获 `chats.board-access` 的员工可通过 `chats.board-list`、`chats.board-get`、`chats.board-history`、`chats.board-turn` 及（具备 `send` 时）`chats.board-request` / `chats.board-request-status` / `chats.board-request-cancel` 操作该 Board，但绝不会获得其中任何单个 1:1 网页会话、私有员工或未单独授权 Cloud Bot 的访问权。详阅 [docs/CHATS_API.md](../../docs/CHATS_API.md)（`api.docs core/chats`）。

```sh
agents chats board-save --name "架构对比板" --targets '["web:CHAR_A","web:CHAR_B"]' --columns 2 --json
agents chats board-send "$BOARD_ID" --prompt "对比两者一致性保证" --json
agents chats board-access "$BOARD_ID" --grants "[{\"employeeId\":\"$EMPLOYEE_ID\",\"level\":\"send\"}]" --expected-revision 0 --json
agents chats board-request "$BOARD_ID" --prompt "评估延迟" --client-request-id "brd-001" --json
agents chats board-request-status "$BOARD_ID" --client-request-id "brd-001" --wait-seconds 30 --json
```

### Chats 群组

在 Chats 的 Web AI 列表新建群组并选择成员。每个成员使用这个群组专属的网页会话，接收用户发送的正文和附件。成员回复在 Aexus 的同一时间线中独立流式显示。变更成员会保留已产生的历史。恢复发送已排队的消息时，Core 核验保存该消息时的群组版本。

用户或 Secretary 可通过 `chats.list` 查看 `groups`，通过 `chats.group-save` 创建或按版本修改成员，通过 `chats.group-send` 发送。发送返回的 `runId` 可以使用现有 `chats.follow` 订阅。每轮的 `groupTurnId` 将同一条用户消息对应的成员回复归在一起。

```sh
agents chats group-save --name '方案讨论' --members '["CHARACTER_A","CHARACTER_B"]' --json
agents chats group-send "$GROUP_ID" --prompt '分别提出一个方案' --async --json
agents chats follow "$RUN_ID" --json
```

### 从 Bots 员工访问 Chats

`chats.list` 返回 `characters`（Web AI 会话）和 `bots`（已授权的 Dot 与 Grok 房间）。员工使用自己的 CLI 凭据，只能发现已获授权的会话。通过 `--provider-id` 筛选时只返回对应的 Web AI 会话。

用户或 Secretary 可查看并替换单个 Web AI 会话的授权。`read` 允许读取会话、历史和轮次附件，`send` 额外允许提交消息。省略 `--grants` 查看当前 `revision`，修改时回传该版本。传 `[]` 撤销全部普通员工授权。

```sh
agents chats access "$CHAT_ID" --json
agents chats access "$CHAT_ID" --grants "[{\"employeeId\":\"$EMPLOYEE_ID\",\"level\":\"send\"}]" --expected-revision 0 --json
```

员工可按轮次分页读取、搜索并取回附件。历史页内部按原对话顺序排列，搜索结果按最近轮次优先。用返回的 `nextBeforeRoundId` 读取下一页，直到其为空。附件数据为 Base64，按 `nextOffset` 续读，每次最多 256 KiB。

```sh
agents chats list --json
agents chats get "$CHAT_ID" --json
agents chats history "$CHAT_ID" --limit 30 --json
agents chats search "$CHAT_ID" --query '关键词' --json
agents chats round "$CHAT_ID" --round-id "$ROUND_ID" --json
agents chats attachment-read "$CHAT_ID" --round-id "$ROUND_ID" --attachment-id "$ATTACHMENT_ID" --json
```

已获 `send` 的员工可以向一个会话提交一条文本消息，再读取本人请求的部分或最终回复。每个会话按调用身份和 `clientRequestId` 去重。同一请求重试沿用原键与原正文，新一轮使用新键。`streaming` 表示已接受、排队或生成中，随后进入 `done`、`error` 或 `interrupted`。清空历史后旧键仍不可重发。取消只作用于本人对应的请求。

```sh
agents chats request "$CHAT_ID" --prompt '整理当前会话里的待办' --client-request-id "$KEY" --json
agents chats request-status "$CHAT_ID" --client-request-id "$KEY" --wait-seconds 20 --json
agents chats request-cancel "$CHAT_ID" --client-request-id "$KEY" --json
```

Dot 与 Grok 继续由 `bot.access` 管理成员授权。`bots[].directEmployeeId` 存在时使用 `direct.history` / `direct.send`，群组使用 `bots[].conversation` 对应的 `chat.history` / `chat.send`。`schedule.create` 的员工任务可调用这些 CLI，调度执行见 [定时与重复读取 Chats](../../docs/SCHEDULER.md#定时与重复读取-chats)。

### 会话原生应用与技能

Chats 使用 `chats.composer-options ID --trigger @` 查看候选，加 `--refresh` 从当前网页同步。外部 Bot 继续使用 `bot.composer-options`。连接器的本地记录用于提示，提交前要在当前页面匹配和确认所选项。`nativeSelections` 记录网页选中回执，不代表远端工具执行成功。没有可验证的应用时停止提交。启用深度研究后，当前轮次出现明确的研究计划启动按钮时，Core 通过同厂商发送队列确认一次。澄清问题及涉及付费或额外授权的操作留给用户处理。

### 回复文档

`chats.reply-document ID --round-id ROUND_ID --file-id FILE_ID` 首次使用时通过原会话对应的 Grok 文件卡导出 PDF、DOCX、XLSX 或 PPTX，单文件上限 20 MiB。已存入本地的文件从原轮次直接返回，使用 `chats.attachment-read` 分块读取。无法核对原问题、文件卡或格式时停止，未自动重发问题。预览范围见 `agents api docs core/chats`。

### 工作流与提示词

工作流可通过 `spec.perProvider[providerId]` 独立配置 `mode` 和 `connectors`。预览列出每条消息的生效选项。执行前检查各服务的本地应用目录，每次提交前核验网页选择，失败时停止后续发送。

`chats.workflow-list` 读取保存的条目和最近运行状态。`chats.workflow-preview --spec JSON` 展开序列，不发出请求。`chats.workflow-save --spec JSON` 保存条目。编辑时额外提供 `--id ID --expected-revision N`。执行使用 `chats.workflow-run ID --expected-revision N`，停止使用 `chats.workflow-stop RUN_ID`，删除条目使用 `chats.workflow-delete ID --expected-revision N`。当前最多执行一个工作流，收到上一条回复后默认等待 8 秒。每批最多 20 个新会话，异常、取消或重启均不自动重放。格式和示例见 `agents api docs core/chats`。

`card.create --client-request-id ID` recovers the same accepted employee after a lost
response. It keeps the workspace, engine, appearance and initialization identity;
it never schedules another initialization for that retry. Changed fields fail, and
current role/visibility checks still apply. Employee creation bookkeeping is internal.

**Add Worker** creates a separate native CLI with an engine logo rather than a
character. User/Secretary may omit `employee` and supply an existing local `cwd`
for an independent Worker; only user/Secretary may control it. A Secretary omitting
both employee and cwd retains the existing self-owned Worker shorthand. Supplying `employee`
keeps the existing direct-owner and workspace/host boundaries. Employees who omit
`employee` still own their Workers; this never grants control of independent Workers. Starting, interrupting, stopping and removing them use the existing `worker.*` APIs.

Browser tabs have separate client identities even when duplicated; reload retains that tab's route. After an event-stream reconnect, the UI refreshes current catalogs and histories without replaying tasks or replacing a local unsaved draft.

`terminal.input` resolves after the broker has written the whole
packet to the PTY. This confirms transmission, not task completion. The UI sends
keyboard packets in order, waits before switching terminals, and pauses on an
uncertain transmission. **Reconnect terminal** reads current output without
replaying uncertain or unsent keys. Terminal viewport padding is outside the
measured xterm area so native status rows remain visible.

## Message filtering and dynamic categories

The current Bots presets are Local Bots, Cloud Bots and Groups. News has separate
Social Media and Employees filters. The directory returns one entry per aggregate
platform channel. Use `messenger.social` for the authors within each platform.

`messenger.state.categories` projects `type:local`, `type:outsource`, `type:groups`,
`type:channels` and `type:bot-channels`, followed by custom `mf_*` categories.
`folders` stores the user's editable records. Older clients can still use
`type:private` in directory and order requests to combine local employees and cloud
bot endpoints. Query a single category with `messenger.directory {folder:"type:local"}`.
Omit `folder` for All, or use the single `type` option.
User and Secretary can reorder the category row with
`messenger.reorder {scope:"categories",order,expectedOrder}`
and reorder a fixed filter's conversation list using its `type:*` ID as `scope`.

`messenger.directory` lists current workers, groups and parent channels
without loading messages, starting engines or acknowledging reads. It is available to
the user and Secretary. The Message sidebar has All followed by category buttons.
Only one category is selected; repeated clicks keep the same category active.
The current category is remembered on this client; All always opens the full inbox.
Archiving hides a conversation only from All. Fixed and custom category lists still
include their archived conversations, and offer no archive/restore controls.
Telegram, X and YouTube each appear once as an aggregate channel; author subscriptions
remain available through their source selectors and APIs. CLI type queries remain
available independently of the sidebar presentation.

```sh
agents messenger directory --type groups --json
agents messenger directory --type private --query "Research" --json
agents messenger directory --type x --json
agents messenger directory --folder CATEGORY_ID --archived include --offset 0 --limit 100 --json
```

Types: `all`, `private` (employees, management roles and all native Bot endpoints, including Grok rooms), `outsource` (Dot/Grok bots
and native Grok rooms), `groups` (ordinary groups), `channels` (parent channel containers), and
`telegram`, `x`, `youtube` (one aggregate channel per platform).
Search matches names, Team/role/engine labels, group member names or platform/accounts.
`archived` is `exclude` by default, `only`, or `include`, and applies only to an
All query. With a category (`folder` or a non-All `type`), archive filtering is
inactive and both archived/non-archived entries are returned. `limit` is 1–200, default 100.
The result contains `entries`, `total`, `hasMore`, `offset` and per-type `counts`.
Counts include the search/category/archive constraints but precede the type selection.

Dynamic categories must store `include: outsource|private|groups|channels|telegram|x|youtube` rather than
a one-time ID list. They follow creation and deletion immediately; source rules also
follow subscription enable/disable. Explicit `conversations` and `excluded` selections
remain intentional overrides. Category names are labels and never silently determine
membership. Convert an old static category with `messenger.folder-save`, preserving its
ID/name and passing `conversations:[]`, the intended `include` and `expectedRevision`.
Deleting a category never deletes its objects, histories or workspaces.

The All Conversations button always selects All and clears the current search.
Switching categories clears the search,
so a previous platform query cannot hide a group or worker category. Archived objects
remain in the existing unified archive and are queryable with `--archived include`.

## Personal message avatar

The user can upload a personal PNG, JPEG, GIF or WebP image up to 8 MiB, choose an
existing `avatar.list` ID, or reset to the default person icon. Group and channel
messages resolve Agent portraits by their real author employee ID; changing an avatar
never changes the stored author, role, permissions or message text.

```sh
agents messenger profile --image '@my-avatar.json' --json
agents messenger profile --avatar byte --json
agents messenger profile --avatar null --json
agents messenger state --json
```

The image JSON is `{name,mimeType,data}` with base64 image bytes. Core validates the
signature and size using the same validator as channel images. `messenger.state.profile`
contains only an avatar ID or `{image:{sha256}}`; image bytes live separately from drafts
and preferences. `messenger.profile-image --sha256 HASH` reads the currently saved image.
Both profile commands are user-only, including when called by a Secretary. Changes are
persisted and broadcast to connected clients. The Messages heading opens the editor.

## Employee profile across views

```sh
agents card profile EMPLOYEE_ID --json
agents card profile EMPLOYEE_ID --offset 12 --limit 12 --json
```

`card.profile {id,offset?,limit?}` is a read-only `employee.read` projection. It returns
`employee`, `company`, `memberships` and `canEditProfile`. No engine opens,
read receipt changes or directory creation occur merely by viewing the profile.
`offset` is nonnegative; `limit` defaults to 12 and accepts 1–100.

Aexus identity includes Team, management role, fixed engine, personal workspace,
Team root and execution location. Memberships describe current groups as `member`
and current channel administrator assignments as `administrator`, independent of
Aexus management rank. Each entry includes the stable conversation reference,
shared root and the employee's named first-level subdirectory. Applications use
these returned paths rather than reconstructing them from display names.

No action prompts, credentials, private message bodies or other employees' private files are returned.
Non-application administrators see only conversation memberships within their own member scope.

Employee Details keeps management role and engine read-only. The existing separate
role-management API retains its authorization; profile edits only change supported
display fields. Character choices are loaded after an explicit change request.
Aexus and Messages use the same profile and original employee identity.

The user opens **Workspaces → User originals** to edit shared root files through
`conversation.file`. Employee APIs keep originals and peer folders read-only while
allowing their own named subfolder and explicit copying to the personal Workspace.
See [CONVERSATION_WORKSPACES.md](../../docs/CONVERSATION_WORKSPACES.md) for exact operations.

## Custom categories and social elements

Messages has no mandatory All category. Users can name, reorder and delete every
category. With no category configured, the existing inbox remains accessible;
deleting a category never deletes its employees, groups, subscriptions or history.

```sh
agents messenger social --platform x --json
agents messenger folder-save --name "People" --conversations '[]' --include private --json
agents messenger folder-save --name "Groups" --conversations '[]' --include groups --json
agents messenger folder-save --name "X reading" --conversations '[]' --include x --json
agents messenger folder-save --name "Chosen authors" --conversations '["source:SOURCE_ID"]' --json
agents view open messages --source SOURCE_ID --json
```

`messenger.folder-save` accepts `include: private|groups|telegram|x|youtube` and
`excluded: string[]`, and also accepts built-in category IDs (`type:private`, `type:groups`)
so users can manually add private chats into `Groups` or customize built-in categories.
Rule categories include future matching entries. Explicit
`conversations` are additional inclusions. `include:null` removes an existing rule;
omitting it preserves the current rule on update. All category updates retain
`expectedRevision` conflict checks. The editor's Deselect all clears the rule and
starts a manual selection, so unchosen/new authors do not enter that manual list.

`source:SOURCE_ID` is a list reference, not a new chat history. It can be used in
category membership, `messenger.reorder` and `messenger.conversation` preferences.
`messenger.social` returns stable source IDs, current parent channel IDs, labels,
platforms, independently counted unread articles and the latest retained article.
Default discovery returns enabled sources; `--include-disabled` also exposes retained
identities, so existing selections/archive entries remain recoverable. It does not
subscribe to anything, fetch remote content, create channels, mark reads or start agents.

YouTube source references in folder selections or conversation preferences resolve to
their parent channel, and opening a YouTube source opens that merged channel.
`messenger.social` / `channel.sources` continue returning every original subscription;
`channel.posts --source` remains available for explicit author-level queries.

Opening a Telegram/X social element filters the original `channel.posts` queries by `sourceId`,
including older pages, search, saved articles and live updates. The aggregate channel
has no shared discussion or employee membership. Unfiltered navigation is supported.

```sh
# Human-only explicit acknowledgment of this source's current retained articles.
# Other authors and the parent channel's discussion remain unchanged.
agents channel acknowledge CHANNEL_ID --all --source SOURCE_ID --json
```

The source must currently belong to the supplied channel. Ordinary channel
administrators cannot mark human reads. Source archive/preferences never mutate
private or group read receipts. Archived chats is shown only while there is at
least one archived existing entry, and disappears after the last restoration.

## Shared API documentation

```sh
agents auth whoami --json
agents api docs
agents api describe channel.list --all --json
agents api docs core/library
```

`api.docs {document?}` returns `{markdown,document,path,catalogRoot}`. Omit document
or use `index` for the short catalogue. Read only what the current task requires;
initialization reads identity and this index, not the complete command list or manuals.
Stable document IDs are `core/api`, `core/permissions`, `core/library`,
`core/architecture`, and `plugin/<installed-id>/index|api|schema`. The plugin `index`
lists methods and short summaries; `plugin/<installed-id>/command/<method>` returns
only that method's complete, current schema entry, including its declared parameters
and examples. Prefer these two steps when choosing one method instead of reading a
whole plugin manual. Full `api` and `schema` remain available. Schema/command text is
JSON in the same `markdown` field. Unknown IDs, unknown methods and filesystem paths
are rejected. A single-method response references the shared `schema.json` path;
Core does not create one file per method.

Core keeps one physical public copy at `APP_HOME/api-docs`, with `README.md` as its
entry point, `core/` references and `plugins/<id>/` API/schema files. Contents come
from the running application resources and validated installed plugin packages;
unchanged bytes are not rewritten. No plugin runtime or model starts to read docs.
The API and the native read-only documentation tool provide the same material in
isolated and remote environments without copying full manuals into workspaces.

The native tool is `agents_company_documentation`. Its `operation` is `identity`,
`index`, `document` (with a catalogued `document` ID), or `describe` (with one Core
`command`). It cannot execute commands or read arbitrary files. Initialization must
successfully call `identity` and `index` before returning `OK`; saying that they were
read is insufficient. The shared-message reading stage has no tools. Core records receipt only after
that native turn succeeds; no acknowledgment API call is required.

Chats, Bots, and News are the primary **Core views**. Chats hosts Web AI 1:1 character sessions (`agents chats`); Bots hosts direct employee chats, group chats, and bot management; News hosts subscribed channels (`agents channel`). Library lives inside Settings and hosts unified storage, folders, Saved Clips, basic file viewing, Super Search, and Cloud Hosts (`agents host`). Optional third-party plugins remain separate from Core views and are listed after them.

All roles may read complete public documentation. `api.list` and `api.describe`
retain their caller-filtered defaults; `--all` exposes public command metadata
without changing execution permissions. Prefer `api.describe COMMAND --all` over
loading the entire catalogue. Employee, Manager, Governor and Secretary write/control rules,
group/channel membership and plugin workspace checks remain unchanged.

## Desktop, browser and remote CLI (0.49)

`node bin/agents serve --web --port 5151` adds the authenticated browser interface.
Run `node bin/agents web token` locally to obtain the initial user credential.
Web login exchanges it for an HttpOnly session; do not put this credential in a URL.
HTTP requests, Electron IPC and the local CLI all call the same Core authorization.
See `docs/DEPLOYMENT.md` for HTTPS, SSH forwarding and `AGENTS_COMPANY_URL`.

“Local” means the Core host, not the browser's computer. `system.info` returns
its actual OS, architecture, capabilities and the calling browser client ID.
`system.directories` browses backend directories for the user or Secretary. Browser-local
files must use the upload APIs; a browser path cannot be used as a server path.

Browser navigation, active view and per-view camera are client-specific. Team
membership, employee positions and Team bounds remain shared. The native desktop
retains its existing view behavior. `AGENTS_COMPANY_CLIENT` explicitly targets a
browser for user CLI presentation commands; employee tokens cannot impersonate it.

## Engine discovery, installation and configuration

```sh
agents engine list --json
agents engine check --engine codex --force --json
agents engine check --engine claude --host-id HOST_ID --json
agents engine install-plan --engine codex --json
agents engine install --engine codex --confirm --json
agents engine install-status INSTALL_ID --json
agents engine cancel-install INSTALL_ID --json
agents engine configure --engine claude --data @native-runtime.json --json
agents engine login --engine codex --json
agents engine login-status LOGIN_ID --json
```

Configuration accepts `path`, `baseUrl`, `model` (Cline/Pi compatible endpoint), and `apiKey`; an empty string clears the
specified setting. Secret values are encrypted on the Core host and never returned
by public settings APIs. A custom Cline/Pi `baseUrl` requires the exact `model` ID.
OpenCode and Kilo accept no application URL/key override; they use their native
config files only.
Use an HTTPS base URL without embedded credentials or query parameters; HTTP is
limited to loopback testing. This provider model becomes the default for new
employees; existing employee engines, models and native sessions are not rewritten.
Returned reasoning stays private and is reported as `thinkingManaged:true`, rather
than claiming that an arbitrary provider honors Thinking off. Unset `baseUrl` to
return to the built-in DeepSeek provider. No configured gateway falls back to a
different provider. Installation targets the Core host only, requires explicit
user confirmation, verifies the committed official checksum and does not change
system PATH. Cloud-native checks inspect the selected Team's actual remote host;
remote installation is not implied by a local Install button.

Checks distinguish program, protocol and authentication and do not run paid inference.
Configured authentication does not guarantee quota. Claude Agent uses supported
API-key/provider authentication; this application does not provide claude.ai
subscription login. Codex uses its official device authorization. The engine and
model are separate concepts. See `docs/ENGINE_ADAPTERS.md` for the driver contract.

## Cline / Pi: cloud workspace creation

`engine.capabilities {engine:"cline"|"pi"|"codex"|"claude"|"opencode"|"kilo"|"deepseek"|"antigravity"}` is read-only and available to employees, Managers and Governors. It returns `engine`, display/protocol metadata, `capabilities`, `workspaceModes`, `employeeKinds`, and `cloudWorkerTransport`. It does not expose credentials or start inference. OpenCode and Kilo advertise only Core-local workspace modes. `engine.models` retains its existing authorization.

```sh
agents engine capabilities --engine cline --json
agents engine capabilities --engine pi --json
agents card create --title Cline-Worker --host-id HOST_ID --remote-dir /home/agent/work --engine cline --kind worker --model deepseek-flash --thinking off --json
agents card create --title Pi-Worker --host-id HOST_ID --remote-dir /home/agent/work --engine pi --kind worker --model deepseek-flash --thinking off --json
```

Equivalent JSON: `card.create {title,hostId,remoteDirectory,engine:"cline"|"pi",kind:"worker",model:"deepseek-flash",thinking:false}`. Cline/Pi execute on the Core host and use the registered host's MCP Tunnel for commands and files: `execute`, `read_file`, `write_file`, `edit_file`, `list_files`. Local tools are blocked in cloud mode even with Full access. Ask/Edit/Don't ask permissions still apply; Cline Plan permits remote reads only. Failures never switch execution to the local workspace. Cline/Pi cloud-native execution is not implemented; choose a Core-local worker with Tunnel explicitly.

Manager/Governor may use centralized local workspaces, Tunnel cloud workspaces or supported cloud-native engines without changing their role scope. Secretary retains its Core-local requirement. This discovery API does not grant hiring authority; Governor appointment remains user/Secretary-authorized.

`engine.inspect SESSION_ID capabilities|mcp|usage|config` reports the selected adapter's own data and never uses Codex as a substitute for Cline/Pi. A Tunnel `status:"configured"` entry is configuration metadata, not a live connectivity result. Unsupported native skills/account/quota inspection is reported explicitly.

### Cline image input

Cline with `deepseek-flash` accepts the existing `session.send` and `session.enqueue` `images` paths, including pasted screenshots and cloud-workspace images. `deepseek-v4-pro` remains text-only. Pi image support is unchanged. Core retains the existing workspace-boundary, 16-image and 10-MB-per-image checks.

Cline 3.0.65 advertises ACP images but drops the image content before constructing a provider request. The adapter therefore uses an employee-private loopback relay to add approved image bytes to the native Chat Completions request. All other model parameters and streamed responses pass through unchanged; no extra inference turn is added. Attachment references remain in native history and resolve on resume. Missing image conversion is reported as an error. The relay is closed with the employee session and changes only that employee's private provider settings, never the installed engine or global Cline configuration.

```sh
agents session send SESSION_ID 'Inspect this screenshot' --images '[".agents-attachments/pasted.png"]' --json
```

## OpenCode / Kilo Code: local engines

`engine:"opencode"` and `engine:"kilo"` use native ACP 1 over stdio with HTTP MCP. Each inherits its engine's native user provider configuration (`~/.config/opencode/opencode.json[c]` and `~/.config/kilo/kilo.json[c]` respectively); the application adds no URL/key override. Model discovery reads the real native configuration options, so selectors expose only configured models. Streaming text, thoughts and tools, images (model-dependent), native effort choices, native sessions resumed in the employee data profile, and build/code vs plan modes are supported. Tool calls follow Core approval modes; native API calls recheck the actual employee identity and permissions.

Only the Core-local workspace is supported directly, with cloud remote access through the existing MCP Tunnel when bound to a host. Cloud-native/Tunnel remote execution and strict process isolation are explicitly unsupported, and failures never silently fall back to local execution. The worker TUI may launch native `opencode`/`kilo` with a clean context; direct ownership is unchanged.

Kilo's current Mac global configuration contains only the official DeepSeek `deepseek-flash` and `deepseek-v4-pro`. New Kilo employees default to Flash / Low; reasoning variants are none/low/high/max. Its key references the existing Claude DeepSeek key file; no API secret is documented here.

## Browser file transport

Web transport classifies read-only calls through the shared Core operation rules. Reads, including preferences, library queries and asset discovery, do not consume the mutation replay budget. Mutation responses retain their retry receipts; native terminal and Worker input use a separate protected budget. Read concurrency remains bounded independently.

`transfer.upload-begin {to,name,bytes}` returns an upload ID and chunk limit.
`transfer.upload-chunk {id,offset,data}` accepts ordered base64 chunks up to 256 KiB.
`transfer.upload-commit {id}` publishes the complete file without overwriting an
existing name; `transfer.upload-abort {id}` cancels it. Uploads are bound to the
calling user/client and selected backend workspace, with a 2 GiB file limit.
`transfer.download-info {from}` returns size and version; `transfer.download-chunk
{from,offset,modifiedAt}` rejects a changed source. The Web download endpoint streams
these chunks. All these operations are user-only and reuse workspace boundaries.

## Request format

Requests are newline-delimited JSON:

```json
{"cmd":"session.status","args":{},"auth":"<credential supplied by your CLI channel>"}
```

Replies are `{ "ok": true, "data": ... }` or `{ "ok": false, "error": "..." }`.
The renderer forwards identical requests over IPC to `handleRequest`; it has no
separate engine or storage implementation.

## Built-in Library: Storage Overview, Super Search & Cloud Hosts

The **Library** primary view (`library`, sections `overview | files | search | hosts`) unifies the folder shelf, Saved Clips, workspace file browsing, basic file preview/viewing, cross-domain search, and Cloud Hosts SSH/SFTP management via Core/CLI commands:

```sh
agents library overview --json
agents library search "quantum" --domains '["files","content","conversations","hosts"]' --json
agents host resources --json
agents host access --resources '["host:HOST_ID"]' --employees '[{"employeeId":"EMPLOYEE_ID","read":true,"write":false,"create":false}]' --expected-revision REVISION --json
agents host files HOST_ID --operation list --path .
```

- `library.overview` & `library.search` are user/Secretary-only and cover Employee Workspaces (`~/Aexus-bot-workspaces`), decoupled Private Chat Storage (`APP_HOME/direct`), Groups & Channels, Shared Workspace, and Cloud Hosts.
- Legacy `plugin-access.json` entries for `cloud-hosts` migrate automatically on startup to `host-access.json`.
- `host.resources` / `host.access` / `host.files` unify Cloud Hosts per-host rights with SFTP browsing, remote editing, upload/download, interactive SSH PTYs (`host.terminal-*`), and `host.exec`.

## External workspace plugins

```sh
agents plugin list
agents plugin describe <pluginId>
agents plugin install /absolute/package-directory
agents workspace docs --employee ID
agents plugin call <pluginId> <method> [--employee ID | --workspace PATH] --params '{"key":"value"}'
agents plugin open <pluginId> [--employee ID | --workspace PATH]
agents plugin windows
agents plugin place <windowId> --x 900 --y 120 --width 1000 --height 780
agents plugin mode <windowId> normal|minimized|maximized|fullscreen
agents plugin dismiss <windowId>
agents plugin view <pluginId> [--employee ID | --workspace PATH]
agents plugin close <viewId>
```

External third-party plugins remain independent applications loaded via `plugin.*` (`examples/plugin-starter` provides a reference package). Choose **授权人员** on an external plugin window (or call `plugin.access`) to assign read/write/create rights. Secretary always has full authority alongside the user.

```sh
agents plugin resources --id <pluginId> --json
agents plugin access --id <pluginId> --json
agents plugin access --id <pluginId> --resources '["RESOURCE_ID"]' --employees '[{"employeeId":"EMPLOYEE_ID","read":true,"write":false,"create":false}]' --expected-revision REVISION --json
agents plugin call <pluginId> <method> --json
```

`plugin.resources {id,workspace?}` returns `{plugin,workspace,revision,resources}`. Employees see only authorized items and effective rights; user/Secretary see the full metadata catalog (`nativeId` is the ID passed to that plugin's own methods, and `@root` is a create-only container). Cloud Hosts uses `host.resources` / `host.access`.

`plugin.access {id,workspace?,resourceIds?,employees?,updates?,expectedRevision?}` reads or atomically changes grants. `employees` upserts the named employees on the selected resources; an empty employee list explicitly clears all grants on those resources. `updates` supplies exact `{employeeId,resourceId,read,write,create}` rows for mixed multi-selection; one revision guards the whole operation. All-zero rows revoke/override rights. Modification/creation imply reading, except a create-only root. Unknown resources, unsupported rights and stale revisions reject before saving. Secretary is automatically fully authorized; no redundant explicit grant is required.

New hosts grant their creator ongoing read/write/create rights. Global settings/filesystem/backup/export/system operations and deletion are outside ordinary content grants; user/Secretary retain all operations. Host read covers metadata/health, modification covers connection/configuration and remote operations; readers do not obtain credentials or SSH key files.

`plugin.call` uses the plugin's default shared workspace when no selector is supplied. No Team or employee binding is required. `--params @request.json` preserves exact native arguments. User/Secretary may explicitly select an existing plugin workspace; old Work Teams and their files, employee directories and history remain compatible in place, but no new Work Teams/bindings are created. Existing native engine identity and working directory never move because plugin rights change.

Plugin windows are user/Secretary presentation surfaces. Their small host toolbar embeds the original plugin UI and manages authorization; ordinary employees use the content API, not a full-library UI/event/asset capability. The native close/flush protocol crosses the host frame before closing, preserving unsaved edits. The captured actual caller and current role/credential are checked for RPC, events and asset reads; no operator impersonation occurs.

`plugin.open` opens or focuses one independent native window per plugin/workspace,
sharing Avalon's Dock icon. The original plugin loads inside its host permission frame;
the company canvas stays in the main window. `view.open {kind:"plugin",pluginId}`
is a compatibility alias. With `agents serve`, the same API creates a live HTTP
view and presentation state with `attached:false`, without loading Electron.
`plugin.windows` returns `{id,plugin,name,workspace,url,bounds?,mode,attached,error?}`
entries. Window state lasts for this process; document/settings data remains in the plugin workspace.

Socket commands: `plugin.open {id,team?,employee?,workspace?}`, `plugin.windows {}`,
`plugin.place {id,bounds:{x?,y?,width?,height?}}`, `plugin.mode {id,mode}`,
`plugin.dismiss {id}`. Bounds use desktop logical
pixels (negative coordinates allowed), minimum 480×360. Native moves, resizes and
window controls update the same Core state and emit `plugin:windows` events.

Closing the main
window leaves plugin windows usable. `plugin.dismiss`, native close and app quit
flush pending edits before releasing the HTTP view; a failed save keeps the window
open and reports the error. `plugin.close` also uses this lifecycle for managed
windows. `plugin.view` remains the low-level URL-only API for other render clients.

macOS Command+Q is handled before page/editor/terminal shortcuts in every native
window, including plugin and remote Web shells. It uses the same save-first quit
transaction as the application menu. Main and plugin saves finish before Core
shutdown begins. After these saves succeed, windows hide immediately while owned
process cleanup continues in the background. Service producers are cancelled
before their drains are awaited, and native process trees are captured before
their parents can leave inherited pipes open. A failed save leaves Core and running tasks available and shows
an in-window error; save or discard the pending edit and retry. While saving and
stopping, input is paused and progress is shown inside existing windows. A stale
browser unload guard cannot cancel the final native close after saves complete.
Closing the main window still leaves plugin windows usable; quitting the app
stops its owned execution environment. No new Core permission or page-initiated
quit operation is exposed by this presentation lifecycle.

Installing a validated package updates the shared catalogue and keeps matching
Work Team launchers bound to their existing workspaces. `workspace.docs` prepares
the shared documentation entry and authorized runtime launchers, not workspace manuals.
It preserves user-authored text around managed sections of AGENTS.md and CLAUDE.md.
See [PLUGIN_SPEC.md](../../PLUGIN_SPEC.md) for the package and documentation format.

## Sessions

### Worker employees

Every employee uses Codex, Claude Code, Cline, Pi, OpenCode, Kilo Code or DeepSeek Harness and the same `session.*`, `config.*`, file and terminal UI/CLI. `workspaceMode: "build"` (or omitted for local) uses the centralized local workspaces root (default `~/Aexus-bot-workspaces/<folder>`, configurable via `preferences.employeeWorkspacesRoot`); explicit `--host-id` and `--remote-dir` bind a cloud workspace directly on the employee. `kind: "worker"` runs the Coding Agent on the Core host (using Tunnel tools when bound to a cloud host), while `kind: "cloud-native-worker"` runs the native executable, config and history directly on that bound SSH host. Existing employees are never converted automatically. Browser is a separate saved-webpage plugin under the **B** icon and does not create employees.

```bash
agents status
agents session list [--live]
agents session new [--engine claude|codex|cline|pi|opencode|kilo|deepseek|antigravity] [--title NAME] \
  [--folder-name DIR] [--cwd /absolute/workspace] [--seat codey] [--model MODEL] \
  [--effort low|medium|high|xhigh|max] [--permission MODE] [--thinking on|off]
agents session open <cardId>
agents session info <sessionId>
agents session snapshot <sessionId>
agents session search <query>
agents session send <sessionId> <text>
agents session follow <sessionId> [--raw]
agents session transcript <sessionId> [--limit N] [--thinking]
agents session interrupt <sessionId>
agents session close <sessionId>
```

New local employees create `<employeeWorkspacesRoot>/<folderName>` (defaulting to a slugified folder matching the employee title, or `--folder-name` / custom `--cwd`); cloud employees use explicit `--host-id` and `--remote-dir`. Default engine: Claude. New Codex sessions default to `gpt-5.6-luna` and `low`. Settings and engine resume IDs are saved by the backend. `session open` reuses an already-live employee; after close or service restart it resumes the persisted engine context and local transcript. The live session ID may change; the stored card ID stays stable.

`session send` returns immediately; use `follow` to wait for the turn. Only one
turn can run per session. Sending another while busy returns an error instead
of interleaving messages. `follow` includes the current transcript and exits when
the turn completes, fails, or closes; following an idle session exits immediately.
`--raw` includes engine metadata events too.

Regular `session.send/enqueue` messages accept an optional `clientMessageId`
(`--client-message-id ID`, a trimmed nonempty string up to 160 characters). Reuse
the same ID and content after a lost response. IDs belong to the authenticated
sender and stable employee; `send` and `enqueue` share the same attempt. Changed
content, attachments, reply or source presentation with the same ID is rejected.
Current authority is checked again before returning a saved confirmation. Confirming
an accepted attempt does not reopen its engine or reread expired source attachments.

`session.send/enqueue/steer` accept optional `sourceView:"library"|"messages"|"news"`
(CLI `--source-view`). This is the sender-declared presentation for that message. All roles receive
this context; authorization and execution host remain unchanged. Omitted source
stays unknown, including CLI/Agent sends and embedded Agent workbench turns: Core does not inspect a different client's
current screen or reuse the preceding message's source. Only an explicit
`messages` origin selects a private `direct.post` reply. A scheduled native task
returns its result to the scheduler, which handles the configured group or channel.
Historical `company` and `plan` labels still select a native reply and carry no
permission or navigation side effects.

The desktop/Web composer captures the originating presentation before awaiting
its first send. A workbench opened from Bots or News retains that origin.
Queues and unchanged retries preserve this snapshot even after navigation or reload;
editing content or explicitly sending as a new request captures the new origin.
New receipt records also bind an unknown origin, so adding/changing it under an
existing key rejects. Pre-upgrade accepted receipts remain confirmable without
replaying work or inventing historical provenance.

The employee receives a small per-message source block beside the original request:
Messages suggests checking existing conversations and using group collaboration when the task calls for it;
News indicates the request originated from subscribed channel feeds. Explicit message instructions and the
employee's role take priority. No branch automatically creates a group, broadcasts,
or restricts work to one view. Discover relevant APIs with the
shared documentation tool as needed. Source metadata is not a grant of authority.

`currentTask.sourceView`, queue entries and user transcript items expose known
origins. The user message body, copy/quote text, author and attachments are unchanged.
The active task bar and the message's hover description show its origin. Steer
uses the new appended message's source without replacing the original task's source.

```sh
agents session send --employee SECRETARY_ID --source-view company --text 'Assign the implementation work.' --client-message-id REQUEST_A --json
agents session send SESSION_ID 'Discuss the release with the team.' --source-view messages --json
agents session steer SESSION_ID 'Prioritize this issue.' --source-view messages --json
```

Keyed responses are `{sent:true,status:"accepted"|"queued",employeeId,clientMessageId,
messageId?,queueId?,id?}`; `id` is the queue ID when present. These are Core acceptance
states, not Delivered/Read receipts or proof that the employee completed its work.
`queued` refers to the current live queue. A cancelled queue
or one lost after restarting returns `PRIVATE_SEND_INTERRUPTED`; an uncertain native
submission returns `PRIVATE_SEND_UNCERTAIN`. Neither silently replays work. Retain the
draft and inspect the conversation before deliberately issuing a new request ID.
Known failures before dispatch can retry the original ID. Calls without a key retain
their existing behavior; control slash commands must omit the key.

```sh
agents session send --employee EMPLOYEE_ID --text 'Review this change' --client-message-id ATTEMPT_ID --json
# Confirm this same attempt after losing the response, even if the employee is now busy.
agents session enqueue --employee EMPLOYEE_ID --text 'Review this change' --client-message-id ATTEMPT_ID --json
```

`snapshot` returns the same state the GUI consumes, including transcript items,
current settings, busy status, errors, and pending approvals. Search matches
stored titles, departments, engines, and workspace paths.

The office displays every saved employee in its department. The previous `seat`
field is retained for compatibility but is no longer needed for placing an employee.

## Configuration

```bash
agents config model <id> <model>
agents config permission <id> <mode>
agents config remote-admin <cloud-codex-session-id> on|off
agents config thinking <id> on|off
agents config effort <id> <supported-level|default>
agents config fast <id> on|off
```

| Setting | Claude Code | Codex |
| --- | --- | --- |
| Model | Native runtime model control | Native `thread/settings/update` and `turn/start` controls |
| Permission | `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions` | `default` / `plan` / `dontAsk` → read-only; `acceptEdits` / `auto` → workspace-write; `bypassPermissions` → full access |
| Thinking | Native thinking toggle | Uses the model’s supported reasoning efforts; no separate boolean toggle |
| Effort | Native effort control; validated against `supportedModels()` | Validated against `model/list` and sent unchanged as `model_reasoning_effort` / `turn.start.effort` |
| Fast | Native `applyFlagSettings({fastMode})` when the model supports it | Catalog Fast tier ID passed as `service_tier` / `turn/start.serviceTier`, both local and cloud |

`config.remote-admin` is an explicit opt-in for a cloud Codex employee that must administer its remote host (for example KVM devices and long-lived VM processes). Default is off. Enabled commands run with the SSH account's remote permissions instead of the remote workspace sandbox, after the remote executor handshake; this never enables a Mac fallback or changes the local Team policy. It is rejected for local/Work employees, Claude, and busy turns; moving the employee to another Team resets it. Read the effective `remoteAdmin` in `session.info/snapshot`. Use the normal workspace mode for document-only employees. Only the user or a globally authorized Agents Manager may grant this when the user's task explicitly authorizes remote host administration. Do not use SSH self-login to work around a denied sandbox.

New employees default to `bypassPermissions`, which gives the Coding Agent full
filesystem access on its execution host, including `cd` outside its initial
workspace. Choosing a lower engine permission mode remains possible. The
first upgrade changes existing automatic `default` / `acceptEdits` settings to
this new default once; an explicitly selected Plan or Don't ask mode remains.
The `workspace.*` file APIs and Work plugin APIs still use their explicit workspace
paths; those API scopes do not restrict the agent's ordinary shell tools.
Management API authorization remains identity based. For a Mac-running agent
assigned to a cloud Team, only the Tunnel remote tools are exposed; full remote
access never enables local Mac command fallback.
New Codex employees default to `gpt-5.6-luna / low`. Explicit `default` effort clears
the override and remains cleared after reopening; the native catalog supplies the
model default. Model changes clear incompatible effort/Fast selections. Fast is
persisted per employee and defaults off; turning it off explicitly requests the
Standard tier rather than inheriting a global Fast setting. The picker uses the
installed Codex `model/list` response, including hidden entries and every cursor page
(official model cache when offline), and Claude `supportedModels()`, including each
model's effort levels and service-tier descriptions. The installed Codex version
also affects its server catalog; an older CLI can omit newer models.

When Claude is configured for DeepSeek, Core exposes exactly `deepseek-flash` and
`deepseek-v4-pro`; old Claude aliases are resolved to the configured DeepSeek model.
Both use `low / high / max`, with a separate `config thinking <id> on|off` toggle;
`default` effort sends DeepSeek's `high`. Unsupported `medium`/`xhigh` selections
are rejected; stored legacy levels migrate to DeepSeek's equivalent on reopening.
The provider has no Claude Fast tier. The host uses the official runtime paired
with its Claude SDK and native custom-model settings, preserving explicit thinking
off and effort in outgoing requests. This does not patch the global Claude binary.
The menus and CLI use the same provider-aware Core controls. Cloud tool guards
remain enabled. No credentials are put in model catalog responses.

Socket: `config.fast {id,enabled:boolean}`. Fast means the provider's actual service
tier and increases usage; availability and realized speed depend on model/account.
The UI displays speed descriptions from the catalog, including 1.5x where advertised.
Model, effort and speed changes are rejected while the employee is working.

## Claude tool permissions

```bash
agents approval list <sessionId>
agents approval respond <sessionId> <requestId> allow
agents approval respond <sessionId> <requestId> deny
```

These are the same requests and one-time responses shown inline in the desktop.
Interrupting or closing a session clears pending requests. A response cannot
approve a different session's request.

## Slash commands

```bash
agents commands list <id> [--filter term] [--all]
agents commands complete <id> <name>
agents commands run <id> /fast status
agents commands run <id> /model gpt-5.6-luna low
agents session send <id> /status
```

`commands.run {id,text}` and `session.send {id,text}` share slash dispatch. `/help`,
`/model [model] [effort]`, `/effort [level|default]`, `/fast [on|off|status]`,
`/permissions [mode]` (alias `/approvals`) and `/status` use the same Core settings
and never become model prompts. Codex `/compact` and `/review [instructions]` use
native `thread/compact/start` and `review/start`, preserving the same native thread
and its local/remote execution environment. These two operations can use inference.
Codex `/new` (alias `/clear`) resets context while retaining the employee and workspace.
Claude `/clear` uses its native dispatcher. Context resets clear the visible transcript;
old native session IDs remain tracked for employee deletion, and subsequent messages
use the new native session identity.

Claude's remaining command list, aliases and project skills come from the installed
SDK/CLI; `commands_changed` replaces the native list at runtime, and native command
output appears in the shared transcript. Commands requiring the official TUI (for
example `/theme` and `/terminal-setup`) remain outside the SDK command surface;
`--all` exposes any terminal-only entries the installed CLI advertises. This host
does not claim to reproduce every TUI-only screen or every Codex slash command.
Unsupported commands report an error instead of becoming ordinary model prompts.

Typing `/` or clicking `/ 命令` opens the menu. Arrow keys select, Tab completes,
Enter executes an exact command, Escape dismisses the menu without closing chat.
Bare `/model`, `/effort` and `/permissions` also open their matching desktop pickers;
the same CLI commands return the available options/current setting.

Official references: [Codex commands](https://developers.openai.com/codex/cli/slash-commands),
[Codex speed](https://developers.openai.com/codex/speed),
[Claude SDK commands](https://code.claude.com/docs/en/agent-sdk/slash-commands).

## Employee cloning and native workflow tools

```sh
agents card clone-preview EMPLOYEE_ID --engine claude --local --json
agents card clone EMPLOYEE_ID --title 'New employee'
agents card clone EMPLOYEE_ID --title Branch --directory-mode bind --cwd /existing/folder
agents view open clone --employee EMPLOYEE_ID
agents commands run SESSION_ID /fork New employee
agents config plan SESSION_ID on
agents commands run SESSION_ID /plan Propose an implementation
agents commands run SESSION_ID /normal
agents engine inspect SESSION_ID capabilities
agents engine inspect SESSION_ID skills
agents engine inspect SESSION_ID mcp
agents engine inspect SESSION_ID account
agents engine inspect SESSION_ID usage
agents engine skill SESSION_ID SKILL_NAME 'Task for this skill'
agents session enqueue SESSION_ID 'Run after this turn'
agents session queue SESSION_ID
agents session dequeue SESSION_ID MESSAGE_ID
agents session steer SESSION_ID 'Additional instruction for the current turn'
agents session background SESSION_ID
agents session background-stop SESSION_ID --process PROCESS_ID
agents session review SESSION_ID --base main
agents session review SESSION_ID --commit COMMIT_SHA
agents session export EMPLOYEE_OR_SESSION_ID --format markdown --path conversation.md
agents workspace image design.png --employee EMPLOYEE_ID
agents session send SESSION_ID 'Inspect this design' --images '["design.png"]'
agents approval respond SESSION_ID REQUEST_ID allow --answers '{"question-id":["Option A"]}'
agents approval respond SESSION_ID REQUEST_ID allow --form '{"name":"value"}'
agents view tools skills
agents external open https://example.com
```

`card.clone {id,title,folderName?,cwd?,directoryMode?,engine?,kind?,hostId?,remoteDir?,model?,effort?,thinking?,permissionMode?,accessMode?,contextMode?,includeWorkspaceMemory?,copyWorkspaceFiles?}` copies appearance, safe settings and conversation history into an independent new employee on **any supported Coding Agent engine** (`codex`, `claude`, `cline`, `pi`, `opencode`, `kilo`, `deepseek`, `antigravity`) and **any execution host** (Core-local `worker`, cloud Tunnel `worker`, or `cloud-native-worker` on a registered Cloud Host; pass `hostId: null` or CLI `--local` to force a Core-local clone from a cloud source; pass `model: null` or CLI `--model default` to reset to the target engine's default model).

`card.clone-preview {id,engine?,kind?,hostId?,remoteDir?,title?,folderName?,directoryMode?,cwd?,includeWorkspaceMemory?}` is a read-only preflight API that reports `{messageCount,historySource,workspaceMemoryFiles,recommendedMode,supportsNativeSeeding,targetHostReachable,targetEngineReady,targetEngineError?,defaultTargetCwd?,requiresTrustedAccess?,warnings}` without creating an employee or modifying disk.

Context inheritance uses 3-tier continuity via `contextMode` (`auto` by default, `native`, `native-seeded`, or `portable`):
- **`native`**: Eligible only for same-engine, same-host, same-kind clones on native-fork-capable engines (Codex `thread/fork` + `thread/name/set`; local/Tunnel Claude SDK `forkSession`). Also writes a seamless fallback continuity prompt (`hasFallbackPrompt: true`) if source history exists so resume failures can recover cleanly. Requests with `contextMode: "native"` on ineligible targets fail explicitly.
- **`native-seeded`**: Deterministically writes an engine-native JSONL session file on the target engine (`claude` local/Tunnel/`cloud-native-worker`, `codex` local/Tunnel/`cloud-native-worker`, or `pi` local/Tunnel `worker`) from the universal engine-agnostic Context IR without any LLM call, attaches the seeded native session ID (`pendingInjection: false`, `hasFallbackPrompt: true`, `seededNativeId`), and keeps a seamless fallback continuity prompt in `APP_HOME/cloned-context/<id>.md` in case native resume ever fails on Turn 1.
- **`portable`**: Extracts the richest available source conversation (Aexus transcript + native history fallback + direct history, plus bounded user-authored workspace memory files such as `AGENTS.md`/`CLAUDE.md`/`MEMORY.md` when `includeWorkspaceMemory` is `true`, which is the default; disable with `includeWorkspaceMemory: false` or CLI `--no-workspace-memory`), writes an engine-neutral redacted archive under `.aexus-cloned-context/context.md` (≤ 256 KiB) and `transcript.json` (≤ 2 MiB), and delivers a deterministic budget-bounded `[Prior Conversation Memory]` continuity prompt **once** on the clone's first real work turn across all 8 engines (local and `cloud-native-worker`). Pending injection clears after Turn 1 succeeds (or if Turn 1 already bound a native session ID before failing mid-turn, preventing double-injection), is skipped on slash commands/steer/acknowledgment/initialization, and is discarded on `/new` or `/clear` (which clears all native session bindings across all 8 engines).
- **`auto`**: Uses Tier 1 (`native` fork) when eligible, then Tier 2 (`native-seeded`) for Claude/Codex/Pi targets (automatically falling back to `portable` with a warning if seeding cannot run), and Tier 3 (`portable`) for ACP engines (`cline`, `opencode`, `kilo`, `deepseek`, `antigravity`).

Passing `copyWorkspaceFiles: true` (CLI `--copy-workspace-files`) copies the source workspace files into the newly provisioned target workspace across Local <-> Local, Local <-> Cloud, and Cloud A <-> Cloud B (excluding `.aexus-bot`, `.aexus-cloned-context`, `.DS_Store`, and `.git/index.lock`), enforcing source host read and target host write authorization and rolling back atomically on failure.

Historical native IDs/deletion ownership, running processes, queued messages and `remoteAdmin` privileges are never copied; the clone is always created with `managementRole: "employee"`. Empty conversations clone without creating a fake native session or pending handoff. Busy, reserved or waiting-for-confirmation employees must finish first. Cloning never starts inference or mutates the source employee; failures roll back newly created clone resources atomically.

The target directory follows normal hiring rules: `default` creates a new folder under the target centralized workspaces root or remote parent directory (never colliding with `source.cwd`); `bind` uses an existing directory. Local workspaces enforce 1:1 folder ownership (a local clone cannot share another employee's local folder); cloud workspaces may bind an existing remote folder. Work-mode local clones retain plugin workspace confinement. Working files are copied only when `copyWorkspaceFiles: true` (or when binding the same remote directory). Both native transcript and published direct-message history are snapshotted independently (with running tool indicators frozen). Source deletion and clone deletion have separate native cleanup ownership.

## Cross-host storage and migration

Every Employee, Group, Bot Channel and News Channel maps to a dedicated storage directory on either the Local Mac Core host or a registered Cloud Host, and supports free in-place cross-host migration (Local <-> Cloud Host, Cloud A <-> Cloud B) with live progress (`storage:migration` Core event), SHA-256 verification, atomic metadata commit, rollback on failure/cancellation and post-commit source cleanup.

### Default folder layout and English ASCII slug naming

When `folderName` / explicit directory is omitted on creation or migration, Core generates a clean lowercase ASCII slug via `normalizeFolderSlug` (zero spaces, zero special symbols, deterministic domain Chinese-to-English terms with pinyin fallback, collision-safe `-2`..`-99` suffixes) under:
- Employee: `<workspacesRoot>/<slug>` (Local) or `<host.defaultDirectory>/<slug>` (Cloud). Reserved container names (`groups`, `bot-channels`, `channels`, `employees`, `shared`, `backups`, `tmp`) are rejected as employee workspace folders and protected from deletion.
- Group: `<workspacesRoot>/groups/<slug>` (Local) or `<host.defaultDirectory>/groups/<slug>` (Cloud).
- Bot Channel: `<workspacesRoot>/bot-channels/<slug>` (Local) or `<host.defaultDirectory>/bot-channels/<slug>` (Cloud).
- News Channel: `<workspacesRoot>/channels/<slug>` (Local) or `<host.defaultDirectory>/channels/<slug>` (Cloud).

Explicit user-supplied `folderName` or `bind` paths remain exact. `workspace.suggest` previews the resolved path for `--entity-kind employee|group|bot-channel|channel` without mutating disk.

```sh
agents workspace suggest --entity-kind bot-channel --title '每日新闻简报' --json
agents card migrate EMPLOYEE_ID --host-id HOST_ID --kind cloud-native-worker --wait --json
agents card migrate EMPLOYEE_ID --local --dry-run --json
agents card migrate-status --job MIG_ID --json
agents chat create --name '每日新闻简报' --kind channel --members '["EMP_1"]' --host HOST_ID --json
agents chat migrate GROUP_ID --host HOST_ID --wait --json
agents chat migrate GROUP_ID --local --wait --json
agents chat migrate-status --group GROUP_ID --json
agents channel storage-info CHANNEL_ID --json
agents channel migrate CHANNEL_ID --host HOST_ID --wait --json
agents channel migrate-status --channel CHANNEL_ID --json
```

### Employee migration (`card.migrate` / `card.migrate-status`)

- Preserves `employee.id`, `engine`, schedules, group/channel memberships, direct-message history (`APP_HOME/direct/`), avatar and management role.
- Closes active engine/terminal sessions safely under `reserveEmployee`, materializes any legacy workspace-bound direct attachments into Mac-local `APP_HOME/direct/media/`, copies workspace files (APFS CoW on local, streaming SSH tar+SHA-256 or bounded chunks across hosts), extracts a portable context handoff pack (`.aexus-cloned-context/` when `preserveContext: true`, the default), atomically updates `sessions.json` (`transactStore`), appends a migration notice in the transcript, reconciles local schedules, and removes the old source directory post-commit unless `keepSource: true`.
- `dryRun: true` previews estimated file count, byte size, free space and resolved target without side effects. `wait: false` returns immediately with a durable `jobId` tracked under `APP_HOME/migrations/`.
- Same-location `worker` <-> `cloud-native-worker` switching updates execution mode without duplicating files. Secretary remains local-only and user-managed.

### Group & Bot Channel migration (`chat.migrate` / `chat.migrate-status`)

- Migrates shared files (including `.aexus-bot/trash/` and `@workspace/visuals/...`) from either explicit `group.storage` or legacy `APP_HOME/conversation-workspaces/group/<id>/` to any Local or Cloud Host directory while preserving `group.id`, messages, receipts, memberships, schedules and `@workspace/...` attachment paths.
- Rejects concurrent uploads and file-bearing posts during migration, verifies SHA-256 checksums, swaps `groups.json` atomically, closes stale remote file tunnels and cleans up old source files unless `keepSource: true`.
- Local Mac Scheduler continues executing on Core while dispatching seamlessly to cloud employees and publishing to local or cloud groups/bot-channels (cloud employees upload workspace files via `conversation.upload` to obtain `@workspace/...` paths before `chat.post`).

### News Channel storage & migration (`channel.storage-info` / `channel.migrate` / `channel.migrate-status`)

- `channel.create` accepts optional `--storage JSON` or `--host`/`--storage-dir`/`--folder-name` shorthand to bind or create a dedicated per-channel folder on Local Mac or a Cloud Host.
- `channel.storage-info [CHANNEL_ID]` reports each channel's storage host, directory, workspace/media/document byte totals and active migration status.
- `channel.migrate` copies channel workspace files, managed `.aexus-channel/` media/avatars/documents (and optional collector assets with `--materialize-collector-assets`) across hosts with delta tracking, SHA-256 verification, atomic SQLite metadata commit, rollback and post-commit cleanup.

Socket additions:

- `config.plan {id,enabled}`: native Codex planning mode or Claude plan permission
  mode, with the employee's normal permission restored on exit. Cloud Claude's
  plan guard blocks remote write/edit/execute tools while permitting file reads.
- `engine.inspect {id,section}`: `capabilities`, `skills`, `mcp`, `account`, `usage`,
  `config`; `engine.skill {id,name,prompt?}` invokes a discovered entry. Cloud Codex
  does not load local Skills/MCP into its remote environment.
- `session.enqueue {id,text,images?,replyTo?}`, `session.queue {id}`,
  `session.dequeue {id,messageId}`: live, ordered pending messages. They execute
  serially after the current turn. Interrupt/close discards pending messages.
- `session.steer {id,text}`: Codex `turn/steer` with the current turn precondition;
  Claude streaming input. This adds instructions without starting a second employee.
- `session.background {id}` / `session.background-stop {id,processId?}`: native
  Codex background terminals or Claude task notifications/`stopTask`. IDs are scoped
  to the current employee; omit `processId` to stop all its listed tasks.
- `session.review {id,base?|commit?|instructions?}`: choose exactly one Codex review
  target. `/review --base main` and `/review --commit SHA` use the same native flow.
- `session.export {id,format?,path?}`: Markdown or JSON; without `path` returns the
  content. With a relative path, creates a file inside the employee workspace using
  the existing local/SSH file API; existing files and outward paths are rejected.
- `workspace.image {employee|team,path}`: PNG/JPEG/GIF/WebP bytes as MIME/base64,
  at most 10 MB each. `session.send` and `session.enqueue` accept `images:string[]`
  (scoped published paths; no fixed attachment-count cap). The model receives image data, not host absolute paths.
  Queued image paths are read when dispatched. Control slash commands take no images.
- `session.send/enqueue {id|employee,text,images?,replyTo?}` accepts a public message
  item ID from the **same employee conversation**. Use `session.transcript --json`
  to obtain item IDs; task IDs and reply-receipt IDs are different. Core validates the
  source before opening an idle employee and again when sending a queued message.
  Notice-only or thinking/tool-only items and foreign-conversation IDs are rejected.
  Replies cannot run slash commands; cancel the reply before using a control command.
  The normal send/queue authority, execution host, model, workspace and delegation
  checks still apply. A reference never changes the destination or automatically
  notifies the original sender. `--reply-to MESSAGE_ID` works with both positional session IDs
  and `--employee ID --text TEXT`.

  Core records a `reply` object on the new user transcript item: source `id`, `role`,
  optional authenticated `author`, a public text excerpt of up to 1200 Unicode
  characters, original image references and an optional `truncated` flag. Clients
  supply `replyTo` and an optional validated selection; they cannot forge the resolved
  excerpt or its authorship.
  The engine receives the public reference followed by the new request. The visible
  message body stays unchanged, and previous native messages are never rewritten.
  Referenced photos are not silently uploaded again; their existing scoped references
  remain part of the quote. Queued references resolve against the source at dispatch.

  Newly recorded transcript items have an observed Core `createdAt` timestamp. New
  user items also record their authenticated `author`. Streaming updates preserve the
  timestamp; restart/export/fork preserve these fields and reply links. Unknown dates
  and senders in old/imported history are not backfilled. Message item IDs are opaque.
  JSON transcripts expose the fields; text transcripts/export include a reply marker.

  For a precise quote, add `replyQuote: {text, offset}` alongside `replyTo`, or use
  `--reply-quote '{"text":"selected words","offset":12}'`. The offset is a zero-based
  UTF-16 position in the visible public Markdown/GFM text projection: formatting
  markers and link destinations are excluded, whitespace and block boundaries are
  collapsed to single spaces, and the result is trimmed. Private transcript text
  blocks are projected separately, then joined with spaces. The shared projection
  is implemented by `src/shared/message-quotes.ts` and retains the Markdown/GFM
  projection independently of rendered KaTeX glyphs. The UI does not create precise
  quotes from selections touching formulas; whole-message copy retains the original
  Markdown/TeX. Quotes contain at most 1200 Unicode characters; surrogate-pair splits,
  invalid offsets, forged text, stale selections and quotes without a reply are rejected.
  Core checks the exact substring before session opening and again at dispatch.
  The accepted `reply.quote` and selected `reply.text` persist with the message;
  changing the selection never changes the new message body or the source history.

  `chat.send/post` accept the same optional `replyQuote` and CLI `--reply-quote JSON`.
  The group reply target must exist in the same authorized group. All recipients
  receive its shared context. A user reply addresses a current same-group Agent
  author; employee work assignments still require explicit mentions and normal
  control authority. A quote never adds an outsider or grants additional authority.
  A group's retry fingerprint includes the selected text and offset when present,
  while unchanged requests without a quote keep their previous retry semantics.

  The operator can reply across conversations by adding `replyConversation`, a source
  reference such as `employee:SOURCE_ID` or `group:SOURCE_ID`, alongside `replyTo`.
  CLI: `--reply-conversation REF`, optionally `--reply-quote JSON`. This is supported
  by `session.send/enqueue` and `chat.send/post`; an explicit source equal to the
  destination keeps normal same-conversation semantics. Agents, including Governors,
  cannot initiate cross-conversation sharing through these fields.

  Core resolves the authorized public source before accepting the operation and
  records an immutable excerpt with `conversation`, `conversationTitle`, `authorName`
  and any selected range. The normal destination authority and original delegation
  checks remain. An accepted queued cross-reference uses this snapshot even if the
  operator later hides the source. It does not rewrite earlier messages or grant the
  recipient access to the source conversation. Group quotes are visible shared text;
  operator chat.send without a same-group dialogue target defaults to work for
  all current members, while chat.post sends context-only awareness to them. Accepted group retries retain the original recipient snapshot.

  Cross-references never pass source workspace attachment paths to another employee.
  If the whole source message has images or files, explicitly choose `replyTextOnly:true`
  (`--reply-text-only`) or forward its attachments through the existing forwarding API.
  Selecting a precise text quote already identifies the text being shared. Omitted
  images are recorded as `omittedImages`; their bytes stay in the source conversation.
  Image sharing and a text reference are distinct operations.

  `messenger.reference {conversation,id,quote?,textOnly?}` is an operator-only read
  operation returning the same canonical reference used by cross-conversation sends.
  CLI: `agents messenger reference REF MESSAGE_ID [--quote JSON] [--text-only]`.
  It rejects unavailable/hidden sources and invalid selections without opening an
  engine, sending work, changing source permissions, or acknowledging any reply.
- `workspace.write {employee,path,contentBase64,create:true}` writes a PNG/JPEG/GIF/WebP
  image (at most 10 MB) in the employee workspace. Pasting a screenshot into the
  composer uses this same command, then sends its saved relative path. CLI:
  `agents workspace write .agents-attachments/pasted.png --employee ID --base64-file screenshot.b64 --create`.
- `approval.respond {id,requestId,decision,answers?,form?}` answers native questions,
  one-time permissions and MCP elicitation. `answers` maps question IDs to strings
  or string lists; `form` is the MCP schema's object. Invalid/missing answers keep
  the request pending. Cancellation removes pending requests.
- `view.tools {section}` opens `skills|mcp|account|usage|config|export|background`;
  `null` closes it. `external.open {url}` validates HTTP/HTTPS and returns the URL;
  a visible desktop additionally opens it. Headless/hidden operation never launches
  a browser.

Employee Codex sessions now retain one official app-server connection across turns.
Background processes survive ordinary responses. Closing/removing the employee or
quitting the host releases its connection and execution environment. Dead connections
are recreated on the next message using the saved native thread ID. Text, readable
reasoning, tool output and tool-state events stream into the same CLI/UI transcript;
late background output updates its original tool entry.

See [ENGINE_CAPABILITIES.md](../../ENGINE_CAPABILITIES.md) for the current audit and tests.

## Employee and role management

```bash
agents card create --title NAME [--engine claude|codex|cline|pi|opencode|kilo|deepseek|antigravity] \
  [--folder-name DIR] [--cwd PATH] [--host-id ID --remote-dir PATH] \
  [--directory-mode default|bind] [--avatar ID] [--profession ROLE] \
  [--management-role employee|manager|governor|secretary] [--color '#rrggbb']
agents card update <cardId> [--title NAME] [--avatar KIND] [--profession ROLE] [--color '#rrggbb']
agents card rename <cardId> <title>
agents card remove <cardId> [--delete-workspace]
```

Employees are created directly in Message view (or via `agents card create`). Local
employees default to `<employeeWorkspacesRoot>/<slug>` (default root `~/Aexus-bot-workspaces`),
customizable per employee via `--folder-name` / `--directory-mode bind --cwd PATH`,
and globally via `agents settings set --employee-workspaces-root PATH`. Cloud employees
bind `--host-id ID --remote-dir PATH`. Removing a card stops its engine and deletes both
host and associated native conversation history; actual work files and folders are
retained unless `--delete-workspace` is explicitly supplied. `session.close` remains
a separate CLI command to stop the engine while keeping the employee.

`card.create` prepares the same brief hidden initialization for every role:
read the actual identity and shared documentation index, then return `OK`.
Employee, Manager, Governor and Secretary must reach ready before receiving work; they do
not preload the full Core/plugin manuals or execute documentation examples.
`session.open` starts or resumes the visible conversation.
`card.update` saves the display name, profession and appearance without rebinding the workspace.
Its JSON API takes `{id,patch:{profession:"..."}}`; profile fields belong inside
`patch`, while the CLI maps `--profession` into that object. Profession is stored
in the compatible `employee.role` field and does not change `managementRole`.
Unknown top-level fields and patches without editable profile fields fail instead
of silently returning success. Read back `card.profile.employee.role` after edits.
The engine is fixed at creation; use a new employee to select another engine.
Employee names can be changed with `card.rename`, `session.rename` or
`card.update --title`; the associated conversation and Mac-local DM ledger follow that name
while its workspace folder keeps its original path.

## Inspecting the desktop

```bash
agents ui view
agents ui dom [--sel CSS]
agents ui text
agents ui click <selector>
agents ui type <selector> <text>
agents ui wait <selector> [--timeout ms]
agents ui style <selector>
agents ui screenshot /absolute/path.png
```

These operate on an existing renderer, including an offscreen test renderer.
They report `no window is open` for a Node-only service. Screenshot commands
capture web content without opening a preview or showing the window.
`ui dom` also returns each element's viewport rectangle and, for images, its
load completion and natural dimensions. Before exporting media, require
`image.complete` and positive natural dimensions; an image node alone is not a loaded image.
Screenshot export waits for loaded visible images to decode before capturing the compositor.
`ui wheel` also scrolls overflow containers while the desktop window is unfocused.

The normal workflow needs only data commands. `ui.*` is for acceptance checks
and visual diagnostics, and is not required to run agents or manage Aexus Bot.

## Employee initialization and model discovery

Employee、Manager、Governor、Secretary 创建后都在真实原生会话完成简短隐藏初始化：只读本人身份与共享 API 索引，再返回 OK。就绪后才可派发请求；失败保留错误／重试入口，不假装已经完成。完整 Core 与插件文档按后续任务需要读取，不在初始化加载整册。

创建前可查询 Coding Agent 的模型列表，不创建会话、不发送推理请求：

```sh
agents engine models --engine codex --json
agents engine models --engine claude --json
agents engine models --engine codex --kind cloud-native-worker --host-id HOST_ID --json
agents settings set --default-codex-model gpt-6-luna --default-claude-model deepseek-flash
agents card create --title "Reviewer" --engine codex --model gpt-6-luna --effort low
```

`engine.models` 返回 `{models, defaultModel}`，只允许用户／已授权管理者调用。本地工作空间查询本机引擎；`cloud-native-worker` 指定 `--host-id` 从该主机查询，失败不退回本机。Claude Code 接入 DeepSeek 时返回对应的两个模型。

`settings.get/set` 的 `defaultCodexModel`、`defaultClaudeModel` 为之后创建的员工保存默认模型；空字符串恢复系统默认。`card.create --model` 优先于设置；各角色初始化和之后的会话均使用创建时选定的模型。修改默认模型不更改已有员工。云端原生引擎未提供本机设置中的默认模型时，使用该远端模型列表的默认项。

职位由 `managementRole` 决定，执行位置由 `kind: worker|cloud-native-worker` 与是否绑定 `--host-id` 决定。Manager / Governor 可在集中本机工作空间或云主机工作，创建和任免不隐式改主机或工作目录。Core 与云端原生员工通过各自身份使用同一组 `session.*`、`card.*` API；Manager 管理 Employee，Governor 全局管理 Employee/Manager。

```bash
agents card create --title 'Cloud Lead' --host-id HOST_ID --remote-dir /home/agent/lead --kind worker \
  --management-role manager --engine codex --model gpt-6-luna --effort low
```

所有角色使用统一工作空间规则：默认以员工名命名的子目录保存在统一工作空间根目录（`~/Aexus-bot-workspaces/<folder>`），或绑定显式目录/云主机；后台在同一次状态提交中保存创建者和有效管理关系，不能由参数伪造内部字段。

应用与全部插件公开文档统一位于 `APP_HOME/api-docs`，所有角色使用同一短索引和按需读取入口，不再在每个员工工作区复制大手册。`workspace docs --employee ID` 可刷新入口。首次运行、恢复和职位变更更新简短身份路由指令，既有原生 ID 与历史保留；读取全部文档不会取得额外写入或管理权限。

本项目 Multi-Agent 的命令是 `card.*`、`management.*`、`session.*`，不是引擎自带的 Agent / Task 或 native multi_agent。

### 实时协作活动

```sh
agents management activity --json
```

`management.activity` 返回 `{revision,interactions}`。每项包含 `managerId`、`employeeId`、实际调用的 `command`、`requestId`、`startedAt`。状态由后台从通过身份校验的 API 调用中产生，不能通过参数伪造。用户可查看全部；Manager 查看受控交互；普通 Employee 只查看涉及本人的交互。

`management.activity` 同时返回真实通信请求与正在执行的委派任务。`kind=request` 表示 `session.send/enqueue/steer/interrupt` 或正在连接的 `session.follow`；`kind=task` 表示引擎已开始、尚未结束的任务，附带 `messageId` 和原始派发请求的 `requestId`。查询完成状态请查 `session.status` / `currentTask`。

## 员工职位：Secretary / Governor / Manager / Employee

权限属于 `managementRole`，不属于名字、工作目录或视图。Secretary 是最高应用管理职位，帮助用户操作 Aexus Bot 及全部已授权插件，组织与委派具体业务工作；完整矩阵见 [PERMISSIONS.md](../../PERMISSIONS.md)。

```sh
agents management roles --json
# 只有用户能任命 Secretary。
agents card create --title Secretary --management-role secretary --kind worker --json
agents card management-role EMPLOYEE_ID secretary --json
# 用户或 Secretary 可以任免 Governor。
agents card management-role EMPLOYEE_ID governor --json
# 秘书管理软件仍使用普通认证 API，保留真实 Agent 身份。
agents chat create --name "Release group" --members '["EMPLOYEE_ID"]' --json
agents chat update GROUP_ID --members '["EMPLOYEE_ID","ANOTHER_ID"]' --json
agents channel source-add --data '{"plugin":"x","locator":"author_handle"}' --json
agents channel source-add --data '{"plugin":"youtube","locator":"@creator"}' --json
agents channel source-remove SOURCE_ID --json
agents channel update CHANNEL_ID --admins '["EMPLOYEE_ID"]' --json
```

`chat.create --client-request-id ID` 保留调用者绑定的群组创建重试。参数不变返回同一条尚存群组；参数变化拒绝，读取仍校验当前成员/应用管理权限。创建重试元数据不返回客户端，不改变 Owner 身份。



`management.roles` 返回 `value,label,description,scope,requiresLocal,userManaged,appAdministrator?,permissions,controls,creates,removes,assigns`。角色定义、Core 检查、CLI 发现和表单共用同一策略。

- Employee 仅操作自身会话与授权工作区。
- Manager 管理全局 Employee。
- Governor 管理全局 Employee/Manager，也能控制其他 Governor 的会话，但不能任免 Governor 或管理 Secretary。
- Secretary 管理应用、插件及下级角色，包括 Governor；只有用户能任免 Secretary。所有克隆仍默认为 Employee。

所有角色使用同一简短初始化路由，实际读取 `identity` 与 `index`。`auth.whoami` 返回真实 `managementRole`、`roleDescription` 和 `appAdministrator`；身份、规则与路由只在原生上下文首次提供，身份/规则变化时更新一次；普通轮次不再附加职责或 Contract，不预加载全部工具手册。更名为 Secretary 不授予任何权限，已有员工不自动升级。

Secretary 使用 Core 本机工作区与引擎，可在 Library、Bots 和 News 中使用。API 权限不改变原生引擎 Ask/Full access 或 OS 用户身份。

仅 Agent 身份凭据签发与 Secretary 任免保持用户控制。Secretary 可通过同一 Core API 管理用户已读、用户消息编辑、分享、头像、显式文件/媒体、排序及 UI 业务；客户端许可仍绑定其发起者，不获得 operator control token，不改变真实作者。插件调用及其 view RPC 保留创建者身份并重查权限；不能借插件转调获得用户身份。

旧显式 global 授权与历史 `access.managerTeam` 只迁移为 Governor，不升级为 Secretary。

## Authenticated management and collaboration

UI、用户 CLI 和员工 CLI 共用 Core。调用身份来自可信 IPC 或可撤销凭据，不能通过参数、目录标记或 Prompt 提升权限。

### 集中工作空间与云端员工

所有本地员工默认创建在统一工作空间根目录（`~/Aexus-bot-workspaces/<员工目录>`，可用 `settings.set --employee-workspaces-root` 全局修改，创建时支持 `--folder-name` 自定义子目录或 `--directory-mode bind --cwd PATH`）；云端员工直接在 `card.create` 中通过 `--host-id HOST_ID --remote-dir REMOTE_PATH` 绑定已登记 SSH 主机与远端目录。Manager/Governor 不受位置限制，Secretary 仍需 Core 本地环境。

```sh
agents workspace suggest --title "Cloud Lead" --json
agents card create --title "Local Lead" --kind worker --management-role manager --model gpt-6-luna --effort low
agents card create --title "Remote worker" --host-id HOST_ID --remote-dir /home/agent/projects --kind worker --model gpt-6-luna --effort low
agents card create --title "Native worker" --host-id HOST_ID --remote-dir /home/agent/projects --kind cloud-native-worker --model gpt-6-luna --effort low
```

### Manager 权限与创建来源

Manager 可以管理全局 Employee，与运行位置或创建者无关；跨角色管理 Employee 与 Manager 使用独立的 Governor 职位。Manager 可读取状态和历史、发消息、排队、停止、配置已开放的模型参数、定时派发和删除 Employee。删除员工默认保留目录，目录删除仍需用户／全局授权。

逻辑关系由可信 `createdBy` 和显式 `management.bind` / `management.unbind` 共同维护；连线/关系不会授予或撤销权限。

```sh
# 用户指定来源管理者和目标员工。
agents management bind --manager MANAGER_ID --employee EMPLOYEE_ID --json
agents management unbind --manager MANAGER_ID --employee EMPLOYEE_ID --json
# Manager / Governor 调用时，省略 manager 默认为自己。
agents management bind --employee EMPLOYEE_ID --json
agents management unbind --employee EMPLOYEE_ID --json
agents management unbind RELATION_ID --json
```

```sh
agents auth whoami --json
agents api list --json
agents management topology --json
agents session send --employee EMPLOYEE_ID --text "检查项目并报告结果" --json
agents session transcript --employee EMPLOYEE_ID --limit 100 --json
agents session interrupt --employee EMPLOYEE_ID --json
```

上述接口对本地、远程工具执行和云端原生 Employee 完全相同。Core 通过员工 ID 找到实际引擎和工作环境；云端失败不会回退 Mac。Manager 与 Employee 不共享身份凭据，任务接收者不继承发送者的权限。管理范围不会自动授予其他员工的文件写入、终端输入或工具提权审批权限。

排队消息和活动任务保留发起者身份；接受、派发、异步准备完成时再次授权。Manager 降级、删除或凭据撤销会取消失效委派、队列和订阅；其他 Manager／用户的任务保持独立。

### 按创建来源查询员工

```sh
agents management topology --creator self --json
agents management topology --creator others --json
agents management topology --creator operator --json
agents management topology --creator EMPLOYEE_ID --json
agents management topology --creator unknown --json
```

复用 `management.topology`，Socket 参数为 `{creator?}`。省略 creator 返回可见范围内全部节点；self 表示当前调用者创建，others 表示已知由其他调用者创建，operator 表示用户创建，员工 ID 匹配该员工的创建记录，unknown 表示缺少来源的旧记录。筛选不会扩大权限，也不依赖绑定关系。

每个节点返回 `createdBy`（`{kind:"operator"}`、`{kind:"agent",employeeId}` 或 `null`）、`createdAt`（毫秒时间戳）、`createdByMe`（true / false，来源未知为 null）、有效工作空间 `workspace:{location,hostId?,os?,distribution?,directory}` 以及 `allowedActions`。`auth.whoami` 返回真实身份，`session.status` 返回当前员工状态。完整文件隔离仍取决于操作系统／Coding Agent 沙箱；Trusted 不宣称系统级防篡改。

## Explicit engine test call

`agents engine probe --engine codex --model gpt-6-luna --confirm --json` makes one real, potentially billed model request on the Core host. Claude Agent uses `--engine claude` and an optional model ID. The prompt is fixed to an OK-only reply; execution uses a temporary directory, no persisted native session, and a 45-second timeout. Core requires `confirm:true`; ordinary `engine.check` stays inference-free. Results include actual response text, selected model, host, elapsed time and timestamp. Configuration can be present while the account has no credit; only a successful explicit probe demonstrates that the provider accepted this request.

## Messages

The header centers **Chats**, **Bots**, and **News** buttons. **Bots** (`messages`) hosts employee creation, private DMs (plus Mac-local private history & file storage decoupled from employee workspaces), embedded native Agent sessions, group chats and external bots; **News** (`news`) hosts read-only subscribed channels. Each employee row renders with its character, name, role, latest public message and unread indicator.
The **New employee** control and **New group** action live directly in Message.
The built-in All tab combines direct messages, groups and news channels. Users may add their own
mixed conversation folders. Search matches names, roles, engines and the bounded latest-message preview;
it is not a full-history search. Folder selection affects only the list.
All merges conversations in a single list ordered by the latest message time,
rather than putting groups in a separate section. Group chats appear alongside direct messages; they never create new employee identities
or external messaging accounts. Group history contains only explicitly published messages.

```sh
agents view open messages
agents view open messages --employee EMPLOYEE_ID
agents session inbox --json
agents view open conversation --employee EMPLOYEE_ID
agents view close
```

`view.open {kind:"messages",employee?}` opens the inbox or a selected direct message.
Opening the inbox does not start engines, SSH terminals or file-tree polling. A
selected employee loads the independent published direct ledger; the user DM
composer explicitly calls `direct.send`, and native output alone never adds a direct
entry. The workspace button explicitly opens the full existing native workbench,
with its `session.*` controls, approvals, image transport, native context and
transcript. `view.close` returns to the originating Messages conversation. Closing a
direct message returns to its list. Navigation remains Core-owned and
browser-client-specific.

`session.inbox {}` returns an array of `{employeeId,text,role,updatedAt,hasMessages,
unread,error?}`. Text is capped at 240 Unicode characters and includes public
user/assistant content only, never thinking or tool input/output. Known stored
reply/user timestamps are returned as milliseconds; unavailable historical times
are null, not fabricated. Closed-history previews are cached by file revision;
opening the list does not load full transcripts into the renderer. A missing history
is empty; an unreadable history reports an error on that entry and is not replaced.
Employee sees only itself, Manager itself and all Employees, Governor/user
all currently readable employees, using the existing Core role checks.

Reading or searching the inbox never acknowledges replies. The existing exact-reply,
foreground-window and visible-transcript checks still govern read receipts. In-memory
text/image drafts are employee-scoped across view switches; async uploads remain
attached to their original employee. Image previews use the existing scoped
`workspace.image` API. File tools, engine inspection, cloning, removal and the full
profile remain accessible through the existing workspace. Messages does not change
permissions, workspaces, bindings or the 600 ms communication highlight.

Conversation search (Cmd/Ctrl+F) searches loaded public text in the selected private or group
thread, with previous/next navigation and an explicit result count. It does not fetch other
histories; older group messages become searchable after loading them. Cmd/Ctrl+K focuses the
inbox search. Copy preserves the message text; Reply selects the existing authenticated
message reference. Dates use recorded timestamps only.
Composers grow with multiline drafts. Reading older content keeps its scroll position during
streaming, and Latest messages returns to the bottom. These are presentation operations;
no engine, authority, identity or storage protocol changes are introduced.

Private messages, group messages and channel articles share Markdown/GFM and LaTeX rendering.
Code blocks show their language, syntax colors, an independent Copy code action and optional
line wrapping. Copy excludes the fence and toolbar while preserving code whitespace; whole-message
copy still returns the original Markdown. Toolbar labels never enter selected-text quotes.
Long code keeps its toolbar reachable while reading. Common languages highlight locally;
unknown or very large blocks remain complete plain text without remote processing or truncation.

### Personal Messages organization and full-history discovery

These operator-only APIs share desktop/Web/CLI organization state in `messenger.json`;
news saves use the canonical channel store described below. They do not
open a session, run inference, change membership/permissions, rewrite native history,
or acknowledge real replies. Managers and Governors cannot inspect personal drafts,
saved items, or organization. The authenticated operator owns this single-owner state.
Conversation references are `employee:EMPLOYEE_ID`, `group:GROUP_ID` and
`channel:CHANNEL_ID` for supported reading and organization operations.

```sh
agents messenger state --json
agents messenger conversation --conversations '["employee:EMPLOYEE_ID"]' --patch '{"pinned":true,"favorite":true}' --json
agents messenger conversation --conversations '["employee:EMPLOYEE_ID","group:GROUP_ID"]' --patch '{"archived":true}' --json
agents messenger message employee:EMPLOYEE_ID MESSAGE_ID --patch '{"saved":true,"pinned":true,"reaction":"❤️"}' --json
agents messenger draft employee:EMPLOYEE_ID --data '{"text":"Keep this draft"}' --json
agents messenger search --query 'design' --filter saved --json
agents messenger search --conversation group:GROUP_ID --filter links --author you --offset 0 --limit 40 --json
agents chat history GROUP_ID --around MESSAGE_ID --limit 100 --json
```

`messenger.state` includes optional `folders:[{id,name,conversations,revision}]`;
older state without folders is preserved. All is the only fixed category in the UI.
User categories may mix private, group and channel references, and one conversation
may belong to several categories. A category never moves or copies its content.

```sh
agents messenger folder-save --name 'Reading and planning' --conversations '["employee:EMPLOYEE_ID","group:GROUP_ID","channel:CHANNEL_ID"]' --json
agents messenger folder-save --id FOLDER_ID --name 'Daily desk' --conversations '["channel:CHANNEL_ID"]' --expected-revision 1 --json
agents messenger folder-delete FOLDER_ID --expected-revision 2 --json
```

`messenger.folder-save {id?,name,conversations,include?,excluded?,scope?,expectedRevision?}` returns the updated
Messenger state. Names are trimmed, 1–80 characters; up to 2000 references are
validated, deduplicated and stored. Optional `scope` (`"bots"` or `"channels"`) isolates custom
categories between the Bots sidebar and Channels sidebar (built-in `type:channels` `Social Media`
and `type:bot-channels` `Employees` default to `"channels"`). For a retriable creation, clients may supply
`id:"mf_<UUID>"` with `expectedRevision:0`; omitting id creates a new ID. Each folder
has its own revision, so an unrelated draft or conversation preference write does
not cause a folder conflict. Updates with a differing expectedRevision reject;
retrying the same normalized name/membership returns the existing state unchanged.
`messenger.folder-delete {id,expectedRevision?}` checks that folder's revision when
provided, removes only the folder, and returns state. Existing conversations,
archives, favorites, messages and drafts remain. All is built in and has no editable
folder record.

`messenger.reorder {scope,order,expectedOrder?}` saves display positions in the same
Messenger state, under optional `orders:{[scope]:string[]}`. Scope is `categories`,
`news:categories`, `all`, `favorites`, `archive`, `news:all`, `news:favorites`, `news:archive`,
a built-in `type:*` category ID, or an existing folder ID. Category keys are `all` and
folder IDs; conversation keys use the existing employee/group/channel references.
All can change position but remains built in and cannot be renamed or deleted.
Submitted IDs must exist, be unique, and number at most 10000; folder-scoped targets
must belong to that folder. A partial order replaces those keys in their existing
slots, preserving hidden/filtered positions. Unranked new items follow saved items.

The UI previews moves locally and commits once on release. Each category has its
own conversation order, independent of All, Favorites and Archive. Pinned
conversations always precede ordinary conversations. Manual positions apply within
each group without changing pin, unread, archive or favorite flags. New activity
does not move manually arranged rows within those groups.
`order:null` restores the original automatic ordering for that scope. The menu can
also restore the default category order. Desktop supports dragging and Alt+arrow
keys; touch uses hold-then-drag. Escape, lost focus and outside drops cancel.

`expectedOrder` compares only the stored order of that scope (`[]` when absent), so
unrelated draft or preference writes do not create conflicts. An identical result
is a no-op, including an unchanged retry. A stale different order rejects; the UI
re-reads authoritative state without replaying the mutation. Category deletion
removes its saved positions but never its conversations, histories or drafts.

```sh
agents messenger reorder categories --order '["FOLDER_ID","all"]' --expected-order '[]' --json
agents messenger reorder all --order '["channel:CHANNEL_ID","employee:EMPLOYEE_ID","group:GROUP_ID"]' --expected-order '[]' --json
agents messenger reorder all --order null --json
```

`messenger.conversation {conversations,patch}` validates every target before an atomic
bulk write. Boolean fields are `pinned`, `favorite`, `archived`, and `unread`. The latter
is a personal reminder independent of the exact native reply receipt. Archive only
removes a conversation from the inbox; employees, tasks and histories remain.

`messenger.message {conversation,id,patch}` requires an existing public message.
Alternatively pass `ids` (1–200) instead of `id` for an atomic, preflighted batch update.
Boolean fields are `saved`, `pinned`, and `hidden`; `reaction` is one of 👍 ❤️ 🎉 ✅ 👀 💡,
or an empty string to remove it. Reactions are the operator's annotations, never
fabricated employee responses. Hiding is personal presentation and never deletes
an already executed task or its native context. Hidden messages can be restored in
place and are omitted from personal search results.
For channel news (`np_`), `messenger.message` accepts `saved` and `reaction`.
Saving delegates to `channel.save`; personal reactions use `news:POST_ID` keys in
`messenger.state.messages`. Both follow the stable post ID when an author moves
to another channel. Reactions do not modify original platform counters or content.
Channel discussion (`cm_`) supports the ordinary personal save/pin/hide/reaction
annotations without rewriting its public text. Search, references and forwarding
retain the real operator/administrator author. Other news actions use the channel API.

`messenger.draft {conversation,scope?,text,images?,files?,mentions?,replyTo?,replyQuote?,replyConversation?,replyTextOnly?,clientMessageId?,viewId?,sourceView?,expectedClientMessageId?}` persists text and
references without uploading or sending. Text is limited to 100000 characters; image
and mention limits match the existing composer contracts. Empty drafts clear the record.
The optional `scope` is `messages` (default) or `work` (employee conversations only).
Work drafts use the key `work:employee:ID` in `messenger.state.drafts`; Board and full
work conversations share it. Message drafts keep their existing conversation keys.
Use `agents messenger draft employee:ID --scope work --data '{"text":"Continue here"}'`.
On the first upgrade read, legacy employee drafts explicitly marked `sourceView:company`
move to the work key without changing contents or send identity; untagged/private
drafts remain in Message. An existing work draft is never overwritten.
Scopes share the existing authenticated storage and conditional-clear contract,
without starting engines or changing employee, session, workspace or history identities.
Actual sends still validate workspace and member authority through the original APIs.
Concurrent writes merge distinct records; the latest accepted draft for the same
conversation wins. The UI coalesces typing and flushes before protected navigation/close.
An optional `clientMessageId` (a trimmed, nonempty string up to 160 characters)
belongs to the current send snapshot. Private and group drafts also preserve that attempt's
`viewId`, so reopening another company view does not silently change a retry's scope.
Metadata alone does not retain an otherwise empty draft. Existing drafts without
these fields remain valid. A draft never grants send or task-view authority.

`expectedClientMessageId` applies a conditional replacement or clear: if the saved
draft's ID no longer matches, Core returns the current state without writing or
bumping its revision. This keeps a late send response from erasing a newer draft,
including a replacement made by another client. It also allows slash-command
completion to retain attachments in one atomic replacement.

The UI projects pending local drafts immediately and writes them through one serial
drain. An older failed write cannot be put back ahead of a newer successful draft.
Before a private/group/channel send it persists the exact draft and send ID, then checks
that the draft is still current. An unchanged retry uses the original ID and frozen
scope through the existing Core deduplication; it does not create a new message or
new employee delivery. A changed send payload gets a new identity. Successful sends
conditionally clear only their submitted draft. Private sends use the acceptance
contract above; preserving a draft does not make an interrupted queue durable.
Channel drafts persist text, images/files, mentions and same-channel replyTo through
the same draft interface. Cross-conversation and selected-quote draft fields remain
unsupported. Group/channel uploads live in the persistent shared conversation folder;
sending combines the user's text with a file-list notification, without copying file
bytes or image inputs into employee conversations. A draft may reference retained
channel news; an expired or deleted news source remains unavailable.

`messenger.search {conversation?,query?,filter?,author?,offset?,limit?}` reads full public
histories, including group messages outside the currently loaded UI page. Filters are
`all`, `saved`, `pinned`, `media`, `audio`, `files`, and `links`; author is `all`, `you`, or `employee`.
Results contain stable source references, text/image references, author, actual known
timestamp (otherwise null), authenticated `authorIdentity` when recorded, and annotations.
The author filter uses recorded identity rather than the model protocol role: requests
sent by a Manager count as teammate messages, not messages from you. Old user items
without recorded authors remain visible under `all` with an unknown sender label. Thinking/tool traces are excluded. Results
are paginated (default 50, max 100) and return `total` and `hasMore`; unreadable histories
fail visibly. Search is read-only and never acknowledges a reply. `chat.history` also
accepts `around` instead of `before` to retrieve a bounded context window around an ID.
Retained news joins global `all`, `saved`, `media` and `links` searches, or a chosen
channel search; external authors appear under `author:all` and are not assigned an
employee principal. News queries page in SQL and merge by timestamp descending,
conversation ascending and message ID ascending. Saved news follows its source’s
current channel after an author move. The private/group historical gallery remains
separate; channel images use `channel.post` and `channel.image`.

`messenger.forward {messages:[{conversation,id}],to,comment?,textOnly?,clientMessageId,retry?}`
forwards 1–50 explicitly selected public messages in one new message, with source
attribution and an optional note. An employee destination uses the existing authenticated
queue; an operator group destination broadcasts without explicit mentions. It never
modifies the original messages. Image and file forwarding copies authorized bytes into fresh recipient-scoped
attachment files before enqueueing or group sending. The broadcast retains its original
recipient snapshot across retries; `textOnly:true` deliberately omits attachments, never as a silent fallback.
Retained channel articles may be selected as forwarding or reference sources.
Forwarding destinations remain private/group conversations; a channel can receive
news only through its publication API. Source images keep their original download
names while copying through the same authenticated chunked transfer.

```sh
agents messenger forward --messages '[{"conversation":"employee:SOURCE","id":"MESSAGE_ID"}]' --to employee:DESTINATION --comment 'Please review this' --client-message-id UNIQUE_ID --json
```

A durable receipt prevents the same `clientMessageId` from dispatching again, including
after Core restart. Different content with the same key is rejected. `retry:true` permits
a deliberate retry of a known failed request; an uncertain acceptance is never replayed.
The user must inspect the destination before creating a new request in that case. This
operation can send work to an employee; reading/searching/saving alone still cannot.

`messenger.forward-draft {value,expectedClientMessageId?}` saves one pending forwarding
intent in `messenger.state.pendingForward`; `value:null` explicitly discards that draft,
not an accepted send or its receipt. `value` contains `clientMessageId`, 1–50 source
`messages`, optional `to`, `comment`, `textOnly`, `preview:{text,images}` and `attempted`.
Preview text is limited to 1200 Unicode characters; `images` is a count, not image bytes.
Core supplies `updatedAt`. A mismatched expected ID leaves the state unchanged. Another
pending ID must be discarded explicitly before replacement. After `attempted:true`,
its payload cannot be edited or reset to an unattempted request.

`messenger.forward-status {clientMessageId}` reads its receipt without dispatching:
`status` is `not-found|preparing|sent|failed|uncertain|interrupted`, with `active`,
`retryable`, and optional `result` or `error`. Only known failures before dispatch are
retryable. Both APIs are operator-only. Closing the dialog preserves the intent;
Continue forwarding restores it. A failure opening the destination after acceptance
does not turn a sent message into a failed send. Forwarding to a group delivers the
shared request to its current members through the existing broadcast work route.

```sh
agents messenger forward-draft --data '{"clientMessageId":"ATTEMPT_ID","messages":[{"conversation":"channel:SOURCE","id":"NEWS_ID"}],"comment":"Please review","textOnly":true,"preview":{"text":"News preview","images":0},"attempted":false}' --json
agents messenger forward-status --client-message-id ATTEMPT_ID --json
agents messenger forward-draft --data null --expected-client-message-id ATTEMPT_ID --json
```

`messenger:changed` emits only a revision and optional conversation reference. Actual
personal content is fetched through the authenticated user API. Invalid/corrupt state
is not silently replaced. See [MESSAGE_PARITY.md](../../docs/MESSAGE_PARITY.md) for the ongoing
feature audit; these APIs alone do not establish full commercial UI parity.

### Shared application views and read receipts

`agents view list --json` returns the `chats`, `messages` and `news` presentation definitions
and current navigation shared across primary views.
Definitions live in `src/shared/app-views.ts`; adding another presentation does not create
another employee, transcript, role, binding or read-receipt store.

```sh
agents view select chats --json
agents view select messages --json
agents view select news --json
agents view open library --json
agents view open messages --employee EMPLOYEE_ID --json
agents view open messages --chat GROUP_ID --json
agents view open news --channel CHANNEL_ID --json
```

`view.select {id:"chats"|"messages"|"news"}` checks the destination and flushes
editors before changing it. Messages resumes this client’s
last employee/group, or its list if that destination is unavailable. `view.open {kind:"library"}` (or `{kind:"settings",settings:"library"}`) opens the Library viewer inside Settings; `view.open {kind:"news",channelId}` validates one existing channel;
employee, chatId and channelId are mutually exclusive. Closing a covering settings
or workbench view returns to the originating view just as for an existing chat.
For older clients, `view open messages --channel CHANNEL_ID` and
`view open messages --source SOURCE_ID` resolve to the same News destination as
`view open news`. The same channel, source and conversation checks apply.
Opening a news channel creates no native session or message-read receipt.

Each employee persists only one latest native `lastReply`, with an exact `replyId` and
`readAt`, shared by the embedded native workbench and conversation summary. This is a
native-conversation unread record, not a Messages direct-message entry. The last explicit
`chat.post` to a group in a native work turn binds that turn's final native `lastReply` with
`groupReply:{groupId,messageId,sequence}`. Reading either side acknowledges the same binding
through the same Core `session.acknowledge`/`chat.acknowledge`; a group read watermark that
covers the bound sequence also marks the linked `lastReply` read. A native reply with no
group publication remains only in the native Agent conversation; it is never copied into
Messages. Different turns, message IDs or groups are never merged merely because their text
matches. An old `replyId` cannot clear a newer reply's read state. If the group was read
before the turn ends, the new `lastReply` inherits `readAt`; the binding survives restart.
The link synchronizes read state only and does not expose native text to group members. An
Agent's `delivery.readAt` remains an independent work receipt: ordinary employees cannot
mark the user read, while the user or Secretary may call the explicit API. Messages direct
read state is separate and uses `direct.acknowledge`.

Channel, Board and Posts entries are acknowledged with `channel.acknowledge` only after the
user actually rests at the end of the visible list; background, covered or never-seen history
is not bulk-read. Board detail follows the same visible-end rule, and source/view switches
share the read state of the same entry ID. Unread badges show the real count without a `99+`
cap. An archive `read-mark` writes the Mac read IDs and forces a new summary/broadcast only
after Core confirms persistence; an older in-flight summary is not attached, and a failure
does not fabricate a read and remains retryable. The Mac still stores read IDs and other
metadata only, never news bodies.
Navigation remains client-specific; employees, native conversations,
bindings and read receipts remain shared. A native reply read in the workbench or Aexus
canvas uses the same exact `session.acknowledge` record. Messages direct messages have their
own published entries and `direct.acknowledge` read state, so the two unread indicators do
not clear each other. Merely listing or opening an obscured/background conversation does not
acknowledge either kind. Switching presentations reattaches the visible
reply observer, including when the same employee remains selected. Focus recovery, late
content and closing a covering dialog recheck the visible reply after layout. A stale
desktop visibility event cannot permanently suppress receipts; the native IPC endpoint
still verifies current foreground status for every acknowledgement.

### Group conversations and explicit mentions

Chat groups are independent of Aexus Teams. Every `chat.send` and `chat.post`
message is delivered to all current employee members; an Agent author receives no
self-echo. Mentions select work targets, not who can see the message.

- A user `chat.send` assigns work to explicit mentions and the current Agent author
  of a same-group `replyTo`. Without either target, it assigns work to all members.
- An employee `chat.send` assigns work only to explicitly mentioned employees within
  the sender's control authority.
- Other recipients receive `awareness`: the message enters their existing native
  conversation context without a work assignment. `chat.post` uses this mode for all peers.

```sh
agents chat create --name "Launch room" --members '["EMPLOYEE_A","EMPLOYEE_B"]' --json
agents chat get GROUP_ID --json
agents chat send GROUP_ID --text "Check the release checklist." --mentions '["EMPLOYEE_A"]' --json
agents chat context GROUP_ID --message MESSAGE_ID --json
agents chat history GROUP_ID --before 25 --limit 50 --json
agents chat post GROUP_ID --reply-to MESSAGE_ID --text "Checks passed." --kind result --json
```

Use stable group/employee/message IDs. Typed names are not explicit mentions.
An employee may join multiple groups; membership grants access only to those groups,
not other members' private conversations or employee-control authority.

`chat.create {name,kind?,team?,members?,ownerId?}` supports up to 200 employees. `kind` defaults to `'group'`; `kind: 'channel'` creates a first-class Bots broadcast channel (decoupled from News `channel.*`) whose employee posts default to peer-isolated (`employeeMessages: 'user-and-author'`) and which is read-only for the user (`chat.send` and forwarding into a channel are rejected; employees and scheduled jobs publish via `chat.post`, while the user communicates with them in groups or private chats). User/Secretary may explicitly switch `employeeMessages` to `'everyone'` via `chat.details-update` (optionally with `applyToExisting: true` for historical employee posts) to enable on-demand peer reading (`chat.history`, `conversation.entry`, `conversation.download`, `chat.file`) without pushing automatic awareness or work notifications on channel posts. `chat.list {kind?}` optionally filters by `'group'` or `'channel'`. An Agent
creator is the Owner and must be a member; the user may select a member as Owner.
`chat.update {id,name?,members?,expectedRevision?}` updates the supplied fields.
Use `agents chat update GROUP_ID --name NAME` to rename a group. To replace membership,
pass `--members JSON|@file` with the full list including the owner. These two options
can be combined. The original `--patch JSON|@file` form accepts the same fields.
Pass `--expected-revision N` to reject stale changes. Owner/Admin manage membership and
moderation. Only the Owner, the user or Secretary can dissolve a group. See
[conversation roles](../../docs/CONVERSATION_CONTROLS.md).

`chat.get` returns group/member identities and unread metadata. `chat.history`
returns `{messages,nextBefore}` in chronological order, with `limit` 1–100 (default 50).
`chat.search {id,query?,authorId?,hasMedia?,topicId?,before?,limit?}` performs read-only literal substring and media/author filtering across visible published messages, attachment filenames and visual cards in one group or Bot channel, returning `{messages,total,nextBefore}` under the same visibility boundary.
When invoked via the native MCP tool (`aexus_bot_api`), single-image responses (`chat.file` / `conversation.file` with `operation:"image"`, `workspace.image`, `channel.image`) emit a native `{type:"image",mimeType,data}` block alongside compact metadata JSON instead of paging raw base64 text; CLI `--json` and HTTP responses remain unchanged.
`chat.context` returns the selected message, current policy, shared workspace and
latest 20 public messages. Messages retain their author, ID, sequence, time, mentions,
reply reference and per-recipient delivery.

Deliveries freeze the current recipients and `work|awareness` mode when accepted.
They use each employee's existing native session and FIFO. Busy recipients queue
normally. Statuses are `pending`, `routing`, `queued`, `running`, `completed`, `failed`
and `interrupted`; an awareness completion means reading, not completed work.
Identical `clientMessageId` retries return the accepted message; changed payloads fail.
Restarts mark uncertain active deliveries interrupted rather than replaying them.

### Private reading, deliberate publication and group mutes

Core first sends the full message and its author/targets into the recipient's native
context. The tool-free reading stage records `deliveredAt/readAt` on success.
`work` then starts the assigned task; `awareness` completes after reading.
Publication requires an explicit `chat.post`, `channel.message-post` or response-stage
`agents_company_discussion_post` call. Ordinary assistant output stays only in the full
Aexus native conversation; it never becomes a direct or group message by itself.

The response-stage tool takes the exact current conversation/message IDs:

```json
{"conversationType":"group","conversationId":"cg_actual_id","messageId":"gm_actual_id","text":"Reply text"}
```

Core checks task identity, credentials, membership and mute state. Agent posts require
nonempty text, at most 2,000 Unicode characters; user posts allow 16,000 and attachment-only
messages. Null and placeholder-only posts are invalid. Kind is `summary`, `decision`,
`blocker`, `question` or `result`; `message` is user-only.

```sh
agents chat mute GROUP_ID --member EMPLOYEE_ID --for 3600 --json
agents chat mute GROUP_ID --member EMPLOYEE_ID --off --json
```

Current Owner/Admin, the user or Secretary may mute. Omitted duration is indefinite.
Mute restricts posting while preserving reading, membership and private work.
Group/channel user read receipts remain independent of private-chat receipts.

### Correcting an operator's published message

```sh
agents chat edit GROUP_ID --message MESSAGE_ID --text "The review is at 15:30." --expected-revision 0 --json
agents chat edit GROUP_ID --message MESSAGE_ID --file ./caption.txt --expected-revision 1 --json
```

`chat.edit {id,messageId,text,expectedRevision}` is user-only and returns the updated
`ChatMessage`. Only messages whose authenticated author is the operator can be edited;
employee, Manager and Governor messages cannot be rewritten. Text must already be trimmed,
with the same 16,000 Unicode-character limit as an operator post. Empty text is accepted
only when the message already has attachments. `--file` reads text using the existing
CLI file-input convention; attachments themselves cannot be changed by this operation.

Legacy messages have an implicit `editRevision` of 0. A correction increments it and sets
`editedAt` to Core time in milliseconds. A different text with a stale `expectedRevision`
fails with `Message changed; reload before saving`. Retrying the current text returns the
current message unchanged even with an older valid revision, allowing recovery after a
lost response. Read `chat.history --around MESSAGE_ID` to inspect the latest revision.

Editing changes the shared text/caption only. IDs, sequence, author, original timestamp,
attachments, mentions, deliveries, replies, native histories and read cursors are preserved.
It does not enqueue, dispatch, restart or cancel work. Already accepted tasks keep their
original prompts and selected quote snapshots, including tasks still routing or queued.
New quotes are validated against the current published text. Existing forwarded copies
and reply snapshots remain as authored. The latest group preview reflects a correction
without changing conversation recency. `chat:changed` includes an optional
`editedMessageId` hint for corrections, without copying message text into the event.
Delivery-state and authenticated recipient acknowledgment changes can include `messageId`.
Clients can refresh that exact already-loaded message, including one outside the newest history
page. Both fields are refresh hints; clients still read the authenticated `chat.history` projection
and must not derive a delivered/read milestone from an event alone.
No edit-history content store is created.

The original `clientMessageId` and send fingerprint also remain unchanged: retrying the
original send returns the corrected record without redispatch; using its retry key with
different send content remains an error.

### What employees publish to a group

```sh
agents chat context GROUP_ID --message MESSAGE_ID --json
agents chat post GROUP_ID --kind result --reply-to MESSAGE_ID --text "Checks passed. Details were sent privately." --client-message-id report-001 --json
agents chat post GROUP_ID --kind blocker --text "Need a decision on the deployment window." --json
```

`chat.context {id,messageId?}` returns the selected group request, up to 20 recent published
messages, current members and `policy`. `chat.post {id,text,mentions?,kind?,replyTo?,clientMessageId?}`
publishes as the authenticated member; authors cannot be supplied or impersonated. Optional `mentions` (up to 200 group member employee IDs) dispatches bounded peer seminar `work` turns when below `MAX_AGENT_RELAY_DEPTH` (3) and within role boundaries, downgrading higher-privilege roles outside caller control or deeper relays to `awareness`. The
supported employee kinds are `summary`, `decision`, `blocker`, `question`, and `result`,
defaulting to summary. The operator may additionally use `kind:"message"` for a
context-only publication. Agent posts are capped at 2,000 Unicode characters; user messages
at 16,000. Agent posts require nonempty text.

`chat.post` publishes to the selected group; ordinary native replies and `direct.post`
messages are not copied into it. Public replies enter other members' native context as
awareness.

### Group read receipts and removal

```sh
agents chat acknowledge GROUP_ID --message MESSAGE_ID --json
agents chat delete GROUP_ID --json
```

Group administration follows current Owner/Admin authority, with the human recovery override. Human read acknowledgment remains user-only. An Agent
cannot mark the user's group or direct messages read. A group's exact-message read cursor
is shared across views/clients; reading a brief group update does not mark an unseen native
reply or a direct-message entry read. The UI retains foreground, visibility, and short dwell checks for both
receipt kinds. `chat.delete` removes the group from navigation while preserving its
recoverable stored history, all employees, their workspaces, private histories, bindings
and scheduled work. No group operation changes employee role authority.

## Native engine services and client consistency

`engine.providers {engine:"codex"|"claude"|"cline"|"pi"|"opencode"|"kilo"|"deepseek"|"antigravity"}` returns a public catalog
of every configured native provider/router, saved CC Switch profile, current model,
source files and CLI/VS Code sharing status. Keys never leave Core: the catalog
contains only configured flags and nonreversible fingerprints. Router endpoints
and saved profiles are shown separately; a saved selection is not falsely marked
as the active runtime route. The settings UI refreshes while visible and on focus.

Provider connections inherit the native engine's own configuration by default.
Claude shares its settings/model picker/router, Cline shares its native provider
selection, and Pi uses its native provider/model/auth sources while keeping employee
sessions separate. Codex continues using its native config/auth. OpenCode and Kilo
use only their native config files; the application offers no URL/key override for
them. A custom native
Claude model picker is preserved in full instead of being replaced with two
DeepSeek entries. No engine borrows a different engine's credentials.

`engine.configure {engine,patch:{inheritNative:true}}` removes retired application
provider overrides. It preserves native credentials and history. All engines use
native provider/model configuration; only executable and SDK paths remain editable
here. Native connection changes are read fresh for new processes/sessions; running
work is never interrupted to replace credentials.
Source files and existing native histories are not moved or rewritten.

## Native conversation, published direct messages and explicit group publication

All native Agent text, reasoning, tool calls/results and completion events belong
only to that employee's full Aexus native conversation. The same is true of every
group/shared input, channel input and silent/awareness read: these inputs and their
exact Aexus wrapped prompts are recorded in Team and are never projected into a
Messages direct conversation.

Messages direct conversations are an independent published ledger. A direct entry
exists only when the user or Secretary explicitly calls `direct.send`, or when the
authenticated employee explicitly calls `direct.post`. Native output alone never
publishes a direct message. Do not call `session.send/enqueue` on yourself, or rely
on ordinary output, to reply to the user: `session.send/enqueue` assign native work
and do not publish a direct message.

Only an explicit authenticated `chat.post` or `agents_company_discussion_post`
call publishes a group reply. `direct.post` addresses only the caller's own user
conversation; it never assigns work to another Agent, posts to a group, or fans out
to group members. When the user asks in a group for a private answer, call
`direct.post`. When the user asks for a group summary and private details, publish
only the intended summary through the group API and send the private details with
`direct.post`. Assistant text, JSON, reasoning, tool results and completion events
never become group messages by themselves.

Every group publication reaches current recipients once. User mentions/replies
select work recipients; unmentioned members and recipients of employee reports
read silently, with no tools or automatic follow-up work. Reading acknowledgments
are internal protocol, not user-visible private speech. A new deliberate task or
API publication remains possible; there is no recursive relay of native answers.
Stable client request IDs deduplicate retries, and membership/mute/revocation are
rechecked by Core.

## Published direct-message API

`direct.send {employee,text?,images?,files?,mode?,clientMessageId?,replyTo?,replyQuote?,replyConversation?,replyTextOnly?,viewId?}`
is user or Secretary input. It publishes one user-authored direct entry and
dispatches or queues the matching work in the employee's existing native session.
`text` is up to 100,000 characters; `images` and `files` are own workspace paths,
combined at most 16. `mode` is `enqueue` (default), `send` (dispatch immediately in
the existing native session) or `steer` (append to the active turn; attachments are
rejected). `clientMessageId` is an optional stable retry key up to 160 characters;
Core generates one when omitted, so persist an explicit key to retry and query
acceptance. An Agent cannot call `direct.send` on itself; it replies with
`direct.post`.

The entry carries delivery evidence `preparing`, `queued`, `accepted`, `failed` or
`interrupted`. `direct.send-status {employee,clientMessageId}` reads that
acceptance without reopening an engine or replaying work. Identical retries return
the same receipt; changed content with the same key is rejected.

`direct.post {text?,images?,files?,layout?,replyTo?,replyQuote?,clientMessageId}` is an
authenticated employee's explicit message to the user as itself. It requires a
stable `clientMessageId` (1–160 characters), permits text up to 64,000 characters
without a fixed attachment-count cap, and supports rich multi-image grids and
text+image layouts via `layout` (shorthand `"grid-3x3"` / `"grid-2x2"` / `"row"` /
`"hero"` / `"masonry"` / `"strip"`, flat `{preset,columns,placement,captions}`, or
full `{placement,gallery,blocks,groups}` — see `core/message-media`; always pass
separate original image paths in `images` and never stitch multiple photos into one
collage image). It may be called repeatedly: different IDs create
separate text, image or file messages, while an unchanged retry returns the same
message and a reused ID with different content is rejected. It only publishes to
the caller's own user conversation. It never addresses a peer, assigns work,
triggers another Agent or publishes to a group; authors cannot be supplied or
impersonated. `direct.post` is communication with the user, so a normal native
turn may use it in Plan, Ask and `dontAsk` modes without a file-write approval.
Other generic API writes still obey Ask/Full access and planning rules, and
initialization or silent/awareness reading cannot publish.

`direct.history {employee,limit?,before?,around?}` reads only the published ledger. Image items can include `imageNames`, a read-only mapping from each opaque attachment path to its original basename. Attachment identity and stored bytes remain unchanged.
`limit` is 1–500 (default 200); `before` selects entries below a direct sequence,
and `around` centers a page on an exact direct message ID. It returns
`{items,revision,latestIncoming,readSequence,nextBefore}` and never includes native
output, shared inputs, wrapper prompts or silent reads. Querying does not mark
`direct.acknowledge {employee,messageId}` acknowledges one exact
published incoming employee message; a stale ID never acknowledges a newer post.
Native Aexus unread state remains the separate `session.acknowledge`/`lastReply`
record.

Private chat history and files are stored exclusively on the Core/Mac host under
`APP_HOME/direct/` (`direct/<id>.json`, `direct/media/<id>/...`, and
`direct/uploads/<id>/...`), completely decoupled from the employee's assigned
workspace (`cwd`). Sending, uploading, or forwarding into private chat never
creates `.agents-attachments` inside `cwd`.

- `direct.files {employee?,query?,kind?,author?,sort?,offset?,limit?}` (`employee.read`) lists and searches files and images stored locally on Mac in that private chat, returning Mac-local storage descriptors and `read` (`workspace.image`/`workspace.read`) and `download` (`conversation.download`) commands. Agents may omit `employee` to inspect their own private chat.
- `direct.search {employee?,query?,filter?,author?,from?,to?,offset?,limit?}` (`employee.read`) searches published private messages, media, audio, files and links without marking messages read. Agents may omit `employee` to inspect their own private chat.
- `direct.storage {employee?}` (`employee.read`) reports message/file counts and local Mac disk usage (`mediaBytes`, `uploadStagingBytes`, `ledgerBytes`, `totalBytes`), confirming `storageLocation: "mac-local"` and `workspaceDecoupled: true`.
- `direct.clear {employee,scope?}` (User/Secretary only, `scope: "all" | "files"`, default `"all"`) removes Mac-local private attachment files and staging uploads (`"files"`) or the full private message history and files (`"all"`) to free disk space. Files inside the employee's assigned workspace and native Team sessions are never modified or deleted (`workspaceUntouched: true`).

Attachment paths uploaded through Message private chat use opaque Mac-local
`@direct-upload/...` staging references, and `direct.post` / `direct.send`
materialize every private attachment (including `@direct-upload/`, `@direct/`,
local workspace, and remote workspace sources) into Mac-local `@direct/...`
media storage without altering the employee's assigned workspace (`cwd`).
Published attachments use read-only opaque `@direct/…` and `@direct-upload/…`
references; destination writes and arbitrary-path substitution are rejected.

The full Team conversation displays the exact Aexus-owned wrapper and origin for
newly captured work and read inputs: `from [groupname]` for group/shared input,
`from [Private · name]` (or `from [Private]`) for private input, and
`[Channel · name]` for channel input. Read-phase inputs are marked `Read silently`,
and the expandable **System wrapper prompt** shows the wrapper verbatim. Existing
raw histories are preserved unchanged; the application does not claim to
reconstruct wrapper or origin metadata that was never stored for older entries.

Existing roles, transcript-reading scope, workspace boundaries and credentials are
unchanged. The user and Secretary may administer a readable employee's private
input, published history and read state through `direct.send`, `direct.history`,
`direct.send-status` and `direct.acknowledge`. A Secretary still publishes only
through its own authenticated employee identity (`direct.post`) and cannot spoof
another employee as publisher.

```sh
agents direct send --employee EMPLOYEE_ID --text "Please review the draft." \
  --client-message-id dm-input-1 --json
agents direct send --employee EMPLOYEE_ID --text "Answer now." \
  --mode send --client-message-id dm-input-2 --json
agents direct send --employee EMPLOYEE_ID --text "Also check the appendix." \
  --mode steer --client-message-id dm-input-3 --json
agents direct send-status --employee EMPLOYEE_ID --client-message-id dm-input-1 --json
agents direct history --employee EMPLOYEE_ID --before 120 --limit 50 --json
agents direct history --employee EMPLOYEE_ID --around dm_MESSAGE_ID --limit 20 --json
agents direct acknowledge --employee EMPLOYEE_ID --message-id dm_MESSAGE_ID --json
```

```json
{"command":"direct.post","args":{"text":"The first pass is attached.","clientMessageId":"dm-reply-1"}}
{"command":"direct.post","args":{"text":"Nine-grid photo set:","images":["p1.jpg","p2.jpg","p3.jpg","p4.jpg","p5.jpg","p6.jpg","p7.jpg","p8.jpg","p9.jpg"],"layout":"grid-3x3","clientMessageId":"dm-reply-2"}}
{"command":"direct.post","args":{"files":["/work/report.pdf"],"text":"Full source.","clientMessageId":"dm-reply-3"}}
```

In a multi-message exchange, the user may send text plus images/files once with
`direct.send`; the employee then sends a text answer, images and a file as separate
`direct.post` calls with distinct stable IDs. Each call becomes its own published
ledger entry, and retrying any call with its original ID returns that same entry.

## Independent news channels

### Read-only employee channel API

Channels are news feeds with explicit reading grants, not employee discussion groups.
The Channel access button assigns employees who may read/search through the API;
Secretary automatically accesses and administers every channel. There are no news
discussion, moderation, automatic employee notifications or post-count tasks. The UI
shows browsing, source filters, access, search, Save, Download and subscription settings.
Group chat keeps its independent members, roles, replies and notices.

Initialized Employee/Manager/Governor discover only their authorized channels.
The user or Secretary grants/revokes readers atomically; Secretary needs no grant.
Use the existing Agent credential, without borrowing another identity:

```sh
# User or Secretary: get revision, then replace the reader list.
agents channel access CHANNEL_ID --json
agents channel access CHANNEL_ID --employees '["EMPLOYEE_ID"]' --expected-revision REVISION --json
```

```sh
agents channel list --json
agents channel get CHANNEL_ID --json
agents channel fetch-text CHANNEL_ID --limit 50 --json
agents channel fetch-images CHANNEL_ID --limit 20 --json
agents channel search CHANNEL_ID --query 'LLM' --limit 50 --json
agents channel search CHANNEL_ID --query 'AI' --images --source SOURCE_ID --json
# Use the returned cursor with the same channel, source and search query.
agents channel fetch-text CHANNEL_ID --limit 50 --cursor NEXT_CURSOR --json
```

The canonical API commands are `channel.fetch-text`, `channel.fetch-images` and
`channel.search`. Arguments include `{id,limit?,sourceId?,sourceIds?,since?,until?,timeRanges?,keywordsAll?,keywordsAny?,excludeKeywords?,cursor?}`. Multiple sources combine with OR; sourceId/sourceIds are mutually exclusive. Timestamps accept epoch milliseconds or ISO date-times with explicit UTC offsets; windows are `[since,until)`, and multiple `timeRanges` combine with OR. Keyword groups express all/any/exclude, with AND between groups. Search accepts `query` or nonempty keywordsAll/keywordsAny, and optional `images?:boolean` (default false). `limit` is 1–100,
default 20. Responses are `{kind:"channel-messages",channelId,mode,messages,limit,
total,nextCursor}`. Messages are ordered by original publication time descending,
then stable ID descending, and include `id,sourceId,sourceName,platform,authorName,
title,text,publishedAt`, optional URL and document metadata. Text is complete,
without the browsing feed's excerpt truncation. Search matches title, text and
source name. A cursor is scoped to its channel and normalized source/time/keyword/query filters; keep these unchanged when paging. Follow all pages before summarizing. Use `channel.sources --query TEXT` to resolve author names/handles inside readable channels and `channel.source-info SOURCE_ID` for identity, original avatar, platform URL and retained statistics. `channel.source-order CHANNEL_ID` reads the current source order; user/Secretary can update it with `sourceIds,expectedRevision` without changing subscriptions. See `agents api docs core/channel-filters` for a multiple-day afternoon example; relative dates are resolved in the user's timezone by the employee, not guessed by the Core.

Text mode never loads image bytes. Image mode additionally includes
`images:[{id,mimeType,data}]`, where `data` is base64 for CLI/HTTP clients.
The built-in native API tool delivers real text/image content blocks through
Claude, Codex MCP, Cline MCP and Pi, with message/image IDs associating each image
with its text. Server previews use a 640-pixel maximum edge; originals remain
available through the user's Download action. Vision understanding still depends
on the employee's configured native model.

Pages are bounded to 2 MiB text, 32 images and 8 MiB decoded image bytes; a page
may contain fewer than `limit`. Follow `nextCursor` to continue without omissions
or duplicate messages. A single message exceeding a response budget reports an
explicit error. Document metadata never downloads the original document.

Reading requires a channel grant, except for the user and Secretary. User Save,
human read acknowledgment, task dispatch and model calls are not needed. Explicit API retrieval authorizes putting the fetched
content in the employee's native context/history; it does not automatically Save
an article or create a local channel-content file. Normal channel browsing remains
memory-only. Explicit Save/Download and other user-facing business APIs are also
available to Secretary; these never happen as a side effect of reading.

Channel `message-send/message-post`, employee publishing engines, `channel.update`
with `adminIds`, channel member/role/moderation/notice writes and post-count rule
writes are rejected. Existing legacy records/files are retained, without automatic
news delivery or post-count execution. `channel.context` returns enabled source IDs and the exact text/image/search API
routes, so an author inside a platform aggregate can be selected with sourceId.
Use explicit fetch/search for news; old discussion history is not the news feed.

Reading IDs are stored separately from legacy conversation membership. A grant
never creates employee workspace folders or enables group features. Existing
legacy assignments remain readable until an explicit reader list is saved.

### Subscription and browsing APIs

The user and Secretary manage external collectors, identities and subscriptions
through `channel.create/update`, `channel.connection`, `channel.source-add/update/remove`,
`channel.sources` and `channel.collector-*`. New channels accept only an external
engine `{kind:"external",location:"local"|"remote",name,host?,endpoint?,collectorId?}`.
Remote processes require both host and a reachable Core receiver URL. Creation
returns a newly issued dedicated token once in `setup`; list/get do not expose tokens.
Names and independently retained avatars use `avatar:{name,mimeType,data}` (PNG,
JPEG, GIF, WebP up to 8 MiB), with `avatar:null` restoring the platform icon.

Telegram, X and YouTube each use one aggregate channel with original author images
and internal author tabs. `channel.source-add {plugin,locator,name?,targetId?,
pollSeconds?,channelId?,enabled?}` preserves stable source identities. Changing a
route moves every retained article without changing post IDs. Unfollowing disables
collection while preserving identity and saved content. See [CHANNELS.md](../../docs/CHANNELS.md).

`channel.posts {channelId?,sourceId?,saved?,query?,cursor?,limit?,order?,seed?,snapshot?}`
returns bounded browsing excerpts in `{posts,total,nextCursor}`; `channel.post {id}`
returns the full article. Browsing defaults to 50, maximum 100. Images use scoped
`channel.image {channelId,postId,mediaId,maxEdge?}`; permitted preview edges are
96, 640 and 1280. `channel.save {id,saved}`, `channel.download {id,mediaId?,fileId?,mode?}` and `channel.export {id}` are explicit user/Secretary operations. `channel.download` writes the selected post Markdown, published images and/or cloud documents directly into the channel's shared folder (`conversation-workspaces/channel/<channelId>/<folderName>/`, mounted in Library as `channel:<channelId>`) atomically without overwriting existing files.

Channel content has no age TTL; X, YouTube and Telegram have independent 1 TB
budgets, with oldest unsaved/unrequested items evicted under storage pressure.
Mac unsaved text/images/avatars stay in bounded memory. Explicitly requested
magazines/documents download on Linux only after user action and are then verified
and transferred to the Mac. Reading document metadata never starts a download.

### News access by channel and subscription

`channel.access {id}` returns the current revision, platform read IDs
(`employeeIds`), explicit `grants`, and `automaticRoles:["secretary"]`.
User and Secretary use `{id,grants,expectedRevision}` to replace these rules atomically.
Each grant is `{employeeId,level,sourceId?}`. Without a source ID, use `read` or
`write` for the platform default; omit the employee to remove their default.
With a source ID, use `read`, `write`, or `none` for the specific subscription.
Removing a source rule restores inheritance. A source belongs to exactly one
platform channel. The old `{id,employeeIds,expectedRevision}` replaces the platform
read list and preserves retained employees' existing write levels and source rules.

```sh
agents channel access CHANNEL_ID --json
agents channel access CHANNEL_ID --grants '[{"employeeId":"EMPLOYEE_ID","sourceId":"SOURCE_ID","level":"write"}]' --expected-revision REVISION --json
```

Employees see only authorized subscriptions and their news through discovery, post
detail, timeline, search and media. Aggregate reads include the allowed subscriptions.
Explicit requests for a denied source fail. Write includes reading and lets the
employee publish attributed text, links and uploaded images to the Aexus feed with
`channel.publish` and `channel.media-put`. Supply `sourceId`, or use `channelId`
when exactly one enabled source is writable. Keep the same caller, external item ID
and publication timestamp for retries. The caller can update their own entries.
Imported articles and employee publications have independent item identities.
Connector credentials and the original website are outside this workflow.

### Human channel reading state

`channel.read-state {id,entryIds}` returns personal unread state without marking
anything read. `channel.acknowledge {id,entryIds}` or `{id,all:true,sourceId?}` is
an explicit user/Secretary operation and never starts a model. Explicit employee fetch/search leaves the
human read state and native delivery receipts unchanged. The visible focused UI
uses its existing dwell checks; a background/API fetch is not human reading.

In Channel view, an intentional wheel, scrollbar drag or navigation key that reaches the bottom acknowledges all retained entries in the selected source scope, just like Latest messages. Initial automatic positioning, covered/background windows, search and Saved views do not bulk-clear unread history. Group/private catch-up uses the latest loaded timeline and incoming private message respectively; outgoing messages below the latest answer do not prevent catch-up. Manual unread reminders clear with a successful catch-up.

Group settings exposes members and independent Owner/Admin roles, transfer, moderation, shared files, announcements and membership history. Immediate announcements use the existing one-time notice API; retries keep their original client request ID and timestamp. Reading grants for social channels remain separate from group membership.

### Collector capability and wire contract

```sh
agents channel collector-add --name Newsroom --sources all --json
agents channel collectors --json
agents channel settings --patch '{"enabled":true,"port":5152}' --json
agents channel collector-revoke COLLECTOR_ID --json
```

`channel.settings {patch?:{enabled?,port?}}` defaults to
`{enabled:false,host:"127.0.0.1",port:5152}`. Core binds the dedicated loopback listener
only when enabled; the response includes runtime listener status. Ports are
1024–65535. Use TLS via a reverse proxy or an SSH tunnel for another host. The
transport is independent of source plugins and does not require desktop/Web UI.
`runtime` is `{listening,url?,error?}` and describes the listener, not collector
reachability. A failed bind retains the configured settings and reports its error;
this is not a claim that a remote collector is connected.

A collector token is a separate capability, never an operator or employee token.
`channel.collector-add {name,sourceIds?:"all"|string[]}` returns
`{collector:{id,name,sourceIds,createdAt},token}` once; Core stores only its hash.
Listings return metadata, never tokens or hashes. Revocation immediately rejects
subsequent requests. A restricted collector sees and submits only its allowed
source IDs. Source management, routing, saves, deletion, settings, employees and
all other Core operations remain inaccessible with this token.

Send `POST /api/channels/collector`, `Content-Type: application/json`,
`Authorization: Bearer <collector token>`, with `{cmd,args}`. Replies are
`{ok:true,data}` or `{ok:false,error,code}`. The narrow dispatcher permits only:

| Command | Arguments | Result |
| --- | --- | --- |
| `channel.collector-config` | `{sinceRevision?}` | `{revision,changed,targets?}`; unchanged revision omits targets |
| `channel.media-put` | `{sourceId,externalId,publishedAt,mediaKey,name,mimeType,data}` | `{media:{id,name,mimeType,bytes,sha256},duplicate}` |
| `channel.publish` | `{sourceId,externalId,publishedAt,title,body,url?,authorName?,authorUrl?,avatarMediaId?,mediaIds?,contentHash?}` | `{id,channelId,status,contentHash,expiresAt}` |
| `channel.source-avatar-put` | `{sourceId,name,mimeType,data}` | `{sourceId,sha256}`; independent source identity bytes |

Each target is `{sourceId,targetId,plugin,locator,name,enabled,pollSeconds}`. Core
configuration revisions change on source/configuration changes, not on every new
article; collectors may poll `sinceRevision` about every five seconds and apply
changed targets through their existing reload logic. Disabled targets remain in
configuration. Posting or uploading for one returns `SOURCE_DISABLED` (HTTP 409):
refresh configuration and stop retrying that source until it is enabled.

Publication time is Unix milliseconds and cannot be more than five minutes in
the future. Stable identity is `(sourceId,externalId)`; its original publishedAt
cannot change. Body is a string up to 1 MiB; title is at most 1000 characters. At least
one nonempty title/body, body image or source URL is required; title-only,
image-only and link-only items are accepted without fabricated text. Up to 16
uploaded body images may be referenced. Optional author avatar uses a
separate `avatarMediaId`, usually uploaded with `mediaKey:"avatar"`. Core never
fetches a supplied URL. Image data is base64 PNG/JPEG/GIF/WebP, at most 8 MiB per
image, checked against the declared type and owned by that exact source/item.

`channel.source-avatar-put` uses the same image validation but belongs to a source,
not an article. Its single SQLite image survives article expiry/deletion, replaces
atomically, and an identical hash is a no-op. `channel.source-image {sourceId}`
returns `{data,mimeType,name}` to callers with access to that source. A collector can upload only its allowed,
enabled sources and gains no read, message, administrator or management APIs.

`status` is `created|updated|duplicate|deleted|expired`. Identical retry returns
`duplicate` without changing timestamps. A changed payload may update content
inside its original window; reusing a supplied contentHash for different content
fails with `CONTENT_HASH_CONFLICT` (409). Deleted/expired identities return a
terminal status and do not reappear. Uploads to them fail with `POST_DELETED` or
`POST_EXPIRED` (410). The collector can commit its existing publication marker
only after a successful result; it needs no duplicate Core task queue.

Source and article updates emit `channel:changed` with
`{kind:"settings"|"sources"|"posts"|"channels",revision,channelIds?,postIds?}`.
Clients refresh affected channel projections; news events neither dispatch work
nor acknowledge private/group messages.

## Centralized employee workspaces

Local employees live under the configurable centralized workspaces root (default `~/Aexus-bot-workspaces/<folder>`, configurable via `preferences.employeeWorkspacesRoot` / `agents settings set --employee-workspaces-root PATH`). Cloud employees bind a registered host ID and remote directory directly via `--host-id` and `--remote-dir`.

## Workspace enforcement and existing data

Local employees use centralized workspaces under the configurable root
`preferences.employeeWorkspacesRoot` (default `~/Aexus-bot-workspaces/<folder>`,
overridable in tests via `AGENTS_COMPANY_EMPLOYEE_WORKSPACES`). Each new local employee
receives `<root>/<slug>` based on its title or explicit `--folder-name` (collision-safe
suffix if already taken), or `--directory-mode bind --cwd PATH` to bind an existing folder.
Plugin workspaces live under `$AGENTS_COMPANY_HOME/workspaces/<workspaceDirectory>` (or
`AGENTS_COMPANY_WORKSPACES`), decoupled from employee workspaces; legacy Work roots stay in place.
All paths are canonicalized; traversal and outward symlinks are rejected.

`card.create` and `session.new` accept `--directory-mode default|bind`
(`directoryMode` in JSON) and optional `--folder-name`. Path separators and `.` / `..`
cannot be used as generated folder names. An existing employee keeps its original folder
even after its display name changes.

Employee `bind` requires an existing physical directory and never creates it. Omitting both
mode and cwd selects centralized default generation.

## Workspace files

These commands operate on actual files inside an employee workspace (`--employee ID`) or Shared transfer folder (`--shared`). Paths are relative to that scope.

```sh
agents workspace list . --employee EMPLOYEE_ID [--hidden]
agents workspace read src/main.ts --employee EMPLOYEE_ID
agents workspace write src/main.ts --employee EMPLOYEE_ID --content 'new text' --hash HASH
agents workspace write README.md --employee EMPLOYEE_ID --file /path/to/content.txt --create
agents workspace mkdir src --employee EMPLOYEE_ID
agents workspace move old.txt --to new.txt --employee EMPLOYEE_ID
agents workspace trash new.txt --employee EMPLOYEE_ID
agents workspace restore --id RETURNED_ID --employee EMPLOYEE_ID
```

Text reads return a hash for conflict-aware saves. Binary files and files above
4 MB are listed without loading editable text. Trash is reversible and stored in
`.agents-company/trash`; deleting a file in the browser does not permanently erase it.

`workspace.suggest {title?,folderName?,hostId?,remoteDirectory?}` previews the centralized
local folder path (`~/Aexus-bot-workspaces/<folder>` or configured root) or cloud target path
without creating directories. `workspace.choose [--path PATH]` opens the desktop directory picker only on explicit request; CLI callers can supply `--cwd` or `--folder-name` directly.

## Navigation, including closing panels

```sh
agents view get
agents view open employee
agents view open messages [--employee CARD_ID | --chat GROUP_ID]
agents view open news [--channel CHANNEL_ID | --source SOURCE_ID]
agents view open settings
agents view open plugin --plugin ID
agents view open conversation --employee CARD_ID [--details]
agents view details on|off
agents view close
```

The service owns `{kind, revision, employee?, pluginId?, settings?, details?}`. All commands
work without a renderer. `view.open` selects a view; opening a native Agent conversation
connects its engine via `session.open`. Headless callers use `session.open` explicitly when
they need a live engine. `view.close` returns to the previous view (`messages` by default);
it never stops a session or deletes a draft's saved data. `session.close` remains the
explicit engine shutdown command.

With a desktop attached, navigation first flushes workspace editors. A failed
save returns an error and leaves the current view unchanged. In headless mode no
renderer is required. View changes emit `view:changed`; `revision` orders updates.

## Character catalog and explicit employee creation

`avatar.list {query?,style?:"default"|"anime"|"chibi",all?:boolean}` / `agents avatar list`
returns the actual appearance catalog. Each entry has `id`, `name`, `characterId`,
`character`, `style`, `aliases`, `legacyIds`, `color`, and `selectable`. The default
list contains the enabled picker choices; `--all` includes archived catalog entries.
The default catalog includes the Fate, Attack on Titan, Hunter × Hunter, Demon Slayer and The Garden of Sinners series. Earlier
Aexus engineer and researcher portrait entries remain in the archive. New assignments
use the enabled catalog.
All employee roles may read it, including during Manager/Governor initialization.

```sh
agents avatar list --query "团长" --json
agents card create --title "审查员" --avatar titan-erwin-chibi --profession "代码审查" --management-role employee --engine claude --model deepseek-flash --thinking off --kind worker --json
agents session status --employee EMPLOYEE_ID --json
agents card avatar EMPLOYEE_ID --avatar hunter-killua-chibi --json
```

Creation parameters have distinct meanings:

| Parameter | Meaning |
| --- | --- |
| `title` | Employee display name; never determines appearance |
| `character` + `avatarStyle` | Known character name/ID/alias and the desired appearance style |
| `avatar` | Exact catalog appearance ID, as an alternative to character/style |
| `managementRole` | Employee/Manager/Governor authority, independently checked by Core |
| `profession` | Free-text occupation/duties, stored in the legacy `role` field |
| `engine`, `model`, `thinking` | Coding Agent and runtime configuration |
| `kind`, `folderName`, `hostId`, `remoteDir` | Execution kind, custom subfolder name, or cloud host/directory binding |

`role` remains a compatibility alias for the profession description. Do not use it
for an illustrated character or for management authority. Unknown characters,
ambiguous styles and conflicting appearance parameters fail before creating a
workspace; they never fall back to an animal. Omitting appearance entirely retains
legacy default behavior for ordinary unnamed-character employees.

`card.avatar {id,avatar? ,character?,avatarStyle?}` updates only the selected
appearance and its default palette. Manager may target itself and Employees;
Governor may target controlled Employees and Managers. It does not
change engine, management role, name, history or folder. General
`card.update` stays user-only. Existing create and update requests may use the new
character/style and profession fields, and `api.describe card.create` includes a
machine-readable `inputSchema`.

`session.status`, `session.list` and management topology expose effective `avatar`,
`avatarName`, `character`, `avatarStyle` and `profession`, including legacy default
appearances. `session.info` exposes them for both open and closed employees. Both
Manager and Governor must read back the actual appearance after creating a
specified character; a matching employee title alone is not sufficient.

## Interface language

`settings.get` includes `language: "en" | "zh-CN"`. `settings.set {language}` persists
an explicit English or Simplified Chinese UI choice through the same Core path used
by desktop and browser settings. The setting defaults to English for stores without
this field and does not change a model, permission, conversation, workspace or user
content. Invalid language codes are rejected before saving.

```sh
agents settings set --language zh-CN --json
agents settings set --language en --json
```

Application settings provides a bilingual language selector; changes apply immediately
without restarting. Interface text, accessible labels and display dates use the selected
language. Names, custom view titles, message bodies, file names, prompts, model IDs,
external model output and raw protocol data retain their exact content. CLI command
names and machine-readable API values remain stable. The browser may cache only the
last language code to render its sign-in screen; authenticated Core preferences remain
authoritative. Independently implemented plugin interfaces are tracked separately in
the language coverage audit rather than being translated by mutating their documents.

## Appearance and pointer preferences

```sh
agents settings get --json
agents settings set --view messages --theme teal
agents settings set --view news --theme black
agents settings set --view messages --theme custom --theme-color '#526dc3'
agents settings set --view-appearance '{"library":{"theme":"white"},"messages":{"theme":"white"},"news":{"theme":"light"}}'
agents settings set --employee-workspaces-root ~/Aexus-bot-workspaces
agents settings set --page-zoom 1.1 --sidebar-width 320
agents settings set --keep-background-tasks-running on
agents view open settings
```

On desktop, `settings.set {keepBackgroundTasksRunning: true}` (default `true`) keeps the current desktop
Core and Scheduler active after Command+Q, exposes a menu bar Tray with `Quit Completely`, and on macOS
syncs a per-user LaunchAgent for reboot/crash recovery. The installer and host shutdown can still stop the Core.

`settings.get` returns independent `viewAppearance.library`, `.messages` and `.news`
objects, each containing `theme` and `themeColor`. `settings.set {viewAppearance:{...}}`
accepts partial views and partial fields; omitted values remain unchanged. Each edit is
validated before any data is written. `api.describe settings.set` includes the schema.
The CLI `--view library|messages|news` scopes `--theme` and `--theme-color`; alternatively
`--view-appearance JSON|@file` applies a batch of explicit appearance changes.
`employeeWorkspacesRoot` (`--employee-workspaces-root`) sets the centralized root directory for new local employees (empty uses `~/Aexus-bot-workspaces`).

New stores use `white` for all views and no wallpaper pattern. Existing Messages
colors and wallpaper choices remain unchanged. Settings previews each view and can
explicitly apply the selected color scheme across views using one existing settings patch.
Existing stores without `viewAppearance` are projected into these defaults
without changing employees, workspace paths or native identities. Legacy top-level
`theme` / `themeColor` and the unscoped CLI flags remain aliases for **Messages only**.
An explicit nested Messages patch takes precedence if both forms are supplied. Settings
responses mirror the canonical Messages choice into those legacy fields; it is not a
second global appearance. Switching presentation changes the host tokens before paint.
Dialogs opened from Library, Bots or News retain their originating presentation's theme.

All views accept `white|light|space|black|midnight|sage` and
`violet|blue|mint|teal|cyan|rose|coral|amber|indigo|graphite|custom` (`mint` is Green).
`themeColor` is a six-digit hex color, such as `#7953ce`, for the custom palette.
`inAppLinkColor` (`--in-app-link-color`, default `#5b5ce6`) and `externalLinkColor` (`--external-link-color`,
default `#0d9488`) are six-digit hex colors that distinctly style in-app `aexus://` links and external
`http(s)://` links (text and underline together) across Channels, Bots, Group Chat, Direct Messages, and Chats,
with automatic luminance adaptation on light and dark surfaces.
Messages keeps its conversation wallpaper and bubble palette. A theme name does not
force these presentations to share a layout or decorative background.

The compact settings dialog provides independent appearance controls per view. Color choices,
language and page zoom apply and save automatically through
`settings.set`; no general Apply step is required. Dragging a color or range control
coalesces rapid input. Requests are serialized and contain only edited fields, so a later
response cannot overwrite a newer choice or an unrelated view. Navigation and closing
flush pending edits through the existing editor flush boundary. Failed saves retain the
selection and offer Retry without dismissing the dialog. Selecting a settings tab alone
does not recolor the working view. Each view retains its independent reset action.

Employee defaults (unified workspaces folder and default permissions) are grouped in a collapsed section with their own explicit Apply action; appearance autosave never submits these drafts. Engine management and license details are collapsed separately. Shared display defaults and current-view defaults reset independently from employee defaults.

### Messages wallpaper

The Messages settings tab includes five original micro-pattern collections (Daydream, Botanical, Cosmos, Studio, Geometry) and No pattern. Every collection supports ordered or naturally scattered placement, density and ink opacity with a live preview of the actual conversation renderer. The default uses small Daydream drawings in a deterministic scattered arrangement, density 115 and opacity 16.

`settings.get.messageWallpaper` contains `{pattern,layout,density,opacity}`. `settings.set {messageWallpaper:{...}}` merges only supplied fields: pattern is `daydream|botanical|cosmos|studio|geometric|none`, layout is `ordered|scattered`, density is 70–160 (%) and opacity is 0–45 (%). Unknown fields or out-of-range values reject the complete patch before persistence.

`settings.get.libraryItemOrder` contains `{workspaces?: string[], messages?: string[]}` for custom Library sidebar and shelf ordering of Workspaces (`shared`, `employee:<id>`) and Chats & Channels (`group:<id>`, `channel:<id>`, `direct`). `settings.set {libraryItemOrder:{...}}` (`agents settings set --library-item-order JSON|@file`) merges supplied sections independently in decoupled UI preferences without touching employee session state.

`agents settings set --message-wallpaper '{"pattern":"botanical","layout":"ordered","density":130,"opacity":16}' --json` uses the same API; JSON files are supported through `@file`. The native API tool also uses the unchanged authenticated settings dispatcher.

All private chats, groups, channel timelines and post views share one Messages decoration preference. Library, News, message data and execution permissions are unchanged. Color themes remain independent. Changing density/opacity is debounced and close/navigation flushes pending updates; late acknowledgements cannot remove newer local fields. Reset wallpaper restores only decoration; Reset Messages settings restores this view's color and wallpaper. No pattern uses the theme’s quiet background without SVG marks; explicitly chosen wallpaper palettes remain available.

The renderer repeats a small SVG tile (50 original motifs across five collections); layout is deterministic and bounded independently of message count or viewport size. Scattered tiles wrap edge motifs for seamless repeats. No downloaded art, remote requests, image files, animation loops or second background store are introduced.

Legacy zoom/pan sensitivity preferences remain API-compatible but do not affect the
automatically fitted Characters view and are absent from its settings. The sidebar width
range is 56–96 (default 64), with employee snapping enabled by default. These remain existing
Core preferences; appearance edits do not change canvas geometry or execution permissions.
Changes persist in `Store.preferences` and emit `store:changed`.

`card.create` and `card.update` additionally accept the official skin IDs:
`codex`, `dewey`, `fireball`, `rocky`, `seedy`, `stacky`, `bsod`, `null-signal`, `hoots`.
Claude artwork: `clawd` uses the original Claude Code mascot. Official Anthropic Buddy character animations use `claude-axolotl`, `claude-blob`, `claude-cactus`, `claude-capybara`, `claude-cat`, `claude-chonk`, `claude-dragon`, `claude-duck`, `claude-ghost`, `claude-goose`, `claude-mushroom`, `claude-octopus`, `claude-owl`, `claude-penguin`, `claude-rabbit`, `claude-robot`, `claude-snail`, `claude-turtle`. These retain the upstream character-frame format. No engine call is needed to select or animate a character.
Community IDs `woodi`, `marmalade`, `voltcoin`, `inky`, `byte`, `wondercube` remain selectable with their original artwork.
Fate character skins use `fate-<character>-anime` (original-series-inspired proportions)
or `fate-<character>-chibi` (cute companion proportions). The 14 servant slugs are
`saber`, `archer`, `cu-chulainn`, `medusa`, `medea`, `sasaki`, `cursed-arm`,
`heracles`, `gilgamesh`, `diarmuid`, `iskandar`, `gilles`, `hundred-faces`,
`lancelot`. Seven selected Master slugs are `shirou`, `rin`, `sakura`, `illya`,
`kiritsugu`, `kirei`, `waver`, using the same two style suffixes. For example: `agents card update ID --avatar fate-saber-chibi`.
Both variants appear in the same flat picker. These are newly generated fan-art
animation frames, not official production animation assets. Selecting a skin does
not change the employee's identity, engine, role, directory or position.

Historical generic IDs retain their original community aliases.

## Employee conversation identity and embedded workbenches

```sh
agents view open conversation --employee EMPLOYEE_ID
agents view close
```

An employee, character and native conversation share one editable display name.
Rename APIs accept the stable employee ID or its live session ID; the original
workspace folder name and path stay unchanged.

Settings and plugins are available at the upper left of the application. Opening a
native Agent workbench embeds directly inside Message (`view.open conversation --employee ID`);
closing it returns cleanly to the previous conversation (`view.close`). Standalone plugin
windows remain independent (`plugin.open`).

Official avatar `color` is now rendered as palette tinting. Restoring the original
hex color from `OFFICIAL_COLORS` removes the tint. Color changes use the existing
`card.update` API and do not require editing sprite files.

## Permanent employee/session removal

`card.remove {id, deleteWorkspace?: boolean}` / `agents card remove ID [--delete-workspace]`:

1. Prevents new opens, stops the employee's live engine and waits for the native
   writer, including native IDs received while stopping.
2. Collects current and historical `nativeSessions` (`{engine,id}` records), plus
   exact employee-ID associations in this app's `backups/before-*.json` snapshots.
3. Calls Codex `thread/delete` and Claude SDK `deleteSession`; removes exact ID
   entries in native session-name/history indexes. Other native IDs are preserved.
4. Deletes `transcripts/<employee-id>.json`, cached host conversation data and the
   employee record, and closes its displayed conversation. Work folders are kept by default.

删除确认框只有三个选项：`both` 将员工、关联会话及当前工作文件夹（含全部子目录和文件）一起删除；`only employee` 保留目录；`cancel` 不发出删除请求。框内显示实际目录及云主机（如适用）。

`both` 对应 `deleteWorkspace:true` / `--delete-workspace`。本地通过 Core 删除，云端通过 SSH 在已绑定远端工作区上执行，不回退本机。已不存在的目录允许重试。统一工作空间根目录、包含其他已登记员工目录的文件夹、宿主数据目录及其父目录，以及包含 Cloud Hosts 正在引用的 SSH 私钥、known_hosts 或 SSH 配置的本地目录均拒绝删除，可改选 `only employee`；删除子目录不会跟随其内部的软链接删除外部文件。普通 Manager 的删除员工权限不包含删工作文件夹，后者要求用户或全局管理授权。

```sh
agents card remove EMPLOYEE_ID_1 EMPLOYEE_ID_2 --delete-workspace --json
# 省略 --delete-workspace 保留员工目录。
```

Socket 仅支持 `card.remove {ids:[ID1,ID2],deleteWorkspace?}` 或单个 `id`。每一项单独检查权限：Governor 不能借批量删除移除其他 Governor，Manager 只可删除 Employee 且不能删除工作文件夹。

An already-missing native session is safe to retry. A real native/API failure keeps
its employee record and references for retry, rather than silently reporting success.
Shared references from another current employee block deletion. Codex must support
`thread/delete` (verified with 0.145.0); cleanup performs no inference. Native profile
locations respect `CODEX_HOME` and `CLAUDE_CONFIG_DIR` just as engine startup does.
`session.close` still stops a live session while retaining history.

## Cloud employee and Cloud Hosts configuration

Create and manage hosts in **Cloud Hosts** (`cloud-hosts`) first. Cloud employees bind a registered `hostId` and `remoteDir` directly at creation:

```sh
agents host create --data @host.json
# host.json: {"name":"GPU Server","host":"user@203.0.113.10","os":"linux","defaultDirectory":"/home/user"}
agents host list --summary --json
agents host list --os linux --distribution ubuntu --summary --json
agents host check HOST_ID --json
agents host directories HOST_ID --path /home/user --json
agents card create --title "Ubuntu Dev" --host-id HOST_ID --remote-dir /home/user/dev --engine claude --json
```

`host.list {os?,distribution?,summary?,credentials?}` filters the registered operating system/distribution without SSH. `summary:true` returns `id,name,os,distribution,defaultDirectory,sshConfigured,status`; `status` is the last cached result, not a live check. User and Secretary see all hosts. Other employees see only explicitly authorized hosts and their own bound cloud host; read-only listings are summaries. Rights come from Cloud Hosts content grants.

`host.create` accepts `name,host,os,defaultDirectory` and optional `port,identityFile,knownHosts,sshConfig,jump,distribution,password`; password omitted means unchanged and an empty string removes it. `host.list/get` normally expose `hasPassword`. Passwords use AES-256-GCM at rest under `~/AgentsCompany/cloud-hosts`, with a separate 0600 local key, and are never automatically inserted in model prompts.

`host.check` tests authenticated SSH reachability, returns `{connected,checkedAt,environment?,error?}`, and updates cached host status. `host.directories` returns `{path,entries}` containing existing child folders for the cloud directory picker in `EmployeeForm`. `host.remove ID` is rejected while employees or conversations reference it. `host.reorder --ids JSON` (`{hostIds}`) atomically reorders cloud hosts in the shared registry for Library sidebar/shelf display; omitted hosts preserve their relative order after the supplied IDs. Editing connection settings closes idle employee sessions/terminals; busy workers block changes. No cloud work falls back to the Mac.

Cloud Hosts lives inside `Library -> Cloud Hosts` and exposes these operations alongside `host.resources`, `host.access`, and `host.files` (SFTP remote file browse/read/write/mkdir/move/trash/restore) under per-host employee grants:

```sh
# In the authenticated employee environment, after user/Secretary grants the host:
agents host resources --json
agents host list --json
agents host files HOST_ID --operation list --path . --json
```

`host.exec ID --command COMMAND|--command-file FILE [--directory PATH --timeout SECONDS]` executes exclusively through the registered host's Tunnel, with no local fallback. JSON API: `{id,command,directory?,timeout?}`; returns `{stdout,stderr,exit_code,cwd}`. Each call has an independent remote working directory; timeout is 0.1–600 seconds. Check exit_code, not only the RPC envelope.

VMs can be registered with `host.create/update` using `vm:{hypervisorId,name,projectDirectory,state,access,notes?}`. State is running/stopped/paused/unknown; access is ssh/serial/rdp/unconfigured. These are actual observed asset properties, not proof of SSH reachability. Non-SSH assets remain visible but cannot masquerade as usable cloud execution hosts. Use host.exec on the hypervisor to call its existing management CLI and inspect the real VM inventory. Registration does not start, stop or reconfigure VMs. Partial vm updates merge existing properties, duplicate VM identity is rejected, and hypervisors with registered VM children cannot be removed.

Built-in Cloud Hosts APIs belong directly to Core (`agents api docs core/library`). Existing cloud bindings migrate automatically with backup and connection deduplication into centralized `APP_HOME/cloud-hosts`. They persist only `{mode:"cloud",hostId,directory}`; API replies hydrate the read-only `remote` projection from the registry.

Team creation checks and canonicalizes the existing root over SSH, without creating
a corresponding local project directory. Build and legacy Work Teams use local folders.

`card.create/update`, `card.move`, and `session.new` inherit their Team's execution
location. They reject per-employee `remote` overrides. `--directory-mode default`
creates a same-name cloud child folder; `bind` checks an existing root or descendant.
Relative paths are based on the cloud Team root. Traversal and outward symlinks are
rejected. An explicit `--cwd . --directory-mode bind` can bind the Team root.
Persisted employees store their actual `cwd`; API replies include a read-only
`remote` projection from the Team. SSH accounts are stored in the shared host registry; Team stores only its host ID and directory.
The employee form lists only folders under the cloud Team root; it never asks
users to type a remote path. Browsing and selection use `workspace.list` through
the Team's remote file API, while the final `bind` call checks the selected
directory again before saving.

Cloud Native Worker uses the **remote** Codex `app-server` or Claude Code CLI through a persistent, bidirectional SSH stdio channel. It never starts the Mac Coding Agent or registers the Local Worker's Tunnel command executor. Preflight and launch share the same SSH user, host-key policy, directory and executable lookup. The CLI remains usable without any desktop window:

```sh
agents engine remote-check --host-id HOST_ID --directory /home/agent/work --engine codex
agents engine remote-check --host-id HOST_ID --directory /home/agent/work --engine claude
agents card create --title 'Remote engineer' --host-id HOST_ID --remote-dir /home/agent/work \
  --kind cloud-native-worker --engine codex --model gpt-6-luna --effort low
agents session open EMPLOYEE_ID
agents session send SESSION_ID '请查看当前工作目录，并简要说明项目结构。'
agents engine remote-sessions --host-id HOST_ID --directory /home/agent/work --engine codex
agents card native-bind EMPLOYEE_ID REMOTE_NATIVE_SESSION_UUID
```

`engine.remote-check` checks SSH connectivity, the real remote folder, CLI version, Codex app-server or Claude stream-json support, and login status without sending a model prompt. `authentication` is `configured` or `unknown`; a definite sign-out is an error. It cannot prove remaining quota. The employee form runs this check after choosing a cloud host and engine and disables creation until it succeeds. `card.create` repeats the check **before** creating the employee record. Missing CLI, host failures or an out-of-scope path fail closed. The session page reuses the existing streaming/approval/file/terminal UI; a small cloud beneath the pet marks the process location, independently of its busy lamp.

`engine.remote-sessions` lists native histories on that host under the chosen directory. `card.native-bind` accepts an existing native UUID only when its remote cwd exactly matches the employee cwd and the employee has no prior conversation. It imports readable messages into the host transcript, then resumes through the remote CLI. A manually bound history is marked `external`: removing the employee removes its host view, **not** the remote original. Native histories created by Avalon retain remote deletion ownership. Both types carry `hostId`, SSH endpoint/OS and original directory with every reference, so deletion or cloning cannot target a Mac record or another host. Codex remote cloning uses `thread/fork`; Claude remote cloning is explicitly rejected until a reliable native fork interface is available, leaving the source untouched. An existing running terminal process is not taken over; only its persisted history can be resumed. SSH disconnects never retry a model turn or fall back to the Mac.

New Cloud Native employees can still bind an existing session after their first hidden initialization. Core allows this only when its exact native-ID evidence still identifies a fresh, successfully initialized context with no public conversation. Any accepted ordinary or shared-message task clears that evidence, including silent awareness; cloned, external and legacy contexts do not gain eligibility merely because their public transcript is empty. Binding archives the owned initialization reference, preserves the selected history as `external`, and queues the same read-only initialization in that bound context before work. It never deletes or transfers ownership of the external original.

`remote.check {employee}` or `{remote}` tests SSH and the target folder
without inference. On success it returns the existing `info` string plus a structured
`environment` containing the remote OS and, for Linux, `distribution` and
`distributionName` from `/etc/os-release`.
Connections use SSH batch authentication and known_hosts; there
is no password popup or automatic trust. Model credentials remain local. Remote
permissions are those of the SSH user; the UI never presents them as a local sandbox.
A deleted remote working directory is reported explicitly by `remote.check`,
`session.open` and `workspace.*`. Retrying does not recreate deleted data.

`workspace.* {employee}` selects the cloud employee's remote backend automatically.
File operations use the same schema and conflict checks as local workspaces. Native
session and terminal snapshots report the employee's remote cwd. No project mirror
is created, and an SSH failure never falls back to local file operations.

## Headless engine and conversation control

An employee's Coding Agent engine is fixed at creation, for all roles and execution
locations. Choose `engine` in `card.create` / `session.new`. Changing it requires
explicitly deleting that employee and creating a new one. `card.update` rejects a
different engine before changing state or closing its session. Legacy
`config.engine` always rejects with this guidance. The UI displays the existing
engine as read-only; model and supported thinking/effort controls remain available.
Existing employees and historical native references are retained unchanged.

`config.model`, `config.thinking`, `config.effort`, `config.permission`, approvals,
`session.send`, `session.follow`, `session.interrupt` and history reading all work
against `agents serve` without a GUI. `session.transcript` accepts an employee ID,
including when no live engine exists, or a current live session ID. Codex exposes
reasoning through effort; its unsupported thinking toggle stays disabled.

## Interactive terminals

| API | Args | Result |
| --- | --- | --- |
| `terminal.open` | `{employee,cols?:100,rows?:24}` | `{id,employee,cwd,host?,running}` |
| `terminal.list` | `{employee?}` | Terminal metadata array |
| `terminal.input` | `{id,data}` | Writes raw text/control characters to PTY |
| `terminal.read` | `{id,cursor?:0}` | Metadata plus `{output,cursor,reset}` |
| `terminal.resize` | `{id,cols,rows}` | Updates PTY rows/columns |
| `terminal.close` | `{id}` | Stops and removes that terminal |

CLI: `agents terminal open --employee ID`, `terminal list --employee ID`,
`terminal input ID --data TEXT --enter`, `terminal input ID --file FILE`,
`terminal read ID --cursor N`, `terminal resize ID --cols N --rows N`,
`terminal close ID`. Input may include Ctrl+C (`\u0003`); `--enter` appends CR.
Read cursors count decoded JS string units. Output retains the last 256 KB;
`reset:true` means older output was truncated. `terminal:data {id}` and
`terminal:changed` notify desktop clients to read or refresh.

PTYs start in the employee working directory. A remote terminal uses SSH with a
remote PTY and the selected remote cwd. Shell cwd/environment persist between
inputs. New terminals always start from the employee root, regardless of where
an existing terminal navigated. Closing a conversation keeps its terminals;
closing a terminal, changing execution target, employee/Team removal or app exit
cleans up its processes. Workfiles remain untouched. Terminal shells run with the
human user's local/SSH account permissions. Agent tools still obey their own Work
scope or Tunnel routing configuration.

Team employee conversations use the same measured virtual viewport as long
Messages histories. Work histories above 40 turns mount only visible rows and a
small overscan; the full transcript remains available through Core and scroll
navigation. Tool/thought expansion state survives row recycling. Typing into the
composer does not lay out the full native history. Input, drafts, file editing,
terminal layout, queue/stop semantics and native session identity are unchanged.

`view.open`, `view.close`, and `view.details` flush file edits through these same
workspace APIs. Save conflicts keep the editor open; the user can explicitly
reload the current disk version. File editor and terminal are available for both
local and remote conversations.


## Native cloud execution and context audit

Full request auditing (including tool definitions) and native tool routing verification:
`node test/native-execution-test.mjs` uses a local model fixture with no inference.
Set `AGENTS_COMPANY_LIVE_HOST` and `AGENTS_COMPANY_LIVE_ROOT` to check an authorized SSH machine.
Unlike the native startup-only debug view, this captures the actual outgoing model request.

Cloud Codex employees use the native execution protocol and ordinary command/file tools.
If the remote executor misses Codex's 10-second initialization deadline, the
host closes that failed connection and makes one fresh remote connection before
starting any model turn. A second failure is reported; commands never fall back
to the Mac. The retry retains the employee's native thread ID and transcript.
Run `AGENTS_COMPANY_WINDOWS_MESSAGE_LIVE=1 node test/windows-message-live-test.mjs`
for a single real `gpt-5.6-luna` / `low` CLI turn against an isolated Windows
employee; the test independently checks that the tool output names its Windows
working directory.
Routing configuration is process-side only: no Tunnel MCP, generated routing AGENTS.md,
or routing developer instructions are sent to the model. Host-side skills, plugins and
memory injection/generation are disabled for these cloud turns, without editing global settings.
The target must have `codex exec-server --listen stdio`; incompatibility is reported, with no local fallback.
Legacy cloud Codex contexts are restarted once to avoid resending old routing instructions;
the host transcript and native IDs retained for deletion remain intact.
Claude's existing MCP adapter is separate and has not been converted to native execution.

Cloud Claude sessions expose only the five Tunnel tools (`execute`, `read_file`,
`write_file`, `edit_file`, `list_files`). `PreToolUse` denies every other tool;
the permission callback applies the same rule and cannot approve local execution.
Plan mode permits only `read_file` and `list_files`. Built-in tools and permission
bypass are disabled. User/project/local settings are not loaded, so local startup
Hooks, plugins and permission rules cannot run inside a cloud session. Provider
authentication, model aliases and proxy/certificate environment values are retained
from user settings via the child environment, never command-line settings JSON.
The added prompt still contains only cloud location, remote API usage and OS type.

Codex uses native remote execution, with no local execution environment or local
Hooks. An unavailable directory or disconnected SSH transport fails instead of
falling back to Mac execution. These are runtime/tool restrictions, not an OS sandbox
around the host controller, which still runs the CLI and SSH transport on the Mac.
See [engine adapter contracts](../../docs/ENGINE_ADAPTERS.md) for execution locations,
transport and controls. Existing processes require reconnection to load changes.

`settings.set.pageZoom` (`--page-zoom`) is persisted independently of canvas zoom; range 0.75–1.5, default 1. The desktop applies the same setting for Cmd/Ctrl +, − and 0. File-tree drafts are not filesystem objects: Enter submits `workspace.write`/`mkdir`/`move`; Escape or clicking elsewhere cancels.

All six community IDs render their original artwork. The picker preserves 34
characters in OpenAI, Claude (including Clawd), and saved community collections. `card.update ID --avatar clawd` changes appearance without
altering employee identity, conversation, workspace, position or management lines.
Attribution and animation adaptations are recorded in THIRD_PARTY_NOTICES.md.

## Resizable workbench and live office activity

`agents settings set --explorer-width 280 --terminal-height 260` persists pane sizes
without a window. Explorer range: 140–520 CSS px; terminal range: 120–600 CSS px.
The desktop constrains their displayed size on small windows. Both separators support
pointer dragging and arrow keys; Home/End set minimum/maximum sizes.

`agents session activity <id>` returns current published activity while working.
After completion it returns an unread speech preview until the exact reply is read,
then `null`. The shape is `{kind: "speech"|"thinking"|"tool", text, tool?, detail?,
running?, unread?, replyId?}`. This is also `activityPreview` in `session snapshot` and `session list --live`.
Working previews use the current turn's engine-published text/thinking summary/tool
input and output; live excerpts keep the most recent 360 characters. Idle unread
previews use the last answer paragraph, capped at 4000 Unicode characters, while the
full answer stays in the transcript. No hidden reasoning is inferred.
The office uses solid speech bubbles, dashed thinking bubbles and monospace tool bubbles.

`card.place` constrains the full 190×250 employee footprint to its Team's actual shape,
even with snapping off. The full wall region above the floor is a 170px Team header; employees start below it (y ≥ 182), and rooms are at least 520px high. The frame never grows from a manual drag. Resizing/changing a
Team repositions existing employees inside it, and unusably narrow shapes are rejected.
Legacy out-of-bounds seats are normalized by the shared layout and saved on the next
placement/resize. Team interiors drag the whole Team; the plain top-center name remains
the click/keyboard entry to its workspace. Resizing uses the outline, without a corner button.

Windows hosts use `os:"windows"` in Cloud Hosts and a drive-qualified working path,
for example `C:\Users\user\AgentsCompany`. With a configured SSH alias:

```sh
agents remote check --remote-host windows-host --remote-os windows --remote-dir 'C:\Users\user\AgentsCompany'
agents host create --data '{"name":"Windows Server","host":"windows-host","os":"windows","defaultDirectory":"C:\\Users\\user\\AgentsCompany"}'
agents group add 'Windows Server' --mode cloud --host-id HOST_ID --remote-dir 'C:\Users\user\AgentsCompany'
agents card create --title Fireball --group 'Windows Server' --avatar fireball --engine codex --effort low
```

The terminal runs PowerShell. Native Codex tools execute through the selected
Windows environment without transport instructions in model context. Authentication
for the model stays on the Mac; no model login is needed on the Windows executor.

## Unread final replies

The stored employee and its `session.info/status/snapshot` expose optional
`lastReply: {id,itemId,text,createdAt,readAt?}`. It is created only from the completed
public assistant answer; private onboarding, thinking and tools do not create it.
The preview is the final paragraph, bounded to the last 4000 Unicode characters
with a leading ellipsis if truncated; complete text remains in the transcript.
A new answer creates a new ID even if its text repeats. Closing a native session,
switching Team views or restarting preserves unread state. Existing historical
messages are not retroactively marked unread. This record belongs only to the native
Team conversation; a direct message is not created from it. Messages ledger unread
and accepted reads use `direct.history`/`direct.acknowledge` instead.

```sh
agents session status --employee EMPLOYEE_ID --json
# Explicit user action only; an Agent cannot acknowledge for the user.
agents session acknowledge --employee EMPLOYEE_ID --reply-id REPLY_ID --json
```

`session.acknowledge` accepts only the exact current reply ID. It returns
`{acknowledged:true,replyId,readAt}` on success; a stale/missing current reply returns
`{acknowledged:false,replyId?}` without clearing a newer reply. Repeated successful
acknowledgements do not rewrite state. Directly patching `lastReply` is rejected.

The desktop acknowledges after the actual last-answer marker is visible in the
foreground conversation for 650 ms. Native window visibility/focus/minimization,
page focus, clipping, file tabs and obscuring dialogs are checked. A background
window can return `{acknowledged:false,reason:"window-not-active"}`. CLI queries,
subscriptions and Manager reads never imply user-read; the CLI command above is
an explicit user acknowledgement. Red dots and the final-speech bubble disappear
once read; the transcript is retained.

## Shared 文件中转站与跨主机传输

`Shared/` 是当前项目根目录下的真实本机文件夹。安装版仍指向构建时的项目目录，不把用户文件存进 App 包；文件不纳入 Git。`agents shared info --json` 返回实际路径。隔离测试或独立部署可在服务启动前设置 `AGENTS_COMPANY_SHARED_DIR`。

```sh
agents shared info --json
agents view shared on
agents workspace list . --shared --json
agents workspace mkdir incoming --shared
agents workspace write incoming/readme.md --shared --content 'Hello'
agents workspace read incoming/readme.md --shared
agents workspace move incoming/readme.md --to incoming/notes.md --shared
agents workspace trash incoming/notes.md --shared --json
agents workspace restore --id TRASH_ID --shared
agents view shared off
```

`workspace.list/read/image/write/mkdir/move/trash/restore` 均支持 `--shared`，与 `--team`、`--employee` 互斥。删除进入可恢复回收站；收起中转站不关闭员工会话，也不取消传输。

### transfer.start：复制文件或目录

业务 API 接受 `{from: FileLocation, to: FileLocation}`。CLI 的 `--from` 和 `--to` 接受 JSON 字符串或 `@文件.json`。源是文件或文件夹；目标是已有文件夹，结果使用源名称。每个位置必须指定 `path` 和下列一种范围：

| 范围 | FileLocation 示例 | 路径规则 |
| --- | --- | --- |
| 共享目录 | `{"shared":true,"path":"incoming/report.pdf"}` | 相对 Shared 根目录 |
| 员工工作区 | `{"employee":"EMPLOYEE_ID","path":"report.pdf"}` | 相对员工工作目录，自动选择集中本机目录或云主机 SSH |
| Mac 物理路径 | `{"local":true,"path":"/Users/me/Downloads/report.pdf"}` | 明确的本机绝对路径 |

```sh
# 本地 → Shared
agents transfer start --from '{"local":true,"path":"/Users/me/Downloads/archive.zip"}' --to '{"shared":true,"path":"incoming"}' --json
# 云端员工 → Shared
agents transfer start --from '{"employee":"EMPLOYEE_ID","path":"results"}' --to '{"shared":true,"path":"."}' --json
# Shared → 另一位员工的工作区
agents transfer start --from '{"shared":true,"path":"results"}' --to '{"employee":"EMPLOYEE_2","path":"imports"}' --json
# 也可直接跨工作区复制；两个云端之间由本机分块转发
agents transfer start --from '{"employee":"EMPLOYEE_1","path":"data.bin"}' --to '{"employee":"EMPLOYEE_2","path":"incoming"}' --json
# 导出到任意已有本机文件夹
agents transfer start --from '{"shared":true,"path":"results"}' --to '{"local":true,"path":"/Users/me/Downloads"}' --json
agents transfer list --json
agents transfer get TRANSFER_ID --json
agents transfer cancel TRANSFER_ID --json
```

返回任务对象包含 `id/from/to/name/state/bytes/totalBytes/files/totalFiles/createdAt`。初始状态为 `queued` 或 `running`，终态为 `completed`、`failed`、`cancelled`。成功后 `destination` 为目标范围内的结果路径；失败时查看 `error`。必须通过 `transfer.get/list` 等到终态，不能把 `start` 返回成功误认为传输完成。扫描目录时 total 数值会增长。

复制规则：

- 保留源文件；同名目标失败，绝不自动覆盖、改名或删除。
- 支持二进制、空文件、多层目录、中文名和超过编辑器 4 MB 预览上限的大文件；使用 256 KiB 分块，内存不随整个文件大小增长。
- POSIX 之间保留文件执行/只读权限；Windows 使用本机属性，复制回 POSIX 时采用普通文件权限。
- 不复制软链接或特殊设备；目录中的 `.agents-company` 和本产品传输暂存目录跳过。路径及软链接不能越出指定工作区。
- 目标目录中的独立暂存树复制完成后才提交；失败、取消会清理暂存，源文件保持原样。断线导致清理失败时，`error` 会列出待清理路径。
- 同时最多两个任务，其余排队；最近约 100 条任务状态保留在本次服务运行内，不支持跨服务重启续传。已完成文件是永久物理文件；强制关闭应用可能中断尚未完成的任务。
- SSH 失败不会退回读取或写入 Mac 上的同名路径。

界面与这些 API 共用实现：侧栏文件夹图标展开共享中转站，员工会话可同时显示；从 Finder 或任意工作区文件栏拖入保存，再从中转站拖到另一个工作区文件夹或文件栏空白处上传。也可点击“上传本地文件”。传输列表提供路径方向、字节进度、结果、错误和取消。所有业务操作均可在 `agents serve` 无窗口完成，不需要模型推理。


## Portrait crops

Small character avatars now use dedicated static head/shoulder or silhouette crops from the original art. The selectable catalog, native identities, palette settings and canvas animations remain unchanged.

### Message files and group media

`messenger.upload-begin CONVERSATION --name NAME --bytes N [--scope messages|work]` is user-only. For private employee conversations (`employee:ID`), `--scope messages` (the default) stages uploads under Mac-local `APP_HOME/direct/uploads/ID/` (`@direct-upload/...`), completely decoupled from the employee's assigned workspace (`cwd`); pass `--scope work` for Team workbench uploads into `cwd/.agents-attachments`. For group/channel conversations it creates a uniquely named upload in the group/channel workspace root and returns the chunk-upload protocol plus its planned `path`. Use consecutive `transfer.upload-chunk` calls, then
`upload-commit`; `upload-abort` removes incomplete staging bytes. Each regular file
is at most 2 GiB; published messages have no fixed combined files/images count cap. Browser and desktop
uploads send bytes, never interpret a browser-local path as a Core path.

`session.send/enqueue --files '["relative/path"]'` records trusted name, size and
MIME metadata. Paths enter the existing employee task context; uploading never runs
a task. `messenger.draft` persists `files` paths. `messenger.search --filter files`
searches filenames and public messages. Images keep their existing image protocol.

`chat.send/post --images JSON --files JSON` publishes paths uploaded to `group:ID`.
Attachment publication is currently user-only. Core keeps group media outside
employee workspaces. Every public send/post reaches the current recipient snapshot,
using work or awareness mode as described above. Group/channel recipients receive one
text notification containing the user's original text and all file names, types, sizes
and shared references. No attachment bytes or private-chat images/files are dispatched,
and no automatic workspace copy occurs. Employees explicitly read shared files or copy
them into their own named group folder or unchanged personal Workspace as needed. `chat.file ID --path PATH [--operation info|image|read|chunk]
[--offset N]` lets members read only published group attachments. Images use the
existing 10 MiB PNG/JPEG/GIF/WebP preview limit; other formats and larger images can
be uploaded as ordinary downloadable files.

`messenger.forward` copies images and files between private/group conversations via
bounded upload/download chunks. Operator group forwarding sends without explicit mentions
and therefore broadcasts to the frozen current-member snapshot. Text-only
cross-conversation reply references omit source file paths and record `omittedFiles`
and/or `omittedImages`; deliberate forwarding is the byte-sharing operation.

`transfer.download-save --from JSON --path ABSOLUTE_PATH [--overwrite]` streams an
operator-authorized file to the Core host and refuses to overwrite by default.
Desktop UI may omit the path to use the native save dialog; browsers stream through
authenticated `/api/download`. A transfer `FileLocation` selects exactly one of
`employee`, `team`, `shared`, `local`, or the user-only `group` scope.

Use `agents transfer file-thumbnail --from JSON|@file` to request a preview of a local
presentation or PDF. `agents transfer open-local --from JSON|@file` opens a local
attachment in the Core host's default application. Both accept the same scoped
`from` object as `transfer download-info` and use the existing Core authorization.

### Historical image gallery

`messenger.gallery` is an operator-only, read-only projection of complete public image
histories. It returns at most 100 image references (default 40), never image bytes,
private thinking/tool traces, inference, or read acknowledgements. `conversation`
optionally limits the scope; otherwise the caller's visible employee/group histories
are searched. `query` and `author` match the existing message-search semantics.
`order` is `oldest` (default) or `newest`; images inside one album keep their order.

```sh
agents messenger gallery --conversation group:GROUP_ID --direction first --limit 40 --json
agents messenger gallery --conversation group:GROUP_ID --anchor '{"messageId":"MESSAGE_ID","path":"UPLOAD_DIR/photo.png"}' --direction around --json
```

A cursor has `messageId`, `path`, and an optional `conversation` (inherited from the
query scope when omitted). Use `anchor` with `direction:around|before|after`, or omit
it for `first|last`. Responses include `images`, `offset`, `total`, selected `index`,
and `through`. Each image carries its existing employee/group scope, message ID,
path, caption and source conversation name. Pass the returned `through` to keep later arrivals outside the
open gallery while paging. Cursor identities survive restart and do not depend on
which messages the UI has rendered. Current personal hidden/query/author filters
still apply. A hidden boundary cursor can page to adjacent visible entries; an
`around` request cannot select a hidden image. Invalid or removed cursors fail visibly.

Opening a gallery keeps browsing of already loaded images responsive while the full
metadata window is fetched. First/last and adjacent-page navigation read bounded
windows; the viewer's image-byte cache remains separate. An explicit source action
uses existing conversation navigation to reveal the original message. Draft images
remain local to their unsent draft and do not query historical media.

### Audio and video playback

`messenger.media-open CONVERSATION --path PATH` creates an operator-only, client-owned
preview for an existing employee/group file. It checks the scoped endpoint, regular-file
status, 2 GiB limit and a known media-container header. The response has an opaque `id`,
name, kind, MIME type, byte size, file version and expiry. It contains no Core control token,
provider credential or absolute host path. Preview IDs expire after eight hours; each
client has at most 64 live previews. Closing/disposal releases them earlier.

`messenger.media-info ID` revalidates the preview, workspace identity and file version.
`messenger.media-read ID --offset N` returns at most 256 KiB. `messenger.media-close ID`
revokes further reads. These APIs never infer, send messages or acknowledge replies.
A changed/deleted workspace or changed file fails explicitly; previews never retarget
another host or file silently. Playback depends on the client decoder; a recognized
container is not a promise that every codec will play on every platform.

Browsers use authenticated `GET/HEAD /api/media/ID?client=CLIENT_ID`. Cookie previews are
bound to the issuing Web session and client; normal Host/Origin checks remain. The route
supports single byte ranges, suffix/open-ended ranges, `206`, `416`, and backpressure.
HEAD returns metadata without bytes. Logout revokes active streams as well as later reads.
No control token is placed in a media URL. Desktop playback uses the registered
`agents-media://preview/ID` stream protocol and the same Core info/read operations, with
preview ownership bound to the trusted primary renderer. It does not start an HTTP server
or expose arbitrary filesystem paths. The custom scheme does not bypass CSP.

The UI uses actual native media decoding with lightweight previews, play/pause, seek,
volume/mute, speed and video fullscreen controls. Paused previews outside the view release
their source and retain their local resume position. Only one message player runs at a time.
The Media content filter includes photos and videos; the Audio filter lists audio files.
Files remains the complete attachment filter. Original file download remains available
when a decoder cannot play a file. No microphone/camera recording or voice/video calling
is implied by file playback.

### Client audio queue

Posted audio uses one client-owned playback element outside individual conversation views.
The mini player and inline controls share that element, so switching Library/Bots/News
or opening another conversation does not restart playback. Queueing, choosing next,
reordering/removing, repeat and source navigation are presentation actions over existing
public attachment references. They never create a task or another message. Each selected
file still opens through media-open and uses its existing authenticated Core read grant.
The queue is local to the current window/tab and is not persisted or shared with another
client. Reload/quit starts silent; logout clears buffered playback and queue state.

Draft audio and inline video retain their own local previews. A shared play-intent signal
prevents their late reads from stealing playback after a newer user choice. Starting video
or draft audio pauses the background player. Explicit source navigation uses the original
conversation/message ID. Media Session controls are registered only while audio owns the
session, when the client supports those actions.

## Group and channel workspaces

Full API and worked examples: [Conversation workspaces](../../docs/CONVERSATION_WORKSPACES.md),
also available through `agents api docs core/conversation-workspaces --json`.

`conversation.workspace` and `conversation.workspaces` describe shared conversation content, not employee execution workspaces. An employee has only the Team-assigned Team workspace; `workspace.catalog` returns that one location. Joining groups does not create per-member folders or change cwd. Group descriptors omit memberDirectory/memberPath and members[].directory. Existing legacy folders and originals stay in place as ordinary shared content.

`conversation.file` retains current-member shared read/create/upload/edit/delete rights. User/Secretary administer without joining; channel legacy write restrictions remain compatible. Core host metadata (`.agents-company`) and traversal/symlinks are protected. `conversation.copy`, `conversation.upload` and download receipts retain current identity, exact versions, explicit publication and host checks.

`chat.create` accepts an optional `storage` object for the user/Secretary: `mode:create|bind`, optional registered `hostId`, directory (parent for create, exact folder for bind), and an independent `folderName` for create. Omitted storage uses a managed Core directory. Folder names default to the group label, can be customized, and do not follow later renames. Existing contents are never overwritten when creating a folder. Ordinary Agent creators cannot choose arbitrary host/path bindings. `group.add` also accepts `--folder-name` and `--parent-directory` for independent Team folder naming, locally and on registered hosts.

Local/cloud storage is transparent to employee file, upload, download, version/conflict and recoverable removal APIs. Employee execution location never changes. Registered group files may use bounded temporary preview caches; there is no full local mirror, and cached originals are released on close. Existing groups and Team roots remain at their prior locations. Removing a host referenced by group storage is rejected.

The group header opens one shared-file manager. `conversation.files` includes completed uploads and published files/images, with message/sender fields only when known. It supports search, sort, real preview IDs and recoverable trash without rewriting messages. `conversation.file-open {conversation,path,version}` lets the user or Secretary open the current PDF in the built-in Library viewer on the requesting client, with the exact path and version from `conversation.files`. The result contains `document` (asset reference, version, bytes and page count). Use `view.close` to return to the conversation. No standalone plugin or public asset URL is created. Images use the existing viewer.

For `conversation.download`, the legacy `company:EMPLOYEE_ID` selector resolves to the assigned `workspace:EMPLOYEE_ID` for that employee only. Both forms share a request identity.

The same manager creates and edits shared text through `conversation.file write`, preserving the read `hash` for conflict checks. A group `conversation.file move` accepts optional `expectedVersion` and preserves active/recoverable attachment references after a file or folder rename. File moves and attachment publication are ordered within that group; text-only messages and native execution remain concurrent. Source text, authors, task snapshots and receipts are not rewritten. Destination collisions and stale versions fail before the move. The Core maintains message reference metadata; clients must use the shared API rather than rename physical paths directly. See [shared-file operations](../../docs/CONVERSATION_WORKSPACES.md#one-shared-file-manager).

See [Conversation files and workspaces](../../docs/CONVERSATION_WORKSPACES.md) for CLI examples and boundaries. Archive/restore still changes only user organization and preserves memberships, histories and file data.

## Mention editing and independent engine credentials

Group and channel mention pickers follow the current caret/selection, including middle-of-draft edits, full-width ＠ and IME completion. Choosing a member inserts `@Name` directly at that position, retains the suffix and restores the caret after the tag. The visible sentence and its exact mention position reach the native employee context unchanged. Stable employee IDs remain in the existing `mentions` field; removing an inline tag removes its selected work target. There are no separate mention badges above messages or recipient chips above the composer. API callers still provide explicit IDs; Core does not infer work assignments from names alone. Existing published history is retained unchanged.

Message-level actions in private chats, ordinary groups, Dot/Grok conversations, and channel Channel/Board/Posts views are available through right-click context menus. Menus open just below/right of the pointer, adjust to client zoom, and remain inside the viewport. Hover action rails and article footer action strips are removed. Copy, reply, forwarding, selection, personal organization and existing article operations retain their original Core authorization. Report and Copy Message Link are not offered.

Credentials belong to each native client. Aexus reads Cline, Pi and Claude's respective native profiles and does not maintain an application-only provider/key store. Cline’s compatibility transport keeps the native upstream and the selected native Cline credential; it does not borrow Claude/Pi credentials. Provider URL/key/model edits through `engine.configure` are retired; configure these in the native client. The application shows all configured native services and their current selection.


## Channel views, memory policy and cloud documents

`channel.aggregate {plugin:telegram|x|youtube}` is user-only. It consolidates empty
legacy platform wrappers sharing the same publishing credential, preferring an
existing document-storage channel, and retains old IDs as aliases. It preserves
source/target/post IDs, stored articles, read IDs and saved news. Conflicting
publishers, members, discussions or independent post-count rules reject before
metadata changes. Existing folders, navigation and conversation preferences
resolve legacy channel aliases to the shared platform channel. No raw article or
media copy is created by this operation.


The server uses indexed cursor pages, materialized source counts and a trigram
search index. The Mac never hydrates the full archive: its news cache is bounded
to 384 entries / 8 MiB text and 32 MiB image bytes. The renderer uses an independent
16 MiB image cache, visible media only, recycled Posts rows and six recent feed
heads. A feed response may contain a 4,096-character body excerpt with
`bodyTruncated:true`; `channel.post` returns complete retained text.
`channel.image` accepts optional `maxEdge:96|640|1280` for server-generated WebP
previews. Omit it for original bytes, export and SHA-256 checks. All caches remain
in RAM unless the user saves/downloads.

`channel.media-register` is available only through the configured all-source
archive collector capability. It accepts
`{sourceId,externalId,publishedAt,mediaKey,name,mimeType,sha256,bytes}`. The server
checks the existing image hash, size and format in its own media root, then Core
registers the same stable media identity. Original image bytes no longer travel
through the Mac during ingestion. Generic collectors retain `channel.media-put`.
Normal operator/Agent credentials and other collector tokens cannot use registration.

`channel.storage` reports `retentionDays:null`, per-platform capacity, current
usage and bounded-memory diagnostics. These are logical archive budgets on the
existing filesystem; no partition, disk reservation file or remount is needed.
Collected history is not deleted by age. Saved/downloaded content is protected;
a budget exhausted by protected content rejects additional writes while reads
and unsave operations continue. Subscription lookback and archive retention are
independent.


Telegram, X and YouTube each have one aggregate channel. Every view shares a
compact source selector immediately below the channel toolbar; it lists all
followed sources, including sources with no currently loaded article. Selecting
a source uses the existing server-paged sourceId filter. Status captions and
loaded-item banners do not occupy a feed row. Every current/future channel exposes Channel, Board (the previous
Posts masonry view) and Posts (a vertical timeline).
The UI uses original publication time: Channel runs oldest to newest and loads
earlier pages when scrolling upward; Board and Posts run newest first. Arrival
order and refreshes never shuffle these views. Reading anchors and loaded pages
remain separate for each view and source filter.
`channel.posts` accepts `order:newest|discovery`, `seed`, `snapshot` and
`avoidFirst`; use the same ranking arguments with `nextCursor` for stable pages.
Explicit API discovery requests may use a new refresh seed and the previous first ID to change the top item when at least
two items are available. No platform engagement counts are invented.

The Mac keeps unsaved channel text, images, native author avatars and drafts in
memory. Only explicit user Save or Download writes content locally. Subscription,
read-ID and view metadata remain persistent. The Linux content store has no time TTL. X, YouTube and Telegram each have a
1,000,000,000,000-byte budget, with oldest-first eviction under capacity pressure.
Explicitly saved entries and requested document caches remain protected.
Persistent native employee sessions do not automatically receive channel news.
Explicit `channel.fetch-text`, `channel.fetch-images` and `channel.search` authorize
retrieval without saving or joining; returned content may enter native history.
Users and Secretaries may also forward (`messenger.forward`) or quote/reference
(`messenger.reference` + `direct.send` / `chat.send`) any unsaved channel post directly
without bookmarking it: doing so issues a RAM-only, 24-hour ephemeral snapshot read
grant scoped strictly to that single post and those exact destination employee(s) or
group members (covering `channel.post`, `conversation.entry`, `channel.image` and
`conversation.download` for that post only, without writing the unsaved post to
`channels.sqlite` or granting channel-wide access). UI text/DOM reads and screenshots are user-only so
renderer inspection cannot copy unsaved channel content into a native session. Channel automatic reading/work is blocked for unsaved
content. Private/group sessions and native Workers are unchanged.

```sh
agents channel storage --patch '{"collectorId":"COLLECTOR_ID","hostId":"HOST_ID","directory":"/srv/channel-content"}' --json
agents channel storage --json
agents channel download POST_ID --json
agents channel download POST_ID --media MEDIA_ID --json
agents channel file-download --post POST_ID --file FILE_ID --json
agents channel file-status --post POST_ID --file FILE_ID --json
```

`channel.storage` returns `{policy:"memory-unless-saved",storage}`. Only the user
may patch its collector/SSH-host/root binding; the collector must have all-source
scope. The dedicated collector endpoint additionally permits
`channel.storage-exchange {waitMs?:0..15000}` and
`channel.storage-result {id,result?,error?}` for that configured credential only.
Jobs are issued and bound by Core, never arbitrary remote commands. These two
operations cannot be called through normal operator/Agent authentication.

Legacy unsaved local content is moved to Linux and its complete row/image hashes
verified before removing the old local copies and derived disk index. A server
outage produces an explicit error; it does not create a disk fallback.

By default, Telegram magazine publications carry only document metadata:
`{id,name,mimeType,bytes,deferred:true}` until the file is fetched; SHA-256 is
optional only for deferred documents. No full-file fetch or generated PDF preview
occurs during default collection or listing. The separate collector can opt a
Telegram target into `options.prefetch_documents: true`: new originals download
on Linux during collection, and existing archive files are backfilled newest
first. This does not create Mac copies, bookmarks or protected pins. Pending
background work resumes after restart; failed downloads retry after a cooldown.
An explicit user `channel.file-download` reuses the verified Linux cache or
requests retrieval, then uses the existing SSH transfer to the channel
workspace, validating exact size and SHA-256. Status reports
`phase:server|transfer` and queued/running/completed/failed. Repeated clicks reuse
the requested server cache and completed local copy. Existing filenames are
preserved with a suffix. Downloaded local files survive message expiration and
Core restart. Legacy `engine.fileStorage:{hostId,directory}` content-addressed
documents remain compatible. Same-source Telegram document albums retain each
original post ID, filename, size, caption and publication time.

## 外刊阅读与原页图文交付

`conversation.download` 支持员工显式取回尚未准备的外刊原件，先返回 caller-owned 回执与 phase=server，再以 phase=transfer 复制到员工自己的 Team 工作区。取消、撤权、工作区/执行主机改变和 Core 重启均不造成隐式重放或跨工作区写入；同一请求 ID 复用回执。

`workspace.pdf {employee,path,operation?,page?,limit?,width?,to?,expectedVersion?,password?}` 在同一工作区权限下提供 info、分页 text、原页 page 和导出 render。page 通过原生工具返回真实 PNG 图像块；render 使用已有受控上传协议把 PNG 写回同一员工工作区，本地/云端参数一致。原 PDF 与 Reader 书库状态不变；同名同内容复用，同名不同内容拒绝覆盖。read-only 分类仅 info/text/page，render 仍需写权限与原生批准。

`direct.post` / `direct.send`（私聊）与 `chat.post` / `chat.send`（群组与 Bots 频道）除原有 `text`/`images` 外，统一支持可选 `layout` 对象（CLI `--layout JSON`）与增强内联语法，在同一条消息内完成图文精排：
- `layout.placement`：`before`（图在文前）或 `after`（默认，图在文后）。
- `layout.gallery`：控制画廊预设（`auto` / `single` / `row` / `grid` / `grid-2x2` 四宫格 / `grid-3x3` 九宫格 / `hero` / `compare` / `masonry` / `strip` / `stack`）、每行列数 `columns`（1–6，如 `preset:"row", columns:3` 一排 3 张）、尺寸 `size`（`auto`/`xs`/`sm`/`md`/`lg`/`full`）、`maxWidth`/`maxHeight`、`aspect`、`fit`、`align`、`gap`、`radius`、`caption`/`captions`。
- `layout.blocks`：在同一条消息中按顺序交替排列 `{kind:"text",text}` 与 `{kind:"media",images:[1,2,...],...}` 块；省略 `text` 时由 Core 自动合成检索/预览文本。
- `layout.groups` 与增强 Markdown 内联：支持 `![说明](attachment:1?size=sm&maxHeight=300)`、`![三连](attachment:2,3,4?preset=row&columns=3)`、`![四宫格](attachment:1-4?preset=grid-2x2)`、`![封面](attachment:group:NAME)`。
- Core 在发布图片附件时自动提取真实像素 `width`/`height`；无 `layout` 时单图也会按原图长宽比自动克制显示且不放大过小图片。无对应附件的引用或越界索引会被明确拒绝，不发布残缺图文。转发时自动保留/重映射编号与布局，纯文本转发保留图片说明。完整示例与参数表见 [MAGAZINE_READING.md](../../docs/MAGAZINE_READING.md)，原生文档入口为 `core/magazine-reading`。

## Conversation governance and static notifications

Group offices use Owner / Admin / Member and are held by Agent employees. They are independent of Aexus managementRole. Admins may appoint/revoke other Admins; only Owner transfers ownership or dissolves a group. The user and Secretary retain application-administration access without occupying an Agent office. Existing unowned groups require explicit assignment.

Use `conversation.policy` to discover current group offices, moderation state, revision and allowedActions. `conversation.role/mute/silence` require the current expectedRevision. Secretary administers without joining; other employees require actual group offices. Legacy chat.update/delete/mute enforce the same group boundary. Group-wide mute restricts Members; Owner/Admin can still publish unless individually muted. Quiet mode keeps group notice messages and unread state but suppresses the connected application's attention banner. Channels use reading grants instead: member/role/moderation/notice writes reject, and historical read APIs remain available.

`conversation.notice-list/get/create/update/delete/preview/history` manage group-only fixed-text notifications; channel records remain read-only history. They use a separate Core timer and conversation-notices.sqlite, never employee work queues or model calls. Creation requires a stable clientRequestId and spec {name,text,publisherId,rule,enabled}; rule is once, interval or weekly (all weekdays gives daily). Updates and deletion require expectedRevision. The automatic published message has noticeId, occurrenceId, scheduledFor and silent metadata. Replaying a pending occurrence after restart cannot duplicate its message. Revoked creators or publishers disable future publication; recurring downtime does not produce a backlog.

Read [Conversation controls](../../docs/CONVERSATION_CONTROLS.md) or `agents api docs core/conversation-controls` for the role matrix, exact schemas, quiet/mute distinction, creator/publisher constraints, timezone and recovery behavior. Channel post-count tasks are retired; employees explicitly fetch/search news.

## Message collaboration: group offices, reading grants and Team file copies

The current contract is [MESSAGE_COLLABORATION.md](../../docs/MESSAGE_COLLABORATION.md), available through `agents api docs core/message-collaboration`. Message groups distinguish Owner/Admin/Member; channels are read-only feeds. `conversation.member` adds/removes membership; `conversation.role` changes an office without treating demotion as removal. `conversation.audit` returns real governance actors and revision-protected actions.

`workspace.catalog` returns the employee's Team-assigned execution workspace only. Shared group files are conversation content, accessed with conversation.file; group membership creates no private directory or alternate execution location.

`conversation.entry` returns complete published private/group/channel text, links, media and documents under the current reading scope. `conversation.download` copies an attachment into the employee's assigned Team workspace, on its actual execution host; `conversation.download-status` reports actual progress and committed paths. Channel grants are not group membership or an alternate workspace, and a grant starts no employee task. Stable request keys deduplicate unchanged attempts, and staging plus size/SHA checks preserve originals and existing files.

Group `conversation.notice-*` posts timed literal text without Agent work. Channel post-count workflows
are retired: writes are rejected and old active rules are paused with history retained.

## File library and storage information

`assets.browse` provides paged workspace shelves, folder navigation and recursive file/folder search, filtered by view, Team, employee, conversation, storage host, file type or storage class. `assets.info` explicitly returns physical location, host metadata, logical ownership and verification state. `assets.preview` derives a bounded cover from a local file or already-cached publication thumbnail; it never downloads remote originals. All three are user asset operations and do not broaden Agent workspace access. GUI actions reuse the same Core and existing file mutation APIs. Full interaction, limits and CLI examples: [FILES_WORKBENCH.md](../../docs/FILES_WORKBENCH.md).

Socket 与原生 Codex JSONL 按 LF 分帧，保留 UTF-8 文本中的 Unicode 行/段落分隔字符，不能使用会把 U+2028/U+2029 当成消息边界的行读取器。

## Worker：原生 Coding Agent

**Worker** 是 Team 统一看板中的一种员工类型，没有单独页面，但保留独立原生会话。Codex 使用原生 app-server，Claude 使用原生 SDK，Cline/OpenCode/Kilo/DeepSeek Harness 使用 ACP，Pi 使用原生 RPC。界面直接展示回复、思考、工具调用、原生授权与问题、任务队列；不使用 PTY/TUI 或模拟按键提交任务。

Worker 不转换成角色员工身份，不执行角色初始化，不注入 Aexus 身份、工具、员工令牌或任务提示。保留原生引擎配置、项目指令与会话历史。引擎、直属归属、主机与工作目录身份固定。用户/Secretary 可用已有本地目录创建独立 Worker；其他职位只可创建、控制自己直属的 Worker。CWD 必须留在直属员工的实际工作范围内，主机变化、严格隔离或不支持的远端协议明确拒绝，不回退本机。远端原生会话目前支持 Codex/Claude，其余 GUI 协议要求 Core 本地目录。

```sh
agents worker create --engine codex --cwd /path/to/existing/project --title Builder --client-request-id create-builder --json
agents worker list --json
agents worker start WORKER_ID --json
agents worker snapshot WORKER_ID --json
agents worker send WORKER_ID --text '请实现当前目录中的功能' --client-message-id builder-task-1 --json
agents worker configure WORKER_ID --model NATIVE_MODEL --json
agents worker dequeue WORKER_ID --message-id MESSAGE_ID --json
agents worker respond WORKER_ID --request-id REQUEST_ID --decision allow --answers '{"choice":["Continue"]}' --json
agents worker interrupt WORKER_ID --expected-message-id MESSAGE_ID --json
agents worker stop WORKER_ID --json
agents worker remove WORKER_ID --json
```

`start` 只连接、发现模型并续接该 Worker 自己保存的原生会话，不触发模型推理，也不恢复中断任务。打开 Workers 或展开会话只读取状态。`snapshot` 返回 `{worker,configuration,requiresReconnect,items,receipts,models,model,effort,approvals,pendingMessages,currentMessageId,revision}`。worker 的 `running` 表示连接已建立；`busy/state` 区分连接中、空闲、工作中、停止中与错误，避免将进程存在误当成任务可用。

`send` 将**点击时的完整文本快照**和稳定 `clientMessageId` 先持久化，再连接引擎/调度，返回 `{accepted,receipt,duplicate}`。同 ID 同文本重试只确认原结果，不再执行；不同文本复用 ID 拒绝。忙碌时按序排队；取消排队只影响该项。失败、取消和 Core 重启遗留的任务保留状态与原文，不自动重放。当前输入为文本，最长 100000 字符；工作文件由原生引擎在绑定工作区中操作，GUI composer 不提供附件上传。

`configure` 只允许空闲时修改。权限选择包含原生默认、工作区访问（acceptEdits）和显式 Bypass；不宣称 Trusted 进程具有操作系统级隔离。模型/推理强度通过已有原生连接设置，不重启引擎或误杀后台工作；权限修改只保存选择，`requiresReconnect` 提示需要明确 stop/start 后应用，在应用前禁止提交新工作。权限变更仅限用户/Secretary。整个过程保持引擎、主机、目录与原生会话 ID。未知模型/推理强度拒绝，不静默替换。

`interrupt` 停止当前任务并取消待办；可用 `expectedMessageId` 防止过期点击停错新任务。原生取消无响应时关闭该 Worker 的进程。`stop/remove` 先取消任务、待办和授权等待，再关闭原生会话并确认对应进程及后台工具子进程已退出；必要时结束其进程树，不按进程名称清理，不影响其他 Worker/员工或用户启动的引擎。退出失败时不删除记录。remove 只移除连接记录，保留工作文件、认证/配置、原生历史，以及 `worker-conversations/ID.json` 中的会话引用、消息和最后草稿。

`worker.engines` 只查询 Core 主机的可执行文件可用性，不启动引擎、登录或推理；远端在连接时验证。`worker.create` 的 `clientRequestId` 绑定实际调用者与设置，相同重试返回同一条尚存记录，不复活已删除记录。

`worker.draft ID --text TEXT [--images JSON --files JSON --expected-revision N --new-attempt]` 返回 `{applied,draft:{text,images?,files?,revision}}`。旧版本号写入/清空不会覆盖新草稿。发送准备是串行写入屏障，后续输入仍独立保存；显式 new-attempt 为已失败/中断请求生成新的持久版本，普通重试保持原键。停止、切换和重启保留草稿。

Worker 工作台统一使用结构化会话，不运行 Coding Agent 的 TUI。`worker.commands` 返回当前连接实际支持的斜杠命令；`worker.command --text '/help'` 与 GUI 菜单使用同一分发。`/model`、`/effort`、`/permissions`、`/plan`、`/normal`、`/thinking`、`/fast`、`/skills`、`/mcp`、`/account`、`/usage` 等控制不会作为普通提示词发送。菜单按当前引擎、模型和协议能力显示；未知命令明确拒绝。原生技能、`/compact`、`/review` 才会执行对应的原生任务，不自动加入 Aexus 上下文。

```sh
agents worker commands WORKER_ID --json
agents worker command WORKER_ID --text '/help' --json
agents worker configure WORKER_ID --plan-mode true --fast-mode false --json
agents worker inspect WORKER_ID --section skills --json
agents worker skill WORKER_ID --name NATIVE_SKILL --prompt '检查当前改动' --client-message-id skill-1 --json
agents worker steer WORKER_ID --text '优先修复测试' --expected-message-id MESSAGE_ID --json
agents worker background WORKER_ID --json
agents worker background-stop WORKER_ID --process-id NATIVE_PROCESS_ID --json
agents worker fork WORKER_ID --title 'Independent review' --client-request-id fork-1 --json
agents worker reset WORKER_ID --client-request-id context-1 --json
agents worker history WORKER_ID --json
agents worker export WORKER_ID --format markdown --path conversation.md --json
agents worker file WORKER_ID --operation list --path . --json
agents worker terminal WORKER_ID --operation open --json
```

`worker.configure` 的权限选项按引擎区分：通用 default、acceptEdits、bypassPermissions；Claude 还支持原生 dontAsk 和 auto。`worker.configure` 支持 `planMode/thinking/fastMode` 布尔值，以及当前连接公布的 `nativeOptions`；CLI 布尔值必须明确写 `true` 或 `false`。忙碌时禁止切换配置或上下文。`worker.inspect` 支持 capabilities、config、skills、mcp、account、usage；不存在的原生能力明确拒绝，不伪造账号、用量或 MCP 服务。账号、MCP 与高级原生选项仅供用户和 Secretary。具体引擎能力参见 [ENGINE_CAPABILITIES.md](../../ENGINE_CAPABILITIES.md)。

`worker.send` 可带工作目录内的 `images/files` 路径（合计最多 16 项）；Core 检查物理路径和当前所有权，图片通过原生图像协议提交，不支持图像的引擎不接受伪图像输入。浏览器本地文件先经 `worker.upload-begin` 与通用 transfer 分块上传，不能当成 Core 本地路径。`worker.file`、下载、拖放和文件保存复用现有工作区边界与冲突检查。可选 `worker.terminal` 仅允许用户或 Secretary 使用，是在该工作目录打开的普通 Shell，与 Coding Agent 协议独立；Worker 删除时同时结束自己的原生进程、工具后代和这些 Shell。

`worker.reset` 在空闲时关闭原生连接，将当前内容和原生引用归档，然后保留 Worker 身份、目录、引擎和设置进入新上下文；重复请求键不会重复重置。`worker.history --archive ID` 可读取归档。`worker.fork` 仅对支持的原生协议开放，生成新的 Worker 和原生上下文，不改变原 Worker，不复制运行或排队任务。两者均不重放旧任务。消息发送、原生提问、草稿附件、排队、取消与连接重启遵守相同的所有权和持久重试规则。

兼容接口 `worker.read` 返回纯文本会话快照 `{output,cursor,reset}`；cursor 是持久递增的会话版本，变化时返回完整快照并用 reset 指示替换，可等待最多 15000ms。`worker.input` 仅兼容纯文本任务；原生终端 ID、控制转义和 `worker.resize` 明确拒绝，旧终端尺寸参数不再用于 start。新客户端使用 send/snapshot/respond，不能将确认提交当成模型任务完成。

## Mac 订阅管理与服务端回执

在 Messages 的“频道与作者”中可以按平台、已关注/未关注筛选，新增、取消关注和恢复订阅。Core 保存唯一权威订阅状态，Linux 采集器通过既有专属连接接收更新，实际应用到调度器后发送 `channel.collector-ack {revision}` 回执。界面使用 `channel.subscription-status` 区分等待服务端应用、已生效与服务端未连接。保存到 Mac 不等同于服务端生效；断线期间保留本地变更，连接恢复后应用最新快照。取消关注保留已有记录、收藏和原生订阅标识。 Telegram 公开用户名、`@username`、`t.me/username` 及 `t.me/s/username` 使用同一订阅身份（不区分用户名大小写）；已有私有标识保持兼容。新增订阅可选择三个平台，默认进入对应平台汇总频道。

```sh
agents channel subscription-status --channel CHANNEL_ID --json
agents channel source-update SOURCE_ID --patch '{"enabled":false}' --json
```

`channel.subscription-status [--channel ID]` 仅用户或 Secretary 可读，返回 `{revision, collectors:[{id,name,state,lastSeenAt?,appliedRevision?,appliedAt?}]}`，state 为 `pending|synced|offline`。90 秒没有服务端请求视为未连接；未收到回执不会显示已生效。没有关联采集器时 collectors 为空。

`channel.source-update {id,patch:{locator}}` 保存同一作者的等价账号/主页 URL 写法；不能借此替换作者。修改保留 source ID、原生 target ID、已收藏内容和采集检查点，新的 URL 随同一订阅版本发给服务端。用户与 Secretary 使用相同 CLI/API。

`channel.collector-ack {revision}` 只通过 `/api/channels/collector` 的专属采集器凭据调用；普通 Core 用户/Agent 不能伪造服务端回执。只能确认已向该凭据提供的配置版本，拒绝未提供或未来版本，旧回执不回退应用版本。回执不改变订阅版本、不触发模型、不标记新闻已读。`channel.collector-config` 在采集器尚未取得当前快照时，即使 sinceRevision 相同也重新提供完整快照。Linux 的订阅接收轮询独立于新闻/图片发送，避免发送耗时阻塞管理变更。

## 外部 Worker 与事件唤醒

Dot & Grok 通过已登录的官方 Chrome 网页收发消息。Core 使用同一个 Aexus Chrome 中转扩展进行目录、消息、网页附件和已核实控件的操作。客户端通过原有会话授权调用同一套 Core 接口。旧会话的 ID、工作区、本地历史与归档继续保存。

`bot.browser-link` 保存用户明确选定的官方会话地址。`bot.browser-inspect` 返回网页结构诊断，`bot.browser-reload` 可更新已连接的扩展。`bot.catalog` 反映可见网页条目而不代表账户完整目录。`bot.profile.actions` 只列出网页已核实的管理动作。不可验证的动作返回错误，旧发送回执仍可查询。详见 [外部 Worker](../../docs/BOT_WORKERS.md)。

以上原生管理操作仅用户与 Secretary 可用，并继续检查原生账户权限。`bot.update/delete/restore` 分别为 Aexus 别名、断开与恢复；`bot.access` 单独授权 Aexus 员工，不改变原生群成员。原有 list/sync/create/group-create 保持兼容。消息和文件继续使用 direct.*、chat.*、conversation.*；不会给外部 Bot 签发 Core 身份。普通员工逐项授权，Secretary 全局可用。云端员工使用同一 API，把附件下载到自己的远程工作区；Secretary 始终本地。详见 [原生账户管理](../../docs/BOT_WORKERS.md#原生账户管理)。

程序监测用 monitor.* 管理、输出稳定 ID 的 JSON 行，空闲不调用模型。规则、授权、重启和多段回复约定见 [外部 Worker](../../docs/BOT_WORKERS.md)。

## 群组协作与共享内容

群高级设置使用 `chat.details-update` 与详情的独立版本。示例 `--patch '{"messagePolicy":{"employeeMessages":"user-and-author","userMessages":"mentioned"}}'`。普通群两个字段默认均为 `everyone`；Bot 频道（`kind: "channel"`）默认 `employeeMessages: "user-and-author"`。`user-and-author` 保留用户、Secretary 与原作者查看权限；将其切换为 `everyone` 时（可显式传 `--apply-to-existing true` 同步更新已有员工消息），Bot 频道允许发布员按需互相查阅历史与附件，但不对频道发文自动推送 awareness/work 唤醒。`mentioned` 使用本条用户消息的显式收件人，`@all` 为全部当前成员，空提及为用户笔记。群内引用仅对有权读取原文的员工提供内容。

群资料、八种群主题色、话题、讨论串、投票/测验、协作清单、共享表情/置顶、可恢复消息移除、邀请审批/封禁、内容保护与导出使用同一套 Core / CLI。完整参数、重试和权限语义见 [群组协作](../../docs/GROUP_COLLABORATION.md)，原生工具可读取 `api.docs core/group-collaboration`。

`chat.details.revision` 管理资料，`conversation.policy.policyRevision` 管理成员/角色/禁言；普通消息和阅读回执不会使这两个版本失效。话题和讨论串草稿独立保存；线程阅读用 `chat.acknowledge --message-ids JSON` 精确确认，避免误读同话题其他消息。文件回收站与消息移除分别管理；两者都不删除员工工作区或重放任务。

Worker Web sends and native commands with `clientMessageId` use the Core durable receipt on every retry. Cancelling a queued task makes the same HTTP request return its current interrupted/not-accepted result; it cannot reuse an old accepted flag or replay the task. Interactive `worker.terminal` input/resize and employee terminal input/resize retain their own replay pool so typing does not consume ordinary navigation/configuration capacity.

## 全域视觉截屏、聊天窗富视觉卡片与存储治理

原生离屏截屏（`capture.channel-post` / `capture.employee-state` / `capture.view` / `capture.read`）、频道媒体视觉归档（`channel.archive-media`）、聊天窗富视觉卡片直出与外部 Notion 联动（`visual.board-card` / `notion.config` / `notion.fetch`）、员工自工作区空间诊断与可恢复清理（`storage.my-usage` / `storage.my-clean` / `storage.restore` / `workspace.health`）、核心存储域与云主机全局巡检及真实用户授权门禁（`storage.scan` / `storage.request-clean` / `storage.approvals` / `storage.approve` / `storage.execute-clean` / `storage.dispatch-clean`），以及 Secretary 全局团队雷达与跨模块治理（`team.radar` / `governance.matrix` / `governance.recycle`）均已纳入统一 Core / CLI 协议并自动同步投影至 `APP_HOME/api-docs`。完整参数、角色分级与安全隔离红线见 [全域视觉与存储治理手册](../../docs/VISUAL_AND_STORAGE_API.md)，原生工具可读取 `api.docs core/visual-and-storage`。

<!-- BEGIN GENERATED CLI COMMAND INDEX -->
## 全部 CLI 命令索引

下面 582 项来自共享协议 `src/shared/api-registry.ts`。命令名中的句点在终端中写成空格；每项都可附加 `--json`。参数、返回值和限制见上文对应章节。

| 命令 | 参数 | 作用 | 对应界面 | 授权策略 |
| --- | --- | --- | --- | --- |
| <code>agents question ask</code> | <code>--conversation employee:ID&#124;group:ID --question TEXT --options JSON --timeout-seconds N&#124;null [--fallback JSON] --client-request-id KEY</code> | Employee: publish an application-owned choice question in your private chat or a joined group. Other is always available. Finite waits require your declared fallback; null waits for the real user indefinitely. Saved questions survive new tasks, messages and restarts. Call question.wait to wait up to 25 seconds, then yield the blocked task; do not invent a user answer. | Messages / choice questions | chat |
| <code>agents question get</code> | <code>--id ID</code> | Read an authorized saved choice question and its actual decision. | Messages / choice questions | chat |
| <code>agents question list</code> | <code>[--conversation REF --status pending&#124;answered&#124;decided&#124;cancelled --offset N --limit N]</code> | Read saved application questions in authorized conversations. Pending questions remain until the user chooses, the declared timeout decision occurs, or the author cancels. | Messages / choice questions | chat |
| <code>agents question wait</code> | <code>--id ID [--seconds N]</code> | Wait on this saved question for up to 25 seconds without blocking Core or its inbox. A pending response means yield this task; later answers resume the author through the normal queue. The decision deadline is configured on question.ask, not this network wait. | Messages / choice questions | chat |
| <code>agents question answer</code> | <code>--id ID --option-id ID&#124;other [--text TEXT] --expected-revision N</code> | Real user only: choose a published option or Other with a free-text answer. Concurrent/late choices cannot overwrite an existing decision. | Messages / choice questions | chat |
| <code>agents question cancel</code> | <code>--id ID --expected-revision N</code> | Author or real user: withdraw an obsolete question without fabricating an answer. | Messages / choice questions | chat |
| <code>agents library overview</code> | <code>[--refresh]</code> | User or Secretary: inspect unified visual storage metrics, recent/largest files and Cloud Hosts summaries across all storage domains. | 资料库全景统计 | operator |
| <code>agents library search</code> | <code>[--query TEXT] [--domains JSON] [--kind TYPE] [--employee ID] [--host ID] [--min-bytes N] [--max-bytes N] [--updated-after N] [--sort relevance&#124;recent&#124;largest&#124;name] [--limit N]</code> | User or Secretary: super-search filenames, full-text content snippets, conversation attachments and Cloud Hosts. | 资料库超级搜索 | operator |
| <code>agents host resources</code> | <code>—</code> | List registered Cloud Hosts and effective employee read/write/create rights. | 云主机权限目录 | schedule |
| <code>agents host access</code> | <code>[--resources JSON --employees JSON --updates JSON --expected-revision N]</code> | User or Secretary: inspect or atomically update per-employee read/write/create grants on Cloud Hosts. | 云主机授权管理 | operator |
| <code>agents host files</code> | <code>ID --operation list&#124;read&#124;image&#124;info&#124;chunk&#124;write&#124;mkdir&#124;move&#124;trash&#124;restore [--directory DIR] [--path PATH] [--to PATH] [--content TEXT] [--hash HASH] [--create] [--hidden] [--offset N] [--trash-id ID]</code> | Browse, read, edit, organize, or trash files directly on an authorized registered SSH Cloud Host. | 云主机远端文件管理 | operator |
| <code>agents capture channel-post</code> | <code>[--post-id ID &#124; --post-ids JSON &#124; --channel-id ID] [--view post&#124;board&#124;posts&#124;thread --theme light&#124;dark --width N --scroll-stitch --highlight JSON --annotation TEXT --send-to JSON]</code> | Capture high-fidelity native visual screenshot(s) of authorized Channel social posts (Telegram, X, YouTube, Zhihu, LinkedIn, Reddit) preserving author avatar, platform badge, time, layout, multi-image grid, quotes and stats, offscreen without disturbing foreground UI, and optionally send straight into Message chat with clickable source trace-back | Channel · Visual post snapshot | chat |
| <code>agents capture employee-state</code> | <code>--employee ID [--include-transcript true&#124;false --include-tools true&#124;false --include-queue true&#124;false --include-approvals true&#124;false --include-terminal true&#124;false --region JSON --scroll-stitch --theme light&#124;dark --annotation TEXT --send-to JSON]</code> | Secretary (global) / Manager & Governor (subordinates only): capture a live offscreen visual snapshot of an employee’s active conversation, native workbench, tool execution, queue and pending approval blockers without switching the user’s foreground screen; unavailable to regular Employees | Secretary · Live employee workbench inspection | relation |
| <code>agents capture view</code> | <code>--view library&#124;messages&#124;news&#124;hosts&#124;employee&#124;group&#124;channel [--target-id ID --component NAME --region JSON --scroll-stitch --width N --height N --theme light&#124;dark --privacy --annotation TEXT --send-to JSON]</code> | Secretary (highest visual authority across all views, components and custom rectangular region crops) / Supervisors (managed business panels only): capture offscreen high-fidelity screenshots without altering foreground UI or focus; unavailable to regular Employees | Secretary · Full-app & region visual capture | relation |
| <code>agents capture read</code> | <code>--capture-id ID [--include-base64 true&#124;false]</code> | Read metadata (and optional PNG base64) for an authorized capture created in this Core host | Capture inspection | chat |
| <code>agents visual board-card</code> | <code>--title TEXT [--kind data-board&#124;channel-snapshot&#124;team-radar --subtitle TEXT --summary TEXT --metrics JSON --blocks JSON --post-ids JSON --include-snapshot true&#124;false --send-to JSON]</code> | Build and optionally send a rich multi-post comparison collage, analytics chart/table card, or interactive summary board into private or group chat with clickable source trace-back links | Message · Rich visual card | chat |
| <code>agents notion config</code> | <code>[--token SECRET --workspace-name NAME --api-base URL --clear]</code> | User/Secretary: inspect or configure encrypted external Notion API credentials for rendering external Notion pages and databases directly inside Message chat; never returns plaintext token | Settings · External Notion connection | operator |
| <code>agents notion fetch</code> | <code>--page-id ID [--max-blocks N]</code> | Fetch structured metadata and blocks from a configured external Notion page or database view (requires user-configured notion.config credentials) | External Notion page reader | operator |
| <code>agents storage my-usage</code> | <code>[--scope workspace&#124;authorized-shared&#124;all --group-id ID --top N --include-duplicates true&#124;false]</code> | Inspect disk usage, largest subdirectories/files, build caches, duplicate files and reclaimable space strictly within your own assigned execution workspace (and explicitly authorized shared/group directories). Never accepts another employee ID. | Employee · Self workspace space analysis | identity |
| <code>agents storage my-clean</code> | <code>[--scope workspace&#124;group&#124;shared --group-id ID --mode cache&#124;targets&#124;empty-dir --paths JSON --relative-dir PATH --dry-run true&#124;false --recoverable true&#124;false --approval-id ID --reason TEXT]</code> | Clean build/temp caches or explicitly authorized paths strictly inside your own unique workspace (or a shared/group directory where you hold explicit user cleanup approval). Safe cache cleanup in your own workspace works directly; emptying a non-cache folder or cleaning shared/group directories requires user approval. Cross-employee parameters do not exist. | Employee · Self workspace cleanup | identity |
| <code>agents storage restore</code> | <code>--trash-id ID</code> | Restore files previously moved to recoverable storage trash (strictly scoped to your own workspace trash or authorized admin scope); never overwrites newer existing files | Library · Restore trashed cleanup batch | identity |
| <code>agents workspace health</code> | <code>[--include-hosts true&#124;false]</code> | Employee self-diagnostics: inspect your own execution workspace free/used disk space, active background terminals/processes, queued tasks, pending approvals and authorized cloud host directory quotas. Bound automatically to caller identity. | Employee · Runtime environment self-check | identity |
| <code>agents channel archive-media</code> | <code>--post-ids JSON [--destination workspace --include-snapshot true&#124;false --title TEXT --folder PATH]</code> | Batch-extract high-resolution original media and metadata from authorized Channel posts, optionally generate a visual post snapshot briefing, and archive into your own workspace | Channel · Visual archive pipeline | chat |
| <code>agents storage scan</code> | <code>[--domains JSON --include-remote true&#124;false --host-id ID --top N --stale-days N --include-duplicates true&#124;false --publish-to JSON]</code> | User/Secretary: deep fine-grained space audit across all 5 local Library domains and connected SSH Cloud Hosts — top directory rankings, growth trends, oversized files, duplicate attachments, stale channel media, orphan temp files and build artifacts (node_modules/.venv/target/logs) | Library · Full-stack storage diagnostics | operator |
| <code>agents storage request-clean</code> | <code>--domain DOMAIN --target-path PATH [--mode cache&#124;targets&#124;empty-dir --paths JSON --recoverable true&#124;false --executor-employee-id ID --reason TEXT --conversation REF]</code> | Create a structured, dry-run-verified cleanup authorization request (with exact path, file count, reclaimable bytes and visual approval card in chat). Employees may only target their own workspace or explicitly authorized shared/group paths — never another employee workspace. | Message · Storage cleanup authorization card | chat |
| <code>agents storage approvals</code> | <code>[--status pending&#124;approved&#124;denied&#124;executed&#124;all --limit N]</code> | List storage cleanup authorization requests and active directory grants within caller authority | Library · Storage cleanup approvals | chat |
| <code>agents storage approve</code> | <code>--request-id ID --decision approve&#124;deny [--grant-scope once&#124;directory --note TEXT --expected-revision N --execute-now true&#124;false]</code> | Real user ONLY (Secretary cannot impersonate the user): approve or deny a pending sensitive storage cleanup request, optionally executing immediately and updating the chat approval card with freed bytes | Message · Approve/Deny storage cleanup | operator |
| <code>agents storage execute-clean</code> | <code>--request-id ID [--dry-run true&#124;false]</code> | Execute an explicitly user-approved storage cleanup request (or dry-run verify it), moving removed items into recoverable trash by default and reporting exact freed bytes | Library · Execute approved cleanup | operator |
| <code>agents storage dispatch-clean</code> | <code>--employee ID --scope self-workspace&#124;shared&#124;group&#124;host [--target-path PATH --group-id ID --host-id ID --mode cache&#124;targets&#124;empty-dir --approval-id ID --reason TEXT]</code> | Secretary / Supervisors: delegate a space cleanup task to an employee. Strictly permits assigning an employee to clean ONLY their own workspace or an explicitly authorized shared/group/cloud directory — Core unconditionally rejects assigning employee A to clean employee B’s workspace. | Secretary · Delegate cleanup task | relation |
| <code>agents team radar</code> | <code>[--stuck-minutes N --include-screenshots true&#124;false --capture-blocked true&#124;false --send-to JSON]</code> | User/Secretary: panoramic real-time company radar across all Governors, Managers and Employees — live state, stuck/blocked turns, pending approvals, pending questions, queue depths, workspace disk usage, optional offscreen workbench screenshots and morning-briefing card delivery | Secretary · Team operations radar | operator |
| <code>agents governance matrix</code> | <code>[--operation read&#124;grant&#124;revoke --employee ID --module all&#124;channel&#124;host --resource-id ID --rights JSON]</code> | User/Secretary: read the unified cross-module access matrix (Channels, Cloud Hosts, Storage Grants) or orchestrate explicit per-resource permission grants/revocations | Secretary · Cross-module permission orchestration | operator |
| <code>agents governance recycle</code> | <code>[--scope all&#124;stale-channel-media&#124;abandoned-uploads&#124;archived-employees --stale-days N --dry-run true&#124;false --approval-id ID]</code> | User/Secretary: audit and controlled-reclaim inactive/orphaned lifecycle resources (stale channel media, abandoned upload staging, archived employee leftovers); dry-run by default and enforces explicit user approval before removing user/employee data | Secretary · Lifecycle housekeeping | operator |
| <code>agents worker commands</code> | <code>ID [--filter TEXT]</code> | List Worker controls and commands actually reported by its native engine. No employee identity or inference. | Worker slash menu | worker |
| <code>agents worker command</code> | <code>ID --text TEXT [--client-message-id KEY]</code> | Run an owned Worker slash command. Settings and queries stay local controls; native skills/review/compact use their documented protocol. Reset/fork retry identities are preserved. | Worker slash commands | worker |
| <code>agents worker inspect</code> | <code>ID --section capabilities&#124;skills&#124;mcp&#124;account&#124;usage&#124;config</code> | Read the connected Worker native capabilities, commands, skills, MCP, account, usage or redacted configuration; cannot inspect another owner’s Worker. | Worker tools and usage | worker |
| <code>agents worker skill</code> | <code>ID --name NAME [--prompt TEXT --client-message-id KEY]</code> | Invoke a currently advertised native skill/command in this Worker without employee prompts or Aexus tools. | Worker skills | worker |
| <code>agents worker steer</code> | <code>ID --text TEXT --expected-message-id ID</code> | Append text to the same active native Worker turn when the engine supports steering. No attachments, queue insertion or task replay. | Worker steer | worker |
| <code>agents worker background</code> | <code>ID</code> | Read native background tools belonging to this Worker only. | Worker background processes | worker |
| <code>agents worker background-stop</code> | <code>ID [--process-id ID]</code> | Stop one or all native background tools owned by this Worker; never another Worker or employee. | Stop Worker background tools | worker |
| <code>agents worker reset</code> | <code>ID --client-request-id KEY</code> | Start a fresh idle Worker context with the same identity, engine and workspace. Archive its current rendered/native references; no accepted work is replayed. | New Worker context | worker |
| <code>agents worker fork</code> | <code>ID --title TEXT --client-request-id KEY</code> | Fork a supported native context into an independent Worker, preserving ownership/workspace/engine but no running tasks or queue. | Fork Worker | worker |
| <code>agents worker history</code> | <code>ID [--archive ID]</code> | List or read an owned Worker archived context without starting an engine or changing the active context. | Worker context history | worker |
| <code>agents worker export</code> | <code>ID [--format markdown&#124;json --path RELATIVE_PATH]</code> | Read an export or explicitly save it under this Worker workspace, preserving native identities and avoiding overwrites. | Export Worker conversation | worker |
| <code>agents worker file</code> | <code>ID --operation list&#124;read&#124;image&#124;info&#124;write&#124;mkdir&#124;move&#124;trash&#124;restore [--path PATH --to PATH --content TEXT --hash HASH --create --trash-id ID --hidden]</code> | Use existing workspace file operations strictly within the current owned Worker directory/host. Never falls back from remote to local. | Worker file explorer | worker |
| <code>agents worker upload-begin</code> | <code>ID --name NAME --bytes N</code> | Begin a client-owned chunked attachment upload inside this Worker workspace. Upload alone never sends a task. | Worker attachments | operator |
| <code>agents worker terminal</code> | <code>ID --operation list&#124;open&#124;read&#124;input&#124;resize&#124;close [--terminal ID --data TEXT --cursor N --cols N --rows N]</code> | User/Secretary: operate an optional human shell scoped to this Worker directory and owner. It is separate from the graphical Coding Agent protocol and stops on Worker removal. | Worker workspace terminal | operator |
| <code>agents worker engines</code> | <code>—</code> | List native CLI availability on the Core host without starting adapters, authentication or model requests; remote hosts are checked at Worker start. | Add Worker engine availability | worker |
| <code>agents worker create</code> | <code>[--employee ID] --engine codex&#124;claude&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity [--title NAME --cwd PATH --client-request-id ID]</code> | Create a clean native Worker. An unchanged clientRequestId retries the same caller-owned record. User/Secretary may omit employee with an existing local cwd. No inference, role prompt or Aexus tools. | Agent Workers | worker |
| <code>agents worker list</code> | <code>[--employee ID]</code> | List directly owned native Workers (user/Secretary may administer all); user and Secretary may list all | Agent Workers | worker |
| <code>agents worker start</code> | <code>ID</code> | Connect the native structured engine without a model turn; resume only this Worker’s saved native session and retain native configuration | Open native Worker | worker |
| <code>agents worker read</code> | <code>ID [--cursor N --wait-ms N]</code> | Read rendered conversation snapshots with a revision cursor and reset flag; optional wait up to 15000ms | Native terminal | worker |
| <code>agents worker input</code> | <code>ID --data TEXT&#124;--file PATH [--enter --terminal ID]</code> | Compatibility text-task input. Raw terminal IDs and terminal escape sequences are rejected; use worker.send for idempotent graphical conversation input. | Native terminal input | worker |
| <code>agents worker snapshot</code> | <code>ID</code> | Read the structured native Worker conversation, tools, approvals and queued tasks; never starts a process. | Worker conversation | worker |
| <code>agents worker send</code> | <code>ID --text TEXT [--images JSON --files JSON --client-message-id KEY]</code> | Send an unwrapped native task through the engine protocol; busy Workers queue it. Identical clientMessageId retries never repeat work. Starts the configured native connection if needed. | Worker composer | worker |
| <code>agents worker dequeue</code> | <code>ID --message-id ID</code> | Remove one waiting Worker task without interrupting the active task. | Worker queue | worker |
| <code>agents worker respond</code> | <code>ID --request-id ID --decision allow&#124;deny [--answers JSON --form JSON]</code> | Answer a pending native tool approval or question for an authorized Worker. | Worker approvals | worker |
| <code>agents worker configure</code> | <code>ID [--model MODEL --effort LEVEL --permission-mode default&#124;acceptEdits&#124;bypassPermissions&#124;dontAsk&#124;auto --plan-mode true&#124;false --thinking true&#124;false --fast-mode true&#124;false --native-options JSON]</code> | Change an idle Worker native model, reasoning effort or permission setting; keeps engine, workspace, host and native conversation identity. Connected model/effort changes use native controls; changed permissions require an explicit stop/start before new work. | Worker settings | worker |
| <code>agents worker draft</code> | <code>ID --text TEXT [--images JSON --files JSON --expected-revision N --new-attempt]</code> | Retain an owned Worker composer draft without sending or starting a process. A stale expectedRevision returns applied=false and the current draft. | Worker composer | worker |
| <code>agents worker resize</code> | <code>ID --cols N --rows N</code> | Legacy terminal resizing; structured Workers explicitly reject terminal resizing | Native terminal size | worker |
| <code>agents worker interrupt</code> | <code>ID [--expected-message-id ID]</code> | Interrupt the current native task and cancel queued tasks; keep the connection and history when supported | Interrupt Worker | worker |
| <code>agents worker stop</code> | <code>ID</code> | Stop the owned native process tree; retain Worker record, work files and native history | Stop Worker | worker |
| <code>agents worker remove</code> | <code>ID</code> | Stop the owned native process and tool descendants, wait for exit, then remove only your Worker record; preserve work files, engine configuration, authentication and native history | Remove Worker | worker |
| <code>agents direct send</code> | <code>--employee ID --text TEXT [--images JSON --files JSON --layout PRESET&#124;JSON --mode send&#124;enqueue&#124;steer --client-message-id KEY --reply-to ID --persistent-mission --composer-selections JSON --skill-ids JSON]</code> | Send a private message using employee ID. Supports rich multi-image grids & text+image layout via --layout (shorthand string e.g. "grid-3x3"/"grid-2x2"/"row"/"masonry", flat object {preset,columns,placement,captions}, or full {placement,gallery,blocks,groups}). Ordinary Secretary private chats run as normal single-turn conversations; pass --persistent-mission (persistentMission: true) only when explicitly creating a durable supervised Mission. For an external Dot/Grok Worker ID from bot.list, any employee with bot.access may explicitly delegate raw text/images/files; no Aexus context is injected. Native session.send/enqueue alone do not publish private messages. | Message private composer | chat |
| <code>agents direct post</code> | <code>[--text TEXT] [--images JSON --files JSON --layout PRESET&#124;JSON --reply-to ID] --client-message-id KEY</code> | Employee: reply to a tagged Message private input, or explicitly requested private delivery. For multiple photos or grids (2x2/3x3/nine-grid/row/album), ALWAYS pass separate original image paths in images[] and set layout (e.g. layout:"grid-3x3", layout:"grid-2x2", layout:{preset:"row",columns:3,placement:"before"}, or inline ![caption](attachment:1-9?preset=grid-3x3)); NEVER stitch photos into one collage image. Multiple images without attachment: refs automatically render as an interactive multi-photo grid. Team/CLI/untagged input defaults to native Agent text; do not call this for ordinary Team replies. Publishes only as yourself; never dispatches work or posts to groups. | Employee private publication | identity |
| <code>agents direct history</code> | <code>--employee ID [--limit N --before N --around ID]</code> | Read only explicitly published private messages, media and delivery evidence; never includes native output, shared inputs, wrappers or silent context reads. Querying does not mark read. | Private message history | employee.read |
| <code>agents direct send-status</code> | <code>--employee ID --client-message-id KEY</code> | Read an existing private input acceptance without replaying work. Native employee input is user/Secretary-only; external Worker sends are available to their currently authorized sender. | Private send recovery | chat |
| <code>agents direct acknowledge</code> | <code>--employee ID --message-id ID</code> | User/Secretary: acknowledge an exact published incoming private message. A stale ID never acknowledges a newer post. | Private message read state | operator |
| <code>agents direct files</code> | <code>[--employee ID --query TEXT --kind all&#124;image&#124;file --author all&#124;you&#124;employee --sort newest&#124;name&#124;size --offset N --limit N]</code> | List and search files and images stored locally on Mac in a private chat (decoupled from employee workspace). Agents may omit --employee to inspect their own private chat. | Private chat files | employee.read |
| <code>agents direct search</code> | <code>[--employee ID --query TEXT --filter all&#124;media&#124;audio&#124;files&#124;links --author all&#124;you&#124;employee --from N --to N --offset N --limit N]</code> | Search published private chat messages, media, files and links stored locally on Mac without marking messages read. Agents may omit --employee for their own private chat. | Search private chat | employee.read |
| <code>agents direct storage</code> | <code>[--employee ID]</code> | Inspect local Mac disk usage and message/file counts for a private chat (independent of employee workspace). | Private chat storage | employee.read |
| <code>agents direct clear</code> | <code>--employee ID [--scope all&#124;files]</code> | User/Secretary: clear local Mac private chat messages and attachments (all) or attachment files only (files) to free disk space. Employee workspace files and native Team sessions are untouched. | Clear private chat history | operator |
| <code>agents bot composer-options</code> | <code>ID --trigger @&#124;/ [--query TEXT] [--refresh]</code> | User/Secretary: read cached @ or slash choices, or refresh from the linked Bot composer | Native Bot tools | operator |
| <code>agents bot browser-open</code> | <code>[--id ID &#124; --provider dots&#124;grok]</code> | User/Secretary: explicitly open a saved conversation or the official platform entry in Chrome. Only the webpage URL is sent to the local Chrome relay. | Open in Chrome | operator |
| <code>agents bot browser-link</code> | <code>--url HTTPS_URL [--id ID --expected-revision N &#124; --provider dots&#124;grok --name NAME --kind private&#124;group]</code> | User/Secretary: save the official webpage link that you selected in Chrome. Existing Aexus and native identities, history and access stay attached to their local record. | Link Chrome conversation | operator |
| <code>agents bot browser-inspect</code> | <code>--provider dots&#124;grok [--url HTTPS_URL] [--match TEXT]</code> | User/Secretary: inspect controls and route shapes; optionally count visible message articles matching locally supplied text. Excludes message bodies. | Chrome relay diagnostics | operator |
| <code>agents bot browser-reload</code> | <code>—</code> | User/Secretary: explicitly reload the connected Aexus Chrome relay after an application upgrade. | Reload Chrome relay | operator |
| <code>agents bot appearance</code> | <code>ID [--avatar ID --expected-revision N]</code> | User/Secretary: read Dot’s fixed native OpenAI Codey animation. Other Dot character overrides are unsupported. Grok uses its original native shape, color and animation. Does not modify the external Worker prompt or identity. | Bot appearance | operator |
| <code>agents bot list</code> | <code>[--include-removed]</code> | List authorized Dot/Grok conversations and their Chrome relay status. User/Secretary may include archived local connections. Historical delivery receipts are retained. | Message bot workers | chat |
| <code>agents bot refresh</code> | <code>ID [--background]</code> | User/Secretary: refresh one linked Dot/Grok transcript and watch its open Chrome tab | Refresh conversation from Chrome | operator |
| <code>agents bot update</code> | <code>ID --name NAME --expected-revision N</code> | User/Secretary: edit the local display name of an external Worker without changing its native prompt, identity or configuration. Uses an independent profile revision. | Edit bot | operator |
| <code>agents bot delete</code> | <code>ID</code> | User/Secretary: remove a Dot/Grok connection from Aexus, revoke local access and stop its watcher. Retain the official Bot, local history and workspace; ordinary directory refresh does not restore removed connections. | Remove bot | operator |
| <code>agents bot restore</code> | <code>ID</code> | User/Secretary: explicitly restore a removed local Bot record. Reuse its history, appearance and saved Chrome link. Employee grants must be added again. | Restore bot | operator |
| <code>agents bot sync</code> | <code>—</code> | User/Secretary: import Bot conversations actually identified in the signed-in official Chrome webpage. Keep existing identities and local history; removed connections stay archived. | Connect bots | operator |
| <code>agents bot create</code> | <code>--name NAME --client-request-id UUID [--description TEXT]</code> | User/Secretary: create a native Grok Bot directly via the official Grok Bot protocol and connect it to Aexus. | New Grok bot | operator |
| <code>agents bot group-create</code> | <code>--name NAME --members JSON --client-request-id UUID [--description TEXT]</code> | User/Secretary: create a native Grok group with selected Grok Bots directly via the official Grok Bot protocol and connect it to Aexus. | New Grok group | operator |
| <code>agents bot access</code> | <code>ID [--employee-ids JSON --expected-revision N]</code> | User/Secretary: grant employees access to an external Worker private conversation or Grok group. Secretary always has full access. Ordinary employee grants permit explicit messaging, history and files, never application authority for the bot. | Bot authorized employees | operator |
| <code>agents bot stop</code> | <code>ID</code> | User/Secretary: interrupt an active Dot or Grok Bot/group turn immediately | Stop bot response | operator |
| <code>agents bot follow</code> | <code>ID</code> | User/Secretary: stream live bot:stream events for an active Dot or Grok Bot conversation until completion | 跟踪 Bot 流式输出 | operator |
| <code>agents bot webview-status</code> | <code>—</code> | User/Secretary: check in-app Cloud Bot WebView availability and active view state | Cloud Bot WebView status | operator |
| <code>agents bot webview-attach</code> | <code>ID [--provider-id dots&#124;grokbot] [--url HTTPS_URL] [--bounds JSON]</code> | User/Secretary: attach the in-app official Cloud Bot WebView inside the desktop window | Open official Cloud Bot page | operator |
| <code>agents bot webview-bounds</code> | <code>--x N --y N --width N --height N</code> | User/Secretary: update the layout bounds of the active Cloud Bot WebView | Resize Cloud Bot WebView | operator |
| <code>agents bot webview-detach</code> | <code>[--key KEY]</code> | User/Secretary: detach the active Cloud Bot WebView | Close official Cloud Bot page | operator |
| <code>agents bot webview-navigate</code> | <code>--url HTTPS_URL [--key KEY]</code> | User/Secretary: navigate the active Cloud Bot WebView to an official provider URL | Navigate Cloud Bot WebView | operator |
| <code>agents bot auth-status</code> | <code>[--provider-id dots&#124;grokbot]</code> | User/Secretary: check native Cloud Bot WebView authentication status | Cloud Bot sign-in status | operator |
| <code>agents bot auth-open</code> | <code>--provider-id dots&#124;grokbot [--url HTTPS_URL]</code> | User/Secretary: open the in-app Cloud Bot sign-in window | Sign in to Cloud Bot | operator |
| <code>agents bot sync-chrome-auth</code> | <code>[--provider-id dots&#124;grokbot]</code> | User/Secretary: sync Chrome cookies into the native Cloud Bot WebView partition | Sync Chrome session to Cloud Bot | operator |
| <code>agents bot clipboard-image</code> | <code>—</code> | User/Secretary: read an image from the native desktop clipboard for pasting into chat | Paste clipboard image | operator |
| <code>agents bot skill-list</code> | <code>[--query TEXT] [--category TEXT]</code> | List saved local @Skills reusable across Cloud Bot conversations | List local Skills | chat |
| <code>agents bot skill-get</code> | <code>ID</code> | Read one saved local @Skill by ID or @slug | Read local Skill | chat |
| <code>agents bot skill-save</code> | <code>--slug SLUG --name NAME --instructions TEXT [--id ID] [--description TEXT] [--icon ICON] [--accent ACCENT] [--category TEXT] [--pinned] [--expected-revision N]</code> | User/Secretary: create or update a local @Skill | Save local Skill | operator |
| <code>agents bot skill-delete</code> | <code>ID</code> | User/Secretary: delete a local @Skill by ID or @slug | Delete local Skill | operator |
| <code>agents bot catalog</code> | <code>—</code> | User/Secretary: list live Dot and Grok Bots and Groups from the native protocol (with Chrome fallback). | Native bot manager | operator |
| <code>agents bot profile</code> | <code>--provider dots&#124;grok --native-id ID</code> | User/Secretary: read the live native profile, avatar, members, and controls for one Bot or Group. | Native bot settings | operator |
| <code>agents bot connect</code> | <code>--provider dots&#124;grok --native-id ID</code> | User/Secretary: link a native Bot or Group to Aexus. Reuse exact local/native identity and history when matched. Archived records require explicit restoration. | Open native conversation | operator |
| <code>agents bot configure</code> | <code>--provider dots&#124;grok --native-id ID --expected-version HASH --patch JSON</code> | User/Secretary: update native Bot or Group name, role title, description, or official Grok avatar shape and color. | Save native profile | operator |
| <code>agents bot members</code> | <code>--provider grok --native-id ID [--members JSON --expected-version HASH]</code> | User/Secretary: inspect or update native Grok Group bot members directly via the official Grok Bot protocol. | Native group members | operator |
| <code>agents bot native-create</code> | <code>--provider dots&#124;grok --name NAME --client-request-id UUID [--kind private&#124;group --description TEXT --title TEXT --grok-shape SHAPE --grok-color COLOR --members JSON]</code> | User/Secretary: create a native Grok Bot or Grok Group (or Dot) directly on the official platform. | Create native bot or group | operator |
| <code>agents bot control</code> | <code>--provider dots&#124;grok --native-id ID --action pause&#124;resume&#124;primary&#124;interrupt&#124;new-conversation&#124;duplicate --expected-version HASH --client-request-id UUID [--confirm-native-id ID]</code> | User/Secretary: run a native control action on a Dot or Grok Bot/Group. | Native bot controls | operator |
| <code>agents bot native-delete</code> | <code>--provider dots&#124;grok --native-id ID --expected-version HASH --confirm-native-id ID --client-request-id UUID</code> | User/Secretary: delete a native Bot or Group from the official account while retaining Aexus text history. | Delete native bot or group | operator |
| <code>agents monitor list</code> | <code>[--employee ID]</code> | List own supervised script/program monitors; user and Secretary manage all. Monitor execution remains on the owning employee’s execution host. | Plan event monitors | schedule |
| <code>agents monitor create</code> | <code>--name NAME --program JSON [--employee ID --cwd DIR --restart-on-launch]</code> | Register an own-workspace monitor program argv (no shell interpolation). Then create a schedule with rule.event monitor.output/monitor.exited and this monitorId BEFORE monitor.start. Emit JSON lines {id:stableEventId,data:any}; Core namespaces events, deduplicates and queues wakeups. The script receives no application identity. | Plan event monitor | worker |
| <code>agents monitor start</code> | <code>ID</code> | Start a saved monitor on its pinned employee host/workspace. No local fallback. stdout JSON lines become monitor.output; termination becomes monitor.exited. Use schedule.* to select the employee wake action. | Start monitor | worker |
| <code>agents monitor read</code> | <code>ID [--cursor N]</code> | Read bounded monitor process output and cursor without creating events or dispatching work. | Monitor output | schedule |
| <code>agents monitor stop</code> | <code>ID</code> | Stop the managed monitor process and disable automatic restart. Does not remove schedules or user programs. | Stop monitor | worker |
| <code>agents monitor remove</code> | <code>ID</code> | Stop and forget a monitor; retain user script/files and schedule history. Event schedules lose authorization to the removed source. | Remove monitor | worker |
| <code>agents channel source-info</code> | <code>SOURCE_ID</code> | Read an authorized author/channel profile, original avatar, platform URL, retained count and latest publication time; never starts collection | Author information | chat |
| <code>agents channel source-order</code> | <code>CHANNEL_ID [--sources JSON --expected-revision N]</code> | Read source chip order. User/Secretary can reorder existing sources atomically; omitted sources keep their relative order after the supplied sources, new sources append. Does not alter subscriptions | Source order | chat |
| <code>agents channel access</code> | <code>CHANNEL_ID [--grants JSON &#124; --employees JSON] [--expected-revision N]</code> | User or Secretary: read or atomically replace News access. Rules contain employeeId, level (read, write, or none for a source), and optional sourceId to override channel defaults. Secretary has automatic access. | Channel access | operator |
| <code>agents channel fetch-text</code> | <code>CHANNEL_ID [--limit N] [--source SOURCE_ID &#124; --sources JSON] [--since ISO --until ISO --time-ranges JSON --keywords-all JSON --keywords-any JSON --exclude-keywords JSON] [--cursor CURSOR]</code> | Authorized employees (Secretary always authorized): explicitly fetch recent full news text with a reading grant, without saving; limit 1–100 (default 20), newest first. No images, downloads, receipts or model calls. Follow nextCursor for more. | Read-only channel API | chat |
| <code>agents channel fetch-images</code> | <code>CHANNEL_ID [--limit N] [--source SOURCE_ID &#124; --sources JSON] [--since ISO --until ISO --time-ranges JSON --keywords-all JSON --keywords-any JSON --exclude-keywords JSON] [--cursor CURSOR]</code> | Authorized employees (Secretary always authorized): explicitly fetch recent full messages with published images; native API tools return actual image blocks, CLI/HTTP return base64. Reading grant required except user/Secretary; no save required. Pages are bounded to 32 images/8 MiB image bytes; follow nextCursor. | Read-only channel API | chat |
| <code>agents channel search</code> | <code>CHANNEL_ID [--query TEXT &#124; --keywords-all JSON &#124; --keywords-any JSON] [--limit N] [--source SOURCE_ID &#124; --sources JSON] [--since ISO --until ISO --time-ranges JSON --exclude-keywords JSON] [--cursor CURSOR] [--images]</code> | Authorized employees (Secretary always authorized): search retained news text, titles and source names with a reading grant, without saving. Full results newest first; text only by default, --images includes native image blocks. Combine multiple source IDs (OR), absolute [since,until) ranges or timeRanges (OR), keywordsAll (AND), keywordsAny (OR), and excludeKeywords (NOT); groups combine with AND. Same bounded pagination as fetch APIs. | Read-only channel search | chat |
| <code>agents channel aggregate</code> | <code>--plugin telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit</code> | User-only: consolidate empty platform channel wrappers into one aggregate while retaining subscription and article identities; old channel links remain aliases | Platform channel aggregation | operator |
| <code>agents channel media-register</code> | <code>--source-id ID --external-id ID --published-at MS --media-key KEY --name FILE --mime-type TYPE --sha256 SHA --bytes N</code> | Configured archive collector only: verify and register an existing server image without sending its bytes through the Mac | Server-owned channel media | operator |
| <code>agents channel file-download</code> | <code>--post POST_ID --file FILE_ID</code> | User or Secretary: copy a cloud document into this channel shared workspace, with SHA-256 verification; employees use conversation.download for their own Team copy | Download to channel | operator |
| <code>agents channel file-status</code> | <code>--post POST_ID --file FILE_ID</code> | Read cloud-to-channel download progress and the saved relative workspace path; never starts a download | Channel document progress | operator |
| <code>agents channel connection</code> | <code>ID</code> | Read configured process origin, receiver URL, source IDs and last authenticated contact; saving configuration never claims a live connection | Channel connection | operator |
| <code>agents channel avatar-image</code> | <code>ID</code> | User or Secretary: read the independently retained custom channel avatar | Channel avatar | operator |
| <code>agents channel read-state</code> | <code>ID --entries JSON</code> | User or Secretary: read personal reading state for retained channel entries; does not acknowledge or execute anything | Channel unread state | operator |
| <code>agents channel acknowledge</code> | <code>ID (--entries JSON &#124; --all [--source SOURCE_ID &#124; --source-ids JSON])</code> | User/Secretary: acknowledge visible entries, or explicitly mark all retained unread entries in the channel or selected source IDs, including unloaded history. Queries/automatic scroll do not do this; Agent delivery receipts stay independent. | Channel user reading | operator |
| <code>agents channel timeline</code> | <code>ID [--kind all&#124;news&#124;message] [--before-entry ID] [--cursor CURSOR] [--limit N]</code> | Read retained channel news and discussion with full content; choose 1–100 entries and paginate older history. Current members may read their channels; no read receipts or model calls. | Channel history | chat |
| <code>agents channel history</code> | <code>ID [--before N] [--around ID] [--limit N]</code> | Discussion messages only, excluding news. Use channel.timeline for the visible news feed or mixed history. | Channel discussion | chat |
| <code>agents channel context</code> | <code>ID [--entry ID]</code> | Read authorized channel identity, enabled author/source IDs and exact news text/image/search API routes; Secretary needs no grant | Channel discussion | chat |
| <code>agents channel message-send</code> | <code>ID [--text TEXT] [--file PATH] [--images JSON] [--files JSON] [--mentions JSON&#124;all] [--reply-to ID] [--client-message-id ID]</code> | Retired: channels are read-only news feeds; use chat.send for group discussion | Channel composer | operator |
| <code>agents channel message-post</code> | <code>ID [--text TEXT] [--file PATH] [--images JSON] [--files JSON] [--reply-to ID] [--kind summary&#124;decision&#124;blocker&#124;question&#124;result] [--client-message-id ID]</code> | Retired: channels are read-only news feeds; use chat.post for group replies | Channel replies | chat |
| <code>agents channel source-avatar-put</code> | <code>--data JSON&#124;@file</code> | Submit a source-scoped identity image using the collector capability; this grants no message or membership permissions | Channel source identity | operator |
| <code>agents channel source-image</code> | <code>SOURCE_ID</code> | Read original platform author avatar bytes for an authorized source | Channel avatar | chat |
| <code>agents channel settings</code> | <code>[--patch JSON]</code> | User or Secretary: read or configure the local collector listener; disabled by default | News channel connection | operator |
| <code>agents channel list</code> | <code>—</code> | Discover authorized news channels; user/Secretary see all channels and browsing summaries | News channels | chat |
| <code>agents channel get</code> | <code>ID</code> | Read an authorized channel identity without scanning history; Secretary has automatic access | News channels | chat |
| <code>agents channel sources</code> | <code>[--channel ID] [--plugin telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit] [--query TEXT] [--include-disabled]</code> | Search subscribed authors by name/handle within authorized channels; Secretary sees all. Returns stable source IDs, original avatars and source order | News subscriptions | chat |
| <code>agents channel create</code> | <code>--name NAME --engine JSON [--avatar JSON&#124;@file] [--storage JSON] [--host HOST_ID] [--storage-dir PATH] [--folder-name SLUG]</code> | User or Secretary: configure an external news collector and optional local or cloud storage folder; channel.access assigns API readers without discussion membership. An issued collector token is returned once in setup | Channel publishing engine | operator |
| <code>agents channel update</code> | <code>ID [--name NAME] [--engine JSON] [--avatar JSON&#124;null] [--expected-revision N]</code> | Update channel identity or external collector connection; use channel.migrate to change storage host/folder. Null avatar restores the default | Channel settings | operator |
| <code>agents channel storage-info</code> | <code>[CHANNEL_ID]</code> | User or Secretary: inspect per-channel storage host, directory, media/document/workspace byte totals and active migration status | Channel storage details | operator |
| <code>agents channel migrate</code> | <code>CHANNEL_ID [--host HOST_ID &#124; --local] [--storage-dir PATH] [--folder-name SLUG] [--mode create&#124;bind] [--keep-source] [--materialize-collector-assets] [--dry-run] [--wait] [--expected-revision N]</code> | User or Secretary: migrate a News Channel storage folder (workspace files, managed media, avatars and documents) between Local Mac and Cloud Hosts with SHA-256 verification, atomic switch, rollback and old-storage reclamation | Migrate channel storage | operator |
| <code>agents channel migrate-status</code> | <code>[JOB_ID] [--job JOB_ID &#124; --channel CHANNEL_ID] [--cancel]</code> | User or Secretary: inspect or cancel an active or recent channel storage migration job | Channel migration progress | operator |
| <code>agents channel source-add</code> | <code>--data JSON&#124;@file</code> | User or Secretary: follow a source; Social sources default to their platform aggregate | News subscriptions | operator |
| <code>agents channel source-update</code> | <code>ID --patch JSON&#124;@file</code> | User or Secretary: save source settings or an equivalent profile URL, preserving source/target identities and retained news | News subscriptions | operator |
| <code>agents channel source-remove</code> | <code>ID</code> | User or Secretary: unfollow a source while retaining its identity and saved news | News subscriptions | operator |
| <code>agents channel posts</code> | <code>[--channel ID] [--source ID &#124; --sources JSON] [--saved] [--query TEXT] [--cursor CURSOR] [--limit N] [--order newest&#124;discovery --seed TEXT --snapshot MS --avoid-first ID]</code> | User or Secretary: page current news and permanent saved items with stable item identities | News feed | operator |
| <code>agents channel post</code> | <code>POST_ID</code> | Read a retained news item with current channel routing; an employee needs a channel reading grant, while the user and Secretary are always authorized | News detail | chat |
| <code>agents channel save</code> | <code>POST_ID on&#124;off</code> | User or Secretary: explicitly save a news item and its images locally, or resume its original expiry | Saved news | operator |
| <code>agents channel delete</code> | <code>POST_ID</code> | User or Secretary: delete local news and images with bounded replay protection | News deletion | operator |
| <code>agents channel image</code> | <code>CHANNEL_ID --post POST_ID --media MEDIA_ID [--max-edge 96&#124;640&#124;1280]</code> | Read a published news image with a channel reading grant; user and Secretary always have access. Reads only published memory/server content, never staging or arbitrary URLs | News images | chat |
| <code>agents channel export</code> | <code>POST_ID</code> | User or Secretary: explicitly download a retained article and original images | News download | operator |
| <code>agents channel download</code> | <code>POST_ID [--media MEDIA_ID &#124; --file FILE_ID &#124; --mode all&#124;media&#124;article]</code> | User or Secretary: download a channel post, image or cloud document directly into its corresponding channel folder in Library without overwriting existing files | Save to channel folder | operator |
| <code>agents channel collector-add</code> | <code>--name NAME [--sources JSON&#124;all &#124; --channel ID]</code> | Issue a source-scoped credential or bind a replacement process credential to an external channel; plaintext is returned once | News collector connection | operator |
| <code>agents channel collectors</code> | <code>—</code> | User or Secretary: list collector metadata without tokens or token hashes | News collector connection | operator |
| <code>agents channel collector-revoke</code> | <code>ID</code> | User or Secretary: revoke a news collector credential | News collector connection | operator |
| <code>agents channel storage</code> | <code>[--patch JSON]</code> | User or Secretary: configure server-owned channel content; unsaved Mac content stays in memory | Channel storage policy | operator |
| <code>agents channel storage-exchange</code> | <code>[--wait-ms N]</code> | Storage collector capability only: receive scoped channel storage operations | Storage transport | operator |
| <code>agents channel storage-result</code> | <code>--id ID [--result JSON --error TEXT]</code> | Storage collector capability only: complete an issued storage operation | Storage transport | operator |
| <code>agents channel subscription-status</code> | <code>[--channel ID]</code> | User or Secretary: read server-confirmed subscription application and connectivity | Subscription synchronization | operator |
| <code>agents channel collector-ack</code> | <code>--revision N</code> | Collector capability only: acknowledge a delivered configuration after the server scheduler applies it | Server subscription receipt | operator |
| <code>agents channel collector-config</code> | <code>[--since-revision N]</code> | Read authoritative collector targets; external access requires the dedicated channel capability | Collector protocol | operator |
| <code>agents channel media-put</code> | <code>--data JSON&#124;@file</code> | Upload a source-scoped image as an authorized publisher. Employee images belong to their own publication. | Channel publishing | chat |
| <code>agents channel publish</code> | <code>--data JSON&#124;@file</code> | Publish to the selected Aexus news source. Employees require write access and publish under their own identity. | Channel publishing | chat |
| <code>agents channel publish-batch</code> | <code>--data JSON&#124;@file</code> | External collector or user import only: batch-publish up to 100 source-scoped news items in a single transaction | Channel batch publishing | operator |
| <code>agents channel listSyntheses</code> | <code>POST_ID</code> | List persisted Bot syntheses for a channel post, newest first | Post syntheses | chat |
| <code>agents channel saveSynthesis</code> | <code>--data JSON&#124;@file</code> | Save or update an inline Bot synthesis for a channel post | Post syntheses | chat |
| <code>agents messenger sticker-list</code> | <code>[--pack NAME --query TEXT]</code> | List your local sticker packs, including static and animated images; no external service or inference. | Local stickers | operator |
| <code>agents messenger sticker-save</code> | <code>--name TEXT --pack NAME --image JSON</code> | User/Secretary imports a signature-checked PNG/JPEG/GIF/WebP up to 2 MiB into a local sticker pack. Same image and pack is idempotent; no message is sent. | Import local sticker | operator |
| <code>agents messenger sticker-image</code> | <code>ID</code> | Read one current local sticker image for the authenticated user; imported stickers do not grant filesystem access. | Sticker preview | operator |
| <code>agents messenger sticker-remove</code> | <code>--ids JSON</code> | Remove selected stickers from your library; previously shared group images remain independent and intact. | Remove local stickers | operator |
| <code>agents messenger profile</code> | <code>[--avatar ID&#124;null &#124; --image JSON&#124;@file]</code> | User or Secretary: upload a personal image, choose an avatar.list ID or reset with null; author identity stays unchanged | Your message avatar | operator |
| <code>agents messenger profile-image</code> | <code>--sha256 HASH</code> | User or Secretary: read the current personal avatar image at its exact saved revision | Your message avatar | operator |
| <code>agents messenger directory</code> | <code>[--type all&#124;local&#124;outsource&#124;private&#124;groups&#124;bot-channels&#124;channels&#124;telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit] [--query TEXT] [--folder ID] [--archived exclude&#124;only&#124;include] [--offset N] [--limit N]</code> | User or Secretary: query one category using folder ID from messenger.state.categories, or one type. No category means All. Archive filtering applies only to All; category queries include their archived conversations. No message bodies, read acknowledgements or execution. | Message category filtering | operator |
| <code>agents messenger social</code> | <code>[--platform telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit] [--include-disabled]</code> | User or Secretary: list each social element with stable source ID, parent channel, latest publication and per-source unread count; no reads acknowledged | Social category picker | operator |
| <code>agents messenger reorder</code> | <code>SCOPE --order JSON&#124;null [--expected-order JSON]</code> | User or Secretary: persist category or conversation positions in categories/news:categories/all/favorites/archive/news:all/news:favorites/news:archive/a type:* category ID/a custom folder ID; null restores automatic order, unrelated drafts and hidden positions remain unchanged | Message drag ordering | operator |
| <code>agents messenger media-open</code> | <code>CONVERSATION --path PATH</code> | User-only: open a client-scoped audio/video preview with a bounded lifetime; no inference | Media playback | operator |
| <code>agents messenger media-info</code> | <code>ID</code> | User-only: validate the owned media preview and file version | Media playback | operator |
| <code>agents messenger media-read</code> | <code>ID --offset N</code> | User-only: read at most 256 KiB from an owned media preview at a validated offset | Media playback | operator |
| <code>agents messenger media-close</code> | <code>ID</code> | User-only: release a media preview and stop future reads | Media playback | operator |
| <code>agents messenger gallery</code> | <code>[--conversation REF] [--anchor JSON] [--direction around&#124;before&#124;after&#124;first&#124;last] [--through JSON] [--query TEXT] [--author all&#124;you&#124;employee] [--order oldest&#124;newest] [--limit N]</code> | User or Secretary: page full public image history around stable source cursors, without reading image bytes or acknowledging messages | Historical image gallery | operator |
| <code>agents messenger upload-begin</code> | <code>CONVERSATION --name NAME --bytes N [--scope messages&#124;work]</code> | User-only: allocate a unique conversation attachment and begin a chunked upload | Message attachments | operator |
| <code>agents messenger reference</code> | <code>CONVERSATION MESSAGE_ID [--quote JSON] [--text-only]</code> | User-only: resolve a public cross-conversation reference without sending, opening an engine or acknowledging a message | Reply destination preview | operator |
| <code>agents messenger forward</code> | <code>--messages JSON --to REF --client-message-id ID [--comment TEXT] [--text-only] [--retry]</code> | User-only: deliberately forward selected public messages through existing Core send/queue paths, with durable retry protection | Message forwarding | operator |
| <code>agents messenger forward-draft</code> | <code>--data JSON&#124;null [--expected-client-message-id ID]</code> | User-only: retain or discard one forwarding setup; discarding never cancels accepted work | Resume forwarding | operator |
| <code>agents messenger forward-status</code> | <code>--client-message-id ID</code> | User-only: check a forwarding receipt without sending, reading sources or starting work | Forwarding result | operator |
| <code>agents messenger state</code> | <code>—</code> | User or Secretary: read conversation preferences, drafts and orders. categories projects permanent type:* filters plus editable custom mf_* categories; folders contains only custom records. Use category IDs for directory queries and reorder scopes. | Message organization | operator |
| <code>agents messenger folder-save</code> | <code>--name NAME --conversations JSON [--include local&#124;outsource&#124;private&#124;groups&#124;bot-channels&#124;channels&#124;telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit&#124;null] [--excluded JSON] [--scope bots&#124;channels] [--id ID] [--expected-revision N]</code> | User or Secretary: create or update a personal folder of private, group and channel conversations without moving their content | Conversation folders | operator |
| <code>agents messenger folder-delete</code> | <code>ID [--expected-revision N]</code> | User or Secretary: remove a personal conversation folder while retaining every conversation and message | Conversation folders | operator |
| <code>agents messenger conversation</code> | <code>--conversations JSON --patch JSON</code> | User or Secretary: pin, favorite, archive, mark unread or set local group notifications (all/direct/off) in one atomic update | Message list and bulk actions | operator |
| <code>agents messenger message</code> | <code>CONVERSATION [MESSAGE_ID &#124; --ids JSON] --patch JSON</code> | User or Secretary: save, pin, react to or hide an existing public message. Channel news accepts saved and personal reaction only; original content and platform reaction counts stay intact. | Message actions | operator |
| <code>agents messenger draft</code> | <code>CONVERSATION --data JSON [--scope messages&#124;work&#124;topic&#124;thread&#124;form --topic-id ID --thread-id ID --form-id ID]</code> | User or Secretary: persist a draft and its send identity, or conditionally clear the matching draft; scope work separates Agent workbench drafts; group topic/thread/form drafts retain their own contents. Never sends or opens an engine | Message and work composers | operator |
| <code>agents messenger search</code> | <code>[--conversation REF] [--query TEXT] [--filter all&#124;saved&#124;pinned&#124;media&#124;audio&#124;files&#124;links] [--author all&#124;you&#124;employee] [--offset N] [--limit N]</code> | User or Secretary: search full public histories and saved/media/link references without inference or read acknowledgements | Message search and shared content | operator |
| <code>agents assets browse</code> | <code>[--root ID --query TEXT --view Agents&#124;Messages&#124;Plan&#124;Reader&#124;Hosts --employee ID --conversation REF --host ID --kind TYPE --storage local&#124;remote&#124;cloud --sort name&#124;modified&#124;size --offset N --limit N --hidden]</code> | User-only: page real workspace shelves, one folder or recursive file/folder search with stable IDs and ownership; no implicit cloud download | File library | workspace |
| <code>agents assets info</code> | <code>ID</code> | User-only: explicitly inspect a file/folder physical path, storage host, metadata and logical ownership. Cloud-only items return metadata without downloading originals. | Get Info | workspace |
| <code>agents assets preview</code> | <code>ID</code> | User-only: derive bounded PDF/image/text covers with the built-in document preview renderer. Configured group storage may use disposable remote preview scratch space; other remote originals are not fetched. | Document cover | workspace |
| <code>agents assets naming</code> | <code>[--id PREVIEW_ID --apply]</code> | User-only: preview or apply English directory names across managed and externally bound workspaces, retaining identities and legacy references; selected group storage locations and their ancestors stay fixed | English folder names | operator |
| <code>agents assets tree</code> | <code>[--view Agents&#124;Messages&#124;Plan&#124;Reader&#124;Hosts] [--employee ID] [--conversation REF]</code> | User-only: read the fixed Agents, Messages, Plan, Reader and Hosts workspace tree | Files and assets | workspace |
| <code>agents assets children</code> | <code>ID [--hidden] [--offset N] [--limit N]</code> | User-only: lazily page one real directory and its direct nonempty-folder count | Files and assets tree | workspace |
| <code>agents assets search</code> | <code>[--query TEXT] [--root ID] [--offset N] [--limit N] [--hidden] [--refresh] [--view Agents&#124;Messages&#124;Plan&#124;Reader&#124;Hosts] [--employee ID] [--conversation REF] [--kind TYPE] [--storage local&#124;remote&#124;cloud] [--sort name&#124;modified&#124;size]</code> | User-only: page background-indexed files with their employee, group, channel, reader or host ownership | Asset list | workspace |
| <code>agents assets locate</code> | <code>ID</code> | User-only: resolve a current asset, its parent workspace and human-readable breadcrumbs without opening Finder or downloading cloud documents | Show in folder | workspace |
| <code>agents assets file</code> | <code>ID --operation list&#124;read&#124;image&#124;info&#124;chunk&#124;write&#124;mkdir&#124;move&#124;trash&#124;restore [--path PATH] [--to PATH] [--content TEXT] [--hash HASH] [--create] [--hidden] [--offset N] [--trash-id ID]</code> | User-only: use existing workspace operations without changing scope or member permissions | Asset file editor | workspace |
| <code>agents conversation workspace</code> | <code>CONVERSATION [--employee ID]</code> | Read shared content paths and file rights. Groups have no per-employee folders; joining never changes the employee execution workspace. User/Secretary administer without joining. | Group / channel workspace | chat |
| <code>agents conversation workspaces</code> | <code>[--employee ID]</code> | List shared conversation content locations; these are not employee execution workspaces or per-member group folders | Shared content locations | chat |
| <code>agents conversation file</code> | <code>CONVERSATION --operation list&#124;read&#124;image&#124;info&#124;chunk&#124;write&#124;mkdir&#124;move&#124;trash&#124;restore [--path PATH] [--to PATH] [--content TEXT] [--hash HASH] [--expected-version VERSION] [--create] [--hidden] [--offset N] [--id TRASH_ID]</code> | Group members have equal shared-file rights including root and peer folder contents. No per-employee group folder is allocated. Core metadata stays protected; legacy channel members write only their own named subtree. info returns an opaque version for upload updates. Group moves preserve published attachment references; expectedVersion protects a rename against concurrent changes. | Shared file browser | chat |
| <code>agents conversation copy</code> | <code>--from JSON --to JSON</code> | Copy shared files/folders between allowed shared locations and your personal workspace. Group shared content is equally writable by every member; source retained, destination never overwritten. Use conversation.upload with expectedVersion to replace an edited group file. | Shared workspace copy | chat |
| <code>agents conversation transfer</code> | <code>ID [--cancel]</code> | Read or cancel your shared-workspace copy; queued is not completed, and a restart does not replay copies | Shared workspace copy progress | chat |
| <code>agents chats board-engine-get</code> | <code>ID</code> | Read the one Board engine, revision, next triggers and recent runs | Board 引擎 · get | operator |
| <code>agents chats board-engine-preview</code> | <code>ID [--spec JSON] [--rule ID] [--input TEXT] [--event-id ID]</code> | Validate, resolve recipients and preview each step without sending | Board 引擎 · preview | operator |
| <code>agents chats board-engine-save</code> | <code>ID --spec JSON --expected-revision N</code> | Replace the Board engine atomically. Use revision 0 for first save. | Board 引擎 · save | operator |
| <code>agents chats board-engine-enable</code> | <code>ID --enabled true&#124;false --expected-revision N</code> | Enable or pause the engine. Pausing also cancels pending sends. | Board 引擎 · enable | operator |
| <code>agents chats board-engine-run</code> | <code>ID --rule ID --request-id KEY --expected-revision N [--input TEXT]</code> | Run a saved rule once with a deduplicated request key | Board 引擎 · run | operator |
| <code>agents chats board-engine-emit</code> | <code>ID --event NAME --event-id KEY [--input TEXT]</code> | Deliver a named signal to matching rules on this Board | Board 引擎 · emit | operator |
| <code>agents chats board-engine-stop</code> | <code>ID [--run-id ID]</code> | Cancel a specific run or all active and queued runs on this Board | Board 引擎 · stop | operator |
| <code>agents chats board-engine-history</code> | <code>ID [--run-id ID] [--limit N]</code> | Read execution receipts and Board turn IDs | Board 引擎 · history | operator |
| <code>agents chats board-engine-delete</code> | <code>ID --expected-revision N</code> | Remove only the Board engine and its receipt history | Board 引擎 · delete | operator |
| <code>agents chats workflow-list</code> | <code>—</code> | Read local workflows, prompts and most recent progress | 工作流与提示词 | operator |
| <code>agents chats workflow-preview</code> | <code>--spec JSON</code> | Preview each provider, mode, application and message without opening websites | 预览群发 | operator |
| <code>agents chats workflow-save</code> | <code>--spec JSON [--id ID --expected-revision N]</code> | Save a prompt or a workflow with per-provider modes and applications | 保存工作流或提示词 | operator |
| <code>agents chats workflow-delete</code> | <code>ID --expected-revision N</code> | Remove a saved item without deleting its chats | 删除工作流或提示词 | operator |
| <code>agents chats workflow-run</code> | <code>ID --expected-revision N</code> | Send serially to fresh chats. Stop on first failure. | 运行工作流 | operator |
| <code>agents chats workflow-stop</code> | <code>RUN_ID</code> | Stop the current workflow and cancel remaining sends | 停止工作流 | operator |
| <code>agents chats status</code> | <code>[--probe]</code> | User or Secretary: read Web AI relay mode, Chrome extension connection, port and provider status | Chats 中继状态 | operator |
| <code>agents chats connect</code> | <code>—</code> | User or Secretary: reconnect the installed Chrome relay in its existing profile | 连接 Chrome 中继 | operator |
| <code>agents chats sync</code> | <code>[--provider-id ID]</code> | User or Secretary: refresh Chrome login readiness and sidebar conversation metadata across providers | 同步 Chrome 登录态 | operator |
| <code>agents chats connect-devtools</code> | <code>[--port N]</code> | User or Secretary: legacy operation, use the in-app browser or extension | 连接 Chrome DevTools | operator |
| <code>agents chats providers</code> | <code>[--refresh]</code> | User or Secretary: list Web AI providers and readiness status | Web AI 服务列表 | operator |
| <code>agents chats list</code> | <code>[--provider-id ID]</code> | List Web AI conversations and linked Dot/Grok rooms visible to the caller. Employees see only authorized conversations. | Chats 角色列表 | chat |
| <code>agents chats get</code> | <code>ID</code> | Read a Web AI conversation. Employees receive metadata for a conversation with a read or send grant. | Chats 角色详情 | chat |
| <code>agents chats ax-status</code> | <code>[--request-access]</code> | User or Secretary: report availability of the legacy Mac Accessibility transport | Mac Accessibility mode | operator |
| <code>agents chats claude-accounts</code> | <code>—</code> | User or Secretary: list account IDs and labels offered by the local Claude portal | Claude 账号选择 | operator |
| <code>agents chats create</code> | <code>--name NAME --provider-id PROVIDER [--account-id ID] [--avatar ID &#124; --character NAME --avatar-style STYLE] [--color #RRGGBB] [--model M] [--effort E] [--mode MODE] [--tools JSON] [--connectors JSON] [--pinned true&#124;false] [--transport native_webview&#124;chrome_extension&#124;mac_ax] [--session-url URL]</code> | User or Secretary: create a 1:1 Web AI character bound to one provider session | 创建 Chats 角色 | operator |
| <code>agents chats update</code> | <code>ID [--name NAME] [--avatar ID &#124; --character NAME --avatar-style STYLE] [--color #RRGGBB] [--model M] [--effort E] [--mode MODE] [--tools JSON] [--connectors JSON] [--pinned true&#124;false] [--transport native_webview&#124;chrome_extension&#124;mac_ax]</code> | User or Secretary: update a Web AI character profile, preferred transport, model, effort, mode, tools or connectors | 编辑 Chats 角色 | operator |
| <code>agents chats delete</code> | <code>[ID] [--ids JSON&#124;@file]</code> | User or Secretary: remove local Web AI conversations without deleting anything on the provider website | 移除本地网页会话 | operator |
| <code>agents chats new-chat</code> | <code>ID [--keep-history]</code> | User or Secretary: start a fresh remote Web AI thread for this character | 新建 Chats 对话 | operator |
| <code>agents chats fork</code> | <code>ID [--round-id ID] [--name NAME] [--avatar ID &#124; --character NAME --avatar-style STYLE] [--color #RRGGBB]</code> | User or Secretary: fork a Web AI character up to a round into a brand-new independent cloned character | Fork 克隆角色 | operator |
| <code>agents chats browser-inspect</code> | <code>ID [--match TEXT]</code> | User or Secretary: inspect a managed Web AI tab’s composer and reply state without returning message bodies | Web AI relay diagnostics | operator |
| <code>agents chats composer-options</code> | <code>ID --trigger @&#124;/ [--query TEXT] [--refresh]</code> | User or Secretary: read cached native @ or slash choices, or refresh from the linked Web AI composer | Native apps and skills | operator |
| <code>agents chats group-save</code> | <code>--name NAME --members JSON [--id ID --expected-revision N]</code> | User or Secretary: create or edit a Web AI group with separate conversations for its members | Chats groups | operator |
| <code>agents chats group-delete</code> | <code>ID</code> | User or Secretary: delete a Web AI group and remove its hidden member sessions | 删除 Chats 群组 | operator |
| <code>agents chats group-send</code> | <code>ID [--prompt TEXT] [--attachments JSON] [--revision N] [--async]</code> | User or Secretary: send a user message to a Web AI group and stream its individual replies | Chats group composer | operator |
| <code>agents chats send</code> | <code>--characters JSON [--prompt TEXT] [--attachments JSON] [--skill-ids JSON] [--composer-selections JSON] [--new-chat] [--model M] [--effort E] [--mode MODE] [--tools JSON] [--connectors JSON] [--async]</code> | User or Secretary: send a prompt or attachments concurrently to one or more 1:1 Web AI characters (with optional @skills packed onto the wire) and stream outputs | 多角色并发发送 | operator |
| <code>agents chats follow</code> | <code>[RUN_ID] [--character ID]</code> | User or Secretary: stream live chats:stream events for an active run or character until completion | 跟踪 Chats 流式输出 | operator |
| <code>agents chats stop</code> | <code>[--run-id ID] [--character-id ID]</code> | User or Secretary: abort active Web AI generation and click remote Stop button when connected | 停止 Chats 生成 | operator |
| <code>agents chats access</code> | <code>ID [--grants JSON&#124;@file --expected-revision N]</code> | User or Secretary: list or replace the explicit read/send grants for one Web AI conversation | Chats authorization | operator |
| <code>agents chats history</code> | <code>ID [--limit N] [--before-round-id ROUND_ID]</code> | Read saved Web AI transcript rounds with cursor pagination. Employees require conversation access. | 读取 Chats 历史 | chat |
| <code>agents chats round</code> | <code>ID --round-id ROUND_ID</code> | Read one saved round in an authorized Web AI conversation | Chats transcript round | chat |
| <code>agents chats search</code> | <code>ID --query TEXT [--limit N --before-round-id ROUND_ID]</code> | Search saved prompts and replies in one authorized Web AI conversation; returns short excerpts and round IDs | Chats transcript search | chat |
| <code>agents chats attachment-read</code> | <code>ID --round-id ROUND_ID --attachment-id ID [--offset N --limit N]</code> | Read a bounded base64 chunk from an attachment in an authorized Web AI round | Chats attachment | chat |
| <code>agents chats reply-document</code> | <code>ID --round-id ROUND_ID --file-id FILE_ID</code> | User or Secretary: export a verified Grok document or retrieve an already saved reply file | 保存 Chats 回复文档 | operator |
| <code>agents chats request</code> | <code>ID --prompt TEXT --client-request-id KEY [--skill-ids JSON]</code> | Submit one text prompt (with optional reusable @skills) in a Web AI conversation with a send grant. Poll request-status; reuse the same key on retries. | Delegated Chats request | chat |
| <code>agents chats request-status</code> | <code>ID --client-request-id KEY [--wait-seconds N]</code> | Read the current state and saved reply of the caller’s own delegated Web AI request | Delegated Chats receipt | chat |
| <code>agents chats request-cancel</code> | <code>ID --client-request-id KEY</code> | Cancel the caller’s own active delegated Web AI request with a send grant | Cancel delegated Chats request | chat |
| <code>agents chats models</code> | <code>[--provider-id ID] [--character-id ID] [--refresh]</code> | User or Secretary: discover available models on a Web AI provider or character tab | 读取 Web AI 模型列表 | operator |
| <code>agents chats model-set</code> | <code>CHARACTER_ID MODEL</code> | User or Secretary: switch active model on a Web AI character tab and persist selection | 切换 Web AI 模型 | operator |
| <code>agents chats effort-set</code> | <code>CHARACTER_ID EFFORT</code> | User or Secretary: switch active thinking/reasoning effort level on a Web AI character tab and persist selection | 切换 Web AI 思考强度 | operator |
| <code>agents chats tool-toggle</code> | <code>CHARACTER_ID TOOL [--enabled true&#124;false]</code> | User or Secretary: toggle a web-native AI tool/mode (think, web_search, deep_research, image, canvas, temp_chat) | 切换 Web AI 工具开关 | operator |
| <code>agents chats chrome-sessions</code> | <code>PROVIDER_ID [--refresh] [--query TEXT] [--limit N --offset N]</code> | User or Secretary: list searchable conversation entries visible in a signed-in provider sidebar | Chrome 历史会话列表 | operator |
| <code>agents chats chrome-history</code> | <code>PROVIDER_ID [--url URL &#124; --title TEXT &#124; --character-id ID] [--limit N --before N]</code> | User or Secretary: read messages visible in one Chrome conversation without importing or sending | 读取 Chrome 会话 | operator |
| <code>agents chats chrome-open</code> | <code>PROVIDER_ID [--url URL] [--title TITLE] [--character-id ID] [--name NAME] [--avatar ID &#124; --character NAME --avatar-style STYLE]</code> | User or Secretary: open and import a Chrome sidebar conversation into a 1:1 Web AI character | 导入 Chrome 会话 | operator |
| <code>agents chats attachment-upload</code> | <code>[--name NAME] [--data-base64 B64 &#124; --path PATH] [--mime-type MIME]</code> | User or Secretary: stage an attachment in APP_HOME/chats-web/attachments for Web AI prompt upload | 上传 Chats 附件 | operator |
| <code>agents chats attachment-read-stored</code> | <code>STORED_NAME</code> | User or Secretary: read a locally staged Chats attachment by storedName for Desktop rendering | 读取本地暂存附件 | operator |
| <code>agents chats clipboard-image</code> | <code>—</code> | User or Secretary: read an image or copied image file from the native OS clipboard | 读取剪贴板图片 | operator |
| <code>agents chats confirm-research</code> | <code>CHARACTER_ID</code> | User or Secretary: confirm an awaiting Deep Research plan on a Web AI character tab and stream progress | 确认并开始深度研究 | operator |
| <code>agents chats round-action</code> | <code>CHARACTER_ID --round-id ROUND_ID --action-id ACTION_ID [--label TEXT]</code> | User or Secretary: trigger an interactive choice, approval, or confirmation button returned in a Web AI reply | 触发回复交互按钮 | operator |
| <code>agents chats attachment-to-bot</code> | <code>ATTACHMENT_ID GROUP_ID</code> | User or Secretary: copy a staged Chats attachment to a linked Cloud Bot conversation for sending | Board 发送附件 | operator |
| <code>agents chats auth-status</code> | <code>[--provider-id ID] [--refresh]</code> | User or Secretary: inspect native in-app WebView authentication readiness across providers without sending | 原生登录状态 | operator |
| <code>agents chats auth-open</code> | <code>PROVIDER_ID [--url URL]</code> | User or Secretary: open the native in-app sign-in window for a Web AI provider in its isolated Electron partition | 原生登录窗口 | operator |
| <code>agents chats sync-chrome-auth</code> | <code>[--provider-id ID]</code> | User or Secretary: refresh web connection status without transferring browser credentials | 刷新网页连接状态 | operator |
| <code>agents chats webview-attach</code> | <code>--target web&#124;bot --id ID [--provider-id PROVIDER] [--url URL] [--bounds JSON]</code> | User or Secretary: attach the live embedded Electron WebView for a Chats conversation or Cloud Bot into the main window | 嵌入官方网页端 | operator |
| <code>agents chats webview-bounds</code> | <code>--x N --y N --width N --height N</code> | User or Secretary: update the layout rectangle of the currently attached embedded WebView | 同步网页视图尺寸 | operator |
| <code>agents chats webview-detach</code> | <code>[--key KEY]</code> | User or Secretary: detach the embedded WebView from the main window while keeping its live session warm | 切回原生界面 | operator |
| <code>agents chats webview-navigate</code> | <code>--url URL [--key KEY]</code> | User or Secretary: navigate an active or keyed embedded WebView to a verified provider URL | 网页视图跳转 | operator |
| <code>agents chats protocol-status</code> | <code>[--provider-id ID] [--character-id ID]</code> | User or Secretary: inspect native protocol transport health, auth state, capabilities and recent sanitized request metrics | 协议引擎诊断 | operator |
| <code>agents chats mode-set</code> | <code>CHARACTER_ID MODE</code> | User or Secretary: switch and persist the provider-specific mode (e.g. task, deep_research, think, default) on a character | 切换对话模式 | operator |
| <code>agents chats connectors</code> | <code>[--provider-id ID] [--character-id ID] [--refresh]</code> | User or Secretary: list available MCP connectors and plugins (including djf-mac and djf-GPU) for a provider or character | 连接器与插件列表 | operator |
| <code>agents chats connector-toggle</code> | <code>CHARACTER_ID CONNECTOR [--enabled true&#124;false]</code> | User or Secretary: toggle and persist a connector or plugin (e.g. djf-mac, djf-GPU) on a Chats character | 切换连接器开关 | operator |
| <code>agents chats remote-sessions</code> | <code>PROVIDER_ID [--refresh] [--query TEXT] [--limit N --offset N]</code> | User or Secretary: list remote conversation entries via the native protocol engine or active relay | 远端历史会话列表 | operator |
| <code>agents chats remote-history</code> | <code>PROVIDER_ID [--url URL &#124; --title TEXT &#124; --remote-id ID &#124; --character-id ID] [--limit N --before N]</code> | User or Secretary: read messages from a remote provider conversation via the native protocol engine or active relay | 读取远端会话历史 | operator |
| <code>agents chats remote-open</code> | <code>PROVIDER_ID [--url URL] [--title TITLE] [--remote-id ID] [--character-id ID] [--name NAME] [--avatar ID &#124; --character NAME --avatar-style STYLE]</code> | User or Secretary: open and import a remote provider conversation into a 1:1 Web AI character | 导入远端会话 | operator |
| <code>agents chats remote-open-batch</code> | <code>[--items JSON&#124;@file] [--urls JSON&#124;@file]</code> | User or Secretary: batch-import multiple remote conversations across one or multiple LLM providers in one call | 批量跨平台导入远端会话 | operator |
| <code>agents chats board-list</code> | <code>—</code> | List Multi-AI Boards visible to the caller. Employees see only Boards with an explicit board-access grant (separate from 1:1 session grants). | Board 列表 | chat |
| <code>agents chats board-get</code> | <code>ID</code> | Read one Multi-AI Board. Employees require an explicit read or send board-access grant on this Board. | Board 详情 | chat |
| <code>agents chats board-save</code> | <code>--name NAME [--id ID --expected-revision N] [--default-slots JSON] [--fresh-per-send true&#124;false] [--targets JSON] [--muted JSON] [--description TEXT] [--icon ICON] [--accent ACCENT] [--columns auto&#124;1&#124;2&#124;3] [--system-prefix TEXT] [--pinned true&#124;false]</code> | User or Secretary: create or update a Multi-AI Board definition, its fresh-spawn defaultSlots config, and its member targets | 新建或编辑 Board | operator |
| <code>agents chats board-delete</code> | <code>ID</code> | User or Secretary: delete a Multi-AI Board and its Board history/grants without deleting underlying 1:1 sessions | 删除 Board | operator |
| <code>agents chats board-member-add</code> | <code>ID --targets JSON [--expected-revision N]</code> | User or Secretary: add one or more web:<id> or bot:<id> sessions to an existing Multi-AI Board | 添加 Board 成员 | operator |
| <code>agents chats board-member-remove</code> | <code>ID --targets JSON [--expected-revision N]</code> | User or Secretary: remove one or more web:<id> or bot:<id> sessions from a Multi-AI Board without deleting the sessions themselves | 移除 Board 成员 | operator |
| <code>agents chats board-access</code> | <code>ID [--grants JSON&#124;@file --expected-revision N]</code> | User or Secretary: list or replace independent read/send employee grants for one Multi-AI Board (strictly isolated from 1:1 session and private employee grants) | Board 员工授权 | operator |
| <code>agents chats board-send</code> | <code>ID [--prompt TEXT] [--attachments JSON] [--skill-ids JSON] [--composer-selections JSON] [--targets JSON] [--spawn-fresh true&#124;false] [--use-prefix true&#124;false] [--async]</code> | User or Secretary: broadcast a prompt or attachments (with optional @skills / native @ selections) to all enabled targets of a Multi-AI Board (auto-spawning from defaultSlots when fresh or unspawned); same-vendor submissions strictly obey the >=500ms (±10ms) safety lock | Board 广播发送 | operator |
| <code>agents chats board-quick-send</code> | <code>--slots JSON&#124;@file [--board-id ID] [--board-name NAME] [--prompt TEXT] [--attachments JSON] [--skill-ids JSON] [--composer-selections JSON] [--replace-targets true&#124;false] [--include-existing true&#124;false] [--use-prefix true&#124;false] [--async]</code> | User or Secretary: auto-spawn fresh Web AI sessions across any providers, cloud-native modes (e.g. Gemini Chat/Work, Grok Chat/Builder, ChatGPT Chat/Extra High), and counts, attach them to a Multi-AI Board, and broadcast in one step with a strict >=500ms (±10ms) same-vendor pacing guarantee | Board 一键自动建会话并群发 | operator |
| <code>agents chats board-stop</code> | <code>ID [--turn-id TURN_ID] [--target-key KEY]</code> | User or Secretary: stop active generations across a Multi-AI Board (or one specific turn/target) | 停止 Board 生成 | operator |
| <code>agents chats board-history</code> | <code>ID [--limit N] [--before-turn-id TURN_ID]</code> | Read saved Multi-AI Board turns with cursor pagination. Employees require an explicit board-access grant on this Board. | 读取 Board 历史 | chat |
| <code>agents chats board-turn</code> | <code>ID --turn-id TURN_ID</code> | Read one saved Multi-AI Board turn and its per-target replies. Employees require an explicit board-access grant. | 读取 Board 单轮记录 | chat |
| <code>agents chats board-turn-save</code> | <code>ID --turn-id TURN_ID [--prompt TEXT] [--wire-prompt TEXT] [--turn-kind broadcast&#124;critique&#124;peer-review] [--quoted-ref JSON] [--winner-key KEY&#124;null] [--applied-prefix TEXT] [--skills JSON] [--target-keys JSON] [--results JSON] [--created-at MS]</code> | User or Secretary: upsert a Multi-AI Board turn snapshot or winner pick into Core history and broadcast live sync to all connected clients | 保存并同步 Board 单轮状态 | operator |
| <code>agents chats board-clear-history</code> | <code>ID [--turn-id TURN_ID]</code> | User or Secretary: clear all turns or remove one turn from a Multi-AI Board history | 清空 Board 历史 | operator |
| <code>agents chats board-synthesize</code> | <code>ID --turn-id TURN_ID --synthesizer-id CHARACTER_ID [--mode compare&#124;best&#124;code_review&#124;custom] [--custom-prompt TEXT] [--async]</code> | User or Secretary: synthesize all completed replies of a Multi-AI Board turn using a chosen Web AI character | Board 综合对比裁决 | operator |
| <code>agents chats board-request</code> | <code>ID --prompt TEXT --client-request-id KEY [--targets JSON] [--skill-ids JSON]</code> | Submit one text broadcast (with optional reusable @skills) to a Multi-AI Board with an explicit board-access send grant (does not grant access to individual 1:1 sessions or private employees). | 员工委派 Board 发送 | chat |
| <code>agents chats board-request-status</code> | <code>ID --client-request-id KEY [--wait-seconds N]</code> | Read the current state and per-target replies of the caller’s own delegated Multi-AI Board request | 员工委派 Board 回执 | chat |
| <code>agents chats board-request-cancel</code> | <code>ID --client-request-id KEY</code> | Cancel the caller’s own active delegated Multi-AI Board request with a send grant | 取消委派 Board 请求 | chat |
| <code>agents chats regenerate</code> | <code>ID [--round-id ROUND_ID] [--async]</code> | User or Secretary: regenerate the latest or specified round on a Web AI character | 重新生成回复 | operator |
| <code>agents chats round-edit</code> | <code>ID --round-id ROUND_ID --prompt TEXT [--async]</code> | User or Secretary: edit a previous user prompt on a Web AI character and re-run from that point | 编辑并重发消息 | operator |
| <code>agents chats pin</code> | <code>ID [--pinned true&#124;false]</code> | User or Secretary: pin or unpin a Web AI character in the Chats sidebar | 置顶 Chats 会话 | operator |
| <code>agents chats provider-modes</code> | <code>[--provider-id ID]</code> | List cloud-native modes supported by each Web AI provider (e.g. Gemini Chat vs Work/Task, Grok Chat vs Builder/Think/DeepSearch, ChatGPT Chat/Deep Research/Canvas) and same-vendor pacing policy | 查询平台云原生模式 | chat |
| <code>agents chats skill-list</code> | <code>[--query TEXT] [--category TEXT]</code> | List local reusable Aexus @Skills available for Web AI chats, Multi-AI Boards, and Cloud Bots | 本地技能列表 | chat |
| <code>agents chats skill-get</code> | <code>ID_OR_SLUG</code> | Read one local reusable Aexus @Skill by ID or @slug handle | 读取本地技能详情 | chat |
| <code>agents chats skill-save</code> | <code>--slug SLUG --name NAME --instructions TEXT [--id ID --expected-revision N] [--description TEXT] [--icon ICON] [--accent ACCENT] [--category TEXT] [--pinned true&#124;false]</code> | User or Secretary: create or update a local reusable Aexus @Skill that packages into wire text on send while displaying as a native skill pill in UI | 新建或编辑本地技能 | operator |
| <code>agents chats skill-delete</code> | <code>ID_OR_SLUG</code> | User or Secretary: delete a local reusable Aexus @Skill (historical rounds retain their skill snapshots) | 删除本地技能 | operator |
| <code>agents chats category-list</code> | <code>[--scope all&#124;web&#124;dot-grok&#124;board]</code> | User or Secretary: list unified Chats categories (editable built-in Web AI and Board presets plus manual custom categories) | Chats 分类列表 | operator |
| <code>agents chats category-save</code> | <code>--name NAME [--scope all&#124;web&#124;dot-grok&#124;board] [--members JSON] [--include web&#124;dot-grok&#124;board&#124;null] [--excluded JSON] [--id ID] [--expected-revision N]</code> | User or Secretary: create or update a unified Chats category (including editable built-in type:web and type:board categories) | 新建或编辑 Chats 分类 | operator |
| <code>agents chats category-delete</code> | <code>ID [--scope all&#124;web&#124;dot-grok&#124;board]</code> | User or Secretary: delete a custom Chats category without deleting any underlying conversations, bots, or boards | 删除 Chats 分类 | operator |
| <code>agents chats category-assign</code> | <code>--member-id ID --category-ids JSON [--scope all&#124;web&#124;dot-grok&#124;board] [--member-kind web&#124;dot-grok&#124;board]</code> | User or Secretary: set category membership for one Web AI conversation/group, Cloud Bot, or Board across unified categories | 调整 Chats 条目分类 | operator |
| <code>agents conversation file-open</code> | <code>CONVERSATION --path PATH --version VERSION</code> | User or Secretary: open the exact version of a shared group PDF in the built-in Library viewer. Returns document metadata without a copy or public URL. | Shared file viewer | operator |
| <code>agents conversation files</code> | <code>CONVERSATION [--state active&#124;trash --query TEXT --author all&#124;you&#124;employee --sort newest&#124;name&#124;size --offset N --limit N]</code> | List shared group files and images, including completed uploads, legacy attachments and recoverable trash. Message references and sender provenance are present when published; no download or read receipt. Native Bot files are read-only. | Group shared files | chat |
| <code>agents conversation file-trash</code> | <code>CONVERSATION --files JSON</code> | Current group members have equal content rights: move 1–100 published files to recoverable trash with expected versions; all preflight checks pass before any move. Same-version retries return existing trash receipts. | Delete shared files | chat |
| <code>agents conversation file-restore</code> | <code>CONVERSATION --files JSON</code> | Restore published group files by path and trash ID, rechecking membership and refusing to overwrite a new file at the original path. Restore receipts make unchanged retries safe. | Restore shared files | chat |
| <code>agents workspace pdf</code> | <code>PATH --employee ID [--operation info&#124;text&#124;page&#124;render --page N --limit N --width PX --to RELATIVE.png --expected-version VERSION --password PASSWORD]</code> | Read a PDF in an authorized employee workspace; page returns real PNG pixels to native tools, render writes an original page image back to that same workspace without overwriting. Text is paged with nextPage; scanned pages need image reading. Uses the built-in Aexus Study PDF renderer, preserving the PDF and library state. | Read and share document pages | workspace |
| <code>agents conversation member</code> | <code>CONVERSATION --employee ID --action add&#124;remove --expected-revision N</code> | Owner/Admin adds an Agent as Member or removes membership without deleting the employee or files; transfer Owner first | Conversation members | chat |
| <code>agents conversation audit</code> | <code>CONVERSATION [--before ID --limit N]</code> | Owner/Admin reads paged governance events with the actual actor, action and time; no private model traces | Conversation audit history | chat |
| <code>agents conversation policy</code> | <code>CONVERSATION</code> | Read independent Owner/Admin/Member offices, moderation state and allowed actions; Aexus rank grants no conversation office | Conversation administration | chat |
| <code>agents conversation role</code> | <code>CONVERSATION --employee ID --role owner&#124;admin&#124;member --expected-revision N</code> | Owner/Admin may appoint or revoke Admins; only Owner transfers ownership. Member demotes an Admin without removing membership; use conversation.member to remove. Group-only: channels have no member offices. | Conversation roles | chat |
| <code>agents conversation mute</code> | <code>CONVERSATION --member ID&#124;all --muted true&#124;false [--duration-seconds N] --expected-revision N</code> | Owner/Admin changes public posting restrictions; all restricts Member posting in groups. Channels do not support moderation. Never changes Aexus work permissions. | Conversation moderation | chat |
| <code>agents conversation silence</code> | <code>CONVERSATION --silent true&#124;false --expected-revision N</code> | Owner/Admin enables quiet conversation notices: messages remain in history, but no notice attention banner is raised; not member posting mute | Quiet notices | chat |
| <code>agents conversation notice-list</code> | <code>CONVERSATION [--offset N --limit N]</code> | Owner/Admin lists independent static notifications; these IDs never belong to Plan | Conversation notifications | chat |
| <code>agents conversation notice-get</code> | <code>CONVERSATION --id ID</code> | Read one notification rule, saved text, publishing identity and next occurrence; no model work | Notification details | chat |
| <code>agents conversation notice-create</code> | <code>CONVERSATION --spec JSON&#124;@file --client-request-id ID</code> | Owner/Admin creates an idempotent static notice. Required spec: name, text, publisherId, rule, enabled. Once/interval/weekly (all days=daily), independent of Plan. | New notification | chat |
| <code>agents conversation notice-update</code> | <code>CONVERSATION --id ID --patch JSON&#124;@file --expected-revision N</code> | Edit text/rule/publisher or pause/resume with enabled. Rechecks conversation authority; no Plan or employee queue edits. | Edit or pause notification | chat |
| <code>agents conversation notice-delete</code> | <code>CONVERSATION --id ID --expected-revision N</code> | Remove an independent notification and cancel pending occurrences; published messages and audit history remain | Delete notification | chat |
| <code>agents conversation notice-preview</code> | <code>CONVERSATION --rule JSON&#124;@file [--from ISO]</code> | Read the next five notice occurrences in the stated timezone. No notification, agent or Plan task is created. | Notification preview | chat |
| <code>agents conversation notice-history</code> | <code>CONVERSATION [--id ID --limit N --offset N]</code> | Read bounded static notice publication/skipped/cancelled history, including removed notices; no model logs or Plan history | Notification history | chat |
| <code>agents chat message-trash</code> | <code>ID --messages JSON</code> | Remove 1–200 group messages for everyone using edit revisions. Authors remove their own; Owner/Admin may remove any. Recoverable, no user files or native tasks deleted. | Remove group messages | chat |
| <code>agents chat message-restore</code> | <code>ID --messages JSON</code> | Restore recoverable messages by tombstone revision, rechecking current creator/Admin authority. Does not replay deliveries. | Restore group messages | chat |
| <code>agents chat trash</code> | <code>ID [--before N --limit N]</code> | Read recoverable removed-message metadata permitted to your current identity; original files and native history stay intact. | Removed group messages | chat |
| <code>agents chat clear-history</code> | <code>ID --through N --confirm [--topic-id ID]</code> | Owner/Admin removes messages through the captured sequence, optionally in one topic. New arrivals remain. Recoverable; running employee work is not cancelled. | Clear group history | chat |
| <code>agents chat export</code> | <code>ID [--before N --limit N --topic-id ID]</code> | Export a page of published group content and attachment references. No private votes, native history, credentials or read acknowledgment. Protected groups reject exports. | Export group history | chat |
| <code>agents chat invites</code> | <code>ID</code> | Owner/Admin lists local authenticated invite codes and their expiry, approval and use counts. Codes never grant a Core identity or Aexus authority. | Group invitations | chat |
| <code>agents chat invite-create</code> | <code>ID --name TEXT --client-request-id KEY [--expires-at ISO --use-limit N --approval true&#124;false]</code> | Create a revocable local invite for already authenticated employees. Stable retries return the same invitation; never creates a public unauthenticated link. | New group invitation | chat |
| <code>agents chat invite-revoke</code> | <code>ID --invite-id ID</code> | Owner/Admin revokes an invitation immediately, including pending approvals using that code. | Revoke invitation | chat |
| <code>agents chat join</code> | <code>ID --code TEXT [--employee ID]</code> | Redeem a local invite as your authenticated Agent identity; user/Secretary may select an existing employee. Approval requests persist. Banned or expired invitations cannot add members. | Join group | chat |
| <code>agents chat join-requests</code> | <code>ID</code> | Owner/Admin lists persistent local join requests and current invitation status. | Join requests | chat |
| <code>agents chat join-decide</code> | <code>ID --request-id ID --approve true&#124;false --expected-revision N</code> | Owner/Admin approves or declines one request after rechecking current employee, ban, invitation, expiry and capacity. Equal decisions are idempotent. | Review join request | chat |
| <code>agents chat ban</code> | <code>ID --employee ID --banned true&#124;false</code> | Owner/Admin bans or unbans an employee in this group. Ban removes membership and prevents reinvitation; unban does not silently rejoin. Owner must be transferred first. | Group bans | chat |
| <code>agents chat react</code> | <code>ID --message-id ID --emoji TEXT --selected true&#124;false</code> | Set or remove one of your group message reactions. Uses actual caller identity; up to three selections per member, no impersonation. | Group reactions | chat |
| <code>agents chat pin</code> | <code>ID --message-id ID --pinned true&#124;false</code> | Owner/Admin or members with pin permission pin a published message for the whole group. Several pins are supported; message removal preserves recovery. | Group pins | chat |
| <code>agents chat thread</code> | <code>ID --message-id ID [--before N --limit N]</code> | Read a real group reply thread and root, including nested replies, without marking other messages read. | Message thread | chat |
| <code>agents chat details</code> | <code>ID</code> | Read group identity, description, appearance, member rights and collaboration counts. A color or member tag grants no authority. | Group overview | chat |
| <code>agents chat details-update</code> | <code>ID --patch JSON --expected-revision N [--apply-to-existing true&#124;false]</code> | Owner/Admin updates group settings. User or Secretary sets advanced visibility of newly published messages, or passes applyToExisting:true with messagePolicy.employeeMessages to update historical employee messages. | Group settings | chat |
| <code>agents chat member-tag</code> | <code>ID --tag TEXT [--employee ID]</code> | Set your own group tag; Owner/Admin may edit another member tag. Labels never change roles. | Member tag | chat |
| <code>agents chat topic-list</code> | <code>ID [--include-archived]</code> | List topics and message counts; General preserves pre-topic history. | Group topics | chat |
| <code>agents chat topic-create</code> | <code>ID --name NAME --client-request-id KEY [--icon TEXT --color COLOR]</code> | Create a topic with a stable retry identity under current group permissions; launches no employee work. | New topic | chat |
| <code>agents chat topic-update</code> | <code>ID --topic-id ID --patch JSON --expected-revision N</code> | Owner/Admin edits, pins, closes or archives a topic without removing messages. General cannot be archived. | Topic settings | chat |
| <code>agents chat poll-create</code> | <code>ID --spec JSON --client-request-id KEY [--topic-id ID]</code> | Publish a durable poll/quiz as the real caller. Multiple choice, anonymous votes, revoting, added answers, closing time and hidden results. | Create poll | chat |
| <code>agents chat poll-get</code> | <code>ID --poll-id ID</code> | Read results and your selections; anonymous voter identities and unrevealed quiz answers stay private. | Poll results | chat |
| <code>agents chat poll-vote</code> | <code>ID --poll-id ID --options JSON</code> | Cast or withdraw your own vote as a current member. Equal votes are idempotent; cannot impersonate the user. | Vote | chat |
| <code>agents chat poll-close</code> | <code>ID --poll-id ID --expected-revision N</code> | Creator or Owner/Admin closes voting without deleting results. | Close poll | chat |
| <code>agents chat poll-option</code> | <code>ID --poll-id ID --label TEXT</code> | Add an answer when open answers are enabled; quiz solutions stay fixed. | Add poll option | chat |
| <code>agents chat checklist-create</code> | <code>ID --title TEXT --items JSON --client-request-id KEY [--topic-id ID --allow-add true&#124;false --allow-complete true&#124;false]</code> | Publish a checklist without completing any Mission. Assignees must be current members. | Create checklist | chat |
| <code>agents chat checklist-get</code> | <code>ID --checklist-id ID</code> | Read items, completion actors and revision. | Checklist | chat |
| <code>agents chat checklist-check</code> | <code>ID --checklist-id ID --item-id ID --done true&#124;false</code> | Complete or reopen one item under the current policy. Equal states are idempotent; no model call. | Checklist completion | chat |
| <code>agents chat checklist-edit</code> | <code>ID --checklist-id ID --items JSON --expected-revision N [--title TEXT]</code> | Creator/Owner/Admin edits a checklist; permitted members may append items. Stable item IDs preserve completion. | Edit checklist | chat |
| <code>agents conversation upload</code> | <code>--conversation group:ID --from JSON --path FILE --client-request-id KEY [--expected-version VERSION]</code> | Copy an own Aexus-workspace file into the group shared folder. All members have equal file rights. New files never overwrite; replacing requires the exact version returned by conversation.file info. Returns an async receipt, no automatic group speech. | Upload edited shared file | chat |
| <code>agents conversation upload-status</code> | <code>ID [--cancel]</code> | Read or cancel an uploaded shared-file copy. Only completed means committed; restart never replays. User/Secretary may manage receipts; other employees use their own and current group membership. | Shared upload progress | chat |
| <code>agents workspace catalog</code> | <code>[--employee ID&#124;self]</code> | Return the employee’s assigned centralized or cloud execution workspace, exact host and file API. Joining conversations does not create additional workspaces or change cwd. | Employee workspace selector | chat |
| <code>agents conversation entry</code> | <code>CONVERSATION --id ENTRY_ID</code> | Read a complete published private/group/channel entry, links, replies, media and downloadable file descriptors. Private read scope or current group/channel access required; shared attachments include the current version. | Published content and files | chat |
| <code>agents conversation download</code> | <code>CONVERSATION --entry-id ID --attachment-id ID --client-request-id KEY [--workspace WORKSPACE_ID --employee ID --path DIR --name FILENAME]</code> | Copy one published private/group/channel attachment into your own Aexus execution workspace by default. Optional workspace ID must refer to that same assigned execution workspace. Streams with size/version/integrity checks; sources retained and existing destinations never overwritten. | Download to employee workspace | chat |
| <code>agents conversation download-local</code> | <code>CONVERSATION --entry-id ID --attachment-id ID --path ABSOLUTE_FILE [--overwrite]</code> | User/Secretary: stream a published private/group/channel file or image to an explicitly chosen Mac/Core-host file path. No implicit overwrite and no large renderer Blob. | Save attachment to chosen Mac path | chat |
| <code>agents conversation download-status</code> | <code>ID [--cancel]</code> | Read your attachment copy progress, final path or failure; cancel affects only your copy. Restart never blindly replays interrupted downloads. | Attachment copy progress | chat |
| <code>agents channel post-trigger-list</code> | <code>CHANNEL_ID</code> | Read per-Agent post-count rules and progress. Owner/Admin sees all; Members see their own rule. Independent of Plan and static timed notices. | Channel post-count rules | chat |
| <code>agents channel post-trigger-set</code> | <code>CHANNEL_ID --employee ID --every-posts N --prompt TEXT --enabled true&#124;false --expected-revision N</code> | Retired: channels are read-only feeds; employees explicitly use channel.fetch-text, channel.fetch-images or channel.search. Old rule records remain. | Per-Agent post-count editor | chat |
| <code>agents channel post-trigger-remove</code> | <code>CHANNEL_ID --employee ID --expected-revision N</code> | Retired: channel count-rule writes are disabled and old active rules are paused; retained rule/history reads remain available. | Remove post-count rule | chat |
| <code>agents channel post-trigger-history</code> | <code>CHANNEL_ID [--employee ID --offset N --limit N]</code> | Read counted batches and actual queued/running/completed/failed states, exact batch IDs and message references. Never reports a queued task as a completed summary. | Channel batch history | chat |
| <code>agents channel post-trigger-batch</code> | <code>CHANNEL_ID --batch-id ID [--offset N --limit N]</code> | Read the exact counted batch with paged complete posts and explicit unavailable entries; no approximate latest-N window, model call or user-read acknowledgment | Batch source posts | chat |
| <code>agents card profile</code> | <code>ID [--offset N] [--limit N]</code> | Read employee identity, authorized memberships and named workspaces without opening an engine or changing read receipts | Employee profile | employee.read |
| <code>agents view list</code> | <code>—</code> | List application views and their shared data contracts | Shared views / group conversations | operator |
| <code>agents hub search</code> | <code>QUERY [--scope all&#124;messages&#124;channels&#124;library] [--limit N]</code> | Cross-domain instant search across Bots messages, News channels, and Library index | Global command palette (⌘K) | operator |
| <code>agents view select</code> | <code>chats&#124;library&#124;messages&#124;news [--subpage web&#124;board&#124;dot-grok] [--section overview&#124;files&#124;search&#124;hosts]</code> | Switch between Chats, Bots and Channels. Library is available in Settings. | Main views | operator |
| <code>agents chat list</code> | <code>[--kind group&#124;channel]</code> | List groups and Bots channels for the current authenticated member | Shared views / group & channel conversations | chat |
| <code>agents chat create</code> | <code>--name NAME [--kind group&#124;channel] [--members JSON] [--owner-id ID] [--storage JSON] [--host HOST_ID] [--storage-dir PATH] [--folder-name SLUG] [--client-request-id ID]</code> | Create a group or Bots broadcast channel (kind=channel isolates employee posts from peer employees, decoupled from News) with an Agent Owner. Defaults to a clean ASCII English folder under <workspacesRoot>/<groups|bot-channels>/<slug>; User/Secretary can choose local or registered-host storage via --storage or --host/--storage-dir/--folder-name; employees keep their centralized cwd. Stable clientRequestId retries the same caller-owned creation | Shared views / group & channel conversations | chat |
| <code>agents chat update</code> | <code>ID (--patch JSON&#124;@file &#124; [--name NAME] [--members JSON&#124;@file]) [--expected-revision N]</code> | Conversation Owner/Admin: edit group name and membership; Aexus role does not confer access | Shared views / group conversations | chat |
| <code>agents chat delete</code> | <code>ID</code> | Conversation Owner (or the human user) removes a group; Admin cannot dissolve it; employees and private history are retained | Shared views / group conversations | chat |
| <code>agents chat mute</code> | <code>ID --member EMPLOYEE_ID&#124;all [--for SECONDS &#124; --off]</code> | Conversation Owner/Admin: mute visible posts; Aexus rank grants no moderation; reading and work remain available | Group member moderation | chat |
| <code>agents chat get</code> | <code>ID</code> | Read group metadata and member identities | Shared views / group conversations | chat |
| <code>agents chat history</code> | <code>ID [--before SEQUENCE &#124; --around MESSAGE_ID] [--topic-id ID --limit 50]</code> | Read published group messages with pagination | Shared views / group conversations | chat |
| <code>agents chat search</code> | <code>ID [--query TEXT] [--author-id ID] [--has-media any&#124;image&#124;file] [--topic-id ID] [--before SEQUENCE] [--limit 30]</code> | Search visible published messages, attachment names and visual cards inside one group or Bot channel; strictly honors membership and message visibility. | Shared views / group search | chat |
| <code>agents chat retry</code> | <code>ID --message MESSAGE_ID [--members JSON]</code> | User/Secretary: retry only failed undelivered original recipients; no republishing, no completed/started task replay. Original content and sender remain; retry actor is reauthorized at dispatch | Message delivery recovery | operator |
| <code>agents chat steer</code> | <code>ID --message MESSAGE_ID [--members JSON]</code> | User/Secretary: promote a queued group message into active steer-capable recipient turns in the same group without republishing or duplicating queued execution | Message delivery steering | operator |
| <code>agents chat reassign</code> | <code>ID --message MESSAGE_ID --from EMPLOYEE_ID --to TARGET_EMPLOYEE_ID [--note TEXT]</code> | User/Secretary: hand off a group message task from one recipient to another ready group member as an audited Work delivery without republishing duplicate group messages | Message delivery reassignment | operator |
| <code>agents chat file</code> | <code>ID --path PATH [--operation info&#124;image&#124;read&#124;chunk] [--offset N]</code> | Read a published group attachment as an authenticated member | Group attachments | chat |
| <code>agents chat context</code> | <code>ID [--message ID]</code> | Read published group context and concise reporting policy | Shared views / group conversations | chat |
| <code>agents chat send</code> | <code>ID [--text TEXT] [--images JSON] [--files JSON] [--layout PRESET&#124;JSON] [--mentions JSON&#124;all] [--mode enqueue&#124;steer] [--client-message-id ID] [--reply-to ID] [--reply-quote JSON] [--reply-conversation REF] [--reply-text-only] [--composer-selections JSON] [--skill-ids JSON]</code> | Deliver to current members; mentions and user replies select work, other recipients receive context. Supports rich multi-image grids & text+image layout via --layout (shorthand e.g. "grid-3x3"/"grid-2x2"/"row"/"masonry", flat {preset,columns,placement}, or full {placement,gallery,blocks,groups}), and User/Secretary --mode steer to append text into active steer-capable group turns. | Shared views / group conversations | chat |
| <code>agents chat edit</code> | <code>ID --message MESSAGE_ID --text TEXT [--file PATH] --expected-revision N</code> | User or Secretary: correct user-authored published group text or caption without changing accepted tasks or receipts | Group message editing | operator |
| <code>agents chat post</code> | <code>ID [--text TEXT] [--images JSON] [--files JSON] [--layout PRESET&#124;JSON] [--mentions JSON] [--kind summary&#124;decision&#124;blocker&#124;question&#124;result&#124;message] [--reply-to ID] [--reply-quote JSON] [--reply-conversation REF] [--reply-text-only] [--client-message-id ID]</code> | Explicitly publish a group or Bot channel message. For multiple photos or grids (2x2/3x3/nine-grid/row/album), ALWAYS upload and pass separate @workspace/... image paths in images[] and set layout (e.g. layout:"grid-3x3", layout:"grid-2x2", layout:{preset:"row",columns:3,placement:"before"}, or inline ![caption](attachment:1-9?preset=grid-3x3)); NEVER stitch photos into one collage image. Ordinary native output stays in the Agent conversation; private replies require direct.post | Shared views / group conversations | chat |
| <code>agents chat acknowledge</code> | <code>ID [--message ID &#124; --message-ids JSON] [--topic-id ID --exact]</code> | User or Secretary: explicitly mark a topic or exact message set read; private and employee work receipts remain separate | Shared views / group conversations | operator |
| <code>agents chat migrate</code> | <code>GROUP_ID [--host HOST_ID &#124; --local] [--storage-dir PATH] [--folder-name SLUG] [--mode create&#124;bind] [--keep-source] [--dry-run] [--wait] [--expected-revision N] [--client-request-id ID]</code> | User or Secretary: migrate a Group or Bot Channel storage folder freely between Local Mac and Cloud Hosts (or across Cloud Hosts) with progress reporting, SHA-256 verification, atomic pointer swap, rollback on failure, and post-commit source cleanup; preserves group ID, history, members, schedules and @workspace/... references | Migrate group / bot-channel storage | operator |
| <code>agents chat migrate-status</code> | <code>[JOB_ID &#124; --job JOB_ID &#124; --group GROUP_ID] [--cancel]</code> | User or Secretary: inspect progress or cancel an active or recent Group / Bot Channel storage migration job | Group migration progress | operator |
| <code>agents system info</code> | <code>—</code> | Read Core host OS, architecture and deployment capabilities | 后端信息 | identity |
| <code>agents system directories</code> | <code>[--path PATH]</code> | Browse directories on the Core host (user or Secretary) | 后端目录选择 | operator |
| <code>agents engine capabilities</code> | <code>--engine codex&#124;claude&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity</code> | Read adapter capabilities, workspace modes and employee kinds before hiring; no credentials or inference | 创建员工能力检查 | identity |
| <code>agents engine providers</code> | <code>--engine codex&#124;claude&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity</code> | Read every native provider/router and saved profile with active model, URLs, credential fingerprints and source files; never returns keys | Native engine provider catalog | operator |
| <code>agents engine list</code> | <code>—</code> | List registered Coding Agent adapters and public configuration | 引擎管理 | operator |
| <code>agents engine check</code> | <code>--engine ID [--host-id ID] [--force]</code> | Check executable, protocol and authentication without inference | 引擎检测 | operator |
| <code>agents engine probe</code> | <code>--engine ID --confirm [--model ID]</code> | Explicit, potentially billed OK-only inference on the Core host; temporary workspace and 45s timeout | 引擎测试调用 | operator |
| <code>agents engine configure</code> | <code>--engine ID --data JSON&#124;@file</code> | Set native executable/SDK paths or restore native mode (user or Secretary). Providers, keys and model defaults use the engine's native configuration. | 引擎配置 | operator |
| <code>agents engine install-plan</code> | <code>--engine ID</code> | Read the pinned official package and Core-host install destination | 引擎安装 | operator |
| <code>agents engine install</code> | <code>--engine ID --confirm</code> | Install a pinned engine into application storage, never global PATH | 引擎安装 | operator |
| <code>agents engine install-status</code> | <code>ID</code> | Read bounded installation progress without credentials | 引擎安装 | operator |
| <code>agents engine cancel-install</code> | <code>ID</code> | Cancel an application-owned installation | 引擎安装 | operator |
| <code>agents engine login</code> | <code>--engine codex</code> | Start official Codex device authorization on the Core host | Codex 登录 | operator |
| <code>agents engine login-status</code> | <code>ID</code> | Read device authorization progress | Codex 登录 | operator |
| <code>agents engine cancel-login</code> | <code>ID</code> | Cancel a pending device authorization | Codex 登录 | operator |
| <code>agents transfer upload-begin</code> | <code>--to JSON&#124;@file --name NAME --bytes N</code> | Begin a scoped upload with a hidden staging file | 浏览器文件上传 | operator |
| <code>agents transfer upload-chunk</code> | <code>ID --offset N --data BASE64&#124;--data-file FILE</code> | Write the next bounded upload chunk | 浏览器文件上传 | operator |
| <code>agents transfer upload-commit</code> | <code>ID</code> | Atomically publish a completed upload without overwriting existing files | 浏览器文件上传 | operator |
| <code>agents transfer upload-abort</code> | <code>ID</code> | Cancel and clean an upload owned by this client | 浏览器文件上传 | operator |
| <code>agents transfer download-save</code> | <code>--from JSON --path PATH [--overwrite]</code> | User-only: stream a scoped download to a Core-host file, or choose a destination in the desktop | Save attachment | operator |
| <code>agents transfer open-local</code> | <code>--from JSON&#124;@file</code> | User-only: directly open a local Core-host attachment in the OS default app without downloading a duplicate copy; remote cloud-host files must be downloaded first | Open local attachment | operator |
| <code>agents transfer file-thumbnail</code> | <code>--from JSON&#124;@file</code> | User-only: return a cached slide/page preview thumbnail for a local Core-host presentation or PDF attachment | Attachment thumbnail | operator |
| <code>agents transfer download-info</code> | <code>--from JSON&#124;@file</code> | Read download size and version | 浏览器文件下载 | operator |
| <code>agents transfer download-chunk</code> | <code>--from JSON&#124;@file --offset N [--modified-at N]</code> | Read a bounded file chunk and reject a changed version | 浏览器文件下载 | operator |
| <code>agents auth whoami</code> | <code>—</code> | Read authenticated caller and management role | 管理与协同 | identity |
| <code>agents auth agent-token</code> | <code>ID</code> | Issue or read an employee API credential (user only) | 管理与协同 | operator |
| <code>agents auth revoke</code> | <code>ID</code> | Revoke employee API credentials (user only) | 管理与协同 | operator |
| <code>agents api list</code> | <code>[--prefix DOMAIN --search TEXT --all --compact --offset N --limit N]</code> | Discover APIs by domain or keyword. compact returns paged summaries and apiRevision; describe reads one schema. all grants no execution authority | 管理与协同 | identity |
| <code>agents api describe</code> | <code>COMMAND [--all]</code> | Read an API schema; --all includes commands outside the caller execution authority | 管理与协同 | identity |
| <code>agents api docs</code> | <code>[DOCUMENT &#124; --document DOCUMENT]</code> | Read the shared documentation index or a Core/plugin document; no execution authority is granted | 管理与协同 | identity |
| <code>agents api result</code> | <code>ID [--path JSON_POINTER --offset N --limit N]</code> | Read a large native-tool response already received by this caller; owner-bound, expires after 15 minutes or restart. Never repeats the source operation | 原生工具结果分页 | identity |
| <code>agents avatar list</code> | <code>[--query NAME] [--style STYLE] [--status active&#124;archived&#124;all] [--all]</code> | Read the live character catalog: enabled state, exact IDs, styles, usage counts and revision. Default returns enabled choices; omitted employee appearance chooses a random enabled character. | 人物形象目录 | identity |
| <code>agents avatar get</code> | <code>ID</code> | Read one active or archived character, its usage count, enabled display replacement and current catalog revision; any employee may read | 人物形象信息 | identity |
| <code>agents avatar update</code> | <code>ID --enabled true&#124;false [--expected-revision N]</code> | User or Secretary: enable/archive a registered character immediately across Bots, News and pickers; retain all source assets and saved identities | 启用或归档角色 | operator |
| <code>agents session acknowledge</code> | <code>--employee ID --reply-id ID</code> | User-only acknowledgement of the exact displayed reply; stale acknowledgements do not clear newer replies | 可见回复已读 | operator |
| <code>agents management topology</code> | <code>[--creator self&#124;others&#124;operator&#124;unknown&#124;EMPLOYEE_ID]</code> | Read role topology and employee nodes with creation provenance, reporting edges and allowedActions | 管理与协同 | topology |
| <code>agents management activity</code> | <code>—</code> | Read live communication and delegated tasks; highlighted is a maximum 600ms visual cue, not task completion | 管理交互连线 | topology |
| <code>agents management roles</code> | <code>—</code> | List employee-owned role policies: Employee, Manager and Governor, scopes and protected lifecycle rules | 职位权限 | identity |
| <code>agents management bind</code> | <code>--employee ID [--manager ID]</code> | Add one persistent source-to-employee arrow; multiple managers allowed; permissions, true createdBy and positions unchanged | 常驻有向连线 | relation |
| <code>agents management unbind</code> | <code>--employee ID [--manager ID] &#124; RELATION_ID</code> | Remove only the selected persistent arrow, including a creator line; does not revoke control or stop work; idempotent | 取消常驻连线 | relation |
| <code>agents management request</code> | <code>--employee ID [--manager ID]</code> | Deprecated permission request; use management.bind for a visual arrow without granting authority | 已停用的管理关系操作 | relation |
| <code>agents management decide</code> | <code>ID approve&#124;deny</code> | Deprecated permission approval; visual bindings need no approval workflow | 已停用的管理关系操作 | operator |
| <code>agents management global</code> | <code>ID on&#124;off</code> | User or Secretary compatibility alias: assign Governor or demote to Manager; Secretary lifecycle remains user-only | 旧接口兼容 | operator |
| <code>agents card management-role</code> | <code>ID employee&#124;manager&#124;governor&#124;secretary</code> | Assign a role; Secretary administers the app and lower roles, only the user appoints or removes Secretaries | 管理与协同 | operator |
| <code>agents card access-mode</code> | <code>ID trusted&#124;isolated</code> | Set trusted or isolated engine execution | 管理与协同 | operator |
| <code>agents session status</code> | <code>[--employee ID]</code> | Read lightweight employee activity without full transcripts | 管理与协同 | employee.read |
| <code>agents shared info</code> | <code>—</code> | Locate the checkout Shared directory | 共享中转站物理目录 | operator |
| <code>agents view shared</code> | <code>on&#124;off</code> | Show or hide the shared transfer drawer without closing the conversation | 共享中转站侧栏 | operator |
| <code>agents transfer start</code> | <code>--from JSON&#124;@file --to JSON&#124;@file</code> | Copy a file or directory between local, shared and employee workspaces | 跨工作区拖放复制 | operator |
| <code>agents transfer list</code> | <code>—</code> | List transfer progress and results for this service run | 传输列表 | operator |
| <code>agents transfer get</code> | <code>ID</code> | Read a transfer result and byte progress | 传输进度 | operator |
| <code>agents transfer cancel</code> | <code>ID</code> | Cancel a queued or running copy; preserve source files | 取消传输 | operator |
| <code>agents settings get</code> | <code>—</code> | Read independent Library, Bots and Channels appearances, shared controls, workspaces root and default employee models | 应用设置 | operator |
| <code>agents engine models</code> | <code>--engine codex&#124;claude&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity [--kind worker&#124;cloud-native-worker] [--host-id ID] [--model MODEL]</code> | List available models before employee creation, without inference; Cloud Native reads the selected host | 创建员工和默认模型设置 | operator |
| <code>agents settings set</code> | <code>[--view chats&#124;library&#124;messages&#124;news &#124; --view-appearance JSON&#124;@file] [--message-wallpaper JSON&#124;@file] [--library-item-order JSON&#124;@file] [--keep-background-tasks-running on&#124;off] [--employee-workspaces-root PATH] [--language en&#124;zh-CN] [--theme violet&#124;blue&#124;mint&#124;teal&#124;cyan&#124;rose&#124;coral&#124;amber&#124;indigo&#124;graphite&#124;custom&#124;white&#124;light&#124;space&#124;black&#124;midnight&#124;sage] [--theme-color #RRGGBB] [--in-app-link-color #RRGGBB] [--external-link-color #RRGGBB] [--default-permission default&#124;acceptEdits&#124;bypassPermissions] [--explorer-width N] [--explorer-collapsed on&#124;off] [--explorer-tree-collapsed on&#124;off] [--asset-drawer-width N] [--terminal-height N] [--page-zoom N] [--sidebar-width N] [--default-codex-model ID] [--default-claude-model ID] [--default-cline-model ID] [--default-pi-model ID]</code> | Patch independent view appearances, link colors, shared settings and centralized workspace root; legacy theme flags target Messages only | 外观、链接颜色、侧栏与工作区目录设置 | operator |
| <code>agents view get</code> | <code>—</code> | Read service-owned navigation, including without a window | 当前面板 | operator |
| <code>agents view open</code> | <code>chats&#124;library&#124;messages&#124;news&#124;employee&#124;conversation&#124;clone&#124;initialization&#124;plugin&#124;settings [--setting library&#124;schedules] [--subpage web&#124;board&#124;dot-grok] [--section overview&#124;files&#124;search&#124;hosts] [--host-id ID] [--query TEXT] [--name NAME] [--employee ID &#124; --chat GROUP_ID &#124; --channel CHANNEL_ID] [--source SOURCE_ID] [--plugin ID]</code> | Open Chats, Bots, Channels, Settings (including Library), a form, or a conversation | 打开资料或会话 | operator |
| <code>agents view close</code> | <code>—</code> | Close the current panel after saving workspace edits; keep engines running | × / Escape / 收起面板 | operator |
| <code>agents view details</code> | <code>on&#124;off</code> | Show or hide employee details inside a conversation | 员工资料 / 返回会话 | operator |
| <code>agents status</code> | <code>—</code> | Is the app running, and how many sessions are live | The app window being open | operator |
| <code>agents session inbox</code> | <code>—</code> | Read bounded direct-message previews for authorized employees; no model calls, terminal startup or read acknowledgements | Message conversation list | employee.read |
| <code>agents session list</code> | <code>[--live] [--summary]</code> | List stored employee cards (or live sessions with --live) | Employee directory | employee.read |
| <code>agents session new</code> | <code>[--engine claude&#124;codex&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity] [--folder-name NAME] [--model M]</code> | Create a session | 创建员工 | operator |
| <code>agents session rename</code> | <code>&lt;card-or-session-id&gt; &lt;title&gt;</code> | Rename an employee and its one conversation without moving the folder | 会话名称 / 员工名牌 | operator |
| <code>agents session open</code> | <code>&lt;cardId&gt;</code> | Open a stored card (resumes its engine context) | Clicking an employee | employee.message |
| <code>agents session send</code> | <code>&lt;id&gt; &lt;text&gt; &#124; --employee ID --text TEXT [--source-view chats&#124;library&#124;messages&#124;news&#124;company&#124;plan] [--client-message-id ID] [--images JSON] [--files JSON] [--reply-to MESSAGE_ID] [--reply-quote JSON] [--reply-conversation REF] [--reply-text-only]</code> | Send a message to a Worker session | 对话输入框 | employee.message |
| <code>agents host fingerprints</code> | <code>&lt;id&gt;</code> | Read SSH host key fingerprints without trusting them | 查看主机指纹 | operator |
| <code>agents host trust</code> | <code>&lt;id&gt; --fingerprint SHA256:...</code> | Trust an explicitly confirmed and matching SSH host fingerprint | 确认信任主机 | operator |
| <code>agents host terminal-open</code> | <code>&lt;id&gt; [--directory PATH --cols N --rows N]</code> | Open a persistent SSH PTY without an employee | Library 云主机工作台 | operator |
| <code>agents host terminal-list</code> | <code>&lt;id&gt;</code> | List host PTYs | Library 云主机工作台 | operator |
| <code>agents host terminal-read</code> | <code>&lt;id&gt; --terminal ID [--cursor N --wait-ms N]</code> | Read incremental host PTY output, optionally waiting up to 15000ms for new data | Library 云主机工作台 | operator |
| <code>agents host terminal-input</code> | <code>&lt;id&gt; --terminal ID --data TEXT&#124;--file FILE [--enter]</code> | Send host PTY input and control keys | Library 云主机工作台 | operator |
| <code>agents host terminal-resize</code> | <code>&lt;id&gt; --terminal ID --cols N --rows N</code> | Resize a host PTY | Library 云主机工作台 | operator |
| <code>agents host terminal-close</code> | <code>&lt;id&gt; --terminal ID</code> | Close a host PTY | Library 云主机工作台 | operator |
| <code>agents host exec</code> | <code>&lt;id&gt; --command COMMAND&#124;--command-file FILE [--directory PATH --timeout SECONDS]</code> | Execute a management command exclusively on the registered remote host | 远端管理命令 | operator |
| <code>agents host list</code> | <code>[--os linux&#124;macos&#124;windows] [--distribution ubuntu&#124;kali&#124;ID] [--summary] [--credentials]</code> | Discover the shared host registry; credentials optionally includes passwords and SSH files for authorized Manager/Governor hosts; no SSH probes | Library 云主机工作台 | topology |
| <code>agents host get</code> | <code>&lt;id&gt;</code> | Read a cloud host connection record | Library 云主机工作台 | host.read |
| <code>agents host create</code> | <code>--data @host.json</code> | Create a cloud host in the shared registry | Library 云主机工作台 | operator |
| <code>agents host update</code> | <code>&lt;id&gt; --data @patch.json</code> | Edit host connection and credentials | Library 云主机工作台 | operator |
| <code>agents host remove</code> | <code>&lt;id&gt;</code> | Remove an unbound cloud host | Library 云主机工作台 | operator |
| <code>agents host reorder</code> | <code>--ids JSON</code> | User or Secretary: reorder cloud hosts atomically; omitted hosts keep their relative order after the supplied IDs | Library 云主机侧栏拖拽排序 | operator |
| <code>agents host check</code> | <code>&lt;id&gt;</code> | Check SSH connectivity for a registered cloud host | Library 云主机工作台与连接灯 | operator |
| <code>agents host directories</code> | <code>&lt;id&gt; [--path PATH]</code> | Browse existing directories on a registered cloud host | Library 云主机工作台 | operator |
| <code>agents host credentials</code> | <code>&lt;id&gt;</code> | Read authorized host password and registered private key, known_hosts and SSH config contents | Library 云主机工作台 | host.read |
| <code>agents engine remote-check</code> | <code>--host-id ID --engine codex&#124;claude [--directory PATH]</code> | Check a Cloud Host native CLI, protocol, authentication and workspace before hiring | Cloud Native Worker 创建前检查 | operator |
| <code>agents engine remote-sessions</code> | <code>--host-id ID --engine codex&#124;claude</code> | List native sessions on the selected Cloud Host | 绑定已有云端会话 | operator |
| <code>agents card native-bind</code> | <code>&lt;employee-id&gt; &lt;native-session-id&gt;</code> | Bind an existing remote native session without taking deletion ownership | 绑定远端原生会话 | operator |
| <code>agents session follow</code> | <code>&lt;id&gt; [--raw]</code> | Stream a session’s events until its turn ends | Watching the transcript | employee.read |
| <code>agents session transcript</code> | <code>&lt;id&gt; &#124; --employee ID [--limit N] [--thinking]</code> | Read the full conversation by default, or its last 1–1000 items with --limit; no read acknowledgment | The transcript pane | employee.read |
| <code>agents session interrupt</code> | <code>&lt;id&gt;</code> | Stop the current turn | The “■ Stop” button | employee.message |
| <code>agents session close</code> | <code>&lt;id&gt;</code> | Close a live engine while retaining the employee and history | CLI 显式结束引擎 | operator |
| <code>agents session info</code> | <code>&lt;id&gt; &#124; --employee ID</code> | Read employee/session information; session.status returns stable employee IDs and current sessionId | The toolbar dropdowns | employee.read |
| <code>agents session activity</code> | <code>&lt;id&gt; &#124; --employee ID</code> | Read current activity or an unread reply by stable employee or live session ID; null when idle, without opening an engine | 员工活动气泡 | employee.read |
| <code>agents session snapshot</code> | <code>&lt;id&gt;</code> | Full frontend state | The conversation and toolbar | employee.read |
| <code>agents session search</code> | <code>&lt;query&gt;</code> | Search employees and workspaces | Office search | operator |
| <code>agents approval list</code> | <code>&lt;id&gt;</code> | Pending tool permissions | Permission requests | operator |
| <code>agents approval respond</code> | <code>&lt;id&gt; &lt;requestId&gt; allow&#124;deny [--answers JSON] [--form JSON]</code> | Answer a tool permission | Allow / Decline | operator |
| <code>agents config engine</code> | <code>&lt;card-or-live-id&gt; ENGINE</code> | Retired: always rejects; delete the employee and create a new one to choose another engine | 创建后引擎固定 | operator |
| <code>agents config model</code> | <code>&lt;id&gt; &lt;model&gt;</code> | Change model | Model dropdown | employee.configure |
| <code>agents config remote-admin</code> | <code>&lt;id&gt; on&#124;off</code> | Explicitly authorize SSH-user administration on a cloud Codex worker; never local execution | 远端主机管理权限 | operator |
| <code>agents config permission</code> | <code>&lt;id&gt; &lt;mode&gt;</code> | Change permission mode for an opened native session; use sessionId from session.status | 🔒 dropdown | operator |
| <code>agents config thinking</code> | <code>&lt;id&gt; on&#124;off</code> | Toggle thinking | 🧠 toggle | employee.configure |
| <code>agents config effort</code> | <code>&lt;id&gt; &lt;level&#124;default&gt;</code> | Change effort level | ⚡ dropdown | employee.configure |
| <code>agents config plan</code> | <code>&lt;id&gt; on&#124;off</code> | Switch the official planning mode | 计划模式 | employee.configure |
| <code>agents external open</code> | <code>&lt;https-url&gt;</code> | Validate an external URL and open it when a desktop is attached | 原生授权链接 | operator |
| <code>agents engine inspect</code> | <code>&lt;id&gt; [capabilities&#124;skills&#124;mcp&#124;account&#124;usage&#124;config]</code> | Inspect an opened native session; use id=sessionId from session.status, not employeeId | 引擎工具面板 | operator |
| <code>agents engine skill</code> | <code>&lt;id&gt; &lt;name&gt; [prompt]</code> | Invoke a discovered engine skill | 使用技能 | operator |
| <code>agents session steer</code> | <code>&lt;id&gt; &lt;text&gt; [--source-view chats&#124;library&#124;messages&#124;news&#124;company&#124;plan]</code> | Append instructions to the active native turn with optional per-message presentation context | 运行中追加 | operator |
| <code>agents session background</code> | <code>&lt;id&gt;</code> | List agent-owned background terminals | 后台进程 | operator |
| <code>agents session background-stop</code> | <code>&lt;id&gt; [--process ID]</code> | Stop one or all agent-owned background terminals | 停止后台进程 | operator |
| <code>agents session review</code> | <code>&lt;id&gt; [--base BRANCH&#124;--commit SHA&#124;--instructions TEXT]</code> | Run native Codex review for a chosen target | /review | operator |
| <code>agents session enqueue</code> | <code>&lt;id&gt; &lt;text&gt; &#124; --employee ID --text TEXT [--source-view chats&#124;library&#124;messages&#124;news&#124;company&#124;plan] [--client-message-id ID] [--images JSON] [--files JSON] [--reply-to MESSAGE_ID] [--reply-quote JSON] [--reply-conversation REF] [--reply-text-only]</code> | Queue a message after the active turn | 排队发送 | employee.message |
| <code>agents session queue</code> | <code>&lt;id&gt;</code> | List queued messages | 待发送消息 | employee.read |
| <code>agents session dequeue</code> | <code>&lt;id&gt; &lt;messageId&gt;</code> | Remove a queued message | 取消排队 | employee.message |
| <code>agents session export</code> | <code>&lt;id&gt; [--format markdown&#124;json] [--path RELATIVE]</code> | Export conversation into the employee workspace | 导出会话 | operator |
| <code>agents view tools</code> | <code>&lt;skills&#124;mcp&#124;account&#124;usage&#124;config&#124;export&#124;off&gt;</code> | Open or close the engine tools panel | 引擎工具面板 | operator |
| <code>agents config fast</code> | <code>&lt;id&gt; on&#124;off</code> | Set the official Fast service tier | Fast 速度开关 | employee.configure |
| <code>agents commands run</code> | <code>&lt;id&gt; /command [args]</code> | Execute a discovered slash command through shared Core | 斜杠命令 | operator |
| <code>agents commands list</code> | <code>&lt;id&gt; [--filter X] [--all]</code> | Slash commands available to a session | The “/” menu | operator |
| <code>agents commands complete</code> | <code>&lt;id&gt; &lt;name&gt;</code> | What Tab would insert | Tab/⏎ in the “/” menu | operator |
| <code>agents card rename</code> | <code>&lt;cardId&gt; &lt;title&gt;</code> | Rename an employee without moving its working folder | 员工资料中的名字 | operator |
| <code>agents card remove</code> | <code>&lt;cardId&gt; [cardId ...] [--delete-workspace]</code> | Remove selected employees and owned sessions; optionally delete all their folders after one batch preflight | 侧栏编辑 · 多选员工 · 一次确认删除 | employee.delete |
| <code>agents card clone</code> | <code>&lt;id&gt; --title NAME [--folder-name NAME] [--directory-mode default&#124;bind] [--cwd PATH] [--engine E] [--kind worker&#124;cloud-native-worker] [--host-id ID &#124; --local] [--remote-dir PATH] [--model ID&#124;default] [--effort LEVEL] [--thinking on&#124;off] [--permission-mode MODE] [--access-mode trusted&#124;isolated] [--context-mode auto&#124;native&#124;native-seeded&#124;portable] [--include-workspace-memory &#124; --no-workspace-memory] [--copy-workspace-files]</code> | Clone an employee across any engine or host with an independent session and seamless conversation continuity (native fork, native session seeding, or portable context handoff) | 克隆员工 | operator |
| <code>agents card clone-preview</code> | <code>&lt;id&gt; [--engine E] [--kind worker&#124;cloud-native-worker] [--host-id ID &#124; --local] [--remote-dir PATH] [--title NAME] [--folder-name NAME] [--directory-mode default&#124;bind] [--cwd PATH] [--no-workspace-memory]</code> | Preview clone context availability, recommended continuity tier, workspace memory files, and target host/engine readiness without creating an employee | 克隆员工预览 | employee.read |
| <code>agents card migrate</code> | <code>&lt;id&gt; [--host-id ID &#124; --local] [--kind worker&#124;cloud-native-worker] [--cwd PATH] [--remote-dir PATH] [--folder-name SLUG] [--directory-mode default&#124;bind] [--access-mode trusted&#124;isolated] [--preserve-context &#124; --no-preserve-context] [--keep-source] [--model ID] [--dry-run] [--wait] [--client-request-id ID]</code> | Migrate an existing employee workspace and execution host in-place between Local Mac and Cloud Hosts (or across Cloud Hosts) with progress reporting, SHA-256 verification, atomic store swap, rollback and portable context handoff; preserves employeeId, schedules, group memberships, direct history and avatar (Secretary stays local-only and user-managed) | 迁移员工工作区 | operator |
| <code>agents card migrate-status</code> | <code>[JOB_ID &#124; --job JOB_ID &#124; --employee ID] [--cancel]</code> | Inspect progress or cancel an active or recent employee storage migration job | 员工迁移进度 | operator |
| <code>agents card initialize</code> | <code>&lt;employee-id&gt; [--model ID] [--effort LEVEL] [--skip-probe]</code> | Optional warm-up probe or instant recovery (--skip-probe) for an employee; new employees are immediately ready without a blocking model call | 员工预热或恢复 | employee.message |
| <code>agents card create</code> | <code>--title NAME [--folder-name NAME] [--directory-mode default&#124;bind] [--cwd PATH] [--host-id ID --remote-dir PATH] [--character NAME --avatar-style anime&#124;chibi &#124; --avatar ID] [--profession TEXT] [--management-role employee&#124;manager&#124;governor&#124;secretary] [--kind worker&#124;cloud-native-worker] [--engine E] [--model ID] [--thinking on&#124;off] [--effort LEVEL] [--client-request-id ID]</code> | Create an employee in Message view under the centralized local workspaces root or a selected Cloud Host; discover appearances with avatar.list and verify via session.status | 添加员工 | employee.create |
| <code>agents card avatar</code> | <code>&lt;employee-id&gt; [--avatar ID &#124; --character NAME --avatar-style anime&#124;chibi]</code> | Set a controlled employee appearance and palette; omit appearance for a random enabled character; discover live choices with avatar.list | 员工人物形象 | employee.configure |
| <code>agents card update</code> | <code>&lt;cardId&gt; [--title NAME] [--avatar ID &#124; --character NAME --avatar-style STYLE] [--profession TEXT]</code> | Edit employee profile with {id,patch:{...}}; profession is the displayed specialty, not managementRole. Supervisors use card.avatar for appearance; workspace directory and engine stay fixed. | 员工资料 | operator |
| <code>agents schedule schema</code> | <code>—</code> | Describe the host scheduling contract | CLI 调度基础，供插件复用 | schedule |
| <code>agents schedule status</code> | <code>—</code> | Read scheduler health and active runs | CLI 调度基础，供插件复用 | schedule |
| <code>agents schedule list</code> | <code>[--employee ID --source NAMESPACE]</code> | Read raw saved schedules, including orphan records for application administrators | Schedule list | schedule |
| <code>agents schedule get</code> | <code>ID</code> | Read the exact saved configuration and revision, even when its employee was removed | Schedule details | schedule |
| <code>agents schedule create</code> | <code>--spec JSON&#124;@file [--client-request-id KEY]</code> | Schedule an existing employee or yourself; supports timed, recurring, and rich real-time event-driven news/signal/monitor rules; enabled by default; retry-safe clientRequestId | Schedule create | schedule |
| <code>agents schedule update</code> | <code>ID --patch @file.json [--expected-revision N]</code> | Update an idle schedule; full action/rule replacement, optional revision; retains execution count | Schedule update | schedule |
| <code>agents schedule pause</code> | <code>ID [--expected-revision N]</code> | Pause future triggers without stopping the current run | Schedule pause | schedule |
| <code>agents schedule resume</code> | <code>ID [--expected-revision N]</code> | Resume future triggers after rechecking the current target and original delegation | Schedule resume | schedule |
| <code>agents schedule delete</code> | <code>[ID &#124; --ids JSON] [--expected-revision N &#124; --expected-revisions JSON]</code> | Delete selected schedules, including orphaned records for Secretary; preflight all IDs and revisions before any cancellation; retain run history | Schedule delete | schedule |
| <code>agents schedule preview</code> | <code>[ID [--patch JSON&#124;@file] &#124; --spec @file.json] [--after ISO --count N]</code> | Preview saved or draft occurrences without executing; a saved job retains its consumed quota | Schedule preview | schedule |
| <code>agents schedule run</code> | <code>ID [--expected-revision N]</code> | Run once now; may use a model, does not consume the next occurrence | Schedule run | schedule |
| <code>agents schedule history</code> | <code>[ID] [--employee ID --limit N]</code> | Read durable run and job IDs, exact execution times and outcomes; deletion preserves authorized history | Schedule history | schedule |
| <code>agents schedule trigger</code> | <code>ID --event-id KEY</code> | Submit a deduplicated signal to an event schedule; current caller and original scheduling authority are checked; native channel events cannot be forged | Schedule trigger | schedule |
| <code>agents schedule cancel</code> | <code>ID</code> | Cancel an active run, preserving its history | Schedule cancel | schedule |
| <code>agents plugin list</code> | <code>—</code> | List installed software plugins | 软件插件 | plugin |
| <code>agents plugin describe</code> | <code>&lt;id&gt;</code> | Read a plugin manifest, API schema and Markdown guide | 插件信息 | plugin |
| <code>agents plugin install</code> | <code>&lt;directory&gt;</code> | Install a compatible local plugin package | CLI 安装插件 | operator |
| <code>agents plugin resources</code> | <code>--id PLUGIN [--workspace PATH]</code> | List plugin pages/content and effective rights; employees see only authorized resources, Secretary sees all | Plugin content authorization | plugin |
| <code>agents plugin access</code> | <code>--id PLUGIN [--workspace PATH --resources JSON --employees JSON --expected-revision N]</code> | User or Secretary: read or replace per-employee read/write/create rights on selected plugin resources; Secretary always has full access | Plugin content authorization | operator |
| <code>agents plugin call</code> | <code>&lt;id&gt; &lt;method&gt; [--params JSON] [--raw]</code> | Invoke the shared plugin runtime; raw preserves the JSON-RPC error/result envelope | 插件中的操作 | plugin |
| <code>agents plugin open</code> | <code>&lt;id&gt; [--workspace PATH&#124;--employee ID]</code> | Open or focus an independent plugin window | 独立插件窗口 | operator |
| <code>agents plugin windows</code> | <code>—</code> | List plugin window state, also in headless mode | 独立插件窗口 | operator |
| <code>agents plugin place</code> | <code>&lt;windowId&gt; --x N --y N --width N --height N</code> | Move and resize a plugin window | 独立插件窗口 | operator |
| <code>agents plugin mode</code> | <code>&lt;windowId&gt; normal&#124;minimized&#124;maximized&#124;fullscreen</code> | Change native plugin window state | 插件窗口最小化、还原与全屏 | operator |
| <code>agents plugin dismiss</code> | <code>&lt;windowId&gt;</code> | Save and close an independent plugin window | 独立插件窗口 | operator |
| <code>agents plugin view</code> | <code>&lt;id&gt; [--workspace PATH&#124;--employee ID]</code> | Open a plugin view in its managed root or selected scope | 插件工作空间 | operator |
| <code>agents plugin close</code> | <code>&lt;viewId&gt;</code> | Close an embedded plugin view | 关闭工作空间 | operator |
| <code>agents workspace docs</code> | <code>--employee ID</code> | Prepare shared documentation and authorized CLI entry points without copying handbooks into the workspace | 自动准备 Agent 文档 | workspace |
| <code>agents workspace suggest</code> | <code>[--title NAME] [--folder-name NAME] [--entity-kind employee&#124;group&#124;bot-channel&#124;channel] [--entity-id ID] [--directory-mode default&#124;bind] [--host-id ID &#124; --local] [--remote-dir PATH]</code> | Suggest a clean, collision-safe ASCII English workspace directory on Local Mac or a registered Cloud Host for an employee, group, bot channel or news channel without changing files | 默认工作目录 | operator |
| <code>agents workspace choose</code> | <code>[--path PATH]</code> | Choose a folder in the desktop directory picker | 选择文件夹 | operator |
| <code>agents remote check</code> | <code>--employee ID &#124; --host-id ID [--remote-dir PATH] &#124; --remote-host HOST --remote-dir PATH</code> | Check SSH and the target working directory; return remote OS details | 云端工作目录诊断 | operator |
| <code>agents terminal open</code> | <code>--employee ID [--cols N --rows N]</code> | Open a PTY in the employee working directory | 新建终端 | operator |
| <code>agents terminal list</code> | <code>[--employee ID]</code> | List employee terminals | 终端标签 | operator |
| <code>agents terminal read</code> | <code>ID [--cursor N]</code> | Read terminal output since an offset | 终端输出 | operator |
| <code>agents terminal input</code> | <code>ID --data TEXT [--enter]</code> | Send terminal input, including control keys | 终端输入 | operator |
| <code>agents terminal resize</code> | <code>ID --cols N --rows N</code> | Resize the PTY | 终端尺寸 | operator |
| <code>agents terminal close</code> | <code>ID</code> | Close a terminal and its shell | 关闭终端 | operator |
| <code>agents workspace reveal</code> | <code>--from JSON&#124;@file</code> | User-only: reveal an existing scoped Core-host file or folder in the local desktop file manager; remote and browser paths cannot be revealed on the client | Open in Finder | workspace |
| <code>agents workspace list</code> | <code>[path] [--shared&#124;--employee ID]</code> | List real workspace files | 文件目录 | workspace |
| <code>agents workspace image</code> | <code>&lt;path&gt; [--shared&#124;--employee ID]</code> | Read a scoped image for preview or model input | 图片预览和附件 | workspace |
| <code>agents workspace read</code> | <code>&lt;path&gt; [--shared&#124;--employee ID]</code> | Read a workspace file | 文件预览 | workspace |
| <code>agents workspace write</code> | <code>&lt;path&gt; [--shared&#124;--employee ID] --content TEXT&#124;--base64-file IMAGE_B64 [--hash HASH]</code> | Save text or a PNG/JPEG/GIF/WebP image in a workspace | 保存文件或粘贴截图 | workspace |
| <code>agents workspace mkdir</code> | <code>&lt;path&gt; [--shared&#124;--employee ID]</code> | Create a folder | 新建文件夹 | workspace |
| <code>agents workspace move</code> | <code>&lt;path&gt; --to PATH [--shared&#124;--employee ID]</code> | Rename or move a file | 重命名文件 | workspace |
| <code>agents workspace trash</code> | <code>&lt;path&gt; [--shared&#124;--employee ID]</code> | Move a file to recoverable workspace trash | 移到回收站 | workspace |
| <code>agents workspace restore</code> | <code>--id ID [--shared&#124;--employee ID]</code> | Restore a trashed file | 撤销删除 | workspace |
| <code>agents ui view</code> | <code>—</code> | Which view is showing (library, messages, news, or a session) | The screen itself | operator |
| <code>agents ui dom</code> | <code>[--sel CSS]</code> | Query the live interface | The screen itself | operator |
| <code>agents ui text</code> | <code>—</code> | All visible text, as rendered | The screen itself | operator |
| <code>agents ui click</code> | <code>&lt;selector&gt;</code> | Click an element in the interface | That click | operator |
| <code>agents ui type</code> | <code>&lt;selector&gt; &lt;text&gt;</code> | Type into an input | That typing | operator |
| <code>agents ui wait</code> | <code>&lt;selector&gt; [--timeout ms]</code> | Wait for an element to appear | Waiting for the UI to catch up | operator |
| <code>agents ui style</code> | <code>&lt;selector&gt;</code> | Computed styles of an element | How it actually looks | operator |
| <code>agents ui screenshot</code> | <code>&lt;path&gt; [--privacy]</code> | Capture a fresh desktop frame; privacy hides workspace paths and activity bubbles only during export | Rendered interface | operator |
| <code>agents ui drag</code> | <code>&lt;selector&gt; --dx N --dy N</code> | Drag a rendered component | 拖动控件 | operator |
| <code>agents ui wheel</code> | <code>&lt;selector&gt; --dx N --dy N [--zoom]</code> | Pan or zoom with the mouse wheel | 画布滚轮 | operator |

另外还有不通过 socket 的 `agents help` 和 `agents serve`。前者查看终端帮助，后者启动无窗口服务；同一数据目录不要重复启动服务。`agents api call COMMAND --args JSON|@file --json` 将参数原样转发至该规范 Core 命令，不增加嵌套 Core 接口。
<!-- END GENERATED CLI COMMAND INDEX -->
