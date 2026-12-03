"""Two-factor live-turn discovery across all 8 coding-agent engines on a remote host.

Contract invariants (01_CONTRACT_FREEZE.md & 02_BACKEND_PLAN.md):
1. A session is emitted as Running ONLY when BOTH factors hold simultaneously:
   - Factor 1: Live non-zombie OS process or active OS file lock (flock/msvcrt) owns it.
   - Factor 2: On-disk SQLite / JSONL / projcache state proves an unclosed turn is in progress.
2. Connected-but-waiting TUI/daemon sessions and stale historical transcripts are NEVER emitted.
3. Stdlib-only Python 3.8+ compatible across Linux (/proc fast-path), macOS/BSD, and Windows.
"""
import errno
import glob
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.parse
from contextlib import closing, nullcontext
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

PREFIX = "__AEXUS_SESS__:"
MIN_VALID_EPOCH_MS = 946_684_800_000  # 2000-01-01T00:00:00Z
TAIL_SCAN_BYTES = 65_536
HEAD_SCAN_LINES = 90
DAEMON_MAX_STALE_MS = 600_000  # 10 minutes max idle window for long-lived multi-session daemons
CLI_MAX_STALE_MS = 1_800_000  # 30 minutes max idle window for interactive CLI processes

OPEN_FD_SUFFIXES = (
    ".jsonl",
    ".json",
    ".zstd",
    ".zst",
    ".sqlite",
    ".sqlite-wal",
    ".sqlite-shm",
    ".db",
    ".db-wal",
    ".db-shm",
    ".lock",
)

SKIP_USER_PREFIXES = (
    "<local-command-caveat>",
    "<local-command-stdout>",
    "<command-name>",
    "<system-reminder>",
    "<task-notification>",
    "[Request interrupted",
    "# AGENTS.md",
    "<environment_context>",
    "<permissions",
)


def now_ms():
    return int(time.time() * 1000)


def norm_path(raw, home_str):
    if not raw or not isinstance(raw, str):
        return ""
    s = raw.strip().replace("\\", "/")
    if s == "~":
        s = home_str.replace("\\", "/")
    elif s.startswith("~/"):
        s = home_str.replace("\\", "/").rstrip("/") + "/" + s[2:]
    if len(s) >= 3 and s[0] == "/" and s[1].isalpha() and s[2] == ":":
        s = s[1:]
    if s.startswith("/private/var/"):
        s = "/var/" + s[len("/private/var/"):]
    elif s == "/private/var":
        s = "/var"
    elif s.startswith("/private/tmp/"):
        s = "/tmp/" + s[len("/private/tmp/"):]
    elif s == "/private/tmp":
        s = "/tmp"
    trimmed = s.rstrip("/")
    if not trimmed and s.startswith("/"):
        trimmed = "/"
    if os.name == "nt":
        trimmed = trimmed.lower()
    return trimmed


def record_open_file(open_files, raw_target, home_str):
    if not raw_target or not isinstance(raw_target, str):
        return
    cleaned = raw_target
    if cleaned.endswith(" (deleted)"):
        cleaned = cleaned[:-10]
    low = cleaned.lower()
    if not low.endswith(OPEN_FD_SUFFIXES):
        return
    np = norm_path(cleaned, home_str)
    if not np:
        return
    open_files.add(np)
    if low.endswith(("-wal", "-shm")) and len(np) > 4:
        open_files.add(np[:-4])


def extract_rollout_uuid(stem):
    if len(stem) >= 73 and stem[-37] == "_":
        first_cand = stem[-73:-37]
        second_cand = stem[-36:]
        try:
            UUID(first_cand)
            UUID(second_cand)
            return first_cand
        except ValueError:
            pass
    if len(stem) >= 36:
        cand = stem[-36:]
        try:
            UUID(cand)
            return cand
        except ValueError:
            pass
    return ""


_FRAC_NANOS_RE = re.compile(r"\.(\d{6})\d+")
_TZ_COMPACT_RE = re.compile(r"([+-]\d{2})(\d{2})$")


def norm_ts_ms(val, fallback_ms=0):
    if val is None or isinstance(val, bool):
        return int(fallback_ms)
    if isinstance(val, (int, float)):
        iv = int(val)
        if iv <= 0:
            return int(fallback_ms)
        if iv < 10_000_000_000:
            ms = iv * 1000
        else:
            ms = iv
            while ms > 10_000_000_000_000:
                ms //= 1000
        return ms if ms > MIN_VALID_EPOCH_MS else int(fallback_ms)
    if isinstance(val, str):
        s = val.strip()
        if not s or s.startswith("0001-01-01") or s.startswith("0000-"):
            return int(fallback_ms)
        if s.lstrip("-").isdigit():
            return norm_ts_ms(int(s), fallback_ms)
        try:
            iso = s[:-1] + "+00:00" if s.endswith(("Z", "z")) else s
            iso = _FRAC_NANOS_RE.sub(r".\1", iso)
            iso = _TZ_COMPACT_RE.sub(r"\1:\2", iso)
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ms = int(dt.timestamp() * 1000)
            return ms if ms > MIN_VALID_EPOCH_MS else int(fallback_ms)
        except Exception:
            return int(fallback_ms)
    return int(fallback_ms)


def clean_title(raw, fallback):
    if not isinstance(raw, str):
        return fallback
    collapsed = " ".join(raw.strip().split())
    return collapsed[:100] if collapsed else fallback


def extract_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, str) and item:
                parts.append(item)
            elif isinstance(item, dict):
                t = item.get("text") or item.get("content")
                if isinstance(t, str) and t:
                    parts.append(t)
        return "\n".join(parts)
    return ""


def is_real_user_text(text):
    if not isinstance(text, str):
        return False
    t = text.strip()
    return bool(t) and not any(t.startswith(p) for p in SKIP_USER_PREFIXES)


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
                    resolved = uri_to_path(item)
                    if resolved:
                        return resolved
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


def read_tail_lines(path_obj, max_bytes=TAIL_SCAN_BYTES):
    try:
        size = path_obj.stat().st_size
        if size <= 0:
            return []
        for cap in (max_bytes, 1_048_576):
            with path_obj.open("rb") as stream:
                offset = max(0, size - cap)
                if offset > 0:
                    stream.seek(offset)
                data = stream.read()
            lines = data.splitlines()
            if offset > 0 and lines:
                lines = lines[1:]
            decoded = [ln.decode("utf-8", "replace") for ln in lines if ln.strip()]
            if decoded or offset == 0:
                return decoded
        return []
    except OSError:
        return []


def writer_owns(path_obj):
    try:
        stream = path_obj.open("rb")
    except OSError:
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
            return False
    return False


def pid_alive(pid):
    if not isinstance(pid, int) or pid <= 1:
        return False
    if os.name != "nt" and os.path.isdir("/proc"):
        stat_path = Path("/proc") / str(pid) / "stat"
        try:
            raw = stat_path.read_bytes()
            rparen = raw.rfind(b")")
            if rparen != -1:
                after = raw[rparen + 2:].split(None, 1)
                if after and after[0] in (b"Z", b"X", b"x"):
                    return False
            return True
        except OSError:
            return False
    if os.name == "nt":
        try:
            import ctypes

            kernel32 = ctypes.windll.kernel32
            handle = kernel32.OpenProcess(0x00101000, False, int(pid))
            if not handle:
                return ctypes.GetLastError() == 5
            try:
                exit_code = ctypes.c_ulong()
                if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                    return exit_code.value == 259
                return True
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _strip_exec_ext(base):
    for ext in (".exe", ".cmd", ".bat", ".mjs", ".cjs", ".js", ".real"):
        if base.endswith(ext) and len(base) > len(ext):
            return base[: -len(ext)]
    return base


def is_extension_host_args(args, full_low=None):
    if not args:
        return False
    low = full_low if full_low is not None else " ".join(args[:64]).lower().replace("\\", "/")
    if "codex (aperitif)" in low or "crashpad_handler" in low:
        return False
    if (
        "--type=extensionhost" in low
        or "extensionhostprocess" in low
        or "/exthost/main.js" in low
        or "aexus-exthost" in low
    ):
        return True
    if "--utility-sub-type=node.mojom.nodeservice" in low and any(
        marker in low
        for marker in (
            "helper (plugin)",
            "vscode-webview",
            "bootstrap-fork",
            "/visual studio code",
            "/cursor",
            "/antigravity",
            "/windsurf",
            "/vscodium",
            "/.vscode",
            "/.cursor",
            "code.exe",
            "cursor.exe",
            "antigravity.exe",
            "windsurf.exe",
        )
    ):
        return True
    if any(
        srv in low
        for srv in (
            "/.vscode-server/",
            "/.vscode-server-insiders/",
            "/.cursor-server/",
            "/.antigravity-server/",
            "/.windsurf-server/",
            "/.vscodium-server/",
            "/.openvscode-server/",
        )
    ) and ("extensionhost" in low or "bootstrap-fork" in low):
        return True
    return False


def is_gemini_cli_args(args, full_low=None):
    if not args:
        return False
    low = full_low if full_low is not None else " ".join(args[:64]).lower().replace("\\", "/")
    if (
        "gemini-workspace" in low
        or "djf gemini agent" in low
        or "gemini-proxy-bridge" in low
        or "gemini-http" in low
        or "language_server" in low
    ):
        return False
    if "@google/gemini-cli" in low or "/gemini-cli/" in low:
        return True
    for raw_token in args[:16]:
        tok = raw_token.strip().strip("'\"").lower().replace("\\", "/")
        if not tok or tok.startswith("-"):
            continue
        if "gemini.app" in tok:
            continue
        base = tok.rsplit("/", 1)[-1]
        if "=" in base and "/" not in tok:
            continue
        stem = _strip_exec_ext(base)
        if stem in ("gemini", "gemini-cli"):
            return True
    return False


def is_real_antigravity_args(args, full_low=None):
    if not args:
        return False
    low = full_low if full_low is not None else " ".join(args[:64]).lower().replace("\\", "/")
    if ("antigravity" in low or ".gemini" in low or "agy" in low) and "language_server" in low:
        return True
    for raw_token in args[:24]:
        tok = raw_token.strip().strip("'\"").lower().replace("\\", "/")
        if not tok or tok.startswith("-"):
            continue
        base = tok.rsplit("/", 1)[-1]
        if "=" in base and "/" not in tok:
            continue
        stem = _strip_exec_ext(base)
        if stem in ("agy", "antigravity", "antigravity-cli") and "helper" not in stem:
            return True
    return False


def classify_args_engines(args):
    if not args:
        return set()
    first_low = args[0].strip().strip("'\"").lower().replace("\\", "/")
    first_base = _strip_exec_ext(first_low.rsplit("/", 1)[-1])
    if first_base in (
        "grep",
        "rg",
        "ripgrep",
        "awk",
        "sed",
        "ps",
        "pgrep",
        "pkill",
        "lsof",
        "ssh",
        "scp",
        "sftp",
        "git",
        "ffmpeg",
        "ffprobe",
    ):
        return set()
    if first_base.startswith("qemu-system-"):
        return set()

    full_low = " ".join(args[:64]).lower().replace("\\", "/")
    for noise in (
        "router.py",
        "litellm",
        "crashpad_handler",
        "gemini-workspace",
        "djf gemini agent",
        "gemini-proxy-bridge",
        "qemu-system-",
        "ffmpeg",
        "ffprobe",
        "--type=renderer",
        "--type=gpu-process",
        "--type=zygote",
        "codex (aperitif)",
        "skycomputeruse",
    ):
        if noise in full_low:
            return set()

    is_exthost = is_extension_host_args(args, full_low)
    if not is_exthost and "--type=utility" in full_low:
        return set()

    engines = set()
    if is_exthost:
        engines.update(("cline", "kilo", "claude", "pi"))

    for raw_token in args[:32]:
        low = raw_token.strip().strip("'\"").lower().replace("\\", "/")
        if not low or low.startswith("-"):
            continue
        base = low.rsplit("/", 1)[-1]
        if "=" in base and "/" not in low:
            continue
        stem = _strip_exec_ext(base)

        if (
            stem in ("claude", ".claude", "claude-code", "aexus-claude")
            or stem.startswith(
                (
                    "claude-x86_64-",
                    "claude-aarch64-",
                    "claude-arm64-",
                    "claude-linux-",
                    "claude-darwin-",
                )
            )
            or "@anthropic-ai/claude-code" in low
            or "/claude-code/" in low
            or "/claude/versions/" in low
            or "anthropic.claude-code" in low
        ):
            if "claude-dev" not in low and "saoudrizwan" not in low:
                engines.add("claude")

        if (
            stem in ("codex", ".codex", "codex-cli", "aexus-codex", "codex-code-mode-host")
            or stem.startswith(
                (
                    "codex-x86_64-",
                    "codex-aarch64-",
                    "codex-arm64-",
                    "codex-linux-",
                    "codex-darwin-",
                )
            )
            or "@openai/codex" in low
            or "/codex-cli/" in low
            or ("openai.chatgpt-" in low and "/bin/" in low)
        ):
            engines.add("codex")

        if (
            stem in ("agy", "antigravity", "antigravity-cli") and "helper" not in stem and not is_exthost
        ) or (
            stem.startswith("language_server")
            and ("antigravity" in full_low or ".gemini" in full_low or "agy" in full_low)
        ):
            engines.add("antigravity")

        if (
            stem in ("opencode", ".opencode")
            or stem.startswith(("opencode-linux-", "opencode-darwin-", "opencode-x64", "opencode-arm64"))
            or "/opencode/" in low
            or "@opencode-ai/" in low
        ):
            engines.add("opencode")

        if (
            stem in ("kilo", ".kilo", "kilocode", "kilo-code")
            or stem.startswith(("kilo-linux-", "kilo-darwin-"))
            or "@kilocode" in low
            or "/.kilo/" in low
            or "/kilo/" in low
            or "kilocode.kilo-code" in low
        ):
            engines.add("kilo")

        if (
            stem in ("dsh", ".dsh", "dsh-cli", "deepseek harness")
            or stem.startswith(("dsh-linux-", "dsh-darwin-"))
            or "/.dsh/" in low
            or "/dsh/" in low
            or "dsh-desktop-host" in low
        ):
            engines.add("dsh")

        if (
            stem in ("pi", ".pi")
            or "pi-coding-agent" in low
            or "/.pi/agent/" in low
            or "pi-web-ui" in low
        ):
            engines.add("pi")

        if (
            stem in ("cline", ".cline", "cline-cli")
            or stem.startswith(("cline-linux-", "cline-darwin-", "cline-x64", "cline-arm64"))
            or "@cline/cli" in low
            or "/cline-cli/" in low
            or "saoudrizwan.claude-dev" in low
        ):
            engines.add("cline")

    if is_gemini_cli_args(args, full_low):
        engines.add("antigravity")
    if (
        "saoudrizwan.claude-dev" in full_low
        or "--cline-hub-daemon" in full_low
    ):
        engines.add("cline")
    if ("antigravity" in full_low or ".gemini" in full_low or "agy" in full_low) and "language_server" in full_low:
        engines.add("antigravity")
    if "aexus-code" in first_base and "dsh-tui" in full_low:
        engines.add("dsh")
    return engines


