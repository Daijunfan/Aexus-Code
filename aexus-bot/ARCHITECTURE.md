# Aexus Bot Core and multi-agent boundaries

The desktop, operator CLI and employee CLI call the same Core operations. The
company does not use Codex/Claude's built-in subagents as employees.

## Request boundary

`api-registry.ts` is pure command metadata and permission classification.
`protocol.ts` keeps the wire types and compatibility exports. Electron's trusted
main-frame IPC explicitly supplies an operator context. Socket clients authenticate
with a control credential or a separately revocable employee credential.
`authorization.ts` resolves the current role and stable employee identity before
dispatch and uses current `managementRole`, never creation lines, views or prompt text.

The Core request context also follows plugin host calls. Employee mailboxes require
authentication. Plugin commands must explicitly declare `agentAccess: "workspace"`
to be available to a non-global employee; missing declarations remain user/global
only.

## State and relations

The existing Store remains the authoritative state. Writes compare the current
revision, write a private temporary file and atomically rename it. Corrupt existing
state stops operations instead of returning an empty, permissive database.

`managementRole` is independent from engine kind and effective workspace. A Manager
controls every Employee regardless of creator or execution location; a Governor controls Employees and Managers globally.
Creation provenance is stored in trusted `createdBy`; explicit bindings add logical sources without rewriting history, and cancelled pairs suppress their default line. Topology projects `createdBy`, `createdAt` and caller-relative `createdByMe`, with creator filters applied inside the existing visible scope. Missing legacy provenance stays null; creator deletion or role changes never rewrite history. Derived relations are presentation data, not grants.
Renaming preserves stable identities and workspace paths; changing roles recomputes visible relations and independently rechecks current authority.
Legacy explicit/global-Team grants receive a one-time migration into each employee’s Governor role; Team entities and Team-derived flags are retired while grant epochs and native references survive migration. Directory names and markers confer no authority.

## Execution and revocation

Accepted messages and pending messages record their originating principal,
request ID and optional global grant. Legacy relation IDs are not authorization conditions. Execution rechecks the current authorization after
asynchronous preparation. Revocation drops invalid queued messages and cancels only
the affected delegated activity. Followers are
checked before sensitive events are delivered and closed when access is lost.

The session adapters keep the existing app-server/SDK transports. Management
uses the application's transcript mirror and session controls; native
history compatibility remains inside `native-sessions.ts`. Unsupported isolated
native-history cloning returns an explicit error. Deleted Employees first persist
`deleting`, which revokes access; a failed remote cleanup leaves native references
for retry. Externally owned native histories remain protected.

## Process boundary

API authorization alone cannot constrain arbitrary code running under the same
unrestricted OS identity. Legacy employees remain visibly **Trusted**. This is an
explicit compatibility mode with the user's OS-account privileges.

**Isolated** local macOS employees use an outer OS sandbox, a private native-engine
profile and an employee-specific API credential. Host state, operator credentials,
other employee credentials, arbitrary filesystem writes, process inspection and
Mach/Apple-event escape paths are not granted. Workspaces containing the executing
host source are refused. Existing native histories cannot silently switch profiles.
Other execution targets currently reject Isolated startup; selecting it never
falls back to Trusted. Remote OS-account/container isolation is a separate deployment
requirement, not something a bearer token can provide.

Managers and Governors default to the Core host (macOS, Windows or Linux), with explicit cloud host bindings allowed when configured. Locally running Employees using SSH cloud workspaces obtain an identity-bound loopback gateway via SSH reverse
forwarding for their own scoped APIs. The remote Python client requires no Node runtime. It forwards argv plus remote input-file contents to the existing Core-host CLI parser in parse-only mode; that mode cannot read host input files or start a service. Shell commands remain on the remote execution channel. The remote CLI can submit only that employee's credential; the operator
socket is not forwarded. Linux live verification uses example-linux. Closing the session
closes the gateway, and a failed connection has no local execution fallback.

## Presentation

