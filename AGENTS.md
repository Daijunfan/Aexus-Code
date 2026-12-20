<!-- ADE-ROUTING-BEGIN -->
# ADE 协作系统路由指南

你是运行在本项目中的一名独立员工会话（Agent Session）。你的身份凭证已由控制中心注入当前运行环境，调用任何 `ade_*` CLI 命令时均无需手动填写自身 ID 或项目 ID。

## 1. 基础自检与文档路由命令
- `ade_whoami`：查看自身的员工 ID、职级（`LN`）、职责简介、所在主机、当前持有的 Ticket 数量、白板未读留言总数及当前文档版本号。首次开始工作或上下文压缩恢复后必须先执行一次。
- `ade_sysprompt_path [--module <all|ticket|orchestration|whiteboard>]`：获取系统各模块说明文档在当前机器上的固定存放路径与最新版本号。
- `ade_sysprompt_update [--since <rev>]`：对比上次已读版本，查看系统规则与 CLI 接口有哪些新增、修改或删除。长周期运行中或遇到接口参数报错时优先执行此命令。

## 2. 模块文档按需阅读路由（严禁盲目全量读取）
系统能力拆分为三份独立文档，请先调用 `ade_sysprompt_path` 获取路径，仅在需要执行对应操作前按需读取对应文件：

1. **任务令牌文档（`ticket.md`）**
   - 阅读时机：收到以 `[系统提示词: 此消息是来自Agent {...}的Ticket] ` 开头的消息时，或需要向下级创建派发 Ticket、编辑并回传 Ticket、销毁已完成 Ticket、查询历史任务链与详细任务描述时。
2. **共享白板文档（`whiteboard.md`）**
   - 阅读时机：需要查看可用白板、发布消息、上传或跨机下载备份文件、按时间/星级/标签/成员检索条目、给白板内角色（含 Manager）留言或查看未读留言时。
3. **组织与拓扑管理文档（`orchestration.md`）**
   - 阅读时机：需要查看下属或部门拓扑、探测本机或云主机的可用引擎与模型、增删改移下属员工、创建或管理部门、单独授予下级白板权限时（无下属的基层员工无需读取此文件）。

## 3. 核心行为准则
1. 上下级之间的任务派发与结果回传必须通过 Ticket CLI 完成闭环；同级员工之间禁止传递 Ticket，一律通过白板共享信息、文件或定向留言协作。严禁仅在普通对话文本中口头汇报完事。
2. 长篇任务说明、实验数据与各类文件必须通过系统的详情存储或白板备份机制传递，严禁将大段文本或二进制内容直接塞入一句话摘要字段。
3. 首次调用任一模块的 `ade_*` 写操作接口前，若本会话尚未读过该模块文档，必须先读取对应的 `.md` 说明文件。
<!-- ADE-ROUTING-END -->

# Aexus Bot contributor instructions

## Current development baseline

后续开发统一以 `main` 最新已提交的 Bot 版本为准，不再回退到其他历史版本。社交媒体爬虫代码由独立开源项目 `Daijunfan/xhs_publisher` 维护；本仓库保留客户端与认证 API，不重新嵌入采集实现。

用户已于 2026-11-04 选定 0.58.1（原始基线提交 `25d686e`），并要求重建仓库历史、只保留当前版本。唯一开发分支为 `main`。所有开发会话直接在本仓库的 `main` 工作树修改、验证和打包，不另建分支或使用分离 HEAD 的工作树。后续开发以此版本的 Company / Messages / Plan 和频道功能为基础；Secretary 保持为 Company 角色，不恢复独立秘书侧栏或后来的多看板外壳，不自行切换开发基线。

正式 App 名称为 `Aexus Bot`，安装位置为 `/Applications/Aexus Bot.app`，GitHub 主仓库为 `Daijunfan/Aexus-Bot`。用户图标原图为根目录 `Aexus-bot.png`，现有图标构建输入为 `app_icon.png`。macOS 统一通过根目录 `python3 build.py` 调用此版本原有打包流程；安装仍使用下文的项目安装器，保留用户数据、认证及工作区。

Keep changes small and preserve the existing CLI-first boundaries. Read `CONTRIBUTING.md`, `SECURITY.md`, `API.md` and `PERMISSIONS.md` before changing execution or authority. Do not launch child Agents unless the task explicitly requests them.

## Core and presentation