def is_daemon_process_for_engine(engine, args, joined_low):
    if is_extension_host_args(args, joined_low):
        return True
    if engine == "codex":
        return (
            "app-server" in args
            or "mcp-server" in args
            or "code_mode_host" in joined_low
            or "codex-code-mode-host" in joined_low
        )
    if engine in ("opencode", "kilo"):
        return any(tok in ("serve", "web", "acp") for tok in args[1:12])
    if engine == "cline":
        return (
            "--cline-hub-daemon" in joined_low
            or "hub-daemon" in joined_low
        )
    if engine == "antigravity":
        return "language_server" in joined_low
    if engine == "pi":
        return "pi-web-ui" in joined_low
    return False


def is_script_wrapper_args(args):
    if len(args) < 2:
        return False
    first_base = _strip_exec_ext(args[0].strip().strip("'\"").lower().replace("\\", "/").rsplit("/", 1)[-1])
    return first_base in ("node", "nodejs", "bun", "sh", "bash", "zsh", "python", "python3")


def extract_flag_values(args, flags):
    found = set()
    n = len(args)
    i = 0
    while i < n:
        tok = args[i]
        for fl in flags:
            if tok == fl and i + 1 < n:
                val = args[i + 1].strip().strip("'\"")
                if val and not val.startswith("-"):
                    found.add(val)
                i += 1
                break
            prefix = fl + "="
            if tok.startswith(prefix):
                val = tok[len(prefix):].strip().strip("'\"")
                if val:
                    found.add(val)
                break
        i += 1
    return found


def _finalize_engine_buckets(by_engine):
    for eng, items in by_engine.items():
        items.sort(
            key=lambda r: (
                1 if r.get("is_daemon") else 0,
                1 if r.get("is_wrapper") else 0,
                -len(r.get("open_files", ())),
                -int(r.get("start_ms") or 0),
            )
        )
    return by_engine


def collect_live_processes(home_str):
    """Returns dict: engine -> list of {pid, args, cwd, open_files, start_ms, session_args, is_daemon, is_wrapper}."""
    by_engine = {
        "claude": [],
        "codex": [],
        "antigravity": [],
        "opencode": [],
        "kilo": [],
        "dsh": [],
        "pi": [],
        "cline": [],
    }
    self_pid = os.getpid()

    # Fast path 1: Linux /proc (zero subprocesses, <10ms on multi-user servers)
    if os.name != "nt" and os.path.isdir("/proc"):
        my_uid = os.getuid()
        try:
            entries = list(os.scandir("/proc"))
        except OSError:
            entries = []
        for entry in entries:
            name = entry.name
            if not name.isdigit():
                continue
            pid = int(name)
            if pid == self_pid or pid <= 1:
                continue
            try:
                st = entry.stat(follow_symlinks=False)
                if st.st_uid != my_uid:
                    continue
                start_ms = int(st.st_mtime * 1000)
                stat_bytes = (Path("/proc") / name / "stat").read_bytes()
                rparen = stat_bytes.rfind(b")")
                if rparen != -1:
                    state_tok = stat_bytes[rparen + 2:].split(None, 1)
                    if state_tok and state_tok[0] in (b"Z", b"X", b"x"):
                        continue
                cmd_raw = (Path("/proc") / name / "cmdline").read_bytes()
            except OSError:
                continue
            if not cmd_raw:
                continue
            args = [p.decode("utf-8", "replace") for p in cmd_raw.split(b"\x00") if p]
            engines = classify_args_engines(args)
            if not engines:
                continue
            cwd = ""
            try:
                cwd = norm_path(os.readlink(f"/proc/{name}/cwd"), home_str)
            except OSError:
                pass
            open_files = set()
            try:
                for fd_entry in os.scandir(f"/proc/{name}/fd"):
                    try:
                        target = os.readlink(fd_entry.path)
                        record_open_file(open_files, target, home_str)
                    except OSError:
                        pass
            except OSError:
                pass
            sess_args = extract_flag_values(
                args, ("--resume", "-r", "--session-id", "--session", "-s")
            )
            for idx, tok in enumerate(args[:-1]):
                if tok == "resume" and idx >= 1:
                    nxt = args[idx + 1].strip()
                    if nxt and not nxt.startswith("-"):
                        sess_args.add(nxt)
            joined_low = " ".join(args[:64]).lower().replace("\\", "/")
            wrapper = is_script_wrapper_args(args)
            gem_cli = is_gemini_cli_args(args, joined_low)
            real_agy = is_real_antigravity_args(args, joined_low)
            for eng in engines:
                by_engine[eng].append(
                    {
                        "pid": pid,
                        "args": args,
                        "cwd": cwd,
                        "open_files": open_files,
                        "start_ms": start_ms,
                        "session_args": sess_args,
                        "is_daemon": is_daemon_process_for_engine(eng, args, joined_low),
                        "is_wrapper": wrapper,
                        "is_gemini_cli": gem_cli,
                        "is_gemini_cli_only": gem_cli and not real_agy,
                    }
                )
        return _finalize_engine_buckets(by_engine)

    # Fast path 2: macOS / BSD via single ps + non-blocking FD-filtered lsof on matched PIDs
    if os.name != "nt":
        def _parse_ps_elapsed_secs(raw_tok):
            raw_tok = raw_tok.strip()
            if raw_tok.isdigit():
                return int(raw_tok)
            days = 0
            if "-" in raw_tok:
                d_str, raw_tok = raw_tok.split("-", 1)
                days = int(d_str)
            segs = [int(x) for x in raw_tok.split(":")]
            if len(segs) == 3:
                return days * 86400 + segs[0] * 3600 + segs[1] * 60 + segs[2]
            if len(segs) == 2:
                return days * 86400 + segs[0] * 60 + segs[1]
            return days * 86400 + segs[0]

        my_uid = os.getuid()
        lines = []
        for ps_fmt in ("uid=,pid=,stat=,etimes=,command=", "uid=,pid=,stat=,etime=,command="):
            try:
                proc = subprocess.run(
                    ["ps", "-axo", ps_fmt],
                    capture_output=True,
                    text=True,
                    timeout=2.0,
                )
                if proc.returncode == 0 and proc.stdout:
                    lines = proc.stdout.splitlines()
                    break
            except Exception:
                continue

        candidates = {}
        cur_ms = now_ms()
        for line in lines:
            parts = line.strip().split(None, 4)
            if len(parts) < 5:
                continue
            try:
                uid = int(parts[0])
                pid = int(parts[1])
                elapsed_s = _parse_ps_elapsed_secs(parts[3])
            except ValueError:
                continue
            if uid != my_uid or pid == self_pid or pid <= 1:
                continue
            if "Z" in parts[2]:
                continue
            cmdline = parts[4]
            args = cmdline.split()
            engines = classify_args_engines(args)
            if not engines:
                continue
            sess_args = extract_flag_values(
                args, ("--resume", "-r", "--session-id", "--session", "-s")
            )
            for idx, tok in enumerate(args[:-1]):
                if tok == "resume" and idx >= 1:
                    nxt = args[idx + 1].strip()
                    if nxt and not nxt.startswith("-"):
                        sess_args.add(nxt)
            jlow_cand = " ".join(args[:64]).lower().replace("\\", "/")
            candidates[pid] = {
                "pid": pid,
                "args": args,
                "cwd": "",
                "open_files": set(),
                "start_ms": max(0, cur_ms - elapsed_s * 1000),
                "session_args": sess_args,
                "engines": engines,
                "joined_low": jlow_cand,
                "is_wrapper": is_script_wrapper_args(args),
                "is_exthost": is_extension_host_args(args, jlow_cand),
            }

        if candidates:
            prioritized_pids = [
                rec["pid"]
                for rec in sorted(
                    candidates.values(),
                    key=lambda r: (
                        0 if ("antigravity" in r["engines"] and "language_server" in r["joined_low"]) else (
                            1 if not r["is_exthost"] else 2
                        ),
                        1 if r["is_wrapper"] else 0,
                        -r["start_ms"],
                    ),
                )
            ][:64]
            pid_csv = ",".join(str(p) for p in prioritized_pids)
            lsof_out = ""
            for lsof_cmd in (
                ["lsof", "-b", "-w", "-nP", "-a", "-d", "cwd,txt,0-8192", "-p", pid_csv, "-Fnf"],
                ["lsof", "-n", "-P", "-a", "-p", pid_csv, "-Fnf"],
            ):
                try:
                    lsof = subprocess.run(
                        lsof_cmd,
                        capture_output=True,
                        text=True,
                        timeout=1.8,
                    )
                    if lsof.stdout:
                        lsof_out = lsof.stdout
                        break
                except Exception:
                    continue
            cur_pid = None
            cur_fd = None
            for raw_ln in lsof_out.splitlines():
                if not raw_ln:
                    continue
                tag, val = raw_ln[0], raw_ln[1:]
                if tag == "p" and val.isdigit():
                    cur_pid = int(val)
                    cur_fd = None
                elif tag == "f":
                    cur_fd = val
                elif tag == "n" and cur_pid in candidates:
                    if cur_fd == "cwd":
                        candidates[cur_pid]["cwd"] = norm_path(val, home_str)
                    else:
                        record_open_file(candidates[cur_pid]["open_files"], val, home_str)

        for rec in candidates.values():
            engs = rec.pop("engines")
            jlow = rec.pop("joined_low")
            rec.pop("is_exthost", None)
            gem_cli = is_gemini_cli_args(rec["args"], jlow)
            real_agy = is_real_antigravity_args(rec["args"], jlow)
            for eng in engs:
                eng_rec = dict(rec)
                eng_rec["is_daemon"] = is_daemon_process_for_engine(eng, rec["args"], jlow)
                eng_rec["is_gemini_cli"] = gem_cli
                eng_rec["is_gemini_cli_only"] = gem_cli and not real_agy
                by_engine[eng].append(eng_rec)
        return _finalize_engine_buckets(by_engine)

    # Fast path 3: Windows via CIM process table
    try:
        ps_cmd = (
            "Get-CimInstance Win32_Process | "
            "Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress"
        )
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            timeout=3.0,
        )
        raw_json = proc.stdout.strip()
        items = json.loads(raw_json) if raw_json else []
        if isinstance(items, dict):
            items = [items]
    except Exception:
        items = []

    cur_ms = now_ms()
    for it in items:
        if not isinstance(it, dict):
            continue
        pid = it.get("ProcessId")
        if not isinstance(pid, int) or pid == self_pid or pid <= 1:
            continue
        cmdline = it.get("CommandLine") or it.get("Name") or ""
        args = cmdline.split()
        engines = classify_args_engines(args)
        if not engines:
            continue
        sess_args = extract_flag_values(
            args, ("--resume", "-r", "--session-id", "--session", "-s")
        )
        jlow = " ".join(args[:64]).lower().replace("\\", "/")
        wrapper = is_script_wrapper_args(args)
        gem_cli = is_gemini_cli_args(args, jlow)
        real_agy = is_real_antigravity_args(args, jlow)
        for eng in engines:
            by_engine[eng].append(
                {
                    "pid": pid,
                    "args": args,
                    "cwd": "",
                    "open_files": set(),
                    "start_ms": cur_ms - 60_000,
                    "session_args": sess_args,
                    "is_daemon": is_daemon_process_for_engine(eng, args, jlow),
                    "is_wrapper": wrapper,
                    "is_gemini_cli": gem_cli,
                    "is_gemini_cli_only": gem_cli and not real_agy,
                }
            )
    return _finalize_engine_buckets(by_engine)


def open_sqlite_ro(path_obj):
    conn = None
    try:
        uri = path_obj.resolve().as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=0.6)
        conn.execute("PRAGMA query_only = ON")
        conn.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        return conn
    except (sqlite3.Error, OSError, ValueError):
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        try:
            wal_p = Path(str(path_obj) + "-wal")
            if wal_p.is_file() and wal_p.stat().st_size > 0:
                return None
        except OSError:
            pass
        conn2 = None
        try:
            qpath = urllib.parse.quote(str(path_obj), safe="/:\\")
            conn2 = sqlite3.connect(f"file:{qpath}?mode=ro&immutable=1", uri=True, timeout=0.6)
            conn2.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
            return conn2
        except (sqlite3.Error, OSError, ValueError):
            if conn2 is not None:
                try:
                    conn2.close()
                except Exception:
                    pass
            return None


def open_versioned_db(directory, prefix):
    versions = []
    try:
        for path in directory.glob(prefix + "*.sqlite"):
            suffix = path.stem[len(prefix):]
            if suffix.isdigit():
                versions.append((int(suffix), path))
    except OSError:
        return None
    for _, path in sorted(versions, reverse=True):
        conn = open_sqlite_ro(path)
        if conn is not None:
            return conn
    return None


