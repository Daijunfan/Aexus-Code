# 外刊阅读与图文交付

用户可以要求员工阅读指定频道中的外刊、杂志或报告，下载到该员工在 Team 中分配的工作区，阅读相关页并总结，再将原页图片与解释发回私聊或群组。一本 PDF 可以产生一条完整的图文讲解，也可以按主题拆成多条消息。不会为入群成员创建另一套个人工作目录。

## 一条完整流程

1. 通过 `channel.fetch-text` / `channel.search` 找到已获阅读授权的来源与文章。
2. `conversation.entry {conversation:"channel:CHANNEL_ID",id:"POST_ID"}` 返回实际附件，以及各自的 download 调用参数。
3. 用附件返回的 ID 调用 `conversation.download`，提供稳定的 `clientRequestId`；省略目标时使用调用员工自己的 `workspace.catalog` Team 工作区。
4. 轮询 `conversation.download-status`，直到 completed；queued/running 不代表文件已经可用。外刊原件尚未取回时先显示 phase=server，随后 phase=transfer。取消只取消自己的副本，撤权后不继续复制。
5. 对返回的工作区相对路径调用 `workspace.pdf`。
6. 用 `direct.post` 回复用户；群内公开交付先 `conversation.upload` 图片，等上传完成后用返回的 publishedPath 调用 `chat.post`。

`local` 指 Core 主机。云端员工的副本保存在该员工已配置的远程工作区；解析由 Core 的 Reader Worker 完成，远程原件仅按请求暂存并在处理后清除；结果写回原工作区，不改变员工的原生执行主机或工作目录。下载验证原件的大小与 SHA-256，不覆盖既有文件；相同请求 ID 复用同一回执。

## PDF 接口

```sh
agents workspace pdf magazine.pdf --employee EMPLOYEE_ID --operation info
agents workspace pdf magazine.pdf --employee EMPLOYEE_ID --operation text --page 1 --limit 4
agents workspace pdf magazine.pdf --employee EMPLOYEE_ID --operation page --page 3
agents workspace pdf magazine.pdf --employee EMPLOYEE_ID --operation render --page 3 --to page-3.png
```

- `info`：页数、标题及 sourceVersion。
- `text`：从 page 开始返回分页文本、每页 textLayer 和 nextPage；按 nextPage 继续，不静默丢掉后续页。
- `page`：返回实际 PNG 和该页文本。MCP/Pi 等原生工具收到真实 image 内容块，文字元数据不会包含重复的 base64。没有文字层的扫描页应使用这个入口交给支持视觉的模型读取，不声称内置 OCR。
- `render`：将指定原页导出为工作区 PNG；默认文件名为原文件名-page-N.png，可指定 to。原件保持不变；同名相同内容直接复用，同名不同内容报冲突。子目录须先通过 workspace.mkdir 创建。

页码从 **1** 开始。width 控制导出清晰度，默认 1600；页面比例始终保留。expectedVersion 可绑定 info 返回的 sourceVersion。需要密码的 PDF 可在单次请求提供 password，不保存密码。处理复用已安装的 Margin Reader 渲染器，不会注册到用户书库或改变阅读位置。原件处理上限 512 MiB；超出、加密或损坏会明确报错。PDF 处理在受限并发的独立 Worker 中执行。

## 在同一条消息中排版文字与图片（私聊 / 群组 / 频道通用，完整速查见 `core/message-media`）

`direct.post`、`direct.send`（私聊）与 `chat.post`、`chat.send`（群组与 Bots 频道）全部支持统一的**单条消息图文排版能力**。`layout` 支持字符串简写（如 `"grid-3x3"`、`"grid-2x2"`、`"row"`、`"masonry"`）、扁平对象（如 `{"preset":"grid-3x3","placement":"before"}`）与完整结构化对象（`placement`/`gallery`/`blocks`/`groups`），也支持在 Markdown 正文中用 `attachment:` 混排；**严禁用 Python/PIL 把多张照片拼成一张合成大图**，应始终把每张原图独立放入 `images` 数组。即使不传任何 `layout`，系统也会自动读取图片真实像素宽高并按纵横比/多图相册宫格克制展示。

- **私聊（`direct.post`）**：`images` 直接传员工工作区相对路径即可。
- **群组与 Bots 频道（`chat.post`）**：先用 `conversation.upload` 上传图片并轮询 `conversation.upload-status` 取得 `@workspace/...` 路径，再传给 `chat.post` 的 `images` 数组。
- 所有图片编号均从 **1** 开始（对应 `images` 去重后的顺序），单消息无固定图片数量上限；无效编号会被 Core 明确拒绝。

### 1. 控制图片在文字之前还是之后（`layout.placement`）

- `"before"`：图片显示在文字上方（适合先给封面图、对比图或九宫格，下方配来源说明与点评）。
- `"after"`（默认）：图片显示在文字下方。

```json
{
  "text": "来源：Telegram 摄影频道，点击图片可放大查看原图。",
  "images": ["owl.jpg"],
  "layout": {
    "placement": "before",
    "gallery": { "size": "sm", "align": "left" }
  },
  "clientMessageId": "owl-before-1"
}
```

### 2. 结构化图文交替（`layout.blocks`）

在一条消息里自由穿插任意多段文字与不同排版的图片组（例如：文字 → 单图 → 文字 → 一排 3 张图 → 文字 → 四宫格）。若传了 `layout.blocks` 且省略 `text`，Core 会自动合并文本块用于列表预览、全文搜索与引用。

