import { describe, expect, it, vi } from 'vitest';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { sandboxRecoveryFixture } from '../test-utils/sandbox-recovery-helpers.js';
import { createSandboxRecovery } from './sandbox-recovery.js';

const sandboxId = '11111111-2222-4333-8444-555555555555';
const key = 'legacy-delete';

function fixture(initialState: 'stopped' | 'absent' = 'stopped', withFence = true) {
  const f = sandboxRecoveryFixture(false, false, sandboxId);
  const podId = f.pod().id;
  f.db
    .prepare(
      "UPDATE pods SET status='paused',pause_reason='manual',agent_mode='interactive',output_target='none' WHERE id=?",
    )
    .run(podId);
  const generation = f.pod().lifecycleGeneration;
  const scope = f.cm.executionResourceScope;
  const store = f.podRepo.operatorDisposals;
  if (!store) throw new Error('Missing fixture disposal journal');
  f.db
    .prepare(
      'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
    )
    .run(JSON.stringify([scope, sandboxId]), sandboxId, podId, '{}');
  if (withFence) {
    store.accept(
      podId,
      {
        intent: 'delete',
        requestKey: key,
        expectedGeneration: generation,
        acknowledgeDataLoss: true,
      },
      f.actor,
    );
    if (initialState === 'absent') {
      store.event(podId, key, 'sandbox-execution-closed', {
        proof: 'azure-sandboxes-absent',
        observedAt: new Date().toISOString(),
        observedBy: f.actor,
        scope,
        sandboxIds: [sandboxId],
      });
    }
  }
  let state: 'stopped' | 'absent' | 'unknown' = initialState;
  let providerOwner = podId;
  const cm = {
    ...f.cm,
    observeSandboxDisposalSet: vi.fn<NonNullable<ContainerManager['observeSandboxDisposalSet']>>(
      async () => ({
        exact: [{ id: sandboxId, state }],
        inventory:
          state === 'absent'
            ? []
            : [
                {
                  id: sandboxId,
                  owner: providerOwner,
                  managedBy: 'autopod',
                  state: state === 'stopped' ? 'Stopped' : null,
                },
              ],
      }),
    ),
    dispatchSandboxDisposalDelete: vi.fn<
      NonNullable<ContainerManager['dispatchSandboxDisposalDelete']>
    >(async (_id, validate, admit) => {
      await validate();
      admit();
      state = 'absent';
    }),
  } satisfies ContainerManager;
  const deps = { ...f.deps, getContainerManager: () => cm };
  return {
    ...f,
    cm,
    deps,
    podId,
    store,
    recovery: createSandboxRecovery(deps),
    setAzureState(value: typeof state) {
      state = value;
    },
    setProviderOwner(value: string) {
      providerOwner = value;
    },
  };
}

