//! Embedded POSIX (Python3) and Windows (PowerShell) remote discovery scripts covering all 8 engines.

/// Compact stdlib-only Python3 script that scans all 8 engine stores on Linux/macOS in a single
/// SSH roundtrip, resolves `~` and `realpath(project_cwd)`, and emits `__AEXUS_SESS__:<json>` lines.
pub(crate) const POSIX_REMOTE_DISCOVERY_PY: &str = r##"
import glob, hashlib, json, os, re, sqlite3, sys, urllib.parse
from datetime import datetime, timezone
from pathlib import Path

PREFIX = "__AEXUS_SESS__:"
raw_cwd = sys.argv[1].strip() if len(sys.argv) > 1 else ""
home = os.path.expanduser("~")

def open_ro_sqlite(db_path):
    con = None
    try:
        uri = Path(db_path).resolve().as_uri() + "?mode=ro"
        con = sqlite3.connect(uri, uri=True, timeout=2.0)
        con.execute("PRAGMA query_only = ON")
        con.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        return con
    except Exception:
        if con is not None:
            try: con.close()
            except Exception: pass
        wal_p = db_path + "-wal"
        if os.path.isfile(wal_p) and os.path.getsize(wal_p) > 0:
            raise
        q_db = urllib.parse.quote(db_path, safe="/:\\")
        con2 = sqlite3.connect(f"file:{q_db}?mode=ro&immutable=1", uri=True, timeout=2.0)
        con2.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        return con2

def norm(p):
    if not p: return ""
    p = p.strip().replace("\\", "/")
    if len(p) >= 3 and p[0] == "/" and p[1].isalpha() and p[2] == ":":
        p = p[1:]
    if p == "~": p = home
    elif p.startswith("~/"): p = home.rstrip("/") + "/" + p[2:]
    trimmed = p.rstrip("/")
    if not trimmed and p.startswith("/"):
        trimmed = "/"
    p = trimmed
    if p.startswith("/private/var/"): p = "/var/" + p[len("/private/var/"):]
    elif p == "/private/var": p = "/var"
    elif p.startswith("/private/tmp/"): p = "/tmp/" + p[len("/private/tmp/"):]
    elif p == "/private/tmp": p = "/tmp"
    return p

targets = []
if raw_cwd:
    n1 = norm(raw_cwd)
    if n1: targets.append(n1)
    try:
        rp = norm(os.path.realpath(os.path.expanduser(raw_cwd)))
        if rp and rp not in targets: targets.append(rp)
    except Exception: pass

def matches_cwd(cand):
    if not targets: return True
    nc = norm(cand)
    return bool(nc) and any(nc == t or nc.startswith(t + "/") for t in targets)

def clean_title(s, fallback):
    if not isinstance(s, str): return fallback
    s = " ".join(s.strip().split())
    return s[:100] if s else fallback

SKIP_PFX = (
    "<local-command-caveat>", "<command-name>", "<system-reminder>", "<task-notification>",
    "[Request interrupted", "# AGENTS.md", "<environment_context>", "<permissions",
)

def is_real_user_text(s):
    if not isinstance(s, str): return False
    t = s.strip()
    return bool(t) and not any(t.startswith(p) for p in SKIP_PFX)

def extract_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                t = item.get("text") or item.get("content")
                if isinstance(t, str):
                    parts.append(t)
        return " ".join(parts)
    return ""

MIN_VALID_EPOCH_MS = 946_684_800_000
_FRAC_NANOS_RE = re.compile(r"\.(\d{6})\d+")
_TZ_COMPACT_RE = re.compile(r"([+-]\d{2})(\d{2})$")

def norm_ts_ms(v, fallback):
    if v is None or isinstance(v, bool):
        return int(fallback)
    if isinstance(v, (int, float)):
        iv = int(v)
        if iv <= 0:
            return int(fallback)
        if iv < 10_000_000_000:
            ms = iv * 1000
        else:
            ms = iv
            while ms > 10_000_000_000_000:
                ms //= 1000
        return ms if ms > MIN_VALID_EPOCH_MS else int(fallback)
    if isinstance(v, str):
        s = v.strip()
        if not s or s.startswith("0001-01-01") or s.startswith("0000-"):
            return int(fallback)
        if s.lstrip("-").isdigit():
            return norm_ts_ms(int(s), fallback)
        try:
            iso = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
            iso = _FRAC_NANOS_RE.sub(r".\1", iso)
            iso = _TZ_COMPACT_RE.sub(r"\1:\2", iso)
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ms = int(dt.timestamp() * 1000)
            return ms if ms > MIN_VALID_EPOCH_MS else int(fallback)
        except Exception:
            return int(fallback)
    return int(fallback)

def uri_to_paths(raw):
    if not isinstance(raw, str):
        return []
    s = raw.strip()
    if not s:
        return []
    if s.startswith("["):
        try:
            arr = json.loads(s)
            if isinstance(arr, list):
                out = []
                for item in arr:
                    for p in uri_to_paths(item):
                        if p and p not in out:
                            out.append(p)
                if out:
                    return out
        except Exception:
            pass
    if s.startswith("file://"):
        rest = s[len("file://"):]
        if rest.startswith("localhost/"):
            rest = rest[len("localhost"):]
        elif rest == "localhost":
            rest = "/"
        rest = rest.split("?", 1)[0].split("#", 1)[0]
        try:
            dec = urllib.parse.unquote(rest, encoding="utf-8", errors="replace")
        except TypeError:
            dec = urllib.parse.unquote(rest)
        if len(dec) >= 3 and dec[0] == "/" and dec[1].isalpha() and dec[2] == ":":
            dec = dec[1:]
        return [dec] if dec else []
    if s.startswith("/") or (len(s) >= 2 and s[0].isalpha() and s[1] == ":"):
        return [s]
    return []

