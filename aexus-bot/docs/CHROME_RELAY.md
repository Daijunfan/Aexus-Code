# Chrome 中转协议

桌面端、Web 和 `agents` 都调用经过授权的 Core API。Core 使用本机 WebSocket 将操作交给 Aexus Bot Chats Relay。Chrome 扩展通过当前用户资料里已登录的官方网页访问服务商。需要登录或人工验证时，先在 Chrome 完成该步骤。

## 使用 CLI

```sh
agents chats status --probe --json
agents chats chrome-sessions chatgpt --refresh --query '项目' --limit 20 --json
agents chats chrome-history chatgpt --url "$SESSION_URL" --limit 30 --json
agents chats chrome-open chatgpt --url "$SESSION_URL" --title '项目' --json
agents chats history "$CHAT_ID" --limit 30 --json
agents chats send --characters "[\"$CHAT_ID\"]" --prompt '整理刚才的结论' --async --json
agents chats follow "$RUN_ID" --json
agents chats stop --run-id "$RUN_ID" --json
agents chats composer-options "$CHAT_ID" --trigger '@' --refresh --json
agents chats composer-options "$CHAT_ID" --trigger '@' --query 'calendar' --json
```

- `chrome-sessions` 从服务商网页已加载的侧栏条目中检索，`nextOffset` 用于下一页。`--refresh` 重新读取当前浏览器内容。
- `chrome-history` 接受会话地址、唯一的侧栏标题，或已绑定且属于该服务商的 Aexus 角色 ID。返回浏览器当前可读取的消息，按对话顺序排列。`nextBefore` 可作为 `--before` 向前翻页。目录或消息若被网站折叠、归档或尚未加载，返回范围以网页实际呈现为准。
- `chrome-open` 导入并关联会话。成功核实网页及消息后才保存。需要给员工使用时，通过 `chats.access` 单独授权，员工用 `chats.request` 与 `chats.request-status` 管理自己的发送请求。
- 模型、原生应用和技能、附件与取消使用现有 `chats.models`、`chats.composer-options`、`chats.attachment-upload` 和 `chats.stop`。Dot/Grok 的目录和管理使用 `bot.*`，聊天与附件沿用 `direct.*`、`chat.*`、`conversation.*`。用 `agents bot refresh BOT_ID --json` 读取一个会话的最新网页历史。
- `chats.composer-options` 与 `bot.composer-options` 默认只读本地目录。用 `--refresh` 或菜单中的「从 Chrome 刷新」更新目录。发送时由 Chrome 应用已选工具并确认网页已接受该选择。

## 中转边界

协议版本、命令、超时和操作目录集中在 `resources/chrome-extension/relay-protocol.json`。Chrome 扩展建立 WebSocket 后发出 `hello`，包含扩展版本、`protocolVersion`、实际运行的 Worker 实现版本和可用能力。Core 发出的请求带 `id`、`method`、`params` 和协议版本。扩展响应回传同一个 `id`，包含 `ok` 及 `result` 或结构化 `error`。会话断开时拒绝挂起请求。已经点击网页发送且送达不明确的消息不会自动重放。

`tabOp` 通过目录中的操作管理 Web AI 网页，`botPage` 处理 Dot/Grok 的浏览器目录及会话。扩展只处理自己的受管标签。连接或重连不会访问各服务商。用户明确要求刷新服务商状态时，Core 按顺序检查并释放临时标签。各会话使用独立标签。并发操作需要激活另一标签时，中继为正在操作或生成的会话保留活动标签，将争用焦点的中继标签临时放入另一最小化窗口。安排标签位置后，各网页并行准备附件、提交和接收回执。在网页提交前停止会取消本次操作并换掉受管标签，原回合仍可恢复为 Chats 草稿。操作和观察都结束后，其他标签归回主中转窗口。Dot/Grok 的后台监听仅从已经打开的中转标签读取，标签关闭后结束监听。

桌面应用启动、解锁及休眠恢复时，Core 在后台连接已经启用中继的 Chrome 资料。Chats 先显示本地记录。打开模型、思考或工具菜单时，才读取需要的网页控件。Perplexity 和 AI Studio 的既有对话仍可查看。

Chrome 扩展按会话标签读取并应用模型、思考档位和工具。同一会话仍按顺序执行，其他会话可继续读取或发送。切回正在读取选项的会话时会接着等待原请求，界面使用静态提示。如果网页已有当前模型但选项列表尚未出现，再次打开菜单可重新读取。

「网页历史」可从 Chrome 目录选择会话，也可粘贴所属厂商的会话链接。链接已关联本地单聊时，直接打开该单聊。导入后在 Chats 显示对应会话，原来会话的草稿仍可继续编辑。

Board 广播、群聊、单聊和确认研究计划共享 Core 的厂商发送队列。同一厂商上一次网页提交操作结束后，下一次提交至少等待随机抽取的 300–700 毫秒。首条消息可立即提交，回复继续并行接收。ChatGPT 与 Dot、Grok 与 Grok Bot 分别共用间隔，Claude Code 网页入口按 Claude 归组。不同厂商独立计时。Gemini 在当前编辑器所属的输入区查找发送按钮。两个尚无网页会话链接的 Gemini 对话共用同一个新建草稿入口，普通对话会等上一条新会话取得独立链接并结束生成，再使用自己的空白输入框。研究任务取得独立链接后即可继续排队的对话。已有独立链接的会话仍可并行。

