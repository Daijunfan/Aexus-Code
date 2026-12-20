# SEAT-11: Python Tunnel & Remote Agent Runtime (`Modules/Tunnel/*`)

---

## 1. Seat Identity & Wave
- **Seat**: `11`
- **Title**: Python Tunnel & Remote Agent Runtime
- **Execution Wave**: **Wave 1** (Foundations — inherits **100% of Round 1 `SEAT-05`**, which was 0% implemented in the baseline, plus Round 2 `copy-read` `modifiedAt`/SHA-256, `transport.py` `UserKnownHostsFile` quoting, `workspace_files.py` decomposition/cleanup, and `Modules/Tunnel/tests/test_seat_11_*.py`).
- **Scope Boundary**: Strictly scoped to `Aexus-Bot` (`0.58.1` on `main`). Zero `Aexus-Code` or `Work`/`Build` cross-product integrations.

---

## 2. Assigned Audit Findings

### 2.1 Inherited Round 1 Findings (`SEAT-05` — All 9 Open at Baseline)

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `CAT2-05` (Python) | Case-sensitive `.aexus-bot`/`.aexus-channel` checks & dangling symlink write escape | `Modules/Tunnel/workspace_files.py` (`locate`:329-343, `safe_internal_symlink`); `Modules/Tunnel/migration_stream.py` (`is_excluded`:44-68) | `locate` compares `'.aexus-bot'` and `'.aexus-channel'` case-sensitively (`.AEXUS-BOT` bypasses on Windows/macOS) and skips intermediate symlink/dangling-symlink segment walks when `strictLinks` is `False`. `migration_stream.is_excluded()` compares `part == ".aexus-bot"` case-sensitively and omits `.margin-reader`, `.aexus-channel`, `.aexus-channel-migrate-`, `.agents-transfer-`, `.aexus-migrate-`, `trash`, `employees` parity with `storage-migration.ts:273-291`. `safe_internal_symlink()` does not reject dangling symlinks or verify `link_path.parent.resolve()` inside `root_resolved`. |
| `CAT2-10` | Remote agent token `0o644->0o600` TOCTOU | `Modules/Tunnel/agent_process.py` (`ACCESS_BOOTSTRAP`:143-165, L151) | `file.write_text(item['content'], encoding='utf-8'); file.chmod(item['mode'])` creates credential/control files with umask `0o644` before narrowing permissions to `0o600`. |
| `CAT3-07` (Python) | `remove-directory` rejects `file == root` unless `allowRoot: true` | `Modules/Tunnel/workspace_files.py`:341, 945-957 | When `card.cwd === remoteRoot` and `allowRoot` is false (or `locate(value, True)` runs at L949), `locate` raises `'不能修改工作目录本身或宿主管理文件'`. |
| `CAT3-09` | Windows symlinks (`WinError 1314`), `os.link` cross-volume failure, `remove-directory` symlink-root bug, & missing `promotedEntries` | `Modules/Tunnel/workspace_files.py`:332, 844, 923-926, 948-956; `Modules/Tunnel/migration_stream.py`:246, 280-327 (`do_promote`) | `locate()` resolves `root = original_root.resolve()` *before* checking `(root / value).is_symlink()` at L953 (so symlinked roots always report `False`); `protected` L950 lacks `os.path.normcase` on Windows; `copy-commit` L925 uses raw `os.link` with no `OSError` (`EXDEV`/`EACCES`/`EPERM`/`ENOTSUP`) fallback; `directory-apply` L844 and `do_unpack` L246 lack Windows `WinError 1314` handling; `migration_stream.do_promote` L327 omits `promotedEntries` expected by `storage-migration.ts:743`. |
| `CAT3-10` | Windows args dropped in `terminal.py` (`os.execvpe`), prompt-scraping deadlock, & custom `python` ignored | `Modules/Tunnel/terminal.py`:34-52, 130-146, 183-188; `Modules/Tunnel/agent_process.py`:138, 140 | `terminal.py:42` runs `os.execvpe(shell, [shell, '/d', '/s', '/c', p[0]], os.environ)` dropping `p[1:]`; L135 scrapes `re.search(rb'PS [\s\S]*>', startup_buffer)` which deadlocks on custom prompts; L183-188 leaves `os.close(master)` unguarded on `OSError`. `agent_process.py:138,140` hardcodes `python` / `python3`, ignoring `config.get('python')`. |
| `CAT3-11` (Python) | `remote.py` `cwd` loss & `.aexus-bot-tmp-*` blocking `rmdir` | `Modules/Tunnel/remote.py`:65, 133-136, 174-217; `Modules/Tunnel/workspace_files.py`:783-803, 940-957 | `Workspace.execute()` crashes with `FileNotFoundError` if `self.cwd` was removed before the next command instead of falling back to `self.root`; `.aexus-bot-tmp-*` tempdirs created by `serve()` inside `root` (asserted active by `test_disconnect.py:31`) block `remove-empty-directory` / `channel-delete-files` / `remove-directory`. |
| `CAT3-13` (Python) | `native_executor.py` missing UTF-8/PATH parity | `Modules/Tunnel/native_executor.py`:17-25 | Omits Windows `[Console]::OutputEncoding=[Text.UTF8Encoding]::new()`, `$HOME\.local\bin` / `%APPDATA%\npm`, and POSIX `~/.nvm/nvm.sh` / `~/.local/bin` PATH initialization. |
| `CAT3-14` (Python) | `migration_stream.py` & `transport.py` Windows `-EncodedCommand` quoting bug | `Modules/Tunnel/migration_stream.py`:402-409; `Modules/Tunnel/transport.py`:43-52 | Uses fragile unquoted `f'python -c "{bootstrap}"'` when `config.get("python")` is unset on Windows instead of PowerShell `-EncodedCommand`. |
| `CAT3-15` (Python) | Ancestor deletion unchecked on Windows case, `asset_inventory` tempdir leak, & `ssh_env` `DISPLAY` clobber | `Modules/Tunnel/workspace_files.py`:224-228, 950-952; `Modules/Tunnel/migration_stream.py`:331, 340; `Modules/Tunnel/transport.py`:31-35 | `asset_inventory` creates a new `tempfile.mkdtemp(prefix="agents-assets-")` on every call without cleanup; `do_cleanup` L340 & `remove-directory` L950 lack `os.path.normcase` on Windows; `transport.ssh_env` unconditionally overwrites `DISPLAY="aexus-bot"`. |

