# SEAT-03: Core/Slimming Test Alignment & `CHATS_API.md` Docs Parity

---

## 1. Seat Identity & Wave
- **Seat**: `03`
- **Title**: Core/Slimming Test Alignment & `CHATS_API.md` Docs Parity
- **Execution Wave**: **Wave 1** (Independent test & documentation alignment; zero upstream or downstream dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). ZERO `Aexus-Code`, `Work`, or `Build` integration. Do NOT modify `src/main/server.ts`, `src/main/api-documents.ts`, `src/shared/api-registry.ts`, `src/shared/preferences.ts`, `src/shared/message-wallpaper.ts`, or `docs/managers/*`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-BLD-02` | Round 2 Regression (`SEAT-03`) | **High** | `npm run test:coverage` (`test/coverage-test.mjs:61-71`) fails on formatted spaces in `src/main/server.ts` | `test/coverage-test.mjs:61-71` vs `src/main/server.ts:176,309,310,322,331` | `SEAT-03` formatted `src/main/server.ts` with spaces after commas (`return messageCollaborationRequest(req.cmd, a, fileEndpoint)`), breaking `coverage-test.mjs:61-71`'s brittle no-space `.includes(...)` assertions. |
| `R3-BLD-03` | Pre-R2 / Post-0.58.1 Drift | **High** | `npm run test:slimming` fails in `test/api-documents-test.mjs:15` (`ENOENT`) | `test/api-documents-test.mjs:15,31-33,39,44,46,49,52,64-67` vs `src/main/api-documents.ts:9-75` | `api-documents-test.mjs` still copies removed `resources/library-reader/{API.md,schema.json}`, `PLAN.md`, `docs/MISSION_NOTEBOOK.md` and asserts retired `| Team |` / `| Mission |` / `core/reader/*` / `core/plan` / `core/mission-notebook` entries that were removed from `src/main/api-documents.ts` in `0.58.1`. |
| `R3-BLD-04` | Post-`HEAD` Uncommitted Drift | **Medium** | `test/message-wallpaper-core-test.mjs` fails on deleted `wallpaper-patterns.ts` & stale pre-0.58.1 state assumptions | `test/message-wallpaper-core-test.mjs:13-28,33-34,45-46,53-57,62` vs `src/renderer/src/chat/MessageWallpaper.tsx:1-39`, `src/shared/{message-wallpaper,telegram-wallpapers,preferences}.ts` | (a) `wallpaper-patterns.ts` was removed when `MessageWallpaper.tsx` simplified to a flat monochrome canvas (`wallpaperColors` returns `[]`, `wallpaperIsDark` returns `fallback`); (b) `preferences.ts:17` defines `PRESENTATION_VIEWS = ['chats', 'messages', 'news', 'library']` (no `plan` or `company`); (c) `ui-preferences.json` stores `preferences` (not `sessions.json`); (d) `group add` CLI command was retired. |
| `R3-BLD-07` | Post-`HEAD` Doc Rewrite | **Medium** | `test/chats-skills-quickboard-core-test.mjs:119-120` fails because `docs/CHATS_API.md` dropped `chats.skill-*` and `chats.board-quick-send` sections | `docs/CHATS_API.md:1-173`; `test/chats-skills-quickboard-core-test.mjs:118-121`; `src/shared/api-registry.ts`; `src/main/domains/chats.ts:202-239`; `src/main/domains/chats-boards.ts:136-154` | Post-`HEAD` rewrite of `docs/CHATS_API.md` retained `chats.provider-modes` (`line 139`) but omitted documentation for `chats.skill-list`, `chats.skill-get`, `chats.skill-save`, `chats.skill-delete`, and `chats.board-quick-send`, even though all 5 commands remain active in `api-registry.ts` and `domains/chats*.ts`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 03)
- `test/coverage-test.mjs`
- `test/api-documents-test.mjs`
- `test/message-wallpaper-core-test.mjs`
- `docs/CHATS_API.md`
- `test/seat-r3-03-coverage-and-slimming-test.mjs` **(new)**

### Forbidden Neighbor Files & Read-Only Rules (Do NOT Modify)
- `src/main/server.ts` (do NOT unformat `server.ts` to appease old string checks)
- `src/main/api-documents.ts`, `package.json`, `src/shared/api-registry.ts`, `src/shared/preferences.ts`, `src/shared/message-wallpaper.ts`, `src/renderer/src/chat/MessageWallpaper.tsx`
- `test/chats-skills-quickboard-core-test.mjs` (read-only; must pass unchanged after `docs/CHATS_API.md` update)
- `docs/managers/*` (read-only; run `npm run docs:managers -- --check` to confirm `docs/CHATS_API.md` does not break it)

---

## 4. Cross-Seat Interface Contracts

### Verification Contracts Enforced by Seat 03
1. `test/coverage-test.mjs` validates real dispatch in `src/main/server.ts` + `src/main/domains/*.ts` regardless of single-line vs formatted comma spacing.
2. `test/api-documents-test.mjs` tests the exact `coreDocuments` and index structure in `src/main/api-documents.ts:9-75` while preserving **100%** of its existing cache-invalidation, symlink-escape, corrupt-schema, and projection-repair security checks.
3. `test/message-wallpaper-core-test.mjs` preserves all `0.58.1` preference validation, 22 Telegram presets, custom RGB colors/rotation, CLI `@file`/JSON, authority (`Employee` denied vs `Secretary` allowed), atomic invalid-input rejection, and restart persistence checks against `ui-preferences.json` and `PRESENTATION_VIEWS`.
4. `docs/CHATS_API.md` satisfies `test/chats-skills-quickboard-core-test.mjs:118-121` (`secDocs.markdown` matches `/chats[.\s]skill-save/`, `/chats[.\s]board-quick-send/`, `/chats[.\s]provider-modes/`) and matches the real `api-registry.ts` / `domains/chats*.ts` signatures.

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Fix `test/coverage-test.mjs` (`lines 61-71`)
Replace the 6 brittle `.includes(...)` checks with whitespace-tolerant regexes against `server`:
- **Line 61 (`MESSAGE_COLLABORATION_APIS`)**:
  `!/return\s+messageCollaborationRequest\s*\(\s*req\.cmd\s*,\s*a\s*,\s*fileEndpoint\s*\)/.test(server)`
- **Line 63 (`CONVERSATION_CONTROL_APIS`)**:
  `!/CONVERSATION_CONTROL_APIS\.has\s*\(\s*req\.cmd\s*\)/.test(server) || !/return\s+conversationControlRequest\s*\(\s*req\.cmd\s*,\s*a\s*\)/.test(server)`
- **Line 65 (`CHANNEL_FETCH_APIS`)**:
  `!/CHANNEL_FETCH_APIS\.has\s*\(\s*command\s*\)/.test(server) || !/return\s+fetchChannelMessages\s*\(\s*command\s*,\s*args\s*\)/.test(server)`
- **Line 67 (`QUESTION_COMMANDS`)**:
  `!/return\s+questionRequest\s*\(\s*req\.cmd\.slice\s*\(\s*9\s*\)\s*,\s*a\s*\)/.test(server)`
- **Line 69 (`GROUP_COLLABORATION_APIS` / `MESSAGE_STICKER_APIS`)**:
  `!/return\s+groupCollaborationRequest\s*\(\s*command\s*,\s*a\s*,/.test(server) || !/return\s+stickerRequest\s*\(\s*req\.cmd\s*,\s*a\s*\)/.test(server)`
- **Line 71 (`WORKER_CONTROL_APIS`)**:
  `!/WORKER_CONTROL_APIS\.has\s*\(\s*req\.cmd\s*\)/.test(server) || !/return\s+workerControlRequest\s*\(\s*req\.cmd\s*,\s*a\s*\)/.test(server)`
Do NOT loosen any other check in `coverage-test.mjs` (keep CSS validation, CLI parity, `docs:managers --check`, and Core bundle checks intact).

### 5.2 Align `test/api-documents-test.mjs` with `src/main/api-documents.ts`
Update ONLY the retired pre-0.58.1 document references while preserving every cache/security/CLI test:
1. **Remove line 15** (`resources/library-reader/{API.md,schema.json}` copy loop — those files do not exist in `resources/library-reader/`). Line 14 already copies every `.md` listed in `package.json`'s `build.files` (which includes `API.md`, `PERMISSIONS.md`, `ARCHITECTURE.md`, `docs/LIBRARY.md`, `docs/SCHEDULER.md`, `docs/CHATS_API.md`, `docs/AGENT_CONTEXT.md`, `docs/SECRETARY_API_PARITY.md`, `docs/CONVERSATION_WORKSPACES.md`, `docs/CONVERSATION_CONTROLS.md`, `docs/MESSAGE_COLLABORATION.md`, etc.).
2. **Update default index assertions (`lines 31-33`)** to match `src/main/api-documents.ts:59-75`:
   - Check `| Library |`, `| Bots |`, `| News |`, `| Scheduler |` in table order, followed by `## Core 文档` and `## 已安装插件`.
   - Keep `assert.equal(index.markdown.includes('| Team |'), false)` and `assert.equal(index.markdown.includes('core/engineering'), false)`.
   - Replace stale `core/reader/command/METHOD`, `core/mission-notebook`, `reader.resources` regexes with `api-documents.ts:67-71` assertions (`host.resources`, `plugin.resources`, `describe`, `plugin/ID/index`, `core/library`, `core/agent-context`, `core/scheduler`, `Buffer.byteLength(index.markdown) < 4000`).
3. **Update `core/*` document parity loop (`line 39`)**:
   - Remove `['plan','PLAN.md']`, `['scheduler','SCHEDULER.md']`, and `['mission-notebook','docs/MISSION_NOTEBOOK.md']`; use the actual `coreDocuments` entries from `api-documents.ts:9-28` that exist in `package.json` `build.files`:
     `['api','API.md']`, `['permissions','PERMISSIONS.md']`, `['library','docs/LIBRARY.md']`, `['chats','docs/CHATS_API.md']`, `['scheduler','docs/SCHEDULER.md']`, `['architecture','ARCHITECTURE.md']`, `['agent-context','docs/AGENT_CONTEXT.md']`, `['conversation-workspaces','docs/CONVERSATION_WORKSPACES.md']`, `['conversation-controls','docs/CONVERSATION_CONTROLS.md']`, `['message-collaboration','docs/MESSAGE_COLLABORATION.md']`, `['secretary-api','docs/SECRETARY_API_PARITY.md']`, etc.
4. **Update lines 44–49**:
   - Remove `readerMethods` / `readerSingle` (`core/reader/index`, `core/reader/command/document.list`) and `core/reader/command/not.real`.
   - Keep all plugin method index (`plugin/fixture-docs/index`, `plugin/fixture-docs/command/fixture.read`, `plugin/fixture-docs/schema`, unknown plugin command error, `core/library` check) assertions.
5. **Update lines 52 & 64–66 (mutated Core doc & symlink repair checks)**:
   - Replace `'PLAN.md'` / `'core/plan'` with `'docs/LIBRARY.md'` / `'core/library'` (mutated only inside disposable `temp/resources`!).
   - Keep line 67 (`cli.cjs` symlink escape check pointing to `path.join(resources, 'docs/LIBRARY.md')`), corrupt `schema.json` recovery (`lines 62-63`), same-mtime/same-size `schema.json` edit tracking (`lines 59-61`), and `Unknown API document` negative checks (`line 55`).

### 5.3 Align `test/message-wallpaper-core-test.mjs` with Current `0.58.1` Sources
1. **Lines 13–28 (Pure module & schema checks)**:
   - Remove `'./src/renderer/src/chat/wallpaper-patterns'` from the esbuild stdin entry (that module was intentionally deleted when `MessageWallpaper.tsx` moved to monochrome surface styling).
   - Import from `'./src/shared/message-wallpaper'`, `'./src/shared/telegram-wallpapers'`, `'./src/shared/preferences'`, and `'./src/renderer/src/chat/MessageWallpaper'` (with JSX `loader: 'tsx'` or `jsx: 'automatic'`).
   - Verify `WALLPAPER_PATTERNS` (`7` items including `'telegram'`, `'none'`), `TELEGRAM_WALLPAPERS.length === 22`, `WALLPAPER_PALETTES` (`['theme', ...22 ids, 'custom']`), hex color format `^#[0-9a-fA-F]{6}$`, `validateMessageWallpaper` rejecting invalid opacity (`<0` or `>45`) / density / rotation / colors, `mergePreferences` partial updates, and `MessageWallpaper` exports (`wallpaperColors(...)` returns `[]`, `wallpaperIsDark(..., true)` returns `true`).
2. **Lines 33–34 & 45–46 (`viewAppearance` keys)**:
   - Replace `viewAppearance: { plan: { theme: 'black' } }` / `{ plan: { theme: 'white' } }` with `viewAppearance: { chats: { theme: 'black' } }` / `{ chats: { theme: 'white' } }` (using `PRESENTATION_VIEWS` from `preferences.ts:17`).
   - Assert `viewAppearance.messages` and `viewAppearance.library` (replacing `.company`) remain untouched (`deepEqual` against `initial` / `appearance`).
3. **Lines 53–55 & 62 (`ui-preferences.json`)**:
   - Change `stateFile = path.join(f.env.AEXUS_BOT_HOME, 'sessions.json')` to `path.join(f.env.AEXUS_BOT_HOME, 'ui-preferences.json')` (if `ui-preferences.json` only appears after first `settings.set`, lines 32–46 have already persisted it before line 53!).
   - On line 62, delete `legacy.messageWallpaper` (or `legacy.preferences?.messageWallpaper` depending on `ui-preferences.json` schema — inspect `store-ui-preferences` or check `JSON.parse(fs.readFileSync(stateFile, 'utf8'))` structure when updating) and verify restart restores `DEFAULT_MESSAGE_WALLPAPER` while preserving `viewAppearance` and `session.list` employee identities. *(Note: inspect `src/main/store.ts` `readUiPreferences` format when writing line 62 so `delete legacy.messageWallpaper` vs `delete legacy.preferences?.messageWallpaper` matches disk JSON exact structure!)*
4. **Line 57 (Retired `group add`)**:
   - Replace `await f.cli('group', 'add', 'Wallpaper test'); const worker = await f.create('Reader', 'Wallpaper test'), secretary = await f.create('Assistant', 'Wallpaper test', 'secretary')` with `const worker = await f.create('Reader'), secretary = await f.create('Assistant', undefined, 'secretary')` (no deprecated `group add`).

### 5.4 Restore `@Skills` & `board-quick-send` Reference in `docs/CHATS_API.md`
Add two concise, accurate Chinese sections to `docs/CHATS_API.md` (matching existing style, using real CLI names from `api-registry.ts`, and preserving `npm run docs:managers -- --check`):
1. **Under `## 分组与权限` or a new `## 快速建组广播（board-quick-send）` subsection**:
   - Document `chats.board-quick-send` (`agents chats board-quick-send`): User 或 Secretary 一键按 `slots`（`[{"providerId":"gemini","mode":"work","count":2}, ...]`）自动创建对应模式会话并挂载到新建或指定 Board 后广播，同时严格遵守同一厂商至少 `500 ms`（`510 ms ± 10 ms`）的发送间隔；普通员工无权调用。保留简洁示例与参数说明（`--board-id` / `--board-name` / `--slots` / `--prompt` / `--skill-ids` / `--replace-targets` / `--include-existing` / `--use-prefix` / `--async`）。
2. **New `## 本地可复用技能（@Skills）` subsection**:
   - Document `chats.skill-list`（`agents chats skill-list [--query ...] [--category ...]`）、`chats.skill-get`（`agents chats skill-get ID_OR_SLUG`）、`chats.skill-save`（`agents chats skill-save --slug SLUG --name NAME --instructions TEXT [--description ...] [--icon ...] [--accent ...] [--category ...] [--pinned true]`）和 `chats.skill-delete`（`agents chats skill-delete ID`）。
   - Clarify permissions & wire-packing: User 与 Secretary 拥有完整的增删改权限；普通员工仅可读取（`skill-list` / `skill-get`）并在已获授权的 `chats.request` / `chats.board-request` 中通过 `--skill-ids` 引用。发送时打包进 `wirePrompt`，UI 与历史回合仍保留干净的原提问和技能徽章。
- Double-check that `docs/CHATS_API.md` contains literal `chats.skill-save`, `chats.board-quick-send`, and `chats.provider-modes` so `test/chats-skills-quickboard-core-test.mjs:119-121` passes.

---

## 6. Verification & New Regression Test Specification

1. **All 4 Target Suites + Manager Docs Check**:
   ```sh
   npm run test:coverage
   npm run test:slimming
   node test/message-wallpaper-core-test.mjs
   node test/chats-skills-quickboard-core-test.mjs
   npm run docs:managers -- --check
   ```
   - Every command above MUST exit `0`.
2. **New Regression Suite (`test/seat-r3-03-coverage-and-slimming-test.mjs`)**:
   - **Test 1 (`R3-BLD-02`)**: Verify `test/coverage-test.mjs` does not fail on comma-spacing differences in `src/main/server.ts` (assert regex parity against `src/main/server.ts` lines `176,309,310,322,331`).
   - **Test 2 (`R3-BLD-03`)**: Verify every `[id, file]` in `src/main/api-documents.ts`'s `coreDocuments` exists on disk under repo root and is covered by `package.json` `build.files`.
   - **Test 3 (`R3-BLD-07`)**: Load `readApiDocument('core/chats')` in an isolated temp `AEXUS_BOT_HOME` and assert `chats.skill-list`, `chats.skill-get`, `chats.skill-save`, `chats.skill-delete`, `chats.board-quick-send`, and `chats.provider-modes` are all documented.
