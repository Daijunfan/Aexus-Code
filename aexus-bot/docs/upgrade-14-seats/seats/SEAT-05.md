# SEAT-05: Python Tunnel & Remote Agent Runtime (`Modules/Tunnel/*.py`)

---

## 1. Seat Identity & Wave
- **Seat**: `05`
- **Title**: Python Tunnel & Remote Agent Runtime
- **Execution Wave**: **Wave 2** (Coordinates JSON-RPC & chunk/migration protocol contracts with Seat 04 `tunnel.ts`/`employee-workspace-removal.ts` and Seat 08 `storage-migration.ts`).
- **Scope Boundary**: Strictly scoped to upgrading and fixing `Aexus-Bot` itself; do not introduce external project or cross-product view integrations.

---

## 2. Assigned Audit Findings

| Finding ID | Title | Exact Files, Symbols & Lines | Root Cause |
|---|---|---|---|
| `CAT2-05` (Python) | Dangling symlink arbitrary write escape & case-sensitive `.aexus-bot` check | `Modules/Tunnel/workspace_files.py` (`workspace_files.locate`:329-343); `Modules/Tunnel/migration_stream.py` (`is_excluded`:44-58) | `locate` resolves `(root / value).resolve()` and checks `'.aexus-bot' in relative.parts` case-sensitively (`.AEXUS-BOT` bypasses on Windows/macOS). Without walking intermediate segments (`_check_no_symlinks` only runs when `strictLinks` or `allow_managed_channel`), a symlink leaf or dangling symlink pointing outside `root` is not caught consistently before creating parent dirs/writing. `is_excluded` in `migration_stream.py` also compares `part == ".aexus-bot"` case-sensitively. |
| `CAT2-10` (`agent_process.py`) | Remote agent token `0o644->0o600` TOCTOU | `Modules/Tunnel/agent_process.py` (`ACCESS_BOOTSTRAP`:143-165, specifically L151) | `file.write_text(item['content'], encoding='utf-8'); file.chmod(item['mode'])` creates the credential/control file under the process umask (`0o644`) before narrowing permissions to `0o600`, creating a local-read TOCTOU window on shared remote hosts. |
| `CAT3-07` (Python) | `remove-directory` rejects `file == root` unless `allowRoot: true` | `Modules/Tunnel/workspace_files.py`:341,945-957 | When `card.cwd === remoteRoot` and `allowRoot` is false (or `locate(value, True)` runs at line 949), `locate` raises `'不能修改工作目录本身或宿主管理文件'`. |
| `CAT3-09` | `workspace_files.py` & `migration_stream.py` Windows symlinks, `os.link`, & `remove-directory` symlink-root bug | `Modules/Tunnel/workspace_files.py`:844,923-926,948-956; `Modules/Tunnel/migration_stream.py`:246 | `os.symlink(..., target_is_directory=True)` (:844) and `os.symlink(link_target, dest)` (:246) fail on unprivileged Windows (`WinError 1314`) without a fallback/clear error; `os.link(file, target)` (:925) fails on cross-volume or restricted Windows shares without `os.replace` fallback; `remove-directory` resolves `root = original_root.resolve()` at line 332 *before* checking `(root / value).is_symlink()` at line 953 (so if `value == '.'` and `original_root` is a symlink, `root.is_symlink()` is always `False`!). |
| `CAT3-10` | Windows args dropped in `terminal.py` (`os.execvpe`), prompt-scraping deadlock, & custom `python` ignored in `agent_process.py` | `Modules/Tunnel/terminal.py`:42,46-52,130-146,183-187; `Modules/Tunnel/agent_process.py`:138 | `terminal.py:42` runs `os.execvpe(shell, [shell, '/d', '/s', '/c', p[0]], os.environ)` dropping `p[1:]`; `:135` waits for `PS ...>` regex which deadlocks if PowerShell has a custom prompt or wraps output; `agent_process.py:138,140` hardcodes `python` / `python3` instead of `config.get('python', ...)` in `session_command`. |
| `CAT3-11` (Python) | `remote.py` `cwd` loss & `.aexus-bot-tmp-*` blocking rmdir | `Modules/Tunnel/remote.py`:65,133-136,174-217; `Modules/Tunnel/workspace_files.py` | `serve()` creates `TemporaryDirectory(prefix=".aexus-bot-tmp-", dir=root)` *inside* the workspace root (explicitly expected while active by `test_disconnect.py:31`), which blocks `rmdir` / `remove-directory` if the workspace root is emptied/removed; `Workspace.execute()` fails to preserve/restore `self.cwd` if `self.cwd` was removed or an intermediate command failed before `finally`. |
| `CAT3-13` (`native_executor.py`) | `native_executor.py` missing UTF-8/PATH parity | `Modules/Tunnel/native_executor.py`:17-25 | Unlike `agent_process.py`, `native_executor.py` omits Windows `[Console]::OutputEncoding=[Text.UTF8Encoding]::new()`, `$HOME\.local\bin` / `%APPDATA%\npm`, and POSIX `~/.nvm/nvm.sh` / `~/.local/bin` PATH initialization when launching remote `codex exec-server`. |
| `CAT3-14` (`migration_stream.py`) | `migration_stream.py` Windows `-EncodedCommand` bug | `Modules/Tunnel/migration_stream.py`:402-409 | When `config["os"] == "windows"` and `not config.get("python")`, `_build_remote_cmd` runs `f'python -c "{bootstrap}"'` (fragile quoting) instead of consistently using `-EncodedCommand`, and when `config.get("python")` is set, PowerShell quoting of `bootstrap` can break on nested quotes/length. |
| `CAT3-15` (Python) | Ancestor deletion unchecked, `asset_inventory` tempdir leak, & `ssh_env` `DISPLAY` bug | `Modules/Tunnel/workspace_files.py`:224-228,950-952; `Modules/Tunnel/migration_stream.py`:340; `Modules/Tunnel/transport.py`:31-35 | `remove-directory` (`workspace_files.py:951`) and `do_cleanup` (`migration_stream.py:340`) check `resolved in p.parents` (`resolved` is an ancestor of `p`), wait—what if `protected` contains a non-canonical/case-differing Windows path or `p` is a descendant whose symlinked parent isn't matched? Plus `asset_inventory` (:227) creates `tempfile.mkdtemp(prefix="agents-assets-")` per root without cleanup/reuse or temp cleanup on close; `transport.ssh_env` sets `DISPLAY="aexus-bot"` whenever `askpass` is set, breaking/overwriting X11 `DISPLAY` if unnecessary or on non-askpass paths (verify exact conditions). |

