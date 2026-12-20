# Aexus Bot 全域视觉感知、富卡片直出与存储治理 API 手册

本文档由 Core 自动同步投影至 `APP_HOME/api-docs/core/docs/VISUAL_AND_STORAGE_API.md`，供 `Employee`、`Manager`、`Governor` 与 `Secretary` 按需查阅。阅读文档不授予执行权限，所有调用均由 Core `authorization.ts` 实时校验。

---

## 一、软件内原生视图截屏与高保真快照（`capture.*`）

所有截屏接口在桌面端均通过独立离屏隐藏窗口渲染（无桌面窗口时自动退回高分 Canvas 渲染），**绝不切换用户前台界面、不抢占焦点、不闪烁**。

| 命令 | 角色权限 | 核心能力 |
| --- | --- | --- |
| `capture.channel-post` | 拥有对应频道 `channel.access` 的 `Employee` 及以上角色；`Secretary` 自动访问全部频道 | 对单条或多条频道帖子（Telegram / X / YouTube / 知乎 / LinkedIn / Reddit）执行原样视觉截屏，保留博主头像、昵称/账号、平台徽标、时间、排版、多图网格与互动计数；支持高亮框选、批注，并可通过 `sendTo` 直接投递至私聊或群聊，附带一键溯源回原帖的可点击卡片 |
| `capture.employee-state` | 仅 `Manager`/`Governor`（限下辖员工）与 `Secretary`/用户（全局）；**`Employee` 无此 API** | 后台无感截取指定员工当前会话、原生工作台、正在执行的工具/终端输出、排队任务与待审批阻塞点，支持自定义矩形裁切 `region` 与长图拼接 `scrollStitch` |
| `capture.view` | `Secretary`/用户拥有全视图 + 自定义矩形裁切最高权限；主管限受管业务面板；**`Employee` 无此 API** | 截取 `library`/`messages`/`news`/`hosts`/`employee`/`group`/`channel` 全视图、组件或矩形框选区域 |
| `capture.read` | 调用者自身或对应频道/管理员范围 | 按 `captureId` 读取已生成截屏的元数据或 PNG base64 |
| `channel.archive-media` | 拥有频道读取权限的 `Employee` 及以上角色 | 批量提取频道帖子高清原图与元数据、生成视觉快照简报，并一键归档到自身工作区 |

---

## 二、聊天窗富视觉卡片与外部 Notion 联动（`visual.*` / `notion.*`）

| 命令 | 角色权限 | 核心能力 |
| --- | --- | --- |
| `visual.board-card` | 所有已认证角色（限有权发言的会话） | 生成并直发多帖横向对比拼图、柱状图/表格数据看板或团队态势卡片至私聊/群聊 |
| `notion.config` | 仅用户与 `Secretary` | 配置外部 Notion 集成令牌（AES-256-GCM 加密落盘，读取绝不返回明文） |
| `notion.fetch` | 已认证角色（需用户先配置 `notion.config`） | 拉取外部 Notion 页面元数据与结构化块内容 |

---

## 三、全栈存储治理、员工自洁与强制授权门禁（`storage.*` / `workspace.health`）

### 两条安全铁律

1. **严禁跨员工清理工作区（Schema 与 Core 双重锁死）**：
   - `storage.my-usage`、`storage.my-clean`、`workspace.health` **在接口定义层不提供 `employee` / `targetEmployeeId` 参数**（`additionalProperties: false`），Core 强制绑定至认证员工本人的唯一工作区根目录，同时使用 `realpathSync` 拦截一切 `..` 路径穿越与软链接逃逸。
   - 即使 `Secretary` 调用 `storage.dispatch-clean` 派发清理任务，也只能派某员工清理其**自己的工作区**，或清理该员工已获授权的共享/群组/云主机目录；绝不允许派员工 A 清理员工 B 的工作区。
2. **敏感目录与清空操作必须经真实用户显式授权**：
   - 员工在自身工作区内清理常见构建/临时缓存（`mode=cache`，如 `node_modules`、`.venv`、`__pycache__`、`target`、`.cache`、`*.log`）可直接执行且默认移入可恢复回收区。
   - 凡涉及清空非缓存文件夹（`mode=empty-dir`）或清理 `Shared Workspace`、`Groups & Channels`、`Private Chat Storage`、`Cloud Hosts` 等敏感域，必须经 `storage.request-clean` 生成含文件数、体积分布与目标路径的聊天窗可视化授权卡片，由**真实用户**通过 `storage.approve` 批准后方可放行；**`Secretary` 亦不得冒充用户批准**。

| 命令 | 角色权限 | 作用 |
| --- | --- | --- |
| `storage.my-usage` | 所有已认证员工（仅限本人工作区与获授共享） | 查询自身工作区目录排行、超大文件、重复文件与可回收构建缓存 |
| `storage.my-clean` | 所有已认证员工（仅限本人工作区与获授共享） | 干跑预览（默认 `dryRun: true`）或执行清理，默认移入可恢复回收区 |
| `storage.restore` | 本人回收批次或管理员 | 无覆盖恢复先前移入可恢复回收区的清理批次 |
| `workspace.health` | 所有已认证员工（自动绑定本人） | 自检自身工作区磁盘余量、活跃终端、排队任务、待审批与获授云主机余量 |
| `storage.scan` | 仅用户与 `Secretary` | 全量扫描核心本地存储域与 SSH 云主机，统计排行、增长趋势、重复附件、陈旧缓存与构建产物 |
| `storage.request-clean` | 已认证角色（严格拦截跨员工目标） | 干跑测算并发起结构化清理授权申请，在聊天窗直出交互式审批卡片 |
| `storage.approvals` | 权限范围内只读 | 查看待审批/已批准/已执行记录与目录授权 |
| `storage.approve` | **仅真实用户**（`Secretary` 不可代批） | 批准或拒绝敏感清理申请（支持 `once`/`directory` 与立即执行） |
| `storage.execute-clean` | 仅用户与 `Secretary` | 执行已获真实用户批准的清理申请并回填释放字节数 |
| `storage.dispatch-clean` | 主管（限下属自洁）与 `Secretary`/用户 | 派发员工清理其自身工作区或已获授权的公共/群组目录，严禁跨员工清理 |

---

## 四、Secretary 全局团队态势与跨模块治理（`team.radar` / `governance.*`）

| 命令 | 角色权限 | 作用 |
| --- | --- | --- |
| `team.radar` | 仅用户与 `Secretary` | 批量拉取全公司成员实时状态、卡顿/待审批阻塞、排队深度与工作区体积，可选附带工作台实时截屏并发出晨报卡片 |
| `governance.matrix` | 仅用户与 `Secretary` | 一站式读取或批量编排 `Channel`、`Cloud Hosts` 跨模块权限矩阵 |
| `governance.recycle` | 仅用户与 `Secretary` | 审视并受控回收孤儿上传暂存、超期临时截屏及已移除员工遗留数据（敏感残留需用户审批） |
