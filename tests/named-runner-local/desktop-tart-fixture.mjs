import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { decodeFrame, jobLaunch, jobSpec } from '../../experiments/named-runner-local/job.mjs';
import { supervise } from '../../experiments/named-runner-local/runner.mjs';
import { startDesktopStaging } from '../../experiments/named-runner-local/staging-desktop-bridge.mjs';
import { connectStaging } from '../../experiments/named-runner-local/staging-ipc.mjs';
import { baseline } from '../../experiments/named-runner-local/staging-state.mjs';
import { digest, openStore } from '../../experiments/named-runner-local/store.mjs';

export async function desktopTartFixture(root, { invalidFrame = false, auto = false } = {}) {
  let bridge;
  const runs = [];
  const disks = new Set();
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
        assert.ok(disks.has(path));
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
              disks.add(path);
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
    bridge = await startDesktopStaging(root, { real, auto });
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
    path: bridge.path,
    async close() {
      await bridge.close();
      await Promise.allSettled(runs);
    },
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
      const { db } = openStore(join(root, 'runner', attempt));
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

// Used by the native Swift tests with the same controller and injected Tart boundary.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = mkdtempSync(join(realpathSync('/tmp'), 'apnr-ui-'));
  const desktop = await desktopTartFixture(root, { auto: true });
  const close = async () => {
    await desktop.close();
    rmSync(root, { recursive: true, force: true });
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  console.log(JSON.stringify({ path: desktop.path }));
}