---

## 3. Disjoint File Ownership

### Writable Files (Exclusive to Seat 05)
- `Modules/Tunnel/*.py` (`agent_process.py`, `commands.py`, `migration_stream.py`, `native_executor.py`, `remote.py`, `terminal.py`, `transport.py`, `workspace_files.py`, etc.)
- `Modules/Tunnel/windows/askpass.cs`
- `Modules/Tunnel/windows/prepare-host.ps1`
- **New regression tests**: `Modules/Tunnel/tests/test_seat_05_*.py`

### Forbidden Neighbor Files (Do NOT Modify)
- `src/main/**`, `src/shared/**` (Seats 01–04, 06–12)
- Existing `Modules/Tunnel/tests/test_*.py` files (read-only)

---

## 4. Cross-Seat Interface Contracts

### Inbound Dependencies
1. **Seat 04 (`tunnel.ts`, `employee-workspace-removal.ts`)** & **Seat 08 (`storage-migration.ts`, `migration-job.ts`)**:
   - Calls `workspace_files.py`, `remote.py`, `agent_process.py`, `terminal.py`, `native_executor.py`, and `migration_stream.py` with JSON/JSON-RPC payloads.

### Outbound Guarantees
1. Preserves exact JSON-RPC tool schemas in `remote.py`, stdout/stderr NDJSON progress/manifest formats in `migration_stream.py`, and exit/error codes expected by `tunnel.ts` and `storage-migration.ts`.

---

## 5. Detailed Upgrade & Refactoring Design

### 5.1 Fix `CAT2-05` (Python) & `CAT2-10` (`agent_process.py`)
1. **`Modules/Tunnel/workspace_files.py` (`locate`:333-343)**:
   - Normalize reserved metadata checks case-insensitively:
     ```python
     lower_parts = [p.lower() for p in relative.parts]
     if write and (file == root or '.aexus-bot' in lower_parts or ('.aexus-channel' in lower_parts and not allow_managed_channel)):
         raise ValueError('不能修改工作目录本身或宿主管理文件')
     ```
   - Also reject dangling symlinks even when `strictLinks` is False: walk `Path(value).parts` from `root` and if any existing component is `is_symlink()` and fails `resolve(strict=True)` (dangling) or resolves outside `root`, raise `ValueError('文件路径或软链接超出工作目录')`.
