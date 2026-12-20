# Seat 02 — `capture.view` Cross-Scope Authorization Hardening

- **Findings**: `R6-SEC-02` (**HIGH**)
- **Exact Writable Files**:
  - `src/main/visual/capture-view.ts`
  - `test/seat-r6-02-capture-view-authz-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/shared/api-registry.ts`, `src/main/authorization.ts`, `src/main/visual/capture-workbench.ts`, `src/main/visual/capture-channel.ts`, `src/main/visual/renderer.ts`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-SEC-02` — Enforce Strict Scoping on Non-Admin `capture.view` (`src/main/visual/capture-view.ts`)
1. In `src/main/visual/capture-view.ts:35-40`:
   - Remove `'news'` from the non-admin `!admin` allowlist (`['employee', 'group', 'channel']` only). `'news'`, `'library'`, `'messages'`, `'hosts'`, and global summaries require Secretary or User (`isAppAdministrator(principal)`).
   - For `!admin`, require a non-empty `args.targetId?.trim()` for ALL allowed views (`'employee'`, `'group'`, `'channel'`). Never allow a non-admin caller to fall through into the global summary `else` branch (`:99-112`, which exposes global counts and top-10 employees' titles, roles, engines, and Core-host `cwd` paths).
2. In `src/main/visual/capture-view.ts:94-98` (`args.view === 'group' && args.targetId`):
   - Enforce group authorization before calling `readChatMessages(args.targetId)`:
     - Require that the group exists (if not, throw unknown group error) AND when `!admin`, verify the caller is permitted to read that group (e.g., group member / owner / `canControl` / `requireGroupMember` or `isGroupAccessibleToPrincipal` matching `chat-groups.ts` / `authorization.ts` group read rules).
     - Also check that `captureEmployeeState` (`view: 'employee'`) and `captureChannelPost` (`view: 'channel'`) continue to enforce subordinate `canControl` and `requireChannelReader` respectively, and add a defensive guard on the `else` branch (`if (!admin) throw Error(...)`) so future view additions can never accidentally leak the global summary.

---

## 2. Verification

Create `test/seat-r6-02-capture-view-authz-test.mjs` in isolated temp `AEXUS_BOT_HOME`:
1. Seed a Secretary, a Manager A (with subordinate Employee A and Group A), and an unrelated Manager B / Employee B / Private Group B.
2. Verify Manager A calling `capture.view` with `{ view: 'news' }`, `{ view: 'employee' }` (no `targetId`), `{ view: 'group' }` (no `targetId`), or `{ view: 'channel' }` (no `targetId`) is rejected.
3. Verify Manager A calling `capture.view` with `{ view: 'group', targetId: groupB.id }` (where Manager A is not a member/controller) is rejected and does NOT leak `groupB` messages.
4. Verify Manager A calling `capture.view` on its own authorized Group A / subordinate Employee A succeeds, and Secretary/Operator calling global `capture.view` continues to work.

Run:
```sh
npm run typecheck
node test/architecture-boundaries-test.mjs
node test/seat-r6-02-capture-view-authz-test.mjs
```
