# SEAT-10: Chats `providers.ts` (`1,143`) Split & Sync Profile Email Discovery

---

## 1. Seat Identity & Wave
- **Seat**: `10`
- **Title**: Chats `providers.ts` (`1,143`) Split & Sync Profile Email Discovery
- **Execution Wave**: **Wave 1** (Independent Chats adapter & auth-status leaf; zero upstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` integration. Do NOT edit `src/main/chats/store.ts` (Seat 11), `src/main/chats/index.ts`, `src/main/domains/chats-webview.ts`, or `test/chats-core-test.mjs`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-BLD-05` | Round 2 Regression (`SEAT-21`) | **High** | `test/chats-core-test.mjs:127` fails (`status0.accountEmail` is `''` instead of `'isolated-test@example.com'`) | `src/main/chats/relay-auth.ts:418-465` (`getProvidersSnapshotImpl`, `getStatusSnapshotImpl`); `src/main/chats/profile-sync.ts:53-121` (`discoverChromeProfile`); `src/main/domains/chats-webview.ts:171,199,356` (read-only callers) | Round 2 `SEAT-21` extracted `relay-auth.ts` and hardcoded `accountEmail: ''` (`lines 424, 461`) and `profileDir: ''` (`line 462`) instead of synchronously resolving Chrome profile email/dir from `ctx.config.chromeUserDataDir` / `ctx.config.accountEmail` / `ctx.config.chromeProfile`. Because `chats-webview.ts:171,199,356` invokes `getStatusSnapshot()` and `getProvidersSnapshot()` synchronously, profile discovery MUST be synchronous (`discoverChromeProfileSync`). |
| `R3-BLT-01` (`providers.ts`) | Round 2 Residual Bloat | **High** | `src/main/chats/adapters/providers.ts` remains **1,143 LOC** monolith containing all 11 provider selector catalogs plus cookie-sync map | `src/main/chats/adapters/providers.ts:1-1143` (`PROVIDERS`, `PROVIDER_SYNC_CONFIG`, `getProviderCookieSyncConfig`, `getAutoSyncProviderIds`) | All 11 `ProviderAdapter` definitions (`gemini`, `chatgpt`, `grok`, `deepseek`, `doubao`, `qwen`, `claude_code`, `claude`, `kimi`, `perplexity`, `aistudio`) and sync config helpers sit in a single 1,143-line file. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 10 — 3 existing + 3 new provider modules + 1 new test)
- `src/main/chats/adapters/providers.ts` (refactored to `<= 120` LOC assembler + sync config)
- `src/main/chats/adapters/providers-primary.ts` **(new, ~495 LOC)**
- `src/main/chats/adapters/providers-global.ts` **(new, ~310 LOC)**
- `src/main/chats/adapters/providers-cn.ts` **(new, ~315 LOC)**
- `src/main/chats/relay-auth.ts` (currently 525 LOC)
- `src/main/chats/profile-sync.ts` (currently 288 LOC)
- `test/seat-r3-10-providers-profile-sync-test.mjs` **(new)**

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/chats/adapters/index.ts`, `src/main/chats/adapters/base.ts`, `src/main/chats/adapters/fixture.ts`
- `src/main/chats/store.ts` (Seat 11)
- `src/main/chats/index.ts`, `src/main/chats/config.ts`, `src/main/chats/relay-engine.ts`, `src/main/chats/relay-context.ts`
- `src/main/domains/chats-webview.ts`
- Existing `test/chats-core-test.mjs`, `test/chats-profile-sync-test.mjs`, `test/seat-21-relay-and-board-engine-test.mjs`, `test/seat-11-chats-drivers-and-store-test.mjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Outbound Guarantees (`SPEC.md` §5.1 & §5.6 — Frozen)
1. **Zero Circular Dependencies**: `node test/architecture-boundaries-test.mjs` MUST report `cycles: []`.
2. **`src/main/chats/adapters/providers.ts`**:
   - Preserves every existing export with identical ordering and values:
     - `export const PROVIDERS: ProviderAdapter[]` (11 adapters in exact original order: `gemini`, `chatgpt`, `grok`, `deepseek`, `doubao`, `qwen`, `claude_code`, `claude`, `kimi`, `perplexity`, `aistudio`)
     - `export const PROVIDER_SYNC_CONFIG: Readonly<Record<string, ProviderCookieSyncConfig>>`
     - `export function getProviderCookieSyncConfig(providerId: string, adapters?: readonly ProviderAdapter[] | null): ProviderCookieSyncConfig | null`
     - `export function getAutoSyncProviderIds(adapters?: readonly ProviderAdapter[] | null): string[]`
   - Every `providers*.ts` file MUST be `<= 600` LOC.
3. **`src/main/chats/profile-sync.ts`**:
   - Extract pure `parseChromeLocalStateProfiles`:
     ```ts
     export function parseChromeLocalStateProfiles(
       raw: string,
       targetEmail?: string,
     ): DiscoverChromeProfileResult
     ```
   - Add synchronous `discoverChromeProfileSync`:
     ```ts
     export function discoverChromeProfileSync(
       chromeUserDataDir: string,
       targetEmail?: string,
     ): DiscoverChromeProfileResult
     ```
   - Preserve async `discoverChromeProfile(chromeUserDataDir: string, targetEmail?: string): Promise<DiscoverChromeProfileResult>` sharing `parseChromeLocalStateProfiles`.
