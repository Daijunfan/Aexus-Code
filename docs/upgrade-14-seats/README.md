# Aexus-Bot 14-Seat Parallel Upgrade & Bug-Fix Design Plan

> **Design Scope**: This directory contains the complete, code-grounded codebase audit and 14-seat parallel upgrade & refactoring specification for **`Aexus-Bot`** (`v0.58.1` baseline on `main`).
> **Strict Scope**: This plan is strictly scoped to upgrading and fixing `Aexus-Bot` core reliability, security, cross-cloud handling, performance, code-bloat consolidation, and lifecycle correctness; do not introduce external project or cross-product view integrations.

---

## 1. Executive Summary

A full-repository audit of `Aexus-Bot` (`src/main/`, `src/shared/`, `src/preload/`, `src/renderer/`, `Modules/Tunnel/`, `resources/chrome-extension/`, `bin/`, `scripts/`) identified **73 verified defects** across 6 categories:

| Category | ID Range | Count | Core Theme |
|---|---|---|---|
| **Category 1 — Group Message Delivery Failures** | `CAT1-01`..`CAT1-15` | 15 | Premature `deliveredAt`/`readAt` blocking `chat.retry`, `steerChatMessage` turn-end race, unwired `host.onEnded`, `effectiveAgentRelayDepth` over-counting parallel turns, silent `@mention` drops, dead `openCodexDiscussion` tunnel cache, missing `Bash(agents *)` for remote Claude, `bot:stream` `delta`/`text` mismatch, Grok/Dot/Bot-Worker/Chrome-ext delivery drops, UI pagination gaps, `recoverChatDeliveries` unread desync |
| **Category 2 — Security & Business Logic Vulnerabilities** | `CAT2-01`..`CAT2-10` | 10 | `Secretary` granted `ui.*` automation & unbounded Core-host `fileEndpoint` (`APP_HOME/control.token`, `credential.key`), main-process `requireModule` plugin escape & unscoped `requestHost`, unvalidated `approvalId` in `governanceRecycle`, storage cleanup approval scope/TOCTOU & `storageRestore` symlink traversal, dangling symlink escapes & case-sensitive `.aexus-bot` checks, Manager lexical `inside()` bypass & Governor `isolated -> trusted` downgrade, cloud host credential & `session.list` exposure + `ssh`/`ssh-keyscan` injection, plugin HTTP wildcard CORS & unauthenticated `POST /rpc`, `sandbox-exec` weaknesses, token `0o644->0o600` TOCTOU & access-revision races |
| **Category 3 — Cross-Cloud & Remote Tunnel / Migration Defects** | `CAT3-01`..`CAT3-15` | 15 | `codexControlCwd` leaking POSIX remote paths to local Mac Codex, `listCloudNativeSessions` / `readCloudNativeSession` path checks, channel storage non-admin auth failures, `host.remove`/`host.update` missing channel storage & stale pools, hardcoded `path.posix` on Windows remotes, cross-drive Windows re-rooting & `removeEmployeeWorkspace` failures, Windows case/symlink/`os.link`/PTY/Python arg bugs, `RemoteFiles` circuit-breaker bypass, `downloadChunk` double SSH round-trips, uncaught WS spawn throw, `windowsHide: true`, channel doc forwarding drops, non-existent `'delete'` clone rollback RPC, unchecked ancestor deletion & Windows askpass/tempdir leaks |
| **Category 4 — Performance Bottlenecks** | `CAT4-01`..`CAT4-10` | 10 | Main-thread sync `DatabaseSync` library search, full `Store` deep-cloning & multi-`statSync` hot paths, full-array DM JSON rewrites & missing `readOnly = true`, full `messenger.json` rewrite & `JSON.stringify` per query, sync `atomicWrite`/`fileVersion`/`persistCharacterSync`, group catalog $O(G \times S)$ projections & channel N+1 SQLite, message/asset index serialization & 4x gallery CTE, sequential `library/scan\|search\|overview` & uncancellable `hub-search`, `store:changed` full-store broadcast storm, Renderer root subscriptions, unvirtualized grids, `getComputedStyle` thrashing & double Markdown parsing |
| **Category 5 — Code Bloat & Duplication** | `CAT5-01`..`CAT5-05` | 5 | 12 Renderer monoliths (~28.8k LOC) + duplicated sidebars, 16.7k LOC `chats/native/*` drivers with 8x copy-pasted `triggerInteractiveAction`, 6.6k LOC `bot-bridge/*` + `chrome-extension` duplication & 4x `isUsingIsolatedTestHome()`, ~5.4k LOC duplicated storage migrations, 3x JSONL RPC clients & `bin/command-inputs.json` / `domains` / `channels` duplication |
| **Category 6 — Lifecycle Races, Leaks & Logic Bugs** | `CAT6-01`..`CAT6-18` | 18 | 8x `triggerInteractiveAction` & `GeminiNativeDriver.confirmResearch` bugs, `RelayEngine` listener leak, `electron-host.ts` `ensureView` TOCTOU & tap/timer/map leaks, `grok/dot` `AbortSignal` & `'bot:dots'` collision, `bot-workers` `bot.stop` reply wipe & `onClose` race, Chrome ext `debugTab` `TypeError`, JSONL RPC `close()` timer leak & missing `SIGTERM`, `worker-runtime` concurrent `send()` hang, `scheduler` `restore?.()` error masking & shallow `action` overwrite, unsafe `channel-migration` cancel, `plugins/runtime` unhandled stream errors, `removeEmployees` partial bricking, `card.create` TOCTOU, `view.close` / `channels.ts` / `bin/` / UI hook bugs |

