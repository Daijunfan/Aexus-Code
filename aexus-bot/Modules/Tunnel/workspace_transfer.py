"""Transfer, staging, channel-storage, directory-migration, and workspace-removal operations.
Bundled after workspace_files.py in transport.source_line() for SSH execution, and invoked
via explicit helper bindings with zero top-level circular imports in local unittest mode.
"""
import base64, errno, hashlib, json, os, re, shutil, stat, subprocess, uuid
from pathlib import Path
_LINK_FALLBACK_ERRNOS = frozenset(c for c in (errno.EXDEV, errno.EACCES, errno.EPERM, getattr(errno, "ENOTSUP", None), getattr(errno, "EOPNOTSUPP", None), getattr(errno, "ENOSYS", None)) if c is not None)
TRANSFER_OPERATIONS = frozenset({
    "mkdir-parents", "rename-dir", "same-host-copy",
    "channel-asset-put", "channel-batch-put", "channel-asset-read", "channel-asset-import",
    "channel-verify-manifest", "channel-tree-inventory", "channel-promote-stage", "channel-delete-files",
    "directory-plan", "directory-rollback", "directory-apply",
    "copy-info", "copy-read", "copy-write", "copy-commit", "copy-replace", "copy-remove",
    "remove-empty-directory", "remove-directory",
})
_BOUND_HELPERS = {}
def bind_workspace_helpers(**helpers): _BOUND_HELPERS.update(helpers)
def _is_transient_name(name): return name.lower().startswith((".agents-transfer-", ".aexus-bot-tmp-", ".aexus-migrate-", ".aexus-channel-migrate-"))

def _link_or_move_exclusive(src, dst):
    if dst.exists() or dst.is_symlink(): raise ValueError("目标已有同名文件，未覆盖")
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(src, dst); src.unlink()
    except OSError as err:
        if err.errno == errno.EEXIST: raise ValueError("目标已有同名文件，未覆盖")
        if err.errno not in _LINK_FALLBACK_ERRNOS and getattr(err, "winerror", None) is None:
            raise
        if dst.exists() or dst.is_symlink(): raise ValueError("目标已有同名文件，未覆盖")
        shutil.move(str(src), str(dst))

def _is_dir_link(path_obj):
    is_junc = getattr(path_obj, "is_junction", None)
    return path_obj.is_symlink() or bool(is_junc and is_junc())

def _remove_dir_link(path_obj):
    try: path_obj.unlink()
    except OSError: os.rmdir(path_obj)

