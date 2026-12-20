"""Round 5 Seat 07 regression tests: R5-TNL-01..05 & R5-MIG-03 (Python half)."""
import base64
import errno
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import agent_process
import native_executor
import remote
import transport
import workspace_files as wf_mod
from workspace_files import workspace_files


def _os_kind():
    return "windows" if os.name == "nt" else ("macos" if sys.platform == "darwin" else "linux")


def _call_bundled_remote(config, tool_name, arguments):
    bootstrap = "import sys,base64,zlib;exec(zlib.decompress(base64.b64decode(sys.stdin.readline())))"
    proc = subprocess.Popen(
        [sys.executable, "-c", bootstrap],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        proc.stdin.write(transport.source_line(config))
        init_req = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "r5-test", "version": "1"}},
        }
        proc.stdin.write(json.dumps(init_req) + "\n")
        proc.stdin.flush()
        init_line = proc.stdout.readline()
        if not init_line:
            rc = proc.wait(timeout=5)
            return None, rc, proc.stderr.read()
        call_req = {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {"name": tool_name, "arguments": arguments},
        }
        proc.stdin.write(json.dumps(call_req) + "\n")
        proc.stdin.flush()
        reply_line = proc.stdout.readline()
        reply = json.loads(reply_line)["result"]
        return reply, 0, ""
    finally:
        try:
            proc.stdin.close()
        except Exception:
            pass
        proc.wait(timeout=10)
        proc.stdout.close()
        proc.stderr.close()


