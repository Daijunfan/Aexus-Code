"""Install an already signed macOS bundle, waiting for an idle workbench."""
from contextlib import closing
import ctypes
import fcntl
from http.client import HTTPConnection, HTTPException
import json
import os
import plistlib
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import time

TARGET = Path('/Applications/Aexus Code.app')
STATE = Path.home() / '.local/state/aexus-code/update'
REGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

# Match third-party coding agent backends spawned inside Aexus Code's workspace extension host.
# Detached daemons (e.g. persistent language_server --standalone / agy --hub under PID 1),
# remote SSH sessions, and external desktop/terminal agents are NOT descendants of Aexus Code
# and survive app restart uninterrupted.
IN_APP_ENGINE_PATTERNS = {
    'antigravity': re.compile(
        r'(?:^|[ /\t])(?:agy(?:\s|$).*--hub\b|language_server(?:_[A-Za-z0-9_-]+)?(?:\s|$).*(?:--standalone\b|--subclient_type(?:=|\s+)hub\b))'
    ),
    'codex': re.compile(r'(?:^|[ /\t])codex(?:\s|$)'),
    'claude': re.compile(r'(?:^|[ /\t])claude(?:\s|$)'),
    'kilo': re.compile(r'(?:^|[ /\t])(?:kilo|kilocode)(?:\s|$)'),
    'opencode': re.compile(r'(?:^|[ /\t])opencode(?:\s|$)'),
    'cline': re.compile(r'(?:^|[ /\t])cline(?:\s|$)'),
    'dsh': re.compile(r'(?:^|[ /\t])dsh(?:\s|$)'),
    'pi': re.compile(r'(?:^|[ /\t])pi(?:\s|$)'),
}


def verify(app):
    for name in ('MacOS/Aexus Code', 'Resources/app/bin/code'):
        if not os.access(app / 'Contents' / name, os.X_OK):
            raise RuntimeError(f'Incomplete application: {app}')
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', app], check=True)


DETACHED_NODE_HELPER_MARKERS = (
    'aexus-bot/out/main/daemon.js',
    'codex-proxy.cjs',
    'engineProcess.js',
)


def work_runtime_pid():
    home = Path(os.environ.get('AEXUS_BOT_HOME') or Path.home() / '.aexus-bot')
    try:
        runtime = json.loads((home / 'web-runtime.json').read_text())
        pid = runtime.get('pid')
        if type(pid) is int and pid > 1:
            os.kill(pid, 0)
            return str(pid)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def codex_daemon_pid():
    state_dir = Path(os.environ.get('AEXUS_CODEX_DAEMON_STATE_DIR') or Path.home() / '.local/state/aexus-code/codex-daemon')
    try:
        meta = json.loads((state_dir / 'daemon.json').read_text())
        pid = meta.get('pid')
        if type(pid) is int and pid > 1:
            os.kill(pid, 0)
            return str(pid)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def is_detached_session_leader(pid):
    try:
        pgid = subprocess.check_output(['/bin/ps', '-o', 'pgid=', '-p', str(pid)], text=True).strip()
        return bool(pgid) and pgid == str(pid)
    except (subprocess.SubprocessError, OSError, ValueError):
        return False


