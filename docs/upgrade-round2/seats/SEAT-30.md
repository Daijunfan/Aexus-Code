# Seat 30 — Renderer Settings, Governance, Modals, Command Palette & Office

## 1. Seat Identity & Wave
- **Seat**: `30` (`SEAT-30`)
- **Title**: Renderer Settings, Governance, Modals, Command Palette & Office
- **Execution Wave**: **Wave 3b** (depends on **Wave 3a** Seat 24 `appStore.ts` selectors; completes all remaining missed Round 1 `SEAT-14` Settings/Clone/Storage decompositions, `SettingsPanel` `store` prop removal, and missing UI regression tests)
- **Dependencies**:
  - **Seat 24** (`src/renderer/src/state/appStore.ts` `usePreferencesSlice()`, `useEmployeesMap()`, `useEmployeeIds()`)
  - **Seat 26** (`src/renderer/src/components/LibraryView.tsx` — `SettingsPanel` renders `LazyLibraryView` without `store`)
  - **Seat 29** (`src/renderer/src/components/HomeView.tsx` — renders `SettingsPanel`, `CloneEmployeeForm`, `GlobalCommandPalette`, `GlobalActivityPill`, `EmployeeForm`)

---

## 2. Assigned Audit Findings

| Canonical ID | Summary | Exact File Paths, Symbols & Line Ranges | Verified Root Cause |
|---|---|---|---|
| **Round 1 `SEAT-14` Carry-Over** (`CAT5-01` / `R2-BLT-01`) | Missed Round 1 `SettingsPanel.tsx` decomposition + residual `SettingsSchedulesView.tsx` / `OfficeForms.tsx` monoliths (`> 800 LOC`) | - `src/renderer/src/components/SettingsPanel.tsx` (**1,389 LOC** — 0% split in Round 1)<br>- `src/renderer/src/office/OfficeForms.tsx` (**865 LOC**)<br>- `src/renderer/src/components/SettingsSchedulesView.tsx` (**846 LOC**; Round 1 already extracted `office/ScheduleEditorDrawer.tsx` 362 LOC & `office/ScheduleRunHistory.tsx` 423 LOC)<br>- *(Verified on disk)* `src/renderer/src/components/CloneEmployeeForm.tsx` (**705 LOC**; Round 1 already extracted `office/CloneTargetFields.tsx` 586 LOC & `office/CloneContextPreview.tsx` 156 LOC) and `src/renderer/src/components/StorageMigrationModal.tsx` (**773 LOC**; Round 1 already extracted `StorageMigrationPlanStep.tsx` 259 LOC & `StorageMigrationProgressStep.tsx` 219 LOC) | Round 1 decomposed `GlobalCommandPalette.tsx` (1,810 -> 715 LOC), `CloneEmployeeForm.tsx` (1,198 -> 705 LOC via `office/Clone*`), `StorageMigrationModal.tsx` (1,105 -> 773 LOC via `StorageMigration*Step.tsx`), and partially split `SettingsSchedulesView.tsx` (1,233 -> 846 LOC via `office/Schedule*`), **but** left `SettingsPanel.tsx` (1,389 LOC) 100% unsplit, left `OfficeForms.tsx` (865 LOC) & `SettingsSchedulesView.tsx` (846 LOC) over 800 LOC, and added zero `test/seat-14-*.mjs` regression tests for these modals/views. |
| **Round 1 `SEAT-14 §4.1`** | `SettingsPanel.tsx` & `GlobalActivityPill.tsx` still require `store: Store` prop | - `src/renderer/src/components/SettingsPanel.tsx:56, 65, 602, 621, 1216`<br>- `src/renderer/src/components/GlobalActivityPill.tsx:38`<br>- `src/renderer/src/components/GlobalCommandPalette.tsx:54` (`store?: Store`) | `SettingsPanel.tsx` requires `store: Store` solely to read `store.sessions.filter(...)` at line `1216` and pass `store={store}` to `LazyLibraryView` (`602`) and `LazySchedulesView` (`621`). `GlobalActivityPill.tsx:38` also requires `store: Store`. |
| **Round 1 `SEAT-14` Carry-Over** (`CAT6-17`, `CAT6-18`) | Missing automated regression tests for `CloneEmployeeForm`, `SettingsSchedulesView`, `StorageMigrationModal`, and `GlobalCommandPalette` | - `CloneEmployeeForm.tsx:241–244` (`loading: false` on `!targetHostId`)<br>- `SettingsSchedulesView.tsx:252–310` (`loadSeqRef`/`runsSeqRef`/`mountedRef`)<br>- `StorageMigrationModal.tsx:36–59` (`MAX_TRACKED_JOBS = 100`)<br>- `GlobalCommandPalette.tsx:135–153, 285` (`botChannelIds`/`botChannelSig`, `restoreThemePreview()`) | All four Round 1 fixes landed in source, **but** zero Seat-14 tests were created to verify them under real hidden-window Desktop & `--web` Chromium runs. |

