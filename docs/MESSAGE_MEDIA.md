# 消息图片与多宫格排版指南（私聊 / 群组 / 频道通用）

> **铁律（严禁违背）**：当用户要求发多张图、四宫格、六宫格、九宫格、对比图或画廊时，**严禁用 Python / PIL / ImageMagick / Canvas 把多张照片拼成一张合成大图**！必须把每张原图作为独立路径传进 `images` 数组，交给 Aexus Bot 原生画廊渲染器排成清晰可点击的多宫格（用户可逐张点开全屏看原图、左右切换、缩放与保存）。

## 1. 最常用写法（推荐直接使用）

`direct.post`（私聊）和 `chat.post`（群组 / Bot 频道）共用同一套图片与 `layout` 接口：
- **私聊（`direct.post`）**：`images` 直接传当前员工工作区内的图片相对路径即可。
- **群组 / Bot 频道（`chat.post`）**：先调用 `conversation.upload` 上传每张原图并等待 `conversation.upload-status` 为 `completed`，再用返回的 `@workspace/...` 路径数组调用 `chat.post`。

### 场景 A：九宫格 / 四宫格 / 六宫格（一行 `layout` 简写即可）

`layout` 支持直接传字符串简写（最简单，不易写错）：
- 九宫格：`"grid-3x3"`（别名 `"3x3"`、`"9-grid"`）
- 四宫格：`"grid-2x2"`（别名 `"2x2"`、`"4-grid"`）
- 六宫格（3 列 2 行）：`"grid-2x3"`（别名 `"6-grid"`、`"grid-3"`）
- 自动相册宫格（按张数和横竖屏自适应）：`"auto"`（不传 `layout` 时的默认行为）
- 一排横排：`"row"`
- 1 大图 + 辅图：`"hero"`
- 瀑布流（保留原比例不裁切）：`"masonry"`
- 横向胶片条：`"strip"`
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

### 场景 B：宫格放文字上方 / 指定列数 / 附每张图注（扁平对象写法）

无需多层嵌套，直接在 `layout` 顶层写 `preset`、`placement`、`columns`、`aspect`、`captions` 即可：

```json
{
  "text": "来源：Telegram「HiKARi 光」与「Япония на фото」。",
  "images": ["p1.jpg", "p2.jpg", "p3.jpg", "p4.jpg"],
  "layout": {
    "placement": "before",
    "preset": "grid-2x2",
    "aspect": "1:1",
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

### 场景 D：复杂长图文交替（`layout.blocks`）

```json
{
  "images": ["cover.jpg", "d1.jpg", "d2.jpg", "d3.jpg", "g1.jpg", "g2.jpg", "g3.jpg", "g4.jpg"],
  "layout": {
    "blocks": [
      { "kind": "text", "text": "### 第一部分：主图" },
      { "kind": "media", "images": [1], "size": "md", "caption": "主图说明" },
      { "kind": "text", "text": "### 第二部分：一排三张细节" },
      { "kind": "media", "images": [2, 3, 4], "preset": "row", "columns": 3, "aspect": "4:3" },
      { "kind": "text", "text": "### 第三部分：四宫格汇总" },
      { "kind": "media", "images": [5, 6, 7, 8], "preset": "grid-2x2" }
    ]
  },
  "clientMessageId": "rich-report-1"
}
```

## 2. 完整参数速查

| 字段 | 可选值 | 说明 |
| --- | --- | --- |
| `placement` | `"after"`（默认） / `"before"` | 松散图片显示在文字下方或上方 |
| `preset` | `auto` / `single` / `row` / `grid` / `grid-2x2` / `grid-3x3` / `hero` / `compare` / `masonry` / `strip` / `stack`（支持别名 `2x2`/`3x3`/`4-grid`/`6-grid`/`9-grid`/`grid-2x3`/`album`/`carousel`） | 宫格与画廊排版样式 |
| `columns` | 整数 `1`–`6` | 指定每行图片列数 |
| `size` | `auto` / `xs` / `sm` / `md` / `lg` / `full` | 单图或画廊视觉尺寸档位 |
| `maxWidth` / `maxHeight` | `120`–`840` / `80`–`720`（像素） | 精确限制最大宽高 |
| `aspect` | `auto` / `original` / `1:1` / `4:3` / `3:2` / `16:9` / `3:4` / `2:3` / `9:16` | 画幅比例 |
| `fit` | `cover` / `contain` | 裁切填满或完整展示 |
| `align` | `left` / `center` / `right` | 气泡内水平对齐 |
| `gap` | `tight` / `normal` / `relaxed` | 图片间距 |
| `radius` | `none` / `sm` / `md` / `lg` | 圆角大小 |
| `caption` / `captions` | 字符串 / 字符串数组 | 整组图注 / 逐张图注 |

## 3. CLI 用法示例

```sh
# 私聊直接发九宫格（--layout 支持简写字符串或 JSON）
agents direct post --text "日本摄影九宫格" --images '["1.jpg","2.jpg","3.jpg","4.jpg","5.jpg","6.jpg","7.jpg","8.jpg","9.jpg"]' --layout grid-3x3 --client-message-id jp-9

# 群聊发四宫格（先上传得到 @workspace/... 路径）
agents chat post GROUP_ID --text "四宫格对比" --images '["@workspace/1.jpg","@workspace/2.jpg","@workspace/3.jpg","@workspace/4.jpg"]' --layout '{"preset":"grid-2x2","placement":"before"}' --client-message-id grp-4
```
