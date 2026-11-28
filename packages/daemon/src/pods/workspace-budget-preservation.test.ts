import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestContext } from '../test-utils/mock-helpers.js';
import { createPodManager } from './pod-manager.js';
import { captureSandboxCheckpointAuthority } from './sandbox-checkpoint-policy.js';
import { captureValidationMutationGuard } from './validation-recovery-policy.js';
import { WorkspaceCheckpointController } from './workspace-checkpoint-controller.js';

const contexts: ReturnType<typeof createTestContext>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const ctx of contexts.splice(0)) ctx.db.close();
});

function fixture(mode: 'available' | 'in-flight' | 'replacement' | 'unverified') {
  const ctx = createTestContext();
  contexts.push(ctx);
  ctx.db
    .prepare(
      "UPDATE profiles SET token_budget=100,token_budget_policy='hard' WHERE name='test-profile'",
    )
    .run();
  ctx.runtime.suspendForUsage = vi.fn(async () => {
    if (mode === 'unverified') throw new Error('no positive native stop evidence');
  });
  const original = '11111111-1111-4111-8111-111111111111';
  const intervalEntered = Promise.withResolvers<void>();
  const releaseInterval = Promise.withResolvers<void>();
  let failedObservationReached = false;
  let loseIntervalTransport = false;
  const { completionJournal, taskExecutions, workerRetries } = ctx.podRepo;
  if (!completionJournal || !taskExecutions?.hasSettledRun || !workerRetries)
    throw new Error('Fixture requires durable settlement and retry evidence');
  const mark = vi.spyOn(completionJournal, 'mark');
  const checkpoint = vi.fn(async (podId, reason, sequence, assertCurrent) => {
    if (reason === 'interval') {
      intervalEntered.resolve();
      await releaseInterval.promise;
      if (loseIntervalTransport) throw new Error('Unsettled guest transport');
      assertCurrent();
    }
    if (mode === 'replacement') ctx.podRepo.update(podId, { containerId: 'replacement' });
    assertCurrent();
    const current = ctx.podRepo.getOrThrow(podId);
    expect(current.containerId).toBe(original);
    expect(current.lifecycleGeneration).toBe(1);
    return {
      sequence,
      sourceHead: 'a'.repeat(40),
      sourceTree: 'b'.repeat(40),
      snapshotCommit: 'c'.repeat(40),
      snapshotTree: 'd'.repeat(40),
      transferVerified: true,
      bundleVerified: true,
      hostImported: true,
      lineageVerified: true,
      promoted: true,
      materialized: true,
      quarantineRef: 'refs/test-proof',
    };
  });
  const save = vi.fn(async () => {});
  ctx.deps.workspaceCheckpointController = new WorkspaceCheckpointController({
    captureAuthority: (id) => {
      const pod = ctx.podRepo.getOrThrow(id);
      return captureSandboxCheckpointAuthority(
        pod,
        captureValidationMutationGuard(ctx.podRepo, pod),
      );
    },
    observe: async (id, assertCurrent) => {
      assertCurrent();
      const status = ctx.podRepo.getOrThrow(id).status;
      if (status === 'failed') failedObservationReached = true;
      return { head: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: mode === 'in-flight' };
    },
    checkpoint,
    records: {
      save,
      latest: async () => null,
      latestVerified: async () => null,
      incomplete: async () => [],
    },
    retryDelaysMs: [],
  });
  const manager = createPodManager(ctx.deps);
  const { id } = manager.createSession(
    { profileName: 'test-profile', task: 'Reproduce budget preservation handoff' },
    'operator',
  );
  ctx.podRepo.update(id, {
    status: 'running',
    executionTarget: 'sandbox',
    containerId: original,
    worktreePath: `/tmp/repro-${id}`,
    claudeSessionId: 'native-repro-session',
  });
  const consume = () =>
    manager.consumeAgentEvents(
      id,
      (async function* () {
        if (mode === 'in-flight') await intervalEntered.promise;
        yield {
          type: 'usage' as const,
          timestamp: new Date().toISOString(),
          usageSegmentId: 'cap',
          sessionId: 'native-repro-session',
          usageSequence: 1,
          totalInputTokens: 101,
          totalOutputTokens: 1,
        };
      })(),
    );
  return {
    ctx,
    id,
    original,
    manager,
    consume,
    checkpoint,
    mark,
    save,
    releaseInterval,
    loseIntervalTransport: () => {
      loseIntervalTransport = true;
    },
    taskExecutions,
    workerRetries,
    pod: () => ctx.podRepo.getOrThrow(id),
    failedObservationReached: () => failedObservationReached,
  };
}

