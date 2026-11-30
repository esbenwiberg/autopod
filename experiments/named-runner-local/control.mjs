import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { hostClock, leaseIsLive } from './clock.mjs';
import {
  admission,
  bodyLimit,
  digest,
  exact,
  openStore,
  requireThat,
  transaction,
} from './store.mjs';

function operation(db, request, launch, clock, job) {
  if (['enroll', 'online', 'claim'].includes(request.op))
    return admission(db, request, launch, job);

  const row = exact(db, request.binding ?? {}, { allowDeleted: request.op === 'status' });
  const receipt = db
    .prepare('SELECT receipt, digest, state FROM imports WHERE attempt = ?')
    .get(row.attempt);
  switch (request.op) {
    case 'status':
      return {
        phase: row.phase,
        cancelled: Boolean(row.cancelled),
        seal: JSON.parse(row.seal),
        released: Boolean(row.released),
        receipt,
      };
    case 'renew': {
      requireThat(!row.cancelled && ['armed', 'running'].includes(row.phase), 'lease inactive');
      const lease = JSON.parse(row.lease);
      let sample;
      try {
        sample = clock();
      } catch {
        /* Fail closed below. */
      }
      if (!sample || !leaseIsLive(lease, sample, row.observed)) {
        db.prepare("UPDATE attempts SET phase = 'stopping' WHERE attempt = ?").run(row.attempt);
        return { rejected: 'lease expired or clock uncertain' };
      }
      db.prepare('UPDATE attempts SET lease = ? WHERE attempt = ?').run(
        JSON.stringify({ ...lease, issued: sample.now, until: sample.now + lease.duration }),
        row.attempt,
      );
      return { renewed: true };
    }
    case 'accept': {
      const seal = JSON.parse(row.seal);
      requireThat(seal && typeof request.bytes === 'string', 'sealed result required');
      const bytes = Buffer.from(request.bytes, 'utf8');
      requireThat(bytes.length === seal.length && digest(bytes) === seal.digest, 'result mismatch');
      if (receipt) return receipt;
      requireThat(!row.cancelled && !row.released, 'allocation cancelled or released');
      const result = { receipt: row.allocation, digest: seal.digest, state: 'pending' };
      db.prepare('INSERT INTO imports VALUES (?, ?, ?, ?, ?)').run(
        row.attempt,
        result.receipt,
        result.digest,
        request.bytes,
        result.state,
      );
      return result;
    }
    case 'cancel':
      if (receipt) return { cancelled: false, receipt };
      db.prepare(`
        UPDATE attempts SET cancelled = 1,
          phase = CASE WHEN phase = 'reserved' THEN 'stopped' ELSE phase END
        WHERE attempt = ?
      `).run(row.attempt);
      return { cancelled: true };
    case 'release':
      requireThat(receipt || row.cancelled, 'release requires a receipt or cancellation');
      requireThat(row.phase === 'stopped' || row.phase === 'deleting', 'guest stop unconfirmed');
      db.prepare('UPDATE attempts SET released = 1 WHERE attempt = ?').run(row.attempt);
      return { released: true };
    default:
      throw new Error('unknown operation');
  }
}

// Each controller incarnation publishes its own endpoint. A crash cannot leave
// a stale pathname that needs to be unlinked to start a replacement.
export async function listen(
  root,
  launch,
  { clock = hostClock(), afterOperation = () => {}, job } = {},
) {
  const { db } = openStore(root);
  const endpoint = mkdtempSync(join(root, 'rpc-'));
  chmodSync(endpoint, 0o700);
  const path = join(endpoint, 'socket');
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let size = 0;
    const chunks = [];
    const deadline = setTimeout(() => socket.destroy(), 2000);
    socket.once('close', () => clearTimeout(deadline));
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      size += chunk.length;
      if (size > bodyLimit) socket.destroy();
      else chunks.push(chunk);
    });
    socket.on('end', () => {
      if (socket.destroyed) return;
      let reply;
      let request;
      try {
        request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = transaction(db, () => operation(db, request, launch, clock, job), {
          readOnly: request.op === 'status',
        });
        reply = result.rejected ? { error: result.rejected } : { ok: result };
      } catch (error) {
        reply = { error: error.message };
      }
      afterOperation(request, reply);
      socket.end(JSON.stringify(reply));
    });
  });
  server.maxConnections = 16;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    chmodSync(path, 0o600);
  } catch (error) {
    db.close();
    rmSync(endpoint, { recursive: true });
    throw error;
  }
  return {
    path,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      db.close();
      rmSync(endpoint, { recursive: true });
    },
  };
}

export function rpc(path, request) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const chunks = [];
    socket.setTimeout(7000, () => socket.destroy(new Error('controller response timed out')));
    socket.on('connect', () => socket.end(JSON.stringify(request)));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      try {
        const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.ok);
      } catch (error) {
        reject(error);
      }
    });
  });
}
