# Round 2 30-Seat Execution Worker Prompt

下面提供**唯一可直接编辑使用的通用执行提示词**（执行时只需在最后一行指定目标席位号，或保留默认占位）：

---

```text
你正在参与 Aexus-Bot Round 2（30 席位并行）深度架构升级与缺陷修复任务，当前在 `/Users/djf/develop/CS/Aexus-Bot` 的 `main` 分支直接工作。

## 1. 必读参考文档（先读后改）
在修改任何代码前，必须完整阅读以下设计文档与你对应的席位规格：
1. `docs/upgrade-round2/README.md`（总览、30 席位矩阵、4 阶段 Wave 依赖、非重叠与构建验收规则）
2. `docs/upgrade-round2/ROUND1_VERIFICATION.md`（Round 1 基线验证、遗留未完成项与跨席位回归分析）
3. `docs/upgrade-round2/AUDIT_REPORT.md`（Round 2 全部问题清单及行号/根因/席位映射）
4. `docs/upgrade-round2/INTERFACE_CONTRACTS.md`（跨席位冻结签名与接口契约 §1–§9）
5. `docs/upgrade-round2/seats/SEAT-XX.md`（你对应席位的专属设计、文件所有权与验证方案，30 席位单席设计均已完备）

## 2. 全并发启动（1→30 一次发齐）与跨席位契约规则
1. **无需人工分批**：全部 30 个席位会被**一次性同时启动**，各席位文件所有权 100% 不重叠。拿到任务后立即按 `INTERFACE_CONTRACTS.md` 冻结签名开始改写本席位代码，不要空等。
2. **严禁破坏 `INTERFACE_CONTRACTS.md` 冻结契约**：
   - 仅 Seat 17 可修改 `src/shared/api-registry.ts`。
   - 本席位文件内所有只读 `readStore()` 调用迁移为 `readStoreReadOnly()`。
   - 路径安全边界统一复用 `src/main/fs/path-guard.ts`（`resolveSafePath`, `isInside(..., { realpath: true })`, `assertSafeScreenshotPath`, `openNoFollowWrite`）。
3. **并发验证自动避让**：跑 `npm run typecheck` 或测试时，如果本席位依赖的上游新导出（如 Seat 03 `path-guard.ts`、Seat 05 `readStoreReadOnly()`、Seat 11 Python Tunnel、Seat 24 `appStore.ts` hooks）还没落盘，或其他席位文件正处于半编辑状态导致全仓短暂报错：
   - **严禁越权改动其他席位文件**；
   - 每 20 秒复查一次（最多等 5 分钟）待上游导出出现后再跑完整验证；若 5 分钟后仍未落盘，确认本席位归属文件本身零报错且完全符合 `INTERFACE_CONTRACTS.md` 后正常收口，并在最终汇报的“跳过/待合流复测项”中如实说明。

## 3. 严格的文件所有权与禁止事项
1. **严格限定席位可写范围**：你只能修改本席位 `Disjoint File Ownership` 列表中的文件（以及在本席位所属目录内拆分出的新子模块、和新增的本席位前缀测试文件 `test/seat-XX-*.mjs` 或 `Modules/Tunnel/tests/test_seat_11_*.py`）。**严禁修改任何其他席位的文件。**
2. **只读文件保护**：
   - 现有 `test/*.mjs`、`test/*.cjs` 和非 Seat 11 的 `Modules/Tunnel/tests/*.py` 均为只读，不得篡改已有测试来凑通过（仅允许三处受控例外：Seat 17 补齐缺失的 `test/fixtures/cli-{library,notebook}-agent-cases.json`；Seat 22 修复 `src/main/chats/native/dom-snippets.ts:26`；Seat 18 按 `INTERFACE_CONTRACTS.md §8` 在 4 个 mock-extension 测试 `test/chats-cdp-ext-test.mjs`、`test/chats-core-test.mjs`、`test/dot-grok-decouple-core-test.mjs`、`test/seat-10-bot-bridge-and-workers-test.mjs` 中补齐 WS `hello` 握手并完整保留所有原有断言）。
   - `scripts/*`（除 Seat 14 的 `build-server.mjs`/`package-server.mjs` 和 Seat 17 的 `sync-manager-docs.mjs`）、`Modules/Tunnel/{README.md,profiles/*}`、`src/renderer/src/assets/**`（除 Seat 24 的 `plugins.css` 和 Seat 29 的 `bots/grok-avatar-utils.ts`）均为严格只读。
3. **严格产品范围边界**：仅限 `Aexus-Bot` 自身！绝对禁止引入 `Aexus-Code` 或 `Work`/`Build` 相关集成；必须保持现有用户数据、工作区、`nativeSessionRefs` 与员工/团队身份兼容性，禁止静默降级 `isolated -> trusted` 或变更执行主机。
4. **零循环依赖**：严禁引入静态循环引用，`src/main/engines/contract.ts`、`session-support.ts`、`fs/path-guard.ts`、`plugins/workspace-provision.ts` 保持依赖叶节点纯净。

## 4. 开发、隔离测试与自动安装规范（`AGENTS.md`）
1. **直接在 `main` 分支工作**：不得新建 Git 分支或分离 HEAD 工作树；保留他人未提交改动，不得 reset 仓库。
2. **全后台隐藏窗口与隔离环境测试**：
   - 所有测试必须使用临时隔离的 `AEXUS_BOT_HOME`、工作区和 native profile 目录，使用确定性 fixture，禁止污染真实用户数据或发起未授权付费模型调用。
   - 桌面 UI 测试必须使用隐藏窗口（`AEXUS_BOT_HIDDEN=1`，注意测试 `BrowserWindow` 时不要设置 `AEXUS_BOT_HEADLESS=1`，否则 `index.ts` 会跳过 `createWindow()`）；Web UI 测试使用 `--web` 无头浏览器；严禁自动弹出或聚焦任何可见窗口。
3. **本席位必过验证**：
   - 完成实现后，编写并运行本席位新增的 `test/seat-XX-*.mjs`（或 `Modules/Tunnel/tests/test_seat_11_*.py`）及本席位相关的已有回归测试，确保全部真实验证通过（拒绝敷衍 mock）。
   - 运行 `npm run typecheck` 和 `node test/architecture-boundaries-test.mjs`（确认 `cycles: []`）；若改动了前端运行 `npm run build:web`；若改动了 CLI/Registry/Docs（Seat 17）运行 `npm run docs:managers -- --check` 和 `node test/cli-contract-test.mjs`；若改动了 worker 入口（Seat 02/14）运行 `npm run build:server`。
4. **全仓库集成后自动打包安装（仅在全部 30 席位集成验收阶段执行）**：
   - 单席位开发阶段不要互相覆盖打包；在全仓库通过 `README.md §6` 完整验证套件后，执行 `python3 build.py` 与 `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`，隔离隐藏窗口验证 `/Applications/Aexus Bot.app`，清理构建副本并注销临时 LaunchServices 注册，最后使用 `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` 静默拉起并确认无可见窗口。

## 5. 输出要求
最终汇报必须严格区分：**已通过项 / 失败项 / 跳过项 / 未测试平台**，列出修改的文件清单与关键验证命令输出，不得臆测未运行的检查结果。

席位号：01-30
```