To resolve all 73 defects without merge conflicts, the codebase is partitioned across **14 strictly disjoint worker seats (`SEAT-01`..`SEAT-14`)**.

---

## 2. Directory Guide

```text
docs/upgrade-14-seats/
├── README.md                  # This file: overview, 14-seat table, wave plan, invariants, verification suite
├── AUDIT_REPORT.md            # Complete 73-finding catalog (CAT1..CAT6) with exact files, symbols, lines, root causes
├── INTERFACE_CONTRACTS.md     # Cross-seat TypeScript/Python/IPC/WS/Worker contracts & acyclic architecture rules
└── seats/
    ├── SEAT-01.md             # Core Group Delivery, Session Lifecycle & Event Routing
    ├── SEAT-02.md             # Security: Authorization, Approvals, Process Isolation & Governance
    ├── SEAT-03.md             # Path Guard, Plugin Sandbox, Main IPC & HTTP/WS/Web Server
    ├── SEAT-04.md             # Cross-Cloud Tunnel Client, Cloud Hosts, Remote Codex & Workspace Removal
    ├── SEAT-05.md             # Python Tunnel & Remote Agent Runtime (Modules/Tunnel/*.py)
    ├── SEAT-06.md             # Core Persistence, Direct Messages, Messenger & Forwarding Performance
    ├── SEAT-07.md             # Search & Indexing Workers (library-search-worker, message-index, asset-index, hub-search)
    ├── SEAT-08.md             # Migration Consolidation, Employee Cloning & Conversation Workspaces
    ├── SEAT-09.md             # Engine Runtimes, JSONL RPC Consolidation & Scheduler
    ├── SEAT-10.md             # Bot-Bridge, Grok/Dot Native, Bot Workers & Chrome Extension
    ├── SEAT-11.md             # Chats Native WebView Drivers, RelayEngine & Chats Store
    ├── SEAT-12.md             # Channels, Channel Store/Storage, CLI (bin/) & Core Domains
    ├── SEAT-13.md             # Renderer Core Shell, State Stores, Messages, Group/Private & Chat Viewport
    └── SEAT-14.md             # Renderer Monolith Decomposition, Virtualization, Chats/WebAI & Modals
```

Each `seats/SEAT-XX.md` file is self-contained with 6 standardized sections:
1. **Seat Identity & Wave**
2. **Assigned Audit Findings**
3. **Disjoint File Ownership**
4. **Cross-Seat Interface Contracts**
5. **Detailed Upgrade & Refactoring Design**
6. **Verification Plan**

