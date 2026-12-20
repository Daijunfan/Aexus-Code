"""Round 8 Seat 02 regression tests: R8-MIG-01 Windows drive-relative & UNC tar escape guards in migration_stream.do_unpack."""
import base64
import io
import json
import ntpath
from pathlib import Path, PureWindowsPath
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import migration_stream


def _b64url_json(obj):
    raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _build_tar_bytes(entries):
    """Build an uncompressed tar stream from (name, kind, payload_or_linktarget) tuples."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w|") as tar:
        for name, kind, payload in entries:
            ti = tarfile.TarInfo(name=name)
            ti.mtime = 1700000000
            if kind == "D":
                ti.type = tarfile.DIRTYPE
                ti.mode = 0o755
                tar.addfile(ti)
            elif kind == "L":
                ti.type = tarfile.SYMTYPE
                ti.mode = 0o777
                ti.linkname = str(payload)
                tar.addfile(ti)
            else:
                raw = payload.encode("utf-8") if isinstance(payload, str) else bytes(payload)
                ti.type = tarfile.REGTYPE
                ti.mode = 0o644
                ti.size = len(raw)
                tar.addfile(ti, io.BytesIO(raw))
    return buf.getvalue()


def _run_local_unpack_cli(stage_dir, tar_bytes, strict_links=False):
    arg = _b64url_json({"stageDir": str(stage_dir), "strictLinks": strict_links})
    return subprocess.run(
        [sys.executable, str(ROOT / "migration_stream.py"), "local-unpack", arg],
        input=tar_bytes,
        capture_output=True,
        timeout=15,
    )


def _run_compacted_remote_unpack(stage_dir, tar_bytes, strict_links=False):
    """Execute the exact compacted remote worker code sent over SSH by _build_remote_cmd."""
    cfg = {"op": "unpack", "stageDir": str(stage_dir), "strictLinks": strict_links}
    raw_source = migration_stream._worker_source_for_op("unpack").replace(
        "__CFG_JSON__", repr(json.dumps(cfg))
    )
    compacted = migration_stream._compact_worker_code(raw_source)
    return subprocess.run(
        [sys.executable, "-c", compacted],
        input=tar_bytes,
        capture_output=True,
        timeout=15,
    )


class MigrationDriveEscapeTest(unittest.TestCase):
    def test_rejects_windows_drive_unc_backslash_and_traversal_entries_on_posix_and_compacted_worker(self):
        malicious_names = [
            "C:evil.txt",
            "d:evil.txt",
            "./C:evil.txt",
            "D:/abs.txt",
            "C:/Windows/System32/evil.dll",
            "\\\\server\\share\\x",
            "//server/share/x",
            "\\leading_backslash.txt",
            "a\\..\\..\\evil",
            "sub\\nested.txt",
            "sub/D:evil/file.txt",
            "foo:bar/baz.txt",
            "../outside.txt",
            "./../outside.txt",
            "a/../../outside.txt",
            "/etc/passwd",
            ".//etc/passwd",
            "a//empty_segment.txt",
            "a/./dot_segment.txt",
        ]

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            canary = base / "canary.txt"
            canary.write_text("UNTOUCHED", encoding="utf-8")

            for idx, bad_name in enumerate(malicious_names):
                tar_bytes = _build_tar_bytes([(bad_name, "F", "MALICIOUS_PAYLOAD")])

                stage_cli = base / f"stage_cli_{idx}"
                res_cli = _run_local_unpack_cli(stage_cli, tar_bytes)
                self.assertNotEqual(
                    res_cli.returncode,
                    0,
                    f"local-unpack unexpectedly accepted malicious entry {bad_name!r}",
                )
                err_cli = res_cli.stderr.decode("utf-8", errors="replace")
                self.assertIn("escapes stage directory", err_cli, f"Unexpected stderr for {bad_name!r}: {err_cli}")
                self.assertEqual(list(stage_cli.iterdir()), [], f"Stage must remain empty for {bad_name!r}")

                stage_remote = base / f"stage_remote_{idx}"
                res_remote = _run_compacted_remote_unpack(stage_remote, tar_bytes)
                self.assertNotEqual(
                    res_remote.returncode,
                    0,
                    f"compacted remote unpack unexpectedly accepted {bad_name!r}",
                )
                err_remote = res_remote.stderr.decode("utf-8", errors="replace")
                self.assertIn("escapes stage directory", err_remote)
                self.assertEqual(list(stage_remote.iterdir()), [])

            # Ensure zero unexpected files were created outside stage directories
            self.assertEqual(canary.read_text(encoding="utf-8"), "UNTOUCHED")
            unexpected = [
                p.name
                for p in base.iterdir()
                if p.name != "canary.txt" and not p.name.startswith(("stage_cli_", "stage_remote_"))
            ]
            self.assertEqual(unexpected, [])

    def test_mocked_windows_ntpath_and_purewindowspath_semantics_block_drive_escapes(self):
        """Simulate Windows Path / os.path=ntpath semantics where PureWindowsPath('C:/stage') / 'D:evil.txt' drops stage."""
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            escape_sink = base / "win_drive_escape_sink"
            escape_sink.mkdir()

            # Verify our understanding of PureWindowsPath hazard first:
            win_base = PureWindowsPath("C:/Users/tester/stage")
            self.assertEqual(str(win_base / "D:evil.txt"), "D:evil.txt")
            self.assertEqual(str(win_base / "D:/abs.txt"), "D:\\abs.txt")
            self.assertFalse(ntpath.isabs("C:evil.txt"))

            harness = r"""
