import base64
import errno
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid
import zlib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import agent_process
import migration_stream
import native_executor
import remote
import terminal
import transport
import workspace_files as wf_mod
from workspace_files import workspace_files


def _b64url_json(obj):
    return base64.urlsafe_b64encode(json.dumps(obj).encode("utf-8")).decode("ascii").rstrip("=")


class Seat11TunnelFixesTest(unittest.TestCase):
    def test_cat2_05_case_insensitive_metadata_and_dangling_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            ws = base / "workspace"
            outside = base / "outside"
            ws.mkdir()
            outside.mkdir()
            (outside / "secret.txt").write_text("SECRET", encoding="utf-8")
            (ws / "hello.txt").write_text("world", encoding="utf-8")

            for forbidden in (
                ".aexus-bot/config.json",
                ".AEXUS-BOT/evil.txt",
                "nested/.Aexus-Bot/token",
                ".Margin-Reader/index.json",
                ".AEXUS-CHANNEL/post.json",
                ".AEXUS-CHANNEL-MIGRATE-1234/stage.bin",
            ):
                with self.assertRaises(ValueError, msg=f"Expected rejection for {forbidden}"):
                    workspace_files(ws, "write", {"path": forbidden, "content": "x"})

            put_res = workspace_files(ws, "channel-asset-put", {
                "path": ".aexus-channel/assets/doc.txt",
                "data": base64.b64encode(b"channel-ok").decode("ascii"),
            })
            self.assertEqual(put_res["bytes"], 10)
            with self.assertRaises(ValueError):
                workspace_files(ws, "channel-asset-put", {
                    "path": ".AEXUS-BOT/pwn.txt",
                    "data": base64.b64encode(b"no").decode("ascii"),
                })

            (ws / "dangling_leaf").symlink_to("does_not_exist.txt")
            (ws / "dangling_dir").symlink_to("../outside/nonexistent_dir")
            (ws / "escape_dir").symlink_to(outside)

            for bad_path in ("dangling_leaf", "dangling_dir/evil.txt", "escape_dir/evil.txt"):
                with self.assertRaises(ValueError, msg=f"Expected symlink rejection for {bad_path}"):
                    workspace_files(ws, "write", {"path": bad_path, "content": "nope", "strictLinks": False})
                with self.assertRaises(ValueError, msg=f"Expected read rejection for {bad_path}"):
                    workspace_files(ws, "read", {"path": bad_path, "strictLinks": False})
            self.assertFalse((outside / "evil.txt").exists())

            (ws / "valid_alias").symlink_to("hello.txt")
            self.assertTrue(wf_mod.safe_internal_symlink(ws, ws / "valid_alias", "hello.txt"))
            self.assertFalse(wf_mod.safe_internal_symlink(ws, ws / "dangling_leaf", "does_not_exist.txt"))
            self.assertFalse(wf_mod.safe_internal_symlink(ws, ws / "escape_dir", str(outside)))
            self.assertFalse(wf_mod.safe_internal_symlink(ws, outside / "link_from_outside", str(ws / "hello.txt")))

            self.assertTrue(migration_stream.safe_internal_symlink(ws, ws / "valid_alias", "hello.txt"))
            self.assertFalse(migration_stream.safe_internal_symlink(ws, ws / "dangling_leaf", "does_not_exist.txt"))
            self.assertFalse(migration_stream.safe_internal_symlink(ws, ws / "escape_dir", "../outside"))

            self.assertTrue(migration_stream.is_excluded((".AEXUS-BOT", "config"), False))
            self.assertTrue(migration_stream.is_excluded((".AEXUS-BOT", "EMPLOYEES", "e1"), True))
            self.assertFalse(migration_stream.is_excluded((".AEXUS-BOT", "TRASH", "item1"), True))
            self.assertTrue(migration_stream.is_excluded((".Margin-Reader", "db.sqlite"), True))
            self.assertTrue(migration_stream.is_excluded((".Aexus-Channel", "manifest.json"), True))
            self.assertTrue(migration_stream.is_excluded((".AGENTS-TRANSFER-abc", "payload"), True))
            self.assertTrue(migration_stream.is_excluded((".AEXUS-MIGRATE-abc", "f"), True))
            self.assertTrue(migration_stream.is_excluded((".AEXUS-CHANNEL-MIGRATE-abc", "f"), True))
            self.assertFalse(migration_stream.is_excluded(("src", "employees", "index.ts"), False))

            pack_src = base / "pack_src"
            pack_stage = base / "pack_stage"
            (pack_src / ".AEXUS-BOT" / "employees").mkdir(parents=True)
            (pack_src / ".AEXUS-BOT" / "secret.json").write_text("{}", encoding="utf-8")
            (pack_src / "z_target.txt").write_text("payload-z", encoding="utf-8")
            (pack_src / "a_first_link").symlink_to("z_target.txt")
            (pack_src / "bad_dangling").symlink_to("missing_file.txt")
            (pack_src / "bad_escape").symlink_to("../outside/secret.txt")

            pack_proc = subprocess.run(
                [sys.executable, str(ROOT / "migration_stream.py"), "local-pack", _b64url_json({"directory": str(pack_src), "preserveTrash": False, "strictLinks": False})],
                capture_output=True,
                timeout=15,
                check=True,
            )
            unpack_proc = subprocess.run(
                [sys.executable, str(ROOT / "migration_stream.py"), "local-unpack", _b64url_json({"stageDir": str(pack_stage), "strictLinks": False})],
                input=pack_proc.stdout,
                capture_output=True,
                timeout=15,
                check=True,
            )
            self.assertEqual(unpack_proc.returncode, 0)
            self.assertFalse((pack_stage / ".AEXUS-BOT").exists())
            self.assertEqual((pack_stage / "z_target.txt").read_text(encoding="utf-8"), "payload-z")
            self.assertTrue((pack_stage / "a_first_link").is_symlink())
            self.assertFalse((pack_stage / "bad_dangling").exists())
            self.assertFalse((pack_stage / "bad_escape").exists())

    @unittest.skipIf(os.name == "nt", "POSIX mode bits verification")
    def test_cat2_10_access_bootstrap_atomic_0600_creation(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp).resolve()
            token_path = ws / ".aexus-bot" / "employees" / "emp-1" / "token"
            (ws / "AGENTS.md").write_text(
                "Keep header\n<!-- agents-control:emp-1 -->OLD HANDBOOK<!-- /agents-control:emp-1 -->\n",
                encoding="utf-8",
            )
            payload = {
                "employeeId": "emp-1",
                "target": {"directory": str(ws)},
                "files": [{"path": str(token_path), "content": "secret-token-value\n", "mode": 0o600}],
            }
            harness = (
                "import io, json, os, sys\n"
                "os.umask(0)\n"
                "opened = []\n"
                "real_open = os.open\n"
                "def spy_open(p, flags, mode=0o777, *a, **kw):\n"
                "    opened.append((str(p), flags, mode))\n"
                "    return real_open(p, flags, mode, *a, **kw)\n"
                "os.open = spy_open\n"
                f"sys.stdin = io.StringIO({json.dumps(payload)!r})\n"
                f"exec(compile({agent_process.ACCESS_BOOTSTRAP!r}, '<access_bootstrap>', 'exec'), {{'__name__': '__main__'}})\n"
                "assert opened, 'Expected os.open to be used for atomic token creation'\n"
                "for p, flags, mode in opened:\n"
                "    assert (flags & os.O_CREAT) and (flags & os.O_EXCL), f'Missing O_CREAT|O_EXCL on {p}'\n"
                "    if '.token.' in p:\n"
                "        assert mode == 0o600, f'Expected 0o600 at creation, got {oct(mode)}'\n"
            )
            proc = subprocess.run([sys.executable, "-c", harness], capture_output=True, text=True, timeout=10)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(json.loads(proc.stdout.strip()), {"ready": True})
            self.assertEqual(token_path.read_text(encoding="utf-8"), "secret-token-value\n")
            self.assertEqual(token_path.lstat().st_mode & 0o777, 0o600)
            self.assertEqual((ws / "AGENTS.md").read_text(encoding="utf-8").strip(), "Keep header")

    def test_cat3_07_09_remove_directory_allow_root_symlink_and_windows_normcase(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            real_root = base / "real_team_root"
            real_root.mkdir()
            (real_root / "note.txt").write_text("important", encoding="utf-8")
            sym_root = base / "symlinked_team_root"
            sym_root.symlink_to(real_root, target_is_directory=True)

            with self.assertRaisesRegex(ValueError, "普通文件夹"):
                workspace_files(sym_root, "remove-directory", {"path": ".", "allowRoot": True})
            self.assertTrue((real_root / "note.txt").exists())

            with self.assertRaises(ValueError):
                workspace_files(real_root, "remove-directory", {"path": "."})

            self.assertTrue(wf_mod._is_protected_or_ancestor(r"C:\Workspaces\TeamA", [r"c:\workspaces\teama\emp1"], windows=True))
            self.assertFalse(wf_mod._is_protected_or_ancestor(r"C:\Workspaces\TeamA", [r"c:\workspaces\teama-2\emp1"], windows=True))
            upper_prot = str(real_root).upper() + "/EMP1"
            with self.assertRaisesRegex(ValueError, "其他员工"):
                workspace_files(real_root, "remove-directory", {"path": ".", "allowRoot": True, "protectedPaths": [upper_prot], "windows": True})

            with self.assertRaisesRegex(ValueError, "protected"):
                migration_stream.do_cleanup({
                    "directory": str(real_root),
                    "protectedPaths": [str(real_root).upper() + "/ACTIVE_CHILD"],
                    "windows": True,
                })
            self.assertTrue(real_root.exists())

            res = workspace_files(real_root, "remove-directory", {"path": ".", "allowRoot": True})
            self.assertTrue(res["removed"])
            self.assertFalse(real_root.exists())

    def test_cat3_09_copy_commit_exdev_fallback_and_directory_apply_winerror_1314(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp).resolve()
            stage_id = str(uuid.uuid4())
            stage_rel = f".agents-transfer-{stage_id}/payload"
            payload = b"cross-volume-fallback-bytes"
            workspace_files(ws, "copy-write", {
                "path": stage_rel,
                "offset": 0,
                "data": base64.b64encode(payload).decode("ascii"),
                "final": True,
            })

            with patch("workspace_transfer.os.link", side_effect=OSError(errno.EXDEV, "Cross-device link")):
                committed = workspace_files(ws, "copy-commit", {"path": stage_rel, "to": "docs/output.bin"})
            self.assertEqual(committed["path"], "docs/output.bin")
            self.assertEqual((ws / "docs" / "output.bin").read_bytes(), payload)

            stage_rel2 = f".agents-transfer-{uuid.uuid4()}/payload"
            workspace_files(ws, "copy-write", {
                "path": stage_rel2,
                "offset": 0,
                "data": base64.b64encode(b"other").decode("ascii"),
                "final": True,
            })
            with patch("workspace_transfer.os.link", side_effect=OSError(errno.EXDEV, "Cross-device link")):
                with self.assertRaisesRegex(ValueError, "同名文件"):
                    workspace_files(ws, "copy-commit", {"path": stage_rel2, "to": "docs/output.bin"})
            self.assertEqual((ws / "docs" / "output.bin").read_bytes(), payload)

            legacy_dir = ws / "中文目录"
            legacy_dir.mkdir()
            (legacy_dir / "keep.txt").write_text("safe", encoding="utf-8")
            plan_info = workspace_files(ws, "directory-plan", {})
            dir_row = next(d for d in plan_info["directories"] if d["name"] == "中文目录")
            win_err = OSError(errno.EPERM, "A required privilege is not held by the client")
            win_err.winerror = 1314
            with patch("workspace_transfer.os.symlink", side_effect=win_err):
                with self.assertRaisesRegex(ValueError, "WinError 1314"):
                    workspace_files(ws, "directory-apply", {
                        "plan": {
                            "root": str(ws),
                            "renames": [{
                                "from": str(legacy_dir),
                                "to": str(ws / "migrated-dir"),
                                "inode": dir_row["inode"],
                                "device": dir_row["device"],
                            }],
                        }
                    })
            self.assertTrue(legacy_dir.is_dir() and not legacy_dir.is_symlink())
            self.assertEqual((legacy_dir / "keep.txt").read_text(encoding="utf-8"), "safe")
            self.assertFalse((ws / "migrated-dir").exists())

    def test_cat3_09_migration_stream_do_promote_entries_and_empty_bind_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()

            stage = base / "stage_merge"
            target = base / "target_merge"
            (stage / "alpha").mkdir(parents=True)
            (stage / "alpha" / "a.txt").write_text("A", encoding="utf-8")
            (stage / "beta.txt").write_text("B", encoding="utf-8")
            (stage / ".aexus-bot" / "trash").mkdir(parents=True)
            (stage / ".aexus-bot" / "trash" / "t_new").write_text("new-trash", encoding="utf-8")

            (target / ".aexus-bot" / "trash").mkdir(parents=True)
            (target / "existing.txt").write_text("keep", encoding="utf-8")
            (target / ".aexus-bot" / "trash" / "t_old").write_text("old-trash", encoding="utf-8")

            res = migration_stream.do_promote({"stageDir": str(stage), "targetDir": str(target), "mode": "bind"})
            self.assertTrue(res["promoted"])
            self.assertEqual(res["promotedEntries"], ["alpha", "beta.txt"])
            self.assertEqual((target / "existing.txt").read_text(encoding="utf-8"), "keep")
            self.assertEqual((target / ".aexus-bot" / "trash" / "t_old").read_text(encoding="utf-8"), "old-trash")
            self.assertEqual((target / ".aexus-bot" / "trash" / "t_new").read_text(encoding="utf-8"), "new-trash")

            stage_fail = base / "stage_fail"
            empty_target = base / "empty_target"
            stage_fail.mkdir()
            (stage_fail / "item.txt").write_text("data", encoding="utf-8")
            empty_target.mkdir()

            orig_rename = Path.rename

            def flaky_rename(self_path, dst_path):
                if self_path == stage_fail and Path(dst_path) == empty_target:
                    raise OSError(errno.EXDEV, "Simulated cross-device rename failure")
                return orig_rename(self_path, dst_path)

            with patch.object(Path, "rename", flaky_rename):
                with self.assertRaises(OSError):
                    migration_stream.do_promote({"stageDir": str(stage_fail), "targetDir": str(empty_target), "mode": "bind"})
            self.assertTrue(empty_target.exists() and empty_target.is_dir(), "Empty target dir must be restored on failed promote")

    def test_cat3_10_13_14_terminal_agent_process_native_executor_and_encoded_command(self):
        win_plan = terminal.build_terminal_plan({
            "cwd": "/tmp",
            "root": r"C:\Workspaces\Owner",
            "program": ["codex", "exec", "--model", "gpt-5", "--prompt", "hello world"],
            "remote": {
                "host": "win-host",
                "os": "windows",
                "directory": r"C:\Workspaces\Owner\Emp1",
            },
        })
        self.assertIn("import base64,json,os,subprocess;", win_plan["bootstrap"])
        self.assertIn("subprocess.list2cmdline(p)", win_plan["bootstrap"])
        self.assertIsNotNone(win_plan["prompt_sentinel"])
        self.assertIn(b"__AEXUS_PS_READY__", win_plan["prompt_sentinel"])
        self.assertFalse(terminal.should_flush_windows_startup(b"CUSTOM_PROMPT>>> ", win_plan["prompt_sentinel"], 10.0, 12.5))
        self.assertTrue(terminal.should_flush_windows_startup(b"CUSTOM>>> " + win_plan["prompt_sentinel"], win_plan["prompt_sentinel"], 10.0, 12.5))
        self.assertTrue(terminal.should_flush_windows_startup(b"CUSTOM>>> ", win_plan["prompt_sentinel"], 12.6, 12.5))

        sid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        win_sess_cmd = agent_process.session_command(
            {"os": "windows", "python": r"C:\Custom Python\python.exe"},
            sid,
            "read",
        )
        self.assertIn("-EncodedCommand ", win_sess_cmd)
        decoded_win_sess = base64.b64decode(win_sess_cmd.split()[-1]).decode("utf-16le")
        self.assertIn("'C:\\Custom Python\\python.exe'", decoded_win_sess)

        linux_sess_cmd = agent_process.session_command(
            {"os": "linux", "python": "/opt/python312/bin/python3"},
            sid,
            "list",
        )
        self.assertTrue(linux_sess_cmd.startswith("/opt/python312/bin/python3 -c "))

        win_exec_cmd = native_executor.build_command({
            "os": "windows",
            "directory": r"C:\Work\Agent",
            "cli_bin": r"C:\Aexus\bin",
        })
        decoded_exec = base64.b64decode(win_exec_cmd.split()[-1]).decode("utf-16le")
        self.assertIn("[Console]::OutputEncoding=[Text.UTF8Encoding]::new()", decoded_exec)
        self.assertIn("$HOME\\.local\\bin;$env:APPDATA\\npm", decoded_exec)
        self.assertIn("'C:\\Aexus\\bin'", decoded_exec)

        posix_exec_cmd = native_executor.build_command({
            "os": "linux",
            "directory": "/home/user/agent",
            "cli_bin": "/tmp/cli-bin",
        })
        self.assertIn("$HOME/.local/bin", posix_exec_cmd)
        self.assertIn("$HOME/.nvm/nvm.sh", posix_exec_cmd)
        self.assertIn("/tmp/cli-bin", posix_exec_cmd)

        default_win_cfg = {"host": "win-box", "os": "windows", "directory": r"C:\Work"}
        srv_cmd = transport.server_command(default_win_cfg)[-1]
        self.assertTrue(srv_cmd.startswith("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand "))
        self.assertLess(len(srv_cmd), 8191)

        for op in ("scan", "pack", "unpack", "promote", "cleanup", "statfs"):
            mig_cmd = migration_stream._build_remote_cmd(default_win_cfg, {"op": op, "directory": r"C:\Work", "stageDir": r"C:\S", "targetDir": r"C:\T"})[-1]
            self.assertTrue(mig_cmd.startswith("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand "), op)
            self.assertLess(len(mig_cmd), 8191, op)

    def test_cat3_11_15_remote_cwd_recovery_tmp_unblock_asset_cache_and_display(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve() / "ws_root"
            root.mkdir()
            state_dir = root / ".aexus-bot-tmp-active"
            state_dir.mkdir()
            os_kind = "windows" if os.name == "nt" else ("macos" if sys.platform == "darwin" else "linux")
            ws = remote.Workspace({"directory": str(root), "os": os_kind}, state_dir)

            (root / "sub").mkdir()
            res_nonzero = ws.execute("cd sub && exit 9" if os.name != "nt" else "Set-Location sub; exit 9")
            self.assertEqual(res_nonzero["exit_code"], 9)
            self.assertEqual(Path(res_nonzero["cwd"]).resolve(), (root / "sub").resolve())
            self.assertEqual(Path(ws.state.read_text(encoding="utf-8").strip()).resolve(), (root / "sub").resolve())

            shutil.rmtree(root / "sub")
            res_recovered = ws.execute("pwd" if os.name != "nt" else "(Get-Location).Path")
            self.assertEqual(res_recovered["exit_code"], 0)
            self.assertEqual(Path(res_recovered["cwd"]).resolve(), root)

            listed = workspace_files(root, "list", {"path": ".", "hidden": True})
            self.assertEqual(listed["entries"], [])
            statfs = migration_stream.do_statfs({"directory": str(root)})
            self.assertTrue(statfs["empty"])

            child_empty = root / "empty_child"
            (child_empty / ".aexus-bot-tmp-stale").mkdir(parents=True)
            self.assertTrue(workspace_files(root, "remove-empty-directory", {"path": "empty_child"})["removed"])
            self.assertFalse(child_empty.exists())

            (root / "doc.md").write_text("# Asset", encoding="utf-8")
            with patch("workspace_files.tempfile.mkdtemp", side_effect=AssertionError("mkdtemp must not be called")):
                workspace_files(root, "inventory", {"refresh": True})
                deadline = time.monotonic() + 5.0
                inv = {"indexing": True}
                while inv.get("indexing") and time.monotonic() < deadline:
                    time.sleep(0.03)
                    inv = workspace_files(root, "inventory", {})
                self.assertFalse(inv["indexing"])
                self.assertEqual([e["path"] for e in inv["entries"]], ["doc.md"])

            removed = workspace_files(root, "remove-directory", {"path": ".", "allowRoot": True})
            self.assertTrue(removed["removed"])
            self.assertFalse(root.exists())

        with patch.dict(os.environ, {"DISPLAY": ":42"}, clear=False):
            env_keep = transport.ssh_env({"askpass": "/tmp/askpass"})
            self.assertEqual(env_keep["DISPLAY"], ":42")
            self.assertEqual(env_keep["SSH_ASKPASS_REQUIRE"], "force")
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("DISPLAY", None)
            env_default = transport.ssh_env({"askpass": "/tmp/askpass"})
            self.assertEqual(env_default["DISPLAY"], "aexus-bot")

    def test_r2_cld_03_copy_read_metadata_known_hosts_quoting_and_bundle_order(self):
        wf_lines = len((ROOT / "workspace_files.py").read_text(encoding="utf-8").splitlines())
        wt_lines = len((ROOT / "workspace_transfer.py").read_text(encoding="utf-8").splitlines())
        self.assertLessEqual(wf_lines, 600, f"workspace_files.py has {wf_lines} LOC (> 600)")
        self.assertLessEqual(wt_lines, 550, f"workspace_transfer.py has {wt_lines} LOC (> 550)")

        spaced_kh = "/Users/My User/Library/Application Support/Aexus Bot/known_hosts"
        ssh_argv = transport.ssh_args({"host": "example.com", "known_hosts": spaced_kh})
        self.assertIn(f'UserKnownHostsFile="{spaced_kh}"', ssh_argv)
        with self.assertRaises(ValueError):
            transport.ssh_args({"host": "example.com", "known_hosts": '/bad/"quote"/known_hosts'})

        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp).resolve()
            data = b"Round-2 Seat-11 copy-read verification payload!"
            (ws / "sample.bin").write_bytes(data)
            info = workspace_files(ws, "copy-info", {"path": "sample.bin", "sha256": True})
            chunk = workspace_files(ws, "copy-read", {"path": "sample.bin", "offset": 0, "length": 1024})
            self.assertEqual(base64.b64decode(chunk["data"]), data)
            self.assertEqual(chunk["bytes"], len(data))
            self.assertEqual(chunk["totalBytes"], len(data))
            self.assertEqual(chunk["modifiedAt"], info["modifiedAt"])
            self.assertEqual(chunk["sha256"], hashlib.sha256(data).hexdigest())

            os_kind = "windows" if os.name == "nt" else ("macos" if sys.platform == "darwin" else "linux")
            raw_bundle = zlib.decompress(base64.b64decode(transport.source_line({"directory": str(ws), "os": os_kind}).strip())).decode("utf-8")
            idx_wf = raw_bundle.index("def workspace_files(")
            idx_wt = raw_bundle.index("def workspace_transfer_op(")
            idx_rm = raw_bundle.index("class Workspace:")
            self.assertLess(idx_wf, idx_wt, "workspace_files.py must precede workspace_transfer.py in source_line()")
            self.assertLess(idx_wt, idx_rm, "workspace_transfer.py must precede remote.py in source_line()")
            compile(raw_bundle, "<source_line_bundle>", "exec")

            bootstrap = "import sys,base64,zlib;exec(zlib.decompress(base64.b64decode(sys.stdin.readline())))"
            proc = subprocess.Popen(
                [sys.executable, "-c", bootstrap],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                proc.stdin.write(transport.source_line({"directory": str(ws), "os": os_kind}))
                req = {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": {
                        "name": "workspace",
                        "arguments": {"operation": "copy-read", "args": {"path": "sample.bin", "offset": 0, "length": 1024}},
                    },
                }
                proc.stdin.write(json.dumps(req) + "\n")
                proc.stdin.flush()
                line = proc.stdout.readline()
                reply = json.loads(line)["result"]
                self.assertFalse(reply["isError"], reply)
                remote_chunk = json.loads(reply["content"][0]["text"])
                self.assertEqual(remote_chunk["modifiedAt"], info["modifiedAt"])
                self.assertEqual(remote_chunk["totalBytes"], len(data))
            finally:
                proc.stdin.close()
                proc.wait(timeout=10)
                proc.stdout.close()
                proc.stderr.close()

    def test_winerror_1314_unpack_and_channel_delete_root_tmp_cleanup(self):
        import io
        import tarfile

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()

            # Build tar stream in-memory containing a regular file + internal symlink
            tar_buf = io.BytesIO()
            with tarfile.open(fileobj=tar_buf, mode="w|") as tar:
                payload = b"hello-tar"
                ti_f = tarfile.TarInfo(name="real.txt")
                ti_f.type = tarfile.REGTYPE
                ti_f.size = len(payload)
                tar.addfile(ti_f, io.BytesIO(payload))

                ti_l = tarfile.TarInfo(name="alias.txt")
                ti_l.type = tarfile.SYMTYPE
                ti_l.linkname = "real.txt"
                tar.addfile(ti_l)

            # 1) strictLinks=True rejects symlinks during unpack
            stage_strict = base / "stage_strict"
            proc_strict = subprocess.run(
                [sys.executable, str(ROOT / "migration_stream.py"), "local-unpack", _b64url_json({"stageDir": str(stage_strict), "strictLinks": True})],
                input=tar_buf.getvalue(),
                capture_output=True,
                timeout=10,
            )
            self.assertNotEqual(proc_strict.returncode, 0)
            self.assertIn(b"Shared files cannot contain symbolic links", proc_strict.stderr)

            # 2) strictLinks=False + WinError 1314 emits warning and succeeds without aborting unpack
            stage_win = base / "stage_win"
            harness = (
                "import errno, io, os, sys\n"
                f"sys.path.insert(0, {str(ROOT)!r})\n"
                "import migration_stream\n"
                "def deny_symlink(*a, **kw):\n"
                "    err = OSError(errno.EPERM, 'No symlink privilege')\n"
                "    err.winerror = 1314\n"
                "    raise err\n"
                "os.symlink = deny_symlink\n"
                f"sys.stdin = type('S', (), {{'buffer': io.BytesIO({tar_buf.getvalue()!r})}})()\n"
                f"migration_stream._run_local_worker({{'op': 'unpack', 'stageDir': {str(stage_win)!r}, 'strictLinks': False}})\n"
            )
            proc_win = subprocess.run([sys.executable, "-c", harness], capture_output=True, text=True, timeout=10)
            self.assertEqual(proc_win.returncode, 0, proc_win.stderr)
            self.assertIn("WIN_SYMLINK_PRIVILEGE", proc_win.stderr)
            self.assertEqual((stage_win / "real.txt").read_bytes(), b"hello-tar")
            self.assertFalse((stage_win / "alias.txt").exists())

            # 3) channel-delete-files with removeEmptyRoot=True cleans .aexus-bot-tmp-* so rootRemoved=True
            ch_root = base / "channel_root"
            (ch_root / "posts").mkdir(parents=True)
            (ch_root / "posts" / "p1.json").write_text("{}", encoding="utf-8")
            (ch_root / ".aexus-channel" / "previews").mkdir(parents=True)
            (ch_root / ".aexus-channel" / "previews" / "thumb.webp").write_bytes(b"webp")
            (ch_root / ".aexus-bot-tmp-stale123").mkdir()

            del_res = workspace_files(ch_root, "channel-delete-files", {
                "paths": ["posts/p1.json", ".aexus-channel"],
                "removeEmptyRoot": True,
            })
            self.assertTrue(del_res["rootRemoved"])
            self.assertFalse(ch_root.exists())


if __name__ == "__main__":
    unittest.main()