def parse_bundle_processes(ps_output, bundle_exec, run_dir, excluded_pids=None):
    excluded = set(excluded_pids or ())
    entries = []
    for row in ps_output.splitlines():
        parts = row.strip().split(None, 2)
        if len(parts) < 3:
            continue
        entries.append((parts[0], parts[1], parts[2]))
    parents = {pid: parent for pid, parent, _ in entries}
    bundle_prefix = bundle_exec + ' '
    bundle_pids = set()
    for pid, _, args in entries:
        if pid in excluded:
            continue
        if args != bundle_exec and not args.startswith(bundle_prefix):
            continue
        if any(marker in args for marker in DETACHED_NODE_HELPER_MARKERS):
            continue
        bundle_pids.add(pid)

    def has_bundle_ancestor(pid):
        cur = parents.get(pid)
        seen = {pid}
        while cur and cur not in seen:
            if cur in bundle_pids:
                return True
            seen.add(cur)
            cur = parents.get(cur)
        return False

    # Exclude child/descendant ELECTRON_RUN_AS_NODE processes (e.g. embedded aexus-bot daemon,
    # codex-proxy.cjs, engineProcess.js, or CLI helpers) so only root Electron main instances count.
    main = {pid for pid in bundle_pids if not has_bundle_ancestor(pid)}
    windows = {pid for pid, parent, _ in entries if parent in main
               and (run_dir / (pid + '.sock')).is_socket()}
    return main, sorted(windows)


def processes():
    # Only consider the installed bundle. Source and acceptance windows can coexist.
    rows = subprocess.check_output(['/bin/ps', '-axo', 'pid=,ppid=,args='], text=True)
    excluded = set()
    work_pid = work_runtime_pid()
    if work_pid:
        excluded.add(work_pid)
    return parse_bundle_processes(
        rows,
        str(TARGET / 'Contents/MacOS/Aexus Code'),
        Path.home() / '.aexus-code/run',
        excluded_pids=excluded,
    )


def cli(window, *args):
    tool = TARGET / 'Contents/Resources/app/extensions/aexus-agents/bin/ade.cjs'
    result = json.loads(subprocess.check_output(
        [NODE, tool, '--window', window, *args], timeout=10, text=True))
    if args[:2] == ('command', 'run'):
        return None  # Successful commands returning void have no result property.
    return result['result']


def snapshot(windows):
    # The editor serializers own tab contents and drafts. Save only page layout and
    # stable session identifiers for comparison; never replay a user's last message.
    result = []
    for window in windows:
        pages = cli(window, 'page', 'list')
        if not pages:
            raise ValueError('Pages not ready')
        layout = [dict(name=p['name'], active=p['active'],
                       sessions=[t['uri'] for t in p['tabs'] if t.get('uri', '').startswith('aexus-')])
                  for p in pages]
        selected = cli(window, 'status').get('main')
        result.append(dict(pages=layout, selected=selected if any(selected in p['sessions'] for p in layout) else None))
    return sorted(result, key=json.dumps)


def workspace_ext_host_commands(main_pids, window_pids):
    """Return command lines of descendant processes of main_pids, excluding the workspace-independent
    aexus-agents extension host subtrees (whose own active turns are reported via external=False),
    detached persistent daemons (Antigravity Hub, Codex WS-over-Unix app-server, detached Work),
    and stateless codex-proxy.cjs bridges."""
    rows = subprocess.check_output(['/bin/ps', '-axo', 'pid=,ppid=,pgid=,args='], text=True)
    return filter_workspace_ext_host_commands(rows, main_pids, window_pids, codex_pid=codex_daemon_pid())


def filter_workspace_ext_host_commands(ps_output, main_pids, window_pids, codex_pid=None):
    children = {}
    for row in ps_output.splitlines():
        parts = row.strip().split(None, 3)
        if len(parts) < 4:
            continue
        pid, ppid, pgid, args = parts
        children.setdefault(ppid, []).append((pid, pgid, args))
    excluded = set(window_pids)
    queue = list(main_pids)
    seen = set(main_pids)
    commands = []
    while queue:
        parent = queue.pop(0)
        for pid, pgid, args in children.get(parent, ()):
            if pid in seen or pid in excluded:
                continue
            # Detached persistent AntigravityHubDaemon (setsid => pgid == pid) survives app restart.
            if parent in main_pids and pgid == pid and pgid != parent and IN_APP_ENGINE_PATTERNS['antigravity'].search(args):
                continue
            # Detached persistent codex app-server (--listen unix:// or matching daemon.json pid)
            # and stateless codex-proxy.cjs client bridges survive app restart uninterrupted.
            if codex_pid and pid == str(codex_pid):
                continue
            if pgid == pid and pgid != parent and IN_APP_ENGINE_PATTERNS['codex'].search(args) and '--listen' in args and 'unix://' in args:
                continue
            if 'codex-proxy.cjs' in args:
                continue
            seen.add(pid)
            commands.append(args)
            queue.append(pid)
    return commands


