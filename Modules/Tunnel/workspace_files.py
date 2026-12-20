"""The same scoped editor protocol as Aexus Bot's local workspace API."""
import base64, contextlib, errno, hashlib, json, ntpath, os, re, shutil, sqlite3, stat, subprocess, sys, tempfile, threading, time, uuid
from pathlib import Path
sys.dont_write_bytecode = True
if "__file__" in globals():
    _SELF_DIR = str(Path(__file__).resolve().parent)
    if _SELF_DIR not in sys.path: sys.path.insert(0, _SELF_DIR)
_SEARCH_SKIP_DIRS = {
    ".git", "node_modules", ".aexus-bot", ".aexus-channel", ".margin-reader", ".mininotion",
    "dist", "build", "out", "release", ".venv", "venv", "__pycache__",
    "target", ".next", ".cache", "Pods", "backups",
}
_SEARCH_SKIP_DIRS_LOWER = {name.lower() for name in _SEARCH_SKIP_DIRS}
_SEARCH_TEXT_EXTS = {
    "md", "markdown", "txt", "json", "yaml", "yml", "toml", "csv",
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "java",
    "c", "cpp", "h", "css", "html", "htm", "sql", "sh", "log", "tex", "xml",
}
_TRANSFER_OPERATIONS = frozenset({
    "mkdir-parents", "rename-dir", "same-host-copy",
    "channel-asset-put", "channel-batch-put", "channel-asset-read", "channel-asset-import",
    "channel-verify-manifest", "channel-tree-inventory", "channel-promote-stage", "channel-delete-files",
    "directory-plan", "directory-rollback", "directory-apply",
    "copy-info", "copy-read", "copy-write", "copy-commit", "copy-replace", "copy-remove",
    "remove-empty-directory", "remove-directory",
})

def _is_transient_dir_name(name):
    return name.lower().startswith((".agents-transfer-", ".aexus-bot-tmp-", ".aexus-migrate-", ".aexus-channel-migrate-"))

def _has_forbidden_write_part(parts, allow_managed_channel=False):
    for part in parts:
        low = part.lower()
        if low in (".aexus-bot", ".margin-reader"): return True
        if not allow_managed_channel and (low == ".aexus-channel" or low.startswith(".aexus-channel-migrate-")): return True
    return False

def _clean_tunnel_tempdirs(folder):
    target = Path(folder)
    if not target.exists() or target.is_symlink() or not target.is_dir():
        return
    try:
        entries = list(os.scandir(target))
    except OSError:
        return
    for entry in entries:
        if not entry.is_symlink() and entry.name.lower().startswith(".aexus-bot-tmp-") and entry.is_dir(follow_symlinks=False):
            shutil.rmtree(entry.path, ignore_errors=True)

def _is_protected_or_ancestor(candidate, protected_paths, windows=None):
    is_win = (os.name == "nt") if windows is None else bool(windows)
    cand_raw = str(candidate)
    cand_drive = bool(re.match(r"^[A-Za-z]:[\\/]", cand_raw)) or cand_raw.startswith("\\\\")
    cand_res = None if (is_win and os.name != "nt" and cand_drive) else Path(candidate).resolve()
    for raw_p in protected_paths or ():
        if not raw_p: continue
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
            if p_norm == c_norm or p_norm.startswith(c_norm + "\\"): return True
        else:
            c_base = cand_res if cand_res is not None else Path(candidate).resolve()
            p_base = Path(raw_p).resolve()
            if p_base == c_base or c_base in p_base.parents: return True
    return False

def safe_internal_symlink(root_resolved, link_path, link_target=None):
    try:
        root_real = Path(root_resolved).resolve(strict=True)
        lp = Path(link_path)
        target_str = os.readlink(lp) if link_target is None else str(link_target)
        if not target_str or os.path.isabs(target_str): return False
        if re.match(r"^[A-Za-z]:", target_str) or target_str.startswith(("\\\\", "//")): return False
        parent_real = lp.parent.resolve(strict=True)
        parent_real.relative_to(root_real)
        Path(os.path.normpath(str(parent_real / target_str))).relative_to(root_real)
        (parent_real / target_str).resolve(strict=True).relative_to(root_real)
        return True
    except Exception: return False