---

## 3. 14-Seat Summary Matrix

| Seat | Wave | Title & Domain | Findings Covered | Primary Writable Scope | Primary Verification |
|---|---|---|---|---|---|
| **01** | Wave 2 | Core Group Delivery, Session Lifecycle & Event Routing | `CAT1-01..05`, `CAT1-15`, `CAT4-06` (group), `CAT4-09` (runtime) | `src/main/{sessions,delivery,runtime,chat-groups,chat-group-store,chat-questions,group-*,commands/{chat,engine},discussion-*,dispatch-pool,single-flight,reply-receipts,private-send-receipts}.ts`, `src/shared/{chat-groups,group-*,chat-questions,activity,session-delta}.ts` | `node test/group-delivery-core-test.mjs && node test/group-ack-lifecycle-test.mjs && node test/group-steer-e2e-test.mjs && node test/shared-reply-recovery-test.mjs && node test/group-collaboration-core-test.mjs` |
| **02** | Wave 2 | Security: Auth, Approvals, Isolation & Governance | `CAT2-01` (auth/`fileEndpoint`/`workspace-files`), `CAT2-03`, `CAT2-04`, `CAT2-07` (`authorization.ts`), `CAT2-09`, `CAT2-10` (`host-access.ts`), `CAT6-12` | `src/main/{authorization,application-authority,employee-authority,agent-access,agent-process-isolation,approvals,request-context,host-access,secret-box,management*,team-governance,storage-governance}.ts`, `src/main/storage/*.ts`, `src/main/domains/{shared-helpers,workspace-files}.ts`, `src/shared/{roles,management,storage-governance}.ts` | `node test/secretary-role-core-test.mjs && node test/agent-isolation-test.mjs && node test/visual-storage-governance-core-test.mjs && node test/governor-test.mjs && node test/management-test.mjs` |
| **03** | Wave 1 | Path Guard, Plugin Sandbox, Main IPC & HTTP/WS/Web Server | `CAT1-08` (`web/server.ts`), `CAT2-01` (`index.ts` `ui.screenshot`), `CAT2-02`, `CAT2-05` (Node), `CAT2-07` (`server.ts`), `CAT2-08`, `CAT2-10` (`plugins/access.ts`), `CAT4-09` (IPC/WS), `CAT6-11` | `src/main/{index,daemon,server,core-events,files}.ts`, `src/main/core/dispatch/*.ts`, `src/main/fs/path-guard.ts`, `src/main/web/*.ts`, `src/main/plugins/*.ts`, `src/main/domains/plugins.ts`, `src/preload/*.ts`, `src/shared/{plugins,plugin-access,plugin-windows,snapshot-wire}.ts` | `node test/path-guard-test.mjs && node test/plugin-sandbox-test.cjs && node test/plugin-content-access-test.mjs && node test/web-server-test.mjs && npm run test:plugins` |
| **04** | Wave 2 | Cross-Cloud Tunnel Client, Cloud Hosts, Remote Codex & Workspace Removal | `CAT2-06` (`workspaces.ts`), `CAT2-07` (SSH/`cloud-hosts`), `CAT3-01`, `CAT3-02`, `CAT3-04`, `CAT3-06`, `CAT3-07` (Node), `CAT3-11` (Node), `CAT3-12`, `CAT3-13` (Node), `CAT3-15` (Node) | `src/main/{tunnel,cloud-hosts,cloud-native,workspaces,employee-workspace-removal,host-connections,windows-askpass,remote-agent-*,codex,codex-executor,codex-native,uploads,transfers,terminal*}.ts`, `src/main/domains/cloud-hosts.ts`, `src/shared/{remote,employee-host,transfers}.ts` | `node test/cloud-hosts-test.mjs && node test/cloud-native-worker-test.mjs && node test/employee-remove-workspace-remote-test.mjs && node test/remote-terminal-test.mjs && node test/tunnel-concurrent-remote-files-test.mjs && node test/transfers-test.mjs` |
| **05** | Wave 2 | Python Tunnel & Remote Agent Runtime | `CAT2-05` (Py), `CAT2-10` (`agent_process.py`), `CAT3-07` (Py), `CAT3-09`, `CAT3-10`, `CAT3-11` (Py), `CAT3-13` (`native_executor.py`), `CAT3-14` (`migration_stream.py`), `CAT3-15` (Py) | `Modules/Tunnel/*.py`, `Modules/Tunnel/windows/{askpass.cs,prepare-host.ps1}` | `python3 -m unittest discover -s Modules/Tunnel/tests -v` |
| **06** | Wave 1 | Core Persistence, Direct Messages, Messenger & Forwarding Performance | `CAT3-13` (`messenger.ts` doc forward), `CAT4-02`, `CAT4-03`, `CAT4-04`, `CAT4-05` (Core) | `src/main/{store,atomic-file,read-cache,history-writer,direct-messages,messenger,message-*,transcripts,employee-{index,profile,context},runtime-lock}.ts`, `src/shared/{store-changes,direct-messages,messenger*,message-*,transcript,preferences,types,text}.ts` | `node test/store-read-performance-test.mjs && node test/atomic-json-cache-test.mjs && node test/direct-messages-core-test.mjs && node test/history-writes-test.mjs && node test/message-forwarding-core-test.mjs && node test/messenger-core-test.mjs` |
| **07** | Wave 2 | Search & Indexing Workers (`library-search-worker`, `message-index`, `asset-index`, `hub-search`) | `CAT4-01`, `CAT4-07`, `CAT4-08`, worker bundling | `src/main/library/*.ts`, `src/main/library-search-worker.ts` (new), `src/main/{hub-search,message-index*,asset-index*,assets,asset-*,file-*,workspace-{catalog,pdf},media*}.ts`, `src/shared/{library-api,asset-*,media,workspace-pdf,native-drag,voice-recording}.ts`, `electron.vite.config.ts`, `scripts/{build,package}-server.mjs` | `npm run build:server && node test/library-core-test.mjs && node test/message-index-test.mjs && node test/message-index-worker-test.mjs && node test/assets-performance-test.mjs && node test/slimming-read-model-test.mjs` |
| **08** | Wave 2 | Migration Consolidation, Employee Cloning & Conversation Workspaces | `CAT2-05` (`storage-migration.ts`), `CAT2-06` (`employees.ts`/`card-migrate.ts`), `CAT3-03`, `CAT3-05` (`channel-migration.ts`), `CAT3-08`, `CAT3-14` (Node), `CAT3-15` (`storage-migration.ts`), `CAT5-04`, `CAT6-10` | `src/main/{storage-migration,channel-migration,card-migrate,chat-migrate,employees,clone-*,conversation-*,directory-*,home-migration}.ts`, `src/main/migration-job.ts` (new), `src/shared/{storage-migration,storage-folder,directory-names,conversation-*}.ts` | `node test/storage-migration-core-test.mjs && node test/channel-cloud-migration-test.mjs && node test/cloud-migration-test.mjs && node test/employee-clone-test.mjs && node test/conversation-workspaces-test.mjs` |
| **09** | Wave 1 | Engine Runtimes, JSONL RPC Consolidation & Scheduler | `CAT1-02` (`claude-runtime.ts`), `CAT1-03` (`codex-runtime.ts`), `CAT1-06`, `CAT1-07`, `CAT5-05` (JSONL RPC), `CAT6-07`, `CAT6-08`, `CAT6-09` | `src/main/engines/*.ts` (incl. new `jsonl-rpc-client.ts`), `src/main/{engine-*,claude-provider,native-{sessions,tool-result,worker-env,workers},background-agent,initialization*,worker-processes,script-monitor*}.ts`, `src/main/scheduler/*.ts`, `src/shared/{engines,engine-*,scheduler,schedule-schema,script-monitors,native-worker,worker-controls}.ts` | `node test/pi-close-race-test.mjs && node test/cline-provider-runtime-test.mjs && node test/native-acp-engines-test.mjs && node test/discussion-codex-native-test.mjs && node test/schedule-publication-cli-test.mjs && npm run test:release-engines` |
| **10** | Wave 1 | Bot-Bridge, Grok/Dot Native, Bot Workers & Chrome Extension | `CAT1-08` (emitter), `CAT1-09..13`, `CAT5-03`, `CAT6-03..06` | `src/main/bot-bridge/*.ts`, `src/main/{bot-workers,bot-management}.ts`, `resources/chrome-extension/*`, `src/shared/{bot-*,net-stream-tap,hub-agent,hub-entity}.ts` | `node test/bot-workers-core-test.mjs && node test/grok-execution-core-test.mjs && node test/chats-cdp-ext-test.mjs && node test/bot-management-core-test.mjs && node test/dot-grok-decouple-core-test.mjs` |
| **11** | Wave 2 | Chats Native WebView Drivers, RelayEngine & Chats Store | `CAT4-05` (`chats/store.ts`), `CAT5-02`, `CAT6-01`, `CAT6-02` | `src/main/chats/**/*.ts`, `src/shared/{chats,chats-capabilities,chat-workflows,board-engine}.ts` | `node test/chats-core-test.mjs && node test/chats-adapters-test.mjs && node test/chats-native-protocol-test.mjs && node test/chats-profile-sync-test.mjs && node test/chats-gemini-research-state-test.mjs` |
| **12** | Wave 2 | Channels, Channel Store/Storage, CLI (`bin/`) & Core Domains | `CAT2-06` (`domains/employees-sessions.ts`), `CAT2-07` (`session.list`), `CAT3-04` (`channel-storage-transport.ts`), `CAT3-05` (`channel-storage.ts`), `CAT4-06` (`channel-store.ts`), `CAT5-05` (`domains`/`channels`/`bin`), `CAT6-13..16` | `src/main/{channels,channel-*}.ts` (**excl. `channel-migration.ts`**), `src/main/domains/{employees-sessions,views-ui,messaging-channels,visual-governance,workers,chats,index}.ts`, `src/main/{ui,presentation,api-*,documentation-tool,protocol-lines,exec,external,platform,resources,scope,shared-directory,avatar-catalog,notion-connector,offscreen-render-pool,native-file-drag,image-*,visual-capture,visual-cards}.ts`, `src/main/visual/*.ts`, `bin/*`, `scripts/sync-manager-docs.mjs`, `src/shared/{api-*,app-views,avatars,channel*,cli-contract,core-paths,demon-slayer-avatars,employee-profile,format/bytes,garden-of-sinners-avatars,knowledge-sources,news-events,office,protocol,telegram-wallpapers,view,visual-*}.ts` | `npm run docs:managers -- --check && node test/channels-core-test.mjs && node test/cli-contract-test.mjs && node test/cli-foundation-test.mjs && node test/slimming-domains-test.mjs && node test/navigation-ui-test.mjs` |
| **13** | Wave 3 | Renderer Core Shell, State Stores, Messages, Group/Private & Chat Viewport | `CAT1-01` (`MessageReceipt.tsx`), `CAT1-14`, `CAT4-10` (shell/stores/chat) | `src/renderer/{index.html,plugin-host.html}`, `src/renderer/src/{main.tsx,App.tsx,api.ts,env.d.ts,voice-assets.d.ts,desktopQuit.ts,file-actions.ts,file-transfers.ts,message-time.ts,snapshot.ts,readSnapshot.ts,plugins.ts,pluginHost.tsx,scrollbars.ts,uiInspector.ts}`, `src/renderer/src/assets/plugins.css`, `src/renderer/src/{i18n,state,navigation,web,utils,chat}/*`, `src/renderer/src/components/{use*.ts,Group*.tsx,Private*.tsx,Message*.tsx,NewsView.tsx,Conversation*.tsx,Composer*.tsx,ChatQuestions.tsx,Agent*.tsx,Employee{Workbench,Terminal,Profile,Initialization,DeleteDialog}.tsx,FileWorkspace.tsx,SharedFileEditor.tsx,PinnedMessages.tsx,ForwardMessageDialog.tsx}` | `npm run build:web && node test/group-chat-ui-test.mjs && node test/slimming-events-ui-test.mjs && node test/precise-quotes-web-test.mjs && node test/rich-message-text-test.mjs && node test/navigation-performance-test.mjs` |
| **14** | Wave 3 | Renderer Monolith Decomposition, Virtualization, Chats/WebAI & Modals | `CAT4-10` (grids/`WebAi*`), `CAT5-01`, `CAT6-17`, `CAT6-18` | `src/renderer/src/{library,office,styles}/*`, `src/renderer/src/assets/bots/grok-avatar-utils.ts`, `src/renderer/src/components/{channel-post-model.ts,chats/*,bots/*,Bot*.tsx,{Dot,Grok}Avatar.tsx,Hub*.tsx,InlineBotSynthesisCard.tsx,Library*.tsx,Asset*.tsx,AvatarCatalog.tsx,Channel*.tsx,Global*.tsx,AmbientFeedbackIsland.tsx,ApplicationLauncher.tsx,Settings*.tsx,HomeView.tsx,CloneEmployeeForm.tsx,Storage*.tsx,{Engine,Model,Team,Category,Dropdown,AppSelect,BackButton,Icon,iconPaths,PanelDivider,PluginIcon,ProvenancePill,ScrollArea,SessionTitle,ShortcutCheatsheetModal,SlashCommandMenu,TaskQueue,EmployeePortrait,NativeInputContext}*}` | `npm run build:web && node test/library-ui-test.mjs && node test/library-ui-test.mjs --web && node test/chats-board-v4-studio-ui-test.mjs && node test/chats-web-redesign-ui-test.mjs && node test/worker-input-performance-ui-test.mjs && node test/channel-directory-ui-test.mjs` |