def running_app_supports_detached_quit():
    """Return True if the currently installed app exempts detached persistent Antigravity Hub
    sessions from its veto.chat quit confirmation dialog."""
    wb = TARGET / 'Contents/Resources/app/out/vs/workbench/workbench.desktop.main.js'
    try:
        return b'isPersistentAntigravityHubActive' in wb.read_bytes()
    except OSError:
        return False


def running_app_supports_detached_work():
    """Return True if the currently installed app spawns Work (aexus-bot) as a detached daemon."""
    main_js = TARGET / 'Contents/Resources/app/out/main.js'
    main_impl_js = TARGET / 'Contents/Resources/app/out/mainImpl.js'
    wb_js = TARGET / 'Contents/Resources/app/out/vs/workbench/workbench.desktop.main.js'
    for candidate, marker in (
        (main_js, b'AEXUS_DISABLE_PERSISTENT_WORK_DAEMON'),
        (main_impl_js, b'AEXUS_DISABLE_PERSISTENT_WORK_DAEMON'),
        (wb_js, b'persistentWorkDaemon'),
    ):
        try:
            if marker in candidate.read_bytes():
                return True
        except OSError:
            continue
    return False


OVERRIDABLE_BLOCKER_PREFIXES = (
    'active-owned-session:',
    'active-in-app-session:',
    'active-session:',
)
OVERRIDABLE_BLOCKERS = frozenset({
    'active-session',
    'active-antigravity-legacy-veto',
    'chat-in-progress',
})


def is_overridable_blocker(reason):
    text = str(reason or '')
    return text in OVERRIDABLE_BLOCKERS or text.startswith(OVERRIDABLE_BLOCKER_PREFIXES)


def filter_blockers(reasons, allow_interrupt=False):
    if not allow_interrupt:
        return list(reasons)
    return [r for r in reasons if not is_overridable_blocker(r)]


def interrupted_handoff_path():
    return STATE / 'interrupted-sessions.json'


def clear_interrupted_handoff():
    interrupted_handoff_path().unlink(missing_ok=True)


def write_interrupted_handoff(interrupted_sessions, reason='macos-update-allow-interrupt'):
    deduped = []
    seen = set()
    for item in interrupted_sessions or ():
        if not isinstance(item, dict):
            continue
        uri = str(item.get('uri') or '').strip()
        native_id = str(item.get('nativeId') or item.get('id') or '').strip()
        key = uri or native_id
        if not key or key in seen:
            continue
        seen.add(key)
        deduped.append({
            'uri': uri,
            'nativeId': native_id,
            'engine': str(item.get('engine') or 'unknown').lower(),
            'label': str(item.get('label') or item.get('title') or ''),
            'host': str(item.get('host') or 'local'),
            'project': str(item.get('project') or ''),
            'blocker': str(item.get('blocker') or ''),
        })
    if not deduped:
        clear_interrupted_handoff()
        return False
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    payload = {
        'version': 1,
        'createdAt': int(time.time() * 1000),
        'reason': reason,
        'sessions': deduped,
    }
    target = interrupted_handoff_path()
    tmp = STATE / f'.interrupted-sessions.{os.getpid()}.{time.time_ns()}.tmp'
    data = json.dumps(payload, ensure_ascii=False, indent=2).encode('utf-8')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)
    os.replace(tmp, target)
    return True