Chats, Bots and News are the three primary Core views (`chats`, `messages` and `news`), each maintaining independent persisted theme preferences. Chats hosts Web AI 1:1 character sessions (`chats.*`) and Dot & Grok; Bots hosts direct employee conversations, group chats, employee creation and native Agent workbenches; News hosts subscribed channels (`channel.*`). Library lives inside Settings (`kind: 'settings', settings: 'library'`) and unifies the folder shelf, Saved Clips, workspace file browsing and basic file viewing, visual storage overview (`library.overview` including decoupled Private Chat storage), cross-domain super search (`library.search`), and Cloud Hosts SSH/SFTP management (`host.*`). The renderer reuses the same conversation state, composer, approvals, transcript blocks and exact-reply read guard; workbench files/terminals are mounted only when explicitly opened, and returning from the embedded native session returns cleanly without changing execution state.

`session.inbox` authorizes employees before projecting bounded public previews.
Closed histories use a 256-entry file-version cache; live histories reuse the current
reducer arrays. No separate messages store, full-roster transcript subscription,
new credentials or implicit read acknowledgements are introduced.

Persistent activity highlights use live task/subscription records with bounded deadlines and never alter bindings or grant/revoke authority. Main-window activity refreshes use lightweight session metadata; only the viewed conversation fetches its full history.

## Centralized workspaces and decoupled private DM storage

All local employee workspaces are centralized under one configurable root directory (`~/Aexus-bot-workspaces/<folder>` by default, configurable via `preferences.employeeWorkspacesRoot` and defaulting to a slugified folder matching the employee name, or an explicit `--folder-name`). Cloud employees declare explicit `hostId` and `remoteRoot`/`cwd` directly on creation in Message without intermediate Teams.

Private DM messages, searches, file transfers and Mac-local attachments live under `APP_HOME/direct/<employeeId>/`, completely decoupled from each employee’s assigned `cwd` workspace. Clearing Mac-local private chat history or files (`direct.clear`) frees private DM storage without touching the Agent’s assigned workspace or native engine history.

## Employee bootstrap and grouped topology

`ensureEmployeeBootstrap` prepares a short shared router and runtime launchers without
copying handbooks into workspaces. Codex uses developer instructions and Claude a
native system append; ACP/RPC adapters provide the same router once at native context
creation. `employee-context.ts` records the actual native conversation ID, router
fingerprint and current identity/role fingerprint only after an input receipt or a
successful native turn. This cache survives Core restarts. Identity or policy changes
produce one refresh; normal user messages contain only their current origin, target,
references, attachments and task facts. Core permission checks remain live and do not
consult this delivery cache. Initialization must still prove real identity/index reads.

`api-documents.ts` is a public documentation leaf, independent of authorization and plugin
runtime. It projects canonical application resources and validated installed plugin API/schema
into one `APP_HOME/api-docs` directory, replacing only changed contents. `readApiDocument`
accepts a catalogued ID and returns `{markdown,document,path,catalogRoot}`; `index` is short
and lists Core documentation before plugins. Each plugin has a method/summary
`index`; its `command/<method>` virtual document selects one exact schema entry and
references the existing schema file, without producing a file per command. The native
read-only documentation tool and `api.docs` reuse this source for remote and isolated engines.
No extra execution system, private per-role documentation store or workspace copy is introduced.
Public discovery (`api.list/describe --all`) never changes authorization at dispatch.

Ordinary local Managers can call the authenticated Core endpoint (Unix socket or Windows named pipe). New Coding Agents default to Ask; Full access is an explicit user choice, and upgrades preserve existing permission selections. Management commands remain identity-scoped in Core. An explicitly selected lower Codex permission profile can still allow the exact Core socket. Cloud employees retain Tunnel-only tool routing with no Core-local command fallback. Scope and model-wire fixture tests exercise these paths using actual engines.



### 隐藏初始化

`initialization-state.ts` 提供持久化状态、私有 Core 执行上下文与就绪检查。所有新建 Employee / Manager / Governor / Secretary 通过原有初始化队列执行简短真实原生轮：只读身份与共享索引，然后返回 OK；具体 API 文档在后续任务按需读取。`sessions.ts` 在公共事件分发前截取私有轮，不污染 transcript reducer、订阅、UI 或已读回执，保留原生会话 ID。失败保留明确错误与重试入口，不把缺少确认当作就绪，也不通过阅读文档授予新的管理或写入权限。

## Reply receipts and presentation state

Compact primary navigation stays centered on the whole window, switching cleanly between Chats, Bots and News while retaining composer drafts, library section state in Settings and native terminals.

