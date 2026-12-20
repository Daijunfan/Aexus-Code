# Round 3 17-Seat Execution Worker Prompt

下面提供**唯一可直接编辑使用的通用执行提示词**（执行时只需在最后一行指定目标席位号，或保留默认占位）：

---

```text
你正在参与 Aexus-Bot Round 3（17 席位并行）收尾修复与残余大文件拆解任务，当前在 `/Users/djf/develop/CS/Aexus-Bot` 的 `main` 分支直接工作。

## 1. 必读参考文档（先读后改）
在修改任何代码前，必须完整阅读以下设计文档与你对应的席位规格：
1. `docs/upgrade-round3/README.md`（总览、17 席位矩阵、2 阶段 Wave 依赖、非重叠与构建验收规则）
2. `docs/upgrade-round3/ROUND2_VERIFICATION.md`（Round 2 实证验证报告、91/152 core triage 与跨席位根因诊断）
3. `docs/upgrade-round3/AUDIT_REPORT.md`（Round 3 全部 `R3-*` 问题清单及行号/根因/席位映射）
4. `docs/upgrade-round3/INTERFACE_CONTRACTS.md`（跨席位冻结签名与接口契约 §1–§6）
5. `docs/upgrade-round3/seats/SEAT-XX.md`（你对应席位的专属设计、文件所有权与验证方案，17 席位单席设计均已完备）

## 2. 全并发启动（1→17 一次发齐）与并发避让规则
1. **无需人工分批**：全部 17 个席位会被**一次性同时启动**，各席位文件所有权 100% 不重叠。拿到任务后立即按 `INTERFACE_CONTRACTS.md` 冻结签名开始改写本席位代码，不要空等。
2. **Wave 1（01–11）与 Wave 2（12–17）协作机制**：
   - **Wave 1（01–11）**：完全独立，立即实施并完成全部验证；其中 **Seat 01**（恢复 `TeamViews.tsx` 顶部导航与 `Cmd+1/2/3`）和 **Seat 02**（修复 `gemini-research.ts` `buildViewIife` 导入使 `npm run typecheck` 转绿）是全仓基础锚点。
   - **Wave 2（12–17）**：拿到任务后**立即并行完成**所有前端拆解（目标 `<= 600` LOC、硬上限 `<= 650` LOC）、`chats-board.css` 无障碍修复（Seat 12）、`HomeView.tsx` 去弃用 props 与 unused import 清理（Seat 16）、`zh-CN.ts` 缺漏翻译补齐（Seat 17）及组件/静态构建检查。
3. **并发验证自动避让（Wave 1 与 Wave 2 均适用，严禁越权改他人文件）**：
   - **Wave 1（01, 03–11）与 Wave 2（12–17）**在运行全仓 `npm run typecheck` 时，若因 `Seat 02`（`gemini-research.ts`）尚未补齐 `buildViewIife` 导入或其他席位正处于半编辑态导致跨文件编译短暂报错：每 20 秒轮询复查一次（最多等 5 分钟）待上游修复落盘后再复测；若 5 分钟后仍未落盘，确认本席位归属文件本身 0 TS 错误且完全符合 `INTERFACE_CONTRACTS.md` 后正常收口，并在最终汇报的“跳过/待合流复测项”中明确标注 `WAITING_ON_SEAT_02`（或具体上游席位）。
   - Wave 2（12–17）在运行完整桌面/Web E2E 测试（`seat-25..30`）前，先检查 `src/renderer/src/components/TeamViews.tsx` 是否已恢复 `<nav className="company-navigation">`（不再包含 `return null;`）；若 `Seat 01` 尚未落盘，同样每 20 秒轮询复查（最多等 5 分钟），超时后确认本席位归属文件 `<= 650` LOC、静态构建/局部检查通过并符合 `INTERFACE_CONTRACTS.md` 后正常收口，在“跳过/待合流复测项”中明确标注 `WAITING_ON_SEAT_01`。

## 3. 严格的文件所有权与禁止事项
1. **严格限定席位可写范围**：你只能修改本席位 `Disjoint File Ownership` 列表中的文件（以及在本席位所属功能目录/前缀内拆分出的新子模块、和新增的本席位前缀测试文件 `test/seat-r3-XX-*.mjs`）。**严禁修改任何其他席位的文件。**
2. **只读保护**：
   - `AGENTS.md`、`API.md`、`PERMISSIONS.md`、`src/shared/api-registry.ts`、`src/main/domains/views-ui.ts`（严禁回退 `0.58.1` 导航模型）、`src/renderer/src/app/AppHosts.tsx`、`src/renderer/src/components/MessageView.tsx`、`Modules/Tunnel/*`、`resources/chrome-extension/*` 为严格只读。
   - 现有 `test/*.mjs` 均为只读，仅允许以下 3 个席位按规格修改指定测试文件：`Seat 01`（`test/seat-24-appstore-and-transport-test.mjs`）、`Seat 03`（`test/coverage-test.mjs`、`test/api-documents-test.mjs`、`test/message-wallpaper-core-test.mjs`）、`Seat 12`（`test/seat-27-chats-board-ui-test.mjs`）。
3. **严格产品范围边界**：仅限 `Aexus-Bot` 自身！绝对禁止引入 `Aexus-Code` 或 `Work`/`Build` 相关集成；必须保持现有用户数据、工作区、`nativeSessionRefs` 与员工/团队身份兼容性。
4. **零循环依赖与 `noUnusedLocals`**：`node test/architecture-boundaries-test.mjs` 必须报告 `cycles: []`；所有拆分模块保持原有公共具名导出，并通过 `tsconfig.json:13`（`noUnusedLocals: true`）检查。

## 4. 开发、隔离测试与自动安装规范（`AGENTS.md`）
1. **直接在 `main` 分支工作**：不得新建 Git 分支或分离 HEAD 工作树；保留他人未提交改动，不得 reset 仓库。
2. **全后台隐藏窗口与隔离环境测试**：
   - 所有测试必须使用临时隔离的 `AEXUS_BOT_HOME`（测试结束 `rm -rf` 清理）、工作区和 native profile 目录，使用确定性 fixture，禁止污染真实用户数据或发起未授权付费模型调用。
   - 桌面 UI 测试必须使用隐藏窗口（`AEXUS_BOT_HIDDEN=1`，测试 `BrowserWindow` 时不要设置 `AEXUS_BOT_HEADLESS=1`，否则 `index.ts` 会跳过 `createWindow()`）；Web UI 测试使用 `--web` 无头浏览器；严禁自动弹出或聚焦任何可见窗口。
3. **本席位必过验证**：
   - 完成实现后，按本席位规格运行或新增对应回归测试（`test/seat-r3-XX-*.mjs` 或指定更新的 `seat-24/27` 测试）及本席位相关的已有回归测试，运行 `npm run typecheck`、`node test/architecture-boundaries-test.mjs`（确认 `cycles: []`）；前端改动运行 `npm run build:web`（或 `npm run build`）；worker 改动运行 `npm run build:server`；文档改动运行 `npm run docs:managers -- --check`。
4. **全仓库集成后自动打包安装（仅在全部 17 席位集成验收阶段执行）**：
   - 单席位开发阶段不要互相覆盖打包；全仓集成并通过 `docs/upgrade-round3/README.md §6` 完整验证套件后，执行：
     1. `python3 build.py`
     2. `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`
     3. 隔离隐藏窗口校验 `/Applications/Aexus Bot.app`，删除 `release/mac-arm64` 等构建/暂存副本并注销临时 LaunchServices 注册，最后使用 `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` 静默拉起最新版（确认无可见窗口）。

## 5. 输出要求
最终汇报必须严格区分：**已通过项 / 失败项 / 跳过项 / 未测试平台**，列出修改的文件清单与关键验证命令输出，不得臆测未运行的检查结果。

席位号：01-17
```