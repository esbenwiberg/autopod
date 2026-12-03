import type { Pod, PodGoal, PodStatus, ValidationResult } from '@autopod/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ContainerManager } from '../interfaces/container-manager.js';
import {
  createMockContainerManager,
  createTestContext,
  logger,
} from '../test-utils/mock-helpers.js';
import type { EventBus } from './event-bus.js';
import {
  type LocalReconcilerDependencies,
  type ReconcileResult,
  reconcileLocalSessions,
} from './local-reconciler.js';
import type { PodRepository } from './pod-repository.js';
import { createValidationRepository } from './validation-repository.js';
import { WorkspaceCheckpointController } from './workspace-checkpoint-controller.js';

// Mock fs/promises to control worktree existence checks
vi.mock('node:fs/promises', () => ({
  access: vi.fn(),
}));

import { access } from 'node:fs/promises';

const mockedAccess = vi.mocked(access);

function makeSession(overrides: Partial<Pod> & { id: string; status: PodStatus }): Pod {
  return {
    profileName: 'test-profile',
    task: 'Test task',
    model: 'opus',
    runtime: 'claude',
    executionTarget: 'local',
    branch: 'autopod/test',
    containerId: 'ctr-old',
    worktreePath: '/tmp/worktree/test',
    validationAttempts: 0,
    maxValidationAttempts: 3,
    lastValidationResult: null,
    pendingEscalation: null,
    escalationCount: 0,
    skipValidation: false,
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    completedAt: null,
    updatedAt: new Date().toISOString(),
    userId: 'user-1',
    filesChanged: 0,
    linesAdded: 0,
    linesRemoved: 0,
    previewUrl: null,
    prUrl: null,
    plan: null,
    progress: null,
    claudeSessionId: null,
    outputMode: 'pr',
    baseBranch: null,
    recoveryWorktreePath: null,
    ...overrides,
  };
}

function createReconcilerDeps(overrides?: { containerManager?: ContainerManager }): {
  deps: LocalReconcilerDependencies;
  podRepo: PodRepository;
  eventBus: EventBus;
  containerManager: ContainerManager;
  enqueuedSessions: string[];
  cleanupPodResources: ReturnType<typeof vi.fn>;
  validationRepo: ReturnType<typeof createValidationRepository>;
} {
  const ctx = createTestContext();
  const containerManager = overrides?.containerManager ?? createMockContainerManager();
  const enqueuedSessions: string[] = [];
  const cleanupPodResources = vi.fn(async (_podId: string) => {});
  const validationRepo = createValidationRepository(ctx.db);

  const deps: LocalReconcilerDependencies = {
    podRepo: ctx.podRepo,
    eventBus: ctx.eventBus,
    containerManager,
    enqueueSession: (id) => enqueuedSessions.push(id),
    validationRepo,
    cleanupPodResources,
    logger,
  };

  return {
    deps,
    podRepo: ctx.podRepo,
    eventBus: ctx.eventBus,
    containerManager,
    enqueuedSessions,
    cleanupPodResources,
    validationRepo,
  };
}

function makePassingValidationResult(podId: string, attempt = 1): ValidationResult {
  return {
    podId,
    attempt,
    timestamp: new Date().toISOString(),
    overall: 'pass',
    duration: 1000,
    smoke: {
      status: 'pass',
      build: { status: 'pass', output: '', duration: 100 },
      health: { status: 'pass', url: 'http://localhost', responseCode: 200, duration: 50 },
      pages: [],
    },
    taskReview: null,
  };
}

function makeFailingValidationResult(podId: string, attempt = 1): ValidationResult {
  return {
    podId,
    attempt,
    timestamp: new Date().toISOString(),
    overall: 'fail',
    duration: 1000,
    smoke: {
      status: 'fail',
      build: { status: 'fail', output: 'error', duration: 100 },
      health: { status: 'fail', url: 'http://localhost', responseCode: null, duration: 50 },
      pages: [],
    },
    taskReview: null,
  };
}

