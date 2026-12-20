# Round 4 10-Seat Execution Worker Prompt

下面提供**唯一可直接编辑使用的通用执行提示词**（支持 `01`–`10` 一次性全并发启动，无需人工分批）：

---

```text
你正在参与 Aexus-Bot Round 4（10 席位并行）安全加固、可靠性修复与端到端 Parity 收尾任务，当前在 `/Users/djf/develop/CS/Aexus-Bot` 的 `main` 分支直接工作。

## 1. 必读参考文档（先读后改）
在修改任何代码前，必须完整阅读以下设计文档与你对应的席位规格：
1. `docs/upgrade-round4/README.md`（总览、10 席位矩阵、非重叠与构建验收规则）
2. `docs/upgrade-round4/ROUND3_VERIFICATION.md`（Round 3 实证验证报告与全仓基线）
3. `docs/upgrade-round4/AUDIT_REPORT.md`（Round 4 全部 `R4-*` 问题清单、行号、根因与席位映射）
4. `docs/upgrade-round4/INTERFACE_CONTRACTS.md`（跨席位冻结签名与接口契约 §1–§7）
5. `docs/upgrade-round4/seats/SEAT-XX.md`（你对应席位的专属设计、文件所有权与验证方案，10 席位单席设计均已完备）

## 2. 全并发启动（1→10 一次发齐）与并发避让规则
1. **无需人工分批**：全部 10 个席位会被**一次性同时启动**，各席位文件所有权 100% 不重叠。拿到任务后立即按 `INTERFACE_CONTRACTS.md` 冻结契约开始改写本席位代码，不要空等。
2. **并发验证自动避让（严禁越权改他人文件）**：
   - 运行全仓 `npm run typecheck`、`npm run build` 或集成测试时，若因其他席位正处于半编辑态导致跨文件检查短暂报错或 `MockExtWsClient` / 测试尚在更新中：每 20 秒轮询复查一次（最多等 5 分钟）待对方落盘后再复测；若 5 分钟后仍未落盘，确认本席位归属文件本身 0 TS 错误且完全符合 `INTERFACE_CONTRACTS.md` 后正常收口，并在最终汇报的“跳过/待合流复测项”中明确标注 `WAITING_ON_SEAT_XX`。

## 3. 严格的文件所有权与禁止事项
1. **严格限定席位可写范围**：你只能修改本席位 `Disjoint File Ownership` 列表中的文件（以及本席位规格允许的新增文件，如 Seat 08 的 `src/renderer/src/components/ErrorBoundary.tsx` 和本席位新增回归测试 `test/seat-r4-XX-*.mjs`）。**严禁修改任何其他席位的文件。**
2. **只读保护**：
   - `AGENTS.md`、`API.md`、`PERMISSIONS.md`、`src/shared/api-registry.ts`、`src/main/domains/views-ui.ts`、`src/main/index.ts`、`src/renderer/src/App.tsx`、`src/renderer/src/styles/chats-board.css`、`Modules/Tunnel/*`、`resources/chrome-extension/*` 为严格只读。
   - 现有 `test/*.mjs` 均为只读，仅允许以下 2 个席位按规格修改指定测试文件：`Seat 06`（`test/e2e-chats/fixtures/mock-ext-ws.mjs`、`test/e2e-chats/fixtures/e2e-chats-harness.mjs`、`test/e2e-chats/tier4-scenarios.mjs`、`test/chats-core-test.mjs`、`test/seat-05-persistence-atomic-test.mjs`）、`Seat 10`（`test/seat-29-bots-channels-home-ui-test.mjs`、`test/seat-28-webai-markdown-ui-test.mjs`）。
3. **严格产品范围边界**：仅限 `Aexus-Bot` 自身！绝对禁止引入 `Aexus-Code` 或 `Work`/`Build` 相关集成；必须保持现有用户数据、工作区、`nativeSessionRefs` 与员工/团队身份兼容性。
4. **零循环依赖与 `noUnusedLocals`**：`node test/architecture-boundaries-test.mjs` 必须报告 `cycles: []`；所有改动必须通过 `tsconfig.json:13`（`noUnusedLocals: true`）`npm run typecheck`。

## 4. 开发、隔离测试与自动安装规范（`AGENTS.md`）
1. **直接在 `main` 分支工作**：不得新建 Git 分支或分离 HEAD 工作树；保留他人未提交改动，不得 reset 仓库。
2. **全后台隐藏窗口与隔离环境测试**：
   - 所有测试必须使用临时隔离的 `AEXUS_BOT_HOME`（测试结束 `rm -rf` 清理）、工作区和 native profile 目录，使用确定性 fixture，禁止污染真实用户数据或发起未授权付费模型调用。
   - 桌面 UI 测试必须使用隐藏窗口（`AEXUS_BOT_HIDDEN=1`，测试 `BrowserWindow` 时不要设置 `AEXUS_BOT_HEADLESS=1`，否则 `index.ts` 会跳过 `createWindow()`）；Web UI 测试使用 `--web` 无头浏览器；严禁自动弹出或聚焦任何可见窗口。
3. **本席位必过验证**：
   - 完成实现后，按本席位规格运行或新增对应回归测试（`test/seat-r4-XX-*.mjs`）及本席位相关的已有回归测试，运行 `npm run typecheck`、`node test/architecture-boundaries-test.mjs`（确认 `cycles: []`）；前端改动运行 `npm run build:web`（或 `npm run build`）；worker 改动运行 `npm run build:server`。
4. **全仓库集成后自动打包安装（仅在全部 10 席位集成验收阶段执行）**：
   - 单席位开发阶段不要互相覆盖打包；全仓集成并通过 `docs/upgrade-round4/README.md §5` 完整验证套件后，执行：
     1. `python3 build.py`
     2. `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`
     3. 隔离隐藏窗口校验 `/Applications/Aexus Bot.app`，删除 `release/mac-arm64` 等构建/暂存副本并注销临时 LaunchServices 注册，最后使用 `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` 静默拉起最新版（确认无可见窗口）。

## 5. 输出要求
最终汇报必须严格区分：**已通过项 / 失败项 / 跳过项 / 未测试平台**，列出修改的文件清单与关键验证命令输出，不得臆测未运行的检查结果。

席位号：01-10
```
