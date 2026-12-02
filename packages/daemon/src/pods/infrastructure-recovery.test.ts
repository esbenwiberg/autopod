import { AsyncResource } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { InfrastructureRecoveryRequest } from '@autopod/shared';
import Dockerode from 'dockerode';
import Fastify from 'fastify';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../api/error-handler.js';
import { authPlugin } from '../api/plugins/auth.js';
import { checkpointRecoveryRoutes } from '../api/routes/checkpoint-recovery.js';
import {
  type RetainedExecutionSelection,
  retainedContinuationLaunch,
} from '../configuration/retained-continuation-launch.js';
import { DockerContainerManager } from '../containers/docker-container-manager.js';
import { environmentImageKey } from '../images/environment-image-key.js';
import type { PrManager } from '../interfaces/pr-manager.js';
import {
  materializeCheckpointFixture,
  recordPreValidationInfrastructure,
  retainedCheckpointFixture,
} from '../test-utils/retained-checkpoint-helpers.js';
import { terminationAuth } from '../test-utils/termination-reconciliation-helpers.js';
import { INTEGRATION_TEST_TIMEOUT_MS } from '../test-utils/test-budgets.js';
import { ReviewerRunRepository } from '../validation/reviewer-run-repository.js';
import { LocalWorktreeManager } from '../worktrees/local-worktree-manager.js';
import { createCompletionGuards } from './completion-guards.js';
import { createSessionBridge } from './pod-bridge-impl.js';
import { createPodManager } from './pod-manager.js';
import { createRetainedCheckpointRecovery } from './retained-checkpoint-recovery.js';
import {
  assertCheckpointResourceNotRetained,
  checkpointHash,
  checkpointResourceIdentity,
  createRetainedCheckpointRepository,
} from './retained-checkpoint-repository.js';
import { assertSourceDeliveryAllowed } from './source-custody-guards.js';

// Built on the real-Git retained checkpoint fixture: real pod manager and Git, 1-4 s per test.
vi.setConfig({ testTimeout: INTEGRATION_TEST_TIMEOUT_MS });

const exec = promisify(execFile);
const fixtures: Awaited<ReturnType<typeof retainedCheckpointFixture>>[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.recovery.wait(f.input.id);
    if (f.ctx.db.open) f.ctx.db.close();
    await rm(f.root, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});
async function fixture(mode: 'checks' | 'rework' = 'checks', linkedFix = false) {
  const f = await retainedCheckpointFixture(
    'validation',
    true,
    false,
    true,
    'local',
    undefined,
    undefined,
    undefined,
    linkedFix,
  );
  fixtures.push(f);
  const launch = f.ctx.deps.launchConfiguration;
  if (!launch) throw new Error('Missing native launch');
  f.deps.readLaunch = launch.read;
  f.deps.executionSettings = launch.executionSettings;
  if (f.actor.type === 'human') f.actor.userId = 'operator-oid';
  f.deps.executionForPod = () => launch.executionSettings(launch.read(f.podId)!);
  recordPreValidationInfrastructure(f);
  await materializeCheckpointFixture(f);
  vi.stubEnv('DATA_DIR', f.root);
  let stopped = false;
  vi.mocked(f.cm.getStatus).mockImplementation(async (id) =>
    id === f.containerId ? (stopped ? 'stopped' : 'running') : 'running',
  );
  vi.mocked(f.cm.stop).mockImplementation(async (id) => {
    if (id !== f.containerId) return; // normal post-validation replacement stop is separate
    const op = f.recovery.list(f.podId)[0];
    expect(op?.prepared).toBeTruthy();
    expect(op?.infrastructure?.stopDispatched).toBe(true);
    expect(() => assertCheckpointResourceNotRetained(f.ctx.db, id)).toThrow();
    stopped = true;
  });
  const real = new LocalWorktreeManager({
    cacheDir: path.join(f.root, 'cache'),
    worktreeDir: path.join(f.root, 'unused'),
    logger: f.ctx.deps.logger,
  });
  f.worktrees.assertSourceDescendsFrom = real.assertSourceDescendsFrom.bind(real);
  f.worktrees.selectRetainedContinuationSource = vi.fn(async (input) => {
    const source = await f.worktrees.inspectSourceAdoption(input.worktreePath, input.branch);
    return { head: source.commitSha, tree: source.treeSha, baseCommitSha: f.input.checkpointHead };
  });
  f.recovery = createRetainedCheckpointRecovery(f.deps);
  const content =
    'Pinned, credential-free source context: fix the implementation against the actual upstream schema. Preserve the original task and checks.';
  const request: InfrastructureRecoveryRequest = {
    ...f.input,
    mode,
    qualification:
      'Owner inspected the reported runner/source limitation and selected preserved-source recovery with normal checks and review.',
    ...(mode === 'rework'
      ? { instructions: { content, sha256: createHash('sha256').update(content).digest('hex') } }
      : {}),
  };
  f.ctx.podRepo.taskRetries!.authorize(
    f.podId,
    'fresh-checks',
    'One fresh validation, separate from source selection and worker accounting',
    f.actor,
  );
  return {
    ...f,
    launch,
    request,
    stopped: () => stopped,
    markStopped: () => {
      stopped = true;
    },
  };
}
function linkedParent(f: Awaited<ReturnType<typeof fixture>>) {
  const id = f.pod().linkedPodId;
  if (!id) throw new Error('Missing native fix parent');
  return () => f.ctx.podRepo.getOrThrow(id);
}
function passingReview(f: Awaited<ReturnType<typeof fixture>>) {
  const validate = vi.mocked(f.ctx.validationEngine.validate).getMockImplementation();
  if (!validate) throw new Error('Missing validation mock');
  vi.mocked(f.ctx.validationEngine.validate).mockImplementation(async (config) => ({
    ...(await validate(config)),
    taskReview: {
      status: 'pass',
      reasoning: 'New independent review of exact selected source',
      issues: [],
      model: 'fixture-reviewer',
      screenshots: [],
      diff: config.diff,
    },
  }));
}

async function retainedReviewFailure(
  kind: 'infrastructure' | 'critic' | 'checks' | 'missing-typed-evidence' = 'infrastructure',
) {
  const f = await fixture();
  const resources = new Map<string, string>();
  const running = new Set<string>();
  const status = vi.mocked(f.cm.getStatus).getMockImplementation();
  const stop = vi.mocked(f.cm.stop).getMockImplementation();
  assert(status && stop);
  vi.mocked(f.cm.spawn).mockImplementation(async (config) => {
    const id = String(resources.size + 2).repeat(64);
    assert(config.resourceIdentity);
    resources.set(id, config.resourceIdentity);
    running.add(id);
    return id;
  });
  vi.mocked(f.cm.getStatus).mockImplementation(async (id) =>
    resources.has(id) ? (running.has(id) ? 'running' : 'stopped') : status(id),
  );
  vi.mocked(f.cm.stop).mockImplementation(async (id) => {
    if (!resources.has(id)) return stop(id);
    running.delete(id);
  });
  f.cm.getResourceKey.mockImplementation(async (id?: string) =>
    id && resources.has(id) ? JSON.stringify(['docker', 'fixture', id]) : f.resourceKey,
  );
  f.cm.getExecutionMetadata = vi.fn(async (id) => ({
    podId: f.podId,
    resourceIdentity: resources.get(id),
    imageDigest: null,
    memoryLimitBytes: null,
    cpuLimit: null,
    networkMode: null,
  }));
  f.ctx.podRepo.update(f.podId, { maxValidationAttempts: 1 });
  const validate = vi.mocked(f.ctx.validationEngine.validate);
  const run = validate.getMockImplementation();
  assert(run);
  validate.mockImplementationOnce(async (config) => ({
    ...(await run(config)),
    overall: 'fail',
    ...(kind === 'critic'
      ? {
          taskReview: {
            status: 'fail',
            reasoning: 'Real critic verdict, not an infrastructure failure',
            issues: ['Product defect'],
            model: 'fixture-reviewer',
            screenshots: [],
            diff: config.diff,
          },
        }
      : {
          setup: { status: 'pass', output: '', duration: 1 },
          test: { status: kind === 'checks' ? 'fail' : 'pass', duration: 1 },
          factValidation: { status: 'pass', results: [] },
          reviewSkipKind: 'review-failed',
          ...(kind === 'missing-typed-evidence'
            ? {}
            : {
                infrastructureFailure: {
                  phase: 'review',
                  code: 'REVIEW_UNAVAILABLE',
                  message: 'Reviewer could not allocate a Docker bridge',
                  retryable: false,
                },
              }),
        }),
  }));
  await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
  await f.recovery.wait(f.request.id);
  await f.manager.processPod(f.podId);
  const [prior] = f.recovery.list(f.podId);
  assert(prior?.checked?.source);
  expect(f.pod().status).toBe('review_required');
  expect(prior.checked.result.overall).toBe('fail');
  expect(prior.blocked).toBeNull();
  const { checked } = prior;
  const request = {
    ...f.request,
    id: 'checks-after-review-failure',
    expectedGeneration: 2,
    expectedResultHash: checked.resultHash,
    checkpointHead: prior.checked.source.head,
  };
  return { f, prior, checked, request };
}

