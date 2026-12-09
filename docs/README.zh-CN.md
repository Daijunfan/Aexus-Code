<p align="center">
  <img src="assets/aexus-logo.png" width="88" alt="Aexus Code 黑白标志" />
</p>

<h1 align="center">Aexus Code</h1>

<p align="center">
  <strong>开源轻量跨机多智能体编排环境（ADE）与镜像对称 IDE</strong><br/>
</p>

<p align="center">
  <a href="https://github.com/Daijunfan/Aexus-Code/actions/workflows/aexus-ci.yml"><img src="https://github.com/Daijunfan/Aexus-Code/actions/workflows/aexus-ci.yml/badge.svg" alt="Aexus Code CI" /></a>
  <a href="https://github.com/Daijunfan/Aexus-Code/releases"><img src="https://img.shields.io/badge/Release-v1.1.0%20%C2%B7%20macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-0284c7?style=flat-square" alt="预编译发行版 v1.1.0" /></a>
  <a href="../LICENSE.txt"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=flat-square" alt="MIT License" /></a>
  <a href="https://open-vsx.org/"><img src="https://img.shields.io/badge/Extensions-Open%20VSX-6366f1?style=flat-square" alt="Open VSX 开源扩展市场" /></a>
  <img src="https://img.shields.io/badge/Modes-ADE%20%E2%87%84%20IDE%20Symmetry-2563eb?style=flat-square" alt="ADE IDE 镜像对称" />
  <img src="https://img.shields.io/badge/Native%20Engines-8%20BYO--CLI%20Agents-059669?style=flat-square" alt="8 大本机原生编码引擎" />
</p>

<p align="center">
  <a href="../README.md">English</a> · <strong>简体中文</strong> · <a href="ARCHITECTURE.md">架构总览</a> · <a href="gallery.md">视觉图集</a> · <a href="../SECURITY.md">安全模型</a> · <a href="../CHANGELOG.md">更新日志</a> · <a href="../CONTRIBUTING.md">贡献指南</a> · <a href="../CODE_OF_CONDUCT.md">行为准则</a>
</p>

<p align="center">
  <img src="promo/aexus-01-flagship-command-center-dark.png" width="100%" alt="Aexus Code ADE 指挥中心" />
</p>

## 当前 main 分支的 Engineering

从项目侧栏打开 Engineering。Aexus-Code 连接独立的 Aether 服务，显示与 Chrome 同步的 Worktree、组织图、事实 DAG 和白板。点击员工会在原生 Chat 侧栏打开会话，支持思考块、工具、文件 Diff 和运行中插话。SSH 主机管理、独立 IDE 聊天和 IDE 切换仍由桌面宿主提供。

本机开发时，将同级 Aexus-Aether 仓库编译出的 `target/release/aether` 放入 PATH，或设置 `AETHER_EXECUTABLE`。旧桌面架构、旧白板命令和对应发布截图归档于 `legacy-electron-v1.1.0`。

## 快速开始与源码构建

```bash
# 1. 安装依赖并快速转译核心与扩展
./scripts/aexus-env.sh pnpm install
./scripts/aexus-env.sh pnpm run build-fast

# 2. 编译并运行 独立 IDE 聊天扩展测试
(cd extensions/aexus-agents && ./../../scripts/aexus-env.sh npm run compile && ./../../scripts/aexus-env.sh npm test)

# 3. 从源码启动开发版（按 Alt+Cmd+A / Alt+Ctrl+A 瞬切 ADE ⇄ IDE）
./scripts/aexus-env.sh ./scripts/code.sh
```

## 架构文档与开源许可

- **架构、图集与安全模型**：[`docs/ARCHITECTURE.md`](ARCHITECTURE.md) · [`docs/gallery.md`](gallery.md) · [`SECURITY.md`](../SECURITY.md) · [`CONTRIBUTING.md`](../CONTRIBUTING.md) · [`CHANGELOG.md`](../CHANGELOG.md)。
- **开源许可**：基于 Microsoft [`Code - OSS`](https://github.com/microsoft/vscode) 衍生开发并遵循 **[MIT License](../LICENSE.txt)**。
