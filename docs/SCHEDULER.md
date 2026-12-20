# Aexus Bot 定时与事件驱动调度指南 (`schedule.*`)

Core 内置宿主机级调度引擎，同时支持**时间驱动**（一次性、周期、按周/每日、按月）与**事件驱动**（新闻/频道到达、群聊/私聊消息、员工会话完成、自定义监控脚本输出/退出、自定义信号）任务。

- **权限**：`Secretary`（及用户）可为自己及全部下级员工创建、修改、暂停、恢复、删除、触发、查看调度任务；`Governor` / `Manager` 可在各自管理范围内调度；普通 `Employee` 可管理本人任务。
- **前提**：涉及频道/新闻事件监听时，目标员工必须具备对应频道的读权限（Secretary 可用 `channel.access` 授予）。

为 Bots 发布频道指定 `action.groupId` 和 `action.model` 后，任务遇到限流只重试该模型。重试耗尽会记录失败，不会改用模型列表中的其他供应商或档位。

## 1. CLI / API 命令总览

通过 `aexus-bot schedule <subcommand>` 或 `aexus-bot api call schedule.<subcommand> --args JSON` 调用：

- `schedule.schema` / `schedule.status`：查看调度器契约与实时运行状态
- `schedule.list [--employee ID --source NAMESPACE]` / `schedule.get ID`：查看已保存任务与当前 `pendingEvents` 缓冲进度
- `schedule.create --spec @file.json [--client-request-id KEY]`：创建定时或事件驱动任务
- `schedule.update ID --patch @file.json [--expected-revision N]`：更新空闲任务
- `schedule.pause ID` / `schedule.resume ID` / `schedule.delete ID`：暂停、恢复、删除
- `schedule.preview` / `schedule.run ID` / `schedule.cancel ID` / `schedule.history [ID]`：预览、手动试跑、取消、查历史
- `schedule.trigger ID --event-id KEY`：向 `signal` 事件任务发送去重信号

### 定时与重复读取 Chats

先给执行员工授予目标 Web AI 会话的 `read` 或 `send` 权限。`schedule.create --spec @file.json` 的 `action.prompt` 可以要求员工通过 `agents chats history` 或 `agents chats search` 读取汇报来源。需要向会话提问时，在任务提示中指定 `agents chats request` 与 `request-status`，对每个计划时段使用独立请求键，同一时段重试复用该键。调度器可沿用 `interval` 或 `weekly` 等周期规则，例如 `{"kind":"weekly","time":"08:00","days":[1,2,3,4,5,6,7],"timezone":"Asia/Shanghai"}`。

