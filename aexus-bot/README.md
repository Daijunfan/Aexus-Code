<div align="center">

<img src="Aexus-bot.png" width="96" height="96" alt="Aexus Bot" style="border-radius: 22px;" />

<h1>Aexus Bot</h1>

<p><strong>打造信息平权 · 你的私人 AI 情报与多智能体工作台</strong></p>

<p>
  <a href="README.md"><strong>简体中文</strong></a> ·
  <a href="README.en.md">English</a> ·
  <a href="#界面一览">界面一览</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="API.md">CLI / API</a> ·
  <a href="docs/DEPLOYMENT.md">部署指南</a>
</p>

<p>
  <img src="https://img.shields.io/badge/version-0.58.1-5b5ce6?style=flat-square" alt="Version 0.58.1" />
  <img src="https://img.shields.io/badge/license-GPL--3.0-0d9488?style=flat-square" alt="License GPL-3.0" />
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Web-1e293b?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/node-22.18%2B-334155?style=flat-square" alt="Node 22.18+" />
  <img src="https://img.shields.io/badge/architecture-CLI--First%20Core-6366f1?style=flat-square" alt="CLI-First Core" />
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/chats-board-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/images/hero-chats-board.png" />
  <img src="docs/images/hero-chats-board.png" alt="Aexus Bot — Unified Chats 与 Fresh-Spawn Multi-AI Board 多模型并行工作台" width="100%" />
</picture>

<sub><strong>Unified Chats &amp; Fresh-Spawn Multi-AI Board</strong> — 单行自定义分类栏统一收编 <strong>Web AI、Cloud Bots 与 Multi-AI Board</strong>；一键向 <strong>Gemini、ChatGPT、Claude、Grok</strong> 新建纯净并行会话（跨厂商并发 · 同厂商 ≥500ms 安全错峰 · <code>@Skills</code> / <code>/</code> 通用指令 · <code>Synthesize</code> 综合裁决），同时提供 <strong>Lavender 浅色</strong> 与 <strong>Deep Space 深空暗色</strong> 两套原生毛玻璃视觉。</sub>

</div>

---

## 为什么是 Aexus Bot？

过去需要一支投研与工程团队分工完成的多平台信息追踪、每日简报编撰、云端 Bot 协同、多模型并行交叉核验与后台定时巡检，现在全部收敛进一个**本地优先、CLI-First、全端共享权限**的毛玻璃桌面与 Web 工作台：

| 核心工作台 | 定位 | 关键体验 |
| :--- | :--- | :--- |
| **Chats** | 统一多模型对话、Cloud Bots 与 Fresh-Spawn 讨论板 | **单行统一分类栏**自由混编 Web AI 1:1/群组、Cloud Bots（**Grok Bots / 多人群组 + OpenAI Dot**）与 **Fresh-Spawn Multi-AI Board**；原生无框厂商图标 + 与 Bots 一致的毛玻璃指向角气泡与动漫头像；支持多会话并行、ChatGPT Extra High 配额守护、Gemini Chat/Task（MCP 工具）模式与一键 `Synthesize / Critique` |
| **Bots** | 多引擎 Coding & Research Agent 团队 | 私聊与多成员群聊协作、可自由编辑的 **`Private / Groups` 与自定义分类**（群组分类亦可混编私聊 Agent）、实况工作台与终端透视，覆盖 **Codex、Claude Agent、Google Antigravity、Cline、Pi、OpenCode、Kilo Code、DeepSeek Harness** |
| **Channels** | 多平台资讯画板与 AI 自动简报中心 | 统一阅读 **Telegram、X、LinkedIn、YouTube、知乎、Reddit**，支持 **Channel / Board 多列瀑布流 / Posts** 三种视图、AI 员工定时自动出品深度简报、**站内/站外双色链接区分**与一键 `Ask Bot` |
| **Settings Studio** | `⌘Q` 持久后台定时任务 · 资料库 · SSH 云主机 | **按下 `⌘Q` 退出应用后定时任务仍在菜单栏与 macOS LaunchAgent 守护下准时执行**、Library 全景文件预览、SFTP/SSH 云主机终端与 `⌘K` 全局超级检索 |

---

## 界面一览

