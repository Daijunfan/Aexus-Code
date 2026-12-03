//! Embedded POSIX (Python3) and Windows (PowerShell) remote discovery scripts covering all 8 engines.

/// Compact stdlib-only Python3 script that scans all 8 engine stores on Linux/macOS in a single
/// SSH roundtrip, resolves `~` and `realpath(project_cwd)`, and emits `__AEXUS_SESS__:<json>` lines.
pub(crate) const POSIX_REMOTE_DISCOVERY_PY: &str = r##"
import glob, json, os, re, sqlite3, sys, urllib.parse

PREFIX = "__AEXUS_SESS__:"
raw_cwd = sys.argv[1].strip() if len(sys.argv) > 1 else ""
home = os.path.expanduser("~")

def norm(p):
    if not p: return ""
    p = p.strip().replace("\\", "/")
    if p == "~": p = home
    elif p.startswith("~/"): p = home.rstrip("/") + "/" + p[2:]
    p = p.rstrip("/")
    if p.startswith("/private/var/"): p = "/var/" + p[len("/private/var/"):]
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

def norm_ts_ms(v, fallback):
    if isinstance(v, (int, float)) and v > 0:
        iv = int(v)
        if iv < 10_000_000_000:
            return iv * 1000
        if iv > 10_000_000_000_000:
            return iv // 1000
        return iv
    return int(fallback)

def uri_to_path(raw):
    if not isinstance(raw, str):
        return ""
    s = raw.strip()
    if not s:
        return ""
    if s.startswith("["):
        try:
            arr = json.loads(s)
            if isinstance(arr, list):
                for item in arr:
                    p = uri_to_path(item)
                    if p:
                        return p
        except Exception:
            pass
    if s.startswith("file://"):
        rest = s[len("file://"):]
        if rest.startswith("localhost"):
            rest = rest[len("localhost"):]
        rest = rest.split("?", 1)[0].split("#", 1)[0]
        dec = urllib.parse.unquote(rest)
        if len(dec) >= 3 and dec[0] == "/" and dec[1].isalpha() and dec[2] == ":":
            dec = dec[1:]
        return dec
    if s.startswith("/") or (len(s) >= 2 and s[0].isalpha() and s[1] == ":"):
        return s
    return ""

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
    sys.stdout.write(PREFIX + json.dumps(obj, ensure_ascii=False) + "\n")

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
        sid = None; cwd = ""; custom_title = None; agent_name = None; first_user = None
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
                    if not sid and isinstance(ev.get("sessionId"), str):
                        sid = ev["sessionId"]
                    if not cwd and isinstance(ev.get("cwd"), str):
                        cwd = ev["cwd"]
                    t = ev.get("type")
                    if t == "custom-title" and isinstance(ev.get("customTitle"), str):
                        custom_title = ev["customTitle"]
                    elif t == "agent-name" and isinstance(ev.get("agentName"), str):
                        agent_name = ev["agentName"]
                    elif t == "user" and not first_user and not ev.get("isMeta"):
                        msg = ev.get("message")
                        txt = extract_text(msg.get("content") if isinstance(msg, dict) else msg)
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
        if not sid:
            sid = os.path.splitext(os.path.basename(fp))[0]
        if targets and not slug_hit and not matches_cwd(cwd):
            continue
        if targets and cwd and not matches_cwd(cwd):
            continue
        title = custom_title or agent_name or first_user or "Claude Code Session"
        emit("claude", sid, title, cwd or (targets[0] if targets else ""), ctime * 1000, mtime * 1000, fp)
        emitted += 1

# 2. Codex
codex_home = os.environ.get("CODEX_HOME") or os.path.join(home, ".codex")
if os.path.isdir(codex_home):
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
                        index_titles[tid] = tn.strip()
        except Exception:
            pass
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
    emitted = 0
    for mtime, ctime, fp in cfiles:
        if emitted >= 180:
            break
        sid = None; cwd = ""; first_user = None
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
                        if not sid and isinstance(payload.get("id"), str):
                            sid = payload["id"]
                        if not cwd and isinstance(payload.get("cwd"), str):
                            cwd = payload["cwd"]
                    elif et == "event_msg" and not first_user:
                        pt = payload.get("type")
                        if pt == "user_message":
                            txt = payload.get("message") or extract_text(payload.get("content"))
                            if is_real_user_text(txt):
                                first_user = txt
                    elif et == "response_item" and not first_user:
                        if payload.get("role") == "user":
                            txt = extract_text(payload.get("content"))
                            if is_real_user_text(txt):
                                first_user = txt
        except Exception:
            continue
        if not sid:
            sid = os.path.splitext(os.path.basename(fp))[0]
        if targets and not matches_cwd(cwd):
            continue
        title = index_titles.get(sid) or first_user or "Codex Session"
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
        q_db = urllib.parse.quote(db_path)
        try:
            con = sqlite3.connect(f"file:{q_db}?mode=ro", uri=True, timeout=2.0)
        except Exception:
            con = sqlite3.connect(f"file:{q_db}?mode=ro&immutable=1", uri=True, timeout=2.0)
        cur = con.cursor()
        cur.execute("SELECT id, title, directory, time_created, time_updated FROM session WHERE time_archived IS NULL AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 3000")
        emitted = 0
        for row in cur.fetchall():
            if emitted >= 200:
                break
            sid, title, directory, tc, tu = row
            if targets and not matches_cwd(directory or ""):
                continue
            emit(eng, sid, title or f"{eng.title()} Session", directory or "", tc or tu or 0, tu or tc or 0, db_path)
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

