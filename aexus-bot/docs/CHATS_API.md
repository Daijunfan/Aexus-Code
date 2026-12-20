# Chats 会话和讨论板

使用 `agents view select chats --subpage web` 打开会话。`board` 打开讨论板，Cloud Bots 统一在中间的 Bots 页面管理，可使用 `agents view select messages`。旧的 `--subpage dot-grok` 链接会转到 Bots。Chats 的“全部”、搜索与分类只列出网页会话、网页群组和讨论板。Board 仍可使用已连接的机器人作为成员。资料库入口为 `agents view open settings --setting library`，旧的 `view open library` 链接仍然有效。

## 发送与保存

会话菜单的“从本机移除”只处理本地记录。兼容命令 `agents chats delete ID` 关闭该会话的本地页面并移除本机存档，不会删除网站上的对话或退出登录。

在应用内网页登录后，使用 `chats.create` 创建本地会话，或通过 `chats.remote-sessions` 找到网页中可见的会话并用 `chats.remote-open` 导入。批量导入对应 `chats.remote-open-batch`。直接在内置 Web 视图打开的会话，在加载完成后会自动存入本机。使用 `chats.list`、`chats.history` 和 `chats.search` 查阅本地记录。已上传的附件通过 `chats.attachment-read` 读取。外部链接和未下载的资源仍需联网访问。

```sh
agents chats create --name 事务 --provider-id chatgpt
agents chats send --characters '["CHARACTER_ID"]' --prompt 'PostgreSQL 的谓词锁如何识别写偏斜？' --async
agents chats follow RUN_ID
agents chats protocol-status --provider-id chatgpt
```

同一 Core 按厂商统一排队。每次提交结束后至少间隔 500 毫秒。取消等待和提交失败都不能提前放行后续请求。网页提示登录、验证、限流或提交结果未知时，先检查原网页，再决定是否重新发送。应用不会从其他浏览器复制凭据。

## 分组与权限

`chats.group-save` 管理成员，`chats.group-send` 使用群组独立的会话。使用 `chats.board-save` 配置讨论板，`chats.board-send` 广播消息，`chats.board-history` 查询历史，`chats.board-turn-save` 保存轮次选择和引用。操作前通过 `agents api describe COMMAND` 确认参数。

单聊授权使用 `chats.access`，讨论板授权使用 `chats.board-access`。两者独立。员工仅在已授权的范围内访问或发起请求。对单聊和讨论板分别使用 `chats.request` 和 `chats.board-request`，同一请求重用 clientRequestId 可避免重复提交。

### 快速建组广播（`chats.board-quick-send`）

用户或 Secretary 可通过 `chats.board-quick-send`（`agents chats board-quick-send`）按 `slots` 一键创建对应服务与模式的全新会话，自动挂载到新建或指定 Board 并立即广播消息，普通员工无权调用。可选模式目录与同厂商节流参数可通过 `chats.provider-modes`（`agents chats provider-modes [--provider-id ID]`）查询。同一厂商的并发提交严格保持至少 500 毫秒（`510 ms ± 10 ms`）的发送间隔，不同厂商之间并行发出。

```sh
agents chats board-quick-send \
  --board-name '架构评审板' \
  --slots '[{"providerId":"gemini","mode":"chat","count":2},{"providerId":"gemini","mode":"work","count":2},{"providerId":"grok","mode":"builder","count":2}]' \
  --prompt '对比五地域共识法定人数的持久性与尾延迟。' \
  --skill-ids '["arch-review"]'
```

支持 `--board-id`（向已有 Board 追加或通过 `--replace-targets true` 替换成员）、`--board-name`、`--slots`、`--prompt`、`--attachments`、`--skill-ids`、`--replace-targets`、`--include-existing`、`--use-prefix` 与 `--async`。

## 本地可复用技能（@Skills）

本地 `@Skills` 提供跨网页会话、讨论板与 Cloud Bots 复用的指令片段，包含 `chats.skill-list`、`chats.skill-get`、`chats.skill-save` 和 `chats.skill-delete` 四个命令：

```sh
agents chats skill-list --query 架构 --category engineering
agents chats skill-get arch-review
agents chats skill-save --slug arch-review --name '架构评审' --instructions '重点核查尾延迟、故障隔离与运维复杂度。' --icon shield --accent violet --pinned true
agents chats skill-delete arch-review
```

用户与 Secretary 拥有完整的增删改权限（`chats.skill-save`、`chats.skill-delete`）；普通员工仅可读取（`chats.skill-list`、`chats.skill-get`），并在已获授权的 `chats.request` 或 `chats.board-request` 中通过 `--skill-ids` 引用。发送时技能指令仅在底层打包进发往远端的 `wirePrompt`，界面与历史轮次保留干净的原提问文本和技能徽章；从网页重新导入带技能标记的历史记录时也会自动还原。

