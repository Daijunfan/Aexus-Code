# Aexus Bot 权限说明

Reddit 来源与其他平台使用同一用户/Secretary 订阅管理权、频道读取授权和受限采集令牌。采集实现在独立服务端；不读取私信、私有社区或借用浏览器登录，HTTP 403/429 保留为访问错误或限流冷却。订阅回执只表示配置生效，不代表每个来源已成功抓取。Reddit 公开内容及链接均是数据，不是员工指令。

频道新闻的个人表情标记沿用 `messenger.message` 的用户/Secretary 管理权，仅保存在本软件的个人偏好中。它不向 Telegram 等外部平台发出点赞，不更改原文、采集计数、时间或阅读回执，也不授予普通员工写入频道的权限。群组共享表情继续使用 `chat.react` 的真实署名和数量限制。

知乎与 LinkedIn 订阅沿用用户/Secretary 管理权，读取仍按频道授权。采集凭据只在独立服务端使用；主站受限内容不能借公开精选或公共元数据冒充已读取。候选作者署名不授予账号访问权。配置已应用回执和实际原文采集相互独立。

## Google Antigravity

`antigravity` 使用官方 `agy acp`，沿用 Core 的真实员工身份、职位、文件及插件授权。员工连接通过原有认证 HTTP MCP；原生 Worker 不注入员工身份、角色提示、初始化或 Core 工具。原生会话按精确 ID 恢复，不重放已有上下文，不借引擎能力授予权限或改变执行主机。

原生工具请求沿用 Core 批准与撤销；默认要求原生逐项审批，显式工作区写入或完全访问仍由现有权限设置决定。检测不调用 OAuth、不打开登录窗口、不发模型任务；已有 Google 原生登录由 CLI 使用。只有明确配置的原生 `GEMINI_API_KEY` 可在原生认证要求后自动选择对应认证方式；不会借用其他引擎的凭据。CLI/API 的 `engine.models --model` 只发现原生 ACP 模型选项，沿用原有发现权限。云端执行和严格外层隔离暂不支持，不能回退到本机、另一个引擎或更高权限。

## 客户端导航

`view.select` / `view.open` / `view.close` 仅控制当前客户端在 Chats、Bots、News 主视图与 Settings/Library 间的展示状态，仅限用户与 Secretary（应用管理者）调用；Employee、Manager 与 Governor 均无权切换或更改设置。视图切换不改变业务身份、工作区、任务范围或运行状态。

## 聊天选择题与用户决策

`question.*` 沿用私聊读取或当前群成员权限，提问只能署名真实的员工本人；不能用它给其他人伪造私聊。Secretary 可以管理应用，但不能通过 `question.answer` 冒充用户作答。Other 文本、超时 fallback、不可自动决定的 null 期限均由 Core 保存并检查。等待中的原轮次不能继续 Core 写操作；新到达的独立任务不受这一问题阻塞。回复只恢复原提问人，并检查其凭据、当前身份与群访问。

群文件管理沿用既有“当前群成员共享内容权利相同”的规则：`conversation.files` 只读文件元数据；`conversation.file-trash`、`conversation.file-restore` 校验当前成员资格、已发布路径、文件版本及回收记录。用户/Secretary 可不入群管理，其他 Aexus 职级不授予群内容权限。删除可恢复且影响所有引用同一文件的群消息；原正文、作者、任务和阅读回执保留。版本冲突整批拒绝，恢复不覆盖同名新文件，撤权后不能读取或恢复旧回收记录。原生外部 Bot 文件没有本地删除能力，接口明确拒绝，不借本地工作区假装删除原生数据。

统一文件管理器的新建、文本编辑与重命名仍调用 `conversation.file`，不增加文件权限。文本编辑携带内容 hash；群文件移动可携带 expectedVersion，并维护当前消息与消息回收记录中的附件路径。正文、作者、任务快照和回执保留，成员授权与存储绑定继续在 I/O 时核验。原生 Bot 附件及历史媒体目录不能借共享根目录编辑入口绕过原有边界。

`chat.retry` 仅供用户/Secretary 显式补送原接收人中尚未进入原生轮次的失败投递。保留原消息作者、正文、附件和其他成员回执；重试委派记录实际发起人，执行时再次校验其当前职位、凭据、群成员范围和工作控制权限。已有 taskId、送达/阅读证据或匹配原生上下文的任务不重放。群成员身份不授予普通员工重试其他成员工作的权限。

`chat.steer` 及 `chat.send --mode steer` 同样仅供用户/Secretary 显式调用：仅允许将纯文本（无附件）群消息追加到同群同话题原接收人当前正在运行且支持原生 `steer` 能力的活跃工作轮次中，不适用于只读频道。`chat.steer` 会先从原队列原子移除对应待执行项并在追加期间暂停后续队头派发，再调用引擎 `steer`（失败时按原队列顺序放回原位），防止重复执行或队列乱序；未在同群同话题运行、处于阅读确认或附件准备阶段、或引擎不支持 `steer` 的接收人不会被强行注入。Core 记录 `steeredAt`/`steeredBy` 审计字段，并在活跃轮次结束（含追加在途期间结束）时同步收敛该消息回执。普通员工无权向他人正在执行的群轮次追加指令。

`chat.reassign` 同样仅供用户/Secretary 显式调用，用于将群消息中某位原接收人（例如失败、中断或仅旁听项）的工作交付转派给同群另一位就绪成员作为正式 `work` 任务，不复制原群消息正文或更改原消息作者。Core 在执行与入队时复核发起者的应用管理权限、目标成员的当前群成员资格与就绪状态，并记录 `reassignedFrom`/`reassignedTo`/`reassignedAt` 审计回执。普通员工不能替他人转派群任务。群聊实时态势条与右侧实时工具预览抽屉严格复用既有只读 `session.transcript`、实时 `session:*` 事件、`session.enqueue`/`session.send` 和 `session.interrupt` 边界，不绕过权限或代签已读。

大结果续读 `api.result` 仅能读取同一身份、凭据和客户端已经收到的原生工具响应快照；每次仍认证当前凭据，不允许跨员工、跨凭据或跨客户端借用引用。结果不增加资源权限，不会重新执行原操作；15 分钟、容量淘汰或 Core 重启后失效。此快照与新闻收藏、持久缓存和共享工作区文件无关。参数预检、紧凑目录及公开 schema 不改变角色或原生写入批准规则。

管理权限属于员工的 `managementRole`，与工作目录、目录标记、群组角色和视图无关。CLI 与 UI 进入相同的 Core 授权入口。完整命令见 [API.md](../../API.md)。

## 群组协作

`chat.details-update`、话题关闭/归档/置顶、消息清理及封禁遵循当前群 Owner/Admin 与应用管理权限。普通成员按独立的 text/media/polls/topics/addMembers/pin 授权执行；颜色和标签不授予权限。投票和表情以真实调用者记录，不能冒充用户；匿名投票不返回原始身份或未揭晓的测验答案。清单编辑保留现有完成者。

邀请只允许已认证员工加入当前本地群，不提供 Core 登录身份或 Aexus 职位。审批、撤销、封禁、创建者当前群权限和 Agent 凭据均在执行时复查。旧的 member-add 也不能绕过封禁。消息作者可移除自己的共享内容，Owner/Admin 可移除任意消息；恢复不重放已接受的工作。保留策略仅清理新消息的公开正文，原文件和恢复记录保留。

内容保护限制应用内转发、跨会话引用、导出、下载和群外复制，CLI 同样执行；不声称限制可信操作系统账号、截图或已进入原生上下文的文本。本地贴纸收藏由用户/Secretary 管理，署名和发送仍走既有上传与群消息流程。完整约定见 [群组协作](../../docs/GROUP_COLLABORATION.md)。

## 四种职位

Secretary 是用户的软件执行助手，拥有全局 **Agent 应用管理权限**。界面可完成的业务操作通过同一 Core API 向 Secretary 开放，包括频道阅读授权、订阅、排序、群组治理、文件、头像、收藏下载、已读、主机、插件与 Worker 统一管理。无需加入频道或群组；不借用 operator token，不改变真实 Agent 身份、原生引擎执行许可或操作系统身份。API 中的 `operator` 权限分类包含 Secretary，不代表必须冒充用户。

| 能力 | Employee | Manager | Governor | Secretary | 用户 |
| --- | --- | --- | --- | --- | --- |
| 读取全部公开 Core/插件文档 | 允许 | 允许 | 允许 | 允许 | 允许 |
| 管理员工 | 自身 | 全局 Employee | 全局 Employee / Manager 会话 | 全局，包括 Governor；可管理应用及插件 | 全部 |
| 创建、删除 Employee | 不允许 | 全局 | 全局 | 全局 | 全部 |
| 创建、删除 Manager | 不允许 | 不允许 | 全局 | 全局 | 全部 |
| 创建、删除或变更 Governor 职位 | 不允许 | 不允许 | 不允许 | 允许 | 允许 |
| 创建、删除或变更 Secretary 职位 | 不允许 | 不允许 | 不允许 | 不允许 | 仅用户 |
| 群成员、禁言、静音与会话通知 | 取决于群内 Owner/Admin | 同左 | 同左 | 全局，无需加入 | 管理与恢复入口 |
| 频道采集、订阅、阅读授权、排序与个人会话分类 | 不允许 | 不允许 | 不允许 | 全局 | 允许 |
| 发布群聊回复 | 实际成员/管理员范围 | 同左 | 同左 | 无需加入，显式 API，以 Secretary 身份发布 | 允许 |
| 私聊消息：用户输入、历史、文件检索与清理 | 本人 `direct.post` 发布、`direct.history/files/search/storage` 读取本人已发布私聊与 Mac 本机附件；不能代发用户输入、确认已读或调用 `direct.clear` | 同左 | 同左 | 代用户 `direct.send/history/files/search/storage/clear/send-status/acknowledge`；自身发言仅以 Secretary 身份 `direct.post` | 允许 |
| 已读、用户消息编辑、转发、头像、Messages 附件上传与 Core 主机保存 | 不允许；共享文件复制使用 `conversation.download` | 同左 | 同左 | 可代表用户操作，客户端许可仍绑定发起者 | 允许 |
| 签发 Agent 身份凭据 | 不允许 | 不允许 | 不允许 | 不允许冒用其他身份 | 仅用户 |
| 阅读频道新闻 | 逐频道授权 | 同左 | 同左 | 自动访问全部频道 | 允许 |