def uri_to_path(raw):
    paths = uri_to_paths(raw)
    if not paths:
        return ""
    if targets:
        for p in paths:
            if matches_cwd(p):
                return p
    return paths[0]

def emit(engine, sid, title, cwd, created_ms, updated_ms, src):
    if not sid:
        return
    obj = {
        "engine": engine,
        "id": str(sid),
        "title": clean_title(title, f"{engine.title()} Session"),
        "cwd": cwd or (targets[0] if targets else ""),
        "created_at_ms": int(created_ms),
        "updated_at_ms": int(updated_ms),
        "source_path": src or "",
    }
    line_str = PREFIX + json.dumps(obj, ensure_ascii=False) + "\n"
    try:
        sys.stdout.buffer.write(line_str.encode("utf-8", "replace"))
        sys.stdout.buffer.flush()
    except Exception:
        sys.stdout.write(PREFIX + json.dumps(obj, ensure_ascii=True) + "\n")

def claude_slug(c):
    c = c.strip().rstrip("/\\") or "/"
    return re.sub(r"[^A-Za-z0-9-]", "-", c)

# 1. Claude Code
claude_root = os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home, ".claude"), "projects")
if os.path.isdir(claude_root):
    files = []
    seen = set()
    if targets:
        slugs = list(dict.fromkeys(claude_slug(t) for t in targets))
        for slug in slugs:
            d = os.path.join(claude_root, slug)
            if os.path.isdir(d):
                for name in os.listdir(d):
                    if name.endswith(".jsonl") and not name.startswith("agent-"):
                        fp = os.path.join(d, name)
                        if fp not in seen and os.path.isfile(fp):
                            seen.add(fp)
                            try:
                                st = os.stat(fp)
                                files.append((st.st_mtime, st.st_ctime, fp, True))
                            except OSError:
                                pass
    if not files:
        for fp in glob.glob(os.path.join(claude_root, "*", "*.jsonl")):
            if os.path.basename(fp).startswith("agent-"):
                continue
            if fp not in seen and os.path.isfile(fp):
                seen.add(fp)
                try:
                    st = os.stat(fp)
                    files.append((st.st_mtime, st.st_ctime, fp, False))
                except OSError:
                    pass
    files.sort(key=lambda x: x[0], reverse=True)
    emitted = 0
    for mtime, ctime, fp, slug_hit in files:
        if emitted >= 160:
            break
        sid = None; cwd = ""; custom_title = None; agent_name = None; first_user = None; is_side = False
        try:
            with open(fp, "rb") as f:
                for _ in range(120):
                    raw = f.readline()
                    if not raw:
                        break
                    if len(raw) > 524288:
                        continue
                    try:
                        ev = json.loads(raw.decode("utf-8", "replace"))
                    except Exception:
                        continue
                    if not isinstance(ev, dict):
                        continue
                    if ev.get("isSidechain") is True:
                        is_side = True
                        break
                    if not sid and isinstance(ev.get("sessionId"), str) and ev["sessionId"].strip():
                        sid = ev["sessionId"].strip()
                    if not cwd and isinstance(ev.get("cwd"), str) and ev["cwd"].strip():
                        cwd = ev["cwd"].strip()
                    t = ev.get("type")
                    if t == "custom-title" and isinstance(ev.get("customTitle"), str):
                        custom_title = ev["customTitle"]
                    elif t == "agent-name" and isinstance(ev.get("agentName"), str):
                        agent_name = ev["agentName"]
                    elif t == "user" and not first_user and not ev.get("isMeta"):
                        msg = ev.get("message")
                        txt = extract_text(msg.get("content") if isinstance(msg, dict) else ev.get("content"))
                        if is_real_user_text(txt):
                            first_user = txt
                f.seek(0, os.SEEK_END)
                sz = f.tell()
                if sz > 16384:
                    f.seek(max(0, sz - 24576))
                    for raw in f.read().splitlines():
                        if b"custom-title" not in raw and b"agent-name" not in raw:
                            continue
                        try:
                            ev = json.loads(raw.decode("utf-8", "replace"))
                        except Exception:
                            continue
                        if not isinstance(ev, dict):
                            continue
                        t = ev.get("type")
                        if t == "custom-title" and isinstance(ev.get("customTitle"), str):
                            custom_title = ev["customTitle"]
                        elif t == "agent-name" and isinstance(ev.get("agentName"), str):
                            agent_name = ev["agentName"]
        except Exception:
            continue
        if is_side:
            continue
        if not sid:
            sid = os.path.splitext(os.path.basename(fp))[0]
        if targets and not slug_hit and not matches_cwd(cwd):
            continue
        if targets and cwd and not matches_cwd(cwd):
            continue
        # Claude Code resolves `--resume <id>` by encoding `$PWD` into `<config>/projects/<slug>`.
        # If the JSONL recorded a transient or deleted subdirectory whose slug does not match
        # the project folder (or that no longer exists), prefer the matching project target root.
        effective_cwd = cwd
        if slug_hit and targets:
            parent_slug = os.path.basename(os.path.dirname(fp))
            matched_target = next((t for t in targets if claude_slug(t) == parent_slug), targets[0])
            if not effective_cwd or claude_slug(effective_cwd) != parent_slug or not os.path.isdir(effective_cwd):
                effective_cwd = matched_target
        elif not effective_cwd and targets:
            effective_cwd = targets[0]
        title = custom_title or agent_name or first_user or "Claude Code Session"
        emit("claude", sid, title, effective_cwd, ctime * 1000, mtime * 1000, fp)
        emitted += 1