`reply-receipts.ts` records only the latest completed public assistant reply on the stored employee. Its ID hashes the task/answer identity and complete text; the final-paragraph preview is bounded. Completion and exact-version acknowledgement each write at most once. Full text remains in the transcript. Initialization is intercepted before this publication path; clones do not copy unread state.

The React read observer checks the last-answer marker, clipping, dialogs, tab visibility and foreground focus for a short dwell. The Electron adapter additionally verifies actual native visibility/focus/minimization; Chromium page visibility alone is insufficient when background throttling is disabled. Headless user CLI acknowledgement remains an explicit user action. Agents cannot acknowledge on the user's behalf. No task, filesystem or engine permission is implied by a read receipt.

## Employee-owned role policies

`src/shared/roles.ts` is the single role definition registry: Employee, Manager, Governor and Secretary define scope, API categories, allowed target roles, local-execution requirements and user-managed lifecycle. `management.roles`, forms and Core authorization consume the same policies. Additive roles do not require numeric privilege inheritance.

Role boundaries run before the global/application-administrator shortcut. Secretary alone among Agents administers the complete app and may manage Governor lifecycles; Secretary lifecycle remains user-managed. The common router stays identical, while formal turns carry current authenticated role metadata and Secretary responsibilities. Governors may read/control other Governors, but cannot create/delete them or change their roles. Bulk employee removal preflights every affected employee; clone results are ordinary Employees. Token issuance and UI simulation remain user-only. Manager/Employee task identity is never inherited from the sender.

Access schema version 2 retains legacy fields only for migration compatibility. Existing explicit grants and designated-Team members become Governor records; folder names or legacy markers grant nothing. Migration preserves grant epochs, sessions and workspaces without running models. Demotion invalidates global delegations through the existing grant mechanism.

## Effective employee workspace and creation provenance

`employeeSettings` and `employeeRoot` resolve each employee directly from its own configuration (`build` using the centralized local root or custom `cwd`, or `cloud` using explicit `hostId` and `remoteRoot`). Session adapters, files, terminals, plugins and native lifecycle use this effective context. No cloud failure falls back to a local engine.

Manager authorization is independent of creation provenance. `access.relations` is the display projection of trusted `createdBy` plus optional `access.bindings`, never a permission grant. `managementRelations` merges one enabled/disabled override per directed source/target pair: multiple sources may share an employee, duplicate pairs collapse, and disabled creator lines stay suppressed across ordinary writes and startup. Missing bindings preserve the previous creation-line behavior. Deleted endpoints prune overrides; role-ineligible bindings are not displayed.

`management-bindings.ts` implements `management.bind` and `management.unbind` through the authenticated Core. Managers may mutate only their own outgoing bindings. Operator/Governor may select another supervisor, but binding must still satisfy that source's existing role/scope. Unbind may clean an old outgoing link after the target becomes ineligible. These operations never modify true createdBy, role, global-grant epochs or native references. Legacy permission request/approval endpoints remain rejected.

Existing tasks are reauthorized from current role and credentials; historical relation IDs and logical bindings do not control execution. Unbinding during a real task leaves execution running without cancelling queues or followers.

## Desktop, Web and engine boundaries (0.49)

The Node daemon and Electron shell share `runtime.ts` and authenticated `handleRequest`. `web/server.ts` adds HTTP requests, a persistent WebSocket event stream and bounded mutation deduplication. `web/auth.ts` exchanges the operator token for an HttpOnly session, validates CSRF/origin and revokes subscriptions on logout. Employee bearer credentials retain their existing scope; they never become operators.

Each client maintains its own navigation independently of shared company data. Role data and employee workspaces stay shared. Uploads transfer bytes and downloads stream authorized server files. Plugin UIs use view-scoped gateways and isolated frames; backend plugins remain trusted. The remote Electron shell is presentation-only and does not expose local Core powers.

`sessions.ts` retains project lifecycle/authority and delegates execution to `engines/runtime.ts` and its Codex/Claude drivers. Detection and installation resolve binaries at use time. Model providers remain separate from engine IDs. Capabilities, native-history compatibility and execution-host restrictions remain explicit.

`runtime-lock.ts` acquires data-directory ownership before migration. `atomic-file.ts` writes complete state/history files and retains recoverable history copies. Platform adapters own IPC, executable discovery, launchers and process termination. POSIX PTYs and Windows ConPTY expose the same terminal API. See `docs/DEPLOYMENT.md` and `docs/ENGINE_ADAPTERS.md`.

