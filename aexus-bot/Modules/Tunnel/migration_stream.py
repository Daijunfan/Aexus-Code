"""Streaming cross-host directory migration helper over existing SSH Tunnel config.

Subcommands:
  local-pack     <b64config>     -> streams tar to stdout, JSON progress/manifest to stderr
  local-unpack   <b64config>     <- reads tar from stdin, JSON progress/manifest to stderr
  remote-pack    <b64config>     -> runs packer on SSH host, streams tar to stdout, JSON lines to stderr
  remote-unpack  <b64config>     <- runs unpacker on SSH host, reads tar from stdin, JSON lines to stderr
  remote-scan    --config-stdin  -> JSON inventory + free bytes on stdout
  remote-promote --config-stdin  -> atomic rename/merge stage -> target on SSH host
  remote-cleanup --config-stdin  -> guarded recursive removal on SSH host
  remote-statfs  --config-stdin  -> JSON stat/free-space check on SSH host
"""
import sys

# Runtime imports must not change a signed application bundle.
sys.dont_write_bytecode = True

import base64
import json
from pathlib import Path
import shlex
import subprocess
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent))
import commands
import transport

REMOTE_WORKER_HEADER = r"""
import hashlib, io, json, ntpath, os, re, shutil, stat, sys, tarfile, time
from pathlib import Path

def _ensure_utf8_stderr():
    if hasattr(sys.stderr, "reconfigure"):
        try:
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

CFG = json.loads(__CFG_JSON__)
OP = CFG["op"]
"""

REMOTE_WORKER_EXCLUDE_SYMLINK = r"""
def is_excluded(rel_parts, preserve_trash):
    for i, part in enumerate(rel_parts):
        low = part.lower()
        if low in (".margin-reader", ".aexus-channel"):
            return True
        if low.startswith((".agents-transfer-", ".aexus-migrate-", ".aexus-channel-migrate-", ".aexus-bot-tmp-")):
            return True
        if low == ".aexus-bot":
            if not preserve_trash:
                return True
            if i + 1 < len(rel_parts):
                nxt = rel_parts[i + 1].lower()
                if nxt == "trash":
                    return False
                if nxt == "employees":
                    return True
            return False
    return False

def safe_internal_symlink(root_resolved, link_path, link_target=None, require_target_exists=True):
    try:
        root_real = Path(root_resolved).resolve(strict=True)
        lp = Path(link_path)
        target_str = os.readlink(lp) if link_target is None else str(link_target)
        if not target_str or os.path.isabs(target_str):
            return False
        if re.match(r"^[A-Za-z]:", target_str) or target_str.startswith(("\\\\", "//")):
            return False
        parent_real = lp.parent.resolve(strict=True)
        parent_real.relative_to(root_real)
        Path(os.path.normpath(str(parent_real / target_str))).relative_to(root_real)
        (parent_real / target_str).resolve(strict=require_target_exists).relative_to(root_real)
        return True
    except Exception:
        return False

def manifest_digest(lines):
    lines.sort()
    h = hashlib.sha256()
    for line in lines:
        h.update(line.encode("utf-8"))
    return h.hexdigest()

def emit_stderr(obj):
    _ensure_utf8_stderr()
    sys.stderr.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stderr.flush()
"""