# 2. Codex — query state_*.sqlite catalog first (filtering subagents/archived), then supplement from sessions/*.jsonl
codex_home = os.environ.get("CODEX_HOME") or os.environ.get("CODEX_SQLITE_HOME") or os.path.join(home, ".codex")
codex_db_dir = os.environ.get("CODEX_SQLITE_HOME") or codex_home
if os.path.isdir(codex_home) or os.path.isdir(codex_db_dir):
    index_titles = {}
    idx_path = os.path.join(codex_home, "session_index.jsonl")
    if os.path.isfile(idx_path):
        try:
            with open(idx_path, "rb") as f:
                for raw in f:
                    try:
                        ev = json.loads(raw.decode("utf-8", "replace"))
                    except Exception:
                        continue
                    tid = ev.get("id")
                    tn = ev.get("thread_name")
                    if isinstance(tid, str) and isinstance(tn, str) and tn.strip():
                        index_titles[tid.strip()] = tn.strip()
        except Exception:
            pass
    codex_seen = set()
    codex_excluded = set()
    emitted = 0
    if os.path.isdir(codex_db_dir):
        state_dbs = []
        try:
            for nm in os.listdir(codex_db_dir):
                if nm.startswith("state_") and nm.endswith(".sqlite"):
                    ver = nm[len("state_"):-len(".sqlite")]
                    if ver.isdigit():
                        state_dbs.append((int(ver), os.path.join(codex_db_dir, nm)))
        except OSError:
            pass
        state_dbs.sort(key=lambda x: x[0], reverse=True)
        for _, sdb in state_dbs:
            con = None
            try:
                con = open_ro_sqlite(sdb)
                cols = {r[1] for r in con.execute("PRAGMA table_info(threads)").fetchall()}
                def cfield(c, fb="NULL"):
                    return c if c in cols else fb
                q = (
                    "SELECT id, cwd, title, rollout_path, source, archived, "
                    + cfield("name") + ", COALESCE(" + cfield("created_at_ms") + ", created_at * 1000), "
                    + "MAX(COALESCE(" + cfield("updated_at_ms") + ", updated_at * 1000), COALESCE("
                    + cfield("recency_at_ms") + ", 0)), " + cfield("attached_thread_parent_id") + ", "
                    + cfield("preview") + " FROM threads ORDER BY updated_at DESC LIMIT 800"
                )
                for row in con.execute(q).fetchall():
                    if emitted >= 180:
                        break
                    sid, cwd, title_col, rollout, source, archived, name_col, c_ms, u_ms, parent_id, preview_col = row
                    if not sid:
                        continue
                    s_src = source or ""
                    if archived or parent_id or s_src == "subagent" or s_src.startswith('{"subagent":'):
                        codex_excluded.add(sid)
                        continue
                    lbl = next((x.strip() for x in (name_col, index_titles.get(sid), title_col, preview_col) if isinstance(x, str) and x.strip()), None)
                    if not lbl and (not rollout or not os.path.isfile(rollout)):
                        continue
                    eff_cwd = cwd or ""
                    if targets and not matches_cwd(eff_cwd):
                        codex_seen.add(sid)
                        continue
                    codex_seen.add(sid)
                    u_final = norm_ts_ms(u_ms, 0)
                    c_final = norm_ts_ms(c_ms, u_final)
                    if rollout and os.path.isfile(rollout):
                        try:
                            u_final = max(u_final, int(os.stat(rollout).st_mtime * 1000))
                        except OSError:
                            pass
                    emit("codex", sid, lbl or f"Codex Session {sid[:8]}", eff_cwd, c_final, u_final, rollout or sdb)
                    emitted += 1
                break
            except Exception:
                pass
            finally:
                if con is not None:
                    try: con.close()
                    except Exception: pass

    cfiles = []
    for sub in ("sessions",):
        root = os.path.join(codex_home, sub)
        if not os.path.isdir(root):
            continue
        for dirpath, _, names in os.walk(root):
            for name in names:
                if name.endswith(".jsonl"):
                    fp = os.path.join(dirpath, name)
                    try:
                        st = os.stat(fp)
                        cfiles.append((st.st_mtime, st.st_ctime, fp))
                    except OSError:
                        pass
    cfiles.sort(key=lambda x: x[0], reverse=True)
    uuid_re = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
    def rollout_stem_uuid(stem_s):
        if len(stem_s) >= 73 and stem_s[-37] == "_":
            c1, c2 = stem_s[-73:-37], stem_s[-36:]
            if uuid_re.match(c1) and uuid_re.match(c2):
                return c1
        if len(stem_s) >= 36 and uuid_re.match(stem_s[-36:]):
            return stem_s[-36:]
        return ""
    for mtime, ctime, fp in cfiles:
        if emitted >= 180:
            break
        stem_base = os.path.splitext(os.path.basename(fp))[0]
        tail_uuid = rollout_stem_uuid(stem_base)
        if tail_uuid and (tail_uuid in codex_seen or tail_uuid in codex_excluded):
            continue
        sid = None; cwd = ""; nickname = None; first_user = None; is_sub = False
        try:
            with open(fp, "rb") as f:
                for _ in range(90):
                    raw = f.readline()
                    if not raw:
                        break
                    if len(raw) > 524288:
                        continue
                    try:
                        ev = json.loads(raw.decode("utf-8", "replace"))
                    except Exception:
                        continue
                    if not isinstance(ev, dict):
                        continue
                    et = ev.get("type")
                    payload = ev.get("payload") if isinstance(ev.get("payload"), dict) else {}
                    if et == "session_meta":
                        src_v = payload.get("source")
                        parent_t = payload.get("parent_thread_id") or (
                            ((src_v.get("subagent") or {}).get("thread_spawn") or {}).get("parent_thread_id")
                            if isinstance(src_v, dict)
                            else None
                        )
                        if parent_t or src_v == "subagent" or (isinstance(src_v, dict) and "subagent" in src_v):
                            is_sub = True
                            break
                        if not sid and isinstance(payload.get("id"), str) and payload["id"].strip():
                            sid = payload["id"].strip()
                        if not cwd and isinstance(payload.get("cwd"), str) and payload["cwd"].strip():
                            cwd = payload["cwd"].strip()
                        if not nickname and isinstance(payload.get("agent_nickname"), str) and payload["agent_nickname"].strip():
                            nickname = payload["agent_nickname"].strip()
                    elif et == "event_msg" and not first_user:
                        pt = payload.get("type")
                        if pt == "user_message":
                            txt = payload.get("message") or extract_text(payload.get("content"))
                            if is_real_user_text(txt):
                                first_user = txt
                        elif pt == "item_completed":
                            item = payload.get("item") if isinstance(payload.get("item"), dict) else {}
                            if item.get("type") in ("UserMessage", "userMessage"):
                                txt = item.get("text") or extract_text(item.get("content"))
                                if is_real_user_text(txt):
                                    first_user = txt
                    elif et == "response_item" and not first_user:
                        if payload.get("role") == "user":
                            txt = extract_text(payload.get("content"))
                            if is_real_user_text(txt):
                                first_user = txt
        except Exception:
            continue
        if is_sub:
            continue
        if not sid:
            sid = tail_uuid or stem_base
        if sid in codex_seen or sid in codex_excluded:
            continue
        codex_seen.add(sid)
        if targets and not matches_cwd(cwd):
            continue
        title = index_titles.get(sid) or nickname or first_user or "Codex Session"
        emit("codex", sid, title, cwd, ctime * 1000, mtime * 1000, fp)
        emitted += 1

