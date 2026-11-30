import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { diskError } from '../../experiments/named-runner-local/desktop-tart-adapter.mjs';
import { digest } from '../../experiments/named-runner-local/store.mjs';
import { desktopTartFixture } from './desktop-tart-fixture.mjs';
import { scratch } from './job-fixture.mjs';

async function fixture(t, options) {
  let desktop;
  const root = scratch(t, () => desktop?.close());
  desktop = await desktopTartFixture(root, options);
  return desktop;
}

test('real bridge fences the fixed preview and replays one exact result across controller reopen', async (t) => {
  const f = await fixture(t);
  f.lowDisk();
  assert.equal((await f.request('device')).readiness, diskError);
  await assert.rejects(f.request('preview', f.selection), /Free at least 24 GiB/);
  await assert.rejects(f.request('submit', f.draft), /Free at least 24 GiB/);
  assert.deepEqual((await f.request('attempts', { offset: 0 })).submissions, []);
  assert.equal(f.starts, 0);
  f.restoreDisk();
  for (const target of [
    { ...f.draft.target, generation: randomUUID() },
    { ...f.draft.target, id: randomUUID() },
  ]) {
    await assert.rejects(f.request('submit', { ...f.draft, target }));
  }
  assert.deepEqual(await f.request('preview', f.selection), {
    target: f.selection.target,
    job: f.job,
    mode: 'real',
  });
  await f.pump();
  assert.equal(f.starts, 0);
  f.dropSubmit();
  await assert.rejects(f.request('submit', f.draft), /disconnected/);
  await f.reopen();
  const { attempt } = await f.request('submit', f.draft);
  const detail = () => f.request('detail', { attempt });
  f.lowDisk();
  await assert.rejects(f.pump(), /Free at least 24 GiB/);
  assert.equal((await detail()).status.status, 'queued');
  assert.equal(f.starts, 0);
  f.restoreDisk();
  await f.pump();
  const { binding } = (await detail()).status;
  await assert.rejects(f.request('release', { attempt, binding, receipt: binding.allocation }));
  // Controller close leaves the running supervisor and its disk under custody.
  await f.reopen();
  await f.finish();
  f.unableToObserve();
  await f.pump();
  assert.equal((await detail()).status.receipt, undefined);
  assert.ok(existsSync(f.disk));
  f.canObserve();
  f.drop('stopped');
  await assert.rejects(f.pump(), /disconnected/);
  assert.equal((await detail()).status.receipt, undefined);
  await f.reopen();
  f.drop('result');
  await assert.rejects(f.pump(), /disconnected/);
  const delivered = await detail();
  assert.equal(delivered.result.bytes, f.bytes);
  assert.equal(delivered.result.digest, digest(f.bytes));
  assert.equal(delivered.status.outcome, 'failed');
  assert.equal(delivered.status.disk, 'retained');
  assert.equal(f.starts, 1);
  assert.ok(existsSync(f.disk));
  await f.reopen();
  await f.pump();
  assert.deepEqual((await detail()).result, delivered.result);
  const receipt = delivered.result.receipt;
  await assert.rejects(f.request('release', { attempt, binding, receipt: randomUUID() }));
  for (const field of ['attempt', 'allocation', 'generation', 'deviceId', 'launch', 'input']) {
    await assert.rejects(
      f.request('release', {
        attempt,
        binding: { ...binding, [field]: randomUUID() },
        receipt,
      }),
    );
  }
  await f.request('release', { attempt, binding, receipt });
  f.unableToObserve();
  await assert.rejects(f.pump());
  assert.ok(existsSync(f.disk));
  f.canObserve();
  f.drop('deleted');
  await assert.rejects(f.pump(), /disconnected/);
  await f.reopen();
  assert.equal((await detail()).status.disk, 'deleted');
  assert.ok(!existsSync(f.disk) && existsSync(f.neighbor));
  assert.deepEqual((await detail()).result, delivered.result);
  assert.deepEqual(await f.request('submit', f.draft), { attempt });
  await f.pump();
  assert.equal(f.starts, 1);
});

test('a disconnected start grant stays uncertain after restart and never starts the guest', async (t) => {
  const f = await fixture(t);
  const { attempt } = await f.request('submit', f.draft);
  f.drop('start');
  await assert.rejects(f.pump(), /disconnected/);
  await f.reopen();
  assert.deepEqual(await f.request('submit', f.draft), { attempt });
  await assert.rejects(f.pump(), /ENOENT/);
  const detail = await f.request('detail', { attempt });
  assert.equal(detail.status.startUnresolved, true);
  assert.equal(detail.status.outcome, 'pending');
  assert.match(detail.infrastructure, /will not be restarted/);
  assert.equal(f.starts, 0);
});

test('an authenticated frame for the wrong device has no verdict and the stopped disk stays retained', async (t) => {
  const f = await fixture(t, { invalidFrame: true });
  const { attempt } = await f.request('submit', f.draft);
  await f.pump();
  await f.finish();
  await f.pump();
  const { status, result, infrastructure } = await f.request('detail', { attempt });
  assert.equal(status.disk, 'retained');
  assert.equal(status.outcome, 'pending');
  assert.equal(result, null);
  assert.ok(existsSync(f.disk));
  assert.match(infrastructure, /no verified result/);
  await assert.rejects(
    f.request('release', {
      attempt,
      binding: status.binding,
      receipt: status.binding.allocation,
    }),
  );
  assert.equal(f.starts, 1);
});

test('a sealed result interrupted before the stop commit can only be recovered after exact observation', async (t) => {
  const f = await fixture(t);
  const { attempt } = await f.request('submit', f.draft);
  await f.pump();
  await f.finish();
  f.interruptedAfterSeal(attempt);
  await f.reopen();
  f.unableToObserve();
  await f.pump();
  assert.equal((await f.request('detail', { attempt })).result, null);
  assert.ok(existsSync(f.disk));
  f.canObserve();
  await f.pump();
  const recovered = await f.request('detail', { attempt });
  assert.equal(recovered.result.bytes, f.bytes);
  assert.equal(recovered.status.disk, 'retained');
  assert.equal(f.starts, 1);
});

test('a later attempt can run while a received disk stays retained, and release targets only its own disk', async (t) => {
  const f = await fixture(t);
  const first = await f.request('submit', f.draft);
  const second = await f.request('submit', { ...f.draft, key: 'next-explicit-run' });
  const detail = ({ attempt }) => f.request('detail', { attempt });
  await f.pump();
  await f.pump();
  assert.equal((await detail(second)).status.status, 'queued');
  assert.equal(f.starts, 1);
  await f.finish();
  await f.pump();
  const firstDisk = f.disk;
  const firstResult = await detail(first);
  assert.equal(firstResult.status.disk, 'retained');
  await f.pump();
  await f.finish();
  await f.pump();
  const secondResult = await detail(second);
  assert.equal(secondResult.status.disk, 'retained');
  const secondDisk = f.disk;
  assert.notEqual(firstDisk, secondDisk);
  assert.ok(existsSync(firstDisk) && existsSync(secondDisk));
  assert.equal(f.starts, 2);
  await f.request('release', {
    ...first,
    binding: firstResult.status.binding,
    receipt: firstResult.status.receipt,
  });
  await f.pump();
  assert.equal((await detail(first)).status.disk, 'deleted');
  assert.ok(!existsSync(firstDisk) && existsSync(secondDisk));
  assert.deepEqual((await detail(second)).result, secondResult.result);
});