describe('reconcileLocalSessions', () => {
  it('preserves a disposed running-looking pod and its retained resources at restart', async () => {
    const ctx = createTestContext();
    const pod = makeSession({ id: 'disposed-task', status: 'running' });
    ctx.podRepo.insert({
      ...pod,
      skipValidation: false,
    });
    ctx.podRepo.update(pod.id, { containerId: pod.containerId, worktreePath: pod.worktreePath });
    ctx.db
      .prepare(`INSERT INTO operator_disposal_intents
      (pod_id,request_key,generation,request,actor,subject,accepted_at)
      VALUES (?,'kill',1,'{"intent":"kill"}','{"type":"human","userId":"fixture"}',
        '{"execution_target":"local"}','now')`)
      .run(pod.id);
    const containerManager = createMockContainerManager();
    const enqueueSession = vi.fn();
    const cleanupPodResources = vi.fn();
    await expect(
      reconcileLocalSessions({
        podRepo: ctx.podRepo,
        eventBus: ctx.eventBus,
        containerManager,
        enqueueSession,
        cleanupPodResources,
        logger,
      }),
    ).resolves.toEqual({ recovered: [], killed: [], skipped: [pod.id] });
    expect(ctx.podRepo.getOrThrow(pod.id)).toMatchObject({
      status: 'running',
      containerId: pod.containerId,
    });
    expect(enqueueSession).not.toHaveBeenCalled();
    expect(cleanupPodResources).not.toHaveBeenCalled();
    expect(containerManager.getStatus).not.toHaveBeenCalled();
  });

  it.each([
    'paused',
    'achieved',
  ] as const)('recovers native %s without restarting the agent', async (state) => {
    const { deps, podRepo, enqueuedSessions, containerManager } = createReconcilerDeps();
    podRepo.insert({
      id: 'goal',
      profileName: 'test-profile',
      task: 'Goal',
      status: 'running',
      runtime: 'codex',
      model: 'model',
      executionTarget: 'local',
      branch: 'goal',
      userId: 'operator',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
    });
    podRepo.update('goal', { containerId: 'retained', worktreePath: '/tmp/worktree/goal' });
    const goal: PodGoal = {
      podId: 'goal',
      objective: 'Goal',
      state,
      revision: 2,
      runtime: 'codex',
      fence: { generation: 1, attemptId: 'attempt' },
      nativeSessionId: 'native',
      nativeStatus: state === 'achieved' ? 'complete' : 'paused',
      executionStopped: true,
      controlIntent: null,
      observedTokens: 5,
      observedSeconds: 1,
      reason: null,
      createdAt: 'now',
      updatedAt: 'now',
    };
    deps.readNativeGoal = () => goal;
    mockedAccess.mockResolvedValue(undefined);
    await reconcileLocalSessions(deps);
    if (state === 'paused') {
      expect(podRepo.getOrThrow('goal').status).toBe('paused');
      expect(enqueuedSessions).toEqual([]);
      expect(containerManager.kill).not.toHaveBeenCalled();
    } else {
      expect(podRepo.getOrThrow('goal')).toMatchObject({ status: 'queued', skipAgent: true });
      expect(enqueuedSessions).toEqual(['goal']);
    }
  });
  it.each([
    'worker',
    'deletion',
  ] as const)('retains unresolved %s ownership during actual restart reconciliation', async (kind) => {
    const { deps, podRepo, containerManager, cleanupPodResources, enqueuedSessions } =
      createReconcilerDeps();
    mockedAccess.mockResolvedValue(undefined);
    podRepo.insert({
      id: 'owned-restart',
      profileName: 'test-profile',
      task: 'Retain unresolved owner',
      status: kind === 'deletion' ? 'killing' : 'running',
      model: 'model',
      runtime: 'copilot',
      executionTarget: 'local',
      branch: 'retained',
      userId: 'operator',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
    });
    podRepo.update('owned-restart', {
      containerId: 'original-container',
      worktreePath: '/tmp/retained-work',
    });
    if (kind === 'worker')
      podRepo.taskExecutions?.beginRun('owned-restart', 1, 1, {
        runtime: 'copilot',
        model: 'model',
        providerAccountId: null,
      });
    else podRepo.deletionOwnership?.acquire('owned-restart', 'configuration');
    const before = podRepo.getOrThrow('owned-restart');
    const result = await reconcileLocalSessions(deps);
    expect(result).toEqual({ recovered: [], killed: [], skipped: ['owned-restart'] });
    expect(containerManager.kill).not.toHaveBeenCalled();
    expect(cleanupPodResources).not.toHaveBeenCalled();
    expect(enqueuedSessions).toEqual([]);
    const after = podRepo.getOrThrow('owned-restart');
    expect(after).toMatchObject({
      status: before.status,
      containerId: before.containerId,
      worktreePath: before.worktreePath,
      lifecycleGeneration: before.lifecycleGeneration,
    });
    expect(after.lastCorrectionMessage).toContain('ownership remains unresolved');
  });

  it.each([
    false,
    true,
  ])('retains interrupted artifact collection after restart (published=%s)', async (published) => {
    const { deps, podRepo, enqueuedSessions, containerManager } = createReconcilerDeps();
    podRepo.insert({
      id: 'artifact-restart',
      profileName: 'test-profile',
      task: 'Collect report',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'branch',
      userId: 'user',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'artifact',
      baseBranch: null,
      options: { agentMode: 'auto', output: 'artifact', validate: false },
    });
    podRepo.update('artifact-restart', {
      worktreePath: null,
      containerId: published ? null : 'saved-container',
      artifactsPath: published ? '/saved/artifact-snapshot' : null,
    });
    const pod = podRepo.getOrThrow('artifact-restart');
    podRepo.completionJournal?.settle(pod, 'Report complete');
    podRepo.completionJournal?.mark(pod, 'preserving', published);
    mockedAccess.mockRejectedValue(new Error('not available'));
    await reconcileLocalSessions(deps);
    expect(podRepo.getOrThrow(pod.id)).toMatchObject({
      status: 'failed',
      containerId: published ? null : 'saved-container',
      artifactsPath: published ? '/saved/artifact-snapshot' : null,
      finalization: { phase: 'preserving', result: 'Report complete' },
    });
    expect(enqueuedSessions).toEqual([]);
    expect(containerManager.kill).not.toHaveBeenCalled();
  });

  it('does not turn an unanswered decision into restart work or kill it when its worktree is unavailable', async () => {
    const { deps, podRepo, enqueuedSessions, containerManager } = createReconcilerDeps();
    podRepo.insert({
      id: 'pending-restart',
      profileName: 'test-profile',
      task: 'Triage report',
      status: 'queued',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'branch',
      userId: 'user',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('pending-restart', {
      status: 'awaiting_input',
      worktreePath: '/unavailable',
      containerId: 'saved-container',
      pendingEscalation: {
        id: 'selection',
        podId: 'pending-restart',
        type: 'ask_human',
        payload: { question: 'Which finding?' },
        timestamp: new Date().toISOString(),
        response: null,
      },
    });
    mockedAccess.mockRejectedValue(new Error('not available'));
    await reconcileLocalSessions(deps);
    const after = podRepo.getOrThrow('pending-restart');
    expect(after.status).toBe('awaiting_input');
    expect(after.pendingEscalation?.id).toBe('selection');
    expect(after.containerId).toBe('saved-container');
    expect(enqueuedSessions).toEqual([]);
    expect(containerManager.kill).not.toHaveBeenCalled();
  });
  it.each([
    'git-fetch',
    'execution-capacity',
  ] as const)('rehydrates a queued %s retry without consuming capacity before retryNotBefore', async (source) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
    try {
      const { deps, podRepo, enqueuedSessions } = createReconcilerDeps();
      for (const id of ['future-fetch', 'overdue-fetch', 'killed-fetch']) {
        podRepo.insert({
          id,
          profileName: 'test-profile',
          task: 'Fetch refs',
          status: 'queued',
          model: 'opus',
          runtime: 'claude',
          executionTarget: 'local',
          branch: `autopod/${id}`,
          userId: 'user-1',
          maxValidationAttempts: 3,
          skipValidation: false,
          outputMode: 'pr',
          baseBranch: null,
        });
      }
      const incident = (retryNotBefore: string, attemptCount: number) => ({
        ...(source === 'git-fetch'
          ? {
              source,
              code: 'GIT_FETCH_TRANSIENT' as const,
              branch: 'main',
              purpose: 'base' as const,
            }
          : { source, code: 'EXECUTION_CAPACITY_UNVERIFIED' as const, probe: null }),
        diagnostics: 'connection reset',
        attemptCount,
        occurredAt: '2026-08-20T11:59:00.000Z',
        recoveryDisposition: 'automatic_retry_scheduled' as const,
        retryNotBefore,
      });
      podRepo.update('future-fetch', {
        infrastructureFailure: incident('2026-08-20T12:00:30.000Z', 2),
      });
      podRepo.update('overdue-fetch', {
        infrastructureFailure: incident('2026-08-20T11:59:59.000Z', 3),
      });
      podRepo.update('killed-fetch', {
        infrastructureFailure: incident('2026-08-20T12:01:00.000Z', 4),
      });

      await reconcileLocalSessions(deps);
      expect(enqueuedSessions).toEqual(['overdue-fetch']);
      expect(podRepo.getOrThrow('future-fetch').infrastructureFailure).toMatchObject({
        attemptCount: 2,
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(enqueuedSessions).toEqual(['overdue-fetch']);
      await vi.advanceTimersByTimeAsync(1);
      expect(enqueuedSessions).toEqual(['overdue-fetch', 'future-fetch']);

      podRepo.update('killed-fetch', { status: 'killing' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(enqueuedSessions).not.toContain('killed-fetch');
    } finally {
      vi.useRealTimers();
    }
  });

  it('checkpoint phase restart reconciliation materializes host-imported proof without sandbox access', async () => {
    const result = {
      sequence: 1,
      sourceHead: 'a',
      sourceTree: 'b',
      snapshotCommit: 'c',
      snapshotTree: 'd',
      transferVerified: true,
      bundleVerified: true,
      hostImported: true,
      lineageVerified: true,
      promoted: false,
      materialized: false,
      quarantineRef: 'refs/autopod-quarantine/pod/1',
    };
    const record = {
      podId: 'pod',
      sequence: 1,
      fingerprint: { head: 'a', tree: 'b', dirty: true },
      result,
      verifiedAt: null,
      attempts: 1,
      error: undefined,
    };
    const save = vi.fn(async () => {});
    const materializeImported = vi.fn(async () => ({
      ...result,
      promoted: true,
      materialized: true,
    }));
    const controller = new WorkspaceCheckpointController({
      captureAuthority: () => () => {},
      observe: async () => record.fingerprint,
      checkpoint: async () => result,
      records: {
        save,
        latest: async () => null,
        latestVerified: async () => null,
        incomplete: async () => [record],
      },
      materializeImported,
    });
    await controller.reconcileIncomplete();
    expect(materializeImported).toHaveBeenCalledWith(record, expect.any(Function));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ verifiedAt: expect.any(String) }));
  });
  it('recovers pod with surviving worktree', async () => {
    const { deps, podRepo, enqueuedSessions, containerManager, cleanupPodResources } =
      createReconcilerDeps();

    // Insert a running pod with a worktree path
    podRepo.insert({
      id: 'ses-1',
      profileName: 'test-profile',
      task: 'Add feature',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-1',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-1', {
      containerId: 'ctr-old',
      worktreePath: '/tmp/worktree/ses-1',
    });

    // Worktree exists
    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).toEqual(['ses-1']);
    expect(enqueuedSessions).toEqual(['ses-1']);
    expect(result.killed).not.toContain('ses-1');

    // Pod should be re-queued with counter reset
    const pod = podRepo.getOrThrow('ses-1');
    expect(pod.status).toBe('queued');
    expect(pod.recoveryWorktreePath).toBe('/tmp/worktree/ses-1');
    expect(pod.containerId).toBeNull();
    expect(pod.validationAttempts).toBe(0);

    // Old container should have been killed (best-effort)
    expect(containerManager.kill).toHaveBeenCalledWith('ctr-old');

    // Recorded sidecars/network are cleaned before replacement provisioning.
    expect(cleanupPodResources).toHaveBeenCalledWith('ses-1');
    expect(enqueuedSessions).toContain('ses-1');
  });

  it('cleans recorded pod resources before enqueueing restart recovery', async () => {
    const { deps, podRepo, enqueuedSessions, cleanupPodResources } = createReconcilerDeps();
    const order: string[] = [];
    cleanupPodResources.mockImplementationOnce(async () => {
      order.push('cleanup');
    });
    deps.enqueueSession = (id) => {
      order.push('enqueue');
      enqueuedSessions.push(id);
    };
    podRepo.insert({
      id: 'ses-cleanup-order',
      profileName: 'test-profile',
      task: 'Recover safely',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-cleanup-order',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-cleanup-order', {
      containerId: 'ctr-cleanup-order',
      worktreePath: '/tmp/worktree/ses-cleanup-order',
    });
    mockedAccess.mockResolvedValue(undefined);

    await reconcileLocalSessions(deps);

    expect(order[0]).toBe('cleanup');
    expect(order.slice(1)).not.toContain('cleanup');
    expect(order.slice(1).every((entry) => entry === 'enqueue')).toBe(true);
  });

  it('fails closed without enqueueing when recovered pod resource cleanup fails', async () => {
    const { deps, podRepo, enqueuedSessions, cleanupPodResources } = createReconcilerDeps();
    cleanupPodResources.mockRejectedValueOnce(new Error('sidecar removal still in progress'));
    podRepo.insert({
      id: 'ses-cleanup-failed',
      profileName: 'test-profile',
      task: 'Recover safely',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-cleanup-failed',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-cleanup-failed', {
      containerId: 'ctr-cleanup-failed',
      worktreePath: '/tmp/worktree/ses-cleanup-failed',
    });
    mockedAccess.mockResolvedValue(undefined);

    await reconcileLocalSessions(deps);

    expect(enqueuedSessions).not.toContain('ses-cleanup-failed');
    expect(podRepo.getOrThrow('ses-cleanup-failed')).toMatchObject({
      status: 'failed',
      failureReason: expect.stringContaining('sidecar removal still in progress'),
    });
  });

  it('resets validationAttempts to 0 when recovering a pod that had exhausted its attempts', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'ses-exhausted',
      profileName: 'test-profile',
      task: 'Add feature',
      status: 'validating',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-exhausted',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-exhausted', {
      containerId: 'ctr-exhausted',
      worktreePath: '/tmp/worktree/ses-exhausted',
      validationAttempts: 3,
    });

    mockedAccess.mockResolvedValue(undefined);

    await reconcileLocalSessions(deps);

    const pod = podRepo.getOrThrow('ses-exhausted');
    // Without the fix, validationAttempts stays 3, next run computes attempt=4 → "4 of 3"
    expect(pod.validationAttempts).toBe(0);
    expect(pod.status).toBe('queued');
  });

  it('marks pod failed once recovery cap is exceeded', async () => {
    const { deps, podRepo, enqueuedSessions, containerManager } = createReconcilerDeps();

    podRepo.insert({
      id: 'ses-loopy',
      profileName: 'test-profile',
      task: 'Stuck task',
      status: 'validating',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-loopy',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-loopy', {
      containerId: 'ctr-loopy',
      worktreePath: '/tmp/worktree/ses-loopy',
      recoveryCount: 3,
    });

    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    const pod = podRepo.getOrThrow('ses-loopy');
    expect(pod.status).toBe('failed');
    expect(pod.containerId).toBeNull();
    expect(pod.completedAt).not.toBeNull();
    expect(enqueuedSessions).not.toContain('ses-loopy');
    expect(result.killed).toContain('ses-loopy');
    expect(result.recovered).not.toContain('ses-loopy');
    expect(containerManager.kill).toHaveBeenCalledWith('ctr-loopy');
  });

  it('increments recoveryCount on successful recovery', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'ses-counted',
      profileName: 'test-profile',
      task: 'Counted task',
      status: 'validating',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-counted',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-counted', {
      containerId: 'ctr-counted',
      worktreePath: '/tmp/worktree/ses-counted',
      recoveryCount: 1,
    });

    mockedAccess.mockResolvedValue(undefined);

    await reconcileLocalSessions(deps);

    const pod = podRepo.getOrThrow('ses-counted');
    expect(pod.status).toBe('queued');
    expect(pod.recoveryCount).toBe(2);
  });

  it('kills pod with missing worktree', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'ses-2',
      profileName: 'test-profile',
      task: 'Add feature',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-2',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-2', {
      containerId: 'ctr-old',
      worktreePath: '/tmp/worktree/ses-2',
    });

    // Worktree does NOT exist
    mockedAccess.mockRejectedValue(new Error('ENOENT'));

    const result = await reconcileLocalSessions(deps);

    expect(result.killed).toContain('ses-2');
    expect(result.recovered).not.toContain('ses-2');

    const pod = podRepo.getOrThrow('ses-2');
    expect(pod.status).toBe('killed');
    expect(pod.completedAt).not.toBeNull();
  });

  it('re-queues interactive pod with no worktree for fresh re-provision', async () => {
    const stoppedContainerManager = createMockContainerManager();
    vi.mocked(stoppedContainerManager.getStatus).mockResolvedValue('stopped');
    const { deps, podRepo, enqueuedSessions } = createReconcilerDeps({
      containerManager: stoppedContainerManager,
    });

    podRepo.insert({
      id: 'int-1',
      profileName: 'test-profile',
      task: 'Workspace task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/int-1',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'workspace',
      options: { agentMode: 'interactive', output: 'branch', validate: false, promotable: true },
      baseBranch: null,
    });
    // No worktreePath — interactive pod that was killed/restarted before worktree was created
    podRepo.update('int-1', { containerId: 'ctr-old' });

    // Worktree does NOT exist
    mockedAccess.mockRejectedValue(new Error('ENOENT'));

    const result = await reconcileLocalSessions(deps);

    // Should be re-queued, NOT killed
    expect(result.recovered).toContain('int-1');
    expect(result.killed).not.toContain('int-1');

    const pod = podRepo.getOrThrow('int-1');
    expect(pod.status).toBe('queued');
    expect(enqueuedSessions).toContain('int-1');
    expect(pod.recoveryWorktreePath).toBeNull();
  });

  it('restores workspace pod in-place when its container is still running after daemon restart', async () => {
    // Default mock returns 'running' for getStatus — simulates container surviving daemon restart
    const { deps, podRepo, containerManager, enqueuedSessions } = createReconcilerDeps();

    podRepo.insert({
      id: 'ws-alive',
      profileName: 'test-profile',
      task: 'Workspace task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ws-alive',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'workspace',
      options: { agentMode: 'interactive', output: 'branch', validate: false, promotable: true },
      baseBranch: null,
    });
    podRepo.update('ws-alive', {
      containerId: 'ctr-alive',
      worktreePath: '/tmp/worktree/ws-alive',
    });

    const result = await reconcileLocalSessions(deps);

    // Container still alive — should be restored, never re-queued or killed
    expect(result.recovered).toContain('ws-alive');
    expect(result.killed).not.toContain('ws-alive');
    expect(enqueuedSessions).not.toContain('ws-alive');
    expect(vi.mocked(containerManager.kill)).not.toHaveBeenCalledWith('ctr-alive');

    const pod = podRepo.getOrThrow('ws-alive');
    expect(pod.status).toBe('running');
    expect(pod.containerId).toBe('ctr-alive');
  });

  it('re-enqueues handoff pod with status preserved so processPod runs the handoff branch', async () => {
    const { deps, podRepo, enqueuedSessions, containerManager } = createReconcilerDeps();

    podRepo.insert({
      id: 'ses-handoff',
      profileName: 'test-profile',
      task: 'Promoted task',
      status: 'handoff',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-handoff',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-handoff', {
      containerId: 'ctr-handoff',
      worktreePath: '/tmp/worktree/ses-handoff',
      recoveryWorktreePath: '/tmp/worktree/ses-handoff',
    });

    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).toContain('ses-handoff');
    expect(enqueuedSessions).toContain('ses-handoff');

    const pod = podRepo.getOrThrow('ses-handoff');
    // status must stay 'handoff' so processPod's handoff branch runs (sync workspace
    // back from the live interactive container, stop it, compose handoffContext)
    expect(pod.status).toBe('handoff');
    expect(pod.containerId).toBe('ctr-handoff');
    expect(vi.mocked(containerManager.kill)).not.toHaveBeenCalledWith('ctr-handoff');
  });

  it('finishes pod stuck in killing state', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'ses-3',
      profileName: 'test-profile',
      task: 'Some task',
      status: 'killing',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-3',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });

    const result = await reconcileLocalSessions(deps);

    expect(result.killed).toContain('ses-3');
    expect(result.recovered).not.toContain('ses-3');

    const pod = podRepo.getOrThrow('ses-3');
    expect(pod.status).toBe('killed');
    expect(pod.completedAt).not.toBeNull();
  });

  it('re-enqueues queued pod with no dependencies after restart', async () => {
    const { deps, podRepo, enqueuedSessions } = createReconcilerDeps();

    podRepo.insert({
      id: 'ses-4',
      profileName: 'test-profile',
      task: 'Queued task',
      status: 'queued',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-4',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });

    const result = await reconcileLocalSessions(deps);

    // The in-memory queue is empty after a restart, so a queued pod with no
    // unresolved deps must be re-enqueued or it sits forever.
    expect(result.recovered).toContain('ses-4');
    expect(enqueuedSessions).toContain('ses-4');

    // Status unchanged — still queued, just back on the in-memory queue
    const pod = podRepo.getOrThrow('ses-4');
    expect(pod.status).toBe('queued');
  });

  it('does NOT re-enqueue a queued series dependent — rehydrate handles those', async () => {
    const { deps, podRepo, enqueuedSessions } = createReconcilerDeps();

    podRepo.insert({
      id: 'ses-parent',
      profileName: 'test-profile',
      task: 'Parent task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-parent',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.insert({
      id: 'ses-dep',
      profileName: 'test-profile',
      task: 'Dependent task',
      status: 'queued',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-dep',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
      dependsOnPodIds: ['ses-parent'],
    });

    const result = await reconcileLocalSessions(deps);

    expect(result.skipped).toContain('ses-dep');
    expect(enqueuedSessions).not.toContain('ses-dep');
  });

  it('handles old container kill failure gracefully', async () => {
    const containerManager = createMockContainerManager();
    (containerManager.kill as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('container not found'),
    );

    const { deps, podRepo, enqueuedSessions } = createReconcilerDeps({ containerManager });

    podRepo.insert({
      id: 'ses-5',
      profileName: 'test-profile',
      task: 'Recover me',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/ses-5',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('ses-5', {
      containerId: 'ctr-gone',
      worktreePath: '/tmp/worktree/ses-5',
    });

    // Worktree exists
    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    // Should still recover despite container kill failure
    expect(result.recovered).toContain('ses-5');
    expect(enqueuedSessions).toContain('ses-5');
  });

  it('processes mix of recoverable and unrecoverable pods', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    // Recoverable — worktree exists
    podRepo.insert({
      id: 'mix-1',
      profileName: 'test-profile',
      task: 'Recoverable',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/mix-1',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('mix-1', {
      worktreePath: '/tmp/worktree/mix-1',
      containerId: 'ctr-1',
    });

    // Unrecoverable — worktree gone
    podRepo.insert({
      id: 'mix-2',
      profileName: 'test-profile',
      task: 'Unrecoverable',
      status: 'provisioning',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/mix-2',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('mix-2', {
      worktreePath: '/tmp/worktree/mix-2',
      containerId: 'ctr-2',
    });

    // Killing state
    podRepo.insert({
      id: 'mix-3',
      profileName: 'test-profile',
      task: 'Killing',
      status: 'killing',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/mix-3',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });

    // Mock access: mix-1 exists, mix-2 does not
    mockedAccess.mockImplementation(async (p) => {
      if (String(p).includes('mix-1')) return undefined;
      throw new Error('ENOENT');
    });

    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).toContain('mix-1');
    expect(result.killed).toContain('mix-2');
    expect(result.killed).toContain('mix-3');
  });

  it('recovers validating pod directly to validated when validation passed and PR exists', async () => {
    const { deps, podRepo, enqueuedSessions, containerManager, validationRepo } =
      createReconcilerDeps();

    podRepo.insert({
      id: 'val-1',
      profileName: 'test-profile',
      task: 'Fix task',
      status: 'validating',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/val-1',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('val-1', {
      containerId: 'ctr-old',
      worktreePath: '/tmp/worktree/val-1',
      prUrl: 'https://example.com/pr/42',
    });
    validationRepo.insert('val-1', 1, makePassingValidationResult('val-1', 1));

    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).toContain('val-1');
    expect(result.killed).not.toContain('val-1');

    // Should be validated, NOT re-queued
    const pod = podRepo.getOrThrow('val-1');
    expect(pod.status).toBe('validated');
    expect(pod.containerId).toBeNull();

    // Old container should have been killed
    expect(containerManager.kill).toHaveBeenCalledWith('ctr-old');

    // Must NOT be enqueued — goes straight to validated
    expect(enqueuedSessions).not.toContain('val-1');
  });

  it('re-queues validating pod when validation passed but PR not yet created', async () => {
    const { deps, podRepo, enqueuedSessions, validationRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'val-2',
      profileName: 'test-profile',
      task: 'Fix task',
      status: 'validating',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/val-2',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('val-2', {
      containerId: 'ctr-old',
      worktreePath: '/tmp/worktree/val-2',
      prUrl: null, // no PR yet — crash happened between validation-pass and PR creation
    });
    validationRepo.insert('val-2', 1, makePassingValidationResult('val-2', 1));

    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    // Falls through to normal re-queue path
    expect(result.recovered).toContain('val-2');
    const pod = podRepo.getOrThrow('val-2');
    expect(pod.status).toBe('queued');
    expect(pod.skipAgent).toBe(true);
    expect(enqueuedSessions).toContain('val-2');
  });

  it('re-queues validating pod when no validation results exist', async () => {
    const { deps, podRepo, enqueuedSessions } = createReconcilerDeps();

    podRepo.insert({
      id: 'val-3',
      profileName: 'test-profile',
      task: 'Fix task',
      status: 'validating',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/val-3',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('val-3', {
      containerId: 'ctr-old',
      worktreePath: '/tmp/worktree/val-3',
      prUrl: 'https://example.com/pr/43',
    });
    // No validation results inserted — crash happened before validation finished

    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).toContain('val-3');
    const pod = podRepo.getOrThrow('val-3');
    expect(pod.status).toBe('queued');
    expect(pod.skipAgent).toBe(true);
    expect(enqueuedSessions).toContain('val-3');
  });

  it('re-queues validating pod when last validation result failed', async () => {
    const { deps, podRepo, enqueuedSessions, validationRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'val-4',
      profileName: 'test-profile',
      task: 'Fix task',
      status: 'validating',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/val-4',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('val-4', {
      containerId: 'ctr-old',
      worktreePath: '/tmp/worktree/val-4',
      prUrl: 'https://example.com/pr/44',
    });
    validationRepo.insert('val-4', 1, makeFailingValidationResult('val-4', 1));

    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).toContain('val-4');
    const pod = podRepo.getOrThrow('val-4');
    expect(pod.status).toBe('queued');
    expect(pod.skipAgent).toBe(true);
    expect(enqueuedSessions).toContain('val-4');
  });

  it('returns empty result when no orphaned pods exist', async () => {
    const { deps } = createReconcilerDeps();

    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).toHaveLength(0);
    expect(result.killed).toHaveLength(0);
    expect(result.skipped).toHaveLength(0);
  });

  it('ignores sandbox (non-local) pods', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'sandbox-1',
      profileName: 'test-profile',
      task: 'Sandbox task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'sandbox',
      branch: 'autopod/sandbox-1',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });

    // Even though worktree "exists", sandbox pods should be ignored
    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).not.toContain('sandbox-1');
    expect(result.killed).not.toContain('sandbox-1');
    expect(result.skipped).not.toContain('sandbox-1');

    // Pod should be untouched
    const pod = podRepo.getOrThrow('sandbox-1');
    expect(pod.status).toBe('running');
  });

  it('kills pod when reconcileSession throws unexpectedly', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'err-1',
      profileName: 'test-profile',
      task: 'Error task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/err-1',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    // No worktreePath, no containerId — access will still be called on null
    // which should trigger the "worktree missing" path → killed

    mockedAccess.mockRejectedValue(new Error('ENOENT'));

    const result = await reconcileLocalSessions(deps);

    expect(result.killed).toContain('err-1');
    const pod = podRepo.getOrThrow('err-1');
    expect(pod.status).toBe('killed');
  });
});