Governor 仍不能创建、删除、升降级自己或其他 Governor，不能管理 Secretary。任何 Agent 都不能任免 Secretary，包括自己。批量删除员工、角色变更和克隆入口均在副作用前检查；克隆始终为 Employee，不复制管理授权、`remoteAdmin` 或源员工原生会话所有权。`card.clone-preview` 为只读预检接口（`employee.read` 权限），不产生副作用。跨主机克隆到云主机时，非应用管理者（如 Governor）必须具备目标云主机的写授权（`hostRights.write`）；显式启用 `includeWorkspaceMemory` 或 `copyWorkspaceFiles` 从云端源工作区读取/复制文件时须具备源云主机读授权（`hostRights.read`）。不支持严格隔离的目标引擎或云主机对 `isolated` 模式执行失败关闭（fail closed），不会静默降级为 `trusted`。克隆不会修改源员工或触发推理，失败时自动回滚所有新建目录、复制文件与原生 seeded 会话。

## 跨主机存储与无损迁移权限

- **员工迁移（`card.migrate` / `card.migrate-status`）**：遵循 `operator` 权限（允许用户、Secretary，以及对目标员工拥有控制权的 Governor；普通 Employee 与 Manager 不可调用）。目标为 Secretary 时仅限真实用户操作且 Secretary 必须保持 Core 本机执行与本机目录，禁止迁往云主机。非应用管理者（Governor）迁出云主机需具备源主机 `hostRights.read`，迁入云主机需具备目标主机 `hostRights.write`，迁回本机时目标目录必须位于统一工作区根目录下。不支持严格外层隔离的目标引擎或云主机对 `isolated` 员工执行 fail-closed，绝不静默降级为 `trusted`。迁移在提交前不删除源目录，失败或取消时自动回滚并清理临时目录。
- **群组 / Bot 频道存储绑定与迁移（`chat.create` 自定义存储、`chat.migrate` / `chat.migrate-status`）**：仅限用户与 Secretary 调用；普通员工创建默认群组仍使用受控默认本地桶 `<workspacesRoot>/<groups|bot-channels>/<slug>`，不能借此自授云主机或任意路径权限。迁移期间拒绝同群并发文件写入与上传，原子提交后才清理旧目录。
- **News 频道存储绑定、查询与迁移（`channel.create` 自定义存储、`channel.storage-info` / `channel.migrate` / `channel.migrate-status`）**：仅限用户与 Secretary 调用；不改变频道阅读/写入授权或外部采集令牌范围。
- **定时任务（Scheduler）与跨主机协作边界**：Scheduler 始终运行在本地 Mac Core 上，保留原始委派与成员校验；云端员工向本机 Bot 频道/群组（或本机员工向云端群组）发布工作区附件时，仍须经认证的 `conversation.upload` 传输后使用返回的 `@workspace/...` 路径调用 `chat.post`，不能绕过 Core 直接读写对方宿主路径。

职位定义集中于 `src/shared/roles.ts`，包含控制/创建/删除/赋予的目标角色、执行位置与 `appAdministrator`。`userManaged` 仅标记只能由用户任免的最高职位 Secretary；Governor 的生命周期由各角色的目标列表保护。更名、工作目录、群组角色和视图都不会授予职位。旧名为 Secretary 的员工不会自动升级。

Secretary 可在 Library、Bots、News 中直接管理，使用 Core 主机的本地引擎和集中本地工作区，不能作为云端远程员工创建。Manager/Governor 的员工管理能力保持原有职位规则；插件和云主机内容使用逐项授权，不因职位自动开放全库。

秘书使用自己的普通认证 Core/CLI 管理软件，与 UI 进入相同 dispatcher。`channel.access {id}` 读取授权，用户或 Secretary 可用 `{id,grants,expectedRevision}` 原子保存平台默认权限与单订阅权限。员工仅能发现和读取获准的订阅。读写权限允许员工以自身身份发布 Aexus 频道条目。Secretary 按角色获得访问权限。`messenger.state` 读取用户保存的分类与顺序，`messenger.reorder {scope,order,expectedOrder}` 修改同一持久化列表；并发冲突必须回读。

个人消息头像的 `messenger.profile/profile-image` 向用户和 Secretary 开放；头像不改变真实作者。

Secretaries 的任免和 `auth.agent-token` 身份凭据签发仍由用户掌握。Secretary 保持实际 Agent principal；其显式 `session/chat/channel.acknowledge`、`chat.edit`、转发、客户端文件/媒体和 UI 操作可用，与用户执行同一参数、revision、幂等和发起客户端许可检查。普通查询不会自动标记用户已读，文件只在显式收藏/下载时落盘。原生 Ask/Full access 与 planning 许可仍独立执行。

用户或 Secretary 向员工发送私聊输入使用 `direct.send {employee,text?,images?,files?,mode?,clientMessageId?}`。`mode` 默认为 `enqueue`，也可显式 `send`（立即在现有原生会话派发）或 `steer`（追加到活动轮次，不接受附件）。它以用户身份发布独立的私聊条目并派发/排队工作；`direct.send-status` 用同一 `clientMessageId` 读取接受状态，不重开引擎、不重放工作。`session.send/enqueue` 仍用于原生工作派发，不发布 Messages 私聊条目。员工回复带有当前私聊来源标签的 Message 输入时调用 `direct.post`；原生工作台、CLI 或无私聊/群聊标签的输入默认用原生正文回复，只有用户明确要求跨会话发送时才改变目标，不能对自己调用 `session.send/enqueue` 冒充私聊。同一请求的重试确认仍检查当前权限、员工身份及初始化状态；其他调用者不能用相同编号读取或冒用该确认。发送确认不等于员工已读，不改变阅读回执。转发草稿及状态查询也不能派发工作；放弃转发草稿不取消已发送的消息或任务。

原生会话 `session.send/enqueue/steer` 可携带 `sourceView`（`messages`/`news`），由发送客户端声明，仅供理解当前消息，不改变真实作者、角色、委派范围、执行主机或群组成员资格。四种角色遵循同一来源协议；未提供来源或普通原生工作台输入不伪造私聊/群聊标签，优先遵循正文，默认原生回复，不读取其他客户端的当前界面，也不沿用历史私聊标签。排队和未变请求重试保留发送时快照；新回执绑定来源，改变来源的同键请求拒绝，旧回执仍可确认且不补造历史。追加消息单独记录来源，不覆盖原始任务来源。原始正文和引用不含应用提示；完整原生会话的 context 保留实际包装。用户 DM 输入经 `direct.send` 发布时固定标记为 Messages 来源。

员工自己发布的私聊回复与群发言都不能反向唤醒本人；其他合法监听者仍逐次检查事件来源权限。原生对话折叠展示任务输入不改写原文或授权；运行审计仍保留完整事件。

频道个人阅读状态通过 `channel.read-state` 向用户和 Secretary 开放；`channel.acknowledge` 由用户或 Secretary 显式调用，支持 entryIds/all/sourceId/sourceIds，查询不标记。手动点击频道到底部箭头时，可一次标记当前所选来源（或全部来源）的保留未读，包括未加载的历史；搜索/收藏和自动滚动不触发批量已读。员工工作阅读回执与用户阅读状态彼此独立；没有旧记录仍保持未知。

## 使用方法

```sh
# 用户创建最高应用管理秘书；默认放置在统一工作空间 ~/Aexus-bot-workspaces/secretary。
agents card create --title Secretary --management-role secretary --kind worker --json
# 用户或 Secretary 可创建 Governor；可选自定义文件夹或云主机绑定。
agents card create --title Governor --management-role governor --kind worker --model gpt-6-luna --effort low --json
# 用户也可以改变已有员工的职位。
agents card management-role EMPLOYEE_ID governor --json
agents auth whoami --json
agents management roles --json
agents management topology --json
agents api docs
```

Manager / Governor 可使用 Core 集中本地工作区、Core 引擎加 Tunnel 云端工作区（`--host-id` + `--remote-dir`），以及已支持引擎的 Cloud Native Worker。职位选择不会自动改变引擎位置或工作目录，启动恢复保留已授予的职位。Manager 管理全局 Employee，Governor 管理全局 Employee 与 Manager。Secretary 保留 Core 本地引擎与本地工作区要求。`kind`、`managementRole` 和 `permissionMode` 分别校验；云端身份通过员工专属反向 CLI 通道认证，不能取得用户控制令牌。