---

## 3. Disjoint File Ownership

### Writable Files (`Seat 30` Only — 107 Existing + New Submodules & Tests)
- `src/renderer/src/components/ApplicationLauncher.tsx`
- `src/renderer/src/components/CloneEmployeeForm.tsx`
- `src/renderer/src/components/GlobalActivityPill.tsx`
- `src/renderer/src/components/GlobalCommandPalette.tsx`
- `src/renderer/src/components/SettingsPanel.tsx`
- `src/renderer/src/components/SettingsSchedulesView.tsx`
- `src/renderer/src/components/ShortcutCheatsheetModal.tsx`
- `src/renderer/src/components/StorageFolderFields.tsx`
- `src/renderer/src/components/StorageHostBadge.tsx`
- `src/renderer/src/components/StorageLocationPicker.tsx`
- `src/renderer/src/components/StorageMigrationModal.tsx`
- `src/renderer/src/components/StorageMigrationPlanStep.tsx`
- `src/renderer/src/components/StorageMigrationProgressStep.tsx`
- `src/renderer/src/components/command-palette/PaletteResultRow.tsx`
- `src/renderer/src/components/command-palette/paletteScoring.ts`
- `src/renderer/src/components/command-palette/paletteSources.ts`
- `src/renderer/src/office/CloneContextPreview.tsx`
- `src/renderer/src/office/CloneTargetFields.tsx`
- `src/renderer/src/office/EmployeeFolderPicker.tsx`
- `src/renderer/src/office/OfficeForms.tsx`
- `src/renderer/src/office/RemoteConnectionFields.tsx`
- `src/renderer/src/office/ScheduleEditorDrawer.tsx`
- `src/renderer/src/office/ScheduleRunHistory.tsx`
- `src/renderer/src/office/TeamOSIcon.tsx`
- `src/renderer/src/office/useDialogFocus.ts`
- Explicit 82 `src/renderer/src/styles/*.css` files owned by Seat 30:
  - `src/renderer/src/styles/ambient-motion.css`
  - `src/renderer/src/styles/application-launcher.css`
  - `src/renderer/src/styles/audio-playback.css`
  - `src/renderer/src/styles/avatar-surfaces.css`
  - `src/renderer/src/styles/base.css`
  - `src/renderer/src/styles/bot-directory.css`
  - `src/renderer/src/styles/bot-native-manager.css`
  - `src/renderer/src/styles/bot-workers.css`
  - `src/renderer/src/styles/bots-command-craft.css`
  - `src/renderer/src/styles/channel-access.css`
  - `src/renderer/src/styles/channel-avatar.css`
  - `src/renderer/src/styles/channel-discussion.css`
  - `src/renderer/src/styles/channel-engines.css`
  - `src/renderer/src/styles/channel-posts.css`
  - `src/renderer/src/styles/channel-profile.css`
  - `src/renderer/src/styles/channels.css`
  - `src/renderer/src/styles/chat.css`
  - `src/renderer/src/styles/collaboration.css`
  - `src/renderer/src/styles/company-views.css`
  - `src/renderer/src/styles/composer-actions.css`
  - `src/renderer/src/styles/conversation-controls.css`
  - `src/renderer/src/styles/conversation-notice.css`
  - `src/renderer/src/styles/conversation-workspaces.css`
  - `src/renderer/src/styles/creation-forms.css`
  - `src/renderer/src/styles/desktop-quit.css`
  - `src/renderer/src/styles/emoji-picker.css`
  - `src/renderer/src/styles/employee-profile.css`
  - `src/renderer/src/styles/employee-workbench.css`
  - `src/renderer/src/styles/fragments.css`
  - `src/renderer/src/styles/group-avatar.css`
  - `src/renderer/src/styles/group-cards.css`
  - `src/renderer/src/styles/group-chat.css`
  - `src/renderer/src/styles/group-hub.css`
  - `src/renderer/src/styles/group-message-layout.css`
  - `src/renderer/src/styles/group-settings.css`
  - `src/renderer/src/styles/group-stickers.css`
  - `src/renderer/src/styles/group-surfaces.css`
  - `src/renderer/src/styles/group-thread.css`
  - `src/renderer/src/styles/hub-bridge.css`
  - `src/renderer/src/styles/library-modals.css`
  - `src/renderer/src/styles/library-native.css`
  - `src/renderer/src/styles/math-formula.css`
  - `src/renderer/src/styles/message-bubble-contour.css`
  - `src/renderer/src/styles/message-categories.css`
  - `src/renderer/src/styles/message-collaboration.css`
  - `src/renderer/src/styles/message-identity.css`
  - `src/renderer/src/styles/message-management.css`
  - `src/renderer/src/styles/message-media-layout.css`
  - `src/renderer/src/styles/message-navigation.css`
  - `src/renderer/src/styles/message-polish.css`
  - `src/renderer/src/styles/message-send.css`
  - `src/renderer/src/styles/message-sorting.css`
  - `src/renderer/src/styles/message-surface.css`
  - `src/renderer/src/styles/message-viewport.css`
  - `src/renderer/src/styles/message-workspace.css`
  - `src/renderer/src/styles/messages.css`
  - `src/renderer/src/styles/messenger.css`
  - `src/renderer/src/styles/native-composer.css`
  - `src/renderer/src/styles/native-input-context.css`
  - `src/renderer/src/styles/panels.css`
  - `src/renderer/src/styles/plugin-access.css`
  - `src/renderer/src/styles/product-density.css`
  - `src/renderer/src/styles/rich-message-text.css`
  - `src/renderer/src/styles/runtime-settings.css`
  - `src/renderer/src/styles/scrollbars.css`
  - `src/renderer/src/styles/session.css`
  - `src/renderer/src/styles/settings-library-craft.css`
  - `src/renderer/src/styles/settings-schedules.css`
  - `src/renderer/src/styles/settings-studio.css`
  - `src/renderer/src/styles/shared-files.css`
  - `src/renderer/src/styles/shared.css`
  - `src/renderer/src/styles/storage-migration.css`
  - `src/renderer/src/styles/surfaces.css`
  - `src/renderer/src/styles/team-layout.css`
  - `src/renderer/src/styles/themes.css`
  - `src/renderer/src/styles/tokens.css`
  - `src/renderer/src/styles/view-preferences.css`
  - `src/renderer/src/styles/visual-cards.css`
  - `src/renderer/src/styles/voice-recorder.css`
  - `src/renderer/src/styles/workbench.css`
  - `src/renderer/src/styles/workspace-chrome.css`
  - `src/renderer/src/styles/workspace-design.css`
