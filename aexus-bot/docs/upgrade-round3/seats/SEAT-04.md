# SEAT-04: Shared `news-events.ts` (`970` -> `<= 600` LOC) Split

---

## 1. Seat Identity & Wave
- **Seat**: `04`
- **Title**: Shared `news-events.ts` (`970` -> `<= 600` LOC) Split
- **Execution Wave**: **Wave 1** (Pure shared-module decomposition; zero upstream or downstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). ZERO `Aexus-Code`, `Work`, or `Build` integration. Do NOT modify `src/shared/scheduler.ts`, `src/shared/channels.ts`, `src/main/scheduler/*`, or `test/realtime-news-events-e2e-test.mjs`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-BLT-01` (`news-events.ts`) | Round 2 Bloat Audit (`SEAT-17` / Shared) | **High** | `src/shared/news-events.ts` remains a `970` LOC monolith combining types, validation, matching/batching, progress telemetry, and bilingual formatting | `src/shared/news-events.ts:1-970` | `news-events.ts` accumulated schema constants (`lines 1-127`), normalization & validation (`lines 137-459`), condition matching, bucketing, fair pruning, resonance `AND`/`OR`/`pool` batch selection, and progress computation (`lines 461-893`), plus bilingual rule rendering (`lines 895-970`) in a single `970` LOC file exceeding the `<= 600` LOC modularity target. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 04)
- `src/shared/news-events.ts` (barrel preserving all named exports)
- `src/shared/news-events-types.ts` **(new)**
- `src/shared/news-events-validation.ts` **(new)**
- `src/shared/news-events-matching.ts` **(new)**
- `src/shared/news-events-describe.ts` **(new)**
- `test/seat-r3-04-news-events-split-test.mjs` **(new)**

### Forbidden Neighbor Files & Read-Only Rules (Do NOT Modify)
- `src/shared/scheduler.ts`, `src/shared/channels.ts`
- `src/main/scheduler/service.ts`, `src/main/scheduler/time.ts`, `src/main/scheduler/channel-policy.ts`
- `test/realtime-news-events-e2e-test.mjs` (read-only; imports directly from `../src/shared/news-events.ts` under Node 24 native TS execution)

---

## 4. Cross-Seat Interface Contracts

### Preserved Public Exports of `src/shared/news-events.ts` (`INTERFACE_CONTRACTS.md` §1)
Every existing named type, constant, and function export from `src/shared/news-events.ts` MUST remain exported with identical signatures and runtime behavior:
- **Types**: `NewsCountBy`, `NewsDedupeBy`, `NewsMatchMode`, `NewsEventCondition`, `NewsArrivalFact`, `NewsMatchedBucket`, `EventBucketProgress`, `EventProgressSummary`, `ReadyNewsBatch`
- **Constants**: `NEWS_COUNT_BY_VALUES`, `NEWS_DEDUPE_BY_VALUES`, `NEWS_MATCH_MODES`, `NEWS_EVENT_PLATFORMS`, `NEWS_MAX_BRANCHES`, `NEWS_MAX_MIN_COUNT`, `NEWS_MAX_KEYWORDS`, `NEWS_MAX_AUTHORS`, `NEWS_MAX_CHANNELS`, `NEWS_MAX_SOURCES`, `NEWS_CONDITION_FIELDS`, `NEWS_EVENT_RULE_FIELDS`
- **Functions**:
  - `normalizeAuthorToken(value: string): string`
  - `normalizeNewsTitleKey(title: string, body?: string): string`
  - `validateNewsCondition(raw: Record<string, any>, options?: { allowChannelIds?: boolean; allowedCountBy?: readonly NewsCountBy[] }): NewsEventCondition`
  - `validateNewsEventFields(value: Record<string, any>, eventType: 'channel.posted' | 'news.arrived'): Record<string, any>`
  - `ruleNewsConditions(rule: ScheduleRule): { matchMode: NewsMatchMode; branches: NewsEventCondition[]; maxWaitSeconds?: number; poolConfig?: Pick<NewsEventCondition, 'label' | 'minCount' | 'countBy' | 'maxWaitSeconds' | 'dedupeBy'> } | null`
  - `ruleReferencedChannelIds(rule: ScheduleRule): string[]`
  - `ruleReferencedSourceIds(rule: ScheduleRule): string[]`
  - `isNewsEventRule(rule: ScheduleRule): boolean`
  - `ruleHasBatchingOrFilters(rule: ScheduleRule): boolean`
  - `matchesNewsCondition(condition: NewsEventCondition, fact: NewsArrivalFact, canonicalizeChannelId?: (id: string) => string): boolean`
  - `matchNewsRule(rule: ScheduleRule, fact: NewsArrivalFact, canonicalizeChannelId?: (id: string) => string): NewsMatchedBucket[]`
  - `prunePendingEventsFairly(pendingEvents: ScheduleEvent[], maxPending: number, rule: ScheduleRule): ScheduleEvent[]`
  - `extractEventBuckets(event: ScheduleEvent, fallbackRule?: ScheduleRule): NewsMatchedBucket[]`
  - `filterNewBucketsAgainstPending(pendingEvents: ScheduleEvent[], candidateBuckets: NewsMatchedBucket[], rule: ScheduleRule): NewsMatchedBucket[]`
  - `selectReadyNewsBatch(job: Pick<ScheduledJob, 'rule' | 'pendingEvents'>, now?: number, maxBatchSize?: number): ReadyNewsBatch | null`
  - `computeEventProgress(job: Pick<ScheduledJob, 'rule' | 'pendingEvents' | 'eventClaims'>, now?: number): EventProgressSummary | null`
  - `describeNewsCondition(cond: NewsEventCondition, options?: { isZh?: boolean; channelNames?: Record<string, string>; sourceNames?: Record<string, string> }): string`
  - `describeNewsEventRule(rule: ScheduleRule, options?: { isZh?: boolean; channelNames?: Record<string, string>; sourceNames?: Record<string, string> }): string`

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Zero-Cycle Module Decomposition (`<= 450` LOC per file, `<= 600` LOC max)
Decompose `src/shared/news-events.ts` into a strict acyclic DAG:

1. **`src/shared/news-events-types.ts` (~145 LOC)**
   - Runtime import: `import { CHANNEL_PLATFORM_NAMES, CHANNEL_PLUGINS, type ChannelPlugin, type ChannelSocialPlugin } from './channels.ts'`
   - Type-only import: `import type { ScheduleEvent, ScheduleRule, ScheduledJob } from './scheduler'`
   - Contains all exported constants (`NEWS_COUNT_BY_VALUES`, ..., `NEWS_EVENT_RULE_FIELDS`), all exported types (`NewsCountBy`, ..., `ReadyNewsBatch`), and shared helper `export function newsPlatformLabel(plugin: string, isZh = false): string` (`lines 128-135`) so both matching and formatting reuse it without circular imports.

2. **`src/shared/news-events-validation.ts` (~335 LOC)**
   - Imports from `./news-events-types.ts` and `type { ChannelPlugin } from './channels.ts'`, `type { ScheduleRule } from './scheduler'`.
   - Contains `uniqueStringArray` (internal), `normalizeAuthorToken`, `normalizeNewsTitleKey`, `validateNewsCondition`, `validateNewsEventFields`, `pickSingleRuleCondition` (internal), `ruleNewsConditions`, `ruleReferencedChannelIds`, `ruleReferencedSourceIds`, `isNewsEventRule`, `ruleHasBatchingOrFilters`.

3. **`src/shared/news-events-matching.ts` (~430 LOC)**
   - Imports from `./news-events-types.ts` (including `newsPlatformLabel`) and `./news-events-validation.ts` (`isNewsEventRule`, `normalizeAuthorToken`, `normalizeNewsTitleKey`, `ruleNewsConditions`), plus `type { ScheduleEvent, ScheduleRule, ScheduledJob } from './scheduler'`.
   - Contains `matchesNewsCondition`, `buildBucketDescriptor` (internal), `matchNewsRule`, `prunePendingEventsFairly`, `extractEventBuckets`, `filterNewBucketsAgainstPending`, `BucketState` (internal type), `collectBucketStates` (internal), `selectReadyNewsBatch`, `computeEventProgress`.

4. **`src/shared/news-events-describe.ts` (~90 LOC)**
   - Imports from `./news-events-types.ts` (`newsPlatformLabel`, `type NewsEventCondition`) and `./news-events-validation.ts` (`ruleNewsConditions`), plus `type { ScheduleRule } from './scheduler'`.
   - Contains `describeNewsCondition` and `describeNewsEventRule`.

5. **`src/shared/news-events.ts` (~50 LOC barrel)**
   - Pure re-exports from `./news-events-types.ts`, `./news-events-validation.ts`, `./news-events-matching.ts`, and `./news-events-describe.ts`.

### 5.2 Critical Node 24 Type-Stripping & TypeScript Edge Cases
- **Explicit `.ts` Extensions on Runtime Relative Imports**: `test/realtime-news-events-e2e-test.mjs:25` executes `import { ... } from '../src/shared/news-events.ts'` directly under Node 24 native TypeScript execution (`node test/realtime-news-events-e2e-test.mjs`), where Node requires explicit `.ts` extensions on relative ESM imports, and `tsconfig.json:23` enables `"allowImportingTsExtensions": true`. Therefore, every runtime `import` / `export ... from` across `src/shared/news-events*.ts` MUST end in `.ts` (matching existing `./channels.ts` on line 1), while `import type` from `'./scheduler'` uses `import type` so Node strips it cleanly.
- **Zero `noUnusedLocals` Warnings**: Ensure no unused imports or dead locals exist in any of the 5 files (`tsconfig.json:13`).
- **DAG Cycle Check**:
  - `news-events.ts` -> `{types, validation, matching, describe}`
  - `describe` -> `{types, validation}`
  - `matching` -> `{types, validation}`
  - `validation` -> `{types}`
  - `types` -> `{channels.ts}` (plus type-only `./scheduler`)
  - Strictly acyclic (`architecture-boundaries-test.mjs` `cycles: []`).

---

## 6. Verification & New Regression Test Specification

1. **Typecheck, Architecture Boundaries & Existing E2E Suite**:
   ```sh
   npm run typecheck
   node test/architecture-boundaries-test.mjs
   npm run build
   npm run build:web
   npm run build:server
   node test/realtime-news-events-e2e-test.mjs
   ```
   - `architecture-boundaries-test.mjs` MUST report `cycles: []`.
   - `test/realtime-news-events-e2e-test.mjs` (unit + Core + desktop hidden window) MUST pass unchanged.
2. **New Regression Suite (`test/seat-r3-04-news-events-split-test.mjs`)**:
   - **Test 1 (LOC & Zero-Cycle Guard)**: Assert `src/shared/news-events.ts` and every `src/shared/news-events-*.ts` file is `<= 600` LOC (with barrel `<= 100` LOC) and has zero circular imports.
   - **Test 2 (Barrel Export Parity)**: Import `../src/shared/news-events.ts` directly under Node ESM and verify every expected runtime function (`normalizeAuthorToken`, `normalizeNewsTitleKey`, `validateNewsCondition`, `validateNewsEventFields`, `ruleNewsConditions`, `ruleReferencedChannelIds`, `ruleReferencedSourceIds`, `isNewsEventRule`, `ruleHasBatchingOrFilters`, `matchesNewsCondition`, `matchNewsRule`, `prunePendingEventsFairly`, `extractEventBuckets`, `filterNewBucketsAgainstPending`, `selectReadyNewsBatch`, `computeEventProgress`, `describeNewsCondition`, `describeNewsEventRule`) and constant (`NEWS_COUNT_BY_VALUES`, `NEWS_DEDUPE_BY_VALUES`, `NEWS_MATCH_MODES`, `NEWS_EVENT_PLATFORMS`, `NEWS_CONDITION_FIELDS`, `NEWS_EVENT_RULE_FIELDS`, numeric bounds) is exported and non-`undefined`.
   - **Test 3 (Functional Edge Cases)**: Verify `validateNewsEventFields` (`pool` + `branches`, `all` < 2 branches error, `channelIds` rejected on `channel.posted`), `matchNewsRule` (`pool` vs `all` vs `any`), `prunePendingEventsFairly` (quiet-branch preservation), `selectReadyNewsBatch` (`maxWaitSeconds` flush & fair-share round-robin), `computeEventProgress`, and `describeNewsEventRule` (`isZh: true` and `false`).
