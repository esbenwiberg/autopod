#!/usr/bin/env python3
"""Launch the same-user, fixture-signed Desktop preview on Apple silicon."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import pty
import pwd
import runpy
import shutil
import socket
import stat
import subprocess as sp
import sys
import tempfile
import time
import tty

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
BASELINE = '73928abd3900d2cbd8ae1777246d16e926de4876'
CHECK = 'pr-test-report-v1'
APP = REPO / 'packages/desktop/build-preview/Build/Products/Debug/Autopod Preview.app'


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def private(path):
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISDIR(info.st_mode) and
            info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700,
            f'Expected a private directory owned by you at {path}')
    return path


def disk_warning(root):
    if shutil.disk_usage(root).free < 24 * 1024**3:
        return (f'Free at least 24 GiB on the volume containing {root}, then try again. '
                'Existing disks were kept.')
    return None


def disk_check(root):
    warning = disk_warning(root)
    require(warning is None, warning)


def sha(path):
    with path.open('rb') as stream:
        digest = hashlib.sha256()
        for data in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(data)
        return digest.hexdigest()


def endpoint_ready(root, pid=None):
    try:
        ready = json.loads((root / 'ready.json').read_text())
        if pid is not None and ready['pid'] != pid:
            return None
        path = Path(ready['path'])
        private(path.parent)
        info = path.lstat()
        if not (stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid()
                and stat.S_IMODE(info.st_mode) == 0o600):
            return None
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(2)
            connection.connect(str(path))
            connection.sendall(b'{"op":"device"}\n')
            reply = connection.makefile('rb').readline(8193)
        return path if json.loads(reply)['ok']['mode'] == 'real' else None
    except (OSError, ValueError, KeyError):
        return None


def verify_app():
    require(APP.is_dir(), 'Ask your preview provider to build and sign the fixture preview in this checkout.')
    sp.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', APP], check=True)
    with (APP / 'Contents/Info.plist').open('rb') as stream:
        info = plistlib.load(stream)
    require(info['CFBundleIdentifier'] == 'com.autopod.desktop.preview' and
            info.get('AutopodPreview') is True and
            info.get('AutopodDesignFixtures') == 'YES', 'The signed fixture preview is required.')


def recipe_digest(local, base):
    source_files = ('local-check.py', 'local-check.mjs', 'job.mjs', 'isolated-tart.py',
                    'runner.mjs', 'store.mjs', 'clock.mjs', 'continuous-clock.swift',
                    'desktop-tart-preview.py', 'desktop-tart-preview.mjs',
                    'desktop-tart-adapter.mjs', 'fixture/check.py',
                    'fixture/check.service', 'fixture/check-prepare.sh')
    return hashlib.sha256(json.dumps([local['BASE'], base, local['DOCKER_SHA'],
                                      *[sha(HERE / name) for name in source_files]]).encode()).hexdigest()


def prepare_preview(root, prepared, local):
    disk_check(root)
    for tool in (local['DOCKER'], local['TART'], local['NODE'], local['MKFS'], '/usr/bin/swiftc'):
        require(os.access(tool, os.X_OK), 'Missing required executable ' + tool)
    env = local['environment'](root)
    require(sp.check_output([local['TART'], '--version'], env=env, timeout=10).strip()
            == b'2.42.0', 'Install Tart 2.42.0 before running the preview.')
    sp.run([local['NODE'], '-e', 'require("node:sqlite")'], env=env, check=True, timeout=10)
    offline = root / 'offline'
    for name in ('debian-base.tar.gz', 'debian-base.sha256', 'docker-28.5.2.tgz'):
        require((offline / name).is_file(),
                f'Ask your preview provider to place {name} in {offline}.')
    print('Verifying offline VM inputs and selecting the fixed repository tree…', flush=True)
    base = sha(offline / 'debian-base.tar.gz')
    require(base == (offline / 'debian-base.sha256').read_text().strip(),
            'Offline Debian export differs from the preview provider’s digest.')
    recipe = recipe_digest(local, base)
    prepared.mkdir(mode=0o700)
    env = local['environment'](prepared)
    sp.run([local['NODE'], HERE / 'local-check.mjs', 'select', prepared, REPO,
            'macbook', BASELINE, CHECK, recipe], env=env, check=True, timeout=70)
    local['ext4'](prepared / 'inputs', prepared / 'inputs.ext4',
                  'APNR_INPUTS', 16 * 1024**2, env)
    sp.run(['/usr/bin/swiftc', HERE / 'continuous-clock.swift', '-o', prepared / 'clock'],
           env=env, check=True, timeout=90)
    print('Preparing the offline Linux VM template. This can take several minutes…', flush=True)
    preparer = prepared / 'preparer'
    preparer.mkdir()
    local['prepare'](prepared, local['environment'](preparer), offline=offline)
    info = (preparer / 'tart/vms/local-build/disk.img').lstat()
    with (prepared / 'ready.json').open('x') as output:
        json.dump({'recipe': recipe, 'base': base, 'builder': f'{info.st_dev}:{info.st_ino}',
                   'inputs': sha(prepared / 'inputs.ext4')}, output)


def supervise(args, local):
    prepared, state, enrollment, binding = args
    disk_check(Path(state))
    metadata = json.loads((Path(prepared) / 'ready.json').read_text())
    require(recipe_digest(local, metadata['base']) == metadata['recipe'],
            'The trusted recipe changed before launch.')
    master, slave = pty.openpty()
    tty.setraw(slave)
    try:
        return sp.run([local['NODE'], HERE / 'local-check.mjs', 'supervise', prepared,
                       os.ttyname(slave), state, enrollment, binding],
                      env=local['environment'](Path(prepared)), stdin=master).returncode
    finally:
        os.close(master)
        os.close(slave)


def main(args):
    require(platform.system() == 'Darwin' and platform.machine() == 'arm64',
            'This preview requires a Mac with Apple silicon.')
    os.umask(0o077)
    local = runpy.run_path(str(HERE / 'local-check.py'))
    if len(args) == 5 and args[0] == 'supervise':
        return supervise(args[1:], local)
    require(not args, 'Run desktop-tart-preview.py without arguments.')
    root = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve() / '.autopod-tart-preview'
    root.mkdir(mode=0o700, exist_ok=True)
    private(root)
    lock = os.open(root / 'controller.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        path = endpoint_ready(root)
        require(path is not None, f'The preview is preparing or recovering. See {root / "controller.log"}.')
    else:
        prepared = root / 'prepared'
        if prepared.exists():
            private(prepared)
            require((prepared / 'ready.json').is_file(),
                    f'Template preparation was interrupted. Keep {prepared} and contact the preview provider.')
            metadata = json.loads((prepared / 'ready.json').read_text())
            require(recipe_digest(local, metadata['base']) == metadata['recipe'],
                    'The trusted recipe changed. Reopen from the original preview checkout for recovery.')
        else:
            disk_check(root)
            verify_app()
            prepare_preview(root, prepared, local)
        verify_app()
        endpoint = tempfile.mkdtemp(prefix='ap-tart-', dir='/private/tmp')
        with (root / 'controller.log').open('ab') as log:
            child = sp.Popen([local['NODE'], HERE / 'desktop-tart-preview.mjs', root, endpoint],
                             stdin=sp.DEVNULL, stdout=log, stderr=log,
                             start_new_session=True, pass_fds=(lock,), env=local['environment'](root))
        path = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and child.poll() is None:
            path = endpoint_ready(root, child.pid)
            if path:
                break
            time.sleep(0.1)
        require(path is not None, f'Private controller did not become ready. See {root / "controller.log"}.')
    verify_app()
    sp.run(['/usr/bin/open', '-n', '-a', APP, '--args',
            f'--private-staging-socket={path}', '--private-staging-real'], check=True)
    warning = disk_warning(root)
    if warning:
        print(f'Autopod Preview opened for existing attempts. {warning}')
    else:
        print('Ready: This MacBook · Real Linux VM. Choose Preview in Autopod Preview.')
    print(f'Evidence: {root}')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (RuntimeError, OSError, ValueError, sp.SubprocessError) as error:
        sys.exit(f'Infrastructure error: {error}')
