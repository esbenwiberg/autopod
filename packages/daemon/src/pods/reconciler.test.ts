import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Pod } from '@autopod/shared';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { createTestContext } from '../test-utils/mock-helpers.js';
import type { EventBus } from './event-bus.js';
import type { PodRepository } from './pod-repository.js';
import { reconcileSandboxSessions } from './reconciler.js';
import { sandboxStartupRetryInput } from './sandbox-startup-admission.js';

const logger = pino({ level: 'silent' });

function makePod(overrides: Partial<Pod> = {}): Pod {
  return {
    id: 'pod-1',
    profileName: 'sandbox-profile',
    task: 'Build in sandbox',
    status: 'running',
    model: 'opus',
    runtime: 'claude',
    executionTarget: 'sandbox',
    branch: 'autopod/pod-1',
    containerId: 'sandbox-1',
    worktreePath: '/tmp/worktree/pod-1',
    options: { agentMode: 'auto', output: 'pr', validate: true },
    ...overrides,
  } as Pod;
}

function buildDeps(
  status: 'running' | 'stopped' | 'deleted' | 'unknown',
  overrides: Partial<Pod> = {},
) {
  const pod = makePod(overrides);
  const updates: Array<Partial<Pod>> = [];
  const podRepo = {
    taskExecutions: { assertCanDelete: vi.fn() },
    deletionOwnership: { assertTaskAvailable: vi.fn() },
    getOrThrow: vi.fn(() => pod),
    list: vi.fn(({ status }: { status: Pod['status'] }) => (pod.status === status ? [pod] : [])),
    update: vi.fn((_podId: string, changes: Partial<Pod>) => {
      updates.push(changes);
      Object.assign(pod, changes);
    }),
  } as unknown as PodRepository;
  const eventBus = {
    emit: vi.fn(),
  } as unknown as EventBus;
  const sandboxContainerManager = {
    getStatus: vi.fn(async () => status),
    start: vi.fn(async () => {}),
  } as unknown as SandboxContainerManager;
  const preserveWorkspace = vi.fn(async () => {});
  const quiesceSandboxAgent = vi.fn(async () => {});
  const suspendSandbox = vi.fn(async () => {});
  const enqueueSession = vi.fn((_podId: string) => {});

  return {
    pod,
    updates,
    podRepo,
    eventBus,
    sandboxContainerManager,
    preserveWorkspace,
    quiesceSandboxAgent,
    suspendSandbox,
    enqueueSession,
  };
}

function realProvisioning(overrides: Parameters<PodRepository['update']>[1] = {}) {
  const ctx = createTestContext();
  const deps = { ...buildDeps('unknown'), podRepo: ctx.podRepo, logger };
  const { podRepo } = ctx;
  const podId = 'pod-1';
  podRepo.insert({
    id: podId,
    profileName: 'test-profile',
    task: 'Provision a sandbox',
    status: 'provisioning',
    model: 'model',
    runtime: 'copilot',
    executionTarget: 'sandbox',
    branch: 'fixture',
    userId: 'operator',
    maxValidationAttempts: 3,
    skipValidation: false,
    outputMode: 'pr',
  });
  podRepo.update(podId, overrides);
  const pod = () => podRepo.getOrThrow(podId);
  const ledger = podRepo.sandboxStartupRetries;
  if (!ledger) throw new Error('Missing durable startup ledger');
  const admit = () => {
    const { identity, bindingHash } = sandboxStartupRetryInput(pod());
    return ledger.admit(podId, pod().lifecycleGeneration, identity, bindingHash, []);
  };
  const authorize = (key = 'inspect-non-dispatch') =>
    ledger.authorize(podId, key, 'Reconciled the startup admission before retrying', {
      type: 'human',
      userId: 'operator',
    });
  return { ctx, deps, pod, ledger, admit, authorize };
}