def classify_active_sessions(active_sessions, host_commands, allow_detached_antigravity_quit=True, codex_daemon_alive=False):
    """Split active sessions into (blocking_reasons, interrupted_sessions, surviving_sessions).

    Sessions survive restart without interruption when they run on a remote SSH host,
    inside a detached persistent daemon (e.g. AntigravityHubDaemon or CodexAppServerDaemon
    under PID 1), or in an external CLI/desktop app outside Aexus Code's process tree.
    """
    blocking = set()
    interrupted = []
    surviving = []
    has_in_app_codex = any(IN_APP_ENGINE_PATTERNS['codex'].search(cmd) for cmd in host_commands)
    for session in active_sessions or ():
        if not isinstance(session, dict):
            blocking.add('active-session')
            continue
        engine = str(session.get('engine') or 'unknown').lower()
        host = str(session.get('host') or 'local')
        external = bool(session.get('external'))
        if host != 'local':
            surviving.append(session)
            continue

        def record_interrupted(blocker_reason):
            blocking.add(blocker_reason)
            interrupted.append({
                'uri': str(session.get('uri') or ''),
                'nativeId': str(session.get('nativeId') or session.get('id') or ''),
                'engine': engine,
                'label': str(session.get('title') or session.get('label') or ''),
                'host': host,
                'project': str(session.get('project') or ''),
                'blocker': blocker_reason,
                'external': external,
            })

        # Detached persistent codexAppServerDaemon serves both openai.chatgpt and aexus-agents
        # Codex turns across app restarts when no legacy host-bound codex process is running.
        if engine == 'codex' and codex_daemon_alive and not has_in_app_codex:
            surviving.append(session)
            continue
        if not external:
            record_interrupted(f'active-owned-session:{engine}')
            continue
        pattern = IN_APP_ENGINE_PATTERNS.get(engine)
        if pattern is None:
            record_interrupted(f'active-session:{engine}')
            continue
        if any(pattern.search(cmd) for cmd in host_commands):
            record_interrupted(f'active-in-app-session:{engine}')
        elif engine == 'antigravity' and not allow_detached_antigravity_quit:
            record_interrupted('active-antigravity-legacy-veto')
        else:
            surviving.append(session)
    return sorted(blocking), interrupted, surviving


def work_status():
    # Work persists composer drafts itself. Only the daemon knows its live turns.
    home = Path(os.environ.get('AEXUS_BOT_HOME') or Path.home() / '.aexus-bot')
    try:
        try:
            runtime = json.loads((home / 'web-runtime.json').read_text())
        except FileNotFoundError:
            return [], 0
        pid, port = runtime['pid'], runtime['port']
        if type(pid) is not int or pid <= 0 or type(port) is not int or not 0 < port <= 65535:
            raise ValueError('Invalid Work runtime')
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return [], 0  # Stale metadata after an unclean exit.

        # Detached session-leader Work daemon survives app restart uninterrupted.
        if running_app_supports_detached_work() and is_detached_session_leader(pid):
            return [], 1

        # Never send the token through a proxy, redirect or runtime-supplied URL.
        token = (home / 'control.token').read_text().strip()
        headers = {'Authorization': f'Bearer {token}', 'Content-Type': 'application/json',
                   'Origin': f'http://127.0.0.1:{port}'}

        def rpc(payload):
            with closing(HTTPConnection('127.0.0.1', port, timeout=3)) as conn:
                conn.request('POST', '/api/rpc', json.dumps(payload), headers)
                response = conn.getresponse()
                if response.status != 200:
                    raise ValueError('Work RPC failed')
                result = json.load(response)
                if result['ok'] is not True or not isinstance(result['data'], list):
                    raise ValueError('Invalid Work response')
                return result['data']

        sessions = rpc({'cmd': 'session.list', 'args': {'live': True}})
        bots = rpc({'cmd': 'bot.list'})
        if any(s['busy'] for s in sessions) or any(group['bot'].get('liveState', 'idle') != 'idle' for group in bots):
            return ['work-view-active'], 0
        return [], 0
    except (OSError, HTTPException, ValueError, KeyError, TypeError, AttributeError, OverflowError):
        return ['work-view-unavailable'], 0  # Retry before quitting a possibly busy daemon.


