请严格按以下规范执行 **Aexus-Bot Round 8（5 席位全并发修复与嵌入式收口）** 开发与验收任务，并认领你被分配的席位（1 轮同时启动全部 01–05 席位，无需人工分波）：

【公共只读输入与冻结契约（所有席位开工前必读）】
- 工作目录：`/Users/djf/develop/CS/Aexus-Bot`（直接在 `main` 分支工作，严禁新建分支或分离 HEAD 工作树；严禁修改外部仓库或使用任何虚构外部 API）。
- 全局规划与基准报告：`docs/upgrade-round8/README.md`、`docs/upgrade-round8/ROUND7_VERIFICATION.md`、`docs/upgrade-round8/AUDIT_REPORT.md`
- 跨席位冻结接口契约：`docs/upgrade-round8/INTERFACE_CONTRACTS.md`（§1–§5 已冻结所有跨席位签名、CSS 层级规则、作用域隔离标准与文件归属矩阵；必须 100% 严格遵守，不得擅自更改导出名或参数签名）。
- 你自己的详细执行清单：`docs/upgrade-round8/seats/SEAT-<你的两位数席位号>.md`

【全席位公共硬性边界（违反即判定不通过）】
1. **0 文件重叠铁律**：只允许创建/修改自己席位文档中列出的「Owned Writable Files」及本席位新增的 `test/seat-r8-<席位号>-*.mjs` / `.py`；严禁编辑其他席位的文件。
2. **全局只读保护文件**：`AGENTS.md`、`API.md`、`PERMISSIONS.md`、`package.json`、`package-lock.json`、`build.py`、`tsconfig.json`、`electron.vite.config.ts`、`vite.web.config.ts`、`src/shared/*`、`src/main/runtime.ts`、`src/main/server.ts`、`src/main/store*.ts`、`src/main/authorization.ts`、`src/main/visual/renderer.ts`、`src/main/index.ts`、`src/preload/*`、`src/renderer/src/i18n/zh-CN.ts`（严禁新增 `zh-CN.ts` 中不存在的 `uiText('...')` key）、`src/renderer/src/main.tsx`、`src/renderer/src/embed.ts`、`src/renderer/src/runtime/hostContext.tsx`、`src/renderer/src/runtime/embedStyles.ts`、`src/renderer/src/chat/useMessageSurfaceVisible.ts`、`src/renderer/src/styles/*`，以及所有现有 `test/*.mjs`、`test/fixtures/*`、`Modules/Tunnel/tests/*.py`。
3. **绝对产品与用户数据红线**：100% 保留桌面端、Web 端（`--web`）和 CLI（`bin/agents`）独立运行能力及全部现有 `AEXUS_BOT_HOME` 数据结构、`nativeSessionRefs`、员工引擎与团队/员工身份。严禁修改真实用户数据或自动弹出任何可见窗口。
4. **全并发 1 轮调度与防阻塞规则**：5 个席位文件边界完全正交；如因同伴席位正在编辑导致短时 `typecheck` / `build` 波动，每 20 秒轮询重试一次（最多 5 分钟），仍未就绪则明确汇报 `WAITING_ON_SEAT_XX` 与具体报错。
5. **隔离验证与测试清理**：
   - 所有桌面端与 Web 端测试必须在独立临时 `AEXUS_BOT_HOME` 下执行，测试结束后立即清理临时目录，严禁创建/删除真实用户员工或运行计费真实模型调用。
   - 桌面测试全程使用隐藏窗口（`AEXUS_BOT_HIDDEN=1`），Web 测试使用无头 Chromium（`--web`）；严禁自动弹出、聚焦或切换可见应用窗口。
   - 单个席位在运行期间**不要**覆盖安装 `/Applications/Aexus Bot.app`；当全部 01–05 席位均完成且在集成收口阶段运行 `docs/upgrade-round8/README.md` §5 全部验证通过后，再按 `AGENTS.md` 硬性规则执行打包与静默安装：
     `python3 build.py` -> `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force` -> 隔离隐藏窗口校验 `/Applications/Aexus Bot.app` -> 清理 `release/mac-arm64` 构建副本与临时安装包并注销临时 LaunchServices 注册 -> `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` 静默拉起（确认屏幕上零可见窗口）。

【交付格式要求】
完成后请简洁汇报：
1. 本席位修改/新增的文件清单（含核心符号与代码行范围）；
2. LOC 预算、静态审计、`language-coverage` / `architecture-boundaries` 检查结果；
3. 本席位验收门禁与集成验证的实际命令、退出码与关键通过数（明确区分 PASS / FAIL / SKIPPED）。

席位号：01-05