import io, json, ntpath, os, pathlib, sys
sys.path.insert(0, sys.argv[1])
import migration_stream

real_base = pathlib.Path(sys.argv[2]).resolve()
sink_dir = pathlib.Path(sys.argv[3]).resolve()
case_name = sys.argv[4]
stage_real = real_base / "win_stage"

class MockWinPath:
    """ + '"""Proxy Path using PureWindowsPath join/parts rules mapped onto a real temp sandbox."""' + r"""
    def __init__(self, win_p, real_p):
        self._win = pathlib.PureWindowsPath(win_p)
        self._real = pathlib.Path(real_p)

    @classmethod
    def from_raw(cls, raw):
        if isinstance(raw, MockWinPath):
            return raw
        s = str(raw)
        if s == str(stage_real) or s == "C:\\stage":
            return cls("C:\\stage", stage_real)
        w = pathlib.PureWindowsPath(s)
        return cls(w, sink_dir / w.name if w.name else sink_dir)

    @property
    def parts(self):
        return self._win.parts

    @property
    def parent(self):
        return MockWinPath(self._win.parent, self._real.parent)

    @property
    def name(self):
        return self._win.name

    def __truediv__(self, other):
        joined_win = self._win / str(other)
        # If Windows drive/root jump occurred, map to sink_dir so any unguarded write would be caught!
        try:
            rel = joined_win.relative_to(pathlib.PureWindowsPath("C:\\stage"))
            mapped_real = stage_real.joinpath(*rel.parts)
        except ValueError:
            mapped_real = sink_dir / (joined_win.name or "escaped_out")
        return MockWinPath(joined_win, mapped_real)

    def resolve(self, strict=False):
        try:
            rel = self._win.relative_to(pathlib.PureWindowsPath("C:\\stage"))
            return MockWinPath(self._win, stage_real.resolve().joinpath(*rel.parts))
        except ValueError:
            return MockWinPath(self._win, self._real.resolve())

    def relative_to(self, other):
        other_win = other._win if isinstance(other, MockWinPath) else pathlib.PureWindowsPath(str(other))
        return self._win.relative_to(other_win)

    def exists(self):
        return self._real.exists()

    def is_symlink(self):
        return self._real.is_symlink()

    def mkdir(self, parents=False, exist_ok=False):
        return self._real.mkdir(parents=parents, exist_ok=exist_ok)

    def open(self, mode="rb"):
        return self._real.open(mode)

    def __eq__(self, other):
        return isinstance(other, MockWinPath) and ntpath.normcase(str(self._win)) == ntpath.normcase(str(other._win))

    def __str__(self):
        return str(self._win)

