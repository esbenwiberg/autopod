import { mkdirSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { jobSpec, validateBinding } from './job.mjs';
import { diskIdentity, exportResult, removeReleased } from './runner.mjs';
import { baseline } from './staging-state.mjs';
import { exact, openStore, privateRoot, requireThat, transaction } from './store.mjs';

const minimum = 24n * 1024n ** 3n;
export const diskError =
  'Free at least 24 GiB on the preview volume, then try again. Existing disks were kept.';
export const availableBytes = (root) => {
  const stat = statfsSync(root, { bigint: true });
  return stat.bavail * stat.bsize;
};

// Inject the host probes and native supervisor handoff. Custody stays here.
export function desktopTartAdapter(path, job, native) {
  requireThat(
    job.sha === baseline &&
      job.runner === 'macbook' &&
      job.recipe &&
      JSON.stringify(job) === JSON.stringify(jobSpec(job)),
    'unexpected real preview job',
  );
  const root = privateRoot(path);
  const pending = new Map();
  const failed = new Set();
  const custody = (binding) => join(root, binding.attempt);
  const journal = (binding, work) => {
    const { db } = openStore(custody(binding));
    try {
      return transaction(db, () => work(db));
    } finally {
      db.close();
    }
  };
  const read = (binding) => journal(binding, (db) => exact(db, binding, { allowDeleted: true }));
  const enroll = ({ runner, generation }) => ({ runner, generation });
  const disk = (binding) => join(custody(binding), binding.allocation);
  const stopped = async (binding, row) => {
    requireThat(
      row.disk && diskIdentity(disk(binding)) === row.disk,
      'allocation disk identity changed',
    );
    await native.observeStopped(disk(binding));
    requireThat(
      diskIdentity(disk(binding)) === row.disk,
      'allocation disk changed during stop observation',
    );
  };
  function preflight() {
    if (native.availableBytes() < minimum) return diskError;
    return null;
  }
  return {
    preflight,
    async execute(client, assignment, target, status) {
      const { binding, job: assigned } = assignment;
      validateBinding(job, binding);
      requireThat(
        JSON.stringify(assigned) === JSON.stringify(job) &&
          binding.deviceId === target.id &&
          binding.generation === target.generation &&
          Object.entries(status.binding).every(([key, value]) => binding[key] === value),
        'Desktop assignment changed',
      );
      if (!status.startUnresolved && status.disk === 'none') {
        requireThat(!preflight(), diskError);
        const grant = await client.request({ op: 'start', binding });
        requireThat(grant.granted === true && client.connected, 'live start grant required');
        requireThat(!preflight(), diskError);
        // Each attempt keeps its own supervisor journal and disk. The
        // controller serializes execution while older received disks remain.
        mkdirSync(custody(binding), { mode: 0o700 });
        journal(binding, (db) => {
          db.prepare('INSERT INTO runners VALUES (?, ?, 1)').run(
            binding.runner,
            binding.generation,
          );
          db.prepare(`
            INSERT INTO attempts(attempt, allocation, runner, generation, input, launch, phase)
            VALUES (?, ?, ?, ?, ?, ?, 'reserved')
          `).run(
            binding.attempt,
            binding.allocation,
            binding.runner,
            binding.generation,
            binding.input,
            binding.launch,
          );
          db.prepare('INSERT INTO desktop_grants VALUES (?, ?)').run(
            binding.attempt,
            binding.deviceId,
          );
        });
        const run = Promise.resolve().then(() => {
          requireThat(client.connected, 'live start grant required');
          return native.start(custody(binding), enroll(binding), binding);
        });
        pending.set(binding.attempt, run);
        void run
          .catch(() => failed.add(binding.attempt))
          .finally(() => pending.delete(binding.attempt));
        return;
      }
      if (pending.has(binding.attempt)) return;
      const row = read(binding);
      // If the supervisor died after sealing, a new controller can only adopt
      // the result after the bounded lease and a fresh exact Tart stop check.
      let recoverable = false;
      if (row.phase === 'running' && row.seal) {
        const lease = JSON.parse(row.lease);
        const sample = native.clock();
        recoverable = sample.boot !== lease.boot || sample.now >= lease.until;
      }
      if (row.phase !== 'stopped' && !recoverable) return;
      try {
        await stopped(binding, row);
      } catch {
        failed.add(binding.attempt);
        return;
      }
      if (recoverable) {
        journal(binding, (db) => {
          const current = exact(db, binding);
          requireThat(
            ['running', 'stopped'].includes(current.phase) && current.seal === row.seal,
            'recovery evidence changed',
          );
          db.prepare("UPDATE attempts SET phase = 'stopped' WHERE attempt = ?").run(
            binding.attempt,
          );
        });
      }
      failed.delete(binding.attempt);
      await client.request({ op: 'stopped', binding });
      if (!row.seal) return;
      const bytes = exportResult(custody(binding), enroll(binding), binding);
      return client.request({ op: 'result', binding, bytes });
    },
    describe(binding, status) {
      if (status.status === 'queued') return preflight();
      if (!binding || status.receipt) return null;
      if (pending.has(binding.attempt)) return null;
      let row;
      try {
        row = read(binding);
      } catch {
        return 'Start could not be confirmed. The allocation will not be restarted.';
      }
      if (row.phase === 'stopped' && row.seal && !failed.has(binding.attempt)) return null;
      if (row.phase === 'stopped' || failed.has(binding.attempt)) {
        return 'The VM produced no verified result. Any allocation is kept for recovery.';
      }
      return 'Start or stop is unconfirmed. Keep the allocation for recovery.';
    },
    async release(client, binding, receipt) {
      validateBinding(job, binding);
      const status = await client.request({ op: 'release-status', binding, receipt });
      requireThat(status.released && receipt === binding.allocation, 'exact release required');
      const row = read(binding);
      if (row.phase !== 'deleted') {
        if (row.phase !== 'deleting' || diskIdentity(disk(binding))) await stopped(binding, row);
        journal(binding, (db) => {
          const current = exact(db, binding);
          requireThat(
            current.seal && ['stopped', 'deleting'].includes(current.phase),
            'verified stopped result required',
          );
          db.prepare('UPDATE attempts SET released = 1 WHERE attempt = ?').run(binding.attempt);
        });
        removeReleased(custody(binding), enroll(binding), binding);
      }
      return client.request({ op: 'deleted', binding, receipt });
    },
  };
}
