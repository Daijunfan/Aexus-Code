# 消息图片、多模态富文本块与文件发布指南（私聊 / 群组 / 频道通用）

> **铁律（严禁违背）**：当用户要求发多张图、四宫格、六宫格、九宫格、对比图或画廊时，**严禁用 Python / PIL / ImageMagick / Canvas 把多张照片拼成一张合成大图**！必须把每张原图作为独立路径传进 `images`（或重复 `--image`）数组，交给 Aexus Bot 原生画廊渲染器排成清晰可点击的多宫格（支持全屏灯箱看原图、左右切换、缩放与下载）。

## 1. 最常用写法（推荐直接使用）

`direct.post`（私聊）和 `chat.post`（群组 / Bot 频道）共用同一套多模态 `images`、`files` 与 `layout` 接口：
- **私聊（`direct.post`）**：`images` / `files` 支持当前员工自己 `card.cwd` 工作区内的相对路径（如 `output/chart.png`、`uploads/report.pdf`）、工作区内绝对路径或 `@direct/...` 引用；服务端自动校验并持久化为不可变附件，保留 `workspacePath` 元数据。
- **群组 / Bot 频道（`chat.post`）**：支持 `@workspace/...` 路径，或目标群组/频道共享工作区内的相对/绝对路径（通过 `conversation.upload` 上传或直接在共享工作区创建后即可引用）。

### 场景 A：九宫格 / 四宫格 / 六宫格 / Mosaic 拼贴（一行 `layout` 简写即可）

`layout` 支持直接传字符串简写（最简单，不易写错）：
- 自适应主从拼贴（Lead 大图 + 辅图矩阵）：`"mosaic"`
- 九宫格：`"grid-3x3"`（别名 `"3x3"`、`"9-grid"`）
- 四宫格：`"grid-2x2"`（别名 `"2x2"`、`"4-grid"`）
- 六宫格（3 列 2 行）：`"grid-2x3"`（别名 `"6-grid"`、`"grid-3"`）
- 2 列 / 4 列网格：`"grid-2"` / `"grid-4"`
- 自动相册宫格（按张数和横竖屏自适应）：`"auto"`（不传 `layout` 时的默认行为）
- 一排横排：`"row"`
- 1 大图 + 辅图：`"hero"`
- 瀑布流（保留原比例不裁切）：`"masonry"`
- 横向胶片条 / 轮播：`"strip"`（别名 `"carousel"`）
- 并排对比：`"compare"`
- 仅在明确需要逐张纵向长图时使用：`"stack"`

```json
{
  "text": "这 9 张日本照片均来自订阅频道，点击任意一张可查看原图：",
  "images": ["p1.jpg", "p2.jpg", "p3.jpg", "p4.jpg", "p5.jpg", "p6.jpg", "p7.jpg", "p8.jpg", "p9.jpg"],
  "layout": "grid-3x3",
  "clientMessageId": "japan-grid-9"
}
```

### 场景 B：宫格放文字上方 / 指定列数 / 方形裁剪 / 图注（扁平对象写法）

无需多层嵌套，直接在 `layout` 顶层写 `preset`、`placement`、`columns`、`aspect`（支持 `"square"` 作为 `"1:1"` 别名）、`captions` 即可：

```json
{
  "text": "来源：Telegram「HiKARi 光」与「Япония на фото」。",
  "images": ["p1.jpg", "p2.jpg", "p3.jpg", "p4.jpg"],
  "layout": {
    "placement": "before",
    "preset": "grid-2x2",
    "aspect": "square",
    "captions": ["樱花石板路", "雪中三重塔", "银杏并木", "日式便当"]
  },
  "clientMessageId": "japan-grid-4"
}
```

### 场景 C：在 Markdown 正文中间插宫格（`attachment:` 增强语法）

- **单图控尺寸**：`![猫头鹰](attachment:1?size=sm&maxHeight=280&align=left)`
- **正文中直接插四宫格 / 九宫格 / 一排 3 张**：
  - `![四宫格](attachment:1-4?preset=grid-2x2)`
  - `![九宫格](attachment:1-9?preset=grid-3x3)`
  - `![一排三张](attachment:1,2,3?preset=row&columns=3&aspect=4:3)`
- **连续多张 `![说明](attachment:1)`**：若正文中连续出现多张不夹杂段落文字的 `![说明](attachment:N)`，客户端会自动合并成多图宫格并在点开大图时保留每张说明（除非显式指定 `preset: "stack"`）。

### 场景 D：结构化富文本块 + 多图 + 文件混排（`layout.blocks`，上限 80 块）

