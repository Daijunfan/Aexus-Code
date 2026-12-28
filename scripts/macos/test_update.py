"""Unit tests for scripts/macos/update.py interrupted-session handoff and --allow-interrupt."""
import importlib.util
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from unittest import mock

UPDATE_PY = Path(__file__).with_name('update.py')
SPEC = importlib.util.spec_from_file_location('aexus_macos_update', UPDATE_PY)
update = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(update)


class UpdateInterruptedHandoffTests(unittest.TestCase):
    def test_classify_active_sessions_separates_interrupted_from_surviving(self):
        active = [
            {
                'uri': 'aexus-codex:/local-in-app',
                'nativeId': '019c-codex',
                'engine': 'codex',
                'title': 'Large Rollout Work',
                'host': 'local',
                'project': 'file:///proj/a',
                'external': True,
            },
            {
                'uri': 'aexus-claude:/owned-turn',
                'nativeId': 'claude-1',
                'engine': 'claude',
                'title': 'Owned Claude Turn',
                'host': 'local',
                'project': 'file:///proj/b',
                'external': False,
            },
            {
                'uri': 'aexus-codex:/remote-bupt208',
                'nativeId': '019c-remote',
                'engine': 'codex',
                'title': 'Remote SSH Codex',
                'host': 'bupt208',
                'project': 'aexus-ssh://bupt208/home/djf/proj',
                'external': False,
            },
            {
                'uri': 'aexus-antigravity:/detached-hub',
                'nativeId': 'agy-1',
                'engine': 'antigravity',
                'title': 'Detached Hub Turn',
                'host': 'local',
                'project': 'file:///proj/c',
                'external': True,
            },
            {
                'uri': 'aexus-pi:/external-cli',
                'nativeId': 'pi-1',
                'engine': 'pi',
                'title': 'External Terminal Pi',
                'host': 'local',
                'project': 'file:///proj/d',
                'external': True,
            },
        ]
        host_commands = ['/usr/local/bin/codex app-server --stdio']

        blocking, interrupted, surviving = update.classify_active_sessions(
            active, host_commands, allow_detached_antigravity_quit=True
        )
        self.assertEqual(blocking, ['active-in-app-session:codex', 'active-owned-session:claude'])
        self.assertEqual([s['uri'] for s in interrupted], [
            'aexus-codex:/local-in-app',
            'aexus-claude:/owned-turn',
        ])
        self.assertEqual(interrupted[0]['label'], 'Large Rollout Work')
        self.assertEqual(interrupted[0]['blocker'], 'active-in-app-session:codex')
        self.assertEqual([s['uri'] for s in surviving], [
            'aexus-codex:/remote-bupt208',
            'aexus-antigravity:/detached-hub',
            'aexus-pi:/external-cli',
        ])

        # Legacy app without detached Antigravity quit exemption records veto blocker
        legacy_blocking, legacy_interrupted, legacy_surviving = update.classify_active_sessions(
            [active[3]], [], allow_detached_antigravity_quit=False
        )
        self.assertEqual(legacy_blocking, ['active-antigravity-legacy-veto'])
        self.assertEqual([s['uri'] for s in legacy_interrupted], ['aexus-antigravity:/detached-hub'])
        self.assertEqual(legacy_surviving, [])

    def test_filter_blockers_safe_default_and_strict_allow_interrupt_split(self):
        overridable = [
            'active-owned-session:claude',
            'active-in-app-session:codex',
            'active-session:unknown',
            'active-session',
            'active-antigravity-legacy-veto',
            'chat-in-progress',
        ]
        always_wait = [
            'dirty-editor',
            'chat-draft',
            'webview-draft',
            'work-view-active',
            'work-view-unavailable',
            'legacy-app-no-draft-guard',
            'unknown-blocker-state',
        ]
        all_reasons = overridable + always_wait
        # Safe default never drops any blocker
        self.assertEqual(update.filter_blockers(all_reasons, allow_interrupt=False), all_reasons)
        # --allow-interrupt drops ONLY overridable session/turn blockers, keeping every draft/work/dirty guard
        self.assertEqual(update.filter_blockers(all_reasons, allow_interrupt=True), always_wait)
        self.assertEqual(update.filter_blockers(overridable, allow_interrupt=True), [])

    def test_atomic_handoff_write_permissions_dedup_and_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / 'update-state'
            with mock.patch.object(update, 'STATE', state_dir):
                wrote = update.write_interrupted_handoff([
                    {
                        'uri': 'aexus-codex:/one',
                        'nativeId': 'id-1',
                        'engine': 'codex',
                        'title': 'First Session',
                        'host': 'local',
                        'project': 'file:///proj/1',
                        'blocker': 'active-in-app-session:codex',
                        'window': '1234',
                        'external': True,
                    },
                    {
                        'uri': 'aexus-codex:/one',
                        'nativeId': 'id-1',
                        'engine': 'codex',
                        'title': 'Duplicate Ignored',
                        'host': 'local',
                        'project': 'file:///proj/1',
                        'blocker': 'active-in-app-session:codex',
                    },
                ])
                self.assertTrue(wrote)
                handoff = state_dir / 'interrupted-sessions.json'
                self.assertTrue(handoff.is_file())
                mode = stat.S_IMODE(handoff.stat().st_mode)
                self.assertEqual(mode, 0o600)
                data = json.loads(handoff.read_text(encoding='utf-8'))
                self.assertEqual(data['version'], 1)
                self.assertEqual(data['reason'], 'macos-update-allow-interrupt')
                self.assertIsInstance(data['createdAt'], int)
                self.assertEqual(len(data['sessions']), 1)
                self.assertEqual(data['sessions'][0], {
                    'uri': 'aexus-codex:/one',
                    'nativeId': 'id-1',
                    'engine': 'codex',
                    'label': 'First Session',
                    'host': 'local',
                    'project': 'file:///proj/1',
                    'blocker': 'active-in-app-session:codex',
                })
                # Empty write cleans stale file
                self.assertFalse(update.write_interrupted_handoff([]))
                self.assertFalse(handoff.exists())

    def test_cli_args_and_plist_allow_interrupt_forwarding(self):
        q_default = update.parse_cli_args(['update.py', '/tmp/Aexus Code.app'])
        self.assertEqual(q_default['mode'], 'queue')
        self.assertFalse(q_default['allow_interrupt'])

        q_interrupt = update.parse_cli_args(['update.py', '/tmp/Aexus Code.app', '--allow-interrupt'])
        self.assertEqual(q_interrupt['mode'], 'queue')
        self.assertTrue(q_interrupt['allow_interrupt'])

        a_interrupt = update.parse_cli_args(['update.py', '--apply', '/usr/local/bin/node', '--allow-interrupt'])
        self.assertEqual(a_interrupt['mode'], 'apply')
        self.assertEqual(a_interrupt['node'], '/usr/local/bin/node')
        self.assertTrue(a_interrupt['allow_interrupt'])

        plist_default = update.build_update_plist('lbl', Path('/s/update.py'), '/node', '/s/log', allow_interrupt=False)
        self.assertNotIn('--allow-interrupt', plist_default['ProgramArguments'])

        plist_interrupt = update.build_update_plist('lbl', Path('/s/update.py'), '/node', '/s/log', allow_interrupt=True)
        self.assertEqual(plist_interrupt['ProgramArguments'][-1], '--allow-interrupt')

    def test_wait_for_exit_allow_interrupt_writes_handoff_before_stop_and_quit(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / 'state'
            state_dir.mkdir(mode=0o700)
            events = []
            sample_pages = [{'pages': [{'name': 'Main', 'active': True, 'sessions': ['aexus-codex:/c1']}], 'selected': 'aexus-codex:/c1'}]
            sample_interrupted = [
                {
                    'uri': 'aexus-codex:/c1',
                    'nativeId': 'c1',
                    'engine': 'codex',
                    'label': 'In-App Codex',
                    'host': 'local',
                    'project': 'file:///p1',
                    'blocker': 'active-in-app-session:codex',
                    'external': True,
                    'window': '100',
                },
                {
                    'uri': 'aexus-claude:/owned1',
                    'nativeId': 'cl1',
                    'engine': 'claude',
                    'label': 'Owned Claude',
                    'host': 'local',
                    'project': 'file:///p2',
                    'blocker': 'active-owned-session:claude',
                    'external': False,
                    'window': '100',
                },
            ]
            proc_calls = [0]

            def fake_processes():
                proc_calls[0] += 1
                # Poll 1 -> Poll 2 (stable) -> pre-check -> post-quit exit
                if proc_calls[0] <= 3:
                    return {'50'}, ['100']
                return set(), []

            def fake_cli(win, *args):
                handoff_exists = (state_dir / 'interrupted-sessions.json').is_file()
                events.append((args, handoff_exists))
                return None

            with mock.patch.object(update, 'STATE', state_dir), \
                 mock.patch.object(update, 'processes', side_effect=fake_processes), \
                 mock.patch.object(update, 'snapshot', return_value=sample_pages), \
                 mock.patch.object(update, 'window_blockers', return_value=(['active-in-app-session:codex', 'active-owned-session:claude', 'chat-in-progress'], 1, sample_interrupted)), \
                 mock.patch.object(update, 'cli', side_effect=fake_cli), \
                 mock.patch.object(update.time, 'sleep', return_value=None):
                result = update.wait_for_exit(allow_interrupt=True)

            self.assertEqual(result, sample_pages)
            # Handoff was written BEFORE session stop (only for owned turn) and BEFORE quit
            self.assertEqual(events, [
                (('session', 'stop', 'aexus-claude:/owned1'), True),
                (('command', 'run', 'workbench.action.quit'), True),
            ])
            handoff_data = json.loads((state_dir / 'interrupted-sessions.json').read_text(encoding='utf-8'))
            self.assertEqual([s['uri'] for s in handoff_data['sessions']], ['aexus-codex:/c1', 'aexus-claude:/owned1'])

    def test_wait_for_exit_allow_interrupt_falls_back_to_sigterm_when_quit_vetoed(self):
        import signal
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / 'state'
            state_dir.mkdir(mode=0o700)
            sample_pages = [{'pages': [{'name': 'Main', 'active': True, 'sessions': ['aexus-codex:/c1']}], 'selected': 'aexus-codex:/c1'}]
            sample_interrupted = [{
                'uri': 'aexus-codex:/c1',
                'nativeId': 'c1',
                'engine': 'codex',
                'label': 'In-App Codex',
                'host': 'local',
                'project': 'file:///p1',
                'blocker': 'active-in-app-session:codex',
                'external': True,
                'window': '100',
            }]
            killed = []
            sigterm_sent = [False]

            def fake_processes():
                if sigterm_sent[0]:
                    return set(), []
                return {'10878'}, ['100']

            def fake_kill(pid, sig):
                killed.append((pid, sig))
                if sig == signal.SIGTERM:
                    sigterm_sent[0] = True

            with mock.patch.object(update, 'STATE', state_dir), \
                 mock.patch.object(update, 'processes', side_effect=fake_processes), \
                 mock.patch.object(update, 'snapshot', return_value=sample_pages), \
                 mock.patch.object(update, 'window_blockers', return_value=(['active-in-app-session:codex'], 0, sample_interrupted)), \
                 mock.patch.object(update, 'cli', return_value=None), \
                 mock.patch.object(update.os, 'kill', side_effect=fake_kill), \
                 mock.patch.object(update.time, 'sleep', return_value=None):
                result = update.wait_for_exit(allow_interrupt=True)

            self.assertEqual(result, sample_pages)
            self.assertEqual(killed, [(10878, signal.SIGTERM)])
            self.assertTrue((state_dir / 'interrupted-sessions.json').is_file())

    def test_parse_bundle_processes_excludes_detached_work_and_helper_scripts(self):
        bundle = '/Applications/Aexus Code.app/Contents/MacOS/Aexus Code'
        ps_out = '\n'.join([
            f'  100     1 {bundle}',
            f'  101   100 {bundle} --type=renderer',
            f'  200     1 {bundle} /Applications/Aexus Code.app/Contents/Resources/app/resources/aexus-bot/out/main/daemon.js',
            f'  201     1 {bundle} /Applications/Aexus Code.app/Contents/Resources/app/extensions/aexus-agents/bin/codex-proxy.cjs app-server',
            f'  202     1 {bundle} /Applications/Aexus Code.app/Contents/Resources/app/extensions/aexus-agents/dist/engineProcess.js',
            f'  203     1 {bundle} --some-custom-work-pid',
        ])
        with tempfile.TemporaryDirectory() as tmp:
            main, windows = update.parse_bundle_processes(ps_out, bundle, Path(tmp), excluded_pids={'203'})
            self.assertEqual(main, {'100'})
            self.assertEqual(windows, [])

    def test_workspace_ext_host_commands_excludes_detached_codex_daemon_and_proxy(self):
        ps_out = '\n'.join([
            '100 1 100 /Applications/Aexus Code.app/Contents/MacOS/Aexus Code',
            '110 100 110 /Users/djf/.aexus-code/extensions/openai.chatgpt-26/bin/macos-aarch64/codex app-server --listen unix:///tmp/codex.sock --ws-auth capability-token',
            '111 100 100 /Applications/Aexus Code.app/Contents/MacOS/Aexus Code /path/to/codex-proxy.cjs app-server',
            '112 100 100 /Users/djf/.aexus-code/extensions/openai.chatgpt-26/bin/macos-aarch64/codex app-server',
        ])
        cmds = update.filter_workspace_ext_host_commands(ps_out, {'100'}, [], codex_pid='110')
        # Only legacy direct in-app codex app-server (pid 112) remains in host_commands
        self.assertEqual(len(cmds), 1)
        self.assertNotIn('--listen', cmds[0])
        self.assertNotIn('codex-proxy.cjs', cmds[0])

    def test_work_status_treats_detached_session_leader_as_surviving(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            (home / 'web-runtime.json').write_text(json.dumps({'pid': os.getpid(), 'port': 41234}))
            with mock.patch.dict(os.environ, {'AEXUS_BOT_HOME': str(home)}), \
                 mock.patch.object(update, 'running_app_supports_detached_work', return_value=True), \
                 mock.patch.object(update, 'is_detached_session_leader', return_value=True):
                reasons, surviving = update.work_status()
            self.assertEqual(reasons, [])
            self.assertEqual(surviving, 1)

    def test_recover_pages_from_snapshot_rebuilds_pages_and_order(self):
        calls = []

        def fake_cli(win, *args):
            calls.append((win, args))
            if args == ('page', 'list'):
                return [{'name': 'Main', 'active': True, 'tabs': []}]
            return None

        expected = [{
            'pages': [
                {'name': 'Work', 'active': False, 'sessions': ['aexus-claude:/w1']},
                {'name': 'Product-Private', 'active': True, 'sessions': ['aexus-codex:/c1', 'aexus-antigravity:/a1']},
            ],
            'selected': 'aexus-antigravity:/a1',
        }]
        with mock.patch.object(update, 'cli', side_effect=fake_cli):
            ok = update.recover_pages_from_snapshot('999', expected)
        self.assertTrue(ok)
        self.assertEqual(calls, [
            ('999', ('page', 'list')),
            ('999', ('page', 'new', '--background', 'Work')),
            ('999', ('page', 'move', 'Work', 'aexus-claude:/w1', '--create', '--background')),
            ('999', ('page', 'new', '--background', 'Product-Private')),
            ('999', ('page', 'move', 'Product-Private', 'aexus-codex:/c1', 'aexus-antigravity:/a1', '--create', '--background')),
            ('999', ('page', 'order', 'Work', 'Product-Private')),
            ('999', ('page', 'switch', 'Product-Private')),
            ('999', ('session', 'open', 'aexus-antigravity:/a1', 'main')),
        ])

    def test_running_app_supports_detached_work_checks_main_impl_js(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_dir = Path(tmp) / 'Aexus Code.app'
            out_dir = app_dir / 'Contents/Resources/app/out'
            out_dir.mkdir(parents=True)
            (out_dir / 'mainImpl.js').write_bytes(b'const flag = "AEXUS_DISABLE_PERSISTENT_WORK_DAEMON";')
            with mock.patch.object(update, 'TARGET', app_dir):
                self.assertTrue(update.running_app_supports_detached_work())

    def test_classify_active_sessions_treats_detached_codex_as_surviving_but_keeps_host_bound_engines_blocked(self):
        active = [
            {
                'uri': 'aexus-codex:/owned-codex',
                'nativeId': '019c-owned',
                'engine': 'codex',
                'title': 'Secretary Codex Turn',
                'host': 'local',
                'external': False,
            },
            {
                'uri': 'aexus-codex:/custom-codex',
                'nativeId': '019c-custom',
                'engine': 'codex',
                'title': 'CustomEditor Codex Turn',
                'host': 'local',
                'external': True,
            },
            {
                'uri': 'aexus-claude:/local-claude',
                'nativeId': 'cl-1',
                'engine': 'claude',
                'title': 'Local Claude Turn',
                'host': 'local',
                'external': False,
            },
        ]
        # Detached codex daemon alive and NO legacy in-app codex in host_commands -> both codex sessions survive, claude still blocks
        blocking, interrupted, surviving = update.classify_active_sessions(
            active, [], allow_detached_antigravity_quit=True, codex_daemon_alive=True
        )
        self.assertEqual(blocking, ['active-owned-session:claude'])
        self.assertEqual([s['uri'] for s in interrupted], ['aexus-claude:/local-claude'])
        self.assertEqual([s['uri'] for s in surviving], ['aexus-codex:/owned-codex', 'aexus-codex:/custom-codex'])

        # If a legacy in-app codex process IS present in host_commands, codex still blocks safely
        blocking2, interrupted2, surviving2 = update.classify_active_sessions(
            active[:2], ['/usr/local/bin/codex app-server'], allow_detached_antigravity_quit=True, codex_daemon_alive=True
        )
        self.assertEqual(blocking2, ['active-in-app-session:codex', 'active-owned-session:codex'])
        self.assertEqual(len(interrupted2), 2)
        self.assertEqual(surviving2, [])

    def test_wait_for_exit_zero_blockers_falls_back_to_sigterm_when_normal_quit_vetoed(self):
        import signal
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / 'state'
            state_dir.mkdir(mode=0o700)
            sample_pages = [{'pages': [{'name': 'Main', 'active': True, 'sessions': ['aexus-codex:/c1']}], 'selected': 'aexus-codex:/c1'}]
            killed = []
            sigterm_sent = [False]

            def fake_processes():
                if sigterm_sent[0]:
                    return set(), []
                return {'13626'}, ['14000']

            def fake_kill(pid, sig):
                killed.append((pid, sig))
                if sig == signal.SIGTERM:
                    sigterm_sent[0] = True

            with mock.patch.object(update, 'STATE', state_dir), \
                 mock.patch.object(update, 'processes', side_effect=fake_processes), \
                 mock.patch.object(update, 'snapshot', return_value=sample_pages), \
                 mock.patch.object(update, 'window_blockers', return_value=([], 7, [])), \
                 mock.patch.object(update, 'cli', return_value=None), \
                 mock.patch.object(update.os, 'kill', side_effect=fake_kill), \
                 mock.patch.object(update.time, 'sleep', return_value=None):
                result = update.wait_for_exit(allow_interrupt=False)

            self.assertEqual(result, sample_pages)
            self.assertEqual(killed, [(13626, signal.SIGTERM)])

    def test_wait_for_exit_never_sends_sigterm_when_blocker_appears_and_retries_before_preswap_abort(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / 'state'
            state_dir.mkdir(mode=0o700)
            sample_pages = [{'pages': [{'name': 'Main', 'active': True, 'sessions': []}], 'selected': None}]
            killed = []
            # Poll 1 & 2 & final check report 0 blockers; during 8s quit wait a dirty-editor blocker appears -> MUST NOT send SIGTERM!
            blocker_seq = [
                ([], 0, []),  # poll 1
                ([], 0, []),  # poll 2
                ([], 0, []),  # final pre-quit check
                (['dirty-editor'], 0, []),  # re-check before SIGTERM -> refuses SIGTERM!
                ([], 0, []),  # retry 2 poll 1
                ([], 0, []),  # retry 2 poll 2
                ([], 0, []),  # retry 2 final
                (['chat-draft'], 0, []),  # refuses SIGTERM!
                ([], 0, []),  # retry 3 poll 1
                ([], 0, []),  # retry 3 poll 2
                ([], 0, []),  # retry 3 final
                (['active-owned-session:claude'], 0, [{'uri': 'aexus-claude:/1'}]),  # refuses SIGTERM!
            ]
            idx = [0]

            def fake_blockers(_m, _w):
                i = idx[0]
                idx[0] += 1
                return blocker_seq[min(i, len(blocker_seq) - 1)]

            with mock.patch.object(update, 'STATE', state_dir), \
                 mock.patch.object(update, 'processes', return_value=({'13626'}, ['14000'])), \
                 mock.patch.object(update, 'snapshot', return_value=sample_pages), \
                 mock.patch.object(update, 'window_blockers', side_effect=fake_blockers), \
                 mock.patch.object(update, 'cli', return_value=None), \
                 mock.patch.object(update.os, 'kill', side_effect=lambda p, s: killed.append((p, s))), \
                 mock.patch.object(update.time, 'sleep', return_value=None):
                with self.assertRaises(update.PreSwapAbortError):
                    update.wait_for_exit(allow_interrupt=False)

            self.assertEqual(killed, [])

    def test_cleanup_stale_previous_bundles_removes_only_previous_or_pending_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / 'state'
            state_dir.mkdir(mode=0o700)
            stale_dir = state_dir / 'previous-or-pending-12345'
            stale_dir.mkdir()
            (stale_dir / 'file.txt').write_text('old')
            keep_file = state_dir / 'pages.json'
            keep_file.write_text('[]')
            with mock.patch.object(update, 'STATE', state_dir):
                update.cleanup_stale_previous_bundles()
            self.assertFalse(stale_dir.exists())
            self.assertTrue(keep_file.is_file())

    def test_prepare_pending_slot_guards_running_job_and_clears_dead_leftover(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_dir = Path(tmp) / 'state'
            state_dir.mkdir(mode=0o700)
            pending = state_dir / 'Aexus Code.app'
            pending.mkdir()
            (pending / 'marker').write_text('staged')

            with mock.patch.object(update, 'STATE', state_dir):
                # Active running launchd watcher -> must guard and keep pending intact
                with mock.patch.object(update, 'is_update_job_running', return_value=True):
                    with self.assertRaisesRegex(RuntimeError, 'An update is already staged'):
                        update.prepare_pending_slot(pending, 'gui/501', 'local.aexus.code.update')
                self.assertTrue(pending.is_dir())

                # Dead/inactive watcher (e.g. after PreSwapAbortError) -> removes stale pending cleanly
                with mock.patch.object(update, 'is_update_job_running', return_value=False):
                    update.prepare_pending_slot(pending, 'gui/501', 'local.aexus.code.update')
                self.assertFalse(pending.exists())


if __name__ == '__main__':
    unittest.main()