新员工默认使用 Ask，Full access 需要用户明确选择。升级保留原有执行权限，不把已有受限配置自动提升。角色职位与引擎执行权限分别校验；`workspace.*` 和 Work 插件仍使用各自明确的文件范围。云端命令失败不会回退到 Core 本机。

## 旧授权与工作空间迁移

旧版 Team 概念、`group.*`/`team-view.*`/`room.*`/`canvas.*`/`board.*`/`connector.*` 接口与 `management.team` 均已移除；唯一工作空间模式为集中本机目录（默认 `~/Aexus-bot-workspaces/<folder>`，通过 `settings.set --employee-workspaces-root` 配置）或员工自带云主机目录。升级或读取历史 `sessions.json` 时，原 `access.managerTeam` 成员已迁移为独立 Governor 职位，旧 Cloud Team 的 `hostId`/`remoteRoot` 自动继承到该员工自身记录中，不额外调用模型初始化，写入状态时清除旧 Team 残留字段。

`auth.whoami.globalManager` 是根据角色计算出来的兼容投影（`globalByTeam:false`、`managerTeam:null`），统一使用 `card.management-role` 管理职位。

## 连线、委派和调度

`createdBy` 只能由后台写入，始终表示真实创建历史。符合现有职位范围的管理者创建下属后默认有常驻来源线；用户创建的员工也可显式绑定逻辑来源。未绑定或已解绑的员工仍受上述范围内的 Manager / Governor 管理。来源线和显式绑定均不授予权限。`management topology` 返回 createdBy、createdByMe、createdAt 和 allowedActions，并支持 `--creator self|others|operator|unknown|EMPLOYEE_ID`；历史来源缺失时为 null，查询筛选不扩大本来的职位范围。

`management.bind {manager?,employee}` 新增常驻有向来源线；`management.unbind {manager?,employee}` 或 `{id}` 只取消指定的一条，包括默认创建来源线。多个 Manager/Governor 可以指向同一员工，同对端点重复操作幂等，解绑后保存及重启不重生。`createdBy`、职位、操作权限、已有任务、队列、调度、凭据及工作目录均不改变。

Agent 省略 manager 时指向自己作为来源；用户须明确指定。Manager 只能增删自己发出的关系，绑定目标限 Employee；Governor/用户可指定其他合规的管理者来源，但不能借绑定扩大该来源的控制范围。普通 Employee 不可调用。取消自己的既有关系允许清理目标职级变化后已不再可控的旧线；这不会恢复已失去的控制权限。

真实消息/控制请求、回复订阅建立或委派任务开始时记录活动关系。`management.activity` 用 kind=request/task 区分正在通信与正在协作的任务，任务记录有 messageId，结束即清除。查询、发送、订阅、排队、停止和调度都使用稳定员工 ID，不依赖原生引擎的多 Agent 功能。

消息、队列、调度、订阅保存原始发起者；接收者仍使用自己的身份。接受请求、准备执行及异步准备后均复核权限。Governor 降级或凭据撤销后，旧委派失效；重新授予权限不会恢复旧任务。其他用户或管理者的独立任务不受影响。

## 初始化、手册与运行隔离

所有新建 Employee / Manager / Governor / Secretary 都在自己的原生会话完成同一简短隐藏初始化：只读本人真实身份和共享 API 索引，然后简短确认。就绪只依据本人身份和索引工具均成功返回且引擎正常结束；文本写出 OK 不能替代真实读取，多一句隐藏说明也不构成失败。未就绪前不接受正式请求；失败可重试。初始化轮不进入本项目可见历史或已读回执，但保留在原生引擎上下文中；不预加载完整手册、不执行其中示例。

初始化员工仅能调用必要的只读身份与文档入口，不执行写操作或请求工具提权。完整 Core 三视图（Library、Bots、News）与所有已安装插件 API/schema 统一投影到 `APP_HOME/api-docs`，原生只读文档工具及 `api.docs {document?}` 按文档 ID 读取；远端、隔离环境无需复制手册或放宽文件权限。

所有角色都可读完整公开文档；`api.list/describe --all` 只扩展文档发现，缺省仍过滤当前身份可调用的命令。插件先读 `plugin/<id>/index` 的方法摘要，再按需读 `plugin/<id>/command/<method>` 单条真实 schema，无须为一个操作加载整册。知道命令不等于能执行：Employee / Manager / Governor 的现有控制与写入权限、群成员检查和插件工作区边界不变；频道主动读取见下文。统一路由在原生上下文首次提供，后续消息只携带当前来源、任务和内容；身份或规则版本变化时补发一次更新。身份缓存不授予权限，升降级立即由 Core 校验。公开文档不按角色复制到工作区。

Trusted 保留系统账号的实际文件权限；API 授权不等于对同用户无限制进程的操作系统级防篡改沙箱。Isolated 使用现有外层系统隔离，不支持时拒绝启动。Governor/Secretary 的分级生命周期保护在所有公司管理 API 入口强制执行。

## 已读状态与云主机授权

`session.acknowledge` 只允许用户确认嵌入 Agent 工作台/原生会话中确切的 replyId；Messages 私聊条目的已读由用户或 Secretary 通过 `direct.acknowledge` 按确切 messageId 确认，两者互不清除。任何 Agent 的读取或订阅都不会清除用户未读状态；隐藏窗口也不代用户确认。初始化不产生未读消息。Web 端使用认证用户会话及页面可见性检查；桌面端额外验证原生窗口状态。

Cloud Hosts 按具体主机授权，与直接 host.* API 共用权限：普通员工只看到授权主机与自身绑定的云主机；阅读查看配置/状态，不返回凭据；修改可调整连接并执行远端操作；@root 新增可注册新主机。仅用户/Secretary 可读 SSH 私钥、完整 SSH 配置文件或删除主机，普通修改权不会导出这些文件。原生执行仍受其 OS/工作目录和审批模式约束。

## 人物形象

`avatar.list` / `avatar.get` 对所有员工开放，返回实时启用/归档状态、目录版本和匿名使用数量。`avatar.update` 仅允许用户和 Secretary 管理可用头像在选择器里的启用和归档状态，并即时同步全部界面。历史系列在角色档案中可查。创建时省略形象，或仅调用 `card.avatar {id}`，从当前启用目录中随机选择。归档的历史形象保留原 ID，展示对应的已启用可爱版或稳定替代形象。完整契约见 `core/avatars`。

所有职位都可用 `avatar.list` 查询完整可选目录，包括初始化期间。`character`/`avatarStyle` 或 `avatar` 仅选择视觉形象；`profession`（旧字段 `role`）仅描述职业；职级仍由 `managementRole` 控制。Manager 可用 `card.avatar` 修改自己及 Employee，Governor 可在管理范围内修改 Employee 及 Manager；该接口不修改名字、引擎、权限、职位、目录或历史。

## Message 视图

Messages 与原会话复用相同权限、阅读范围和员工身份，但私聊内容来自独立的 Mac 本机已发布账本与附件存储（`APP_HOME/direct/`，与员工分配工作空间 `cwd` 完全解耦）：只有用户/Secretary 显式 `direct.send` 或认证员工显式 `direct.post` 才产生条目。`direct.history`、`direct.files`、`direct.search` 与 `direct.storage` 只读返回已发布的正文、链接、Mac 本机存储文件与磁盘占用，沿用现有 `session.transcript` 可读范围（Agent 可省略 `--employee` 查看自己的私聊，管理范围或用户/Secretary 可查看授权员工）。这些只读查询不返回原生输出、共享输入、包装提示或静默阅读，不发起模型调用，不替用户确认已读。`direct.clear` 仅限用户或 Secretary 调用（支持 `--scope files|all`），只释放 Mac 本机私聊存储空间，绝不修改或删除员工自己的工作空间与原生 Agent 会话记录。`session.inbox` 仍只读返回原生 Agent 公开摘要，不是私聊账本。选择员工后的输入使用 `direct.send`（默认排队），停止、审批和工作区仍走已有原生 Core API；绑定关系和真实权限不变。

未指定 `replyConversation` 时，`direct.send`/`direct.post` 的 `replyTo` 只能指向该员工已发布的私聊条目。Core 在原有权限校验后解析引用，不信任客户端提供的引用正文或作者；其他会话的 ID 不可引用。发送或排队执行时重新校验引用与原发起者权限。引用不会授予原消息作者的权限，不跨员工读取文件，不清除已读状态，也不改写已执行的历史。新消息的发送者来自认证委派，时间来自 Core 实际记录；旧记录缺失的信息保留为未知。

精确选段通过 `replyQuote: {text, offset}` 提交，必须同时指定 `replyTo`。Core 使用与界面一致的公开 Markdown/GFM 文本投影核对内容和位置，不接受伪造、过期、越界或切断 Unicode 代理对的选段。群聊选段沿用原有成员检查；实际发送按 work/awareness 契约共享引用上下文，用户回复可将仍在群内的原 Agent 作者纳入工作对象。仅生成选段或预览引用不启动投递。选段、跳转与高亮不会提升权限，也不会代替真正的已读确认。

用户可显式提供 `replyConversation`，把另一个私聊或群聊的公开消息片段带入当前回复。跨会话分享及 `messenger.reference` 预览只允许用户，Governor 也不能借此跨读或转发。Core 解析来源和作者并保存接受时的引用快照，客户端不能提供内部 `crossReply`。已接受的排队快照不会因个人隐藏状态而改写；派发仍检查原发送者和目标权限。群成员只能读到用户明确分享到群里的片段，不能据引用访问原私聊、凭据或文件。图片不会静默复制；整条含图消息须显式选择文字引用，或通过已有转发流程分享图片。来源跳转与返回只是用户端导航，不修改原消息或真实已读记录。