---

## 4. Dependency Waves & Execution Order

All 14 seats own strictly disjoint file sets and can edit code concurrently on `main` without merge conflicts, but **interface stabilization and integration testing** proceed in 3 waves:

1. **Wave 1 — Core Contracts & Foundations** (**Seats `03`, `06`, `09`, `10`**)
   - Seat `03`: Canonical `resolveSafePath()` / `isInside(..., { realpath: true })`, plugin sandbox hardening, HTTP/WS/IPC event delta forwarding & `bot:stream` coalescing.
   - Seat `06`: Incremental `storeChanges()`, zero-clone `readStoreReadOnly()` / `writeStore()` listener paths, `Store` / `DirectMessages` / `Messenger` caching & async persistence.
   - Seat `09`: `EngineHost.onEnded` wiring across all engine runtimes, `EngineDriver.steer()` reject-on-closing contract, `openCodexDiscussion` liveness handle, shared `createJsonlRpcClient()`, scheduler safety.
   - Seat `10`: Shared `isUsingIsolatedTestHome()`, `bot:stream` event parity, Grok/Dot/Bot-Worker/Chrome-Extension delivery & leak fixes.
2. **Wave 2 — Domain Logic, Security, Cross-Cloud, Indexing & Migration** (**Seats `01`, `02`, `04`, `05`, `07`, `08`, `11`, `12`**)
   - Consumes Wave 1 interfaces (`EngineHost.onEnded`, `store:changed` delta wire format, `resolveSafePath`, `isUsingIsolatedTestHome()`).
   - Seats `04` and `05` evolve Node/Python tunnel & migration RPCs in lockstep (`INTERFACE_CONTRACTS.md` §3–§4).
   - Seats `02`, `03`, `04`, `08`, `12` enforce security boundaries (`fileEndpoint`, `canReadHostCredentials`, `isInside(..., { realpath: true })`, `isHostReferencedByChannelStorage`).