### 1. Channels · 多平台杂志画板与 AI 简报工作台

告别算法干扰与标签爆炸：在同一扇毛玻璃窗口内汇集 **Telegram、X、LinkedIn、YouTube、知乎、Reddit** 订阅源与置顶的 AI 简报频道，自由切换 **2–6 列自定义瀑布流画板（Board）**、按信源徽章精准过滤，并一键 `Ask Bot` 深入研判。

<div align="center">
  <img src="docs/images/channels-telegram-board.png" alt="Aexus Bot — Channels 多平台 2 列杂志画板与 AI 自动简报工作台" width="100%" />
  <sub><em>Channels · Telegram 2 列画板：置顶动画角色 AI 简报频道、6 大平台统一订阅栏、高密度视觉卡片与信源一键过滤</em></sub>
</div>

---

### 2. Chats · Deep Space 暗夜美学与 Fresh-Spawn 多模型讨论板

不仅支持清新通透的 Lavender 浅色，更内置深邃克制的 **Deep Space 深空暗色主题**。Multi-AI Board 支持按「厂商 × 模式 × 数量」配置 **Fresh-Spawn 新建会话群发方案**：跨厂商真并行、同厂商 ≥500ms 安全错峰、ChatGPT 自动守护 `Chat · Extra High` 配额、Gemini 一键切换 `Chat / Task`（挂载本地 MCP 工具），所有派生的临时会话安静收纳在左下角可折叠 `Board sessions` 抽屉中，绝不污染日常单聊。

<div align="center">
  <img src="docs/images/chats-board-dark.png" alt="Aexus Bot — Deep Space 深空暗色 Multi-AI Board 多模型并行核验" width="100%" />
  <sub><em>Deep Space 深空模式：2×2 四模型并行核验（Thought Process、KaTeX 公式、对比表格与 CLI 片段）、底部 Fresh-Spawn 槽位栏与可折叠 Board sessions 抽屉</em></sub>
</div>

---

### 3. Chats · 单行自定义分类、原生无框图标与 Bots 级气泡美学

彻底取消冗余的多层切页：用**唯一一行横向分类栏**（`All | Web AI | Cloud Bots | Board | gpt | gemini | grok | +`）即可按习惯手动归类任意会话——在同一个 `gpt` 分类下同时管理 **Multi-AI Board、ChatGPT 1:1、Web AI 群组与 OpenAI Dot**。对话区采用与 Bots 完全一致的**连续毛玻璃指向角气泡**、**原生无框厂商图标**与同步的动漫个人头像，底部状态栏直显各厂商实时就绪状态。

<div align="center">
  <img src="docs/images/chats-unified-web-ai.png" alt="Aexus Bot — Chats 单行自定义分类、原生无框图标与毛玻璃指向角气泡" width="100%" />
  <sub><em>Unified Chats：自定义 <code>gpt</code> 分类跨类型混编 Board / Web AI / Group / Dot，右侧呈现原生无框 ChatGPT 图标、毛玻璃指向角气泡、代码高亮与模型能力栏</em></sub>
</div>

---

### 4. Chats · Cloud Bots — Grok Bots、多人群组与 OpenAI Dot 同屏协同

原生协议直连 **Grok Bots**（单聊与多人群组）与 **OpenAI Dot**，无缝融入统一侧边栏：1:1 还原官方 **25 种形状 × 11 种配色**动态形象、**2/3/4 人重叠挖空群头像**与 Dot 原生动画形象，支持软件内实时建群、长文结构化研究与青碧色站外一手信源直达。

<div align="center">
  <img src="docs/images/chats-cloud-bots.png" alt="Aexus Bot — Chats Cloud Bots（Grok Bots、群组与 OpenAI Dot 同屏）" width="100%" />
  <sub><em>Cloud Bots：统一单行分类栏直达 Grok Bots、3 人重叠挖空 Research Squad 群组与 OpenAI Dot，双侧动漫与原生形象搭配指向角毛玻璃气泡</em></sub>
</div>

---

### 5. Bots · 多引擎智能体团队与可编辑分类协作