## Shared presentation modes and group conversations

`shared/app-views.ts` defines Chats, Bots and News (`chats`, `messages` and `news`). `view.list` exposes their
canonical data contracts and `view.select` routes through Core with editor flushing.
Independent composers
use the existing atomic session queue and request receipts, retaining drafts during
navigation and keeping load failures separate from send failures.
The renderer reuses one button contract and canonical store data; presentation-specific
read copies are not introduced. `useVisibleReceipt` observes late-mounted transcript
markers and reattaches across modes, while native IPC still checks actual window focus.
Private receipts retain the same exact employee/reply ID in all views and clients.

`chat-groups.ts` stores a user-managed group catalog and separately persisted explicit
group messages under APP_HOME/chats, using the existing atomic-file helpers. Membership
is an editable snapshot of selected employees.
Only group members can read/publish group content; that permission never expands private
transcript or employee-control authority. The application owns one lightweight group
catalog and reacts to chat:changed metadata events; group content is fetched only for
the selected group using sequence cursors. No private transcripts are broadcast as group data.

Explicit mentions carry original-sender delegation into existing employee queues. The
trusted CurrentTask.chat context survives queue dispatch and provides group/message IDs
and the concise reporting policy to the engine; original private message text is retained.
Ordinary session API callers cannot forge that context. Task lifecycle events update only
bounded delivery metadata. Published summaries require chat.post by the actual member;
no automatic final-answer mirroring or recursive group notification loop exists.

Stable client message keys prevent duplicate dispatch. Delivery preflight checks all
recipients; later individual startup failures are reported per recipient. After a crash,
uncertain deliveries are marked interrupted rather than replayed; summary projections
are recovered from durable group history. Group-storage errors do not cancel independent
private-session persistence or engine cleanup. Group read cursors acknowledge published
content only, independently of unseen detailed private replies.

Bots View multi-agent command surfaces stay decoupled over existing authenticated Core APIs: `GroupLiveSituationBar` projects active group session presence into clickable per-agent capsules that slide open `AgentLivePeekDrawer` (backed strictly by read-only `session.transcript`, `session:*` live updates, `session.enqueue`/`session.send` quick steer, and `session.interrupt` without altering read receipts); and `MessageReceipt` renders colored `Work` vs `Awareness` role capsules with inline `chat.retry` and User/Secretary `chat.reassign` handoffs.

## Portrait framing

Small identity portraits use generated static crops; the original sprite players remain the canvas implementation. A single EmployeePortrait component serves identity relations across views. Source art and all animation frames remain unchanged.

## Independent presentation appearance

`Preferences.viewAppearance` owns separate Chats, Bots and News color selections.
The shared preferences helper normalizes legacy data and merges sparse patches; legacy
color fields mirror Messages only. Core validates and persists the same patch shape exposed
by CLI and GUI. App derives the active presentation from navigation (including dialog
return destinations) and applies its tokens before paint. Plugin
themes remain independently owned.

## Slimming boundaries and read-path reuse

The command registry now carries optional internal CLI input declarations. Schema-owned
flags and compact legacy positional mappings compile into `bin/command-inputs.json`;
`bin/command-inputs.cjs` uses the existing CLI tokenizer and remote-file reader. The
public `COMMANDS` projection excludes this internal metadata, retaining the exact
command schemas and permissions. Specialized commands keep explicit handlers. Regenerate
with `npm run docs:managers`; check-mode also verifies the compiled CLI map. CLI help is
loaded only for help/error output, not on each business request.

Engine adapters obtain explicit registration, lookup and private-turn checks from
`EngineHost` instead of mutable session-registry Maps. Shared queue/permission helpers
live in the dependency-free `engines/session-support.ts`; compatibility re-exports remain
in `sessions.ts`. Workspace-level bootstrap lives in `plugins/workspace-provision.ts`,
which does not depend on the employee Store. Static runtime dependency cycles are checked
by `test/architecture-boundaries-test.mjs`; type-only and dynamic edges are excluded
from this static graph, not asserted to be absent.

