"""Read the native Codex live-turn projection for a host without scanning its history."""
import errno
import json
import os
import sqlite3
from contextlib import closing, nullcontext
from pathlib import Path
from uuid import UUID


def writer_owns(path):
    try:
        stream = path.open("rb")
    except FileNotFoundError:
        return False
    with stream:
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(stream.fileno(), msvcrt.LK_NBRLCK, 1)
            else:
                import fcntl

                fcntl.flock(stream.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno in (errno.EACCES, errno.EAGAIN):
                return True
            raise
    return False


def owned_thread_ids(lock_dir):
    for path in lock_dir.glob("*.lock"):
        try:
            UUID(path.stem)
        except ValueError:
            continue
        if writer_owns(path):
            yield path.stem


def open_db(directory, prefix):
    versions = [
        (int(path.stem[len(prefix):]), path)
        for path in directory.glob(prefix + "*.sqlite")
        if path.stem[len(prefix):].isdigit()
    ]
    for _, path in sorted(versions, reverse=True):
        try:
            return sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=0.5)
        except sqlite3.OperationalError:
            continue
    return None


def snapshot():
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    ids = list(owned_thread_ids(home / "thread-writer-locks"))
    if not ids:
        return
    db_dir = Path(os.environ.get("CODEX_SQLITE_HOME") or home)
    catalog = open_db(db_dir, "state_")
    if catalog is None:
        raise RuntimeError("Cannot read the Codex session catalog")
    with closing(catalog):
        columns = {col[1] for col in catalog.execute("PRAGMA table_info(threads)")}

        def field(name, fallback="NULL"):
            return name if name in columns else fallback

        query = (
            "SELECT id, cwd, title, rollout_path, source, archived, "
            + field("name") + ", COALESCE(" + field("created_at_ms") + ", created_at * 1000), "
            + "MAX(COALESCE(" + field("updated_at_ms") + ", updated_at * 1000), COALESCE("
            + field("recency_at_ms") + ", 0)), " + field("attached_thread_parent_id") + ", "
            + field("preview") + " FROM threads WHERE id IN (" + ", ".join("?" for _ in ids) + ")"
        )
        rows = list(catalog.execute(query, ids))

    history = open_db(db_dir, "thread_history_")
    with closing(history) if history is not None else nullcontext():
        for sid, cwd, title, rollout, source, archived, name, created, updated, parent, preview in rows:
            if archived or parent or source == "subagent" or (source or "").startswith('{"subagent":'):
                continue
            if history is not None:
                status = history.execute(
                    "SELECT status FROM thread_turns WHERE thread_id = ? "
                    "ORDER BY rollout_ordinal DESC LIMIT 1",
                    (sid,),
                ).fetchone()
                if status and status[0] != "inProgress":
                    continue
            if not writer_owns(home / "thread-writer-locks" / (sid + ".lock")):
                continue
            label = next((s.strip() for s in (name, title, preview) if s and s.strip()), "Codex Session")
            if rollout:
                try:
                    updated = max(updated, Path(rollout).stat().st_mtime_ns // 1_000_000)
                except OSError:
                    pass
            print("__AEXUS_SESS__:" + json.dumps(dict(
                engine="codex", id=sid, cwd=cwd, title=label.splitlines()[0][:100],
                source_path=rollout, created_at_ms=created, updated_at_ms=updated,
            )))


snapshot()
print("__AEXUS_ACTIVE_OK__")