### 2.2 Round 2 Net-New Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `R2-CLD-03` (Python `copy-read`) | `copy-read` omits `modifiedAt` (& optional `sha256` parity) | `Modules/Tunnel/workspace_files.py`:895-904 | `copy-read` returns `{data, bytes}` only (no `modifiedAt=st.st_mtime * 1000`), preventing `uploads.ts:110` (`downloadChunk`) and non-`saveDownload` chunked callers from detecting mid-transfer remote file replacement. |
| `R2-CLD-03` (`transport.py` quoting) | `UserKnownHostsFile` unquoted path breaks when `APP_HOME` contains spaces | `Modules/Tunnel/transport.py`:27 | `args += ["-o", "UserKnownHostsFile=" + config["known_hosts"]]` is split at whitespace by OpenSSH when `known_hosts` contains spaces. |
| `R2-CLN-11` (Monolith) | `workspace_files.py` (1,055 LOC) bloat & missing `test_seat_11_*.py` | `Modules/Tunnel/workspace_files.py` (1,055 LOC); `Modules/Tunnel/tests/` | Exceeds the 800 LOC target and lacks dedicated Round 1/Round 2 Seat 11 Python regression tests. |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 11)
- `Modules/Tunnel/adapters.py`
- `Modules/Tunnel/agent_process.py`
- `Modules/Tunnel/agents_client.py`
- `Modules/Tunnel/bridge.py`
- `Modules/Tunnel/commands.py`
- `Modules/Tunnel/migration_stream.py`
- `Modules/Tunnel/monitor_process.py`
- `Modules/Tunnel/native_executor.py`
- `Modules/Tunnel/remote.py`
- `Modules/Tunnel/terminal.py`
- `Modules/Tunnel/transport.py`
- `Modules/Tunnel/tunnel.py`
- `Modules/Tunnel/windows/askpass.cs`
- `Modules/Tunnel/windows/prepare-host.ps1`
- `Modules/Tunnel/workspace_files.py`
- **(new)** `Modules/Tunnel/workspace_transfer.py` *(extracted transfer/channel/cleanup handlers from `workspace_files.py`, bundled **after** `workspace_files.py` in `transport.source_line()`, with explicit helper bindings and zero top-level circular imports in `unittest`)*
- **(new)** `Modules/Tunnel/tests/test_seat_11_tunnel_fixes.py` *(covers all inherited Round 1 `SEAT-05` + Round 2 fixes)*