def work_blockers():
    reasons, _ = work_status()
    return reasons


def window_blockers(main_pids, windows):
    reasons = set()
    surviving_count = 0
    interrupted = []
    seen_interrupted = set()
    host_commands = None
    allow_detached_agy = running_app_supports_detached_quit()
    has_detached_codex = bool(codex_daemon_pid())
    for w in windows:
        active = cli(w, 'session', 'active')
        if active:
            if host_commands is None:
                host_commands = workspace_ext_host_commands(main_pids, windows)
            active_blockers, win_interrupted, surviving = classify_active_sessions(
                active, host_commands, allow_detached_agy, codex_daemon_alive=has_detached_codex
            )
            reasons.update(active_blockers)
            surviving_count += len(surviving)
            for item in win_interrupted:
                dedup_key = item.get('uri') or item.get('nativeId')
                if dedup_key and dedup_key in seen_interrupted:
                    continue
                if dedup_key:
                    seen_interrupted.add(dedup_key)
                entry = dict(item)
                entry['window'] = w
                interrupted.append(entry)
        try:
            blockers = cli(w, 'window', 'blockers')
        except subprocess.CalledProcessError as error:
            if 'Unknown ADE command' in (error.output or ''):
                reasons.add('legacy-app-no-draft-guard')
                continue
            raise
        if isinstance(blockers, list):
            reasons.update(str(item) for item in blockers)
        else:
            reasons.add('unknown-blocker-state')
    w_blockers, w_surviving = work_status()
    reasons.update(w_blockers)
    surviving_count += w_surviving
    return sorted(reasons), surviving_count, interrupted


def stop_owned_sessions_for_interrupt(interrupted_sessions):
    for item in interrupted_sessions or ():
        blocker = str(item.get('blocker') or '')
        if not (blocker.startswith('active-owned-session:') or blocker == 'active-antigravity-legacy-veto'):
            continue
        uri = str(item.get('uri') or '').strip()
        win = item.get('window')
        if not uri or not win:
            continue
        try:
            cli(win, 'session', 'stop', uri)
        except (subprocess.SubprocessError, ValueError, KeyError):
            pass


class PreSwapAbortError(RuntimeError):
    """Raised when the update aborts before touching the installed bundle."""


def cleanup_stale_previous_bundles():
    try:
        for entry in STATE.glob('previous-or-pending-*'):
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry, ignore_errors=True)
            else:
                entry.unlink(missing_ok=True)
    except OSError:
        pass