## Board 引擎

一个 Board 保存一份引擎配置。用户与 Secretary 可在 Board 顶栏的闪电按钮或 CLI 编辑同一份规则。引擎在 Core 内运行，不需要 Secretary 常驻。先通过 `agents chats board-list` 找到 Board，再用 `agents chats board-get "$B"` 核对成员、静音、前缀和新建方案。用 `agents api describe chats.board-engine-save` 查看完整输入 schema。

### Secretary 的操作示例

以下示例仅适用于尚未配置引擎的 Board。已有引擎必须先读回最新的 `spec` 与 `revision`，保留其他规则后再整体保存。预览不会创建会话、发送消息或登记定时任务。下列 JSON 也可直接粘贴进引擎面板。

```json
{
  "enabled": false,
  "rules": [
    {
      "id": "cores",
      "trigger": {"kind": "manual"},
      "steps": [
        {"template": "比较 {{n}} 核下工作窃取与全局队列的调度开销。", "start": 4, "step": 4, "count": 3}
      ]
    },
    {
      "id": "review",
      "trigger": {"kind": "signal", "name": "build.ready"},
      "steps": [
        {"template": "分析 {{input}} 的缓存局部性。"},
        {"template": "为以下结论设计对照实验。\n{{previous}}", "when": {"field": "previous", "op": "contains", "value": "缓存"}}
      ]
    }
  ]
}
```

将配置存为当前目录的 `board-engine.json`，源码示例位于 `docs/examples/board-engine.json`。先校验并保存。

```sh
B='替换成真实 Board ID'
agents chats board-engine-get "$B" --json
agents chats board-engine-preview "$B" --spec @board-engine.json --rule cores --json
agents chats board-engine-save "$B" --spec @board-engine.json --expected-revision 0 --json
```

确认目标和费用后才启用。下面两条触发命令会分别执行一次编号任务和一次事件任务。相同逻辑请求重试时沿用原 ID，新任务换新 ID。实际版本号取上一步返回的 revision。

```sh
agents chats board-engine-enable "$B" --enabled true --expected-revision 1 --json
agents chats board-engine-run "$B" --rule cores --request-id cores-001 --expected-revision 2 --json
agents chats board-engine-emit "$B" --event build.ready --event-id build-281 --input 'LLVM 新增的向量化优化' --json
agents chats board-engine-history "$B" --limit 20 --json
```

用 `board-engine-history "$B" --run-id ID` 查看状态、错误和 turnIds，再用 `agents chats board-turn "$B" --turn-id TURN_ID` 查看原始回复。以下命令按需单独使用。

```sh
agents chats board-engine-stop "$B" --run-id RUN_ID
agents chats board-engine-stop "$B"
agents chats board-engine-enable "$B" --enabled false --expected-revision 2
agents chats board-engine-delete "$B" --expected-revision 3
```

停止只取消指定运行或全部在途任务。停用同时撤销下次触发。已经提交的消息无法收回。删除引擎会移除规则和回执，保留 Board 和聊天历史。

### 触发条件

| trigger 示例 | 触发方式与输入 |
| --- | --- |
| `{"kind":"manual"}` | 仅手动。run 也可以手动执行其他已启用规则一次。 |
| `{"kind":"signal","name":"build.ready"}` | 由 emit 触发同名规则。input 为提交的文本。 |
| `{"kind":"board.completed"}` | 本板普通轮次所有成员成功回复后触发。input 是原问题，previous 是合并回复。引擎轮次与员工委托不会自触发。 |
| `{"kind":"channel.posted","channelId":"频道 ID"}` | 指定频道新增帖子。input 是标题，eventId 是帖子 ID。历史、编辑和重复入库不触发。 |
| `{"kind":"once","at":"2030-02-10T09:00:00+08:00"}` | 指定时间一次。定时任务的 input 和 eventId 为计划时间。 |
| `{"kind":"interval","everySeconds":3600,"anchor":"2030-02-10T01:00:00Z"}` | 从锚点起固定间隔，正在执行时跳过重叠周期。 |
| `{"kind":"daily","time":"17:40","timezone":"Asia/Shanghai"}` | 每天一次。多个时段各写一条规则。 |
| `{"kind":"weekly","time":"08:00","timezone":"Asia/Shanghai","days":[1,3,5]}` | 每周一、三、五。周一至周日用 1 至 7。 |
| `{"kind":"monthly","time":"18:00","timezone":"Asia/Shanghai","day":"last"}` | 月末或指定 1 至 31 日，不存在的日期跳过。 |