async function failedRepairFixture() {
  const f = await fixture('rework');
  qualifiedExecution(f);
  delivery(f);
  const validate = vi.mocked(f.ctx.validationEngine.validate).getMockImplementation()!;
  vi.mocked(f.ctx.validationEngine.validate).mockImplementation(async (config) => ({
    ...(await validate(config)),
    overall: 'fail',
    test: { status: 'fail', stdout: 'Fresh real check failed', stderr: '', duration: 1 },
  }));
  await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
  await f.recovery.wait(f.input.id);
  await f.manager.processPod(f.podId);
  return { f, first: f.recovery.list(f.podId)[0]! };
}
function qualifiedExecution(f: Awaited<ReturnType<typeof fixture>>) {
  const parent = f.launch.read(f.podId)!;
  const environment = { ...parent.environment, template: 'node24' as const };
  const resolvedEnvironment = {
    ...parent.resolvedEnvironment,
    pinnedBase: `sha256:${'a'.repeat(64)}`,
  };
  resolvedEnvironment.imageKey = environmentImageKey({ environment, ...resolvedEnvironment });
  const selection: RetainedExecutionSelection = {
    profileId: 'qualified-local',
    parentDigest: parent.digest,
    environment,
    resolvedEnvironment,
    target: 'local',
    main: parent.resolvedExecution.main,
    resolvedExecution: parent.resolvedExecution,
    digest: '',
  };
  selection.digest = retainedContinuationLaunch(parent, f.podId, selection).digest;
  f.deps.previewExecution = async () => structuredClone(selection);
  f.request.executionProfileId = selection.profileId;
  f.request.expectedExecutionDigest = selection.digest;
  return { parent, selection };
}
function delivery(f: Awaited<ReturnType<typeof fixture>>) {
  const target = {
    repository: f.deps.executionForPod(f.pod()).repoUrl.replace(/\.git$/, ''),
    branch: f.pod().branch,
    baseBranch: 'main',
  };
  const source = async () =>
    f.worktrees.inspectSourceAdoption(f.pod().worktreePath!, f.pod().branch);
  vi.mocked(f.ctx.worktreeManager.inspectSource).mockImplementation(async (_dir, branch) => ({
    ...(await source()),
    branch,
  }));
  vi.mocked(f.ctx.worktreeManager.pushBranch).mockImplementation(async (_dir, branch, options) => {
    const snapshot = await source();
    const receipt = {
      ...snapshot,
      branch,
      repository: target.repository,
      remoteRef: `refs/heads/${branch}`,
      observedRemoteCommitSha: snapshot.commitSha,
      observedAt: new Date().toISOString(),
    };
    options?.onPrepared?.(receipt);
    return receipt;
  });
  let merged = false;
  const provider = {
    findPr: vi.fn<NonNullable<PrManager['findPr']>>(async () => null),
    createPr: vi.fn<PrManager['createPr']>(async () => ({
      url: `${target.repository}/pull/27`,
      usedFallback: false,
    })),
    getPrStatus: vi.fn<PrManager['getPrStatus']>(async () => ({
      merged,
      open: !merged,
      ciFailures: [],
      reviewComments: [],
      headSha: (await source()).commitSha,
      sourceTarget: target,
      reviewDecision: 'APPROVED',
      mergeBlocked: false,
    })),
    mergePr: vi.fn<PrManager['mergePr']>(async (config) => {
      config.onPrepared?.();
      merged = true;
      return {
        merged: true,
        autoMergeScheduled: false,
        source: {
          headSha: config.expectedHeadSha!,
          target: config.expectedTarget!,
          observedAt: new Date().toISOString(),
        },
      };
    }),
  } satisfies PrManager;
  f.ctx.deps.prManagerFactory = () => provider;
  f.manager = createPodManager(f.ctx.deps);
  return provider;
}
async function publishAndComplete(
  f: Awaited<ReturnType<typeof fixture>>,
  provider: ReturnType<typeof delivery>,
) {
  await expect(
    f.manager.approveSession(f.podId, { actor: { type: 'automation', id: 'not-an-approval' } }),
  ).rejects.toThrow('fresh authenticated human approval');
  await f.manager.approveSession(f.podId, {
    publishOnly: true,
    actor: f.actor,
    reason:
      'Publish this exact freshly checked and independently reviewed source, without merge authority',
  });
  expect(f.pod().status).toBe('validated');
  expect(f.pod().prUrl).toContain('/pull/27');
  expect(provider.createPr).toHaveBeenCalledTimes(1);
  expect(provider.mergePr).not.toHaveBeenCalled();
  await f.manager.approveSession(f.podId, {
    actor: f.actor,
    reason: 'Approve the published exact source for normal provider-confirmed delivery',
  });
  expect(f.pod().status, f.pod().failureReason ?? '').toBe('complete');
  expect(provider.mergePr).toHaveBeenCalledTimes(1);
  expect(f.cm.kill).not.toHaveBeenCalledWith(f.containerId);
  expect(() => assertCheckpointResourceNotRetained(f.ctx.db, f.containerId)).toThrow();
}