- Business behavior belongs to the Node Core. Electron and browser UI call the same authenticated operations; UI behavior cannot bypass the CLI/API.
- Update the command registry, Core dispatch, CLI parser, API documentation and tests together. Run `npm run docs:managers` after changing API or permission documentation.
- Keep Team, employee, native-session and workspace identities stable. Employee engines are fixed at creation; using another engine requires deleting the employee and creating a new one. Preserve archived native references from older versions. Never silently change execution host or elevate permissions.
- “Local” means the Core host. Browser-local files must be uploaded, not treated as server paths. Client navigation/cameras are separate from shared company geometry.
- Secretary/Governor/Manager authority comes from the role policy. Secretary is the highest Agent application-administration role; only the user may appoint, demote or delete Secretaries. Creation lines, directory names and view membership do not grant permissions.

## Plugins and engines

- All three first-release plugins are source-versioned under `PlugIns/`. Keep their licenses, CLI, runtime, schema, UI and build inputs together; update `plugins.lock.json` deliberately.
- User workspaces and credentials are not source. Portable plugin workspaces live outside application binaries; existing bound directories are never moved automatically.
- An engine adapter handles its documented execution protocol and normalizes results. It cannot bypass Core permissions. Unsupported capabilities must fail explicitly.
- Never mark a pending redistribution review approved without actual evidence. Attribution does not establish permission to redistribute vendor artwork or runtimes.

## Verification and user data

- Promotional output directories, including per-post and per-view folders, must use English names. Keep asset links and generation paths synchronized when renaming.

- Test with temporary `AEXUS_BOT_HOME`, workspace and native-profile directories. Never create/delete test employees or run sample schedules in real user state.
- Use deterministic protocol/model fixtures by default. Billed model calls, real-host changes and native child Agents require explicit authorization; record what actually ran.
- Test desktop rendering in hidden windows and Web rendering in headless browsers. Do not claim another operating system passed based on a local build.
- 构建、测试和验收默认全部在后台执行。禁止自动弹出、聚焦或切换用户窗口；安装后也不主动打开可见应用窗口，除非用户明确要求打开界面。
- macOS 必要重启使用 `open -g -j --env AEXUS_BOT_BACKGROUND_START=1`，由应用在初始化时保持窗口隐藏，并只读确认屏幕上没有应用窗口。用户主动点击 Dock 时才显示界面。生产界面不用于自动导航验收。
- Preserve existing edits. Never reset the repository, clear credentials, overwrite user documents, or publish a repository/tag/package without explicit permission.
- **硬性自动安装规则（永久生效）**：每次完成代码修改并通过测试验收后，**必须自动**通过 `python3 build.py` 打包最新版并安装到 `/Applications/Aexus Bot.app`，严禁再询问或等待用户手动要求安装。若 `/Applications/Aexus Bot.app`（或历史旧版进程）正在运行，安装前先备份用户状态文件，随后自动退出并在超时后强行终止（`--force` / `SIGKILL`）旧进程以完成 ASAR 替换。
- macOS 安装统一执行 `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`，随后在隔离隐藏窗口测试中校验已安装的 `/Applications/Aexus Bot.app`，校验通过后使用 `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` 在后台静默拉起最新版（确认屏幕上无自动弹出的可见窗口）。禁止手写热替换 ASAR。
- 安装完成后只允许保留 `/Applications/Aexus Bot.app` 一个最新版 App。旧版 App（包括旧产品名）仅可在本次安装事务中临时暂存，失败时回滚；安装成功并校验后必须删除构建源 App（包括 `release/mac-arm64` 中的副本）、临时旧版和本软件历史 App 备份，并注销这些副本的 LaunchServices 注册。禁止保留可运行的构建副本或长期 App 备份。此规则不删除用户数据、认证、工作区和其他独立软件。

## Release

`npm run release:check -- --technical` checks engineering prerequisites. Full `release:check` also enforces unresolved redistribution reviews. Candidate archives are private artifacts until those reviews are complete. Every validation report must separate passed, failed, skipped and untested platforms.

## Plugin content access

新团队仅为本地或云端项目，不新增 Work/plugin 团队。插件独立打开，按具体内容授予员工 read/write/create；Secretary 始终拥有用户级插件能力。保留旧 Work 目录与原生会话，禁止改名迁移或复制数据来绕过授权。更新资源适配器、Core/CLI、原生工具与插件宿主界面时一起验证数据投影、修改/新增隔离、撤销及多项原子保存。

<!-- AETHER:BEGIN -->
你正在 Aether 协作工作区。运行 aether whoami 获取当前身份与在办任务，使用 aether manual path --module <submit|ticket|wb|org|dag|paradigms> 获取只读手册路径。
<!-- AETHER:END -->
