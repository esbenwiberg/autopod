import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { startHostedRestartObserver } from './hosted-restart-observer.js';

it.skipIf(process.platform !== 'linux')(
  'binds provider reads to the live scope and drain',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'autopod-restart-'));
    const db = createTestDb();
    const podId = 'inventory-held';
    const id = '10000000-0000-0000-0000-000000000001';
    const scope = JSON.stringify([
      'https://example.invalid',
      'subscription',
      'resource',
      'sandbox',
    ]);
    const drain = '2099-01-01T00:00:00.000Z';
    insertTestProfile(db);
    db.prepare(`INSERT INTO pods(id,profile_name,task,model,user_id,branch,status,execution_target)
    VALUES (?,'test-profile','task','model','user','fixture','review_required','sandbox')`).run(
      podId,
    );
    db.prepare(`INSERT INTO operator_disposal_intents
    (pod_id,request_key,generation,request,actor,subject,accepted_at)
    VALUES (?,'key',1,'{}','{}','{}',?)`).run(podId, drain);
    db.prepare("INSERT INTO sandbox_compute_cost VALUES (?,?,?,'{}',0)").run(
      JSON.stringify([scope, id]),
      id,
      podId,
    );
    db.prepare(
      'INSERT INTO hosted_deploy_drain(singleton,actor_user_id,expires_at) VALUES (1,?,?)',
    ).run('operator', drain);
    const evidence = { inventory: [], exact: [{ id, state: 'stopped' as const }] };
    const observeHostedRestart = vi.fn().mockResolvedValue(evidence);
    const inventory = { docker: { resources: [] }, azure: null };
    const observeInventory = vi.fn().mockResolvedValue(inventory);
    const assertIdle = vi.fn().mockReturnValue(true);
    const server = await startHostedRestartObserver(
      join(directory, 'db'),
      db,
      { executionResourceScope: scope, observeHostedRestart },
      assertIdle,
      observeInventory,
    );
    const request = { podId, generation: 1, scope, ids: [id], drain };
    const ask = (body: object) =>
      new Promise<unknown>((resolve, reject) => {
        const peer = createConnection(join(directory, '.hosted-restart', `${process.pid}.sock`));
        let raw = '';
        peer.setEncoding('utf8');
        peer.setTimeout(1500, () => peer.destroy(new Error('Observer response timed out')));
        peer.once('error', reject);
        peer.once('connect', () => peer.write(JSON.stringify(body) + '\n'));
        peer.on('data', (data) => {
          raw += data;
          if (!raw.endsWith('\n')) return;
          peer.destroy();
          try {
            resolve(JSON.parse(raw));
          } catch (error) {
            reject(error);
          }
        });
        peer.once('end', () => reject(new Error('Observer closed without a complete response')));
      });
    try {
      const bytes = db.serialize();
      await expect(ask(request)).resolves.toEqual({ version: 1, ...evidence });
      await expect(ask({ ...request, scope: 'different-scope' })).resolves.toBeNull();
      await expect(ask({ ...request, generation: 2 })).resolves.toBeNull();
      await expect(ask({ ...request, drain: '2099-01-02T00:00:00.000Z' })).resolves.toBeNull();
      expect(observeHostedRestart).toHaveBeenCalledExactlyOnceWith(
        podId,
        [id],
        expect.any(AbortSignal),
      );
      expect(db.serialize().equals(bytes)).toBe(true);

      const prior = '10000000-0000-0000-0000-000000000002';
      db.prepare("INSERT INTO sandbox_compute_cost VALUES (?,?,?,'{}',0)").run(
        JSON.stringify([scope, prior]),
        prior,
        podId,
      );
      await expect(ask(request)).resolves.toBeNull();
      expect(observeHostedRestart).toHaveBeenCalledTimes(1);
      db.prepare('DELETE FROM sandbox_compute_cost WHERE sandbox_id=?').run(prior);

      const fresh = { version: 2, pods: [podId], drain };
      await expect(ask(fresh)).resolves.toEqual({
        version: 2,
        startedAt: expect.any(Number),
        ...inventory,
      });
      await expect(ask(fresh)).resolves.toMatchObject({ version: 2 });
      expect(observeInventory).toHaveBeenCalledTimes(2);
      observeInventory.mockImplementationOnce(async () => {
        db.prepare("UPDATE hosted_deploy_drain SET expires_at='2099-01-02T00:00:00.000Z'").run();
        return inventory;
      });
      await expect(ask(fresh)).resolves.toBeNull();
      db.prepare('UPDATE hosted_deploy_drain SET expires_at=?').run(drain);

      observeHostedRestart.mockImplementationOnce(async () => {
        db.prepare('DELETE FROM hosted_deploy_drain').run();
        return evidence;
      });
      await expect(ask(request)).resolves.toBeNull();

      assertIdle.mockReturnValueOnce(true).mockReturnValueOnce(false);
      await expect(ask({ ...request, drain: '' })).resolves.toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
