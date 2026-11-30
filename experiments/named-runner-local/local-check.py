#!/usr/bin/env python3
"""Owner-run entry point from the reviewed installation on Apple silicon."""

import hashlib
import json
import os
from pathlib import Path
import platform
import pty
import pwd
import re
import resource
import select
import shutil
import subprocess as sp
import sys
import tarfile
import tempfile
import time
import tty

HERE = Path(__file__).resolve().parent
BASE = 'ghcr.io/cirruslabs/debian@sha256:78ed2f9e2f330015e7d5c0aa46dc33b4cbf39e4b14bf50f4a97917ccd24a07f1'
IMAGE = 'autopod-pilot/node22-pw:c424d5a21-arm64-1795979803'
CONFIG = '54600abfa346b54cc533e5b61b0aaf6fa9c992ec26bc2ef0a1e7204c2f53c7c2'
DOCKER_TGZ = 'https://download.docker.com/linux/static/stable/aarch64/docker-28.5.2.tgz'
DOCKER_SHA = '9e4f82996ab790724094475ebed33a736434bfe5d45231b676fef22ffb80044d'
DOCKER = '/Applications/Docker.app/Contents/Resources/bin/docker'
TART = '/opt/homebrew/bin/tart'
NODE = '/opt/homebrew/bin/node'
MKFS = '/opt/homebrew/opt/e2fsprogs/sbin/mke2fs'
PYTHON = '/usr/bin/python3'
MAX_ARCHIVE = 8 * 1024**3
FLAGS = ['--no-graphics', '--no-clipboard', '--no-audio', '--no-usb-accessories']


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def environment(root):
    return {'HOME': str(root), 'TART_HOME': str(root / 'tart'), 'TART_NO_AUTO_PRUNE': '1',
            'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'LC_ALL': 'C'}


def ext4(seed, image, label, size, env):
    with image.open('xb') as output:
        output.truncate(((size + 4095) // 4096) * 4096)
    sp.run([MKFS, '-q', '-F', '-t', 'ext4', '-m', '0', '-E', 'root_owner=0:0',
            '-L', label, '-d', seed, image], env=env, check=True, timeout=240)


def bounded_save():
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_ARCHIVE, MAX_ARCHIVE))


def verify_archive(path):
    require(0 < path.stat().st_size <= MAX_ARCHIVE, 'unexpected image archive size')
    with tarfile.open(path, mode='r:') as archive:
        entries = {}
        for entry in archive:
            require(len(entries) < 2048 and entry.name not in entries, 'ambiguous image archive')
            entries[entry.name] = entry

        def read(name, limit):
            entry = entries[name]
            require(entry.isfile() and 0 < entry.size <= limit, 'invalid image metadata entry')
            with archive.extractfile(entry) as stream:
                return stream.read(limit + 1)

        (manifest,) = json.loads(read('manifest.json', 65536))
        config = read(manifest['Config'], 1024 * 1024)
        require(hashlib.sha256(config).hexdigest() == CONFIG, 'archive config digest differs')
        metadata = json.loads(config)
        require((metadata.get('os'), metadata.get('architecture')) == ('linux', 'arm64'),
                'archive platform differs')
        require(not metadata['config'].get('Volumes'), 'image declares writable volumes')


def prepare(root, env, offline=None):
    build = root / 'build'
    build.mkdir()
    archive = build / 'image.tar'
    docker_config = root / 'docker-config'
    docker_config.mkdir()
    socket = Path(pwd.getpwuid(os.getuid()).pw_dir) / '.docker/run/docker.sock'
    with archive.open('xb') as output:
        sp.run([DOCKER, '--config', docker_config, '--host', 'unix://' + str(socket),
                'image', 'save', '--platform=linux/arm64', IMAGE],
               env=env, stdout=output, check=True, timeout=240, preexec_fn=bounded_save)
    verify_archive(archive)
    static = build / 'docker.tgz'
    if offline is None:
        sp.run(['/usr/bin/curl', '-q', '--fail', '--proto', '=https', '--max-time', '120',
                '--max-filesize', str(100 * 1024**2), '--output', static, DOCKER_TGZ],
               env=env, check=True, timeout=125)
    else:
        distribution = offline / 'docker-28.5.2.tgz'
        require(distribution.stat().st_size <= 100 * 1024**2, 'Docker distribution too large')
        shutil.copyfile(distribution, static)
    require(static.stat().st_size <= 100 * 1024**2, 'Docker distribution too large')
    with static.open('rb') as stream:
        hashed = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            hashed.update(chunk)
    require(hashed.hexdigest() == DOCKER_SHA, 'Docker distribution digest differs')
    for name in ('check.py', 'check.service', 'check-prepare.sh'):
        shutil.copyfile(HERE / 'fixture' / name, build / name)
    media = root / 'build.ext4'
    ext4(build, media, 'APNR_BUILD',
         archive.stat().st_size + static.stat().st_size + 512 * 1024**2, env)
    if offline is None:
        sp.run([TART, 'clone', BASE, 'local-build'], env=env, check=True, timeout=600)
    else:
        sp.run([TART, 'import', str(offline / 'debian-base.tar.gz'), 'local-build'],
               env=env, check=True, timeout=600)
    master, slave = pty.openpty()
    tty.setraw(slave)
    try:
        with sp.Popen([PYTHON, '-I', '-S', HERE / 'isolated-tart.py', TART, *FLAGS,
                       '--serial-path', os.ttyname(slave), '--disk', str(media) + ':ro',
                       'local-build'], env=env, stdin=sp.DEVNULL) as guest:
            try:
                build_console(master, guest)
            finally:
                if guest.poll() is None:
                    guest.kill()
    finally:
        os.close(master)
        os.close(slave)
    native_stopped(env, 'local-build')
    shutil.rmtree(build)
    media.unlink()


def build_console(master, guest):
    pending = b''

    def expect(pattern, timeout):
        nonlocal pending
        end = time.monotonic() + timeout
        while time.monotonic() < end and guest.poll() is None:
            match = re.search(pattern, pending)
            if match:
                pending = pending[match.end():]
                return
            if select.select([master], [], [], 0.5)[0]:
                pending = (pending + os.read(master, 8192))[-16384:]
        raise RuntimeError('offline builder console did not reach the expected state')

    expect(rb'login: ', 190)
    os.write(master, b'admin\n')
    expect(rb'Password: ', 15)
    os.write(master, b'admin\n')
    expect(rb'[$#] ', 20)
    os.write(master, b"sudo -n sh -c 'mkdir -p /mnt/apnr-build && "
             b"mount -o ro,noload,nodev,nosuid,noexec LABEL=APNR_BUILD /mnt/apnr-build && "
             b"sh /mnt/apnr-build/check-prepare.sh && umount /mnt/apnr-build && "
             b"printf \"\\n%s%s\\n\" APNR_ BUILT && systemctl --no-block poweroff'\n")
    expect(rb'(?:^|\n)APNR_BUILT\r?\n', 225)
    require(guest.wait(timeout=45) == 0, 'builder did not stop cleanly')


def native_stopped(env, name):
    state = json.loads(sp.check_output([TART, 'get', name, '--format', 'json'],
                                      env=env, timeout=10))
    require(state['State'] == 'stopped' and state['Running'] is False, 'Tart stop unconfirmed')


def main(args):
    require(platform.system() == 'Darwin' and platform.machine() == 'arm64',
            'local check needs Apple silicon macOS')
    require(len(args) == 3 and args[0] in ('macbook', 'mini')
            and re.fullmatch('[0-9a-f]{40}', args[1]) and args[2] == 'pr-test-report-v1',
            'usage: local-check.py {macbook|mini} FULL_COMMIT pr-test-report-v1')
    os.umask(0o077)
    root = Path(tempfile.mkdtemp(prefix='apnr-check-', dir='/tmp')).resolve()
    print(f'Private evidence directory {root}', flush=True)
    env = environment(root)
    cwd = Path.cwd()
    require(shutil.disk_usage(root).free >= 24 * 1024**3, 'need at least 24 GiB free')
    for tool in (DOCKER, TART, NODE, MKFS, '/usr/bin/swiftc'):
        require(os.access(tool, os.X_OK), 'missing trusted executable ' + tool)
    require(sp.check_output([TART, '--version'], env=env, timeout=10).strip() == b'2.42.0',
            'Tart 2.42.0 required')
    entry = HERE / 'local-check.mjs'
    sp.run([NODE, entry, 'select', root, cwd, *args], env=env, check=True, timeout=70)
    sources = root / 'inputs'
    ext4(sources, root / 'inputs.ext4', 'APNR_INPUTS', 16 * 1024**2, env)
    sp.run(['/usr/bin/swiftc', HERE / 'continuous-clock.swift', '-o', root / 'clock'],
           env=env, check=True, timeout=90)
    prep = root / 'preparer'
    prep.mkdir()
    prepare(root, environment(prep))
    master, slave = pty.openpty()
    tty.setraw(slave)
    try:
        status = sp.run([NODE, entry, 'dispatch', root, os.ttyname(slave)],
                        env=env, stdin=master, timeout=155).returncode
    finally:
        os.close(master)
        os.close(slave)
    return status


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (RuntimeError, OSError, ValueError, sp.SubprocessError) as error:
        sys.exit(f'Infrastructure error: {error}')