# 6. Cline — scan BOTH data/sessions/ AND data/tasks/
cline_base = os.environ.get("CLINE_DIR") or os.path.join(home, ".cline")
cline_roots = [
    os.path.join(cline_base, "data", "sessions"),
    os.path.join(cline_base, "data", "tasks"),
    os.path.join(home, ".aexus-code/exthost-storage/global/saoudrizwan.claude-dev/tasks"),
    os.path.join(home, ".config/Code/User/globalStorage/saoudrizwan.claude-dev/tasks"),
]
cline_items = []
for root in cline_roots:
    if not os.path.isdir(root):
        continue
    for tid in os.listdir(root):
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
            cline_items.append((st.st_mtime, st.st_ctime, tid, tdir, src))
        except OSError:
            pass
cline_items.sort(key=lambda x: x[0], reverse=True)
emitted = 0
for mtime, ctime, tid, tdir, src in cline_items:
    if emitted >= 150:
        break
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
    emit("cline", tid, title or f"Cline Session {tid[:8]}", cwd, ctime * 1000, mtime * 1000, src)
    emitted += 1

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

# 8. Antigravity (agy) — query conversation_summaries.db across both homes, fallback to brain/
agy_seen = set()
agy_emitted = 0
for agy_root in (
    os.path.join(home, ".gemini", "antigravity"),
    os.path.join(home, ".gemini", "antigravity-cli"),
    os.path.join(home, ".gemini", "antigravity-ide"),
):
    if not os.path.isdir(agy_root):
        continue
    db_path = os.path.join(agy_root, "conversation_summaries.db")
    found_from_db = False
    if os.path.isfile(db_path):
        con = None
        try:
            q_db = urllib.parse.quote(db_path)
            try:
                con = sqlite3.connect(f"file:{q_db}?mode=ro", uri=True, timeout=2.0)
            except Exception:
                con = sqlite3.connect(f"file:{q_db}?mode=ro&immutable=1", uri=True, timeout=2.0)
            cur = con.cursor()
            try:
                cur.execute("SELECT conversation_id, title, preview, last_modified_time, workspace_uris, step_count FROM conversation_summaries WHERE parent_conversation_id = '' AND killed = 0 ORDER BY last_modified_time DESC LIMIT 3000")
            except Exception:
                cur.execute("SELECT conversation_id, title, preview, last_modified_time, workspace_uris, -1 FROM conversation_summaries WHERE parent_conversation_id = '' AND killed = 0 ORDER BY last_modified_time DESC LIMIT 3000")
            for cid, title_raw, preview_raw, lm, ws_uris, step_cnt in cur.fetchall():
                if agy_emitted >= 200:
                    break
                if not cid or cid in agy_seen:
                    continue
                logs_dir = os.path.join(agy_root, "brain", cid, ".system_generated", "logs")
                full_p = os.path.join(logs_dir, "transcript_full.jsonl")
                comp_p = os.path.join(logs_dir, "transcript.jsonl")
                has_tr = os.path.isfile(full_p) or os.path.isfile(comp_p)
                t_clean = (title_raw or "").strip()
                p_clean = (preview_raw or "").strip()
                if not t_clean and not p_clean and not has_tr and (step_cnt is not None and int(step_cnt) <= 0):
                    continue
                cwd = uri_to_path(ws_uris or "")
                if targets and not matches_cwd(cwd):
                    continue
                src = full_p if os.path.isfile(full_p) else comp_p
                ts_ms = norm_ts_ms(lm, 0)
                if ts_ms == 0 and isinstance(lm, str):
                    try:
                        from datetime import datetime
                        ts_ms = int(datetime.fromisoformat(lm.replace("Z", "+00:00")).timestamp() * 1000)
                    except Exception:
                        ts_ms = 0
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
    if found_from_db:
        continue
    brain_dir = os.path.join(agy_root, "brain")
    if not os.path.isdir(brain_dir):
        continue
    bdirs = []
    for cid in os.listdir(brain_dir):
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
                    cwd = m.get("workspace") or m.get("cwd") or ""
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
"##;