it('checkpoints an exact settled sandbox with no predecessor, keeping ordinary Rework gates', async () => {
  const f = fixture('available');
  await expect(f.consume()).resolves.toBe('failed');
  const pod = f.pod();
  expect(pod.finalization?.agentSettledAt).toBeTruthy();
  expect(pod.finalization?.sourcePreservedAt).toBeTruthy();
  expect(pod.finalization?.result).toBeNull();
  expect(f.taskExecutions.hasSettledRun?.(pod, pod.finalization?.cycle ?? -1, 'token_budget')).toBe(
    true,
  );
  expect(f.save).toHaveBeenCalledOnce();
  expect(() => f.manager.assertCanRework(f.id)).toThrow(/Raise or remove/);
  f.taskExecutions.raiseBudget(f.id, null, 100, 'operator');
  expect(() => f.manager.assertCanRework(f.id)).toThrow(/Unchanged|nonretryable/);
  f.workerRetries.authorize(f.id, randomUUID(), 'Permit exactly one explicit coding retry', {
    type: 'human',
    userId: 'operator',
  });
  expect(() => f.manager.assertCanRework(f.id)).not.toThrow();
  await expect(f.manager.resumePod(f.id)).rejects.toMatchObject({
    code: 'BUDGET_CODING_CONTINUATION_REQUIRED',
  });
  expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
});

it('drains a stale running checkpoint and takes fresh post-stop proof', async () => {
  const f = fixture('in-flight');
  const consumed = f.consume();
  try {
    await vi.waitFor(() => expect(f.pod().finalization?.agentSettledAt).toBeTruthy());
    expect(f.failedObservationReached()).toBe(false);
    expect(f.save).not.toHaveBeenCalled();
    f.releaseInterval.resolve();
    await expect(consumed).resolves.toBe('failed');
    const pod = f.pod();
    expect(pod.status).toBe('failed');
    expect(pod.containerId).toBe(f.original);
    expect(pod.finalization?.agentSettledAt).toBeTruthy();
    expect(
      f.taskExecutions.hasSettledRun?.(pod, pod.finalization?.cycle ?? -1, 'token_budget'),
    ).toBe(true);
    expect(f.failedObservationReached()).toBe(true);
    expect(f.checkpoint.mock.calls.map((args) => args[1])).toEqual(['interval', 'completion']);
    expect(pod.finalization?.sourcePreservedAt).toBeTruthy();
    expect(pod.finalization?.result).toBeNull();
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
  } finally {
    f.releaseInterval.resolve();
    await consumed;
  }
});

it.each([
  'replacement',
  'transport',
])('does not start fresh capture when interval drain loses %s', async (failure) => {
  const f = fixture('in-flight');
  const consumed = f.consume();
  try {
    await vi.waitFor(() => expect(f.pod().finalization?.agentSettledAt).toBeTruthy());
    if (failure === 'replacement') f.ctx.podRepo.update(f.id, { containerId: 'replacement' });
    else f.loseIntervalTransport();
    f.releaseInterval.resolve();
    await expect(consumed).resolves.toBe('failed');
    expect(f.failedObservationReached()).toBe(false);
    expect(f.checkpoint.mock.calls.map((args) => args[1])).toEqual(['interval']);
    expect(f.pod().finalization?.sourcePreservedAt).toBeNull();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
  } finally {
    f.releaseInterval.resolve();
    await consumed;
  }
});

it('does not record preservation after container replacement during checkpoint', async () => {
  const f = fixture('replacement');
  await expect(f.consume()).resolves.toBe('failed');
  expect(f.pod().containerId).toBe('replacement');
  expect(f.pod().finalization?.sourcePreservedAt).toBeNull();
  expect(f.mark).not.toHaveBeenCalled();
  expect(f.save).not.toHaveBeenCalled();
  expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
});

it('does not attempt preservation with unverified native termination', async () => {
  const f = fixture('unverified');
  await expect(f.consume()).rejects.toMatchObject({ code: 'EXEC_EXIT_UNVERIFIED' });
  expect(f.pod().containerId).toBe(f.original);
  expect(f.pod().finalization?.agentSettledAt).toBeNull();
  expect(f.pod().finalization?.sourcePreservedAt).toBeNull();
  expect(f.checkpoint).not.toHaveBeenCalled();
  expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
});
