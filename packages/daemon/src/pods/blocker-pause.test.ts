import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEscalationMcpServer, PendingRequests } from '@autopod/escalation-mcp';
import { AutopodError, type EscalationRequest, type SpecContract } from '@autopod/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { resolveLaunchAgentRoute } from '../configuration/agent-route-resolution.js';
import { admitLaunch } from '../configuration/launch-admission.js';
import { resolveLaunchExecutionSettings } from '../configuration/launch-execution-settings.js';
import { createLaunchSnapshotRepository } from '../configuration/launch-snapshot.js';
import { createProviderAccountStore } from '../provider-accounts/provider-account-store.js';
import { createTestConfiguration } from '../test-utils/configuration-helpers.js';
import {
  completeEvent,
  createFailingValidationResult,
  createMockRuntime,
  createPassingValidationResult,
  createTestContext,
  statusEvent,
} from '../test-utils/mock-helpers.js';
import { IsolatedReviewer } from '../validation/isolated-reviewer.js';
import { ReviewerRunRepository } from '../validation/reviewer-run-repository.js';
import { isBlockingEscalation, persistEscalation } from './escalation-coordinator.js';
import { createSessionBridge } from './pod-bridge-impl.js';
import { createPodManager } from './pod-manager.js';

it.each([
  { hasQuestion: false, threshold: 3 },
  { hasQuestion: false, threshold: 10 },
  { hasQuestion: true, threshold: 3 },
  { hasQuestion: false, threshold: 10, completion: 'blocked by the execution environment' },
  { hasQuestion: false, threshold: 3, completion: 'blocked by the execution environment' },
  { hasQuestion: false, threshold: 10, budget: 'soft' as const },
  { hasQuestion: false, threshold: 10, budget: 'hard' as const },
  { hasQuestion: false, threshold: 3, unverified: true },
  { hasQuestion: false, threshold: 10, providerLimit: true },
])('holds infrastructure after settlement without displacing a question (%s)', async ({
  hasQuestion,
  threshold,
  completion = 'Finished',
  budget,
  unverified,
  providerLimit,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ctx = createTestContext({
    runtime: createMockRuntime({
      spawn: vi.fn(async function* () {
        yield statusEvent('Working');
        await gate;
        if (unverified)
          yield {
            type: 'error' as const,
            timestamp: new Date().toISOString(),
            message: 'Termination unconfirmed',
            fatal: true,
            executionTermination: 'unverified' as const,
          };
        else if (providerLimit)
          yield {
            type: 'error' as const,
            timestamp: new Date().toISOString(),
            message: 'Provider quota exhausted',
            fatal: true,
            classification: {
              category: 'quota_exhausted' as const,
              definitive: true,
              sanitizedMessage: 'Provider quota exhausted',
            },
          };
        else
          yield {
            ...completeEvent(completion),
            ...(budget ? { totalInputTokens: 20, totalOutputTokens: 1 } : {}),
          };
      }),
    }),
  });
  ctx.db.prepare('UPDATE profiles SET escalation_config = ? WHERE name = ?').run(
    JSON.stringify({
      ...ctx.profileStore.get('test-profile').escalation,
      autoPauseAfter: threshold,
    }),
    'test-profile',
  );
  if (budget) {
    ctx.db
      .prepare('UPDATE profiles SET token_budget_policy = ? WHERE name = ?')
      .run(budget, 'test-profile');
    expect(ctx.profileStore.get('test-profile').tokenBudgetPolicy).toBe(budget);
  }
  if (unverified)
    vi.mocked(ctx.runtime.suspend).mockRejectedValue(new Error('Suspension unconfirmed'));
  const waiters = new Map<string, PendingRequests>();
  ctx.deps.pendingRequestsByPod = waiters;
  const manager = createPodManager(ctx.deps);
  const pod = manager.createSession(
    {
      profileName: 'test-profile',
      task: 'Check blocker lifecycle',
      ...(budget ? { tokenBudget: 10 } : {}),
    },
    'operator',
  );
  const pending = new PendingRequests();
  waiters.set(pod.id, pending);
  const bridge = createSessionBridge({
    ...ctx.deps,
    podManager: manager,
    pendingRequestsByPod: waiters,
  });
  const { server } = createEscalationMcpServer({
    podId: pod.id,
    bridge,
    pendingRequests: pending,
  });
  const client = new Client({ name: 'blocker-threshold-fixture', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const process = manager.processPod(pod.id);
  const report = () =>
    client.callTool({
      name: 'report_blocker',
      arguments: {
        description: 'Optional source unavailable',
        attempted: ['Bounded request'],
        needs: 'Can proceed with remaining evidence',
      },
    });
  try {
    await vi.waitFor(() => expect(manager.getSession(pod.id).status).toBe('running'));
    for (let index = 0; index < 2; index++)
      bridge.createEscalation({
        id: `ai-${index}`,
        podId: pod.id,
        type: 'ask_ai',
        timestamp: new Date().toISOString(),
        payload: { question: 'Technical advice' },
        response: { respondedBy: 'ai', response: 'Advice only' },
      });
    if (hasQuestion)
      bridge.createEscalation({
        id: 'real-question',
        podId: pod.id,
        type: 'ask_human',
        timestamp: new Date().toISOString(),
        payload: { question: 'Choose product scope?' },
        response: null,
      });
    const update = ctx.podRepo.update;
    const fault = vi.spyOn(ctx.podRepo, 'update').mockImplementation((id, changes) => {
      if (changes.failureReason?.startsWith('Worker reported an infrastructure blocker'))
        throw new Error('injected report write fault');
      return update(id, changes);
    });
    try {
      expect(() =>
        bridge.createEscalation({
          id: 'rolled-back-report',
          podId: pod.id,
          type: 'report_blocker',
          timestamp: new Date().toISOString(),
          payload: {
            kind: 'infrastructure',
            requiresResponse: false,
            description: 'Runner unavailable',
            attempted: [],
            needs: 'Repair',
          },
          response: null,
        }),
      ).toThrow('injected report write fault');
      expect(bridge.getAutoPauseCount(pod.id)).toBe(2);
      expect(
        ctx.escalationRepo.listBySession(pod.id).some((entry) => entry.id === 'rolled-back-report'),
      ).toBe(false);
      expect(ctx.runtime.suspend).not.toHaveBeenCalled();
    } finally {
      fault.mockRestore();
    }
    for (let count = 1; count <= 4; count++) {
      const result = await report();
      expect(JSON.stringify(result)).toContain('No human answer');
      expect(manager.getSession(pod.id).status).toBe(hasQuestion ? 'awaiting_input' : 'running');
      expect(manager.getSession(pod.id).pendingEscalation?.id ?? null).toBe(
        hasQuestion ? 'real-question' : null,
      );
      expect(bridge.getAutoPauseCount(pod.id)).toBe(count + 2);
      // Recreated bridges use durable records, not a process-local or AI-only counter.
      const reopened = createSessionBridge({
        ...ctx.deps,
        podManager: manager,
        pendingRequestsByPod: waiters,
      });
      expect(reopened.getAutoPauseCount(pod.id)).toBe(count + 2);
      expect(bridge.getAiEscalationCount(pod.id)).toBe(2);
      if (!hasQuestion)
        bridge.reportProgress(pod.id, 'research', 'Preserving available work', 1, 2);
    }
    expect(ctx.runtime.spawn).toHaveBeenCalledTimes(1);
    expect(ctx.runtime.suspend).toHaveBeenCalledTimes(!hasQuestion && threshold === 3 ? 1 : 0);
  } finally {
    pending.cancelAll();
    release();
    await process;
    if (unverified) {
      await manager.reconcileInfrastructureBlocker(pod.id);
      expect(ctx.podRepo.taskExecutions?.hasUnverifiedTermination(pod.id)).toBe(true);
      expect(manager.getSession(pod.id)).toMatchObject({
        status: 'running',
        finalization: { sourcePreservedAt: null },
      });
      expect(ctx.containerManager.kill).not.toHaveBeenCalled();
    } else {
      if (!hasQuestion && threshold === 3)
        await vi.waitFor(() => expect(manager.getSession(pod.id).status).toBe('failed'));
      expect(manager.getSession(pod.id)).toMatchObject({
        status: hasQuestion ? 'awaiting_input' : 'failed',
        pendingEscalation: hasQuestion ? expect.objectContaining({ id: 'real-question' }) : null,
        failureReason: expect.stringContaining('Worker reported an infrastructure blocker:'),
        finalization: { sourcePreservedAt: expect.any(String) },
      });
      if (budget) {
        expect(manager.getSession(pod.id)).toMatchObject({
          tokenBudget: 10,
          budgetExtensionsUsed: 0,
          inputTokens: 20,
          outputTokens: 1,
        });
        expect(ctx.podRepo.taskExecutions?.snapshot(pod.id).recordedTotalTokens).toBe(21);
      }
      expect(ctx.validationEngine.validate).not.toHaveBeenCalled();
      if (!hasQuestion) {
        await expect(manager.resumePod(pod.id)).rejects.toMatchObject({
          code: 'INFRASTRUCTURE_BLOCKED',
        });
        await expect(
          manager.sendMessage(pod.id, 'ok', { type: 'human', id: 'owner' }),
        ).rejects.toMatchObject({ code: 'INFRASTRUCTURE_BLOCKED' });
        const restarted = createPodManager(ctx.deps);
        await expect(restarted.resumePod(pod.id)).rejects.toMatchObject({
          code: 'INFRASTRUCTURE_BLOCKED',
        });
        expect(ctx.runtime.spawn).toHaveBeenCalledTimes(1);
        expect(ctx.runtime.resume).not.toHaveBeenCalled();
        expect(ctx.validationEngine.validate).not.toHaveBeenCalled();
      }
      if (hasQuestion) {
        await manager.sendMessage(pod.id, 'Choose the narrower product scope', {
          type: 'human',
          userId: 'operator',
          displayName: 'Operator',
        });
        expect(ctx.escalationRepo.getOrThrow('real-question').response?.response).toBe(
          'Choose the narrower product scope',
        );
        expect(ctx.nudgeRepo.hasPending(pod.id)).toBe(true);
        expect(manager.getSession(pod.id)).toMatchObject({
          status: 'failed',
          pendingEscalation: null,
          finalization: { sourcePreservedAt: expect.any(String) },
        });
        expect(manager.getSession(pod.id).failureReason).not.toContain('Use Rework');
        expect(ctx.runtime.resume).not.toHaveBeenCalled();
        expect(ctx.runtime.spawn).toHaveBeenCalledTimes(1);
        expect(ctx.validationEngine.validate).not.toHaveBeenCalled();
      }
    }
    await client.close();
    await server.close();
    ctx.db.close();
  }
});

it.each(
  (['rejection', 'message', 'override'] as const).flatMap((route) =>
    (['fatal', 'throw', 'unverified', 'throw-unverified'] as const).map((mode) => ({
      route,
      mode,
    })),
  ),
)('preserves reported feedback after %j termination', async ({ route, mode }) => {
  let podId = '';
  let bridge!: ReturnType<typeof createSessionBridge>;
  const uncertain = mode === 'unverified' || mode === 'throw-unverified';
  const throwing = mode === 'throw' || mode === 'throw-unverified';
  const failure =
    mode === 'throw-unverified'
      ? new AutopodError('Native exit remains unknown', 'EXEC_EXIT_UNVERIFIED', 409)
      : new Error('Observed native feedback exit failed');
  const ctx = createTestContext({
    runtime: createMockRuntime({
      resume: vi.fn(async function* () {
        yield statusEvent('Feedback running');
        bridge.createEscalation({
          id: 'feedback-infra',
          podId,
          type: 'report_blocker',
          timestamp: new Date().toISOString(),
          response: null,
          payload: {
            kind: 'infrastructure',
            requiresResponse: false,
            description: 'Runner unavailable',
            attempted: [],
            needs: 'Qualified execution',
          },
        });
        if (throwing) throw failure;
        yield {
          type: 'error' as const,
          timestamp: new Date().toISOString(),
          message: 'Observed native feedback exit',
          fatal: true,
          ...(mode === 'unverified' ? { executionTermination: 'unverified' as const } : {}),
        };
      }),
    }),
  });
  try {
    const manager = createPodManager(ctx.deps);
    const pod = manager.createSession(
      { profileName: 'test-profile', task: 'Feedback custody' },
      'operator',
    );
    podId = pod.id;
    ctx.podRepo.update(podId, {
      status:
        route === 'rejection' ? 'validated' : route === 'override' ? 'awaiting_input' : 'paused',
      pauseReason: route === 'message' ? 'manual' : null,
      containerId: 'container-123',
      worktreePath: '/tmp/worktrees/test',
      claudeSessionId: 'native-session',
    });
    if (route === 'override') {
      const decision: EscalationRequest = {
        id: 'guidance',
        podId,
        type: 'validation_override',
        timestamp: new Date().toISOString(),
        response: null,
        payload: {
          findings: [
            {
              id: 'review:bounded',
              source: 'task_review',
              description: 'Address the bounded defect',
            },
          ],
          attempt: 1,
          maxAttempts: 3,
        },
      };
      ctx.escalationRepo.insert(decision);
      ctx.podRepo.update(podId, { pendingEscalation: decision });
    }
    bridge = createSessionBridge({ ...ctx.deps, podManager: manager });
    const operation =
      route === 'rejection'
        ? manager.rejectSession(podId, 'Address feedback')
        : manager.sendMessage(podId, 'Continue bounded work', {
            type: 'human',
            userId: 'operator',
          });
    if (throwing) await expect(operation).rejects.toBe(failure);
    else await operation;
    expect(manager.getSession(podId)).toMatchObject({
      status: uncertain ? 'running' : 'failed',
      finalization: { sourcePreservedAt: uncertain ? null : expect.any(String) },
    });
    expect(ctx.podRepo.taskExecutions?.hasUnverifiedTermination(podId)).toBe(uncertain);
    expect(ctx.runtime.resume).toHaveBeenCalledOnce();
    expect(ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(ctx.containerManager.kill).not.toHaveBeenCalled();
    expect(ctx.validationEngine.validate).not.toHaveBeenCalled();
    expect(ctx.escalationRepo.getOrThrow('feedback-infra').response).toBeNull();
  } finally {
    ctx.db.close();
  }
});

it.each(
  (['host_fetch', 'host_push', 'override_dismiss', 'override_guidance'] as const).flatMap(
    (source) =>
      (['settled', 'unverified'] as const).map((termination) => ({ source, termination })),
  ),
)('routes an answered daemon decision through real ownership: %j', async ({
  source,
  termination,
}) => {
  const ctx = createTestContext();
  ctx.deps.githubAuth = {
    resolveCredential: vi.fn(async () => ({ token: 'synthetic-git-key', username: 'synthetic' })),
    getStatus: vi.fn(async () => ({
      available: true as const,
      login: 'synthetic',
      setup: 'synthetic',
    })),
  };
  try {
    const manager = createPodManager(ctx.deps);
    const created = manager.createSession(
      { profileName: 'test-profile', task: 'Retain answered daemon decision custody' },
      'operator',
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    ctx.podRepo.update(created.id, {
      status: 'running',
      containerId: 'container-123',
      worktreePath: '/tmp/worktrees/test',
      validationAttempts: 2,
      validationOverrides: [
        {
          findingId: 'existing',
          description: 'Prior decision',
          action: 'dismiss',
          reason: 'Previously authorized',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    ctx.podRepo.completionJournal?.begin(ctx.podRepo.getOrThrow(created.id));
    const pod = ctx.podRepo.getOrThrow(created.id);
    const cycle = pod.finalization?.cycle;
    const ledger = ctx.podRepo.taskExecutions;
    if (!ledger || cycle === undefined) throw new Error('Missing bound execution fixture');
    const run = ledger.beginRun(pod.id, pod.lifecycleGeneration, cycle, {
      runtime: pod.runtime,
      model: pod.model,
      providerAccountId: null,
      resource: { containerId: pod.containerId, executionTarget: pod.executionTarget },
    });
    if (termination === 'unverified') ledger.retainUnverifiedRun(run);
    else ledger.finishRun(run, 'completed', null);
    const request: EscalationRequest = {
      id: 'daemon-decision',
      podId: pod.id,
      type:
        source === 'host_fetch' || source === 'host_push'
          ? 'request_credential'
          : 'validation_override',
      timestamp: new Date().toISOString(),
      response: null,
      payload:
        source === 'host_fetch' || source === 'host_push'
          ? { service: 'github', reason: 'Daemon identity needs repair', source }
          : {
              findings: [
                {
                  id: 'review:bounded',
                  source: 'task_review',
                  description: 'Address the bounded defect',
                },
              ],
              attempt: 2,
              maxAttempts: 3,
            },
    };
    persistEscalation(ctx.podRepo, ctx.escalationRepo, request, () => {
      ctx.podRepo.update(pod.id, { status: 'awaiting_input', pendingEscalation: request });
    });
    createSessionBridge({ ...ctx.deps, podManager: manager }).createEscalation({
      id: 'host-reply-infra',
      podId: pod.id,
      type: 'report_blocker',
      timestamp: new Date().toISOString(),
      response: null,
      payload: {
        kind: 'infrastructure',
        requiresResponse: false,
        description: 'Qualified runner required',
        attempted: [],
        needs: 'Repair execution',
      },
    });
    const queued = [...ctx.enqueuedSessions];
    const actor = { type: 'human' as const, userId: 'decision-owner' };
    const message =
      source === 'override_dismiss'
        ? 'dismiss all'
        : source === 'override_guidance'
          ? 'Keep the protections and fix the finding'
          : 'repaired';
    await manager.sendMessage(pod.id, message, actor);
    expect(manager.getSession(pod.id)).toMatchObject({
      status: termination === 'settled' ? 'failed' : 'running',
      pendingEscalation: null,
      containerId: pod.containerId,
      worktreePath: pod.worktreePath,
      validationAttempts: 2,
      validationOverrides: pod.validationOverrides,
      budgetExtensionsUsed: pod.budgetExtensionsUsed,
      lifecycleGeneration: pod.lifecycleGeneration,
      finalization: { sourcePreservedAt: termination === 'settled' ? expect.any(String) : null },
    });
    expect(ledger.hasUnverifiedTermination(pod.id)).toBe(termination === 'unverified');
    expect(ctx.escalationRepo.getOrThrow(request.id).response).toMatchObject({
      actor,
      response:
        source === 'host_push'
          ? 'daemon_auth_repaired'
          : source === 'host_fetch'
            ? 'credential_repaired'
            : message,
    });
    expect(ctx.escalationRepo.getOrThrow('host-reply-infra').response).toBeNull();
    expect(ctx.enqueuedSessions).toEqual(queued);
    expect(ctx.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(ctx.runtime.resume).not.toHaveBeenCalled();
    expect(ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(ctx.containerManager.stop).not.toHaveBeenCalled();
    expect(ctx.containerManager.kill).not.toHaveBeenCalled();
    expect(ctx.validationEngine.validate).not.toHaveBeenCalled();
  } finally {
    ctx.db.close();
  }
});
it('keeps legacy blockers and explicit human questions blocking', () => {
  const base = { id: 'legacy', podId: 'pod', timestamp: new Date().toISOString(), response: null };
  expect(
    isBlockingEscalation({
      ...base,
      type: 'report_blocker',
      payload: { description: 'Legacy', attempted: [], needs: 'Reply' },
    }),
  ).toBe(true);
  expect(
    isBlockingEscalation({ ...base, type: 'ask_human', payload: { question: 'Choose source' } }),
  ).toBe(true);
});

const externalReport = {
  description: 'Docker/PG17 not available',
  attempted: [],
  needs: 'Run this lane separately',
  externalCheckId: 'hosted-lane',
};

async function checkedArtifactFixture(
  externalAcceptance = false,
  checkOutcome: 'pass' | 'fail' | 'missing-fact' = 'pass',
) {
  const ctx = createTestContext({
    validationResultFactory: ({ podId, attempt }) => {
      if (checkOutcome === 'fail') return createFailingValidationResult(podId, attempt);
      return {
        ...createPassingValidationResult(podId, attempt),
        factValidation:
          checkOutcome === 'missing-fact'
            ? null
            : {
                status: 'pass',
                results: [
                  {
                    factId: 'component-suite',
                    proves: ['component'],
                    artifactPath: 'file.ts',
                    command: 'node --test component.test.js',
                    passed: true,
                    status: 'pass',
                    exitCode: 0,
                    reasoning: 'Executed in fixture',
                  },
                ],
              },
        taskReview: {
          status: 'pass',
          reasoning: 'Diff reviewed',
          issues: [],
          model: 'fixture',
          screenshots: [],
          diff: '',
        },
      };
    },
  });
  // Simulate an authorized corrected source identity on retry without a real runner.
  let retrySource = 'a'.repeat(64);
  ctx.deps.captureRetryIdentity = async () => ({
    source: retrySource,
    contract: null,
    commands: null,
    environment: null,
    implementation: null,
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'autopod-external-check-'));
  vi.stubEnv('DATA_DIR', dir);
  const pending = new PendingRequests();
  const client = new Client({ name: 'declared-external-check-fixture', version: '1' });
  const close = async () => {
    pending.cancelAll();
    await client.close();
    ctx.db.close();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const { store, services } = createTestConfiguration(ctx.db);
    const snapshots = createLaunchSnapshotRepository(ctx.db, store);
    const accounts = createProviderAccountStore(ctx.db);
    accounts.create({
      id: 'account',
      name: 'Fixture',
      provider: 'anthropic',
      credentials: { provider: 'anthropic', apiKey: 'fixture-only' },
    });
    services.resolveAgentRoute = async (route) => resolveLaunchAgentRoute(route, accounts);
    ctx.deps.providerAccountStore = accounts;
    const image = `sha256:${'a'.repeat(64)}`;
    const reviewer = new IsolatedReviewer({
      runs: new ReviewerRunRepository(ctx.db),
      accounts,
      logger: ctx.deps.logger,
      manager: () => ctx.containerManager,
      image: () => image,
      readPod: (id) => ctx.podRepo.getOrThrow(id),
      assertAllowed: async () => {},
    });
    ctx.deps.launchConfiguration = {
      read: snapshots.get,
      executionSettings: (config) => resolveLaunchExecutionSettings(config, { image }),
      assertCurrentCapabilities: async () => {},
      prepareEnvironment: async () => image,
      reviewer,
    };
    vi.mocked(ctx.containerManager.extractDirectoryFromContainer).mockImplementation(
      async (_container, _source, destination) => {
        await writeFile(path.join(destination, 'research-output.md'), 'Checked artifact');
      },
    );
    const manager = createPodManager(ctx.deps);
    const contract: SpecContract = {
      contractVersion: 1,
      title: 'Runnable unit checks and external hosted lane',
      dependsOn: [],
      scenarios: [
        // biome-ignore lint/suspicious/noThenProperty: executable contract scenario schema
        { id: 'component', given: ['Source'], when: ['Checked'], then: ['Preserved'] },
      ],
      requiredFacts: [
        {
          id: 'component-suite',
          proves: ['component'],
          kind: 'unit-test',
          artifact: { path: './file.ts', change: 'update' },
          command: 'node --test component.test.js',
        },
      ],
      humanReview: externalAcceptance
        ? [
            {
              id: 'hosted',
              covers: ['component'],
              criterion: 'Read actual PG17 evidence',
              reason: 'External executor',
            },
          ]
        : [],
      externalChecks: [
        {
          id: 'hosted-lane',
          check: 'Hosted transaction and browser lane',
          expectedExecutor: 'PG17 and Chromium runner',
          ...(externalAcceptance ? { humanReviewId: 'hosted' } : {}),
        },
      ],
    };
    const { podId } = await admitLaunch({
      request: {
        repositoryId: 'repo-a',
        task: 'Preserve an independently checked artifact',
        work: { contract },
        overrides: {
          workflow: {
            output: 'artifact',
            completion: 'deliver',
            validationPhases: ['build', 'test', 'facts', 'review'],
          },
          ai: {
            reviewer: {
              mode: 'independent',
              route: { providerAccountId: 'account', runtime: 'claude', model: 'claude-opus-4-6' },
            },
          },
        },
      },
      actorId: 'operator',
      services,
      snapshots,
      createPod: (config) => manager.createResolvedSession(config, 'operator').id,
    });

    const pod = () => ctx.podRepo.getOrThrow(podId);
    ctx.podRepo.update(podId, { status: 'running', containerId: 'container', worktreePath: dir });
    const journal = ctx.podRepo.completionJournal;
    const executions = ctx.podRepo.taskExecutions;
    if (!journal || !executions) throw new Error('Worker settlement evidence is unavailable');
    journal.begin(pod());
    const current = pod();
    if (!current.finalization) throw new Error('Completion cycle is unavailable');
    const run = executions.beginRun(
      podId,
      current.lifecycleGeneration,
      current.finalization.cycle,
      {
        runtime: current.runtime,
        model: current.model,
        providerAccountId: current.providerAccountIdSnapshot,
        resource: { containerId: current.containerId, executionTarget: current.executionTarget },
      },
    );
    const bridge = createSessionBridge({
      ...ctx.deps,
      podManager: manager,
      pendingRequestsByPod: new Map([[podId, pending]]),
    });
    const { server } = createEscalationMcpServer({ podId, bridge, pendingRequests: pending });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    const finish = async () => {
      executions.finishRun(run, 'completed', null);
      journal.settle(pod(), 'Worker settled');
      await manager.handleCompletion(podId);
    };
    const report = (args: Record<string, unknown> = externalReport) =>
      client.callTool({ name: 'report_blocker', arguments: args });
    const repairChecks = () => {
      retrySource = 'b'.repeat(64);
      checkOutcome = 'pass';
    };
    return { ctx, podId, pod, manager, finish, report, repairChecks, close };
  } catch (error) {
    await close();
    throw error;
  }
}

describe('declared external NOT-RUN checks', () => {
  it('does not validate or collect while the coding worker is active', async () => {
    const f = await checkedArtifactFixture();
    try {
      await expect(f.manager.triggerValidation(f.podId, { force: true })).rejects.toMatchObject({
        code: 'CHECKED_ARTIFACT_WORKER_UNSETTLED',
      });
      expect(f.pod()).toMatchObject({ status: 'running', validationAttempts: 0 });
      expect(f.ctx.validationEngine.validate).not.toHaveBeenCalled();
      expect(f.ctx.containerManager.extractDirectoryFromContainer).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('prepares and auto-commits Docker deliverables before validation begins', async () => {
    const f = await checkedArtifactFixture();
    try {
      vi.mocked(
        f.ctx.worktreeManager.commitPendingChangesWithGeneratedMessage,
      ).mockResolvedValueOnce(true);
      await f.finish();
      expect(f.ctx.worktreeManager.commitPendingChangesWithGeneratedMessage).toHaveBeenCalledOnce();
      expect(f.ctx.worktreeManager.commitPendingChangesWithGeneratedMessage).toHaveBeenCalledBefore(
        f.ctx.validationEngine.validate,
      );
      expect(f.pod().status).toBe('complete');
    } finally {
      await f.close();
    }
  });

  it('does not publish an artifact when the checked source cannot be verified after copying', async () => {
    const f = await checkedArtifactFixture();
    try {
      let copied = false;
      const exec = vi.mocked(f.ctx.containerManager.execInContainer);
      const run = exec.getMockImplementation();
      if (!run) throw new Error('Missing execution fixture');
      exec.mockImplementation((...args) => {
        if (copied && args[1].includes('AUTOPOD_SOURCE_PROBE=autopod-validation-source-v1'))
          return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'Source unavailable' });
        return run(...args);
      });
      vi.mocked(f.ctx.containerManager.extractDirectoryFromContainer).mockImplementationOnce(
        async (_container, _source, destination) => {
          await writeFile(path.join(destination, 'research-output.md'), 'Source changed');
          copied = true;
        },
      );
      await f.finish();
      expect(copied).toBe(true);
      expect(f.pod()).toMatchObject({
        status: 'failed',
        lastValidationResult: { overall: 'pass' },
        artifactsPath: null,
        failureReason: expect.stringContaining('matching the checked source'),
      });
      expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
      await expect(f.manager.resumePod(f.podId)).rejects.toMatchObject({ code: 'INVALID_STATE' });
      expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('can retry failed checks on settled artifact work without an agent, pull or PR', async () => {
    const f = await checkedArtifactFixture(false, 'fail');
    try {
      await f.finish();
      expect(f.pod().status).toBe('review_required');
      f.repairChecks();
      expect(await f.manager.resumePod(f.podId)).toMatchObject({ action: 'revalidate' });
      expect(f.pod().status).toBe('complete');
      expect(f.ctx.validationEngine.validate).toHaveBeenCalledTimes(2);
      expect(f.ctx.worktreeManager.pullBranch).not.toHaveBeenCalled();
      expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
      expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('can request explicit Rework after a configured artifact check fails', async () => {
    const f = await checkedArtifactFixture(false, 'fail');
    try {
      await f.finish();
      const generation = f.pod().lifecycleGeneration;
      await f.manager.triggerValidation(f.podId, { force: true });
      expect(f.pod()).toMatchObject({ status: 'queued', lifecycleGeneration: generation + 1 });
      expect(f.ctx.validationEngine.validate).toHaveBeenCalledOnce();
    } finally {
      await f.close();
    }
  });

  it.each([
    { externalAcceptance: false, checkOutcome: 'pass', reportNotRun: true, status: 'complete' },
    {
      externalAcceptance: true,
      checkOutcome: 'pass',
      reportNotRun: true,
      status: 'review_required',
    },
    {
      externalAcceptance: true,
      checkOutcome: 'pass',
      reportNotRun: false,
      status: 'review_required',
    },
    {
      externalAcceptance: false,
      checkOutcome: 'fail',
      reportNotRun: true,
      status: 'review_required',
    },
    {
      externalAcceptance: false,
      checkOutcome: 'missing-fact',
      reportNotRun: true,
      status: 'review_required',
    },
  ] as const)('runs configured validation rather than skipping it: $status/$reportNotRun/$checkOutcome', async ({
    externalAcceptance,
    checkOutcome,
    reportNotRun,
    status,
  }) => {
    const f = await checkedArtifactFixture(externalAcceptance, checkOutcome);
    try {
      if (reportNotRun) {
        expect(await f.report()).toMatchObject({
          content: [{ type: 'text', text: expect.stringContaining('NOT RUN') }],
        });
        expect(f.ctx.escalationRepo.listBySession(f.podId)).toEqual([
          expect.objectContaining({
            payload: expect.objectContaining({
              kind: 'expected-external-deferral',
              lifecycleGeneration: f.pod().lifecycleGeneration,
              deferral: {
                check: 'Hosted transaction and browser lane',
                expectedExecutor: 'PG17 and Chromium runner',
              },
            }),
          }),
        ]);
      }
      expect(f.ctx.podRepo.hasInfrastructureBlocker(f.podId)).toBe(false);
      await f.finish();
      expect(f.ctx.validationEngine.validate).toHaveBeenCalledOnce();
      expect(f.ctx.validationEngine.validate).toHaveBeenCalledWith(
        expect.objectContaining({
          contract: expect.objectContaining({
            requiredFacts: [expect.objectContaining({ id: 'component-suite' })],
          }),
          skipPhases: expect.not.arrayContaining(['facts']),
          reviewerExecutor: expect.any(Function),
        }),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      expect(f.pod()).toMatchObject({
        status,
        validationAttempts: 1,
        lastValidationResult: { overall: checkOutcome === 'fail' ? 'fail' : 'pass' },
      });
      if (checkOutcome !== 'pass') {
        expect(f.pod().failureReason).toMatch(/did not produce all required passing evidence/);
        expect(f.pod().artifactsPath).toBeNull();
      }
      if (externalAcceptance) {
        expect(f.pod().failureReason).toMatch(
          /External acceptance evidence is pending: hosted-lane/,
        );
        expect(f.pod().finalization?.sourcePreservedAt).toBeTruthy();
        expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
        await expect(f.manager.forceApprove(f.podId)).rejects.toMatchObject({
          code: 'CHECKED_ARTIFACT_GATES_REQUIRED',
        });
        expect(() => f.manager.setSkipValidation(f.podId, true)).toThrow(
          /External acceptance evidence is pending/,
        );
      }
      expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
      expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('refuses undeclared, conflicting and stale reports without a receipt', async () => {
    const f = await checkedArtifactFixture();
    try {
      expect(await f.report({ ...externalReport, externalCheckId: 'not-declared' })).toMatchObject({
        isError: true,
      });
      expect(
        await f.report({
          ...externalReport,
          deferral: { check: 'Spoof', expectedExecutor: 'Other' },
        }),
      ).toMatchObject({ isError: true });
      f.ctx.podRepo.incrementLifecycleGeneration(f.podId);
      expect(await f.report()).toMatchObject({ isError: true });
      expect(f.ctx.escalationRepo.listBySession(f.podId)).toEqual([]);
      expect(f.pod().failureReason).toBeNull();
    } finally {
      await f.close();
    }
  });

  it('preserves a real infrastructure hold even when the launch declares an external lane', async () => {
    const f = await checkedArtifactFixture();
    try {
      expect(
        await f.report({
          description: 'Required task executor failed',
          attempted: ['configured check'],
          needs: 'repair validation executor',
        }),
      ).toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('will hold completion') }],
      });
      await f.finish();
      expect(f.pod()).toMatchObject({ status: 'failed', validationAttempts: 0 });
      expect(f.ctx.validationEngine.validate).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
});
