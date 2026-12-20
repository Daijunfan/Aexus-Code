# Seat 10 — Post-Shutdown `channels.sqlite` Reopen & `assetIndex` Remote Cooldown Race

- **Findings**: `R6-PER-01` (**MEDIUM**), `R6-IDX-01` (**LOW-MEDIUM**)
- **Exact Writable Files**:
  - `src/main/conversation-attachments.ts`
  - `src/main/asset-index.ts`
  - `test/seat-r6-10-download-shutdown-asset-cooldown-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/main/runtime.ts`, `src/main/channel-store.ts`, `src/main/asset-index-worker.ts`, `test/seat-r5-09-*.mjs`, `test/seat-r5-10-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-PER-01` — Prevent Post-Shutdown `channels.sqlite` Reopen (`src/main/conversation-attachments.ts`)
1. In `src/main/conversation-attachments.ts:130-148, 257-258, 272-283`:
   - `closeConversationDownloads()` marks active downloads `'interrupted'`, calls `persistDownload(job, true)`, and deletes `job.id` from `persistedDownloads` (`:281`). Within `<= 100ms` (after `closeChannels()` and `releaseLock()` have run), the uncancelled 100ms poll loop (`:257`) resolves, hits `finally` (`:258`), and invokes `persistDownload(job)` — which sees `persistedDownloads.get(job.id) === undefined` and calls `run('UPDATE conversation_downloads ...')`, re-opening `channels.sqlite` outside `runtime.lock`!
   - Fix:
     1. Guard `persistDownload` (and `finally` at `:258`) so when `downloadsClosing` is `true`, post-close `finally` / `catch` paths do NOT call `persistDownload(...)` (`closeConversationDownloads()` already persisted `'interrupted'` with `sync = true`).
     2. Track active download wakeups / loop promises so `closeConversationDownloads()` immediately wakes parked 100ms poll timers (and `.unref()` the 100ms `setTimeout`) instead of waiting up to 100ms post-shutdown.
     3. Reset `downloadsClosing = false` cleanly when a new runtime starts / new download is initialized if needed in-process (check `conversation-attachments.ts` initialization/lifecycle).

### 1.2 `R6-IDX-01` — Guard `failedRemoteAt.set` Against Superseded `prepare()` Epochs (`src/main/asset-index.ts`)
1. In `src/main/asset-index.ts:155`:
   - Inside the unawaited remote inventory IIFE's `.catch()`, `failedRemoteAt.set(hostKey, Date.now())` runs unconditionally even when `epoch !== token` (i.e., superseded by a newer `prepare()` or `assetIndex.close()`).
   - Move `failedRemoteAt.set(hostKey, Date.now())` inside `if (epoch === token)` (only penalize a remote host for 5 minutes when the active, non-superseded epoch fails).

---

## 2. Verification

Create `test/seat-r6-10-download-shutdown-asset-cooldown-test.mjs` in isolated temp `AEXUS_BOT_HOME`:
1. Start a mock slow attachment download, invoke `closeConversationDownloads()` then `closeChannels()` (`channelStore.isOpen === false`), wait >150ms for the poll timer window, and verify `channels.sqlite` is NOT re-opened (`channelStore` remains closed).
2. Trigger `assetIndex.prepare()` (`token = 1`) where remote `inventory()` rejects after `assetIndex.prepare()` (`token = 2`) or `assetIndex.close()` supersedes it; verify the host is NOT placed into the 5-minute `failedRemoteAt` cooldown on subsequent `prepare(..., refresh=false)`.

Run:
```sh
npm run typecheck
node test/seat-r5-09-index-upgrade-remote-reconcile-test.mjs
node test/seat-r5-10-persistence-dirty-throttle-test.mjs
node test/seat-r6-10-download-shutdown-asset-cooldown-test.mjs
```