describe('reconcileSandboxSessions', () => {
  it('retains a durable worker claim before inspecting or mutating its sandbox after restart', async () => {
    const ctx = createTestContext();
    const deps = buildDeps('running');
    try {
      ctx.podRepo.insert({
        id: 'pod-1',
        profileName: 'test-profile',
        task: 'Preserve unresolved sandbox worker',
        status: 'running',
        model: 'model',
        runtime: 'copilot',
        executionTarget: 'sandbox',
        branch: 'retained',
        userId: 'operator',
        maxValidationAttempts: 3,
        skipValidation: false,
        outputMode: 'pr',
      });
      ctx.podRepo.update('pod-1', {
        containerId: 'original-sandbox',
        worktreePath: '/tmp/retained',
      });
      ctx.podRepo.taskExecutions?.beginRun('pod-1', 1, 1, {
        runtime: 'copilot',
        model: 'model',
        providerAccountId: null,
      });
      await reconcileSandboxSessions({ ...deps, podRepo: ctx.podRepo, logger });
      expect(deps.sandboxContainerManager.getStatus).not.toHaveBeenCalled();
      expect(deps.preserveWorkspace).not.toHaveBeenCalled();
      expect(deps.quiesceSandboxAgent).not.toHaveBeenCalled();
      expect(deps.suspendSandbox).not.toHaveBeenCalled();
      expect(deps.enqueueSession).not.toHaveBeenCalled();
      expect(ctx.podRepo.getOrThrow('pod-1')).toMatchObject({
        status: 'running',
        containerId: 'original-sandbox',
        worktreePath: '/tmp/retained',
        lastCorrectionMessage: expect.stringContaining('ownership remains unresolved'),
      });
    } finally {
      ctx.db.close();
    }
  });

  it.each([
    false,
    true,
  ])('retains interrupted artifact collection without resuming the sandbox (published=%s)', async (published) => {
    const deps = buildDeps('running', {
      lifecycleGeneration: 1,
      options: { agentMode: 'auto', output: 'artifact', validate: false },
      containerId: published ? null : 'sandbox-1',
      worktreePath: null,
      artifactsPath: published ? '/saved/artifact-snapshot' : null,
      finalization: {
        generation: 1,
        cycle: 1,
        phase: 'preserving',
        agentSettledAt: '2026-09-07T10:00:00Z',
        result: 'Report complete',
        pendingDecisionId: null,
        sourcePreservedAt: published ? '2026-09-07T10:01:00Z' : null,
      },
    });
    await reconcileSandboxSessions({ ...deps, logger });
    expect(deps.pod.status).toBe('failed');
    expect(deps.pod.containerId).toBe(published ? null : 'sandbox-1');
    expect(deps.pod.artifactsPath).toBe(published ? '/saved/artifact-snapshot' : null);
    expect(deps.preserveWorkspace).not.toHaveBeenCalled();
    expect(deps.quiesceSandboxAgent).not.toHaveBeenCalled();
    expect(deps.suspendSandbox).not.toHaveBeenCalled();
    expect(deps.enqueueSession).not.toHaveBeenCalled();
    expect(deps.sandboxContainerManager.start).not.toHaveBeenCalled();
  });
  it.each([
    'running',
    'stopped',
    'unknown',
    'deleted',
  ] as const)('retains unanswered triage when sandbox status is %s after restart', async (status) => {
    const deps = buildDeps(status, {
      status: 'awaiting_input',
      pendingEscalation: {
        id: 'selection',
        podId: 'pod-1',
        type: 'ask_human',
        timestamp: new Date().toISOString(),
        payload: { question: 'Select repairs' },
        response: null,
      },
    });
    await reconcileSandboxSessions({ ...deps, logger });
    expect(deps.pod.status).toBe('awaiting_input');
    expect(deps.pod.pendingEscalation?.id).toBe('selection');
    expect(deps.enqueueSession).not.toHaveBeenCalled();
  });
  it.each([
    false,
    true,
  ])('re-queues only an admitted non-dispatch with worktree=%s', async (withWorktree) => {
    const worktreePath = withWorktree
      ? await mkdtemp(path.join(tmpdir(), 'autopod-reconcile-'))
      : null;
    const f = realProvisioning({ worktreePath, skipAgent: true });
    try {
      f.admit();
      f.ledger.recoverInterrupted();
      f.authorize();
      const startup = f.ledger.state('pod-1');
      await reconcileSandboxSessions(f.deps);
      await reconcileSandboxSessions(f.deps);
      expect(f.pod()).toMatchObject({
        status: 'queued',
        containerId: null,
        worktreePath,
        recoveryWorktreePath: worktreePath,
        recoveryCount: 1,
        lastRecoveryTrigger: 'restart',
        skipAgent: true,
      });
      expect(f.ledger.state('pod-1')).toEqual(startup);
      expect(f.deps.enqueueSession).toHaveBeenCalledExactlyOnceWith('pod-1');
      expect(f.deps.sandboxContainerManager.getStatus).not.toHaveBeenCalled();
    } finally {
      f.ctx.db.close();
      if (worktreePath) await rm(worktreePath, { recursive: true, force: true });
    }
  });

  it.each([
    false,
    true,
  ])('holds a non-dispatch when admission is refused (restart closed=%s)', async (closed) => {
    const f = realProvisioning();
    try {
      f.admit();
      if (closed) f.ledger.recoverInterrupted();
      const startup = f.ledger.state('pod-1');
      await reconcileSandboxSessions(f.deps);
      expect(f.pod()).toMatchObject({
        status: 'failed',
        failureReason: expect.stringContaining(
          'startup was not dispatched, but the retry ledger blocks',
        ),
      });
      expect(f.ledger.state('pod-1')).toEqual(startup);
      expect(f.deps.enqueueSession).not.toHaveBeenCalled();
    } finally {
      f.ctx.db.close();
    }
  });

  it('holds a legacy provisioning row with neither ID nor admission', async () => {
    const f = realProvisioning();
    try {
      await reconcileSandboxSessions(f.deps);
      expect(f.pod()).toMatchObject({
        status: 'failed',
        containerId: null,
        failureReason: expect.stringContaining('allocation is unverified'),
      });
      expect(f.deps.enqueueSession).not.toHaveBeenCalled();
    } finally {
      f.ctx.db.close();
    }
  });

  it('states why the daemon restarted when the previous process ended unexpectedly', async () => {
    const f = realProvisioning();
    const restartCause =
      'The previous daemon process ended without a stop request (crash or kill). It was last seen at 2026-12-01T11:28:40.000Z using 15.0 GiB of 16.0 GiB host memory, which points to the host running out of memory.';
    try {
      await reconcileSandboxSessions({ ...f.deps, restartCause });
      const reason = f.pod().failureReason;
      expect(reason).toMatch(
        /^Sandbox provisioning held after daemon restart: allocation is unverified/,
      );
      expect(reason?.endsWith(` ${restartCause}`)).toBe(true);
      expect(f.pod().lastCorrectionMessage).toBe(reason);
      expect(f.deps.eventBus.emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'pod.agent_activity',
          event: expect.objectContaining({ message: reason }),
        }),
      );
    } finally {
      f.ctx.db.close();
    }
  });

  it('keeps the first recorded restart cause when a held pod is inspected after later restarts', async () => {
    // A recorded worktree keeps the held pod in provisioning, so every start sees it again.
    const f = realProvisioning({ worktreePath: '/tmp/autopod-held-worktree' });
    try {
      await reconcileSandboxSessions({ ...f.deps, restartCause: 'First restart cause.' });
      const held = f.pod();
      expect(held).toMatchObject({
        status: 'provisioning',
        failureReason: expect.stringMatching(/allocation is unverified.* First restart cause\.$/),
      });
      const emitted = vi.mocked(f.deps.eventBus.emit).mock.calls.length;

      await reconcileSandboxSessions({ ...f.deps, restartCause: 'Second restart cause.' });
      await reconcileSandboxSessions(f.deps);

      expect(f.pod().failureReason).toBe(held.failureReason);
      expect(f.deps.eventBus.emit).toHaveBeenCalledTimes(emitted);
    } finally {
      f.ctx.db.close();
    }
  });

  it('does not use a newer unstarted admission to dismiss an earlier unresolved start', async () => {
    const f = realProvisioning();
    try {
      f.ledger.start(f.admit().id);
      f.ledger.recoverInterrupted();
      f.authorize('first');
      f.admit();
      f.ledger.recoverInterrupted();
      f.authorize('second');
      await reconcileSandboxSessions(f.deps);
      expect(f.pod().failureReason).toContain('allocation is unverified');
      expect(f.deps.enqueueSession).not.toHaveBeenCalled();
    } finally {
      f.ctx.db.close();
    }
  });

  it('discards stale recovery before requeue without parking its replacement', async () => {
    const worktreePath = await mkdtemp(path.join(tmpdir(), 'autopod-reconcile-'));
    const f = realProvisioning({ worktreePath });
    try {
      f.admit();
      f.ledger.recoverInterrupted();
      f.authorize();
      const preview = f.ledger.preview.bind(f.ledger);
      vi.spyOn(f.ledger, 'preview').mockImplementationOnce((...args) => {
        const result = preview(...args);
        f.ctx.podRepo.incrementLifecycleGeneration('pod-1');
        f.ctx.podRepo.update('pod-1', { containerId: 'replacement' });
        return result;
      });
      await reconcileSandboxSessions(f.deps);
      expect(f.pod()).toMatchObject({
        status: 'provisioning',
        containerId: 'replacement',
        failureReason: null,
      });
      expect(f.deps.enqueueSession).not.toHaveBeenCalled();
    } finally {
      f.ctx.db.close();
      await rm(worktreePath, { recursive: true, force: true });
    }
  });

  it('fails a replayable non-dispatch after the bounded restart-recovery cap', async () => {
    const f = realProvisioning({ recoveryCount: 3 });
    try {
      f.admit();
      f.ledger.recoverInterrupted();
      f.authorize();
      await reconcileSandboxSessions(f.deps);
      expect(f.pod()).toMatchObject({
        status: 'failed',
        failureReason: expect.stringContaining('recovery limit'),
      });
      expect(f.deps.enqueueSession).not.toHaveBeenCalled();
    } finally {
      f.ctx.db.close();
    }
  });

  it('quiesces, preserves, and suspends a still-running sandbox before parking it', async () => {
    const deps = buildDeps('running');

    await reconcileSandboxSessions({ ...deps, logger });

    expect(deps.quiesceSandboxAgent).toHaveBeenCalledWith('pod-1');
    expect(deps.preserveWorkspace).toHaveBeenCalledWith('pod-1');
    expect(deps.suspendSandbox).toHaveBeenCalledWith('pod-1');
    expect(deps.updates).toContainEqual(
      expect.objectContaining({
        status: 'paused',
        pauseReason: null,
        lastCorrectionMessage: expect.stringContaining('sandbox is suspended'),
        lastRecoveryTrigger: 'restart',
      }),
    );
  });

  it('adds the restart cause to the reason of a preserved sandbox', async () => {
    const deps = buildDeps('running');

    await reconcileSandboxSessions({ ...deps, logger, restartCause: 'Restart cause.' });

    expect(deps.updates).toContainEqual(
      expect.objectContaining({
        status: 'paused',
        lastCorrectionMessage:
          'Sandbox workspace and session were preserved after daemon restart. The sandbox is suspended and will resume in place when work continues. Restart cause.',
      }),
    );
  });

  it('preserves an already-paused sandbox left by an earlier restart', async () => {
    const deps = buildDeps('running');
    deps.pod.status = 'paused';

    await reconcileSandboxSessions({ ...deps, logger });

    expect(deps.preserveWorkspace).toHaveBeenCalledWith('pod-1');
    expect(deps.updates).toContainEqual(
      expect.objectContaining({ status: 'paused', pauseReason: null }),
    );
  });

  it('resumes, quiesces, preserves, and suspends a stopped sandbox before parking it', async () => {
    const deps = buildDeps('stopped');

    await reconcileSandboxSessions({ ...deps, logger });

    expect(deps.sandboxContainerManager.start).toHaveBeenCalledWith('sandbox-1', {
      assertCurrent: expect.any(Function),
    });
    const options = vi.mocked(deps.sandboxContainerManager.start).mock.calls[0]?.[1];
    expect(options?.assertCurrent).toBeTypeOf('function');
    // Reconciliation parks the task after start, invalidating its captured status.
    expect(() => options?.assertCurrent?.()).toThrow();
    expect(deps.quiesceSandboxAgent).toHaveBeenCalledWith('pod-1');
    expect(deps.preserveWorkspace).toHaveBeenCalledWith('pod-1');
    expect(deps.suspendSandbox).toHaveBeenCalledWith('pod-1');
    expect(deps.updates).toContainEqual(
      expect.objectContaining({
        status: 'paused',
        pauseReason: null,
        lastCorrectionMessage: expect.stringContaining('sandbox is suspended'),
        lastRecoveryTrigger: 'restart',
      }),
    );
  });

  it('retains the sandbox and fails closed when preservation fails', async () => {
    const deps = buildDeps('running');
    deps.preserveWorkspace.mockRejectedValueOnce(new Error('sync unavailable'));

    await reconcileSandboxSessions({ ...deps, logger });

    expect(deps.updates).toContainEqual(
      expect.objectContaining({
        status: 'failed',
        lastCorrectionMessage: expect.stringContaining('sandbox was retained'),
      }),
    );
    expect(deps.updates).not.toContainEqual(expect.objectContaining({ status: 'killed' }));
  });

  it('parks an unknown sandbox for recovery without killing it', async () => {
    const deps = buildDeps('unknown');

    await reconcileSandboxSessions({ ...deps, logger });

    expect(deps.updates).toContainEqual(
      expect.objectContaining({
        status: 'paused',
        lastCorrectionMessage: expect.stringContaining('status is unavailable'),
      }),
    );
    expect(deps.updates).not.toContainEqual(expect.objectContaining({ status: 'killing' }));
    expect(deps.updates).not.toContainEqual(expect.objectContaining({ status: 'killed' }));
  });

  it('marks a confirmed deleted sandbox as killed without attempting preservation', async () => {
    const deps = buildDeps('deleted');
    deps.pod.status = 'paused';

    await reconcileSandboxSessions({ ...deps, logger });

    expect(deps.sandboxContainerManager.start).not.toHaveBeenCalled();
    expect(deps.preserveWorkspace).not.toHaveBeenCalled();
    expect(deps.updates).toContainEqual(expect.objectContaining({ status: 'killed' }));
    expect(deps.eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'pod.status_changed',
        previousStatus: 'paused',
        newStatus: 'killed',
      }),
    );
  });
});
