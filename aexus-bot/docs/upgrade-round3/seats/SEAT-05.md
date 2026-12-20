# SEAT-05: Plugin Worker Fail-Closed ESM & Network Sandbox

---

## 1. Seat Identity & Wave
- **Seat**: `05`
- **Title**: Plugin Worker Fail-Closed ESM & Network Sandbox
- **Execution Wave**: **Wave 1** (Independent security hardening for plugin worker subprocess; zero upstream or downstream seat dependencies.)
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). ZERO `Aexus-Code`, `Work`, or `Build` integration. Do NOT modify `src/main/plugins/runtime.ts`, `src/main/plugins/registry.ts`, `src/main/plugins/view-server.ts`, `src/main/core/dispatch/port.ts`, or `test/seat-02-r2-plugin-sandbox-test.mjs`.

---

## 2. Assigned Audit Findings

| Finding ID | Origin | Severity | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|---|---|
| `R3-SEC-02` | Round 2 Gap (`SEAT-02`) | **High** | `plugin-worker.ts` `.mjs` ESM `import()` bypasses CJS `Module._load` hook & exposes raw `node:http`/`net`/`tls`/`dns`/`dgram` when `allowNetwork: false` | `src/main/plugins/plugin-worker.ts:311-354,412-425,480-482`; `src/main/plugins/worker-host.ts:442-449` | `plugin-worker.ts:480-482` loads `.mjs` entrypoints with native `await import(pathToFileURL(canonicalEntry).href)` without registering an ESM loader hook (`Module.registerHooks`). Native ESM bypasses CJS `Module._load` (`sandboxedModuleLoad`), exposing raw `node:fs`, `node:child_process`, `node:http`, `node:https`, `node:net`, `node:tls`, `node:dns`, `node:dgram`, `node:process`, and escaped `../` / `file://` imports (and allowing CJS plugins to call `await import('node:net')`). Meanwhile, Node `--permission` does not restrict networking, and `worker-host.ts:442-447` catches ANY `launchOnce(true)` error under `.asar` and retries with `usePermissionFlag = false`. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 05)
- `src/main/plugins/plugin-worker.ts`
- `src/main/plugins/worker-host.ts`
- `test/seat-r3-05-plugin-sandbox-esm-test.mjs` **(new)**

### Forbidden Neighbor Files & Read-Only Rules (Do NOT Modify)
- `src/main/plugins/runtime.ts`, `src/main/plugins/registry.ts`, `src/main/plugins/access.ts`, `src/main/plugins/view-server.ts`, `src/main/plugins/desktop.ts`
- `src/main/core/dispatch/port.ts`
- `electron.vite.config.ts`, `scripts/build-server.mjs`, `scripts/package-server.mjs`
- Existing `test/seat-02-r2-plugin-sandbox-test.mjs`, `test/seat-03-security-web-test.mjs`, and `test/plugin-sandbox-test.cjs` (read-only)

---

## 4. Cross-Seat Interface Contracts

### Frozen ESM & Worker Sandbox Contract (`INTERFACE_CONTRACTS.md` §4)
1. **Fail-Closed `Module.registerHooks` Requirement (`src/main/plugins/plugin-worker.ts`)**:
   - Check `typeof (Module as { registerHooks?: unknown }).registerHooks === 'function'` inside `lockDownRuntime(payload)` (or inject test hook override only via a non-public worker-internal guard / explicit check).
   - When `Module.registerHooks` is **unavailable**:
     - `.mjs` entrypoints and any ESM `import()` MUST throw/reject immediately (NEVER fall back to unrestricted `await import(...)`).
     - If `typeof Module.register === 'function'` is present as a secondary deny-all fallback or if unavailable, reject `.mjs` entrypoints before `import()` is ever invoked.
