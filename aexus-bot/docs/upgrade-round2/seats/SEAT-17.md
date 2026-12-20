# SEAT-17: Core Domains, API Registry, CLI (`bin/`) & Manager Docs/Fixtures

---

## 1. Seat Identity & Wave
- **Seat**: `17`
- **Title**: Core Domains, API Registry, CLI (`bin/`) & Manager Docs/Fixtures
- **Execution Wave**: **Wave 2** (Depends on Wave 1 `Seat 01`, `Seat 05` `readStoreReadOnly()`, `Seat 06` `publicTask` scrubbing, and `Seat 12` `employees.ts`; coordinates with `Seat 16` `notion.fetch` permission and `Seat 01` `authorization.ts` policy flags).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| **Baseline Failure #1** | `node test/cli-contract-test.mjs` fails (`ENOENT`) | `test/fixtures/cli-library-agent-cases.json` (missing), `test/fixtures/cli-notebook-agent-cases.json` (missing) | `test/cli-contract-test.mjs:9` requires both fixture files, and L33 asserts `coveredRoutes.has(command)` for every command in `bin/command-inputs.json`. Neither file exists in `test/fixtures/`. |
| `R2-SEC-03` (High) | `CurrentTask.delegation` leaks `credentialHash` & `globalGrantId` across `session.*` domain responses | `src/main/domains/employees-sessions.ts`:291 (`session.status`), 306-313 (`session.list`), 450 (`session.info`) | Projects `state.currentTask` / `info` verbatim without stripping internal `delegation.credentialHash` and `delegation.globalGrantId`, exposing operator/manager token SHA-256 digests to non-operator callers. |
| `L-1` (`CAT6-13`) (Low/Perf) | Global `runCardCreateLocked` serializes local `card.create` behind slow cloud SSH checks | `src/main/domains/employees-sessions.ts`:648 | Uses a single global lock around `card.create`, stalling fast local employee creation behind unrelated slow `checkCloudNative` SSH calls. |
| `L-1` (Low) | `bin/agents` ~460-line legacy `switch` bloat & `bin/command-inputs.cjs:46` quote parse crash | `bin/agents`:251-714; `bin/command-inputs.cjs`:46 | Manual `switch (command)` duplicates declarative `api-registry.ts` / `bin/command-inputs.json`; `bin/command-inputs.cjs:46` sends `'number-or-text'` starting with `"` straight to unguarded `jsonArgument(input)`, throwing raw `JSON.parse` errors on unbalanced quotes instead of falling back cleanly like `parseJsonOrText`. |
| `R2-SEC-04` (Coord) | `notion.fetch` permission overly permissive (`'chat'`) & inline `authorization.ts` command sets | `src/shared/api-registry.ts`:312 (`permissions['notion.fetch']='chat'`) | Grants `notion.fetch` to all chat employees instead of `'operator'` (or explicit authorization); `api-registry.ts` also lacks declarative `userOnly` / `humanOnly` flags to prevent drift with `src/main/authorization.ts`. |
| `R2-PRF-01` (Medium) | 9 mutable `readStore()` calls in `domains/employees-sessions.ts` | `src/main/domains/employees-sessions.ts`:511, 580, 590, 592, 600, 662, 700, 771, 785 | Calls `readStore()` (`cloneCachedStore`) for read-only lookups instead of `readStoreReadOnly()`. |
| `R2-CLN-17` (Medium) | Monolithic `domains/chats.ts` (1,294 LOC) & `shared/news-events.ts` (992 LOC) | `src/main/domains/chats.ts`; `src/shared/news-events.ts` | Exceed 800 LOC maintainability threshold. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 17)
- `bin/aexus-bot`, `bin/agents`, `bin/anexus`, `bin/avalon`, `bin/command-inputs.cjs`, `bin/command-inputs.json`, `bin/deepseek-policy.mjs`, `bin/deepseek-worker.cjs`, `bin/http-client.cjs`, `bin/platform.cjs`, `bin/platform.d.cts`
- `scripts/sync-manager-docs.mjs`, `API.md`, `PERMISSIONS.md`, `docs/managers/*` *(regenerated via `npm run docs:managers`)*
- `src/main/api-contract.ts`, `src/main/api-documents.ts`, `src/main/api-results.ts`, `src/main/api-tool.ts`, `src/main/avatar-catalog.ts`, `src/main/documentation-tool.ts`
- `src/main/domains/chats.ts`, `src/main/domains/employees-sessions.ts`, `src/main/domains/index.ts`, `src/main/domains/messaging-channels.ts`, `src/main/domains/views-ui.ts`, `src/main/domains/visual-governance.ts`, `src/main/domains/workers.ts`
- `src/main/external.ts`, `src/main/platform.ts`, `src/main/resources.ts`, `src/main/scope.ts`, `src/main/shared-directory.ts`
- `src/shared/api-effects.ts`, `src/shared/api-registry.ts`, `src/shared/api-schema.ts`, `src/shared/app-views.ts`, `src/shared/avatars.ts`, `src/shared/cli-contract.ts`, `src/shared/core-paths.ts`, `src/shared/demon-slayer-avatars.ts`, `src/shared/employee-profile.ts`, `src/shared/format/bytes.ts`, `src/shared/garden-of-sinners-avatars.ts`, `src/shared/news-events.ts`, `src/shared/office.ts`, `src/shared/protocol.ts`, `src/shared/telegram-wallpapers.ts`, `src/shared/view.ts`
- **(new)** `test/fixtures/cli-library-agent-cases.json` *(fixes `test/cli-contract-test.mjs`)*
- **(new)** `test/fixtures/cli-notebook-agent-cases.json` *(fixes `test/cli-contract-test.mjs`)*
- **(new)** `src/main/domains/chats-boards.ts` *(extracted `chats.board-*` & `chats.board-engine-*` handlers from `domains/chats.ts`)*
- **(new)** `src/main/domains/chats-sessions.ts` *(extracted `chats.send`/`history`/`attachments`/`chrome`/`remote` handlers from `domains/chats.ts`)*
- **(new)** `src/main/domains/chats-webview.ts` *(extracted `chats.webview-*`/`auth-*`/`clipboard`/`workflow` handlers from `domains/chats.ts`)*
- **(new)** `test/seat-17-domains-cli-docs-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `test/cli-contract-test.mjs` (read-only test file; must pass unmodified), `src/main/authorization.ts` (Seat 01), `src/main/server.ts` (Seat 03), `src/main/sessions.ts` (Seat 06), `src/main/channels.ts` (Seat 16).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 06 (`src/main/sessions.ts`)**: `sessionInfo` and `sessionSnapshot` export `publicTask` (scrubbed `CurrentTask` without `credentialHash`/`globalGrantId`).
2. **Seat 16 (`src/main/channels.ts`)**: `messaging-channels.ts` delegates `channel.migrate-status` (including `--cancel`) through `channelOperation`.
3. **Seat 21 (`src/main/chats/*`)**: `domains/chats.ts` and split submodules consume `chats/delegation`, `chats/boards`, and `chats/index`.

### Outbound Guarantees
1. **Frozen Wave-1 Referenced Contracts (`INTERFACE_CONTRACTS.md §1`)**: `src/shared/api-registry.ts`, `src/shared/protocol.ts`, and `src/shared/core-paths.ts` MUST retain backward-compatible exported symbols (`APP_HOME`, `DEFAULT_APP_HOME`, `COMMANDS`, `CLI_COMMANDS`, `COMMAND_BY_NAME`, `ApiPermission`, etc.). Any additions to `COMMANDS` metadata (such as optional `userOnly?: boolean`, `humanOnly?: boolean`) MUST be strictly additive.
2. **CLI Parity & Docs Sync**: `bin/command-inputs.json` MUST remain 100% equal to `compileCliInputs(CLI_COMMANDS)` (`test/cli-contract-test.mjs:10`), and `npm run docs:managers -- --check` MUST pass after any change to `api-registry.ts` / `API.md` / `PERMISSIONS.md` / `docs/managers/*`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `test/cli-contract-test.mjs` Missing Fixtures (Baseline Failure #1)
1. **Create `test/fixtures/cli-library-agent-cases.json` & `test/fixtures/cli-notebook-agent-cases.json`**:
   - Note that `test/cli-contract-test.mjs:9,32-33` loads both files and asserts `coveredRoutes.has(command)` for **every** route in `bin/command-inputs.json` (which currently leaves `bot.*`, `chats.*`, `channel.publish-batch`, `channel.*Syntheses`, `hub.search`, `chat.search`, `chat.steer`, `host.reorder`, `schedule.*` uncovered because `cli-chats-cases.json` is not in `cli-contract-test.mjs`'s read list).
   - Populate `cli-library-agent-cases.json` (library/asset/hub/host/channel/schedule cases) and `cli-notebook-agent-cases.json` (remaining bot/chats/chat cases, keeping parity with `cli-chats-cases.json` schemas) so **100% of `Object.keys(compiled)`** are covered and `node test/cli-contract-test.mjs` passes cleanly without modifying `test/cli-contract-test.mjs`!

### 5.2 `bin/agents` Switch Reduction & `bin/command-inputs.cjs` Fallback (`L-1`)
1. **`bin/command-inputs.cjs:46`**:
   - Replace unguarded `jsonArgument(input)` for `'number-or-text'` starting with `"` with safe `try { const v = JSON.parse(input); if (typeof v === 'string' || typeof v === 'number') return v } catch {}` falling back to raw `input` string (matching `parseJsonOrText` resilience).
2. **`bin/agents:251-714` & `src/shared/api-registry.ts` + `bin/command-inputs.json`**:
   - Move straightforward declarative option-mapping `switch` cases (`system.directories`, `engine.capabilities`, `engine.check`, `engine.probe`, `engine.install-plan`, `engine.install`, `engine.login`, `management.topology`, `management.activity`, `management.request`, `session.status`, `session.acknowledge`, `channel.save`, etc.) into `DEFINITIONS[].cli` in `api-registry.ts`, regenerate `bin/command-inputs.json` via `compileCliInputs`, and remove the redundant `switch` arms in `bin/agents`, shrinking `bin/agents` by >200 LOC while keeping every `test/cli-contract-test.mjs` payload identical.

### 5.3 `employees-sessions.ts` Security, Lock Keying & `readStoreReadOnly()` (`R2-SEC-03`, `L-1`, `R2-PRF-01`)
1. **Scrub `CurrentTask.delegation` (`employees-sessions.ts:291, 306-313, 450`)**:
   - Introduce `sanitizePublicTask(task)` stripping `delegation.credentialHash` and `delegation.globalGrantId` (projecting `{ messageId, startedAt, runId, sourceView, directMessageId, ...(task.delegation?.requestedBy ? { requestedBy: task.delegation.requestedBy } : {}) }`), and apply it consistently across `session.status`, `session.list --live`, and `session.info`.
2. **Per-Target `card.create` Lock (`employees-sessions.ts:648`)**:
   - Replace the global `runCardCreateLocked(fn)` mutex with a keyed queue/lock `runCardCreateLocked(lockKey, fn)`:
     - Derive `lockKey` from `clientRequestId` (if set, serialize idempotency check first), `hostId + ':' + (remoteDir || cwd || title)`, or canonical local target directory (`local:<canonicalTarget>`), plus a tiny synchronous-only `commitStoreLock` around `latest = readStore()` -> collision check -> `patchSession(...)`!
     - Slow remote `checkCloudNative` SSH probes run concurrently with unrelated local `card.create` calls while local directory collisions and `clientRequestId` idempotency remain 100% atomic.
3. **`readStoreReadOnly()` Migration**: Replace all 9 `readStore()` calls at lines `511, 580, 590, 592, 600, 662, 700, 771, 785` with `readStoreReadOnly()` (noting lines `700` inside `patchSession` transaction boundary still uses `readStoreReadOnly()` cleanly for read-checks).
4. **Permissions Alignment (`src/shared/api-registry.ts:312`)**:
   - Restrict `permissions['notion.fetch'] = 'operator'` (consistent with `notion.config` and `R2-SEC-04` SSRF/secret-access boundary), and regenerate `API.md`, `PERMISSIONS.md`, and `docs/managers/*` via `npm run docs:managers`.

### 5.4 `domains/chats.ts` Decomposition (`R2-CLN-17`)
- Split `src/main/domains/chats.ts` (1,294 LOC) into:
  - `src/main/domains/chats.ts` (~220 LOC) — shared clipboard/URL helpers + `chatsDomain` merged handler table
  - `src/main/domains/chats-boards.ts` (~380 LOC) — `chats.board-*` & `chats.board-engine-*`
  - `src/main/domains/chats-sessions.ts` (~420 LOC) — `chats.send`/`follow`/`stop`/`history`/`round`/`attachments`/`remote-*`
  - `src/main/domains/chats-webview.ts` (~320 LOC) — `chats.webview-*`/`auth-*`/`workflow-*`/`providers`/`models`

---

## 6. Verification Plan

1. **Typecheck, CLI Contract, Docs Check & Architecture Boundaries**:
   ```sh
   npm run docs:managers
   npm run docs:managers -- --check
   node test/cli-contract-test.mjs
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   ```
2. **Existing Domain & CLI Regression Suite (Read-Only)**:
   ```sh
   node test/seat-12-channels-domains-and-cli-test.mjs
   ```
3. **New Seat 17 Regression Suite (`test/seat-17-domains-cli-docs-test.mjs`)**:
   - Verifies `session.status`, `session.list --live`, and `session.info` never expose `credentialHash` or `globalGrantId` in `currentTask`.
   - Verifies `bin/command-inputs.cjs` handles `number-or-text` with unbalanced leading `"` without throwing raw `SyntaxError`.
   - Verifies `card.create` for a local employee completes immediately without waiting on an in-flight slow cloud `checkCloudNative` probe, while same-target/same-`clientRequestId` creations remain strictly serialized.
   - Verifies `domains/chats.ts` command dispatch parity across all migrated submodules.