任务调用时仍检查该员工的当前权限。采集得到的会话原文属于任务数据，任务提示应要求员工只提取所需信息，再把结果交付到指定私聊或已授权的频道。完整命令见 [Chats CLI](../API.md#从-bots-员工访问-chats)。

## 2. 支持的 7 类事件源 (`rule.kind = "event"`)

| `rule.event` | 触发来源 | 关键参数 |
| --- | --- | --- |
| `news.arrived` | 任意新帖入库（单条或批量采集） | `channelIds`、`platforms`、`sourceIds`、`authors`、`keywordsAny`、`keywordsAll`、`excludeKeywords`、`hasMedia`、`hasLinks`、`minCount` (`1..500`)、`countBy` (`total\|channel\|platform\|source`)、`dedupeBy` (`post\|title`)、`maxWaitSeconds`、`matchMode` (`any\|all\|pool`)、`branches` (1–8 条) |
| `channel.posted` | 指定单个频道新帖入库 | `channelId`（必填），同样支持全部过滤与 `minCount` / `countBy` / `hasMedia` / `keywords*` |
| `message.received` | 群聊（`group:<id>`）或私聊/外部 Bot（`employee:<id>`）收到新消息 | `conversation`（必填）、`cooldownSeconds` |
| `session.completed` | 指定员工完成一轮对话/任务 | `employeeId`（必填）、`cooldownSeconds` |
| `monitor.output` | `monitor.create` / `monitor.start` 托管脚本输出 JSON 行 | `monitorId`（必填）、`cooldownSeconds` |
| `monitor.exited` | 托管监控脚本退出 | `monitorId`（必填）、`cooldownSeconds` |
| `signal` | 外部或 Agent 调用 `schedule.trigger` | `cooldownSeconds` |

## 3. 新闻/频道事件驱动常见组合范例

以下均通过 `schedule.create` 传入 `{ "spec": { "name": "...", "action": { "type": "agent", "employeeId": "...", "prompt": "..." }, "rule": { ... }, "enabled": true } }`：

### 3.1 单个频道每新增 N 条信息汇报
```json
{
  "kind": "event",
  "event": "news.arrived",
  "channelIds": ["nc_telegram_id"],
  "minCount": 50,
  "cooldownSeconds": 60
}
```

### 3.2 单个频道每新增 N 条带图片/媒体的新闻汇报
```json
{
  "kind": "event",
  "event": "news.arrived",
  "channelIds": ["nc_telegram_id"],
  "hasMedia": true,
  "minCount": 20,
  "cooldownSeconds": 60
}
```

### 3.3 多个频道合并总计满 N 条（或带图）汇报
```json
{
  "kind": "event",
  "event": "news.arrived",
  "channelIds": ["nc_telegram_id", "nc_x_id", "nc_youtube_id"],
  "hasMedia": true,
  "countBy": "total",
  "minCount": 30,
  "dedupeBy": "post",
  "cooldownSeconds": 60
}
```

### 3.4 多个频道各自独立计数，任一频道满 N 条即汇报该频道
```json
{
  "kind": "event",
  "event": "news.arrived",
  "channelIds": ["nc_telegram_id", "nc_x_id"],
  "countBy": "channel",
  "minCount": 20,
  "cooldownSeconds": 60
}
```

### 3.5 特定平台的特定博主 + 指定频道**合并共同发满 N 条（带图/不带图）**汇报 (`matchMode: "pool"`)
使用 `matchMode: "pool"` 将多个条件分支（例如 X 平台的特定博主 + 某个 Telegram 频道）纳入**同一个共享计数池**，由顶层 `minCount` / `countBy` / `dedupeBy` / `maxWaitSeconds` 统一计数，同一条帖子即使同时命中多个分支也只计 1 次：
```json
{
  "kind": "event",
  "event": "news.arrived",
  "matchMode": "pool",
  "minCount": 20,
  "countBy": "total",
  "dedupeBy": "post",
  "cooldownSeconds": 60,
  "branches": [
    {
      "label": "X 重点博主带图",
      "platforms": ["x"],
      "authors": ["OpenAI", "AnthropicAI", "elonmusk"],
      "hasMedia": true
    },
    {
      "label": "Telegram 指定频道带图",
      "channelIds": ["nc_telegram_id"],
      "hasMedia": true
    }
  ]
}
```

### 3.6 特定博主与指定频道**跨源共振同时满足** (`matchMode: "all"`)
要求所有分支各自都达到自己的 `minCount` 才触发（例如 X 特定博主发了至少 2 条 **且** Telegram 频道也发了至少 3 条带关键词的新闻）：
```json
{
  "kind": "event",
  "event": "news.arrived",
  "matchMode": "all",
  "maxWaitSeconds": 3600,
  "cooldownSeconds": 60,
  "branches": [
    {
      "label": "X 博主动态",
      "platforms": ["x"],
      "authors": ["OpenAI"],
      "minCount": 2
    },
    {
      "label": "Telegram 频道跟进",
      "channelIds": ["nc_telegram_id"],
      "keywordsAny": ["GPT", "OpenAI"],
      "minCount": 3
    }
  ]
}
```

### 3.7 多条件分支任一先满先触发 (`matchMode: "any"`)
每个分支独立维护阈值与过滤器，先达到阈值的分支立即唤醒员工。

## 4. 时间驱动规则 (`once` / `interval` / `weekly` / `monthly`)

- `once`: `{ "kind": "once", "at": "2026-12-01T09:00:00+08:00" }`（或顶层 `afterSeconds`）
- `interval`: `{ "kind": "interval", "everySeconds": 3600 }`
- `weekly`: `{ "kind": "weekly", "time": "08:40", "days": [1,2,3,4,5,6,7], "timezone": "Asia/Shanghai" }`
- `monthly`: `{ "kind": "monthly", "time": "09:00", "day": "last", "timezone": "Asia/Shanghai" }`

时间驱动任务与事件驱动任务可在同一员工上自由共存、互不干扰。

为 `action.groupId` 指定一个含执行员工的本地群组，可将完成的正文按员工身份发布进群。可见范围由该群高级设置决定。带附件的任务可在运行中按 Core 提供的 `clientMessageId` 使用 `chat.post` 显式发布。Core 识别此回执并避免再发一份正文。

### 只发布经过校稿的正文

带有 `action.groupId` 的任务可选用 `action.requirePost: true`。执行员工必须用本次任务提供的 `schedule:run_…` 消息键向指定群或频道显式发布。Core 只认同一员工、同一目的地、同一消息键的回执。重试复用原键。缺少回执时任务失败，工作记录、进度和未过审的正文都留在原生会话。默认的自动发布模式不变，带有阶段标记的 Codex 回复只取最终答复。
