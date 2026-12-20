# SEAT-11: Chats `chats/store.ts` (`1,033` -> `<= 600` LOC) Monolith Split

---

## 1. Seat Identity & Wave
- **Seat**: `11`
- **Title**: Chats `chats/store.ts` (`1,033` -> `<= 600` LOC) Monolith Split
- **Execution Wave**: **Wave 1** (Independent Chats persistence refactor; zero upstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT edit `src/main/chats/adapters/providers.ts` (Seat 10), `src/main/chats/index.ts`, `src/main/chats/relay-engine.ts`, or `src/main/chats/attachments.ts`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-BLT-01` (`chats/store.ts`) | Round 2 Residual Bloat | **High** | `src/main/chats/store.ts` remains **1,033 LOC** monolith mixing validation/projection helpers, async atomic persistence/queues/flush, round merging/recovery, and group management | `src/main/chats/store.ts:1-1033` (`chatRequestKey`, `ChatCharacterStore` with `rootDir` and 22 public methods) | Round 2 `SEAT-11` / `SEAT-21` added `writeJsonFileAsync`, `scheduleIndexWrite` coalescing, `stageAndEnqueueCharacterPersist`, `saveGroup`/`deleteGroup`, and `recoverInterruptedRounds` inside `src/main/chats/store.ts` without splitting it below 600 LOC. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 11 — 1 existing + 3 new submodules + 1 new test)
- `src/main/chats/store.ts` (refactored to `<= 380` LOC public facade)
- `src/main/chats/store-helpers.ts` **(new, ~175 LOC)**
- `src/main/chats/store-persistence.ts` **(new, ~285 LOC)**
- `src/main/chats/store-rounds.ts` **(new, ~190 LOC)**
- `test/seat-r3-11-chats-store-split-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/chats/adapters/*`, `src/main/chats/relay-auth.ts`, `src/main/chats/profile-sync.ts` (Seat 10)
- `src/main/chats/index.ts`, `src/main/chats/attachments.ts`, `src/main/chats/boards.ts`, `src/main/chats/categories.ts`, `src/main/chats/relay-engine.ts`, `src/main/chats/relay-context.ts`
- `src/main/atomic-file.ts`, `src/main/avatar-catalog.ts`, `src/main/store.ts` (Seat 08)
- Existing `test/seat-11-chats-drivers-and-store-test.mjs`, `test/seat-21-relay-and-board-engine-test.mjs`, `test/chats-chatgpt-imported-send-test.mjs`, `test/architecture-boundaries-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Outbound Guarantees (`SPEC.md` §5.1 — Frozen)
1. **Zero Circular Dependencies**: `node test/architecture-boundaries-test.mjs` MUST report `cycles: []`.
2. **Every Existing Export Preserved**: `src/main/chats/store.ts` MUST preserve:
   - `export function chatRequestKey(request: Pick<ChatRequestOrigin, 'principal' | 'clientRequestId'>): string` (`line 49`)
   - `export class ChatCharacterStore` (`line 113`) with `public readonly rootDir: string` and all 22 public methods (`list`, `listGroups`, `getGroup`, `saveGroup`, `deleteGroup`, `get`, `getAccess`, `getOptional`, `create`, `update`, `setAccess`, `delete`, `newChat`, `fork`, `appendRound`, `updateRound`, `replaceImportedRounds`, `getHistory`, `recoverInterruptedRounds`, `flushSync`, `flush`, `close`).
3. **Isolated Storage & Persistence Invariants Preserved**:
   - Every `ChatCharacterStore(rootDir)` instance isolates its state strictly inside `rootDir` (never reading/writing global `AEXUS_BOT_HOME` except `readStoreReadOnly().sessions` inside `recoverInterruptedRounds()` for avatar distribution, matching `line 909`).
   - `writeJsonFileAsync` keeps `0o600` temp file creation (`wx`), `handle.sync()`, `.previous` rotation, `invalidateCachedJsonFile(file)`, and calls `fs.promises.rename` dynamically via the `fs` default import (`import fs from 'node:fs'`) so test suites like `test/seat-11-chats-drivers-and-store-test.mjs:601` that instrument `nodeFs.promises.rename` continue observing exact rename counts (e.g., `indexRenameCount === 1` during `recoverInterruptedRounds()`).
4. **Every Module `<= 600` LOC** and **Zero `noUnusedLocals` Errors** (`tsconfig.json:13`).

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Strictly Acyclic Module Architecture (DAG)

```text
  chats/store.ts (~370 LOC: ChatCharacterStore public API + re-export chatRequestKey)
         │
         ├──▶ chats/store-persistence.ts (~285 LOC: queues, caches, async/sync atomic I/O, flush)
         │         │
         ├──▶ chats/store-rounds.ts (~190 LOC: round append/update/import/fork/history/recovery)
         │         │
         └─────────┴──▶ chats/store-helpers.ts (~175 LOC: validation, summaries, writeJsonFileAsync) [leaf]
```

Every dependency arrow points strictly downward — **0 cycles possible**.

### 5.2 Module Responsibilities & Line Mapping

1. **`src/main/chats/store-helpers.ts`** (~175 LOC — Leaf, imports only `node:crypto`, `node:fs`, `node:path`, `../../shared/avatars`, `../../shared/chats`, `../atomic-file`):
   - `IndexFile` type (`lines 23-27`), `VALID_PROVIDER_SET` (`line 29`), `SAFE_CHAR_ID_RE` (`line 30`).
   - `isValidCharacterRecord` (`32-41`), `isValidIndexRecord` (`43-47`), `chatRequestKey` (`49-52`), `retireRequests` (`54-59`), `revokedAccess` (`61-63`), `summarizeCharacter` (`65-102`), `cloneSummary` (`104-111`), `inferRemoteConversationId` (shared regex helper extracted from `lines 564-569` and `858-863`).
   - `writeJsonFileAsync(file, value, previous = true)` (`190-229`) — **MUST** call `fs.promises.open`, `fs.promises.lstat`, `fs.promises.mkdir`, `fs.promises.link`, `fs.promises.copyFile`, `fs.promises.rename`, `fs.promises.rm` via `import fs from 'node:fs'` (never destructuring `fs.promises` at module load).

2. **`src/main/chats/store-persistence.ts`** (~285 LOC — Imports only `node:*`, `../../shared/chats`, `../atomic-file`, `./store-helpers`):
   - Encapsulates `ChatStorePersistence` (`rootDir`, `indexPath`, `groupsPath`, `cache`, `deletedIds`, `writeQueues`, `charWriteGen`, `dirtyCharacters`, `indexCache`, `indexQueue`, `indexPendingPromise`, `indexWriteGen`, `indexDirty`, `groupsCache`, `groupsQueue`, `groupsWriteGen`, `groupsDirty`, `unregisterFlush`).
   - Constructor performs the exact crash-recovery directory scan (`lines 139-156`) and `registerFlushHook(() => this.flushSync())` (`lines 157-159`).
   - Exposes cohesive persistence operations consumed by `ChatCharacterStore`:
     - `characterPath`, `readIndexFromDisk`, `writeIndexAtomicSync`, `enqueueCharacterWrite`, `enqueueIndexWrite`, `enqueueGroupsWrite` (`lines 162-184, 231-256`)
     - `stageCharacterInMemory`, `persistCharacterFileAsync`, `scheduleIndexWrite`, `stageAndEnqueueCharacterPersist` (`lines 258-343`)
     - `loadCharacterSync`, `readGroups`, `writeGroupsAsync`, `markCharacterDeleted`, `listIndexCharacters`, `getIndexAvatarCollection`, `setIndexAvatarCollection`, `sortIndexCharacters` (`lines 345-396, 677-692`)
     - `flushSync()`, `flush()`, `close()` (`lines 969-1032`).

3. **`src/main/chats/store-rounds.ts`** (~190 LOC — Imports only `node:path`, `../../shared/avatars`, `../../shared/chats`, `../../shared/office`, `./attachments`, `./store-helpers`):
   - Pure/stateless domain helpers for round & history operations:
     - `buildAppendedRoundCharacter(existing, round)` (`lines 762-770`)
     - `buildUpdatedRoundCharacter(existing, roundId, patch, nextSessionUrl)` (`lines 772-795`)
     - `mergeImportedRoundsCharacter(existing, rootDir, rounds, sessionUrl, model, accountId, remoteConversationId)` (`lines 797-876`, preserving `archiveReplyImages` deduplication and `changed` short-circuit)
     - `sliceCharacterHistory(c, limit, beforeRoundId)` (`lines 878-903`)
     - `buildForkCharacterPayload(source, input)` (`lines 708-760`)
     - `recoverCharacterStreamingRounds(char, migratePortraits, nextPortrait, now)` (`lines 925-955`).

4. **`src/main/chats/store.ts`** (~370 LOC — Public API & Re-export):
   - Re-exports `export { chatRequestKey } from './store-helpers'`.
   - Implements `export class ChatCharacterStore` backed by `private readonly persistence: ChatStorePersistence`, preserving `public readonly rootDir: string` and all 22 public methods (`list`, `listGroups`, `getGroup`, `saveGroup`, `deleteGroup`, `get`, `getAccess`, `getOptional`, `create`, `update`, `setAccess`, `delete`, `newChat`, `fork`, `appendRound`, `updateRound`, `replaceImportedRounds`, `getHistory`, `recoverInterruptedRounds`, `flushSync`, `flush`, `close`).

### 5.3 Critical Edge Cases & Invariants
1. **Crash Recovery Scan on Empty/Missing `rootDir` (`lines 140-156`)**: When `rootDir` does not yet exist on disk (e.g., isolated test instantiating `new ChatCharacterStore(tmpDir)` before first `create()`), constructor MUST NOT eagerly `mkdirSync` `rootDir`, and `flushSync()` (`line 972`) MUST return early when `!hasDirty && !fs.existsSync(this.rootDir)`.
2. **Coalesced `index.json` Writes During `recoverInterruptedRounds()` (`lines 905-967`)**: `recoverInterruptedRounds()` stages all interrupted characters in memory and queues each character write via `enqueueCharacterWrite` + `persistCharacterFileAsync`, then calls `sortIndexCharacters()` and `void this.persistence.scheduleIndexWrite()` **once** at the end so `index.json` is written at most once across N recovered characters.
3. **`delete()` vs In-Flight Character Writes (`lines 272, 283, 677-692`)**: `deletedIds.add(id)` happens synchronously before `enqueueCharacterWrite(id, ...)`, causing any queued stale `persistCharacterFileAsync` generation to bail out before touching disk, and `flushSync()` deletes `${id}.json` + `${id}.json.previous` and skips deleted IDs.
4. **Symlink Refusal (`lines 200-202`)**: `writeJsonFileAsync` continues calling `lstat` and throwing `Refusing a state-file symlink: ...` if target is a symlink.

---

## 6. Verification & New Regression Test Specification

### Canonical Existing Checks (Read-Only)
```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
node test/seat-11-chats-drivers-and-store-test.mjs
node test/seat-21-relay-and-board-engine-test.mjs
node test/chats-chatgpt-imported-send-test.mjs
```

### New Regression Suite (`test/seat-r3-11-chats-store-split-test.mjs`)
1. **Module LOC & Cycle Gate**:
   - Assert `src/main/chats/store.ts` and all `src/main/chats/store-*.ts` files are `<= 600` LOC.
   - Verify `architecture-boundaries-test.mjs` reports `cycles: []`.
2. **Export & Method Parity**:
   - Bundle `src/main/chats/store.ts` in an isolated temp directory; assert `chatRequestKey` and `ChatCharacterStore` (plus all 22 prototype methods and `rootDir`) exist.
3. **Isolated Storage, Symlink Guard & Round Lifecycle**:
   - Instantiate two independent `ChatCharacterStore(dirA)` and `ChatCharacterStore(dirB)` instances in temp directories and verify complete state isolation (creates/deletes/groups in `dirA` never appear in `dirB`, and non-existent `dirC` is not created by `new ChatCharacterStore(dirC)` + `flushSync()`).
   - Verify `fork`, `newChat`, `setAccess` (`REVISION_CONFLICT`), `replaceImportedRounds`, `getHistory` pagination (`nextBeforeRoundId`), and `delete` + `flushSync` cleanup.
   - Verify `writeJsonFileAsync` refuses to overwrite a symlinked character JSON file.
