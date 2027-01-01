# Aexus Code 1.3.32 · 项目、会话与全局秘书

工作台使用统一的 IDE 布局。右栏有三个入口，切换时保留编辑器标签、终端和两侧栏宽度。

- 左栏首次单击项目只选中，再次单击展开或收起。右键项目选择 **Show Files** 或 **Show Sessions**，各项目独立保存。移除项目会保留磁盘文件和会话历史。
- 右栏第一个入口显示项目图标和名称，悬停查看路径。只有选中该页时，点击左栏才会更新右栏的项目。使用 **Add Session** 或 **New Session** 添加或新建会话。
- 右侧的 **All projects** 汇总各项目的会话，切换左侧项目不会筛选这里的内容。单击会话在主区打开，列表留在右栏。主机选择器和搜索框可以缩小范围。
- 右侧的 **Secretary** 是全局秘书，只有它在右栏内对话。通过标题栏的引擎按钮切换引擎，每种引擎各自保留对话。加号可开始新的秘书对话。可以直接说「在前端项目新建 Codex 会话，请它检查最近的构建错误，等它答复后把结论告诉我」。
- IDE 右栏显示当前文件夹的会话。单击会话在主区打开，重复点击会回到原标签。悬停时从左到右依次是改名和置顶，已置顶的会话可取消置顶。

## 原插件会话

同一引擎的不同会话在主区分别打开标签。再次打开同一会话会回到已有标签。新建 Antigravity 会话时，标签从所选项目的空白页开始，并单独记住自己的会话。多项目工作区内，插件切换到已收录的目录时只切换项目，选择尚未收录的本地目录时会把它加入工作区。手动打开文件夹和显式指定新窗口仍沿用 VS Code 的行为。

普通会话交给相应的 VS Code 插件。正常启动会从默认 VS Code 配置中补齐缺失的引擎插件，或同步更新的版本。Aexus Code 已安装的新版插件和本地自动更新偏好会保留。扩展的发送、消息渲染、快捷键、附件、权限与登录均由插件处理。Secretary 保留 Aexus Code 自己的右栏界面。

SSH 会话在当前窗口的主编辑区打开。不同会话各用一个标签，同一主机共享 SSH 连接。切换右栏页面时，远端标签保留页面和连接。关闭该主机的最后一个会话标签后释放连接。远端需在 `~/.aexus-code-server/bin/<桌面版本号>` 安装对应版本的 Aexus Web 服务和目标平台的插件。连接失败或缺少远端插件时会提示原因。仅提供侧栏且不接受会话 ID 的插件，仍需在插件的历史列表里选择具体对话。

Claude Code 的旧 SDK 会话可通过原生插件的 `claudeCode.claudeProcessWrapper` 设置显示。macOS 和 Linux 上使用 `/usr/bin/env` 时仍由原生插件自带的 Claude 程序执行。

Codex、Claude Code、Antigravity、OpenCode UI 使用插件提供的会话入口。Antigravity 复用一个主区面板。Cline、Kilo、Pi、DeepSeek Harness 复用插件面板，这些版本未公开按本地 ID 打开指定会话的入口，需在插件历史中选择。新会话由插件创建，若尚未加入项目树，可在发送第一条消息并保存后从顶部加号导入。

打开 Codex 会话时，若当前用户临时目录中的剪贴板 PNG 已失效，Aexus 会校验用户消息里的原路径和对应截图数据，匹配后在原临时路径补回缺失文件。已有文件和原始会话记录保持不变。没有保存图片字节的历史无法还原。

下面的对话、任务进度、计费和默认权限说明适用于 Secretary 及 Aexus 自有远程会话。普通本机插件窗口以插件自己的功能与设置为准。

## 会话改名

在当前项目的会话列表点铅笔，也可以从全部项目的更多菜单中改名。秘书对话可在右栏的历史列表点铅笔。输入名字后按 Enter 保存。改名会写入原引擎的会话记录，保留消息和原生 ID。已打开的官方窗口可能需要刷新列表或重新打开会话。

如果原生记录尚未建立，名称会先保存在草稿中。首次回复完成后，Aexus Code 会向引擎写入并确认标题。CLI 返回的 `titlePending` 为 `true` 表示尚未同步。若官方客户端正独占该会话，请等它释放后重试。旧版本地别名不会批量写入官方软件，重新编辑并按 Enter 即可同步。

## 图文消息

在会话输入框粘贴截图，可以直接发送图片或补充文字。图片排在正文上方，点击缩略图查看原图。导入或重新打开会话时，优先显示历史记录中保存的图片。只有路径的图片需要原文件仍然存在。Cline 旧版 ACP 只读文本时，图片会另附可供它读取的文件路径。原始记录保持不变。聊天字号可在设置中搜索 `chat.fontSize` 调整。

