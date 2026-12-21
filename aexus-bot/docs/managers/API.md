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

# Aexus Bot Core & CLI API Guide

Resource-oriented protocol reference for Aexus Bot (`Work`). Every command in `src/shared/api-registry.ts` works identically across the Desktop/Web UI, `agents` CLI, headless HTTP/socket RPC, and internal agent API tool (`aexus_bot_api`).

---

## 1. Transport, Auth & Idempotency

- **CLI**: `agents <resource> <action> ... [--json]` (dots become spaces: `session.send` -> `agents session send`). Non-socket helpers: `agents help`, `agents serve`, `agents api call <cmd> --args <json|@file>`.
- **Control Endpoint**: Local Unix domain socket (`$AEXUS_BOT_HOME/control.sock`) or HTTP `POST /api/rpc` (`{ "cmd": "...", "args": {...} }`) with Bearer control token (`$AEXUS_BOT_HOME/control.token`) or issued employee/agent token.
- **Discovery**:
  - `api.list` (`--prefix <ns>`) — list commands authorized for the current caller.
  - `api.describe` (`<command>`) — inspect exact JSON input schema, permission policy, and effects.
  - `api.docs` (`<docId>`) — read concise Core docs (`core/agent-context`, `core/permissions`, `core/bot-workers`, `core/message-media`, `core/magazine-reading`, `core/conversation-workspaces`, `core/library`, `core/channels`, `core/scheduler`, `core/secretary-api`, etc.) and plugin docs (`plugin/<id>/index`).
  - `api.result` (`--cursor <token>`) — page large outputs returned by prior completed calls without re-executing writes.
- **Idempotency**: Supply `clientRequestId` on creation/control mutations and `clientMessageId` on `session.send` / `session.enqueue` / `direct.send` / `bot.send`. Never auto-replay uncertain writes blindly; check `direct.send-status` or `bot.*` / `session.transcript`.

---

## 2. Work Scope & Authorization

- **Strict Work Isolation by Default (`@Build-API` Zero-Approval Grant)**: By default, Work employees and Work Secretary operate strictly inside `Work` (`aexus-bot`: `Bots`, `News`, `Library`, `Mission`, `Schedule`, `Cloud Hosts`, `PlugIns`) with zero access to `Build` IDE internals (`~/.aexus-code`, `ade.cjs`, `AEXUS_CODE_*`, `AEXUS_ADE_*`, `ADE_*`). Subprocess environments strip Core tokens, IDE/ADE variables, and ambient cloud/SCM secrets; `isolated` mode denies `~/.aexus-code` reads and Unix sockets via `sandbox-exec`. Only when the human **operator** explicitly sends `@Build-API` in a **Work private chat** (`direct.send` with `@Build-API` or `capabilityGrants: ["build-api"]` — never in group chats, cloud bots, or self-granted via `card.update`/`card.clone`) does that employee immediately receive `buildApiGranted: true` (zero approval modal). Core injects an agent-only `[Aexus Build-API Capability Grant]` block, unblocks `AEXUS_CODE_*` / `AEXUS_WORK_BUILD_API_GRANTED=1` / `aexus-code ade` shim (respawning warm sessions transparently while keeping thread continuity), and unlocks full Build Secretary parity (`aexus-code ade secretary status | send | ask | context | history | list | open | new | resume | rename | stop`).
- **Roles** (`management.roles`):
  - `secretary` — global Work assistant (`operator`-class authority across Work views/APIs; cannot answer `question.answer` or impersonate human-only acknowledgments/uploads).
  - `governor` — department/team governor over assigned scope.
  - `manager` — manages assigned employees and direct Workers.
  - `employee` — acts inside explicitly granted teams, conversations, hosts, and plugins.
- **Permissions**: Enforceable per-call on the Core dispatcher (`identity`, `employee.read`, `employee.message`, `employee.configure`, `chat`, `operator`, `workspace`, `host.read`, `plugin`, `schedule`). See `PERMISSIONS.md`.

---

## 3. Views & Navigation (`view.*`, `ui.*`, `settings.*`)

Primary Work UI surfaces are **Bots** (`kind: "messages"` — private messages, groups, embedded coding workbenches, and native external Bots), **News** (`kind: "news"` — subscription channels), and **Library** (opened via Settings: folders, saved clips, super search, SSH Cloud Hosts).

- `view.get`, `view.select` (`messages` | `news` | `library` | `settings`), `view.open`, `view.close`, `view.navigation`, `view.tools`, `view.details`, `view.shared`.
- `settings.get`, `settings.set` (language, appearance, `libraryItemOrder`).
- `ui.view`, `ui.text`, `ui.dom`, `ui.screenshot`, `ui.click`, `ui.type`, `ui.drag`, `ui.wheel` (human/operator GUI inspection).

---

## 4. Employees, Native Workbenches & Graphical Workers

- **Cards & Lifecycles**: `card.create`, `card.update`, `card.rename`, `card.move`, `card.avatar`, `card.profile`, `card.clone`, `card.clone-preview`, `card.initialize`, `card.remove`, `avatar.list`, `avatar.get`.
- **Sessions**: `session.new`, `session.open`, `session.list`, `session.status`, `session.info`, `session.snapshot`, `session.activity`, `session.inbox`, `session.transcript`, `session.follow`, `session.send`, `session.enqueue`, `session.dequeue`, `session.interrupt`, `session.acknowledge`.
- **Engine Config**: `engine.list`, `engine.providers`, `engine.capabilities`, `engine.check`, `engine.configure`, `engine.install*`, `engine.login*`, `config.engine`, `config.model`, `config.effort`, `config.thinking`, `config.fast`, `config.plan`, `config.permission`.
- **Isolated Workers & Terminals**: `worker.*` (`create`, `send`, `steer`, `command`, `stop`, `list`, `history`, `remove`, etc. — clean native context without employee role prompts), `terminal.*`, `monitor.*`.

---

## 5. Native External Bots: Dot (`dots`) & Grok Bot (`grokbot`) (`bot.*`)

Native protocol-first transport over system proxy (`HTTP CONNECT` / `SOCKS5` / direct fallback via `proxyAwareFetch` & `createProxyWebSocketAgent`), without requiring Chrome extension hooks:

- **Sync & Catalog**:
  - `bot.sync` — refreshes remote directory for connected native providers (`dots`, `grok`), reconciles messages (`syncMessages()`), and surfaces `BOT_AUTH_REQUIRED` as `bot.connection = 'error'` + `bot.issue`.
  - `bot.catalog`, `bot.list`, `bot.get`, `bot.connect`, `bot.disconnect`, `bot.stop`, `bot.refresh`, `bot.configure`.
- **Auth & PKCE**:
  - `bot.auth-status` — returns headless provider readiness (`ready` vs `login_required`, `supportsExternalPkce`, session source).
  - `bot.auth-open` — starts headless Grok Bot PKCE OAuth (`{ opened: true, mode: 'external_pkce', url, uuid }`) or opens Dot web auth (`mode: 'external_url'`), completes background polling, saves session cleanly (`~/.aexus-bot/grokbot-session.json` / `~/.aexus-bot/dots-session.json`), syncs directory, and emits `bot:changed`.
- **CRUD, Members, Streaming & Transfers**:
  - `bot.create`, `bot.group-create` (plus idempotent `clientRequestId`), `bot.native-create`, `bot.native-delete`, `bot.delete`, `bot.restore`, `bot.members`, `bot.access`, `bot.control`, `bot.appearance`.
  - `bot.follow` — real-time `bot:stream` deltas (`kind: 'delta'`, `'done'`, `'error'`, `'generating'`).
  - `bot.skill-list`, `bot.skill-get`, `bot.composer-options` (`@` mentions, connectors, skills), `bot.attachment-read`, `bot.attachment-upload`.

---

## 6. Messaging, Groups, Media Layouts & Shared Files

- **Direct & Group Messaging**:
  - `direct.*` (`send`, `post`, `history`, `acknowledge`, `send-status`, `files`, `search`, `storage`, `clear`).
  - `chat.*` (`create`, `update`, `delete`, `mute`, `list`, `get`, `history`, `search`, `context`, `file`, `send`, `post`, `poll-*`, `reply-read`, etc.).
  - `group.add` / `group.*` & `conversation.*` (`notice-*`, `files`, `entry`, `download`, `copy`, `file-trash`, `file-restore`, `file-open`, `workspaces`).
  - `question.ask` / `question.list` / `question.get` / `question.answer` (human-only resolution).
- **Workspace-First Uploads, Hidden Protocol & Grounded Receipts**:
  - **Private chats (`employee:<id>`, non-bot)**: User uploads save directly into `<card.cwd>/uploads/` (preserving filenames with `name (2).ext` collision safety); `direct.clear` never deletes `card.cwd/uploads/`. Agents receive hidden plain-text `[User uploaded workspace attachments]` JSON (`name`, `kind`, `mimeType`, `bytes`, `relativePath`, `workspacePath`) plus optional native `ImageInput[]` (or `imageInputMode: "workspace-path-only"` for text-only engines), while user UI bubbles show only natural text, image grids, and file cards.
  - **Group chats (`group:<id>`)**: Uploads save to the group workspace (`@workspace/<uniqueName>`); agents receive hidden `[User uploaded shared files]` JSON (`workspacePath`, `relativePath`, `mimeType`, `kind`, `bytes`) while `ChatMessage.text` stays clean. Cloud bots (`Dot`, `Grok Bot`) retain native multipart/cloud uploads.
  - **Receipts**: Grounded lifecycle `Sending` -> `Delivered` (`deliveredAt` on transport acceptance) -> `Received` (`readAt` on real turn intake/ack; per-agent in group chats).
- **Rich Multi-Modal Publishing (`direct.post` & `chat.post`)**:
  - Always pass separate image paths in `images` (never stitch photos into one collage). `direct.post` resolves paths in caller's `card.cwd` (or `@direct/...`); `chat.post` resolves `@workspace/...` or group workspace paths.
  - Supports presets `auto`, `single`, `row`, `grid`, `grid-2x2` (`2x2`/`4-grid`), `grid-2x3` (`6-grid`/`grid-3`), `grid-3x3` (`3x3`/`9-grid`), `hero`, `mosaic`, `masonry`, `strip` (`carousel`), `compare`, `stack`; `columns` `1..6`; `aspect` including `square` (`-> 1:1`); and structured `layout.blocks` (`text`, `media`, `callout`, `kv`, `checklist`, `files`, `divider`, max 80 blocks, 1-based indices).
  - Ergonomic CLI sugar on `direct post`, `direct send`, `chat post`, `chat send`: `--text`, repeatable `--image`, repeatable `--file`, `--grid`/`--preset`, `--columns`, `--aspect`, `--captions`, `--blocks`, `--layout`, plus auto-generated `clientMessageId` when omitted on `direct post` / `chat post`:
    `agents direct post --text "Summary" --image a.png --image b.png --image c.png --grid mosaic --columns 3 --aspect square --file dist/report.pdf --blocks '[{"kind":"callout","tone":"success","title":"Tests","text":"All passed"},{"kind":"media","preset":"mosaic","images":[1,2,3]}]'`
  - Full guide: `core/message-media` and `core/magazine-reading`.

---

## 7. News Channels (`channel.*`) & Messenger (`messenger.*`)

- `channel.list`, `channel.get`, `channel.context`, `channel.history`, `channel.timeline`, `channel.search`, `channel.fetch-text`, `channel.fetch-images`, `channel.sources`, `channel.source-info`, `channel.source-image`, `channel.source-order`, `channel.access`, `channel.settings`, `channel.post`, `channel.image`, `channel.message-post`, `channel.publish`, `channel.media-put`, `channel.archive-media`, `channel.listSyntheses`, `channel.saveSynthesis`.
- `messenger.*` (`directory`, `state`, `reorder`, `upload-*`, `media-*`, `forward*`, etc.).

---

## 8. Library, Workspaces, Cloud Hosts & Transfers

- **Library & Assets**: `library.overview`, `library.search`, `library.*`, `assets.*` (`browse`, `tree`, `children`, `info`, `preview`, `locate`, `search`, `file`), `workspace.*` (`list`, `read`, `write`, `mkdir`, `move`, `trash`, `restore`, `image`, `docs`, `pdf`).
- **Cloud Hosts & Transfers**: `host.list`, `host.get`, `host.credentials`, `host.resources`, `host.access`, `host.files`, `transfer.*`.
- **Storage Governance & Visual Capture**: `storage.*` (`my-usage`, `my-clean`, `restore`, `scan`, `request-clean`, `approvals`, `approve`, `execute-clean`, `dispatch-clean`), `workspace.health`, `capture.*`, `visual.*`.

---

## 9. Missions, Scheduler, Team Governance & Plugins