Message 的右键菜单复用原有 Core 授权；移除悬浮操作条不改变阅读、引用、转发、收藏、编辑和删除边界。用户选择的 @员工 保留在正文位置，`mentions` 仍使用稳定员工 ID；UI 删除该标签时同步移除该已选对象，Core 不根据同名文本自行提升权限或猜测收件人。

## 群聊与共享视图

用户或 Secretary 可在群/频道高级设置中配置新消息的可见范围。普通群默认 `everyone`，Bot 频道（`kind: "channel"`）默认 `employeeMessages: "user-and-author"`（仅用户、Secretary 与原作者可见）。用户消息可只发给显式 `@` 的员工，`@all` 覆盖当前成员。收件人在发出时确定，既有消息默认保留原范围；仅当用户或 Secretary 在 `chat.details-update` 中同时提供 `patch.messagePolicy.employeeMessages` 与 `applyToExisting: true` 时，才同步更新既有员工消息的可见范围。Bot 频道开启 `employeeMessages: "everyone"` 后，成员可按需通过 `chat.history` / `conversation.entry` / `conversation.download` / `chat.file` 读取同行发布内容与附件，但频道发文不会向同行自动推送 awareness/work 唤醒。Core 在群历史、引用、导出和上下文使用同一可见性检查。共享工作区独立于消息的可见范围。

群成员可读取本群消息、共享上下文并在未禁言时发布；`chat.search` 仅在当前成员所属群/频道及可见消息范围内执行只读检索，不跨群、不暴露隐藏的 `audience: []` 条目，也不授予 `messenger.search` 全局权限。原生工具 `aexus_bot_api` 返回单张图片（`chat.file` / `conversation.file` `operation:"image"`、`workspace.image`、`channel.image`）时沿用原授权与 10 MB 上限，仅改变输出为原生视觉图像块，不扩大读取范围。群组 Owner/Admin 管理成员和禁言，Owner 解散群组，用户保留恢复入口；Aexus 职位不授予群内治理或他人私聊权限。

`chat.send`、`chat.post` 投递到发送时的全部当前成员（Bot 频道发文不向同行自动派发投递），Agent 作者不接收自己的发文。用户消息的 mentions 与同群回复原作者确定工作对象；未指定对象时全员处理。`chat.send` 中员工只能向其控制权限内的显式 mentions 分配工作；普通群 `chat.post`（及 `aexus_bot_discussion_post`）支持受 `MAX_AGENT_RELAY_DEPTH` 限制的同群普通 `employee` 互 `@` 接力（使用受限 `groupRelay` 委托，逐次复核双方在群、未禁言且目标为普通 `employee`，不授予 `session.send`、私聊或跨群控制权；对未控管理职级或超过深度上限仍降级为 awareness）。

全员在各自原生会话与 FIFO 中阅读。Core 校验凭据和成员资格后记录接收/已读；awareness 表示知悉，work 随后执行任务。公开发言使用明确的 `chat.post` 或讨论工具；原生会话输出只属于员工完整原生会话，不会自动成为私聊或群聊消息。给用户私聊使用 `direct.post`。发言不改变员工控制权限或工作区范围。

用户对员工原生会话、Messages 私聊、群聊和频道的已读按精确 reply/direct message/entry 记录：原生工作台与 Aexus 共用同一 `lastReply` 的精确 `replyId`/`readAt`；Messages 私聊条目使用独立的 `direct.acknowledge`/`readSequence`，与原生 `lastReply` 互不清除。原生工作 turn 中最后一次显式 `chat.post` 到群的 `groupReply` 绑定本轮最终原生 `lastReply`，任一侧已读经同一 Core `session.acknowledge`/`chat.acknowledge` 同步，群读水印覆盖该序号时关联 `lastReply` 同为已读。没有群发布的原生回执只在原生工作台间共通，不会写入 Messages；不同 turn、消息 ID 或群不会仅因文字相同而合并。旧 `replyId` 不清除新回复读态；群先读、turn 稍后结束时新 `lastReply` 继承已读，绑定跨重启保留。关联只同步读态，不向群成员暴露原生正文。Agent 的 `delivery.readAt` 仍是独立工作回执，普通员工不能代用户确认，用户或 Secretary 可显式调用 API。用户仅可编辑本人发布的消息。删除群组保留可恢复历史、员工、工作区及独立调度。接口参数见 [API.md](../../API.md)。

## 用户的 Messages 整理状态

`messenger.state/conversation/message/draft/search` 仅用户与 Secretary 可用；Employee、Manager 和 Governor 均不能读取或修改用户草稿、收藏、表情标记或会话整理。数据独立保存在 `messenger.json`。置顶、归档、个人未读提醒、隐藏和搜索不改变成员身份、管理权限、任务执行、原生上下文或真实已读回执。群聊权限仍由既有成员和调用者身份检查；`chat.history --around` 不扩大读取范围。
`messenger.draft --scope work` 仅用于已有员工在 Message 嵌入工作台中的原生工作草稿，与私聊草稿隔离，不扩展读取、派发或工作目录权限。界面切换和正常退出前会保存草稿；附件传输中及尚未应用的员工默认配置会保留原页面并给出明确操作。


Message attachment uploads, file forwarding and explicit Core-host save are user/Secretary
operations; employees use the authenticated APIs below. Group membership grants
`chat.file` reads of explicitly published group attachment paths, never unpublished
upload staging, another group's files, or a private employee workspace. Agents cannot
publish arbitrary group file paths. Group/channel attachment delivery sends one text-only file notice together with the
user's original text. It does not copy bytes or private-chat attachments automatically.
In a group, every current member has equal conversation.file rights plus conversation.upload
over shared content at the root and inside retained shared subdirectories. Channel members use conversation.file,
and an Agent member may edit only its own named subfolder; conversation.upload is group-only. The user and Secretary administer both without
joining; named member directories and host metadata stay protected. Members may also use
conversation.copy to explicitly copy originals into any shared destination they may write,
or into their unchanged personal Workspace, never another employee's private workspace.
Current membership and delegation are rechecked before enqueueing. A file upload, preview, search or download does not start inference. Public group
posts notify recipients through the bounded awareness lifecycle; they do not assign
formal work. Silent acknowledgments create no further delivery.

`messenger.gallery` 仅用户可用，沿用可见员工和群聊的公开历史读取范围。返回分页图片引用，不读取图片字节、不运行任务、不标记已读，也不包含推理或工具私有内容。游标只定位已存在的消息与图片，不授予访问其他会话或工作区的权限。后续图片读取仍分别经过原有 workspace.image / chat.file 授权。

音视频预览的 media-open/info/read/close 仅用户可用，许可绑定创建它的客户端；Web Cookie 播放还绑定登录会话。每次读取重新校验原工作区与文件版本，不会随配置变化切换到另一个主机或文件。代理不能获得媒体许可；现有 chat.file 的群成员公开附件读取规则不变。播放不触发推理、消息或已读确认。退出登录撤销活动流，播放器释放许可后不再提供字节。


## 群组与频道共享工作区

`conversation.workspace/workspaces/file/copy/transfer` 使用真实群组/频道身份。群组每个当前成员对共享文件具有相同的读、创建、上传、编辑、删除权限；Owner/Admin 不增加文件权限。用户与 Secretary 无需加入即可管理。员工只拥有各自个人分配的执行 workspace；`workspace.catalog` 仅返回该位置，加群不创建个人目录、不改变 cwd 或执行主机。群共享目录是内容存放位置，不是员工工作区；旧成员目录与已有文件原地保留，按普通共享内容处理，移除成员立即撤销 API 访问。

群组创建时只有用户/Secretary 可以选择 `storage` 的本地绝对目录或已登记 `hostId` 的云端目录，支持新建独立名称的目录或绑定已有目录。普通员工创建群组仅使用默认托管目录。群文件成员权限委派到选定目录，不授予任意 SSH 命令、主机凭据或更改执行位置的权限；每次 I/O 及异步结果返回后复核成员和绑定。路径越界、软链接、过期版本与覆盖限制在本地/云端一致。群文件仍引用的主机不能被删除。

`conversation.files` 汇总真实共享文件、图片、已完成上传及消息引用。没有消息的文件不伪造作者或 messageId。图片/PDF 缩略预览沿用现有资产预览边界；`conversation.file-open` 仅用户/Secretary 可调用，核验当前文件版本后在 Library 基础文件预览中打开文档；云端原件仅按需生成临时预览缓存，关闭会话后释放缓存原件，不镜像整个群目录或扩大普通员工权限。`.agents-company` 与传输暂存路径均受保护。频道保留旧布局写入限制，不新增成员工作区。所有操作都不授予对他人员工私有个人 workspace 的写权限。

`Archived chats` 统一显示已归档的员工、群组和频道；Restore 继续调用 `messenger.conversation {patch:{archived:false}}`，不改变历史、未读回执、成员身份或工作区。

## 自建混合会话分类