describe('Recovery can finish a recorded Delete for a paused Azure workspace', () => {
  it('reveals only the discard path, deletes the verified exact sandbox, and archives without touching local source or history', async () => {
    const f = fixture();
    const before = f.pod();
    const snapshot = await f.recovery.inspect(f.podId);
    expect(snapshot.resources[0]).toMatchObject({ providerState: 'stopped', abandonBlocked: null });
    expect(snapshot.resources[0]?.startBlocked).toBeTruthy();
    expect(f.cm.dispatchSandboxDisposalDelete).not.toHaveBeenCalled();
    expect(f.pod().fleetArchivedAt).toBeNull();
    const response = await f.recovery.submit(f.podId, f.input, f.actor);
    expect(response).toMatchObject({ podDeleted: false, podArchived: true, cleanupError: null });
    expect(f.pod()).toMatchObject({
      status: 'paused',
      worktreePath: before.worktreePath,
      lifecycleGeneration: before.lifecycleGeneration,
    });
    expect(f.pod().fleetArchivedAt).toBeTruthy();
    expect(f.podRepo.list({ archive: 'exclude' }).some((pod) => pod.id === f.podId)).toBe(false);
    expect(f.store.receipt(f.podId, key)).toMatchObject({
      state: 'sandbox_deleted',
      executionClosure: { proof: 'azure-sandboxes-absent', sandboxIds: [sandboxId] },
    });
    expect(f.cm.dispatchSandboxDisposalDelete).toHaveBeenCalledExactlyOnceWith(
      sandboxId,
      expect.any(Function),
      expect.any(Function),
    );
    expect(f.cm.start).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
    expect(f.deleteSession).not.toHaveBeenCalled();
    expect(() => f.podRepo.deletionOwnership?.assertTaskAvailable(f.podId)).toThrow(
      'Operator disposal fences',
    );
    expect(await createSandboxRecovery(f.deps).submit(f.podId, f.input, f.actor)).toMatchObject({
      podArchived: true,
    });
    expect(f.cm.dispatchSandboxDisposalDelete).toHaveBeenCalledTimes(1);
  });

  it('closes the historical receipt for a verified already-absent sandbox without another DELETE', async () => {
    const f = fixture('absent');
    const previousClosure = f.store.receipt(f.podId, key)?.executionClosure;
    await expect(f.recovery.submit(f.podId, f.input, f.actor)).resolves.toMatchObject({
      podArchived: true,
    });
    expect(f.store.receipt(f.podId, key)).toMatchObject({
      state: 'sandbox_deleted',
      executionClosure: previousClosure,
    });
    expect(f.cm.dispatchSandboxDisposalDelete).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
    expect(await f.recovery.inspect(f.podId)).toMatchObject({
      podArchived: true,
      operations: [{ completedAt: expect.any(String) }],
    });
  });

  it('does not send DELETE again if the provider outcome was uncertain, including after restart or a different decision', async () => {
    const f = fixture();
    f.cm.dispatchSandboxDisposalDelete.mockImplementationOnce(async (_id, validate, admit) => {
      await validate();
      admit();
      throw new Error('Lost Azure reply');
    });
    await expect(f.recovery.submit(f.podId, f.input, f.actor)).rejects.toThrow();
    expect(f.pod().fleetArchivedAt).toBeNull();
    const restarted = createSandboxRecovery(f.deps);
    await expect(restarted.submit(f.podId, f.input, f.actor)).rejects.toThrow(
      /unconfirmed|already|pending/i,
    );
    await expect(
      restarted.submit(
        f.podId,
        { ...f.input, id: 'another-request' },
        { ...f.actor, userId: 'another-human' },
      ),
    ).rejects.toThrow('still unconfirmed');
    expect(f.store.receipt(f.podId, key)).toMatchObject({
      state: 'cleanup_pending',
      resources: [{ id: sandboxId, discardDispatched: true, observedAbsent: false }],
    });
    expect(f.cm.dispatchSandboxDisposalDelete).toHaveBeenCalledTimes(1);
    f.setAzureState('absent');
    await expect(restarted.submit(f.podId, f.input, f.actor)).resolves.toMatchObject({
      podArchived: true,
    });
    expect(f.cm.dispatchSandboxDisposalDelete).toHaveBeenCalledTimes(1);
  });

  it('blocks unsupported paused targets, missing consent, unowned resources, and unknown Azure state', async () => {
    const unfenced = fixture('stopped', false);
    await expect(
      unfenced.recovery.submit(unfenced.podId, unfenced.input, unfenced.actor),
    ).rejects.toThrow('idle retained sandbox');
    const f = fixture();
    await expect(
      f.recovery.submit(f.podId, { ...f.input, acknowledgeDataLoss: false }, f.actor),
    ).rejects.toThrow('acknowledgement');
    f.setProviderOwner('different-pod');
    expect((await f.recovery.inspect(f.podId)).resources[0]?.abandonBlocked).toMatch(
      /ownership|owner/i,
    );
    await expect(f.recovery.submit(f.podId, f.input, f.actor)).rejects.toThrow(/ownership|owner/i);
    f.setProviderOwner(f.podId);
    f.setAzureState('unknown');
    await expect(f.recovery.submit(f.podId, f.input, f.actor)).rejects.toThrow(
      /unknown|unverified/i,
    );
    expect(f.cm.dispatchSandboxDisposalDelete).not.toHaveBeenCalled();
    expect(f.pod().fleetArchivedAt).toBeNull();
  });

  it('refuses a concurrent change after Azure inspection, before transport is admitted', async () => {
    const f = fixture();
    const write = vi.fn();
    f.cm.dispatchSandboxDisposalDelete.mockImplementationOnce(async (_id, validate, admit) => {
      await validate();
      // Emulate out-of-process drift; the normal mutation API is already fenced.
      f.db
        .prepare('UPDATE pods SET lifecycle_generation=lifecycle_generation+1 WHERE id=?')
        .run(f.podId);
      admit();
      write();
    });
    await expect(f.recovery.submit(f.podId, f.input, f.actor)).rejects.toThrow(
      /selection.*changed/i,
    );
    expect(write).not.toHaveBeenCalled();
    expect(f.store.receipt(f.podId, key)?.resources).toEqual([]);
    expect(f.pod().fleetArchivedAt).toBeNull();
  });

  it('keeps archive and receipts atomic and recovers a local write failure without repeating DELETE', async () => {
    const f = fixture();
    const archives = f.podRepo.fleetArchives;
    if (!archives) throw new Error('Missing fixture fleet archives');
    vi.spyOn(archives, 'archiveRecoveredSandbox').mockImplementationOnce(() => {
      throw new Error('Archive write failed');
    });
    await expect(f.recovery.submit(f.podId, f.input, f.actor)).rejects.toThrow(
      'Archive write failed',
    );
    expect(f.pod().fleetArchivedAt).toBeNull();
    expect(f.store.receipt(f.podId, key)).toMatchObject({ state: 'cleanup_pending' });
    expect(f.journal.recovery.get(f.input.id)?.completedAt).toBeNull();
    await expect(
      createSandboxRecovery(f.deps).submit(f.podId, f.input, f.actor),
    ).resolves.toMatchObject({ podArchived: true });
    expect(f.cm.dispatchSandboxDisposalDelete).toHaveBeenCalledTimes(1);
  });

  it('does not archive if an independently verified absence contradicts the current provider selection', async () => {
    const f = fixture('absent');
    f.setAzureState('stopped');
    await expect(f.recovery.submit(f.podId, f.input, f.actor)).rejects.toThrow(/absence|changed/i);
    expect(f.cm.dispatchSandboxDisposalDelete).not.toHaveBeenCalled();
    expect(f.pod().fleetArchivedAt).toBeNull();
  });
});
