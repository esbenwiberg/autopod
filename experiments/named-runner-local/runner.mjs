import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { leaseIsLive } from './clock.mjs';
import { checkedResult, validateBinding } from './job.mjs';
import { digest, exact, fixtureOutput, openStore, requireThat, transaction } from './store.mjs';

function allocationPath(root, allocation) {
  requireThat(/^[a-f0-9-]{36}$/.test(allocation), 'invalid allocation path');
  return join(root, allocation);
}

export function diskIdentity(path) {
  try {
    const stat = lstatSync(path, { bigint: true });
    requireThat(
      stat.isDirectory() &&
        stat.uid === BigInt(process.getuid()) &&
        (stat.mode & 0o777n) === 0o700n,
      'ambiguous allocation disk',
    );
    return `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// This process alone owns the child handle. A replacement runner never uses a
// recorded PID or assumes an interrupted launch failed.
export async function supervise(path, enrollment, binding, driver, clock, duration = 5000) {
  requireThat(
    enrollment.runner === binding.runner && enrollment.generation === binding.generation,
    'wrong runner identity',
  );
  requireThat(binding.launch === driver.launch, 'launch identity mismatch');
  if (binding.launch.startsWith('local-check:')) validateBinding(driver.job, binding);
  requireThat(Number.isInteger(duration) && duration >= 300 && duration <= 120000, 'invalid lease');
  const { db, root } = openStore(path);
  db.exec('PRAGMA busy_timeout = 25');
  const disk = allocationPath(root, binding.allocation);
  const update = (phase) =>
    db.prepare('UPDATE attempts SET phase = ? WHERE attempt = ?').run(phase, binding.attempt);
  try {
    const initial = transaction(db, () => {
      const row = exact(db, binding);
      requireThat(row.phase === 'reserved', 'launch already attempted or ambiguous');
      const runner = db.prepare('SELECT online FROM runners WHERE id = ?').get(row.runner);
      requireThat(runner.online, 'runner offline');
      requireThat(
        !row.cancelled && !diskIdentity(disk),
        'allocation cancelled or disk already exists',
      );
      const { boot, now } = clock();
      const lease = { boot, issued: now, until: now + duration, duration };
      db.prepare(
        "UPDATE attempts SET phase = 'armed', lease = ?, observed = ? WHERE attempt = ?",
      ).run(JSON.stringify(lease), now, row.attempt);
      return lease;
    });
    let floor = initial.issued;
    let guest;
    let stopped = false;
    let stopping = false;
    let failure;
    let sealing;
    function live(record) {
      const row = exact(db, binding);
      if (!['armed', 'running'].includes(row.phase)) return false;
      let sample;
      try {
        sample = clock();
      } catch {
        /* Fail closed below. */
      }
      const lease = JSON.parse(row.lease);
      if (row.cancelled || !sample || !leaseIsLive(lease, sample, floor)) {
        return false;
      }
      floor = sample.now;
      if (record) {
        db.prepare('UPDATE attempts SET observed = ? WHERE attempt = ?').run(floor, row.attempt);
      }
      return true;
    }
    async function journal(work) {
      for (;;) {
        let entered = false;
        try {
          return transaction(db, () => {
            entered = true;
            return work();
          });
        } catch (error) {
          if (entered || error.errcode !== 5) throw error;
          await delay(25);
        }
      }
    }

    try {
      mkdirSync(disk, { mode: 0o700 });
      const diskId = diskIdentity(disk);
      db.prepare('UPDATE attempts SET disk = ? WHERE attempt = ?').run(diskId, binding.attempt);
      await driver.prepare(disk, binding);
      // Keep the launch decision fenced against concurrent cancellation,
      // renewal and re-enrollment. The arm record is already durable.
      await journal(() => {
        if (!live(true)) return;
        requireThat(diskIdentity(disk) === diskId, 'allocation disk identity changed');
        guest = driver.start(disk);
        update('running');
      });
      if (!guest) return;
      guest.closed.then(() => {
        stopped = true;
      });
      sealing = guest.result.then(
        async (bytes) => {
          try {
            if (driver.job) checkedResult(bytes, driver.job, binding);
            else if (bytes !== fixtureOutput) return;
            await journal(() => {
              if (stopping || !live(true)) return;
              db.prepare(
                'UPDATE attempts SET seal = ?, result = ? WHERE attempt = ? AND seal IS NULL',
              ).run(
                JSON.stringify({ length: Buffer.byteLength(bytes), digest: digest(bytes) }),
                bytes,
                binding.attempt,
              );
            });
          } catch (error) {
            failure = error;
          }
        },
        (error) => {
          failure = error;
        },
      );

      while (!stopped && !stopping) {
        try {
          stopping = Boolean(failure) || !transaction(db, () => live(false), { readOnly: true });
          if (!stopping) {
            // Publish the runner's observed clock floor when the writer is
            // available. A held controller transaction cannot extend a lease.
            try {
              db.prepare('UPDATE attempts SET observed = ? WHERE attempt = ?').run(
                floor,
                binding.attempt,
              );
            } catch (error) {
              if (error.errcode !== 5) throw error;
            }
          }
        } catch {
          stopping = true;
        }
        if (!stopping) await delay(25);
      }
    } finally {
      if (guest) {
        if (!stopped) {
          stopping = true;
          guest.stop();
        }
        await guest.closed;
        await sealing;
      }
      await journal(() => {
        const current = db
          .prepare('SELECT generation FROM runners WHERE id = ?')
          .get(binding.runner);
        update(current?.generation === binding.generation ? 'stopped' : 'retired');
      });
    }
    if (failure) throw failure;
  } finally {
    db.close();
  }
}

export function exportResult(path, enrollment, binding) {
  requireThat(
    enrollment.runner === binding.runner && enrollment.generation === binding.generation,
    'wrong runner identity',
  );
  const { db } = openStore(path);
  try {
    return transaction(db, () => {
      const row = exact(db, binding);
      requireThat(row.seal && !row.released && !row.cancelled, 'sealed result unavailable');
      return row.result;
    });
  } finally {
    db.close();
  }
}

export function removeReleased(path, enrollment, binding, checkpoints = {}) {
  requireThat(
    enrollment.runner === binding.runner && enrollment.generation === binding.generation,
    'wrong runner identity',
  );
  const { db, root } = openStore(path);
  try {
    const disk = allocationPath(root, binding.allocation);
    transaction(db, () => {
      const row = exact(db, binding);
      requireThat(
        row.released && ['stopped', 'deleting'].includes(row.phase),
        'exact release and observed stop required',
      );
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
      const parent = openSync(root, 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
      db.prepare("UPDATE attempts SET phase = 'deleted' WHERE attempt = ?").run(row.attempt);
      return { deleted: true };
    });
  } finally {
    db.close();
  }
}