# 3 & 4. OpenCode & Kilo (SQLite)
xdg_data = os.environ.get("XDG_DATA_HOME") or os.path.join(home, ".local/share")
for eng, db_path in (
    ("opencode", os.path.join(xdg_data, "opencode", "opencode.db")),
    ("kilo", os.path.join(xdg_data, "kilo", "kilo.db")),
):
    if not os.path.isfile(db_path):
        continue
    con = None
    try:
        con = open_ro_sqlite(db_path)
        cur = con.cursor()
        cur.execute("SELECT id, title, directory, time_created, time_updated FROM session WHERE time_archived IS NULL AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 3000")
        emitted = 0
        for row in cur.fetchall():
            if emitted >= 200:
                break
            sid, title, directory, tc, tu = row
            if targets and not matches_cwd(directory or ""):
                continue
            c_ms = norm_ts_ms(tc or tu or 0, 0)
            u_ms = norm_ts_ms(tu or tc or 0, c_ms)
            emit(eng, sid, title or f"{eng.title()} Session", directory or "", c_ms, u_ms, db_path)
            emitted += 1
    except Exception:
        pass
    finally:
        if con is not None:
            try:
                con.close()
            except Exception:
                pass

# 5. DeepSeek Harness (dsh) — scan projcache first (filtering subagents) and resolve .jsonl.zstd/.jsonl
dsh_home = os.environ.get("DSH_HOME") or os.path.join(home, ".dsh")
dsh_transcript_idx = {}
dsh_sess_root = os.path.join(dsh_home, "sessions")
if os.path.isdir(dsh_sess_root):
    for ws in os.listdir(dsh_sess_root):
        ws_dir = os.path.join(dsh_sess_root, ws)
        if not os.path.isdir(ws_dir):
            continue
        for sid_dir in os.listdir(ws_dir):
            sdir = os.path.join(ws_dir, sid_dir)
            if not os.path.isdir(sdir):
                continue
            zstd_cand = None
            plain_cand = None
            for fname in os.listdir(sdir):
                if fname.endswith(".jsonl.zstd") or fname.endswith(".jsonl.zst"):
                    zstd_cand = os.path.join(sdir, fname)
                elif fname.endswith(".jsonl"):
                    plain_cand = os.path.join(sdir, fname)
            chosen = zstd_cand or plain_cand
            if chosen:
                dsh_transcript_idx[sid_dir] = chosen