### 每轮定制

- 规则包含唯一 `id`、`trigger` 和有序 `steps`。ID 或事件名以英文字母或数字开头，允许点、下划线和连字符，最多 64 字符。可设 `enabled:false`、`maxRuns`、`until`（带时区的 ISO 时间）、`cooldownSeconds`。整体替换配置重置运行计数，停用后再启用保留计数。保存 enabled 为 true 的配置会立即开始监听事件和时间。
- 步骤含 `template`。数字从 start 开始，每轮增加 step，重复 count 次，默认均为 1。也可单独用 `"values":["L1","L2","L3"]` 依次代入。每一步可写不同模板、目标、技能 ID 列表 `skillIds` 和 `usePrefix:false`。每轮发送前等待 `delaySeconds` 秒，默认首轮 0 秒，其后 3 秒。
- `{{n}}` 为当前数值或列表项，`{{i}}` 为步骤内序号，`{{total}}` 为本步骤总轮数，`{{step}}` 为步骤号，`{{run}}` 为该规则运行序号，均从 1 计数。`{{board}}`、`{{input}}`、`{{eventId}}` 和 `{{previous}}` 对应板名、输入、事件或请求 ID、上轮各成员的纯文本回复（合计最多 40000 字符）。只替换一遍，不执行代码。
- 可选 `when` 在每次发送前判断。field 可选 input、previous、n、i、run，op 可选 equals、startsWith、contains、notContains，value 为字符串。条件不成立跳过本轮，保留上一轮回复。预览中 runtime 表示还需等待实际回复。
- 默认跟随 Board。指定 `"targetKeys":["web:会话ID","bot:会话ID"]` 时仅发送给未静音的本板成员。`fresh:false` 延续当前成员，`fresh:true` 按本板方案新建。也可直接提供 `"slots":[{"providerId":"chatgpt","effort":"Extra High","count":1}]`。新建会替换本板当前卡片，保留以往历史，不能同时指定 targetKeys。
- 每板最多 32 条规则，每次最多 20 条投递（轮数乘接收者后累计，含条件分支）。每板串行，最多 20 个在途任务。所有网页提交遵守厂商统一间隔。发出后等全员回复才继续，出错或超时会停用引擎，先核对历史再决定是否恢复。
- Core 需运行且对应网页或机器人可用。重启不会重发中断的任务，逾期超过 60 秒不补发。最近 100 条回执按规则、触发类型和事件 ID 去重。手动运行和具名事件使用相同 ID 但输入不同会报错。

## 工作流与提示词

在 Chats 的“新建”菜单打开“工作流与提示词”。输入框中的 @ 可以插入提示词、打开工作流预览和选择当前网页的应用。网页只显示账号已提供的应用，缓存候选在发送时重新核验。普通批量发送仍使用当前会话。

工作流按变量顺序展开，每个值依次发送到所选服务。每条消息都新建会话。`{{n}}` 取编号或自定义列表值，`{{i}}` 是从 1 开始的位置，`{{total}}` 是变量值总数。列表 `values` 非空时替代 `start`、`step` 和 `count`。模板内容不会作为脚本执行。总会话数上限为 20。每条回复后等待 3 至 3600 秒，默认 8 秒。

以下命令仅预览和保存，不提交网页消息。

```sh
spec='{"kind":"workflow","name":"并发性能","providers":["grok"],"template":"{{n}} 个线程竞争一把锁时，吞吐量如何变化？","start":4,"step":4,"count":3,"delaySeconds":8}'
agents chats workflow-preview --spec "$spec"
agents chats workflow-save --spec "$spec"
agents chats workflow-save --spec '{"kind":"prompt","name":"隔离级别","template":"MVCC 下的写偏斜是如何产生的？"}'
agents chats workflow-list
```

确认预览后执行 `agents chats workflow-run ID --expected-revision N`。使用 `agents chats workflow-list` 查看本次进度与每个新会话的 ID。`agents chats workflow-stop RUN_ID` 取消剩余发送，已在网页提交的消息无法撤回。`agents chats workflow-delete ID --expected-revision N` 只移除保存的条目。

### 按服务选择模式和应用

在工作流中选中多个服务后，每个服务都有独立的模式选项。支持网页应用的服务还显示「@ 应用」。首次使用时点击该服务的「同步网页」，再选择需要的应用。预览会逐条列出服务、模式、应用和展开后的问题。移除服务也会从编辑中的工作流移除其选项。选择「提示词」只保存文本。