3. **Wave 3 — Renderer State & UI Decomposition** (**Seats `13`, `14`**)
   - Seat `13` consumes Wave 1/2 `store:changed` `{ revision, changes, resync? }` delta payloads, exposes selective store hooks (`state/*`) to Seat `14`, and fixes `GroupConversationCore.tsx` / `MessageReceipt.tsx` / CSS thrashing.
   - Seat `14` decomposes the 12 Renderer monoliths, adopts `@tanstack/react-virtual`, replaces per-card observers with `coverImageObserver`, and eliminates `WebAi*` $O(N^2)$ bottlenecks.

---

## 5. Non-Overlap & Test Isolation Rules

1. **Single-Owner Writable Files**: Every file in `src/`, `Modules/Tunnel/`, `resources/chrome-extension/`, `bin/`, `scripts/`, and root build configs belongs to **at most one** seat. Never modify files outside your seat's `Disjoint File Ownership` list.
2. **Existing Tests Are Read-Only During Seat Work**: Existing files under `test/*.mjs`, `test/*.cjs`, and `Modules/Tunnel/tests/*.py` are **read-only** for execution and regression checks.
3. **Seat-Prefixed New Regression Tests**: Every new test added by Seat `XX` MUST use a unique seat-prefixed filename (`test/seat-XX-*.mjs` or `Modules/Tunnel/tests/test_seat_05_*.py`) so parallel seats never overwrite each other's tests.
4. **Zero Cycles (`test/architecture-boundaries-test.mjs`)**: Never introduce circular runtime imports/exports across `src/`, and never place Core registry maps (`live:Map`, `info:Map`, `privateTurns:Map`) inside `src/main/engines/contract.ts`.
5. **Registry, CLI & Docs Synchronization**: Any command or permission change must update `src/shared/api-registry.ts`, Core dispatch, CLI parser, `API.md`/`PERMISSIONS.md`, and pass `npm run docs:managers -- --check` (`node scripts/sync-manager-docs.mjs --check`).

