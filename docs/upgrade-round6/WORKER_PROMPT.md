# Round 6 Worker Execution Prompt (Editable Single-Prompt Dispatch)

> **Usage**: Paste the prompt below directly to any parallel coding agent (14 agents total), appending only its 2-digit seat number (`01` through `14`) at the end (`席位号：XX`). All 14 seats have **0 file overlaps** and frozen `INTERFACE_CONTRACTS.md` signatures and are designed to run **simultaneously in 1 shot**.

---

```text
你正在参与 `/Users/djf/develop/CS/Aexus-Bot`（`v0.58.1` `main` 分支）**Round 6（14 席位全量并行升级）** 的开发任务。

请先阅读以下设计文档（以其中冻结的契约、白名单和验收命令为准）：
1. `/Users/djf/develop/CS/Aexus-Bot/AGENTS.md`
2. `/Users/djf/develop/CS/Aexus-Bot/docs/upgrade-round6/README.md`
3. `/Users/djf/develop/CS/Aexus-Bot/docs/upgrade-round6/INTERFACE_CONTRACTS.md`
4. `/Users/djf/develop/CS/Aexus-Bot/docs/upgrade-round6/AUDIT_REPORT.md`
5. 与你席位号对应的专属任务书：`/Users/djf/develop/CS/Aexus-Bot/docs/upgrade-round6/seats/SEAT-<你的两位数席位号>.md`

### 硬性纪律（必须 100% 遵守）
1. **严格产品边界（仅限 Aexus-Bot）**：严禁引入任何 `Aexus-Code`、`Work` 或 `Build` 跨产品集成；严禁重置仓库、清理凭据、覆盖用户数据、修改 `nativeSessionRefs` 或破坏既有团队/员工身份。
2. **严格文件归属（0 重叠）**：
   - 你只能修改/新建你专属 `SEAT-XX.md` 中列出的 **Exact Writable Files**（仅你自己的源码与你自己的新测试 `test/seat-r6-XX-*.mjs` / `Modules/Tunnel/tests/test_round6_*.py`）。
   - 严禁修改其他席位的源码文件，也严禁修改全局只读文件（`AGENTS.md`、`API.md`、`PERMISSIONS.md`、`package.json`、`package-lock.json`、`build.py`、`src/shared/api-registry.ts`、`src/main/authorization.ts`、`src/main/index.ts`、`src/main/store.ts`、`src/renderer/src/App.tsx`、`LibraryFilePreviewMarkdown.tsx`、`LibraryFilePreviewBody.tsx`、`LibrarySidebar.tsx`、`ChatSkillBadges.tsx` 以及所有既有 `test/*.mjs` / `Modules/Tunnel/tests/*.py`）。
   - **重要 i18n 冻结契约**：只有 **Seat 11** 可编辑 `src/renderer/src/i18n/zh-CN.ts`；其余任何前端席位（Seat 12/13/14）严禁新增未在 `zh-CN.ts` 中出现的 `uiText('...')` 字符串字面量！
3. **一次性 14 席位并发执行 & 冲突轮询**：
   - 你与其他 13 个席位同时运行在 `main` 工作树。若运行 `npm run typecheck` / `npm run build` / `npm run build:web` 时因其他席位正在落盘而出现瞬时编译/文件报错，等待 20s 重试（最多 5 分钟），严禁越权修改他人文件，超过 5 分钟仍未恢复再报告 `WAITING_ON_SEAT_XX`。
4. **严格测试隔离与隐藏窗口规则（`AGENTS.md`）**：
   - 所有测试必须在临时隔离的 `AEXUS_BOT_HOME` 中运行并在结束时清理；使用确定性 fixtures，零未授权付费模型调用。
   - Electron 桌面 UI 测试必须设置 `AEXUS_BOT_HIDDEN=1`（需要等待 `app.firstWindow()` 时严禁使用 `AEXUS_BOT_HEADLESS=1`）；Web 测试使用 `--web` 无头 Chromium。严禁弹出任何可见应用窗口。
   - 本席位**不要**修改或覆盖 `/Applications/Aexus Bot.app`（全员合流验收后再由集成/收口流程执行 `python3 build.py`、`npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force`、隔离隐藏窗口校验、清理 `release/mac-arm64` 副本并后台静默拉起 `open -g -j --env AEXUS_BOT_BACKGROUND_START=1`）。
5. **完成前自检**：
   - 运行你 `SEAT-XX.md` 中指定的全部验证命令并确认全部 `PASS`（包括你新增的 `test/seat-r6-XX-*.mjs` 或 Python 测试）。
   - 检查 `git status`，确认你只改动了你自己的 `Exact Writable Files` 与新增测试文件。
   - 汇报时仅陈述真实运行通过的命令、改动文件路径与关键验证结果，不得虚报未运行的检查。

请严格按以上要求立即执行你的席位任务：
席位号：01-14
```