dsh_projcache = os.path.join(dsh_home, "storages", "session_projcache", "sessions")
dsh_emitted = 0
if os.path.isdir(dsh_projcache):
    pfiles = []
    for fname in os.listdir(dsh_projcache):
        if fname.endswith(".json"):
            fp = os.path.join(dsh_projcache, fname)
            if os.path.isfile(fp):
                try:
                    st = os.stat(fp)
                    pfiles.append((st.st_mtime, st.st_ctime, fp))
                except OSError:
                    pass
    pfiles.sort(key=lambda x: x[0], reverse=True)
    for mtime, ctime, fp in pfiles:
        if dsh_emitted >= 150:
            break
        try:
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                raw_obj = json.load(f)
        except Exception:
            continue
        if not isinstance(raw_obj, dict):
            continue
        rec = raw_obj.get("record") if isinstance(raw_obj.get("record"), dict) else raw_obj
        ident = rec.get("identity") if isinstance(rec.get("identity"), dict) else {}
        rows = rec.get("rows") if isinstance(rec.get("rows"), dict) else {}
        origin = ident.get("origin") or rec.get("origin")
        parent_id = ident.get("parentId") or rec.get("parentId")
        if origin == "subagent" or (isinstance(parent_id, str) and parent_id.strip()):
            continue
        sid = ident.get("id") or rec.get("id") or os.path.splitext(os.path.basename(fp))[0]
        wd_row = rows.get("workingDirectory") if isinstance(rows.get("workingDirectory"), dict) else {}
        cwd = wd_row.get("val") or ident.get("cwd") or rec.get("cwd") or ""
        if targets and not matches_cwd(cwd):
            continue
        title_row = rows.get("title") if isinstance(rows.get("title"), dict) else {}
        proj = rec.get("proj") if isinstance(rec.get("proj"), dict) else {}
        title = title_row.get("val") or proj.get("title") or rec.get("title") or f"DSH Session {str(sid)[:8]}"
        meta_row = rows.get("sessionListMetadata") if isinstance(rows.get("sessionListMetadata"), dict) else {}
        meta_val = meta_row.get("val") if isinstance(meta_row.get("val"), dict) else {}
        created_ms = norm_ts_ms(ident.get("createdAt"), ctime * 1000)
        updated_ms = max(
            int(mtime * 1000),
            norm_ts_ms(meta_val.get("lastPromptAt"), 0),
            norm_ts_ms(proj.get("updatedAt") or rec.get("updatedAt"), 0),
        )
        src = dsh_transcript_idx.get(sid, fp)
        emit("dsh", sid, title, cwd, created_ms, updated_ms, src)
        dsh_emitted += 1
elif os.path.isdir(dsh_sess_root):
    for sid, fp in list(dsh_transcript_idx.items())[:150]:
        try:
            st = os.stat(fp)
            emit("dsh", sid, f"DSH Session {sid[:8]}", "", st.st_ctime * 1000, st.st_mtime * 1000, fp)
        except OSError:
            pass

# 6. Cline & Kilo globalStorage — scan data/sessions/, data/tasks/, and IDE globalStorage
def scan_cline_like_tasks(eng_name, label_pfx, roots_list):
    items = []
    seen_ids = set()
    for root in roots_list:
        if not os.path.isdir(root):
            continue
        try:
            tids = os.listdir(root)
        except OSError:
            continue
        for tid in tids:
            tdir = os.path.join(root, tid)
            if not os.path.isdir(tdir):
                continue
            src = None
            for cand_name in (f"{tid}.messages.json", "api_conversation_history.json", "ui_messages.json"):
                cand = os.path.join(tdir, cand_name)
                if os.path.isfile(cand):
                    src = cand
                    break
            if not src:
                continue
            try:
                st = os.stat(src)
                items.append((st.st_mtime, st.st_ctime, tid, tdir, src))
            except OSError:
                pass
    items.sort(key=lambda x: x[0], reverse=True)
    em_cnt = 0
    for mtime, ctime, tid, tdir, src in items:
        if em_cnt >= 150:
            break
        if tid in seen_ids:
            continue
        cwd = ""; title = None; is_sub = False
        for meta_name in (f"{tid}.json", "metadata.json", "task_metadata.json"):
            meta_fp = os.path.join(tdir, meta_name)
            if not os.path.isfile(meta_fp):
                continue
            try:
                with open(meta_fp, "r", encoding="utf-8", errors="replace") as f:
                    meta = json.load(f)
                if isinstance(meta, dict):
                    if meta.get("isSubagent") or meta.get("is_subagent"):
                        is_sub = True
                        break
                    for k in ("cwd", "workspace_root", "workspaceRoot", "workspace", "workspacePath", "root"):
                        if isinstance(meta.get(k), str) and meta[k]:
                            cwd = meta[k]; break
                    if not title:
                        if isinstance(meta.get("title"), str) and meta["title"].strip():
                            title = meta["title"]
                        elif isinstance(meta.get("prompt"), str) and meta["prompt"].strip():
                            m_u = re.search(r"<user_input[^>]*>\s*(.*?)\s*</user_input>", meta["prompt"], re.S)
                            title = m_u.group(1) if m_u else meta["prompt"]
                    if not cwd and isinstance(meta.get("files_in_context"), list):
                        for fi in meta["files_in_context"]:
                            if isinstance(fi, dict) and isinstance(fi.get("path"), str) and os.path.isabs(fi["path"]):
                                cwd = os.path.dirname(fi["path"]); break
                break
            except Exception:
                pass
        if is_sub:
            continue
        if not title or not cwd:
            try:
                with open(src, "r", encoding="utf-8", errors="replace") as f:
                    raw_head = f.read(65536)
                data = json.loads(raw_head) if len(raw_head) < 65536 else None
                if isinstance(data, dict) and isinstance(data.get("messages"), list):
                    data = data["messages"]
                if isinstance(data, list):
                    for item in data[:12]:
                        if not isinstance(item, dict):
                            continue
                        if item.get("role") == "user" or item.get("say") == "task":
                            txt = extract_text(item.get("content") or item.get("text"))
                            if not cwd:
                                m = re.search(r"Current Working Directory \(([^)]+)\)", txt)
                                if m:
                                    cwd = m.group(1).strip()
                            if not title and is_real_user_text(txt):
                                m2 = re.search(r"<(?:task|user_input[^>]*)>\s*(.*?)\s*</(?:task|user_input)>", txt, re.S)
                                title = m2.group(1) if m2 else txt
                            if title and cwd:
                                break
            except Exception:
                pass
        if targets and not matches_cwd(cwd):
            continue
        seen_ids.add(tid)
        emit(eng_name, tid, title or f"{label_pfx} Session {tid[:8]}", cwd, ctime * 1000, mtime * 1000, src)
        em_cnt += 1

