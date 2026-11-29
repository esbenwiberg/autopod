import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { leaseIsLive } from './clock.mjs';
import { digest, exact, fixtureOutput, openStore, requireThat, transaction } from './store.mjs';

function allocationPath(root, allocation) {
  requireThat(/^[a-f0-9-]{36}$/.test(allocation), 'invalid allocation path');
  return join(root, allocation);
}

function diskIdentity(path) {
  try {
    const stat = lstatSync(path, { bigint: true });
    requireThat(stat.isDirectory() && stat.uid === BigInt(process.getuid()) &&
      (stat.mode & 0o777n) === 0o700n, 'ambiguous allocation disk');
    return `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// This process alone owns the child handle. A replacement runner never uses a
// recorded PID or assumes an interrupted launch failed.
export async function supervise(path, enrollment, binding, driver, clock, duration = 5000) {
  requireThat(enrollment.runner === binding.runner && enrollment.generation === binding.generation,
    'wrong runner identity');
  requireThat(binding.launch === driver.launch, 'launch identity mismatch');
  requireThat(Number.isInteger(duration) && duration >= 300 && duration <= 120000, 'invalid lease');
  const { db, root } = openStore(path);
  db.exec('PRAGMA busy_timeout = 75');
  const disk = allocationPath(root, binding.allocation);
  const update = (phase) => db.prepare('UPDATE attempts SET phase = ? WHERE attempt = ?')
    .run(phase, binding.attempt);
  try {
    const initial = transaction(db, () => {
      const row = exact(db, binding);
      requireThat(row.phase === 'reserved', 'launch already attempted or ambiguous');
      const runner = db.prepare('SELECT online FROM runners WHERE id = ?').get(row.runner);
      requireThat(runner.online, 'runner offline');
      requireThat(!row.cancelled && !diskIdentity(disk), 'allocation cancelled or disk already exists');
      const { boot, now } = clock();
      const lease = { boot, issued: now, until: now + duration, duration };
      db.prepare("UPDATE attempts SET phase = 'armed', lease = ?, observed = ? WHERE attempt = ?")
        .run(JSON.stringify(lease), now, row.attempt);
      return lease;
    });
    let floor = initial.issued;
    let guest;
    let stopped = false;
    let stopping = false;
    let failure;
    function live() {
      const row = exact(db, binding);
      const sample = clock();
      const lease = JSON.parse(row.lease);
      if (row.cancelled || !leaseIsLive(lease, sample, floor)) return false;
      floor = sample.now;
      db.prepare('UPDATE attempts SET observed = ? WHERE attempt = ?').run(floor, row.attempt);
      return true;
    }

    try {
      mkdirSync(disk, { mode: 0o700 });
      const diskId = diskIdentity(disk);
      db.prepare('UPDATE attempts SET disk = ? WHERE attempt = ?').run(diskId, binding.attempt);
      await driver.prepare(disk);
      // Keep the launch decision fenced against concurrent cancellation,
      // renewal and re-enrollment. The arm record is already durable.
      transaction(db, () => {
        if (!live()) return;
        requireThat(diskIdentity(disk) === diskId, 'allocation disk identity changed');
        guest = driver.start(disk);
        update('running');
      });
      if (!guest) return;
      guest.closed.then(() => { stopped = true; });
      guest.result.then((bytes) => {
        if (bytes !== fixtureOutput) return;
        try {
          transaction(db, () => {
            if (stopping || !live()) return;
            db.prepare('UPDATE attempts SET seal = ? WHERE attempt = ? AND seal IS NULL')
              .run(JSON.stringify({ length: Buffer.byteLength(bytes), digest: digest(bytes) }),
                binding.attempt);
          });
        } catch (error) {
          failure = error;
        }
      }, (error) => { failure = error; });

      while (!stopped && !stopping) {
        try {
          stopping = Boolean(failure) || !transaction(db, live);
        } catch {
          stopping = true;
        }
        if (!stopping) await delay(25);
      }
    } finally {
      if (guest) {
        if (!stopped) {
          // Losing the journal must still trigger stop. Only observed child
          // exit permits the stopped transition.
          try { update('stopping'); } finally { guest.stop(); }
        }
        await guest.closed;
      }
      transaction(db, () => {
        const current = db.prepare('SELECT generation FROM runners WHERE id = ?').get(binding.runner);
        update(current?.generation === binding.generation ? 'stopped' : 'retired');
      });
    }
    if (failure) throw failure;
  } finally {
    db.close();
  }
}

export function removeReleased(path, enrollment, binding, checkpoints = {}) {
  requireThat(enrollment.runner === binding.runner && enrollment.generation === binding.generation,
    'wrong runner identity');
  const { db, root } = openStore(path);
  try {
    const disk = allocationPath(root, binding.allocation);
    transaction(db, () => {
      const row = exact(db, binding);
      requireThat(row.released && ['stopped', 'deleting'].includes(row.phase),
        'exact release and observed stop required');
      db.prepare("UPDATE attempts SET phase = 'deleting' WHERE attempt = ?").run(row.attempt);
    });
    checkpoints.afterIntent?.();
    return transaction(db, () => {
      const row = exact(db, binding);
      requireThat(row.phase === 'deleting' && row.released, 'delete intent missing');
      const current = diskIdentity(disk);
      requireThat(!current || current === row.disk, 'allocation disk identity changed');
      if (current) rmSync(disk, { recursive: true });
      checkpoints.afterRemoval?.();
      requireThat(!diskIdentity(disk), 'allocation disk still present');
      db.prepare("UPDATE attempts SET phase = 'deleted' WHERE attempt = ?").run(row.attempt);
      return { deleted: true };
    });
  } finally {
    db.close();
  }
}