4. **`src/main/chats/relay-auth.ts`**:
   - `getProvidersSnapshotImpl(ctx)` (`line 418`) and `getStatusSnapshotImpl(ctx, boundExtPort?)` (`line 430`) MUST remain **synchronous** (required by `src/main/domains/chats-webview.ts:171,199,356`).
   - Both resolve Chrome profile identity synchronously via `discoverChromeProfileSync(ctx.config.chromeUserDataDir, ctx.config.accountEmail)` (when `ctx.config.chromeUserDataDir` is non-empty) with exact precedence:
     - `accountEmail`: `ctx.config.accountEmail.trim() || discovery.matchedEmail || ''`
     - `profileDir`: `(ctx.config.chromeProfile || '').trim() || (discovery.profiles.length > 0 ? discovery.profileDir : '')`

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 `src/main/chats/adapters/providers.ts` Decomposition (`<= 600` LOC, Zero Cycles)
All three extracted files are pure data leaves importing ONLY `type { ProviderAdapter } from '../types'`:
1. **`src/main/chats/adapters/providers-primary.ts`** (~495 LOC):
   - Exports `GEMINI_PROVIDER: ProviderAdapter` (`providers.ts:4-264`, ~261 LOC) and `CHATGPT_PROVIDER: ProviderAdapter` (`providers.ts:265-489`, ~225 LOC).
2. **`src/main/chats/adapters/providers-global.ts`** (~310 LOC):
   - Exports `GROK_PROVIDER` (`490-569`), `CLAUDE_CODE_PROVIDER` (`813-867`), `CLAUDE_PROVIDER` (`868-924`), `PERPLEXITY_PROVIDER` (`980-1017`), and `AISTUDIO_PROVIDER` (`1018-1080`).
3. **`src/main/chats/adapters/providers-cn.ts`** (~315 LOC):
   - Exports `DEEPSEEK_PROVIDER` (`570-638`), `DOUBAO_PROVIDER` (`639-710`), `QWEN_PROVIDER` (`711-812`), and `KIMI_PROVIDER` (`925-979`).
4. **`src/main/chats/adapters/providers.ts`** (~100 LOC):
   - Imports the 11 named constants and constructs `PROVIDERS` in the **exact original array sequence**:
     `[GEMINI_PROVIDER, CHATGPT_PROVIDER, GROK_PROVIDER, DEEPSEEK_PROVIDER, DOUBAO_PROVIDER, QWEN_PROVIDER, CLAUDE_CODE_PROVIDER, CLAUDE_PROVIDER, KIMI_PROVIDER, PERPLEXITY_PROVIDER, AISTUDIO_PROVIDER]`.
   - Retains `buildProviderSyncConfigMap`, `PROVIDER_SYNC_CONFIG`, `getProviderCookieSyncConfig`, and `getAutoSyncProviderIds` (`lines 1083-1143`) unchanged.
   - **DAG Check**: `providers.ts` -> `{providers-primary, providers-global, providers-cn}` -> (type-only `../types`). Zero cycles!

### 5.2 Shared Pure Parser & Synchronous Profile Discovery (`src/main/chats/profile-sync.ts`)
1. Import `fsSync from 'node:fs'` alongside `fs from 'node:fs/promises'`.
2. Extract `parseChromeLocalStateProfiles(raw: string, targetEmail = ''): DiscoverChromeProfileResult` from `lines 70-120`:
   - Parses `raw` via `JSON.parse(raw)` inside `try/catch`; on syntax error or non-object root, returns `{ profileDir: 'Default', matchedEmail: null, profiles: [], error: ... }`.
   - Iterates `parsed?.profile?.info_cache` entries (`user_name || gaia_name`, `name || dirName`, `gaia_id`), builds `profiles`, performs case-insensitive `targetEmail` match (`foundExactMatch: Boolean(matchedDir)`), or when `normalizedTarget` is empty auto-picks `Default` (with non-empty `email`) or first signed-in profile.
3. Implement `discoverChromeProfileSync(chromeUserDataDir: string, targetEmail = ''): DiscoverChromeProfileResult`:
   - If `!chromeUserDataDir || !chromeUserDataDir.trim()`, return `{ profileDir: 'Default', matchedEmail: null, profiles: [], error: 'Chrome user data directory is not configured' }`.
   - Read `path.join(chromeUserDataDir, 'Local State')` via `fsSync.readFileSync(localStatePath, 'utf8')` inside `try/catch`; on error return `{ profileDir: 'Default', matchedEmail: null, profiles: [], error: \`Unable to read Local State: ${(err as Error).message}\` }`.
   - Return `parseChromeLocalStateProfiles(raw, targetEmail)`.
