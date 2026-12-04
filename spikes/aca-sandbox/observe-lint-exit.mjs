// Local fixture observer only. No transport, launch, stop, or retry capability.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import {
  sandboxGoalProcess,
  sandboxGoalRoot,
  sandboxProcessExit,
} from '../../packages/daemon/src/containers/sandbox-goal-process.ts';

export const fixtureId = 'offline-lint-fixture-v1';
export const maxReceiptBytes = 1024; // Includes JSON + base64 for 512 bytes of output.

function readPrivate(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o600) {
      throw new Error('not a private file');
    }
    const buffer = Buffer.alloc(maxReceiptBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size > maxReceiptBytes) throw new Error('receipt too large');
    return buffer.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}

export function observeFixtureExit(execId) {
  try {
    const identity = sandboxGoalProcess(fixtureId, execId);
    const root = sandboxGoalRoot(identity);
    const assertOwner = () => {
      // /run is trusted in the disposable guest. The directory and manifest
      // stand in for the exact resource + durable dispatch join of a real run.
      const stat = lstatSync(root);
      if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o700) {
        throw new Error('not a private directory');
      }
      const binding = readPrivate(join(root, 'dispatched.json')).toString('utf8');
      if (binding !== JSON.stringify(identity)) throw new Error('dispatch changed');
      return `${stat.dev}:${stat.ino}`;
    };
    const owner = assertOwner();
    const raw = readPrivate(identity.pidPath);
    if (assertOwner() !== owner) throw new Error('receipt owner changed');
    const state = JSON.parse(raw.toString('utf8'));
    const exitCode = sandboxProcessExit(identity, state, true);
    // Report only a normal, started-child exit; a signal or a supervised stop
    // is not a lint verdict. This fixture has no external cancel/stop writer.
    if (exitCode !== null && state.timedOut === false && state.exitCode >= 0) {
      return {
        kind: 'exited',
        exitCode,
        receiptSha256: createHash('sha256').update(raw).digest('hex'),
      };
    }
  } catch {
    // Missing, unreadable, malformed, oversized, or rebound is not non-start.
  }
  return { kind: 'unknown' };
}
