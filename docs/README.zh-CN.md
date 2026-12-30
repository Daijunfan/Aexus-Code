<p align="center">
  <img src="assets/aexus-logo.png" width="88" alt="Aexus Code 黑白标志" />
</p>

<h1 align="center">Aexus Code</h1>

<p align="center">
  <strong>开源多智能体 IDE · Code 编程 · Nexus 协作 · Insight 探索</strong><br/>
</p>

<p align="center">
  <a href="https://github.com/Daijunfan/Aexus-Code/releases"><img src="https://img.shields.io/badge/Release-v1.3.32%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-0284c7?style=flat-square" alt="预编译发行版 v1.3.32" /></a>
  <a href="../LICENSE.txt"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=flat-square" alt="MIT License" /></a>
  <a href="https://open-vsx.org/"><img src="https://img.shields.io/badge/Extensions-Open%20VSX-6366f1?style=flat-square" alt="Open VSX 开源扩展市场" /></a>
  <img src="https://img.shields.io/badge/Views-Code%20%7C%20Nexus%20%7C%20Insight-2563eb?style=flat-square" alt="Code | Nexus | Insight" />
  <img src="https://img.shields.io/badge/Native%20Engines-8%20BYO--CLI%20Agents-059669?style=flat-square" alt="8 大本机原生编码引擎" />
</p>

<p align="center">
  <a href="../README.md">English</a> · <strong>简体中文</strong> · <a href="ARCHITECTURE.md">架构总览</a> · <a href="ADE.md">Build 与 CLI 指南</a> · <a href="gallery.md">视觉图集</a> · <a href="../SECURITY.md">安全模型</a> · <a href="../CHANGELOG.md">更新日志</a> · <a href="../CONTRIBUTING.md">贡献指南</a> · <a href="../CODE_OF_CONDUCT.md">行为准则</a>
</p>

<p align="center">
  <img src="screenshots/build-workspace-dark.png" width="100%" alt="Aexus Code Build 模式 — 多引擎编码智能体 IDE 与左栏嵌套会话树" />
</p>

## Code、Nexus 和 Insight

从标题栏依次选择 **Code**、**Nexus** 或 **Insight**。快捷键 `⌃⌘W` / `Ctrl+Alt+W` 在 Code 和 Nexus 之间切换。原有的 Build、Work、Explore 快捷键和上次打开的视图保持不变。

### `Code` — 多引擎编码智能体 IDE

- **8 大本机原生编码引擎**：统一接入 **Google Antigravity**、**Claude Code**、**Codex**、**OpenCode**、**Kilo Code**、**Pi**、**Cline** 与 **DeepSeek Harness (DSH)**，完整保留各引擎原生的鉴权、配置、套餐余量与会话记录。
- **本机与 SSH 远端主机**：每个本地仓库或 `aexus-ssh://` 远端目录都是独立项目，支持零服务端 SSH 终端、远端文件编辑与 Git 差异对比。
- **智能体驱动的无箭头左栏嵌套会话拓扑**：在左侧 `Projects` 栏右键任意项目即可在 **Show Files** 与 **Show Sessions** 间切换；采用无折叠箭头的清晰层级视图，由智能体与 **`Build` 秘书** 通过控制平面 CLI 统一维护递进关系（禁止手动拖拽错乱）。
- **零重载跨页面会话管理**：通过主区多页面（`page new / switch / move / project`）、右侧实时 `Sessions`（`All` / `Running` / `Idle`）面板、`aexus-code ade` CLI 与 **`Build` 秘书**（`⌥⌘N`）协同调度多项目会话。

### Nexus 多智能体协作

运行 `nexus serve --web` 启动独立服务。Aexus Code 会识别本机服务并自动登录。浏览器访问 `http://127.0.0.1:5151`，使用 `nexus web token` 在本机获取登录令牌。

CLI、Nexus 视图和浏览器共享私聊、群组、频道和员工状态。退出 IDE 后，服务继续运行。如需使用其他站点，启动 IDE 前将 `AEXUS_WORK_URL` 设为该站点的 HTTPS 源地址，进入 Nexus 后登录。

<p align="center">
  <img src="screenshots/work-nexus.png" width="100%" alt="Aexus Code Work 中的 Nexus 群聊" />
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
