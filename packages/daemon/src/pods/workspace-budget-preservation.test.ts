import { randomUUID } from 'node:crypto';
import { AutopodError } from '@autopod/shared';
import pino from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import { AzureSandboxApiClient } from '../containers/azure-sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { createTestContext } from '../test-utils/mock-helpers.js';
import {
  CHECKPOINT_CAPTURE_NOT_DISPATCHED,
  CHECKPOINT_CAPTURE_UNVERIFIED,
  checkpointSandboxWorkspace,
} from '../worktrees/sandbox-workspace-checkpoint.js';
import { createPodManager } from './pod-manager.js';
import { captureSandboxCheckpointAuthority } from './sandbox-checkpoint-policy.js';
import { captureValidationMutationGuard } from './validation-recovery-policy.js';
import {
  type CheckpointRecord,
  WorkspaceCheckpointController,
} from './workspace-checkpoint-controller.js';
import { createWorkspaceCheckpointRepository } from './workspace-checkpoint-repository.js';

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

it('persists uncertain capture from the real Sandbox conversion and refuses later requests', async () => {
  const ctx = createTestContext();
  contexts.push(ctx);
  const records = createWorkspaceCheckpointRepository(ctx.db);
  const operation = Promise.withResolvers<never>();
  const dispatched = Promise.withResolvers<void>();
  let stopped = false;
  vi.mocked(ctx.containerManager.execInContainer).mockImplementation(async () => {
    dispatched.resolve();
    return operation.promise;
  });
  const pod = createPodManager(ctx.deps).createSession(
    { profileName: 'test-profile', task: 'Preserve exact capture' },
    'operator',
  );
  const deps = {
    captureAuthority: () => {
      const expected = stopped;
      return () => {
        if (stopped !== expected)
          throw new AutopodError('Superseded', 'STALE_VALIDATION_EXECUTION', 409);
      };
    },
    observe: async () => ({ head: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: true }),
    checkpoint: (id: string, _reason: string, sequence: number, assertCurrent: () => void) =>
      checkpointSandboxWorkspace({
        containerManager: ctx.containerManager,
        containerId: 'original',
        podId: id,
        worktreePath: '/unused',
        sequence,
        assertCurrent,
      }),
    records,
  };
  const interval = new WorkspaceCheckpointController(deps).poll(pod.id);
  void interval.catch(() => {});
  await dispatched.promise;
  stopped = true;
  operation.reject(new AutopodError('Lost response', 'EXEC_EXIT_UNVERIFIED', 409));
  await expect(interval).rejects.toMatchObject({ code: CHECKPOINT_CAPTURE_UNVERIFIED });
  expect(await records.latest(pod.id)).toMatchObject<Partial<CheckpointRecord>>({
    verifiedAt: null,
    error: expect.objectContaining({ code: CHECKPOINT_CAPTURE_UNVERIFIED, retryable: false }),
  });
  const fresh = new WorkspaceCheckpointController(deps);
  await expect(
    fresh.request(pod.id, 'completion', undefined, undefined, { freshAfterInterval: true }),
  ).rejects.toMatchObject({ code: CHECKPOINT_CAPTURE_UNVERIFIED });
  await expect(fresh.request(pod.id, 'completion')).rejects.toMatchObject({
    code: CHECKPOINT_CAPTURE_UNVERIFIED,
  });
  await expect(fresh.mayDestroy(pod.id)).resolves.toBe(false);
  expect(ctx.containerManager.execInContainer).toHaveBeenCalledOnce();
});