describe('reconcileLocalSessions — trigger param', () => {
  it('wake trigger bypasses MAX_RECOVERIES cap and does not increment recoveryCount', async () => {
    const { deps, podRepo, enqueuedSessions } = createReconcilerDeps();

    podRepo.insert({
      id: 'wake-capped',
      profileName: 'test-profile',
      task: 'Task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/wake-capped',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('wake-capped', {
      containerId: 'ctr-wake',
      worktreePath: '/tmp/worktree/wake-capped',
      recoveryCount: 5,
    });

    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions({ ...deps, trigger: 'wake' });

    expect(result.recovered).toContain('wake-capped');
    expect(result.killed).not.toContain('wake-capped');

    const pod = podRepo.getOrThrow('wake-capped');
    expect(pod.status).toBe('queued');
    // recoveryCount must NOT be incremented on wake
    expect(pod.recoveryCount).toBe(5);
    expect(enqueuedSessions).toContain('wake-capped');
  });

  it('wake trigger stamps lastRecoveryTrigger = wake before re-enqueue', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    podRepo.insert({
      id: 'wake-stamp',
      profileName: 'test-profile',
      task: 'Task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/wake-stamp',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('wake-stamp', {
      containerId: 'ctr-stamp',
      worktreePath: '/tmp/worktree/wake-stamp',
    });

    mockedAccess.mockResolvedValue(undefined);

    await reconcileLocalSessions({ ...deps, trigger: 'wake' });

    const pod = podRepo.getOrThrow('wake-stamp');
    expect(pod.lastRecoveryTrigger).toBe('wake');
  });

  it('restart trigger (default) enforces cap, increments recoveryCount, stamps lastRecoveryTrigger = restart', async () => {
    const { deps, podRepo, enqueuedSessions } = createReconcilerDeps();

    podRepo.insert({
      id: 'restart-counted',
      profileName: 'test-profile',
      task: 'Task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/restart-counted',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('restart-counted', {
      containerId: 'ctr-restart',
      worktreePath: '/tmp/worktree/restart-counted',
      recoveryCount: 1,
    });

    mockedAccess.mockResolvedValue(undefined);

    // No trigger passed → defaults to 'restart'
    const result = await reconcileLocalSessions(deps);

    expect(result.recovered).toContain('restart-counted');
    const pod = podRepo.getOrThrow('restart-counted');
    expect(pod.recoveryCount).toBe(2);
    expect(pod.lastRecoveryTrigger).toBe('restart');
    expect(enqueuedSessions).toContain('restart-counted');
  });

  it('restart trigger with recoveryCount at cap marks pod failed', async () => {
    const { deps, podRepo, enqueuedSessions } = createReconcilerDeps();

    podRepo.insert({
      id: 'restart-capped',
      profileName: 'test-profile',
      task: 'Task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/restart-capped',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });
    podRepo.update('restart-capped', {
      containerId: 'ctr-rcap',
      worktreePath: '/tmp/worktree/restart-capped',
      recoveryCount: 3,
    });

    mockedAccess.mockResolvedValue(undefined);

    const result = await reconcileLocalSessions(deps);

    expect(result.killed).toContain('restart-capped');
    const pod = podRepo.getOrThrow('restart-capped');
    expect(pod.status).toBe('failed');
    expect(enqueuedSessions).not.toContain('restart-capped');
  });

  it('migration 096: last_recovery_trigger column exists and accepts NULL, wake, restart', async () => {
    const { deps, podRepo } = createReconcilerDeps();

    // Insert a fresh pod — column should default to null
    podRepo.insert({
      id: 'col-test',
      profileName: 'test-profile',
      task: 'Task',
      status: 'running',
      model: 'opus',
      runtime: 'claude',
      executionTarget: 'local',
      branch: 'autopod/col-test',
      userId: 'user-1',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      baseBranch: null,
    });

    let pod = podRepo.getOrThrow('col-test');
    expect(pod.lastRecoveryTrigger).toBeNull();

    podRepo.update('col-test', { lastRecoveryTrigger: 'wake' });
    pod = podRepo.getOrThrow('col-test');
    expect(pod.lastRecoveryTrigger).toBe('wake');

    podRepo.update('col-test', { lastRecoveryTrigger: 'restart' });
    pod = podRepo.getOrThrow('col-test');
    expect(pod.lastRecoveryTrigger).toBe('restart');

    podRepo.update('col-test', { lastRecoveryTrigger: null });
    pod = podRepo.getOrThrow('col-test');
    expect(pod.lastRecoveryTrigger).toBeNull();

    // Verify the deps param was accepted (no TS error — this is a compile-time check)
    expect(deps).toBeDefined();
  });
});

it('retains typed infrastructure across restart without dispatching or inventing artifact recovery', async () => {
  const ctx = createTestContext();
  const enqueueSession = vi.fn();
  const containerManager = createMockContainerManager();
  try {
    ctx.podRepo.insert(
      makeSession({ id: 'infra-restart', status: 'running', completionPolicy: 'accept-findings' }),
    );
    const pod = ctx.podRepo.getOrThrow('infra-restart');
    ctx.podRepo.update(pod.id, { failureReason: 'Infrastructure blocked: Runner unavailable' });
    ctx.escalationRepo.insert({
      id: 'infra-report',
      podId: pod.id,
      type: 'report_blocker',
      timestamp: new Date().toISOString(),
      payload: {
        kind: 'infrastructure',
        lifecycleGeneration: pod.lifecycleGeneration,
        requiresResponse: false,
        description: 'Runner unavailable',
        attempted: [],
        needs: 'Autopod repair',
      },
      response: null,
    });
    const result = await reconcileLocalSessions({
      podRepo: ctx.podRepo,
      eventBus: ctx.eventBus,
      containerManager,
      enqueueSession,
      validationRepo: ctx.deps.validationRepo,
      logger,
    });
    expect(result.skipped).toContain(pod.id);
    expect(ctx.podRepo.getOrThrow(pod.id)).toMatchObject({
      status: 'running',
      failureReason: 'Infrastructure blocked: Runner unavailable',
      pendingEscalation: null,
    });
    expect(enqueueSession).not.toHaveBeenCalled();
    expect(containerManager.kill).not.toHaveBeenCalled();
    expect(ctx.podRepo.hasInfrastructureBlocker?.(pod.id)).toBe(true);
    ctx.podRepo.incrementLifecycleGeneration(pod.id);
    expect(ctx.podRepo.hasInfrastructureBlocker?.(pod.id)).toBe(false);
    expect(ctx.escalationRepo.getOrThrow('infra-report').response).toBeNull();
  } finally {
    ctx.db.close();
  }
});