def emit_active(emitted_keys, engine, sid, cwd, title, source_path, created_ms, updated_ms, pid=None):
    if not sid:
        return
    key = (engine, str(sid))
    if key in emitted_keys:
        return
    emitted_keys.add(key)
    payload = {
        "engine": engine,
        "id": str(sid),
        "cwd": cwd or "",
        "title": clean_title(title, f"{engine.title()} Session"),
        "source_path": str(source_path or ""),
        "created_at_ms": int(created_ms or updated_ms or now_ms()),
        "updated_at_ms": int(updated_ms or created_ms or now_ms()),
    }
    if isinstance(pid, int) and pid > 1:
        payload["pid"] = pid
    line_str = PREFIX + json.dumps(payload, ensure_ascii=False) + "\n"
    try:
        sys.stdout.buffer.write(line_str.encode("utf-8", "replace"))
        sys.stdout.buffer.flush()
    except Exception:
        sys.stdout.write(PREFIX + json.dumps(payload, ensure_ascii=True) + "\n")


def codex_rollout_turn_open(rollout_path):
    lines = read_tail_lines(rollout_path, TAIL_SCAN_BYTES)
    if not lines:
        return False
    turn_open = False
    for line in lines:
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if not isinstance(ev, dict):
            continue
        et = ev.get("type")
        payload = ev.get("payload") if isinstance(ev.get("payload"), dict) else {}
        if et == "turn_context":
            turn_open = True
        elif et == "event_msg":
            pt = payload.get("type")
            if pt in (
                "task_started",
                "turn_started",
                "user_message",
                "agent_reasoning",
                "agent_reasoning_delta",
                "agent_message_delta",
                "exec_command_begin",
                "mcp_tool_call_begin",
                "patch_apply_begin",
            ):
                turn_open = True
            elif pt in (
                "task_complete",
                "turn_complete",
                "turn_aborted",
                "turn_failed",
                "error",
                "stream_error",
                "shutdown_complete",
            ):
                turn_open = False
            elif pt == "item_completed":
                item = payload.get("item") if isinstance(payload.get("item"), dict) else {}
                itype = item.get("type")
                if itype in ("UserMessage", "userMessage"):
                    turn_open = True
        elif et == "response_item":
            role = payload.get("role")
            rtype = payload.get("type")
            if role == "user":
                txt = extract_text(payload.get("content"))
                if is_real_user_text(txt):
                    turn_open = True
            elif rtype in (
                "reasoning",
                "function_call",
                "function_call_output",
                "custom_tool_call",
                "custom_tool_call_output",
                "local_shell_call",
            ):
                turn_open = True
    return turn_open


def parse_codex_rollout_meta(rollout_path):
    sid = None
    cwd = ""
    nickname = None
    first_user = None
    created_ms = 0
    try:
        st = rollout_path.stat()
        mtime_ms = st.st_mtime_ns // 1_000_000
        ctime_ms = int(st.st_ctime * 1000)
        with rollout_path.open("rb") as f:
            for _ in range(HEAD_SCAN_LINES):
                raw = f.readline()
                if not raw:
                    break
                if len(raw) > 524_288:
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
                    src = payload.get("source")
                    parent = payload.get("parent_thread_id") or (
                        ((src.get("subagent") or {}).get("thread_spawn") or {}).get("parent_thread_id")
                        if isinstance(src, dict)
                        else None
                    )
                    if parent or src == "subagent" or (isinstance(src, dict) and "subagent" in src):
                        return None
                    if not sid and isinstance(payload.get("id"), str):
                        sid = payload["id"].strip()
                    if not cwd and isinstance(payload.get("cwd"), str):
                        cwd = payload["cwd"].strip()
                    if not nickname and isinstance(payload.get("agent_nickname"), str):
                        nickname = payload["agent_nickname"].strip()
                    if not created_ms:
                        created_ms = norm_ts_ms(payload.get("timestamp") or ev.get("timestamp"), ctime_ms)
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
                elif et == "response_item" and not first_user and payload.get("role") == "user":
                    txt = extract_text(payload.get("content"))
                    if is_real_user_text(txt):
                        first_user = txt
    except OSError:
        return None

    if not sid:
        stem = rollout_path.stem
        sid = extract_rollout_uuid(stem) or stem
    return {
        "id": sid,
        "cwd": cwd,
        "title": nickname or first_user or f"Codex Session {sid[:8]}",
        "source_path": str(rollout_path),
        "created_at_ms": created_ms or ctime_ms,
        "updated_at_ms": mtime_ms,
    }