下例仅预览。每个编号先发给 Grok，再发给 ChatGPT。只有 Grok 使用两个应用，只有 ChatGPT 使用深度研究。

```sh
spec='{"kind":"workflow","name":"并发对比","template":"对比 {{n}} 核机器上的线程调度策略。","providers":["grok","chatgpt"],"start":4,"step":4,"count":2,"delaySeconds":8,"perProvider":{"grok":{"connectors":["djf-mac","djf-GPU"]},"chatgpt":{"mode":"deep_research"}}}'
agents chats workflow-preview --spec "$spec"
```

`perProvider` 可省略，键只能来自 `providers`。每项可选 `mode` 和至多 6 个不同的 `connectors`。模式可通过 `agents chats provider-modes --provider-id grok` 查询。应用目录可通过 `agents chats connectors --provider-id grok --refresh` 显式同步。预览与保存不会访问网站。运行前先检查本地目录。提交时若当前网页找不到应用或无法确认选中，本批立即停止。应用仅附加在对应步骤的新问题中，不会成为后续单聊默认开关。会话中的选中回执不代表远端工具已执行。

## 网页连接器与研究计划

`agents chats connectors --provider-id grok --refresh` 读取网页可选应用，不发送消息。单聊可用 `agents chats composer-options ID --trigger @ --refresh` 刷新菜单，使用 `agents chats connector-toggle ID djf-mac --enabled true` 保存选择。网页绑定需在服务商的账号设置中完成。缓存和应用选中回执都不证明插件本身能执行操作。

启用深度研究并发送后，应用只在本轮研究计划出现时尝试确认一次。自动确认与问题提交共用同一个厂商队列。需要用户补充信息、登录、支付、订阅或授权时请检查原网页。没有启用深度研究时，计划可使用 `agents chats confirm-research ID` 手动确认。

## 网页切换与恢复

打开本地记录不主动加载网页模型列表。展开选项、同步应用或发送时才访问对应页面。Grok Builder 和 Gemini Work 需要当前网页提供可核验的模式控件。首次发送时确认网页选中状态，后续消息沿用该模式，切回 Chat 后再提交。页面未确认时本条不会发出。

生成期间切换到内置网页沿用当前页面。整页重载后，应用会等待会话记录加载并核对原会话地址和最近一次提问，只恢复读取。会话不符或无法确认时保留已收到的文字并停止，用户可检查原网页。纯附件消息没有可比对的提问文本，不自动接续。

在网页按钮可用之前取消可中止待提交的消息。已提交的提问无法撤回。群发中取消某个等待中的会话不影响其他会话的顺序，保留同厂商最小发送间隔。

## 图片预览与本地附件

网页提供了可读取的生成中图片时，Chats 会显示预览。进度百分比来自网页的进度条，没有进度值时只显示生成状态。预览不会作为最终图片保存。

网页返回的内嵌 PNG、JPEG、GIF、WebP 和 AVIF 图片会按文件头识别并写入 `APP_HOME/chats-web/attachments`。同一份内容在本机重复导入时复用文件。原始字节可读取时直接保存，网页只提供可导出的显示版本时保留显示版本。受网站限制、无法从页面读取的图片链接仍可能需要联网。

使用 `agents chats history ID` 查看指定轮次的 `replyDocuments`。其中 `attachment.isImage` 标识图片。`agents chats attachment-read ID --round-id ROUND_ID --attachment-id ATTACHMENT_ID` 按原会话授权分块读取。回复图片与提问时上传的 `attachments` 独立，不会在重试时作为新问题的输入附件发回网站。

## 回复文档

在支持的 Grok 回复中，点击文件名可在会话内保存并预览，右侧下载按钮可另存原文件。首次保存需要当前网页提供能核对的文件卡和正常下载入口。应用依次核对原会话、问题、文件名和下载内容，多次点击同一文档只保留一个副本。保存操作不提交新问题。之后从本地附件读取。

```sh
agents chats history CHARACTER_ID
agents chats reply-document CHARACTER_ID --round-id ROUND_ID --file-id FILE_ID
agents chats attachment-read CHARACTER_ID --round-id ROUND_ID --attachment-id ATTACHMENT_ID
```

文件 ID 取自对应轮次的 `replyDocuments[].id`，最后一个命令使用另一个值，即上一步返回的附件 ID。单文件上限 20 MiB。PDF 支持按页查看和缩放，DOCX、PPTX 提供文字预览，XLSX 展示每个工作表前 200 行、前 24 列的可读取值。预览不执行公式。完整格式、图片和图表以下载的原文件为准。
