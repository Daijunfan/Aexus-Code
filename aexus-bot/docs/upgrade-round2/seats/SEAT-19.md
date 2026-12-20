# SEAT-19: Bot Workers, Bot Management & Bot-Bridge Core

---

## 1. Seat Identity & Wave
- **Seat**: `19`
- **Title**: Bot Workers, Bot Management & Bot-Bridge Core
- **Execution Wave**: **Wave 2** (Depends on Wave 1 `Seat 05` `readStoreReadOnly()`; coordinates pairing-token lifecycle with `Seat 18` `ext-ws-server.ts` and native transport contracts with `Seat 20`).
- **Scope Boundary**: Strictly `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `MEDIUM-02` (Medium) | Unbounded `native-bot-mutations.json` persisted ledger growth | `src/main/bot-management.ts`:18, 54-63 (`durable`), 84 (`previousMutation`) | Appends `records[key]` indefinitely into `APP_HOME/native-bot-mutations.json` with no TTL expiration or max-entry pruning. |
| `R2-PRF-01` (Medium) | 3 unnecessary mutable `readStore()` clones in `bot.access` | `src/main/bot-workers.ts`:844, 845, 847 | Executes `readStore()` (`cloneCachedStore`) three separate times inside a single `bot.access` handler for read-only employee/role lookups instead of a single `readStoreReadOnly()` snapshot. |
| `R2-SEC-01` (Coord) | Pairing token & auth-status wiring across `bot-runtime.ts` / `relay-protocol.ts` | `src/main/bot-bridge/{bot-runtime,relay-protocol,client}.ts` | `bot-runtime.ts` instantiates `ExtensionBridgeServer` and needs clean error/status propagation when pairing auth is required (`CHROME_RELAY_AUTH_REQUIRED`), plus `relay-protocol.ts` types for `hello` auth fields. |
| `R2-CLN-19` (Medium) | Monolithic `bot-workers.ts` (1,132 LOC) | `src/main/bot-workers.ts` | Exceeds 800 LOC maintainability threshold, mixing watch lifecycle, incoming message locking/reconciliation, and command dispatch. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 19)
- `src/main/bot-bridge/bot-runtime.ts`
- `src/main/bot-bridge/catalog.ts`
- `src/main/bot-bridge/client.ts`
- `src/main/bot-bridge/composer-cache.ts`
- `src/main/bot-bridge/native-host.ts`
- `src/main/bot-bridge/provider-send.ts`
- `src/main/bot-bridge/proxy-env.ts`
- `src/main/bot-bridge/relay-protocol.ts`
- `src/main/bot-bridge/skills.ts`
- `src/main/bot-bridge/transport.ts`
- `src/main/bot-bridge/watch-loop.ts`
- `src/main/bot-management.ts`
- `src/main/bot-workers.ts`
- `src/shared/bot-browser.ts`
- `src/shared/bot-management.ts`
- `src/shared/bot-skills.ts`
- `src/shared/bot-workers.ts`
- `src/shared/hub-agent.ts`
- `src/shared/hub-entity.ts`
- `src/shared/net-stream-tap.ts`
- **(new)** `src/main/bot-workers-watches.ts` *(extracted watch connection, sync timers, and incoming message reconciliation from `bot-workers.ts`)*
- **(new)** `test/seat-19-bot-workers-and-management-test.mjs`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/bot-bridge/{ext-ws-server,chrome-transport}.ts` (Seat 18), `src/main/bot-bridge/{electron-host,grok-bot-native,dot-native}.ts` (Seat 20), `src/main/store.ts` (Seat 05).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 05 (`src/main/store.ts`)**: Consumes `readStoreReadOnly()`.
2. **Seat 18 (`src/main/bot-bridge/ext-ws-server.ts`, `chrome-transport.ts`)**: Consumes `ExtensionBridgeServer` (including `pairingToken` getter for pairing handoff/diagnostics) and `chrome-transport` exports.
3. **Seat 20 (`src/main/bot-bridge/{electron-host,grok-bot-native,dot-native}.ts`)**: Consumes `native-host.ts` (`isUsingIsolatedTestHome()`, `getNativeWebHost()`, `validateNativeUrl()`), `provider-send.ts`, `watch-loop.ts`, and `transport.ts`.