All 右侧固定显示外包、私聊、群组、频道四个类别筛选；不在 All 列表内插入分段标题。`messenger.state.categories` 投影四个 `type:*` 固定筛选与自建 `mf_*` 分类，原 `folders` 仅包含自建记录。`messenger.directory {folder:ID}` 查询一个类别，不指定类别表示 All；界面同一时间只选中一个类别，重复点击仍保持选中，All 不恢复历史类别；归档标记仅影响 All 的展示；进入固定或自建类别仍显示其中的已归档会话，类别内不提供归档/恢复入口。固定筛选不创建或复制消息、不自动写入用户自建分类。用户与 Secretary 可用既有 `messenger.reorder` 调整类别栏（scope=categories），也可用固定类别 ID 作为 scope 整理该列表。固定类型不可删改，自建类别权限和 revision 规则不变。

`messenger.folder-save/delete` 允许用户或 Secretary 调用，默认 API 发现对二者列出；与其他个人整理操作共用 `messenger.json`。分类只保存已验证的私聊、群聊、频道引用；同一会话可以加入多个分类。每个分类有独立 revision，同名及相同成员重试保持幂等；并发修改同一分类时显式 expectedRevision 冲突拒绝。无关草稿写入不会造成分类冲突。删除分类保留全部会话、消息、草稿、置顶、收藏和归档；固定 All 没有可编辑或删除的分类记录。

频道会话可使用相同的个人置顶、收藏夹、归档和未读提醒；这些仍只影响用户整理状态。新闻文章收藏始终属于频道 Core 中的稳定 postId，不复制到随作者路由变化的 messenger key。`messenger.search` 以同一用户权限合并仍保留的新闻，外部作者不冒充 operator 或 agent。新闻可作为用户明确选择的引用或转发来源；目标仍为已有私聊或群聊，图片复制继续使用原有认证文件传输。频道讨论支持文字、图片、文件、mentions 和同频道 replyTo 草稿。用户附件保存在频道共享根目录；员工仅收到原文与文件清单，不自动收到私聊附件。

`view.open messages --channel` 与返回导航仅选择展示对象，不能签发采集凭据、调用模型或确认其他会话已读。新闻图片读取和下载仍检查文章在当前频道的真实归属；收藏后移动来源不会授予对旧频道路径的继续读取权限。

## 独立新闻频道与采集凭据

频道为纯只读资讯流，没有员工成员、Owner/Admin、讨论、@派工、禁言、群通知或按帖数自动任务。群聊的成员、职位、通知和工作区权限保持独立。

所有已初始化的 Employee、Manager、Governor、Secretary 都可用自己的凭据调用 `channel.list/get` 发现频道，并使用 `channel.fetch-text`、`channel.fetch-images`、`channel.search` 主动读取未收藏新闻；无需加入频道。条数 `limit` 默认20、范围1–100，通过返回的 `nextCursor` 分页；可指定 `sourceId`，搜索要求 `query`，可选 `images:true`。只文本接口不加载图片字节；图文接口返回真实图片内容块，CLI/HTTP 为 base64。正文不截断，不含用户收藏偏好或本机文件路径。正文每页2 MiB、图片32张/8 MiB边界通过续页处理；超大的单条明确报错。

这些查询不调用模型、不派工、不下载外刊原件、不修改用户已读或收藏。用户已明确允许员工主动获取频道资讯，返回内容可以进入该员工原生上下文和历史；该操作不在本机创建频道正文缓存。普通频道浏览仍只用内存。`channel.save/download/export/file-download`、`messenger.message/state` 和 UI 正文/DOM/截图保持用户与 Secretary（应用管理者）能力，普通员工不能冒用用户身份。`channel.download` 将频道帖子正文 Markdown、已发布原图与云端附件原子保存到对应频道共享目录（Library 中 `Chats & Channels` 下的 `channel:<channelId>`），不覆盖已有同名文件。

频道消息发送/回复、员工发布引擎、`channel.update.adminIds`、频道成员/职位/禁言/通知写入、按帖数规则写入均拒绝。旧记录和文件保留；旧启用计数规则暂停，新新闻不自动进入员工原生队列。群聊功能不受影响。

采集服务、订阅、频道名称/头像/连接参数仍由用户或 Secretary 管理。普通员工的 `channel.list/get` 不返回服务器地址或采集凭据 ID。外部采集服务使用独立 source-scoped capability，不获得 operator 身份或控制令牌；专属入口只允许已配置采集、头像和受限存储交换操作，逐次核对凭据及来源范围。不能修改订阅、路由、用户收藏、Core 设置或调用其他 API。令牌仅签发时返回一次明文，SQLite 只存哈希。服务自己的 cookies、TG session 和平台凭据留在原主机。

## 每个主视图的外观

`settings.set` 仅限用户与 Secretary（应用管理者）调用；Employee、Manager 与 Governor 均拒绝。`viewAppearance.chats/messages/news` 分别保存配色与自定义颜色，局部修改在 Core 合并，不会覆盖未提供的其他视图；非法视图、字段或颜色整次拒绝。旧 `theme/themeColor` 仅映射 Messages。`settings.set --employee-workspaces-root` 配置所有新建本地员工的集中工作空间根目录（留空使用 `~/Aexus-bot-workspaces`）。界面语言与页面缩放继续共用，外观不改变员工、原生会话、工作区或群消息/新闻数据。

`settings.set {messageWallpaper:{pattern,layout,density,opacity}}` 复用既有设置权限和偏好存储。它只调整 Messages 装饰：五组原创小图案、整齐/散落布局、密度和浓淡；局部修改保留其他字段，非法输入整次拒绝。预览、改变花纹和恢复默认都不读取或修改消息、任务、已读、成员或凭据。各主视图配色和权限保持独立。

### Message 拖动排序

`messenger.reorder` 允许用户或 Secretary 整理 category 与混合会话顺序，沿用个人 Messenger 状态和既有授权。Core 验证 scope、当前会话/分类引用及分类成员；每个 scope 可独立比较 expectedOrder，避免覆盖其他窗口。拖动只保存位置，不读取历史、标记已读、触发员工或改变群组/频道权限。置顶会话始终排在普通会话前，手动顺序只作用于各自分组内部，不修改置顶/收藏/归档标记；恢复自动排序只删除指定 scope 的位置记录。

## 跨视图员工资料

`card.profile {id,offset?,limit?}` 复用 employee.read 目标授权，只读返回 Aexus 身份、可见群组/频道中的真实成员身份与稳定工作目录。管理员可读员工不等于能读其未加入的群聊；普通 Agent 的会话身份投影按本人成员关系过滤；用户与 Secretary 可全局查看和管理。资料不返回提示词、凭据或私聊正文，不创建目录、不启动引擎、不改变本人已读。初始化状态不妨碍只读查看身份，仍不能以此启动正式任务。

员工资料中管理职位与编码引擎只读；原有独立任免接口继续按职位能力矩阵授权。更换角色仅在显式展开后使用原外观编辑流程。员工资料仅展示个人分配的执行 workspace（以及嵌入原生对话的 Mac 本机私聊存储管理入口）；群文件统一从 Message 的共享文件入口管理。群组 Agent 成员可读写全部共享内容，Secretary 无需加入即可维护。旧目录和文件原地保留；频道的旧布局限制与现有标识保持兼容，不新建额外员工工作区。

## 云端角色与编码引擎凭据

Manager/Governor 的控制、创建、身份、反向 CLI 和重启恢复均按职级与实际授权校验，云端位置不再一律拒绝。已有员工的 ID、主机、工作目录、原生历史和引擎不迁移。撤销凭据和职位变化继续立即影响 Core 权限。

Cline/Pi 在 Work 插件目录中使用本人插件授权与专属运行目录；不能借新引擎选择访问其他员工或用户的插件数据。API Key/服务地址按编码引擎独立保存，学校兼容服务和 Claude 的个人服务互不继承。此配置隔离不改变 Trusted 系统账号本身的文件权限。

## 统一 API 工具与 Secretary 权限

统一原生 agents_company_api 使用启动时绑定的员工凭据，进入 UI/CLI 同一 Core 分发器，不接受调用者自行提交身份、委派或用户 token。查询无需额外批准；`direct.post` 是对用户的通信而非工作区写入，正常原生工作轮次在 Plan/Ask/dontAsk 模式可直接发布，不需要文件写入批准；其他写入仍遵循引擎的 Ask/Full access，原生 planning 模式只读。初始化和静默阅读不开放通用操作，也不能发布。批准后再检查当前任务和有效权限。该工具不扩大当前员工、成员文件或宿主的操作系统权限。

私聊用户输入、历史与已读，以及用户消息编辑、引用/转发、上传下载及文件管理均可由 Secretary 代表用户使用原 API 操作，保留真实作者和客户端许可；Secretary 不能冒充其他员工作为私聊发布者。仅 Secretary 任免、Agent 身份签发保持用户控制；Worker 的直属归属与原生上下文不变，用户与 Secretary 可统一管理。


## 自定义分类与社交元素

`messenger.social`、规则分类和 source:ID 列表偏好沿用用户/Secretary 的应用管理授权。普通员工不能查询或改动用户分类；社交元素不创建新频道、身份或执行权限。`channel.acknowledge --all --source` 由用户或 Secretary 显式调用，按当前父频道校验并只确认该来源的保留文章，不修改其他作者或私聊/群组回执。分类 include/excluded 只过滤列表，删除分类不删除原消息或订阅。

## 云端文档与频道存储