## 会话任务进度

Codex 只在引擎提供目标或计划时显示对应内容。点计划下方的完成计数可以展开或收起编号清单。已完成的步骤显示删除线。单独的目标不会附带计时行。

Antigravity 在输入框上方显示任务清单、当前焦点和计时。点焦点行可折叠或展开清单。四个点交替变亮表示正在执行，挂起时停止动画，任务结束后收起。启用系统减少动态效果时，进度以静态图标显示。

本机 Antigravity 会话从原生记录恢复步骤、焦点及后台任务事件。连续工作期间切换焦点文字不会重置计时。Codex 会话支持引擎发出的计划与活跃目标，ACP 会话支持原生计划。引擎没有提供计划时，不会根据正文猜测清单。外部会话仍由原客户端控制。

## 思考强度与套餐余量

选择思考档位后，会话按模型记住选择。切换到低上限模型时会使用该模型支持的档位，切换回来会恢复原来的档位。没有手动选择的历史会话会优先使用原生记录中的模型与思考强度。Antigravity 的 `Auto (High)` 表示当前由引擎自动选择 High。`Fixed` 表示模型不支持选档。

Codex 和 Antigravity 在输入框下方显示当前模型组的套餐余量。5h 和 7d 分别表示 5 小时和每周剩余比例。空间很窄时只显示剩余比例最低的周期。点击查看各窗口、模型组和服务方提供的本地重置时间，也可手动刷新。无法确定模型组时，点仪表图标查看详情。右侧美元金额按 API 单价计算，点金额查看精确费用。`Cost —` 表示缺少计费数据。