def _build_snippet(text, needle_lower):
    idx = text.lower().find(needle_lower)
    if idx < 0: return None
    line = text.count("\n", 0, idx) + 1
    start, end = max(0, idx - 60), min(len(text), idx + len(needle_lower) + 100)
    raw = re.sub(r"\s+", " ", text[start:end]).strip()
    return dict(snippet=("…" if start > 0 else "") + raw + ("…" if end < len(text) else ""), line=line)

def _search_workspace(root, args):
    query = str(args.get("query") or "").strip()
    needle = query.lower()
    limit = max(1, min(200, int(args.get("limit") or 60)))
    max_bytes = max(1024, min(2 * 1024 * 1024, int(args.get("maxBytes") or 524288)))
    include_files = bool(args.get("includeFiles", True))
    include_content = bool(args.get("includeContent", True)) and bool(needle)
    deadline = time.monotonic() + 3.5
    file_hits, content_hits = [], []
    truncated, scanned, engine = False, 0, "python"
    rg = shutil.which("rg")
    if rg and include_content:
        engine = "rg"
        cmd = [rg, "--json", "--ignore-case", "--fixed-strings", "--max-count", "1", "--max-filesize", str(max_bytes), "--no-follow"]
        for skip in sorted(_SEARCH_SKIP_DIRS):
            cmd.extend(["--glob", f"!**/{skip}/**"])
        cmd.extend(["--", query, "."])
        try:
            proc = subprocess.run(cmd, cwd=str(root), capture_output=True, text=True, timeout=3.2, check=False)
            seen_content = set()
            for raw_line in proc.stdout.splitlines():
                if len(content_hits) >= limit:
                    truncated = True
                    break
                try:
                    ev = json.loads(raw_line)
                except Exception: continue
                if ev.get("type") != "match": continue
                data = ev.get("data") or {}
                rel = (data.get("path") or {}).get("text") or ""
                if rel.startswith("./"): rel = rel[2:]
                if not rel or rel in seen_content or any(_is_transient_dir_name(p) or p.lower() in _SEARCH_SKIP_DIRS_LOWER for p in Path(rel).parts):
                    continue
                try:
                    resolved = (root / rel).resolve()
                    resolved.relative_to(root)
                    if (root / rel).is_symlink() or not resolved.is_file(): continue
                    st = resolved.lstat()
                except Exception: continue
                seen_content.add(rel)
                line_num = int(data.get("line_number") or 1)
                line_text = re.sub(r"\s+", " ", (data.get("lines") or {}).get("text") or "").strip()[:200]
                content_hits.append(dict(path=rel, name=Path(rel).name, bytes=st.st_size, modifiedAt=st.st_mtime * 1000, line=line_num, snippet=line_text))
        except Exception:
            engine = "python"
    if include_files or (include_content and engine != "rg"):
        fd = shutil.which("fd") if include_files and not (include_content and engine != "rg") else None
        if fd and needle:
            cmd = [fd, "--type", "f", "--fixed-strings", "--ignore-case", "--color", "never"]
            for skip in sorted(_SEARCH_SKIP_DIRS):
                cmd.extend(["--exclude", skip])
            cmd.extend([query, "."])
            try:
                proc = subprocess.run(cmd, cwd=str(root), capture_output=True, text=True, timeout=3.0, check=False)
                if engine == "python":
                    engine = "fd"
                for line in proc.stdout.splitlines():
                    if len(file_hits) >= limit:
                        truncated = True
                        break
                    rel = line.strip()
                    if rel.startswith("./"): rel = rel[2:]
                    if not rel or any(_is_transient_dir_name(p) or p.lower() in _SEARCH_SKIP_DIRS_LOWER for p in Path(rel).parts):
                        continue
                    try:
                        p = root / rel
                        if p.is_symlink(): continue
                        resolved = p.resolve()
                        resolved.relative_to(root)
                        st = resolved.lstat()
                        file_hits.append(dict(path=rel, name=resolved.name, bytes=st.st_size, modifiedAt=st.st_mtime * 1000))
                        scanned += 1
                    except Exception: continue
                return dict(files=file_hits, content=content_hits, engine=engine, truncated=truncated, scannedFiles=scanned)
            except Exception: pass
        stack, content_reads = [(root, "", False)], 0
        while stack:
            if time.monotonic() > deadline or scanned >= 50000:
                truncated = True
                break
            folder, rel_dir, hidden_parent = stack.pop()
            try:
                entries = list(os.scandir(folder))
            except OSError: continue
            for entry in entries:
                name = entry.name
                if entry.is_symlink() or name == ".DS_Store" or _is_transient_dir_name(name) or name.lower() in _SEARCH_SKIP_DIRS_LOWER:
                    continue
                hidden = hidden_parent or name.startswith(".")
                if hidden: continue
                rel = f"{rel_dir}/{name}" if rel_dir else name
                if entry.is_dir(follow_symlinks=False):
                    stack.append((Path(entry.path), rel, hidden))
                elif entry.is_file(follow_symlinks=False):
                    scanned += 1
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError: continue
                    if include_files and len(file_hits) < limit and (not needle or needle in name.lower() or needle in rel.lower()):
                        file_hits.append(dict(path=rel, name=name, bytes=st.st_size, modifiedAt=st.st_mtime * 1000))
                    if include_content and engine != "rg" and len(content_hits) < limit and 0 < st.st_size <= max_bytes and content_reads < 2000:
                        ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
                        if ext in _SEARCH_TEXT_EXTS:
                            content_reads += 1
                            try:
                                raw_bytes = Path(entry.path).read_bytes()
                                if b"\0" in raw_bytes: continue
                                hit = _build_snippet(raw_bytes.decode("utf-8", errors="ignore"), needle)
                                if hit:
                                    content_hits.append(dict(path=rel, name=name, bytes=st.st_size, modifiedAt=st.st_mtime * 1000, line=hit["line"], snippet=hit["snippet"]))
                            except Exception: pass
    return dict(files=file_hits, content=content_hits, engine=engine, truncated=truncated, scannedFiles=scanned)