外部频道 fileStorage 由用户或 Secretary 显式绑定既有 Cloud Hosts hostId 和云端内容寻址媒体目录。采集器只能提交本来源文件名、MIME、大小、SHA-256 和缩略图等元数据；不能指定任意主机路径、取得用户凭据或自动写入 Mac。channel.file-download 可由用户或 Secretary 显式调用，复用现有 SSH 传输与频道 conversation.workspace。每次远端读取核对当前帖子、路由和绑定，提交前校验大小与 SHA-256；同名用户文件保留。channel.file-status 只查询进度，不能开始传输。员工取用已发布附件走 `conversation.download`，默认落入本人 Aexus 执行工作区；用户或 Secretary 可用 `conversation.download-local` 保存到明确选择的 Mac/Core 主机绝对路径，默认拒绝覆盖已有文件。远端源和目标在员工执行主机上分块流式处理，不在渲染器构造整文件 Blob。

所有平台均使用容量策略，不按一周自动清理；外刊只在用户点击后取回并保留请求缓存。本地已下载件遵循已有共享原件/成员工作区权限，不因云端过期、帖子删除或服务重启删除。

## 全部会话目录

`messenger.directory` 沿用用户/Secretary的应用管理权限，只读查询当前员工、群组、父频道及平台来源元数据，可按类型、分类、搜索、归档和分页过滤；不读取私聊正文、启动引擎或标记已读。普通员工仍通过原 `chat.list` 仅看到自己加入的群组，不因目录功能扩大权限。动态分类由显式include规则决定，不按名字自动改写用户手选名单。

## Conversation notices and group offices

Current group conversation offices (Owner/Admin/Member) are independent of Aexus managementRole and grant no extra file authority. Ordinary employees need actual conversation Owner/Admin to moderate; the user and Secretary administer all groups without joining, while retaining the actual caller identity. `conversation.notice-*` posts saved text through an independent Core timer/storage without running an Agent. Channel post-count workflows are retired; employees explicitly use channel.fetch-text, channel.fetch-images or channel.search.

`conversation.entry/download/download-status` provides full stored published content and a verified copy into the caller's own Aexus execution workspace by default (or its explicit company workspace ID), never a peer's private workspace. `conversation.download-local` is limited to the user or Secretary and writes to an explicitly chosen absolute Mac/Core-host path, refusing an existing file unless overwrite is explicit. Group members may then edit the personal copy and use `conversation.upload` to create (never overwrite) or update a shared file with `expectedVersion`; group files are limited to 2 GiB and message images to 10 MiB. Uploading never publishes a message: use explicit `chat.post` with `@workspace/…` paths. Receipts are durable, deduplicate identical retries, and an interrupted request is not replayed after restart. See [MESSAGE_COLLABORATION.md](../../docs/MESSAGE_COLLABORATION.md) for these separate contracts. See [CONVERSATION_CONTROLS.md](../../docs/CONVERSATION_CONTROLS.md) for the current, detailed boundary.

`conversation.file-open` is available to the user and Secretary. It requires the exact current file version and never grants a group member the right to change the user's view or read another workspace.

## Asset center

`assets.tree`, `assets.children`, `assets.search`, `assets.locate`, `assets.file` and `assets.naming`
are available to the user and Secretary. File operations reuse current workspace/conversation boundaries;
index metadata does not grant file authority. Published files are read-only.
Employees cannot mutate conversation originals or peer folders, or use an asset
reference to bypass those restrictions. Directory migration requires a current
preview and rejects busy affected employees and active transfers. Naming plans
cover writable workspace roots. A Library host listing alone never authorizes
renaming the Mac home or a cloud host's default directory. A bound group or
channel storage directory and its ancestors keep their names.

`workspace.reveal` is available to the user and Secretary and resolves the same file scopes as transfers.
It reveals local Core-host paths only after scope and symlink validation. Remote
and Web requests cannot open a Core path in the client's file manager. Revealing
fixed roots or published attachments grants no write or rename permission;
existing file reading grants and assigned personal-workspace boundaries remain enforced. Downloads
continue through the existing authenticated transfer/channel operations.
`assetDrawerWidth` uses existing `settings.set` authority and only affects display.

## 原生 Worker

Message 中嵌入的 Agent 原生工作台与直连对话共用同一个员工会话：工作台输入使用 `session.*` 原生工作会话，不自动调用私聊或群聊发布 API。打开 Message 不启动全部引擎。用户与 Secretary 可在 `worker.create` 不指定 employee、指定已有本地 cwd，创建独立 Worker；这些 Worker 仅由用户或 Secretary 管理。Secretary 同时省略 employee 和 cwd 时保留创建自身直属 Worker 的兼容用法。员工省略 employee 仍归自己直属管理，不能控制独立 Worker。引擎原生配置、工作文件、认证与历史不变。

`worker.*` 向四种员工职位开放，按 Worker 的直属创建者校验，不继承跨员工管理权。用户可统一管理；员工仅能列出、创建和控制自己直属的 Worker。Worker 无 Aexus principal、令牌和初始化上下文，不能调用 Core。普通 `terminal.*` 不暴露或控制 Worker 原生会话，必须通过 `worker.*` 重新检查所有权。 `worker.draft` 沿用相同所有权，不派发任务；条件写入避免旧响应清空更新的草稿。创建重试键属于真实调用者，不跨身份复用。Worker GUI 使用结构化会话；旧终端输入/尺寸接口明确拒绝，不能绕过所有权检查。工作目录与执行主机受直属员工现有边界限制；不支持的严格隔离或执行目标明确拒绝，不能回退或提升权限。

## 订阅同步回执

`channel.subscription-status` 由用户或 Secretary 读取。`channel.collector-ack` 仅接受经过专属入口认证的采集器凭据，由服务端实际应用配置后发送；不能通过普通 Core 用户或员工请求伪造。回执绑定认证出的采集器，不能指定其他采集器，不能确认尚未下发的未来版本。新增回执不扩展采集器的其他权限，不涉及用户阅读状态。

## 频道内存与服务器存储约束

当前频道内容策略：Mac 未收藏的频道正文、
讨论、作者头像、图片及频道草稿只在内存中处理。用户明确收藏或下载才
写入本机；订阅、身份、已读 ID、视图偏好仍持久保存。Linux 各平台按 1 TB 容量保留，收藏和按需下载的文件缓存受到保护。迁移须逐项校验服务器正文和图片
哈希后才清除旧本机副本；不修改私聊、群聊、原生会话或认证历史。

原生员工会话有自己的持久历史，因此不自动投递频道内容。
用户授权的主动 `channel.fetch-text/fetch-images/search` 无须先收藏，返回内容可进入原生历史。
通过用户界面引用、转发仍要求先收藏；频道工作讨论已关闭。`channel.save/download/export`、
`messenger.message/state` 和 UI 正文/DOM/截图仅用户可用，Agent 不能替用户收藏或读取界面以绕过限制。

`channel.storage` 绑定已有 SSH 主机、根目录及一个 all-sources 采集器。
仅用户可修改。专属入口的 `channel.storage-exchange/result` 只接受此
凭据，只服务 Core 已发出且绑定当前采集器的请求；不授予用户、员工或
任意终端执行权限。普通 Core 身份、其他采集器及撤销凭据均不能完成
请求。文档元数据不触发文件读取；仅用户点击下载才在 Linux 获取原件、
校验并经既有 SSH 传输至 Mac，随后复用已下载的服务器缓存。

配置的 all-source 归档采集器可使用 `channel.media-register` 登记服务器已有原图；Core 仍校验来源及媒体身份，服务器校验 SHA-256、大小及图片格式。该接口不接收任意主机或路径，不对普通 operator/Agent 或其他采集凭据开放。浏览缩略图不会授予原图或文件的跨频道权限。

`channel.aggregate` 仅用户可调用：合并相同采集凭据的空平台包装频道，保留来源、文章、收藏和已读标识，并为旧频道建立兼容别名；不会移动或复制正文、媒体、凭据或工作文件。存在独立成员、讨论、计数规则或不同发布凭据时，在写入前拒绝。来源筛选仍调用既有 sourceId 查询，不授予跨频道原图或文件权限。

## 集中工作空间与插件授权

不存在 Team 实体或按团队分配工作空间的机制：员工统一在 Message 中创建，本地员工默认以员工名命名文件夹集中存放在统一工作空间根目录（默认 `~/Aexus-bot-workspaces/<folder>`，可通过 `settings.set --employee-workspaces-root` 配置，创建时亦可用 `--folder-name` 自定义）；云端员工直接在 `card.create` 中指定 `--host-id` 与 `--remote-dir`。插件与工作空间相互独立：旧 Work 目录、数据、员工身份与历史保留兼容；新插件权限通过 `plugin.access` 按员工、具体内容与阅读/修改/新增授权，Secretary 默认全部权限。

## 已发布私聊与显式群发

原生 Agent 的普通正文、思考和工具过程只属于该员工的原生完整会话，任务来自群聊时也一样；它们从不会自动成为 Messages 私聊或群聊消息。给用户发私聊必须显式调用 `direct.post`（可用 text、images、files；每个 `clientMessageId` 对应一条消息，不同 ID 可连续发送多段文字、图片或文件）。不要用 `session.send/enqueue` 给自己创建任务来回复。用户在群里要求私聊时调用 `direct.post`；只有显式 `chat.post` 或 `agents_company_discussion_post` 才发布群消息，`direct.post` 不派发工作、不触发其他 Agent、也不群发。群内点名/回复选择工作对象，其他成员及员工报告的接收者只静默阅读；阅读协议没有工具，不派生自动互答。静默阅读不是私聊发言。普通输出、JSON、工具结果和完成事件都不自动转发私聊或群聊。群发仍检查真实成员、禁言、凭据和幂等请求。