---

## 6. `AGENTS.md` Build, Test, Verification & Install Policy Notes

All implementation and verification workers executing these seats on `main` MUST obey the repository's contributor instructions (`AGENTS.md`, `CONTRIBUTING.md`, `SECURITY.md`, `PERMISSIONS.md`):

- **Work Directly on `main`**: Do not create separate branches or detached worktrees. Preserve existing user edits; never reset the repo or overwrite user documents/credentials.
- **Strictly Self-Contained Scope**: Keep all changes focused on `Aexus-Bot` itself; do not introduce external project or cross-product view integrations.
- **Isolated Test Environments**: Always test using temporary `AEXUS_BOT_HOME`, workspace, and native profile directories. Never mutate real user state or invoke unapproved billed model calls; use deterministic fixtures.
- **Background & Hidden-Window UI Execution**: Desktop UI tests run in hidden/offscreen windows (`AEXUS_BOT_HEADLESS=1` / hidden `BrowserWindow`), Web UI tests run in headless browsers, and builds/tests must never pop up or focus visible windows on the user's screen.
- **Automatic macOS Build & Install Policy (Post-Acceptance)**: After all code changes pass verification:
  1. Build the macOS app via `python3 build.py`.
  2. Install to `/Applications/Aexus Bot.app` using `npm run install:mac -- --source 'release/mac-arm64/Aexus Bot.app' --force` (backing up user state, stopping any running instance, validating the installed app in an isolated hidden-window test, removing build/staging copies including `release/mac-arm64`, and unregistering non-installed copies from LaunchServices).
  3. Silently start the installed app in the background with `env -u ELECTRON_RUN_AS_NODE open -g -j --env AEXUS_BOT_BACKGROUND_START=1 '/Applications/Aexus Bot.app'` and confirm no visible window opened.

---

## 7. Canonical Full-Repository Verification Suite

Run in full after all 3 waves integrate:

```sh
npm run typecheck
npm run build
npm run build:web
npm run build:server
npm run docs:managers -- --check
node test/architecture-boundaries-test.mjs
node test/cli-contract-test.mjs
npm run test:slimming
npm test
npm run test:release-ui
npm run test:release-engines
python3 -m unittest discover -s Modules/Tunnel/tests -v
npm run release:check -- --technical
```