命令 `aexus-code ade session quota "$session"` 可读取对应会话所在主机的套餐数据。加 `--refresh` 可立即重新查询。相关接口为 [Codex App Server](https://developers.openai.com/codex/app-server/) 和 [Antigravity CLI](https://antigravity.google/docs/cli/commands/usage/)。

## 聚焦项目

右键点击资源管理器的项目文件夹，选择 **Focus**。点击左箭头返回全部项目。

## 项目图标

默认图标跟随本机或 SSH 主机的操作系统。在右栏右键点击当前项目标题，选择 **选择项目图标…**。设置后可更换图片或选择 **恢复默认图标**。本机配置仅保存静态缩略图，移动原图不影响显示。图片按完整项目地址区分，修改显示名称会保留图标。

秘书和 CLI 可以查询、设置或恢复图标。同名项目请用完整路径或项目 URI。

```sh
aexus-code ade project icon .
aexus-code ade project icon . "$HOME/Pictures/logo.png"
aexus-code ade project icon . --reset
```

## 对话与秘书

- 在 Code、Nexus 或 Insight 按 **⌘J**（Windows、Linux 用 **Ctrl+J**）展开或收起当前视图的秘书右栏。切换视图时，三个右栏分别保留自己的开合状态。快捷键只在应用内生效。
- Code 和 Nexus 的 **Secretary** 按钮在右上角。两边分别保留对话和草稿，更新前的秘书历史仍在 Code 中。通过引擎名称切换引擎，点时钟搜索和恢复对话，点加号另开一条。
- Insight 的 **Secretary** 入口在页面最右边。点它或按 **F1** 运行 **Aexus: Open Secretary**。新闻秘书随当前页面和频道工作，打开文章后也能使用。
- 右键点击左栏或右栏中的会话，选择 **Ask Secretary About This Session…**，会在秘书输入框附上可移除的会话引用。可以补充任务，确认后再发送。
- 消息开头输入 `/` 查看当前引擎可用的命令。输入 `@` 搜索项目文件，输入 `@session:` 或 `#session:` 选择其他会话。会话引用只传标题和 URI，读取内容或传话需要另行执行。
- 回答生成时按 Enter 逐条排队。Codex 会在输入框上方显示队列，点某一行的 **Steer** 可以将该条补充到当前任务，也可用 ⌥Enter 直接补充。其他消息保持排队。点文字展开、点 **…** 编辑、点 **×** 移除。其他引擎依各自能力使用优先队列。

## 左栏的会话树

右键项目选择 **Show Sessions** 后，已有整理记录的项目沿用原有层级，未整理的项目显示已有会话。单击有子会话的条目可展开或折叠，双击会话名在主区打开。右键会话可打开、询问秘书或从项目树移除。移除只影响左栏，原会话可用 CLI 的 `session import` 重新加入。右键项目选择 **Show Files** 恢复文件树。

层级只表示显示位置。整理时不会发送消息、共享上下文、改变提示词或分配任务。删除上层会话后，它直接包含的会话会回到项目顶层，其各自的下层结构保留。

可以直接让秘书「列出已分组的会话，把接口测试移到版本验收下面，然后折叠版本验收」。CLI 使用完整会话 URI，`tree` 会返回按显示顺序排列的会话及其 `visualParent`、`depth`、`childCount` 和 `collapsed`，包含已折叠的分支。加上 `--nested` 只查看有层级关系的会话。下面的变量分别代表同一项目中的会话 URI。

```sh
aexus-code ade session importable .
aexus-code ade session import "$session"
aexus-code ade session remove "$session"
aexus-code ade session rename "$session" "发布复核"
aexus-code ade session tree --nested
aexus-code ade session tree .
aexus-code ade session children "$parent"
aexus-code ade session nest "$child" "$parent"
aexus-code ade session create-child "$parent" codex '接口测试'
aexus-code ade session move "$child" "$sibling" before
aexus-code ade session collapse "$parent"
aexus-code ade session expand "$parent"
aexus-code ade session unnest "$child"
```

## 右下角费用

角标显示该会话从启用新版记账后累计的美元金额。点击查看上一轮的模型、费率、输入、输出、缓存和今日合计。切换模型时，之前的费用保留原价。按各模型的公开标准文本 API 价格折算，不含订阅费、搜索和其他工具调用费、税费或特殊服务等级。引擎有返回实际模型时以返回值为准。模型厂商没有提供逐次用量时只能按已获得的整轮数据计算。

- `~` 表示有估算用量，`—` 表示缺少用量或价格，`+` 表示只合计了能确定的部分。
- 网关自定义名称无法唯一对应公开型号时，可以在用户设置 `aexus.ade.finOps.modelPricingOverrides` 中为该名称配置 `officialModel`。例如仅当网关确认把某别名固定路由到 GPT‑6.3 Astra 时，才可把该别名的 `officialModel` 填为 `gpt-6.3-astra`。配置只影响之后的请求。
- 秘书和命令行可用 `aexus-code ade billing today` 与 `aexus-code ade billing session "$session"` 查询完整精度的金额与未计价轮数。

## 默认权限

默认启用自主模式。新建和恢复的会话按各引擎支持的最高自动执行权限发送请求。例如 Codex 使用 Never Ask 和 Full Access，Claude 使用 Bypass Permissions。手动选择的权限、只读模式和引擎自身限制仍然有效。可以通过状态栏的自主模式开关切换默认值。

## 主页面

编辑区右上角的图层下拉菜单可以新建、切换、重命名、排序和关闭主页面。每页保留自己的标签与分栏。用「将当前标签移到」移动单个标签，或用「按项目移到新页面」把当前页同一项目的会话放在一起。移走最后一个标签后仍可切回空页。

在 All projects 中右键自定义分类，选择「全部在新主页面打开」。新页面按当时的分类成员创建，之后修改分类不会关闭已打开的标签。点击标签时才加载插件。多个页面引用同一会话时，切换会复用已打开的编辑器。

秘书可通过同一套命令管理页面。以下是常用命令。

```sh
aexus-code ade page list
aexus-code ade page new "发布"
aexus-code ade page switch "发布"
aexus-code ade page rename "发布" "验收"
aexus-code ade category open "待复核"
aexus-code ade page move "验收"
aexus-code ade page reorder "验收" "待复核"
aexus-code ade page project .
aexus-code ade page close "待复核" --yes
```

## 右栏的状态与排序

| 状态 | 含义 |
| --- | --- |
| All · 全部 | 所选主机和搜索范围内的全部会话 |
| Running · 运行中 | 最近有模型输出、推理或工具进展，或引擎明确报告仍在执行。已注册且尚未到期的 Antigravity 自动唤醒定时器计入此栏 |
| Idle · 空闲 | 等待输入、确认、子任务、恢复或已经结束的会话 |

右栏默认打开 All。`session all`、`session running`、`session idle` 对应三个筛选入口。秘书可用 `session active` 同时查询执行中和仍有待办的会话，用 `session waiting` 单独查等待项，用 `session workers PARENT_URI` 查看引擎报告的直接子任务。`parentUri` 与用户在左侧手动整理的层级独立。临时 Codex 任务有明确记录时才显示，点开会回到发起任务的父会话。

活动检测复用引擎现有索引与事件。会话列表不可见或切换到秘书时会暂停右栏轮询。引擎开始推理或执行工具后，输出间隔不会中断 Running。Antigravity 以所属实例的运行状态和当前轮次为准，执行中追加的消息不会中止这一轮。明确等待输入、取消或结束时会更新状态。外部记录通常使用 15 分钟的过期窗口，Antigravity 同时确认运行中且仍有待办时可跨过该窗口。Antigravity 注册自动唤醒任务后，父会话在倒计时内显示为 Running，悬停可看唤醒时刻。秘书查询同一条会话时可读取 `reason=scheduledWake` 和 `wakeAt`（Unix 毫秒）。到期、提前唤醒或取消后按实际引擎状态重新判断。单纯等待用户操作仍归入 Idle。Antigravity 的 `nativePending` 标记说明仍有待办，即使超过 15 分钟仍能用 `session waiting` 查看。远端通过 Aexus 发起的会话按事件更新。未写出状态的外部会话可能延迟或漏报。切换筛选不会干扰任务。

All、Running、Idle 默认按最近活动时间倒序，置顶会话单独排在前面。升级到 1.3.24 时恢复按时间排序，旧手动顺序仍可切回。左栏同级会话也按最近活动排序，保留手动指定的位置和层级。

在当前分类中上下拖动会话，或选中后按 ⌥↑ / ⌥↓ 调整顺序。拖到列表上下边缘可自动滚动，按 Esc 取消。第一次移动会切到手动排序。列表上方的排序按钮可在最近活动和手动顺序之间切换。拖入置顶区会同时置顶，拖回普通区会取消置顶。

## 命令行

安装脚本将 `aexus-code` 链接到 `~/.local/bin`。使用 `aexus-code ade help` 查看命令。CLI 操作已运行的本地窗口。存在多个窗口时，先用 `windows` 获取 ID，再在 `ade` 后面加 `--window ID`。

```sh
aexus-code ade windows
aexus-code ade status
aexus-code ade panel project .
aexus-code ade project view . sessions
aexus-code ade project view . files
aexus-code ade panel all
aexus-code ade panel secretary
aexus-code ade project list
aexus-code ade engines
aexus-code ade session list .
aexus-code ade session create . codex '代码审阅'
```

项目参数可以是唯一名称、绝对路径、项目 URI 或代表当前选中项目的 `.`。会话参数使用返回值里的 `result.uri`。下面的 `$session`、`$other` 分别代表两个会话 URI。

```sh
aexus-code ade session open "$session" main
aexus-code ade session open "$other"
aexus-code ade session send "$session" '检查编译错误，先报告原因。' --wait
aexus-code ade session relay "$session" "$other" --wait
aexus-code ade session info "$other"
aexus-code ade session context "$other" 4
aexus-code ade session history "$other" 4 4
aexus-code ade session share-id "$session" "$other" '这是负责页面设计的会话'
aexus-code ade session refresh "$project"
aexus-code ade session active
aexus-code ade session workers "$session"
aexus-code ade session running
aexus-code ade session all
aexus-code ade session idle
aexus-code ade session waiting
aexus-code ade session queue "$session"
aexus-code ade session enqueue "$session" '请再核对一遍'
aexus-code ade panel all running
aexus-code ade panel move "$other" "$session" before
aexus-code ade secretary list
aexus-code ade secretary resume "$secretary_uri"
aexus-code ade secretary rename "$secretary_uri" "项目秘书"
aexus-code ade secretary ask codex '汇总正在运行的会话' --wait
```

本机与 SSH 会话共用上述命令。用 `session refresh PROJECT` 刷新指定项目所在主机，`session list` 查看已发现的会话。`info` 包含 `uri`、`nativeId`、引擎、项目及主机。优先使用完整 URI，原生 ID 只有在全局唯一时才可直接使用。

`context` 与 `history` 默认取最近 10 条，单次可选 1 到 100 条。下一页用返回的 `nextOffset` 作条数后的偏移量。每页按时间从早到晚排列。`share-id` 给目标会话发送来源标识和可选说明，不附历史。`send` 在目标会话忙碌时自动排队。

`session open` 在主区打开会话。旧脚本传入 `right` 时也会在主区打开。用 `secretary open` 在右栏打开秘书。

`send` 和 `ask` 默认返回提交状态。加上 `--wait` 会等到本轮完成。省略传话正文时，`relay` 会把来源会话的最后一条助手回复转给目标会话。用单个 `-` 作参数可从标准输入读入正文。

还可管理编辑器、终端、配置和扩展，或查询并调用本窗口注册的公开命令。参数按 JSON 数组传递，带 `$uri` 的对象会转换为 URI。需要确认、登录或选择文件的命令仍可能在窗口中等待操作。

```sh
aexus-code ade editor list
aexus-code ade terminal list
aexus-code ade settings get editor.fontSize
aexus-code ade extensions list
aexus-code ade command list workbench.action
aexus-code ade command run workbench.action.togglePanel
aexus-code ade command run vscode.open '[{"$uri":"file:///tmp/example.txt"}]'
```

CLI 使用当前系统用户的本地 Unix 套接字。秘书由本机引擎运行，通过同一套命令管理本窗口的项目与会话，包括 SSH 项目。引擎是否能联网、执行命令及访问文件仍取决于引擎配置、登录和系统权限。