2. **`Modules/Tunnel/migration_stream.py` (`is_excluded`:44-58)**:
   - Compare `part.lower()` against `".aexus-bot"`, `".agents-transfer-"`, `".aexus-migrate-"`, `"trash"`, `"employees"`.
3. **`Modules/Tunnel/agent_process.py` (`ACCESS_BOOTSTRAP`:151)**:
   - Create temporary file via `os.open(..., os.O_WRONLY | os.O_CREAT | os.O_EXCL, item['mode'])` -> write -> `os.replace(tmp, file)` so the file is NEVER visible on disk with `0o644` permissions.

### 5.2 Fix `CAT3-07`, `CAT3-09`, `CAT3-11`, `CAT3-15` (`workspace_files.py`, `remote.py`, `migration_stream.py`, `transport.py`)
1. **`Modules/Tunnel/workspace_files.py`**:
   - **Line 948-956 (`remove-directory`)**:
     - Check `original_root.is_symlink()` BEFORE resolving `root`, and check `(original_root / value).is_symlink()` when `value != '.'`.
     - When `allowRoot` is `True` and `file == root`: verify `file` is not `Path(file.anchor)`, not `Path.home().resolve()`, and not a protected path or ancestor of any protected path (using `os.path.normcase` on Windows / `os.name == 'nt'`!).
   - **Line 923-926 (`copy-commit`)**:
     - Replace raw `os.link(file, target); file.unlink()` with safe atomic creation: try `os.link(file, target); file.unlink()`, and on `OSError` (`EXDEV`, `EACCES`, `EPERM`, `ENOTSUP`), fall back to `shutil.move` / `os.replace` after re-checking `not target.exists()`.
   - **Line 844 (`directory-apply`)**:
     - On Windows (`os.name == 'nt'`), if `os.symlink(new.name, old, target_is_directory=True)` fails with `OSError` (`winerror == 1314`), either roll back cleanly with an actionable Windows Developer Mode / privilege message or use directory junction (`_winapi.CreateJunction` / `mklink /J`) when supported, rolling back `new.rename(old)` on failure.
   - **Line 224-228 (`asset_inventory`)**:
     - Store SQLite inventory cache under a deterministic per-user temp directory (`Path(tempfile.gettempdir()) / f"aexus-assets-{os.getuid() if hasattr(os, 'getuid') else 'win'}" / f"{key}.sqlite"`) instead of calling `tempfile.mkdtemp()` every time, and set mode `0o600` at creation.
2. **`Modules/Tunnel/remote.py` & `workspace_files.py` root-removal unblock**:
   - **Line 174 (`remote.py`)**: Keep `TemporaryDirectory(prefix=".aexus-bot-tmp-", dir=root)` during active `remote.py` execution so `Modules/Tunnel/tests/test_disconnect.py:31` (`len(list(Path(directory).glob('.aexus-bot-tmp-*'))) == 1` while running, `[]` after close) remains green. Instead, in `workspace_files.py` (`remove-directory` / `remove-empty-directory` / `channel-delete-files`), ignore/skip `.aexus-bot-tmp-*` entries during empty-root checks and clean up inactive/stale `.aexus-bot-tmp-*` dirs before `rmdir` on root removal so workspace deletion is never blocked.
   - **Lines 133-136 (`remote.py`)**: Keep `self.cwd = self.root` fallback if `self.cwd` no longer exists before executing the next command, and ensure `self.state` is written even on handled shell exits.
3. **`Modules/Tunnel/migration_stream.py`**:
   - **Line 246 (`do_unpack`)**: Handle `OSError` (`winerror == 1314`) on Windows `os.symlink` cleanly (skip/fail clearly when `strict_links` or unprivileged Windows cannot create symlinks).
   - **Lines 402-409 (`_build_remote_cmd`)**: Always use PowerShell `-EncodedCommand` on Windows (`config["os"] == "windows"`) with `python_bin = config.get("python", "python")`, eliminating unquoted `f'python -c "{bootstrap}"'`.
   - **Line 340 (`do_cleanup`)**: Normalize `protected` and `resolved` via `os.path.normcase` when comparing on Windows so case differences cannot bypass `p == resolved or resolved in p.parents`.