def wait_for_exit(allow_interrupt=False):
    previous = None
    last_blocked = None
    quit_attempts = 0
    print('Checking all application windows for host-bound sessions and unsent drafts.', flush=True)
    while True:
        main, windows = processes()
        if not main:
            clear_interrupted_handoff()
            return None
        blocked = None
        surviving_count = 0
        interrupted = []
        try:
            pages = snapshot(windows) if windows and len(main) == 1 else None
            if pages:
                reasons, surviving_count, interrupted = window_blockers(main, windows)
                effective_reasons = filter_blockers(reasons, allow_interrupt=allow_interrupt)
                if effective_reasons:
                    blocked = ', '.join(effective_reasons)
                    pages = None
        except (subprocess.SubprocessError, ValueError, KeyError):
            pages = None  # An unavailable extension host is not an idle one.
        if blocked != last_blocked:
            if blocked:
                print(f'Waiting before restart: {blocked}', flush=True)
            last_blocked = blocked
        if pages and previous == (main, windows, pages) and processes() == (main, windows):
            # Final re-check right before requesting quit so a draft or host-bound turn started during the poll interval is never lost.
            try:
                final_reasons, surviving_count, interrupted = window_blockers(main, windows)
                effective_final = filter_blockers(final_reasons, allow_interrupt=allow_interrupt)
                if effective_final:
                    previous = None
                    time.sleep(3)
                    continue
            except (subprocess.SubprocessError, ValueError, KeyError):
                previous = None
                time.sleep(3)
                continue
            (STATE / 'pages.json').write_text(json.dumps(pages, ensure_ascii=False, indent=2))
            wrote_handoff = False
            zero_blockers = (not final_reasons and not interrupted)
            if allow_interrupt and interrupted:
                wrote_handoff = write_interrupted_handoff(interrupted)
                print(f'Allow-interrupt enabled: recorded {len(interrupted)} interrupted session(s) for red-dot restore.', flush=True)
                stop_owned_sessions_for_interrupt(interrupted)
            else:
                clear_interrupted_handoff()
            if surviving_count:
                print(f'Safe to restart ({surviving_count} detached/remote session(s) will continue uninterrupted). Requesting normal quit.', flush=True)
            else:
                print('Idle with no unsent drafts. Requesting normal quit.', flush=True)
            try:
                cli(windows[0], 'command', 'run', 'workbench.action.quit')
            except (subprocess.SubprocessError, ValueError, KeyError):
                pass  # The extension host may close its socket during quit.
            if allow_interrupt or zero_blockers:
                normal_wait_ticks = 30 if allow_interrupt else 40  # 6s under --allow-interrupt, 8s when 0 blockers
                for _ in range(normal_wait_ticks):
                    if not processes()[0]:
                        return pages
                    time.sleep(0.2)
                remaining, rem_windows = processes()
                if remaining:
                    # Strictly re-verify 0 blockers before SIGTERM when not under --allow-interrupt.
                    safe_to_sigterm = allow_interrupt
                    if not safe_to_sigterm and zero_blockers:
                        try:
                            recheck_reasons, _, recheck_interrupted = window_blockers(remaining, rem_windows) if rem_windows else ([], 0, [])
                            safe_to_sigterm = (not recheck_reasons and not recheck_interrupted)
                        except (subprocess.SubprocessError, ValueError, KeyError):
                            # Extension host already shutting down or modal blocking IPC; prior pre-quit check had 0 blockers.
                            safe_to_sigterm = True
                    if safe_to_sigterm:
                        if allow_interrupt:
                            print(f'Normal quit prevented under --allow-interrupt; sending SIGTERM to main PID(s): {sorted(remaining)}', flush=True)
                        else:
                            print(f'Normal quit vetoed/delayed despite 0 blockers; sending SIGTERM to main PID(s): {sorted(remaining)}', flush=True)
                        for pid in sorted(remaining):
                            try:
                                os.kill(int(pid), signal.SIGTERM)
                            except (ProcessLookupError, ValueError):
                                pass
                        for _ in range(75):
                            if not processes()[0]:
                                return pages
                            time.sleep(0.2)
            else:
                for _ in range(150):
                    if not processes()[0]:
                        return pages
                    time.sleep(0.2)
            if wrote_handoff:
                clear_interrupted_handoff()
            quit_attempts += 1
            if quit_attempts < 3:
                print(f'Quit attempt {quit_attempts}/3 did not complete; retrying after 5s backoff.', flush=True)
                previous = None
                time.sleep(5)
                continue
            raise PreSwapAbortError('Quit cancelled or delayed. Application not replaced.')
        previous = (main, windows, pages)
        time.sleep(3)


