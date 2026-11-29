import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { claim, rig, sealed } from './helpers.mjs';

test('stable target waits, rejects unsupported guests and fences generations and attempts', async (t) => {
  const r = rig(t);
  const control = await r.controller();
  const macbook = await control.call('enroll', { runner: 'macbook' });
  const mini = await control.call('enroll', { runner: 'mini' });
  await control.call('online', { ...macbook, online: false });
  assert.deepEqual(await claim(control, macbook), { waiting: 'offline' });
  await assert.rejects(claim(control, macbook, { os: 'macos' }), /incompatible/);
  await assert.rejects(claim(control, mini, { fixture: 'unknown' }), /incompatible/);
  const { binding: peer } = await claim(control, mini);
  assert.equal(peer.runner, 'mini');

  await control.call('online', { ...macbook, online: true });
  const results = await Promise.all([claim(control, macbook), claim(control, macbook)]);
  const [{ binding }] = results.filter((result) => result.binding);
  assert.equal(binding.runner, 'macbook');
  assert.equal(results.filter((result) => result.waiting === 'busy').length, 1);
  assert.deepEqual(await claim(control, macbook, { attempt: binding.attempt }), { binding });
  await assert.rejects(claim(control, mini, { attempt: binding.attempt }), /attempt identity/);
  for (const field of Object.keys(binding)) {
    await assert.rejects(
      control.call('status', {
        binding: { ...binding, [field]: peer[field] === binding[field] ? 'wrong' : peer[field] },
      }),
      /identity mismatch/,
    );
  }
  const wrongRunner = r.runner(mini, binding, 500);
  assert.equal((await wrongRunner.finished)[0], 1);
  assert.equal(existsSync(join(r.root, binding.allocation)), false);

  const replacement = await control.call('enroll', { runner: 'macbook' });
  assert.notEqual(replacement.generation, macbook.generation);
  await assert.rejects(claim(control, macbook), /revoked/);
  await assert.rejects(claim(control, replacement, { attempt: binding.attempt }), /superseded/);
  await assert.rejects(control.call('status', { binding }), /revoked/);
  assert.equal((await r.runner(macbook, binding, 500).finished)[0], 1);
  const { binding: successor } = await claim(control, replacement);
  assert.notEqual(successor.allocation, binding.allocation);
  const running = r.runner(replacement, successor, 1500);
  await sealed(control, successor);
  assert.equal((await r.runner(replacement, successor, 500).finished)[0], 1);
  assert.deepEqual(await running.finished, [0, null]);
});