def ide_gs_roots(ext_id):
    out_r = [os.path.join(home, f".aexus-code/exthost-storage/global/{ext_id}/tasks")]
    for app_nm in ("Code", "Code - Insiders", "Cursor", "Antigravity", "Windsurf", "VSCodium"):
        out_r.append(os.path.join(home, ".config", app_nm, "User", "globalStorage", ext_id, "tasks"))
        out_r.append(os.path.join(home, "Library", "Application Support", app_nm, "User", "globalStorage", ext_id, "tasks"))
    for srv_nm in (".vscode-server", ".vscode-server-insiders", ".cursor-server", ".antigravity-server", ".windsurf-server", ".vscodium-server", ".openvscode-server"):
        out_r.append(os.path.join(home, srv_nm, "data", "User", "globalStorage", ext_id, "tasks"))
    return out_r

cline_env_dir = os.environ.get("CLINE_DIR")
cline_base = cline_env_dir or os.path.join(home, ".cline")
cline_roots = [
    os.path.join(cline_base, "data", "sessions"),
    os.path.join(cline_base, "data", "tasks"),
]
if not cline_env_dir:
    cline_roots.extend(ide_gs_roots("saoudrizwan.claude-dev"))
scan_cline_like_tasks("cline", "Cline", cline_roots)
scan_cline_like_tasks("kilo", "Kilo", ide_gs_roots("kilocode.kilo-code"))

# 7. Pi
pi_root = os.environ.get("PI_CODING_AGENT_SESSION_DIR") or os.path.join(os.environ.get("PI_CODING_AGENT_DIR") or os.path.join(home, ".pi/agent"), "sessions")
if os.path.isdir(pi_root):
    pfiles = []
    for dirpath, _, names in os.walk(pi_root):
        for name in names:
            if name.endswith(".jsonl"):
                fp = os.path.join(dirpath, name)
                try:
                    st = os.stat(fp)
                    pfiles.append((st.st_mtime, st.st_ctime, fp))
                except OSError:
                    pass
    pfiles.sort(key=lambda x: x[0], reverse=True)
    emitted = 0
    for mtime, ctime, fp in pfiles:
        if emitted >= 180:
            break
        sid = None; cwd = ""; title = None
        try:
            with open(fp, "rb") as f:
                for _ in range(60):
                    raw = f.readline()
                    if not raw:
                        break
                    if len(raw) > 262144:
                        continue
                    try:
                        ev = json.loads(raw.decode("utf-8", "replace"))
                    except Exception:
                        continue
                    if not isinstance(ev, dict):
                        continue
                    if ev.get("type") == "session":
                        if isinstance(ev.get("id"), str):
                            sid = ev["id"]
                        if isinstance(ev.get("cwd"), str):
                            cwd = ev["cwd"]
                    elif ev.get("type") == "session_info" and isinstance(ev.get("name"), str) and ev["name"].strip():
                        title = ev["name"]
                    elif ev.get("type") == "message" and not title:
                        msg = ev.get("message")
                        if isinstance(msg, dict) and msg.get("role") == "user":
                            txt = extract_text(msg.get("content"))
                            if is_real_user_text(txt):
                                title = txt
        except Exception:
            continue
        if not sid:
            sid = os.path.splitext(os.path.basename(fp))[0]
        if targets and not matches_cwd(cwd):
            continue
        emit("pi", sid, title or "Pi Session", cwd, ctime * 1000, mtime * 1000, fp)
        emitted += 1