把 **Claude Agent、Codex、Google Antigravity** 等多引擎 Coding & Research 员工组织在同一间群聊与私聊工作台：内置的 **`Private` 与 `Groups` 均升级为可自由编辑的手动分类**（可直接将高频私聊 Agent 加入 `Groups` 或新建 `Dev` 专属分组），在统一毛玻璃对话流中 `@点名` 协同评审、交叉验收与实时追踪工具执行。

<div align="center">
  <img src="docs/images/bots-workspace.png" alt="Aexus Bot — Bots 多引擎智能体团队协作与可编辑分类" width="100%" />
  <sub><em>Bots 多引擎协同：可编辑分类栏自由混编群组与私聊 Agent，三位不同引擎的动漫员工在 Core Architecture Room 中并行输出结构化验收结论</em></sub>
</div>

---

### 6. Channels · AI 员工自动出品深度简报（站内 / 站外双色引用）

让多位各具专长的 AI 员工按时读取订阅频道并自动撰写《金融投研简报》《每日新闻简报》《16点观点文章》。每条核心判断都附带可点击的**站内频道一手信源链接（靛蓝色）**与**站外原始文献链接（青碧色）**（均可在设置中自由配色），一键 `Ask Bot` 继续深挖或 `Save` 归档至 Library。

<div align="center">
  <img src="docs/images/channels-briefings.png" alt="Aexus Bot — AI 员工自动出品金融投研简报与双色链接引用" width="100%" />
  <sub><em>AI 自动简报频道：动画角色发布员一键筛选、结构化投研结论、站内靛蓝频道跳转链接与站外青碧参考链接一目了然</em></sub>
</div>

---

### 7. Channels · X 多列情报画板与作者精准聚焦

在同一窗口内切换 **Auto 多列瀑布流画板（Board）**，按作者徽章（`Google DeepMind`、`Andrej Karpathy`、`NVIDIA AI`、`Google Research`、`Mistral AI`、`Sakana AI`、`Hacker News` 等）一键筛选，高密度呈现基准图表、系统架构图、GPU 遥测与 Lean 4 形式化证明卡片。

<div align="center">
  <img src="docs/images/channels-x-feed.png" alt="Aexus Bot — Channels X 多列富媒体画板与作者筛选" width="100%" />
  <sub><em>Channels · X 多列画板：作者徽章精准过滤，3 列自适应瀑布流高密度呈现论文基准图、架构图与代码卡片</em></sub>
</div>

---

### 8. Settings Studio · `⌘Q` 持久后台定时任务与资料云主机

把定时任务做成真正可靠的生产级基础设施：开启 **「退出应用后保持后台任务运行（Keep background tasks running after ⌘Q）」** 后，即使按下 `⌘Q` 关闭所有应用窗口，定时任务仍由菜单栏与 macOS LaunchAgent 持续守护执行，支持单任务故障隔离、睡眠唤醒后 SSH 自动重试，并集成 Library 全景文件预览与云主机终端。

<div align="center">
  <img src="docs/images/settings-schedules.png" alt="Aexus Bot — Settings Studio ⌘Q 后台持久化定时任务管理" width="100%" />
  <sub><em>Settings Studio · Schedules：⌘Q 后台守护常驻状态一目了然，按多引擎 AI 员工编排每日盘前研报、新闻速览与周度产业链巡检</em></sub>
</div>

---

## 核心能力

### 支持的引擎、模型与平台生态

| 类别 | 支持范围 |
| :--- | :--- |
| **Web AI 原生会话** | Gemini（Chat / Task MCP）· ChatGPT（Extra High 配额守护）· Claude · Grok · DeepSeek · Qwen · Doubao · Kimi |
| **Multi-AI Board** | Fresh-Spawn 槽位群发 · 同厂商 ≥500ms 错峰 · 通用 `@Skills` 与 `/` 指令面板 · `Synthesize` 综合裁决 · `Critique` 交叉挑刺 |
| **Cloud Bots 协议直连** | Grok Bot（单聊 / 多人群组 / 实时目录与状态同步 / 25×11 官方动画）· OpenAI Dot |
| **本地 / 云端 Coding Agents** | Codex · Claude Agent · Google Antigravity · Cline · Pi · OpenCode · Kilo Code · DeepSeek Harness |
| **资讯订阅平台** | Telegram · X · YouTube · 知乎 · LinkedIn · Reddit · 内部 AI 发布频道（`chat.create --kind channel`） |
| **基础设施与扩展** | Library 全景文件预览 · SSH/SFTP 云主机与多标签终端 · `⌘K` 全局超级检索 · `plugin.*` 外部插件接口 |