it.each([
  403, 429,
])('does not persist a capture hold on a known Azure %s refusal', async (status) => {
  const logger = pino({ level: 'silent' });
  const ctx = createTestContext();
  contexts.push(ctx);
  const records = createWorkspaceCheckpointRepository(ctx.db);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => new Response('', { status }))
    .mockImplementationOnce(async () =>
      Response.json({ exitCode: 17, stdout: '', stderr: 'Observed child failure' }),
    );
  const cm = new SandboxContainerManager(
    new AzureSandboxApiClient(
      {
        subscriptionId: 'sub',
        resourceGroup: 'rg',
        location: 'swedencentral',
        sandboxGroup: 'fixture',
        fetch,
        credential: {
          getToken: async () => ({ token: 'fixture', expiresOnTimestamp: Date.now() + 60_000 }),
        },
        retry: { maxAttempts: 1 },
      },
      logger,
    ),
    logger,
  );
  const { id } = createPodManager(ctx.deps).createSession(
    { profileName: 'test-profile', task: 'Preserve after a known rejection' },
    'operator',
  );
  const deps = {
    captureAuthority: () => () => {},
    observe: async () => ({ head: 'a'.repeat(40), tree: 'b'.repeat(40), dirty: true }),
    checkpoint: (podId: string, _reason: string, sequence: number, assertCurrent: () => void) =>
      checkpointSandboxWorkspace({
        containerManager: cm,
        containerId: 'original',
        podId,
        worktreePath: '/unused',
        sequence,
        assertCurrent,
      }),
    records,
    retryDelaysMs: [],
  };
  await expect(new WorkspaceCheckpointController(deps).poll(id)).resolves.toMatchObject({
    checkpointed: false,
    result: { error: { code: CHECKPOINT_CAPTURE_NOT_DISPATCHED, retryable: true } },
  });
  await expect(
    new WorkspaceCheckpointController(deps).request(id, 'completion', undefined, undefined, {
      freshAfterInterval: true,
    }),
  ).resolves.toMatchObject({
    checkpointed: false,
    result: { error: { code: 'CHECKPOINT_FAILED', message: 'Observed child failure' } },
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('processPod does not retry a refused budget checkpoint through generic failure cleanup', async () => {
  const ctx = createTestContext();
  contexts.push(ctx);
  const profile = ctx.profileStore.get('test-profile');
  vi.mocked(ctx.profileStore.get).mockReturnValue({
    ...profile,
    executionTarget: 'sandbox',
    warmImageTag: 'example.azurecr.io/autopod/test-profile:latest',
    tokenBudgetPolicy: 'hard',
  });
  ctx.runtime.suspendForUsage = vi.fn(async () => {});
  vi.mocked(ctx.runtime.spawn).mockImplementation(async function* () {
    const timestamp = new Date().toISOString();
    yield { type: 'status', timestamp, message: 'Started', sessionId: 'budget-worker' };
    yield {
      type: 'usage',
      timestamp,
      usageSegmentId: 'budget-worker',
      usageSequence: 1,
      sessionId: 'budget-worker',
      totalInputTokens: 101,
      totalOutputTokens: 1,
    };
  });
  const request = vi.fn(async () => {
    throw new AutopodError('Lost exit evidence', CHECKPOINT_CAPTURE_UNVERIFIED, 409);
  });
  ctx.deps.workspaceCheckpointController = {
    request,
    poll: vi.fn(async () => ({ checkpointed: false, degraded: false })),
  };
  const manager = createPodManager(ctx.deps);
  const pod = manager.createSession(
    {
      profileName: 'test-profile',
      task: 'Do not replay a budget checkpoint',
      tokenBudget: 100,
      executionTarget: 'sandbox',
    },
    'operator',
  );
  await manager.processPod(pod.id);
  const failed = manager.getSession(pod.id);
  expect(failed).toMatchObject({ status: 'failed', executionTarget: 'sandbox' });
  expect(failed.failureReason).toContain('Token budget exceeded');
  expect(failed.containerId).toBeTruthy();
  expect(failed.finalization?.agentSettledAt).toBeTruthy();
  expect(failed.finalization?.sourcePreservedAt).toBeNull();
  expect(request).toHaveBeenCalledOnce();
  expect(ctx.containerManager.kill).not.toHaveBeenCalled();
  expect(() => manager.assertCanRework(pod.id)).toThrow(
    /needs verified worker termination and source preservation/,
  );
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
