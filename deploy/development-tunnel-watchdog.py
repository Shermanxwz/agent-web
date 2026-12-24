#!/usr/bin/env python3
"""Recover only a proven stale reverse-SSH listener, never a model or mount."""
import argparse
import concurrent.futures
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import socket
import stat
import subprocess
import time
import urllib.error
import urllib.request

PORT = 22224
RELAY_UNIT = 'development-relay-sshd.service'
RELAY_USER = 'development-tunnel'
STATE_DIR = Path(os.environ.get('STATE_DIRECTORY') or '/var/lib/development-tunnel-watchdog')
FAILURE_SECONDS = 60
MINIMUM_FAILURES = 3
MINIMUM_SESSION_AGE = 90
COOLDOWN_SECONDS = 120
BACKENDS = {'codex': 4184, 'claude': 4187}
SYNC_LOCK_PATH = Path('/run/native-web-sync.lock')
ACTIVE_TRANSFER_BYTES = 16_384
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def validate_config(value):
    """Only loopback ports and one dedicated, non-root SSH relay are configurable."""
    required = {'ssh_port', 'relay_unit', 'relay_user', 'backend_ports'}
    if not isinstance(value, dict) or set(value) != required:
        raise ValueError('Configuration requires exactly ssh_port, relay_unit, relay_user and backend_ports.')
    def valid_port(port):
        return type(port) is int and 1 <= port <= 65535
    if not valid_port(value['ssh_port']):
        raise ValueError('ssh_port must be an integer from 1 through 65535.')
    unit = value['relay_unit']
    if not isinstance(unit, str) or not re.fullmatch(r'[A-Za-z0-9_.@-]+\.service', unit):
        raise ValueError('relay_unit must name a dedicated systemd service.')
    if unit in {'ssh.service', 'sshd.service'} or unit.startswith('sshd@'):
        raise ValueError('The ordinary system SSH daemon must not be a recovery target.')
    user = value['relay_user']
    if not isinstance(user, str) or not re.fullmatch(r'[a-z_][a-z0-9_-]{0,31}', user) or user == 'root':
        raise ValueError('relay_user must be a dedicated non-root account.')
    ports = value['backend_ports']
    if not isinstance(ports, dict) or not 1 <= len(ports) <= 8:
        raise ValueError('backend_ports must contain the services sharing this reverse tunnel.')
    for name, port in ports.items():
        if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,32}', name) or not valid_port(port):
            raise ValueError('Each backend needs a short label and an integer loopback port.')
        if port == value['ssh_port']:
            raise ValueError('An HTTP backend cannot use the SSH listener port.')
    return {**value, 'backend_ports': dict(ports)}


def load_config(file):
    path = Path(file)
    metadata = path.lstat()
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != 0 or metadata.st_mode & 0o022:
        raise ValueError('Configuration must be a root-owned regular file, not writable by group or others.')
    return validate_config(json.loads(path.read_text()))


def configure(value):
    global PORT, RELAY_UNIT, RELAY_USER, BACKENDS
    config = validate_config(value)
    PORT, RELAY_UNIT = config['ssh_port'], config['relay_unit']
    RELAY_USER, BACKENDS = config['relay_user'], config['backend_ports']


def session_title(command, privileged=False):
    suffix = r' \[priv\]' if privileged else r'(?:@notty)?'
    pattern = r'(?:sshd|sshd-session): ' + re.escape(RELAY_USER) + suffix
    return re.fullmatch(pattern, command.strip()) is not None


def ssh_banner(port=None, timeout=3):
    port = PORT if port is None else port
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=timeout) as connection:
            deadline = time.monotonic() + timeout
            banner = b''
            while len(banner) < 255 and b'\n' not in banner:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                connection.settimeout(remaining)
                chunk = connection.recv(255 - len(banner))
                if not chunk:
                    return False
                banner += chunk
            return banner.startswith(b'SSH-2.0-') and b'\n' in banner
    except OSError:
        return False


def backend_health(port, timeout=3):
    try:
        with HTTP.open(f'http://127.0.0.1:{port}/healthz', timeout=timeout) as response:
            return response.status == 200
    except (OSError, urllib.error.URLError):
        return False


def listener_pid():
    rows = subprocess.check_output(
        ['/usr/bin/ss', '-H', '-lntp', f'sport = :{PORT}'], text=True, timeout=3)
    entries = rows.strip().splitlines()
    matches = re.findall(r'pid=(\d+),', rows)
    # Do not act on ambiguous listeners or wildcard/non-loopback bindings.
    if len(entries) != 1 or len(matches) != 1 or len(entries[0].split()) < 4 or entries[0].split()[3] != f'127.0.0.1:{PORT}':
        return None
    return int(matches[0])


def process_info(pid):
    root = Path(f'/proc/{pid}')
    stat = (root / 'stat').read_text().rsplit(')', 1)[1].split()
    command = (root / 'cmdline').read_bytes().replace(b'\0', b' ').decode(errors='replace')
    return {'pid': pid, 'parent': int(stat[1]), 'start': int(stat[19]), 'command': command}


def proc_io_bytes(pid):
    try:
        raw = Path(f'/proc/{int(pid)}/io').read_text()
    except (OSError, ValueError):
        return None
    total = 0
    found = False
    for line in raw.splitlines():
        key, _, val = line.partition(':')
        if key.strip() in {'rchar', 'wchar'}:
            try:
                total += int(val.strip())
                found = True
            except ValueError:
                return None
    return total if found else None