### Existing Test Files (Read-Only / Must Keep Green Unmodified)
- `Modules/Tunnel/tests/test_agent_process.py`
- `Modules/Tunnel/tests/test_disconnect.py`
- `Modules/Tunnel/tests/test_shared_storage_files.py`
- `Modules/Tunnel/tests/test_tunnel.py`
- `Modules/Tunnel/tests/test_workspace_images.py`
- `Modules/Tunnel/tests/test_workspace_removal.py`

### Forbidden Neighbor Files (Do NOT Modify)
- All `src/main/**`, `src/shared/**`, `src/renderer/**`, `bin/**`, `scripts/**`, `test/*.mjs` (owned by Seats 01–10, 12–30).

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 10 (`tunnel.ts`, `uploads.ts`, `employee-workspace-removal.ts`, `cloud-hosts.ts`)** & **Seat 12 (`storage-migration.ts`)** & **Seat 13 (`channel-migration.ts`)**:
   - Invoke `workspace_files.py` operations (`copy-info`, `copy-read`, `copy-write`, `copy-commit`, `copy-replace`, `copy-remove`, `remove-directory`, `remove-empty-directory`, `directory-apply`, `channel-tree-inventory`, `channel-delete-files`, etc.) and `migration_stream.py` subcommands (`remote-pack`, `remote-unpack`, `remote-promote`, `remote-cleanup`).

### Outbound Guarantees
1. **Frozen `remote.py` JSON-RPC schemas**: Preserve all MCP tool schemas and `temporaryDirectory(prefix=".aexus-bot-tmp-", dir=root)` while active (`test_disconnect.py:31`).
2. **`copy-read` response (`workspace_files.py:904`)**: Returns `{ data, bytes, modifiedAt, totalBytes }` (additive fields only; `data` and `bytes` preserved identically).
3. **`migration_stream.do_promote` response (`migration_stream.py:327`)**: Always includes `promotedEntries: list[str]` (relative names promoted under `target`) as expected by `storage-migration.ts:743`.
4. **Single-stream `transport.source_line(config)` invariant**: Because `transport.py:59-61` streams Python source over SSH stdin into `exec(...)` without filesystem imports, `workspace_files.py` (which defines `locate`, `version`, `_sha256_file`, and `_check_no_symlinks`) MUST be concatenated **before** `workspace_transfer.py` in `source_line()`. When imported locally (e.g., `unittest`, `tunnel.py`, `bridge.py`, `commands.py`), `workspace_files.py` injects those helpers into `workspace_transfer` via explicit bindings (`bind_workspace_helpers(...)` or function-parameter injection) with zero top-level circular imports.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Security & Path Confinement (`CAT2-05`, `CAT2-10`)
1. **`Modules/Tunnel/workspace_files.py` (`locate`:329-343 & `safe_internal_symlink`)**:
   - Compute `lower_parts = [p.lower() for p in relative.parts]` and block writes targeting `file == root`, `'.aexus-bot' in lower_parts`, or `('.aexus-channel' in lower_parts and not allow_managed_channel)`.
   - Walk every segment of `Path(value).parts` starting from `original_root` (before `.resolve()`), checking `cursor.is_symlink()`: reject any dangling symlink (`resolve(strict=True)` raises `FileNotFoundError`/`OSError`) and verify `cursor.resolve()` stays inside `root` even when `strictLinks` is `False`.
   - In `safe_internal_symlink()`, resolve `link_path.parent` strictly inside `root_resolved` and reject dangling targets.
2. **`Modules/Tunnel/migration_stream.py` (`is_excluded`:44-68)**:
   - Compare `part.lower()` against `{".aexus-bot", ".margin-reader", ".aexus-channel", "trash", "employees"}` plus prefixes `(".agents-transfer-", ".aexus-migrate-", ".aexus-channel-migrate-")`.
3. **`Modules/Tunnel/agent_process.py` (`ACCESS_BOOTSTRAP`:151)**:
   - Write token/secret files via a randomized sibling temp path opened with `os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, item['mode'])`, write UTF-8 bytes, `os.fsync(fd)`, close, and `os.replace(tmp, file)` so the file never exists on disk with `0o644`.

