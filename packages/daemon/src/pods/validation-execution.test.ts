import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TaskRetryIdentity, ValidationResult } from '@autopod/shared';
import { AutopodError } from '@autopod/shared';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AzureSandboxApiClient } from '../containers/azure-sandbox-api-client.js';
import { ExecNotDispatchedError } from '../containers/exec-exit-evidence.js';
import { RoutingContainerManager } from '../containers/routing-container-manager.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import {
  FACTS_ARTIFACT_OUTPUT_BYTES,
  FACTS_ARTIFACT_TIMEOUT_MS,
  sandboxFactsArtifactCommand,
} from '../containers/sandbox-facts-artifact.js';
import { createDatabase } from '../db/connection.js';
import type {
  ValidationEngine,
  ValidationEngineConfig,
  ValidationPhaseCallbacks,
} from '../interfaces/validation-engine.js';
import * as claudeCli from '../runtimes/run-claude-cli.js';
import {
  createMockContainerManager,
  createMockProfileStore,
  createTestDb,
  insertTestProfile,
  logger,
} from '../test-utils/mock-helpers.js';
import { createLocalValidationEngine } from '../validation/local-validation-engine.js';
import { captureValidationRetryIdentity } from '../validation/retry-identity.js';
import { ReviewerBudgetAdmissionError } from '../validation/reviewer-budget-admission.js';
import { createNudgeRepository } from './nudge-repository.js';
import { createPodRepository } from './pod-repository.js';
import { RepositoryPreparationError } from './repository-preparation.js';
import { TaskRetryBlockedError } from './task-retry-ledger.js';
import { createValidationExecution } from './validation-execution.js';
import { validationResultHash } from './validation-execution-ledger.js';
import { createValidationExecutionRecovery } from './validation-execution-recovery.js';
import {
  isReviewInfrastructureOnlyFailure,
  isValidationInfrastructureOnlyFailure,
} from './validation-infrastructure.js';
import { captureValidationOwnership, ValidationSupersededError } from './validation-ownership.js';
import { assertValidationMutationSettled } from './validation-recovery-policy.js';
import { makeUnexpectedValidationFailureResult } from './validation-workflow-policy.js';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(() => Promise.resolve()) }));
beforeEach(() => {
  vi.mocked(sleep).mockClear();
  vi.mocked(sleep).mockImplementation(() => Promise.resolve());
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Dependencies = Parameters<typeof createValidationExecution>[0];
const identity: TaskRetryIdentity = {
  source: 'a'.repeat(64),
  contract: 'b'.repeat(64),
  commands: 'c'.repeat(64),
  environment: null,
  implementation: null,
};
function result(kind: 'pass' | 'fail' | 'infra' | 'review' = 'pass'): ValidationResult {
  return {
    podId: 'worker',
    attempt: 1,
    timestamp: '2026-10-17T12:00:00Z',
    overall: kind === 'pass' ? 'pass' : 'fail',
    duration: 1,
    smoke: {
      status: 'pass',
      build: { status: 'pass', output: '', duration: 1 },
      health: { status: 'pass', url: '', responseCode: 200, duration: 1 },
      pages: [],
    },
    taskReview: null,
    ...(kind === 'infra'
      ? {
          infrastructureFailure: {
            phase: 'test' as const,
            code: 'SYNTHETIC_INFRA',
            message: 'synthetic infrastructure',
            retryable: true,
          },
        }
      : {}),
    ...(kind === 'review' ? { reviewSkipKind: 'review-timeout' as const } : {}),
  };
}
function fixture(sandbox = false, exactDocker = false) {
  const containerId = sandbox
    ? '11111111-1111-4111-8111-111111111111'
    : exactDocker
      ? 'a'.repeat(64)
      : 'execution-container';
  const directory = mkdtempSync(join(tmpdir(), 'validation-execution-'));
  const file = join(directory, 'state.db');
  const seed = createTestDb();
  try {
    insertTestProfile(seed);
    writeFileSync(file, seed.serialize());
  } finally {
    seed.close();
  }
  let db = createDatabase(file, pino({ level: 'silent' }));
  const repo = createPodRepository(db);
  repo.insert({
    id: 'worker',
    profileName: 'test-profile',
    task: 'Execute checks',
    status: 'validating',
    model: 'model',
    runtime: 'codex',
    executionTarget: sandbox ? 'sandbox' : 'local',
    branch: 'feature',
    userId: 'operator',
    maxValidationAttempts: 3,
    skipValidation: false,
    outputMode: 'pr',
    options: { agentMode: 'auto', output: 'pr', validate: true, validationSuite: 'full' },
  });
  repo.update('worker', {
    containerId,
    worktreePath: '/private/execution-tree',
  });
  const pod = repo.getOrThrow('worker');
  const ledger = repo.taskRetries;
  if (!ledger) throw new Error('Missing ledger fixture');
  const nudges = createNudgeRepository(db);
  let currentInvocation = true;
  const ownership = captureValidationOwnership(pod, {
    readCurrent: () => repo.getOrThrow('worker'),
    isCurrentInvocation: () => currentInvocation,
    hasPendingDecision: () =>
      nudges.hasPending('worker') || (repo.hasUnansweredDecision?.('worker') ?? false),
  });
  const assert = vi.spyOn(ownership, 'assertCurrent');
  const controller = new AbortController();
  const cm = createMockContainerManager();
  if (sandbox) Object.assign(cm, { executionResourceScope: 'test-scope' });
  if (exactDocker)
    cm.getResourceKey = vi.fn(async () => JSON.stringify(['docker', 'engine', containerId]));
  const containerFactory = { get: vi.fn(() => cm) };
  const profile = createMockProfileStore(db).get('test-profile');
  const config: ValidationEngineConfig = {
    podId: 'worker',
    containerId,
    executionTarget: sandbox ? 'sandbox' : 'local',
    previewUrl: 'http://preview',
    buildCommand: 'build',
    startCommand: 'start',
    healthPath: '/',
    healthTimeout: 120,
    smokePages: [],
    attempt: 1,
    validationSuite: 'full',
    task: 'Execute checks',
    diff: 'diff',
    reviewerModel: 'reviewer',
    reviewerProvider: 'anthropic',
  };
  const order: string[] = [];
  const capture = vi.fn(async (_config: ValidationEngineConfig) => {
    order.push('identity');
    return identity;
  });
  const retrySource: Dependencies['retrySource'] = {
    validationInfrastructureRetryBackoffMs: [0, 0],
    captureRetryIdentity: capture,
  };
  const provenance = vi.fn<Dependencies['recordValidationProvenance']>(
    async (_config, _purpose, assertCurrent) => {
      order.push('provenance');
      assertCurrent();
    },
  );
  const bound = vi.fn<Dependencies['resolveEffectiveBoundProfile']>(() => {
    order.push('binding');
    return profile;
  });
  const preflight = vi.fn<Dependencies['withReviewerLaunchPreflight']>((cfg, owner) => {
    order.push('preflight');
    return { ...cfg, assertReviewerCurrent: owner.assertCurrent };
  });
  const owned = vi.fn<Dependencies['ownedValidationCallbacks']>((owner, callbacks) => ({
    onPhaseStarted: (...args) => {
      if (owner.isCurrent()) callbacks?.onPhaseStarted?.(...args);
    },
    onPhaseCompleted: (...args) => {
      if (owner.isCurrent()) callbacks?.onPhaseCompleted?.(...args);
    },
    onReviewProgress: (...args) => {
      if (owner.isCurrent()) callbacks?.onReviewProgress?.(...args);
    },
    onReviewerBudgetRefused: (...args) => {
      if (owner.isCurrent()) callbacks?.onReviewerBudgetRefused?.(...args);
    },
  }));
  const phase = vi.fn();
  const callbacks: ValidationPhaseCallbacks = {
    onPhaseStarted: phase,
    onPhaseCompleted: vi.fn(),
    onReviewProgress: vi.fn(),
  };
  const engine = vi.fn<ValidationEngine['validate']>(async () => {
    order.push('engine');
    return result();
  });
  const activity = vi.fn<Dependencies['emitActivityStatus']>();
  const log = logger.child({ test: 'validation-execution' });
  const errors = vi.spyOn(log, 'error');
  const unexpected = vi.fn(makeUnexpectedValidationFailureResult);
  const start = ledger.start.bind(ledger);
  const finish = ledger.finish.bind(ledger);
  const admitted = vi.spyOn(ledger, 'admit');
  const started = vi.spyOn(ledger, 'start').mockImplementation((id) => {
    order.push('start');
    return start(id);
  });
  const finished = vi.spyOn(ledger, 'finish').mockImplementation((...args) => {
    order.push('finish');
    return finish(...args);
  });
  const dependencies: Dependencies = {
    logger: log,
    containerManagerFactory: containerFactory,
    podRepo: repo,
    validationEngine: { validate: engine },
    retrySource,
    recordValidationProvenance: provenance,
    resolveEffectiveBoundProfile: bound,
    withReviewerLaunchPreflight: preflight,
    ownedValidationCallbacks: owned,
    emitActivityStatus: activity,
    publishValidationResult: (podId, _attempt, value) => {
      repo.validationExecutions?.recordResult(value);
      repo.update(podId, { lastValidationResult: value });
    },
    makeUnexpectedValidationFailureResult: unexpected,
    validationInfrastructureFailureLabel: () => 'Infrastructure during test',
    isReviewInfrastructureOnlyFailure,
    reviewInfrastructureFailureLabel: () => 'Review unavailable',
  };
  const module = createValidationExecution(dependencies);
  return {
    db: () => db,
    repo,
    pod,
    ledger,
    nudges,
    ownership,
    assert,
    controller,
    cm,
    containerFactory,
    profile,
    config,
    order,
    capture,
    retrySource,
    provenance,
    bound,
    preflight,
    owned,
    phase,
    callbacks,
    engine,
    activity,
    errors,
    unexpected,
    admitted,
    started,
    finished,
    dependencies,
    run: (message = 'engine failed') =>
      module.validateWithInfrastructureRetries(config, controller, callbacks, message, ownership),
    replace() {
      repo.update('worker', { containerId: 'replacement-container' });
    },
    supersede() {
      currentInvocation = false;
    },
    reopen() {
      db.close();
      db = createDatabase(file, pino({ level: 'silent' }));
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
      expect(db.pragma('foreign_key_check')).toEqual([]);
      const reopened = createPodRepository(db);
      const state = reopened.taskRetries?.state('worker');
      if (!state) throw new Error('Missing reopened ledger');
      const rows = db
        .prepare(
          'SELECT outcome, started_at, ended_at, measured_duration_ms FROM task_retry_attempts WHERE pod_id = ? ORDER BY rowid',
        )
        .all('worker') as Array<{
        outcome: string | null;
        started_at: string | null;
        ended_at: string | null;
        measured_duration_ms: number | null;
      }>;
      return { state, rows, repo: reopened, pod: reopened.getOrThrow('worker') };
    },
    close() {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

describe('Azure Facts observed proof', () => {
  const artifact = 'proof.bin';
  const hash = createHash('sha256')
    .update(Buffer.from([0, 0xff, 10, 13]))
    .digest('hex');
  const factCommand = 'fixture-fact-command';

  function setup(
    mode:
      | 'match'
      | 'missing'
      | 'wrong'
      | 'malformed'
      | 'blocked'
      | 'staging forbidden'
      | 'child not started'
      | 'absent'
      | 'unavailable',
    {
      enrollment = 'exact',
      loseCommand = false,
      rejectPath = false,
      target = 'sandbox',
      staleAfterStage,
      missingPrerequisite,
    }: {
      enrollment?: 'exact' | 'off' | 'other';
      loseCommand?: boolean;
      rejectPath?: boolean;
      target?: 'sandbox' | 'local';
      staleAfterStage?: 'source' | 'worker';
      missingPrerequisite?: 'observer' | 'owner';
    } = {},
  ) {
    const f = fixture(target === 'sandbox');
    const calls: string[] = [];
    let sourceCurrent = true;
    if (staleAfterStage === 'source') {
      f.config.artifactSource = {
        sha256: 'a'.repeat(64),
        verify: async () => {},
        assertCurrent() {
          if (!sourceCurrent) throw new ValidationSupersededError();
        },
      };
    }
    const review = vi.spyOn(claudeCli, 'runClaudeCli').mockResolvedValue({
      stdout: JSON.stringify({ status: 'pass', reasoning: 'Fixture review', issues: [] }),
    });
    const artifactPath = rejectPath ? 'sub/../proof.bin' : artifact;
    Object.assign(f.config, {
      buildCommand: '',
      startCommand: '',
      hasWebUi: false,
      validationSuite: 'custom',
      extraExecEnv: { FIXTURE_TASK_ENV: 'fixture-only' },
      diff: `diff --git a/${artifactPath} b/${artifactPath}\ndeleted file mode 100644\n`,
      contract: {
        contractVersion: 1,
        title: 'Observed proof transport fixture',
        dependsOn: [],
        scenarios: [],
        humanReview: [],
        requiredFacts: [
          {
            id: 'proof',
            proves: [],
            kind: 'custom-command',
            artifact: {
              path: artifactPath,
              change:
                rejectPath || mode === 'absent' || mode === 'unavailable' ? 'delete' : 'touch',
            },
            command: factCommand,
          },
        ],
      },
    });
    const reply = (stdout = '', exitCode = 0) =>
      new Response(JSON.stringify({ stdout, stderr: '', exitCode }));
    let execId = '';
    let stopping = false;
    const client = new AzureSandboxApiClient(
      {
        subscriptionId: 'offline',
        resourceGroup: 'offline',
        location: 'offline',
        sandboxGroup: 'offline',
        credential: { getToken: async () => ({ token: 'fixture' }) },
        retry: { maxAttempts: 3, maxDelayMs: 0 },
        fetch: async (url, init) => {
          expect(
            new URL(url).pathname.endsWith(
              `/sandboxes/${f.config.containerId}/executeShellCommand`,
            ),
          ).toBe(true);
          expect(init?.method).toBe('POST');
          const { command, user } = JSON.parse(String(init?.body)) as {
            command: string;
            user?: string;
          };
          if (user === 'root') {
            expect(init?.redirect).toBe('error');
            expect(command).not.toContain('FIXTURE_TASK_ENV');
            if (command.includes('os.mkdir')) {
              calls.push('stage');
              const encoded = command.match(/[A-Za-z0-9+/=]{200,}/)?.[0] ?? '';
              const spec = JSON.parse(Buffer.from(encoded, 'base64').toString());
              execId = spec.execId;
              expect(spec).toEqual({
                root: `/run/autopod-goal-exec-${execId}`,
                execId,
                command: sandboxFactsArtifactCommand(artifact),
                cwd: '/',
                stdin: false,
                buffered: {
                  maxOutputBytes: FACTS_ARTIFACT_OUTPUT_BYTES,
                  deadlineMs: expect.any(Number),
                },
              });
              expect(spec.buffered.deadlineMs - Date.now()).toBeLessThanOrEqual(
                FACTS_ARTIFACT_TIMEOUT_MS,
              );
              expect(command).toContain('os.setgroups([]);os.setgid(1000);os.setuid(1000)');
              if (staleAfterStage === 'source') sourceCurrent = false;
              if (staleAfterStage === 'worker') f.replace();
              return mode === 'staging forbidden' ? new Response(null, { status: 403 }) : reply();
            }
            expect(command).toContain(`/run/autopod-goal-exec-${execId}/`);
            if (command.endsWith('--detach')) {
              calls.push('launch');
              return new Response(null, { status: 403 });
            }
            if (command.endsWith('/stop')) {
              calls.push('stop');
              stopping = true;
              return reply();
            }
            expect(command).toContain('state.json');
            calls.push('receipt');
            if (stopping || mode === 'blocked') return new Response(null, { status: 403 });
            if (mode === 'missing') return reply('null');
            if (mode === 'malformed') return reply('{');
            const stdout = mode === 'absent' ? 'missing\n' : `sha256:${hash}\n`;
            return reply(
              JSON.stringify({
                execId: mode === 'wrong' ? 'another-exec' : execId,
                observedExit: true,
                childStarted: mode !== 'child not started',
                exitCode: mode === 'unavailable' ? 2 : 0,
                timedOut: false,
                output: { stdout: Buffer.from(stdout).toString('base64'), stderr: '' },
              }),
            );
          }
          if (command.includes('test -e')) calls.push('incumbent presence');
          if (command.includes('sha256sum')) {
            calls.push('incumbent hash');
            return reply(hash);
          }
          if (command.includes(factCommand)) {
            calls.push('fact command');
            if (loseCommand) return new Response(null, { status: 403 });
          }
          if (command.includes('find ') && command.includes('evidence/proof'))
            calls.push('attachments');
          return reply();
        },
      },
      logger,
    );
    const sandbox = new SandboxContainerManager(client, logger);
    f.dependencies.containerManagerFactory.get = () => (target === 'sandbox' ? sandbox : f.cm);
    const router = new RoutingContainerManager({
      local: f.cm,
      sandbox,
      resolveTarget: (id) => f.repo.list().find((pod) => pod.containerId === id)?.executionTarget,
    });
    if (missingPrerequisite === 'observer') {
      vi.spyOn(router, 'getSandboxFactsArtifactObserver').mockReturnValue(undefined);
    }
    const enrolledId =
      enrollment === 'exact' ? f.config.containerId : '22222222-2222-4222-8222-222222222222';
    const engine = createLocalValidationEngine(
      router,
      undefined,
      undefined,
      undefined,
      undefined,
      enrollment === 'off' ? undefined : { azureFactsObservedProof: (id) => id === enrolledId },
    );
    f.engine.mockImplementation((config, ...args) =>
      engine.validate(
        missingPrerequisite === 'owner' ? { ...config, assertReviewerCurrent: undefined } : config,
        ...args,
      ),
    );
    return { ...f, calls, review, azureExec: vi.spyOn(client, 'exec') };
  }

  it.each([
    'off',
    'other',
  ] as const)('keeps the incumbent evidence path with %s enrollment', async (enrollment) => {
    const f = setup('match', { enrollment });
    try {
      expect((await f.run()).factValidation?.results[0]?.artifact?.hash).toBe(hash);
      expect(f.calls).toEqual([
        'incumbent presence',
        'incumbent hash',
        'fact command',
        'attachments',
      ]);
    } finally {
      f.close();
    }
  });

  it.each([
    'observer',
    'owner',
  ] as const)('does not fall back when an enrolled Sandbox lacks its %s', async (missingPrerequisite) => {
    const f = setup('match', { missingPrerequisite });
    try {
      const output = await f.run();
      expect(output.overall).toBe('fail');
      expect(output.infrastructureFailure).toMatchObject({
        phase: 'facts',
        factOperation: 'artifact-hash',
        code: 'FACTS_ARTIFACT_OBSERVER_UNAVAILABLE',
        retryable: false,
        command: { dispatch: 'not_attempted_proven' },
      });
      expect(f.calls).toEqual([]);
      expect(f.cm.execInContainer).not.toHaveBeenCalled();
      expect(f.review).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it('does not send an exactly enrolled Docker ID to Azure', async () => {
    const f = setup('match', { target: 'local' });
    try {
      expect((await f.run()).factValidation?.results[0]?.passed).toBe(true);
      expect(f.azureExec).not.toHaveBeenCalled();
      expect(vi.mocked(f.cm.execInContainer).mock.calls.map(([, argv]) => argv.join(' '))).toEqual(
        expect.arrayContaining([
          expect.stringContaining('test -e'),
          expect.stringContaining(factCommand),
        ]),
      );
    } finally {
      f.close();
    }
  });

  it('does not fall back when the enrolled worker loses its route before probe selection', async () => {
    const f = setup('match');
    try {
      f.phase.mockImplementation((phase) => {
        if (phase === 'facts') f.replace();
      });
      await expect(f.run()).rejects.toBeInstanceOf(ValidationSupersededError);
      expect(f.calls).toEqual([]);
      expect(f.cm.execInContainer).not.toHaveBeenCalled();
      expect(f.review).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it.each([
    'source',
    'worker',
  ] as const)('stops after staging when %s ownership changes before detach', async (staleAfterStage) => {
    const f = setup('match', { staleAfterStage });
    try {
      if (staleAfterStage === 'worker') {
        await expect(f.run()).rejects.toBeInstanceOf(ValidationSupersededError);
      } else {
        const output = await f.run();
        expect(output.overall).toBe('fail');
        expect(output.factValidation?.results ?? []).toEqual([]);
      }
      expect(f.calls).toEqual(['stage']);
      expect(f.review).not.toHaveBeenCalled();
      expect(f.cm.execInContainer).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it('continues through the router with the matching private outcome after the empty detach 403', async () => {
    const f = setup('match');
    try {
      const output = await f.run();
      expect(output.factValidation?.results[0]).toMatchObject({
        passed: true,
        artifact: { path: artifact, exists: true, hash },
      });
      expect(f.calls).toEqual(['stage', 'launch', 'receipt', 'fact command', 'attachments']);
      expect(output.taskReview?.status).toBe('pass');
      expect(f.review).toHaveBeenCalledOnce();
      expect(f.reopen().repo.validationExecutions?.unsettled('worker')).toBeNull();
    } finally {
      f.close();
    }
  });

  it('records exhausted staging as Facts artifact infrastructure with proven non-dispatch', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const f = setup('staging forbidden');
    try {
      const pending = f.run();
      await vi.advanceTimersByTimeAsync(11_000);
      const output = await pending;
      expect(isValidationInfrastructureOnlyFailure(output)).toBe(true);
      expect(output.infrastructureFailure).toMatchObject({
        phase: 'facts',
        factOperation: 'artifact-hash',
        code: 'EXEC_NOT_DISPATCHED',
        retryable: false,
        nonDispatch: { provider: 'azure-sandbox', boundary: 'wrapper-staging' },
      });
      expect(output.operationDiagnostic).toMatchObject({
        phase: 'facts',
        commandDispatch: 'not_attempted_proven',
      });
      expect(output.factValidation).toEqual({ status: 'skip', results: [] });
      expect(output.taskReview).toBeNull();
      expect(f.review).not.toHaveBeenCalled();
      expect(f.calls).toEqual(['stage', 'stage']);
      expect(f.reopen().repo.validationExecutions?.unsettled('worker')).toBeNull();
    } finally {
      f.close();
    }
  });

  it.each([
    'wrong',
    'malformed',
    'missing',
    'blocked',
    'child not started',
  ] as const)('holds on a %s receipt without replay or review', async (mode) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const f = setup(mode);
    try {
      const pending = f.run();
      await vi.advanceTimersByTimeAsync(11_000);
      const output = await pending;
      expect(output.infrastructureFailure).toMatchObject({
        phase: 'facts',
        factOperation: 'artifact-hash',
        code: 'EXEC_EXIT_UNVERIFIED',
      });
      expect(output.factValidation?.results).toEqual([]);
      expect(output.taskReview).toBeNull();
      expect(f.review).not.toHaveBeenCalled();
      expect(f.reopen().repo.validationExecutions?.unsettled('worker')?.id).toBe(
        output.executionDispatchId,
      );
      expect(f.calls.slice(0, 3)).toEqual(['stage', 'launch', 'receipt']);
      expect(f.calls.filter((call) => call === 'stage' || call === 'launch')).toEqual([
        'stage',
        'launch',
      ]);
      expect(f.calls.slice(3).every((call) => call === 'receipt' || call === 'stop')).toBe(true);
    } finally {
      f.close();
    }
  });

  it.each([
    'absent',
    'unavailable',
    'rejected',
  ] as const)('evaluates deletion with the %s artifact probe outcome', async (mode) => {
    const f = setup(mode === 'rejected' ? 'match' : mode, { rejectPath: mode === 'rejected' });
    try {
      const output = await f.run();
      expect(output.infrastructureFailure).toBeUndefined();
      const check = output.factValidation?.results[0];
      expect(check?.passed).toBe(mode === 'absent');
      expect(check?.artifact?.exists).toBe(mode === 'absent' ? false : undefined);
      expect(f.calls).toEqual([
        ...(mode === 'rejected' ? [] : ['stage', 'launch', 'receipt']),
        'fact command',
        'attachments',
      ]);
    } finally {
      f.close();
    }
  });

  it('keeps the existing exact-owner fence when the actual fact command loses exit evidence', async () => {
    const f = setup('match', { loseCommand: true });
    try {
      const output = await f.run();
      expect(output.infrastructureFailure).toMatchObject({
        phase: 'facts',
        factOperation: 'command',
        code: 'EXEC_EXIT_UNVERIFIED',
      });
      expect(output.taskReview).toBeNull();
      expect(f.review).not.toHaveBeenCalled();
      expect(f.calls).toEqual(['stage', 'launch', 'receipt', 'fact command']);
      await expect(f.run()).rejects.toThrow('no verified execution settlement');
      expect(f.calls).toEqual(['stage', 'launch', 'receipt', 'fact command']);
      expect(f.reopen().repo.validationExecutions?.unsettled('worker')?.id).toBe(
        output.executionDispatchId,
      );
    } finally {
      f.close();
    }
  });
});

describe('validation execution durable effects', () => {
  it.each([
    { step: 'lint', status: 403 },
    { step: 'lint', status: 429 },
    { step: 'artifact-stat', status: 403 },
    { step: 'artifact-hash', status: 403 },
    { step: 'command', status: 403 },
    { step: 'replacement-command', status: 403 },
    { step: 'attachments', status: 403 },
  ] as const)('attributes ambiguous $step once through transport and engine and retains custody (HTTP $status)', async ({
    step,
    status,
  }) => {
    const f = fixture(true);
    try {
      Object.assign(f.config, {
        lintCommand: step === 'lint' ? 'fixture-mutable-lint' : undefined,
        buildCommand: '',
        startCommand: '',
        hasWebUi: false,
        taskSummary:
          step === 'replacement-command'
            ? {
                actualSummary: 'Approved replacement fixture',
                deviations: [],
                factDeviations: [
                  {
                    factId: 'fixture-fact',
                    action: 'replace',
                    decision: 'approved_replace',
                    reason: 'Fixture replacement',
                    whyImpossible: 'Original fixture unavailable',
                    replacement: {
                      artifactPath: 'replacement.txt',
                      command: 'fixture-replacement-command',
                    },
                  },
                ],
              }
            : undefined,
        contract:
          step === 'lint'
            ? undefined
            : {
                contractVersion: 1,
                title: 'Fact transport attribution',
                dependsOn: [],
                scenarios: [],
                humanReview: [],
                requiredFacts: [
                  {
                    id: 'fixture-fact',
                    kind: 'custom-command',
                    proves: [],
                    artifact: { path: 'fixture.txt', change: 'touch' },
                    command: 'fixture-fact-command',
                  },
                ],
              },
      } satisfies Partial<ValidationEngineConfig>);
      const target = vi.fn();
      const factRequests: string[] = [];
      const selectors = {
        lint: 'fixture-mutable-lint',
        'artifact-stat': 'test -e',
        'artifact-hash': 'sha256sum',
        command: 'fixture-fact-command',
        'replacement-command': 'fixture-replacement-command',
        attachments: 'find ',
      } as const;
      const factSteps = ['artifact-stat', 'artifact-hash', 'command', 'attachments'] as const;
      const azureLog = logger.child({ test: 'azure-exec' });
      const warn = vi.spyOn(azureLog, 'warn');
      const providerRequestId = 'c5079ca867f376a9ec700b36314c4c0c';
      const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        if (!new URL(url).pathname.endsWith('/executeShellCommand'))
          throw new Error('Unexpected non-fixture request');
        const { command } = JSON.parse(String(init?.body)) as { command: string };
        const factStep = command.includes(selectors['replacement-command'])
          ? 'replacement-command'
          : factSteps.find((key) => command.includes(selectors[key]));
        if (factStep) factRequests.push(factStep);
        if (command.includes(selectors[step])) {
          target(
            init?.method,
            init?.redirect,
            new Headers(init?.headers).get('x-ms-client-request-id'),
          );
          return new Response(null, {
            status,
            ...(status === 403 && {
              headers: {
                'x-ms-request-id': providerRequestId,
                'x-ms-correlation-request-id': 'private untrusted header',
              },
            }),
          });
        }
        return new Response(JSON.stringify({ stdout: '', stderr: '', exitCode: 0 }));
      });
      // The reset, any preceding checks, and the failing operation use the actual HTTP adapter.
      const client = new AzureSandboxApiClient(
        {
          subscriptionId: 'offline',
          resourceGroup: 'offline',
          location: 'offline',
          sandboxGroup: 'offline',
          credential: { getToken: async () => ({ token: 'fixture' }) },
          fetch,
          retry: { maxAttempts: 3, maxDelayMs: 0 },
        },
        azureLog,
      );
      const manager = new SandboxContainerManager(client, logger);
      f.dependencies.containerManagerFactory.get = () => manager;
      const engine = createLocalValidationEngine(manager);
      f.engine.mockImplementation((...args) => engine.validate(...args));

      const output = await f.run();
      expect(f.engine).toHaveBeenCalledOnce();
      const operationId = output.operationDiagnostic?.cause?.adapterOperationId;
      expect(operationId).toMatch(/^[a-f0-9-]{36}$/);
      expect(target).toHaveBeenCalledExactlyOnceWith('POST', 'error', operationId);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        {
          transport: expect.objectContaining({
            operationId,
            dispatchAttempted: true,
            failure: 'http',
            responseStatus: status,
            responseHeaders: status === 403 ? { 'x-ms-request-id': providerRequestId } : {},
          }),
        },
        'Buffered sandbox execution result unverified',
      );
      expect(output.overall).toBe('fail');
      expect(output.smoke.build.status).toBe(step === 'lint' ? 'skip' : 'pass');
      expect(output.smoke.health.status).toBe('skip');
      const phase = step === 'lint' ? 'lint' : 'facts';
      expect(output.infrastructureFailure).toMatchObject({
        phase,
        code: 'EXEC_EXIT_UNVERIFIED',
        retryable: false,
        ...(step !== 'lint' && {
          factOperation: step === 'replacement-command' ? 'command' : step,
        }),
      });
      if (step === 'lint') expect(output.infrastructureFailure).not.toHaveProperty('factOperation');
      else if (step === 'replacement-command')
        expect(factRequests).toEqual(['artifact-stat', 'replacement-command']);
      else expect(factRequests).toEqual(factSteps.slice(0, factSteps.indexOf(step) + 1));
      expect(output.operationDiagnostic).toMatchObject({
        version: 1,
        operation: 'validation_engine',
        phase,
        commandDispatch: 'attempted',
        dispatchId: output.executionDispatchId,
        admissionId: expect.any(String),
        podId: 'worker',
        cause: {
          code: status === 403 ? 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN' : 'AZURE_SANDBOX_HTTP_ERROR',
          statusCode: status,
          adapterOperationId: operationId,
        },
      });

      const reopened = f.reopen();
      const dispatchId = output.executionDispatchId;
      if (!dispatchId) throw new Error('Missing fixture validation dispatch');
      const evidence = reopened.repo.validationExecutions?.evidence(
        'worker',
        dispatchId,
        validationResultHash(output),
      );
      expect(evidence?.result.operationDiagnostic).toEqual(output.operationDiagnostic);
      expect(evidence?.result.infrastructureFailure).toEqual(output.infrastructureFailure);
      reopened.repo.update('worker', { lastValidationResult: result() });
      expect(reopened.repo.validationExecutions?.unsettled('worker')?.id).toBe(
        output.executionDispatchId,
      );
      expect(() => assertValidationMutationSettled(reopened.repo, 'worker')).toThrow(
        'no verified execution settlement',
      );
      const recovery = createValidationExecutionRecovery({
        podRepo: reopened.repo,
        getContainerManager: () => manager,
        isActive: () => false,
      }).getValidationExecutionRecovery('worker');
      expect(recovery).toMatchObject({
        required: true,
        allowed: false,
        dispatchId: output.executionDispatchId,
      });
      const ownership = captureValidationOwnership(reopened.repo.getOrThrow('worker'), {
        readCurrent: () => reopened.repo.getOrThrow('worker'),
        isCurrentInvocation: () => true,
        hasPendingDecision: () => false,
      });
      await expect(
        createValidationExecution({
          ...f.dependencies,
          podRepo: reopened.repo,
        }).validateWithInfrastructureRetries(
          f.config,
          new AbortController(),
          undefined,
          'fixture',
          ownership,
        ),
      ).rejects.toThrow('no verified execution settlement');
      expect(f.engine).toHaveBeenCalledOnce();
      expect(target).toHaveBeenCalledOnce();
    } finally {
      f.close();
    }
  });
  it('distinguishes real wrapper staging refusal from a lost mutable Sandbox command response', async () => {
    const f = fixture(true);
    try {
      Object.assign(f.config, {
        testCommand: 'fixture-must-not-start',
        buildCommand: '',
        startCommand: '',
        hasWebUi: false,
      });
      const stage = vi.fn();
      const socket = vi.fn(() => {
        throw new Error('Target socket must not open');
      });
      const client = new AzureSandboxApiClient(
        {
          subscriptionId: 'offline',
          resourceGroup: 'offline',
          location: 'offline',
          sandboxGroup: 'offline',
          credential: { getToken: async () => ({ token: 'fixture' }) },
          fetch: async (url, init) => {
            const path = new URL(url).pathname;
            if (path.endsWith('/files') && init?.method === 'PUT') {
              stage();
              return new Response(null, { status: 403 });
            }
            if (path.endsWith('/executeShellCommand'))
              return new Response(JSON.stringify({ stdout: '', stderr: '', exitCode: 0 }));
            throw new Error('Unexpected non-fixture request');
          },
          webSocket: socket,
          retry: { maxAttempts: 2, maxDelayMs: 0 },
        },
        logger,
      );
      const manager = new SandboxContainerManager(client, logger);
      f.dependencies.containerManagerFactory.get = () => manager;
      const engine = createLocalValidationEngine(manager);
      f.engine.mockImplementation((...args) => engine.validate(...args));

      const output = await f.run();
      expect(output.infrastructureFailure).toMatchObject({
        phase: 'test',
        code: 'EXEC_NOT_DISPATCHED',
        nonDispatch: { boundary: 'wrapper-staging' },
      });
      expect(output.operationDiagnostic).toMatchObject({
        operation: 'validation_engine',
        phase: 'test',
        commandDispatch: 'not_attempted_proven',
      });
      expect(stage).toHaveBeenCalledTimes(2); // existing bounded retry of staging the same file
      expect(socket).not.toHaveBeenCalled();
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.reopen().repo.validationExecutions?.unsettled('worker')).toBeNull();
    } finally {
      f.close();
    }
  });

  it.each([
    'confirmed',
    'unverified',
    'failed',
  ] as const)('retains preparation cleanup %s in immutable validation outcomes', async (cleanup) => {
    const f = fixture(true);
    try {
      const execution = { cause: 'timeout' as const, cleanup, observedExitCode: 0 };
      f.dependencies.prepareValidationRepository = async () => {
        throw new RepositoryPreparationError(
          'Setup interrupted',
          cleanup !== 'confirmed',
          execution,
        );
      };
      const result = await f.run();
      expect(result.overall).toBe('fail');
      expect(result.infrastructureFailure).toMatchObject({
        code: cleanup === 'confirmed' ? 'EXEC_INTERRUPTED' : 'EXEC_EXIT_UNVERIFIED',
        execution,
        retryable: false,
      });
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.repo.validationExecutions?.unsettled('worker') !== null).toBe(
        cleanup !== 'confirmed',
      );
    } finally {
      f.close();
    }
  });
  it.each([
    'pass',
    'infra',
  ] as const)('uses a retained outer-test allowance once, preserving frozen retry identity and the %s result', async (kind) => {
    const f = fixture();
    try {
      f.config.testTimeout = 900000;
      vi.spyOn(f.repo.retainedCheckpoints!, 'testBudget').mockImplementation(() => ({
        seconds: 1800,
        frozenTimeoutSeconds: 900,
        reason: 'One separately approved finite test allowance',
        recoveryId: 'recovery',
        used: f.ledger.state('worker').executedCount > 0,
      }));
      const inputs: number[] = [];
      f.engine.mockImplementation(async (config) => {
        inputs.push(config.outerTestTimeout!);
        expect(config.testTimeout).toBe(900000);
        return result(kind);
      });
      const captured: (number | undefined)[] = [];
      f.capture.mockImplementation(async (config) => {
        captured.push(config.testTimeout);
        expect(config.outerTestTimeout).toBeUndefined();
        return identity;
      });
      const value = await f.run();
      expect(value.overall).toBe(kind === 'pass' ? 'pass' : 'fail');
      expect(inputs).toEqual([1800000]);
      expect(captured).toEqual([900000]);
      expect(f.config.testTimeout).toBe(900000);
      expect(f.config.outerTestTimeout).toBeUndefined();
      expect(f.ledger.state('worker').executedCount).toBe(1);
      await expect(f.run()).rejects.toThrow('no replay');
      expect(f.engine).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  });

  it('does not treat a larger retained timeout as permission to repeat a nonretryable validation', async () => {
    const f = fixture();
    try {
      f.config.testTimeout = 900000;
      const prior = f.ledger.admit(
        'worker',
        f.pod.lifecycleGeneration,
        identity,
        'd'.repeat(64),
        [],
      );
      f.ledger.start(prior.id);
      f.ledger.finish(prior.id, 'nonretryable', 10);
      vi.spyOn(f.repo.retainedCheckpoints!, 'testBudget').mockReturnValue({
        seconds: 1800,
        frozenTimeoutSeconds: 900,
        reason: 'One separately approved finite test allowance',
        recoveryId: 'recovery',
        used: false,
      });
      await expect(f.run()).rejects.toBeInstanceOf(TaskRetryBlockedError);
      expect(f.capture).toHaveBeenCalledWith(expect.objectContaining({ testTimeout: 900000 }));
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.ledger.state('worker').executedCount).toBe(1);
      expect(f.config.testTimeout).toBe(900000);
    } finally {
      f.close();
    }
  });

  it('refuses a consumed retained allowance discovered during preflight without starting the engine', async () => {
    const f = fixture();
    try {
      f.config.testTimeout = 900000;
      const budget = {
        seconds: 1800,
        frozenTimeoutSeconds: 900,
        reason: 'A finite independently approved test allowance',
        recoveryId: 'recovery',
        used: false,
      };
      vi.spyOn(f.repo.retainedCheckpoints!, 'testBudget')
        .mockReturnValueOnce(budget)
        .mockReturnValue({ ...budget, used: true });
      await expect(f.run()).rejects.toThrow('already used');
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.ledger.state('worker').executedCount).toBe(0);
      expect(f.config.testTimeout).toBe(900000);
    } finally {
      f.close();
    }
  });

  it('binds ordinary Docker validation before checks and preserves an unknown exit across restart', async () => {
    const f = fixture(false, true);
    try {
      f.engine.mockImplementationOnce(async () => {
        const dispatch = f.db().prepare('SELECT binding FROM validation_dispatches').get() as {
          binding: string;
        };
        expect(JSON.parse(dispatch.binding)).toMatchObject({
          executionTarget: 'local',
          containerId: f.config.containerId,
          resourceScope: JSON.stringify(['docker', 'engine', f.config.containerId]),
        });
        return {
          ...result('fail'),
          infrastructureFailure: {
            phase: 'test',
            code: 'EXEC_EXIT_UNVERIFIED',
            message: 'Test timed out without cleanup proof',
            retryable: false,
          },
        };
      });
      const output = await f.run();
      expect(output.executionDispatchId).toBeDefined();
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.ledger.state('worker').latest?.outcome).toBe('nonretryable');
      const reopened = f.reopen();
      expect(reopened.repo.validationExecutions?.unsettled('worker')?.id).toBe(
        output.executionDispatchId,
      );
    } finally {
      f.close();
    }
  });

  it('publishes an ordinary Docker pass without retaining execution custody', async () => {
    const f = fixture(false, true);
    try {
      const output = await f.run();
      expect(output.overall).toBe('pass');
      expect(output.executionDispatchId).toBeDefined();
      expect(f.repo.validationExecutions?.unsettled('worker')).toBeNull();
      expect(() => f.repo.validationExecutions?.assertTaskSettled('worker')).not.toThrow();
      expect(f.db().prepare('SELECT * FROM validation_dispatch_results').all()).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('refuses ordinary Docker validation before dispatch if engine identity changes', async () => {
    const f = fixture(false, true);
    try {
      if (!f.cm.getResourceKey) throw new Error('Missing Docker identity fixture');
      vi.mocked(f.cm.getResourceKey).mockResolvedValueOnce(
        JSON.stringify(['docker', 'old-engine', f.config.containerId]),
      );
      await expect(f.run()).rejects.toThrow('Docker engine/resource changed');
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.db().prepare('SELECT * FROM validation_dispatches').all()).toHaveLength(0);
    } finally {
      f.close();
    }
  });

  it('publishes a proven non-dispatch outcome without automatic retry or unknown custody', async () => {
    const f = fixture(true);
    try {
      Object.assign(f.config, {
        testCommand: 'test',
        buildCommand: '',
        startCommand: '',
        hasWebUi: false,
      });
      const exitCode = Promise.reject(
        new ExecNotDispatchedError(
          'wrapper-staging',
          new AutopodError('Upload rejected', 'AZURE_SANDBOX_API', 403),
        ),
      );
      void exitCode.catch(() => {});
      vi.mocked(f.cm.execStreaming).mockResolvedValue({
        stdout: Readable.from([]),
        stderr: Readable.from([]),
        exitCode,
        kill: vi.fn(),
      });
      const engine = createLocalValidationEngine(f.cm);
      f.engine.mockImplementation((...args) => engine.validate(...args));
      const output = await f.run();
      expect(output.infrastructureFailure).toMatchObject({
        code: 'EXEC_NOT_DISPATCHED',
        statusCode: 403,
        retryable: false,
      });
      expect(f.engine).toHaveBeenCalledTimes(1);
      expect(f.ledger.state('worker')).toMatchObject({
        executedCount: 1,
        latest: { outcome: 'nonretryable' },
      });
      expect(f.repo.validationExecutions?.unsettled('worker')).toBeNull();
      expect(() => f.repo.validationExecutions?.assertTaskSettled('worker')).not.toThrow();
      expect(f.db().prepare('SELECT * FROM validation_dispatch_outcomes').all()).toHaveLength(1);
      expect(f.db().prepare('SELECT * FROM validation_dispatch_results').all()).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('keeps real native unknown-exit evidence nonretryable when completion concurrently aborts', async () => {
    const f = fixture(true);
    try {
      f.config.testCommand = 'test';
      f.config.buildCommand = '';
      f.config.startCommand = '';
      f.config.hasWebUi = false;
      const exitCode = Promise.reject(
        new AutopodError('Unknown native exit', 'EXEC_EXIT_UNVERIFIED', 409),
      );
      void exitCode.catch(() => {});
      vi.mocked(f.cm.execStreaming).mockResolvedValue({
        stdout: Readable.from(['FAIL real native assertion\n']),
        stderr: Readable.from(['retained stderr\n']),
        exitCode,
        kill: vi.fn(),
      });
      const native = createLocalValidationEngine(f.cm);
      f.engine.mockImplementation((...args) => native.validate(...args));
      const output = await createValidationExecution(
        f.dependencies,
      ).validateWithInfrastructureRetries(
        f.config,
        f.controller,
        {
          onPhaseCompleted: (phase) => {
            if (phase === 'test') f.controller.abort();
          },
        },
        'Native test',
        f.ownership,
      );
      expect(output.infrastructureFailure?.code).toBe('EXEC_EXIT_UNVERIFIED');
      expect(output.test?.stdout).toContain('FAIL real native assertion');
      expect(f.ledger.state('worker')).toMatchObject({
        executedCount: 1,
        latest: { outcome: 'nonretryable' },
      });
      const dispatch = output.executionDispatchId;
      if (!dispatch) throw new Error('Missing native dispatch');
      const row = f
        .db()
        .prepare('SELECT result FROM validation_dispatch_outcomes WHERE dispatch_id=?')
        .get(dispatch) as { result: string };
      expect(JSON.parse(row.result).test.stdout).toContain('retained stderr');
      expect(() => f.repo.validationExecutions?.assertTaskSettled('worker')).toThrow();
      expect(f.engine).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  });

  it('preserves actual earlier evidence on engine exception, without making up a failed test', async () => {
    const f = fixture(true);
    try {
      const build = { status: 'pass', output: 'observed build output', duration: 101 } as const;
      f.engine.mockImplementationOnce(async (_config, _progress, _signal, callbacks) => {
        callbacks?.onPhaseStarted?.('build');
        callbacks?.onPhaseCompleted?.('build', 'pass', build);
        callbacks?.onPhaseStarted?.('test');
        throw new AutopodError('private request contents', 'AZURE_SANDBOX_HTTP_ERROR', 403);
      });
      const output = await f.run();
      expect(output.smoke.build).toEqual(build);
      expect(output.smoke.health.status).toBe('skip');
      expect(output.test).toBeUndefined();
      expect(output.operationDiagnostic).toMatchObject({
        operation: 'validation_engine',
        phase: 'test',
        commandDispatch: 'unknown',
        cause: { code: 'AZURE_SANDBOX_HTTP_ERROR', statusCode: 403 },
        dispatchId: output.executionDispatchId,
      });
      expect(JSON.stringify(output)).not.toContain('private request contents');
      expect(f.engine).toHaveBeenCalledOnce();
      const reopened = f.reopen();
      expect(reopened.repo.validationExecutions?.unsettled('worker')?.id).toBe(
        output.executionDispatchId,
      );
    } finally {
      f.close();
    }
  });

  it('does not replay a whole Sandbox validation just because an interrupted target exit was observed', async () => {
    const f = fixture(true);
    try {
      f.engine.mockResolvedValueOnce({
        ...result('fail'),
        infrastructureFailure: {
          code: 'EXEC_INTERRUPTED',
          message: 'A prior target settled',
          phase: 'test',
          retryable: true,
          execution: { cause: 'timeout', cleanup: 'confirmed', observedExitCode: 143 },
        },
      });
      const output = await f.run();
      expect(output.operationDiagnostic).toMatchObject({
        commandDispatch: 'attempted',
        observedExitCode: 143,
      });
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.repo.validationExecutions?.unsettled('worker')).toBeNull();
    } finally {
      f.close();
    }
  });

  it('retains an unverified engine outcome before admission closes, even before publication and after restart', async () => {
    const f = fixture(true);
    try {
      const executions = f.repo.validationExecutions;
      if (!executions) throw new Error('Missing execution ledger');
      const record = vi.spyOn(executions, 'recordOutcome');
      f.engine.mockResolvedValue({
        ...result('fail'),
        infrastructureFailure: {
          phase: 'test',
          code: 'EXEC_EXIT_UNVERIFIED',
          message: 'Exit not observed',
          retryable: false,
        },
      });
      const returned = await f.run();
      expect(record).toHaveBeenCalledWith(returned, returned.executionDispatchId);
      expect(record.mock.invocationCallOrder[0]).toBeLessThan(
        f.finished.mock.invocationCallOrder[0] ?? 0,
      );
      expect(f.repo.getOrThrow('worker').lastValidationResult).toBeNull();
      const reopened = f.reopen();
      expect(() => reopened.repo.validationExecutions?.assertTaskSettled('worker')).toThrow(
        'no verified execution settlement',
      );
      const state = createValidationExecutionRecovery({
        podRepo: reopened.repo,
        getContainerManager: () => f.cm,
        isActive: () => false,
      }).getValidationExecutionRecovery('worker');
      expect(state).toMatchObject({
        required: true,
        allowed: false,
        code: 'VALIDATION_RESULT_PUBLICATION_UNVERIFIED',
        dispatchId: returned.executionDispatchId,
      });
      expect(reopened.repo.listReferencedContainerIds()).toContain(f.config.containerId);
    } finally {
      f.close();
    }
  });
  it('fences a crash before outcome commit without inventing an exit or allowing new checks', async () => {
    const f = fixture(true);
    try {
      const executions = f.repo.validationExecutions;
      if (!executions) throw new Error('Missing execution ledger');
      vi.spyOn(executions, 'recordOutcome').mockImplementation(() => {
        throw new Error('Crash before outcome commit');
      });
      await expect(f.run()).rejects.toThrow('Crash before outcome commit');
      expect(f.finished).not.toHaveBeenCalled();
      const reopened = f.reopen();
      expect(reopened.state.latest?.endedAt).toBeNull();
      expect(() => reopened.repo.validationExecutions?.assertTaskSettled('worker')).toThrow(
        'no verified execution settlement',
      );
      expect(reopened.repo.validationExecutions?.unsettled('worker')).toMatchObject({
        resultHash: null,
      });
    } finally {
      f.close();
    }
  });
  it('dispatches sandbox validation and certifies the same source as the review packet', async () => {
    const f = fixture(true);
    try {
      f.config.reviewSource = { head: 'a'.repeat(40), tree: 'b'.repeat(40) };
      const result = await f.run();
      expect(result.overall).toBe('pass');
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.db().prepare('SELECT count(*) AS n FROM validation_source_results').get()).toEqual({
        n: 1,
      });
    } finally {
      f.close();
    }
  });

  it.each([
    'unavailable',
    'different',
  ])('holds %s sandbox source before validation dispatch', async (scenario) => {
    const f = fixture(true);
    try {
      f.config.reviewSource = {
        head: (scenario === 'unavailable' ? 'a' : 'c').repeat(40),
        tree: 'b'.repeat(40),
      };
      if (scenario === 'unavailable')
        vi.mocked(f.cm.execInContainer).mockRejectedValue(
          new AutopodError('private adapter diagnostic', 'AZURE_SANDBOX_HTTP_ERROR', 403),
        );
      await expect(f.run()).rejects.toMatchObject({
        code: 'REVIEW_SOURCE_UNAVAILABLE',
        message:
          scenario === 'unavailable'
            ? expect.stringContaining(
                'Workspace probe execution did not return a result (config, HTTP 403). No checks ran.',
              )
            : 'Workspace HEAD or tree differs from the captured review input. Reconcile the workspace and review source before retrying; no checks ran.',
        diagnostic: {
          operation: 'workspace_source_probe',
          stage: 'before_admission',
          refusal: scenario === 'unavailable' ? 'exec_failed' : 'identity_mismatch',
        },
      });
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.admitted).not.toHaveBeenCalled();
      expect(f.db().prepare('SELECT * FROM validation_dispatches').all()).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('never certifies a packet-free result even when standalone engine checks pass', async () => {
    const f = fixture();
    try {
      await f.run();
      expect(f.db().prepare('SELECT count(*) AS n FROM validation_source_results').get()).toEqual({
        n: 0,
      });
    } finally {
      f.close();
    }
  });

  it.each([
    'unavailable',
    'different',
  ])('refuses %s review source after repository preparation without running checks', async (scenario) => {
    const f = fixture();
    try {
      f.config.reviewSource = { head: 'a'.repeat(40), tree: 'b'.repeat(40) };
      let changed = false;
      const execute = vi.mocked(f.cm.execInContainer).getMockImplementation();
      if (!execute) throw new Error('Missing source probe adapter');
      vi.mocked(f.cm.execInContainer).mockImplementation(async (...args) => {
        if (!changed || !args[1][2]?.includes('autopod-validation-source-v1'))
          return execute(...args);
        if (scenario === 'unavailable')
          throw new AutopodError('private adapter diagnostic', 'AZURE_SANDBOX_HTTP_ERROR', 403);
        const value = await execute(...args);
        return {
          ...value,
          stdout: value.stdout
            .replaceAll('a'.repeat(40), 'c'.repeat(40))
            .replaceAll('b'.repeat(40), 'd'.repeat(40)),
        };
      });
      f.dependencies.prepareValidationRepository = async () => {
        changed = true;
      };
      const result = await f.run();
      expect(result.infrastructureFailure).toMatchObject({
        code: 'REVIEW_SOURCE_UNAVAILABLE',
        retryable: false,
        message:
          scenario === 'unavailable'
            ? expect.stringContaining(
                'Workspace probe execution did not return a result (config, HTTP 403). No checks ran.',
              )
            : 'Repository preparation changed source after review input capture; no checks ran.',
      });
      expect(result.operationDiagnostic).toMatchObject({
        operation: 'workspace_source_probe',
        stage: 'after_preparation',
        refusal: scenario === 'unavailable' ? 'exec_failed' : 'identity_mismatch',
        admissionId: expect.any(String),
      });
      expect(JSON.stringify(result)).not.toContain('private adapter');
      expect(result.smoke.build.status).toBe('skip');
      expect(result.smoke.health.status).toBe('skip');
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.db().prepare('SELECT count(*) AS n FROM validation_source_results').get()).toEqual({
        n: 0,
      });
      expect(f.repo.validationExecutions?.unsettled(f.pod.id)).toBeNull();
    } finally {
      f.close();
    }
  });

  it('constructs without I/O and preserves config, collector, signal and engine argument identities', async () => {
    const f = fixture();
    try {
      expect(f.order).toEqual([]);
      expect(f.admitted).not.toHaveBeenCalled();
      expect(f.containerFactory.get).not.toHaveBeenCalled();
      const collector = vi.fn(async () => undefined);
      f.config.captureEvidenceIdentity = collector;
      const out = await f.run();
      expect(out).toBe(await f.engine.mock.results[0]?.value);
      expect(f.config.captureEvidenceIdentity).toBe(collector);
      expect(collector).not.toHaveBeenCalled();
      expect(f.capture).toHaveBeenCalledWith(f.config);
      expect(f.provenance).toHaveBeenCalledWith(f.config, 'validation', f.ownership.assertCurrent);
      expect(f.preflight).toHaveBeenCalledWith(f.config, f.ownership);
      expect(f.engine.mock.calls[0]?.[0]).toBe(f.preflight.mock.results[0]?.value);
      expect(f.engine.mock.calls[0]?.[2]).toBe(f.controller.signal);
      expect(f.engine.mock.calls[0]?.[3]).toBe(f.owned.mock.results[0]?.value);
      expect(f.order).toEqual([
        'provenance',
        'identity',
        'binding',
        'binding',
        'start',
        'preflight',
        'engine',
        'finish',
      ]);
      expect(f.admitted).toHaveBeenCalledWith(
        'worker',
        f.pod.lifecycleGeneration,
        identity,
        '7368d9181c38e7233796236711a5e606168ebeb4fbc820b9f13d559e71a77ae0',
        [0, 0],
      );
      expect(f.admitted.mock.calls[0]?.[4]).not.toBe(
        f.retrySource.validationInfrastructureRetryBackoffMs,
      );
      const stored = f.reopen();
      expect(stored.state).toMatchObject({
        admissionCount: 1,
        executedCount: 1,
        latest: { outcome: 'pass' },
      });
      expect(stored.rows[0]?.measured_duration_ms).toBeGreaterThanOrEqual(0);
      expect(stored.pod.status).toBe('validating');
    } finally {
      f.close();
    }
  });

  it.each([
    'local',
    'sandbox',
    'fallback',
  ] as const)('preserves container selection: %s', async (target) => {
    const f = fixture();
    try {
      f.config.executionTarget = target === 'fallback' ? undefined : target;
      await f.run();
      expect(f.containerFactory.get).toHaveBeenCalledWith(
        target === 'sandbox' ? 'sandbox' : 'local',
      );
      expect(typeof f.config.captureEvidenceIdentity).toBe('function');
      expect(f.cm.execInContainer).toHaveBeenCalled();
      for (const [containerId, command] of vi.mocked(f.cm.execInContainer).mock.calls) {
        expect(containerId).toBe(f.config.containerId);
        expect(command[2]).toContain('autopod-validation-source-v1');
      }
    } finally {
      f.close();
    }
  });

  it.each([
    'pass',
    'fail',
    'infra',
    'review',
    'throw',
    'preflight',
    'callbacks',
    'abort',
  ] as const)('persists the existing settlement for %s', async (kind) => {
    const f = fixture();
    try {
      f.retrySource.validationInfrastructureRetryBackoffMs = [];
      const original = result(
        kind === 'pass' || kind === 'abort'
          ? 'pass'
          : kind === 'infra'
            ? 'infra'
            : kind === 'review'
              ? 'review'
              : 'fail',
      );
      const fault = new Error(`synthetic-${kind}`);
      f.engine.mockImplementationOnce(async () => {
        if (kind === 'throw') throw fault;
        if (kind === 'abort') f.controller.abort();
        return original;
      });
      if (kind === 'preflight')
        f.preflight.mockImplementationOnce(() => {
          throw fault;
        });
      if (kind === 'callbacks')
        f.owned.mockImplementationOnce(() => {
          throw fault;
        });
      const out = await f.run('caller-specific log');
      const converted = ['throw', 'preflight', 'callbacks'].includes(kind);
      if (converted) {
        expect(f.unexpected).toHaveBeenCalledWith('worker', 1, fault);
        expect(out).toBe(f.unexpected.mock.results[0]?.value);
        expect(f.errors).toHaveBeenCalledWith(
          { err: fault, podId: 'worker', attempt: 1 },
          'caller-specific log',
        );
      } else expect(out).toBe(original);
      expect(f.engine).toHaveBeenCalledTimes(kind === 'preflight' || kind === 'callbacks' ? 0 : 1);
      const settled =
        kind === 'abort'
          ? 'cancelled'
          : kind === 'pass'
            ? 'pass'
            : kind === 'infra' || kind === 'review'
              ? 'transient'
              : 'nonretryable';
      const stored = f.reopen();
      expect(stored.state).toMatchObject({
        admissionCount: 1,
        executedCount: 1,
        latest: { outcome: settled },
      });
      expect(stored.rows[0]?.started_at).not.toBeNull();
      expect(stored.rows[0]?.measured_duration_ms).toBeGreaterThanOrEqual(0);
      if (kind === 'review')
        expect(f.activity).toHaveBeenCalledWith(
          'worker',
          'Review unavailable after one Review retry — needs human review',
        );
    } finally {
      f.close();
    }
  });

  it('persists transient then pass outcomes without changing the selected result identity', async () => {
    const f = fixture();
    try {
      const first = result('infra');
      const second = result();
      f.engine.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      expect(await f.run()).toBe(second);
      expect(f.engine).toHaveBeenCalledTimes(2);
      const stored = f.reopen();
      expect(stored.state).toMatchObject({
        admissionCount: 2,
        executedCount: 2,
        transientRetryCount: 1,
        latest: { outcome: 'pass' },
      });
      expect(stored.rows.map((r) => r.outcome)).toEqual(['transient', 'pass']);
      expect(
        stored.rows.every(
          (r) =>
            Number.isSafeInteger(r.measured_duration_ms) && Number(r.measured_duration_ms) >= 0,
        ),
      ).toBe(true);
    } finally {
      f.close();
    }
  });

  it.each([
    [],
    [0],
    [10],
    undefined,
  ])('pins the actual configured/default policy %s', async (backoffs) => {
    const f = fixture();
    try {
      f.retrySource.validationInfrastructureRetryBackoffMs = backoffs;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.mocked(sleep).mockImplementation(async (delay) => {
        vi.setSystemTime(Date.now() + (typeof delay === 'number' ? delay : 0));
      });
      const failed = result('infra');
      f.engine.mockResolvedValue(failed);
      expect(await f.run()).toBe(failed);
      const selected = backoffs ?? [1000, 5000];
      expect(f.engine).toHaveBeenCalledTimes(1 + selected.length);
      const stored = f.reopen();
      expect(stored.state).toMatchObject({
        backoffsMs: selected,
        admissionCount: 1 + selected.length,
        executedCount: 1 + selected.length,
      });
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it.each([
    [],
    [0],
    [5],
    undefined,
  ])('preserves no-ledger behavior for schedule %s', async (backoffs) => {
    const f = fixture();
    try {
      f.repo.taskRetries = undefined;
      f.retrySource.validationInfrastructureRetryBackoffMs = backoffs;
      const failed = result('infra');
      f.engine.mockResolvedValue(failed);
      expect(await f.run()).toBe(failed);
      const selected = backoffs ?? [1000, 5000];
      expect(f.engine).toHaveBeenCalledTimes(1 + selected.length);
      expect(vi.mocked(sleep).mock.calls.map(([delay]) => delay)).toEqual(
        selected.filter((n) => n > 0),
      );
      expect(f.capture).not.toHaveBeenCalled();
      expect(f.admitted).not.toHaveBeenCalled();
      expect(f.reopen().rows).toEqual([]);
    } finally {
      f.close();
    }
  });

  it.each([
    'valid',
    'unavailable',
  ] as const)('uses the real retry identity fallback: %s', async (probe) => {
    const f = fixture();
    try {
      f.retrySource.captureRetryIdentity = undefined;
      vi.mocked(f.cm.execInContainer).mockResolvedValueOnce({
        exitCode: probe === 'valid' ? 0 : 1,
        stdout:
          probe === 'valid' ? JSON.stringify({ source: 'e'.repeat(64), node: '22.23.3' }) : 'null',
        stderr: '',
      });
      await f.run();
      expect(f.capture).not.toHaveBeenCalled();
      expect(f.cm.execInContainer).toHaveBeenCalledWith(
        'execution-container',
        ['node', '-e', expect.stringContaining('files.length > 100000')],
        { cwd: '/workspace', timeout: 30000 },
      );
      expect(f.reopen().state.latest?.identity.source).toBe(
        probe === 'valid' ? 'e'.repeat(64) : null,
      );
    } finally {
      f.close();
    }
  });

  it('reads the current optional capture callback after construction and each retry', async () => {
    const f = fixture();
    try {
      const second = vi.fn(async () => ({ ...identity, source: 'f'.repeat(64) }));
      const first = vi.fn(async () => {
        f.retrySource.captureRetryIdentity = second;
        return identity;
      });
      f.retrySource.captureRetryIdentity = first;
      f.engine.mockResolvedValueOnce(result('infra')).mockResolvedValueOnce(result());
      await f.run();
      expect(first).toHaveBeenCalledOnce();
      expect(second).toHaveBeenCalledOnce();
      expect(f.capture).not.toHaveBeenCalled();
      expect(f.reopen().state.latest?.identity.source).toBe('f'.repeat(64));
    } finally {
      f.close();
    }
  });

  it('retains persisted exhaustion across invocations and the last executed authorized result', async () => {
    const f = fixture();
    try {
      f.retrySource.validationInfrastructureRetryBackoffMs = [];
      f.engine.mockResolvedValue(result('infra'));
      await f.run();
      f.ledger.authorize('worker', 'one-extra', 'Inspected external prerequisite', {
        type: 'human',
        userId: 'operator',
      });
      f.retrySource.validationInfrastructureRetryBackoffMs = [0];
      const authorized = result('infra');
      f.engine.mockResolvedValueOnce(authorized);
      expect(await f.run()).toBe(authorized);
      expect(f.engine).toHaveBeenCalledTimes(2);
      const stored = f.reopen();
      expect(stored.state).toMatchObject({
        backoffsMs: [],
        admissionCount: 2,
        executedCount: 2,
        latest: { outcome: 'transient', retryKind: 'override' },
      });
      expect(stored.pod.failureReason).toContain('retry budget exhausted');
      expect(stored.rows.map((r) => r.outcome)).toEqual(['transient', 'transient']);
    } finally {
      f.close();
    }
  });

  it('propagates real first-admission refusal without another engine execution', async () => {
    const f = fixture();
    try {
      f.engine.mockResolvedValueOnce(result('fail'));
      await f.run();
      await expect(f.run()).rejects.toBeInstanceOf(TaskRetryBlockedError);
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.reopen().state).toMatchObject({
        admissionCount: 1,
        executedCount: 1,
        latest: { outcome: 'nonretryable' },
      });
    } finally {
      f.close();
    }
  });

  it.each([
    'abort',
    'replacement',
    'stalled clock',
    'early wake',
  ] as const)('preserves persisted cooldown for %s', async (mode) => {
    const f = fixture();
    try {
      f.retrySource.validationInfrastructureRetryBackoffMs = [10];
      vi.useFakeTimers({ toFake: ['Date'] });
      let wakes = 0;
      vi.mocked(sleep).mockImplementation(async (delay) => {
        const ms = typeof delay === 'number' ? delay : 0;
        if (mode === 'abort') f.controller.abort();
        else if (mode === 'replacement') f.replace();
        else if (mode === 'early wake') vi.setSystemTime(Date.now() + ms - (wakes++ === 0 ? 1 : 0));
      });
      const failed = result('infra');
      f.engine.mockResolvedValueOnce(failed).mockResolvedValueOnce(result());
      if (mode === 'replacement')
        await expect(f.run()).rejects.toBeInstanceOf(ValidationSupersededError);
      else if (mode === 'early wake') expect((await f.run()).overall).toBe('pass');
      else expect(await f.run()).toBe(failed);
      expect(f.engine).toHaveBeenCalledTimes(mode === 'early wake' ? 2 : 1);
      const stored = f.reopen();
      expect(stored.state).toMatchObject({
        admissionCount: 2,
        executedCount: mode === 'early wake' ? 2 : 1,
      });
      expect(stored.rows[1]).toMatchObject(
        mode === 'early wake'
          ? { outcome: 'pass' }
          : { outcome: 'cancelled', started_at: null, measured_duration_ms: null },
      );
      if (mode === 'early wake')
        expect(vi.mocked(sleep).mock.calls.map(([delay]) => delay)).toEqual([10, 1]);
      if (mode === 'stalled clock') expect(sleep).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      f.close();
    }
  });

  it.each(
    (['provenance', 'identity', 'engine'] as const).flatMap((stage) =>
      [false, true].map((reject) => ({ stage, reject })),
    ),
  )('preserves supersession at $stage (reject=$reject)', async ({ stage, reject }) => {
    const f = fixture();
    const fault = new Error('superseded dependency');
    try {
      if (stage === 'provenance')
        f.provenance.mockImplementationOnce(async () => {
          f.replace();
          if (reject) throw fault;
        });
      if (stage === 'identity')
        f.capture.mockImplementationOnce(async () => {
          f.replace();
          if (reject) throw fault;
          return identity;
        });
      if (stage === 'engine')
        f.engine.mockImplementationOnce(async (_cfg, progress, _signal, callbacks) => {
          f.replace();
          progress?.('stale');
          callbacks?.onPhaseStarted?.('test');
          if (reject) throw fault;
          return result();
        });
      await expect(f.run()).rejects.toBeInstanceOf(ValidationSupersededError);
      const stored = f.reopen();
      expect(stored.pod.containerId).toBe('replacement-container');
      expect(stored.state).toMatchObject({
        admissionCount: stage === 'engine' ? 1 : 0,
        executedCount: stage === 'engine' ? 1 : 0,
      });
      if (stage === 'engine') {
        expect(stored.state.latest?.outcome).toBe(reject ? 'nonretryable' : 'pass');
        expect(f.phase).not.toHaveBeenCalled();
        expect(f.activity).not.toHaveBeenCalled();
        const finishOrder = f.finished.mock.invocationCallOrder[0];
        const finalAssert = f.assert.mock.invocationCallOrder.at(-1);
        expect(finishOrder).toBeLessThan(finalAssert ?? 0);
      }
    } finally {
      f.close();
    }
  });

  it('keeps the started outcome when pending guidance supersedes a completed engine', async () => {
    const f = fixture();
    try {
      f.engine.mockImplementationOnce(async () => {
        f.nudges.queue('worker', 'New operator guidance');
        return result();
      });
      await expect(f.run()).rejects.toBeInstanceOf(ValidationSupersededError);
      expect(f.reopen().state).toMatchObject({ executedCount: 1, latest: { outcome: 'pass' } });
    } finally {
      f.close();
    }
  });

  it.each([
    'provenance',
    'identity',
    'admit',
    'start',
    'finish',
    'cancel-finish',
    'later-identity',
  ] as const)('preserves error identity and partial records for %s failure', async (stage) => {
    const f = fixture();
    const fault = new Error(`synthetic-${stage}`);
    try {
      if (stage === 'provenance') f.provenance.mockRejectedValueOnce(fault);
      if (stage === 'identity') f.capture.mockRejectedValueOnce(fault);
      if (stage === 'admit')
        f.admitted.mockImplementationOnce(() => {
          throw fault;
        });
      if (stage === 'start')
        f.started.mockImplementationOnce(() => {
          throw fault;
        });
      if (stage === 'finish')
        f.finished.mockImplementationOnce(() => {
          throw fault;
        });
      if (stage === 'cancel-finish') {
        f.started.mockImplementationOnce(() => {
          throw new Error('original start fault');
        });
        f.finished.mockImplementationOnce(() => {
          throw fault;
        });
      }
      if (stage === 'later-identity') {
        f.engine.mockResolvedValueOnce(result('infra'));
        f.capture.mockResolvedValueOnce(identity).mockRejectedValueOnce(fault);
      }
      await expect(f.run()).rejects.toBe(fault);
      const stored = f.reopen();
      const admission = ['start', 'finish', 'cancel-finish', 'later-identity'].includes(stage);
      expect(stored.state.admissionCount).toBe(admission ? 1 : 0);
      expect(stored.state.executedCount).toBe(
        stage === 'finish' || stage === 'later-identity' ? 1 : 0,
      );
      if (stage === 'start')
        expect(stored.rows[0]).toMatchObject({
          outcome: 'cancelled',
          started_at: null,
          measured_duration_ms: null,
        });
      if (stage === 'finish')
        expect(stored.rows[0]).toMatchObject({
          outcome: null,
          ended_at: null,
          measured_duration_ms: null,
        });
      if (stage === 'cancel-finish')
        expect(stored.rows[0]).toMatchObject({ outcome: null, started_at: null, ended_at: null });
      if (stage === 'later-identity') expect(stored.rows[0]?.outcome).toBe('transient');
    } finally {
      f.close();
    }
  });

  it('forwards current progress/phase callbacks and filters them when the invocation is replaced', async () => {
    const f = fixture();
    try {
      f.engine.mockImplementationOnce(async (_cfg, progress, _signal, callbacks) => {
        progress?.('current phase');
        callbacks?.onPhaseStarted?.('test');
        f.supersede();
        progress?.('stale phase');
        callbacks?.onPhaseStarted?.('test');
        return result();
      });
      await expect(f.run()).rejects.toBeInstanceOf(ValidationSupersededError);
      expect(f.activity.mock.calls).toEqual([['worker', 'current phase']]);
      expect(f.phase).toHaveBeenCalledOnce();
      expect(f.reopen().state.latest?.outcome).toBe('pass');
    } finally {
      f.close();
    }
  });

  it.each([
    'replacement',
    'invocation',
  ] as const)('rejects initial stale %s ownership before container or ledger work', async (mode) => {
    const f = fixture();
    try {
      if (mode === 'replacement') f.replace();
      else f.supersede();
      await expect(f.run()).rejects.toBeInstanceOf(ValidationSupersededError);
      expect(f.containerFactory.get).not.toHaveBeenCalled();
      expect(f.provenance).not.toHaveBeenCalled();
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.reopen().rows).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('propagates container selection failure before attaching a collector or admitting work', async () => {
    const f = fixture();
    const fault = new Error('container unavailable');
    try {
      f.containerFactory.get.mockImplementationOnce(() => {
        throw fault;
      });
      await expect(f.run()).rejects.toBe(fault);
      expect(f.config.captureEvidenceIdentity).toBeUndefined();
      expect(f.provenance).not.toHaveBeenCalled();
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.reopen().rows).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('emits exact-run guidance for a measured reviewer cleanup hold', async () => {
    const f = fixture();
    try {
      const reason =
        'Review admission blocked: Reviewer cleanup is unconfirmed for measured reviewer run exact-run (sandbox exact-sandbox). Inspect `ap reviewer-runs worker`.';
      f.engine.mockResolvedValueOnce({
        ...result('review'),
        reviewSkipReason: `Review failed: ${reason}`,
      });
      await f.run();
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.activity).toHaveBeenCalledWith('worker', expect.stringContaining(reason));
      expect(f.activity.mock.calls.flat().join(' ')).not.toContain('usage is reconciled');
    } finally {
      f.close();
    }
  });

  it('records a typed reservation refusal without automatic replay or fictitious retry activity', async () => {
    const f = fixture();
    try {
      const refusal = new ReviewerBudgetAdmissionError('reviewer', 80_000, 87_472);
      const message = `Review failed: ${refusal.message}`;
      const failed: ValidationResult = {
        ...result('review'),
        reviewSkipReason: message,
        reviewSkipKind: 'review-failed',
        infrastructureFailure: {
          phase: 'review',
          code: 'REVIEW_UNAVAILABLE',
          message,
          retryable: false,
        },
      };
      f.engine.mockImplementationOnce(async (_cfg, _progress, _signal, callbacks) => {
        callbacks?.onReviewerBudgetRefused?.(refusal);
        return failed;
      });
      expect(await f.run()).toMatchObject({
        ...failed,
        operationDiagnostic: {
          operation: 'reviewer_budget',
          scope: 'reviewer',
          limit: 80_000,
          recordedTokens: 87_472,
        },
      });
      expect(failed.operationDiagnostic).not.toHaveProperty('reviewerRunId');
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.activity).toHaveBeenCalledExactlyOnceWith(
        'worker',
        expect.stringContaining(message),
      );
      expect(f.activity.mock.calls[0]?.[1]).not.toContain('after one Review retry');
      expect(f.reopen().state).toMatchObject({
        admissionCount: 1,
        executedCount: 1,
        transientRetryCount: 0,
        latest: { outcome: 'transient' },
      });
    } finally {
      f.close();
    }
  });

  it('does not retry a typed infrastructure result whose retryable flag is false', async () => {
    const f = fixture();
    try {
      const failed: ValidationResult = {
        ...result('infra'),
        infrastructureFailure: {
          phase: 'test',
          code: 'SYNTHETIC_FIXED',
          message: 'no retry',
          retryable: false,
        },
      };
      f.engine.mockResolvedValueOnce(failed);
      expect(await f.run()).toBe(failed);
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.reopen().state).toMatchObject({
        admissionCount: 1,
        executedCount: 1,
        latest: { outcome: 'nonretryable' },
      });
    } finally {
      f.close();
    }
  });
  it.each([
    'AZURE_SANDBOX_EXEC_INVALID_RESPONSE',
    'EXEC_EXIT_UNVERIFIED',
  ])('never trusts a retryable flag on unknown termination (%s)', async (code) => {
    const f = fixture(true);
    try {
      const failed: ValidationResult = {
        ...result('infra'),
        infrastructureFailure: {
          phase: 'test',
          code,
          message: 'No valid command exit',
          retryable: true,
        },
      };
      f.engine.mockResolvedValue(failed);
      expect(await f.run()).toBe(failed);
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.capture).toHaveBeenCalledOnce();
      expect(f.reopen().state).toMatchObject({
        executedCount: 1,
        latest: { outcome: 'nonretryable' },
      });
    } finally {
      f.close();
    }
  });

  it.each([
    'confirmed',
    'failed',
    'unverified',
  ] as const)('durably blocks repeated timeout after %s cleanup', async (cleanup) => {
    const f = fixture();
    try {
      const failed: ValidationResult = {
        ...result('infra'),
        test: { status: 'skip', duration: 600751, stdout: 'FAIL real test' },
        infrastructureFailure: {
          phase: 'test',
          code: 'EXEC_EXIT_UNVERIFIED',
          retryable: false,
          message: 'Timeout; command exit is unverified',
          execution: { cause: 'timeout', timeoutMs: 600_000, cleanup },
        },
      };
      f.engine.mockResolvedValueOnce(failed);
      expect(await f.run()).toBe(failed);
      await expect(f.run()).rejects.toBeInstanceOf(TaskRetryBlockedError);
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.reopen().state).toMatchObject({
        admissionCount: 1,
        executedCount: 1,
        latest: { outcome: 'nonretryable' },
      });
    } finally {
      f.close();
    }
  });

  it('retains the invocation ledger reference when its repository property changes during execution', async () => {
    const f = fixture();
    try {
      f.engine
        .mockImplementationOnce(async () => {
          f.repo.taskRetries = undefined;
          return result('infra');
        })
        .mockResolvedValueOnce(result());
      expect((await f.run()).overall).toBe('pass');
      expect(f.admitted).toHaveBeenCalledTimes(2);
      expect(f.reopen().state).toMatchObject({
        admissionCount: 2,
        executedCount: 2,
        latest: { outcome: 'pass' },
      });
    } finally {
      f.close();
    }
  });

  it('retains an attached collector on the same config across later invocations', async () => {
    const f = fixture();
    try {
      await f.run();
      const attached = f.config.captureEvidenceIdentity;
      expect(typeof attached).toBe('function');
      await f.run();
      expect(f.config.captureEvidenceIdentity).toBe(attached);
      expect(f.engine.mock.calls[1]?.[0].captureEvidenceIdentity).toBe(attached);
      expect(f.reopen().state).toMatchObject({
        admissionCount: 2,
        executedCount: 2,
        latest: { outcome: 'pass' },
      });
    } finally {
      f.close();
    }
  });
  it('records the effective one-shot timeout without treating it as changed retry conditions', async () => {
    const f = fixture(true);
    try {
      const executions = f.repo.validationExecutions;
      if (!executions) throw new Error('Missing execution ledger');
      f.repo.update('worker', { lastValidationResult: result('fail') });
      executions.authorizeBudget(
        f.repo.getOrThrow('worker'),
        900,
        'Measured healthy full suite exceeds old budget',
        { type: 'human', userId: 'operator' },
      );
      f.config.testTimeout = 600000;
      const timeouts: Array<number | undefined> = [];
      f.capture.mockImplementation(async (config) => {
        timeouts.push(config.testTimeout);
        return captureValidationRetryIdentity(f.cm, config);
      });
      const executedTimeouts: Array<number | undefined> = [];
      f.engine.mockImplementation(async (config) => {
        executedTimeouts.push(config.testTimeout);
        return executedTimeouts.length === 1 ? result('infra') : result();
      });
      await f.run();
      expect(timeouts).toEqual([600000]);
      expect(executedTimeouts).toEqual([900000]);
      expect(f.admitted).toHaveBeenCalledOnce();
      expect(executions.budgets('worker')[0]).toMatchObject({
        seconds: 900,
        consumedByDispatchId: expect.any(String),
      });
      expect(executions.budget(f.repo.getOrThrow('worker'))).toBeNull();
    } finally {
      f.close();
    }
  });
  it.each([
    'select-after-failure',
    'revert-after-consumption',
  ] as const)('timeout-only changes never grant a nonretryable replay: %s', async (mode) => {
    const f = fixture(true);
    try {
      const executions = f.repo.validationExecutions;
      if (!executions) throw new Error('Missing execution ledger');
      f.config.testTimeout = 600000;
      f.capture.mockImplementation((config) => captureValidationRetryIdentity(f.cm, config));
      const select = () =>
        executions.authorizeBudget(f.repo.getOrThrow('worker'), 900, 'One measured bound only', {
          type: 'human',
          userId: 'operator',
        });
      f.repo.update('worker', { lastValidationResult: result('fail') });
      if (mode === 'revert-after-consumption') select();
      f.engine.mockResolvedValueOnce(result('fail'));
      const failed = await f.run();
      f.repo.update('worker', { lastValidationResult: failed });
      if (mode === 'select-after-failure') select();
      await expect(f.run()).rejects.toThrow();
      expect(f.engine).toHaveBeenCalledOnce();
      expect(f.ledger.state('worker')).toMatchObject({ executedCount: 1 });
      expect(f.ledger.state('worker').authorizations).toHaveLength(0);
      expect(executions.budgets('worker')[0]?.consumedByDispatchId === null).toBe(
        mode === 'select-after-failure',
      );
      expect(f.config.testTimeout).toBe(600000);
    } finally {
      f.close();
    }
  });

  it('does not retain the consumed one-shot timeout when the same config object is reused', async () => {
    const f = fixture(true);
    try {
      const executions = f.repo.validationExecutions;
      if (!executions) throw new Error('Missing execution ledger');
      f.repo.update('worker', { lastValidationResult: result('fail') });
      executions.authorizeBudget(f.repo.getOrThrow('worker'), 900, 'One recovery attempt only', {
        type: 'human',
        userId: 'operator',
      });
      f.config.testTimeout = 600000;
      const seen: Array<number | undefined> = [];
      f.engine.mockImplementation(async (config) => {
        seen.push(config.testTimeout);
        return result();
      });
      const completed = await f.run();
      // The caller must publish the completed result before a new dispatch.
      executions.recordResult(completed);
      f.repo.update('worker', { lastValidationResult: completed });
      expect(f.config.testTimeout).toBe(600000);
      await f.run();
      expect(seen).toEqual([900000, 600000]);
    } finally {
      f.close();
    }
  });
  it('cancels an expired budget admission without starting checks or consuming the one-shot grant', async () => {
    const f = fixture(true);
    try {
      const executions = f.repo.validationExecutions;
      if (!executions) throw new Error('Missing execution ledger');
      f.repo.update('worker', { lastValidationResult: result('fail') });
      executions.authorizeBudget(f.repo.getOrThrow('worker'), 900, 'One recovery attempt only', {
        type: 'human',
        userId: 'operator',
      });
      vi.useFakeTimers();
      f.capture.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 3600001);
        return identity;
      });
      await expect(f.run()).rejects.toThrow('expired or changed');
      expect(f.engine).not.toHaveBeenCalled();
      expect(f.ledger.state('worker')).toMatchObject({
        executedCount: 0,
        latest: { outcome: 'cancelled', startedAt: null },
      });
      expect(executions.budgets('worker')[0]?.consumedByDispatchId).toBeNull();
    } finally {
      f.close();
    }
  });
});