# 8. Antigravity (agy) — query conversation_summaries.db across homes, handle 0001-01-01 sentinels & conversations/*.db
agy_seen = set()
agy_emitted = 0
for agy_root in (
    os.path.join(home, ".gemini", "antigravity"),
    os.path.join(home, ".gemini", "antigravity-cli"),
    os.path.join(home, ".gemini", "antigravity-ide"),
    os.path.join(home, ".gemini", "gemini"),
    os.path.join(home, ".local", "share", "devspace", "agy-home"),
):
    if not os.path.isdir(agy_root):
        continue
    db_path = os.path.join(agy_root, "conversation_summaries.db")
    if agy_root.endswith("devspace/agy-home"):
        try:
            if not os.path.isfile(db_path) or os.path.getsize(db_path) <= 0:
                continue
        except OSError:
            continue
    found_from_db = False
    if os.path.isfile(db_path):
        con = None
        try:
            if os.path.getsize(db_path) <= 0:
                raise OSError("empty db")
            db_mtime_ms = int(os.stat(db_path).st_mtime * 1000)
            con = open_ro_sqlite(db_path)
            cur = con.cursor()
            child_ids = set()
            try:
                pcols = [r[1] for r in cur.execute("PRAGMA table_info(conversation_parents)").fetchall()]
                c_col = next((c for c in ("conversation_id", "child_conversation_id", "child_id") if c in pcols), None)
                p_col = next((c for c in ("parent_conversation_id", "parent_id", "root_conversation_id") if c in pcols), None)
                if c_col and p_col:
                    for cr, pr in cur.execute(f"SELECT {c_col}, {p_col} FROM conversation_parents").fetchall():
                        if cr and pr and str(pr).strip():
                            child_ids.add(str(cr))
            except Exception:
                pass
            try:
                cur.execute("SELECT conversation_id, title, preview, last_modified_time, workspace_uris, step_count FROM conversation_summaries WHERE parent_conversation_id = '' AND killed = 0 ORDER BY last_modified_time DESC LIMIT 3000")
            except Exception:
                cur.execute("SELECT conversation_id, title, preview, last_modified_time, workspace_uris, -1 FROM conversation_summaries WHERE parent_conversation_id = '' AND killed = 0 ORDER BY last_modified_time DESC LIMIT 3000")
            for cid, title_raw, preview_raw, lm, ws_uris, step_cnt in cur.fetchall():
                if agy_emitted >= 200:
                    break
                if not cid or cid in agy_seen or cid in child_ids:
                    continue
                logs_dir = os.path.join(agy_root, "brain", cid, ".system_generated", "logs")
                full_p = os.path.join(logs_dir, "transcript_full.jsonl")
                comp_p = os.path.join(logs_dir, "transcript.jsonl")
                conv_db = os.path.join(agy_root, "conversations", cid + ".db")
                conv_wal = os.path.join(agy_root, "conversations", cid + ".db-wal")
                conv_pb = os.path.join(agy_root, "conversations", cid + ".pb")
                meta_p = os.path.join(agy_root, "brain", cid, "metadata.json")
                artifact_paths = [p for p in (full_p, comp_p, conv_db, conv_pb) if os.path.isfile(p)]
                has_artifact = len(artifact_paths) > 0
                t_clean = (title_raw or "").strip()
                p_clean = (preview_raw or "").strip()
                sc = int(step_cnt) if step_cnt is not None else -1
                if not t_clean and not p_clean and not has_artifact and sc <= 0:
                    continue
                ws_paths = uri_to_paths(ws_uris or "")
                if targets:
                    matched_ws = next((p for p in ws_paths if matches_cwd(p)), None)
                    if not matched_ws:
                        continue
                    cwd = matched_ws
                else:
                    cwd = ws_paths[0] if ws_paths else ""
                src = artifact_paths[0] if artifact_paths else comp_p
                ts_ms = norm_ts_ms(lm, 0)
                art_mtime_ms = 0
                for ap in artifact_paths + ([meta_p] if os.path.isfile(meta_p) else []):
                    try:
                        art_mtime_ms = max(art_mtime_ms, int(os.stat(ap).st_mtime * 1000))
                    except OSError:
                        pass
                if os.path.isfile(conv_wal):
                    try:
                        wst = os.stat(conv_wal)
                        if wst.st_size > 0:
                            art_mtime_ms = max(art_mtime_ms, int(wst.st_mtime * 1000))
                    except OSError:
                        pass
                if ts_ms <= MIN_VALID_EPOCH_MS:
                    if art_mtime_ms > MIN_VALID_EPOCH_MS:
                        ts_ms = art_mtime_ms
                    elif sc > 0 and db_mtime_ms > MIN_VALID_EPOCH_MS:
                        ts_ms = db_mtime_ms
                    else:
                        continue
                else:
                    ts_ms = max(ts_ms, art_mtime_ms)
                agy_seen.add(cid)
                found_from_db = True
                emit("antigravity", cid, t_clean or p_clean or f"Antigravity Session {cid[:8]}", cwd, ts_ms, ts_ms, src)
                agy_emitted += 1
        except Exception:
            pass
        finally:
            if con is not None:
                try: con.close()
                except Exception: pass
    if found_from_db or agy_root.endswith("devspace/agy-home"):
        continue
    brain_dir = os.path.join(agy_root, "brain")
    if os.path.isdir(brain_dir):
        bdirs = []
        for idx_b, cid in enumerate(os.listdir(brain_dir)):
            if idx_b >= 600:
                break
            cdir = os.path.join(brain_dir, cid)
            if cid in agy_seen or not os.path.isdir(cdir):
                continue
            try:
                st = os.stat(cdir)
                bdirs.append((st.st_mtime, st.st_ctime, cid, cdir))
            except OSError:
                pass
        bdirs.sort(key=lambda x: x[0], reverse=True)
        for mtime, ctime, cid, cdir in bdirs:
            if agy_emitted >= 200:
                break
            cwd = ""; title = None; src = ""
            for cand in (
                os.path.join(cdir, ".system_generated", "logs", "transcript_full.jsonl"),
                os.path.join(cdir, ".system_generated", "logs", "transcript.jsonl"),
                os.path.join(agy_root, "conversations", cid + ".db"),
                os.path.join(agy_root, "conversations", cid + ".pb"),
            ):
                if os.path.isfile(cand):
                    src = cand
                    try: mtime = max(mtime, os.stat(cand).st_mtime)
                    except OSError: pass
                    break
            meta_path = os.path.join(cdir, "metadata.json")
            if os.path.isfile(meta_path):
                try:
                    with open(meta_path, "r", encoding="utf-8", errors="replace") as f:
                        m = json.load(f)
                    if isinstance(m, dict):
                        title = m.get("title") or m.get("summary")
                        cwd = uri_to_path(m.get("workspace") or m.get("cwd") or "") or (m.get("workspace") or m.get("cwd") or "")
                except Exception: pass
            if (not title or not cwd) and src.endswith(".jsonl"):
                try:
                    with open(src, "rb") as f:
                        for _ in range(40):
                            raw = f.readline()
                            if not raw: break
                            if len(raw) > 262144: continue
                            try: ev = json.loads(raw.decode("utf-8", "replace"))
                            except Exception: continue
                            if not isinstance(ev, dict): continue
                            if not title and ev.get("type") == "USER_INPUT" and isinstance(ev.get("content"), str) and is_real_user_text(ev["content"]):
                                title = ev["content"]
                            if not cwd and isinstance(ev.get("workspace"), str): cwd = ev["workspace"]
                except Exception: pass
            if targets and not matches_cwd(cwd): continue
            agy_seen.add(cid)
            emit("antigravity", cid, title or f"Antigravity Session {cid[:8]}", cwd, ctime * 1000, mtime * 1000, src or cdir)
            agy_emitted += 1