_asset_jobs, _asset_caches, _asset_lock = {}, {}, threading.Lock()

def _get_asset_cache_dir():
    uid_tag = str(os.getuid()) if hasattr(os, "getuid") else (os.environ.get("USERNAME") or "win")
    cache_dir = Path(tempfile.gettempdir()) / f"aexus-assets-{re.sub(r'[^A-Za-z0-9_.-]', '_', uid_tag)}"
    cache_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    if cache_dir.is_symlink(): raise ValueError("Refusing symlinked asset inventory cache directory")
    if os.name != "nt":
        try:
            os.chmod(cache_dir, 0o700)
        except OSError: pass
    return cache_dir

def asset_inventory(root, args):
    key = hashlib.sha256(str(root).encode()).hexdigest()
    with _asset_lock:
        if key not in _asset_caches:
            cache_file = _get_asset_cache_dir() / f"{key}.sqlite"
            if not cache_file.exists():
                os.close(os.open(str(cache_file), os.O_WRONLY | os.O_CREAT, 0o600))
            if os.name != "nt":
                try:
                    os.chmod(cache_file, 0o600)
                except OSError: pass
            _asset_caches[key] = cache_file
        cache = _asset_caches[key]
    def build():
        errors, db = [], None
        try:
            db = sqlite3.connect(cache)
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE IF NOT EXISTS entries(path TEXT PRIMARY KEY, data TEXT)")
            db.execute("DELETE FROM entries")
            def walk(folder, private=False):
                total = visible = folders = shown = 0
                try:
                    entries = list(os.scandir(folder))
                except OSError as error:
                    errors.append(str(error))
                    entries = []
                for entry in entries:
                    try:
                        if entry.is_symlink() or entry.name.lower() in (".aexus-bot", ".aexus-channel", ".margin-reader") or _is_transient_dir_name(entry.name):
                            continue
                        hidden = private or entry.name.startswith(".")
                        if entry.is_dir(follow_symlinks=False):
                            count, count_visible = walk(Path(entry.path), hidden)
                            total += count; visible += count_visible; folders += bool(count); shown += bool(count_visible)
                        elif entry.is_file(follow_symlinks=False):
                            st = entry.stat(follow_symlinks=False)
                            value = dict(path=Path(entry.path).relative_to(root).as_posix(), name=entry.name, bytes=st.st_size, modifiedAt=st.st_mtime * 1000, directory=False, symlink=False)
                            db.execute("INSERT OR REPLACE INTO entries VALUES(?,?)", (value["path"], json.dumps(value)))
                            total += 1; visible += not hidden
                    except OSError: continue
                relative = folder.relative_to(root).as_posix()
                value = dict(path="" if relative == "." else relative, directory=True, files=total, visibleFiles=visible, folders=folders, visibleFolders=shown)
                db.execute("INSERT OR REPLACE INTO entries VALUES(?,?)", (value["path"], json.dumps(value)))
                return total, visible
            walk(root); db.commit(); db.close(); db = None
            if os.name != "nt":
                os.chmod(cache, 0o600)
        except Exception as error:
            errors.append(str(error))
        finally:
            if db is not None:
                db.close()
            with _asset_lock:
                _asset_jobs[key] = dict(indexing=False, at=time.time(), errors=errors)
    with _asset_lock:
        job = _asset_jobs.get(key)
        if job is None or not job["indexing"] and ((time.time() - job["at"] > 30 and not args.get("cursor", 0)) or args.get("refresh")):
            _asset_jobs[key] = dict(indexing=True, at=time.time(), errors=[])
            threading.Thread(target=build, daemon=True).start()
        job = _asset_jobs[key]
    if job["indexing"]: return dict(indexing=True, entries=[], directories=[])
    cursor = int(args.get("cursor", 0))
    with contextlib.closing(sqlite3.connect(cache)) as db:
        rows = db.execute("SELECT data FROM entries ORDER BY path LIMIT 1001 OFFSET ?", (cursor,)).fetchall()
    values = [json.loads(row[0]) for row in rows[:1000]]
    return dict(indexing=False, entries=[v for v in values if not v["directory"]], directories=[v for v in values if v["directory"]], nextCursor=cursor + 1000 if len(rows) > 1000 else None, errors=job["errors"])