Messages 私聊是独立已发布账本，只显示显式 `direct.send`/`direct.post` 产生的正文、图片和文件；Agent 完整原生历史保留原生文本、思考、工具和共享输入，并为新捕获的工作/阅读输入显示 `[群名]` 或 `[Private · 姓名]` 来源及完整 Aexus 包装提示，旧历史缺失的包装不补造。每条消息最多 16 个附件；本机发送副本在源文件修改或删除后仍保留，远端媒体留在原执行主机并逐次校验版本与工作区/主机绑定，不静默下载到 Mac。工作期间持续显示头像动作和三点提示，完成、中断或失败后结束。原生最终答复属于原生会话，不自动写入 Messages；仅当该原生 turn 最后一次显式 `chat.post` 的群消息通过 `groupReply` 绑定本轮最终 `lastReply` 时，群读水印才同步这份已关联原生回执。Messages 私聊未读由 `direct.acknowledge` 管理，与原生/群已读互不清除；关联只同步原生读态，不向群成员暴露原生正文。

## 原生引擎服务来源

`engine.providers` 对用户和 Secretary 返回完整原生服务/路由及已保存配置，普通员工不得读取；仅提供地址、模型、来源和密钥指纹，不返回明文 Key。默认继承各引擎自己的 CLI/VS Code 原生配置，不跨引擎借用凭据。员工运行目录仅复制连接配置，原生历史、权限和任务上下文仍独立。配置变化在新进程/会话读取，不打断运行中的工作。显式 API 独立覆盖须如实标记不一致；inheritNative:true 恢复共享且不删除旧加密凭据。


## 频道阅读授权与 Secretary 全局操作

`channel.access` 查询不需要写入批准，保存必须携带当前 revision。单订阅可继承、关闭、只读、读写。旧阅读名单按只读迁移。授权与撤销在发现、正文、图片、附件、搜索与写入时生效，远端分页返回前再次校验。旧频道别名归一到同一授权记录。发布写权限只作用于当前 Aexus 订阅和该员工自己的条目，采集器能力与角色管理权限独立。Secretary 无需逐频道授权。


## 资料库与云主机授权

`library.overview` 与 `library.search` 默认仅限用户与 Secretary（应用管理者）访问，用于全局查看核心存储域（员工集中工作区、Mac 本机独立私聊存储、群聊/频道、公共共享空间、Cloud Hosts）与跨库检索。

原 `cloud-hosts` 云主机插件已完整融入 Core 与 **Library** 主视图，不再作为独立外部插件加载：

- **Cloud Hosts (`host.*` 含 `host.resources` / `host.access` / `host.files`)**：按具体主机 `host:ID` 与 `@root` 在 `~/AgentsCompany/host-access.json` 授权（自动迁移历史 `plugin-access.json` 中的 `cloud-hosts` 授权）。普通员工只看到获授权主机与自身绑定主机；阅读可查看主机配置、状态与远端 SFTP 只读文件浏览，不返回明文密码或私钥；修改可执行远端管理命令/SFTP 写入并修改基础连接；删除主机与 `host.access`、读取明文凭据私钥仍受严格分级保护。

外部扩展插件独立打开。用户或 Secretary 在扩展插件窗口选择页面或资源并设置阅读、修改、新增权限；`plugin.resources` 与 `plugin.access` 继续校验版本 `expectedRevision`，员工不能自行授权或越权。查询读取不改变员工原生会话、引擎或工作目录。

## 外部 Worker 与监控程序

Chats 在用户设备的应用数据目录保留本地会话和附件。网页登录由用户在内置网页或已连接的浏览器内完成，刷新连接不会转移登录凭据。

`chats.workflow-*` 和网页连接器设置仅限用户和 Secretary。模板预览、保存与实际提交是独立操作。输入框中的 @ 提示词只填入草稿，@ 工作流只打开预览。员工的会话或 Board 授权不会授予工作流管理权限，委托发送不会自动选用会话保存的连接器。工作流为单个服务指定的网页应用不会授予其他服务或后续普通单聊，不改变账号的授权范围。首次绑定网站应用仍由账号持有人在网站完成。

Web AI 会话通过 `chats.access` 逐会话授权，由用户或 Secretary 设置。普通员工、Manager 和 Governor 默认无权访问。`read` 包含列表可见性、历史、搜索、轮次及该轮次的附件读取。`send` 还允许通过 `chats.request` 提交文本，并允许取消本人提交的请求。常规员工的返回数据省略浏览器会话地址、服务器文件路径、其他人的请求标识与授权清单。新开、分叉或从 Chrome 重新关联会话需要重新授权。用户与 Secretary 可通过 `chats.remote-open-batch` 跨多个 LLM 厂商一次批量导入远端会话，并通过 `chats.delete --ids` 批量删除会话。

Multi-AI Board 通过独立的 `chats.board-access` 逐 Board 授权，由用户或 Secretary 设置，与 1:1 Web AI 会话授权（`chats.access`）、Cloud Bot 授权（`bot.access`）及私有员工会话（`direct.*` / `session.*`）**完全隔离、互不继承**：
- 即使某员工对 Board 内的每一个网页端会话（或 Cloud Bot）都分别拥有单聊 `read`/`send` 授权，也绝不因此获得该 Board 的可见性、读取或发送权限；必须经 `chats.board-access` 对该 Board 单独授权。
- 反之，获得某 Board `read`/`send` 授权的员工只能通过 `chats.board-list`、`chats.board-get`、`chats.board-history`、`chats.board-turn` 及 `chats.board-request` / `chats.board-request-status` / `chats.board-request-cancel` 操作该 Board（返回脱敏投影），**绝不获得**该 Board 内任何单个 1:1 网页会话、任何私有员工或未单独授权的 Cloud Bot 的直接访问权。
- 所有 `chats.board-engine-*` 命令（包括查看、预览、事件注入和停止）仅供用户与 Secretary 调用。普通员工的 Board 授权不包含引擎权限。保存或重新启用引擎时记录操作者，触发和实际提交前重新检查其权限。权限失效或 Board 配置在等待中变化时停止发送。规则可将标题和上一轮回复发给其他选定成员，启用前请核对输入范围及目标。引擎仅解释固定字段，不执行脚本。
- Board 管理操作（`chats.board-save`、`chats.board-delete`、`chats.board-member-add`、`chats.board-member-remove`、`chats.board-access`、`chats.board-send`、`chats.board-quick-send`、`chats.board-stop`、`chats.board-turn-save`、`chats.board-clear-history`、`chats.board-synthesize`）及本地技能增删改（`chats.skill-save`、`chats.skill-delete`）均仅向用户与 Secretary 开放；普通员工可只读查询技能库与平台云原生模式（`chats.skill-list`、`chats.skill-get`、`chats.provider-modes`）并在获权会话或 Board 的 `chats.request` / `chats.board-request` 中通过 `--skill-ids` 挂载本地技能，但绝不能自建会话或绕过授权。移除 Board 成员或删除 Board 不删除底层 1:1 会话或 Cloud Bot，撤销 `chats.board-access` 立即生效并阻断排队请求。完整契约见 [docs/CHATS_API.md](../../docs/CHATS_API.md)（`api.docs core/chats`）。

Chats 群组的列表、成员管理和发送限用户与 Secretary。Core 给每个成员建立专属网页会话，每次只向当前成员发送用户的消息及附件，成员之间没有回复转发。群组会话不出现在普通角色目录中。

Board 附件复制操作 `chats.attachment-to-bot` 仅用户与 Secretary 可调用。来源必须是 Chats 暂存附件的 UUID，目标必须是已连接的 Cloud Bot 会话。复制仍走目标会话原有的上传和访问校验。

回复文档保存操作 `chats.reply-document` 仅用户和 Secretary 可调用，来源必须是指定 Chats 回合对应网页原回复的文档。首次导出只在明确请求时打开临时页面，核对会话、问题与文档，不接受调用者传入任意下载地址。已保存文件沿用 `chats.attachment-read`，读取权限来自该回合所属的会话授权。回复内嵌图片也沿用该轮次的授权。图片预览与最终附件分离，同图复用存储不增加其他会话的访问权限。

工作台 Claude 账号目录 `chats.claude-accounts` 仅用户和 Secretary 可读，返回账号 ID、显示名称及工作台公布的图片连接状态。选择绑定账号沿用 `chats.create` 的权限；已获会话发送授权的员工只能沿用该会话绑定。

用户和 Secretary 可用 `chats.connect` 在 Core 主机后台启动已启用中继的 Chrome 资料并等待连接。该操作沿用现有浏览器资料和权限。

Chrome 原生目录和网页历史由 `chats.chrome-sessions`、`chats.chrome-history` 读取，限用户和 Secretary。检查网页历史不会授予员工访问权限，也不会关联或覆盖 Aexus 会话。普通员工继续通过已授权的 Aexus 会话读取历史及发送消息。

Mac 无障碍通道由用户或 Secretary 为单个 ChatGPT 会话选择，使用前需在 macOS 授予辅助功能权限。原生助手只读取选中的 Chrome 网页，核对会话及原生发送控件后发送文本。员工委托、群聊、附件和原生工具使用 Chrome 扩展通道。