describe('qualified infrastructure recovery from real incident shapes', () => {
  function bridgeFor(f: Awaited<ReturnType<typeof fixture>>) {
    return createSessionBridge({
      podManager: f.manager,
      podRepo: f.ctx.podRepo,
      eventBus: f.ctx.eventBus,
      escalationRepo: f.ctx.escalationRepo,
      nudgeRepo: f.ctx.nudgeRepo,
      profileStore: f.ctx.profileStore,
      containerManagerFactory: f.ctx.deps.containerManagerFactory,
      pendingRequestsByPod: new Map(),
      logger: f.ctx.deps.logger,
    });
  }

  it('lends MCP reporting only to the exact live infrastructure worker and revokes stale scopes', async () => {
    const f = await fixture('rework');
    qualifiedExecution(f);
    delivery(f);
    passingReview(f);
    const bridge = bridgeFor(f);
    const repo = f.ctx.podRepo.retainedCheckpoints!;
    let finishLate: () => void = () => {};
    const lateGate = new Promise<void>((resolve) => {
      finishLate = resolve;
    });
    let lateReport: Promise<void> = Promise.resolve();
    const requestScope = new AsyncResource('independent-worker-mcp');
    vi.mocked(f.ctx.runtime.spawn).mockImplementation(async function* () {
      // A different request does not inherit the manager's privileged async context.
      requestScope.runInAsyncScope(() => {
        expect(() => bridge.reportProgress(f.podId, 'Unowned', 'No borrowed scope', 1, 2)).toThrow(
          'Checkpoint recovery owns',
        );
        repo.withWorkerScope(f.podId, () => {
          bridge.reportPlan(f.podId, 'Integrate preserved source', ['Reconcile current base']);
          bridge.reportProgress(f.podId, 'Integration', 'Current worker can report', 1, 2);
          bridge.reportTaskSummary(f.podId, 'Current repair report', []);
        });
      });
      expect(f.pod().plan?.summary).toBe('Integrate preserved source');
      expect(f.pod().progress?.description).toBe('Current worker can report');
      const record = repo.latest(f.podId)!;
      const worker = record.infrastructure!.worker!;
      // Reload the repository module to model a new daemon process without
      // changing immutable worker evidence or granting the new process a scope.
      vi.resetModules();
      const restarted = (
        await import('./retained-checkpoint-repository.js')
      ).createRetainedCheckpointRepository(f.ctx.db);
      expect(() => restarted.withWorkerScope(f.podId, () => {})).toThrow(
        'No current infrastructure repair worker',
      );
      for (const column of ['container_id', 'worktree_path', 'lifecycle_generation'] as const) {
        const prior = f.ctx.db
          .prepare(`SELECT ${column} AS value FROM pods WHERE id=?`)
          .get(f.podId) as { value: string | number };
        f.ctx.db
          .prepare(`UPDATE pods SET ${column}=? WHERE id=?`)
          .run(column === 'lifecycle_generation' ? 99 : 'foreign', f.podId);
        try {
          expect(() => repo.withWorkerScope(f.podId, () => {})).toThrow(
            'No current infrastructure repair worker',
          );
        } finally {
          f.ctx.db.prepare(`UPDATE pods SET ${column}=? WHERE id=?`).run(prior.value, f.podId);
        }
      }
      f.ctx.db
        .prepare(
          "UPDATE task_agent_runs SET failure_category='execution_termination_unverified' WHERE id=?",
        )
        .run(worker.runId);
      try {
        expect(() => repo.withWorkerScope(f.podId, () => {})).toThrow(
          'No current infrastructure repair worker',
        );
      } finally {
        f.ctx.db
          .prepare('UPDATE task_agent_runs SET failure_category=NULL WHERE id=?')
          .run(worker.runId);
      }
      repo.withWorkerScope(f.podId, () => {
        lateReport = lateGate.then(() => {
          f.ctx.podRepo.update(f.podId, {
            progress: {
              phase: 'Late',
              description: 'Must not write',
              currentPhase: 2,
              totalPhases: 2,
            },
          });
        });
      });
      yield {
        type: 'complete' as const,
        timestamp: new Date().toISOString(),
        result: 'Reported; checks remain required',
      };
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    await f.manager.processPod(f.podId).catch((error) => {
      throw new Error(
        JSON.stringify({ failure: f.pod().failureReason, finalization: f.pod().finalization }),
        { cause: error },
      );
    });
    expect(f.pod().status, f.pod().failureReason ?? '').toBe('validated');
    expect(() => repo.withWorkerScope(f.podId, () => {})).toThrow(
      'No current infrastructure repair worker',
    );
    finishLate();
    await expect(lateReport).rejects.toThrow('No current infrastructure repair worker');
    expect(f.cm.kill).not.toHaveBeenCalledWith(f.containerId);
    requestScope.emitDestroy();
  });

  async function blockedRepairFixture() {
    const f = await fixture('rework');
    f.cm.getResourceKey = vi.fn(async (id) => JSON.stringify(['docker', 'fixture-engine', id]));
    vi.mocked(f.cm.spawn).mockResolvedValueOnce('a'.repeat(64));
    qualifiedExecution(f);
    delivery(f);
    const bridge = bridgeFor(f);
    vi.mocked(f.ctx.runtime.spawn).mockImplementation(async function* () {
      const cwd = f.pod().worktreePath!;
      await writeFile(path.join(cwd, 'source.ts'), 'Preserved completed repair\n');
      await exec('git', ['add', 'source.ts'], { cwd });
      await exec(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          'Preserve repair before reviewer infrastructure failure',
        ],
        { cwd },
      );
      f.ctx.podRepo.retainedCheckpoints!.withWorkerScope(f.podId, () => {
        bridge.createEscalation({
          id: 'repair-reviewer-timeout',
          podId: f.podId,
          type: 'report_blocker',
          timestamp: new Date().toISOString(),
          response: null,
          payload: {
            kind: 'infrastructure',
            owner: 'autopod',
            phase: 'Review',
            requiresResponse: false,
            description: 'Reviewer timed out; no review pass',
            attempted: ['One isolated reviewer'],
            needs: 'Repair reviewer and run fresh checks',
          },
        });
        bridge.reportTaskSummary(
          f.podId,
          'Source complete; fresh independent checks still needed',
          [],
        );
      });
      yield {
        type: 'complete' as const,
        timestamp: new Date().toISOString(),
        result: 'Retained repair',
      };
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    await expect(f.manager.processPod(f.podId)).rejects.toMatchObject({
      code: 'CHECKPOINT_CHECKS_UNVERIFIED',
    });
    const first = f.recovery.list(f.podId)[0]!;
    const resource = f.pod().containerId!;
    const stopped = new Set([f.containerId]);
    vi.mocked(f.cm.getStatus).mockImplementation(async (id) =>
      stopped.has(id) ? 'stopped' : 'running',
    );
    vi.mocked(f.cm.stop).mockImplementation(async (id) => {
      expect(() => assertCheckpointResourceNotRetained(f.ctx.db, id)).toThrow();
      stopped.add(id);
    });
    f.cm.getExecutionMetadata = vi.fn(async () => ({
      podId: f.podId,
      resourceIdentity: checkpointResourceIdentity(f.podId, first.id, f.pod().lifecycleGeneration),
      imageDigest: null,
      memoryLimitBytes: null,
      cpuLimit: null,
      networkMode: null,
    }));
    const selection = f.ctx.podRepo.retainedCheckpoints!.selectionEvidence(f.pod())!;
    const source = await f.worktrees.inspectSourceAdoption(f.pod().worktreePath!, f.pod().branch);
    const request: InfrastructureRecoveryRequest = {
      id: 'blocked-repair-checks',
      expectedGeneration: selection.expectedGeneration,
      expectedResultHash: selection.expectedResultHash,
      checkpointHead: source.commitSha,
      mode: 'checks',
      reason: 'Select the exact settled preserved repair for fresh checks only',
      qualification:
        'Reviewer execution repaired; retain original failure and require new independent checks',
    };
    return { f, first, request, source, resource };
  }

  it('hands off a settled blocked repair to explicit fresh checks without another worker', async () => {
    const { f, first, request, source, resource } = await blockedRepairFixture();
    const before = f.ctx.podRepo.taskExecutions!.snapshot(f.podId);
    expect(first.blocked?.code).toBe('CHECKPOINT_CHECKS_UNVERIFIED');
    expect(first.infrastructure?.candidate).toBeNull();
    expect(first.checked).toBeNull();
    passingReview(f);
    const reopened = createRetainedCheckpointRecovery(f.deps);
    await Promise.all([
      reopened.recoverInfrastructure(f.podId, request, f.actor),
      reopened.recoverInfrastructure(f.podId, request, f.actor),
    ]);
    await reopened.wait(request.id);
    const next = reopened.list(f.podId)[0]!;
    expect(next.blocked).toBeNull();
    expect(next.binding.continuation?.infrastructure).toMatchObject({
      predecessorBlockedRepairId: first.id,
      predecessorBlockedRepairHash: checkpointHash(first),
    });
    expect(next.prepared?.head).toBe(source.commitSha);
    expect(next.activated?.generation).toBe(3);
    await createRetainedCheckpointRecovery(f.deps).recoverInfrastructure(f.podId, request, f.actor);
    expect(vi.mocked(f.cm.stop).mock.calls.filter(([id]) => id === resource)).toHaveLength(1);
    vi.mocked(f.cm.spawn).mockResolvedValueOnce('c'.repeat(64));
    await f.manager.processPod(f.podId);
    expect(f.pod().status).toBe('validated');
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    expect(f.ctx.podRepo.taskExecutions!.snapshot(f.podId).agentRunCount).toBe(
      before.agentRunCount,
    );
    expect(f.ctx.podRepo.taskExecutions!.snapshot(f.podId).taskId).toBe(before.taskId);
    expect(reopened.list(f.podId).find((item) => item.id === first.id)).toEqual(first);
    expect(() => assertCheckpointResourceNotRetained(f.ctx.db, resource)).toThrow();
    expect(f.cm.kill).not.toHaveBeenCalledWith(resource);
    expect(f.pod().autoApprove).toBe(false);
    expect(reopened.list(f.podId)[0]!.checked?.result.taskReview?.status).toBe('pass');
    await expect(
      reopened.recoverInfrastructure(f.podId, { ...request, id: 'different-successor' }, f.actor),
    ).rejects.toThrow();
    const receipt = f.ctx.db.prepare('SELECT * FROM retained_blocked_repair_handoffs').all();
    expect(receipt).toHaveLength(1);
    expect(() => f.ctx.db.prepare('DELETE FROM retained_blocked_repair_handoffs').run()).toThrow();
    expect(() =>
      f.ctx.db
        .prepare("UPDATE retained_blocked_repair_handoffs SET predecessor_hash='changed'")
        .run(),
    ).toThrow();
  });

  it('rolls back the whole custody claim if the immutable handoff cannot be recorded', async () => {
    const { f, first, request } = await blockedRepairFixture();
    f.ctx.db.exec(`CREATE TRIGGER fail_handoff_insert BEFORE INSERT ON retained_blocked_repair_handoffs
      BEGIN SELECT RAISE(ABORT, 'fixture handoff storage unavailable'); END;`);
    const stops = vi.mocked(f.cm.stop).mock.calls.length;
    await expect(f.recovery.recoverInfrastructure(f.podId, request, f.actor)).rejects.toThrow(
      'fixture handoff storage unavailable',
    );
    expect(f.recovery.list(f.podId)).toEqual([first]);
    expect(f.ctx.db.prepare('SELECT * FROM retained_blocked_repair_handoffs').all()).toHaveLength(
      0,
    );
    expect(f.cm.stop).toHaveBeenCalledTimes(stops);
    expect(() => f.ctx.podRepo.retainedCheckpoints!.assertAvailable(f.podId)).toThrow();
  });

  it.each([
    'rework',
    'active-worker',
    'failed-worker',
    'unknown-worker',
    'unpreserved',
    'dirty-source',
    'unrelated-source',
    'source-during-ancestry',
    'configuration',
    'generation',
    'resource',
    'report',
    'labels',
    'pending-reviewer',
    'guidance',
  ] as const)('refuses a blocked-repair checks handoff on %s', async (fault) => {
    const { f, first, request } = await blockedRepairFixture();
    if (fault === 'rework')
      Object.assign(request, { mode: 'rework', instructions: f.request.instructions });
    if (['active-worker', 'failed-worker', 'unknown-worker'].includes(fault)) {
      // Ordinary worker starts are still refused. Construct adversarial retained history
      // directly in this disposable DB without changing a settled run or dropping its guards.
      expect(() =>
        f.ctx.podRepo.taskExecutions!.beginRun(
          f.podId,
          f.pod().lifecycleGeneration,
          first.infrastructure!.worker!.cycle + 1,
          { runtime: f.pod().runtime, model: f.pod().model, providerAccountId: null },
        ),
      ).toThrow();
      f.ctx.db
        .prepare(`INSERT INTO task_agent_runs
        (id,pod_id,generation,cycle,binding,started_at,ended_at,outcome,failure_category)
        VALUES('competing-run',?,?,?,?,?,?,?,?)`)
        .run(
          f.podId,
          f.pod().lifecycleGeneration,
          first.infrastructure!.worker!.cycle + 1,
          JSON.stringify({
            version: 2,
            resource: {
              containerId: f.pod().containerId,
              executionTarget: 'local',
            },
          }),
          'started',
          fault === 'failed-worker' ? 'ended' : null,
          fault === 'failed-worker' ? 'failed' : null,
          fault === 'unknown-worker' ? 'execution_termination_unverified' : null,
        );
    }
    if (fault === 'unpreserved')
      f.ctx.db
        .prepare(
          'UPDATE pod_finalizations SET source_preserved_at=NULL WHERE pod_id=? AND generation=?',
        )
        .run(f.podId, f.pod().lifecycleGeneration);
    if (fault === 'dirty-source')
      await writeFile(path.join(f.pod().worktreePath!, 'source.ts'), 'dirty');
    if (fault === 'unrelated-source') {
      const cwd = f.pod().worktreePath!;
      const { stdout } = await exec(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit-tree',
          (await f.worktrees.inspectSourceAdoption(cwd, f.pod().branch)).treeSha,
          '-m',
          'Unrelated root',
        ],
        { cwd },
      );
      const root = stdout.trim();
      await exec(
        'git',
        ['update-ref', `refs/heads/${f.pod().branch}`, root, request.checkpointHead],
        { cwd },
      );
      request.checkpointHead = root;
    }
    if (fault === 'source-during-ancestry') {
      const prove = f.worktrees.assertSourceDescendsFrom!;
      f.worktrees.assertSourceDescendsFrom = async (...args) => {
        await prove.apply(f.worktrees, args);
        await writeFile(
          path.join(f.pod().worktreePath!, 'source.ts'),
          'Changed during source proof',
        );
      };
    }
    if (fault === 'configuration') {
      const settings = f.deps.executionForPod(f.pod());
      f.deps.executionForPod = () => ({ ...settings, defaultBranch: 'unselected-base' });
    }
    if (fault === 'generation') request.expectedGeneration += 1;
    if (fault === 'resource') f.cm.getResourceKey = vi.fn(async () => 'foreign-resource-namespace');
    if (fault === 'report') request.expectedResultHash = 'f'.repeat(64);
    if (fault === 'labels')
      f.cm.getExecutionMetadata = vi.fn(async () => ({
        podId: f.podId,
        resourceIdentity: 'foreign',
        imageDigest: null,
        memoryLimitBytes: null,
        cpuLimit: null,
        networkMode: null,
      }));
    if (fault === 'pending-reviewer')
      f.ctx.db
        .prepare(`INSERT INTO isolated_reviewer_runs
      (id,pod_id,lifecycle_generation,configuration_digest,account_id,runtime,model,execution_target,state,cleanup,created_at,updated_at)
      VALUES('pending',?,?,'config','account','codex','review','local','uncertain','clean','now','now')`)
        .run(f.podId, f.pod().lifecycleGeneration);
    if (fault === 'guidance')
      f.deps.assertGuidanceCollected = () => {
        throw new Error('Unread guidance');
      };
    const stops = vi.mocked(f.cm.stop).mock.calls.length;
    await expect(
      createRetainedCheckpointRecovery(f.deps).recoverInfrastructure(f.podId, request, f.actor),
    ).rejects.toThrow();
    expect(f.recovery.list(f.podId)).toHaveLength(1);
    expect(f.cm.stop).toHaveBeenCalledTimes(stops);
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
  });

  it('preserves a reported blocked integration without sealing a candidate or running validation', async () => {
    const f = await fixture('rework');
    qualifiedExecution(f);
    delivery(f);
    const bridge = bridgeFor(f);
    vi.mocked(f.ctx.runtime.spawn).mockImplementation(async function* () {
      f.ctx.podRepo.retainedCheckpoints!.withWorkerScope(f.podId, () => {
        bridge.reportPlan(f.podId, 'Attempt the owned integration', ['Inspect the supplied base']);
        bridge.createEscalation({
          id: 'current-repair-blocker',
          podId: f.podId,
          type: 'report_blocker',
          timestamp: new Date().toISOString(),
          response: null,
          payload: {
            kind: 'infrastructure',
            owner: 'autopod',
            phase: 'Integration',
            requiresResponse: false,
            description: 'The supplied integration authority could not complete',
            attempted: ['Inspected without changing source'],
            needs: 'The control-plane owner must resolve the exact failed capability',
          },
        });
        bridge.reportTaskSummary(f.podId, 'Blocked; no integration or checks completed', []);
      });
      yield {
        type: 'complete' as const,
        timestamp: new Date().toISOString(),
        result: 'Blocked; original source unchanged',
      };
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    await expect(f.manager.processPod(f.podId)).rejects.toMatchObject({
      code: 'CHECKPOINT_CHECKS_UNVERIFIED',
    });
    expect(f.pod().status).toBe('failed');
    expect(f.pod().failureReason).toContain('Worker reported an infrastructure blocker');
    expect(f.ctx.validationEngine.validate).not.toHaveBeenCalled();
    expect(f.recovery.list(f.podId)[0]!.infrastructure?.candidate).toBeNull();
    expect(f.recovery.list(f.podId)[0]!.checked).toBeNull();
    expect(f.cm.kill).not.toHaveBeenCalled();
  });

  it('cannot route typed prerequisite coding through legacy infrastructure rework', async () => {
    const f = await fixture('rework');
    const report = f.ctx.db
      .prepare("SELECT id,payload FROM escalations WHERE pod_id=? AND type='report_blocker'")
      .get(f.podId) as { id: string; payload: string };
    f.ctx.db.prepare('UPDATE escalations SET payload=? WHERE id=?').run(
      JSON.stringify({
        ...JSON.parse(report.payload),
        prerequisiteBlocker: {
          version: 1,
          kind: 'missing-execution-prerequisites',
          requirementsHash: 'a'.repeat(64),
          launchers: ['jq'],
        },
      }),
      report.id,
    );
    await expect(
      f.recovery.recoverInfrastructure(f.podId, f.request, f.actor),
    ).rejects.toMatchObject({
      code: 'REPAIR_QUALIFICATION_REQUIRED',
    });
    expect(f.recovery.list(f.podId)).toEqual([]);
    expect(f.ctx.podRepo.retainedCoding!.latest(f.podId)).toBeNull();
    expect(f.cm.stop).not.toHaveBeenCalled();
    expect(f.cm.spawn).not.toHaveBeenCalled();
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.deps.enqueue).not.toHaveBeenCalled();
  });
  it('preserves the running original before one stop, runs checks without coding, and retains exact publication proof', async () => {
    const f = await fixture();
    const original = f.pod();
    passingReview(f);
    const provider = delivery(f);
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    authPlugin(app, terminationAuth());
    checkpointRecoveryRoutes(app, {
      ...f.manager,
      recoverInfrastructure: f.recovery.recoverInfrastructure,
      reconcileInfrastructure: f.recovery.reconcileInfrastructure,
      getCheckpointRecoveries: f.recovery.list,
    });
    let admittedId = '';
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/pods/${f.podId}/infrastructure-recovery`,
        headers: { authorization: 'Bearer human-token' },
        payload: f.request,
      });
      expect(response.statusCode, response.body).toBe(202);
      admittedId = response.json<{ operation: { id: string } }>().operation.id;
    } finally {
      await app.close();
    }
    await f.recovery.wait(f.input.id);
    expect(f.recovery.list(f.podId)[0]?.blocked).toBeNull();
    expect(() =>
      f.ctx.podRepo.atomically!(() =>
        f.ctx.podRepo.retainedCoding!.claim(admittedId, original, {}, 'b'.repeat(64), {
          version: 1,
          mode: 'qualify_then_code_once',
          reportSetHash: 'a'.repeat(64),
          requirementsHash: 'a'.repeat(64),
          parentDigest: 'a'.repeat(64),
          executionDigest: 'a'.repeat(64),
          bindingDigest: 'a'.repeat(64),
        }),
      ),
    ).toThrow('not another recovery protocol');
    expect(f.ctx.podRepo.retainedCoding!.latest(f.podId)).toBeNull();
    expect(f.stopped()).toBe(true);
    expect(f.cm.stop).toHaveBeenCalledTimes(1);
    expect(f.pod()).toMatchObject({
      status: 'queued',
      skipAgent: true,
      lifecycleGeneration: 2,
      validationAttempts: original.validationAttempts,
    });
    await f.manager.processPod(f.podId);
    const record = f.recovery.list(f.podId)[0]!;
    expect(record.blocked, f.pod().failureReason ?? '').toBeNull();
    expect(f.pod().status, f.pod().failureReason ?? '').toBe('validated');
    expect(record.checked?.result.taskReview?.status).toBe('pass');
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).not.toThrow();
    expect(await readFile(path.join(original.worktreePath!, 'source.ts'), 'utf8')).toBe(
      'export const preserved = true;\n',
    );
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
    const replay = await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    expect(replay.id).toBe(admittedId);
    expect(vi.mocked(f.cm.stop).mock.calls.filter(([id]) => id === f.containerId)).toHaveLength(1);
    expect(f.deps.enqueue).toHaveBeenCalledTimes(1);
    await publishAndComplete(f, provider);
  });

  it('runs an exact checks-only successor after the reviewer cleanup hold is settled', async () => {
    const { f, prior, checked, request } = await retainedReviewFailure();
    const stopped = vi.mocked(f.cm.stop).mock.calls.length;
    const reviewers = new ReviewerRunRepository(f.ctx.db);
    const launch = f.launch.read(f.podId);
    assert(launch?.ai.reviewer.mode === 'independent');
    reviewers.reserve('review-unavailable', f.pod(), launch, launch.ai.reviewer.route);
    reviewers.finish('review-unavailable', false, false, undefined, 'network');
    reviewers.cleaned('review-unavailable', false);
    await expect(f.recovery.recoverInfrastructure(f.podId, request, f.actor)).rejects.toMatchObject(
      {
        code: 'REVIEWER_RECONCILIATION_REQUIRED',
      },
    );
    expect(f.recovery.list(f.podId)).toEqual([prior]);
    expect(f.cm.stop).toHaveBeenCalledTimes(stopped);
    reviewers.cleaned('review-unavailable', true);
    const reviewer = reviewers.get(f.podId, 'review-unavailable');
    expect(reviewer?.requiresReconciliation).toBe(false);
    expect(f.recovery.inspect(f.podId).infrastructure.policies.checks?.state).toBe(
      'no_recorded_blocker',
    );
    await expect(f.manager.resumePod(f.podId)).rejects.toMatchObject({
      code: 'CONTINUATION_SOURCE_HELD',
    });

    const before = f.pod();
    const { taskRetries: retries, taskExecutions: tasks } = f.ctx.podRepo;
    assert(retries && tasks && before.containerId);
    const retryState = retries.state(f.podId);
    const task = tasks.snapshot(f.podId);
    const content = 'This request tries to start an unrelated coding repair.';
    await expect(
      f.recovery.recoverInfrastructure(
        f.podId,
        {
          ...request,
          mode: 'rework',
          instructions: { content, sha256: createHash('sha256').update(content).digest('hex') },
        },
        f.actor,
      ),
    ).rejects.toThrow();
    expect(f.recovery.list(f.podId)).toEqual([prior]);
    await f.recovery.recoverInfrastructure(f.podId, request, f.actor);
    await f.recovery.wait(request.id);
    expect(f.pod()).toMatchObject({
      status: 'queued',
      lifecycleGeneration: 3,
      skipAgent: true,
      validationAttempts: before.validationAttempts,
      maxValidationAttempts: before.maxValidationAttempts,
      reworkCount: before.reworkCount,
    });
    expect(retries.state(f.podId)).toEqual(retryState);
    expect(f.cm.stop).toHaveBeenCalledTimes(stopped); // The previous checks container was already stopped.
    const successor = f.recovery.list(f.podId).find((record) => record.id === request.id);
    expect(successor).toMatchObject({
      containerId: before.containerId,
      resourceKey: await f.cm.getResourceKey(before.containerId),
      worktreePath: before.worktreePath,
      binding: {
        resultHash: checked.resultHash,
        head: checked.source?.head,
        continuation: {
          infrastructure: {
            mode: 'checks',
            predecessorChecksId: prior.id,
            originalTree: checked.source?.tree,
          },
        },
      },
      originalEvidence: { result: checked.result },
    });
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).toThrow();
    retries.authorize(f.podId, 'fresh-review-checks', 'Authorize one fresh validation', f.actor);
    passingReview(f);
    await f.manager.processPod(f.podId);
    const next = f.recovery.list(f.podId).find((record) => record.id === request.id);
    assert(next?.checked, f.pod().failureReason ?? 'Missing checked result');
    expect(next.blocked).toBeNull();
    expect(next.checked).toMatchObject({
      source: checked.source,
      result: { overall: 'pass', taskReview: { status: 'pass' } },
    });
    expect(next.checked.snapshot).not.toBeNull();
    expect(f.pod().status).toBe('validated');
    expect(f.ctx.validationEngine.validate).toHaveBeenCalledTimes(2);
    const fresh = vi.mocked(f.ctx.validationEngine.validate).mock.calls[1]?.[0];
    assert(fresh);
    expect(fresh.reviewerExecutor).toBeDefined();
    expect(fresh.reviewOnly).not.toBe(true);
    expect(fresh.skipPhases).not.toContain('review');
    expect(fresh.skipPhases).not.toContain('test');
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    expect(f.worktrees.pushBranch).not.toHaveBeenCalled();
    expect(tasks.snapshot(f.podId).agentRunCount).toBe(task.agentRunCount);
    expect(reviewers.get(f.podId, 'review-unavailable')).toEqual(reviewer);
    expect(f.recovery.list(f.podId).find((record) => record.id === prior.id)).toEqual(prior);
  });

  it.each([
    'critic',
    'checks',
    'missing-typed-evidence',
    'dirty-source',
  ] as const)('refuses a retained review_required successor with %s', async (kind) => {
    const { f, prior, request } = await retainedReviewFailure(
      kind === 'dirty-source' ? 'infrastructure' : kind,
    );
    if (kind === 'dirty-source') {
      const { worktreePath } = f.pod();
      assert(worktreePath);
      await writeFile(path.join(worktreePath, 'source.ts'), 'Unverified source change');
    }
    const stopped = vi.mocked(f.cm.stop).mock.calls.length;
    await expect(f.recovery.recoverInfrastructure(f.podId, request, f.actor)).rejects.toThrow(
      kind === 'dirty-source' ? 'clean retained host checkpoint' : 'native idle failed Docker task',
    );
    expect(f.recovery.list(f.podId)).toEqual([prior]);
    expect(f.cm.stop).toHaveBeenCalledTimes(stopped);
    expect(f.ctx.validationEngine.validate).toHaveBeenCalledTimes(1);
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
  });

  it('repairs a canonical linked fix once with its failed parent held, fresh checks and no delivery', async () => {
    const f = await fixture('rework', true);
    const parent = linkedParent(f);
    const originalParent = parent();
    const original = f.pod();
    const originalSource = await readFile(path.join(original.worktreePath!, 'source.ts'), 'utf8');
    qualifiedExecution(f);
    expect(f.recovery.inspect(f.podId).infrastructure.policies.rework?.state).toBe(
      'no_recorded_blocker',
    );
    passingReview(f);
    const provider = delivery(f);
    vi.mocked(f.ctx.runtime.spawn).mockImplementation(async function* (options) {
      expect(options.task).toContain(f.request.instructions!.content);
      const cwd = f.pod().worktreePath!;
      await writeFile(
        path.join(cwd, 'source.ts'),
        originalSource + '\nexport const repaired = true;\n',
      );
      await exec('git', ['add', 'source.ts'], { cwd });
      await exec(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          'fix: repair linked source',
        ],
        { cwd },
      );
      yield {
        type: 'complete' as const,
        timestamp: new Date().toISOString(),
        result: 'Repair complete',
      };
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    expect(f.pod().status).toBe('queued');
    await f.manager.processPod(f.podId);
    const record = f.recovery.list(f.podId)[0]!;
    expect(record.blocked, f.pod().failureReason ?? JSON.stringify(record)).toBeNull();
    expect(f.pod().status).toBe('validated');
    expect(record.checked?.result.taskReview?.status).toBe('pass');
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    expect(parent()).toEqual(originalParent);
    expect(await readFile(path.join(original.worktreePath!, 'source.ts'), 'utf8')).toBe(
      originalSource,
    );
    expect(record.infrastructure?.candidate?.head).not.toBe(record.prepared?.head);
    expect(f.pod().linkedPodId).toBe(parent().id);
    expect(f.pod().worktreePath).not.toBe(original.worktreePath);
    expect(f.cm.kill).not.toHaveBeenCalledWith(original.containerId);
    expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(provider.createPr).not.toHaveBeenCalled();
    expect(provider.mergePr).not.toHaveBeenCalled();
  });

  it.each([
    false,
    true,
  ])('checks a linked fix without coding or delivery, typed prerequisite=%s', async (typed) => {
    const f = await fixture('checks', true);
    qualifiedExecution(f);
    if (typed) {
      const report = f.ctx.db
        .prepare("SELECT id,payload FROM escalations WHERE pod_id=? AND type='report_blocker'")
        .get(f.podId) as { id: string; payload: string };
      f.ctx.db.prepare('UPDATE escalations SET payload=? WHERE id=?').run(
        JSON.stringify({
          ...JSON.parse(report.payload),
          prerequisiteBlocker: {
            version: 1,
            kind: 'missing-execution-prerequisites',
            requirementsHash: 'a'.repeat(64),
            launchers: ['jq'],
          },
        }),
        report.id,
      );
      const evidence = f.ctx.podRepo.retainedCheckpoints?.selectionEvidence(f.pod());
      if (!evidence) throw new Error('Missing updated infrastructure report selection');
      f.request.expectedResultHash = evidence.expectedResultHash;
    }
    await expect(f.recovery.previewExecution(f.podId, 'qualified-local')).resolves.toBeTruthy();
    const parent = linkedParent(f);
    const before = parent();
    passingReview(f);
    const provider = delivery(f);
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    await f.manager.processPod(f.podId);
    const record = f.recovery.list(f.podId)[0]!;
    expect(record.blocked, f.pod().failureReason ?? JSON.stringify(record)).toBeNull();
    expect(record.checked?.result.overall).toBe('pass');
    expect(f.pod().status).toBe('validated');
    expect(parent()).toEqual(before);
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(provider.createPr).not.toHaveBeenCalled();
    expect(provider.mergePr).not.toHaveBeenCalled();
  });

  it.each([
    'parent-running',
    'canonical-child',
    'branch',
    'pr',
    'repository',
    'parent-decision',
  ] as const)('refuses linked fix recovery before effects when %s differs', async (fault) => {
    const f = await fixture('rework', true);
    const parent = linkedParent(f);
    if (fault === 'parent-running') f.ctx.podRepo.update(parent().id, { status: 'running' });
    if (fault === 'canonical-child') f.ctx.podRepo.update(parent().id, { fixPodId: null });
    if (fault === 'branch') f.ctx.podRepo.update(parent().id, { baseBranch: 'foreign-base' });
    if (fault === 'pr')
      f.ctx.podRepo.update(parent().id, { prUrl: 'https://github.com/org/repo/pull/99' });
    if (fault === 'parent-decision')
      f.ctx.podRepo.update(parent().id, {
        pendingEscalation: { id: 'pending', type: 'ask_human', question: 'Unresolved question' },
      });
    if (fault === 'repository') {
      const settings = f.deps.executionForPod(f.pod());
      f.deps.executionForPod = (pod) => ({
        ...settings,
        repoUrl: pod.id === parent().id ? 'https://github.com/foreign/repo' : settings.repoUrl,
      });
    }
    await expect(f.recovery.recoverInfrastructure(f.podId, f.request, f.actor)).rejects.toThrow(
      'same settled failed parent',
    );
    expect(f.recovery.list(f.podId)).toHaveLength(0);
    expect(f.cm.stop).not.toHaveBeenCalled();
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
  });

  it('retains a linked recovery when parent identity changes during source preparation', async () => {
    const f = await fixture('rework', true);
    const parent = linkedParent(f);
    const inspect = f.worktrees.inspectSourceAdoption!;
    let claimed = false;
    f.worktrees.inspectSourceAdoption = vi.fn(async (...args) => {
      const result = await inspect.apply(f.worktrees, args);
      if (f.recovery.list(f.podId).length && !claimed) {
        claimed = true;
        f.ctx.podRepo.incrementLifecycleGeneration(parent().id);
      }
      return result;
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    expect(f.recovery.list(f.podId)[0]?.blocked).toBeTruthy();
    expect(f.cm.stop).not.toHaveBeenCalled();
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.pod().status).toBe('failed');
  });

  it('still refuses ordinary continuation of a linked fix', async () => {
    const f = await fixture('rework', true);
    await expect(f.recovery.continueRetained(f.podId, f.input, f.actor)).rejects.toThrow();
    expect(f.recovery.list(f.podId)).toHaveLength(0);
  });

  it('starts exactly one real manager-owned coding repair, freezes its descendant, then independently checks it', async () => {
    const f = await fixture('rework');
    const original = f.pod();
    const before = f.ctx.podRepo.taskExecutions!.snapshot(f.podId);
    const { parent, selection } = qualifiedExecution(f);
    passingReview(f);
    const provider = delivery(f);
    vi.mocked(f.ctx.runtime.spawn).mockImplementation(async function* (options) {
      expect(options.task).toContain(f.request.instructions!.content);
      expect(f.ctx.podRepo.retainedCoding!.isOwner(f.podId)).toBe(false);
      expect(() => f.ctx.podRepo.retainedCoding!.assertQualified(f.podId)).toThrow();
      expect(f.ctx.podRepo.retainedCoding!.latest(f.podId)).toBeNull();
      const current = f.pod();
      expect(current.worktreePath).not.toBe(original.worktreePath);
      await writeFile(
        path.join(current.worktreePath!, 'source.ts'),
        'export const preserved = true;\nexport const repaired = true;\n',
      );
      await exec('git', ['add', 'source.ts'], { cwd: current.worktreePath! });
      await exec(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          'fix: complete preserved implementation',
        ],
        { cwd: current.worktreePath! },
      );
      f.ctx.podRepo.update(f.podId, {
        taskSummary: {
          actualSummary: 'Repaired the preserved implementation',
          how: 'Updated source and tests',
          deviations: [],
        },
      });
      yield {
        type: 'complete' as const,
        timestamp: new Date().toISOString(),
        result: 'Repair complete; fresh checks remain daemon-owned',
      };
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    expect(f.pod()).toMatchObject({
      skipAgent: false,
      status: 'queued',
      lifecycleGeneration: 2,
      launchConfigDigest: selection.digest,
    });
    expect(f.launch.read(f.podId)?.workflow).toEqual(parent.workflow);
    expect(f.launch.read(f.podId)?.ai).toEqual(parent.ai);
    await f.manager.processPod(f.podId).catch((error) => {
      throw new Error(`status=${f.pod().status}; ${f.pod().failureReason}`, { cause: error });
    });
    const record = f.recovery.list(f.podId)[0]!;
    expect(record.blocked, f.pod().failureReason ?? JSON.stringify(record)).toBeNull();
    expect(f.pod().status, f.pod().failureReason ?? '').toBe('validated');
    expect(record.infrastructure?.candidate?.head).not.toBe(record.prepared?.head);
    expect(record.checked?.source?.tree).toBe(record.infrastructure?.candidate?.tree);
    expect(record.checked?.result.taskReview?.status).toBe('pass');
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    expect(f.ctx.podRepo.taskExecutions!.snapshot(f.podId).taskId).toBe(before.taskId);
    expect(f.ctx.podRepo.taskExecutions!.snapshot(f.podId).agentRunCount).toBe(
      before.agentRunCount + 1,
    );
    expect(await readFile(path.join(original.worktreePath!, 'source.ts'), 'utf8')).toBe(
      'export const preserved = true;\n',
    );
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).not.toThrow();
    expect(f.cm.kill).not.toHaveBeenCalled();
    const reopened = createRetainedCheckpointRepository(f.ctx.db);
    expect(() => f.manager.assertCanRework(f.podId)).toThrow('Retained continuation owns');
    expect(reopened.ownsRepairExecution(f.podId)).toBe(false);
    await publishAndComplete(f, provider);
  });

  it.each([
    'checks',
    'rework',
  ] as const)('requires a new explicit %s selection after failed checks of a sealed repair', async (mode) => {
    const { f, first } = await failedRepairFixture();
    expect(first.checked?.result.overall).toBe('fail');
    expect(first.infrastructure?.candidate).toBeTruthy();
    expect(f.pod().status).toBe('failed');
    expect(f.pod().finalization?.sourcePreservedAt).toBeFalsy();
    expect(f.ctx.podRepo.hasInfrastructureBlocker!(f.podId)).toBe(false);
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    const priorResource = f.pod().containerId!;
    const before = f.ctx.podRepo.taskExecutions!.snapshot(f.podId);
    const stopped = new Set([f.containerId]);
    vi.mocked(f.cm.getStatus).mockImplementation(async (id) =>
      stopped.has(id) ? 'stopped' : 'running',
    );
    vi.mocked(f.cm.stop).mockImplementation(async (id) => {
      const current = f.recovery.list(f.podId)[0]!;
      expect(current.infrastructure?.stopDispatched).toBe(true);
      expect(() => assertCheckpointResourceNotRetained(f.ctx.db, id)).toThrow();
      stopped.add(id);
    });
    const request: InfrastructureRecoveryRequest = {
      id: 'explicit-successor',
      expectedGeneration: f.pod().lifecycleGeneration,
      expectedResultHash: first.checked!.resultHash,
      checkpointHead: first.infrastructure!.candidate!.head,
      mode,
      reason: 'Explicitly select a successor for the failed sealed repair',
      qualification: 'Fresh failed checks are retained; changed conditions need full new checks',
      ...(mode === 'rework' ? { instructions: f.request.instructions } : {}),
    };
    const reopened = createRetainedCheckpointRecovery(f.deps);
    await reopened.recoverInfrastructure(f.podId, request, f.actor);
    await reopened.wait(request.id);
    const next = reopened.list(f.podId)[0]!;
    expect(next.blocked).toBeNull();
    expect(next.binding.continuation?.infrastructure).toMatchObject({
      predecessorRepairId: first.id,
    });
    expect(next.activated?.generation).toBe(3);
    expect(next.containerId).toBe(priorResource);
    await createRetainedCheckpointRecovery(f.deps).recoverInfrastructure(f.podId, request, f.actor);
    expect(vi.mocked(f.cm.stop).mock.calls.filter(([id]) => id === priorResource)).toHaveLength(1);
    expect(reopened.list(f.podId).find((item) => item.id === first.id)).toEqual(first);
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1); // admission never auto-dispatches a worker
    expect(f.ctx.podRepo.taskExecutions!.snapshot(f.podId).agentRunCount).toBe(
      before.agentRunCount,
    );
    expect(f.ctx.podRepo.taskExecutions!.snapshot(f.podId).taskId).toBe(before.taskId);
    expect(f.cm.kill).not.toHaveBeenCalled();
  });

  it.each([
    'generation',
    'resource',
    'result',
    'missing-source',
    'wrong-task',
    'source-drift',
    'clean-source-drift',
    'active-validator',
  ])('refuses successor repair when predecessor proof changes: %s', async (fault) => {
    const { f, first } = await failedRepairFixture();
    const request: InfrastructureRecoveryRequest = {
      id: 'refused-successor',
      expectedGeneration: f.pod().lifecycleGeneration,
      expectedResultHash: first.checked!.resultHash,
      checkpointHead: first.infrastructure!.candidate!.head,
      mode: 'checks',
      reason: 'Select a new source-bound attempt without ignoring predecessor drift',
      qualification: 'Original failure must remain bound and all settlement gates must pass',
    };
    if (fault === 'generation') f.ctx.podRepo.incrementLifecycleGeneration(f.podId);
    if (fault === 'resource') f.ctx.podRepo.update(f.podId, { containerId: 'different' });
    if (fault === 'result') {
      const result = structuredClone(f.pod().lastValidationResult!);
      result.test!.duration++;
      f.ctx.podRepo.update(f.podId, { lastValidationResult: result });
    }
    // Simulate unsupported parsed historical receipts without changing immutable stored facts.
    if (fault === 'missing-source' || fault === 'wrong-task') {
      const observed = structuredClone(first);
      if (fault === 'missing-source' && observed.checked) delete observed.checked.source;
      if (fault === 'wrong-task') observed.taskId = 'other-task';
      vi.spyOn(f.ctx.podRepo.retainedCheckpoints!, 'latest').mockReturnValue(observed);
    }
    if (fault === 'source-drift')
      await writeFile(path.join(f.pod().worktreePath!, 'source.ts'), 'unsealed changes');
    if (fault === 'clean-source-drift') {
      const cwd = f.pod().worktreePath!;
      await writeFile(path.join(cwd, 'source.ts'), 'export const unsealed = true;');
      await exec('git', ['add', 'source.ts'], { cwd });
      await exec(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          'Unsealed clean successor',
        ],
        { cwd },
      );
      request.checkpointHead = (
        await f.worktrees.inspectSourceAdoption(cwd, f.pod().branch)
      ).commitSha;
    }
    if (fault === 'active-validator')
      vi.spyOn(
        f.ctx.podRepo.validationExecutions!,
        'assertNoActiveTaskExecution',
      ).mockImplementation(() => {
        throw new Error('Validator still owns this task');
      });
    const stops = vi.mocked(f.cm.stop).mock.calls.length;
    const refusal =
      fault === 'clean-source-drift'
        ? 'Selected source differs from completed failed repair'
        : fault === 'source-drift'
          ? 'Selected commit must match the clean retained host checkpoint'
          : fault === 'active-validator'
            ? 'Validator still owns this task'
            : 'Infrastructure recovery requires a native idle failed Docker task';
    await expect(f.recovery.recoverInfrastructure(f.podId, request, f.actor)).rejects.toThrow(
      refusal,
    );
    expect(f.recovery.list(f.podId)).toHaveLength(1);
    expect(f.cm.stop).toHaveBeenCalledTimes(stops);
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.cm.kill).not.toHaveBeenCalled();
  });

  it.each([
    'checks',
    'rework',
  ] as const)('owner hold refuses retained %s before custody', async (mode) => {
    const f = await fixture(mode);
    vi.spyOn(f.ctx.podRepo.completionJournal!, 'hasImplementationHold').mockReturnValue(true);
    const before = f.pod();
    await expect(
      f.recovery.recoverInfrastructure(f.podId, f.request, f.actor),
    ).rejects.toMatchObject({ code: 'IMPLEMENTATION_HELD' });
    expect(f.recovery.list(f.podId)).toHaveLength(0);
    expect(f.cm.stop).not.toHaveBeenCalled();
    expect(f.deps.enqueue).not.toHaveBeenCalled();
    expect(f.pod()).toEqual(before);
  });

  it('retains the original generation and failed result if a hold arrives during stop observation or before restart', async () => {
    const f = await fixture();
    const held = vi
      .spyOn(f.ctx.podRepo.completionJournal!, 'hasImplementationHold')
      .mockReturnValue(false);
    const before = f.pod();
    vi.mocked(f.cm.stop).mockImplementation(async () => {
      throw new Error('Uncertain stop');
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    const reopened = createRetainedCheckpointRecovery(f.deps);
    vi.mocked(f.cm.getStatus).mockImplementationOnce(async () => {
      held.mockReturnValue(true);
      return 'stopped';
    });
    for (const controller of [reopened, createRetainedCheckpointRecovery(f.deps)]) {
      await expect(
        controller.reconcileInfrastructure(f.podId, f.request, f.actor),
      ).rejects.toMatchObject({ code: 'IMPLEMENTATION_HELD' });
      expect(controller.list(f.podId)[0]?.activated).toBeNull();
      expect(f.pod().lifecycleGeneration).toBe(before.lifecycleGeneration);
      expect(f.pod().containerId).toBe(before.containerId);
      expect(f.pod().lastValidationResult).toEqual(before.lastValidationResult);
    }
    expect(f.cm.stop).toHaveBeenCalledTimes(1);
    expect(f.deps.enqueue).not.toHaveBeenCalled();
  });

  it('does not replay an uncertain stop, including through a reconstructed controller', async () => {
    const f = await fixture();
    vi.mocked(f.cm.stop).mockImplementation(async () => {
      throw new Error('Lost provider response');
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    expect(f.pod().lifecycleGeneration).toBe(1);
    expect(f.recovery.list(f.podId)[0]).toMatchObject({
      activated: null,
      blocked: null,
      infrastructure: { stopDispatched: true, stopped: false },
    });
    const reopened = createRetainedCheckpointRecovery(f.deps);
    await Promise.all([
      reopened.reconcileInfrastructure(f.podId, f.request, f.actor),
      reopened.reconcileInfrastructure(f.podId, f.request, f.actor),
    ]);
    expect(f.cm.stop).toHaveBeenCalledTimes(1);
    f.markStopped();
    await reopened.reconcileInfrastructure(f.podId, f.request, f.actor);
    expect(f.pod().lifecycleGeneration).toBe(2);
    expect(f.cm.stop).toHaveBeenCalledTimes(1);
    expect(f.deps.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each([
    'dirty-source',
    'active-control',
    'active-worker',
    'uncollected-guidance',
    'shared-resource',
    'missing-reviewer',
    'unpreserved-source',
    'stale-report',
    'unknown-provider',
  ] as const)('refuses %s before custody or provider stop', async (fault) => {
    const f = await fixture();
    if (fault === 'dirty-source')
      await writeFile(path.join(f.pod().worktreePath!, 'source.ts'), 'uncommitted change');
    if (fault === 'active-control') f.deps.isIdle = () => false;
    if (fault === 'active-worker')
      f.ctx.podRepo.taskExecutions!.beginRun(f.podId, f.pod().lifecycleGeneration, 1, {
        runtime: f.pod().runtime,
        model: f.pod().model,
        providerAccountId: null,
        resource: { containerId: f.containerId, executionTarget: 'local' },
      });
    if (fault === 'uncollected-guidance')
      f.deps.assertGuidanceCollected = () => {
        throw new Error('Uncollected guidance');
      };
    if (fault === 'shared-resource') {
      const other = f.manager.createResolvedSession(f.launch.read(f.podId)!, 'operator');
      f.ctx.podRepo.update(other.id, { containerId: f.containerId });
    }
    if (fault === 'missing-reviewer') {
      const read = f.launch.read;
      f.deps.readLaunch = (id) => {
        const value = read(id)!;
        return { ...value, ai: { ...value.ai, reviewer: { mode: 'off' } } };
      };
    }
    if (fault === 'unpreserved-source')
      f.ctx.db
        .prepare('UPDATE pod_finalizations SET source_preserved_at=NULL WHERE pod_id=?')
        .run(f.podId);
    if (fault === 'stale-report') f.request.expectedResultHash = checkpointHash(null);
    if (fault === 'unknown-provider') vi.mocked(f.cm.getStatus).mockResolvedValue('unknown');
    await expect(f.recovery.recoverInfrastructure(f.podId, f.request, f.actor)).rejects.toThrow();
    expect(f.recovery.list(f.podId)).toEqual([]);
    expect(f.cm.stop).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
    expect(f.pod().lifecycleGeneration).toBe(1);
  });

  it.each([
    'generation',
    'report',
    'provider-namespace',
    'source',
  ] as const)('retains custody and refuses dispatch after %s drift during preparation', async (fault) => {
    const f = await fixture();
    const prepare = f.deps.prepare!;
    f.deps.prepare = async (input) => {
      const prepared = await prepare(input);
      // Real SQLite drift injection emulates a stale/out-of-band observation, never a production operation.
      if (fault === 'generation')
        f.ctx.db
          .prepare('UPDATE pods SET lifecycle_generation=lifecycle_generation+1 WHERE id=?')
          .run(f.podId);
      if (fault === 'report')
        f.ctx.db.prepare("UPDATE escalation_requests SET payload='{}' WHERE pod_id=?").run(f.podId);
      if (fault === 'provider-namespace')
        vi.mocked(f.cm.getResourceKey!).mockResolvedValue('different-provider:resource');
      if (fault === 'source')
        await writeFile(
          path.join(f.pod().worktreePath!, 'source.ts'),
          'drift during independent preparation',
        );
      return prepared;
    };
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    expect(f.recovery.list(f.podId)[0]?.activated).toBeNull();
    expect(f.recovery.list(f.podId)[0]?.blocked).toBeTruthy();
    expect(f.cm.stop).not.toHaveBeenCalled();
    expect(f.deps.enqueue).not.toHaveBeenCalled();
    expect(() => assertCheckpointResourceNotRetained(f.ctx.db, f.containerId)).toThrow();
  });

  it('leaves a new infrastructure failure blocked without launching another coding worker', async () => {
    const f = await fixture('rework');
    vi.mocked(f.ctx.runtime.spawn).mockImplementation(async function* () {
      yield {
        type: 'complete' as const,
        timestamp: new Date().toISOString(),
        result: 'No further code required; checks remain required',
      };
    });
    const validate = vi.mocked(f.ctx.validationEngine.validate).getMockImplementation()!;
    vi.mocked(f.ctx.validationEngine.validate).mockImplementation(async (config) => {
      const result = await validate(config);
      return {
        ...result,
        overall: 'fail',
        taskReview: {
          status: 'fail',
          reasoning: 'The required runner is unavailable',
          issues: [
            {
              description: 'Required independent runner unavailable',
              severity: 'blocking',
              category: 'infrastructure',
            },
          ],
          model: 'fixture',
          screenshots: [],
          diff: config.diff,
        },
      };
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    await f.manager.processPod(f.podId);
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.pod().status).not.toBe('queued');
    expect(f.deps.enqueue).toHaveBeenCalledTimes(1);
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).toThrow();
    expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.ctx.worktreeManager.mergeBranch).not.toHaveBeenCalled();
  });

  it.each([
    'dirty-candidate',
    'resource-drift',
    'worker-failure',
  ] as const)('holds %s without a second worker or publication', async (fault) => {
    const f = await fixture('rework');
    passingReview(f);
    vi.mocked(f.ctx.runtime.spawn).mockImplementation(async function* () {
      if (fault === 'dirty-candidate')
        await writeFile(
          path.join(f.pod().worktreePath!, 'source.ts'),
          'Uncommitted repair candidate',
        );
      if (fault === 'resource-drift')
        f.ctx.db
          .prepare('UPDATE pods SET container_id=? WHERE id=?')
          .run('another-replacement', f.podId);
      if (fault === 'worker-failure')
        throw new Error('Coding execution failed before producing a qualified candidate');
      yield {
        type: 'complete' as const,
        timestamp: new Date().toISOString(),
        result: 'Execution ended; independently inspect actual source',
      };
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    await expect(f.manager.processPod(f.podId)).rejects.toThrow();
    expect(f.recovery.list(f.podId)[0]?.blocked).toBeTruthy();
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.ctx.validationEngine.validate).not.toHaveBeenCalled();
    await expect(f.manager.processPod(f.podId)).rejects.toThrow();
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.ctx.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(() => assertCheckpointResourceNotRetained(f.ctx.db, f.containerId)).toThrow();
  });

  it.each([
    true,
    false,
  ])('collects preexisting guidance and answers only the owned repair question (ack=%s)', async (acknowledge) => {
    const f = await fixture('rework');
    f.deps.assertGuidanceCollected = createCompletionGuards({
      podRepo: f.ctx.podRepo,
      nudgeRepo: f.ctx.deps.nudgeRepo,
    }).assertGuidanceCollected;
    f.ctx.deps.nudgeRepo.queue(f.podId, 'Saved guidance from the stopped original worker');
    expect(f.ctx.deps.nudgeRepo.hasPending(f.podId)).toBe(true);
    passingReview(f);
    let release = () => {};
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(f.ctx.runtime.spawn).mockImplementation(async function* () {
      const question = {
        id: 'repair-decision',
        podId: f.podId,
        type: 'ask_human' as const,
        timestamp: new Date().toISOString(),
        payload: { question: 'Which original acceptance case should guide the preserved repair?' },
        response: null,
      };
      f.ctx.escalationRepo.insert(question);
      yield {
        type: 'escalation' as const,
        timestamp: question.timestamp,
        escalationType: 'ask_human' as const,
        payload: question,
      };
      await proceed;
      const guidance = f.ctx.deps.nudgeRepo.readPending(f.podId);
      expect(guidance?.messages).toContain('Saved guidance from the stopped original worker');
      expect(guidance?.messages).toContain(
        'Use the actual pinned schema and preserve the original acceptance requirements',
      );
      if (acknowledge && guidance)
        f.ctx.deps.nudgeRepo.acknowledgeDelivery(f.podId, guidance.deliveryId);
      yield {
        type: 'complete' as const,
        timestamp: new Date().toISOString(),
        result: 'Original source inspected; independent checks remain required',
      };
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    const run = f.manager.processPod(f.podId);
    try {
      await vi.waitFor(() => expect(f.pod().status).toBe('awaiting_input'));
      await expect(
        f.manager.sendMessage(f.podId, 'Not an authenticated decision', {
          type: 'automation',
          id: 'fixture',
        }),
      ).rejects.toThrow('Authenticated human');
      const recoveryGuard = vi
        .spyOn(f.ctx.podRepo.validationExecutions!, 'assertNoPendingRecovery')
        .mockImplementation(() => {
          throw new Error('Concurrent validation recovery remains held');
        });
      await expect(
        f.manager.sendMessage(f.podId, 'Do not bypass another recovery', f.actor),
      ).rejects.toThrow('Concurrent validation recovery');
      expect(f.pod().pendingEscalation?.id).toBe('repair-decision');
      recoveryGuard.mockRestore();
      await f.manager.sendMessage(
        f.podId,
        'Use the actual pinned schema and preserve the original acceptance requirements',
        f.actor,
      );
      expect(f.pod().status).toBe('running');
      expect(f.ctx.deps.nudgeRepo.hasPending(f.podId)).toBe(true);
      expect(f.ctx.escalationRepo.getOrThrow('repair-decision').response).toMatchObject({
        actor: f.actor,
        response: 'Use the actual pinned schema and preserve the original acceptance requirements',
      });
      await expect(
        f.manager.sendMessage(f.podId, 'A second reply must not resume a new coding turn', f.actor),
      ).rejects.toThrow('Retained continuation owns');
    } finally {
      release();
    }
    if (acknowledge) {
      await run.catch((error) => {
        throw new Error(`${f.pod().status}: ${f.pod().failureReason}`, { cause: error });
      });
      expect(f.pod().status, f.pod().failureReason ?? '').toBe('validated');
      expect(f.ctx.deps.nudgeRepo.hasPending(f.podId)).toBe(false);
    } else {
      await expect(run).rejects.toThrow();
      expect(f.pod().status).not.toBe('validated');
      expect(f.pod().failureReason?.toLowerCase()).toContain('guidance');
      expect(f.ctx.validationEngine.validate).not.toHaveBeenCalled();
      expect(f.ctx.deps.nudgeRepo.hasPending(f.podId)).toBe(true);
    }
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    expect(vi.mocked(f.cm.stop).mock.calls.filter(([id]) => id === f.containerId)).toHaveLength(1);
  });

  it.each([
    'validation',
    'source-inspection',
  ] as const)('refuses guidance arriving during %s after sealing before certifying checks', async (arrival) => {
    const f = await fixture('rework');
    f.deps.assertGuidanceCollected = createCompletionGuards({
      podRepo: f.ctx.podRepo,
      nudgeRepo: f.ctx.deps.nudgeRepo,
    }).assertGuidanceCollected;
    passingReview(f);
    const validate = vi.mocked(f.ctx.validationEngine.validate).getMockImplementation();
    if (!validate) throw new Error('Missing configured validation');
    let afterChecks = false;
    vi.mocked(f.ctx.validationEngine.validate).mockImplementation(async (config) => {
      expect(f.recovery.list(f.podId)[0]?.infrastructure?.candidate).toBeTruthy();
      if (arrival === 'validation')
        f.ctx.deps.nudgeRepo.queue(
          f.podId,
          'Guidance arrived after the repair candidate was sealed',
        );
      const result = await validate(config);
      afterChecks = true;
      return result;
    });
    const inspect = vi.mocked(f.worktrees.inspectSourceAdoption).getMockImplementation();
    if (!inspect) throw new Error('Missing source inspection');
    vi.mocked(f.worktrees.inspectSourceAdoption).mockImplementation(async (directory, branch) => {
      const result = await inspect(directory, branch);
      if (arrival === 'source-inspection' && afterChecks) {
        afterChecks = false;
        f.ctx.deps.nudgeRepo.queue(
          f.podId,
          'Guidance arrived during final asynchronous source verification',
        );
      }
      return result;
    });
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    await expect(f.manager.processPod(f.podId)).rejects.toThrow();
    const operation = f.recovery.list(f.podId)[0];
    expect(operation?.checked).toBeNull();
    expect(operation?.blocked).toBeTruthy();
    expect(f.ctx.deps.nudgeRepo.hasPending(f.podId)).toBe(true);
    expect(f.ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.ctx.worktreeManager.mergeBranch).not.toHaveBeenCalled();
  });

  it('rejects changed actor/context on replay or reconciliation', async () => {
    const f = await fixture('rework');
    vi.mocked(f.cm.stop).mockRejectedValue(new Error('Unknown provider stop outcome'));
    await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
    await f.recovery.wait(f.input.id);
    await expect(
      f.recovery.recoverInfrastructure(
        f.podId,
        {
          ...f.request,
          qualification: 'Different qualified software selection after the original admission',
        },
        f.actor,
      ),
    ).rejects.toThrow('different source or actor');
    await expect(
      f.recovery.reconcileInfrastructure(f.podId, f.request, { type: 'human', userId: 'other' }),
    ).rejects.toThrow('exact original request');
    await expect(
      f.recovery.reconcileInfrastructure(
        f.podId,
        {
          ...f.request,
          instructions: {
            ...f.request.instructions!,
            content: 'Changed bytes with an old checksum',
          },
        },
        f.actor,
      ),
    ).rejects.toThrow('exact original request');
    expect(f.cm.stop).toHaveBeenCalledTimes(1);
  });

  it.each([
    'checks',
    'rework',
  ] as const)('admits %s through the real facade without self-conflicting on control quiescence', async (mode) => {
    const f = await fixture(mode);
    f.manager = createPodManager(f.ctx.deps);
    await f.manager.recoverInfrastructure(f.podId, f.request, f.actor);
    // Real Git preparation can outlive waitFor's 1s default on a busy runner.
    // Observe the actual activation before teardown closes its custody database.
    await vi.waitFor(
      () =>
        expect(
          f.manager.getCheckpointRecoveries(f.podId)[0]?.activated,
          f.pod().failureReason ?? '',
        ).toEqual({ generation: 2 }),
      { timeout: 10_000 },
    );
    expect(f.manager.getCheckpointRecoveries(f.podId)[0]?.blocked).toBeNull();
    expect(f.pod().skipAgent).toBe(mode === 'checks');
    expect(f.cm.stop).toHaveBeenCalledTimes(1);
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
  }, 30_000);

  it.skipIf(!process.env.AUTOPOD_RECOVERY_DOCKER_FIXTURE_IMAGE)(
    'qualifies controller-owned stop against one disposable local Docker container, without mounts, network or deletion',
    async () => {
      const image = process.env.AUTOPOD_RECOVERY_DOCKER_FIXTURE_IMAGE;
      const socketPath = process.env.AUTOPOD_RECOVERY_DOCKER_FIXTURE_SOCKET;
      if (!image?.startsWith('sha256:') || !socketPath)
        throw new Error('Explicit cached image ID and local socket required');
      const docker = new Dockerode({ socketPath });
      await docker.getImage(image).inspect();
      const owned = await docker.createContainer({
        Image: image,
        Cmd: ['sleep', '300'],
        User: '1000:1000',
        Labels: { 'autopod.fixture': 'infrastructure-recovery' },
        HostConfig: {
          NetworkMode: 'none',
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          Memory: 67108864,
          PidsLimit: 32,
        },
      });
      try {
        await owned.start();
        const f = await fixture();
        f.ctx.podRepo.update(f.podId, { containerId: owned.id });
        const cm = new DockerContainerManager({
          docker,
          logger: f.ctx.deps.logger,
          managedDatabase: f.ctx.db,
        });
        f.deps.getContainerManager = () => cm;
        await f.recovery.recoverInfrastructure(f.podId, f.request, f.actor);
        await f.recovery.wait(f.input.id);
        const record = f.recovery.list(f.podId)[0]!;
        expect(record.blocked).toBeNull();
        expect(record.containerId).toBe(owned.id);
        expect(record.infrastructure).toMatchObject({ stopDispatched: true, stopped: true });
        expect(record.activated).toEqual({ generation: 2 });
        expect(await cm.getStatus(owned.id)).toBe('stopped');
        expect((await owned.inspect()).Config.Labels['autopod.fixture']).toBe(
          'infrastructure-recovery',
        );
        await expect(cm.stop(owned.id)).rejects.toThrow('Original continuation resource');
        await expect(cm.kill(owned.id)).rejects.toThrow('Original continuation resource');
        await expect(cm.execInContainer(owned.id, ['true'])).rejects.toThrow(
          'Original continuation resource',
        );
        expect(f.ctx.podRepo.listReferencedContainerIds()).toContain(owned.id);
        expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
      } finally {
        await owned.remove({ force: true });
      }
    },
    15000,
  );

  it('refuses unverified repair inputs and preserves old stopped-only admission', async () => {
    const f = await fixture('rework');
    await expect(
      f.recovery.recoverInfrastructure(
        f.podId,
        { ...f.request, instructions: { ...f.request.instructions!, sha256: '0'.repeat(64) } },
        f.actor,
      ),
    ).rejects.toThrow('checksummed');
    await expect(f.recovery.continueRetained(f.podId, f.input, f.actor)).rejects.toThrow(
      'stopped original',
    );
    expect(f.recovery.list(f.podId)).toEqual([]);
    expect(f.cm.stop).not.toHaveBeenCalled();
  });
});