def exchange(source):
    # macOS RENAME_SWAP keeps a complete signed bundle at the destination.
    swap = ctypes.CDLL(None, use_errno=True).renamex_np
    if swap(os.fsencode(source), os.fsencode(TARGET), 2):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def recover_pages_from_snapshot(window, expected_pages):
    """Best-effort recovery of pages and session tabs from pages.json if a legacy upgrade
    rotated workspace storage and booted with an empty Main page."""
    if not expected_pages or not isinstance(expected_pages, list):
        return False
    entry = expected_pages[0]
    layout = entry.get('pages') if isinstance(entry, dict) else None
    if not layout or not isinstance(layout, list):
        return False
    existing_pages = cli(window, 'page', 'list') or []
    existing_names = {p.get('name') for p in existing_pages if isinstance(p, dict)}
    ordered_names = []
    active_name = None
    for page in layout:
        name = str(page.get('name') or '').strip()
        if not name:
            continue
        ordered_names.append(name)
        if page.get('active'):
            active_name = name
        if name not in existing_names:
            cli(window, 'page', 'new', '--background', name)
            existing_names.add(name)
        sessions = [s for s in (page.get('sessions') or []) if isinstance(s, str) and s.startswith('aexus-')]
        if sessions:
            cli(window, 'page', 'move', name, *sessions, '--create', '--background')
    if len(ordered_names) > 1:
        cli(window, 'page', 'order', *ordered_names)
    if active_name:
        cli(window, 'page', 'switch', active_name)
    selected = entry.get('selected')
    if isinstance(selected, str) and selected.startswith('aexus-'):
        try:
            cli(window, 'session', 'open', selected, 'main')
        except (subprocess.SubprocessError, ValueError, KeyError):
            pass
    return True


def install(source, allow_interrupt=False):
    verify(source)
    existing = TARGET.exists()
    if source.name != TARGET.name or source == TARGET or source.is_symlink():
        raise RuntimeError('Expected a separate staged Aexus Code bundle')
    if TARGET.is_symlink() or source.stat().st_dev != TARGET.parent.stat().st_dev:
        raise RuntimeError('Installation requires a local bundle on the same volume')
    old = TARGET.stat().st_ino if existing else None
    pages = wait_for_exit(allow_interrupt=allow_interrupt)
    if processes()[0] or (TARGET.stat().st_ino if TARGET.exists() else None) != old:
        clear_interrupted_handoff()
        raise PreSwapAbortError('Application changed while waiting, stopping update')
    if existing:
        exchange(source)
    else:
        source.rename(TARGET)
    try:
        verify(TARGET)
        helper = Path.home() / '.local/share/aexus-code/keychain-access'
        if helper.is_file() and helper.with_name('keychain-storage.node').is_file():
            subprocess.run(['/usr/bin/codesign', '--verify', '--strict', helper], check=True)
            if subprocess.run([helper, '--check']).returncode:
                subprocess.run([helper], check=True)
                subprocess.run([helper, '--check'], check=True)
    except Exception:
        clear_interrupted_handoff()
        if existing and not processes()[0]:
            exchange(source)
            if pages:
                reopen()
        raise
    subprocess.run([REGISTER, '-f', TARGET], check=False)
    if pages:
        reopen()
        recovered = False
        for attempt in range(60):
            time.sleep(1)
            wins = processes()[1]
            if not wins:
                continue
            try:
                actual = snapshot(wins)
            except (subprocess.SubprocessError, ValueError, KeyError):
                continue
            if actual == pages:
                print('Restored pages and session IDs verified.', flush=True)
                break
            if attempt >= 20 and not recovered and len(wins) == 1:
                recovered = True
                print('Page snapshot mismatch after relaunch; attempting automatic recovery from pages.json.', flush=True)
                try:
                    recover_pages_from_snapshot(wins[0], pages)
                except (subprocess.SubprocessError, ValueError, KeyError):
                    pass
        else:
            raise RuntimeError(f'Restore mismatch. See {STATE / "pages.json"}')
    if existing:
        shutil.rmtree(source)
    cleanup_stale_previous_bundles()
    print(f'Installed: {TARGET}', flush=True)


def reopen():
    subprocess.run(['/usr/bin/open', '-g', TARGET], check=True)


