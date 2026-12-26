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


if __name__ == '__main__':
    unittest.main()