扩展在发送前订阅当前标签页的回复变化，按顺序推送正文追加、修订和生成状态。Gemini 网页显示匹配的新提问后即可接收正文，独立会话地址随后写入相同回合。新会话只复用仍停在服务首页的预热标签，查阅过网页历史的标签需保持独立。网页已排版的数学公式保留其 TeX 语义，在 Chats 中渲染一次。Core 在长时间无变化时读取当前网页确认状态。重连的 `chats.follow` 快照保留每个活跃回复的最新正文，实时订阅仍接收后续更新。豆包纯文本通过当前会话的发送按钮提交一次，随后观察网页回复。

Dot/Grok 发送确认后会立即读取原有标签上的最新回复，生成期间按同一消息 ID 持续更新正文，结束后恢复低频监听。Dot 按整条消息读取正文，时间戳单独保留，正文中的代码和粗体保留格式。空白占位不会创建新消息，正文追加不会重复触发新消息事件。

浏览器网页无法成为中转连接。生产中转只监听本机，旧扩展重连时先尝试重载，再向客户端报告实际协议状态。若仍提示不兼容，可在 `chrome://extensions` 中重载 Aexus Bot Chats Relay。

## 本机 Copilot 工作台

Claude 工作台会话沿用网页的发送按钮和当前账号。扩展在这条工作台会话里识别新用户消息的 ID、账号和模型，订阅网页自带的生成事件流。Core 等待原生流的更新，正文和工作台显示的思考摘要分别流式显示。连接中断时只重新订阅同一个生成编号，保留已显示的正文与摘要，直到补发的内容追上进度。收到终止事件后，再读取工作台保存的正文或错误。导入既有对话时，从该对话本身读取账号、思考摘要和每条消息的来源，并保留原始时间。选择账号及粘贴图片时，界面展示该账号公布的图片连接状态。工作台支持在发送时尝试恢复连接。

在 Chats 回复中点击 Grok 或 Claude 工作台生成的 Word、Excel、PowerPoint 或 PDF 文件，Core 使用原回复对应的网页下载入口保存文档。成功保存后可从同一回合重新读取。CLI 使用 `chats.reply-document` 保存，使用 `chats.attachment-read` 读取文件内容。

## 深度研究

选择深度研究后，计划生成、等待补充和报告正文会分别显示。Gemini 若长时间停留在计划动画，Core 会低频打开同一条已提交的网页会话，核对最后的提问和已经稳定的回复。回读不会再次发送消息。提供方如果只返回一段说明，Chats 会原样显示。已确认收件但未拿到完整回复时，可在该轮打开原网页对话。再次查看会话或最近一轮 Board 广播时，Core 会低频核对已关联的 Gemini 网页。只有原问题和此前已确认的对话都匹配、且网页回答已经稳定时，才补入原来的回合。此操作保留本地附件、历史 ID 和访问授权。

ChatGPT 的新版输入框在正文内保留创建图像或深度研究的工具标签。中继在发送前核实标签仍在。深度研究的正文也可出现在原回合的独立报告卡片中。中继读取该回合的报告，报告要求补充的信息会作为追问显示，可从原会话继续回答。

## Board 广播记录

Board 支持粘贴图片或用附件按钮选择图片。图片跟随当前看板草稿保存，发送后跟随原回合保留。Web AI 成员共用同一份 Core 暂存附件；Cloud Bot 成员通过 `chats.attachment-to-bot` 把附件复制到目标会话，再走原有发送队列。对单张卡片重试时使用该回合的图片。Mac 无障碍文本通道会报告不支持附件。

Board 在当前客户端保存讨论记录和各板草稿。每个 Web AI 卡片跟随发送回执中的 runId 和 roundId；重连后通过 `chats.follow` 和 `chats.round` 恢复原轮次。Cloud Bots 卡片使用 `chat.send` 返回的消息 ID 匹配其后的回复和附件。刷新页面、切换讨论板和查看历史均不会重新发送广播。停止网页不支持中断的 Bot 时，卡片提示已停止跟随，网页仍可能继续生成。

## Mac 无障碍中转

在 macOS 打开一个 ChatGPT 单聊，点「网页交互方式」选择 AX 或 Chrome 扩展。AX 通过系统无障碍权限读取 Chrome 当前选中的网页，包括文本输入和生成的正文。继续会话时选择该会话的标签，首次发送时选择一个空白的 ChatGPT 页面。AX 按定位并绑定页面、填入并核对文字、调用发送、核实用户消息、流式读取回复的顺序执行。标签变化或发送无法确认时，该次请求停止。

「网页交互方式」显示最近一次同服务商、同方式和同新旧会话类型的阶段耗时。样本只记录方式、服务商、时间和更新次数。用同一提示与模型在两条同类会话中分别发送，可比较发送确认、首段回复和总耗时。
