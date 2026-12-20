# Seat 07 — Tunnel Symlink Safety, Remote Promote, Atomic Write & Win PATH (`R5-TNL-01`..`05`)

- **Findings Owned**: `R5-TNL-01` (**CRITICAL**), `R5-TNL-02` (**CRITICAL**), `R5-TNL-03` (**HIGH**), `R5-TNL-04` (**HIGH**), `R5-TNL-05` (**MEDIUM**), plus Python `directory-apply` (`R5-MIG-03` Python half)
- **Execution Mode**: Immediate 1-shot parallel execution.
- **Disjoint File Ownership**:
  - `Modules/Tunnel/remote.py`
  - `Modules/Tunnel/workspace_files.py`
  - `Modules/Tunnel/workspace_transfer.py`
  - `Modules/Tunnel/native_executor.py`
  - `Modules/Tunnel/agent_process.py`
  - `src/main/employee-workspace-removal.ts`
  - `Modules/Tunnel/tests/test_round5_tunnel_safety.py` *(new)*
  - `test/seat-r5-07-tunnel-symlink-promote-test.mjs` *(new)*
- **Read-Only Reference**: `docs/upgrade-round5/INTERFACE_CONTRACTS.md §1, §4`, `src/main/channel-migration-staging.ts:443-497`, `src/main/files.ts:122, 137-160`

---

## 1. Root Cause & Verified Locations
1. `Modules/Tunnel/remote.py:53-55, 171, 197`, `Modules/Tunnel/workspace_files.py:339-347`, `Modules/Tunnel/workspace_transfer.py:526-530`, `src/main/employee-workspace-removal.ts:133-144` (`R5-TNL-01`):
   - `remote.py:53` resolves `self.cwd = Path(config["directory"]).expanduser().resolve()`, passing `self.root` (`resolved`) into `workspace_files(...)`. Thus `original_root.is_symlink()` (`workspace_files.py:340`) is always `False` over SSH, disabling `strictLinks` root checks and causing `remove-directory(allowRoot=True)` (`workspace_transfer.py:529`) to follow a symlinked root and delete the symlink target!
   - Also when `!parentBase` (`employee-workspace-removal.ts:133-144`) and remote `card.cwd` was already deleted externally, `remote.py:54` raises `"Target working directory does not exist"` instead of allowing `remove-directory` to report `{ removed: false }`.
2. `Modules/Tunnel/workspace_transfer.py:318-348` (`R5-TNL-02`):
   - `channel-promote-stage` in `bind` mode lacks conflict preflight (`dst_f.exists() or dst_f.is_symlink()`) and rollback, swaps `.aexus-channel` and deletes `backup_managed` before moving remaining files, and when `overwrite` is falsy + `dst_f` exists, leaves `src_f` in `stage_dir` and deletes it via `shutil.rmtree(stage_dir)` (silent data loss).
3. `Modules/Tunnel/workspace_files.py:498-509` (`R5-TNL-03`):
   - `write` calls `file.write_bytes` / `file.write_text` directly instead of `_atomic_write_bytes`, and `create=True` checks `file.exists()` non-atomically (TOCTOU race) instead of `os.O_WRONLY | os.O_CREAT | os.O_EXCL` (+ `O_NOFOLLOW`).
4. `Modules/Tunnel/native_executor.py:33` & `Modules/Tunnel/agent_process.py:33` (`R5-TNL-04`):
   - PowerShell single-quoted `'$env:PATH=$env:PATH+";$HOME\\.local\\bin;$env:APPDATA\\npm";'` prevents `$HOME` and `$env:APPDATA` expansion on Windows SSH.
5. `Modules/Tunnel/workspace_files.py:272, 449-451, 478-482` (`R5-TNL-05`) & `workspace_transfer.py:404-405, 450-456` (`R5-MIG-03`):
   - `asset_inventory`, `shared-list`, and `list` lack `try...except OSError` around transient `stat`/`lstat` calls; `list` does not filter `migrationLink` aliases from `.aexus-bot/directory-renames.json` when `hidden=False`; `directory-apply` writes `.aexus-bot/directory-renames.json` non-atomically and lacks per-item `try/except` in its rollback loop.

---

## 2. Exact Required Changes
1. **`Modules/Tunnel/remote.py` & `src/main/employee-workspace-removal.ts`**:
   - Keep `self.raw_root = Path(config["directory"]).expanduser()` in `Workspace` (passing `self.raw_root` into `workspace_files` when calling `workspace`), so `original_root.is_symlink()` accurately detects symlinked roots!
   - Support missing remote target cleanly when `employee-workspace-removal.ts` (`!parentBase`) probes/removes an already-deleted `card.cwd` (e.g. `missingOk` / `ENOENT` handling returning `{ removed: false, path: ... }` without weakening `Workspace.__init__` for live execution).
2. **`Modules/Tunnel/workspace_transfer.py`**:
   - In `channel-promote-stage` (`mode == "bind"`):
     - Mirror `promoteLocalStage`: run full preflight `assert_no_bind_conflicts` checking `dst_f.exists() or dst_f.is_symlink()` for every staged file when `overwrite` is falsy (raising before mutating `.aexus-channel` or any target file).
     - Keep `backup_managed` until all moves succeed; roll back moved files + `.aexus-channel` on failure.
   - In `directory-apply`: write `.aexus-bot/directory-renames.json` atomically (`_atomic_write_bytes`) merging prior aliases safely, and wrap each rollback step in `try/except`.
3. **`Modules/Tunnel/workspace_files.py`**:
   - Route `write` through `_atomic_write_bytes` (with `O_CREAT | O_EXCL` + `O_NOFOLLOW` atomic creation when `create=True`).
   - Guard transient `stat`/`lstat` in `asset_inventory`, `shared-list`, and `list` with `try...except OSError: continue`.
   - In `list`, when `not args.get("hidden")`, read `.aexus-bot/directory-renames.json` and filter `migrationLink` alias entries matching `files.ts:122`.
4. **`Modules/Tunnel/native_executor.py:33` & `Modules/Tunnel/agent_process.py:33`**:
   - Replace literal single-quoted `$HOME`/`$env:APPDATA` with proper PowerShell expansion/concatenation (`';$env:PATH=$env:PATH+";"+$HOME+"\\.local\\bin;"+$env:APPDATA+"\\npm";'`).

---

## 3. Verification
1. Create `Modules/Tunnel/tests/test_round5_tunnel_safety.py` and `test/seat-r5-07-tunnel-symlink-promote-test.mjs` testing:
   - `Workspace` + `workspace_files`: symlinked root fails `strictLinks=True` and `remove-directory(allowRoot=True)` without deleting symlink target.
   - `channel-promote-stage` `bind` mode: rejects collisions (`exists()` and dangling `is_symlink()`) before touching `.aexus-channel`, preserves staged/target files, and rolls back cleanly on mid-walk error.
   - `write` with `create=True` fails atomically (`O_EXCL`) on existing file and never leaves partial files.
   - Windows PowerShell PATH helper emits expandable `$HOME` / `$env:APPDATA` syntax.
   - `list` filters `migrationLink` aliases when `hidden=False` and survives transient `FileNotFoundError`.
   - `removeEmployeeWorkspace` remote `!parentBase` already-deleted directory returns `{ removed: false }`.
2. Run:
   ```sh
   npm run typecheck
   python3 -m unittest discover -s Modules/Tunnel/tests -v
   node test/seat-08-migration-and-workspaces-test.mjs
   node test/seat-10-r2-cross-cloud-transfers-test.mjs
   node test/seat-r5-07-tunnel-symlink-promote-test.mjs
   ```
