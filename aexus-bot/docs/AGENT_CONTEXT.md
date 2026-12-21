# Agent 上下文与消息协议

## 信息放在哪里

- 原生会话首次建立时提供一份简短路由，初始化只读取真实身份 `identity` 和文档目录 `index`。
- 固定规则不再附在每条用户消息后。Core 按实际原生会话 ID 保存已送达版本；关闭窗口、重开员工、应用重启和消息排队都不构成重新发送整套规则的理由。
- 跨引擎、跨主机或便携上下文克隆（`card.clone`）的新员工在首条正式工作轮次中仅注入一次定长脱敏的 `[Aexus Cloned Memory Context]` 交接摘要（完整归档保存在目标工作区 `.aexus-cloned-context/context.md` 与 `transcript.json`）；该待注入标记仅在首轮成功结束后清除（首轮失败或中断时保留以便重试，`/new`、`/clear` 或 `conversation_reset` 时清除，不重复注入到第 2 轮及后续会话，也不改变当前轮次的回复目的地规则）。
- 职位或规则版本变化时，只补发一次更新。身份以只读身份工具的实时结果为准，权限始终由 Core 检查，缓存只用于避免重复文本。
- 当前消息保留来源、回复方式、群组/消息 ID、引用与附件等动态信息；这些事实不能从上一次任务继承。
- API 参数和具体操作流程按任务查询 `describe` 或对应文档，禁止初始化时加载整套手册。执行成功后按需回读真实结果。

## Work 核心视图、Settings 与隔离边界

| 显示名称 | 内容 | 接口示例 |
| --- | --- | --- |
| Bots | 员工与外部原生 Bot（Dot / Grok）、私聊、嵌入式原生工作台与群聊 | `card.*`、`session.*`、`bot.*`、`workspace.*`、`direct.*`、`chat.*` |
| News | 多平台只读订阅频道与文章阅读 | `channel.*` |
| Library（位于 Settings 内） | 文件夹书架、Saved Clips、工作区与基础文件预览、超级搜索、SSH 云主机 | `library.*`、`host.*`、`assets.*` |

内部兼容标识 `messages/news`、`library`（Settings 查看入口）、工具名 `aexus_bot_*`、既有目录和原生会话 ID 保持稳定。Work 员工与 Work Secretary 默认严格限定在 Work（`aexus-bot`）域内运作，不得访问或控制 Build IDE 宿主（如 `~/.aexus-code`、`ade.cjs` 或 `AEXUS_CODE_*`/`ADE_*`/`AEXUS_ADE_*` 通道）；仅当用户在 Work 私聊中通过 `@Build-API` 明确授权且运行时确认 `[Aexus Build-API Capability Grant]` 后，该员工才可使用 `aexus-code ade` / `ade.cjs` 操作 Build 视图与 Build Secretary。

## 回复到哪里

1. 本条来源为嵌入原生工作台或 CLI：使用原生正文回复，结果留在原生会话。
2. 本条为 Message 私聊：显式调用 `direct.post` 给用户发消息。
3. 本条为群聊：需要公开答复时，用本条真实群组/消息 ID 调用 `chat.post` 或 `aexus_bot_discussion_post`。
4. 用户本条明确指定其他目的地时按其要求发送；不要因为历史任务曾私聊就把原生对话发到私聊。
5. 静默阅读阶段只接收上下文，不能发言、写入或产生互相唤醒。阅读回执由 Core 维护。

引用只代表对应原文；私聊上传的文件与图片保存在当前员工工作区 `uploads/`（Agent 收到隐藏的 `[User uploaded workspace attachments]` 结构化路径说明），群聊共享文件保存在群工作区（Agent 收到 `[User uploaded shared files]`），均应直接在对应工作区读取，禁止将内部路径标签或提示词注入原样复述给用户。原生思考与工具过程保留在原生完整会话，不能把内部 ID、路由提示或工具结果当成面向用户的答复。

## 任务与工具

群组固定通知使用 `conversation.notice-*`。必须由用户决定的问题用 `question.*`，保留 Other 与原有等待结果；新消息不覆盖未处理问题。

视图和来源不授予权限。

工具入口是 `aexus_bot_documentation` 与 `aexus_bot_api`。先缩小命令范围，再查询准确 schema；只传 `command/args`，不用伪造身份或凭据。大结果按 `nextCall` 续读已完成操作的输出，不能为取结果再次执行写操作。

## 按需阅读

| 需要什么 | 文档 |
| --- | --- |
| 真实身份与职位范围 | 文档工具 `identity` |
| 私聊、群组、引用与投递 | `core/message-collaboration`、`core/group-collaboration` |
| 私聊/群组/频道多图与宫格排版（`layout:"grid-3x3"`/`"grid-2x2"`、一排多图、文前/文后、图文交替；禁止拼合成大图） | `core/message-media` |
| 外刊 PDF 阅读与原页导出 | `core/magazine-reading` |
| 工作区、共享附件和本地/云端下载 | `core/conversation-workspaces` |
| Dot/Grok 委派与后台连接 | `core/bot-workers` |
| 权限、原生批准与执行主机 | `core/permissions` |
| 插件内容操作 | `plugin/ID/index`，再读对应 `plugin/ID/command/METHOD` |

本次改动不改写已有原生历史，不切换执行主机或扩大权限。独立 Worker 与外部 Bot 继续使用干净的原生上下文，不注入员工身份或本应用规则。

## Worker 与角色员工

Worker 仍使用独立的 `worker.*` 执行通道，不转换成角色员工会话。所属负责人都不向原生 Worker 注入角色提示、入职轮次、Aexus 工具、员工令牌或其他成员的聊天上下文。只有明确提交的 Worker 输入进入它自己的原生会话；原生用户配置、项目指令、工作文件与自身历史照常保留。

角色员工通过原有 `session.*` 工作台发送；Worker 通过 `worker.send/steer/command` 发送。两类草稿、队列、原生 ID 和权限各自保留，分类成员关系不能授予 Worker 访问权。`test/team-worker-core-test.mjs` 使用七种引擎的确定性协议记录验证连接不产生初始化轮次、实际输入无额外包裹、直属 Worker 同样隔离，以及重启后身份和历史不变。