- `(new)` Decomposed submodules under `src/renderer/src/components/settings/`, `src/renderer/src/components/storage/`, and `src/renderer/src/office/`:
  - `src/renderer/src/components/settings/SettingsAppearanceSection.tsx`, `SettingsHostsSection.tsx`, `SettingsLicenseEmployeeSection.tsx` (split from `SettingsPanel.tsx`)
  - `src/renderer/src/components/settings/useScheduleActions.ts` (split from `SettingsSchedulesView.tsx` alongside existing `office/ScheduleEditorDrawer.tsx` and `office/ScheduleRunHistory.tsx`)
  - `src/renderer/src/components/storage/storageMigrationTracker.ts` (split from `StorageMigrationModal.tsx` alongside existing `StorageMigrationPlanStep.tsx` and `StorageMigrationProgressStep.tsx`)
  - `src/renderer/src/office/OfficeEmployeeCreateFields.tsx` (split from `OfficeForms.tsx`)
- `(new)` Regression tests: `test/seat-30-settings-modals-ui-test.mjs`

### Explicitly Forbidden Neighbor Files (DO NOT MODIFY)
- `src/renderer/src/styles/{board-engine,chats-board*,chats-skills,chats-subpages,chats-ux-modes,chats-workflows}.css` (Seat 27)
- `src/renderer/src/styles/chats-web.css` (Seat 28)
- `src/renderer/src/library/library-shelf-stage.css` (Seat 26)
- `src/renderer/src/web/web.css`, `src/renderer/src/assets/plugins.css`, `src/renderer/src/App.tsx`, `src/renderer/src/state/*.ts` (Seat 24)
- `src/renderer/src/components/HomeView.tsx`, `src/renderer/src/components/LibraryView.tsx` (Seats 29 & 26)
- Existing read-only tests: `test/worker-input-performance-ui-test.mjs`, `test/storage-migration-core-test.mjs`, `test/visual-storage-governance-ui-test.mjs`, `test/application-launcher-ui-test.mjs`, `test/team-board-ui-test.mjs`.