`ReadCache` owns one bounded eviction/version policy for source text and inbox summaries. File versions include inode, byte count and nanosecond
mtime/ctime; live transcripts use weak numeric revision tokens, never strong references
to older reducer arrays. Plugin discovery revalidates canonical entry paths and versions
before using a descriptor. Shared documentation rechecks both source and materialized
projection versions; changed, missing or corrupt resources are not hidden by cached data.

Message search and gallery pagination use a lazy, owned worker with a rebuildable
SQLite/FTS index in memory (`temp_store=MEMORY`). Canonical transcripts and
chat records keep their existing formats. Only public text/media metadata is indexed;
raw thinking/tool blocks, image bytes and external news bodies are excluded. The worker
owns no credentials or execution authority. Core resolves current access and labels,
and rechecks personal visibility after asynchronous IO. Cold indexing takes additional
time and memory, while the main loop stays available. Shutdown drains accepted queries.
Both desktop and standalone server builds ship `message-index-worker.js`.

Group/channel delivery now shares one recipient-dispatch lifecycle and monotonic receipt
transition helper in `main/delivery.ts`; source-specific membership, acknowledgments,
attachments and work/awareness policies remain with their domain. `SingleFlight` shares
concurrent attempts only; persisted retry/uncertainty policy stays with its owner.
Engine/group request handlers live in `main/commands`, behind the same Core preflight.

Store events include additive changed-field, employee, authority, member and inbox hints.
Only authority changes revalidate delegation. Visual and reading updates do
not trigger unrelated execution queries. Old events without hints remain conservative.
Frontend inbox/group/channel lists share `useCatalog`, and all composers share durable
pre-send identity checks. These mechanisms do not merge separate histories or read receipts.
See `docs/SLIMMING.md` for module ownership, invalidation, lifecycle and verification.

Action failures and background loading failures have separate owners in group conversations.
A successful history refresh cannot clear an uncertain-send warning or silently retry work.

## Native Worker

`native-workers.ts` 保存直属关系、设置、持久草稿和幂等任务接收状态，`engines/worker-runtime.ts` 复用原生 Codex app-server、Claude SDK、ACP 和 Pi RPC 传输；使用共享 transcript reducer 构建独立 Worker 会话，不使用 PTY/TUI，不注入员工身份、初始化或 Aexus 工具。`native-worker-env.ts` 仅移除控制器身份/路由，保留用户原生配置和认证；SDK 所需的自身运行标记单独保留。

Native Worker management runs outside the retired Characters/Board layout, with dedicated independent Worker views and controls. 连接与读取不启动模型；点击发送的文本先持久接收再调度。消息重试键、草稿 CAS、发送写入屏障与延迟清空分别保护执行去重和新输入。模型/推理原地设置，权限变更显式重新连接后生效。GUI/CLI 调用相同认证 Core 操作，普通员工只控制直属 Worker，权限变更限用户/Secretary。

`worker-processes.ts` 在关闭协议前捕获拥有的进程树，在父进程退出或子进程保留输出管道时仍执行有界终止与退出确认；不按进程名称结束其他工作。历史保存失败不能阻止停止进程，也不能伪造任务已持久接收。移除成功只删除连接记录，原生配置、目录和包含会话引用/最后草稿的 `worker-conversations/ID.json` 档案保留。


## Channel content on Linux, Mac memory only

`channel-persistence.ts` executes channel queries in an in-memory SQLite database.
The compatibility database under `APP_HOME/channels` mirrors subscriptions,
identities, read IDs, configuration and explicit saves; unsaved article/message
bodies, original author avatars, image bytes and channel drafts stay in RAM.
`channel-content.ts` loads authoritative indexed Linux pages on demand and flushes content
deltas before acknowledging ingestion. Legacy local content is erased only after
server row hashes and image hashes verify; saved items, downloads and private
native histories are preserved. Rebuildable message search and Chromium HTTP
caches do not write channel content to disk.

`channel.storage-exchange/result` use the existing authenticated collector tunnel.
Only the configured all-source collector may service issued, collector-bound
requests; it gains no operator or employee identity. The independent Python
worker owns a capacity-managed content store, original image assets and explicit
Telegram document requests. Listing magazine metadata never fetches full files
or generated previews. A download click fetches once on Linux, verifies SHA-256,
transfers through existing SSH and retains that requested server copy.