2. **Registered `{ resolve, load }` Hooks when `Module.registerHooks` IS available**:
   - **`resolve(specifier, context, nextResolve)`** MUST enforce the exact same boundary as CJS `Module._load`:
     - Deny network builtins (`node:http`, `node:https`, `node:http2`, `node:net`, `node:tls`, `node:dns`, `node:dns/promises`, `node:dgram`, and unprefixed forms) whenever `payload.allowNetwork !== true` (and deny all privileged builtins such as `child_process`, `worker_threads`, `vm`, `inspector`, `v8`, `module`, `os`, `cluster` regardless).
     - Allow `SAFE_SANDBOX_BUILTINS` (both `node:<name>` and `<name>`), redirecting `fs` / `node:fs`, `fs/promises` / `node:fs/promises`, and `process` / `node:process` to synthetic URLs (`aexus-sandbox:fs`, `aexus-sandbox:fs/promises`, `aexus-sandbox:process`) with `{ url, shortCircuit: true }`.
     - For relative (`./`, `../`), absolute, or `file:` specifiers: resolve canonical target inside `canonicalPluginRoot` via `fileURLToPath` + `resolvePluginPackageFile(canonicalPluginRoot, ...)` + canonical-parent / symlink check (`checkLstat` / `safeLstatLocal`), forbidding any `..`, symlink, or package escape, and rejecting `data:` / `http:` / `https:` / unknown schemes.
   - **`load(url, context, nextLoad)`**:
     - For `aexus-sandbox:fs`, `aexus-sandbox:fs/promises`, and `aexus-sandbox:process`, return `{ format: 'module', source: '...', shortCircuit: true }` synthetic ESM wrapper modules whose named AND `default` exports bridge directly to the worker's already-sandboxed `scopedSync`, `scopedPromises`, and `safeProcess` objects stored on a non-enumerable `Symbol.for('aexus.pluginWorker.sandboxBindings')` slot on `globalThis`.
     - For `file:` URLs, re-verify the canonicalized path is inside `canonicalPluginRoot` (or equals `canonicalEntry`) and symlink-free before calling `nextLoad(url, context)`.
   - Keep `globalThis.fetch` and `globalThis.WebSocket` denied (`configurable: false, writable: false`) when `payload.allowNetwork !== true`.
3. **Zero `node:vm` / `compileFunction` Invariant**:
   - `test/seat-02-r2-plugin-sandbox-test.mjs:700` asserts `!/compileFunction|node:vm/.test(workerText)`. Do NOT import `node:vm` or call `compileFunction` anywhere in `plugin-worker.ts`.
4. **Worker IPC & `worker-host.ts` Boundary**:
   - Preserve `PluginWorkerInit`, `PluginWorkerRequest`, `PluginWorkerCallback`, `PluginWorkerResponse`, `PluginWorkerEventNotification`, `createOutOfProcessPluginCore`, `activePluginWorkerCount`, `evictPluginWorkersById`, `closeAllPluginWorkers`, and `setPluginWorkerLimitsForTests`.

---

## 5. Implementation Design & Edge-Case Handling

### 5.1 Harden `src/main/plugins/plugin-worker.ts`
1. **Non-enumerable `Symbol.for('aexus.pluginWorker.sandboxBindings')` slot**:
   - Define `const SANDBOX_BINDINGS_SYMBOL = Symbol.for('aexus.pluginWorker.sandboxBindings')`.
   - Inside `lockDownRuntime(payload)`, store `Object.freeze({ fs: scopedSync, fsPromises: scopedPromises, process: safeProcess })` on `globalThis` via:
     ```ts
     Object.defineProperty(globalThis, SANDBOX_BINDINGS_SYMBOL, {
       value: Object.freeze({ fs: scopedSync, fsPromises: scopedPromises, process: safeProcess }),
       writable: false,
       configurable: false,
       enumerable: false,
     })
     ```
2. **Allow Network Builtins ONLY When `payload.allowNetwork === true` (or Keep Denied When `allowNetwork !== true`)**:
   - Define `const NETWORK_SANDBOX_BUILTINS = new Set(['http', 'https', 'http2', 'net', 'tls', 'dns', 'dns/promises', 'dgram'])`.
   - When `payload.allowNetwork === true`, preload `NETWORK_SANDBOX_BUILTINS` into `safeBuiltinsCache` (in both CJS `Module._load`, `safeGetBuiltinModule`, and ESM `resolve` allowlist).
   - When `payload.allowNetwork !== true` (default `false` in `runtime.ts:153`), **deny** every entry in `NETWORK_SANDBOX_BUILTINS` across CJS `Module._load`, `process.getBuiltinModule`, ESM `resolve`, AND `globalThis.fetch` / `globalThis.WebSocket`.
   - Also keep `process` mapped in `safeBuiltinsCache` and `Module._load` (`normalized === 'process'` -> `safeProcess`) and `safeGetBuiltinModule` (`normalized === 'process'` -> `safeProcess`).