---

## 4. Cross-Seat Interface Contracts

1. **Consume Wave 3a Selectors & Drop `store` Prop (`Seat 24 -> Seat 30`)**:
   - Migrate `SettingsPanel.tsx`, `GlobalActivityPill.tsx`, and `GlobalCommandPalette.tsx` to read `useEmployeesMap()` and `usePreferencesSlice()` directly from `src/renderer/src/state/appStore.ts`.
   - Remove `store={store}` from `<LazyLibraryView>` (`SettingsPanel.tsx:602` -> Seat 26) and `<LazySchedulesView>` (`SettingsPanel.tsx:621`).
   - Make `store?: Store` **optional deprecated** (unused internally) on `SettingsPanel` and `GlobalActivityPill` so `HomeView.tsx` (Seat 29) compiles cleanly in parallel Wave 3b regardless of merge order, and remove `store: Store` usage completely.
2. **Preserve Global CSS, Dialog Focus & Migration Exports**:
   - Preserve `OPEN_STORAGE_MIGRATION_EVENT`, `CHANNEL_MEDIA_INVALIDATE_EVENT`, `MAX_TRACKED_JOBS`, `getTrackedMigrationJobCount()`, `getNotifiedTerminalJobCount()` from `StorageMigrationModal.tsx` (and `GlobalStorageMigrationMonitor` consumed by `App.tsx`).
   - Preserve `activeDialog` / `useDialogFocus` exports in `src/renderer/src/office/useDialogFocus.ts` (consumed by `LibraryView.tsx`, `App.tsx`, etc.).

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Migrate `SettingsPanel` & `GlobalActivityPill` Off `store: Store` (`SEAT-14 §4.1`)
- In `SettingsPanel.tsx`:
  - Replace `store.sessions.filter(...)` at line `1216` with `useEmployeesMap()` (`Array.from(employeesMap.values()).filter((c) => !c.deleting)`).
  - Replace `value` / `store` preference reads with `usePreferencesSlice()` fallback when `value` is omitted, and change `store?: Store` to optional unused (or drop once `HomeView` drops passing it).
  - Remove `store={store}` passed to `<LazyLibraryView>` (`602`) and `<LazySchedulesView>` (`621`).
- In `GlobalActivityPill.tsx` & `GlobalCommandPalette.tsx`:
  - Replace `store` reads with `useEmployeesMap()` and `usePreferencesSlice()`; make `store?: Store` optional unused.

### 5.2 Monolith Decomposition (`CAT5-01` / `R2-BLT-01` — Target `<= 650 LOC` per File)
1. **`src/renderer/src/components/SettingsPanel.tsx` (1,389 LOC -> `<= 550 LOC`)**:
   - Extract `settings/SettingsAppearanceSection.tsx` (theme, shellTheme, accent/link colors, pageZoom, wallpaper).
   - Extract `settings/SettingsHostsSection.tsx` (cloud hosts list, connection status, host modal/access triggers).
   - Extract `settings/SettingsLicenseEmployeeSection.tsx` (employee default mode/workspace root, shared dirs, license viewer, storage cleanup/migration).