# 9. Gemini CLI (~/.gemini/tmp/*/chats/session-*.json) -> EngineKind::Antigravity
gem_root = os.environ.get("GEMINI_CLI_HOME") or os.path.join(home, ".gemini")
gem_tmp = os.path.join(gem_root, "tmp")
if os.path.isdir(gem_tmp):
    gem_hash_cwd = {}
    for t_cwd in targets:
        for v_cwd in (t_cwd, t_cwd.rstrip("/")):
            if v_cwd:
                gem_hash_cwd[hashlib.sha256(v_cwd.encode("utf-8", "replace")).hexdigest()] = t_cwd
    for pj_rel in ("projects.json", os.path.join("tmp", "projects.json")):
        pj_fp = os.path.join(gem_root, pj_rel)
        if os.path.isfile(pj_fp):
            try:
                with open(pj_fp, "r", encoding="utf-8", errors="replace") as f:
                    pobj = json.load(f)
                mp = pobj.get("projects") if isinstance(pobj, dict) and isinstance(pobj.get("projects"), dict) else (pobj if isinstance(pobj, dict) else {})
                for k, v in mp.items():
                    if isinstance(k, str) and isinstance(v, str):
                        if "/" in k or "\\" in k:
                            gem_hash_cwd[v.strip()] = k.strip()
                            gem_hash_cwd[hashlib.sha256(k.strip().encode("utf-8", "replace")).hexdigest()] = k.strip()
                        elif "/" in v or "\\" in v:
                            gem_hash_cwd[k.strip()] = v.strip()
            except Exception:
                pass
    gem_files = []
    try:
        for pdir_nm in os.listdir(gem_tmp):
            pdir = os.path.join(gem_tmp, pdir_nm)
            if not os.path.isdir(pdir):
                continue
            cdir = os.path.join(pdir, "chats")
            sdirs = [cdir] if os.path.isdir(cdir) else [pdir]
            for sd in sdirs:
                try:
                    for fn in os.listdir(sd):
                        if fn.startswith("session-") and fn.endswith(".json"):
                            fp = os.path.join(sd, fn)
                            if os.path.isfile(fp):
                                st = os.stat(fp)
                                gem_files.append((st.st_mtime, st.st_ctime, pdir_nm, pdir, fp))
                except OSError:
                    pass
    except OSError:
        pass
    gem_files.sort(key=lambda x: x[0], reverse=True)
    gem_emitted = 0
    for mtime, ctime, pdir_nm, pdir, fp in gem_files:
        if gem_emitted >= 120:
            break
        try:
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                doc = json.load(f)
        except Exception:
            continue
        if not isinstance(doc, dict):
            continue
        sid = (doc.get("sessionId") or doc.get("id") or os.path.splitext(os.path.basename(fp))[0]).strip()
        if not sid or sid in agy_seen:
            continue
        phash = (doc.get("projectHash") or pdir_nm or "").strip()
        cwd = (doc.get("cwd") or doc.get("projectRoot") or doc.get("workspace") or "").strip()
        if not cwd:
            pr_fp = os.path.join(pdir, ".project_root")
            if os.path.isfile(pr_fp):
                try:
                    with open(pr_fp, "r", encoding="utf-8", errors="replace") as rf:
                        cwd = rf.read().strip()
                except OSError:
                    pass
        if not cwd and phash in gem_hash_cwd:
            cwd = gem_hash_cwd[phash]
        if targets and not matches_cwd(cwd):
            continue
        title = (doc.get("summary") or doc.get("title") or "").strip()
        if not title:
            for msg in doc.get("messages") or []:
                if isinstance(msg, dict) and (msg.get("type") or msg.get("role")) == "user":
                    txt = extract_text(msg.get("content"))
                    if is_real_user_text(txt):
                        title = txt
                        break
        c_ms = norm_ts_ms(doc.get("startTime"), int(ctime * 1000))
        u_ms = max(int(mtime * 1000), norm_ts_ms(doc.get("lastUpdated"), int(mtime * 1000)))
        agy_seen.add(sid)
        emit("antigravity", sid, title or f"Gemini Session {sid[:8]}", cwd, c_ms, u_ms, fp)
        gem_emitted += 1
"##;