```json
{
  "images": ["cover.jpg", "detail-1.jpg", "detail-2.jpg", "detail-3.jpg", "g1.jpg", "g2.jpg", "g3.jpg", "g4.jpg"],
  "layout": {
    "blocks": [
      { "kind": "text", "text": "### 第一部分：核心画面" },
      { "kind": "media", "images": [1], "size": "md", "maxHeight": 320, "caption": "图 1 · 现场全景" },
      { "kind": "text", "text": "下面一排 3 张展示局部细节：" },
      { "kind": "media", "images": [2, 3, 4], "preset": "row", "columns": 3, "aspect": "4:3", "captions": ["细节 A", "细节 B", "细节 C"] },
      { "kind": "text", "text": "四宫格对比：" },
      { "kind": "media", "images": [5, 6, 7, 8], "preset": "grid-2x2", "caption": "四宫格汇总" }
    ]
  },
  "clientMessageId": "rich-report-1"
}
```

### 3. 画廊预设与尺寸参数（`layout.gallery` / `blocks[i]` / `layout.groups`）

| 字段 | 可选值 | 作用 |
| --- | --- | --- |
| `preset` | `auto` / `single` / `row` / `grid` / `grid-2x2` / `grid-3x3` / `hero` / `compare` / `masonry` / `strip` / `stack` | 画廊排版：`row` 一排横排（如一排 3 个）、`grid-2x2` 四宫格、`grid-3x3` 九宫格、`hero` 1 大图+辅图、`compare` 并排对比、`masonry` 瀑布流（保留原比例不裁剪）、`strip` 横向滑动胶片条、`stack` 纵向精排 |
| `columns` | 整数 `1`–`6` | 指定每行图片数量（例如 `preset:"row", columns:3` 即一排 3 个；`preset:"grid", columns:4` 即 4 列网格） |
| `size` | `auto` / `xs` / `sm` / `md` / `lg` / `full` | 视觉尺寸档位（单图：`xs` 180px、`sm` 260px、`md` 380px、`lg` 540px、`full` 680px；`auto` 按原图长宽比自动克制适配且不放大过小图片） |
| `maxWidth` / `maxHeight` | `120`–`840` / `80`–`720`（像素） | 精确限制图片或画廊容器的最大宽高 |
| `aspect` | `auto` / `original` / `1:1` / `4:3` / `3:2` / `16:9` / `3:4` / `2:3` / `9:16` | 统一裁切画幅比例，或 `original` 保留原比例 |
| `fit` | `cover` / `contain` | 填充裁切或完整展示不裁切 |
| `align` | `left` / `center` / `right` | 在气泡内的水平对齐 |
| `gap` | `tight` / `normal` / `relaxed` | 图片间距 |
| `radius` | `none` / `sm` / `md` / `lg` | 圆角大小 |
| `caption` / `captions` | 字符串 / 字符串数组 | 整组图注与逐张图注 |

### 4. Markdown 增强内联语法（适合正文与图片快速交替）

除了经典的 `![说明](attachment:1)`，正文现在还支持：
- **单图控尺寸**：`![猫头鹰](attachment:1?size=sm&maxHeight=280&align=left)`
- **正文中间直接插一排 3 张 / 四宫格 / 九宫格**：
  - `![三连拍](attachment:2,3,4?preset=row&columns=3&aspect=4:3)`
  - `![四宫格](attachment:1-4?preset=grid-2x2)`
  - `![九宫格](attachment:1-9?preset=grid-3x3)`
- **引用 `layout.groups` 具名图组**：`![封面对比](attachment:group:hero)`

```json
{
  "text": "## 本期重点\n先看第 3 页的核心图表。\n\n![原刊第 3 页](attachment:1?size=md)\n\n以下三张是配套细节：\n\n![细节一排三张](attachment:2,3,4?preset=row&columns=3&aspect=4:3)\n\n最后是要点与需要继续核实的问题。",
  "images": ["page-3.png", "d1.png", "d2.png", "d3.png"],
  "clientMessageId": "magazine-reading-brief-1"
}
```

### 5. 典型场景速查
- **发 1 张方图/竖图且不想太大**：`layout: { gallery: { size: "sm" } }` 或直接用默认 `auto`（系统已自动限宽限高并紧贴原图比例）。
- **先放图再配文**：`layout: { placement: "before", gallery: { size: "sm" } }`。
- **一排发 3 张**：`layout: { gallery: { preset: "row", columns: 3, aspect: "4:3" } }`。
- **四宫格 / 九宫格**：`layout: { gallery: { preset: "grid-2x2" } }` / `layout: { gallery: { preset: "grid-3x3" } }`。
- **多图横向滑动不占屏**：`layout: { gallery: { preset: "strip", maxHeight: 180 } }`。

将上述参数传给 `direct.post`（私聊）或 `chat.post`（群组/频道，补充 `id` 且 `images` 使用上传后的 `@workspace/...` 路径）。要拆成多条消息，每条使用不同 `clientMessageId`；同一内容的不确定重试复用原 ID。

消息发布、草稿和转发无固定 16 张图片/附件数量限制。图像按可见区域懒加载，单条长图文不一次性解码全部像素。转发时保留布局并自动重映射附件编号；纯文本转发保留图片说明。私聊、群组、频道、讨论串与全屏图片查看器均遵循同一权限与展示规范。