cfg = {"op": "unpack", "stageDir": "C:\\stage", "strictLinks": False}
src = migration_stream._worker_source_for_op("unpack").replace("__CFG_JSON__", repr(json.dumps(cfg)))
ns = {"__name__": "_win_unpack_test"}
# Compile only definitions, then patch os.name / os.path / Path in worker namespace before calling do_unpack
defs_only = migration_stream.REMOTE_WORKER_HEADER.replace("__CFG_JSON__", repr(json.dumps(cfg))) + migration_stream.REMOTE_WORKER_EXCLUDE_SYMLINK + migration_stream.REMOTE_WORKER_OPS["unpack"]
exec(compile(defs_only, "<win_unpack>", "exec"), ns)
ns["Path"] = MockWinPath.from_raw
ns["os"] = type("WinOs", (), {
    "name": "nt",
    "path": ntpath,
    "utime": lambda *a, **k: None,
    "chmod": lambda *a, **k: None,
    "symlink": os.symlink,
    "readlink": os.readlink,
})()
ns["do_unpack"]()
"""
            win_vectors = [
                "C:evil.txt",
                "D:evil.txt",
                "D:/abs.txt",
                "\\\\server\\share\\x",
                "a\\..\\..\\evil",
                "sub/file:ads_stream.txt",
                "sub/D:evil/nested.txt",
            ]
            for vec in win_vectors:
                stage_real = base / "win_stage"
                if stage_real.exists():
                    for child in sorted(stage_real.rglob("*"), reverse=True):
                        if child.is_file() or child.is_symlink():
                            child.unlink()
                        elif child.is_dir():
                            child.rmdir()
                    stage_real.rmdir()
                tar_bytes = _build_tar_bytes([(vec, "F", "WIN_ESCAPE")])
                proc = subprocess.run(
                    [sys.executable, "-c", harness, str(ROOT), str(base), str(escape_sink), vec],
                    input=tar_bytes,
                    capture_output=True,
                    timeout=15,
                )
                self.assertNotEqual(proc.returncode, 0, f"Mocked Windows unpack accepted {vec!r}")
                self.assertIn(
                    "Tar entry escapes stage directory",
                    proc.stderr.decode("utf-8", errors="replace"),
                )
                self.assertEqual(list(escape_sink.iterdir()), [], f"Escape sink touched for {vec!r}")

            # Verify valid nested relative archive succeeds under the exact same mocked Windows semantics!
            stage_real = base / "win_stage"
            if stage_real.exists():
                stage_real.rmdir()
            valid_tar = _build_tar_bytes([
                (".", "D", None),
                ("./", "D", None),
                ("docs/", "D", None),
                ("./docs/sub/", "D", None),
                ("README.md", "F", "# Hello Windows\n"),
                ("./docs/sub/notes.txt", "F", "nested payload"),
            ])
            proc_ok = subprocess.run(
                [sys.executable, "-c", harness, str(ROOT), str(base), str(escape_sink), "valid"],
                input=valid_tar,
                capture_output=True,
                timeout=15,
            )
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr.decode("utf-8", errors="replace"))
            self.assertEqual((stage_real / "README.md").read_text(encoding="utf-8"), "# Hello Windows\n")
            self.assertEqual((stage_real / "docs" / "sub" / "notes.txt").read_text(encoding="utf-8"), "nested payload")
            self.assertEqual(list(escape_sink.iterdir()), [])

    def test_valid_nested_entries_symlinks_and_duplicate_symlink_overwrite_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            stage_ok = base / "stage_ok"
            valid_tar = _build_tar_bytes([
                (".", "D", None),
                ("./", "D", None),
                ("nested", "D", None),
                ("nested/deep/", "D", None),
                ("nested/deep/data.json", "F", '{"ok":true}'),
                ("./top.txt", "F", "top-level"),
                ("logs/2026-12-19T12:00:00Z.log", "F", "iso-timestamp-colon-in-child"),
                ("nested/alias.json", "L", "deep/data.json"),
            ])
            res_ok = _run_compacted_remote_unpack(stage_ok, valid_tar, strict_links=False)
            self.assertEqual(res_ok.returncode, 0, res_ok.stderr.decode("utf-8", errors="replace"))
            self.assertEqual((stage_ok / "top.txt").read_text(encoding="utf-8"), "top-level")
            self.assertEqual((stage_ok / "nested" / "deep" / "data.json").read_text(encoding="utf-8"), '{"ok":true}')
            self.assertEqual(
                (stage_ok / "logs" / "2026-12-19T12:00:00Z.log").read_text(encoding="utf-8"),
                "iso-timestamp-colon-in-child",
            )
            self.assertTrue((stage_ok / "nested" / "alias.json").is_symlink())
            self.assertEqual((stage_ok / "nested" / "alias.json").read_text(encoding="utf-8"), '{"ok":true}')

            stderr_lines = [
                json.loads(line)
                for line in res_ok.stderr.decode("utf-8").splitlines()
                if line.strip()
            ]
            manifests = [m for m in stderr_lines if m.get("type") == "manifest"]
            self.assertEqual(len(manifests), 1)
            self.assertEqual(manifests[0]["files"], 3)

            # Verify symlink overwrite / traversal in same tar stream is rejected
            stage_sym_overwrite = base / "stage_sym_overwrite"
            sym_overwrite_tar = _build_tar_bytes([
                ("real.txt", "F", "ORIGINAL"),
                (" flip.txt".strip(), "L", "real.txt"),
                ("flip.txt", "F", "OVERWRITTEN_THROUGH_SYMLINK"),
            ])
            res_sym = _run_compacted_remote_unpack(stage_sym_overwrite, sym_overwrite_tar, strict_links=False)
            self.assertNotEqual(res_sym.returncode, 0)
            self.assertIn("Refusing to traverse symlink", res_sym.stderr.decode("utf-8", errors="replace"))
            self.assertEqual((stage_sym_overwrite / "real.txt").read_text(encoding="utf-8"), "ORIGINAL")

            # Also verify in-memory TarInfo with embedded NUL byte is rejected cleanly
            stage_nul = base / "stage_nul"
            cfg = {"op": "unpack", "stageDir": str(stage_nul), "strictLinks": False}
            defs = (
                migration_stream.REMOTE_WORKER_HEADER.replace("__CFG_JSON__", repr(json.dumps(cfg)))
                + migration_stream.REMOTE_WORKER_EXCLUDE_SYMLINK
                + migration_stream.REMOTE_WORKER_OPS["unpack"]
            )
            ns = {"__name__": "_nul_unpack_test"}
            exec(compile(defs, "<nul_unpack>", "exec"), ns)

            class _FakeNulTar:
                def __enter__(self):
                    ti = tarfile.TarInfo(name="nul\x00byte.txt")
                    ti.type = tarfile.REGTYPE
                    ti.size = 1
                    return [ti]

                def __exit__(self, *args):
                    return False

            ns["tarfile"] = type("FakeTarMod", (), {"open": staticmethod(lambda **kw: _FakeNulTar())})
            with self.assertRaisesRegex(ValueError, "Tar entry escapes stage directory"):
                ns["do_unpack"]()
            self.assertEqual(list(stage_nul.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
