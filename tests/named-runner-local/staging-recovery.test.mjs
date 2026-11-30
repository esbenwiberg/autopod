import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest } from '../../experiments/named-runner-local/store.mjs';
import { staging } from './staging-fixture.mjs';

for (const fail of [false, true]) {
  test(`${fail ? 'failed' : 'passed'} check survives lost receipt and release replies`, async (t) => {
    const s = await staging(t);
    const auth = await s.enroll();
    const target = await s.target();
    const { attempt } = await s.submit('retained', target);
    const next = await s.submit('next', target);
    await s.controller.crash();
    await s.restartController();
    assert.deepEqual(await s.submit('retained', target), { attempt });
    assert.equal((await s.status(attempt)).status, 'queued');
    await s.connect();
    await s.request('authenticate', auth);
    await s.admin({ test: 'drop', op: 'claim' });
    await assert.rejects(s.claim(), /IPC disconnected/);
    await s.connect();
    await s.request('authenticate', auth);
    const assignment = await s.claim();
    const { binding } = assignment;
    assert.equal(binding.attempt, attempt);
    assert.deepEqual(await s.claim(), assignment);
    const release = { op: 'release', binding, receipt: binding.allocation };
    await assert.rejects(s.admin(release), /requires exact receipt and observed stop/);
    await assert.rejects(s.runnerCall({ action: 'release', ...release }), /requires exact receipt/);
    await s.admin({ test: 'drop', op: 'result' });
    await assert.rejects(s.runnerCall({ action: 'execute', assignment, fail }), /IPC disconnected/);
    const finished = await s.status(attempt);
    assert.equal(finished.status, 'finished');
    assert.equal(finished.outcome, fail ? 'failed' : 'passed');
    assert.equal(finished.disk, 'retained');
    assert.equal(finished.receipt, binding.allocation);
    assert.equal((await s.status(next.attempt)).status, 'queued');

    await s.runner.crash();
    await s.controller.crash();
    await s.restartController();
    assert.equal((await s.status(attempt)).availability, 'offline');
    const durable = await s.admin({ op: 'receipt', attempt });
    assert.equal(durable.receipt, finished.receipt);
    assert.equal(durable.digest, digest(durable.bytes));
    await s.restartRunner();
    await s.request('authenticate', auth);
    assert.deepEqual(await s.claim(), assignment);
    const receipt = await s.runnerCall({ action: 'execute', assignment, fail: !fail });
    const state = await s.runnerCall({ action: 'inspect' });
    const local = state.allocations[binding.allocation];
    assert.ok(local.disk);
    assert.equal(state.executions, 1);
    assert.equal(receipt.digest, digest(local.bytes));
    assert.deepEqual(durable, { ...receipt, bytes: local.bytes });
    assert.equal(receipt.receipt, finished.receipt);
    assert.deepEqual(await s.request('result', { binding, bytes: local.bytes }), receipt);
    const conflict = JSON.stringify({ ...JSON.parse(local.bytes), exit: 2 });
    await assert.rejects(s.request('result', { binding, bytes: conflict }), /conflicting result/);
    await assert.rejects(
      s.request('result', { binding, bytes: local.bytes + ' ' }),
      /framing mismatch/,
    );
    await assert.rejects(s.admin({ ...release, receipt: 'wrong' }), /requires exact receipt/);
    await assert.rejects(
      s.admin({ ...release, binding: { ...binding, allocation: 'wrong' } }),
      /identity mismatch/,
    );
    await assert.rejects(
      s.request('deleted', { binding, receipt: receipt.receipt }),
      /confirmation denied/,
    );
    await assert.rejects(
      s.runnerCall({ action: 'release', ...release }),
      /explicit release required/,
    );
    await s.admin(release);
    assert.equal((await s.status(attempt)).disk, 'retained');
    // A lost release permit leaves local custody intact.
    await s.admin({ test: 'drop', op: 'release-status' });
    await assert.rejects(s.runnerCall({ action: 'release', ...release }), /IPC disconnected/);
    assert.ok((await s.runnerCall({ action: 'inspect' })).allocations[binding.allocation].disk);
    await s.connect();
    await s.request('authenticate', auth);
    await assert.rejects(
      s.runnerCall({ action: 'release', ...release, crashAfterDelete: true }),
      /exited: 72/,
    );
    assert.equal((await s.status(attempt)).disk, 'retained');
    await s.restartRunner();
    await s.request('authenticate', auth);
    // Replay the persisted tombstone, then lose the committed confirmation reply.
    await s.admin({ test: 'drop', op: 'deleted' });
    await assert.rejects(s.runnerCall({ action: 'release', ...release }), /IPC disconnected/);
    const deleted = (await s.runnerCall({ action: 'inspect' })).allocations[binding.allocation];
    assert.equal(deleted.disk, undefined);
    assert.equal(deleted.deleted, true);
    await s.runner.crash();
    await s.controller.crash();
    await s.restartController();
    assert.equal((await s.status(attempt)).disk, 'deleted');
    await s.restartRunner();
    await s.request('authenticate', auth);
    assert.deepEqual(await s.runnerCall({ action: 'release', ...release }), { deleted: true });
    const claimedNext = await s.claim();
    assert.equal(claimedNext.binding.attempt, next.attempt);
    await assert.rejects(s.request('result', { binding, bytes: local.bytes }), /retained stopped/);
  });
}