def is_update_job_running(domain, label):
    try:
        res = subprocess.run(
            ['/bin/launchctl', 'print', f'{domain}/{label}'],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
            check=False,
        )
        return res.returncode == 0 and 'state = running' in (res.stdout or '')
    except (subprocess.SubprocessError, OSError):
        return False


def prepare_pending_slot(pending, domain, label):
    if not pending.exists() and not pending.is_symlink():
        return
    if is_update_job_running(domain, label):
        raise RuntimeError(f'An update is already staged. See {STATE / "update.log"}')
    print('Removing stale inactive pending bundle before queueing new update.', flush=True)
    if pending.is_dir() and not pending.is_symlink():
        shutil.rmtree(pending)
    else:
        pending.unlink(missing_ok=True)


def parse_cli_args(argv):
    args = list(argv[1:])
    allow_interrupt = False
    if '--allow-interrupt' in args:
        allow_interrupt = True
        args = [a for a in args if a != '--allow-interrupt']
    if not args:
        raise ValueError('Usage: update.py <source_app> [--allow-interrupt] | update.py --apply <node> [--allow-interrupt]')
    if args[0] == '--apply':
        if len(args) != 2:
            raise ValueError('Usage: update.py --apply <node> [--allow-interrupt]')
        return dict(mode='apply', node=args[1], source=None, allow_interrupt=allow_interrupt)
    if len(args) != 1:
        raise ValueError('Usage: update.py <source_app> [--allow-interrupt]')
    return dict(mode='queue', node=None, source=Path(args[0]).absolute(), allow_interrupt=allow_interrupt)


def build_update_plist(label, worker, node, log, allow_interrupt=False):
    program_args = [sys.executable, '-u', str(worker), '--apply', node]
    if allow_interrupt:
        program_args.append('--allow-interrupt')
    return dict(
        Label=label, RunAtLoad=True, KeepAlive=False,
        ProgramArguments=program_args,
        StandardOutPath=log, StandardErrorPath=log,
    )


if __name__ == '__main__':
    os.umask(0o077)
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    pending = STATE / TARGET.name
    parsed = parse_cli_args(sys.argv)
    if parsed['mode'] == 'apply':
        NODE = parsed['node']
        try:
            install(pending, allow_interrupt=parsed['allow_interrupt'])
        except PreSwapAbortError:
            raise
        except Exception:
            if pending.exists():
                pending.rename(STATE / f'previous-or-pending-{time.time_ns()}')
            raise
    else:
        NODE = shutil.which('node')
        source = parsed['source']
        if source.is_symlink() or source.resolve() == TARGET.resolve():
            raise RuntimeError('The installed app cannot be used as the staging bundle')
        lock = (STATE / 'install.lock').open('a')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        domain = f'gui/{os.getuid()}'
        label = 'local.aexus.code.update'
        prepare_pending_slot(pending, domain, label)
        if not processes()[0]:
            install(source, allow_interrupt=parsed['allow_interrupt'])
        else:
            if not NODE:
                raise RuntimeError('Node is required to inspect active sessions')
            verify(source)
            # Independent of the build tree and the terminal being restarted.
            worker = STATE / 'update.py'
            shutil.copyfile(__file__, worker)
            log = str(STATE / 'update.log')
            Path(log).write_text('')
            job = STATE / 'update.plist'
            job.write_bytes(plistlib.dumps(build_update_plist(
                label, worker, NODE, log, allow_interrupt=parsed['allow_interrupt'])))
            subprocess.run(['/bin/launchctl', 'bootout', domain + '/' + label],
                           stderr=subprocess.DEVNULL, check=False)
            try:
                subprocess.run(['/bin/cp', '-cR', source, pending], check=True)
                subprocess.run(['/bin/launchctl', 'bootstrap', domain, job], check=True)
            except Exception:
                if pending.exists():
                    shutil.rmtree(pending)
                raise
            print(f'Update queued. Automatic restart after active sessions finish. Log: {log}')