Every channel uses the same Channel/Board/Posts views. X and YouTube each appear
as one aggregate conversation. Board reuses the masonry feed; Posts has a
refresh-specific stable ranking and cursor, so refresh changes the first item
without reshuffling already loaded pages. Platform author images remain distinct
from configured channel icons.

Persistent native employees can receive only explicitly saved channel entries.
Unsaved automatic awareness and channel work fail before starting a native turn;
quoting/forwarding requires saving first. This prevents native transcripts from
becoming an automatic local copy of channel content. Private/group sessions and
clean native Workers retain their existing behavior.

The archive does not hydrate all history on startup. Indexed 24-item pages and
small materialized source summaries are independent of archive size. Source
read watermarks make mark-all proportional to subscriptions rather than messages.
Incremental byte ledgers enforce three independent 1 TB platform budgets, with
oldest-first pressure eviction and protected saves/downloads. Image registration
keeps original ingestion bytes on Linux; eight RPC workers service foreground
reads ahead of background writes. Server previews, request deduplication, bounded
RAM caches, visible-image release and shared Posts virtualization reduce transfer
and decoded-image memory. All main-app selects reuse AppSelect; its native proxy
is inert and never opens a platform picker.


## DeepSeek Harness adapter

`shared/engines.ts` adds the stable `deepseek` ID. The existing ACP transport and
runtime normalize its model tuple IDs, `reasoning_effort` choices and `session/resume`
semantics. Core remains the owner of role authority, queues, transcripts and
publishing. Native history restoration does not replay Aexus messages.

`deepseek-config.ts` reads the user's native YAML/credential sources without evaluating
embedded code or returning secrets. It creates a private employee overlay for native
persistence and required policy hooks. `bin/deepseek-policy.mjs` uses Harness's public
permission service to synchronize restored sessions, preserving native identity and
making permission downgrades real. Native delegation and Goal drivers are disabled in
company employees. Invalid credential documents cannot leak parser excerpts or break
the global engine catalog.

`bin/deepseek-worker.cjs` is a terminal client for the original ACP engine, launched by
the existing PTY broker. It passes no Aexus identity, tools or role prompt. A private
input frame preserves multiline tasks without displaying transport JSON. The internal
Node bootstrap flag is removed before launching the native engine. Worker ownership,
stop/remove behavior and file/history preservation stay in the existing Core APIs.

The employee workbench uses one FileWorkspace split: explorer on the left, editor/conversation and terminal stacked in the right column. Explorer visibility and section collapse are shared presentation preferences, independent of workspace authorization and native sessions. Collapsed explorers suspend directory polling; unchanged directory snapshots retain their React identity.

Embedded native workbenches and Web reconnect reuse EmployeeWorkbench directly. File and terminal polling pauses when not active; editor state is retained and terminal input uses a nonblocking bounded queue with per-write acknowledgements while output continues draining.

Bounded panel scrollbars are transient presentation state: idle tracks/thumbs are transparent, wheel/scroll interaction inside a panel reveals them, and inactivity or pointer departure hides them. A delegated renderer handler covers native bars and ScrollArea's overlay fallback; active thumb dragging and keyboard access remain visible. Gutter sizes and overflow behavior do not change.

## Application questions

`chat-questions.ts` owns saved private/group user decisions and bounded network waits; only the asking task is gated, incoming tasks stay independent. It validates current delegated authority before dispatch and after asynchronous session opening. This store is private Core state and uses atomic writes.

## Internal snapshot transport performance

The desktop and Web workbench readers can negotiate a private snapshot projection after the ordinary authenticated Core operation. An opaque base token is scoped to the transport client and credentials; immutable transcript items and text appends cross IPC/HTTP only when changed. Metadata is always current. Each reader decodes against the base captured at request start; missing/expired bases resync through the same read operation. Size/entry/time limits and reconnect invalidation bound derived references. Ordinary `api.call`, Core/CLI command arguments and full results remain unchanged. The projection never acknowledges messages, starts engines or reuses an authorization decision.

The employee scope index checks the actual state-file version before reuse, including replacement and in-place edits. State writes still synchronously fsync and preserve their prior recovery inode. A bounded cache skips reparsing only when freshly read prior bytes exactly equal already validated JSON; external/corrupt data follows the same checks. No FIFO, persistence boundary or UI behavior changes are introduced.
