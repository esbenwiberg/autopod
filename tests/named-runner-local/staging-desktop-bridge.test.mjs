import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { startDesktopStaging } from '../../experiments/named-runner-local/staging-desktop-bridge.mjs';
import { connectStaging } from '../../experiments/named-runner-local/staging-ipc.mjs';
import { pinnedJob } from '../../experiments/named-runner-local/staging-state.mjs';
import { digest } from '../../experiments/named-runner-local/store.mjs';

async function fixture(t, fail = false) {
  const root = mkdtempSync('/tmp/ap-bridge-');
  let bridge;
  t.after(async () => {
    try {
      await bridge?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  bridge = await startDesktopStaging(root, { fail, auto: false });
  // Every operation opens a new connection, like Desktop.
  const request = async (op, fields = {}) => {
    const connection = await connectStaging(bridge.path);
    try {
      return await connection.request({ op, ...fields });
    } finally {
      await connection.close();
    }
  };
  const {
    device: { id, generation },
  } = await request('device');
  const selection = {
    placement: 'named-runner',
    check: 'pr-test-report-v1',
    target: { id, generation },
  };
  const attempts = async () => (await request('attempts', { offset: 0 })).submissions;
  return { bridge, request, selection, attempts };
}

for (const fail of [false, true]) {
  test(`desktop reopens and reconciles the ${fail ? 'failed' : 'passed'} real attempt`, async (t) => {
    const { bridge, request, selection, attempts } = await fixture(t, fail);
    const preview = await request('preview', selection);
    assert.deepEqual(preview, { target: selection.target, job: pinnedJob });
    const submission = { ...selection, target: preview.target, key: 'stable-desktop-request' };
    bridge.dropNextSubmitReply();
    await assert.rejects(request('submit', submission), /disconnected/);
    const [{ attempt }] = await attempts();
    assert.deepEqual(await request('submit', submission), { attempt });
    assert.equal((await attempts()).length, 1);
    assert.equal((await request('detail', { attempt })).status.status, 'queued');
    await assert.rejects(request('release', { attempt, binding: { attempt }, receipt: 'wrong' }));

    await bridge.pump();
    const delivered = await request('detail', { attempt });
    const official = await bridge.controllerStatus(attempt);
    assert.deepEqual(delivered.result, official.result);
    assert.equal(delivered.status.outcome, fail ? 'failed' : 'passed');
    assert.deepEqual(delivered.status.target, preview.target);
    assert.equal(delivered.status.disk, 'retained');
    assert.equal(delivered.status.releaseAuthorized, false);
    const { receipt, bytes } = delivered.result;
    const result = JSON.parse(bytes);
    assert.equal(result.exit, fail ? 1 : 0);
    assert.equal(
      Buffer.from(result[fail ? 'stderr' : 'stdout'].base64, 'base64').toString(),
      fail ? 'Synthetic check failed\n' : 'Synthetic check passed\n',
    );
    assert.equal(digest(bytes), delivered.result.digest);
    const { binding } = delivered.status;
    await assert.rejects(request('release', { attempt, binding, receipt: 'wrong' }));
    await assert.rejects(
      request('release', { attempt, binding: { ...binding, generation: 'wrong' }, receipt }),
    );
    await bridge.pump();
    assert.ok((await bridge.inspectRunner()).allocations[binding.allocation].disk);
    await request('release', { attempt, binding, receipt });
    assert.equal((await request('detail', { attempt })).status.disk, 'retained');
    await bridge.pump();
    const released = await request('detail', { attempt });
    assert.equal(released.status.disk, 'deleted');
    assert.deepEqual(released.result, delivered.result);
    const local = await bridge.inspectRunner();
    assert.equal(local.allocations[binding.allocation].disk, undefined);
    assert.equal(local.executions, 1);
  });
}

test('missing, unknown and changed placement and dead controller fail closed', async (t) => {
  const { bridge, request, selection, attempts } = await fixture(t);
  const submit = { ...selection, key: 'untouched' };
  const { target, ...missing } = submit;
  await assert.rejects(request('submit', missing));
  for (const invalid of [
    { placement: 'local' },
    { check: 'ordinary coding task' },
    { target: { ...target, id: 'macbook' } },
  ])
    await assert.rejects(request('submit', { ...submit, ...invalid }));
  await assert.rejects(request('authenticate', {}));
  await assert.rejects(request('revoke', {}));
  await request('preview', selection);
  await bridge.replaceDevice();
  await assert.rejects(request('submit', submit));
  assert.deepEqual(await attempts(), []);
  assert.equal((await bridge.inspectRunner()).executions, 0);
  await bridge.crashController();
  await assert.rejects(request('preview', selection));
  await assert.rejects(request('submit', submit));
  await assert.rejects(attempts());
});