### CLI-First 架构与权限边界

所有业务能力沉淀在经过鉴权的 **Node Core** 中：桌面端、Web 浏览器、CLI 命令与 AI 员工工具走**同一套协议与权限策略**，UI 永不绕过 Core 边界。

```mermaid
flowchart LR
  UI["Desktop App (Electron) / Web UI"] --> Core["Authenticated Node Core"]
  CLI["aexus-bot CLI / Agent Tools"] --> Core
  Core --> Chats["Unified Chats (Web AI · Cloud Bots · Fresh-Spawn Board)"]
  Core --> Agents["Multi-Engine Bots (Local & SSH Hosts · Editable Categories)"]
  Core --> Sched["Persistent Scheduler (LaunchAgent · ⌘Q Tray Guard)"]
  Core --> Channels["Channels & Library (SQLite FTS5 · SFTP · Omni-Search)"]
```

- **稳定身份与隔离**：员工引擎创建即锁定，本地工作区、浏览器 Cookie 分区与云主机目录显式隔离；跨版本升级保留原生会话与历史记录。
- **细粒度授权**：Secretary / Governor / Manager 权限严格来源于角色策略；工作区、资料库、讨论板与外部 Bot 按资源粒度授权 `read / write / create`。
- **采集解耦**：社交媒体抓取与服务端采集由独立开源项目 [xhs_publisher](https://github.com/Daijunfan/xhs_publisher) 维护，Aexus Bot 专注订阅管理、阅读分析与多智能体协作闭环。

---

## 快速开始

### 环境要求

- **Node.js 22.18+**（使用 Pi 引擎需 **22.19+**）与 npm
- **Python 3** 与 **OpenSSH**（用于 macOS 打包与 SSH 云主机工作流）

### 本地开发运行

```bash
git clone https://github.com/Daijunfan/Aexus-Bot.git
cd Aexus-Bot
npm ci
npm run setup
npm run build:plugins
npm run build
npm run dev
```

### macOS 一键打包与安装

```bash
python3 build.py
npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force
```

### Linux / 远程 Web 后端部署

```bash
npm run build:server
npm run build:web
node bin/agents serve --web --port 5151
```

在另一终端执行 `node bin/agents web token` 获取令牌后访问 `http://127.0.0.1:5151`。更多桌面端、远程主机与 systemd 服务配置见 [部署指南](docs/DEPLOYMENT.md)。

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [API.md](API.md) | 完整 CLI / Core API 命令参考与 JSON Schema |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Core、Renderer、多引擎适配与数据隔离架构 |
| [PERMISSIONS.md](PERMISSIONS.md) | 角色策略、Secretary 治理边界与资源授权模型 |
| [ENGINE_CAPABILITIES.md](ENGINE_CAPABILITIES.md) | 全部 Coding Agent 引擎能力矩阵 |
| [docs/CHATS_API.md](docs/CHATS_API.md) | Unified Chats、Fresh-Spawn Board、Skills 与分类 API |
| [docs/SCHEDULER.md](docs/SCHEDULER.md) | 定时任务规则、事件触发与 `⌘Q` 后台持久化机制 |
| [docs/CHANNELS.md](docs/CHANNELS.md) | 订阅频道、内部发布频道与采集器接入说明 |
| [docs/BOT_WORKERS.md](docs/BOT_WORKERS.md) | Grok Bots 与 OpenAI Dot 协议与中转说明 |
| [docs/GROUP_COLLABORATION.md](docs/GROUP_COLLABORATION.md) | 多成员群聊、路由与协作规范 |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | macOS / Windows / Linux Web 生产部署手册 |
| [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) | 安全边界、验证规范与贡献指南 |

---

## 许可

本项目代码采用 **GNU GPL v3** 协议开源。详见 [LICENSE](LICENSE) · [许可说明](LICENSING.md) · [第三方声明](THIRD_PARTY_NOTICES.md)。