- **Missions & Schedules**: `mission.*`, `schedule.schema`, `schedule.status`, `schedule.list`, `schedule.get`, `schedule.create`, `schedule.update`, `schedule.pause`, `schedule.resume`, `schedule.delete`, `schedule.preview`, `schedule.run`, `schedule.history`, `schedule.cancel`, `schedule.trigger` (details in `core/scheduler`).
- **Management & Plugins**: `management.*`, `team.*`, `governance.*`, `plugin.list`, `plugin.describe`, `plugin.resources`, `plugin.call`, `plugin.*`.
- **CLI Payload Rules**: Flags map camelCase (`--client-request-id` -> `clientRequestId`). Boolean flags omit `=true` (`--fresh`). JSON args accept inline JSON or `@/path/file.json` (`--args @payload.json`).

<!-- BEGIN GENERATED CLI COMMAND INDEX -->
## 全部 CLI 命令索引

下面 475 项来自共享协议 `src/shared/api-registry.ts`。命令名中的句点在终端中写成空格；每项都可附加 `--json`。完整参数与 schema 可用 `agents api describe <command>` 或 `docs/managers/commands.json` 查询。

|命令|参数|作用|界面|策略|
|---|---|---|---|---|
|<code>agents question ask</code>|`--conversation employee:ID&#124;group:ID --question TEXT --options JSON --timeout-seconds N&#124;null [--fallback JSON] --client-request-id KEY`|Employee: publish an application-owned choice question in your …|Messages / choice questions|chat|
|<code>agents question get</code>|`--id ID`|Read an authorized saved choice question and its actual decisio…|Messages / choice questions|chat|
|<code>agents question list</code>|`[--conversation REF --status pending&#124;answered&#124;decided&#124;cancelled --offset N --limit N]`|Read saved application questions in authorized conversations. P…|Messages / choice questions|chat|
|<code>agents question wait</code>|`--id ID [--seconds N]`|Wait on this saved question for up to 25 seconds without blocki…|Messages / choice questions|chat|
|<code>agents question answer</code>|`--id ID --option-id ID&#124;other [--text TEXT] --expected-revision N`|Real user only: choose a published option or Other with a free-…|Messages / choice questions|chat|
|<code>agents question cancel</code>|`--id ID --expected-revision N`|Author or real user: withdraw an obsolete question without fabr…|Messages / choice questions|chat|
|<code>agents library overview</code>|`[--refresh]`|User or Secretary: inspect unified visual storage metrics, rece…|资料库全景统计|operator|
|<code>agents library search</code>|`[--query TEXT] [--domains JSON] [--kind TYPE] [--employee ID] [--host ID] [--min-bytes N] [--max-bytes N] [--updated-after N] [--sort relevance&#124;recent&#124;largest&#124;name] [--limit N]`|User or Secretary: super-search filenames, full-text content sn…|资料库超级搜索|operator|
|<code>agents host resources</code>|—|List registered Cloud Hosts and effective employee read/write/c…|云主机权限目录|schedule|
|<code>agents host access</code>|`[--resources JSON --employees JSON --updates JSON --expected-revision N]`|User or Secretary: inspect or atomically update per-employee re…|云主机授权管理|operator|
|<code>agents host files</code>|`ID --operation list&#124;read&#124;image&#124;info&#124;chunk&#124;write&#124;mkdir&#124;move&#124;trash&#124;restore [--directory DIR] [--path PATH] [--to PATH] [--content TEXT] [--hash HASH] [--create] [--hidden] [--offset N] [--trash-id ID]`|Browse, read, edit, organize, or trash files directly on an aut…|云主机远端文件管理|operator|
|<code>agents capture channel-post</code>|`[--post-id ID &#124; --post-ids JSON &#124; --channel-id ID] [--view post&#124;board&#124;posts&#124;thread --theme light&#124;dark --width N --scroll-stitch --highlight JSON --annotation TEXT --send-to JSON]`|Capture high-fidelity native visual screenshot(s) of authorized…|Channel · Visual post snapshot|chat|
|<code>agents capture employee-state</code>|`--employee ID [--include-transcript true&#124;false --include-tools true&#124;false --include-queue true&#124;false --include-approvals true&#124;false --include-terminal true&#124;false --region JSON --scroll-stitch --theme light&#124;dark --annotation TEXT --send-to JSON]`|Secretary (global) / Manager & Governor (subordinates only): ca…|Secretary · Live employee workbench inspection|relation|
|<code>agents capture view</code>|`--view library&#124;messages&#124;news&#124;hosts&#124;employee&#124;group&#124;channel [--target-id ID --component NAME --region JSON --scroll-stitch --width N --height N --theme light&#124;dark --privacy --annotation TEXT --send-to JSON]`|Secretary (highest visual authority across all views, component…|Secretary · Full-app & region visual capture|relation|
|<code>agents capture read</code>|`--capture-id ID [--include-base64 true&#124;false]`|Read metadata (and optional PNG base64) for an authorized captu…|Capture inspection|chat|
|<code>agents visual board-card</code>|`--title TEXT [--kind data-board&#124;channel-snapshot&#124;team-radar --subtitle TEXT --summary TEXT --metrics JSON --blocks JSON --post-ids JSON --include-snapshot true&#124;false --send-to JSON]`|Build and optionally send a rich multi-post comparison collage,…|Message · Rich visual card|chat|
|<code>agents notion config</code>|`[--token SECRET --workspace-name NAME --api-base URL --clear]`|User/Secretary: inspect or configure encrypted external Notion …|Settings · External Notion connection|operator|
|<code>agents notion fetch</code>|`--page-id ID [--max-blocks N]`|Fetch structured metadata and blocks from a configured external…|External Notion page reader|operator|
|<code>agents storage my-usage</code>|`[--scope workspace&#124;authorized-shared&#124;all --group-id ID --top N --include-duplicates true&#124;false]`|Inspect disk usage, largest subdirectories/files, build caches,…|Employee · Self workspace space analysis|identity|
|<code>agents storage my-clean</code>|`[--scope workspace&#124;group&#124;shared --group-id ID --mode cache&#124;targets&#124;empty-dir --paths JSON --relative-dir PATH --dry-run true&#124;false --recoverable true&#124;false --approval-id ID --reason TEXT]`|Clean build/temp caches or explicitly authorized paths strictly…|Employee · Self workspace cleanup|identity|
|<code>agents storage restore</code>|`--trash-id ID`|Restore files previously moved to recoverable storage trash (st…|Library · Restore trashed cleanup batch|identity|
|<code>agents workspace health</code>|`[--include-hosts true&#124;false]`|Employee self-diagnostics: inspect your own execution workspace…|Employee · Runtime environment self-check|identity|
|<code>agents channel archive-media</code>|`--post-ids JSON [--destination workspace --include-snapshot true&#124;false --title TEXT --folder PATH]`|Batch-extract high-resolution original media and metadata from …|Channel · Visual archive pipeline|chat|
|<code>agents storage scan</code>|`[--domains JSON --include-remote true&#124;false --host-id ID --top N --stale-days N --include-duplicates true&#124;false --publish-to JSON]`|User/Secretary: deep fine-grained space audit across all 5 loca…|Library · Full-stack storage diagnostics|operator|
|<code>agents storage request-clean</code>|`--domain DOMAIN --target-path PATH [--mode cache&#124;targets&#124;empty-dir --paths JSON --recoverable true&#124;false --executor-employee-id ID --reason TEXT --conversation REF]`|Create a structured, dry-run-verified cleanup authorization req…|Message · Storage cleanup authorization card|chat|
|<code>agents storage approvals</code>|`[--status pending&#124;approved&#124;denied&#124;executed&#124;all --limit N]`|List storage cleanup authorization requests and active director…|Library · Storage cleanup approvals|chat|
|<code>agents storage approve</code>|`--request-id ID --decision approve&#124;deny [--grant-scope once&#124;directory --note TEXT --expected-revision N --execute-now true&#124;false]`|Real user ONLY (Secretary cannot impersonate the user): approve…|Message · Approve/Deny storage cleanup|operator|
|<code>agents storage execute-clean</code>|`--request-id ID [--dry-run true&#124;false]`|Execute an explicitly user-approved storage cleanup request (or…|Library · Execute approved cleanup|operator|
|<code>agents storage dispatch-clean</code>|`--employee ID --scope self-workspace&#124;shared&#124;group&#124;host [--target-path PATH --group-id ID --host-id ID --mode cache&#124;targets&#124;empty-dir --approval-id ID --reason TEXT]`|Secretary / Supervisors: delegate a space cleanup task to an em…|Secretary · Delegate cleanup task|relation|
|<code>agents team radar</code>|`[--stuck-minutes N --include-screenshots true&#124;false --capture-blocked true&#124;false --send-to JSON]`|User/Secretary: panoramic real-time company radar across all Go…|Secretary · Team operations radar|operator|
|<code>agents governance matrix</code>|`[--operation read&#124;grant&#124;revoke --employee ID --module all&#124;channel&#124;host --resource-id ID --rights JSON]`|User/Secretary: read the unified cross-module access matrix (Ch…|Secretary · Cross-module permission orchestration|operator|
|<code>agents governance recycle</code>|`[--scope all&#124;stale-channel-media&#124;abandoned-uploads&#124;archived-employees --stale-days N --dry-run true&#124;false --approval-id ID]`|User/Secretary: audit and controlled-reclaim inactive/orphaned …|Secretary · Lifecycle housekeeping|operator|
|<code>agents worker commands</code>|`ID [--filter TEXT]`|List Worker controls and commands actually reported by its nati…|Worker slash menu|worker|
|<code>agents worker command</code>|`ID --text TEXT [--client-message-id KEY]`|Run an owned Worker slash command. Settings and queries stay lo…|Worker slash commands|worker|
|<code>agents worker inspect</code>|`ID --section capabilities&#124;skills&#124;mcp&#124;account&#124;usage&#124;config`|Read the connected Worker native capabilities, commands, skills…|Worker tools and usage|worker|
|<code>agents worker skill</code>|`ID --name NAME [--prompt TEXT --client-message-id KEY]`|Invoke a currently advertised native skill/command in this Work…|Worker skills|worker|
|<code>agents worker steer</code>|`ID --text TEXT --expected-message-id ID`|Append text to the same active native Worker turn when the engi…|Worker steer|worker|
|<code>agents worker background</code>|`ID`|Read native background tools belonging to this Worker only.|Worker background processes|worker|
|<code>agents worker background-stop</code>|`ID [--process-id ID]`|Stop one or all native background tools owned by this Worker; n…|Stop Worker background tools|worker|
|<code>agents worker reset</code>|`ID --client-request-id KEY`|Start a fresh idle Worker context with the same identity, engin…|New Worker context|worker|
|<code>agents worker fork</code>|`ID --title TEXT --client-request-id KEY`|Fork a supported native context into an independent Worker, pre…|Fork Worker|worker|
|<code>agents worker history</code>|`ID [--archive ID]`|List or read an owned Worker archived context without starting …|Worker context history|worker|
|<code>agents worker export</code>|`ID [--format markdown&#124;json --path RELATIVE_PATH]`|Read an export or explicitly save it under this Worker workspac…|Export Worker conversation|worker|
|<code>agents worker file</code>|`ID --operation list&#124;read&#124;image&#124;info&#124;write&#124;mkdir&#124;move&#124;trash&#124;restore [--path PATH --to PATH --content TEXT --hash HASH --create --trash-id ID --hidden]`|Use existing workspace file operations strictly within the curr…|Worker file explorer|worker|
|<code>agents worker upload-begin</code>|`ID --name NAME --bytes N`|Begin a client-owned chunked attachment upload inside this Work…|Worker attachments|operator|
|<code>agents worker terminal</code>|`ID --operation list&#124;open&#124;read&#124;input&#124;resize&#124;close [--terminal ID --data TEXT --cursor N --cols N --rows N]`|User/Secretary: operate an optional human shell scoped to this …|Worker workspace terminal|operator|
|<code>agents worker engines</code>|—|List native CLI availability on the Core host without starting …|Add Worker engine availability|worker|
|<code>agents worker create</code>|`[--employee ID] --engine codex&#124;claude&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity [--title NAME --cwd PATH --client-request-id ID]`|Create a clean native Worker. An unchanged clientRequestId retr…|Agent Workers|worker|
|<code>agents worker list</code>|`[--employee ID]`|List directly owned native Workers (user/Secretary may administ…|Agent Workers|worker|
|<code>agents worker start</code>|`ID`|Connect the native structured engine without a model turn; resu…|Open native Worker|worker|
|<code>agents worker read</code>|`ID [--cursor N --wait-ms N]`|Read rendered conversation snapshots with a revision cursor and…|Native terminal|worker|
|<code>agents worker input</code>|`ID --data TEXT&#124;--file PATH [--enter --terminal ID]`|Compatibility text-task input. Raw terminal IDs and terminal es…|Native terminal input|worker|
|<code>agents worker snapshot</code>|`ID`|Read the structured native Worker conversation, tools, approval…|Worker conversation|worker|
|<code>agents worker send</code>|`ID --text TEXT [--images JSON --files JSON --client-message-id KEY]`|Send an unwrapped native task through the engine protocol; busy…|Worker composer|worker|
|<code>agents worker dequeue</code>|`ID --message-id ID`|Remove one waiting Worker task without interrupting the active …|Worker queue|worker|
|<code>agents worker respond</code>|`ID --request-id ID --decision allow&#124;deny [--answers JSON --form JSON]`|Answer a pending native tool approval or question for an author…|Worker approvals|worker|
|<code>agents worker configure</code>|`ID [--model MODEL --effort LEVEL --permission-mode default&#124;acceptEdits&#124;bypassPermissions&#124;dontAsk&#124;auto --plan-mode true&#124;false --thinking true&#124;false --fast-mode true&#124;false --native-options JSON]`|Change an idle Worker native model, reasoning effort or permiss…|Worker settings|worker|
|<code>agents worker draft</code>|`ID --text TEXT [--images JSON --files JSON --expected-revision N --new-attempt]`|Retain an owned Worker composer draft without sending or starti…|Worker composer|worker|
|<code>agents worker resize</code>|`ID --cols N --rows N`|Legacy terminal resizing; structured Workers explicitly reject …|Native terminal size|worker|
|<code>agents worker interrupt</code>|`ID [--expected-message-id ID]`|Interrupt the current native task and cancel queued tasks; keep…|Interrupt Worker|worker|
|<code>agents worker stop</code>|`ID`|Stop the owned native process tree; retain Worker record, work …|Stop Worker|worker|
|<code>agents worker remove</code>|`ID`|Stop the owned native process and tool descendants, wait for ex…|Remove Worker|worker|
|<code>agents direct send</code>|`--employee ID --text TEXT [--image PATH ... --file PATH ... --images JSON --files JSON --grid PRESET --columns N --aspect RATIO --captions JSON --blocks JSON --layout PRESET&#124;JSON --mode send&#124;enqueue&#124;steer --client-message-id KEY --retry-message-id ID --reply-to ID --persistent-mission --composer-selections JSON --skill-ids JSON --capability-grants JSON]`|Send a private message using employee ID. Supports rich multi-i…|Message private composer|chat|
|<code>agents direct post</code>|`[--text TEXT] [--image PATH ... --file PATH ... --images JSON --files JSON --grid PRESET --columns N --aspect RATIO --captions JSON --blocks JSON --layout PRESET&#124;JSON --reply-to ID --client-message-id KEY]`|Employee: reply to a tagged Message private input, or explicitl…|Employee private publication|identity|
|<code>agents direct history</code>|`--employee ID [--limit N --before N --around ID]`|Read only explicitly published private messages, media and deli…|Private message history|employee.read|
|<code>agents direct send-status</code>|`--employee ID --client-message-id KEY`|Read an existing private input acceptance without replaying wor…|Private send recovery|chat|
|<code>agents direct acknowledge</code>|`--employee ID --message-id ID`|User/Secretary: acknowledge an exact published incoming private…|Private message read state|operator|
|<code>agents direct files</code>|`[--employee ID --query TEXT --kind all&#124;image&#124;file --author all&#124;you&#124;employee --sort newest&#124;name&#124;size --offset N --limit N]`|List and search files and images stored locally on Mac in a pri…|Private chat files|employee.read|
|<code>agents direct search</code>|`[--employee ID --query TEXT --filter all&#124;media&#124;audio&#124;files&#124;links --author all&#124;you&#124;employee --from N --to N --offset N --limit N]`|Search published private chat messages, media, files and links …|Search private chat|employee.read|
|<code>agents direct storage</code>|`[--employee ID]`|Inspect local Mac disk usage and message/file counts for a priv…|Private chat storage|employee.read|
|<code>agents direct clear</code>|`--employee ID [--scope all&#124;files]`|User/Secretary: clear local Mac private chat messages and attac…|Clear private chat history|operator|
|<code>agents bot composer-options</code>|`ID --trigger @&#124;/ [--query TEXT] [--refresh]`|User/Secretary: read cached @ or slash choices, or refresh from…|Native Bot tools|operator|
|<code>agents bot browser-link</code>|`--url HTTPS_URL [--id ID --expected-revision N &#124; --provider dots&#124;grok --name NAME --kind private&#124;group]`|User/Secretary: save the official webpage link that you selecte…|Link Chrome conversation|operator|
|<code>agents bot appearance</code>|`ID [--avatar ID --expected-revision N]`|User/Secretary: read Dot’s fixed native OpenAI Codey animation.…|Bot appearance|operator|
|<code>agents bot list</code>|`[--include-removed]`|List authorized Dot/Grok conversations and their Chrome relay s…|Message bot workers|chat|
|<code>agents bot refresh</code>|`ID [--background]`|User/Secretary: refresh one linked Dot/Grok transcript and watc…|Refresh conversation from Chrome|operator|
|<code>agents bot update</code>|`ID --name NAME --expected-revision N`|User/Secretary: edit the local display name of an external Work…|Edit bot|operator|
|<code>agents bot delete</code>|`ID`|User/Secretary: remove a Dot/Grok connection from Aexus, revoke…|Remove bot|operator|
|<code>agents bot restore</code>|`ID`|User/Secretary: explicitly restore a removed local Bot record. …|Restore bot|operator|
|<code>agents bot sync</code>|—|User/Secretary: import Bot conversations actually identified in…|Connect bots|operator|
|<code>agents bot create</code>|`--name NAME --client-request-id UUID [--description TEXT]`|User/Secretary: create a native Grok Bot directly via the offic…|New Grok bot|operator|
|<code>agents bot group-create</code>|`--name NAME --members JSON --client-request-id UUID [--description TEXT]`|User/Secretary: create a native Grok group with selected Grok B…|New Grok group|operator|
|<code>agents bot access</code>|`ID [--employee-ids JSON --expected-revision N]`|User/Secretary: grant employees access to an external Worker pr…|Bot authorized employees|operator|
|<code>agents bot stop</code>|`ID`|User/Secretary: interrupt an active Dot or Grok Bot/group turn …|Stop bot response|operator|
|<code>agents bot follow</code>|`ID`|User/Secretary: stream live bot:stream events for an active Dot…|跟踪 Bot 流式输出|operator|
|<code>agents bot webview-status</code>|—|User/Secretary: check in-app Cloud Bot WebView availability and…|Cloud Bot WebView status|operator|
|<code>agents bot webview-attach</code>|`ID [--provider-id dots&#124;grokbot] [--url HTTPS_URL] [--bounds JSON]`|User/Secretary: attach the in-app official Cloud Bot WebView in…|Open official Cloud Bot page|operator|
|<code>agents bot webview-bounds</code>|`--x N --y N --width N --height N`|User/Secretary: update the layout bounds of the active Cloud Bo…|Resize Cloud Bot WebView|operator|
|<code>agents bot webview-detach</code>|`[--key KEY]`|User/Secretary: detach the active Cloud Bot WebView|Close official Cloud Bot page|operator|
|<code>agents bot webview-navigate</code>|`--url HTTPS_URL [--key KEY]`|User/Secretary: navigate the active Cloud Bot WebView to an off…|Navigate Cloud Bot WebView|operator|
|<code>agents bot auth-status</code>|`[--provider-id dots&#124;grokbot]`|User/Secretary: check native Cloud Bot WebView authentication s…|Cloud Bot sign-in status|operator|
|<code>agents bot auth-open</code>|`--provider-id dots&#124;grokbot [--url HTTPS_URL]`|User/Secretary: open the in-app Cloud Bot sign-in window|Sign in to Cloud Bot|operator|
|<code>agents bot sync-chrome-auth</code>|`[--provider-id dots&#124;grokbot]`|User/Secretary: sync Chrome cookies into the native Cloud Bot W…|Sync Chrome session to Cloud Bot|operator|
|<code>agents bot clipboard-image</code>|—|User/Secretary: read an image from the native desktop clipboard…|Paste clipboard image|operator|
|<code>agents bot skill-list</code>|`[--query TEXT] [--category TEXT]`|List saved local @Skills reusable across Cloud Bot conversations|List local Skills|chat|
|<code>agents bot skill-get</code>|`ID`|Read one saved local @Skill by ID or @slug|Read local Skill|chat|
|<code>agents bot skill-save</code>|`--slug SLUG --name NAME --instructions TEXT [--id ID] [--description TEXT] [--icon ICON] [--accent ACCENT] [--category TEXT] [--pinned] [--expected-revision N]`|User/Secretary: create or update a local @Skill|Save local Skill|operator|
|<code>agents bot skill-delete</code>|`ID`|User/Secretary: delete a local @Skill by ID or @slug|Delete local Skill|operator|
|<code>agents bot catalog</code>|—|User/Secretary: list live Dot and Grok Bots and Groups from the…|Native bot manager|operator|
|<code>agents bot profile</code>|`--provider dots&#124;grok --native-id ID`|User/Secretary: read the live native profile, avatar, members, …|Native bot settings|operator|
|<code>agents bot connect</code>|`--provider dots&#124;grok --native-id ID`|User/Secretary: link a native Bot or Group to Aexus. Reuse exac…|Open native conversation|operator|
|<code>agents bot configure</code>|`--provider dots&#124;grok --native-id ID --expected-version HASH --patch JSON`|User/Secretary: update native Bot or Group name, role title, de…|Save native profile|operator|
|<code>agents bot members</code>|`--provider grok --native-id ID [--members JSON --expected-version HASH]`|User/Secretary: inspect or update native Grok Group bot members…|Native group members|operator|
|<code>agents bot native-create</code>|`--provider dots&#124;grok --name NAME --client-request-id UUID [--kind private&#124;group --description TEXT --title TEXT --grok-shape SHAPE --grok-color COLOR --members JSON]`|User/Secretary: create a native Grok Bot or Grok Group (or Dot)…|Create native bot or group|operator|
|<code>agents bot control</code>|`--provider dots&#124;grok --native-id ID --action pause&#124;resume&#124;primary&#124;interrupt&#124;new-conversation&#124;duplicate --expected-version HASH --client-request-id UUID [--confirm-native-id ID]`|User/Secretary: run a native control action on a Dot or Grok Bo…|Native bot controls|operator|
|<code>agents bot native-delete</code>|`--provider dots&#124;grok --native-id ID --expected-version HASH --confirm-native-id ID --client-request-id UUID`|User/Secretary: delete a native Bot or Group from the official …|Delete native bot or group|operator|
|<code>agents monitor list</code>|`[--employee ID]`|List own supervised script/program monitors; user and Secretary…|Plan event monitors|schedule|
|<code>agents monitor create</code>|`--name NAME --program JSON [--employee ID --cwd DIR --restart-on-launch]`|Register an own-workspace monitor program argv (no shell interp…|Plan event monitor|worker|
|<code>agents monitor start</code>|`ID`|Start a saved monitor on its pinned employee host/workspace. No…|Start monitor|worker|
|<code>agents monitor read</code>|`ID [--cursor N]`|Read bounded monitor process output and cursor without creating…|Monitor output|schedule|
|<code>agents monitor stop</code>|`ID`|Stop the managed monitor process and disable automatic restart.…|Stop monitor|worker|
|<code>agents monitor remove</code>|`ID`|Stop and forget a monitor; retain user script/files and schedul…|Remove monitor|worker|
|<code>agents channel source-info</code>|`SOURCE_ID`|Read an authorized author/channel profile, original avatar, pla…|Author information|chat|
|<code>agents channel source-order</code>|`CHANNEL_ID [--sources JSON --expected-revision N]`|Read source chip order. User/Secretary can reorder existing sou…|Source order|chat|
|<code>agents channel access</code>|`CHANNEL_ID [--grants JSON &#124; --employees JSON] [--expected-revision N]`|User or Secretary: read or atomically replace News access. Rule…|Channel access|operator|
|<code>agents channel fetch-text</code>|`CHANNEL_ID [--limit N] [--source SOURCE_ID &#124; --sources JSON] [--since ISO --until ISO --time-ranges JSON --keywords-all JSON --keywords-any JSON --exclude-keywords JSON] [--cursor CURSOR]`|Authorized employees (Secretary always authorized): explicitly …|Read-only channel API|chat|
|<code>agents channel fetch-images</code>|`CHANNEL_ID [--limit N] [--source SOURCE_ID &#124; --sources JSON] [--since ISO --until ISO --time-ranges JSON --keywords-all JSON --keywords-any JSON --exclude-keywords JSON] [--cursor CURSOR]`|Authorized employees (Secretary always authorized): explicitly …|Read-only channel API|chat|
|<code>agents channel search</code>|`CHANNEL_ID [--query TEXT &#124; --keywords-all JSON &#124; --keywords-any JSON] [--limit N] [--source SOURCE_ID &#124; --sources JSON] [--since ISO --until ISO --time-ranges JSON --exclude-keywords JSON] [--cursor CURSOR] [--images]`|Authorized employees (Secretary always authorized): search reta…|Read-only channel search|chat|
|<code>agents channel aggregate</code>|`--plugin telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit`|User-only: consolidate empty platform channel wrappers into one…|Platform channel aggregation|operator|
|<code>agents channel media-register</code>|`--source-id ID --external-id ID --published-at MS --media-key KEY --name FILE --mime-type TYPE --sha256 SHA --bytes N`|Configured archive collector only: verify and register an exist…|Server-owned channel media|operator|
|<code>agents channel file-download</code>|`--post POST_ID --file FILE_ID`|User or Secretary: copy a cloud document into this channel shar…|Download to channel|operator|
|<code>agents channel file-status</code>|`--post POST_ID --file FILE_ID`|Read cloud-to-channel download progress and the saved relative …|Channel document progress|operator|
|<code>agents channel connection</code>|`ID`|Read configured process origin, receiver URL, source IDs and la…|Channel connection|operator|
|<code>agents channel avatar-image</code>|`ID`|User or Secretary: read the independently retained custom chann…|Channel avatar|operator|
|<code>agents channel read-state</code>|`ID --entries JSON`|User or Secretary: read personal reading state for retained cha…|Channel unread state|operator|
|<code>agents channel acknowledge</code>|`ID (--entries JSON &#124; --all [--source SOURCE_ID &#124; --source-ids JSON])`|User/Secretary: acknowledge visible entries, or explicitly mark…|Channel user reading|operator|
|<code>agents channel timeline</code>|`ID [--kind all&#124;news&#124;message] [--before-entry ID] [--cursor CURSOR] [--limit N]`|Read retained channel news and discussion with full content; ch…|Channel history|chat|
|<code>agents channel history</code>|`ID [--before N] [--around ID] [--limit N]`|Discussion messages only, excluding news. Use channel.timeline …|Channel discussion|chat|
|<code>agents channel context</code>|`ID [--entry ID]`|Read authorized channel identity, enabled author/source IDs and…|Channel discussion|chat|
|<code>agents channel message-send</code>|`ID [--text TEXT] [--file PATH] [--images JSON] [--files JSON] [--mentions JSON&#124;all] [--reply-to ID] [--client-message-id ID]`|Retired: channels are read-only news feeds; use chat.send for g…|Channel composer|operator|
|<code>agents channel message-post</code>|`ID [--text TEXT] [--file PATH] [--images JSON] [--files JSON] [--reply-to ID] [--kind summary&#124;decision&#124;blocker&#124;question&#124;result] [--client-message-id ID]`|Retired: channels are read-only news feeds; use chat.post for g…|Channel replies|chat|
|<code>agents channel source-avatar-put</code>|`--data JSON&#124;@file`|Submit a source-scoped identity image using the collector capab…|Channel source identity|operator|
|<code>agents channel source-image</code>|`SOURCE_ID`|Read original platform author avatar bytes for an authorized so…|Channel avatar|chat|
|<code>agents channel settings</code>|`[--patch JSON]`|User or Secretary: read or configure the local collector listen…|News channel connection|operator|
|<code>agents channel list</code>|—|Discover authorized news channels; user/Secretary see all chann…|News channels|chat|
|<code>agents channel get</code>|`ID`|Read an authorized channel identity without scanning history; S…|News channels|chat|
|<code>agents channel sources</code>|`[--channel ID] [--plugin telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit] [--query TEXT] [--include-disabled]`|Search subscribed authors by name/handle within authorized chan…|News subscriptions|chat|
|<code>agents channel create</code>|`--name NAME --engine JSON [--avatar JSON&#124;@file] [--storage JSON] [--host HOST_ID] [--storage-dir PATH] [--folder-name SLUG]`|User or Secretary: configure an external news collector and opt…|Channel publishing engine|operator|
|<code>agents channel update</code>|`ID [--name NAME] [--engine JSON] [--avatar JSON&#124;null] [--expected-revision N]`|Update channel identity or external collector connection; use c…|Channel settings|operator|
|<code>agents channel storage-info</code>|`[CHANNEL_ID]`|User or Secretary: inspect per-channel storage host, directory,…|Channel storage details|operator|
|<code>agents channel migrate</code>|`CHANNEL_ID [--host HOST_ID &#124; --local] [--storage-dir PATH] [--folder-name SLUG] [--mode create&#124;bind] [--keep-source] [--materialize-collector-assets] [--dry-run] [--wait] [--expected-revision N]`|User or Secretary: migrate a News Channel storage folder (works…|Migrate channel storage|operator|
|<code>agents channel migrate-status</code>|`[JOB_ID] [--job JOB_ID &#124; --channel CHANNEL_ID] [--cancel]`|User or Secretary: inspect or cancel an active or recent channe…|Channel migration progress|operator|
|<code>agents channel source-add</code>|`--data JSON&#124;@file`|User or Secretary: follow a source; Social sources default to t…|News subscriptions|operator|
|<code>agents channel source-update</code>|`ID --patch JSON&#124;@file`|User or Secretary: save source settings or an equivalent profil…|News subscriptions|operator|
|<code>agents channel source-remove</code>|`ID`|User or Secretary: unfollow a source while retaining its identi…|News subscriptions|operator|
|<code>agents channel posts</code>|`[--channel ID] [--source ID &#124; --sources JSON] [--saved] [--query TEXT] [--cursor CURSOR] [--limit N] [--order newest&#124;discovery --seed TEXT --snapshot MS --avoid-first ID]`|User or Secretary: page current news and permanent saved items …|News feed|operator|
|<code>agents channel post</code>|`POST_ID`|Read a retained news item with current channel routing; an empl…|News detail|chat|
|<code>agents channel save</code>|`POST_ID on&#124;off`|User or Secretary: explicitly save a news item and its images l…|Saved news|operator|
|<code>agents channel delete</code>|`POST_ID`|User or Secretary: delete local news and images with bounded re…|News deletion|operator|
|<code>agents channel image</code>|`CHANNEL_ID --post POST_ID --media MEDIA_ID [--max-edge 96&#124;640&#124;1280]`|Read a published news image with a channel reading grant; user …|News images|chat|
|<code>agents channel export</code>|`POST_ID`|User or Secretary: explicitly download a retained article and o…|News download|operator|
|<code>agents channel download</code>|`POST_ID [--media MEDIA_ID &#124; --file FILE_ID &#124; --mode all&#124;media&#124;article]`|User or Secretary: download a channel post, image or cloud docu…|Save to channel folder|operator|
|<code>agents channel collector-add</code>|`--name NAME [--sources JSON&#124;all &#124; --channel ID]`|Issue a source-scoped credential or bind a replacement process …|News collector connection|operator|
|<code>agents channel collectors</code>|—|User or Secretary: list collector metadata without tokens or to…|News collector connection|operator|
|<code>agents channel collector-revoke</code>|`ID`|User or Secretary: revoke a news collector credential|News collector connection|operator|
|<code>agents channel storage</code>|`[--patch JSON]`|User or Secretary: configure server-owned channel content; unsa…|Channel storage policy|operator|
|<code>agents channel storage-exchange</code>|`[--wait-ms N]`|Storage collector capability only: receive scoped channel stora…|Storage transport|operator|
|<code>agents channel storage-result</code>|`--id ID [--result JSON --error TEXT]`|Storage collector capability only: complete an issued storage o…|Storage transport|operator|
|<code>agents channel subscription-status</code>|`[--channel ID]`|User or Secretary: read server-confirmed subscription applicati…|Subscription synchronization|operator|
|<code>agents channel collector-ack</code>|`--revision N`|Collector capability only: acknowledge a delivered configuratio…|Server subscription receipt|operator|
|<code>agents channel collector-config</code>|`[--since-revision N]`|Read authoritative collector targets; external access requires …|Collector protocol|operator|
|<code>agents channel media-put</code>|`--data JSON&#124;@file`|Upload a source-scoped image as an authorized publisher. Employ…|Channel publishing|chat|
|<code>agents channel publish</code>|`--data JSON&#124;@file`|Publish to the selected Aexus news source. Employees require wr…|Channel publishing|chat|
|<code>agents channel publish-batch</code>|`--data JSON&#124;@file`|External collector or user import only: batch-publish up to 100…|Channel batch publishing|operator|
|<code>agents channel listSyntheses</code>|`POST_ID`|List persisted Bot syntheses for a channel post, newest first|Post syntheses|chat|
|<code>agents channel saveSynthesis</code>|`--data JSON&#124;@file`|Save or update an inline Bot synthesis for a channel post|Post syntheses|chat|
|<code>agents messenger sticker-list</code>|`[--pack NAME --query TEXT]`|List your local sticker packs, including static and animated im…|Local stickers|operator|
|<code>agents messenger sticker-save</code>|`--name TEXT --pack NAME --image JSON`|User/Secretary imports a signature-checked PNG/JPEG/GIF/WebP up…|Import local sticker|operator|
|<code>agents messenger sticker-image</code>|`ID`|Read one current local sticker image for the authenticated user…|Sticker preview|operator|
|<code>agents messenger sticker-remove</code>|`--ids JSON`|Remove selected stickers from your library; previously shared g…|Remove local stickers|operator|
|<code>agents messenger profile</code>|`[--avatar ID&#124;null &#124; --image JSON&#124;@file]`|User or Secretary: upload a personal image, choose an avatar.li…|Your message avatar|operator|
|<code>agents messenger profile-image</code>|`--sha256 HASH`|User or Secretary: read the current personal avatar image at it…|Your message avatar|operator|
|<code>agents messenger directory</code>|`[--type all&#124;local&#124;outsource&#124;private&#124;groups&#124;bot-channels&#124;channels&#124;telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit] [--query TEXT] [--folder ID] [--archived exclude&#124;only&#124;include] [--offset N] [--limit N]`|User or Secretary: query one category using folder ID from mess…|Message category filtering|operator|
|<code>agents messenger social</code>|`[--platform telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit] [--include-disabled]`|User or Secretary: list each social element with stable source …|Social category picker|operator|
|<code>agents messenger reorder</code>|`SCOPE --order JSON&#124;null [--expected-order JSON]`|User or Secretary: persist category or conversation positions i…|Message drag ordering|operator|
|<code>agents messenger media-open</code>|`CONVERSATION --path PATH`|User-only: open a client-scoped audio/video preview with a boun…|Media playback|operator|
|<code>agents messenger media-info</code>|`ID`|User-only: validate the owned media preview and file version|Media playback|operator|
|<code>agents messenger media-read</code>|`ID --offset N`|User-only: read at most 256 KiB from an owned media preview at …|Media playback|operator|
|<code>agents messenger media-close</code>|`ID`|User-only: release a media preview and stop future reads|Media playback|operator|
|<code>agents messenger gallery</code>|`[--conversation REF] [--anchor JSON] [--direction around&#124;before&#124;after&#124;first&#124;last] [--through JSON] [--query TEXT] [--author all&#124;you&#124;employee] [--order oldest&#124;newest] [--limit N]`|User or Secretary: page full public image history around stable…|Historical image gallery|operator|
|<code>agents messenger upload-begin</code>|`CONVERSATION --name NAME --bytes N [--scope messages&#124;work]`|User-only: allocate a unique conversation attachment and begin …|Message attachments|operator|
|<code>agents messenger reference</code>|`CONVERSATION MESSAGE_ID [--quote JSON] [--text-only]`|User-only: resolve a public cross-conversation reference withou…|Reply destination preview|operator|
|<code>agents messenger forward</code>|`--messages JSON --to REF --client-message-id ID [--comment TEXT] [--text-only] [--retry]`|User-only: deliberately forward selected public messages throug…|Message forwarding|operator|
|<code>agents messenger forward-draft</code>|`--data JSON&#124;null [--expected-client-message-id ID]`|User-only: retain or discard one forwarding setup; discarding n…|Resume forwarding|operator|
|<code>agents messenger forward-status</code>|`--client-message-id ID`|User-only: check a forwarding receipt without sending, reading …|Forwarding result|operator|
|<code>agents messenger state</code>|—|User or Secretary: read conversation preferences, drafts and or…|Message organization|operator|
|<code>agents messenger folder-save</code>|`--name NAME --conversations JSON [--include local&#124;outsource&#124;private&#124;groups&#124;bot-channels&#124;channels&#124;telegram&#124;x&#124;youtube&#124;zhihu&#124;linkedin&#124;reddit&#124;null] [--excluded JSON] [--scope bots&#124;channels] [--id ID] [--expected-revision N]`|User or Secretary: create or update a personal folder of privat…|Conversation folders|operator|
|<code>agents messenger folder-delete</code>|`ID [--expected-revision N]`|User or Secretary: remove a personal conversation folder while …|Conversation folders|operator|
|<code>agents messenger conversation</code>|`--conversations JSON --patch JSON`|User or Secretary: pin, favorite, archive, mark unread or set l…|Message list and bulk actions|operator|
|<code>agents messenger message</code>|`CONVERSATION [MESSAGE_ID &#124; --ids JSON] --patch JSON`|User or Secretary: save, pin, react to or hide an existing publ…|Message actions|operator|
|<code>agents messenger draft</code>|`CONVERSATION --data JSON [--scope messages&#124;work&#124;topic&#124;thread&#124;form --topic-id ID --thread-id ID --form-id ID]`|User or Secretary: persist a draft and its send identity, or co…|Message and work composers|operator|
|<code>agents messenger search</code>|`[--conversation REF] [--query TEXT] [--filter all&#124;saved&#124;pinned&#124;media&#124;audio&#124;files&#124;links] [--author all&#124;you&#124;employee] [--offset N] [--limit N]`|User or Secretary: search full public histories and saved/media…|Message search and shared content|operator|
|<code>agents assets browse</code>|`[--root ID --query TEXT --view Agents&#124;Messages&#124;Plan&#124;Reader&#124;Hosts --employee ID --conversation REF --host ID --kind TYPE --storage local&#124;remote&#124;cloud --sort name&#124;modified&#124;size --offset N --limit N --hidden]`|User-only: page real workspace shelves, one folder or recursive…|File library|workspace|
|<code>agents assets info</code>|`ID`|User-only: explicitly inspect a file/folder physical path, stor…|Get Info|workspace|
|<code>agents assets preview</code>|`ID`|User-only: derive bounded PDF/image/text covers with the built-…|Document cover|workspace|
|<code>agents assets naming</code>|`[--id PREVIEW_ID --apply]`|User-only: preview or apply English directory names across mana…|English folder names|operator|
|<code>agents assets tree</code>|`[--view Agents&#124;Messages&#124;Plan&#124;Reader&#124;Hosts] [--employee ID] [--conversation REF]`|User-only: read the fixed Agents, Messages, Plan, Reader and Ho…|Files and assets|workspace|
|<code>agents assets children</code>|`ID [--hidden] [--offset N] [--limit N]`|User-only: lazily page one real directory and its direct nonemp…|Files and assets tree|workspace|
|<code>agents assets search</code>|`[--query TEXT] [--root ID] [--offset N] [--limit N] [--hidden] [--refresh] [--view Agents&#124;Messages&#124;Plan&#124;Reader&#124;Hosts] [--employee ID] [--conversation REF] [--kind TYPE] [--storage local&#124;remote&#124;cloud] [--sort name&#124;modified&#124;size]`|User-only: page background-indexed files with their employee, g…|Asset list|workspace|
|<code>agents assets locate</code>|`ID`|User-only: resolve a current asset, its parent workspace and hu…|Show in folder|workspace|
|<code>agents assets file</code>|`ID --operation list&#124;read&#124;image&#124;info&#124;chunk&#124;write&#124;mkdir&#124;move&#124;trash&#124;restore [--path PATH] [--to PATH] [--content TEXT] [--hash HASH] [--create] [--hidden] [--offset N] [--trash-id ID]`|User-only: use existing workspace operations without changing s…|Asset file editor|workspace|
|<code>agents conversation workspace</code>|`CONVERSATION [--employee ID]`|Read shared content paths and file rights. Groups have no per-e…|Group / channel workspace|chat|
|<code>agents conversation workspaces</code>|`[--employee ID]`|List shared conversation content locations; these are not emplo…|Shared content locations|chat|
|<code>agents conversation file</code>|`CONVERSATION --operation list&#124;read&#124;image&#124;info&#124;chunk&#124;write&#124;mkdir&#124;move&#124;trash&#124;restore [--path PATH] [--to PATH] [--content TEXT] [--hash HASH] [--expected-version VERSION] [--create] [--hidden] [--offset N] [--id TRASH_ID]`|Group members have equal shared-file rights including root and …|Shared file browser|chat|
|<code>agents conversation copy</code>|`--from JSON --to JSON`|Copy shared files/folders between allowed shared locations and …|Shared workspace copy|chat|
|<code>agents conversation transfer</code>|`ID [--cancel]`|Read or cancel your shared-workspace copy; queued is not comple…|Shared workspace copy progress|chat|
|<code>agents conversation file-open</code>|`CONVERSATION --path PATH --version VERSION`|User or Secretary: open the exact version of a shared group PDF…|Shared file viewer|operator|
|<code>agents conversation files</code>|`CONVERSATION [--state active&#124;trash --query TEXT --author all&#124;you&#124;employee --sort newest&#124;name&#124;size --offset N --limit N]`|List shared group files and images, including completed uploads…|Group shared files|chat|
|<code>agents conversation file-trash</code>|`CONVERSATION --files JSON`|Current group members have equal content rights: move 1–100 pub…|Delete shared files|chat|
|<code>agents conversation file-restore</code>|`CONVERSATION --files JSON`|Restore published group files by path and trash ID, rechecking …|Restore shared files|chat|
|<code>agents workspace pdf</code>|`PATH --employee ID [--operation info&#124;text&#124;page&#124;render --page N --limit N --width PX --to RELATIVE.png --expected-version VERSION --password PASSWORD]`|Read a PDF in an authorized employee workspace; page returns re…|Read and share document pages|workspace|
|<code>agents conversation member</code>|`CONVERSATION --employee ID --action add&#124;remove --expected-revision N`|Owner/Admin adds an Agent as Member or removes membership witho…|Conversation members|chat|
|<code>agents conversation audit</code>|`CONVERSATION [--before ID --limit N]`|Owner/Admin reads paged governance events with the actual actor…|Conversation audit history|chat|
|<code>agents conversation policy</code>|`CONVERSATION`|Read independent Owner/Admin/Member offices, moderation state a…|Conversation administration|chat|
|<code>agents conversation role</code>|`CONVERSATION --employee ID --role owner&#124;admin&#124;member --expected-revision N`|Owner/Admin may appoint or revoke Admins; only Owner transfers …|Conversation roles|chat|
|<code>agents conversation mute</code>|`CONVERSATION --member ID&#124;all --muted true&#124;false [--duration-seconds N] --expected-revision N`|Owner/Admin changes public posting restrictions; all restricts …|Conversation moderation|chat|
|<code>agents conversation silence</code>|`CONVERSATION --silent true&#124;false --expected-revision N`|Owner/Admin enables quiet conversation notices: messages remain…|Quiet notices|chat|
|<code>agents conversation notice-list</code>|`CONVERSATION [--offset N --limit N]`|Owner/Admin lists independent static notifications; these IDs n…|Conversation notifications|chat|
|<code>agents conversation notice-get</code>|`CONVERSATION --id ID`|Read one notification rule, saved text, publishing identity and…|Notification details|chat|
|<code>agents conversation notice-create</code>|`CONVERSATION --spec JSON&#124;@file --client-request-id ID`|Owner/Admin creates an idempotent static notice. Required spec:…|New notification|chat|
|<code>agents conversation notice-update</code>|`CONVERSATION --id ID --patch JSON&#124;@file --expected-revision N`|Edit text/rule/publisher or pause/resume with enabled. Rechecks…|Edit or pause notification|chat|
|<code>agents conversation notice-delete</code>|`CONVERSATION --id ID --expected-revision N`|Remove an independent notification and cancel pending occurrenc…|Delete notification|chat|
|<code>agents conversation notice-preview</code>|`CONVERSATION --rule JSON&#124;@file [--from ISO]`|Read the next five notice occurrences in the stated timezone. N…|Notification preview|chat|
|<code>agents conversation notice-history</code>|`CONVERSATION [--id ID --limit N --offset N]`|Read bounded static notice publication/skipped/cancelled histor…|Notification history|chat|
|<code>agents chat message-trash</code>|`ID --messages JSON`|Remove 1–200 group messages for everyone using edit revisions. …|Remove group messages|chat|
|<code>agents chat message-restore</code>|`ID --messages JSON`|Restore recoverable messages by tombstone revision, rechecking …|Restore group messages|chat|
|<code>agents chat trash</code>|`ID [--before N --limit N]`|Read recoverable removed-message metadata permitted to your cur…|Removed group messages|chat|
|<code>agents chat clear-history</code>|`ID --through N --confirm [--topic-id ID]`|Owner/Admin removes messages through the captured sequence, opt…|Clear group history|chat|
|<code>agents chat export</code>|`ID [--before N --limit N --topic-id ID]`|Export a page of published group content and attachment referen…|Export group history|chat|
|<code>agents chat invites</code>|`ID`|Owner/Admin lists local authenticated invite codes and their ex…|Group invitations|chat|
|<code>agents chat invite-create</code>|`ID --name TEXT --client-request-id KEY [--expires-at ISO --use-limit N --approval true&#124;false]`|Create a revocable local invite for already authenticated emplo…|New group invitation|chat|
|<code>agents chat invite-revoke</code>|`ID --invite-id ID`|Owner/Admin revokes an invitation immediately, including pendin…|Revoke invitation|chat|
|<code>agents chat join</code>|`ID --code TEXT [--employee ID]`|Redeem a local invite as your authenticated Agent identity; use…|Join group|chat|
|<code>agents chat join-requests</code>|`ID`|Owner/Admin lists persistent local join requests and current in…|Join requests|chat|
|<code>agents chat join-decide</code>|`ID --request-id ID --approve true&#124;false --expected-revision N`|Owner/Admin approves or declines one request after rechecking c…|Review join request|chat|
|<code>agents chat ban</code>|`ID --employee ID --banned true&#124;false`|Owner/Admin bans or unbans an employee in this group. Ban remov…|Group bans|chat|
|<code>agents chat react</code>|`ID --message-id ID --emoji TEXT --selected true&#124;false`|Set or remove one of your group message reactions. Uses actual …|Group reactions|chat|
|<code>agents chat pin</code>|`ID --message-id ID --pinned true&#124;false`|Owner/Admin or members with pin permission pin a published mess…|Group pins|chat|
|<code>agents chat thread</code>|`ID --message-id ID [--before N --limit N]`|Read a real group reply thread and root, including nested repli…|Message thread|chat|
|<code>agents chat details</code>|`ID`|Read group identity, description, appearance, member rights and…|Group overview|chat|
|<code>agents chat details-update</code>|`ID --patch JSON --expected-revision N [--apply-to-existing true&#124;false]`|Owner/Admin updates group settings. User or Secretary sets adva…|Group settings|chat|
|<code>agents chat member-tag</code>|`ID --tag TEXT [--employee ID]`|Set your own group tag; Owner/Admin may edit another member tag…|Member tag|chat|
|<code>agents chat topic-list</code>|`ID [--include-archived]`|List topics and message counts; General preserves pre-topic his…|Group topics|chat|
|<code>agents chat topic-create</code>|`ID --name NAME --client-request-id KEY [--icon TEXT --color COLOR]`|Create a topic with a stable retry identity under current group…|New topic|chat|
|<code>agents chat topic-update</code>|`ID --topic-id ID --patch JSON --expected-revision N`|Owner/Admin edits, pins, closes or archives a topic without rem…|Topic settings|chat|
|<code>agents chat poll-create</code>|`ID --spec JSON --client-request-id KEY [--topic-id ID]`|Publish a durable poll/quiz as the real caller. Multiple choice…|Create poll|chat|
|<code>agents chat poll-get</code>|`ID --poll-id ID`|Read results and your selections; anonymous voter identities an…|Poll results|chat|
|<code>agents chat poll-vote</code>|`ID --poll-id ID --options JSON`|Cast or withdraw your own vote as a current member. Equal votes…|Vote|chat|
|<code>agents chat poll-close</code>|`ID --poll-id ID --expected-revision N`|Creator or Owner/Admin closes voting without deleting results.|Close poll|chat|
|<code>agents chat poll-option</code>|`ID --poll-id ID --label TEXT`|Add an answer when open answers are enabled; quiz solutions sta…|Add poll option|chat|
|<code>agents chat checklist-create</code>|`ID --title TEXT --items JSON --client-request-id KEY [--topic-id ID --allow-add true&#124;false --allow-complete true&#124;false]`|Publish a checklist without completing any Mission. Assignees m…|Create checklist|chat|
|<code>agents chat checklist-get</code>|`ID --checklist-id ID`|Read items, completion actors and revision.|Checklist|chat|
|<code>agents chat checklist-check</code>|`ID --checklist-id ID --item-id ID --done true&#124;false`|Complete or reopen one item under the current policy. Equal sta…|Checklist completion|chat|
|<code>agents chat checklist-edit</code>|`ID --checklist-id ID --items JSON --expected-revision N [--title TEXT]`|Creator/Owner/Admin edits a checklist; permitted members may ap…|Edit checklist|chat|
|<code>agents conversation upload</code>|`--conversation group:ID --from JSON --path FILE --client-request-id KEY [--expected-version VERSION]`|Copy an own Aexus-workspace file into the group shared folder. …|Upload edited shared file|chat|
|<code>agents conversation upload-status</code>|`ID [--cancel]`|Read or cancel an uploaded shared-file copy. Only completed mea…|Shared upload progress|chat|
|<code>agents workspace catalog</code>|`[--employee ID&#124;self]`|Return the employee’s assigned centralized or cloud execution w…|Employee workspace selector|chat|
|<code>agents conversation entry</code>|`CONVERSATION --id ENTRY_ID`|Read a complete published private/group/channel entry, links, r…|Published content and files|chat|
|<code>agents conversation download</code>|`CONVERSATION --entry-id ID --attachment-id ID --client-request-id KEY [--workspace WORKSPACE_ID --employee ID --path DIR --name FILENAME]`|Copy one published private/group/channel attachment into your o…|Download to employee workspace|chat|
|<code>agents conversation download-local</code>|`CONVERSATION --entry-id ID --attachment-id ID --path ABSOLUTE_FILE [--overwrite]`|User/Secretary: stream a published private/group/channel file o…|Save attachment to chosen Mac path|chat|
|<code>agents conversation download-status</code>|`ID [--cancel]`|Read your attachment copy progress, final path or failure; canc…|Attachment copy progress|chat|
|<code>agents channel post-trigger-list</code>|`CHANNEL_ID`|Read per-Agent post-count rules and progress. Owner/Admin sees …|Channel post-count rules|chat|
|<code>agents channel post-trigger-set</code>|`CHANNEL_ID --employee ID --every-posts N --prompt TEXT --enabled true&#124;false --expected-revision N`|Retired: channels are read-only feeds; employees explicitly use…|Per-Agent post-count editor|chat|
|<code>agents channel post-trigger-remove</code>|`CHANNEL_ID --employee ID --expected-revision N`|Retired: channel count-rule writes are disabled and old active …|Remove post-count rule|chat|
|<code>agents channel post-trigger-history</code>|`CHANNEL_ID [--employee ID --offset N --limit N]`|Read counted batches and actual queued/running/completed/failed…|Channel batch history|chat|
|<code>agents channel post-trigger-batch</code>|`CHANNEL_ID --batch-id ID [--offset N --limit N]`|Read the exact counted batch with paged complete posts and expl…|Batch source posts|chat|
|<code>agents card profile</code>|`ID [--offset N] [--limit N]`|Read employee identity, authorized memberships and named worksp…|Employee profile|employee.read|
|<code>agents view list</code>|—|List application views and their shared data contracts|Shared views / group conversations|operator|
|<code>agents hub search</code>|`QUERY [--scope all&#124;messages&#124;channels&#124;library] [--limit N]`|Cross-domain instant search across Bots messages, News channels…|Global command palette (⌘K)|operator|
|<code>agents view select</code>|`library&#124;messages&#124;news [--section overview&#124;files&#124;search&#124;hosts]`|Switch between Bots, Channels and Library.|Main views|operator|
|<code>agents chat list</code>|`[--kind group&#124;channel]`|List groups and Bots channels for the current authenticated mem…|Shared views / group & channel conversations|chat|
|<code>agents chat create</code>|`--name NAME [--kind group&#124;channel] [--members JSON] [--owner-id ID] [--storage JSON] [--host HOST_ID] [--storage-dir PATH] [--folder-name SLUG] [--client-request-id ID]`|Create a group or Bots broadcast channel (kind=channel isolates…|Shared views / group & channel conversations|chat|
|<code>agents chat update</code>|`ID (--patch JSON&#124;@file &#124; [--name NAME] [--members JSON&#124;@file]) [--expected-revision N]`|Conversation Owner/Admin: edit group name and membership; Aexus…|Shared views / group conversations|chat|
|<code>agents chat delete</code>|`ID`|Conversation Owner (or the human user) removes a group; Admin c…|Shared views / group conversations|chat|
|<code>agents chat mute</code>|`ID --member EMPLOYEE_ID&#124;all [--for SECONDS &#124; --off]`|Conversation Owner/Admin: mute visible posts; Aexus rank grants…|Group member moderation|chat|
|<code>agents chat get</code>|`ID`|Read group metadata and member identities|Shared views / group conversations|chat|
|<code>agents chat history</code>|`ID [--before SEQUENCE &#124; --around MESSAGE_ID] [--topic-id ID --limit 50]`|Read published group messages with pagination|Shared views / group conversations|chat|
|<code>agents chat search</code>|`ID [--query TEXT] [--author-id ID] [--has-media any&#124;image&#124;file] [--topic-id ID] [--before SEQUENCE] [--limit 30]`|Search visible published messages, attachment names and visual …|Shared views / group search|chat|
|<code>agents chat retry</code>|`ID --message MESSAGE_ID [--members JSON]`|User/Secretary: retry only failed undelivered original recipien…|Message delivery recovery|operator|
|<code>agents chat steer</code>|`ID --message MESSAGE_ID [--members JSON]`|User/Secretary: promote a queued group message into active stee…|Message delivery steering|operator|
|<code>agents chat reassign</code>|`ID --message MESSAGE_ID --from EMPLOYEE_ID --to TARGET_EMPLOYEE_ID [--note TEXT]`|User/Secretary: hand off a group message task from one recipien…|Message delivery reassignment|operator|
|<code>agents chat file</code>|`ID --path PATH [--operation info&#124;image&#124;read&#124;chunk] [--offset N]`|Read a published group attachment as an authenticated member|Group attachments|chat|
|<code>agents chat context</code>|`ID [--message ID]`|Read published group context and concise reporting policy|Shared views / group conversations|chat|
|<code>agents chat send</code>|`ID [--text TEXT] [--image PATH ... --file PATH ...] [--images JSON] [--files JSON] [--grid PRESET --columns N --aspect RATIO --captions JSON --blocks JSON] [--layout PRESET&#124;JSON] [--mentions JSON&#124;all] [--mode enqueue&#124;steer] [--client-message-id ID] [--reply-to ID] [--reply-quote JSON] [--reply-conversation REF] [--reply-text-only] [--composer-selections JSON] [--skill-ids JSON]`|Deliver to current members; mentions and user replies select wo…|Shared views / group conversations|chat|
|<code>agents chat edit</code>|`ID --message MESSAGE_ID --text TEXT [--file PATH] --expected-revision N`|User or Secretary: correct user-authored published group text o…|Group message editing|operator|
|<code>agents chat post</code>|`ID [--text TEXT] [--image PATH ... --file PATH ...] [--images JSON] [--files JSON] [--grid PRESET --columns N --aspect RATIO --captions JSON --blocks JSON] [--layout PRESET&#124;JSON] [--mentions JSON] [--kind summary&#124;decision&#124;blocker&#124;question&#124;result&#124;message] [--reply-to ID] [--reply-quote JSON] [--reply-conversation REF] [--reply-text-only] [--client-message-id ID]`|Explicitly publish a group or Bot channel message. Supports rep…|Shared views / group conversations|chat|
|<code>agents chat acknowledge</code>|`ID [--message ID &#124; --message-ids JSON] [--topic-id ID --exact]`|User or Secretary: explicitly mark a topic or exact message set…|Shared views / group conversations|operator|
|<code>agents chat migrate</code>|`GROUP_ID [--host HOST_ID &#124; --local] [--storage-dir PATH] [--folder-name SLUG] [--mode create&#124;bind] [--keep-source] [--dry-run] [--wait] [--expected-revision N] [--client-request-id ID]`|User or Secretary: migrate a Group or Bot Channel storage folde…|Migrate group / bot-channel storage|operator|
|<code>agents chat migrate-status</code>|`[JOB_ID &#124; --job JOB_ID &#124; --group GROUP_ID] [--cancel]`|User or Secretary: inspect progress or cancel an active or rece…|Group migration progress|operator|
|<code>agents system info</code>|—|Read Core host OS, architecture and deployment capabilities|后端信息|identity|
|<code>agents system directories</code>|`[--path PATH]`|Browse directories on the Core host (user or Secretary)|后端目录选择|operator|
|<code>agents engine capabilities</code>|`--engine codex&#124;claude&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity`|Read adapter capabilities, workspace modes and employee kinds b…|创建员工能力检查|identity|
|<code>agents engine providers</code>|`--engine codex&#124;claude&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity`|Read every native provider/router and saved profile with active…|Native engine provider catalog|operator|
|<code>agents engine list</code>|—|List registered Coding Agent adapters and public configuration|引擎管理|operator|
|<code>agents engine check</code>|`--engine ID [--host-id ID] [--force]`|Check executable, protocol and authentication without inference|引擎检测|operator|
|<code>agents engine probe</code>|`--engine ID --confirm [--model ID]`|Explicit, potentially billed OK-only inference on the Core host…|引擎测试调用|operator|
|<code>agents engine configure</code>|`--engine ID --data JSON&#124;@file`|Set native executable/SDK paths or restore native mode (user or…|引擎配置|operator|
|<code>agents engine install-plan</code>|`--engine ID`|Read the pinned official package and Core-host install destinat…|引擎安装|operator|
|<code>agents engine install</code>|`--engine ID --confirm`|Install a pinned engine into application storage, never global …|引擎安装|operator|
|<code>agents engine install-status</code>|`ID`|Read bounded installation progress without credentials|引擎安装|operator|
|<code>agents engine cancel-install</code>|`ID`|Cancel an application-owned installation|引擎安装|operator|
|<code>agents engine login</code>|`--engine codex`|Start official Codex device authorization on the Core host|Codex 登录|operator|
|<code>agents engine login-status</code>|`ID`|Read device authorization progress|Codex 登录|operator|
|<code>agents engine cancel-login</code>|`ID`|Cancel a pending device authorization|Codex 登录|operator|
|<code>agents transfer upload-begin</code>|`--to JSON&#124;@file --name NAME --bytes N`|Begin a scoped upload with a hidden staging file|浏览器文件上传|operator|
|<code>agents transfer upload-chunk</code>|`ID --offset N --data BASE64&#124;--data-file FILE`|Write the next bounded upload chunk|浏览器文件上传|operator|
|<code>agents transfer upload-commit</code>|`ID`|Atomically publish a completed upload without overwriting exist…|浏览器文件上传|operator|
|<code>agents transfer upload-abort</code>|`ID`|Cancel and clean an upload owned by this client|浏览器文件上传|operator|
|<code>agents transfer download-save</code>|`--from JSON --path PATH [--overwrite]`|User-only: stream a scoped download to a Core-host file, or cho…|Save attachment|operator|
|<code>agents transfer open-local</code>|`--from JSON&#124;@file`|User-only: directly open a local Core-host attachment in the OS…|Open local attachment|operator|
|<code>agents transfer file-thumbnail</code>|`--from JSON&#124;@file`|User-only: return a cached slide/page preview thumbnail for a l…|Attachment thumbnail|operator|
|<code>agents transfer download-info</code>|`--from JSON&#124;@file`|Read download size and version|浏览器文件下载|operator|
|<code>agents transfer download-chunk</code>|`--from JSON&#124;@file --offset N [--modified-at N]`|Read a bounded file chunk and reject a changed version|浏览器文件下载|operator|
|<code>agents auth whoami</code>|—|Read authenticated caller and management role|管理与协同|identity|
|<code>agents auth agent-token</code>|`ID`|Issue or read an employee API credential (user only)|管理与协同|operator|
|<code>agents auth revoke</code>|`ID`|Revoke employee API credentials (user only)|管理与协同|operator|
|<code>agents api list</code>|`[--prefix DOMAIN --search TEXT --all --compact --offset N --limit N]`|Discover APIs by domain or keyword. compact returns paged summa…|管理与协同|identity|
|<code>agents api describe</code>|`COMMAND [--all]`|Read an API schema; --all includes commands outside the caller …|管理与协同|identity|
|<code>agents api docs</code>|`[DOCUMENT &#124; --document DOCUMENT]`|Read the shared documentation index or a Core/plugin document; …|管理与协同|identity|
|<code>agents api result</code>|`ID [--path JSON_POINTER --offset N --limit N]`|Read a large native-tool response already received by this call…|原生工具结果分页|identity|
|<code>agents avatar list</code>|`[--query NAME] [--style STYLE] [--status active&#124;archived&#124;all] [--all]`|Read the live character catalog: enabled state, exact IDs, styl…|人物形象目录|identity|
|<code>agents avatar get</code>|`ID`|Read one active or archived character, its usage count, enabled…|人物形象信息|identity|
|<code>agents avatar update</code>|`ID --enabled true&#124;false [--expected-revision N]`|User or Secretary: enable/archive a registered character immedi…|启用或归档角色|operator|
|<code>agents session acknowledge</code>|`--employee ID --reply-id ID`|User-only acknowledgement of the exact displayed reply; stale a…|可见回复已读|operator|
|<code>agents management topology</code>|`[--creator self&#124;others&#124;operator&#124;unknown&#124;EMPLOYEE_ID]`|Read role topology and employee nodes with creation provenance,…|管理与协同|topology|
|<code>agents management activity</code>|—|Read live communication and delegated tasks; highlighted is a m…|管理交互连线|topology|
|<code>agents management roles</code>|—|List employee-owned role policies: Employee, Manager and Govern…|职位权限|identity|
|<code>agents management bind</code>|`--employee ID [--manager ID]`|Add one persistent source-to-employee arrow; multiple managers …|常驻有向连线|relation|
|<code>agents management unbind</code>|`--employee ID [--manager ID] &#124; RELATION_ID`|Remove only the selected persistent arrow, including a creator …|取消常驻连线|relation|
|<code>agents management request</code>|`--employee ID [--manager ID]`|Deprecated permission request; use management.bind for a visual…|已停用的管理关系操作|relation|
|<code>agents management decide</code>|`ID approve&#124;deny`|Deprecated permission approval; visual bindings need no approva…|已停用的管理关系操作|operator|
|<code>agents management global</code>|`ID on&#124;off`|User or Secretary compatibility alias: assign Governor or demot…|旧接口兼容|operator|
|<code>agents card management-role</code>|`ID employee&#124;manager&#124;governor&#124;secretary`|Assign a role; Secretary administers the app and lower roles, o…|管理与协同|operator|
|<code>agents card access-mode</code>|`ID trusted&#124;isolated`|Set trusted or isolated engine execution|管理与协同|operator|
|<code>agents session status</code>|`[--employee ID]`|Read lightweight employee activity without full transcripts|管理与协同|employee.read|
|<code>agents shared info</code>|—|Locate the checkout Shared directory|共享中转站物理目录|operator|
|<code>agents view shared</code>|`on&#124;off`|Show or hide the shared transfer drawer without closing the con…|共享中转站侧栏|operator|
|<code>agents transfer start</code>|`--from JSON&#124;@file --to JSON&#124;@file`|Copy a file or directory between local, shared and employee wor…|跨工作区拖放复制|operator|
|<code>agents transfer list</code>|—|List transfer progress and results for this service run|传输列表|operator|
|<code>agents transfer get</code>|`ID`|Read a transfer result and byte progress|传输进度|operator|
|<code>agents transfer cancel</code>|`ID`|Cancel a queued or running copy; preserve source files|取消传输|operator|
|<code>agents settings get</code>|—|Read independent Library, Bots and Channels appearances, shared…|应用设置|operator|
|<code>agents engine models</code>|`--engine codex&#124;claude&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity [--kind worker&#124;cloud-native-worker] [--host-id ID] [--model MODEL]`|List available models before employee creation, without inferen…|创建员工和默认模型设置|operator|
|<code>agents settings set</code>|`[--view chats&#124;library&#124;messages&#124;news &#124; --view-appearance JSON&#124;@file] [--message-wallpaper JSON&#124;@file] [--library-item-order JSON&#124;@file] [--keep-background-tasks-running on&#124;off] [--employee-workspaces-root PATH] [--language en&#124;zh-CN] [--theme violet&#124;blue&#124;mint&#124;teal&#124;cyan&#124;rose&#124;coral&#124;amber&#124;indigo&#124;graphite&#124;custom&#124;white&#124;light&#124;space&#124;black&#124;midnight&#124;sage] [--theme-color #RRGGBB] [--in-app-link-color #RRGGBB] [--external-link-color #RRGGBB] [--default-permission default&#124;acceptEdits&#124;bypassPermissions] [--explorer-width N] [--explorer-collapsed on&#124;off] [--explorer-tree-collapsed on&#124;off] [--asset-drawer-width N] [--terminal-height N] [--page-zoom N] [--sidebar-width N] [--default-codex-model ID] [--default-claude-model ID] [--default-cline-model ID] [--default-pi-model ID]`|Patch independent view appearances, link colors, shared setting…|外观、链接颜色、侧栏与工作区目录设置|operator|
|<code>agents view get</code>|—|Read service-owned navigation, including without a window|当前面板|operator|
|<code>agents view open</code>|`library&#124;messages&#124;news&#124;employee&#124;conversation&#124;clone&#124;initialization&#124;plugin&#124;settings [--setting library&#124;schedules] [--section overview&#124;files&#124;search&#124;hosts] [--host-id ID] [--query TEXT] [--name NAME] [--employee ID &#124; --chat GROUP_ID &#124; --channel CHANNEL_ID] [--source SOURCE_ID] [--plugin ID]`|Open Bots, Channels, Settings (including Library), a form, or a…|打开资料或会话|operator|
|<code>agents view close</code>|—|Close the current panel after saving workspace edits; keep engi…|× / Escape / 收起面板|operator|
|<code>agents view details</code>|`on&#124;off`|Show or hide employee details inside a conversation|员工资料 / 返回会话|operator|
|<code>agents status</code>|—|Is the app running, and how many sessions are live|The app window being open|operator|
|<code>agents session inbox</code>|—|Read bounded direct-message previews for authorized employees; …|Message conversation list|employee.read|
|<code>agents session list</code>|`[--live] [--summary]`|List stored employee cards (or live sessions with --live)|Employee directory|employee.read|
|<code>agents session new</code>|`[--engine claude&#124;codex&#124;cline&#124;pi&#124;opencode&#124;kilo&#124;deepseek&#124;antigravity] [--folder-name NAME] [--model M]`|Create a session|创建员工|operator|
|<code>agents session rename</code>|`<card-or-session-id> <title>`|Rename an employee and its one conversation without moving the …|会话名称 / 员工名牌|operator|
|<code>agents session open</code>|`<cardId>`|Open a stored card (resumes its engine context)|Clicking an employee|employee.message|
|<code>agents session send</code>|`<id> <text> &#124; --employee ID --text TEXT [--source-view chats&#124;library&#124;messages&#124;news&#124;company&#124;plan] [--client-message-id ID] [--images JSON] [--files JSON] [--reply-to MESSAGE_ID] [--reply-quote JSON] [--reply-conversation REF] [--reply-text-only]`|Send a message to a Worker session|对话输入框|employee.message|
|<code>agents host fingerprints</code>|`<id>`|Read SSH host key fingerprints without trusting them|查看主机指纹|operator|
|<code>agents host trust</code>|`<id> --fingerprint SHA256:...`|Trust an explicitly confirmed and matching SSH host fingerprint|确认信任主机|operator|
|<code>agents host terminal-open</code>|`<id> [--directory PATH --cols N --rows N]`|Open a persistent SSH PTY without an employee|Library 云主机工作台|operator|
|<code>agents host terminal-list</code>|`<id>`|List host PTYs|Library 云主机工作台|operator|
|<code>agents host terminal-read</code>|`<id> --terminal ID [--cursor N --wait-ms N]`|Read incremental host PTY output, optionally waiting up to 1500…|Library 云主机工作台|operator|
|<code>agents host terminal-input</code>|`<id> --terminal ID --data TEXT&#124;--file FILE [--enter]`|Send host PTY input and control keys|Library 云主机工作台|operator|
|<code>agents host terminal-resize</code>|`<id> --terminal ID --cols N --rows N`|Resize a host PTY|Library 云主机工作台|operator|
|<code>agents host terminal-close</code>|`<id> --terminal ID`|Close a host PTY|Library 云主机工作台|operator|
|<code>agents host exec</code>|`<id> --command COMMAND&#124;--command-file FILE [--directory PATH --timeout SECONDS]`|Execute a management command exclusively on the registered remo…|远端管理命令|operator|
|<code>agents host list</code>|`[--os linux&#124;macos&#124;windows] [--distribution ubuntu&#124;kali&#124;ID] [--summary] [--credentials]`|Discover the shared host registry; credentials optionally inclu…|Library 云主机工作台|topology|
|<code>agents host get</code>|`<id>`|Read a cloud host connection record|Library 云主机工作台|host.read|
|<code>agents host create</code>|`--data @host.json`|Create a cloud host in the shared registry|Library 云主机工作台|operator|
|<code>agents host update</code>|`<id> --data @patch.json`|Edit host connection and credentials|Library 云主机工作台|operator|
|<code>agents host remove</code>|`<id>`|Remove an unbound cloud host|Library 云主机工作台|operator|
|<code>agents host reorder</code>|`--ids JSON`|User or Secretary: reorder cloud hosts atomically; omitted host…|Library 云主机侧栏拖拽排序|operator|
|<code>agents host check</code>|`<id>`|Check SSH connectivity for a registered cloud host|Library 云主机工作台与连接灯|operator|
|<code>agents host directories</code>|`<id> [--path PATH]`|Browse existing directories on a registered cloud host|Library 云主机工作台|operator|
|<code>agents host credentials</code>|`<id>`|Read authorized host password and registered private key, known…|Library 云主机工作台|host.read|
|<code>agents engine remote-check</code>|`--host-id ID --engine codex&#124;claude [--directory PATH]`|Check a Cloud Host native CLI, protocol, authentication and wor…|Cloud Native Worker 创建前检查|operator|
|<code>agents engine remote-sessions</code>|`--host-id ID --engine codex&#124;claude`|List native sessions on the selected Cloud Host|绑定已有云端会话|operator|
|<code>agents card native-bind</code>|`<employee-id> <native-session-id>`|Bind an existing remote native session without taking deletion …|绑定远端原生会话|operator|
|<code>agents session follow</code>|`<id> [--raw]`|Stream a session’s events until its turn ends|Watching the transcript|employee.read|
|<code>agents session transcript</code>|`<id> &#124; --employee ID [--limit N] [--thinking]`|Read the full conversation by default, or its last 1–1000 items…|The transcript pane|employee.read|
|<code>agents session interrupt</code>|`<id>`|Stop the current turn|The “■ Stop” button|employee.message|
|<code>agents session close</code>|`<id>`|Close a live engine while retaining the employee and history|CLI 显式结束引擎|operator|
|<code>agents session info</code>|`<id> &#124; --employee ID`|Read employee/session information; session.status returns stabl…|The toolbar dropdowns|employee.read|
|<code>agents session activity</code>|`<id> &#124; --employee ID`|Read current activity or an unread reply by stable employee or …|员工活动气泡|employee.read|
|<code>agents session snapshot</code>|`<id>`|Full frontend state|The conversation and toolbar|employee.read|
|<code>agents session search</code>|`<query>`|Search employees and workspaces|Office search|operator|
|<code>agents approval list</code>|`<id>`|Pending tool permissions|Permission requests|operator|
|<code>agents approval respond</code>|`<id> <requestId> allow&#124;deny [--answers JSON] [--form JSON]`|Answer a tool permission|Allow / Decline|operator|
|<code>agents config engine</code>|`<card-or-live-id> ENGINE`|Retired: always rejects; delete the employee and create a new o…|创建后引擎固定|operator|
|<code>agents config model</code>|`<id> <model>`|Change model|Model dropdown|employee.configure|
|<code>agents config remote-admin</code>|`<id> on&#124;off`|Explicitly authorize SSH-user administration on a cloud Codex w…|远端主机管理权限|operator|
|<code>agents config permission</code>|`<id> <mode>`|Change permission mode for an opened native session; use sessio…|🔒 dropdown|operator|
|<code>agents config thinking</code>|`<id> on&#124;off`|Toggle thinking|🧠 toggle|employee.configure|
|<code>agents config effort</code>|`<id> <level&#124;default>`|Change effort level|⚡ dropdown|employee.configure|
|<code>agents config plan</code>|`<id> on&#124;off`|Switch the official planning mode|计划模式|employee.configure|
|<code>agents external open</code>|`<https-url>`|Validate an external URL and open it when a desktop is attached|原生授权链接|operator|
|<code>agents engine inspect</code>|`<id> [capabilities&#124;skills&#124;mcp&#124;account&#124;usage&#124;config]`|Inspect an opened native session; use id=sessionId from session…|引擎工具面板|operator|
|<code>agents engine skill</code>|`<id> <name> [prompt]`|Invoke a discovered engine skill|使用技能|operator|
|<code>agents session steer</code>|`<id> <text> [--source-view chats&#124;library&#124;messages&#124;news&#124;company&#124;plan]`|Append instructions to the active native turn with optional per…|运行中追加|operator|
|<code>agents session background</code>|`<id>`|List agent-owned background terminals|后台进程|operator|
|<code>agents session background-stop</code>|`<id> [--process ID]`|Stop one or all agent-owned background terminals|停止后台进程|operator|
|<code>agents session review</code>|`<id> [--base BRANCH&#124;--commit SHA&#124;--instructions TEXT]`|Run native Codex review for a chosen target|/review|operator|
|<code>agents session enqueue</code>|`<id> <text> &#124; --employee ID --text TEXT [--source-view chats&#124;library&#124;messages&#124;news&#124;company&#124;plan] [--client-message-id ID] [--images JSON] [--files JSON] [--reply-to MESSAGE_ID] [--reply-quote JSON] [--reply-conversation REF] [--reply-text-only]`|Queue a message after the active turn|排队发送|employee.message|
|<code>agents session queue</code>|`<id>`|List queued messages|待发送消息|employee.read|
|<code>agents session dequeue</code>|`<id> <messageId>`|Remove a queued message|取消排队|employee.message|
|<code>agents session export</code>|`<id> [--format markdown&#124;json] [--path RELATIVE]`|Export conversation into the employee workspace|导出会话|operator|
|<code>agents view tools</code>|`<skills&#124;mcp&#124;account&#124;usage&#124;config&#124;export&#124;off>`|Open or close the engine tools panel|引擎工具面板|operator|
|<code>agents config fast</code>|`<id> on&#124;off`|Set the official Fast service tier|Fast 速度开关|employee.configure|
|<code>agents commands run</code>|`<id> /command [args]`|Execute a discovered slash command through shared Core|斜杠命令|operator|
|<code>agents commands list</code>|`<id> [--filter X] [--all]`|Slash commands available to a session|The “/” menu|operator|
|<code>agents commands complete</code>|`<id> <name>`|What Tab would insert|Tab/⏎ in the “/” menu|operator|
|<code>agents card rename</code>|`<cardId> <title>`|Rename an employee without moving its working folder|员工资料中的名字|operator|
|<code>agents card remove</code>|`<cardId> [cardId ...] [--delete-workspace]`|Remove selected employees and owned sessions; optionally delete…|侧栏编辑 · 多选员工 · 一次确认删除|employee.delete|
|<code>agents card clone</code>|`<id> --title NAME [--folder-name NAME] [--directory-mode default&#124;bind] [--cwd PATH] [--engine E] [--kind worker&#124;cloud-native-worker] [--host-id ID &#124; --local] [--remote-dir PATH] [--model ID&#124;default] [--effort LEVEL] [--thinking on&#124;off] [--permission-mode MODE] [--access-mode trusted&#124;isolated] [--context-mode auto&#124;native&#124;native-seeded&#124;portable] [--include-workspace-memory &#124; --no-workspace-memory] [--copy-workspace-files]`|Clone an employee across any engine or host with an independent…|克隆员工|operator|
|<code>agents card clone-preview</code>|`<id> [--engine E] [--kind worker&#124;cloud-native-worker] [--host-id ID &#124; --local] [--remote-dir PATH] [--title NAME] [--folder-name NAME] [--directory-mode default&#124;bind] [--cwd PATH] [--no-workspace-memory]`|Preview clone context availability, recommended continuity tier…|克隆员工预览|employee.read|
|<code>agents card migrate</code>|`<id> [--host-id ID &#124; --local] [--kind worker&#124;cloud-native-worker] [--cwd PATH] [--remote-dir PATH] [--folder-name SLUG] [--directory-mode default&#124;bind] [--access-mode trusted&#124;isolated] [--preserve-context &#124; --no-preserve-context] [--keep-source] [--model ID] [--dry-run] [--wait] [--client-request-id ID]`|Migrate an existing employee workspace and execution host in-pl…|迁移员工工作区|operator|
|<code>agents card migrate-status</code>|`[JOB_ID &#124; --job JOB_ID &#124; --employee ID] [--cancel]`|Inspect progress or cancel an active or recent employee storage…|员工迁移进度|operator|
|<code>agents card initialize</code>|`<employee-id> [--model ID] [--effort LEVEL] [--skip-probe]`|Optional warm-up probe or instant recovery (--skip-probe) for a…|员工预热或恢复|employee.message|
|<code>agents card create</code>|`--title NAME [--folder-name NAME] [--directory-mode default&#124;bind] [--cwd PATH] [--host-id ID --remote-dir PATH] [--character NAME --avatar-style anime&#124;chibi &#124; --avatar ID] [--profession TEXT] [--management-role employee&#124;manager&#124;governor&#124;secretary] [--kind worker&#124;cloud-native-worker] [--engine E] [--model ID] [--thinking on&#124;off] [--effort LEVEL] [--client-request-id ID]`|Create an employee in Message view under the centralized local …|添加员工|employee.create|
|<code>agents card avatar</code>|`<employee-id> [--avatar ID &#124; --character NAME --avatar-style anime&#124;chibi]`|Set a controlled employee appearance and palette; omit appearan…|员工人物形象|employee.configure|
|<code>agents card update</code>|`<cardId> [--title NAME] [--avatar ID &#124; --character NAME --avatar-style STYLE] [--profession TEXT]`|Edit employee profile with {id,patch:{...}}; profession is the …|员工资料|operator|
|<code>agents schedule schema</code>|—|Describe the host scheduling contract|CLI 调度基础，供插件复用|schedule|
|<code>agents schedule status</code>|—|Read scheduler health and active runs|CLI 调度基础，供插件复用|schedule|
|<code>agents schedule list</code>|`[--employee ID --source NAMESPACE]`|Read raw saved schedules, including orphan records for applicat…|Schedule list|schedule|
|<code>agents schedule get</code>|`ID`|Read the exact saved configuration and revision, even when its …|Schedule details|schedule|
|<code>agents schedule create</code>|`--spec JSON&#124;@file [--client-request-id KEY]`|Schedule an existing employee or yourself; supports timed, recu…|Schedule create|schedule|
|<code>agents schedule update</code>|`ID --patch @file.json [--expected-revision N]`|Update an idle schedule; full action/rule replacement, optional…|Schedule update|schedule|
|<code>agents schedule pause</code>|`ID [--expected-revision N]`|Pause future triggers without stopping the current run|Schedule pause|schedule|
|<code>agents schedule resume</code>|`ID [--expected-revision N]`|Resume future triggers after rechecking the current target and …|Schedule resume|schedule|
|<code>agents schedule delete</code>|`[ID &#124; --ids JSON] [--expected-revision N &#124; --expected-revisions JSON]`|Delete selected schedules, including orphaned records for Secre…|Schedule delete|schedule|
|<code>agents schedule preview</code>|`[ID [--patch JSON&#124;@file] &#124; --spec @file.json] [--after ISO --count N]`|Preview saved or draft occurrences without executing; a saved j…|Schedule preview|schedule|
|<code>agents schedule run</code>|`ID [--expected-revision N]`|Run once now; may use a model, does not consume the next occurr…|Schedule run|schedule|
|<code>agents schedule history</code>|`[ID] [--employee ID --limit N]`|Read durable run and job IDs, exact execution times and outcome…|Schedule history|schedule|
|<code>agents schedule trigger</code>|`ID --event-id KEY`|Submit a deduplicated signal to an event schedule; current call…|Schedule trigger|schedule|
|<code>agents schedule cancel</code>|`ID`|Cancel an active run, preserving its history|Schedule cancel|schedule|
|<code>agents plugin list</code>|—|List installed software plugins|软件插件|plugin|
|<code>agents plugin describe</code>|`<id>`|Read a plugin manifest, API schema and Markdown guide|插件信息|plugin|
|<code>agents plugin install</code>|`<directory>`|Install a compatible local plugin package|CLI 安装插件|operator|
|<code>agents plugin resources</code>|`--id PLUGIN [--workspace PATH]`|List plugin pages/content and effective rights; employees see o…|Plugin content authorization|plugin|
|<code>agents plugin access</code>|`--id PLUGIN [--workspace PATH --resources JSON --employees JSON --expected-revision N]`|User or Secretary: read or replace per-employee read/write/crea…|Plugin content authorization|operator|
|<code>agents plugin call</code>|`<id> <method> [--params JSON] [--raw]`|Invoke the shared plugin runtime; raw preserves the JSON-RPC er…|插件中的操作|plugin|
|<code>agents plugin open</code>|`<id> [--workspace PATH&#124;--employee ID]`|Open or focus an independent plugin window|独立插件窗口|operator|
|<code>agents plugin windows</code>|—|List plugin window state, also in headless mode|独立插件窗口|operator|
|<code>agents plugin place</code>|`<windowId> --x N --y N --width N --height N`|Move and resize a plugin window|独立插件窗口|operator|
|<code>agents plugin mode</code>|`<windowId> normal&#124;minimized&#124;maximized&#124;fullscreen`|Change native plugin window state|插件窗口最小化、还原与全屏|operator|
|<code>agents plugin dismiss</code>|`<windowId>`|Save and close an independent plugin window|独立插件窗口|operator|
|<code>agents plugin view</code>|`<id> [--workspace PATH&#124;--employee ID]`|Open a plugin view in its managed root or selected scope|插件工作空间|operator|
|<code>agents plugin close</code>|`<viewId>`|Close an embedded plugin view|关闭工作空间|operator|
|<code>agents workspace docs</code>|`--employee ID`|Prepare shared documentation and authorized CLI entry points wi…|自动准备 Agent 文档|workspace|
|<code>agents workspace suggest</code>|`[--title NAME] [--folder-name NAME] [--entity-kind employee&#124;group&#124;bot-channel&#124;channel] [--entity-id ID] [--directory-mode default&#124;bind] [--host-id ID &#124; --local] [--remote-dir PATH]`|Suggest a clean, collision-safe ASCII English workspace directo…|默认工作目录|operator|
|<code>agents workspace choose</code>|`[--path PATH]`|Choose a folder in the desktop directory picker|选择文件夹|operator|
|<code>agents remote check</code>|`--employee ID &#124; --host-id ID [--remote-dir PATH] &#124; --remote-host HOST --remote-dir PATH`|Check SSH and the target working directory; return remote OS de…|云端工作目录诊断|operator|
|<code>agents terminal open</code>|`--employee ID [--cols N --rows N]`|Open a PTY in the employee working directory|新建终端|operator|
|<code>agents terminal list</code>|`[--employee ID]`|List employee terminals|终端标签|operator|
|<code>agents terminal read</code>|`ID [--cursor N]`|Read terminal output since an offset|终端输出|operator|
|<code>agents terminal input</code>|`ID --data TEXT [--enter]`|Send terminal input, including control keys|终端输入|operator|
|<code>agents terminal resize</code>|`ID --cols N --rows N`|Resize the PTY|终端尺寸|operator|
|<code>agents terminal close</code>|`ID`|Close a terminal and its shell|关闭终端|operator|
|<code>agents workspace reveal</code>|`--from JSON&#124;@file`|User-only: reveal an existing scoped Core-host file or folder i…|Open in Finder|workspace|
|<code>agents workspace list</code>|`[path] [--shared&#124;--employee ID]`|List real workspace files|文件目录|workspace|
|<code>agents workspace image</code>|`<path> [--shared&#124;--employee ID]`|Read a scoped image for preview or model input|图片预览和附件|workspace|
|<code>agents workspace read</code>|`<path> [--shared&#124;--employee ID]`|Read a workspace file|文件预览|workspace|
|<code>agents workspace write</code>|`<path> [--shared&#124;--employee ID] --content TEXT&#124;--base64-file IMAGE_B64 [--hash HASH]`|Save text or a PNG/JPEG/GIF/WebP image in a workspace|保存文件或粘贴截图|workspace|
|<code>agents workspace mkdir</code>|`<path> [--shared&#124;--employee ID]`|Create a folder|新建文件夹|workspace|
|<code>agents workspace move</code>|`<path> --to PATH [--shared&#124;--employee ID]`|Rename or move a file|重命名文件|workspace|
|<code>agents workspace trash</code>|`<path> [--shared&#124;--employee ID]`|Move a file to recoverable workspace trash|移到回收站|workspace|
|<code>agents workspace restore</code>|`--id ID [--shared&#124;--employee ID]`|Restore a trashed file|撤销删除|workspace|
|<code>agents ui view</code>|—|Which view is showing (library, messages, news, or a session)|The screen itself|operator|
|<code>agents ui dom</code>|`[--sel CSS]`|Query the live interface|The screen itself|operator|
|<code>agents ui text</code>|—|All visible text, as rendered|The screen itself|operator|
|<code>agents ui click</code>|`<selector>`|Click an element in the interface|That click|operator|
|<code>agents ui type</code>|`<selector> <text>`|Type into an input|That typing|operator|
|<code>agents ui wait</code>|`<selector> [--timeout ms]`|Wait for an element to appear|Waiting for the UI to catch up|operator|
|<code>agents ui style</code>|`<selector>`|Computed styles of an element|How it actually looks|operator|
|<code>agents ui screenshot</code>|`<path> [--privacy]`|Capture a fresh desktop frame; privacy hides workspace paths an…|Rendered interface|operator|
|<code>agents ui drag</code>|`<selector> --dx N --dy N`|Drag a rendered component|拖动控件|operator|
|<code>agents ui wheel</code>|`<selector> --dx N --dy N [--zoom]`|Pan or zoom with the mouse wheel|画布滚轮|operator|

另外还有不通过 socket 的 `agents help` 和 `agents serve`。前者查看终端帮助，后者启动无窗口服务；同一数据目录不要重复启动服务。`agents api call COMMAND --args JSON|@file --json` 将参数原样转发至规范 Core 命令。
<!-- END GENERATED CLI COMMAND INDEX -->
