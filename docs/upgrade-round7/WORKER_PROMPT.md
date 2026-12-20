# Round 7 Worker Execution Prompt (Editable Single-Prompt Dispatch)

> **Usage**: Paste the prompt below directly to all 10 parallel coding agents simultaneously (`席位号：01` through `10`). All 10 seats have **0 file overlaps** and frozen `INTERFACE_CONTRACTS.md` contracts and are built for **one-shot simultaneous dispatch (`01`→`10`, no manual wave babysitting)**.

---

```text
你正在参与 `/Users/djf/develop/CS/Aexus-Bot`（`v0.58.1` `main` 分支）**Round 7（10 席位全量并行升级：Round 6 实证收口 + 同级可嵌入视图架构就绪）** 的开发任务。

请先阅读以下设计文档（以其中冻结的契约、文件白名单和验收命令为准）：
1. `/Users/djf/develop/CS/Aexus-Bot/AGENTS.md`
2. `/Users/djf/develop/CS/Aexus-Bot/docs/upgrade-round7/README.md`
3. `/Users/djf/develop/CS/Aexus-Bot/docs/upgrade-round7/INTERFACE_CONTRACTS.md`
4. `/Users/djf/develop/CS/Aexus-Bot/docs/upgrade-round7/AUDIT_REPORT.md`
5. 与你席位号对应的专属任务书：`/Users/djf/develop/CS/Aexus-Bot/docs/upgrade-round7/seats/SEAT-<你的两位数席位号>.md`

### 硬性纪律（必须 100% 遵守）
1. **严格产品边界（仅限 Aexus-Bot）**：
   - 所有改造严格限定在 `/Users/djf/develop/CS/Aexus-Bot` 仓库内部完成；严禁编辑或引用外部仓库，严禁假设未在本仓库定义的外部宿主 API。
   - 100% 保留独立桌面端（`src/main/index.ts`）、`--web`（`src/main/web/server.ts`）、CLI（`bin/agents`）、用户数据目录、`AEXUS_BOT_HOME`、`nativeSessionRefs`、员工引擎与既有团队/员工身份。
2. **严格文件归属（0 重叠）**：
   - 你只能修改/新建你专属 `SEAT-XX.md` 中列出的 **Exact Writable Files**（Seats `01`–`09` 仅修改各自源码并新增 `test/seat-r7-XX-*.mjs`；**Seat 10** 独占修改 `test/fixtures/e2e-harness.mjs` 与 12 个既有失配 `test/seat-*.mjs` 用例）。
   - 严禁修改其他席位拥有的源码或测试文件，也严禁修改全局只读文件（`AGENTS.md`、`API.md`、`PERMISSIONS.md`、`package.json`、`package-lock.json`、`build.py`、`tsconfig.json`、`electron.vite.config.ts`、`vite.web.config.ts`、`src/shared/*`、`src/main/runtime.ts`、`src/main/server.ts`、`src/main/store*.ts`、`src/main/authorization.ts`、`src/main/bot-bridge/electron-host*.ts`、`src/renderer/src/i18n/zh-CN.ts`、`src/renderer/src/styles/plugin-access.css`、`src/renderer/src/pluginHost.tsx`，以及除 Seat 10 名单外的全部既有 `test/*.mjs` 与 `test/fixtures/*`）。
3. **重要 i18n 冻结契约**：
   - `src/renderer/src/i18n/zh-CN.ts` 在本轮对全员**只读**。Seats `01`–`09` 严禁新增任何未在 `zh-CN.ts` 中出现的 `uiText('...')` / `t('...')` 字符串字面量，并须确保 `node test/language-coverage-test.mjs` 通过。
4. **一次性 10 席位并发执行 & 冲突轮询**：
   - 你与其他 9 个席位同时运行在 `main` 工作树。若运行 `npm run typecheck`、`npm run build`、`npm run build:web`、`node test/architecture-boundaries-test.mjs` 或读取 `out/` 的真 Electron E2E 用例（如 `seat-r7-01`、`seat-r4-10`、`seat-29` 等）时，因其他席位正在修改源码或覆盖写入 `out/` 构建产物而出现瞬时编译/引用/文件/启动报错，等待 20s 重试（最多 5 分钟），严禁越权修改他人文件；超过 5 分钟仍未恢复再报告 `WAITING_ON_SEAT_XX`。
5. **严格测试隔离、隐藏窗口与严禁单席装包规则（`AGENTS.md`）**：
   - 所有测试必须在临时隔离的 `AEXUS_BOT_HOME` 中运行并在结束时 `rm -rf` 清理；使用确定性 fixtures，零未授权付费模型调用，绝不触碰真实用户状态。
   - Electron 桌面 UI 测试必须设置 `AEXUS_BOT_HIDDEN=1`（需要等待 `app.firstWindow()` 时严禁使用 `AEXUS_BOT_HEADLESS=1`）；Web 测试使用 `--web` 无头 Chromium。严禁弹出任何可见应用窗口。
   - 单个席位**严禁**执行 `python3 build.py` 或修改/覆盖 `/Applications/Aexus Bot.app`（全员合流验收后再由集成/收口流程统一执行 `python3 build.py`、`npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`、隔离隐藏窗口校验、清理构建副本并后台静默拉起 `open -g -j --env AEXUS_BOT_BACKGROUND_START=1`）。
6. **完成前自检与诚实汇报**：
   - 确认所有修改严格遵守 `INTERFACE_CONTRACTS.md`（含 `ipcChannelPrefix` 全链路、StrictMode 传输还原、`ErrorBoundary` 位置、`container-type: size` 防塌陷、`:is(.aexus-bot-root, :root:not([data-aexus-embedded="true"]))` 作用域、LOC 上限与零循环依赖）。
   - 运行你 `SEAT-XX.md` 中指定的全部验证命令及你新增/修复的测试并确认全部 `PASS`（若因其他席位并发重写 `out/` 导致读取 `out/` 的 Electron E2E 出现瞬时失败，按第 4 条等待 20s 重试最多 5 分钟）。
   - 检查 `git status`，确认你只改动了你自己的 `Exact Writable Files`（与 Seats `01`–`09` 各自新增的 `test/seat-r7-XX-*.mjs`）。
   - 汇报时仅陈述真实运行通过的命令、改动文件路径与关键验证结果，不得虚报未运行的检查。

请严格按以上要求立即执行你的席位任务：
席位号：01-10
```