`layout.blocks` 支持 7 种正交块类型，可在单条原子消息中自由穿插（索引均为 **1-based**）：
- `text`：`{ "kind": "text", "text": "Markdown 正文" }`
- `media`：`{ "kind": "media", "images": [1, 2, 3], "preset": "mosaic", "columns": 3, "aspect": "1:1", "captions": [...] }`
- `callout`：`{ "kind": "callout", "tone": "info|success|warning|danger|accent", "title": "可选标题", "text": "提示内容" }`
- `kv`：`{ "kind": "kv", "title": "可选标题", "columns": 1|2|3, "items": [{ "label": "指标", "value": "值", "tone": "default|accent|success|warning|danger" }] }`
- `checklist`：`{ "kind": "checklist", "title": "可选标题", "items": [{ "text": "检查项", "checked": true, "meta": "可选说明" }] }`
- `files`：`{ "kind": "files", "title": "可选标题", "files": [1, "logs/trace.log"] }`（支持 `files[]` 的 1-based 序号或已附加文件路径，未放入 `files` 块的附件仍会在消息底部渲染下载卡片/音视频播放器）
- `divider`：`{ "kind": "divider", "label": "可选分隔标题" }`

> 仅传 `layout.blocks` 而不重复传顶层 `text` 时，`synthesizeLayoutText` 会自动从 `text`、`callout`、`kv`、`checklist` 块提取可搜索 Markdown 摘要。

```json
{
  "images": ["cover.jpg", "d1.jpg", "d2.jpg", "d3.jpg"],
  "files": ["dist/report.pdf", "logs/trace.log"],
  "layout": {
    "blocks": [
      { "kind": "callout", "tone": "success", "title": "每日构建完成", "text": "全部核心回归套件已通过。" },
      { "kind": "kv", "columns": 2, "items": [
        { "label": "测试通过", "value": "42 / 42", "tone": "success" },
        { "label": "耗时", "value": "18.4s", "tone": "accent" }
      ]},
      { "kind": "checklist", "title": "发布门禁", "items": [
        { "text": "Typecheck & Build", "checked": true, "meta": "0 errors" },
        { "text": "E2E 黑盒验收", "checked": true }
      ]},
      { "kind": "divider", "label": "截图画廊" },
      { "kind": "media", "images": [1, 2, 3, 4], "preset": "mosaic", "aspect": "square" },
      { "kind": "files", "title": "构建产物", "files": [1, "logs/trace.log"] }
    ]
  },
  "clientMessageId": "rich-report-1"
}
```

## 2. 完整参数速查

| 字段 | 可选值 | 说明 |
| --- | --- | --- |
| `placement` | `"after"`（默认） / `"before"` | 松散图片显示在文字下方或上方 |
| `preset` | `auto` / `single` / `row` / `grid` / `grid-2x2` / `grid-3x3` / `hero` / `mosaic` / `compare` / `masonry` / `strip` / `stack`（支持别名 `2x2`/`3x3`/`4-grid`/`6-grid`/`9-grid`/`grid-2`/`grid-3`/`grid-4`/`grid-2x3`/`album`/`carousel`） | 宫格与画廊排版样式 |
| `columns` | 整数 `1`–`6` | 指定每行图片列数 |
| `size` | `auto` / `xs` / `sm` / `md` / `lg` / `full` | 单图或画廊视觉尺寸档位 |
| `maxWidth` / `maxHeight` | `120`–`840` / `80`–`720`（像素） | 精确限制最大宽高 |
| `aspect` | `auto` / `original` / `1:1`（别名 `square`） / `4:3` / `3:2` / `16:9` / `3:4` / `2:3` / `9:16` | 画幅比例 |
| `fit` | `cover` / `contain` | 裁切填满或完整展示 |
| `align` | `left` / `center` / `right` | 气泡内水平对齐 |
| `gap` | `tight` / `normal` / `relaxed` | 图片间距 |
| `radius` | `none` / `sm` / `md` / `lg` | 圆角大小 |
| `caption` / `captions` | 字符串 / 字符串数组 | 整组图注 / 逐张图注 |
| `blocks` | `1`–`80` 个块（`text`/`media`/`callout`/`kv`/`checklist`/`files`/`divider`） | 混排图文、提示横幅、指标卡、清单、附件与分隔线 |

## 3. CLI 用法示例（支持语法糖自动编译）

`direct post`、`direct send`、`chat post`、`chat send` 支持可重复 `--image` / `--file` 与排版语法糖（`--grid` / `--preset`、`--columns`、`--aspect`、`--captions`、`--blocks`、`--layout`），并在 CLI `direct post` / `chat post` 省略 `--client-message-id` 时自动生成 UUID：

```sh
# 私聊单条命令发布：多图 Mosaic + 结构化块 + 附件（自动生成 clientMessageId）
agents direct post --text "## Daily Build Summary" \
  --image artifacts/hero.png --image artifacts/chart1.png --image artifacts/chart2.png \
  --grid mosaic --columns 3 --aspect square \
  --blocks '[{"kind":"callout","tone":"success","title":"Tests","text":"42/42 suites passed"},{"kind":"media","preset":"mosaic","images":[1,2,3]}]' \
  --file dist/report.pdf --file logs/trace.log

# 群聊发六宫格 + 附件（引用群共享工作区路径或 @workspace/...）
agents chat post GROUP_ID --text "六宫格评审" \
  --image '@workspace/1.jpg' --image '@workspace/2.jpg' --image '@workspace/3.jpg' \
  --image '@workspace/4.jpg' --image '@workspace/5.jpg' --image '@workspace/6.jpg' \
  --grid grid-2x3 --aspect 4:3 --file '@workspace/summary.pdf'
```
