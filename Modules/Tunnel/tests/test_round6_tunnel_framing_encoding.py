"""Round 6 Seat 08 regression tests: R6-TNL-02 UTF-8 encoding, Windows execvpe wait-through, terminal OSError reap & remote cancel EPERM."""
import base64
import errno
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import agent_process
import remote
import transport


def _os_kind():
    return "windows" if os.name == "nt" else ("macos" if sys.platform == "darwin" else "linux")


class Round6TunnelFramingEncodingTest(unittest.TestCase):
    def test_list_claude_sessions_explicit_utf8_under_non_utf8_locale(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            proj = base / ".claude" / "projects" / "utf8-proj"
            proj.mkdir(parents=True)

            sid_str = "11111111-1111-4111-8111-111111111111"
            sid_list = "22222222-2222-4222-8222-222222222222"
            msg_str = "中文会话预览🚀\u2028跨行分隔\u2029段落"
            msg_list = "列表消息：日本語テストと中文"

            (proj / f"{sid_str}.jsonl").write_bytes(
                (json.dumps({"type": "user", "cwd": str(base), "message": {"content": msg_str}}, ensure_ascii=False) + "\n").encode("utf-8")
            )
            (proj / f"{sid_list}.jsonl").write_bytes(
                (
                    json.dumps(
                        {"type": "user", "cwd": str(base), "message": {"content": [{"type": "text", "text": msg_list}]}},
                        ensure_ascii=False,
                    )
                    + "\n"
                ).encode("utf-8")
            )

            # Force Path.open without explicit encoding to decode as 'ascii' (simulating non-UTF8 Windows cp1252 / C locale
            # even on Python runtimes where UTF-8 mode defaults on). Unpatched `file.open()` fails with UnicodeDecodeError.
            harness = (
                "import pathlib\n"
                "_orig_open = pathlib.Path.open\n"
                "def _strict_locale_open(self, mode='r', buffering=-1, encoding=None, *a, **kw):\n"
                "    if 'b' not in mode and encoding is None:\n"
                "        encoding = 'ascii'\n"
                "    return _orig_open(self, mode, buffering, encoding, *a, **kw)\n"
                "pathlib.Path.open = _strict_locale_open\n"
                + agent_process.LIST_CLAUDE_SESSIONS
            )
            env = {
                **os.environ,
                "CLAUDE_CONFIG_DIR": str(base / ".claude"),
                "LC_ALL": "C",
                "LANG": "C",
                "PYTHONCOERCECLOCALE": "0",
            }
            res = subprocess.run([sys.executable, "-c", harness], capture_output=True, text=True, encoding="utf-8", env=env, timeout=10)
            self.assertEqual(res.returncode, 0, res.stderr)
            parsed = json.loads(res.stdout)
            by_id = {item["id"]: item for item in parsed["sessions"]}
            self.assertIn(sid_str, by_id)
            self.assertIn(sid_list, by_id)
            self.assertEqual(by_id[sid_str]["preview"], msg_str)
            self.assertEqual(by_id[sid_list]["preview"], msg_list)

    def test_agent_process_windows_avoids_execvpe_and_propagates_exit_code(self):
        cfg = {"host": "win-target", "os": "windows", "directory": r"C:\Work\Agent"}
        gateway_arg = base64.urlsafe_b64encode(json.dumps({"target": cfg, "port": 18080}).encode("utf-8")).decode("ascii").rstrip("=")
        run_arg = base64.urlsafe_b64encode(
            json.dumps({"target": cfg, "engine": "codex", "args": ["app-server"]}).encode("utf-8")
        ).decode("ascii").rstrip("=")

        for argv, expected_rc in (
            (["agent_process.py", "gateway", gateway_arg], 23),
            (["agent_process.py", run_arg], 0),
        ):
            fake_proc = MagicMock()
            fake_proc.wait.return_value = expected_rc
            with patch.object(agent_process.sys, "platform", "win32"), \
                 patch.object(agent_process.sys, "argv", argv), \
                 patch.object(agent_process.os, "execvpe", side_effect=AssertionError("os.execvpe must not run on win32")) as mock_exec, \
                 patch.object(agent_process.subprocess, "Popen", return_value=fake_proc) as mock_popen:
                with self.assertRaises(SystemExit) as cm:
                    agent_process.main()
                self.assertEqual(cm.exception.code, expected_rc)
                mock_exec.assert_not_called()
                mock_popen.assert_called_once()
                called_argv = mock_popen.call_args[0][0]
                self.assertEqual(called_argv[0], "ssh")

    def test_subprocess_utf8_and_stderr_reconfigure_across_tunnel_modules(self):
        # 1) agent_process access-bootstrap & seed-claude pass encoding='utf-8'
        captured_encodings = []

        def fake_run(cmd, **kwargs):
            captured_encodings.append(kwargs.get("encoding"))
            res = MagicMock()
            res.returncode = 0
            res.stdout = '{"ready":true}\n'
            res.stderr = ""
            return res

        ws_payload = {
            "employeeId": "emp-utf8",
            "target": {"host": "fixture", "os": "linux", "directory": "/tmp/中文目录"},
            "files": [],
        }
        with patch.object(agent_process.sys, "argv", ["agent_process.py", "access-bootstrap"]), \
             patch.object(agent_process.sys, "stdin", io.StringIO(json.dumps(ws_payload, ensure_ascii=False))), \
             patch.object(agent_process.subprocess, "run", side_effect=fake_run):
            with self.assertRaises(SystemExit) as cm:
                agent_process.main()
            self.assertEqual(cm.exception.code, 0)
        self.assertEqual(captured_encodings, ["utf-8"])

        # 2) transport.doctor and transport.ping pass encoding='utf-8'
        tx_encodings = []

        def fake_tx_run(cmd, **kwargs):
            tx_encodings.append(kwargs.get("encoding"))
            res = MagicMock()
            res.returncode = 0
            if "echo __AEXUS_BOT_ALIVE__" in cmd:
                res.stdout = "__AEXUS_BOT_ALIVE__\n"
            else:
                res.stdout = json.dumps({"result": {"instructions": "ok:中文", "environment": {"os": "Linux"}}}) + "\n"
            res.stderr = ""
            return res

        with tempfile.TemporaryDirectory() as tmp, patch.object(transport.subprocess, "run", side_effect=fake_tx_run):
            cfg = {"host": "fixture", "os": "linux", "directory": tmp}
            self.assertEqual(transport.doctor(cfg), "ok:中文")
            self.assertEqual(transport.ping(cfg), {"connected": True})
        self.assertEqual(tx_encodings, ["utf-8", "utf-8"])

        # 3) migration_stream worker & main write ensure_ascii=False UTF-8 JSON to an initially ASCII stderr without UnicodeEncodeError
        harness = (
            "import io, json, sys\n"
            f"sys.path.insert(0, {str(ROOT)!r})\n"
            "import migration_stream\n"
            "raw = io.BytesIO()\n"
            "sys.stderr = io.TextIOWrapper(raw, encoding='ascii', errors='strict')\n"
            "src = migration_stream._worker_source_for_op('scan').replace('__CFG_JSON__', repr(json.dumps({'op': 'scan', 'directory': '/nonexistent/中文路径'})))\n"
            "ns = {'__name__': '__main__', 'sys': sys}\n"
            "try:\n"
            "    exec(compile(src, '<scan_err>', 'exec'), ns)\n"
            "except SystemExit:\n"
            "    pass\n"
            "# Now trigger an error path with non-ASCII path on symlink/file\n"
            "src_cleanup = migration_stream._worker_source_for_op('promote').replace('__CFG_JSON__', repr(json.dumps({'op': 'promote', 'stageDir': '/missing/阶段目录🚀', 'targetDir': '/missing/目标'})))\n"
            "try:\n"
            "    exec(compile(src_cleanup, '<promote_err>', 'exec'), {'__name__': '__main__'})\n"
            "except SystemExit as e:\n"
            "    assert e.code == 1\n"
            "sys.stderr.flush()\n"
            "decoded = raw.getvalue().decode('utf-8').strip()\n"
            "obj = json.loads(decoded)\n"
            "assert obj['type'] == 'error' and '阶段目录🚀' in obj['error'], decoded\n"
            "print('UTF8_STDERR_OK')\n"
        )
        proc = subprocess.run([sys.executable, "-c", harness], capture_output=True, text=True, encoding="utf-8", timeout=10)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip().splitlines()[-1], "UTF8_STDERR_OK")

    def test_remote_workspace_cancel_survives_oserror_eperm_without_killing_session(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            state_dir = base / "state"
            state_dir.mkdir()
            ws = remote.Workspace({"directory": str(base), "os": _os_kind()}, state_dir)

            fake_proc = MagicMock()
            fake_proc.pid = 99999
            fake_proc.poll.return_value = None
            fake_proc.kill.side_effect = PermissionError(errno.EPERM, "Operation not permitted")
            ws.process = fake_proc
            ws.windows = False

            with patch.object(remote.os, "killpg", side_effect=PermissionError(errno.EPERM, "Operation not permitted")):
                # Must not raise PermissionError
                ws.cancel()

            # Also verify receive() loop inside remote.serve() survives notifications/cancelled EPERM and answers subsequent ping
            in_r, in_w = os.pipe()
            out_r, out_w = os.pipe()
            stdin_stream = os.fdopen(in_r, "r", encoding="utf-8")
            stdout_stream = os.fdopen(out_w, "w", encoding="utf-8")
            reader_stream = os.fdopen(out_r, "r", encoding="utf-8")

            active_proc = MagicMock()
            active_proc.pid = 88888
            active_proc.poll.return_value = None

            orig_init = remote.Workspace.__init__

            def patched_init(self_ws, config, state):
                orig_init(self_ws, config, state)
                self_ws.process = active_proc
                self_ws.windows = False

            server_err = []

            def run_server():
                try:
                    remote.serve({"directory": str(base), "os": _os_kind()})
                except BaseException as exc:  # pragma: no cover
                    server_err.append(exc)

            with patch.object(remote.Workspace, "__init__", patched_init), \
                 patch.object(remote.os, "killpg", side_effect=PermissionError(errno.EPERM, "EPERM on killpg")), \
                 patch.object(remote.sys, "stdin", stdin_stream), \
                 patch.object(remote.sys, "stdout", stdout_stream):
                t = threading.Thread(target=run_server, daemon=True)
                t.start()
                try:
                    os.write(in_w, (json.dumps({"jsonrpc": "2.0", "method": "notifications/cancelled", "params": {}}) + "\n").encode("utf-8"))
                    os.write(in_w, (json.dumps({"jsonrpc": "2.0", "id": 7, "method": "ping", "params": {}}) + "\n").encode("utf-8"))
                    line = reader_stream.readline()
                    self.assertTrue(line, "Server stdout closed prematurely after notifications/cancelled EPERM")
                    reply = json.loads(line)
                    self.assertEqual(reply["id"], 7)
                    self.assertEqual(reply["result"], {})
                finally:
                    os.close(in_w)
                    t.join(timeout=5)
                    stdout_stream.close()
                    reader_stream.close()
                    stdin_stream.close()
            self.assertEqual(server_err, [])

    @unittest.skipIf(os.name == "nt", "POSIX pty.fork broker test")
    def test_terminal_write_oserror_eio_still_reaps_child_and_emits_exit_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg_file = Path(tmp) / "term-cfg.json"
            cfg_file.write_text(
                json.dumps({
                    "cwd": tmp,
                    "cols": 80,
                    "rows": 24,
                    "program": [sys.executable, "-c", "import time; time.sleep(0.12); raise SystemExit(7)"],
                }),
                encoding="utf-8",
            )
            # Wrap os.write inside terminal.py so writing to the PTY master raises OSError(EIO),
            # reproducing the race where a pending write fires as the PTY slave closes.
            harness = (
                "import errno, os, sys\n"
                f"sys.path.insert(0, {str(ROOT)!r})\n"
                "import terminal\n"
                "_real_write = os.write\n"
                "def _eio_on_master(fd, data):\n"
                "    if fd > 2:\n"
                "        raise OSError(errno.EIO, 'Simulated PTY slave closed during write')\n"
                "    return _real_write(fd, data)\n"
                "os.write = _eio_on_master\n"
                f"sys.argv = ['terminal.py', {str(cfg_file)!r}]\n"
                "terminal.main()\n"
            )
            proc = subprocess.Popen(
                [sys.executable, "-c", harness],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            )
            try:
                proc.stdin.write(json.dumps({"op": "input", "inputId": "in-eio-1", "data": "echo hi\n"}) + "\n")
                proc.stdin.flush()
                # Keep stdin open until terminal.py reaps the child and emits {"exitCode": 7} on stdout
                events = []
                deadline = time.monotonic() + 8.0
                while time.monotonic() < deadline:
                    line = proc.stdout.readline()
                    if not line:
                        break
                    events.append(json.loads(line))
                    if "exitCode" in events[-1]:
                        break
                rc = proc.wait(timeout=5)
                stderr = proc.stderr.read()
            finally:
                try:
                    proc.stdin.close()
                except Exception:
                    pass
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                proc.stdout.close()
                proc.stderr.close()
            self.assertEqual(rc, 0, f"terminal.py crashed on write OSError: {stderr}")
            exit_events = [ev for ev in events if "exitCode" in ev]
            self.assertEqual(len(exit_events), 1, f"Expected exitCode event after OSError reap, got: {events}")
            self.assertEqual(exit_events[0]["exitCode"], 7)


if __name__ == "__main__":
    unittest.main()
