# SEAT-06: Core Persistence, Direct Messages, Messenger & Forwarding Performance

---

## 1. Seat Identity & Wave
- **Seat**: `06`
- **Title**: Core Persistence, Direct Messages, Messenger & Forwarding Performance
- **Execution Wave**: **Wave 1** (Publishes incremental `StoreChanges` & zero-clone `readStoreReadOnly` / `onStoreChange` contracts consumed by Wave 2 Seat 01 and Wave 3 Seat 13).
- **Scope Boundary**: Strictly scoped to upgrading and fixing `Aexus-Bot` itself; do not introduce external project or cross-product view integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `CAT3-13` (`messenger.ts`) | Channel news document attachments dropped on forward | `src/main/messenger.ts` (`newsMessage`:106) | `newsMessage(post, state)` populates `images: post.media.map(...)` (`<postId>/<mediaId>`) but omits `files`, so `message-forwarding.ts:74` drops `ChannelPost.files` document attachments (`<postId>/doc/<fileId>`) when forwarding channel news posts. |
| `CAT4-02` | Full `Store` deep-cloning & multi-`statSync` hot paths | `src/main/store.ts`:150-558 (L172,418,434-442,462,553); `src/shared/store-changes.ts`:3-14 | `readStore()` and `notifyStoreListeners()` invoke `fastClonePlain` over the entire `Store`; `storeChanges()` runs `JSON.stringify` over all `sessions` and `access` on every write; `readStoreReadOnly()` performs multiple `statSync` calls (`FILE`, `HOSTS_FILE`, `UI_PREFS_FILE`) on every hot invocation. |
| `CAT4-03` | Full-array DM JSON re-serialization, missing `readOnly = true`, & sync `existsSync` | `src/main/direct-messages.ts`:58-863 (L59,249,391,414,423,550,728,741,832,863) | `directWriter` serializes `JSON.stringify(record.state)` over the entire `entries` array on every write; 7 read callers (`directPublishedEntry`, `directHistory`, `directReply`, `append.find`, `directFileEndpoint`, `directStorage`, `directStorageAsync`) call `state(employee)` without `readOnly = true`, triggering full-ledger `structuredClone` (`readJson`); `sourceAvailable` runs synchronous `fs.existsSync` in loops. |
| `CAT4-04` | Full `messenger.json` rewrite & `JSON.stringify` check per query | `src/main/messenger.ts`:72-364 (L74-90,360) | Every draft/read-state mutation rewrites `messenger.json` + `.previous` synchronously; `indexedQuery` (line 360) allocates a fresh object wrapper in `read(true)` (`{ ...state, categories, drafts }`) and compares `JSON.stringify(current.messages) === JSON.stringify(state.messages)` on every `messenger.search` and `messenger.gallery` call. |
| `CAT4-05` (Core persistence) | Sync `atomicWrite`, `fileVersion`, `history-writer.ts` | `src/main/atomic-file.ts`:82-225; `src/main/read-cache.ts`:4-54; `src/main/history-writer.ts`:37-94 | `atomicWrite` uses synchronous `fs` calls on hot metadata writes; `fileVersion()` issues uncached `lstatSync`/`statSync` calls multiple times per event-loop turn; `history-writer.ts` re-parses or copies `.previous` even when `isKnownValidJsonVersion` could be leveraged earlier and executes sync `mkdirSync`/`lstatSync` on every async write. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 06)
- `src/main/store.ts`
- `src/main/atomic-file.ts`
- `src/main/read-cache.ts`
- `src/main/history-writer.ts`
- `src/main/direct-messages.ts`
- `src/main/messenger.ts`
- `src/main/message-forwarding.ts`
- `src/main/message-categories.ts`
- `src/main/message-collaboration.ts`
- `src/main/message-source.ts`
- `src/main/message-stickers.ts`
- `src/main/transcripts.ts`
- `src/main/employee-index.ts`
- `src/main/employee-profile.ts`
- `src/main/employee-context.ts`
- `src/main/runtime-lock.ts`
- `src/shared/store-changes.ts`
- `src/shared/direct-messages.ts`
- `src/shared/messenger.ts`
- `src/shared/messenger-order.ts`
- `src/shared/message-drafts.ts`
- `src/shared/messages.ts`
- `src/shared/message-attachments.ts`
- `src/shared/message-categories.ts`
- `src/shared/message-collaboration.ts`
- `src/shared/message-inline-format.ts`
- `src/shared/message-inline-images.ts`
- `src/shared/message-layout.ts`
- `src/shared/message-quotes.ts`
- `src/shared/message-source.ts`
- `src/shared/message-stickers.ts`
- `src/shared/message-wallpaper.ts`
- `src/shared/transcript.ts`
- `src/shared/preferences.ts`
- `src/shared/types.ts`
- `src/shared/text.ts`
- **New regression tests**: `test/seat-06-*.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/sessions.ts`, `src/main/runtime.ts`, `src/main/chat-groups.ts`, `src/main/chat-group-store.ts` (Seat 01)
- `src/main/chats/store.ts` (Seat 11)
- `src/main/channel-store.ts` (Seat 12)
- `src/main/workspaces.ts` (Seat 04)
- `src/main/message-index*.ts` (Seat 07)
- Existing `test/*.mjs` files (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 04 (`workspaces.ts`)**: `inside()` used by store/employee helpers.

### Outbound Guarantees
1. **To Seat 01 (`runtime.ts`, `sessions.ts`) & Seat 13 (`appStore.ts`)**:
   - `store.ts` (`onStoreChange`) passes `Readonly<Store>` (or frozen snapshot) and exact `StoreChanges`:
     `{ baseRevision, revision, fields, employeeIds, authority, members, inbox }`.
   - `readStoreReadOnly()` remains O(1) zero-copy when `(coreKey, hostsKey, uiKey)` are unchanged.
2. **To Seat 01 (`chat-group-store.ts`) & Seat 11 (`chats/store.ts`)**:
   - `atomic-file.ts`, `read-cache.ts`, and `history-writer.ts` preserve all existing public exports and `.previous` crash-recovery semantics.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `CAT3-13` — Forward Channel News Document Attachments (`messenger.ts`)
1. In `src/main/messenger.ts:106` (`newsMessage(post: ChannelPost, state: MessengerState)`):
   - Project `post.files` onto `MessengerMessage.files` using the canonical `<postId>/doc/<fileId>` path expected by `channelFileEndpoint` (`src/main/channels.ts:1067`) and `fileEndpoint` (`src/main/domains/shared-helpers.ts:209`):
     ```ts
     const files = post.files?.length
       ? post.files.map(doc => ({
           path: `${post.id}/doc/${doc.id}`,
           name: doc.name,
           mimeType: doc.mimeType,
           bytes: doc.bytes,
           kind: 'file' as const,
         }))
       : undefined
     ```
   - Include `...(files ? { files } : {})` in the returned `MessengerMessage` so `message-forwarding.ts:74` copies channel document attachments cleanly when forwarding a channel news post.

### 5.2 Fix `CAT4-02` — Incremental `StoreChanges` & Zero-Clone `Store` Reads (`store.ts`, `shared/store-changes.ts`)
1. **`src/shared/store-changes.ts`**:
   - Replace `JSON.stringify` deep-equality over every card (`equal(prior.get(id), current.get(id))`, `authority(before)`) with structural shallow-or-reference comparison + a `WeakMap<object, string>` fingerprint cache for frozen `StoredSession` / `access` objects:
     - If `prior.get(id) === current.get(id)` (`Object.is` reference equality), skip in $O(1)$ without stringifying!
     - Only inspect changed cards for `members`, `authority`, and `inbox` deltas.
2. **`src/main/store.ts`**:
   - In `notifyStoreListeners(store, changes)` (line 434): pass the frozen `readStoreReadOnly()` snapshot directly (or clone only if a listener is external/legacy; better: keep `deepFreeze(store)` and pass the frozen reference to `onStoreChange` listeners, documenting read-only listener contract since `runtime.ts` only reads `store.revision` and `changes`).
   - Add a short microtask/tick-scoped stat memo (`setImmediate`-cleared, max 2ms TTL, explicitly invalidated on `writeStore`/`writeUiPreferencesPatch`) or single-call `readStoreReadOnly()` reuse inside `sessions.ts` helpers where `readStore()` was previously called only for reads.
   - Audit internal callers inside `store.ts` / `employee-index.ts` / `employee-profile.ts` / `employee-context.ts` to use `readStoreReadOnly()` whenever mutation is not needed.

### 5.3 Fix `CAT4-03` — Per-Entry DM Serialization Cache & `readOnly = true` (`direct-messages.ts`)
1. **`src/main/direct-messages.ts`**:
   - Add `WeakMap<object, string>` entry serialization cache (`serializeDirectEntry` / `serializeDirectState`), mirroring `chat-group-store.ts:52-65`: unchanged `Entry` objects reuse their cached JSON fragment instead of re-stringifying the entire conversation on every message/receipt!
   - Freeze `Entry` objects stored in `directRecords` (`deepFreeze`) on load/save so `state(employee, true)` returns the cached frozen state in $O(1)$ without `readJson` cloning!
   - Update all read-only callers to pass `readOnly = true`:
     - `directPublishedEntry` (:391)
     - `directHistory` (:414)
     - `directReply` (:423)
     - `append` idempotency `find()` (:550)
     - `directFileEndpoint` (:728)
     - `directStorage` (:832) & `directStorageAsync` (:863)
   - In `directFiles` (:801) and `directStorage` (:833): cache `sourceAvailable` per `(diskVer, memRevision)` or use batched `fs.promises.access` (`countAvailableSourcesAsync`) instead of synchronous `fs.existsSync` per attachment in loops.

### 5.4 Fix `CAT4-04` — `messenger.json` Drafts & Reference Equality (`messenger.ts`)
1. **`src/main/messenger.ts`**:
   - In `read(immutable = true)`: memoize the normalized/projected `MessengerState` keyed by `(fileVersion(file), channelRefRevision, draftsVersion)` so `read(true)` returns the exact same object reference (`current.messages === state.messages`) when unchanged—making `indexedQuery` line 360 an $O(1)$ pointer comparison instead of `JSON.stringify(current.messages)`!
   - Coalesce high-frequency `messenger.draft` / `messenger.conversation` background writes (similar to `history-writer.ts` 16ms debounce + flush hook) or avoid rewriting `messenger.json.previous` when only `drafts` / `orders` changed (`previous=false` for non-critical draft autosaves, keeping `previous=true` for folders/profile/forward receipts).

### 5.5 Fix `CAT4-05` (Core) — `read-cache.ts`, `atomic-file.ts`, `history-writer.ts`
1. **`src/main/read-cache.ts`**:
   - Optimize `fileVersion(file)` (lines 4-11): fast-path with `fs.lstatSync` and avoid redundant second syscall when not a symlink; optionally provide a microtask-scoped `statMemo` helper for repeated `fileVersion` checks on the same path within a single synchronous turn (invalidated immediately on any write/delete).
2. **`src/main/atomic-file.ts` & `src/main/history-writer.ts`**:
   - In `history-writer.ts`: avoid redundant `fs.mkdirSync` on every write once `dirname(file)` is known created in `ensuredDirs: Set<string>`; use `await fs.promises.lstat` in `write()` instead of sync `lstatSync`.
   - Ensure `atomicWrite` / `atomicWriteSerializedJson` skip redundant `fs.existsSync` before `fs.lstatSync(..., { throwIfNoEntry: false })` (cutting syscalls in half).

---

## 6. Verification Plan

1. **Existing Persistence & Messaging Tests** (read-only):
   ```sh
   npm run typecheck
   npm run build
   node test/store-read-performance-test.mjs
   node test/atomic-json-cache-test.mjs
   node test/direct-messages-core-test.mjs
   node test/history-writes-test.mjs
   node test/message-forwarding-core-test.mjs
   node test/messenger-core-test.mjs
   node test/architecture-boundaries-test.mjs
   ```
2. **Required New Regression Tests** (`test/seat-06-persistence-perf-test.mjs`):
   - `CAT3-13`: Publish a channel post with `files: [{ id: 'doc1', name: 'spec.pdf', mimeType: 'application/pdf', bytes: 128 }]`; forward via `messenger.forward` to a group/employee and verify `files` (`spec.pdf`) are transferred and preserved.
   - `CAT4-02`: Verify `storeChanges` skips unchanged cards in $O(1)$ using reference/WeakMap identity and produces identical `fields`/`employeeIds`/`authority`/`members`/`inbox` outputs.
   - `CAT4-03`: Verify `directHistory`, `directStorage`, `directStorageAsync`, `directReply`, `directPublishedEntry` do not mutate or clone the DM ledger, and `directWriter` caches per-entry JSON fragments across appends.
   - `CAT4-04`: Verify `messenger.read(true)` preserves `current.messages === state.messages` reference stability across consecutive `indexedQuery` calls when `messenger.json` is unchanged.