2. **`src/renderer/src/components/SettingsSchedulesView.tsx` (846 LOC -> `<= 550 LOC`)**:
   - Refine existing `office/ScheduleEditorDrawer.tsx` (362 LOC) and `office/ScheduleRunHistory.tsx` (423 LOC) rather than creating duplicates, and extract `settings/useScheduleActions.ts` (schedule CRUD, pause/resume/trigger, keeping `loadSeqRef` / `runsSeqRef` / `mountedRef` stale-response guards intact).
3. **`src/renderer/src/components/CloneEmployeeForm.tsx` (705 LOC) & `StorageMigrationModal.tsx` (773 LOC)**:
   - Keep and refine existing Round 1 extractions (`office/CloneTargetFields.tsx` 586 LOC, `office/CloneContextPreview.tsx` 156 LOC preserving `CAT6-18` `loading: false` reset; `StorageMigrationPlanStep.tsx` 259 LOC, `StorageMigrationProgressStep.tsx` 219 LOC) — do **not** create duplicate `clone/` or `storage/*Step` files.
   - Extract `storage/storageMigrationTracker.ts` from `StorageMigrationModal.tsx` (module-level bounded `trackedJobs` / `notifiedTerminalJobs` / `MAX_TRACKED_JOBS = 100` / `GlobalStorageMigrationMonitor`), slimming `StorageMigrationModal.tsx` from 773 LOC to `<= 550 LOC`.
4. **`src/renderer/src/office/OfficeForms.tsx` (865 LOC -> `<= 550 LOC`)**:
   - Extract `office/OfficeEmployeeCreateFields.tsx` (engine/model/effort/workspace creation fields).

---

## 6. Verification Plan

### Existing Read-Only Verification Commands
```sh
npm run typecheck
npm run build
npm run build:web
node test/architecture-boundaries-test.mjs
node test/worker-input-performance-ui-test.mjs
node test/application-launcher-ui-test.mjs
node test/visual-storage-governance-ui-test.mjs
node test/storage-migration-core-test.mjs
node test/team-board-ui-test.mjs
```

### Required UI Background Verification (per `AGENTS.md`)
- **Desktop Hidden Window (`AEXUS_BOT_HIDDEN=1`, NEVER `AEXUS_BOT_HEADLESS=1` when `BrowserWindow` is needed)**: launch Electron with `AEXUS_BOT_HIDDEN=1` and assert `BrowserWindow.getAllWindows().every((w) => !w.visible && !w.focused)`.
- **Headless Web Browser (`--web`)**: verify in headless Chromium against `web/server.ts` with isolated temp `AEXUS_BOT_HOME`.

### New Regression Tests (`test/seat-30-*.mjs`)
Create `test/seat-30-settings-modals-ui-test.mjs` (both desktop hidden-window `AEXUS_BOT_HIDDEN=1` and `--web` headless Chromium):
1. **`CAT6-18` Interactive Modal & Schedule Regressions**:
   - `CloneEmployeeForm`: switch destination to Cloud before picking a host -> verify preview loading spinner clears immediately (`loading === false`) and is never stuck.
   - `SettingsSchedulesView`: inject delayed out-of-order `schedule.list` responses -> verify newer schedule state is preserved and stale older response is discarded.
   - `GlobalCommandPalette`: hover/preview a theme option, press `Escape` / click backdrop -> verify `document.documentElement.dataset.theme` and `dataset.shellTheme` revert cleanly to the original theme; verify `botChannelIds` updates trigger search refresh.
2. **`CAT6-17` `StorageMigrationModal` Bounded Tracking**:
   - Emit >120 terminal migration progress events -> verify `getTrackedMigrationJobCount() <= 100` while active `running` jobs are never evicted.
3. **`SEAT-14 §4.1` & `R2-BLT-01` Structural Verification**:
   - Open `SettingsPanel` (Appearance, Schedules, Library tabs) and `EmployeeForm`, verify zero runtime errors and confirm `SettingsPanel.tsx`, `SettingsSchedulesView.tsx`, `CloneEmployeeForm.tsx`, `StorageMigrationModal.tsx`, and `OfficeForms.tsx` are each `<= 750 LOC`.
