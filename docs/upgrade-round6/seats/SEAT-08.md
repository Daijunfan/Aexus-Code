# Seat 08 — Tunnel `U+2028`/`U+2029` Framing, Pool Eviction & Windows/PTY Hardening

- **Findings**: `R6-TNL-01` (**HIGH**), `R6-TNL-02` (**MEDIUM**)
- **Exact Writable Files**:
  - `src/main/tunnel-files.ts`
  - `src/main/terminals.ts`
  - `Modules/Tunnel/remote.py`
  - `Modules/Tunnel/terminal.py`
  - `Modules/Tunnel/agent_process.py`
  - `Modules/Tunnel/migration_stream.py`
  - `Modules/Tunnel/transport.py`
  - `Modules/Tunnel/tests/test_round6_tunnel_framing_encoding.py` *(new)*
  - `test/seat-r6-08-tunnel-framing-pool-test.mjs` *(new)*
- **Read-Only**: All other source/test/config files (including `src/main/protocol-lines.ts`, `Modules/Tunnel/workspace_files.py`, `Modules/Tunnel/workspace_transfer.py`, `Modules/Tunnel/native_executor.py`, `test/seat-r5-07-*.mjs`).

---

## 1. Root Cause & Required Changes

### 1.1 `R6-TNL-01` — Fix `RemoteFiles` Framing, `writableEnded`, Pool HOL Eviction & `resizeTerminal`
1. In `src/main/tunnel-files.ts:192-196` (`RemoteFiles` stdout reader):
   - Replace `readline.createInterface({ input: this.child.stdout })` (which splits lines on unescaped `U+2028` / `U+2029` emitted by Python `json.dumps(..., ensure_ascii=False)`) with `\n`-only line buffering (`splitProtocolLines` from `./protocol-lines` or an internal `\r?\n` chunk buffer) and clean up buffer on `close`/`error`.
2. In `src/main/tunnel-files.ts:213-223, 233-256` (`isAlive`, `request`):
   - Include `!this.child.stdin.writableEnded` in `isAlive()`.
   - Wrap `this.child.stdin.write(...)` in `try/catch` (if synchronous write throws `ERR_STREAM_WRITE_AFTER_END`, clean `timer` and `this.pending.delete(id)`, reject with `writeErr`, and call `if (!this.isAlive()) this.close()`).
3. In `src/main/tunnel-files.ts:237-246, 454-458` (head-of-line eviction on `TUNNEL_REQUEST_TIMEOUT`):
   - Because `Modules/Tunnel/remote.py` executes `tools/call` synchronously one-by-one, a timed-out `RemoteFiles` connection remains blocked for subsequent pooled callers until 3 timeouts trip `TUNNEL_CIRCUIT_OPEN`.
   - Evict/close the timed-out `RemoteFiles` entry from the pool on `TUNNEL_REQUEST_TIMEOUT` (while preserving circuit-breaker failure tracking per host so 3 consecutive timeouts still open the circuit cleanly).
4. In `src/main/terminals.ts:80` (`resizeTerminal`):
   - Check `t.process.stdin && !t.process.stdin.destroyed && !t.process.stdin.writableEnded && t.process.stdin.writable` (and guard `write` with `try/catch`) before writing resize JSON.

### 1.2 `R6-TNL-02` — UTF-8, Windows `execvpe`, `terminal.py` & `remote.py` Hardening
1. `Modules/Tunnel/agent_process.py:117-125`: Open `.jsonl` in `LIST_CLAUDE_SESSIONS` with `encoding='utf-8'`, matching `READ_CLAUDE_SESSION`.
2. `Modules/Tunnel/agent_process.py:377, 387, 396, 402`: Pass `encoding='utf-8'` to `subprocess.run(..., text=True)` calls; on `sys.platform == 'win32'`, do NOT call `os.execvpe("ssh", ...)` (which exits Python immediately and orphans `ssh`); instead run `subprocess.run(...)` / `Popen.wait()` forwarding stdio and exiting with the child's exit code.
3. `Modules/Tunnel/migration_stream.py:450, 521, 577` & `Modules/Tunnel/transport.py:104`: Add `encoding='utf-8'` to `subprocess.run(..., text=True)` and ensure `sys.stderr.reconfigure(encoding='utf-8', errors='replace')` (when available) before writing `ensure_ascii=False` JSON error lines.
4. `Modules/Tunnel/terminal.py:214`: Catch `OSError` alongside `BlockingIOError` on `os.write(master, ...)` so PTY teardown still reaches `os.waitpid(pid, 0)` and emits `{"exitCode": ...}`.
5. `Modules/Tunnel/remote.py:107-110`: Catch `OSError` (not just `ProcessLookupError`) in `Workspace.cancel()` around `os.killpg` / process termination so `EPERM` never kills `receive()` and closes the whole Tunnel session.

---

## 2. Verification

Create `Modules/Tunnel/tests/test_round6_tunnel_framing_encoding.py` and `test/seat-r6-08-tunnel-framing-pool-test.mjs`:
1. Python unit tests: `LIST_CLAUDE_SESSIONS` with UTF-8 non-ASCII `.jsonl` lines under simulated non-UTF8 locale, `Workspace.cancel()` surviving `OSError(EPERM)`, and `terminal.py` write `OSError` handling.
2. Node test: `RemoteFiles` reading/listing payloads containing `U+2028` and `U+2029` succeeds without timeout; `isAlive()` false on `writableEnded`; `TUNNEL_REQUEST_TIMEOUT` evicts the HOL-blocked pooled connection; `resizeTerminal` does not throw on ended `stdin`.

Run:
```sh
npm run typecheck
python3 -m unittest discover -s Modules/Tunnel/tests -v
node test/seat-04-cross-cloud-test.mjs
node test/seat-r5-07-tunnel-symlink-promote-test.mjs
node test/seat-r6-08-tunnel-framing-pool-test.mjs
```
