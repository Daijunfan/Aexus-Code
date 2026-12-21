<p align="center">
  <img src="assets/aexus-logo.png" width="88" alt="Aexus Code 黑白标志" />
</p>

<h1 align="center">Aexus Code</h1>

<p align="center">
  <strong>开源双模式多智能体编程 IDE（<code>Build</code>）与完全解耦的 Cloud Bots 工作区（<code>Work</code>）</strong><br/>
</p>

<p align="center">
  <a href="https://github.com/Daijunfan/Aexus-Code/releases"><img src="https://img.shields.io/badge/Release-v1.3.32%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-0284c7?style=flat-square" alt="预编译发行版 v1.3.32" /></a>
  <a href="../LICENSE.txt"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=flat-square" alt="MIT License" /></a>
  <a href="https://open-vsx.org/"><img src="https://img.shields.io/badge/Extensions-Open%20VSX-6366f1?style=flat-square" alt="Open VSX 开源扩展市场" /></a>
  <img src="https://img.shields.io/badge/Modes-Build%20%7C%20Work%20Dual%20Mode-2563eb?style=flat-square" alt="Build | Work 双模式" />
  <img src="https://img.shields.io/badge/Native%20Engines-8%20BYO--CLI%20Agents-059669?style=flat-square" alt="8 大本机原生编码引擎" />
</p>

<p align="center">
  <a href="../README.md">English</a> · <strong>简体中文</strong> · <a href="ARCHITECTURE.md">架构总览</a> · <a href="ADE.md">Build 与 CLI 指南</a> · <a href="gallery.md">视觉图集</a> · <a href="../SECURITY.md">安全模型</a> · <a href="../CHANGELOG.md">更新日志</a> · <a href="../CONTRIBUTING.md">贡献指南</a> · <a href="../CODE_OF_CONDUCT.md">行为准则</a>
</p>

<p align="center">
  <img src="screenshots/build-workspace-dark.png" width="100%" alt="Aexus Code Build 模式 — 多引擎编码智能体 IDE 与左栏嵌套会话树" />
</p>

## `Build | Work` 双模式工作台

Aexus Code 通过顶部标题栏的 **`Build | Work`** 切换器（快捷键 `⌃⌘W` / `Ctrl+Alt+W`）将工程编码与日常 Cloud Bots 协作彻底解耦，确保工程侧会话与外联 Bot 运行时完全隔离。

### `Build` — 多引擎编码智能体 IDE

- **8 大本机原生编码引擎**：统一接入 **Google Antigravity**、**Claude Code**、**Codex**、**OpenCode**、**Kilo Code**、**Pi**、**Cline** 与 **DeepSeek Harness (DSH)**，完整保留各引擎原生的鉴权、配置、套餐余量与会话记录。
- **本机与 SSH 远端主机**：每个本地仓库或 `aexus-ssh://` 远端目录都是独立项目，支持零服务端 SSH 终端、远端文件编辑与 Git 差异对比。
- **智能体驱动的无箭头左栏嵌套会话拓扑**：在左侧 `Projects` 栏右键任意项目即可在 **Show Files** 与 **Show Sessions** 间切换；采用无折叠箭头的清晰层级视图，由智能体与 **`Build` 秘书** 通过控制平面 CLI 统一维护递进关系（禁止手动拖拽错乱）。
- **零重载跨页面会话管理**：通过主区多页面（`page new / switch / move / project`）、右侧实时 `Sessions`（`All` / `Running` / `Idle`）面板、`aexus-code ade` CLI 与 **`Build` 秘书**（`⌥⌘N`）协同调度多项目会话。

### `Work` — 完全解耦的 Cloud Bots 工作区

- **严格权限与进程隔离**：`Work` 运行于独立的嵌入式 `WebContentsView` 与精简的资源导向型后端 API 之上，拥有专属的 **`Work` 作用域秘书**，零权限触碰 `Build` IDE 内部状态或 ADE 控制令牌。
- **原生 Cloud Bots（`Dot` 与 `Grok Bot`）**：提供协议直连的流式响应、文件/图片上传、PKCE/Web 鉴权同步与多 Bot 群组协作。

<p align="center">
  <img src="screenshots/work-cloud-bots-dark.png" width="100%" alt="Aexus Code Work 模式 — 独立解耦的 Dot 与 Grok Bot 工作区" />
</p>

更多嵌套团队拓扑与浅色主题实机截图请查看 **[视觉图集](gallery.md)**，完整命令说明请参考 **[Build 与 CLI 指南](ADE.md)**。

## 快速开始与源码构建

```bash
# 1. 安装依赖并转译核心与扩展
./scripts/aexus-env.sh pnpm install
./scripts/aexus-env.sh pnpm run transpile-client
./scripts/aexus-env.sh node extensions/aexus-agents/esbuild.mts

# 2. 运行独立聊天扩展单元测试
./scripts/aexus-env.sh node --test --experimental-strip-types extensions/aexus-agents/test/*.test.*

# 3. 从源码启动开发版
./scripts/aexus-env.sh ./scripts/code.sh

# 4. 打包 macOS 发行版（或使用 ./scripts/aexus-install.sh 热更新本机应用）
ARCH=$(uname -m | sed 's/x86_64/x64/')
./scripts/aexus-env.sh pnpm run gulp "vscode-darwin-${ARCH}"
```

## 架构文档与开源许可

- **架构、图集与安全模型**：[`docs/ARCHITECTURE.md`](ARCHITECTURE.md) · [`docs/ADE.md`](ADE.md) · [`docs/gallery.md`](gallery.md) · [`SECURITY.md`](../SECURITY.md) · [`CONTRIBUTING.md`](../CONTRIBUTING.md) · [`CODE_OF_CONDUCT.md`](../CODE_OF_CONDUCT.md) · [`CHANGELOG.md`](../CHANGELOG.md)。
- **开源许可**：基于 Microsoft [`Code - OSS`](https://github.com/microsoft/vscode) 衍生开发并遵循 **[MIT License](../LICENSE.txt)**。