def detect_codex(home, home_str, procs, emitted):
    codex_home_env = os.environ.get("CODEX_HOME")
    sqlite_home_env = os.environ.get("CODEX_SQLITE_HOME")
    codex_home = Path(codex_home_env or sqlite_home_env or (home / ".codex"))
    db_dir = Path(sqlite_home_env or codex_home)
    if not codex_home.is_dir() and not db_dir.is_dir():
        return

    lock_dirs = [codex_home / "thread-writer-locks"]
    if db_dir != codex_home:
        lock_dirs.append(db_dir / "thread-writer-locks")

    locked_paths = {}
    existing_lock_files = {}
    for ldir in lock_dirs:
        if not ldir.is_dir():
            continue
        for path in ldir.glob("*.lock"):
            try:
                UUID(path.stem)
            except ValueError:
                continue
            existing_lock_files.setdefault(path.stem, path)
            if writer_owns(path):
                locked_paths[path.stem] = path

    codex_procs = procs.get("codex", [])
    if not locked_paths and not codex_procs:
        return

    index_titles = {}
    idx_file = codex_home / "session_index.jsonl"
    if idx_file.is_file():
        try:
            with idx_file.open("rb") as f:
                for raw_ln in f:
                    try:
                        ev = json.loads(raw_ln.decode("utf-8", "replace"))
                    except Exception:
                        continue
                    tid = ev.get("id")
                    tname = ev.get("thread_name")
                    if isinstance(tid, str) and isinstance(tname, str) and tname.strip():
                        index_titles[tid.strip()] = tname.strip()
        except OSError:
            pass

    proc_by_sid = {}
    proc_by_file = {}
    codex_db_files = set()
    for root_cand in (db_dir, codex_home):
        if root_cand.is_dir():
            try:
                for p_sql in root_cand.glob("*.sqlite"):
                    codex_db_files.add(norm_path(str(p_sql), home_str))
            except OSError:
                pass
            sub_sql = root_cand / "sqlite" / "codex.db"
            if sub_sql.is_file():
                codex_db_files.add(norm_path(str(sub_sql), home_str))

    db_holder_proc = None
    for p in codex_procs:
        for sa in p["session_args"]:
            proc_by_sid.setdefault(sa, p)
        for fp in p["open_files"]:
            proc_by_file.setdefault(fp, p)
            if db_holder_proc is None and fp in codex_db_files:
                db_holder_proc = p

    # Also query ~/.codex/sqlite/codex.db `active_chat_turns` when present
    active_chat_turns = {}
    app_codex_db = codex_home / "sqlite" / "codex.db"
    if app_codex_db.is_file():
        aconn = open_sqlite_ro(app_codex_db)
        if aconn is not None:
            with closing(aconn):
                try:
                    for tid, obs_ms in aconn.execute(
                        "SELECT thread_id, observed_at_ms FROM active_chat_turns"
                    ):
                        if isinstance(tid, str) and tid:
                            active_chat_turns[tid] = norm_ts_ms(obs_ms, 0)
                except Exception:
                    pass

    catalog = open_versioned_db(db_dir, "state_")
    history = open_versioned_db(db_dir, "thread_history_")

    catalog_rows = {}
    excluded_ids = set()
    candidate_ids = set(locked_paths.keys()) | set(proc_by_sid.keys()) | set(active_chat_turns.keys())

    if catalog is not None:
        with closing(catalog):
            try:
                columns = {col[1] for col in catalog.execute("PRAGMA table_info(threads)")}

                def field(name, fallback="NULL"):
                    return name if name in columns else fallback

                if candidate_ids and not codex_procs:
                    where_sql = " WHERE id IN (" + ", ".join("?" for _ in candidate_ids) + ")"
                    params = list(candidate_ids)
                elif candidate_ids:
                    placeholders = ", ".join("?" for _ in candidate_ids)
                    where_sql = (
                        f" WHERE id IN ({placeholders}) "
                        "OR id IN (SELECT id FROM threads ORDER BY updated_at DESC LIMIT 250)"
                    )
                    params = list(candidate_ids)
                else:
                    where_sql = " ORDER BY updated_at DESC LIMIT 250"
                    params = []

                query = (
                    "SELECT id, cwd, title, rollout_path, source, archived, "
                    + field("name") + ", COALESCE(" + field("created_at_ms") + ", created_at * 1000), "
                    + "MAX(COALESCE(" + field("updated_at_ms") + ", updated_at * 1000), COALESCE("
                    + field("recency_at_ms") + ", 0)), " + field("attached_thread_parent_id") + ", "
                    + field("preview") + " FROM threads" + where_sql
                )
                for row in catalog.execute(query, params):
                    sid, cwd, title, rollout, source, archived, name, created, updated, parent, preview = row
                    if not sid:
                        continue
                    if archived or parent or source == "subagent" or (source or "").startswith('{"subagent":'):
                        excluded_ids.add(sid)
                        continue
                    label = next(
                        (s.strip() for s in (name, index_titles.get(sid), title, preview) if s and s.strip()),
                        f"Codex Session {sid[:8]}",
                    )
                    catalog_rows[sid] = {
                        "id": sid,
                        "cwd": cwd or "",
                        "title": label,
                        "source_path": rollout or "",
                        "created_at_ms": norm_ts_ms(created),
                        "updated_at_ms": norm_ts_ms(updated),
                    }
            except Exception:
                pass

    # Supplement from rollout files when state_*.sqlite is absent or missing CLI-only sessions
    sessions_dir = codex_home / "sessions"
    if sessions_dir.is_dir() and (not catalog_rows or codex_procs):
        rollouts = []
        try:
            for rpath in sessions_dir.rglob("rollout-*.jsonl"):
                try:
                    rollouts.append((rpath.stat().st_mtime, rpath))
                except OSError:
                    pass
        except OSError:
            pass
        rollouts.sort(key=lambda x: x[0], reverse=True)
        for _, rpath in rollouts[:80]:
            cand_uuid = extract_rollout_uuid(rpath.stem)
            if cand_uuid in excluded_ids or cand_uuid in catalog_rows:
                continue
            meta = parse_codex_rollout_meta(rpath)
            if meta and meta["id"] not in excluded_ids and meta["id"] not in catalog_rows:
                if meta["id"] in index_titles:
                    meta["title"] = index_titles[meta["id"]]
                catalog_rows[meta["id"]] = meta

    hist_started_col = "NULL"
    hist_completed_col = "NULL"
    hist_updated_col = "NULL"
    if history is not None:
        try:
            tcols = {r[1] for r in history.execute("PRAGMA table_info(thread_turns)")}
            for sc in ("started_at_ms", "started_at", "created_at_ms", "created_at"):
                if sc in tcols:
                    hist_started_col = sc
                    break
            for cc in ("completed_at_ms", "completed_at"):
                if cc in tcols:
                    hist_completed_col = cc
                    break
            for uc in ("updated_at_ms", "updated_at"):
                if uc in tcols:
                    hist_updated_col = uc
                    break
        except Exception:
            pass

    default_codex_norm = norm_path(str(home / ".codex"), home_str)
    cur_codex_norm = norm_path(str(codex_home), home_str)
    cur_ms = now_ms()

    with closing(history) if history is not None else nullcontext():
        for sid, meta in catalog_rows.items():
            rollout_str = meta["source_path"]
            norm_rollout = norm_path(rollout_str, home_str) if rollout_str else ""
            lock_path = locked_paths.get(sid) or existing_lock_files.get(sid)
            norm_lock = norm_path(str(lock_path), home_str) if lock_path is not None else ""
            has_lock = lock_path is not None and sid in locked_paths and writer_owns(lock_path)

            # If a writer lock file exists on disk for this thread and is NOT exclusively locked,
            # the turn writer has released flock -> exit active set unless an explicit CLI `resume <sid>`
            # is actively streaming to rollout right now.
            if not has_lock and lock_path is not None and lock_path.is_file() and sid not in proc_by_sid:
                continue

            matched_proc = (
                proc_by_sid.get(sid)
                or (proc_by_file.get(norm_lock) if norm_lock else None)
                or (proc_by_file.get(norm_rollout) if norm_rollout else None)
            )
            if not has_lock and matched_proc is None and codex_procs and rollout_str:
                meta_cwd = norm_path(meta["cwd"], home_str)
                for p in codex_procs:
                    if not p["is_daemon"] and not p["session_args"] and p["cwd"] and p["cwd"] == meta_cwd:
                        if meta["updated_at_ms"] >= p["start_ms"] - 5_000:
                            matched_proc = p
                            break

            if has_lock and matched_proc is None:
                if db_holder_proc is not None:
                    matched_proc = db_holder_proc
                elif codex_procs:
                    matched_proc = codex_procs[0]

            if not has_lock and matched_proc is None:
                continue

            # Factor 2: Verify turn is genuinely in progress
            turn_open = None
            turn_started_ms = 0
            turn_completed_ms = 0
            if history is not None:
                try:
                    row = history.execute(
                        f"SELECT status, {hist_started_col}, {hist_completed_col}, {hist_updated_col} "
                        "FROM thread_turns WHERE thread_id = ? "
                        "ORDER BY rollout_ordinal DESC LIMIT 1",
                        (sid,),
                    ).fetchone()
                    if row is not None:
                        raw_comp_ms = norm_ts_ms(row[2], 0)
                        turn_open = row[0] == "inProgress" and raw_comp_ms <= 0
                        turn_started_ms = norm_ts_ms(row[1], 0)
                        turn_completed_ms = raw_comp_ms or norm_ts_ms(row[3], 0)
                except Exception:
                    turn_open = None

            if turn_open is None and sid in active_chat_turns:
                turn_open = True
                turn_started_ms = max(turn_started_ms, active_chat_turns[sid])

            if turn_open is False:
                # Allow CLI rollout continuation ONLY if rollout file grew significantly after turn_completed_ms
                if (
                    not has_lock
                    and rollout_str
                    and turn_completed_ms > MIN_VALID_EPOCH_MS
                    and matched_proc is not None
                    and not matched_proc["is_daemon"]
                ):
                    try:
                        rm_ms = Path(rollout_str).stat().st_mtime_ns // 1_000_000
                    except OSError:
                        rm_ms = 0
                    if rm_ms > turn_completed_ms + 2_000 and cur_ms - rm_ms <= 120_000 and codex_rollout_turn_open(Path(rollout_str)):
                        turn_open = True
                if turn_open is False:
                    continue

            if has_lock:
                if not writer_owns(lock_path):
                    continue
                if turn_open is None:
                    # Holding writer lock without a `thread_turns` row: require fresh open rollout turn
                    # so idle GUI tabs holding `.lock` with 0 turns are never misclassified as Running.
                    if not rollout_str:
                        continue
                    rpath_obj = Path(rollout_str)
                    try:
                        rmtime_ms = rpath_obj.stat().st_mtime_ns // 1_000_000
                    except OSError:
                        continue
                    if cur_ms - rmtime_ms > 180_000 or not codex_rollout_turn_open(rpath_obj):
                        continue
            else:
                # Legacy rollout-only Codex CLI without thread-writer-locks: require fresh open rollout turn
                if not rollout_str:
                    continue
                rpath_obj = Path(rollout_str)
                try:
                    rmtime_ms = rpath_obj.stat().st_mtime_ns // 1_000_000
                except OSError:
                    continue
                if matched_proc["start_ms"] > 0 and rmtime_ms < matched_proc["start_ms"] - 10_000:
                    continue
                max_idle = 120_000 if matched_proc["is_daemon"] else 180_000
                if cur_ms - rmtime_ms > max_idle:
                    continue
                if not codex_rollout_turn_open(rpath_obj):
                    continue

            updated = max(meta["updated_at_ms"], turn_started_ms)
            if rollout_str:
                try:
                    updated = max(updated, Path(rollout_str).stat().st_mtime_ns // 1_000_000)
                except OSError:
                    pass
            emit_active(
                emitted,
                "codex",
                sid,
                meta["cwd"],
                meta["title"],
                rollout_str,
                meta["created_at_ms"],
                updated,
                matched_proc["pid"] if matched_proc else None,
            )


def claude_jsonl_turn_open(path_obj, mtime_ms):
    lines = read_tail_lines(path_obj, TAIL_SCAN_BYTES)
    if not lines:
        return False
    turn_open = False
    in_api_request = False
    cur_ms = now_ms()
    for line in lines:
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if not isinstance(ev, dict):
            continue
        if ev.get("isSidechain") is True:
            continue
        etype = ev.get("type")
        if etype in ("last-prompt", "atis-latch"):
            if not in_api_request:
                turn_open = False
            continue
        if etype in (
            "cost-state",
            "custom-title",
            "agent-name",
            "summary",
            "file-history-snapshot",
            "queue-operation",
        ):
            continue
        if etype == "user":
            if ev.get("isMeta") is True:
                continue
            msg = ev.get("message")
            content = msg.get("content") if isinstance(msg, dict) else ev.get("content")
            if isinstance(content, list) and any(
                isinstance(b, dict) and b.get("type") == "tool_result" for b in content
            ):
                turn_open = True
                continue
            txt = extract_text(content).strip()
            if txt.startswith("[Request interrupted"):
                turn_open = False
                in_api_request = False
            elif txt.startswith("<local-command") or txt.startswith("<command-name>"):
                continue
            else:
                turn_open = True
        elif etype in ("api-request", "api-request-blob"):
            turn_open = True
            in_api_request = True
        elif etype == "progress":
            turn_open = True
        elif etype == "assistant":
            in_api_request = False
            msg = ev.get("message") if isinstance(ev.get("message"), dict) else {}
            stop_reason = msg.get("stop_reason")
            if stop_reason in ("end_turn", "stop_sequence", "max_tokens", "refusal", "pause_turn"):
                turn_open = False
            elif stop_reason == "tool_use":
                turn_open = True
            else:
                content = msg.get("content")
                has_tool = isinstance(content, list) and any(
                    isinstance(p, dict) and p.get("type") in ("tool_use", "server_tool_use")
                    for p in content
                )
                has_thinking_only = isinstance(content, list) and bool(content) and all(
                    isinstance(p, dict) and p.get("type") == "thinking" for p in content
                )
                if has_tool or has_thinking_only:
                    turn_open = True
                else:
                    turn_open = (cur_ms - mtime_ms) < 90_000
        elif etype == "result":
            turn_open = False
            in_api_request = False
        elif etype == "system":
            sub = ev.get("subtype")
            if sub in ("turn_duration", "stop_hook_summary", "local_command", "api_error"):
                turn_open = False
                in_api_request = False
    return turn_open


def parse_claude_head_meta(path_obj):
    sid = None
    cwd = ""
    custom_title = None
    agent_name = None
    first_user = None
    try:
        with path_obj.open("rb") as f:
            for _ in range(HEAD_SCAN_LINES):
                raw = f.readline()
                if not raw:
                    break
                if len(raw) > 524_288:
                    continue
                try:
                    ev = json.loads(raw.decode("utf-8", "replace"))
                except Exception:
                    continue
                if not isinstance(ev, dict):
                    continue
                if ev.get("isSidechain") is True:
                    return None
                if not sid and isinstance(ev.get("sessionId"), str) and ev["sessionId"].strip():
                    sid = ev["sessionId"].strip()
                if not cwd and isinstance(ev.get("cwd"), str) and ev["cwd"].strip():
                    cwd = ev["cwd"].strip()
                t = ev.get("type")
                if t == "custom-title" and isinstance(ev.get("customTitle"), str):
                    custom_title = ev["customTitle"].strip()
                elif t == "agent-name" and isinstance(ev.get("agentName"), str):
                    agent_name = ev["agentName"].strip()
                elif t == "user" and not first_user and not ev.get("isMeta"):
                    msg = ev.get("message")
                    txt = extract_text(msg.get("content") if isinstance(msg, dict) else ev.get("content"))
                    if is_real_user_text(txt):
                        first_user = txt
    except OSError:
        return None
    if not sid:
        sid = path_obj.stem
    return sid, cwd, (custom_title or agent_name or first_user or f"Claude Session {sid[:8]}")


def detect_claude(home, home_str, procs, emitted):
    claude_procs = procs.get("claude", [])
    if not claude_procs:
        return
    claude_base = Path(os.environ.get("CLAUDE_CONFIG_DIR") or (home / ".claude"))
    claude_root = claude_base / "projects"

    proc_by_pid = {p["pid"]: p for p in claude_procs}
    idle_pid_cutoff_ms = {}
    idle_sid_cutoff_ms = {}
    emitted_pids = set()

    # 0. Claude Code 2.1.x live session state files (~/.claude/sessions/<pid>.json)
    sessions_state_dir = claude_base / "sessions"
    if sessions_state_dir.is_dir():
        try:
            for sp in sessions_state_dir.glob("*.json"):
                if not sp.stem.isdigit():
                    continue
                fpid = int(sp.stem)
                p_obj = proc_by_pid.get(fpid)
                if p_obj is None or not pid_alive(fpid):
                    continue
                try:
                    sp_mtime_ms = sp.stat().st_mtime_ns // 1_000_000
                    sdoc = json.loads(sp.read_text(encoding="utf-8", errors="replace"))
                except Exception:
                    continue
                if not isinstance(sdoc, dict):
                    continue
                doc_pid = sdoc.get("pid")
                if isinstance(doc_pid, int) and doc_pid != fpid:
                    continue
                sstart = norm_ts_ms(sdoc.get("startedAt"), 0)
                p_start = p_obj.get("start_ms") or 0
                if p_start > MIN_VALID_EPOCH_MS and sstart > MIN_VALID_EPOCH_MS and abs(sstart - p_start) > 86_400_000:
                    continue
                sid = (sdoc.get("sessionId") or "").strip()
                st_str = (sdoc.get("status") or "").strip().lower()
                st_upd = max(
                    norm_ts_ms(sdoc.get("statusUpdatedAt"), 0),
                    norm_ts_ms(sdoc.get("updatedAt"), 0),
                    sp_mtime_ms,
                )
                if st_str == "idle":
                    idle_pid_cutoff_ms[fpid] = st_upd
                    if sid:
                        idle_sid_cutoff_ms[sid] = max(idle_sid_cutoff_ms.get(sid, 0), st_upd)
                    continue
                if st_str == "busy" and sid:
                    scwd = (sdoc.get("cwd") or p_obj.get("cwd") or "").strip()
                    raw_name = (sdoc.get("name") or "").strip()
                    name_is_derived = (sdoc.get("nameSource") or "").strip().lower() == "derived"
                    sname = "" if name_is_derived else raw_name
                    eff_created = sstart or st_upd or now_ms()
                    src_p = ""
                    if claude_root.is_dir():
                        matches = glob.glob(str(claude_root / "*" / f"{sid}.jsonl"))
                        if matches:
                            src_p = matches[0]
                            meta_h = parse_claude_head_meta(Path(src_p))
                            if meta_h:
                                _, hcwd, htitle = meta_h
                                scwd = scwd or hcwd
                                sname = sname or htitle
                            try:
                                st_upd = max(st_upd, Path(src_p).stat().st_mtime_ns // 1_000_000)
                            except OSError:
                                pass
                    sname = sname or raw_name or f"Claude Session {sid[:8]}"
                    emitted_pids.add(fpid)
                    emit_active(
                        emitted,
                        "claude",
                        sid,
                        scwd,
                        sname,
                        src_p,
                        eff_created,
                        st_upd or eff_created,
                        fpid,
                    )
        except OSError:
            pass

    if not claude_root.is_dir():
        return

    proc_by_sid = {}
    proc_by_file = {}
    cwd_procs = []
    for p in claude_procs:
        if p["pid"] in emitted_pids:
            continue
        for sa in p["session_args"]:
            proc_by_sid[sa] = p
        for fp in p["open_files"]:
            proc_by_file[fp] = p
        if p["cwd"] and p["cwd"] != "/":
            cwd_procs.append(p)

    candidates = []
    seen_paths = set()

    # 1. Exact ID matches from --resume / --session-id
    if proc_by_sid:
        for sid, p_obj in list(proc_by_sid.items()):
            for match_str in glob.glob(str(claude_root / "*" / f"{sid}.jsonl")):
                mp = Path(match_str)
                if mp.name.startswith("agent-"):
                    continue
                seen_paths.add(str(mp))
                nmp = norm_path(str(mp), home_str)
                candidates.append((mp, p_obj, nmp in proc_by_file))

    # 2. Open FD matches and recent files in active CWDs
    all_recent = []
    try:
        for fp_str in glob.glob(str(claude_root / "*" / "*.jsonl")):
            fp = Path(fp_str)
            if fp.name.startswith("agent-") or str(fp) in seen_paths:
                continue
            try:
                st = fp.stat()
                all_recent.append((st.st_mtime_ns // 1_000_000, int(st.st_ctime * 1000), fp))
            except OSError:
                pass
    except OSError:
        pass
    all_recent.sort(key=lambda x: x[0], reverse=True)

    matched_cwd_pids = set()
    for mtime_ms, _, fp in all_recent[:100]:
        nfp = norm_path(str(fp), home_str)
        if nfp in proc_by_file:
            candidates.append((fp, proc_by_file[nfp], True))
            continue
        if cwd_procs:
            meta = parse_claude_head_meta(fp)
            if not meta:
                continue
            _, file_cwd, _ = meta
            n_cwd = norm_path(file_cwd, home_str)
            for p in cwd_procs:
                if p["pid"] not in matched_cwd_pids and n_cwd and p["cwd"] == n_cwd:
                    if mtime_ms >= p["start_ms"] - 5_000:
                        matched_cwd_pids.add(p["pid"])
                        candidates.append((fp, p, False))
                        break

    cur_ms = now_ms()
    for fp, p_obj, is_open_fd in candidates:
        pid = p_obj["pid"]
        if pid in emitted_pids:
            continue
        try:
            st = fp.stat()
            mtime_ms = st.st_mtime_ns // 1_000_000
            ctime_ms = int(st.st_ctime * 1000)
        except OSError:
            continue
        if not pid_alive(pid):
            continue
        if pid in idle_pid_cutoff_ms and mtime_ms <= idle_pid_cutoff_ms[pid] + 1_000:
            continue
        if not is_open_fd and p_obj["start_ms"] > 0 and mtime_ms < p_obj["start_ms"] - 10_000:
            continue
        claude_stale_cap = 120_000 if (p_obj.get("is_daemon") and not is_open_fd) else CLI_MAX_STALE_MS
        if cur_ms - mtime_ms > claude_stale_cap:
            continue
        if not claude_jsonl_turn_open(fp, mtime_ms):
            continue
        meta = parse_claude_head_meta(fp)
        if not meta:
            continue
        sid, cwd, title = meta
        if sid in idle_sid_cutoff_ms and mtime_ms <= idle_sid_cutoff_ms[sid] + 1_000:
            continue
        emitted_pids.add(pid)
        emit_active(emitted, "claude", sid, cwd, title, str(fp), ctime_ms, mtime_ms, pid)


AGY_THINKING_WINDOW_MS = 600_000  # 10 minutes deep-thinking tolerance when not_fully_idle != 0
AGY_WAL_ACTIVE_WINDOW_MS = 20_000
AGY_BRAIN_ACTIVE_WINDOW_MS = 15_000
AGY_STEP_RECENT_WINDOW_MS = 300_000


def _recent_dir_activity_ms(dir_path, cur_ms=0):
    best = 0
    try:
        best = dir_path.stat().st_mtime_ns // 1_000_000
        if dir_path.name == "steps":
            max_step = -1
            max_name = ""
            for name in os.listdir(dir_path):
                if name.isdigit():
                    iv = int(name)
                    if iv > max_step:
                        max_step = iv
                        max_name = name
            if max_name:
                sp = dir_path / max_name
                try:
                    best = max(best, sp.stat().st_mtime_ns // 1_000_000)
                except OSError:
                    pass
                for leaf in ("output.txt", "step.json", "metadata.json"):
                    lp = sp / leaf
                    try:
                        best = max(best, lp.stat().st_mtime_ns // 1_000_000)
                    except OSError:
                        pass
            return best
        count = 0
        for child in dir_path.iterdir():
            count += 1
            if count > 80:
                break
            try:
                best = max(best, child.stat().st_mtime_ns // 1_000_000)
            except OSError:
                pass
    except OSError:
        pass
    return best


def _is_agy_status_active(raw_status):
    if not isinstance(raw_status, str):
        return False
    up = raw_status.strip().upper()
    if not up:
        return False
    if up in (
        "CASCADE_RUN_STATUS_RUNNING",
        "CASCADE_RUN_STATUS_BUSY",
        "CASCADE_RUN_STATUS_CANCELING",
        "CASCADE_RUN_STATUS_CANCELLING",
        "CASCADE_RUN_STATUS_PENDING",
        "CASCADE_RUN_STATUS_QUEUED",
        "CASCADE_RUN_STATUS_COMPACTING",
        "CASCADE_RUN_STATUS_IN_PROGRESS",
        "CASCADE_RUN_STATUS_EXECUTING",
        "CASCADE_RUN_STATUS_STREAMING",
        "RUNNING",
        "BUSY",
        "CANCELING",
        "CANCELLING",
        "IN_PROGRESS",
        "PENDING",
        "QUEUED",
        "COMPACTING",
        "STREAMING",
        "EXECUTING",
    ):
        return True
    if (
        up.endswith(("IDLE", "DONE", "COMPLETED", "COMPLETE", "CANCELED", "CANCELLED", "PAUSED", "UNSPECIFIED", "UNKNOWN"))
        or any(tok in up for tok in ("ERROR", "FAIL", "STOP", "ABORT", "KILLED", "INTERRUPT"))
    ):
        return False
    return up.startswith("CASCADE_RUN_STATUS_") or any(
        tok in up for tok in ("RUNNING", "BUSY", "IN_PROGRESS", "PENDING", "QUEUED", "COMPACTING")
    )


def _is_truthy_nfi(val):
    if val is None or val is False:
        return False
    if isinstance(val, (int, float)):
        return int(val) != 0
    if isinstance(val, str):
        return val.strip().lower() not in ("", "0", "false", "null", "none", "no")
    return bool(val)


def _agy_brain_activity_ms(root, cid, cur_ms):
    sys_dir = root / "brain" / cid / ".system_generated"
    if not sys_dir.is_dir():
        return 0
    best = 0
    for sub in ("logs", "steps", "messages", "tasks"):
        sd = sys_dir / sub
        if sd.is_dir():
            best = max(best, _recent_dir_activity_ms(sd, cur_ms))
    return best


def _agy_wal_and_db_activity(root, cid):
    conv_dir = root / "conversations"
    db_p = conv_dir / f"{cid}.db"
    wal_p = conv_dir / f"{cid}.db-wal"
    pb_p = conv_dir / f"{cid}.pb"
    wal_nonempty_ms = 0
    db_any_ms = 0
    try:
        wst = wal_p.stat()
        if wst.st_size > 0:
            wal_nonempty_ms = wst.st_mtime_ns // 1_000_000
            db_any_ms = max(db_any_ms, wal_nonempty_ms)
    except OSError:
        pass
    try:
        dst = db_p.stat()
        if dst.st_size > 0:
            db_any_ms = max(db_any_ms, dst.st_mtime_ns // 1_000_000)
    except OSError:
        pass
    try:
        pst = pb_p.stat()
        if pst.st_size > 0:
            db_any_ms = max(db_any_ms, pst.st_mtime_ns // 1_000_000)
    except OSError:
        pass
    return wal_nonempty_ms, db_any_ms


def _agy_conv_db_step_running(conv_db_path):
    if not conv_db_path.is_file():
        return None
    conn = open_sqlite_ro(conv_db_path)
    if conn is None:
        return None
    with closing(conn):
        try:
            try:
                rows = conn.execute(
                    "SELECT status, step_type FROM steps ORDER BY idx DESC LIMIT 8"
                ).fetchall()
            except Exception:
                rows = [
                    (r[0], 0)
                    for r in conn.execute(
                        "SELECT status FROM steps ORDER BY idx DESC LIMIT 8"
                    ).fetchall()
                ]
            if not rows:
                return None
            saw_terminal = False
            for idx_pos, row in enumerate(rows):
                st = row[0]
                stype = int(row[1]) if len(row) > 1 and isinstance(row[1], (int, float)) else 0
                is_act = False
                is_canceled_or_err = False
                if isinstance(st, bool):
                    is_act = bool(st)
                elif isinstance(st, (int, float)):
                    si = int(st)
                    is_act = si in (1, 2, 4)
                    is_canceled_or_err = si in (6, 7)
                elif isinstance(st, str):
                    s = st.strip().upper()
                    is_act = s in (
                        "1",
                        "2",
                        "4",
                        "PENDING",
                        "RUNNING",
                        "WAITING",
                        "IN_PROGRESS",
                        "STEP_STATUS_PENDING",
                        "STEP_STATUS_RUNNING",
                        "STEP_STATUS_WAITING",
                    )
                    is_canceled_or_err = s in (
                        "6",
                        "7",
                        "CANCELED",
                        "CANCELLED",
                        "ERROR",
                        "STEP_STATUS_CANCELED",
                        "STEP_STATUS_ERROR",
                    )
                if is_act:
                    return True
                saw_terminal = True
                if is_canceled_or_err or (idx_pos > 0 and stype in (14, 15)):
                    break
            return False if saw_terminal else None
        except Exception:
            return None


def _resolve_agy_root_cid(cid, parent_map):
    cur = cid
    seen = set()
    for _ in range(32):
        if not cur or cur in seen:
            break
        seen.add(cur)
        nxt = parent_map.get(cur, "")
        if not nxt or nxt == cur:
            return cur
        cur = nxt
    return cur


def _select_agy_pid(root, cid, cwd, agy_procs, fallback_pid, home_str):
    if not agy_procs:
        return fallback_pid
    conv_base = norm_path(str(root / "conversations" / f"{cid}.db"), home_str)
    conv_candidates = (
        {conv_base, f"{conv_base}-wal", f"{conv_base}-shm"} if conv_base else set()
    )
    sum_base = norm_path(str(root / "conversation_summaries.db"), home_str)
    sum_candidates = (
        {sum_base, f"{sum_base}-wal", f"{sum_base}-shm"} if sum_base else set()
    )
    presence_prefix = norm_path(str(root / "presence"), home_str)
    ncwd = norm_path(cwd or "", home_str)
    for p in agy_procs:
        ofs = p.get("open_files") or ()
        if conv_candidates and any(f in conv_candidates for f in ofs):
            return p["pid"]
    for p in agy_procs:
        ofs = p.get("open_files") or ()
        if sum_candidates and any(f in sum_candidates for f in ofs):
            return p["pid"]
        if presence_prefix and any(str(f).startswith(presence_prefix) for f in ofs):
            return p["pid"]
    if ncwd:
        for p in agy_procs:
            if p.get("cwd") == ncwd:
                return p["pid"]
    return agy_procs[0]["pid"] if agy_procs else fallback_pid


def _resolve_agy_source_path(root, cid):
    logs_dir = root / "brain" / cid / ".system_generated" / "logs"
    full_p = logs_dir / "transcript_full.jsonl"
    if full_p.is_file():
        return full_p
    comp_p = logs_dir / "transcript.jsonl"
    if comp_p.is_file():
        return comp_p
    conv_db = root / "conversations" / f"{cid}.db"
    if conv_db.is_file():
        return conv_db
    conv_pb = root / "conversations" / f"{cid}.pb"
    if conv_pb.is_file():
        return conv_pb
    return comp_p


def _agy_conv_db_step_state_pair(conv_dir, cid, root_cid):
    st = _agy_conv_db_step_running(conv_dir / f"{cid}.db")
    if st is True or cid == root_cid:
        return st
    rst = _agy_conv_db_step_running(conv_dir / f"{root_cid}.db")
    if rst is True:
        return True
    return st if st is not None else rst


def _resolve_agy_fallback_meta(root, root_cid, root_meta):
    cwd = uri_to_path(root_meta.get("ws_uris", "")) if root_meta else ""
    label = (
        (root_meta.get("title") or root_meta.get("preview") or "").strip()
        if root_meta
        else ""
    )
    meta_p = root / "brain" / root_cid / "metadata.json"
    if (not label or not cwd) and meta_p.is_file():
        try:
            mobj = json.loads(meta_p.read_text(encoding="utf-8", errors="replace"))
            if isinstance(mobj, dict):
                if not label:
                    label = (mobj.get("title") or mobj.get("summary") or "").strip()
                if not cwd:
                    cwd = uri_to_path(mobj.get("workspace") or mobj.get("cwd") or "") or (
                        (mobj.get("workspace") or mobj.get("cwd") or "").strip()
                    )
        except Exception:
            pass
    return cwd, (label or f"Antigravity Session {root_cid[:8]}")


def detect_antigravity(home, procs, emitted, home_str=None):
    eff_home_str = home_str or str(home)
    agy_procs = [p for p in procs.get("antigravity", []) if not p.get("is_gemini_cli_only")]
    cur_ms = now_ms()
    for rel in (
        ".gemini/antigravity",
        ".gemini/antigravity-cli",
        ".gemini/antigravity-ide",
        ".gemini/gemini",
        ".local/share/devspace/agy-home",
    ):
        root = home / rel
        if not root.is_dir():
            continue

        db_path = root / "conversation_summaries.db"
        if rel == ".local/share/devspace/agy-home":
            try:
                if not db_path.is_file() or db_path.stat().st_size <= 0:
                    continue
            except OSError:
                continue

        live_pid = agy_procs[0]["pid"] if agy_procs else None
        min_start_ms = min((p["start_ms"] for p in agy_procs if p["start_ms"] > 0), default=0)
        daemon_dir = root / "daemon"
        if daemon_dir.is_dir():
            for hub in daemon_dir.glob("hub_*.json"):
                try:
                    obj = json.loads(hub.read_text(encoding="utf-8", errors="replace"))
                    hpid = obj.get("pid")
                    if isinstance(hpid, int) and pid_alive(hpid):
                        if live_pid is None:
                            live_pid = hpid
                        if os.name != "nt" and os.path.isdir("/proc"):
                            try:
                                hst = (Path("/proc") / str(hpid)).stat()
                                hstart = int(hst.st_mtime * 1000)
                                min_start_ms = min(min_start_ms, hstart) if min_start_ms > 0 else hstart
                            except OSError:
                                pass
                        break
                except Exception:
                    pass
        if live_pid is None:
            continue

        parent_map = {}
        summary_by_id = {}
        tier1_active = {}
        queried_db = False

        if db_path.is_file():
            try:
                db_nonempty = db_path.stat().st_size > 0
            except OSError:
                db_nonempty = False
            conn = open_sqlite_ro(db_path) if db_nonempty else None
            if conn is not None:
                with closing(conn):
                    try:
                        cols = {r[1] for r in conn.execute("PRAGMA table_info(conversation_summaries)")}
                        if cols:
                            queried_db = True
                            p_expr = "COALESCE(parent_conversation_id, '')" if "parent_conversation_id" in cols else "''"
                            k_expr = "COALESCE(killed, 0)" if "killed" in cols else "0"
                            st_expr = "COALESCE(status, '')" if "status" in cols else "''"
                            nfi_expr = "not_fully_idle" if "not_fully_idle" in cols else "0"
                            lu_expr = "last_user_input_time" if "last_user_input_time" in cols else "NULL"
                            ws_expr = "workspace_uris" if "workspace_uris" in cols else "''"

                            for cid_p, par_p in conn.execute(
                                f"SELECT conversation_id, {p_expr} FROM conversation_summaries WHERE {p_expr} != ''"
                            ):
                                if cid_p and par_p:
                                    parent_map[str(cid_p)] = str(par_p).strip()

                            pcols = [r[1] for r in conn.execute("PRAGMA table_info(conversation_parents)")]
                            if pcols:
                                child_col = next(
                                    (c for c in ("conversation_id", "child_conversation_id", "child_id") if c in pcols),
                                    None,
                                )
                                par_col = next(
                                    (c for c in ("parent_conversation_id", "parent_id", "root_conversation_id") if c in pcols),
                                    None,
                                )
                                if child_col and par_col:
                                    for c_id, p_id in conn.execute(
                                        f"SELECT {child_col}, {par_col} FROM conversation_parents"
                                    ):
                                        if c_id and p_id and str(p_id).strip():
                                            parent_map.setdefault(str(c_id), str(p_id).strip())

                            for row in conn.execute(
                                f"SELECT conversation_id, title, preview, last_modified_time, {lu_expr}, "
                                f"{ws_expr}, {st_expr}, {nfi_expr}, {p_expr}, {k_expr} "
                                "FROM conversation_summaries "
                                "ORDER BY last_modified_time DESC LIMIT 400"
                            ):
                                cid, title, preview, lm, lu, ws_uris, st_val, nfi_val, par_id, killed_val = row
                                if not cid:
                                    continue
                                cid = str(cid)
                                lm_ms = norm_ts_ms(lm, 0)
                                lu_ms = norm_ts_ms(lu, 0)
                                summary_by_id[cid] = {
                                    "title": (title or "").strip(),
                                    "preview": (preview or "").strip(),
                                    "lm_ms": lm_ms,
                                    "ts_ms": max(lm_ms, lu_ms),
                                    "ws_uris": ws_uris or "",
                                    "status": st_val or "",
                                    "nfi": _is_truthy_nfi(nfi_val),
                                    "parent_id": (par_id or "").strip(),
                                    "killed": bool(killed_val and int(killed_val) != 0) if isinstance(killed_val, (int, float, bool)) else False,
                                }

                            if "status" in cols or "not_fully_idle" in cols:
                                nfi_pred = (
                                    f"(COALESCE({nfi_expr}, 0) != 0 OR lower(CAST({nfi_expr} AS TEXT)) = 'true')"
                                    if "not_fully_idle" in cols
                                    else "0 != 0"
                                )
                                active_rows = conn.execute(
                                    f"SELECT conversation_id, title, preview, last_modified_time, {lu_expr}, "
                                    f"{ws_expr}, {st_expr}, {nfi_expr}, {p_expr}, {k_expr} "
                                    "FROM conversation_summaries "
                                    f"WHERE {k_expr} = 0 AND (({st_expr} != '' AND {st_expr} NOT LIKE '%IDLE%') OR {nfi_pred}) "
                                    "LIMIT 200"
                                ).fetchall()
                                for cid, title, preview, lm, lu, ws_uris, st_val, nfi_val, par_id, killed_val in active_rows:
                                    if not cid:
                                        continue
                                    cid = str(cid)
                                    lm_ms = norm_ts_ms(lm, 0)
                                    lu_ms = norm_ts_ms(lu, 0)
                                    summary_by_id.setdefault(
                                        cid,
                                        {
                                            "title": (title or "").strip(),
                                            "preview": (preview or "").strip(),
                                            "lm_ms": lm_ms,
                                            "ts_ms": max(lm_ms, lu_ms),
                                            "ws_uris": ws_uris or "",
                                            "status": st_val or "",
                                            "nfi": _is_truthy_nfi(nfi_val),
                                            "parent_id": (par_id or "").strip(),
                                            "killed": False,
                                        },
                                    )
                                    st_active = _is_agy_status_active(st_val)
                                    nfi_active = _is_truthy_nfi(nfi_val)
                                    if not st_active and not nfi_active:
                                        continue
                                    root_cid = _resolve_agy_root_cid(cid, parent_map)
                                    if root_cid not in summary_by_id:
                                        rrow = conn.execute(
                                            f"SELECT conversation_id, title, preview, last_modified_time, {lu_expr}, "
                                            f"{ws_expr}, {st_expr}, {nfi_expr}, {p_expr}, {k_expr} "
                                            "FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
                                            (root_cid,),
                                        ).fetchone()
                                        if rrow:
                                            rcid, rtitle, rprev, rlm, rlu, rws, rst, rnfi, rpar, rkill = rrow
                                            rlm_ms = norm_ts_ms(rlm, 0)
                                            summary_by_id[str(rcid)] = {
                                                "title": (rtitle or "").strip(),
                                                "preview": (rprev or "").strip(),
                                                "lm_ms": rlm_ms,
                                                "ts_ms": max(rlm_ms, norm_ts_ms(rlu, 0)),
                                                "ws_uris": rws or "",
                                                "status": rst or "",
                                                "nfi": _is_truthy_nfi(rnfi),
                                                "parent_id": (rpar or "").strip(),
                                                "killed": bool(rkill and int(rkill) != 0) if isinstance(rkill, (int, float, bool)) else False,
                                            }
                                    wal_ms, db_ms = _agy_wal_and_db_activity(root, cid)
                                    brain_ms = _agy_brain_activity_ms(root, cid, cur_ms)
                                    cand_ts = max(lm_ms, lu_ms, wal_ms, db_ms, brain_ms)
                                    entry = tier1_active.setdefault(
                                        root_cid, {"status_active": False, "nfi": False, "ts_ms": 0}
                                    )
                                    entry["status_active"] = entry["status_active"] or st_active
                                    entry["nfi"] = entry["nfi"] or nfi_active
                                    entry["ts_ms"] = max(entry["ts_ms"], cand_ts)
                    except Exception:
                        pass

        emitted_root_cids = set()
        for root_cid, info in tier1_active.items():
            root_meta = summary_by_id.get(root_cid, {})
            if root_meta.get("killed"):
                continue
            r_wal_ms, r_db_ms = _agy_wal_and_db_activity(root, root_cid)
            r_brain_ms = _agy_brain_activity_ms(root, root_cid, cur_ms)
            eff_ts_ms = max(info["ts_ms"], root_meta.get("ts_ms", 0), r_wal_ms, r_db_ms, r_brain_ms)
            if eff_ts_ms <= MIN_VALID_EPOCH_MS:
                continue

            is_running = False
            if info["status_active"]:
                if cur_ms - eff_ts_ms <= CLI_MAX_STALE_MS and (
                    min_start_ms <= 0
                    or eff_ts_ms >= min_start_ms - 30_000
                    or cur_ms - eff_ts_ms <= AGY_THINKING_WINDOW_MS
                ):
                    is_running = True
            if not is_running and info["nfi"]:
                if cur_ms - eff_ts_ms <= AGY_THINKING_WINDOW_MS and (
                    min_start_ms <= 0
                    or eff_ts_ms >= min_start_ms - 30_000
                    or cur_ms - eff_ts_ms <= 180_000
                ):
                    is_running = True
            if not is_running:
                continue

            emitted_root_cids.add(root_cid)
            cwd = uri_to_path(root_meta.get("ws_uris", ""))
            src = _resolve_agy_source_path(root, root_cid)
            label = (
                root_meta.get("title")
                or root_meta.get("preview")
                or f"Antigravity Session {root_cid[:8]}"
            )
            chosen_pid = _select_agy_pid(root, root_cid, cwd, agy_procs, live_pid, eff_home_str)
            emit_active(
                emitted,
                "antigravity",
                root_cid,
                cwd,
                label,
                str(src),
                eff_ts_ms,
                eff_ts_ms,
                chosen_pid,
            )

        # Tier 2: Per-conversation WAL & steps table (status IN (1, 2))
        conv_dir = root / "conversations"
        if conv_dir.is_dir():
            conv_candidates = {}
            db_files = []
            try:
                for entry in os.scandir(conv_dir):
                    nm = entry.name
                    if nm.endswith(".db-wal") and len(nm) > 7:
                        cid_w = nm[:-7]
                        try:
                            wst = entry.stat()
                            if wst.st_size > 0:
                                wms = wst.st_mtime_ns // 1_000_000
                                if cur_ms - wms <= AGY_STEP_RECENT_WINDOW_MS:
                                    prev = conv_candidates.get(cid_w, (0, 0))
                                    conv_candidates[cid_w] = (max(prev[0], wms), max(prev[1], wms))
                        except OSError:
                            pass
                    elif nm.endswith(".db") and len(nm) > 3:
                        try:
                            dst = entry.stat()
                            if dst.st_size > 0:
                                dms = dst.st_mtime_ns // 1_000_000
                                if cur_ms - dms <= AGY_STEP_RECENT_WINDOW_MS:
                                    db_files.append((dms, nm[:-3]))
                        except OSError:
                            pass
            except OSError:
                pass

            db_files.sort(key=lambda x: x[0], reverse=True)
            for dms, cid_d in db_files[:25]:
                prev = conv_candidates.get(cid_d, (0, 0))
                conv_candidates[cid_d] = (prev[0], max(prev[1], dms))

            for cid_c, (wal_ms, any_db_ms) in conv_candidates.items():
                root_cid = _resolve_agy_root_cid(cid_c, parent_map)
                if root_cid in emitted_root_cids:
                    continue
                root_meta = summary_by_id.get(root_cid, {})
                if root_meta.get("killed"):
                    continue
                summary_lm_ms = root_meta.get("lm_ms", 0)
                step_state = _agy_conv_db_step_state_pair(conv_dir, cid_c, root_cid)

                is_tier2_running = False
                if step_state is True and cur_ms - any_db_ms <= AGY_STEP_RECENT_WINDOW_MS:
                    is_tier2_running = True
                elif (
                    wal_ms > MIN_VALID_EPOCH_MS
                    and cur_ms - wal_ms <= AGY_WAL_ACTIVE_WINDOW_MS
                    and wal_ms > summary_lm_ms + 1_500
                    and step_state is not False
                ):
                    is_tier2_running = True

                if not is_tier2_running:
                    continue

                eff_ts_ms = max(wal_ms, any_db_ms, summary_lm_ms)
                emitted_root_cids.add(root_cid)
                cwd, label = _resolve_agy_fallback_meta(root, root_cid, root_meta)
                src = _resolve_agy_source_path(root, root_cid)
                chosen_pid = _select_agy_pid(root, root_cid, cwd, agy_procs, live_pid, eff_home_str)
                emit_active(
                    emitted,
                    "antigravity",
                    root_cid,
                    cwd,
                    label,
                    str(src),
                    eff_ts_ms,
                    eff_ts_ms,
                    chosen_pid,
                )

        # Tier 3: Recent brain activity
        brain_dir = root / "brain"
        if brain_dir.is_dir():
            try:
                scanned = 0
                for cdir in brain_dir.iterdir():
                    scanned += 1
                    if scanned > 600:
                        break
                    if not cdir.is_dir():
                        continue
                    cid = cdir.name
                    root_cid = _resolve_agy_root_cid(cid, parent_map)
                    if root_cid in emitted_root_cids:
                        continue
                    root_meta = summary_by_id.get(root_cid, {})
                    if root_meta.get("killed"):
                        continue

                    fs_act_ms = _agy_brain_activity_ms(root, cid, cur_ms)
                    window_ms = AGY_BRAIN_ACTIVE_WINDOW_MS if queried_db else 20_000
                    if fs_act_ms <= MIN_VALID_EPOCH_MS or cur_ms - fs_act_ms > window_ms:
                        continue
                    if queried_db:
                        summary_lm_ms = root_meta.get("lm_ms", 0)
                        step_state = _agy_conv_db_step_state_pair(root / "conversations", cid, root_cid)
                        if fs_act_ms <= summary_lm_ms + 1_500 or step_state is False:
                            continue
                    else:
                        sys_dir = cdir / ".system_generated"
                        logs_dir = sys_dir / "logs"
                        if not (
                            (logs_dir / "transcript_full.jsonl").is_file()
                            or (logs_dir / "transcript.jsonl").is_file()
                            or (cdir / "metadata.json").is_file()
                            or (sys_dir / "steps").is_dir()
                        ):
                            continue
                        if min_start_ms > 0 and fs_act_ms < min_start_ms - 5_000:
                            continue

                    emitted_root_cids.add(root_cid)
                    cwd, label = _resolve_agy_fallback_meta(root, root_cid, root_meta)
                    src = _resolve_agy_source_path(root, root_cid)
                    chosen_pid = _select_agy_pid(root, root_cid, cwd, agy_procs, live_pid, eff_home_str)
                    emit_active(
                        emitted,
                        "antigravity",
                        root_cid,
                        cwd,
                        label,
                        str(src),
                        fs_act_ms,
                        fs_act_ms,
                        chosen_pid,
                    )
            except OSError:
                pass


def is_gemini_cli_session_open(doc):
    if not isinstance(doc, dict):
        return False
    msgs = doc.get("messages")
    if not isinstance(msgs, list) or not msgs:
        return False
    last = None
    for item in reversed(msgs):
        if not isinstance(item, dict):
            continue
        mtype = (item.get("type") or item.get("role") or "").strip().lower()
        if mtype in ("info", "system", "thought"):
            continue
        last = item
        break
    if last is None:
        return False
    mtype = (last.get("type") or last.get("role") or "").strip().lower()
    if mtype in ("error", "cancelled", "canceled", "aborted"):
        return False
    if mtype in ("user", "tool", "tool_result", "function", "function_response"):
        txt = extract_text(last.get("content")).strip().lower()
        if txt.startswith("[request interrupted") or txt.startswith("[cancelled"):
            return False
        return True
    if mtype in ("gemini", "model", "assistant"):
        if last.get("streaming") is True or last.get("partial") is True:
            return True
        st = (last.get("status") or "").strip().lower()
        if st in ("running", "streaming", "pending", "in_progress"):
            return True
        tcalls = last.get("toolCalls") or last.get("tool_calls")
        if isinstance(tcalls, list) and tcalls:
            for tc in tcalls:
                if not isinstance(tc, dict):
                    continue
                tc_st = (tc.get("status") or "").strip().lower()
                if tc_st in ("pending", "running", "executing", "scheduled", "validating"):
                    return True
                has_res = any(
                    tc.get(k) is not None for k in ("result", "resultDisplay", "output", "response")
                )
                if not has_res and tc_st not in (
                    "success",
                    "completed",
                    "done",
                    "error",
                    "failed",
                    "cancelled",
                    "canceled",
                    "rejected",
                    "confirming",
                ):
                    return True
        return False
    return False


def _load_gemini_project_hash_map(gemini_root, gemini_procs, home_str):
    hash_to_cwd = {}
    for p in gemini_procs:
        pcwd = p.get("cwd") or ""
        if pcwd:
            for variant in (pcwd, pcwd.rstrip("/")):
                if variant:
                    h = hashlib.sha256(variant.encode("utf-8", "replace")).hexdigest()
                    hash_to_cwd.setdefault(h, pcwd)
    for pj_rel in ("projects.json", "tmp/projects.json"):
        pj = gemini_root / pj_rel
        if pj.is_file():
            try:
                pobj = json.loads(pj.read_text(encoding="utf-8", errors="replace"))
                projects = pobj.get("projects") if isinstance(pobj, dict) else None
                mapping = projects if isinstance(projects, dict) else (pobj if isinstance(pobj, dict) else {})
                for k, v in mapping.items():
                    if isinstance(k, str) and isinstance(v, str):
                        if "/" in k or "\\" in k:
                            hash_to_cwd.setdefault(v.strip(), norm_path(k, home_str) or k.strip())
                            hk = hashlib.sha256(k.strip().encode("utf-8", "replace")).hexdigest()
                            hash_to_cwd.setdefault(hk, norm_path(k, home_str) or k.strip())
                        elif "/" in v or "\\" in v:
                            hash_to_cwd.setdefault(k.strip(), norm_path(v, home_str) or v.strip())
            except Exception:
                pass
    return hash_to_cwd


def detect_gemini_cli(home, home_str, procs, emitted):
    gemini_procs = [p for p in procs.get("antigravity", []) if p.get("is_gemini_cli")]
    if not gemini_procs:
        return
    gemini_root = Path(os.environ.get("GEMINI_CLI_HOME") or (home / ".gemini"))
    tmp_root = gemini_root / "tmp"
    if not tmp_root.is_dir():
        return

    hash_to_cwd = _load_gemini_project_hash_map(gemini_root, gemini_procs, home_str)
    session_files = []
    try:
        for pdir in tmp_root.iterdir():
            if not pdir.is_dir():
                continue
            chats_dir = pdir / "chats"
            scan_dirs = [chats_dir] if chats_dir.is_dir() else [pdir]
            for sdir in scan_dirs:
                for fp in sdir.glob("session-*.json"):
                    try:
                        st = fp.stat()
                        session_files.append((st.st_mtime_ns // 1_000_000, int(st.st_ctime * 1000), pdir, fp))
                    except OSError:
                        pass
    except OSError:
        return

    session_files.sort(key=lambda x: x[0], reverse=True)
    cur_ms = now_ms()
    for mtime_ms, ctime_ms, pdir, fp in session_files[:40]:
        if cur_ms - mtime_ms > CLI_MAX_STALE_MS:
            continue
        try:
            doc = json.loads(fp.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            continue
        if not isinstance(doc, dict) or not is_gemini_cli_session_open(doc):
            continue

        sid = (doc.get("sessionId") or doc.get("id") or fp.stem).strip()
        if not sid:
            continue
        phash = (doc.get("projectHash") or pdir.name or "").strip()
        cwd = (doc.get("cwd") or doc.get("projectRoot") or doc.get("workspace") or "").strip()
        if not cwd:
            pr_file = pdir / ".project_root"
            if pr_file.is_file():
                try:
                    cwd = pr_file.read_text(encoding="utf-8", errors="replace").strip()
                except OSError:
                    pass
        if not cwd and phash in hash_to_cwd:
            cwd = hash_to_cwd[phash]

        nfp = norm_path(str(fp), home_str)
        ncwd = norm_path(cwd, home_str)
        matched_proc = None
        for p in gemini_procs:
            if nfp in (p.get("open_files") or ()):
                matched_proc = p
                break
            if sid in (p.get("session_args") or ()):
                matched_proc = p
                break
            if ncwd and p.get("cwd") == ncwd and (p["start_ms"] <= 0 or mtime_ms >= p["start_ms"] - 10_000):
                matched_proc = p
                break
        if matched_proc is None:
            for p in gemini_procs:
                if p["start_ms"] <= 0 or mtime_ms >= p["start_ms"] - 10_000:
                    matched_proc = p
                    break
        if matched_proc is None:
            continue

        if not cwd and matched_proc.get("cwd"):
            cwd = matched_proc["cwd"]

        title = (doc.get("summary") or doc.get("title") or "").strip()
        if not title:
            for msg in doc.get("messages") or []:
                if isinstance(msg, dict) and (msg.get("type") or msg.get("role")) == "user":
                    txt = extract_text(msg.get("content"))
                    if is_real_user_text(txt):
                        title = txt
                        break
        created_ms = norm_ts_ms(doc.get("startTime"), ctime_ms)
        updated_ms = max(mtime_ms, norm_ts_ms(doc.get("lastUpdated"), mtime_ms))
        emit_active(
            emitted,
            "antigravity",
            sid,
            cwd,
            title or f"Gemini Session {sid[:8]}",
            str(fp),
            created_ms,
            updated_ms,
            matched_proc["pid"],
        )


def is_opencode_msg_open(mdata):
    if not isinstance(mdata, dict):
        return False
    if mdata.get("error") is not None:
        return False
    if mdata.get("aborted") is True or mdata.get("cancelled") is True:
        return False
    role = mdata.get("role")
    if role in ("user", "tool"):
        return True
    if role == "assistant":
        finish = mdata.get("finish")
        if isinstance(finish, str):
            low = finish.strip().lower()
            if low in ("tool-calls", "tool_calls", "tooluse", "tool_use"):
                return True
            if low in (
                "stop",
                "end_turn",
                "end-turn",
                "length",
                "max_tokens",
                "error",
                "aborted",
                "cancelled",
                "canceled",
                "content-filter",
                "content_filter",
            ):
                return False
        mtime_obj = mdata.get("time") if isinstance(mdata.get("time"), dict) else {}
        return norm_ts_ms(mtime_obj.get("completed"), 0) <= 0
    return False


def detect_opencode_or_kilo(engine, db_candidates, eng_procs, home_str, emitted):
    if not eng_procs:
        return
    db_path = next((p for p in db_candidates if p and p.is_file()), None)
    if db_path is None:
        return
    conn = open_sqlite_ro(db_path)
    if conn is None:
        return

    norm_db = norm_path(str(db_path), home_str)
    proc_by_sid = {}
    cli_by_cwd = {}
    db_fd_proc = None
    daemon_proc = None
    for p in eng_procs:
        for sa in p["session_args"]:
            proc_by_sid.setdefault(sa, p)
        if not p["is_daemon"] and p["cwd"] and p["cwd"] != "/":
            cli_by_cwd.setdefault(p["cwd"], p)
        if db_fd_proc is None and norm_db in p["open_files"]:
            db_fd_proc = p
        if daemon_proc is None and p["is_daemon"]:
            daemon_proc = p

    cur_ms = now_ms()
    with closing(conn):
        try:
            scols = {r[1] for r in conn.execute("PRAGMA table_info(session)")}
            mcols = {r[1] for r in conn.execute("PRAGMA table_info(message)")}
            pcols = {r[1] for r in conn.execute("PRAGMA table_info(part)")}
            comp_expr = "time_compacting" if "time_compacting" in scols else "NULL"
            msg_tu_expr = "time_updated" if "time_updated" in mcols else "NULL"
            has_part_tu = "session_id" in pcols and "time_updated" in pcols

            rows = conn.execute(
                f"SELECT id, title, directory, time_created, time_updated, {comp_expr} "
                "FROM session WHERE (time_archived IS NULL OR time_archived = 0) "
                "AND (parent_id IS NULL OR parent_id = '') "
                "ORDER BY time_updated DESC LIMIT 60"
            ).fetchall()
            for sid, title, directory, tc, tu, compacting in rows:
                if not sid:
                    continue
                ndir = norm_path(directory or "", home_str)
                matched_proc = (
                    proc_by_sid.get(sid)
                    or (cli_by_cwd.get(ndir) if ndir else None)
                    or db_fd_proc
                    or daemon_proc
                )
                if matched_proc is None:
                    if proc_by_sid or cli_by_cwd:
                        continue
                    matched_proc = eng_procs[0]

                comp_ms = norm_ts_ms(compacting, 0)
                turn_open = comp_ms > 0
                msg_act_ms = 0
                if not turn_open:
                    msg_row = conn.execute(
                        f"SELECT data, time_created, {msg_tu_expr} FROM message WHERE session_id = ? "
                        "ORDER BY time_created DESC, rowid DESC LIMIT 1",
                        (sid,),
                    ).fetchone()
                    if msg_row and isinstance(msg_row[0], str):
                        msg_act_ms = max(norm_ts_ms(msg_row[1], 0), norm_ts_ms(msg_row[2], 0))
                        try:
                            mdata = json.loads(msg_row[0])
                        except Exception:
                            mdata = {}
                        turn_open = is_opencode_msg_open(mdata)
                if not turn_open:
                    continue

                part_act_ms = 0
                if has_part_tu:
                    try:
                        prow = conn.execute(
                            "SELECT MAX(time_updated) FROM part WHERE session_id = ?",
                            (sid,),
                        ).fetchone()
                        if prow is not None:
                            part_act_ms = norm_ts_ms(prow[0], 0)
                    except Exception:
                        pass

                c_ms = norm_ts_ms(tc, cur_ms)
                u_ms = max(norm_ts_ms(tu, 0), comp_ms, msg_act_ms, part_act_ms)
                if u_ms <= MIN_VALID_EPOCH_MS:
                    continue

                # Strict two-factor freshness: never let a multi-day `opencode serve` daemon
                # revive an abandoned/interrupted historical turn!
                p_start = matched_proc.get("start_ms") or 0
                if p_start > MIN_VALID_EPOCH_MS and u_ms < p_start - 10_000:
                    continue
                stale_limit = DAEMON_MAX_STALE_MS if matched_proc.get("is_daemon") else CLI_MAX_STALE_MS
                if cur_ms - u_ms > stale_limit:
                    continue

                emit_active(
                    emitted,
                    engine,
                    sid,
                    directory or "",
                    title or f"{engine.title()} Session {sid[:8]}",
                    str(db_path),
                    c_ms,
                    u_ms,
                    matched_proc["pid"],
                )
        except Exception:
            pass


def detect_dsh(home, home_str, procs, emitted):
    dsh_procs = procs.get("dsh", [])
    if not dsh_procs:
        return
    dsh_home = Path(os.environ.get("DSH_HOME") or (home / ".dsh"))
    projcache = dsh_home / "storages" / "session_projcache" / "sessions"
    if not projcache.is_dir():
        return
    files = []
    try:
        for fp in projcache.glob("*.json"):
            try:
                files.append((fp.stat().st_mtime_ns // 1_000_000, fp))
            except OSError:
                pass
    except OSError:
        return
    files.sort(key=lambda x: x[0], reverse=True)
    cur_ms = now_ms()
    for mtime_ms, fp in files[:50]:
        try:
            raw = json.loads(fp.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            continue
        if not isinstance(raw, dict):
            continue
        rec = raw.get("record") if isinstance(raw.get("record"), dict) else raw
        ident = rec.get("identity") if isinstance(rec.get("identity"), dict) else {}
        if ident.get("origin") == "subagent" or ident.get("parentId") or rec.get("parentId"):
            continue
        rows = rec.get("rows") if isinstance(rec.get("rows"), dict) else {}
        app_val = (rows.get("approvalState") or {}).get("val") if isinstance(rows.get("approvalState"), dict) else {}
        tb_val = (rows.get("turnBoundary") or {}).get("val") if isinstance(rows.get("turnBoundary"), dict) else {}
        plan_val = (rows.get("plan") or {}).get("val") if isinstance(rows.get("plan"), dict) else {}
        turn_open = (
            (isinstance(app_val, dict) and app_val.get("turnOpen") is True)
            or (isinstance(tb_val, dict) and isinstance(tb_val.get("openTurnStartSeq"), int) and tb_val.get("openTurnStartSeq") >= 0)
            or (isinstance(plan_val, dict) and plan_val.get("running") not in (None, False))
        )
        if not turn_open:
            continue
        sid = str(ident.get("id") or rec.get("id") or fp.stem)
        wd_val = (rows.get("workingDirectory") or {}).get("val") if isinstance(rows.get("workingDirectory"), dict) else None
        cwd = wd_val or ident.get("cwd") or rec.get("cwd") or ""
        ncwd = norm_path(cwd, home_str)
        nfp = norm_path(str(fp), home_str)

        matched_proc = None
        for p in dsh_procs:
            if nfp in p["open_files"] or sid in p["session_args"]:
                matched_proc = p
                break
            if ncwd and p["cwd"] == ncwd:
                matched_proc = p
                break
        if matched_proc is None:
            matched_proc = dsh_procs[0]

        p_start = matched_proc.get("start_ms") or 0
        if p_start > MIN_VALID_EPOCH_MS and mtime_ms < p_start - 10_000:
            continue
        if cur_ms - mtime_ms > CLI_MAX_STALE_MS:
            continue

        t_val = (rows.get("title") or {}).get("val") if isinstance(rows.get("title"), dict) else None
        title = t_val or f"DSH Session {sid[:8]}"
        created_ms = norm_ts_ms(ident.get("createdAt"), mtime_ms)
        emit_active(emitted, "dsh", sid, cwd, title, str(fp), created_ms, mtime_ms, matched_proc["pid"])


def pi_jsonl_turn_open(path_obj):
    lines = read_tail_lines(path_obj, TAIL_SCAN_BYTES)
    if not lines:
        return False
    turn_open = False
    for line in lines:
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if not isinstance(ev, dict) or ev.get("type") != "message":
            continue
        msg = ev.get("message") if isinstance(ev.get("message"), dict) else {}
        role = msg.get("role")
        if role == "system":
            continue
        if role in ("user", "toolResult", "tool", "tool_result"):
            turn_open = True
        elif role == "assistant":
            if msg.get("partial") is True or msg.get("streaming") is True:
                turn_open = True
                continue
            if msg.get("errorMessage") is not None or msg.get("error") is not None:
                turn_open = False
                continue
            sr = msg.get("stopReason") or msg.get("stop_reason")
            if isinstance(sr, str):
                low = sr.strip().lower()
                if low in ("tooluse", "tool_use", "tool_calls", "tool-calls", "streaming"):
                    turn_open = True
                    continue
                if low in (
                    "stop",
                    "end_turn",
                    "end-turn",
                    "length",
                    "max_tokens",
                    "aborted",
                    "cancelled",
                    "canceled",
                    "error",
                ):
                    turn_open = False
                    continue
            content = msg.get("content")
            turn_open = isinstance(content, list) and any(
                isinstance(b, dict) and b.get("type") in ("toolCall", "tool_call", "tool_use")
                for b in content
            )
    return turn_open


def detect_pi(home, home_str, procs, emitted):
    pi_procs = procs.get("pi", [])
    if not pi_procs:
        return
    pi_root_env = os.environ.get("PI_CODING_AGENT_SESSION_DIR")
    if pi_root_env:
        pi_root = Path(pi_root_env)
    else:
        pi_root = Path(os.environ.get("PI_CODING_AGENT_DIR") or (home / ".pi" / "agent")) / "sessions"
    if not pi_root.is_dir():
        return

    files = []
    try:
        for fp in pi_root.rglob("*.jsonl"):
            try:
                st = fp.stat()
                files.append((st.st_mtime_ns // 1_000_000, int(st.st_ctime * 1000), fp))
            except OSError:
                pass
    except OSError:
        return
    files.sort(key=lambda x: x[0], reverse=True)

    cur_ms = now_ms()
    for mtime_ms, ctime_ms, fp in files[:60]:
        if cur_ms - mtime_ms > CLI_MAX_STALE_MS:
            continue
        nfp = norm_path(str(fp), home_str)
        sid = None
        cwd = ""
        title = None
        try:
            with fp.open("rb") as f:
                for _ in range(60):
                    raw = f.readline()
                    if not raw:
                        break
                    try:
                        ev = json.loads(raw.decode("utf-8", "replace"))
                    except Exception:
                        continue
                    if not isinstance(ev, dict):
                        continue
                    if ev.get("type") == "session":
                        sid = ev.get("id") or sid
                        cwd = ev.get("cwd") or cwd
                    elif ev.get("type") == "session_info" and isinstance(ev.get("name"), str) and ev["name"].strip():
                        title = ev["name"].strip()
                    elif ev.get("type") == "message" and not title:
                        msg = ev.get("message") if isinstance(ev.get("message"), dict) else {}
                        if msg.get("role") == "user":
                            txt = extract_text(msg.get("content"))
                            if is_real_user_text(txt):
                                title = txt
        except OSError:
            continue
        if not sid:
            sid = fp.stem
        ncwd = norm_path(cwd, home_str)
        matched_proc = None
        for p in pi_procs:
            if nfp in p["open_files"]:
                matched_proc = p
                break
            if sid in p["session_args"] or any(sid in a for a in p["session_args"]):
                if p["start_ms"] <= 0 or mtime_ms >= p["start_ms"] - 10_000:
                    matched_proc = p
                    break
            if not p["is_daemon"] and not p["session_args"] and ncwd and p["cwd"] == ncwd and mtime_ms >= p["start_ms"] - 5_000:
                matched_proc = p
                break
            if p["is_daemon"] and cur_ms - mtime_ms <= DAEMON_MAX_STALE_MS and (p["start_ms"] <= 0 or mtime_ms >= p["start_ms"] - 5_000):
                matched_proc = p
                break
        if matched_proc is None or not pi_jsonl_turn_open(fp):
            continue
        emit_active(
            emitted,
            "pi",
            sid,
            cwd,
            title or f"Pi Session {sid[:8]}",
            str(fp),
            ctime_ms,
            mtime_ms,
            matched_proc["pid"],
        )


def is_cline_messages_open(val):
    items = val if isinstance(val, list) else (val.get("messages") if isinstance(val, dict) else None)
    if not isinstance(items, list):
        return False
    last = next((it for it in reversed(items) if isinstance(it, dict)), None)
    if last is None:
        return False
    if last.get("partial") is True:
        return True

    msg_type = last.get("type")
    if isinstance(msg_type, str):
        if msg_type == "ask":
            return False
        if msg_type == "say":
            say = last.get("say")
            if say in ("completion_result", "error"):
                return False
            if say == "api_req_started":
                txt = last.get("text")
                if not isinstance(txt, str):
                    return True
                try:
                    req_info = json.loads(txt)
                except Exception:
                    return True
                if not isinstance(req_info, dict):
                    return True
                done = (
                    req_info.get("cost") is not None
                    or req_info.get("cancelReason") is not None
                    or req_info.get("streamingFailedMessage") is not None
                )
                return not done
            return say in (
                "task",
                "user_feedback",
                "user_feedback_diff",
                "command_output",
                "mcp_server_request_started",
                "tool",
                "command",
            )
        return False

    role = last.get("role")
    if role in ("user", "tool"):
        txt = extract_text(last.get("content")) or (last.get("text") if isinstance(last.get("text"), str) else "")
        low = txt.lower()
        if "[task was interrupted" in low or "[request interrupted" in low or "[execution aborted" in low:
            return False
        return True
    if role == "assistant":
        if last.get("error") is not None:
            return False
        sr = last.get("stop_reason") or last.get("stopReason") or last.get("finish_reason")
        if isinstance(sr, str):
            low = sr.strip().lower()
            if low in ("tool_use", "tooluse", "tool_calls", "tool-calls"):
                return True
            if low in (
                "end_turn",
                "end-turn",
                "stop",
                "max_tokens",
                "length",
                "stop_sequence",
                "error",
                "aborted",
                "cancelled",
                "canceled",
            ):
                return False
        content = last.get("content")
        return isinstance(content, list) and any(
            isinstance(b, dict) and b.get("type") in ("tool_use", "toolCall", "tool_call")
            for b in content
        )
    return False


def _ide_global_storage_task_roots(home, ext_id):
    roots = [
        home / ".aexus-code" / "exthost-storage" / "global" / ext_id / "tasks",
    ]
    for cfg_app in ("Code", "Code - Insiders", "Cursor", "Antigravity", "Windsurf", "VSCodium"):
        roots.append(home / ".config" / cfg_app / "User" / "globalStorage" / ext_id / "tasks")
        roots.append(home / "Library" / "Application Support" / cfg_app / "User" / "globalStorage" / ext_id / "tasks")
    appdata = os.environ.get("APPDATA")
    if appdata:
        ap = Path(appdata)
        for cfg_app in ("Code", "Code - Insiders", "Cursor", "Antigravity", "Windsurf", "VSCodium"):
            roots.append(ap / cfg_app / "User" / "globalStorage" / ext_id / "tasks")
    for srv_dir in (
        ".vscode-server",
        ".vscode-server-insiders",
        ".cursor-server",
        ".antigravity-server",
        ".windsurf-server",
        ".vscodium-server",
        ".openvscode-server",
    ):
        roots.append(home / srv_dir / "data" / "User" / "globalStorage" / ext_id / "tasks")
    return roots


def detect_cline(home, home_str, procs, emitted):
    _detect_cline_like_tasks("cline", "Cline", home, home_str, procs.get("cline", []), emitted)


def detect_kilo_ext_tasks(home, home_str, procs, emitted):
    kilo_procs = procs.get("kilo", [])
    if not kilo_procs:
        return
    _detect_cline_like_tasks(
        "kilo",
        "Kilo",
        home,
        home_str,
        kilo_procs,
        emitted,
        custom_roots=_ide_global_storage_task_roots(home, "kilocode.kilo-code"),
    )


def _detect_cline_like_tasks(engine, label_prefix, home, home_str, cline_procs, emitted, custom_roots=None):
    if custom_roots is not None:
        roots = list(custom_roots)
    else:
        cline_env = os.environ.get("CLINE_DIR")
        cline_base = Path(cline_env) if cline_env else (home / ".cline")
        roots = [
            cline_base / "data" / "sessions",
            cline_base / "data" / "tasks",
        ]
        if not cline_env:
            roots.extend(_ide_global_storage_task_roots(home, "saoudrizwan.claude-dev"))
    dirs = []
    for root in roots:
        if not root.is_dir():
            continue
        try:
            for d in root.iterdir():
                if d.is_dir():
                    try:
                        dirs.append((d.stat().st_mtime_ns // 1_000_000, d))
                    except OSError:
                        pass
        except OSError:
            pass
    dirs.sort(key=lambda x: x[0], reverse=True)
    cur_ms = now_ms()

    for _, tdir in dirs[:40]:
        tid = tdir.name
        meta = {}
        for mname in (f"{tid}.json", "metadata.json", "task_metadata.json"):
            mp = tdir / mname
            if mp.is_file():
                try:
                    meta = json.loads(mp.read_text(encoding="utf-8", errors="replace"))
                    if not isinstance(meta, dict):
                        meta = {}
                except Exception:
                    meta = {}
                break
        if meta.get("isSubagent") or meta.get("is_subagent"):
            continue
        ended = meta.get("endedAt") if meta.get("endedAt") is not None else meta.get("ended_at")
        if ended is not None and (not isinstance(ended, str) or ended.strip()):
            continue
        if meta.get("exitCode") is not None or meta.get("exit_code") is not None:
            continue

        status_raw = meta.get("status") or meta.get("state")
        if isinstance(status_raw, str):
            st_low = status_raw.strip().lower()
            if st_low in (
                "completed",
                "complete",
                "done",
                "succeeded",
                "success",
                "failed",
                "error",
                "errored",
                "cancelled",
                "canceled",
                "aborted",
                "interrupted",
                "stopped",
                "exited",
                "idle",
            ):
                continue

        cwd = ""
        for k in ("cwd", "workspace_root", "workspaceRoot", "workspace", "workspacePath"):
            if isinstance(meta.get(k), str) and meta[k].strip():
                cwd = meta[k].strip()
                break
        ncwd = norm_path(cwd, home_str)

        # Strict PID ownership: if metadata records a task PID that has exited, NEVER fall back
        # to a long-running `--cline-hub-daemon` or extensionHost process!
        meta_pid = meta.get("pid")
        live_pid = None
        via_daemon = False
        matched_start_ms = 0
        if isinstance(meta_pid, int) and meta_pid > 0:
            if not pid_alive(meta_pid):
                continue
            live_pid = meta_pid
        else:
            for p in cline_procs:
                if not p["is_daemon"] and ncwd and p["cwd"] == ncwd:
                    live_pid = p["pid"]
                    matched_start_ms = p["start_ms"]
                    break
            if live_pid is None and cline_procs:
                live_pid = cline_procs[0]["pid"]
                via_daemon = bool(cline_procs[0]["is_daemon"])
                matched_start_ms = cline_procs[0]["start_ms"]
        if live_pid is None:
            continue

        ui_path = tdir / "ui_messages.json"
        msg_path = tdir / f"{tid}.messages.json"
        api_path = tdir / "api_conversation_history.json"
        candidates_p = [p for p in (msg_path, ui_path, api_path) if p.is_file()]
        if not candidates_p:
            continue
        src_path = candidates_p[0]
        try:
            mtime_ms = max(p.stat().st_mtime_ns // 1_000_000 for p in candidates_p)
            ctime_ms = int(src_path.stat().st_ctime * 1000)
        except OSError:
            continue

        # Multi-day daemon guard (e.g. 72-day `--cline-hub-daemon` on bupt208): require tight freshness
        max_stale = 180_000 if via_daemon else DAEMON_MAX_STALE_MS
        if cur_ms - mtime_ms > max_stale:
            continue
        if matched_start_ms > MIN_VALID_EPOCH_MS and mtime_ms < matched_start_ms - 10_000:
            continue

        # Prefer ui_messages.json over api_conversation_history.json for extension tasks so `ask`
        # (paused awaiting user approval) and completed `api_req_started` are respected accurately.
        eval_order = [p for p in (msg_path, ui_path, api_path) if p.is_file()]
        turn_open = False
        for cand_p in eval_order:
            try:
                val = json.loads(cand_p.read_text(encoding="utf-8", errors="replace"))
                turn_open = is_cline_messages_open(val)
                break
            except Exception:
                continue
        if not turn_open:
            continue

        title = meta.get("title") or meta.get("prompt") or f"{label_prefix} Session {tid[:8]}"
        if isinstance(title, str):
            m = re.search(r"<user_input[^>]*>\s*(.*?)\s*</user_input>", title, re.S)
            if m:
                title = m.group(1)
        emit_active(emitted, engine, tid, cwd, title, str(src_path), ctime_ms, mtime_ms, live_pid)


def snapshot():
    home = Path.home()
    home_str = str(home)
    procs = collect_live_processes(home_str)
    emitted = set()

    for fn in (
        lambda: detect_codex(home, home_str, procs, emitted),
        lambda: detect_claude(home, home_str, procs, emitted),
        lambda: detect_antigravity(home, procs, emitted, home_str),
        lambda: detect_gemini_cli(home, home_str, procs, emitted),
        lambda: detect_opencode_or_kilo(
            "opencode",
            [
                Path(os.environ["XDG_DATA_HOME"]) / "opencode" / "opencode.db"
                if os.environ.get("XDG_DATA_HOME")
                else None,
                Path(os.environ["LOCALAPPDATA"]) / "opencode" / "opencode.db"
                if os.environ.get("LOCALAPPDATA")
                else None,
                home / ".local" / "share" / "opencode" / "opencode.db",
            ],
            procs.get("opencode", []),
            home_str,
            emitted,
        ),
        lambda: detect_opencode_or_kilo(
            "kilo",
            [
                Path(os.environ["XDG_DATA_HOME"]) / "kilo" / "kilo.db"
                if os.environ.get("XDG_DATA_HOME")
                else None,
                Path(os.environ["LOCALAPPDATA"]) / "kilo" / "kilo.db"
                if os.environ.get("LOCALAPPDATA")
                else None,
                home / ".local" / "share" / "kilo" / "kilo.db",
            ],
            procs.get("kilo", []),
            home_str,
            emitted,
        ),
        lambda: detect_kilo_ext_tasks(home, home_str, procs, emitted),
        lambda: detect_dsh(home, home_str, procs, emitted),
        lambda: detect_pi(home, home_str, procs, emitted),
        lambda: detect_cline(home, home_str, procs, emitted),
    ):
        try:
            fn()
        except Exception:
            pass


if __name__ == "__main__":
    snapshot()
    print("__AEXUS_ACTIVE_OK__")
