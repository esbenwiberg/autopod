import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openTestDiskDatabase } from '../test-utils/disk-database.js';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { createOperatorDisposal } from './operator-disposal.js';
import { createPodRepository } from './pod-repository.js';

// Snapshot the actual ledger while authenticated probes are in flight, not a reconstruction
// of what admission ought to have persisted. Recovery sees only this interrupted disk image.
it('pages past live executions, resumes only interrupted reads, and ignores later or unfenced work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'disposal-startup-'));
  const disk = join(root, 'interrupted.db');
  const db = createTestDb();
  const actor = { type: 'human', userId: 'operator' } as const;
  const verifier = { type: 'human', userId: 'second-operator' } as const;
  const scope = JSON.stringify(['endpoint', 'subscription', 'group', 'sandbox-group']);
  const pod = (i: number) => `startup-${i}`;
  const sid = (i: number) => `98569aa8-8588-4254-8cc4-${i.toString(16).padStart(12, '0')}`;
  const input = { requestKey: 'kill', expectedGeneration: 1, intent: 'kill' } as const;
  const blocked = Promise.withResolvers<boolean>();
  const pending: Promise<unknown>[] = [];
  try {
    insertTestProfile(db);
    const pods = createPodRepository(db);
    const read = vi.fn(async (_id: string) => blocked.promise);
    const before = createOperatorDisposal({
      pods,
      isSandboxIdle: () => true,
      sandbox: () => ({
        executionResourceScope: scope,
        observeSandboxDisposalAbsence: read,
        listSandboxDisposalInventory: async () => [],
      }),
    });
    for (let i = 0; i < 24; i++) {
      const id = pod(i);
      pods.insert({
        id,
        profileName: 'test-profile',
        task: 'fixture',
        status: 'running',
        branch: id,
        model: 'fixture',
        runtime: 'codex',
        executionTarget: 'sandbox',
        userId: actor.userId,
        maxValidationAttempts: 1,
        skipValidation: false,
        outputMode: 'pr',
      });
      db.prepare('UPDATE pods SET container_id=? WHERE id=?').run(sid(i), id);
      db.prepare(
        'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
      ).run(JSON.stringify([scope, sid(i)]), sid(i), id, '{}');
      if (i === 22) continue; // no fence
      before.submit(id, input, actor);
      if (i === 21) continue; // fence without an authenticated observation
      if (i === 23) {
        read.mockResolvedValueOnce(false);
        expect(
          (await before.observeExecution(id, 'kill', verifier)).executionClosure,
        ).toBeUndefined(); // finished, not interrupted
      } else pending.push(before.observeExecution(id, 'kill', verifier));
    }
    expect(read).toHaveBeenCalledTimes(22);
    await db.backup(disk);
    const reopened = openTestDiskDatabase(disk);
    try {
      const repo = createPodRepository(reopened);
      // 17..20 are now active, stale, superseded, or have changed resource history.
      reopened.prepare('UPDATE pods SET lifecycle_generation=2 WHERE id=?').run(pod(18));
      repo.operatorDisposals!.accept(
        pod(19),
        { ...input, requestKey: 'delete', intent: 'delete', acknowledgeDataLoss: true },
        actor,
      );
      reopened
        .prepare(
          'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
        )
        .run(JSON.stringify([scope, sid(50)]), sid(50), pod(20), '{}');
      const probe = vi.fn(async (id: string) => id === sid(16));
      const restarted = createOperatorDisposal({
        pods: repo,
        isSandboxIdle: (id) => id !== pod(17),
        sandbox: () => ({
          executionResourceScope: scope,
          observeSandboxDisposalAbsence: probe,
          listSandboxDisposalInventory: async () => [],
        }),
      });
      await Promise.all([
        restarted.resumeInterruptedDisposalVerifications(),
        restarted.resumeInterruptedDisposalVerifications(),
      ]);
      expect(probe.mock.calls).toEqual(Array.from({ length: 17 }, (_, i) => [sid(i)]));
      for (let i = 0; i < 24; i++)
        if (i !== 16)
          expect(repo.operatorDisposals!.receipt(pod(i))?.executionClosure).toBeUndefined();
      const record = reopened
        .prepare(
          "SELECT sequence,evidence FROM operator_disposal_events WHERE pod_id=? AND request_key='kill' AND kind='verification-requested-v1'",
        )
        .get(pod(16)) as { sequence: number; evidence: string };
      expect(JSON.parse(record.evidence)).toMatchObject({
        operation: 'azure-execution',
        requestedBy: verifier,
        scope,
        resourceIds: [sid(16)],
        bindingHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(repo.operatorDisposals!.receipt(pod(16))).toMatchObject({
        state: 'cleanup_pending',
        actor,
        executionClosure: {
          sandboxIds: [sid(16)],
          observedBy: { type: 'daemon-recovery', authoritySequence: record.sequence },
        },
      });
      expect(repo.getOrThrow(pod(16)).status).toBe('running');
      expect(() => repo.operatorDisposals!.assertAvailable(pod(16))).toThrow(/disposal/);
    } finally {
      reopened.close();
    }
  } finally {
    blocked.resolve(false);
    await Promise.all(pending);
    db.close();
    await rm(root, { force: true, recursive: true });
  }
});