3. **Register `Module.registerHooks` BEFORE Any Plugin Code Executes**:
   - Check `const registerHooks = (Module as unknown as { registerHooks?: (hooks: { resolve: Function; load: Function }) => unknown }).registerHooks`.
   - If `typeof registerHooks !== 'function'`:
     - Fail closed! If `canonicalEntry.endsWith('.mjs')`, throw `new Error('ESM plugin sandbox requires Node Module.registerHooks')` immediately.
     - Also register a deny-all `Module.register` loader (if `typeof (Module as any).register === 'function'`) from a static `data:text/javascript,...` hook that throws `new Error('Dynamic ESM import() is disabled without Module.registerHooks')` on every `resolve()` (remember `data:` hook bootstrap happens in `lockDownRuntime` before plugin code runs, or reject `.mjs` + any `import()` fail-closed).
   - When `typeof registerHooks === 'function'`:
     - Register `{ resolve, load }` once per worker initialization:
       - **`resolve(specifier, context, nextResolve)`**:
         1. Reject non-string / empty / NUL-containing specifiers.
         2. Reject `data:`, `http:`, `https:`, `npm:`, or any non-`file:`/`node:` URL scheme (`if (/^[a-z][a-z0-9+.-]*:/i.test(specifier) && !specifier.startsWith('node:') && !specifier.startsWith('file:')) throw ...`).
         3. Handle `aexus-sandbox:*` (only from internal resolution, never directly imported by untrusted code unless redirected by `resolve` — reject direct `specifier.startsWith('aexus-sandbox:')` from plugin callers!).
         4. Handle relative (`./`, `../`), absolute, or `file:` specifiers:
            - If `specifier.startsWith('file:')`, parse via `fileURLToPath(specifier)`, verify `path.relative(canonicalPluginRoot, targetPath)` resolves inside `canonicalPluginRoot` via `resolvePluginPackageFile` (allowing `canonicalEntry` itself), and check `checkLstat` / symlink-free segments.
            - If `./`, `../`, or `path.isAbsolute(specifier)`, compute `baseDir = context.parentURL?.startsWith('file:') ? path.dirname(fileURLToPath(context.parentURL)) : canonicalPluginRoot` and probe `[candidateRel, `${candidateRel}.mjs`, `${candidateRel}.cjs`, `${candidateRel}.js`, `${candidateRel}.json`, path.join(candidateRel, 'index.mjs'), path.join(candidateRel, 'index.cjs'), path.join(candidateRel, 'index.js')]` via `resolvePluginPackageFile(canonicalPluginRoot, rel)` (note: `resolvePluginPackageFile` already checks every path segment with `safeLstatLocal` and rejects symlinks & `..` escapes!). Return `{ url: pathToFileURL(verified).href, shortCircuit: true }`.
            - Throw `new Error(\`Plugin ESM module not found or outside package: ${specifier}\`)` if none resolve inside `canonicalPluginRoot`.
         5. Handle builtin / bare specifiers:
            - Reject bare non-builtin package specifiers unless they match `fs`, `fs/promises`, `process`, `SAFE_SANDBOX_BUILTINS`, or (only if `payload.allowNetwork === true`) `NETWORK_SANDBOX_BUILTINS`.
            - Normalize `const normalized = specifier.startsWith('node:') ? specifier.slice(5) : specifier`.
            - If `normalized === 'fs'` -> `{ url: 'aexus-sandbox:fs', shortCircuit: true }`.
            - If `normalized === 'fs/promises'` -> `{ url: 'aexus-sandbox:fs/promises', shortCircuit: true }`.
            - If `normalized === 'process'` -> `{ url: 'aexus-sandbox:process', shortCircuit: true }`.
            - If `SAFE_SANDBOX_BUILTINS.has(normalized)` (or `payload.allowNetwork === true && NETWORK_SANDBOX_BUILTINS.has(normalized)`), return `nextResolve(\`node:${normalized}\`, context)` (or `{ url: \`node:${normalized}\`, shortCircuit: true }`).
            - Otherwise throw `new Error(\`Installed plugin cannot import privileged module: ${specifier}\`)`.
       - **`load(url, context, nextLoad)`**:
         1. If `url === 'aexus-sandbox:fs'`: return `{ format: 'module', shortCircuit: true, source }` bridging `globalThis[Symbol.for('aexus.pluginWorker.sandboxBindings')].fs` (`export default mod;` + named exports for all `scopedSync` keys: `constants, promises, existsSync, readFileSync, readdirSync, statSync, lstatSync, realpathSync, writeFileSync, appendFileSync, mkdirSync, rmSync, rmdirSync, unlinkSync, renameSync, copyFileSync, createReadStream, createWriteStream`).
         2. If `url === 'aexus-sandbox:fs/promises'`: return `{ format: 'module', shortCircuit: true, source }` bridging `...fsPromises` (`export default mod;` + `readFile, readdir, stat, lstat, access, realpath, writeFile, appendFile, mkdir, rm, rmdir, unlink, rename, copyFile, utimes`).
         3. If `url === 'aexus-sandbox:process'`: return `{ format: 'module', shortCircuit: true, source }` bridging `...process` (`export default mod;` + `platform, arch, version, versions, pid, cwd, env, argv, nextTick, hrtime, getBuiltinModule, binding, _linkedBinding, dlopen, kill, chdir, exit, abort`).
         4. If `url.startsWith('node:')`: verify normalized name is in `SAFE_SANDBOX_BUILTINS` (or `NETWORK_SANDBOX_BUILTINS` if `payload.allowNetwork === true`), explicitly **excluding** `fs`, `fs/promises`, `process` (which must only load via `aexus-sandbox:*`), then delegate `return nextLoad(url, context)`.
         5. If `url.startsWith('file:')`: verify `fileURLToPath(url)` canonicalizes inside `canonicalPluginRoot` (calling `resolvePluginPackageFile(canonicalPluginRoot, path.relative(canonicalPluginRoot, fileURLToPath(url)))`), then delegate `return nextLoad(url, context)`.
         6. Reject any other URL scheme (`data:`, etc.).