test('replacement cannot release an earlier retained disk and can claim its own work', async (t) => {
  const s = await staging(t);
  const auth = await s.enroll();
  const target = await s.target();
  const { attempt } = await s.submit('retained', target);
  const assignment = await s.claim();
  const { binding } = assignment;
  const { receipt } = await s.runnerCall({ action: 'execute', assignment, fail: false });
  const release = { op: 'release', binding, receipt };
  const durable = await s.admin({ op: 'receipt', attempt });
  await s.admin({ op: 'revoke', deviceId: auth.deviceId });
  await s.controller.crash();
  await s.restartController();
  await s.connect();
  await s.enroll();
  assert.deepEqual(await s.claim(), { waiting: 'fenced' });
  await assert.rejects(s.admin(release), /device session denied/);
  await assert.rejects(s.runnerCall({ action: 'release', ...release }), /identity mismatch/);
  const fresh = await s.submit('replacement', await s.target());
  assert.equal((await s.claim()).binding.attempt, fresh.attempt);
  const status = await s.status(attempt);
  assert.deepEqual(status.target, target);
  assert.equal(status.availability, 'revoked');
  assert.equal(status.outcome, 'passed');
  assert.equal(status.disk, 'retained');
  assert.equal(status.releaseAuthorized, false);
  assert.deepEqual(await s.admin({ op: 'receipt', attempt }), durable);
  assert.ok((await s.runnerCall({ action: 'inspect' })).allocations[binding.allocation].disk);
});

for (const crashAfterStart of [false, true]) {
  test(`uncertain start fences execution (${crashAfterStart ? 'runner crash' : 'lost grant'})`, async (t) => {
    const s = await staging(t);
    const auth = await s.enroll();
    const { attempt } = await s.submit('uncertain', await s.target());
    const assignment = await s.claim();
    if (!crashAfterStart) await s.admin({ test: 'drop', op: 'start' });
    await assert.rejects(
      s.runnerCall({ action: 'execute', assignment, crashAfterStart }),
      crashAfterStart ? /exited: 71/ : /IPC disconnected/,
    );
    await s.runner.crash();
    await s.controller.crash();
    await s.restartController();
    await s.restartRunner();
    await s.request('authenticate', auth);
    assert.deepEqual(await s.claim(), assignment);
    await assert.rejects(
      s.runnerCall({ action: 'execute', assignment }),
      crashAfterStart ? /local execution uncertain/ : /start already recorded/,
    );
    assert.equal((await s.runnerCall({ action: 'inspect' })).executions, 0);
    const status = await s.status(attempt);
    assert.equal(status.startUnresolved, true);
    assert.equal(status.outcome, 'pending');
    assert.equal(status.receipt, undefined);
    await s.admin({ op: 'revoke', deviceId: auth.deviceId });
    await s.connect();
    await s.enroll();
    assert.deepEqual(await s.claim(), { waiting: 'fenced' });
    await assert.rejects(s.request('start', { binding: assignment.binding }), /identity mismatch/);
  });
}