def _sha256_file(file_path):
    h = hashlib.sha256()
    with file_path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(262144), b""):
            h.update(chunk)
    return h.hexdigest()

def _sniff_image_mime(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"): return "image/png"
    if data.startswith(b"\xff\xd8\xff"): return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"): return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP": return "image/webp"
    return None

def _check_no_symlinks(root, rel_value):
    current = root
    for part in Path(rel_value).parts:
        if part in ("", "."): continue
        if part == "..": raise ValueError("文件路径或软链接超出工作目录")
        current = current / part
        if current.is_symlink(): raise ValueError("Shared files cannot follow symbolic links")

_EXCL_LINK_FALLBACK = frozenset(c for c in (errno.EXDEV, errno.EACCES, errno.EPERM, getattr(errno, "ENOTSUP", None), getattr(errno, "EOPNOTSUPP", None), getattr(errno, "ENOSYS", None)) if c is not None)

def _atomic_write_bytes(target, data, mode=0o600, exclusive=False):
    target.parent.mkdir(parents=True, exist_ok=True)
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    partial = target.parent / ("." + target.name + "." + str(uuid.uuid4()) + ".part")
    try:
        fd = os.open(str(partial), os.O_WRONLY | os.O_CREAT | os.O_EXCL | nofollow, mode)
        with os.fdopen(fd, "wb") as stream:
            stream.write(data); stream.flush(); os.fsync(stream.fileno())
        if os.name != "nt": partial.chmod(mode)
        if exclusive:
            try:
                os.link(str(partial), str(target))
            except OSError as err:
                if err.errno == errno.EEXIST: raise ValueError("同名文件已存在") from err
                if err.errno not in _EXCL_LINK_FALLBACK and getattr(err, "winerror", None) is None: raise
                try:
                    dfd = os.open(str(target), os.O_WRONLY | os.O_CREAT | os.O_EXCL | nofollow, mode)
                except OSError as derr:
                    if derr.errno == errno.EEXIST: raise ValueError("同名文件已存在") from derr
                    if derr.errno == getattr(errno, "ELOOP", -1): raise ValueError("文件路径或软链接超出工作目录") from derr
                    raise
                try:
                    with os.fdopen(dfd, "wb") as dstream:
                        dstream.write(data); dstream.flush(); os.fsync(dstream.fileno())
                    if os.name != "nt": target.chmod(mode)
                except BaseException:
                    target.unlink(missing_ok=True); raise
        else:
            if target.is_symlink(): raise ValueError("文件路径或软链接超出工作目录")
            partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)

def _load_migration_links(root):
    meta = root / ".aexus-bot" / "directory-renames.json"
    if not meta.is_file() or meta.is_symlink(): return frozenset()
    try:
        data = json.loads(meta.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("aliases"), list): return frozenset()
        out = set()
        for item in data["aliases"]:
            if not isinstance(item, dict) or not isinstance(item.get("from"), str) or not isinstance(item.get("to"), str): continue
            if any(os.path.isabs(v) or any(p == ".." or p.lower() == ".aexus-bot" for p in v.replace("\\", "/").split("/")) for v in (item["from"], item["to"])): continue
            norm = item["from"].replace("\\", "/").strip("/")
            if norm: out.add(norm)
        return frozenset(out)
    except (OSError, ValueError, TypeError): return frozenset()

