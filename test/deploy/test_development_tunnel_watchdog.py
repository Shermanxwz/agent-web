import importlib.machinery
import importlib.util
import socket
import json
from pathlib import Path
import tempfile
import subprocess
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
loader = importlib.machinery.SourceFileLoader('watchdog', str(ROOT / 'deploy/development-tunnel-watchdog.py'))
spec = importlib.util.spec_from_loader(loader.name, loader)
w = importlib.util.module_from_spec(spec)
loader.exec_module(w)


def snapshot(ssh=False, backend=False, age=500, pid=100):
    return {'ssh': ssh, 'backends': {'codex': backend, 'claude': False},
            'listener': {'pid': pid, 'start': 123, 'age': age}, 'boot': 'test-boot'}


class WatchdogTest(unittest.TestCase):
    def failed_for_minute(self):
        state = {}
        for now in (100, 120, 140, 160):
            state, action = w.decision(state, snapshot(), now)
        return state, action

    def test_transient_failure_never_resets(self):
        state, action = w.decision({}, snapshot(), 100)
        self.assertEqual(action, 'confirming-failure')
        self.assertEqual(w.decision(state, snapshot(ssh=True), 120)[1], 'preserve-ssh-backend-unavailable')

    def test_health_requires_ssh_and_all_configured_backends(self):
        current = snapshot(ssh=True)
        current['backends'] = {'codex': True}
        self.assertEqual(w.decision({}, current, 120)[1], 'healthy')
        current['backends']['codex'] = False
        self.assertEqual(w.decision({}, current, 120)[1], 'preserve-ssh-backend-unavailable')

    def test_persistent_failure_retires_verified_old_session(self):
        self.assertEqual(self.failed_for_minute()[1], 'retire-stale-session')

    def test_failure_window_never_includes_time_previously_healthy(self):
        state, _ = w.decision({}, snapshot(ssh=True), 100)
        for now in (120, 140, 160):
            state, action = w.decision(state, snapshot(), now)
            self.assertEqual(action, 'confirming-failure')
        self.assertEqual(w.decision(state, snapshot(), 180)[1], 'retire-stale-session')

    def test_working_api_vetoes_reset(self):
        previous, _ = self.failed_for_minute()
        state, action = w.decision(previous, snapshot(backend=True), 180)
        self.assertEqual(action, 'preserve-working-connections')
        self.assertEqual(state['failures'], 0)

    def test_missing_or_unverified_listener_never_signals(self):
        current = snapshot()
        current['listener'] = None
        self.assertEqual(w.decision({}, current, 100)[1], 'await-client-reconnect')

    def test_new_listener_starts_fresh_failure_window(self):
        previous, _ = self.failed_for_minute()
        self.assertEqual(w.decision(previous, snapshot(pid=101), 180)[0]['failures'], 1)

    def test_new_session_gets_startup_grace(self):
        previous, _ = self.failed_for_minute()
        self.assertEqual(w.decision(previous, snapshot(age=30), 180)[1], 'preserve-new-session')

    def test_cooldown_prevents_repeated_resets(self):
        previous, _ = self.failed_for_minute()
        previous['last_repair'] = 150
        self.assertEqual(w.decision(previous, snapshot(), 180)[1], 'repair-cooldown')

    def test_reboot_does_not_reuse_monotonic_failure_times(self):
        previous, _ = self.failed_for_minute()
        previous['boot'] = 'old-boot'
        self.assertEqual(w.decision(previous, snapshot(), 180)[0]['failures'], 1)

    def test_retire_uses_pidfd_and_sigterm_only(self):
        identity = snapshot()['listener']
        with patch.object(w.os, 'pidfd_open', return_value=9), patch.object(w.os, 'close'), \
             patch.object(w, 'relay_identity', return_value=identity), patch.object(w, 'listener_pid', return_value=100), \
             patch.object(w, 'ssh_banner', return_value=False), patch.object(w, 'backend_health', return_value=False), \
             patch.object(w, 'sync_in_progress', return_value=False), \
             patch.object(w.signal, 'pidfd_send_signal') as send:
            self.assertTrue(w.retire(identity))
            send.assert_called_once_with(9, w.signal.SIGTERM)

    def test_pidfd_signal_retires_only_an_isolated_test_process(self):
        child = subprocess.Popen(['/usr/bin/sleep', '20'])
        try:
            identity = w.process_info(child.pid)
            with patch.object(w, 'relay_identity', return_value=identity), \
                 patch.object(w, 'listener_pid', return_value=child.pid), \
                 patch.object(w, 'ssh_banner', return_value=False), patch.object(w, 'backend_health', return_value=False), \
                 patch.object(w, 'sync_in_progress', return_value=False):
                self.assertTrue(w.retire(identity))
            self.assertEqual(child.wait(timeout=2), -w.signal.SIGTERM)
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=2)

    def test_active_sync_or_bulk_io_transfer_vetoes_reset(self):
        previous, _ = self.failed_for_minute()
        sync_snap = {**snapshot(), 'sync_active': True}
        state, action = w.decision(previous, sync_snap, 180)
        self.assertEqual(action, 'preserve-active-sync')
        self.assertEqual(state['failures'], 0)

        prev_io = {**previous, 'io_bytes': 10_000}
        cur_io = snapshot()
        cur_io['listener']['io_bytes'] = 10_000 + w.ACTIVE_TRANSFER_BYTES
        state, action = w.decision(prev_io, cur_io, 180)
        self.assertEqual(action, 'preserve-active-transfer')
        self.assertEqual(state['failures'], 0)

        idle_io = snapshot()
        idle_io['listener']['io_bytes'] = 10_000
        _, idle_action = w.decision(prev_io, idle_io, 180)
        self.assertEqual(idle_action, 'retire-stale-session')

    def test_sync_in_progress_detects_held_flock(self):
        import fcntl
        with tempfile.TemporaryDirectory() as directory:
            lock_path = Path(directory) / 'sync.lock'
            lock_path.write_text('')
            self.assertFalse(w.sync_in_progress(lock_path))
            with lock_path.open('r+') as held:
                fcntl.flock(held.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.assertTrue(w.sync_in_progress(lock_path))
            self.assertFalse(w.sync_in_progress(lock_path))

        identity = snapshot()['listener']
        with patch.object(w.os, 'pidfd_open', return_value=9), patch.object(w.os, 'close'), \
             patch.object(w, 'relay_identity', return_value=identity), patch.object(w, 'listener_pid', return_value=100), \
             patch.object(w, 'ssh_banner', return_value=False), patch.object(w, 'backend_health', return_value=False), \
             patch.object(w, 'sync_in_progress', return_value=True), \
             patch.object(w.signal, 'pidfd_send_signal') as send:
            self.assertFalse(w.retire(identity))
            send.assert_not_called()

    def test_recovered_connection_is_never_terminated(self):
        identity = snapshot()['listener']
        with patch.object(w.os, 'pidfd_open', return_value=9), patch.object(w.os, 'close'), \
             patch.object(w, 'relay_identity', return_value=identity), patch.object(w, 'listener_pid', return_value=100), \
             patch.object(w, 'ssh_banner', return_value=True), patch.object(w.signal, 'pidfd_send_signal') as send:
            self.assertFalse(w.retire(identity))
            send.assert_not_called()

    def test_recycled_or_replaced_pid_never_signals(self):
        with patch.object(w.os, 'pidfd_open', return_value=9), patch.object(w.os, 'close'), \
             patch.object(w, 'relay_identity', return_value={**snapshot()['listener'], 'start': 999}), \
             patch.object(w.signal, 'pidfd_send_signal') as send:
            self.assertFalse(w.retire(snapshot()['listener']))
            send.assert_not_called()

    def test_banner_probe_reads_real_protocol_not_just_open_port(self):
        for data, expected in [(b'SSH-2.0-fixture\r\n', True), (b'HTTP/1.1 200 OK\r\n', False), (b'', False)]:
            listener = socket.socket()
            listener.bind(('127.0.0.1', 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            def serve():
                with listener:
                    connection, _ = listener.accept()
                    with connection:
                        if data:
                            connection.sendall(data)
            worker = threading.Thread(target=serve)
            worker.start()
            self.assertEqual(w.ssh_banner(port=port, timeout=1), expected)
            worker.join(timeout=2)

    def test_silent_open_port_is_not_healthy(self):
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen(1)
        release = threading.Event()
        def serve():
            with listener:
                connection, _ = listener.accept()
                with connection:
                    release.wait(timeout=2)
        worker = threading.Thread(target=serve)
        worker.start()
        try:
            self.assertFalse(w.ssh_banner(port=listener.getsockname()[1], timeout=0.05))
        finally:
            release.set()
            worker.join(timeout=2)

    def test_wrong_daemon_ancestry_is_not_a_cleanup_target(self):
        entries = {100: {'pid': 100, 'parent': 99, 'start': 1, 'command': 'sshd-session: development-tunnel'},
                   99: {'pid': 99, 'parent': 555, 'start': 1, 'command': 'sshd-session: development-tunnel [priv]'}}
        with patch.object(w, 'process_info', side_effect=lambda pid: entries[pid]), \
             patch.object(w.subprocess, 'check_output', return_value='903\n'):
            self.assertIsNone(w.relay_identity(100))


    def test_configuration_example_is_generic_and_valid(self):
        config = json.loads((ROOT / 'deploy/development-tunnel-watchdog.json.example').read_text())
        self.assertEqual(w.validate_config(config), config)
        self.assertNotIn('root', config['relay_user'])

    def test_configuration_rejects_unknown_hosts_credentials_and_unsafe_targets(self):
        config = {'ssh_port': 22224, 'relay_unit': 'development-relay-sshd.service',
                  'relay_user': 'development-tunnel', 'backend_ports': {'codex': 4184}}
        mutations = [{'ssh_port': True}, {'ssh_port': 0}, {'relay_unit': 'sshd.service'},
                     {'relay_unit': 'ssh.service'}, {'relay_unit': 'sshd@external'},
                     {'relay_user': 'root'}, {'backend_ports': {}}, {'backend_ports': {'app': 22224}},
                     {'backend_ports': {'app': '4184'}}, {'host': 'example.invalid'}, {'token': 'not-accepted'}]
        for mutation in mutations:
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                w.validate_config({**config, **mutation})

    def test_group_writable_and_symlink_configs_are_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'config.json'
            path.write_text('{}')
            path.chmod(0o666)
            with self.assertRaises(ValueError):
                w.load_config(path)
            link = Path(directory) / 'link.json'
            link.symlink_to(path)
            with self.assertRaises(ValueError):
                w.load_config(link)

    def test_openssh_legacy_and_split_process_titles_are_supported(self):
        for name in ('sshd', 'sshd-session'):
            self.assertTrue(w.session_title(f'{name}: development-tunnel'))
            self.assertTrue(w.session_title(f'{name}: development-tunnel [priv]', privileged=True))
            self.assertFalse(w.session_title(f'{name}: somebody-else'))
            self.assertFalse(w.session_title(f'{name}: development-tunnel [priv]'))

    def test_configured_ssh_port_is_used_at_probe_time(self):
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen(1)
        port = listener.getsockname()[1]
        def serve():
            with listener:
                connection, _ = listener.accept()
                with connection:
                    connection.sendall(b'SSH-2.0-test\r\n')
        worker = threading.Thread(target=serve)
        worker.start()
        try:
            with patch.object(w, 'PORT', port):
                self.assertTrue(w.ssh_banner(timeout=1))
        finally:
            worker.join(timeout=2)

    def test_listener_must_have_one_exact_loopback_binding(self):
        good = 'LISTEN 0 128 127.0.0.1:22224 0.0.0.0:* users:(("sshd-session",pid=100,fd=10))\n'
        for rows, expected in [(good, 100), (good.replace('127.0.0.1:22224', '0.0.0.0:22224'), None),
                               (good + good, None), ('', None)]:
            with patch.object(w.subprocess, 'check_output', return_value=rows):
                self.assertEqual(w.listener_pid(), expected)

    def test_timer_and_service_install_only_one_shared_watcher(self):
        unit = (ROOT / 'deploy/development-tunnel-watchdog.service').read_text()
        timer = (ROOT / 'deploy/development-tunnel-watchdog.timer').read_text()
        self.assertIn('StateDirectory=development-tunnel-watchdog', unit)
        self.assertIn('NoNewPrivileges=yes', unit)
        self.assertIn('ConditionPathExists=/etc/development-tunnel-watchdog.json', unit)
        self.assertIn('OnUnitActiveSec=20s', timer)
        self.assertIn('Unit=development-tunnel-watchdog.service', timer)
        self.assertNotIn('ExecStop=', unit)


if __name__ == '__main__':
    unittest.main(verbosity=2)