def _create_dir_alias_link(new_dir, old_link):
    try:
        os.symlink(new_dir.name, old_link, target_is_directory=True)
        return
    except OSError as err:
        if getattr(err, "winerror", None) != 1314 and not (os.name == "nt" and err.errno in (errno.EPERM, errno.EACCES)):
            raise
        if os.name == "nt":
            target_abs, link_abs = str(new_dir.resolve()), str(old_link)
            try:
                import _winapi
                if hasattr(_winapi, "CreateJunction"):
                    _winapi.CreateJunction(target_abs, link_abs)
                    return
            except Exception: pass
            try:
                proc = subprocess.run(["cmd.exe", "/d", "/s", "/c", f'mklink /J "{link_abs}" "{target_abs}"'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
                if proc.returncode == 0 and old_link.exists():
                    return
            except Exception: pass
        raise ValueError("Windows directory alias creation failed (WinError 1314): enable Developer Mode or SeCreateSymbolicLinkPrivilege") from err

def workspace_transfer_op(ctx, operation, args):
    merged = {**_BOUND_HELPERS, **ctx}
    original_root, root_is_symlink, root = merged["original_root"], merged["root_is_symlink"], merged["root"]
    locate, version, removed_files = merged["locate"], merged["version"], merged["removed_files"]
    sha256_file, sniff_image_mime = merged["sha256_file"], merged["sniff_image_mime"]
    atomic_write_bytes, clean_tunnel_tempdirs = merged["atomic_write_bytes"], merged["clean_tunnel_tempdirs"]
    is_protected_or_ancestor = merged["is_protected_or_ancestor"]
    if operation == "mkdir-parents":
        rel_val = args.get("path")
        if not isinstance(rel_val, str) or not rel_val.strip() or rel_val.strip() == ".": raise ValueError("Invalid directory path")
        target = locate(rel_val, write=True, allow_managed_channel=bool(args.get("allowManagedChannel")))
        if target.exists():
            if target.is_symlink() or not target.is_dir(): raise ValueError("Target exists and is not a directory")
        else:
            target.mkdir(parents=True, exist_ok=True)
        return dict(path=rel_val, created=True, fullPath=str(target))
    if operation == "rename-dir":
        src_val, dst_val = args.get("path"), args.get("to")
        if not isinstance(src_val, str) or not src_val.strip() or not isinstance(dst_val, str) or not dst_val.strip():
            raise ValueError("Invalid rename-dir arguments")
        allow_ch = bool(args.get("allowManagedChannel"))
        src_dir, dst_dir = locate(src_val, write=True, allow_managed_channel=allow_ch), locate(dst_val, write=True, allow_managed_channel=allow_ch)
        if (root / src_val).is_symlink() or not src_dir.is_dir(): raise ValueError("Source directory does not exist")
        if dst_dir.exists() or (root / dst_val).is_symlink(): raise ValueError("目标路径已存在")
        if args.get("mkdirParents"):
            dst_dir.parent.mkdir(parents=True, exist_ok=True)
        src_dir.rename(dst_dir)
        return dict(path=dst_val, fromPath=src_val, fullPath=str(dst_dir), renamed=True)
    if operation == "same-host-copy":
        src_abs_raw, dst_rel = args.get("sourceAbsolutePath"), args.get("to")
        if not isinstance(src_abs_raw, str) or not src_abs_raw.strip() or not isinstance(dst_rel, str) or not dst_rel.strip():
            raise ValueError("same-host-copy requires sourceAbsolutePath and to")
        src_orig = Path(src_abs_raw)
        if not src_orig.is_absolute(): raise ValueError("sourceAbsolutePath must be absolute")
        if src_orig.is_symlink() or not src_orig.is_file(): raise ValueError("Source file does not exist or is not a regular file")
        src_abs = src_orig.resolve()
        dst_file = locate(dst_rel, write=True, allow_managed_channel=bool(args.get("allowManagedChannel")))
        if dst_file.exists() and not args.get("overwrite"): raise ValueError("目标已有同名文件，未覆盖")
        dst_file.parent.mkdir(parents=True, exist_ok=True)
        mode = int(args.get("mode") or 0o600)
        partial = dst_file.parent / ("." + dst_file.name + "." + str(uuid.uuid4()) + ".part")
        copied, h = 0, hashlib.sha256()
        try:
            with src_abs.open("rb") as inp, partial.open("xb") as out:
                for chunk in iter(lambda: inp.read(262144), b""):
                    out.write(chunk); h.update(chunk); copied += len(chunk)
                out.flush(); os.fsync(out.fileno())
            actual_sha = h.hexdigest()
            if args.get("expectedBytes") is not None and copied != int(args["expectedBytes"]):
                raise ValueError("Same-host copy size mismatch")
            if args.get("expectedSha256") is not None and actual_sha != str(args["expectedSha256"]).lower():
                raise ValueError("Same-host copy SHA-256 mismatch")
            if os.name != "nt": partial.chmod(mode)
            if args.get("overwrite"): partial.replace(dst_file)
            else: _link_or_move_exclusive(partial, dst_file)
        finally: partial.unlink(missing_ok=True)
        return dict(path=dst_rel, bytes=copied, sha256=actual_sha)
    if operation == "channel-asset-put":
        rel_val, encoded = args.get("path"), args.get("data")
        if not isinstance(rel_val, str) or not rel_val.strip() or not isinstance(encoded, str):
            raise ValueError("Invalid channel-asset-put arguments")
        if len(encoded) > 22 * 1024 * 1024: raise ValueError("Channel asset exceeds maximum size")
        data = base64.b64decode(encoded, validate=True)
        if len(data) > 16 * 1024 * 1024: raise ValueError("Channel asset exceeds 16 MiB")
        actual_sha = hashlib.sha256(data).hexdigest()
        if args.get("sha256") and actual_sha != str(args["sha256"]).lower(): raise ValueError("Channel asset SHA-256 mismatch")
        target = locate(rel_val, write=True, allow_managed_channel=True)
        atomic_write_bytes(target, data, int(args.get("mode") or 0o600))
        return dict(path=rel_val, bytes=len(data), sha256=actual_sha)
    if operation == "channel-batch-put":
        items = args.get("items")
        if not isinstance(items, list) or not items or len(items) > 32: raise ValueError("channel-batch-put requires 1 to 32 items")
        written, total_bytes = [], 0
        for item in items:
            rel_val, encoded = item.get("path"), item.get("data")
            if not isinstance(rel_val, str) or not rel_val.strip() or not isinstance(encoded, str):
                raise ValueError("Invalid batch item")
            data = base64.b64decode(encoded, validate=True)
            total_bytes += len(data)
            if total_bytes > 8 * 1024 * 1024: raise ValueError("Batch exceeds 8 MiB payload limit")
            actual_sha = hashlib.sha256(data).hexdigest()
            if item.get("sha256") and actual_sha != str(item["sha256"]).lower():
                raise ValueError("Batch item SHA-256 mismatch: " + rel_val)
            target = locate(rel_val, write=True, allow_managed_channel=True)
            atomic_write_bytes(target, data, int(item.get("mode") or 0o600))
            written.append(dict(path=rel_val, bytes=len(data), sha256=actual_sha))
        return dict(written=len(written), items=written)
    if operation == "channel-asset-read":
        rel_val = args.get("path")
        if not isinstance(rel_val, str) or not rel_val.strip(): raise ValueError("Invalid channel-asset-read path")
        target = locate(rel_val, write=False, allow_managed_channel=True)
        if not target.is_file(): raise ValueError("Channel asset is unavailable")
        st = target.lstat()
        if st.st_size > 16 * 1024 * 1024: raise ValueError("Channel asset exceeds 16 MiB read limit")
        max_edge = args.get("maxEdge")
        if isinstance(max_edge, int) and not isinstance(max_edge, bool) and 32 <= max_edge <= 2048:
            try:
                preview_dir = locate(args.get("previewDir") or ".aexus-channel/previews", write=True, allow_managed_channel=True)
                preview_name = hashlib.sha256(f'{rel_val}:{st.st_size}:{st.st_mtime_ns}:{args.get("sha256") or ""}'.encode()).hexdigest()[:32] + "-" + str(max_edge) + ".webp"
                preview_file = preview_dir / preview_name
                if preview_file.is_file() and not preview_file.is_symlink():
                    pdata = preview_file.read_bytes()
                    if pdata:
                        return dict(path=rel_val, mimeType="image/webp", data=base64.b64encode(pdata).decode(), bytes=len(pdata), preview=True)
                from PIL import Image, ImageOps
                preview_dir.mkdir(parents=True, exist_ok=True)
                partial = preview_dir / ("." + preview_name + "." + str(uuid.uuid4()) + ".part")
                try:
                    with Image.open(target) as original:
                        img = ImageOps.exif_transpose(original)
                        img.thumbnail((int(max_edge), int(max_edge)))
                        img.convert("RGBA" if "A" in img.getbands() else "RGB").save(partial, "WEBP", quality=80)
                    if os.name != "nt":
                        partial.chmod(0o600)
                    partial.replace(preview_file)
                    pdata = preview_file.read_bytes()
                    if pdata:
                        return dict(path=rel_val, mimeType="image/webp", data=base64.b64encode(pdata).decode(), bytes=len(pdata), preview=True)
                finally:
                    partial.unlink(missing_ok=True)
            except Exception: pass
        data = target.read_bytes()
        mime = sniff_image_mime(data) or args.get("mimeType") or "application/octet-stream"
        return dict(path=rel_val, mimeType=mime, data=base64.b64encode(data).decode(), bytes=len(data), preview=False)
    if operation == "channel-asset-import":
        src_abs_raw, dst_rel = args.get("sourcePath"), args.get("to")
        expected_sha, expected_bytes = str(args.get("sha256") or "").lower(), int(args.get("bytes") or 0)
        if not isinstance(src_abs_raw, str) or not src_abs_raw.strip() or not isinstance(dst_rel, str) or not dst_rel.strip():
            raise ValueError("channel-asset-import requires sourcePath and to")
        if not re.fullmatch(r"[a-f0-9]{64}", expected_sha) or expected_bytes < 1:
            raise ValueError("Invalid channel-asset-import digest or size")
        src_orig = Path(src_abs_raw)
        if not src_orig.is_absolute() or src_orig.is_symlink() or not src_orig.is_file(): return dict(imported=False, reason="missing")
        src_abs = src_orig.resolve()
        if src_abs.stat().st_size != expected_bytes: return dict(imported=False, reason="size-mismatch")
        if sha256_file(src_abs) != expected_sha: return dict(imported=False, reason="sha256-mismatch")
        if args.get("verifyImage") and args.get("mimeType") and sniff_image_mime(src_abs.read_bytes()[:16]) != args["mimeType"]:
            return dict(imported=False, reason="mime-mismatch")
        target = locate(dst_rel, write=True, allow_managed_channel=True)
        target.parent.mkdir(parents=True, exist_ok=True)
        linked = False
        if not target.exists():
            try:
                os.link(src_abs, target); linked = True
            except OSError:
                partial = target.parent / ("." + target.name + "." + str(uuid.uuid4()) + ".part")
                try:
                    shutil.copyfile(src_abs, partial)
                    if os.name != "nt":
                        partial.chmod(0o600)
                    partial.replace(target)
                finally:
                    partial.unlink(missing_ok=True)
        return dict(imported=True, path=dst_rel, bytes=expected_bytes, sha256=expected_sha, linked=linked)
    if operation == "channel-verify-manifest":
        prefix_rel, entries = args.get("prefix") or ".", args.get("entries")
        if not isinstance(entries, list) or len(entries) > 500: raise ValueError("channel-verify-manifest requires up to 500 entries")
        base = locate(prefix_rel, write=False, allow_managed_channel=True)
        failed, verified = [], 0
        for item in entries:
            rel_item, exp_bytes, exp_sha = item.get("path"), int(item.get("bytes", -1)), str(item.get("sha256") or "").lower()
            if not isinstance(rel_item, str) or not rel_item:
                failed.append(dict(path=str(rel_item), reason="invalid-path")); continue
            full_rel = f'{prefix_rel.rstrip("/")}/{rel_item}' if prefix_rel not in ("", ".") else rel_item
            try:
                target = locate(full_rel, write=False, allow_managed_channel=True)
                if not target.is_file():
                    failed.append(dict(path=rel_item, reason="missing")); continue
                st = target.lstat()
                if st.st_size != exp_bytes:
                    failed.append(dict(path=rel_item, reason=f"size-mismatch:{st.st_size}!={exp_bytes}")); continue
                if exp_sha and sha256_file(target) != exp_sha:
                    failed.append(dict(path=rel_item, reason="sha256-mismatch")); continue
                verified += 1
            except Exception as err:
                failed.append(dict(path=rel_item, reason=str(err)))
        result = dict(ok=len(failed) == 0, verified=verified, failed=failed)
        if args.get("exactCount") is not None:
            actual_count = 0
            if base.is_dir():
                for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
                    dp = Path(dirpath); rel_dir = dp.relative_to(base).as_posix()
                    dirnames[:] = [d for d in dirnames if not (dp / d).is_symlink() and d.lower() not in (".aexus-bot", ".margin-reader") and not _is_transient_name(d) and not (rel_dir.lower() == ".aexus-channel" and d.lower() == "previews")]
                    for fname in filenames:
                        fp = dp / fname
                        if fp.is_symlink() or fname == ".DS_Store" or _is_transient_name(fname) or (rel_dir.lower() == ".aexus-channel" and fname.lower() == "manifest.json"):
                            continue
                        actual_count += 1
            result["actualCount"] = actual_count
            expected_count = int(args["expectedTotal"]) if isinstance(args["exactCount"], bool) and args.get("expectedTotal") is not None else int(args["exactCount"])
            if actual_count != expected_count:
                result["ok"] = False; result["failed"].append(dict(path=".", reason=f"count-mismatch:{actual_count}!={expected_count}"))
        return result
    if operation == "channel-tree-inventory":
        rel_val = args.get("path") or "."
        include_managed, skip_previews, compute_sha = bool(args.get("includeManaged", True)), bool(args.get("skipPreviews", True)), bool(args.get("computeSha256", True))
        base = locate(rel_val, write=False, allow_managed_channel=True)
        if not base.exists(): return dict(root=str(base), exists=False, entries=[], totalBytes=0, totalFiles=0, skippedSymlinks=0)
        if not base.is_dir(): raise ValueError("Inventory target is not a directory")
        entries, total_bytes, skipped_symlinks = [], 0, 0
        for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
            dp = Path(dirpath); rel_dir = dp.relative_to(base).as_posix(); kept_dirs = []
            for d in sorted(dirnames):
                child, low_d = dp / d, d.lower()
                if child.is_symlink():
                    skipped_symlinks += 1; continue
                if low_d in (".aexus-bot", ".margin-reader") or _is_transient_name(d) or (low_d == ".aexus-channel" and not include_managed) or (skip_previews and rel_dir.lower() == ".aexus-channel" and low_d == "previews"):
                    continue
                kept_dirs.append(d)
            dirnames[:] = kept_dirs
            for fname in sorted(filenames):
                fp = dp / fname
                if fp.is_symlink():
                    skipped_symlinks += 1; continue
                if fname == ".DS_Store" or _is_transient_name(fname) or (skip_previews and rel_dir.lower() == ".aexus-channel" and fname.lower() == "manifest.json"):
                    continue
                try:
                    st = fp.lstat()
                except OSError: continue
                item = dict(path=fp.relative_to(base).as_posix(), bytes=st.st_size, modifiedAt=st.st_mtime * 1000, mode=st.st_mode & 0o777)
                if compute_sha:
                    item["sha256"] = sha256_file(fp)
                entries.append(item); total_bytes += st.st_size
        return dict(root=str(base), exists=True, entries=entries, totalBytes=total_bytes, totalFiles=len(entries), skippedSymlinks=skipped_symlinks)
    if operation == "channel-promote-stage":
        stage_rel, target_rel, mode = args.get("stagePath"), args.get("targetPath"), args.get("mode") or "create"
        if not isinstance(stage_rel, str) or not stage_rel.strip() or not isinstance(target_rel, str) or not target_rel.strip():
            raise ValueError("Invalid channel-promote-stage arguments")
        stage_dir = locate(stage_rel, write=True, allow_managed_channel=True)
        target_dir = locate(target_rel, write=(target_rel not in (".", "")), allow_managed_channel=True)
        if not stage_dir.is_dir() or stage_dir.is_symlink() or (root / stage_rel).is_symlink(): raise ValueError("Migration staging directory is unavailable")
        if mode == "create":
            if target_dir.exists() or target_dir.is_symlink() or (root / target_rel).is_symlink(): raise ValueError("Migration destination already exists")
            target_dir.parent.mkdir(parents=True, exist_ok=True); stage_dir.rename(target_dir)
            return dict(path=str(target_dir), promoted=True)
        if mode == "bind":
            if not target_dir.is_dir() or target_dir.is_symlink(): raise ValueError("Bound destination directory does not exist")
            overwrite = bool(args.get("overwrite"))
            staged_managed, dst_managed = stage_dir / ".aexus-channel", target_dir / ".aexus-channel"
            if dst_managed.is_symlink() or (dst_managed.exists() and not dst_managed.is_dir()): raise ValueError("Target managed metadata path is obstructed: " + str(dst_managed))
            if staged_managed.is_symlink() or (staged_managed.exists() and not staged_managed.is_dir()): raise ValueError("Staged managed metadata path is invalid")
            def check_conflicts(s_dir, d_dir):
                with os.scandir(s_dir) as it:
                    for ent in it:
                        if s_dir == stage_dir and ent.name.lower() == ".aexus-channel": continue
                        sp, dp = Path(ent.path), d_dir / ent.name
                        rel = dp.relative_to(target_dir).as_posix()
                        if ent.is_dir(follow_symlinks=False):
                            if dp.is_symlink() or (dp.exists() and not dp.is_dir()): raise ValueError("Target directory conflicts with existing entry: " + rel)
                            if dp.exists(): check_conflicts(sp, dp)
                        elif dp.is_symlink() or (dp.exists() and (not overwrite or dp.is_dir())):
                            raise ValueError("Target folder already contains conflicting entry: " + rel)
            check_conflicts(stage_dir, target_dir)
            backup_managed, backed_up, managed_moved = target_dir / (".aexus-channel.old-" + str(uuid.uuid4())), False, False
            moved_files, created_dirs = [], []
            try:
                if staged_managed.exists():
                    if dst_managed.exists(): dst_managed.rename(backup_managed); backed_up = True
                    staged_managed.rename(dst_managed); managed_moved = True
                def move_entries(s_dir, d_dir):
                    with os.scandir(s_dir) as it: ents = sorted(it, key=lambda e: e.name)
                    for ent in ents:
                        if (s_dir == stage_dir and ent.name.lower() == ".aexus-channel") or ent.is_symlink(): continue
                        sp, dp = Path(ent.path), d_dir / ent.name
                        if ent.is_dir(follow_symlinks=False):
                            if not dp.exists(): dp.mkdir(mode=0o700); created_dirs.append(dp)
                            move_entries(sp, dp)
                        else:
                            bak = None
                            if dp.exists() and overwrite: bak = dp.parent / (".aexus-ov-" + str(uuid.uuid4())); dp.rename(bak)
                            sp.rename(dp); moved_files.append((sp, dp, bak))
                move_entries(stage_dir, target_dir)
                for _, _, bak in moved_files:
                    if bak is not None: bak.unlink(missing_ok=True)
                if backed_up and backup_managed.exists(): shutil.rmtree(backup_managed, ignore_errors=True)
                shutil.rmtree(stage_dir, ignore_errors=True)
                return dict(path=str(target_dir), promoted=True)
            except Exception:
                for sp, dp, bak in reversed(moved_files):
                    try:
                        if dp.exists() or dp.is_symlink(): sp.parent.mkdir(parents=True, exist_ok=True); dp.rename(sp)
                        if bak is not None and bak.exists(): bak.rename(dp)
                    except OSError: pass
                for d in reversed(created_dirs):
                    try:
                        if d.is_dir() and not d.is_symlink() and not any(d.iterdir()): d.rmdir()
                    except OSError: pass
                try:
                    if dst_managed.exists() or dst_managed.is_symlink():
                        if managed_moved and not staged_managed.exists():
                            try: dst_managed.rename(staged_managed)
                            except OSError: shutil.rmtree(dst_managed, ignore_errors=True)
                        else: shutil.rmtree(dst_managed, ignore_errors=True)
                    if backed_up and backup_managed.exists(): backup_managed.rename(dst_managed)
                except OSError: pass
                raise
        raise ValueError("Unknown channel-promote-stage mode")
    if operation == "channel-delete-files":
        paths_list = args.get("paths")
        if not isinstance(paths_list, list) or len(paths_list) > 1000:
            raise ValueError("channel-delete-files requires up to 1000 relative paths")
        removed, reclaimed = 0, 0
        for rel_item in paths_list:
            if not isinstance(rel_item, str) or not rel_item.strip(): continue
            target = locate(rel_item, write=True, allow_managed_channel=True)
            if not target.exists(): continue
            if target.is_dir():
                for dp, _, fns in os.walk(target, followlinks=False):
                    for fn in fns:
                        fp = Path(dp) / fn
                        if not fp.is_symlink():
                            try:
                                reclaimed += fp.lstat().st_size; removed += 1
                            except OSError: pass
                shutil.rmtree(target, ignore_errors=True)
            elif target.is_file():
                try:
                    reclaimed += target.lstat().st_size
                except OSError: pass
                target.unlink(missing_ok=True); removed += 1
        root_removed = False
        if args.get("removeEmptyRoot"):
            previews_dir = root / ".aexus-channel" / "previews"
            if previews_dir.is_dir() and not previews_dir.is_symlink():
                for dp, _, fns in os.walk(previews_dir, followlinks=False):
                    for fn in fns:
                        fp = Path(dp) / fn
                        if not fp.is_symlink():
                            try:
                                reclaimed += fp.lstat().st_size; fp.unlink(missing_ok=True); removed += 1
                            except OSError: pass
            clean_tunnel_tempdirs(root)
            for dirpath, _, _ in os.walk(root, topdown=False, followlinks=False):
                dp = Path(dirpath)
                try:
                    dp.rmdir()
                    if dp == root:
                        root_removed = True
                except OSError: pass
        return dict(removed=removed, reclaimedBytes=reclaimed, rootRemoved=root_removed)
    value, allow_ch = args.get("path") or ".", bool(args.get("allowManagedChannel"))
    file = locate(value, False, allow_managed_channel=allow_ch)
    if operation == "directory-plan":
        rows = []
        def walk_plan(folder):
            st = folder.stat()
            rows.append(dict(fromPath=str(folder), name=folder.name, parent=str(folder.parent), siblings=os.listdir(folder.parent), inode=st.st_ino, device=st.st_dev))
            for entry in os.scandir(folder):
                if entry.is_dir(follow_symlinks=False) and entry.name.lower() not in (".aexus-bot", ".aexus-channel", ".margin-reader") and not _is_transient_name(entry.name):
                    walk_plan(Path(entry.path))
        walk_plan(root)
        metadata = root / ".aexus-bot" / "directory-renames.json"
        return dict(root=str(root), directories=rows, aliasesBefore=metadata.read_text(encoding="utf-8") if metadata.exists() else None)
    if operation == "directory-rollback":
        plan = args["plan"]
        if Path(plan["root"]).resolve() != root: raise ValueError("Unexpected directory rollback root")
        for item in reversed(plan["renames"]):
            old, new = Path(item["from"]), Path(item["to"])
            if not _is_dir_link(old) or old.resolve() != new.resolve(): raise ValueError("Migration link changed before rollback")
            _remove_dir_link(old); new.rename(old)
        metadata = Path(plan["root"]) / ".aexus-bot" / "directory-renames.json"
        if plan.get("aliasesBefore") is None: metadata.unlink(missing_ok=True)
        else: atomic_write_bytes(metadata, str(plan["aliasesBefore"]).encode("utf-8"))
        return dict(rolledBack=True)
    if operation == "directory-apply":
        plan = args["plan"]
        if plan["root"] != str(root): raise ValueError("Remote workspace changed since preview")
        completed = []
        try:
            for item in plan["renames"]:
                old, new = Path(item["from"]), Path(item["to"])
                if old != root: old.relative_to(root)
                if old.parent != new.parent or not re.fullmatch(r"[a-z0-9_-]+", new.name): raise ValueError("Invalid directory migration target")
                st = old.lstat()
                if not old.is_dir() or old.is_symlink() or st.st_ino != item["inode"] or st.st_dev != item["device"]: raise ValueError("Remote directory changed since preview")
                if new.exists() or new.is_symlink(): raise ValueError("Directory migration target exists")
                old.rename(new)
                try: _create_dir_alias_link(new, old)
                except Exception: new.rename(old); raise
                completed.append(item)
            def rebased(val):
                for item in plan["renames"]:
                    old_p = item["from"]
                    if val == old_p or val.startswith(old_p + os.sep): val = item["to"] + val[len(old_p):]
                return val
            next_root = Path(rebased(str(root)))
            new_rows = [{"from": Path(i["from"]).relative_to(root).as_posix(), "to": Path(rebased(i["from"])).relative_to(next_root).as_posix()} for i in plan["renames"] if Path(i["from"]) != root]
            if new_rows:
                metadata, prior_rows = next_root / ".aexus-bot" / "directory-renames.json", []
                if metadata.is_file() and not metadata.is_symlink():
                    try:
                        parsed = json.loads(metadata.read_text(encoding="utf-8"))
                        if isinstance(parsed, dict) and parsed.get("version") == 1 and isinstance(parsed.get("aliases"), list):
                            prior_rows = [r for r in parsed["aliases"] if isinstance(r, dict) and isinstance(r.get("from"), str) and isinstance(r.get("to"), str)]
                    except (OSError, ValueError): pass
                def rebase_rel(rel_p):
                    for nr in new_rows:
                        if rel_p == nr["from"] or rel_p.startswith(nr["from"] + "/"): rel_p = nr["to"] + rel_p[len(nr["from"]):]
                    return rel_p
                by_from = {r["from"]: {"from": r["from"], "to": rebase_rel(r["to"])} for r in prior_rows}
                for nr in new_rows: by_from[nr["from"]] = nr
                atomic_write_bytes(metadata, json.dumps(dict(version=1, aliases=list(by_from.values())), ensure_ascii=False).encode("utf-8"))
            return dict(root=str(next_root), renamed=len(completed), paths=[dict(fromPath=i["from"], toPath=rebased(i["from"])) for i in plan["renames"]])
        except Exception:
            for item in reversed(completed):
                old, new = Path(item["from"]), Path(item["to"])
                try:
                    if _is_dir_link(old): _remove_dir_link(old)
                    if new.exists(): new.rename(old)
                except Exception: pass
            raise
    if operation == "copy-info":
        original = root / value
        if not original.exists() and not original.is_symlink():
            removed = next((item for item in removed_files() if item["path"] == value), None)
            return dict(exists=False, **(dict(trashed=True, trashId=removed["id"], deletedAt=removed["deletedAt"]) if removed else {}))
        st = original.lstat()
        info = dict(exists=True, version=version(original) if not original.is_symlink() else None, directory=original.is_dir(), regular=original.is_file(), symlink=original.is_symlink(), bytes=st.st_size, modifiedAt=st.st_mtime * 1000, mode=st.st_mode & 0o777)
        if args.get("sha256") and not original.is_symlink() and original.is_file():
            info["sha256"] = sha256_file(original)
        return info
    if operation == "copy-read":
        offset, length = args["offset"], args["length"]
        if type(offset) is not int or offset < 0 or type(length) is not int or not 0 < length <= 262144:
            raise ValueError("Invalid transfer range")
        raw_target = Path(value) if Path(value).is_absolute() else (original_root / value)
        if raw_target.is_symlink() or (root / value).is_symlink() or file.is_symlink() or not file.exists() or not stat.S_ISREG(file.lstat().st_mode):
            raise ValueError("只能传输普通文件")
        with file.open("rb") as stream:
            st_fd = os.fstat(stream.fileno())
            if not stat.S_ISREG(st_fd.st_mode): raise ValueError("只能传输普通文件")
            stream.seek(offset); data = stream.read(length)
        return dict(data=base64.b64encode(data).decode(), bytes=len(data), modifiedAt=st_fd.st_mtime * 1000, totalBytes=st_fd.st_size, sha256=hashlib.sha256(data).hexdigest())
    if operation in ("copy-write", "copy-commit", "copy-replace", "copy-remove"):
        locate(value, True, allow_managed_channel=allow_ch)
        if not any(re.fullmatch(r"(?:\.agents-transfer-[a-f0-9-]{36}|\.aexus-channel-migrate-(?:cmig_)?[a-f0-9-]{36})", p) for p in file.relative_to(root).parts):
            raise ValueError("Invalid transfer staging path")
        if operation == "copy-remove":
            if file.is_dir(): shutil.rmtree(file)
            elif file.exists(): file.unlink()
            return dict(removed=True)
        if operation in ("copy-commit", "copy-replace"):
            target = locate(args["to"], True, allow_managed_channel=allow_ch)
            if operation == "copy-replace":
                if allow_ch and args.get("force"):
                    target.parent.mkdir(parents=True, exist_ok=True); file.replace(target); return dict(path=args["to"])
                if not target.exists() or version(target) != args.get("expectedVersion"): raise ValueError("Shared file changed while uploading")
                file.replace(target); return dict(path=args["to"])
            if target.exists() or target.is_symlink(): raise ValueError("目标已有同名文件，未覆盖")
            if file.is_dir(): file.rename(target)
            else: _link_or_move_exclusive(file, target)
            return dict(path=args["to"])
        offset, encoded = args["offset"], args["data"]
        if type(offset) is not int or offset < 0 or not isinstance(encoded, str) or len(encoded) > 349528:
            raise ValueError("Invalid transfer chunk")
        data = base64.b64decode(encoded, validate=True)
        if offset == 0: file.parent.mkdir(parents=True, exist_ok=True)
        with file.open("xb" if offset == 0 else "r+b") as stream:
            if os.fstat(stream.fileno()).st_size != offset: raise ValueError("Transfer offset mismatch")
            stream.seek(offset); stream.write(data)
        if args.get("final") and os.name != "nt": file.chmod(args.get("mode") or 0o600)
        return dict(bytes=len(data))
    if operation == "remove-empty-directory":
        if file == root: raise ValueError("Cannot remove the workspace root")
        clean_tunnel_tempdirs(file); file.rmdir()
        return {"removed": True}
    if operation == "remove-directory":
        win_flag = args.get("windows")
        if file == Path(file.anchor) or is_protected_or_ancestor(file, [Path.home().resolve()], windows=win_flag): raise ValueError("不能删除主机根目录或用户主目录")
        raw_candidate = original_root if value in ("", ".") else (Path(value) if Path(value).is_absolute() else (original_root / value))
        if file == root:
            if args.get("allowRoot") is not True:
                locate(value, True)
            if root_is_symlink: raise ValueError("工作目录不是普通文件夹，请选择 only employee")
        else:
            if raw_candidate.is_symlink() or (root / value).is_symlink(): raise ValueError("工作目录不是普通文件夹，请选择 only employee")
            locate(value, True)
        if is_protected_or_ancestor(file, args.get("protectedPaths", []), windows=win_flag): raise ValueError("工作文件夹仍被其他员工或 Team 使用，请选择 only employee")
        if raw_candidate.is_symlink() or (root / value).is_symlink() or (file.exists() and not file.is_dir()):
            raise ValueError("工作目录不是普通文件夹，请选择 only employee")
        existed = file.exists()
        if not args.get("preview") and existed: clean_tunnel_tempdirs(file); shutil.rmtree(file)
        return {"removed": (not args.get("preview", False)) and existed, "path": str(file)}
    raise ValueError("Unknown transfer operation: " + str(operation))
