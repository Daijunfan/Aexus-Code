# Seat 10 — Channel Persistence Dirty Tracking, Upload Throttling & `assets.ts` Perf (`R5-PER-01`..`04`)

- **Findings Owned**: `R5-PER-01` (**HIGH**), `R5-PER-02` (**MEDIUM**), `R5-PER-03` (**HIGH**), `R5-PER-04` (**MEDIUM**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `src/main/channel-persistence.ts`
  - `src/main/conversation-uploads.ts`
  - `src/main/conversation-attachments.ts`
  - `src/main/assets.ts`
  - `test/seat-r5-10-persistence-dirty-throttle-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §5`, `src/main/channel-store.ts`

---

## 1. Root Cause & Verified Locations
1. `src/main/channel-persistence.ts:105-113` (`R5-PER-01`):
   - When `content_memory_migrated` is set, line `109` applies `LIMIT 1000` (with no `ORDER BY`) to `channel_user_reads`, causing users with >1,000 read records to lose read receipts and see miscomputed unread counts on restart.
2. `src/main/channel-persistence.ts:120-132, 165-167` (`R5-PER-02`):
   - `meta_dirty` triggers only register for `pks.length === 1`, forcing composite-PK tables (`channel_deliveries`, `channel_access_rules`, `channel_file_imports`) into $O(N)$ `DELETE FROM <table>` + full-table reinsert inside `BEGIN IMMEDIATE` on every delivery or import.
3. `src/main/conversation-uploads.ts:18-25, 78` & `src/main/conversation-attachments.ts:111-118, 181` (`R5-PER-03`):
   - 100ms polls unconditionally call `atomicJson(..., true)` (`fsyncSync`) and `UPDATE conversation_downloads` 10x/sec even when `bytes` and `state` are unchanged, racing with cancel/status mutations.
4. `src/main/assets.ts:130-164, 239-242, 326-328` (`R5-PER-04`):
   - `cloudDocuments` queries all active posts/media across all channels and filters `root` in JS; `assets.file` invokes synchronous `workspaceFiles` over `os.homedir()` / `published:direct:*` up to 10 MiB on the main thread.

---

## 2. Exact Required Changes
1. **`src/main/channel-persistence.ts`**:
   - Remove the `LIMIT 1000` truncation on `channel_user_reads` (`:109`) so read receipts load in full.
   - Support composite-PK tables (`channel_deliveries`, `channel_access_rules`, `channel_file_imports`) in `meta_dirty` (e.g. `JSON`/`\0`-delimited composite key expression or `pk1/pk2` lookup) so flushes update/delete only dirty rows instead of rewriting entire tables.
2. **`src/main/conversation-uploads.ts` & `src/main/conversation-attachments.ts`**:
   - Skip persistence when `bytes` and `state` are unchanged; throttle intermediate progress persistence (e.g. >= 500ms) using background/non-fsync writes and reserve `sync: true` for terminal state transitions (`completed`, `failed`, `cancelled`).
3. **`src/main/assets.ts`**:
   - Filter `channel_id` directly in SQL inside `cloudDocuments` when `root` targets `'channel:<id>'`, and avoid unnecessary `fs.existsSync` / synchronous multi-MB blocking on hot paths (preserve all `assets.*` response shapes and `read-image`/preview caps).

---

## 3. Verification
1. Create `test/seat-r5-10-persistence-dirty-throttle-test.mjs` verifying in isolated `AEXUS_BOT_HOME`:
   - `>1,200` `channel_user_reads` survive restart with exact unread counts (`0` truncated rows).
   - Composite-PK `channel_deliveries` / `channel_file_imports` flush incrementally without deleting untouched rows.
   - `conversation-uploads` / `conversation-attachments` do not emit redundant disk/DB writes when progress is unchanged and throttle intermediate progress updates.
   - `cloudDocuments('channel:<id>')` returns scoped results cleanly without scanning unrelated channels.
2. Run:
   ```sh
   npm run typecheck
   node test/seat-05-persistence-atomic-test.mjs
   node test/seat-06-persistence-perf-test.mjs
   node test/channel-user-read-core-test.mjs
   node test/seat-r5-10-persistence-dirty-throttle-test.mjs
   ```