REMOTE_WORKER_PROTECT = r"""
def is_protected_or_ancestor(candidate, protected_paths, windows=None):
    is_win = (os.name == "nt") if windows is None else bool(windows)
    cand_raw = str(candidate)
    cand_drive = bool(re.match(r"^[A-Za-z]:[\\/]", cand_raw)) or cand_raw.startswith("\\\\")
    cand_res = None if (is_win and os.name != "nt" and cand_drive) else Path(candidate).resolve()
    for raw_p in protected_paths or ():
        if not raw_p:
            continue
        p_str = str(raw_p)
        p_drive = bool(re.match(r"^[A-Za-z]:[\\/]", p_str)) or p_str.startswith("\\\\")
        if is_win:
            if os.name != "nt" and (cand_drive or p_drive):
                c_norm = ntpath.normcase(ntpath.normpath(cand_raw)).rstrip("\\")
                p_norm = ntpath.normcase(ntpath.normpath(p_str)).rstrip("\\")
            else:
                c_base = cand_res if cand_res is not None else Path(candidate).resolve()
                p_base = Path(raw_p).resolve()
                c_norm = ntpath.normcase(ntpath.normpath(str(c_base))).rstrip("\\")
                p_norm = ntpath.normcase(ntpath.normpath(str(p_base))).rstrip("\\")
            if p_norm == c_norm or p_norm.startswith(c_norm + "\\"):
                return True
        else:
            c_base = cand_res if cand_res is not None else Path(candidate).resolve()
            p_base = Path(raw_p).resolve()
            if p_base == c_base or c_base in p_base.parents:
                return True
    return False

def clean_tmp_dirs(folder):
    if not folder.exists() or folder.is_symlink() or not folder.is_dir():
        return
    for entry in list(os.scandir(folder)):
        if not entry.is_symlink() and entry.name.lower().startswith(".aexus-bot-tmp-") and entry.is_dir(follow_symlinks=False):
            shutil.rmtree(entry.path, ignore_errors=True)
"""

REMOTE_WORKER_COMMON = REMOTE_WORKER_HEADER + REMOTE_WORKER_EXCLUDE_SYMLINK + REMOTE_WORKER_PROTECT

