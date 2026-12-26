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


def processes():
    # Only consider the installed bundle. Source and acceptance windows can coexist.
    rows = subprocess.check_output(['/bin/ps', '-axo', 'pid=,ppid=,comm='], text=True)
    entries = [parts for row in rows.splitlines() if len(parts := row.split(None, 2)) == 3]
    parents = {pid: parent for pid, parent, _ in entries}
    bundle_exec = str(TARGET / 'Contents/MacOS/Aexus Code')
    bundle_pids = {pid for pid, _, cmd in entries if cmd == bundle_exec}

    def has_bundle_ancestor(pid):
        cur = parents.get(pid)
        seen = {pid}
        while cur and cur not in seen:
            if cur in bundle_pids:
                return True
            seen.add(cur)
            cur = parents.get(cur)
        return False

    # Exclude child/descendant ELECTRON_RUN_AS_NODE processes (e.g. embedded aexus-bot daemon
    # or CLI helpers spawned via process.execPath) so only root Electron main instances count.
    main = {pid for pid in bundle_pids if not has_bundle_ancestor(pid)}
    windows = {pid for pid, parent, _ in entries if parent in main
               and (Path.home() / '.aexus-code/run' / (pid + '.sock')).is_socket()}
    return main, sorted(windows)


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
    aexus-agents extension host subtrees (whose own active turns are reported via external=False)
    and the detached persistent Antigravity Hub daemon (pgid == pid, direct child of main before exit)."""
    rows = subprocess.check_output(['/bin/ps', '-axo', 'pid=,ppid=,pgid=,args='], text=True)
    children = {}
    for row in rows.splitlines():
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
            # Persistent AntigravityHubDaemon (language_server --standalone / --subclient_type hub
            # or legacy agy --hub) is spawned directly by Electron main with detached: true
            # (setsid => pgid == pid) and stdio: 'ignore'. Its ppid remains main's PID until main
            # exits, at which point macOS reparents it to PID 1 and it (along with its detached
            # sidecar subtree) continues serving all Antigravity turns uninterrupted across the
            # app restart.
            if parent in main_pids and pgid == pid and pgid != parent and IN_APP_ENGINE_PATTERNS['antigravity'].search(args):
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


def classify_active_sessions(active_sessions, host_commands, allow_detached_antigravity_quit=True):
    """Split active sessions into (blocking_reasons, surviving_sessions).

    Sessions survive restart without interruption when they run on a remote SSH host,
    inside a detached persistent daemon (e.g. AntigravityHubDaemon under PID 1), or
    in an external CLI/desktop app outside Aexus Code's process tree.
    """
    blocking = set()
    surviving = []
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
        if not external:
            blocking.add(f'active-owned-session:{engine}')
            continue
        pattern = IN_APP_ENGINE_PATTERNS.get(engine)
        if pattern is None:
            blocking.add(f'active-session:{engine}')
            continue
        if any(pattern.search(cmd) for cmd in host_commands):
            blocking.add(f'active-in-app-session:{engine}')
        elif engine == 'antigravity' and not allow_detached_antigravity_quit:
            blocking.add('active-antigravity-legacy-veto')
        else:
            surviving.append(session)
    return sorted(blocking), surviving


def work_blockers():
    # Work persists composer drafts itself. Only the daemon knows its live turns.
    home = Path(os.environ.get('AEXUS_BOT_HOME') or Path.home() / '.aexus-bot')
    try:
        try:
            runtime = json.loads((home / 'web-runtime.json').read_text())
        except FileNotFoundError:
            return []
        pid, port = runtime['pid'], runtime['port']
        if type(pid) is not int or pid <= 0 or type(port) is not int or not 0 < port <= 65535:
            raise ValueError('Invalid Work runtime')
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return []  # Stale metadata after an unclean exit.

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
            return ['work-view-active']
        return []
    except (OSError, HTTPException, ValueError, KeyError, TypeError, AttributeError, OverflowError):
        return ['work-view-unavailable']  # Retry before quitting a possibly busy daemon.


def window_blockers(main_pids, windows):
    reasons = set()
    surviving_count = 0
    host_commands = None
    allow_detached_agy = running_app_supports_detached_quit()
    for w in windows:
        active = cli(w, 'session', 'active')
        if active:
            if host_commands is None:
                host_commands = workspace_ext_host_commands(main_pids, windows)
            active_blockers, surviving = classify_active_sessions(active, host_commands, allow_detached_agy)
            reasons.update(active_blockers)
            surviving_count += len(surviving)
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
    reasons.update(work_blockers())
    return sorted(reasons), surviving_count


def wait_for_exit():
    previous = None
    last_blocked = None
    print('Checking all application windows for host-bound sessions and unsent drafts.', flush=True)
    while True:
        main, windows = processes()
        if not main:
            return None
        blocked = None
        surviving_count = 0
        try:
            pages = snapshot(windows) if windows and len(main) == 1 else None
            if pages:
                reasons, surviving_count = window_blockers(main, windows)
                if reasons:
                    blocked = ', '.join(reasons)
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
                final_reasons, surviving_count = window_blockers(main, windows)
                if final_reasons:
                    previous = None
                    time.sleep(3)
                    continue
            except (subprocess.SubprocessError, ValueError, KeyError):
                previous = None
                time.sleep(3)
                continue
            (STATE / 'pages.json').write_text(json.dumps(pages, ensure_ascii=False, indent=2))
            if surviving_count:
                print(f'Safe to restart ({surviving_count} detached/remote session(s) will continue uninterrupted). Requesting normal quit.', flush=True)
            else:
                print('Idle with no unsent drafts. Requesting normal quit.', flush=True)
            try:
                cli(windows[0], 'command', 'run', 'workbench.action.quit')
            except (subprocess.SubprocessError, ValueError, KeyError):
                pass  # The extension host may close its socket during quit.
            for _ in range(150):
                if not processes()[0]:
                    return pages
                time.sleep(0.2)
            raise RuntimeError('Quit cancelled or delayed. Application not replaced.')
        previous = (main, windows, pages)
        time.sleep(3)


def exchange(source):
    # macOS RENAME_SWAP keeps a complete signed bundle at the destination.
    swap = ctypes.CDLL(None, use_errno=True).renamex_np
    if swap(os.fsencode(source), os.fsencode(TARGET), 2):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def install(source):
    verify(source)
    existing = TARGET.exists()
    if source.name != TARGET.name or source == TARGET or source.is_symlink():
        raise RuntimeError('Expected a separate staged Aexus Code bundle')
    if TARGET.is_symlink() or source.stat().st_dev != TARGET.parent.stat().st_dev:
        raise RuntimeError('Installation requires a local bundle on the same volume')
    old = TARGET.stat().st_ino if existing else None
    pages = wait_for_exit()
    if processes()[0] or (TARGET.stat().st_ino if TARGET.exists() else None) != old:
        raise RuntimeError('Application changed while waiting, stopping update')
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
        if existing and not processes()[0]:
            exchange(source)
            if pages:
                reopen()
        raise
    subprocess.run([REGISTER, '-f', TARGET], check=False)
    if pages:
        reopen()
        for _ in range(60):
            time.sleep(1)
            try:
                actual = snapshot(processes()[1])
            except (subprocess.SubprocessError, ValueError, KeyError):
                continue
            if actual == pages:
                print('Restored pages and session IDs verified.', flush=True)
                break
        else:
            raise RuntimeError(f'Restore mismatch. See {STATE / "pages.json"}')
    if existing:
        shutil.rmtree(source)
    print(f'Installed: {TARGET}', flush=True)


def reopen():
    subprocess.run(['/usr/bin/open', '-g', TARGET], check=True)


if __name__ == '__main__':
    os.umask(0o077)
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    pending = STATE / TARGET.name
    if sys.argv[1] == '--apply':
        NODE = sys.argv[2]
        try:
            install(pending)
        except Exception:
            if pending.exists():
                pending.rename(STATE / f'previous-or-pending-{time.time_ns()}')
            raise
    else:
        NODE = shutil.which('node')
        source = Path(sys.argv[1]).absolute()
        if source.is_symlink() or source.resolve() == TARGET.resolve():
            raise RuntimeError('The installed app cannot be used as the staging bundle')
        lock = (STATE / 'install.lock').open('a')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if pending.exists():
            raise RuntimeError(f'An update is already staged. See {STATE / "update.log"}')
        if not processes()[0]:
            install(source)
        else:
            if not NODE:
                raise RuntimeError('Node is required to inspect active sessions')
            verify(source)
            # Independent of the build tree and the terminal being restarted.
            worker = STATE / 'update.py'
            shutil.copyfile(__file__, worker)
            log = str(STATE / 'update.log')
            Path(log).write_text('')
            domain = f'gui/{os.getuid()}'
            label = 'local.aexus.code.update'
            job = STATE / 'update.plist'
            job.write_bytes(plistlib.dumps(dict(
                Label=label, RunAtLoad=True, KeepAlive=False,
                ProgramArguments=[sys.executable, '-u', str(worker), '--apply', NODE],
                StandardOutPath=log, StandardErrorPath=log)))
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