4. Refactor `discoverChromeProfile(...)` (`lines 53-121`) to call `await fs.readFile(localStatePath, 'utf8')` inside `try/catch` and delegate to `parseChromeLocalStateProfiles(raw, targetEmail)`.

### 5.3 Synchronous Precedence in `src/main/chats/relay-auth.ts` (`lines 418-465`)
1. Import `{ discoverChromeProfileSync } from './profile-sync'` (`profile-sync.ts` imports only `node:*`, so zero cycle).
2. Add internal helper:
   ```ts
   function resolveRelayProfileIdentity(ctx: RelayEngineContext): {
     accountEmail: string
     profileDir: string
   } {
     const configuredEmail = (ctx.config.accountEmail || '').trim()
     const configuredProfile = (ctx.config.chromeProfile || '').trim()
     const userDataDir = (ctx.config.chromeUserDataDir || '').trim()
     const discovery = userDataDir
       ? discoverChromeProfileSync(userDataDir, configuredEmail)
       : null
     return {
       accountEmail: configuredEmail || discovery?.matchedEmail || '',
       profileDir:
         configuredProfile ||
         (discovery && discovery.profiles.length > 0 ? discovery.profileDir : ''),
     }
   }
   ```
3. Update `getProvidersSnapshotImpl(ctx)` (`lines 418-428`):
   - Call `const { accountEmail } = resolveRelayProfileIdentity(ctx)` and return `{ accountEmail, relayMode: ctx.relayMode, providers: ... }`.
4. Update `getStatusSnapshotImpl(ctx, boundExtPort?)` (`lines 430-465`):
   - Call `const { accountEmail, profileDir } = resolveRelayProfileIdentity(ctx)` and populate `accountEmail` (`line 461`) and `profileDir` (`line 462`).
5. Edge Cases:
   - **Missing `Local State` or empty `chromeUserDataDir`**: `discovery.profiles` is `[]` and `discovery.matchedEmail` is `null`; `accountEmail` falls back to `configuredEmail || ''` and `profileDir` falls back to `configuredProfile || ''` (never spuriously reporting `'Default'` when Chrome is absent).
   - **Explicit Config Override**: When `AEXUS_BOT_CHATS_CHROME_EMAIL` (`ctx.config.accountEmail`) or `AEXUS_BOT_CHATS_CHROME_PROFILE` (`ctx.config.chromeProfile`) is set, the explicit non-empty value wins over auto-discovery, while `configuredEmail` is still passed as `targetEmail` to `discoverChromeProfileSync` so `profileDir` matches the requested account's directory if `chromeProfile` was omitted.
   - **Freshness**: `discoverChromeProfileSync` reads `Local State` directly without stale caching so profile switches or test fixture updates take effect immediately on `chats.status` / `chats.providers`.

---

## 6. Verification & New Regression Test Specification

### Canonical Existing Checks (Read-Only)
```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
node test/chats-core-test.mjs
node test/chats-profile-sync-test.mjs
node test/seat-21-relay-and-board-engine-test.mjs
node test/seat-11-chats-drivers-and-store-test.mjs
```

### New Regression Suite (`test/seat-r3-10-providers-profile-sync-test.mjs`)
1. **Module LOC & Cycle Gate**:
   - Assert `src/main/chats/adapters/providers.ts` and all `providers-*.ts` files are `<= 600` LOC.
   - Verify `architecture-boundaries-test.mjs` reports `cycles: []`.
2. **Provider Order & Sync Config Parity**:
   - Bundle `src/main/chats/adapters/providers.ts` and `src/main/chats/adapters/index.ts`; verify exact 11-item ID order (`['gemini','chatgpt','grok','deepseek','doubao','qwen','claude_code','claude','kimi','perplexity','aistudio']`), `Object.keys(PROVIDER_SYNC_CONFIG).length === 10`, `getProviderCookieSyncConfig('dots')`, and `getAutoSyncProviderIds()`.
3. **`parseChromeLocalStateProfiles` & `discoverChromeProfileSync` Parity**:
   - In an isolated temp `chromeDir`, verify `discoverChromeProfileSync` matches `await discoverChromeProfile` for: (a) auto-discovered `Default`, (b) explicit `targetEmail` matching `Profile 2`, (c) missing `Local State` (`profiles: []`, `matchedEmail: null`), and (d) corrupt JSON (`error` populated, no throw).
4. **Precedence Matrix in `getProvidersSnapshotImpl` / `getStatusSnapshotImpl`**:
   - Construct synchronous `RelayEngine` instances (isolated temp `AEXUS_BOT_HOME` + temp `chromeUserDataDir`) and verify:
     - Unset `accountEmail` & `chromeProfile` with valid `Local State` -> returns discovered `accountEmail` (`'isolated-test@example.com'`) and `profileDir` (`'Default'`).
     - Explicit `accountEmail` matching `Profile 2` with unset `chromeProfile` -> returns explicit `accountEmail` and `profileDir: 'Profile 2'`.
     - Explicit `chromeProfile: 'Profile 9'` -> overrides `profileDir` to `'Profile 9'`.
     - Missing `Local State` with unset overrides -> returns `accountEmail: ''` and `profileDir: ''`.