REMOTE_WORKER_OPS = {
    "scan": r"""
def scan_dir(root_path, preserve_trash, strict_links):
    root = Path(root_path)
    if not root.exists():
        return {"exists": False, "isDir": False, "files": 0, "bytes": 0, "symlinks": 0, "dirs": 0}
    if root.is_symlink() or not root.is_dir():
        raise ValueError("Source path is not a physical directory: " + str(root))
    resolved_root = root.resolve()
    files = total_bytes = symlinks = dirs = 0
    stack = [resolved_root]
    while stack:
        cur = stack.pop()
        for entry in os.scandir(cur):
            full = Path(entry.path)
            rel_parts = full.relative_to(resolved_root).parts
            if is_excluded(rel_parts, preserve_trash):
                continue
            if entry.is_symlink():
                target = os.readlink(entry.path)
                if strict_links or not safe_internal_symlink(resolved_root, full, target, True):
                    if strict_links:
                        raise ValueError("Shared files cannot contain symbolic links: " + "/".join(rel_parts))
                    continue
                symlinks += 1
            elif entry.is_dir(follow_symlinks=False):
                dirs += 1; stack.append(full)
            elif entry.is_file(follow_symlinks=False):
                st = entry.stat(follow_symlinks=False)
                files += 1; total_bytes += st.st_size
    return {"exists": True, "isDir": True, "files": files, "bytes": total_bytes, "symlinks": symlinks, "dirs": dirs}
""",
    "pack": r"""
def do_pack():
    root = Path(CFG["directory"])
    preserve_trash = bool(CFG.get("preserveTrash", False))
    strict_links = bool(CFG.get("strictLinks", False))
    if not root.exists() or root.is_symlink() or not root.is_dir():
        raise ValueError("Source directory does not exist: " + str(root))
    resolved_root = root.resolve()
    entries, link_entries = [], []
    total_files = total_bytes = 0
    def walk(folder):
        nonlocal total_files, total_bytes
        for entry in sorted(os.scandir(folder), key=lambda e: e.name):
            full = Path(entry.path)
            rel_parts = full.relative_to(resolved_root).parts
            if is_excluded(rel_parts, preserve_trash):
                continue
            rel = "/".join(rel_parts)
            if entry.is_symlink():
                link_target = os.readlink(entry.path)
                if strict_links:
                    raise ValueError("Shared files cannot follow symbolic links: " + rel)
                if not safe_internal_symlink(resolved_root, full, link_target, True):
                    continue
                link_entries.append(("L", rel, full, link_target, 0))
            elif entry.is_dir(follow_symlinks=False):
                entries.append(("D", rel, full, None, 0)); walk(full)
            elif entry.is_file(follow_symlinks=False):
                st = entry.stat(follow_symlinks=False)
                total_files += 1; total_bytes += st.st_size
                entries.append(("F", rel, full, None, st.st_size))
    walk(resolved_root)
    entries.extend(link_entries)
    emit_stderr({"type": "scan", "files": total_files, "bytes": total_bytes})
    manifest_lines, files_done, bytes_done, last_emit = [], 0, 0, 0.0
    out_buf = sys.stdout.buffer
    with tarfile.open(fileobj=out_buf, mode="w|") as tar:
        for kind, rel, full, link_target, size in entries:
            st = full.lstat()
            ti = tarfile.TarInfo(name=rel)
            ti.mtime = int(st.st_mtime)
            ti.mode = stat.S_IMODE(st.st_mode)
            if kind == "D":
                ti.type = tarfile.DIRTYPE; tar.addfile(ti); manifest_lines.append(f"D\t{rel}\n")
            elif kind == "L":
                ti.type = tarfile.SYMTYPE; ti.linkname = link_target; tar.addfile(ti); manifest_lines.append(f"L\t{rel}\t{link_target}\n")
            else:
                ti.type = tarfile.REGTYPE; ti.size = size; h = hashlib.sha256()
                class HashingReader(io.RawIOBase):
                    def __init__(self, f): self._f = f
                    def readable(self): return True
                    def read(self, n=-1):
                        nonlocal bytes_done, last_emit
                        chunk = self._f.read(n)
                        if chunk:
                            h.update(chunk); bytes_done += len(chunk)
                            now = time.monotonic()
                            if now - last_emit >= 0.2:
                                last_emit = now
                                emit_stderr({"type": "progress", "filesDone": files_done, "filesTotal": total_files, "bytesDone": bytes_done, "bytesTotal": total_bytes, "currentFile": rel})
                        return chunk
                with full.open("rb") as fh:
                    tar.addfile(ti, HashingReader(fh))
                files_done += 1
                manifest_lines.append(f"F\t{rel}\t{size}\t{h.hexdigest()}\n")
                now = time.monotonic()
                if now - last_emit >= 0.2 or files_done == total_files:
                    last_emit = now
                    emit_stderr({"type": "progress", "filesDone": files_done, "filesTotal": total_files, "bytesDone": bytes_done, "bytesTotal": total_bytes, "currentFile": rel})
    out_buf.flush()
    emit_stderr({"type": "manifest", "files": files_done, "bytes": bytes_done, "digest": manifest_digest(manifest_lines)})
""",
    "unpack": r"""
def do_unpack():
    stage = Path(CFG["stageDir"])
    strict_links = bool(CFG.get("strictLinks", False))
    if stage.exists() or stage.is_symlink():
        raise ValueError("Staging directory already exists: " + str(stage))
    stage.mkdir(parents=True, exist_ok=False)
    resolved_stage = stage.resolve()
    manifest_lines, unpacked_symlinks = [], []
    files_done, bytes_done, last_emit = 0, 0, 0.0
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|") as tar:
        for member in tar:
            raw_name = member.name
            if "\x00" in raw_name or "\\" in raw_name or ntpath.splitdrive(raw_name)[0] or os.path.isabs(raw_name):
                raise ValueError("Tar entry escapes stage directory: " + raw_name)
            while raw_name.startswith("./"):
                raw_name = raw_name[2:]
            if not raw_name or raw_name == ".":
                continue
            if raw_name.startswith("/") or ntpath.splitdrive(raw_name)[0] or os.path.isabs(raw_name):
                raise ValueError("Tar entry escapes stage directory: " + member.name)
            parts = raw_name.rstrip("/").split("/")
            if ":" in parts[0] or any(p in ("", ".", "..") or bool(ntpath.splitdrive(p)[0]) or (os.name == "nt" and ":" in p) for p in parts):
                raise ValueError("Tar entry escapes stage directory: " + member.name)
            rel = "/".join(parts)
            dest = resolved_stage / rel
            cur = resolved_stage
            for p in parts[:-1]:
                cur = cur / p
                if cur.is_symlink():
                    raise ValueError("Refusing to traverse symlink during unpack: " + rel)
            if dest.is_symlink():
                raise ValueError("Refusing to traverse symlink during unpack: " + rel)
            try:
                inside = os.path.normcase(os.path.commonpath([str(resolved_stage), str(dest.resolve())])) == os.path.normcase(str(resolved_stage))
            except ValueError:
                inside = False
            if not inside:
                raise ValueError("Tar entry escapes stage directory: " + member.name)
            if member.isdir():
                dest.mkdir(parents=True, exist_ok=True); manifest_lines.append(f"D\t{rel}\n")
            elif member.issym():
                if strict_links:
                    raise ValueError("Shared files cannot contain symbolic links: " + rel)
                link_target = member.linkname
                dest.parent.mkdir(parents=True, exist_ok=True)
                if not safe_internal_symlink(resolved_stage, dest, link_target, False):
                    raise ValueError("Symlink escapes staging directory: " + rel)
                try:
                    os.symlink(link_target, dest)
                    unpacked_symlinks.append((rel, dest, link_target))
                except OSError as err:
                    if getattr(err, "winerror", None) == 1314:
                        emit_stderr({"type": "warning", "code": "WIN_SYMLINK_PRIVILEGE", "path": rel, "warning": "Skipped symbolic link without Windows privilege (WinError 1314): " + rel})
                    else:
                        raise
                manifest_lines.append(f"L\t{rel}\t{link_target}\n")
            elif member.isreg():
                dest.parent.mkdir(parents=True, exist_ok=True)
                h, src, written = hashlib.sha256(), tar.extractfile(member), 0
                with dest.open("wb") as out:
                    if src is not None:
                        for chunk in iter(lambda: src.read(262144), b""):
                            out.write(chunk); h.update(chunk); written += len(chunk); bytes_done += len(chunk)
                            now = time.monotonic()
                            if now - last_emit >= 0.2:
                                last_emit = now
                                emit_stderr({"type": "progress", "filesDone": files_done, "bytesDone": bytes_done, "currentFile": rel})
                if os.name != "nt":
                    os.chmod(dest, ((member.mode & 0o777) or 0o644) | 0o600)
                try:
                    os.utime(dest, (member.mtime, member.mtime))
                except OSError:
                    pass
                files_done += 1
                manifest_lines.append(f"F\t{rel}\t{written}\t{h.hexdigest()}\n")
    for rel, dest, link_target in unpacked_symlinks:
        if not safe_internal_symlink(resolved_stage, dest, link_target, True):
            try:
                dest.unlink()
            except OSError:
                pass
            raise ValueError("Symlink escapes or dangles in staging directory: " + rel)
    emit_stderr({"type": "manifest", "files": files_done, "bytes": bytes_done, "digest": manifest_digest(manifest_lines)})
""",
    "promote": r"""
def do_promote():
    stage, target, mode = Path(CFG["stageDir"]), Path(CFG["targetDir"]), CFG.get("mode", "create")
    if not stage.exists() or not stage.is_dir() or stage.is_symlink():
        raise ValueError("Staging directory missing: " + str(stage))
    clean_tmp_dirs(stage)
    stage_entries = sorted(os.scandir(stage), key=lambda e: e.name)
    promoted_entries = []
    if mode == "create":
        if target.exists() or target.is_symlink():
            raise ValueError("Target directory already exists: " + str(target))
        target.parent.mkdir(parents=True, exist_ok=True)
        promoted_entries = [e.name for e in stage_entries]
        stage.rename(target)
    elif mode == "bind":
        if target.is_symlink():
            raise ValueError("Target directory cannot be a symlink")
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            promoted_entries = [e.name for e in stage_entries]
            stage.rename(target)
        else:
            if not target.is_dir():
                raise ValueError("Target is not a directory")
            raw_existing = list(os.scandir(target))
            if not raw_existing:
                backup_empty = target.parent / f".aexus-empty-bak-{os.getpid()}-{time.time_ns()}"
                swapped = False
                try:
                    target.rename(backup_empty); swapped = True
                except OSError:
                    swapped = False
                if swapped:
                    try:
                        stage.rename(target)
                    except BaseException:
                        try:
                            backup_empty.rename(target)
                        except OSError:
                            target.mkdir(parents=True, exist_ok=True)
                        raise
                    shutil.rmtree(backup_empty, ignore_errors=True)
                    promoted_entries = [e.name for e in stage_entries]
                else:
                    raw_existing = [None]
            if raw_existing:
                for entry in stage_entries:
                    dst = target / entry.name
                    if dst.exists() or dst.is_symlink():
                        if entry.name.lower() == ".aexus-bot" and entry.is_dir(follow_symlinks=False) and dst.is_dir() and not dst.is_symlink():
                            stage_trash, dst_trash = Path(entry.path) / "trash", dst / "trash"
                            if stage_trash.is_dir() and dst_trash.exists():
                                if dst_trash.is_symlink() or not dst_trash.is_dir():
                                    raise ValueError("Target folder already contains conflicting entry: " + entry.name)
                                for t_item in os.scandir(stage_trash):
                                    if (dst_trash / t_item.name).exists() or (dst_trash / t_item.name).is_symlink():
                                        raise ValueError("Target folder already contains conflicting entry: " + t_item.name)
                            continue
                        raise ValueError("Target folder already contains conflicting entry: " + entry.name)
                moved, created_dirs = [], []
                try:
                    for entry in stage_entries:
                        src, dst = Path(entry.path), target / entry.name
                        if dst.exists() and entry.name.lower() == ".aexus-bot":
                            stage_trash = src / "trash"
                            if stage_trash.is_dir() and not stage_trash.is_symlink():
                                dst_trash = dst / "trash"
                                if not dst_trash.exists():
                                    dst_trash.mkdir(parents=True, exist_ok=True); created_dirs.append(dst_trash)
                                for t_item in sorted(os.scandir(stage_trash), key=lambda e: e.name):
                                    t_src, t_dst = Path(t_item.path), dst_trash / t_item.name
                                    t_src.rename(t_dst); moved.append((t_src, t_dst))
                            continue
                        src.rename(dst); moved.append((src, dst)); promoted_entries.append(entry.name)
                    shutil.rmtree(stage, ignore_errors=True)
                except BaseException:
                    for src, dst in reversed(moved):
                        try:
                            src.parent.mkdir(parents=True, exist_ok=True); dst.rename(src)
                        except Exception:
                            pass
                    for cdir in reversed(created_dirs):
                        try:
                            cdir.rmdir()
                        except Exception:
                            pass
                    raise
    else:
        raise ValueError("Invalid promote mode: " + str(mode))
    return {"promoted": True, "path": str(target.resolve()), "promotedEntries": promoted_entries}
""",
    "cleanup": r"""
def do_cleanup():
    target, windows_mode = Path(CFG["directory"]), CFG.get("windows")
    if not target.exists() and not target.is_symlink():
        return {"removed": False, "path": str(target)}
    if target.is_symlink():
        raise ValueError("Refusing to remove symlink directory")
    resolved = target.resolve()
    if resolved == Path(resolved.anchor) or is_protected_or_ancestor(resolved, [Path.home().resolve()], windows=windows_mode):
        raise ValueError("Cannot remove root or home directory")
    if is_protected_or_ancestor(resolved, CFG.get("protectedPaths", []), windows=windows_mode):
        raise ValueError("Directory is protected by another active workspace")
    clean_tmp_dirs(resolved)
    shutil.rmtree(resolved)
    return {"removed": True, "path": str(resolved)}
""",
    "statfs": r"""
def do_statfs():
    target = Path(CFG["directory"])
    exists = target.exists()
    is_dir = target.is_dir() and not target.is_symlink() if exists else False
    empty = False
    if is_dir:
        try:
            empty = all(e.name.lower().startswith(".aexus-bot-tmp-") for e in os.scandir(target))
        except OSError:
            empty = False
    probe = target
    while not probe.exists() and probe.parent != probe:
        probe = probe.parent
    free_bytes = None
    try:
        free_bytes = shutil.disk_usage(probe).free
    except OSError:
        pass
    return {"exists": exists, "isDir": is_dir, "symlink": target.is_symlink(), "empty": empty, "freeBytes": free_bytes, "resolved": str(target.resolve()) if exists else str(target)}
""",
}