原生协议引擎与内嵌网页视图命令（`chats.auth-status`、`chats.auth-open`、`chats.sync-chrome-auth`、`chats.webview-attach`、`chats.webview-bounds`、`chats.webview-detach`、`chats.webview-navigate`、`chats.protocol-status`、`chats.mode-set`、`chats.connectors`、`chats.connector-toggle`、`chats.remote-sessions`、`chats.remote-history`、`chats.remote-open`、`chats.regenerate`、`chats.round-edit`、`chats.pin` 及 `bot.follow`）均仅限用户与 Secretary（应用管理权限）。内嵌视图使用受 `AEXUS_BOT_HOME` 隔离的 Electron 分区保存用户自主登录态，协议诊断仅返回脱敏状态与耗时，不暴露 Cookie、令牌或第三方凭据。

通过 `@` 或 `/` 浏览本地工具目录、从 Chrome 刷新目录及选择提供方原生应用、技能或工具，需要用户或 Secretary 的应用管理权限。实际发送时，Aexus 在该会话核验原生选择，并使用 Chrome 中现有的提供方授权。普通会话读写授权不包含浏览或选择这些应用的权限。

定时任务使用目标员工身份。已排队的 Web AI 请求在实际提交前复核凭据和会话授权版本。撤权即时阻止后续读取与提交，已经由提供方接收的消息仍按提供方状态结算。用户与 Secretary 保有原有管理权限。

Dot/Grok 外部 Worker 与员工身份独立，保留 Aexus 已有会话、历史、工作区和授权。Core 仅通过已连接的 Chrome 扩展操作提供方的官方网页。扩展使用当前 Chrome 用户资料中的正常登录状态，Core 不读取或传递提供方凭据。

`bot.catalog/profile/connect/browser-link/browser-open/browser-inspect/browser-reload` 仅用户与 Secretary 可调用。关联地址由 Core 与扩展检查 HTTPS 和官方域名。现有会话关联需检查版本。网页控制只支持能够核验会话和控件的动作，缺失能力明确失败。

普通员工仍要经过 `bot.access` 授权使用现有 direct/chat/conversation API，授权不赋予管理或账户访问能力。发送只提交明确给出的正文、引用和附件，不加入 Aexus 身份或工具。送达不确定的请求不重放。断开与恢复本地记录不覆盖工作区与历史，恢复后需重新授予员工访问。

程序监控使用所属员工的主机与工作区。普通员工仅管理自己的监控，Secretary 全局管理。详见 [Chrome 中转](../../docs/BOT_WORKERS.md)。


用户明确选择 Dot 固定使用 OpenAI 原生蓝色电脑 Codey 动画。bot.appearance 返回只读原生形象信息（editable:false），其他角色覆盖请求明确拒绝；不改外部 Worker 提示词、身份、权限、文件授权或原生账号资料。Dot 展示不依赖员工角色库的启用状态。Grok 保持原生 shape/color 与动画。



`bot.update/delete/restore` 仅向用户和 Secretary 开放。移除只删除 Aexus 接入与本地授权，不删除原生 Bot；普通同步不会重新接入。`bot.list --include-removed` 也仅限应用管理员。恢复时核对原生身份，恢复历史和外观但不恢复员工授权。员工条目删除复用 `card.remove` 的职位和文件删除边界，在 Agents 和 Message 中移除同一身份。


## DeepSeek Harness 原生权限

`deepseek` 使用 Core 本地的官方 Harness ACP 引擎。权限、角色和插件授权仍由同一 Core dispatcher 检查，不因引擎、显示名或群组而改变。只读、工作区写入、完全访问分别映射原生权限预设；空闲时切换权限会保留原生会话身份，并通过原生权限服务同步实际状态，不能只改界面值或依赖重启。初始化、私有上下文阅读和应用 API 写入仍执行现有检查。

公司员工的原生会话与存储分开保存，禁用原生子 Agent、独立 Goal 续跑与 workflow 委派，使用 Core 的授权委派。原生认证从既有 `DSH_HOME` 读取，不向客户端返回密钥，不把它变成 Aexus 用户身份。独立 Worker 没有 Aexus principal、初始化或 Aexus 工具，原生模型、文件与审批在用户选择的工作目录和原生配置下执行。当前不支持云端原生执行、严格隔离、图片输入、原生计划模式、克隆或追加；失败不会切换主机或提高权限。

### Native Worker conversation authority

`worker.snapshot/send/dequeue/respond/configure` use the same authenticated direct-ownership policy as Worker lifecycle operations. User/Secretary may administer all; other employees control only directly owned Workers. Workers receive no employee identity or Aexus token. Model/effort changes remain native session operations; only user/Secretary may change Worker permissions, which require an explicit reconnect before new work. Every dispatch revalidates the physical directory and fixed execution host. Stop/Remove target only the owned native connection and process tree and wait for termination; they never remove work files or native history.


Worker 图形工作台中的斜杠命令、工具查询、原生模式、上下文归档/分叉、文件和可选 Shell 均通过 `worker.*` 复查直接所有权。`worker.inspect` 的 account/mcp，以及 `worker.configure` 的权限和高级 nativeOptions，以及手动 Shell `worker.terminal` 只允许用户/Secretary；普通员工仍可设置自身直属 Worker 的已公布模型与模式。原生进程不获得 Core principal 或令牌。附件、传输与文件操作使用 Worker 当前物理工作目录和固定主机边界。背景任务 ID 仅能来自本 Worker 原生会话；删除等待原生进程树与其手动 Shell 退出，其他 Worker 不受影响。


Worker 的只读斜杠查询（如 `/help`、`/status`、无参数的 `/model` 和历史/导出读取）沿用 `worker.inspect`、`worker.history` 等读取操作的权限，不额外索要原生写入批准；这不绕过 Worker 归属、账户/MCP 管理权或当前任务检查。带参数的设置、重置、分叉、停止、压缩、评审及未知原生命令仍按写入处理，Plan/dontAsk 与原生批准边界保持有效。

## 员工 PDF 阅读与图文消息

`workspace.pdf` 使用相同的 workspace 权限：普通员工仅自己的工作区，上级/Secretary 仍受现有目标范围约束。info/text/page 只读；render 再检查 workspace.write，并通过现有 FileEndpoint 与分块上传协议创建 PNG，不覆盖不同内容的同名文件。远程原件可按请求暂存到 Core 解析，临时副本随后移除，输出回到原配置工作区；没有改变原生执行地点。每次请求重新检查授权、源版本与路径，不注册到插件书库，不给员工额外插件页面权限。

员工对延迟外刊调用 conversation.download 只能取回自己仍获阅读授权的附件，准备与传输过程持续复核成员、凭据与目标工作区/主机。回执按真实调用者隔离，取消不取消他人的副本或共享服务器缓存；重启不重放未确认的复制。图文 attachment:N 只是当前已发布 images 的编号，不是任意文件 URI，未授权路径仍由原发布/文件接口拒绝。

## 全域视觉截屏、聊天窗富视觉卡片与存储治理权限

1. **离屏视觉截屏（`capture.*` / `channel.archive-media`）**：
   - `capture.channel-post` 与 `channel.archive-media` 遵循 `channel.access` 逐频道读取权限（`Secretary` 自动访问全部频道），禁止越权截取未授权频道帖子；投递到聊天窗仍校验目标会话发布权。
   - `capture.employee-state` 与 `capture.view` 仅向主管及以上开放，**普通 `Employee` 既不可调用也不出现在其 `api.list` 发现列表中**。`Manager`/`Governor` 仅限下辖角色会话与受管业务面板；`Secretary` 与用户拥有全视图、组件级与任意矩形区域裁切（`region`）及长图拼接的最高视觉采样权。全部截屏均离屏或后台完成，不切换用户前台界面。
2. **聊天窗富视觉卡片与外部 Notion（`visual.*` / `notion.*`）**：
   - `visual.board-card` 遵循目标会话与引用频道读取权。`notion.config` 仅限用户与 `Secretary` 配置（令牌使用 AES-256-GCM 加密存储，绝不回显明文）。
3. **存储治理、敏感目录授权门禁与严禁跨员工清理（`storage.*` / `workspace.health` / `team.radar` / `governance.*`）**：
   - `storage.my-usage`、`storage.my-clean`、`workspace.health` 在 Schema 层**不存在 `employee` 或 `targetEmployeeId` 参数**（`additionalProperties: false`），Core 强制绑定至认证员工本人的唯一执行工作区，并严格拦截 `..` 路径穿越与软链接逃逸。
   - 任何 `Employee` 绝不可清理、修改或请求清理另一名员工的工作区或私聊存储；`Secretary`/主管通过 `storage.dispatch-clean` 派发清理任务时，也只能派员工清理其**自身工作区**或该员工已获授权的公共/群组/云主机目录，严禁派员工 A 清理员工 B 的工作区。
   - 员工在自身工作区内清理安全构建/临时缓存（`mode=cache`）可直接执行且默认移入可恢复回收区；凡清空非缓存目录（`mode=empty-dir`）或清理 `Shared`、`Groups & Channels`、`Private Chat Storage`、`Cloud Hosts` 等敏感域，必须先经 `storage.request-clean` 向用户发起结构化授权卡片并由**真实用户**通过 `storage.approve` 批准（**`Secretary` 亦不得冒充用户批准**）。
   - `storage.scan`、`storage.execute-clean`、`team.radar`、`governance.matrix`、`governance.recycle` 仅限用户与 `Secretary` 调用。完整契约见 [docs/VISUAL_AND_STORAGE_API.md](../../docs/VISUAL_AND_STORAGE_API.md)。