class Round5TunnelSafetyTest(unittest.TestCase):
    def test_r5_tnl_01_remote_preserves_symlink_root_and_blocks_target_deletion(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            real_target = base / "real_target"
            real_target.mkdir()
            (real_target / "precious.txt").write_text("DO_NOT_DELETE", encoding="utf-8")
            sym_root = base / "symlink_workspace"
            sym_root.symlink_to(real_target, target_is_directory=True)
            state_dir = base / "state_tmp"
            state_dir.mkdir()

            cfg = {"directory": str(sym_root), "os": _os_kind()}
            ws = remote.Workspace(cfg, state_dir)
            self.assertTrue(ws.raw_root.is_symlink(), "Workspace.raw_root must preserve unresolved symlink")

            with self.assertRaisesRegex(ValueError, "replaced by a link"):
                ws.call("workspace", {"operation": "shared-list", "args": {"strictLinks": True}})

            with self.assertRaisesRegex(ValueError, "普通文件夹"):
                ws.call("workspace", {"operation": "remove-directory", "args": {"path": ".", "allowRoot": True}})
            self.assertTrue(sym_root.is_symlink())
            self.assertEqual((real_target / "precious.txt").read_text(encoding="utf-8"), "DO_NOT_DELETE")

            # Also verify full bundled remote.serve(CONFIG) subprocess over JSON-RPC:
            reply, rc, stderr = _call_bundled_remote(
                cfg,
                "workspace",
                {"operation": "remove-directory", "args": {"path": ".", "allowRoot": True}},
            )
            self.assertEqual(rc, 0, stderr)
            self.assertTrue(reply["isError"])
            self.assertIn("普通文件夹", json.loads(reply["content"][0]["text"])["error"])
            self.assertEqual(list(real_target.glob(".aexus-bot-tmp-*")), [], "serve() must not create tempdirs inside symlink target")
            self.assertEqual((real_target / "precious.txt").read_text(encoding="utf-8"), "DO_NOT_DELETE")

            # Dangling symlink root rejects with non-directory error (not 'does not exist')
            dangling_root = base / "dangling_workspace"
            dangling_root.symlink_to(base / "nonexistent_target", target_is_directory=True)
            _, rc_dangling, err_dangling = _call_bundled_remote(
                {"directory": str(dangling_root), "os": _os_kind()},
                "workspace",
                {"operation": "remove-directory", "args": {"path": ".", "allowRoot": True}},
            )
            self.assertNotEqual(rc_dangling, 0)
            self.assertIn("普通文件夹", err_dangling)

            # Genuinely missing directory still raises 'Target working directory does not exist:' for live sessions,
            # while remove-directory on missing directory returns removed=False.
            missing_dir = base / "already_deleted_ws"
            with self.assertRaisesRegex(ValueError, "Target working directory does not exist"):
                remote.Workspace({"directory": str(missing_dir), "os": _os_kind()}, state_dir)
            res_missing = workspace_files(missing_dir, "remove-directory", {"path": ".", "allowRoot": True, "missingOk": True})
            self.assertEqual(res_missing["removed"], False)

    def test_r5_tnl_02_channel_promote_stage_bind_preflight_and_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()

            # 1) Collision with existing regular file rejects in preflight without touching .aexus-channel or stage_dir
            stage1 = root / ".aexus-channel-migrate-11111111-1111-4111-8111-111111111111"
            target1 = root / "bound_channel_1"
            (stage1 / ".aexus-channel").mkdir(parents=True)
            (stage1 / ".aexus-channel" / "manifest.json").write_text('{"v":"new"}', encoding="utf-8")
            (stage1 / "media").mkdir(parents=True)
            (stage1 / "media" / "fresh.txt").write_text("NEW_STAGED", encoding="utf-8")
            (stage1 / "media" / "collide.txt").write_text("STAGED_COLLIDE", encoding="utf-8")

            (target1 / ".aexus-channel").mkdir(parents=True)
            (target1 / ".aexus-channel" / "manifest.json").write_text('{"v":"old"}', encoding="utf-8")
            (target1 / "media").mkdir(parents=True)
            (target1 / "media" / "collide.txt").write_text("EXISTING_TARGET", encoding="utf-8")

            with self.assertRaisesRegex(ValueError, "conflicting entry: media/collide.txt"):
                workspace_files(root, "channel-promote-stage", {
                    "stagePath": stage1.name,
                    "targetPath": target1.name,
                    "mode": "bind",
                    "allowManagedChannel": True,
                })
            self.assertEqual((target1 / ".aexus-channel" / "manifest.json").read_text(encoding="utf-8"), '{"v":"old"}')
            self.assertEqual((target1 / "media" / "collide.txt").read_text(encoding="utf-8"), "EXISTING_TARGET")
            self.assertFalse((target1 / "media" / "fresh.txt").exists())
            self.assertEqual((stage1 / "media" / "collide.txt").read_text(encoding="utf-8"), "STAGED_COLLIDE")
            self.assertEqual((stage1 / "media" / "fresh.txt").read_text(encoding="utf-8"), "NEW_STAGED")
            self.assertEqual((stage1 / ".aexus-channel" / "manifest.json").read_text(encoding="utf-8"), '{"v":"new"}')

            # 2) Collision with dangling symlink in target_dir is detected in preflight
            (target1 / "media" / "collide.txt").unlink()
            (target1 / "media" / "fresh.txt").symlink_to("nowhere_target_file")
            self.assertTrue((target1 / "media" / "fresh.txt").is_symlink())
            self.assertFalse((target1 / "media" / "fresh.txt").exists())

            with self.assertRaisesRegex(ValueError, "conflicting entry: media/fresh.txt"):
                workspace_files(root, "channel-promote-stage", {
                    "stagePath": stage1.name,
                    "targetPath": target1.name,
                    "mode": "bind",
                    "allowManagedChannel": True,
                })
            self.assertEqual((target1 / ".aexus-channel" / "manifest.json").read_text(encoding="utf-8"), '{"v":"old"}')
            self.assertEqual((stage1 / "media" / "fresh.txt").read_text(encoding="utf-8"), "NEW_STAGED")
            (target1 / "media" / "fresh.txt").unlink()

            # 3) Mid-walk rename failure rolls back moved files, newly created subdirs, and .aexus-channel backup
            (stage1 / "alpha_sub").mkdir()
            (stage1 / "alpha_sub" / "a_first.txt").write_text("FIRST_MOVED", encoding="utf-8")
            (stage1 / "z_second.txt").write_text("FAIL_ON_ME", encoding="utf-8")
            (target1 / "keep_existing.txt").write_text("KEEP_ME", encoding="utf-8")

            orig_rename = Path.rename

            def fail_on_z(self_p, dst_p):
                if self_p.name == "z_second.txt":
                    raise OSError(errno.EIO, "Simulated mid-walk I/O error")
                return orig_rename(self_p, dst_p)

            with patch.object(Path, "rename", fail_on_z):
                with self.assertRaises(OSError):
                    workspace_files(root, "channel-promote-stage", {
                        "stagePath": stage1.name,
                        "targetPath": target1.name,
                        "mode": "bind",
                        "allowManagedChannel": True,
                    })

            self.assertEqual((target1 / ".aexus-channel" / "manifest.json").read_text(encoding="utf-8"), '{"v":"old"}')
            self.assertFalse((target1 / "alpha_sub").exists(), "Created subdir must be rolled back")
            self.assertFalse((target1 / "z_second.txt").exists())
            self.assertEqual((target1 / "keep_existing.txt").read_text(encoding="utf-8"), "KEEP_ME")
            self.assertEqual((stage1 / ".aexus-channel" / "manifest.json").read_text(encoding="utf-8"), '{"v":"new"}')
            self.assertEqual((stage1 / "alpha_sub" / "a_first.txt").read_text(encoding="utf-8"), "FIRST_MOVED")
            self.assertEqual((stage1 / "z_second.txt").read_text(encoding="utf-8"), "FAIL_ON_ME")
            self.assertEqual(list(target1.glob(".aexus-channel.old-*")), [])

            # 4) Clean promotion succeeds after transient fault clears
            promoted = workspace_files(root, "channel-promote-stage", {
                "stagePath": stage1.name,
                "targetPath": target1.name,
                "mode": "bind",
                "allowManagedChannel": True,
            })
            self.assertTrue(promoted["promoted"])
            self.assertFalse(stage1.exists())
            self.assertEqual((target1 / ".aexus-channel" / "manifest.json").read_text(encoding="utf-8"), '{"v":"new"}')
            self.assertEqual((target1 / "alpha_sub" / "a_first.txt").read_text(encoding="utf-8"), "FIRST_MOVED")
            self.assertEqual((target1 / "media" / "fresh.txt").read_text(encoding="utf-8"), "NEW_STAGED")
            self.assertEqual((target1 / "z_second.txt").read_text(encoding="utf-8"), "FAIL_ON_ME")
            self.assertEqual((target1 / "keep_existing.txt").read_text(encoding="utf-8"), "KEEP_ME")
            self.assertEqual(list(target1.glob(".aexus-channel.old-*")), [])

    def test_r5_tnl_03_atomic_write_and_exclusive_create(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp).resolve()

            res = workspace_files(ws, "write", {"path": "docs/atomic.txt", "content": "v1", "create": True})
            self.assertTrue(res["saved"])
            self.assertEqual((ws / "docs" / "atomic.txt").read_text(encoding="utf-8"), "v1")

            # Duplicate create=True fails atomically without modifying existing content
            with self.assertRaisesRegex(ValueError, "同名文件已存在"):
                workspace_files(ws, "write", {"path": "docs/atomic.txt", "content": "v2", "create": True})
            self.assertEqual((ws / "docs" / "atomic.txt").read_text(encoding="utf-8"), "v1")

            # Fallback O_CREAT | O_EXCL | O_NOFOLLOW path when hardlinks are unsupported (EXDEV)
            with patch("workspace_files.os.link", side_effect=OSError(errno.EXDEV, "Cross-device")):
                workspace_files(ws, "write", {"path": "docs/exdev_new.txt", "content": "ok-exdev", "create": True})
                self.assertEqual((ws / "docs" / "exdev_new.txt").read_text(encoding="utf-8"), "ok-exdev")
                with self.assertRaisesRegex(ValueError, "同名文件已存在"):
                    workspace_files(ws, "write", {"path": "docs/exdev_new.txt", "content": "dup", "create": True})
                self.assertEqual((ws / "docs" / "exdev_new.txt").read_text(encoding="utf-8"), "ok-exdev")

            # Simulated fsync failure never leaves partial .part files or half-written target files
            with patch("workspace_files.os.fsync", side_effect=OSError(errno.ENOSPC, "Disk full")):
                with self.assertRaises(OSError):
                    workspace_files(ws, "write", {"path": "docs/never_created.txt", "content": "partial", "create": True})
                with self.assertRaises(OSError):
                    workspace_files(ws, "write", {"path": "docs/atomic.txt", "content": "corrupted", "create": False})
            self.assertFalse((ws / "docs" / "never_created.txt").exists())
            self.assertEqual((ws / "docs" / "atomic.txt").read_text(encoding="utf-8"), "v1")
            self.assertEqual(list((ws / "docs").glob(".*.part")), [])

    def test_r5_tnl_04_windows_powershell_path_expansion_syntax(self):
        win_cfg = {"host": "win-host", "os": "windows", "directory": r"C:\Work\Agent", "cli_bin": r"C:\Custom\bin"}
        exec_cmd = native_executor.build_command(win_cfg)
        decoded_exec = base64.b64decode(exec_cmd.split()[-1]).decode("utf-16le")

        agent_cmd = agent_process.command(win_cfg, "claude", ["--version"])
        decoded_agent = base64.b64decode(agent_cmd.split()[-1]).decode("utf-16le")

        for label, script in (("native_executor", decoded_exec), ("agent_process", decoded_agent)):
            stripped = re.sub(r"<#.*?#>", "", script)
            self.assertIn('$env:PATH=$env:PATH+";"+$HOME+"\\.local\\bin;"+$env:APPDATA+"\\npm";', stripped, label)
            self.assertNotIn("'$HOME", stripped, label)
            self.assertNotIn("$env:APPDATA'", stripped, label)
            self.assertNotIn('"$env:APPDATA\\npm"', stripped, label)
            self.assertNotIn(";$env:APPDATA\\npm\"", stripped, label)

    def test_r5_tnl_05_and_mig_03_migration_link_filtering_transient_oserror_and_directory_apply(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp).resolve()
            (ws / "keep.txt").write_text("hello", encoding="utf-8")
            old_dir = ws / "中文目录"
            old_dir.mkdir()
            (old_dir / "inside.txt").write_text("doc", encoding="utf-8")

            plan = workspace_files(ws, "directory-plan", {})
            row = next(d for d in plan["directories"] if d["name"] == "中文目录")
            applied = workspace_files(ws, "directory-apply", {
                "plan": {
                    "root": str(ws),
                    "renames": [{"from": str(old_dir), "to": str(ws / "migrated-step1"), "inode": row["inode"], "device": row["device"]}],
                },
            })
            self.assertEqual(applied["renamed"], 1)
            self.assertTrue((ws / "中文目录").is_symlink())
            self.assertEqual(list((ws / ".aexus-bot").glob(".*.part")), [])

            # Chained second migration rebases existing alias and merges atomically
            plan2 = workspace_files(ws, "directory-plan", {})
            row2 = next(d for d in plan2["directories"] if d["name"] == "migrated-step1")
            applied2 = workspace_files(ws, "directory-apply", {
                "plan": {
                    "root": str(ws),
                    "renames": [{"from": str(ws / "migrated-step1"), "to": str(ws / "migrated-final"), "inode": row2["inode"], "device": row2["device"]}],
                },
            })
            self.assertEqual(applied2["renamed"], 1)
            meta = json.loads((ws / ".aexus-bot" / "directory-renames.json").read_text(encoding="utf-8"))
            self.assertEqual(meta["aliases"], [
                {"from": "中文目录", "to": "migrated-final"},
                {"from": "migrated-step1", "to": "migrated-final"},
            ])

            # list with hidden=False hides migrationLink aliases; hidden=True shows them
            visible_names = [e["name"] for e in workspace_files(ws, "list", {"path": ".", "hidden": False})["entries"]]
            self.assertEqual(visible_names, ["migrated-final", "keep.txt"])
            hidden_names = [e["name"] for e in workspace_files(ws, "list", {"path": ".", "hidden": True})["entries"]]
            self.assertIn("中文目录", hidden_names)
            self.assertIn("migrated-step1", hidden_names)

            # list survives transient FileNotFoundError on lstat mid-iteration
            vanishing = ws / "vanishing.txt"
            vanishing.write_text("transient", encoding="utf-8")
            orig_lstat = Path.lstat

            def flaky_lstat(self_p, *a, **kw):
                if self_p.name == "vanishing.txt":
                    raise FileNotFoundError(errno.ENOENT, "Vanished mid-scan", str(self_p))
                return orig_lstat(self_p, *a, **kw)

            with patch.object(Path, "lstat", flaky_lstat):
                listed_after_vanish = workspace_files(ws, "list", {"path": ".", "hidden": False})
            self.assertNotIn("vanishing.txt", [e["name"] for e in listed_after_vanish["entries"]])
            vanishing.unlink()

            # shared-list and inventory survive transient OSError on DirEntry.stat
            (ws / "vanish_inv.txt").write_text("bye", encoding="utf-8")
            orig_scandir = wf_mod.os.scandir

            class FlakyEntry:
                def __init__(self, inner):
                    self._inner = inner
                    self.name = inner.name
                    self.path = inner.path

                def is_symlink(self):
                    return self._inner.is_symlink()

                def is_dir(self, *a, **kw):
                    return self._inner.is_dir(*a, **kw)

                def is_file(self, *a, **kw):
                    return self._inner.is_file(*a, **kw)

                def stat(self, *a, **kw):
                    if self.name == "vanish_inv.txt":
                        raise FileNotFoundError(errno.ENOENT, "Vanished during stat", self.path)
                    return self._inner.stat(*a, **kw)

            def wrapped_scandir(folder):
                return [FlakyEntry(e) for e in orig_scandir(folder)]

            with patch("workspace_files.os.scandir", side_effect=wrapped_scandir):
                shared = workspace_files(ws, "shared-list", {})
                self.assertIn("keep.txt", [e["path"] for e in shared["entries"]])
                workspace_files(ws, "inventory", {"refresh": True})
                deadline = time.monotonic() + 5.0
                inv = {"indexing": True}
                while inv.get("indexing") and time.monotonic() < deadline:
                    time.sleep(0.03)
                    inv = workspace_files(ws, "inventory", {})
                self.assertFalse(inv["indexing"])
                self.assertEqual(inv["errors"], [])
                self.assertIn("keep.txt", [e["path"] for e in inv["entries"]])
            (ws / "vanish_inv.txt").unlink()

            # directory-apply rollback loop continues rolling back earlier items even if one rollback step fails
            dir_a, dir_b = ws / "目录A", ws / "目录B"
            dir_a.mkdir(); dir_b.mkdir()
            (dir_a / "a.txt").write_text("a", encoding="utf-8")
            (dir_b / "b.txt").write_text("b", encoding="utf-8")
            st_a, st_b = dir_a.lstat(), dir_b.lstat()

            real_remove_link = sys.modules["workspace_transfer"]._remove_dir_link
            calls = {"n": 0}

            def flaky_remove_link(p):
                calls["n"] += 1
                if calls["n"] == 1:
                    raise OSError(errno.EACCES, "Simulated rollback unlink error on dir_b")
                return real_remove_link(p)

            with patch("workspace_transfer._remove_dir_link", side_effect=flaky_remove_link):
                with self.assertRaisesRegex(ValueError, "Invalid directory migration target"):
                    workspace_files(ws, "directory-apply", {
                        "plan": {
                            "root": str(ws),
                            "renames": [
                                {"from": str(dir_a), "to": str(ws / "dir-a"), "inode": st_a.st_ino, "device": st_a.st_dev},
                                {"from": str(dir_b), "to": str(ws / "dir-b"), "inode": st_b.st_ino, "device": st_b.st_dev},
                                {"from": str(ws / "keep.txt"), "to": str(ws / "BAD_UPPER"), "inode": 0, "device": 0},
                            ],
                        },
                    })
            # Even though dir_b rollback raised EACCES, dir_a was still rolled back cleanly!
            self.assertTrue(dir_a.is_dir() and not dir_a.is_symlink())
            self.assertEqual((dir_a / "a.txt").read_text(encoding="utf-8"), "a")
            self.assertFalse((ws / "dir-a").exists())


if __name__ == "__main__":
    unittest.main()
