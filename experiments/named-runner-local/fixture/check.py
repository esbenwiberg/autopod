"""Trusted Debian service. The selected checkout is read only by the job."""

import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import platform
import selectors
import subprocess as sp
import sys
import time

CONFIG = 'sha256:54600abfa346b54cc533e5b61b0aaf6fa9c992ec26bc2ef0a1e7204c2f53c7c2'
BIN = '/opt/apnr/docker/'
SOCKET = 'unix:///run/apnr-docker.sock'
ENV = {'PATH': BIN + ':/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'LC_ALL': 'C'}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def docker(*args, timeout=8):
    return sp.check_output([BIN + 'docker', '--host', SOCKET, *args], env=ENV,
                           stderr=sp.PIPE, timeout=timeout)


def verify_image():
    (image,) = json.loads(docker('image', 'inspect', CONFIG))
    require((image['Id'], image['Os'], image['Architecture']) == (CONFIG, 'linux', 'arm64'),
            'loaded image differs from pinned config')
    require(not image['Config'].get('Volumes'), 'image declares writable volumes')


def mount(label, directory):
    directory.mkdir(mode=0o700 if label == 'APNR_BIND' else 0o755)
    sp.run(['/usr/bin/mount', '-o', 'ro,noload,nodev,nosuid,noexec',
            'LABEL=' + label, directory], check=True, env=ENV, timeout=8)


def capture(container):
    limit = 1024
    docker('start', container)
    code = int(docker('wait', container, timeout=35))
    deadline = time.monotonic() + 8
    chunks = {}
    truncated = {}
    with sp.Popen([BIN + 'docker', '--host', SOCKET, 'logs', container],
                  env=ENV, stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE) as child:
        try:
            with selectors.DefaultSelector() as monitor:
                for stream in ('stdout', 'stderr'):
                    monitor.register(getattr(child, stream), selectors.EVENT_READ, stream)
                    chunks[stream] = bytearray()
                    truncated[stream] = False
                while monitor.get_map():
                    remaining = deadline - time.monotonic()
                    require(remaining > 0, 'check timeout')
                    for event, _ in monitor.select(remaining):
                        block = os.read(event.fd, 8192)
                        if not block:
                            monitor.unregister(event.fd)
                            continue
                        data = chunks[event.data]
                        capacity = limit - len(data)
                        data.extend(block[:capacity])
                        truncated[event.data] |= len(block) > capacity
            require(child.wait(timeout=max(0, deadline - time.monotonic())) == 0,
                    'Docker transcript retrieval failed')
        finally:
            if child.poll() is None:
                child.kill()
    (details,) = json.loads(docker('container', 'inspect', container))
    state = details['State']
    require(state['Status'] == 'exited' and not state['Error'] and not state['OOMKilled']
            and state['StartedAt'] != '0001-01-01T00:00:00Z'
            and state['ExitCode'] == code and 0 <= code <= 255,
            'container execution outcome uncertain')
    rotated = Path(details['LogPath'] + '.1').exists()
    return code, {
        key: {'base64': base64.b64encode(data).decode(), 'truncated': rotated or truncated[key]}
        for key, data in chunks.items()
    }


def job():
    inputs = Path('/run/apnr-inputs')
    private = Path('/run/apnr-bind')
    mount('APNR_INPUTS', inputs)
    mount('APNR_BIND', private)
    request = json.loads((private / 'request.json').read_bytes())
    key = (private / 'report-key').read_bytes()
    spec = request['job']
    require(len(key) == 32 and spec['command'] == 'pr-test-report-v1'
            and spec['target'] == 'linux/arm64' and spec['config'] == CONFIG,
            'bad guest job inputs')
    files = json.loads((private / 'paths.json').read_bytes())
    require(len(files) == 13 and len(set(files)) == 13, 'bad guest input inventory')
    inventory = []
    for name in files:
        with (inputs / name).open('rb') as source:
            data = source.read(512 * 1024 + 1)
        require(0 < len(data) <= 512 * 1024, 'invalid guest input length')
        inventory.append([name, len(data), hashlib.sha256(data).hexdigest()])
    encoded = json.dumps(inventory, separators=(',', ':')).encode()
    require(hashlib.sha256(encoded).hexdigest() == spec['sourceDigest'], 'guest source mismatch')
    container = docker('create', '--pull=never', '--platform=linux/arm64',
                       '--network=none', '--user=65534:65534', '--cap-drop=ALL',
                       '--security-opt=no-new-privileges', '--no-healthcheck',
                       '--read-only', '--memory=256m', '--memory-swap=256m',
                       '--cpus=1', '--pids-limit=64', '--ulimit=nofile=256:256',
                       '--ulimit=core=0:0', '--ipc=none', '--log-driver=json-file',
                       '--log-opt=max-size=64k', '--log-opt=max-file=2', '--log-opt=compress=false',
                       '--mount', f'type=bind,src={inputs},dst=/check,readonly',
                       '--workdir=/check', '--entrypoint=/usr/local/bin/node',
                       CONFIG, '--test', 'scripts/check-pr-test-report.test.mjs').decode().strip()
    code, streams = capture(container)
    result = json.dumps({**request, 'exit': code, **streams}, separators=(',', ':')).encode()
    mac = hmac.new(key, result, hashlib.sha256).hexdigest().encode()
    with open('/dev/hvc0', 'wb') as serial:
        serial.write(b'\nAPNR_CHECK ' + mac + b' ' + base64.b64encode(result) + b'\n')


def main():
    require(platform.machine() == 'aarch64', 'unexpected machine')
    for family in ('-4', '-6'):
        require(not sp.check_output(['/usr/sbin/ip', family, 'route', 'show', 'default'],
                                    env=ENV, timeout=4).strip(), 'unexpected default route')
    shares = sp.run(['/usr/bin/findmnt', '-rn', '-t', 'virtiofs,9p'], env=ENV, timeout=4,
                    stdout=sp.DEVNULL, check=False)
    require(shares.returncode == 1, 'host filesystem share or mount inspection failure')
    os.umask(0o077)
    Path('/run/apnr-docker.json').write_text('{}')
    daemon = sp.Popen([BIN + 'dockerd', '--host', SOCKET, '--data-root=/var/lib/apnr-docker',
                       '--exec-root=/run/apnr-docker', '--pidfile=/run/apnr-docker.pid',
                       '--storage-driver=overlay2', '--bridge=none', '--iptables=false',
                       '--ip6tables=false', '--ip-forward=false', '--ip-masq=false',
                       '--config-file=/run/apnr-docker.json'],
                      env=ENV, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    try:
        deadline = time.monotonic() + 15
        while True:
            require(daemon.poll() is None and time.monotonic() < deadline, 'Docker boot failed')
            try:
                docker('version', '--format', '{{.Server.Version}}', timeout=2)
                break
            except (sp.CalledProcessError, sp.TimeoutExpired):
                time.sleep(0.25)
        if sys.argv[1:] == ['prepare']:
            docker('load', '--input', '/mnt/apnr-build/image.tar', timeout=180)
            verify_image()
        else:
            require(not sys.argv[1:], 'unexpected service arguments')
            verify_image()
            job()
    finally:
        daemon.terminate()
        try:
            daemon.wait(timeout=10)
        except sp.TimeoutExpired:
            daemon.kill()
            daemon.wait(timeout=5)


if __name__ == '__main__':
    main()