def workspace_files(root, operation, args):
    original_root = Path(root)
    root_is_symlink = original_root.is_symlink()
    if args.get("strictLinks") and root_is_symlink: raise ValueError("Shared storage root was replaced by a link")
    root = original_root.resolve()
    def locate(value=".", write=False, allow_managed_channel=False):
        if not isinstance(value, str) or "\0" in value: raise ValueError("文件路径或软链接超出工作目录")
        strict = bool(args.get("strictLinks")) or allow_managed_channel
        if strict:
            if root_is_symlink: raise ValueError("Shared storage root was replaced by a link")
            _check_no_symlinks(original_root, value)
        val_path = Path(value)
        if val_path.is_absolute():
            try:
                walk_base, walk_parts = original_root, val_path.relative_to(original_root).parts
            except ValueError:
                try:
                    walk_base, walk_parts = root, val_path.relative_to(root).parts
                except ValueError: raise ValueError("文件路径或软链接超出工作目录")
        else:
            walk_base, walk_parts = original_root, val_path.parts
        clean_parts = [p for p in walk_parts if p not in ("", ".")]
        cursor = walk_base
        for idx, part in enumerate(clean_parts):
            if part == "..":
                cursor = cursor / part
                try:
                    cursor.resolve().relative_to(root)
                except Exception: raise ValueError("文件路径或软链接超出工作目录")
                continue
            cursor = cursor / part
            if cursor.is_symlink():
                if strict: raise ValueError("Shared files cannot follow symbolic links")
                try:
                    target_resolved = cursor.resolve(strict=True)
                    rel_target = target_resolved.relative_to(root)
                except (FileNotFoundError, OSError, RuntimeError, ValueError): raise ValueError("文件路径或软链接超出工作目录")
                if write:
                    if idx == len(clean_parts) - 1: raise ValueError("文件路径或软链接超出工作目录")
                    if target_resolved == root or _has_forbidden_write_part(rel_target.parts, allow_managed_channel):
                        raise ValueError("不能修改工作目录本身或宿主管理文件")
        file = val_path.resolve() if val_path.is_absolute() else (root / val_path).resolve()
        try:
            relative = file.relative_to(root)
        except ValueError: raise ValueError("文件路径或软链接超出工作目录")
        if write:
            non_traversal = [p for p in clean_parts if p != ".."]
            if file == root or _has_forbidden_write_part(relative.parts, allow_managed_channel) or _has_forbidden_write_part(non_traversal, allow_managed_channel):
                raise ValueError("不能修改工作目录本身或宿主管理文件")
        return file
    def digest(file):
        return _sha256_file(file)
    def version(file):
        st = file.stat()
        return hashlib.sha256(f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}".encode()).hexdigest()[:24]
    def atomic_metadata(file, value):
        temporary = file.parent / (file.name + "." + str(uuid.uuid4()) + ".tmp")
        try:
            with temporary.open("x", encoding="utf-8") as stream:
                json.dump(value, stream, ensure_ascii=False); stream.flush(); os.fsync(stream.fileno())
            temporary.replace(file)
        finally:
            temporary.unlink(missing_ok=True)
    def removed_files():
        result, directory = [], root / ".aexus-bot" / "trash"
        if not directory.exists(): return result
        for manifest in directory.glob("*.json"):
            try:
                if manifest.is_symlink() or not manifest.is_file(): continue
                blob = manifest.with_suffix("")
                if not blob.exists(): continue
                item = json.loads(manifest.read_text(encoding="utf-8"))
                locate(item["path"])
                st, mst = blob.stat(), manifest.stat()
                result.append(dict(item, id=manifest.stem, directory=item.get("directory", blob.is_dir()), bytes=item.get("bytes", st.st_size), deletedAt=item.get("deletedAt", mst.st_mtime * 1000)))
            except OSError: continue
        return result
    if operation in _TRANSFER_OPERATIONS:
        transfer_fn = globals().get("workspace_transfer_op")
        if transfer_fn is None:
            try:
                from workspace_transfer import workspace_transfer_op as transfer_fn
            except ModuleNotFoundError:
                for cand_base in (Path.cwd(), *Path.cwd().parents):
                    cand_dir = cand_base / "Modules" / "Tunnel"
                    if (cand_dir / "workspace_transfer.py").is_file():
                        if str(cand_dir) not in sys.path: sys.path.insert(0, str(cand_dir))
                        break
                from workspace_transfer import workspace_transfer_op as transfer_fn
        return transfer_fn({
            "original_root": original_root, "root_is_symlink": root_is_symlink, "root": root,
            "locate": locate, "version": version, "removed_files": removed_files,
            "sha256_file": _sha256_file, "sniff_image_mime": _sniff_image_mime,
            "atomic_write_bytes": _atomic_write_bytes, "clean_tunnel_tempdirs": _clean_tunnel_tempdirs,
            "is_protected_or_ancestor": _is_protected_or_ancestor,
        }, operation, args)
    if operation == "disk-free":
        probe = locate(args.get("path") or ".", write=False, allow_managed_channel=bool(args.get("allowManagedChannel")))
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        usage = shutil.disk_usage(probe)
        return dict(totalBytes=usage.total, usedBytes=usage.used, freeBytes=usage.free, path=str(probe))
    if operation == "inventory": return asset_inventory(root, args)
    if operation == "search": return _search_workspace(root, args)
    value = args.get("path") or "."
    file = locate(value, operation in ["write", "mkdir", "move", "trash"], allow_managed_channel=bool(args.get("allowManagedChannel")))
    if operation == "shared-list":
        entries = []
        def walk_shared(folder):
            try: children = list(os.scandir(folder))
            except OSError: return
            for child in children:
                if child.name.startswith("."): continue
                try:
                    if child.is_symlink(): continue
                    if child.is_dir(follow_symlinks=False): walk_shared(Path(child.path))
                    elif child.is_file(follow_symlinks=False):
                        p, st = Path(child.path), child.stat(follow_symlinks=False)
                        ver = hashlib.sha256(f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}:{st.st_ctime_ns}".encode()).hexdigest()[:24]
                        entries.append(dict(path=p.relative_to(root).as_posix(), name=child.name, bytes=st.st_size, modifiedAt=st.st_mtime * 1000, version=ver, regular=True, directory=False))
                except OSError: continue
        walk_shared(root)
        return dict(entries=entries, trash=removed_files())
    if operation in ("trash-info", "restore-rollback"):
        identity = str(uuid.UUID(args["id"]))
        directory = root / ".aexus-bot" / "trash"
        manifest = directory / (identity + ".json")
        if manifest.is_symlink() or not manifest.is_file(): raise ValueError("Trash receipt unavailable")
        item = json.loads(manifest.read_text(encoding="utf-8"))
        target, blob = locate(item["path"], True), directory / identity
        available = blob.exists()
        if operation == "trash-info":
            return dict(item, id=identity, available=available, originalExists=target.exists(), already=bool(item.get("restoredAt")) and not available)
        if available or not item.get("restoredAt") or not target.exists() or item.get("restoredVersion") != version(target):
            raise ValueError("Restored file changed")
        target.rename(blob); item.pop("restoredAt", None); item.pop("restoredVersion", None); atomic_metadata(manifest, item)
        return dict(rolledBack=True)
    if operation == "directory":
        if args.get("create"):
            locate(value, True)
            if args.get("exclusive") and file.exists(): raise ValueError("这个文件夹已存在，请选择绑定已有文件夹")
            if not args.get("preview"):
                file.mkdir(parents=True, exist_ok=not args.get("exclusive"))
        if (not args.get("create") or file.exists()) and not file.is_dir(): raise ValueError("所选云端文件夹不存在或不是文件夹")
        return dict(path=str(file), root=str(root))
    if operation == "list":
        show_hidden = bool(args.get("hidden"))
        mig_links, entries = (frozenset() if show_hidden else _load_migration_links(root)), []
        for child in file.iterdir():
            if child.name.lower().startswith(".aexus-bot-tmp-") or (not show_hidden and child.name.startswith(".")): continue
            rel_posix = child.relative_to(root).as_posix()
            if not show_hidden and rel_posix in mig_links: continue
            try: st = child.lstat()
            except OSError: continue
            is_sym = stat.S_ISLNK(st.st_mode)
            entries.append(dict(name=child.name, path=rel_posix, directory=stat.S_ISDIR(st.st_mode) and not is_sym, symlink=is_sym, bytes=st.st_size, modifiedAt=st.st_mtime * 1000))
        return dict(root=str(root), path=file.relative_to(root).as_posix(), entries=sorted(entries, key=lambda e: (not e["directory"], e["name"])))
    if operation == "read-image":
        if file.stat().st_size > 10 * 1024 * 1024: raise ValueError("图片不能超过 10 MB")
        data = file.read_bytes()
        mime = _sniff_image_mime(data)
        if not mime: raise ValueError("请选择 PNG、JPEG、GIF 或 WebP 图片")
        return dict(path=value, mimeType=mime, data=base64.b64encode(data).decode(), bytes=len(data), binary=True)
    if operation == "read":
        if not file.is_file(): raise ValueError("请选择一个文件")
        if file.stat().st_size > 4 * 1024 * 1024: return dict(path=value, bytes=file.stat().st_size, binary=True)
        data = file.read_bytes()
        try:
            content = data.decode("utf-8") if b"\0" not in data else None
        except UnicodeDecodeError:
            content = None
        return dict(path=value, bytes=len(data), binary=content is None, content=content, hash=hashlib.sha256(data).hexdigest())
    if operation == "write":
        if args.get("hash") and (not file.exists() or digest(file) != args["hash"]): raise ValueError("文件已被其他操作修改，请重新读取后保存")
        exclusive = bool(args.get("create"))
        if exclusive and (file.exists() or file.is_symlink()): raise ValueError("同名文件已存在")
        if args.get("contentBase64") is not None:
            encoded = args["contentBase64"]
            if not isinstance(encoded, str) or len(encoded) > 14 * 1024 * 1024: raise ValueError("图片不能超过 10 MB")
            data = base64.b64decode(encoded, validate=True)
            if len(data) > 10 * 1024 * 1024 or not _sniff_image_mime(data): raise ValueError("请选择 10 MB 以内的 PNG、JPEG、GIF 或 WebP 图片")
        else:
            raw_text = args.get("content", "")
            data = (raw_text if isinstance(raw_text, str) else str(raw_text)).encode("utf-8")
        cur_mode = (file.lstat().st_mode & 0o777) if (not exclusive and file.exists() and not file.is_symlink()) else 0o600
        _atomic_write_bytes(file, data, cur_mode or 0o600, exclusive=exclusive)
        return dict(path=value, saved=True)
    if operation == "mkdir":
        file.mkdir()
        return dict(path=value, created=True)
    if operation == "move":
        target = locate(args["to"], True)
        if args.get("expectedVersion") is not None and version(file) != args["expectedVersion"]:
            raise ValueError("File changed; refresh before renaming")
        if target.exists():
            case_only = file.samefile(target) and str(file).lower() == str(target).lower() and target.name not in os.listdir(target.parent)
            if not case_only: raise ValueError("目标路径已存在")
        file.rename(target)
        return dict(path=args["to"])
    trash = locate(".aexus-bot/trash")
    if operation == "trash":
        identity = str(uuid.uuid4())
        trash.mkdir(parents=True, exist_ok=True)
        st = file.stat()
        item = dict(path=value, deletedAt=time.time() * 1000, bytes=st.st_size, directory=file.is_dir(), version=version(file))
        if args.get("expectedVersion") is not None and args["expectedVersion"] != item["version"]:
            raise ValueError("File changed; refresh before deleting")
        if args.get("by") is not None:
            item["by"] = args["by"]
        manifest = trash / (identity + ".json")
        atomic_metadata(manifest, item)
        try:
            file.rename(trash / identity)
        except Exception:
            manifest.unlink(missing_ok=True)
            raise
        return dict(id=identity, path=value)
    if operation == "restore":
        identity = str(uuid.UUID(args["id"]))
        info = json.loads((trash / (identity + ".json")).read_text(encoding="utf-8"))
        target = locate(info["path"], True)
        if target.exists(): raise ValueError("原路径已有文件")
        manifest, blob = trash / (identity + ".json"), trash / identity
        if args.get("keepReceipt"):
            atomic_metadata(manifest, dict(info, restoredAt=time.time() * 1000))
        blob.rename(target)
        if args.get("keepReceipt"):
            try:
                atomic_metadata(manifest, dict(info, restoredAt=time.time() * 1000, restoredVersion=version(target)))
            except Exception:
                target.rename(blob)
                raise
        else:
            manifest.unlink()
        return dict(path=info["path"])
    raise ValueError("Unknown file operation")