REMOTE_WORKER_MAIN = r"""
if __name__ == "__main__" or "__RUN_MIGRATION_OP__" in globals():
    try:
        if OP == "scan":
            print(json.dumps(scan_dir(CFG["directory"], bool(CFG.get("preserveTrash", False)), bool(CFG.get("strictLinks", False)))))
        elif OP == "pack":
            do_pack()
        elif OP == "unpack":
            do_unpack()
        elif OP == "promote":
            print(json.dumps(do_promote()))
        elif OP == "cleanup":
            print(json.dumps(do_cleanup()))
        elif OP == "statfs":
            print(json.dumps(do_statfs()))
        else:
            raise ValueError("Unknown migration operation: " + str(OP))
    except Exception as exc:
        _ensure_utf8_stderr()
        sys.stderr.write(json.dumps({"type": "error", "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.stderr.flush()
        sys.exit(1)
"""

REMOTE_WORKER_CODE = REMOTE_WORKER_COMMON + "".join(REMOTE_WORKER_OPS.values()) + REMOTE_WORKER_MAIN


def _load_worker_helpers():
    ns = {"__name__": "_migration_helpers"}
    code = REMOTE_WORKER_CODE.replace("__CFG_JSON__", repr(json.dumps({"op": "noop"})))
    exec(compile(code, "<migration_helpers>", "exec"), ns)
    return ns