4. **CJS `Module._load` & `safeGetBuiltinModule` Parity**:
   - In `resolvePluginPackageFile` / `sandboxedModuleLoad`, also support `.mjs`? No, CJS `require()` of `.mjs` in Node 24 works if `require(esm)` is enabled, so keep `sandboxedModuleLoad` checking `resolvePluginPackageFile` on any `.mjs` candidate too (so `require('./evil.mjs')` cannot bypass `resolvePluginPackageFile`).

### 5.2 Harden `src/main/plugins/worker-host.ts`
1. **Tighten `isAsar` `--permission` fallback (`lines 442-448`)**:
   - Only fall back from `launchOnce(true)` to `launchOnce(false)` if the error indicates Node `--permission` startup/ASAR incompatibility BEFORE plugin code failed sandbox/validation (e.g., `ERR_ACCESS_DENIED` or premature exit before IPC `init` reply), and NEVER retry without `--permission` if the worker returned a plugin init/sandbox error (`cannot import privileged module`, `cannot require privileged module`, `escapes`, `ESM plugin sandbox`, `Plugin must export createPlugin`).
2. **Verify `buildWorkerNodeFlags` (`lines 104-133`)**:
   - Keep `--max-old-space-size=256`, `--disallow-code-generation-from-strings`, and `--permission` / `--experimental-permission` `--allow-fs-read` / `--allow-fs-write`.

---

## 6. Verification & New Regression Test Specification

1. **Build & Existing Security Suites**:
   ```sh
   npm run typecheck
   npm run build:server
   node test/seat-02-r2-plugin-sandbox-test.mjs
   node test/seat-03-security-web-test.mjs
   ```
2. **New Regression Suite (`test/seat-r3-05-plugin-sandbox-esm-test.mjs`)**:
   Run in isolated temp `AEXUS_BOT_HOME`, deterministic plugin fixtures, zero real model calls:
   - **Test 1 (`.mjs` Plugin Happy Path via `aexus-sandbox:*`)**: Install and invoke an `.mjs` plugin (`runtime.mjs`) that imports `node:fs`, `node:fs/promises`, `node:process`, `node:path`, `node:crypto`, and a local `./lib/helper.mjs`; verify it reads/writes inside its workspace, sees empty `process.env`, and returns valid responses.
   - **Test 2 (`.mjs` Network & Privilege Escape Blocking with `allowNetwork: false`)**: Inside `.mjs` plugin, attempt dynamic & static imports of `node:http`, `http`, `node:https`, `node:net`, `node:tls`, `node:dns`, `node:dns/promises`, `node:dgram`, `node:child_process`, `node:worker_threads`, `node:vm`, `globalThis.fetch`, `globalThis.WebSocket`, `process.getBuiltinModule('node:net')`, `process.getBuiltinModule('fs')` escape (`../outside`), `file:///etc/passwd`, `data:text/javascript,...`, and symlink escape to `APP_HOME/control.token`; assert EVERY vector throws/rejects.
   - **Test 3 (`.cjs` Dynamic `import('node:net')` Blocked)**: In a `.cjs` plugin (`runtime.cjs`), invoke `await import('node:net')`, `await import('node:http')`, and `await import('../outside.mjs')`; assert all reject with sandbox error.
   - **Test 4 (Fail-Closed When `Module.registerHooks` Unavailable)**: Spawn `out/main/plugin-worker.js` directly (or preload a tiny test-only preload script via `NODE_OPTIONS` in the *test* subprocess that sets `Module.registerHooks = undefined` before requiring `plugin-worker.js`) and send `{ op: 'init', payload }` for an `.mjs` plugin; assert `ok: false` with `ESM plugin sandbox` error (never loads the `.mjs` file!).
   - **Test 5 (Zero `node:vm` / `compileFunction` & Zero `readStore()` Check)**: Verify `plugin-worker.ts` and `worker-host.ts` still contain 0 `compileFunction`/`node:vm` and 0 `readStore()` calls.
