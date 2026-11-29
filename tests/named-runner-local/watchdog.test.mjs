import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { waitFor } from '../../experiments/named-runner-local/main.mjs';
import { claim, rig, sealed, status } from './helpers.mjs';

test('a real stopped controller cannot prevent independent expiry or stop a peer', async (t) => {
  const r = rig(t);
  const control = await r.controller();
  const macbook = await control.call('enroll', { runner: 'macbook' });
  const mini = await control.call('enroll', { runner: 'mini' });
  const { binding } = await claim(control, macbook);
  const { binding: peer } = await claim(control, mini);
  const runner = r.runner(macbook, binding, 1400);
  const peerRunner = r.runner(mini, peer, 8000);
  await Promise.all([sealed(control, binding), sealed(control, peer)]);
  const disk = join(r.root, binding.allocation);
  const guestPid = Number(readFileSync(join(disk, 'started')));
  assert.equal(process.kill(guestPid, 0), true);
  const locked = once(control.child, 'message');
  control.child.send('lock');
  assert.equal((await locked)[0], 'locked');
  assert.equal(control.child.kill('SIGSTOP'), true);
  await waitFor(() => {
    try {
      process.kill(guestPid, 0);
      return false;
    } catch (error) {
      assert.equal(error.code, 'ESRCH');
      return true;
    }
  }, 4000);
  assert.equal(control.child.kill('SIGCONT'), true);
  const unlocked = once(control.child, 'message');
  control.child.send('unlock');
  assert.equal((await unlocked)[0], 'unlocked');
  assert.deepEqual(await runner.finished, [0, null]);
  assert.equal((await status(control, binding)).phase, 'stopped');
  assert.equal((await status(control, peer)).phase, 'running');
  assert.match(readFileSync(join(disk, 'fixture-disk'), 'utf8'), /storage/);
  await assert.rejects(control.call('renew', { binding }), /inactive/);
  await control.call('cancel', { binding: peer });
  assert.deepEqual(await peerRunner.finished, [0, null]);
});

test('uncertain boot fences renewal and stops without discarding storage', async (t) => {
  const r = rig(t);
  const bootFile = join(r.root, 'boot-test');
  writeFileSync(bootFile, '');
  const control = await r.controller('normal', bootFile);
  const enrollment = await control.call('enroll', { runner: 'macbook' });
  const { binding } = await claim(control, enrollment);
  const runner = r.runner(enrollment, binding, 5000, bootFile);
  await sealed(control, binding);
  assert.deepEqual(await control.call('renew', { binding }), { renewed: true });
  writeFileSync(bootFile, '00000000-0000-0000-0000-000000000000');
  await assert.rejects(control.call('renew', { binding }), /clock uncertain|inactive/);
  assert.deepEqual(await runner.finished, [0, null]);
  writeFileSync(bootFile, '');
  assert.equal((await status(control, binding)).phase, 'stopped');
  await assert.rejects(control.call('renew', { binding }), /inactive/);
  assert.match(readFileSync(join(r.root, binding.allocation, 'fixture-disk'), 'utf8'), /storage/);
});