### 5.3 Fix `CAT3-10` & `CAT3-13` (`terminal.py`, `agent_process.py`, `native_executor.py`, `transport.py`)
1. **`Modules/Tunnel/terminal.py`**:
   - **Line 42**: On Windows, pass all arguments `p` (`subprocess.list2cmdline(p)` or `['cmd.exe', '/d', '/s', '/c', subprocess.list2cmdline(p)]`) instead of `p[0]` only, preserving CLI flags/arguments! Note: `Modules/Tunnel/terminal.py` does **not** currently `import subprocess` at top level, so the inline `bootstrap` string at lines 34-42 MUST include `import subprocess` (e.g., `import base64,json,os,subprocess; ...`) when calling `subprocess.list2cmdline(p)`.
   - **Lines 46-52, 130-146**: Avoid brittle `re.search(rb'PS [\s\S]*>', startup_buffer)` scraping: send an explicit readiness echo/marker or use `powershell.exe -NoLogo -NoProfile -NoExit -EncodedCommand ...` (or feed stdin after a short non-blocking settle / deterministic echo sentinel) so custom PowerShell prompts never deadlock.
   - **Lines 183-187**: Ensure child cleanup in `finally` catches `OSError` cleanly on both `killpg` and `os.close(master)`.
2. **`Modules/Tunnel/agent_process.py:138,140`**:
   - Respect `python_bin = config.get("python") or ("python" if config["os"] == "windows" else "python3")` in `session_command` (matching `transport.py:42`).
3. **`Modules/Tunnel/native_executor.py:17-25`**:
   - Match `agent_process.py`'s PATH and UTF-8 setup:
     - Windows: set `[Console]::OutputEncoding=[Text.UTF8Encoding]::new()`, `$OutputEncoding=[Console]::OutputEncoding`, append `$HOME\.local\bin;$env:APPDATA\npm`, and prepend `cli_bin`.
     - POSIX: prepend standard `~/.local/bin`, `~/.npm-global/bin`, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, source `~/.nvm/nvm.sh` if present, and prepend `cli_bin`.
4. **`Modules/Tunnel/transport.py:31-35`**:
   - Only set `DISPLAY` if not already set (`env.setdefault("DISPLAY", "aexus-bot")`) or only when `askpass` requires `SSH_ASKPASS_REQUIRE="force"`; preserve existing `DISPLAY` when present and handle `SSH_ASKPASS_REQUIRE="force"` cleanly.

---

## 6. Verification Plan

1. **Existing Python Tunnel Tests** (read-only):
   ```sh
   python3 -m unittest discover -s Modules/Tunnel/tests -v
   ```
2. **Required New Regression Tests** (`Modules/Tunnel/tests/test_seat_05_tunnel_fixes.py`):
   - `CAT2-05`: Test `workspace_files` rejects `.AEXUS-BOT/foo` write and dangling symlinks; `migration_stream.is_excluded` excludes `.AEXUS-BOT`.
   - `CAT2-10`: Verify `ACCESS_BOOTSTRAP` creates secret/token files atomically with `0o600` (`O_CREAT|O_EXCL`) rather than `0o644` then `chmod`.
   - `CAT3-07` & `CAT3-09`: Test `remove-directory` with `allowRoot=True`, symlinked root rejection, ancestor `protectedPaths` protection (including Windows case normalization), and `copy-commit` fallback when `os.link` fails with `EXDEV`.
   - `CAT3-10` & `CAT3-13`: Verify `terminal.py` Windows command formatting preserves all `program[1:]` args; `agent_process.session_command` uses custom `config["python"]`; `native_executor.py` includes UTF-8 + PATH setup.
   - `CAT3-11`: Verify `remote.serve()` preserves `test_disconnect.py:31` `.aexus-bot-tmp-*` active-dir check while `workspace_files.py` root-removal unblocks `.aexus-bot-tmp-*` cleanly.
   - `CAT3-14`: Verify `migration_stream._build_remote_cmd` uses `-EncodedCommand` on Windows even when `python` is default.