### Outbound Guarantees
1. **Frozen Wave-1/2 Contract (`INTERFACE_CONTRACTS.md §8`)**: `src/main/bot-bridge/native-host.ts` MUST preserve `isUsingIsolatedTestHome()` and `NativeWebHost` signatures unchanged (consumed by Seat 20 and Seat 23 `claude-code-driver.ts`).
2. **For Seat 17 (`domains/workers.ts`, `domains/chats.ts`)**: `bot-workers.ts` and `bot-management.ts` preserve all exported command handlers and types (`botGroup`, `requireBot`, `listBots`, `manageBotRequest`, `followBot`, `startBotWorkers`, `stopBotWorkers`, etc.).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Bounded `native-bot-mutations.json` Pruning (`MEDIUM-02`)
1. **`src/main/bot-management.ts:17-18, 54-86`**:
   - Extend `Mutation` type with optional `createdAt?: number` and `updatedAt?: number` (backward-compatible with existing entries on disk).
   - Add `pruneMutationRecords(records: Record<string, Mutation>, now = Date.now())`:
     - Constants: `MUTATION_TERMINAL_TTL_MS = 7 * 24 * 60 * 60 * 1000` (7 days), `MAX_MUTATION_RECORDS = 500`.
     - Step 1: Drop all entries where `(state === 'complete' || state === 'rejected')` and `(now - (updatedAt ?? createdAt ?? 0)) > MUTATION_TERMINAL_TTL_MS`.
     - Step 2: If `Object.keys(records).length > MAX_MUTATION_RECORDS`, sort terminal (`complete` / `rejected`) entries by `(updatedAt ?? createdAt ?? 0)` ascending and evict oldest terminal entries until `<= MAX_MUTATION_RECORDS` (never evicting active `dispatching` or unresolved `uncertain` records unless exceeding an emergency cap of `2000`, in which case oldest `uncertain` entries are trimmed).
   - Stamp `createdAt` / `updatedAt` in `durable()` (`L59-61`) and `previousMutation()` (`L84`), and run `pruneMutationRecords` before `atomicJson(mutationFile, ...)`.

### 5.2 `bot-workers.ts` `readStoreReadOnly()` & Decomposition (`R2-PRF-01`, `R2-CLN-19`)
1. **`src/main/bot-workers.ts:844-847`**:
   - Inside `bot.access`: read `const storeSnapshot = readStoreReadOnly()` once at handler entry, build a `Set` / `Map` of active employees (`!c.deleting`), and reuse it across validation (`L844`), secretary filtering (`L845`), and projection (`L847`) — eliminating 3 full `structuredClone(store)` allocations per call.
   - Audit all remaining helpers in `bot-workers.ts` and `bot-bridge/*.ts` to ensure zero unnecessary `readStore()` calls remain.
2. **Decompose `bot-workers.ts` (1,132 LOC)**:
   - Extract `src/main/bot-workers-watches.ts` (~460 LOC) containing watch map management (`watches`, `watchRetryTimers`, `syncing`, `connect`, `disconnect`, `syncDirectories`, `syncStatuses`, `onIncomingBotMessage`, `withBotMessageLock`) while keeping `bot-workers.ts` (~650 LOC) focused on catalog/group mutations, `botRequest`, `followBot`, `startBotWorkers`, and `stopBotWorkers` with 0 circular imports.

### 5.3 `bot-bridge` Pairing Token & Clean Protocol Contracts (`R2-SEC-01`)
1. **`src/main/bot-bridge/relay-protocol.ts`**:
   - Export additive TypeScript types for `RelayHelloMessage` (`authProof?`, `authToken?`, `clientNonce?`) and `RelayChallengeMessage` / `RelayHelloAckMessage` aligned with Seat 18 `relay-protocol.json`.
2. **`src/main/bot-bridge/bot-runtime.ts`**:
   - Expose `getExtensionPairingToken(): string | null` (reading `extBridge.pairingToken` cleanly) without changing `startBotRuntime` / `ensureBotRuntime` / `getBotRuntime` / `stopBotRuntime` signatures.
   - Ensure `bot-workers` / `client.ts` surface `CHROME_RELAY_AUTH_REQUIRED` errors cleanly rather than masking them as generic offline disconnects.

---

## 6. Verification Plan

1. **Typecheck & Architecture Boundaries**:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   ```
2. **Existing Bot-Bridge Regression Suite (Read-Only)**:
   ```sh
   node test/seat-10-bot-bridge-and-workers-test.mjs
   ```
3. **New Seat 19 Regression Suite (`test/seat-19-bot-workers-and-management-test.mjs`)**:
   - **`bot-management.ts` (`MEDIUM-02`)**: Seed `native-bot-mutations.json` with 600 terminal (`complete`/`rejected`) mutations spanning >7 days old and recent timestamps plus active `uncertain` mutations; trigger `manageBotRequest` and assert expired >7d entries are pruned, total count drops `<= 500`, and unresolved `uncertain` records are preserved.
   - **`bot-workers.ts` (`R2-PRF-01` & `R2-CLN-19`)**: Verify `bot.access` uses `readStoreReadOnly()`, rejects secretary/unknown employees identically, and watch reconnect/reconciliation works across `bot-workers.ts` + `bot-workers-watches.ts`.
   - **`native-host.ts` contract**: Verify `isUsingIsolatedTestHome()` behavior and `bot-runtime.ts` startup/teardown cleanliness.
