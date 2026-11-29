import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digest, fixtureOutput } from '../../experiments/named-runner-local/store.mjs';
import { tartDriver } from '../../experiments/named-runner-local/tart.mjs';

// Exercise the production exec/socketpair path, but never import VM inputs here.
test('Tart stages pinned bytes, imports path then name, and runs on a private datagram fd', async (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'apnr-adapter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, 'probe');
  const archive = join(root, 'source');
  const disk = join(root, 'allocation');
  const rejected = join(root, 'rejected');
  for (const dir of [disk, rejected]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(archive, 'test input');
  writeFileSync(
    binary,
    `#!/usr/bin/python3 -I
import os, pty, socket, sys, time
args = sys.argv[1:]
assert os.environ['HOME'] == os.getcwd()
assert os.environ['TART_HOME'] == os.path.join(os.getcwd(), 'tart')
if args == ['run', '--help']:
    print('--net-fd --no-audio --no-clipboard --no-usb-accessories --serial --no-graphics')
elif args[0] == 'import':
    assert args == ['import', os.path.join(os.getcwd(), 'fixture.tvm'), 'autopod-fixture']
    assert open(args[1], 'rb').read() == b'test input'
    open('imported', 'x').close()
else:
    assert args[:2] == ['run', '--net-fd']
    assert args[3:] == ['--no-graphics', '--no-audio', '--no-clipboard', '--no-usb-accessories', '--serial', 'autopod-fixture']
    s = socket.socket(fileno=int(args[2]))
    assert s.family == socket.AF_UNIX and s.type == socket.SOCK_DGRAM
    assert not s.getsockname() and not s.getpeername()
    assert s.send(b'fixture frame') == 13
    open('ran', 'x').write('private fd')
    if sys.platform == 'darwin':
        master, slave = pty.openpty()
        print(os.ttyname(slave), flush=True)
        for _ in range(10):
            time.sleep(0.05)
            os.write(master, b'Autopod offline Linux fixture v1\\n')
`,
    { mode: 0o700 },
  );
  await assert.rejects(
    tartDriver(binary, archive, digest('other')).prepare(rejected),
    /pin mismatch/,
  );
  assert.equal(existsSync(join(rejected, 'imported')), false);
  const driver = tartDriver(binary, archive, digest('test input'));
  await driver.prepare(disk);
  assert.equal(existsSync(join(disk, 'imported')), true);
  assert.equal(existsSync(join(disk, 'fixture.tvm')), false);
  const guest = driver.start(disk);
  assert.equal(await guest.closed, 0);
  assert.equal(await guest.result, process.platform === 'darwin' ? fixtureOutput : undefined);
  assert.equal(readFileSync(join(disk, 'ran'), 'utf8'), 'private fd');
});
