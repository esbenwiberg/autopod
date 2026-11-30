import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hostClock } from '../../experiments/named-runner-local/clock.mjs';
import { listen, rpc } from '../../experiments/named-runner-local/control.mjs';
import { jobSpec, selectSource } from '../../experiments/named-runner-local/job.mjs';
import { interruptUpload } from '../../experiments/named-runner-local/main.mjs';
import {
  exportResult,
  removeReleased,
  supervise,
} from '../../experiments/named-runner-local/runner.mjs';
import { checkout, processDriver, scratch } from './job-fixture.mjs';

test('reconnect replays the exact result and preserves disk until an exact release', async (t) => {
  const repo = checkout(t);
  const source = selectSource(repo.root, repo.baseline);
  const job = jobSpec({ ...source, runner: 'macbook' });
  const driver = processDriver(job, source);
  let server;
  const root = scratch(t, () => server?.close());
  const peer = join(root, randomUUID());
  mkdirSync(peer);
  writeFileSync(join(peer, 'disk'), 'peer remains');
  const clock = hostClock();
  server = await listen(root, driver.launch, { job, clock });
  const send = (op, fields) => rpc(server.path, { op, ...fields });
  const enrollment = await send('enroll', { runner: job.runner });
  const { binding } = await send('claim', {
    ...enrollment,
    os: 'linux',
    job,
    attempt: randomUUID(),
  });
  const disk = join(root, binding.allocation);
  const request = (op, extra) => send(op, { binding, ...extra });
  await assert.rejects(request('release'), /receipt or cancellation/);
  await supervise(root, enrollment, binding, driver, clock);
  const bytes = exportResult(root, enrollment, binding);
  await interruptUpload(server.path, { op: 'accept', binding, bytes });
  assert.equal((await request('status')).receipt, undefined);
  const first = await request('accept', { bytes });
  await server.close();
  server = null;
  server = await listen(root, driver.launch, { job, clock });
  assert.deepEqual(await request('accept', { bytes }), first);
  await assert.rejects(request('accept', { bytes: bytes + ' ' }), /mismatch/);
  await assert.rejects(
    request('release', {
      binding: { ...binding, generation: randomUUID() },
    }),
    /identity/,
  );
  await assert.rejects(supervise(root, enrollment, binding, driver, clock), /already attempted/);
  assert.equal((await request('status')).phase, 'stopped');
  assert.throws(() => removeReleased(root, enrollment, binding), /release/);
  assert.ok(existsSync(disk));
  assert.deepEqual(await request('release'), { released: true });
  assert.deepEqual(removeReleased(root, enrollment, binding), { deleted: true });
  assert.equal((await request('status')).phase, 'deleted');
  assert.equal(existsSync(disk), false);
  assert.equal(readFileSync(join(peer, 'disk'), 'utf8'), 'peer remains');
});