_HELPERS = _load_worker_helpers()
is_excluded = _HELPERS["is_excluded"]
safe_internal_symlink = _HELPERS["safe_internal_symlink"]
is_protected_or_ancestor = _HELPERS["is_protected_or_ancestor"]
scan_dir = _HELPERS["scan_dir"]


def _invoke_worker_op(op_name, worker_cfg):
    ns = {"__name__": f"_migration_{op_name}"}
    cfg = dict(worker_cfg, op=op_name)
    source = (REMOTE_WORKER_COMMON + REMOTE_WORKER_OPS[op_name]).replace("__CFG_JSON__", repr(json.dumps(cfg)))
    exec(compile(source, f"<migration_{op_name}>", "exec"), ns)
    return ns[f"do_{op_name}"]()


def do_promote(worker_cfg):
    return _invoke_worker_op("promote", worker_cfg)


def do_cleanup(worker_cfg):
    return _invoke_worker_op("cleanup", worker_cfg)


def do_statfs(worker_cfg):
    return _invoke_worker_op("statfs", worker_cfg)


def _compact_worker_code(code):
    lines = []
    for raw in code.splitlines():
        stripped = raw.lstrip(" ")
        if not stripped or stripped.startswith("#"):
            continue
        lead = len(raw) - len(stripped)
        lines.append((" " * ((lead // 4) + (1 if lead % 4 else 0))) + stripped)
    return "\n".join(lines)


def _worker_source_for_op(op):
    if op in ("scan", "pack", "unpack"):
        common = REMOTE_WORKER_HEADER + REMOTE_WORKER_EXCLUDE_SYMLINK
        call_line = {
            "scan": 'print(json.dumps(scan_dir(CFG["directory"], bool(CFG.get("preserveTrash", False)), bool(CFG.get("strictLinks", False)))))',
            "pack": "do_pack()",
            "unpack": "do_unpack()",
        }[op]
    elif op in ("promote", "cleanup"):
        common = REMOTE_WORKER_HEADER + REMOTE_WORKER_PROTECT
        call_line = "print(json.dumps(do_promote()))" if op == "promote" else "print(json.dumps(do_cleanup()))"
    elif op == "statfs":
        common = REMOTE_WORKER_HEADER
        call_line = "print(json.dumps(do_statfs()))"
    else:
        return REMOTE_WORKER_CODE
    runner = (
        '\ntry:\n    ' + call_line +
        '\nexcept Exception as exc:\n    _ensure_utf8_stderr();sys.stderr.write(json.dumps({"type":"error","error":str(exc)},ensure_ascii=False)+"\\n");sys.stderr.flush();sys.exit(1)\n'
    )
    return common + REMOTE_WORKER_OPS[op] + runner


def _build_remote_cmd(config, worker_cfg):
    op = worker_cfg.get("op")
    raw_source = _worker_source_for_op(op).replace("__CFG_JSON__", repr(json.dumps(worker_cfg)))
    payload = _compact_worker_code(raw_source)
    compressed = base64.b64encode(zlib.compress(payload.encode("utf-8"), 9)).decode("ascii")
    bootstrap = (
        "import base64,zlib;"
        f"exec(zlib.decompress(base64.b64decode({compressed!r})).decode('utf-8'),{{'__name__':'__main__'}})"
    )
    python_bin = config.get("python") or ("python" if config["os"] == "windows" else "python3")
    if config["os"] == "windows":
        quote = lambda s: "'" + s.replace("'", "''") + "'"
        script = f"& {quote(python_bin)} -c {quote(bootstrap)}; exit $LASTEXITCODE"
        encoded = base64.b64encode(script.encode("utf-16le")).decode()
        return transport.ssh_args(config) + ["powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded]
    return transport.ssh_args(config) + [shlex.join([python_bin, "-c", bootstrap])]


def _run_local_worker(worker_cfg):
    code = REMOTE_WORKER_CODE.replace("__CFG_JSON__", repr(json.dumps(worker_cfg)))
    exec(compile(code, "<migration_worker>", "exec"), {"__name__": "__main__", "__RUN_MIGRATION_OP__": True})


def _load_b64_arg(arg):
    padding = "=" * (-len(arg) % 4)
    return json.loads(base64.urlsafe_b64decode(arg + padding).decode("utf-8"))


def _reconfigure_stderr_utf8():
    if hasattr(sys.stderr, "reconfigure"):
        try:
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def main():
    _reconfigure_stderr_utf8()
    if len(sys.argv) < 2:
        raise ValueError("Missing migration_stream subcommand")
    cmd = sys.argv[1]
    if cmd in ("local-pack", "local-unpack"):
        cfg = _load_b64_arg(sys.argv[2])
        cfg["op"] = "pack" if cmd == "local-pack" else "unpack"
        _run_local_worker(cfg)
        return 0
    if cmd in ("remote-pack", "remote-unpack"):
        req = _load_b64_arg(sys.argv[2])
        ssh_cfg = commands.target(req["target"])
        worker_cfg = dict(req["worker"], op="pack" if cmd == "remote-pack" else "unpack")
        proc = subprocess.Popen(_build_remote_cmd(ssh_cfg, worker_cfg), env=transport.ssh_env(ssh_cfg))
        try:
            return proc.wait()
        except KeyboardInterrupt:
            proc.terminate()
            return proc.wait()
    if cmd in ("remote-scan", "remote-promote", "remote-cleanup", "remote-statfs"):
        for stream in (sys.stdin, sys.stdout):
            if hasattr(stream, "reconfigure"):
                try:
                    stream.reconfigure(encoding="utf-8", errors="replace")
                except Exception:
                    pass
        req = json.load(sys.stdin)
        ssh_cfg = commands.target(req["target"])
        worker_cfg = dict(req["worker"], op=cmd.split("-", 1)[1])
        result = subprocess.run(_build_remote_cmd(ssh_cfg, worker_cfg), capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=int(req.get("timeout", 120)), env=transport.ssh_env(ssh_cfg))
        if result.returncode != 0:
            sys.stderr.write((result.stderr.strip() or f"Remote migration {cmd} failed") + "\n")
            return result.returncode
        sys.stdout.write(result.stdout)
        return 0
    raise ValueError("Unknown migration_stream subcommand: " + cmd)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:
        _reconfigure_stderr_utf8()
        sys.stderr.write(json.dumps({"type": "error", "error": str(error)}, ensure_ascii=False) + "\n")
        sys.exit(1)
