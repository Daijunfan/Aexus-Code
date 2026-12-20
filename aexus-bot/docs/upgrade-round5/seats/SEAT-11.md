# Seat 11 — Desktop Signing, macOS Installer Hardening & Server Packaging (`R5-PKG-01`..`03`)

- **Findings Owned**: `R5-PKG-01` (**CRITICAL**), `R5-PKG-02` (**HIGH**), `R5-PKG-03` (**LOW**)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `scripts/package-desktop.mjs`
  - `scripts/install-app.mjs`
  - `scripts/package-server.mjs`
  - `test/seat-r5-11-packaging-installer-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §6`, `package.json`, `build.py`

---

## 1. Root Cause & Verified Locations
1. `scripts/package-desktop.mjs:78, 86-103` (`R5-PKG-01`):
   - `package.json:229` sets `"mac": { "identity": null }`. Because `signMacAppSafely` only runs inside `if (platform === 'mac' && development)` (`:86`), non-`--development` `npm run dist` / `dist:mac` builds skip `signMacAppSafely` (`:101-102`) and emit unsigned Apple Silicon Mach-O binaries killed by `SIGKILL` on launch.
2. `scripts/install-app.mjs:14-27, 51-53, 71, 82-94, 118` (`R5-PKG-02`):
   - `runningAppPids(target)` & `runningApp(target)` (`:14-27`) only check `cmd.trim().startsWith(target + '/Contents/')`, missing `node` daemons spawned from `app.asar` (e.g. `/opt/homebrew/bin/node /Applications/Aexus Bot.app/Contents/Resources/app.asar/...`).
   - `replaced` legacy `.app` bundles (`:82-87`) are deleted without calling `lsregister -u` on their `/Applications/...` paths first.
   - `sourceReal = fs.realpathSync(source)` (`:52`) is computed, yet `plist`, `archive`, and `/usr/bin/ditto` (`:63-71`) receive raw `source` (failing on symlinked `--source`).
   - CLI arg parser (`:118`) fails to handle `--source=<val>` or missing trailing flag values cleanly, throwing `TypeError` in `path.resolve(undefined)`.
3. `scripts/package-server.mjs:45-47` (`R5-PKG-03`):
   - Copies `resources/preview-worker` but omits `resources/news-briefing` included in desktop `extraResources`.

---

## 2. Exact Required Changes
1. **`scripts/package-desktop.mjs`**:
   - Run `signMacAppSafely` (`--dir` -> `signMacAppSafely` -> `--prepackaged` if `!directory`) whenever `platform === 'mac'` and no valid Developer ID signing identity (`CSC_LINK` / non-null identity) is configured, not only when `development === true`.
2. **`scripts/install-app.mjs`**:
   - In `runningAppPids` & `runningApp`, match `cmd.includes(target + '/Contents/')` (and check both `target` and `fs.realpathSync` when available).
   - Unregister every `replaced` legacy bundle via `lsregister -u <app>` before deleting its backup (`:87`).
   - Pass `sourceReal` to `plist`, `archive`, and `/usr/bin/ditto` (while removing both `source` and `sourceReal` / unregistering on `/Applications` install).
   - Support `--flag=value` and validate that `--source` / `--target` have non-empty values before `path.resolve`.
3. **`scripts/package-server.mjs`**:
   - Include `'resources/news-briefing'` (guarded by `fs.existsSync` if optional in minimal fixtures) in the staged copy list alongside `'resources/preview-worker'`.

---

## 3. Verification
1. Create `test/seat-r5-11-packaging-installer-test.mjs` testing (pure unit / isolated temp dir checks; DO NOT touch `/Applications/Aexus Bot.app`):
   - `runningAppPids` matches `/opt/homebrew/bin/node /tmp/.../Aexus Bot.app/Contents/Resources/app.asar/out/main/daemon.js`.
   - CLI parser rejects `--source` without a value cleanly (exit code 1, clear error message, no `TypeError`) and accepts `--source=/path/...`.
   - `installApp` handles a symlinked `--source` inside temp dirs cleanly without breaking ASAR verification.
   - `package-desktop.mjs` invokes ad-hoc Mach-O signing on non-`--development` `mac` builds when no Developer ID identity is set, and `package-server.mjs` includes `resources/news-briefing`.
2. Run:
   ```sh
   npm run release:check -- --technical
   node test/seat-r5-11-packaging-installer-test.mjs
   ```