def sync_in_progress(lock_path=None):
    target = Path(lock_path) if lock_path else SYNC_LOCK_PATH
    try:
        fd = os.open(str(target), os.O_RDONLY)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except OSError:
        return False
    else:
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    finally:
        os.close(fd)


def relay_identity(pid):
    try:
        child = process_info(pid)
        parent = process_info(child['parent'])
        master = int(subprocess.check_output(
            ['/usr/bin/systemctl', 'show', RELAY_UNIT, '-p', 'MainPID', '--value'],
            text=True, timeout=3).strip())
        if master <= 1 or child['pid'] == master:
            return None
        if not session_title(child['command']):
            return None
        if not session_title(parent['command'], privileged=True):
            return None
        if parent['parent'] != master:
            return None
        uptime = float(Path('/proc/uptime').read_text().split()[0])
        child['age'] = uptime - child['start'] / os.sysconf('SC_CLK_TCK')
        child['io_bytes'] = proc_io_bytes(pid)
        return child
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def observation():
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as workers:
        banner = workers.submit(ssh_banner)
        backends = {name: workers.submit(backend_health, port) for name, port in BACKENDS.items()}
        health = {name: task.result() for name, task in backends.items()}
        ssh = banner.result()
    pid = listener_pid()
    identity = relay_identity(pid) if pid else None
    return {'ssh': ssh, 'backends': health, 'listener': identity, 'raw_listener': pid,
            'sync_active': sync_in_progress(),
            'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip()}


def decision(previous, current, now):
    identity = current.get('listener')
    signature = f"{identity['pid']}:{identity['start']}" if identity else None
    unchanged = previous.get('boot') == current['boot'] and previous.get('signature') == signature
    last_repair = float(previous.get('last_repair', 0)) if previous.get('boot') == current['boot'] else 0
    state = {'boot': current['boot'], 'signature': signature, 'last_repair': last_repair,
             'io_bytes': identity.get('io_bytes') if identity else None,
             'failures': 0, 'first_failure': now}
    # Existing healthy APIs veto a reset even when new SSH handshakes are slow.
    if current['ssh'] or any(current['backends'].values()):
        return state, ('healthy' if all(current['backends'].values()) else 'preserve-ssh-backend-unavailable') if current['ssh'] else 'preserve-working-connections'
    if current.get('sync_active'):
        return state, 'preserve-active-sync'
    if not identity:
        return state, 'await-client-reconnect' if not current.get('raw_listener') else 'untrusted-listener'
    if (
        unchanged
        and isinstance(identity.get('io_bytes'), int)
        and isinstance(previous.get('io_bytes'), int)
        and identity['io_bytes'] - previous['io_bytes'] >= ACTIVE_TRANSFER_BYTES
    ):
        return state, 'preserve-active-transfer'
    continuing_failure = unchanged and previous.get('failures', 0) > 0
    state['failures'] = previous.get('failures', 0) + 1 if continuing_failure else 1
    state['first_failure'] = previous.get('first_failure', now) if continuing_failure else now
    if state['failures'] < MINIMUM_FAILURES or now - state['first_failure'] < FAILURE_SECONDS:
        return state, 'confirming-failure'
    if identity['age'] < MINIMUM_SESSION_AGE:
        return state, 'preserve-new-session'
    if last_repair and now - last_repair < COOLDOWN_SECONDS:
        return state, 'repair-cooldown'
    return state, 'retire-stale-session'


def retire(identity):
    # pidfd prevents a recycled PID from targeting an unrelated process.
    descriptor = os.pidfd_open(identity['pid'])
    try:
        fresh = relay_identity(identity['pid'])
        if not fresh or fresh['start'] != identity['start'] or listener_pid() != identity['pid']:
            return False
        # Recheck recovery or active sync immediately before changing the shared link.
        if ssh_banner() or any(backend_health(port) for port in BACKENDS.values()) or sync_in_progress():
            return False
        signal.pidfd_send_signal(descriptor, signal.SIGTERM)
        return True
    finally:
        os.close(descriptor)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='Observe only; never update state or signal a process.')
    parser.add_argument('--config', default='/etc/development-tunnel-watchdog.json', help='Root-owned deployment configuration.')
    arguments = parser.parse_args()
    configure(load_config(arguments.config))
    if not arguments.check and os.geteuid() != 0:
        parser.error('Recovery requires root; use --check for observation only.')
    if arguments.check:
        print(json.dumps(observation(), sort_keys=True))
        return
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE_DIR / 'lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        state_path = STATE_DIR / 'state.json'
        try:
            previous = json.loads(state_path.read_text())
            if not isinstance(previous, dict):
                previous = {}
        except (OSError, ValueError):
            previous = {}
        current = observation()
        state, action = decision(previous, current, time.monotonic())
        if action == 'retire-stale-session':
            try:
                retired = retire(current['listener'])
                action = 'retired-stale-session' if retired else 'session-recovered-or-changed'
                if retired:
                    state['last_repair'] = time.monotonic()
            except ProcessLookupError:
                action = 'session-already-exited'
        state['last_observation'] = current
        state['action'] = action
        temporary = STATE_DIR / 'state.json.new'
        temporary.write_text(json.dumps(state, sort_keys=True) + '\n')
        temporary.chmod(0o600)
        os.replace(temporary, state_path)
        print(json.dumps({'action': action, 'failures': state['failures'], **current}, sort_keys=True))


if __name__ == '__main__':
    main()