### 5.2 Migration, Promotion & Transfer Reliability (`CAT3-07`, `CAT3-09`, `CAT3-11`, `CAT3-15`, `R2-CLD-03`)
1. **`Modules/Tunnel/workspace_files.py` & `(new) workspace_transfer.py`**:
   - **`copy-read` (`R2-CLD-03`)**: `stat` the regular file before/after reading (`st = file.lstat()`) — if `file.is_symlink()` or `not stat.S_ISREG(st.st_mode)`, raise `'只能传输普通文件'`; return `dict(data=base64.b64encode(data).decode(), bytes=len(data), modifiedAt=st.st_mtime * 1000, totalBytes=st.st_size)`.
   - **`remove-directory` (`CAT3-07`, `CAT3-09`, `CAT3-15`)**:
     - Inspect `original_root.is_symlink()` and `(original_root / value).is_symlink()` **before** resolving `root = original_root.resolve()`.
     - Normalize `protected` and `file` with `os.path.normcase(str(Path(p).resolve()))` on `os.name == 'nt'`; reject if `file` equals or is an ancestor of any `protected` path, `Path(file.anchor)`, or `Path.home().resolve()`.
     - Before `shutil.rmtree(file)` (or in `remove-empty-directory` / `channel-delete-files`), ignore/clean stale `.aexus-bot-tmp-*` directories so active/stale tunnel tempdirs do not block valid deletions.
   - **`copy-commit` (`CAT3-09`)**: Try `os.link(file, target); file.unlink()`. On `OSError` (`errno.EXDEV`, `errno.EACCES`, `errno.EPERM`, `errno.ENOTSUP`), re-verify `not target.exists()` and fall back to `shutil.move(str(file), str(target))` (or `os.replace`).
   - **`directory-apply` (`CAT3-09`)**: On Windows (`WinError 1314`), attempt directory junction fallback (`_winapi.CreateJunction` / `cmd /c mklink /J`) or cleanly roll back `new.rename(old)` with an explicit Windows privilege/Developer Mode error.
   - **`asset_inventory` (`CAT3-15`)**: Use a deterministic per-user temp cache dir (`Path(tempfile.gettempdir()) / f"aexus-assets-{os.getuid() if hasattr(os, 'getuid') else 'win'}"`) with `0o700` dir mode and `0o600` SQLite file mode instead of leaking `tempfile.mkdtemp()` on every call.
   - **Decomposition (`R2-CLN-11`)**: Extract transfer/staging/cleanup operations (`copy-*`, `channel-*`, `directory-apply`, `remove-*`) into `Modules/Tunnel/workspace_transfer.py` (`<= 550 LOC`), keeping `workspace_files.py` `<= 600 LOC`.
2. **`Modules/Tunnel/migration_stream.py`**:
   - **`do_promote` (`CAT3-09`)**: Populate and return `promotedEntries` (list of top-level promoted relative names) so `storage-migration.ts:743` can roll back partial remote `bind` merges.
   - **`do_unpack` (`CAT3-09`)**: Catch `OSError` with `winerror == 1314` on Windows `os.symlink`: fail explicitly when `strict_links` is true and skip/warn cleanly when `strict_links` is false.
   - **`do_cleanup` (`CAT3-15`)**: Normalize paths with `os.path.normcase` on Windows before ancestor/equality comparison against `protected`.
   - **`_build_remote_cmd` (`CAT3-14`)**: Always wrap Windows remote Python bootstrap in `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ...` even when `config.get("python")` is omitted.
3. **`Modules/Tunnel/remote.py` (`CAT3-11`)**:
   - Keep `TemporaryDirectory(prefix=".aexus-bot-tmp-", dir=root)` while `serve()` is active (`test_disconnect.py:31`).
   - In `Workspace.execute()`, check `if not self.cwd.exists(): self.cwd = self.root` before `subprocess.Popen(..., cwd=self.cwd)` and update `self.state` even on non-zero shell exit.

