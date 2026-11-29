import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { interruptUpload } from '../../experiments/named-runner-local/main.mjs';
import { exportResult, removeReleased } from '../../experiments/named-runner-local/runner.mjs';
import { digest, fixtureOutput, openStore } from '../../experiments/named-runner-local/store.mjs';
import { claim, rig, sealed, status } from './helpers.mjs';

function imports(root) {
  const { db } = openStore(root);
  try {
    return db
      .prepare('SELECT * FROM imports')
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

test('receipt survives both restart windows and exact cleanup resumes after crashes', async (t) => {
  const r = rig(t);
  let control = await r.controller();
  const macbook = await control.call('enroll', { runner: 'macbook' });
  const mini = await control.call('enroll', { runner: 'mini' });
  const { binding } = await claim(control, macbook);
  const { binding: peer } = await claim(control, mini);
  const runner = r.runner(macbook, binding, 2200);
  const peerRunner = r.runner(mini, peer, 9000);
  const [seal] = await Promise.all([sealed(control, binding), sealed(control, peer)]);
  const disk = join(r.root, binding.allocation);
  const peerDisk = join(r.root, peer.allocation);
  const launchMarker = readFileSync(join(disk, 'started'), 'utf8');
  const bytes = exportResult(r.root, macbook, binding);
  assert.deepEqual(seal, { length: Buffer.byteLength(bytes), digest: digest(bytes) });
  const upload = { op: 'accept', binding, bytes };
  await interruptUpload(control.path, upload);
  control.child.kill('SIGKILL');
  await control.finished;
  assert.deepEqual(imports(r.root), []);

  control = await r.controller('commit-crash');
  assert.equal((await status(control, binding)).receipt, undefined);
  await assert.rejects(control.call('accept', { binding, bytes: 'corrupt' }), /mismatch/);
  await assert.rejects(control.call('accept', upload));
  assert.deepEqual(await control.finished, [null, 'SIGKILL']);

  control = await r.controller();
  const receipt = (await status(control, binding)).receipt;
  assert.deepEqual(await control.call('accept', upload), receipt);
  assert.deepEqual(await control.call('cancel', { binding }), { cancelled: false, receipt });
  assert.deepEqual(imports(r.root), [{ attempt: binding.attempt, ...receipt, bytes }]);
  assert.equal(readFileSync(join(disk, 'started'), 'utf8'), launchMarker);
  assert.throws(() => removeReleased(r.root, macbook, binding), /observed stop/);
  await assert.rejects(control.call('release', { binding }), /stop unconfirmed/);
  assert.deepEqual(await runner.finished, [0, null]);
  assert.equal(existsSync(disk), true);
  assert.throws(() => removeReleased(r.root, macbook, binding), /exact release/);
  assert.deepEqual(await control.call('release', { binding }), { released: true });

  assert.deepEqual(await r.crashDelete(macbook, binding, 'afterIntent').finished, [
    null,
    'SIGKILL',
  ]);
  assert.equal((await status(control, binding)).phase, 'deleting');
  assert.equal(existsSync(disk), true);
  assert.deepEqual(await r.crashDelete(macbook, binding, 'afterRemoval').finished, [
    null,
    'SIGKILL',
  ]);
  assert.equal(existsSync(disk), false);
  assert.equal((await status(control, binding)).phase, 'deleting');
  assert.deepEqual(removeReleased(r.root, macbook, binding), { deleted: true });
  assert.equal((await status(control, binding)).phase, 'deleted');

  const { binding: successor } = await claim(control, macbook);
  const next = r.runner(macbook, successor, 5000);
  await sealed(control, successor);
  await assert.rejects(control.call('release', { binding }), /superseded/);
  assert.throws(() => removeReleased(r.root, macbook, binding), /superseded/);
  assert.equal(existsSync(join(r.root, successor.allocation)), true);
  assert.equal(existsSync(peerDisk), true);
  assert.equal((await status(control, peer)).phase, 'running');
  await control.call('cancel', { binding: successor });
  await control.call('cancel', { binding: peer });
  assert.deepEqual(await next.finished, [0, null]);
  assert.deepEqual(await peerRunner.finished, [0, null]);
});

test('cancellation wins against an incomplete handoff and bars a later commit', async (t) => {
  const r = rig(t);
  const control = await r.controller();
  const mini = await control.call('enroll', { runner: 'mini' });
  const { binding } = await claim(control, mini);
  const runner = r.runner(mini, binding, 4500);
  await sealed(control, binding);
  await Promise.all([
    interruptUpload(control.path, { op: 'accept', binding, bytes: fixtureOutput }),
    control.call('cancel', { binding }),
  ]);
  await assert.rejects(control.call('accept', { binding, bytes: fixtureOutput }), /cancelled/);
  assert.deepEqual(imports(r.root), []);
  assert.deepEqual(await runner.finished, [0, null]);
  await control.call('release', { binding });
  assert.deepEqual(removeReleased(r.root, mini, binding), { deleted: true });
});
