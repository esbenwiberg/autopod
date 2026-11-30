import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { diskError } from '../../experiments/named-runner-local/desktop-tart-adapter.mjs';
import { decodeFrame, jobLaunch, jobSpec } from '../../experiments/named-runner-local/job.mjs';
import { supervise } from '../../experiments/named-runner-local/runner.mjs';
import { startDesktopStaging } from '../../experiments/named-runner-local/staging-desktop-bridge.mjs';
import { connectStaging } from '../../experiments/named-runner-local/staging-ipc.mjs';
import { baseline } from '../../experiments/named-runner-local/staging-state.mjs';
import { digest, openStore } from '../../experiments/named-runner-local/store.mjs';
import { scratch } from './job-fixture.mjs';

async function fixture(t, { invalidFrame = false } = {}) {
  let bridge;
  const runs = [];
  const root = scratch(t, async () => {
    await bridge?.close();
    await Promise.allSettled(runs);
  });
  const job = jobSpec({
    runner: 'macbook',
    sha: baseline,
    sourceDigest: digest('test source'),
    recipe: digest('test recipe'),
  });
  const clock = () => ({ boot: 'test-boot', now: Math.floor(performance.now()) });
  const neighbor = join(root, 'unrelated');
  mkdirSync(neighbor);
  let free = 24n * 1024n ** 3n;
  let drop;
  let bytes;
  let disk;
  let observations = true;
  let booted = 0;
  const real = {
    job,
    afterCommit(op) {
      if (op !== drop) return false;
      drop = undefined;
      return true;
    },
    native: {
      availableBytes: () => free,
      clock,
      observeStopped(path) {
        assert.equal(path, disk);
        assert.ok(observations && existsSync(join(path, 'disk.img')));
      },
      start(state, enrollment, binding) {
        assert.equal(binding.deviceId, selection.target.id);
        assert.equal(binding.generation, selection.target.generation);
        assert.equal(binding.launch, jobLaunch(job));
        const key = randomBytes(32);
        const run = supervise(
          state,
          enrollment,
          binding,
          {
            job,
            launch: jobLaunch(job),
            prepare(path, grant) {
              assert.deepEqual(grant, binding);
              disk = path;
              writeFileSync(join(path, 'disk.img'), 'retained Tart disk placeholder');
            },
            start() {
              booted++;
              const transcript = (base64) => ({ base64, truncated: false });
              bytes = JSON.stringify({
                job,
                binding: invalidFrame ? { ...binding, deviceId: randomUUID() } : binding,
                exit: 17,
                stdout: transcript(Buffer.alloc(1024, 97).toString('base64')),
                stderr: transcript(Buffer.alloc(1024, 98).toString('base64')),
              });
              const mac = createHmac('sha256', key).update(bytes).digest('hex');
              const line = `APNR_CHECK ${mac} ${Buffer.from(bytes).toString('base64')}`;
              let stop;
              const closed = new Promise((resolve) => {
                stop = resolve;
              });
              const result = Promise.resolve().then(() => decodeFrame(line, key, job, binding));
              void delay(120).then(stop);
              return { result, closed, stop };
            },
          },
          clock,
          3000,
        );
        runs.push(run);
        return run;
      },
    },
  };
  const reopen = async () => {
    await bridge?.close();
    bridge = await startDesktopStaging(root, { real, auto: false });
  };
  await reopen();
  const request = async (op, fields = {}) => {
    const client = await connectStaging(bridge.path);
    try {
      return await client.request({ op, ...fields });
    } finally {
      await client.close();
    }
  };
  const {
    device: { id, generation },
    mode,
  } = await request('device');
  assert.equal(mode, 'real');
  const selection = { placement: 'named-runner', check: job.command, target: { id, generation } };
  const draft = { ...selection, key: 'preview-then-run' };
  return {
    job,
    request,
    draft,
    selection,
    reopen,
    neighbor,
    lowDisk: () => {
      free--;
    },
    restoreDisk: () => {
      free = 24n * 1024n ** 3n;
    },
    drop: (op) => {
      drop = op;
    },
    unableToObserve: () => {
      observations = false;
    },
    canObserve: () => {
      observations = true;
    },
    pump: () => bridge.pump(),
    dropSubmit: () => bridge.dropNextSubmitReply(),
    finish: () => Promise.allSettled(runs),
    get disk() {
      return disk;
    },
    get bytes() {
      return bytes;
    },
    get starts() {
      return booted;
    },
    interruptedAfterSeal(attempt) {
      const { db } = openStore(join(root, 'runner'));
      try {
        const row = db.prepare('SELECT phase, seal FROM attempts WHERE attempt = ?').get(attempt);
        assert.ok(row.phase === 'stopped' && row.seal);
        // Model termination after the seal commit and before the supervisor's stop commit.
        db.prepare("UPDATE attempts SET phase = 'running', lease = ? WHERE attempt = ?").run(
          JSON.stringify({ boot: 'previous-test-boot', until: 3000 }),
          attempt,
        );
      } finally {
        db.close();
      }
    },
  };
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
  await assert.rejects(f.pump(), /allocation identity mismatch/);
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