### 5.3 Terminal, Executor & SSH Transport (`CAT3-10`, `CAT3-13`, `CAT3-14`, `R2-CLD-03`)
1. **`Modules/Tunnel/transport.py`**:
   - **Line 27 (`R2-CLD-03`)**: Quote `UserKnownHostsFile` value (`f'UserKnownHostsFile="{config["known_hosts"]}"'` with embedded `"` rejected/escaped) so spaces in `APP_HOME` or Windows user profiles never break OpenSSH `-o`.
   - **Lines 31-35 (`CAT3-15`)**: Use `env.setdefault("DISPLAY", "aexus-bot")` only when `config.get("askpass")` is set and `DISPLAY` is unset; keep `SSH_ASKPASS_REQUIRE="force"`.
   - **Lines 43-52 (`CAT3-14`)**: Always use PowerShell `-EncodedCommand` on `config["os"] == "windows"` regardless of whether `config.get("python")` is explicit or default.
   - **Lines 56-61**: Concatenate `workspace_files.py` **before** `workspace_transfer.py` (and before `remote.py`) in `source_line(config)` so `locate`, `version`, `_sha256_file`, and `_check_no_symlinks` are already defined in the shared execution namespace, while local imports inject those helpers via explicit bindings with zero top-level circular imports in `unittest`.
2. **`Modules/Tunnel/terminal.py` (`CAT3-10`)**:
   - Line 34-42: Include `import subprocess` in the Windows bootstrap and build the command with `subprocess.list2cmdline(p)` so `p[1:]` arguments are preserved.
   - Lines 46-52, 130-146: Replace `PS ...>` regex scraping with an explicit readiness sentinel emitted after shell startup (`echo __AEXUS_PS_READY__`) with timeout fallback so custom PowerShell prompts never deadlock.
   - Lines 183-188: Guard both `os.killpg` and `os.close(master)` in `try/except OSError`.
3. **`Modules/Tunnel/agent_process.py` (`CAT3-10`) & `native_executor.py` (`CAT3-13`)**:
   - `agent_process.py:138,140`: Use `config.get("python") or ("python" if config["os"] == "windows" else "python3")`.
   - `native_executor.py:17-25`: Align Windows (`OutputEncoding = UTF8Encoding`, `$HOME\.local\bin`, `%APPDATA%\npm`) and POSIX (`~/.local/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.nvm/nvm.sh`) initialization with `agent_process.py`.

---

## 6. Verification Plan

1. **Existing Tunnel Unit Tests (Read-Only)**:
   ```sh
   python3 -m unittest discover -s Modules/Tunnel/tests -v
   ```
   *(All 23 offline tests pass; 4 live SSH tests skipped unless `TUNNEL_LIVE=1`.)*
2. **New Seat 11 Regression Suite (`Modules/Tunnel/tests/test_seat_11_tunnel_fixes.py`)**:
   - `CAT2-05`: `.AEXUS-BOT/evil` case-insensitive write rejection; dangling symlink rejection with `strictLinks=False`; `migration_stream.is_excluded` matching `.AEXUS-BOT`, `.margin-reader`, `.aexus-channel`.
   - `CAT2-10`: `ACCESS_BOOTSTRAP` creates secret files atomically (`0o600` from creation, verified via `os.open` / `O_EXCL` inspection).
   - `CAT3-07` & `CAT3-09`: `remove-directory` with `allowRoot=True`, symlinked root rejection prior to `resolve()`, Windows case-normalized `protectedPaths` blocking, `copy-commit` `EXDEV` fallback to `shutil.move`, `migration_stream.do_promote` returning `promotedEntries`.
   - `CAT3-10`, `CAT3-13`, `CAT3-14`: `terminal.py` Windows argv formatting preserves `p[1:]` and includes `import subprocess`; `agent_process.session_command` uses custom `config["python"]`; `native_executor` UTF-8 + PATH setup; `transport.server_command` & `migration_stream._build_remote_cmd` emit `-EncodedCommand` for default Windows `python`.
   - `CAT3-11`: `remote.Workspace.execute()` recovers `self.cwd = self.root` when `cwd` is deleted; `workspace_files` ignores/cleans `.aexus-bot-tmp-*` during root removal while `test_disconnect.py:31` stays green.
   - `R2-CLD-03`: `copy-read` returns `modifiedAt` and `totalBytes`; `transport.ssh_args` quotes `UserKnownHostsFile` paths containing spaces; `transport.source_line` compiles cleanly as a single standalone script.
3. **Cross-Seat Integration Checks (Node)** (after Wave 2 Seats 10/12/13 land):
   ```sh
   node test/seat-04-cross-cloud-test.mjs
   node test/seat-08-migration-and-workspaces-test.mjs
   ```
