import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import type { PodBridge } from '@autopod/escalation-mcp';
import { AutopodError, type EffectiveLaunchConfig } from '@autopod/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveLaunch } from '../configuration/launch-resolver.js';
import { ExecInterruptedError, ExecNotDispatchedError } from '../containers/exec-exit-evidence.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { createTestConfiguration } from '../test-utils/configuration-helpers.js';
import { createTestDb, insertTestProfile, logger } from '../test-utils/mock-helpers.js';
import { createSessionBridge, type SessionBridgeDependencies } from './pod-bridge-impl.js';

vi.mock('../validation/pre-submit-review.js', async () => {
  const actual = await vi.importActual<typeof import('../validation/pre-submit-review.js')>(
    '../validation/pre-submit-review.js',
  );
  return { ...actual, runPreSubmitReview: vi.fn() };
});
vi.mock('../validation/review-codex-runner.js', () => ({
  runCodexReview: vi.fn(),
}));
vi.mock('../providers/llm-client.js', () => ({
  createProfileAnthropicClient: vi.fn(),
}));

import type { ReviewerExecutor } from '../interfaces/reviewer-executor.js';
import { createProfileAnthropicClient } from '../providers/llm-client.js';
import { buildPrompt, hashDiff, runPreSubmitReview } from '../validation/pre-submit-review.js';
import { runCodexReview } from '../validation/review-codex-runner.js';
import { resolveEffectiveReviewerProfile } from './runtime-resolver.js';

const mockRunPreSubmitReview = vi.mocked(runPreSubmitReview);
const mockRunCodexReview = vi.mocked(runCodexReview);
const mockCreateProfileAnthropicClient = vi.mocked(createProfileAnthropicClient);

type Deps = SessionBridgeDependencies;

interface BuildOpts {
  launch?: EffectiveLaunchConfig;
  profileOverrides?: Parameters<typeof insertTestProfile>[1];
  containerId?: string | null;
  containerStatus?: 'running' | 'stopped' | 'deleted' | 'unknown';
  reviewerExecEnv?: Record<string, string>;
  validationExecEnv?: Record<string, string>;
  executionTarget?: 'local' | 'sandbox';
  streamImpl?: ContainerManager['execStreaming'];
  execImpl?: (
    containerId: string,
    command: string[],
    options?: { cwd?: string; timeout?: number; env?: Record<string, string> },
  ) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

function buildBridge(opts: BuildOpts = {}): {
  bridge: PodBridge;
  execMock: ReturnType<typeof vi.fn>;
  podId: string;
  eventEmit: ReturnType<typeof vi.fn>;
  touchHeartbeat: ReturnType<typeof vi.fn>;
  profileRead: Deps['profileStore']['get'];
  manager: Deps['podManager'];
} {
  const db = createTestDb();
  const podId = 'sess-1';
  const containerId = opts.containerId === undefined ? 'container-abc' : opts.containerId;
  insertTestProfile(db, { name: 'proj', ...opts.profileOverrides });

  db.prepare(
    `INSERT INTO pods (id, profile_name, task, model, branch, user_id, container_id)
     VALUES (@id, 'proj', 't', 'opus', 'main', 'u', @containerId)`,
  ).run({ id: podId, containerId });

  const execMock = vi
    .fn()
    .mockImplementation(opts.execImpl ?? (async () => ({ stdout: 'ok', stderr: '', exitCode: 0 })));

  const profileStore = {
    get: vi.fn().mockReturnValue({
      name: 'proj',
      buildCommand: 'npm run build',
      lintCommand: null,
      testCommand: null,
      buildWorkDir: null,
      buildEnv: null,
      buildTimeout: null,
      testTimeout: null,
      lintTimeout: null,
      privateRegistries: [],
      registryPat: null,
      ...(opts.profileOverrides ?? {}),
    }),
  } as unknown as Deps['profileStore'];
  const reviewerProfile = profileStore.get('proj');

  const touchHeartbeat = vi.fn();
  const podManager = {
    getSession: vi.fn(() => ({
      id: podId,
      profileName: 'proj',
      launchConfigDigest: opts.launch?.digest,
      containerId,
      executionTarget: opts.executionTarget ?? 'local',
    })),
    touchHeartbeat,
    getLaunchConfiguration: vi.fn(() => opts.launch ?? null),
    getValidationEnvironment: vi.fn(
      async () => opts.validationExecEnv ?? { SCOPED_VALUE: 'selected' },
    ),
    getReviewerConfig: vi.fn().mockReturnValue({
      profile: reviewerProfile,
      credentials: reviewerProfile.providerCredentials ?? null,
    }),
    getReviewerExecEnv: vi.fn().mockResolvedValue(opts.reviewerExecEnv),
  } as unknown as Deps['podManager'];

  const eventEmit = vi.fn();
  const eventBus = { emit: eventEmit, subscribe: vi.fn() } as unknown as Deps['eventBus'];
  const cm = {
    execInContainer: execMock,
    supportsStreamingExec: true,
    execStreaming: vi.fn(
      opts.streamImpl ??
        (async (id, command, options) => {
          const result = await execMock(id, command, options);
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          stdout.end(result.stdout);
          stderr.end(result.stderr);
          return {
            stdout,
            stderr,
            exitCode: Promise.resolve(result.exitCode),
            kill: vi.fn(async () => {}),
          };
        }),
    ),
    getStatus: vi.fn().mockResolvedValue(opts.containerStatus ?? 'running'),
    writeFile: vi.fn().mockResolvedValue(undefined),
  };
  const containerManagerFactory = {
    get: vi.fn().mockReturnValue(cm),
  } as unknown as Deps['containerManagerFactory'];

  const stub = {} as never;
  const bridge = createSessionBridge({
    podManager,
    podRepo: stub,
    eventBus,
    escalationRepo: stub,
    nudgeRepo: stub,
    profileStore,
    containerManagerFactory,
    pendingRequestsByPod: new Map(),
    logger,
  });

  return {
    bridge,
    execMock,
    podId,
    eventEmit,
    touchHeartbeat,
    profileRead: profileStore.get,
    manager: podManager,
  };
}

function validationActivityMessages(eventEmit: ReturnType<typeof vi.fn>): string[] {
  return eventEmit.mock.calls.flatMap(([rawEvent]) => {
    const event = rawEvent as {
      type?: string;
      event?: { type?: string; message?: string };
    };
    return event.type === 'pod.agent_activity' &&
      event.event?.type === 'status' &&
      typeof event.event.message === 'string'
      ? [event.event.message]
      : [];
  });
}

describe('PodBridge.runValidationPhase', () => {
  it('reapplies frozen literals in the streamed child without serializing scoped credentials', async () => {
    const db = createTestDb();
    try {
      const { services } = createTestConfiguration(db);
      const launch = await resolveLaunch({ repositoryId: 'repo-a', task: 'Check' }, services);
      if (!launch.repository) throw new Error('Fixture requires a repository');
      const literal = "selected ' ; $(false)";
      launch.repository.setup.buildCommand = 'printf "%s" "$SELECTED"';
      launch.repository.setup.buildEnv = {
        SELECTED: { value: literal },
        OVERRIDE: { value: 'stale literal' },
        AUTH: { secretId: 'scoped-secret' },
      };
      const streamImpl = vi.fn<ContainerManager['execStreaming']>(async (_id, command) => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        // Fault injection: discard the transport env before executing the real argv.
        stdout.end(execFileSync(command[0] ?? '', command.slice(1), { env: {} }));
        stderr.end();
        return { stdout, stderr, exitCode: Promise.resolve(0), kill: vi.fn(async () => {}) };
      });
      const { bridge, podId, execMock } = buildBridge({
        launch,
        executionTarget: 'sandbox',
        streamImpl,
        validationExecEnv: { SELECTED: literal, OVERRIDE: 'daemon-owned', AUTH: 'private-value' },
      });
      await expect(bridge.runValidationPhase(podId, 'build')).resolves.toMatchObject({
        passed: true,
        output: literal,
      });
      expect(streamImpl).toHaveBeenCalledExactlyOnceWith(
        'container-abc',
        ['/usr/bin/env', '--', `SELECTED=${literal}`, 'sh', '-c', 'printf "%s" "$SELECTED"'],
        expect.objectContaining({
          env: { SELECTED: literal, OVERRIDE: 'daemon-owned', AUTH: 'private-value' },
        }),
      );
      expect(execMock).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it.each([
    'setup',
    'build',
    'tests',
    'lint',
  ] as const)('streams sandbox self-validation %s with scoped options and no buffered dispatch', async (phase) => {
    const streamImpl = vi.fn(async () => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.end('streamed stdout');
      stderr.end('streamed stderr');
      return { stdout, stderr, exitCode: Promise.resolve(0), kill: vi.fn(async () => {}) };
    });
    const { bridge, podId, execMock } = buildBridge({
      executionTarget: 'sandbox',
      streamImpl,
      profileOverrides: {
        validationSetupCommand: 'setup',
        buildCommand: 'build',
        testCommand: 'test',
        lintCommand: 'lint',
        buildWorkDir: 'nested',
        buildEnv: { TOKEN_FILE: '/run/secret' },
      },
    });
    const result = await bridge.runValidationPhase(podId, phase);
    expect(result).toMatchObject({ passed: true, exitCode: 0 });
    expect(result.output).toContain('streamed stdout');
    expect(result.output).toContain('streamed stderr');
    expect(execMock).not.toHaveBeenCalled();
    expect(streamImpl).toHaveBeenCalledExactlyOnceWith(
      'container-abc',
      [
        '/usr/bin/env',
        '--',
        'AUTOPOD_AGENT_PID_PATH=/dev/null',
        'sh',
        '/run/autopod/agent-shim.sh',
        'sh',
        '-c',
        phase === 'tests' ? 'test' : phase,
      ],
      expect.objectContaining({
        cwd: '/workspace/nested',
        timeout: expect.any(Number),
        env: expect.objectContaining({ TOKEN_FILE: '/run/secret' }),
      }),
    );
  });

  it.each([
    'local',
    'sandbox',
  ] as const)('uses frozen workflow/setup and scoped credentials on %s without a legacy profile read', async (executionTarget) => {
    const db = createTestDb();
    try {
      const { services } = createTestConfiguration(db);
      const launch = await resolveLaunch({ repositoryId: 'repo-a', task: 'Check' }, services);
      const { bridge, execMock, podId, profileRead } = buildBridge({
        launch,
        executionTarget,
        profileOverrides: { buildCommand: 'wrong-live-command' },
      });
      vi.mocked(profileRead)
        .mockClear()
        .mockImplementation(() => {
          throw new Error('Legacy profile read');
        });
      expect(bridge.getMaxAiCalls(podId)).toBe(launch.workflow.escalation?.askAi.maxCalls ?? 5);
      const result = await bridge.runValidationPhase(podId, 'build');
      expect(result.command).toBe('npm run build');
      expect(result.passed).toBe(true);
      expect(execMock).toHaveBeenCalledWith(
        'container-abc',
        ['sh', '-c', 'npm run build'],
        expect.objectContaining({ env: { SCOPED_VALUE: 'selected' } }),
      );
      expect(profileRead).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
  it('returns configured=false when the profile has no command for the phase', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: { lintCommand: null },
    });

    const result = await bridge.runValidationPhase(podId, 'lint');

    expect(result.configured).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.command).toBeNull();
    expect(execMock).not.toHaveBeenCalled();
  });

  it('runs the configured command and reports passed=true on exit 0', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: { buildCommand: 'npm run build' },
      execImpl: async () => ({ stdout: 'built ok', stderr: '', exitCode: 0 }),
    });

    const result = await bridge.runValidationPhase(podId, 'build');

    expect(result.configured).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.command).toBe('npm run build');
    expect(execMock).toHaveBeenCalledWith(
      'container-abc',
      ['sh', '-c', 'npm run build'],
      expect.objectContaining({ cwd: '/workspace', timeout: 300_000 }),
    );
  });

  it('does not claim the build passed when dotnet exits zero without evidence of completion', async () => {
    const { bridge, podId, eventEmit } = buildBridge({
      profileOverrides: { buildCommand: 'dotnet build -c Release --nologo' },
      execImpl: async () => ({
        stdout: 'Determining projects to restore...',
        stderr: '',
        exitCode: 0,
      }),
    });

    await expect(bridge.runValidationPhase(podId, 'build')).resolves.toMatchObject({
      exitCode: 0,
      output: 'Determining projects to restore...',
    });
    const activity = validationActivityMessages(eventEmit);
    expect(activity.at(-1)).toMatch(
      /Self-validation build command exited 0 .*outputs not verified/,
    );
    expect(activity.join('\n')).not.toContain('build passed');
  });

  it.each([
    ['cancelled', 'interrupted'],
    ['timeout', 'timed out'],
  ] as const)('reports known %s even when the interrupted command exited zero', async (cause, status) => {
    const error = Object.assign(
      new ExecInterruptedError({ cause, cleanup: 'unverified', observedExitCode: 0 }),
      { partialOutput: 'Determining projects to restore...' },
    );
    const { bridge, podId, eventEmit } = buildBridge({
      execImpl: async () => {
        throw error;
      },
    });

    await expect(bridge.runValidationPhase(podId, 'build')).resolves.toMatchObject({
      passed: false,
      exitCode: null,
      interruption: cause,
      output: expect.stringContaining(error.partialOutput),
    });
    expect(validationActivityMessages(eventEmit).at(-1)).toContain(`build ${status}`);
  });

  it('emits replayable start, in-progress, and completion activity for a long phase', async () => {
    vi.useFakeTimers();
    try {
      let resolveExec!: (result: { stdout: string; stderr: string; exitCode: number }) => void;
      const execResult = new Promise<{ stdout: string; stderr: string; exitCode: number }>(
        (resolve) => {
          resolveExec = resolve;
        },
      );
      const { bridge, podId, eventEmit, touchHeartbeat } = buildBridge({
        profileOverrides: { buildCommand: 'npm run build', buildTimeout: 90 },
        execImpl: async () => execResult,
      });

      const phaseResult = bridge.runValidationPhase(podId, 'build');
      await vi.advanceTimersByTimeAsync(0);

      expect(validationActivityMessages(eventEmit)).toEqual(['Self-validation build started']);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(validationActivityMessages(eventEmit)).toContain(
        'Self-validation build still running (60s elapsed)',
      );
      expect(touchHeartbeat).toHaveBeenCalledTimes(2);

      // The configured phase timeout is 90s. A pending backend call must not
      // keep refreshing the heartbeat forever after that budget has elapsed.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(touchHeartbeat).toHaveBeenCalledTimes(2);

      resolveExec({ stdout: 'built ok', stderr: '', exitCode: 0 });
      await expect(phaseResult).resolves.toMatchObject({ passed: true });

      expect(validationActivityMessages(eventEmit)).toContain(
        'Self-validation build command exited 0 (180s elapsed; outputs not verified)',
      );
      expect(touchHeartbeat).toHaveBeenCalledTimes(3);

      const eventCountAfterCompletion = eventEmit.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(eventEmit).toHaveBeenCalledTimes(eventCountAfterCompletion);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs setup with validationSetupCommand and the build timeout', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: {
        validationSetupCommand: 'pip install -e ".[dev]" semgrep',
        buildTimeout: 90,
      },
      execImpl: async () => ({ stdout: 'setup ok', stderr: '', exitCode: 0 }),
    });

    const result = await bridge.runValidationPhase(podId, 'setup');

    expect(result.configured).toBe(true);
    expect(result.passed).toBe(true);
    expect(result.command).toBe('pip install -e ".[dev]" semgrep');
    expect(result.output).toBe('setup ok');
    expect(execMock).toHaveBeenCalledWith(
      'container-abc',
      ['sh', '-c', 'pip install -e ".[dev]" semgrep'],
      expect.objectContaining({ cwd: '/workspace', timeout: 90_000 }),
    );
  });

  it('does not execute setup when the profile skips setup', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: {
        validationSetupCommand: 'pip install -e ".[dev]" semgrep',
        skipValidationPhases: ['setup'],
      },
    });

    const result = await bridge.runValidationPhase(podId, 'setup');

    expect(result.configured).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.command).toBeNull();
    expect(execMock).not.toHaveBeenCalled();
  });

  it('reports passed=false with output on a non-zero exit', async () => {
    const { bridge, podId, eventEmit } = buildBridge({
      profileOverrides: { testCommand: 'npm test' },
      execImpl: async () => ({
        stdout: '',
        stderr: 'AssertionError: expected 1 to equal 2',
        exitCode: 1,
      }),
    });

    const result = await bridge.runValidationPhase(podId, 'tests');

    expect(result.passed).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('AssertionError');
    expect(validationActivityMessages(eventEmit)).toContain(
      'Self-validation tests failed (0s elapsed, exit 1)',
    );
  });

  it.each([
    {
      error: new Error('Sandbox streaming exec timed out after 90000ms'),
      expected: 'Self-validation build timed out (0s elapsed)',
    },
    {
      error: new Error('Sandbox streaming exec closed unexpectedly'),
      expected: 'Self-validation build errored (0s elapsed)',
    },
  ])('emits a terminal activity event when validation $expected', async ({ error, expected }) => {
    const { bridge, podId, eventEmit } = buildBridge({
      profileOverrides: { buildCommand: 'npm run build' },
      execImpl: async () => {
        throw error;
      },
    });

    const result = await bridge.runValidationPhase(podId, 'build');

    expect(result).toMatchObject({ passed: false, exitCode: null });
    expect(validationActivityMessages(eventEmit)).toContain(expected);
  });

  it.each([
    ['staging network failure', 'errored', 'network'],
    ['staging transport timeout', 'timed out', 'timeout'],
    ['unavailable stream result', 'errored', null],
    ['stream command timeout', 'timed out', null],
    ['observed nonzero exit', 'failed', null],
  ] as const)('labels Sandbox self-validation setup after %s', async (scenario, activity, stagingFailure) => {
    const transport = { operation: 'exec', failure: stagingFailure, timeoutMs: null };
    const error = stagingFailure
      ? new ExecNotDispatchedError(
          'wrapper-staging',
          Object.assign(
            new AutopodError(
              `Buffered sandbox execution result was not observed; reconcile before another execution. ${JSON.stringify(transport)}`,
              'EXEC_EXIT_UNVERIFIED',
              409,
            ),
            { transport },
          ),
        )
      : scenario === 'observed nonzero exit'
        ? null
        : new ExecInterruptedError(
            scenario === 'stream command timeout'
              ? { cause: 'timeout', timeoutMs: 40_000, cleanup: 'unverified' }
              : undefined,
          );
    const kill = vi.fn(async () => {});
    const streamImpl = vi.fn(async () => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.end();
      stderr.end('fixture backend detail');
      return { stdout, stderr, exitCode: error ? Promise.reject(error) : Promise.resolve(7), kill };
    });
    const { bridge, podId, eventEmit, execMock } = buildBridge({
      executionTarget: 'sandbox',
      profileOverrides: { validationSetupCommand: 'fixture-setup' },
      streamImpl,
    });

    const result = await bridge.runValidationPhase(podId, 'setup');

    expect(result).toMatchObject({ passed: false, exitCode: error ? null : 7 });
    expect(result.output).toContain('fixture backend detail');
    expect(validationActivityMessages(eventEmit)).toEqual([
      'Self-validation setup started',
      expect.stringMatching(
        new RegExp(
          `^Self-validation setup ${activity} \\(\\d+s elapsed${error ? '' : ', exit 7'}\\)$`,
        ),
      ),
    ]);
    expect(streamImpl).toHaveBeenCalledTimes(1);
    expect(execMock).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it('uses /workspace/<buildWorkDir> as cwd when set', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: { buildCommand: 'npm run build', buildWorkDir: 'apps/web' },
    });

    await bridge.runValidationPhase(podId, 'build');

    expect(execMock).toHaveBeenCalledWith(
      'container-abc',
      expect.any(Array),
      expect.objectContaining({ cwd: '/workspace/apps/web' }),
    );
  });

  it('applies profile timeouts (in seconds → ms) per phase', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: {
        lintCommand: 'biome check .',
        lintTimeout: 30,
        buildCommand: 'npm run build',
        buildTimeout: 90,
        testCommand: 'npm test',
        testTimeout: 45,
      },
    });

    await bridge.runValidationPhase(podId, 'lint');
    await bridge.runValidationPhase(podId, 'build');
    await bridge.runValidationPhase(podId, 'tests');

    const timeouts = execMock.mock.calls.map((c) => (c[2] as { timeout?: number }).timeout);
    expect(timeouts).toEqual([30_000, 90_000, 45_000]);
  });

  it('passes profile.buildEnv into the exec call', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: {
        buildCommand: 'npm run build',
        buildEnv: { NODE_OPTIONS: '--max-old-space-size=4096' },
      },
    });

    await bridge.runValidationPhase(podId, 'build');

    const opts = execMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
    expect(opts.env?.NODE_OPTIONS).toBe('--max-old-space-size=4096');
  });

  it('truncates the middle of large outputs but keeps the tail (where failures live)', async () => {
    const tail = 'FAIL test/foo.test.ts > foo > bar\n  expected 1 to equal 2';
    const huge = `${'x'.repeat(20_000)}\n${tail}`;
    const { bridge, podId } = buildBridge({
      profileOverrides: { testCommand: 'npm test' },
      execImpl: async () => ({ stdout: huge, stderr: '', exitCode: 1 }),
    });

    const result = await bridge.runValidationPhase(podId, 'tests');

    expect(result.output.length).toBeLessThan(7_000);
    expect(result.output).toContain('truncated');
    expect(result.output).toContain(tail);
  });

  it('throws when the pod has no container', async () => {
    const db = createTestDb();
    insertTestProfile(db, { name: 'proj' });
    db.prepare(
      `INSERT INTO pods (id, profile_name, task, model, branch, user_id)
       VALUES ('sess-z', 'proj', 't', 'opus', 'main', 'u')`,
    ).run();

    const podManager = {
      getSession: vi.fn(() => ({
        id: 'sess-z',
        profileName: 'proj',
        containerId: null,
        executionTarget: 'local',
      })),
      touchHeartbeat: vi.fn(),
    } as unknown as Deps['podManager'];

    const stub = {} as never;
    const bridge = createSessionBridge({
      podManager,
      podRepo: stub,
      eventBus: { emit: vi.fn(), subscribe: vi.fn() } as unknown as Deps['eventBus'],
      escalationRepo: stub,
      nudgeRepo: stub,
      profileStore: {
        get: vi.fn().mockReturnValue({
          buildCommand: 'npm run build',
          privateRegistries: [],
          registryPat: null,
          buildEnv: null,
        }),
      } as unknown as Deps['profileStore'],
      containerManagerFactory: {
        get: vi.fn().mockReturnValue({ execInContainer: vi.fn() }),
      } as unknown as Deps['containerManagerFactory'],
      pendingRequestsByPod: new Map(),
      logger,
    });

    await expect(bridge.runValidationPhase('sess-z', 'build')).rejects.toThrow(/no container/);
  });
});

describe('PodBridge.callAdvisorModel', () => {
  beforeEach(() => {
    mockRunCodexReview.mockReset();
    mockCreateProfileAnthropicClient.mockReset();
  });

  it('uses Advisor for consultation metadata and keeps browser generation on Reviewer', async () => {
    const db = createTestDb();
    try {
      const { services } = createTestConfiguration(db);
      const launch = await resolveLaunch({ repositoryId: 'repo-a', task: 'Advise' }, services);
      const f = buildBridge({ launch });
      const advisor = vi.fn(async () => ({
        stdout: 'Advisor answer',
        model: 'advisor-fallback-model',
      }));
      const reviewer = vi.fn(async () => ({ stdout: 'Reviewer script' }));
      f.manager.getReviewerExecutor = vi.fn((_pod, _purpose, role) =>
        role === 'advisor' ? advisor : reviewer,
      );
      vi.mocked(f.manager.getReviewerConfig).mockImplementation((_pod, role) => ({
        profile: {
          ...f.profileRead('proj'),
          reviewerModel: role === 'advisor' ? 'advisor-model' : 'reviewer-model',
        },
        credentials: null,
      }));
      expect(f.bridge.getAdvisorModel(f.podId)).toBe('advisor-model');
      await expect(f.bridge.callAdvisorModel(f.podId, 'Question', 'Context')).resolves.toEqual({
        response: 'Advisor answer',
        model: 'advisor-fallback-model',
      });
      expect(advisor).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: expect.stringContaining('Agent-provided context:\nContext'),
        }),
      );
      expect(f.manager.getReviewerExecEnv).not.toHaveBeenCalled();
      await expect(f.bridge.generateBrowserValidationScript(f.podId, 'Browser')).resolves.toBe(
        'Reviewer script',
      );
      expect(reviewer).toHaveBeenCalledTimes(1);
      expect(advisor).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('reports the profile reviewerModel instead of the ask_ai model', () => {
    const { bridge, podId } = buildBridge({
      profileOverrides: {
        modelProvider: 'openai',
        defaultRuntime: 'codex',
        defaultModel: 'sonnet',
        reviewerModel: 'gpt-5',
        providerCredentials: { provider: 'openai' },
        escalation: {
          askHuman: true,
          askAi: { enabled: true, model: 'claude-haiku-4-5', maxCalls: 5 },
          advisor: { enabled: false },
          autoPauseAfter: 3,
          humanResponseTimeout: 3600,
        },
      },
    });

    expect(bridge.getAdvisorModel(podId)).toBe('gpt-5');
  });

  it('runs browser QA advisory through Codex for OpenAI profiles', async () => {
    mockRunCodexReview.mockResolvedValueOnce({ stdout: 'generated playwright script' });
    const { bridge, podId } = buildBridge({
      profileOverrides: {
        modelProvider: 'openai',
        defaultRuntime: 'codex',
        reviewerModel: 'gpt-5',
        providerCredentials: { provider: 'openai', authMode: 'chatgpt', authJson: '{}' },
      },
    });

    const result = await bridge.callAdvisorModel(podId, 'Generate a browser QA script', 'ctx');

    expect(result.response).toBe('generated playwright script');
    expect(mockRunCodexReview).toHaveBeenCalledWith(
      expect.objectContaining({
        podId,
        containerId: 'container-abc',
        model: 'gpt-5',
        prompt: expect.stringContaining('Question:\nGenerate a browser QA script'),
        timeout: 60_000,
      }),
    );
    expect(mockCreateProfileAnthropicClient).not.toHaveBeenCalled();
  });

  it('runs Max/Pro ask_ai reviewer calls through the container Claude CLI path', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: {
        modelProvider: 'max',
        reviewerModel: 'sonnet',
        defaultModel: 'opus',
        providerCredentials: {
          provider: 'max',
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        escalation: {
          askHuman: true,
          askAi: { enabled: true, model: 'haiku', maxCalls: 5 },
          advisor: { enabled: false },
          autoPauseAfter: 3,
          humanResponseTimeout: 3600,
        },
      },
      reviewerExecEnv: { POD_ID: 'sess-1', CLAUDE_CONFIG_DIR: '/tmp/fresh-claude' },
      execImpl: async () => ({ stdout: 'advisor answer\n', stderr: '', exitCode: 0 }),
    });

    const result = await bridge.callAdvisorModel(podId, 'Review this', 'ctx');

    expect(result.response).toBe('advisor answer');
    expect(execMock).toHaveBeenCalledWith(
      'container-abc',
      [
        'sh',
        '-c',
        expect.stringContaining(
          "sh '/run/autopod/agent-shim.sh' claude -p --model 'sonnet' --tools '' --disable-slash-commands --no-session-persistence --output-format json",
        ),
      ],
      expect.objectContaining({
        cwd: '/workspace',
        env: { POD_ID: 'sess-1', CLAUDE_CONFIG_DIR: '/tmp/fresh-claude' },
      }),
    );
    expect(execMock.mock.calls[0]?.[2]).not.toHaveProperty('timeout');
    expect(mockCreateProfileAnthropicClient).not.toHaveBeenCalled();
    expect(mockRunCodexReview).not.toHaveBeenCalled();
  });

  it('returns a clear failure for unsupported reviewer providers', async () => {
    const { bridge, podId } = buildBridge({
      profileOverrides: {
        modelProvider: 'copilot',
        reviewerModel: 'gpt-4o',
        providerCredentials: { provider: 'copilot', token: 'token' },
      },
    });

    const result = await bridge.callAdvisorModel(podId, 'Generate a browser QA script');

    expect(result.response).toContain('provider copilot is not supported');
    expect(mockRunCodexReview).not.toHaveBeenCalled();
    expect(mockCreateProfileAnthropicClient).not.toHaveBeenCalled();
  });

  it('returns a soft failure when no live container reviewer path is available', async () => {
    const { bridge, podId } = buildBridge({
      containerId: null,
      profileOverrides: {
        modelProvider: 'max',
        reviewerModel: 'sonnet',
        providerCredentials: {
          provider: 'max',
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });

    const result = await bridge.callAdvisorModel(podId, 'Review this');

    expect(result.response).toBe('AI consultation failed: Advisor requires a live pod container');
    expect(mockCreateProfileAnthropicClient).not.toHaveBeenCalled();
    expect(mockRunCodexReview).not.toHaveBeenCalled();
  });

  it('returns a soft failure when the recorded container is not running', async () => {
    const { bridge, execMock, podId } = buildBridge({
      containerStatus: 'stopped',
      profileOverrides: {
        modelProvider: 'max',
        reviewerModel: 'sonnet',
        providerCredentials: {
          provider: 'max',
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });

    const result = await bridge.callAdvisorModel(podId, 'Review this');

    expect(result.response).toBe('AI consultation failed: Advisor requires a live pod container');
    expect(execMock).not.toHaveBeenCalled();
    expect(mockCreateProfileAnthropicClient).not.toHaveBeenCalled();
    expect(mockRunCodexReview).not.toHaveBeenCalled();
  });
});

describe('PodBridge.generateBrowserValidationScript', () => {
  beforeEach(() => {
    mockRunCodexReview.mockReset();
    mockCreateProfileAnthropicClient.mockReset();
  });

  it('runs Max/Pro browser script generation through the container Claude CLI path', async () => {
    const { bridge, execMock, podId } = buildBridge({
      profileOverrides: {
        modelProvider: 'max',
        reviewerModel: 'sonnet',
        providerCredentials: {
          provider: 'max',
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
      execImpl: async () => ({ stdout: 'generated playwright script\n', stderr: '', exitCode: 0 }),
    });

    const result = await bridge.generateBrowserValidationScript(podId, 'Generate a script');

    expect(result).toBe('generated playwright script');
    expect(execMock).toHaveBeenCalledWith(
      'container-abc',
      [
        'sh',
        '-c',
        expect.stringContaining(
          "sh '/run/autopod/agent-shim.sh' claude -p --model 'sonnet' --tools '' --disable-slash-commands --no-session-persistence --output-format json",
        ),
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
    expect(execMock.mock.calls[0]?.[2]).not.toHaveProperty('timeout');
    expect(mockCreateProfileAnthropicClient).not.toHaveBeenCalled();
    expect(mockRunCodexReview).not.toHaveBeenCalled();
  });

  it('passes fresh reviewer exec env into Max/Pro browser script generation for sandbox pods', async () => {
    const reviewerExecEnv = {
      CLAUDE_CODE_OAUTH_TOKEN: 'fresh-token',
      CLAUDE_CONFIG_DIR: '/tmp/autopod/reviewer-claude',
    };
    const { bridge, execMock, podId } = buildBridge({
      executionTarget: 'sandbox',
      reviewerExecEnv,
      profileOverrides: {
        modelProvider: 'max',
        reviewerModel: 'sonnet',
        providerCredentials: {
          provider: 'max',
          authMode: 'setup-token',
          oauthToken: 'stored-token',
        },
      },
      execImpl: async () => ({ stdout: 'generated playwright script\n', stderr: '', exitCode: 0 }),
    });

    const result = await bridge.generateBrowserValidationScript(podId, 'Generate a script');

    expect(result).toBe('generated playwright script');
    expect(execMock).toHaveBeenCalledWith(
      'container-abc',
      expect.any(Array),
      expect.objectContaining({
        cwd: '/workspace',
        env: reviewerExecEnv,
      }),
    );
    expect(execMock.mock.calls[0]?.[2]).not.toHaveProperty('timeout');
  });

  it('runs OpenAI browser script generation through the container Codex CLI path', async () => {
    mockRunCodexReview.mockResolvedValueOnce({ stdout: 'generated playwright script' });
    const { bridge, podId } = buildBridge({
      profileOverrides: {
        modelProvider: 'openai',
        defaultRuntime: 'codex',
        reviewerModel: 'gpt-5',
        providerCredentials: { provider: 'openai', authMode: 'chatgpt', authJson: '{}' },
      },
    });

    const result = await bridge.generateBrowserValidationScript(podId, 'Generate a script');

    expect(result).toBe('generated playwright script');
    expect(mockRunCodexReview).toHaveBeenCalledWith(
      expect.objectContaining({
        podId,
        containerId: 'container-abc',
        model: 'gpt-5',
        prompt: 'Generate a script',
        timeout: 300_000,
      }),
    );
    expect(mockCreateProfileAnthropicClient).not.toHaveBeenCalled();
  });

  it('fails clearly when no live container reviewer path is available', async () => {
    const { bridge, podId } = buildBridge({
      containerId: null,
      profileOverrides: {
        modelProvider: 'max',
        reviewerModel: 'sonnet',
        providerCredentials: {
          provider: 'max',
          accessToken: 'access',
          refreshToken: 'refresh',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    });

    await expect(
      bridge.generateBrowserValidationScript(podId, 'Generate a script'),
    ).rejects.toThrow(/reviewer unavailable: pod has no live container/);
    expect(mockCreateProfileAnthropicClient).not.toHaveBeenCalled();
    expect(mockRunCodexReview).not.toHaveBeenCalled();
  });
});

describe('PodBridge.runPreSubmitReview', () => {
  beforeEach(() => {
    mockRunPreSubmitReview.mockReset();
  });

  /** Sample diff used to verify the bridge wires the container/worktree output through. */
  const SAMPLE_DIFF =
    'diff --git a/src/foo.ts b/src/foo.ts\n' +
    '--- a/src/foo.ts\n' +
    '+++ b/src/foo.ts\n' +
    '@@ -1 +1,2 @@\n' +
    ' line1\n' +
    '+added\n';

  interface BuildOpts {
    executor?: ReviewerExecutor;
    /** Diff returned by the in-container `git diff`. Used when containerId is set. */
    containerDiff?: string;
    /** Diff returned by the host worktree fallback. */
    worktreeDiff?: string;
    /** Pre-existing pre-submit verdict on the pod (for cache-hit tests). */
    cachedVerdict?: {
      status: 'pass' | 'fail' | 'uncertain' | 'skipped';
      diffHash: string;
      inputHash?: string;
      diffSource?: 'container' | 'worktree' | 'none';
      filesReviewed?: number;
      linesAdded?: number;
      linesRemoved?: number;
      containerId?: string | null;
      worktreePath?: string | null;
      startCommitSha?: string | null;
      reasoning: string;
      issues: string[];
      model: string;
      checkedAt: string;
    };
    /** Container id on the pod. Set null to force the host worktree fallback. */
    containerId?: string | null;
    reviewerExecEnv?: Record<string, string>;
    reviewerConfig?: {
      profile: Parameters<typeof insertTestProfile>[1];
      credentials: Parameters<typeof insertTestProfile>[1]['providerCredentials'];
    };
    reservePreSubmitReview?: ReturnType<typeof vi.fn>;
    runResult: Awaited<ReturnType<typeof runPreSubmitReview>>;
  }

  function buildBridgeWithWorktree(opts: BuildOpts): {
    bridge: PodBridge;
    podId: string;
    podRepo: ReturnType<typeof createTestDb>['prepare'];
    containerExecMock: ReturnType<typeof vi.fn>;
    containerStreamingExecMock: ReturnType<typeof vi.fn>;
    containerStartMock: ReturnType<typeof vi.fn>;
    worktreeGetDiffMock: ReturnType<typeof vi.fn>;
  } {
    const containerStartMock = vi.fn<ContainerManager['start']>(async () => {});
    const db = createTestDb();
    const podId = 'pre-1';
    insertTestProfile(db, { name: 'proj', defaultBranch: 'main', reviewerModel: 'sonnet' });

    const containerId = opts.containerId === undefined ? 'container-abc' : opts.containerId;
    db.prepare(
      `INSERT INTO pods (id, profile_name, task, model, branch, user_id, container_id, worktree_path)
       VALUES (@id, 'proj', 'Add a feature', 'opus', 'main', 'u', @containerId, '/tmp/worktree')`,
    ).run({ id: podId, containerId });

    mockRunPreSubmitReview.mockResolvedValue(opts.runResult);

    const podManager = {
      getSession: vi.fn(() => ({
        id: podId,
        profileName: 'proj',
        task: 'Add a feature',
        worktreePath: '/tmp/worktree',
        startCommitSha: 'start-sha',
        containerId,
        executionTarget: 'local',
        preSubmitReview: opts.cachedVerdict
          ? {
              ...(!opts.executor
                ? {
                    inputHash: hashDiff(
                      buildPrompt({
                        task: 'Add a feature',
                        diff: opts.containerDiff ?? opts.worktreeDiff ?? '',
                        reviewerModel: 'sonnet',
                      }),
                    ),
                  }
                : {}),
              ...opts.cachedVerdict,
            }
          : null,
        launchConfigDigest: opts.executor ? 'bound-launch' : undefined,
      })),
      touchHeartbeat: vi.fn(),
      getReviewerConfig: vi.fn().mockReturnValue(
        opts.reviewerConfig ?? {
          profile: {
            name: 'proj',
            reviewerModel: 'sonnet',
            defaultModel: 'opus',
            defaultBranch: 'main',
          },
          credentials: null,
        },
      ),
      getReviewerExecEnv: vi.fn().mockResolvedValue(opts.reviewerExecEnv),
      getReviewerExecutor: vi.fn(() => opts.executor),
      getLaunchConfiguration: vi.fn(() => (opts.executor ? { digest: 'bound-launch' } : null)),
    } as unknown as Deps['podManager'];

    const profileStore = {
      get: vi.fn().mockReturnValue({
        name: 'proj',
        reviewerModel: 'sonnet',
        defaultModel: 'opus',
        defaultBranch: 'main',
      }),
    } as unknown as Deps['profileStore'];

    const worktreeGetDiffMock = vi.fn().mockResolvedValue(opts.worktreeDiff ?? '');
    const worktreeManager = {
      getDiff: worktreeGetDiffMock,
    } as unknown as Deps['worktreeManager'];

    const containerExecMock = vi.fn().mockImplementation(async (_id: string, cmd: string[]) => {
      if (cmd[0] === 'git' && cmd[1] === 'diff') {
        if (opts.containerDiff === undefined) {
          // Force the bridge to fall back to the host worktree.
          return { stdout: '', stderr: 'no container diff', exitCode: 1 };
        }
        return { stdout: opts.containerDiff, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const containerStreamingExecMock = vi.fn().mockResolvedValue({
      stdout: null,
      stderr: null,
      exitCode: Promise.resolve(0),
      kill: vi.fn(),
    });

    let phaseTokenUsage: Record<
      string,
      { inputTokens: number; outputTokens: number; cachedInputTokens?: number; costUsd?: number }
    > | null = {
      agent_initial: { inputTokens: 1000, outputTokens: 500, costUsd: 0.25 },
    };
    const podRepo = {
      getOrThrow: vi.fn(() => ({ phaseTokenUsage })),
      update: vi.fn((_podId: string, changes: { phaseTokenUsage?: typeof phaseTokenUsage }) => {
        if (changes.phaseTokenUsage !== undefined) phaseTokenUsage = changes.phaseTokenUsage;
      }),
    } as unknown as Deps['podRepo'];

    const stub = {} as never;
    const bridge = createSessionBridge({
      podManager,
      podRepo,
      eventBus: { emit: vi.fn(), subscribe: vi.fn() } as unknown as Deps['eventBus'],
      escalationRepo: stub,
      nudgeRepo: stub,
      profileStore,
      containerManagerFactory: {
        get: vi.fn().mockReturnValue({
          start: containerStartMock,
          supportsStreamingExec: true,
          execInContainer: containerExecMock,
          execStreaming: containerStreamingExecMock,
        }),
      } as unknown as Deps['containerManagerFactory'],
      pendingRequestsByPod: new Map(),
      logger,
      worktreeManager,
      providerAttemptRepo: opts.reservePreSubmitReview
        ? ({
            reservePreSubmitReview: opts.reservePreSubmitReview,
          } as unknown as Deps['providerAttemptRepo'])
        : undefined,
    });

    return {
      bridge,
      podId,
      podRepo: podRepo as never,
      containerExecMock,
      containerStreamingExecMock,
      containerStartMock,
      worktreeGetDiffMock,
    };
  }

  it('reviews every section above the UI cap through the actual runner and invalidates packet scope', async () => {
    const actual = await vi.importActual<typeof import('../validation/pre-submit-review.js')>(
      '../validation/pre-submit-review.js',
    );
    const section = (name: string, body: string) =>
      `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -0,0 +1 @@\n+${body}\n`;
    const diff =
      section('early.ts', 'x'.repeat(55_000)) +
      section('controller.ts', 'y'.repeat(55_000)) +
      section('late-custody.ts', 'late validation');
    const executor = vi
      .fn<ReviewerExecutor>()
      .mockResolvedValue({ stdout: '{"status":"pass","reasoning":"Complete","issues":[]}' });
    const f = buildBridgeWithWorktree({ containerDiff: diff, executor, runResult: {} as never });
    mockRunPreSubmitReview.mockImplementation(actual.runPreSubmitReview);
    const result = await f.bridge.runPreSubmitReview(f.podId, {});
    expect(result).toMatchObject({
      status: 'pass',
      filesReviewed: 3,
      linesAdded: 3,
      linesRemoved: 0,
    });
    const diffCommand = f.containerExecMock.mock.calls.find(
      ([, command]) => command[1] === 'diff',
    )?.[1];
    expect(diffCommand).toContain(':(exclude).serena');
    expect(diffCommand).not.toContain(':(exclude)package-lock.json');
    expect(diffCommand).not.toContain(':(exclude)*.lock');
    expect(diffCommand).not.toContain(':(exclude)*.min.js');
    expect(executor.mock.calls[0]?.[0].prompt).toContain('+late validation');
    expect(executor.mock.calls[0]?.[0].prompt).toContain('y'.repeat(55_000));
    const snapshot = vi
      .mocked((f.podRepo as unknown as Deps['podRepo']).update)
      .mock.calls.at(-1)?.[1].preSubmitReview;
    expect(snapshot?.inputHash).toBeTruthy();
    if (!snapshot) throw new Error('Missing review receipt');
    const reserve = vi.fn(() => true);
    const repeated = buildBridgeWithWorktree({
      containerDiff: diff,
      executor,
      cachedVerdict: snapshot,
      reservePreSubmitReview: reserve,
      runResult: {} as never,
    });
    mockRunPreSubmitReview.mockImplementation(actual.runPreSubmitReview);
    expect((await repeated.bridge.runPreSubmitReview(repeated.podId, {})).reusedCache).toBe(true);
    expect(reserve).not.toHaveBeenCalled();
    expect(
      (
        await repeated.bridge.runPreSubmitReview(repeated.podId, {
          plannedSummary: 'Changed review claim',
        })
      ).reusedCache,
    ).not.toBe(true);
    expect(reserve).toHaveBeenCalledTimes(1);
    const changed = buildBridgeWithWorktree({
      containerDiff: diff + section('new-controller.ts', 'changed'),
      executor,
      cachedVerdict: snapshot,
      runResult: {} as never,
    });
    mockRunPreSubmitReview.mockImplementation(actual.runPreSubmitReview);
    expect((await changed.bridge.runPreSubmitReview(changed.podId, {})).filesReviewed).toBe(4);
    expect(executor).toHaveBeenCalledTimes(3);
    const oldReceipt = buildBridgeWithWorktree({
      containerDiff: diff,
      executor,
      cachedVerdict: { ...snapshot, inputHash: undefined },
      runResult: {} as never,
    });
    mockRunPreSubmitReview.mockImplementation(actual.runPreSubmitReview);
    expect((await oldReceipt.bridge.runPreSubmitReview(oldReceipt.podId, {})).reusedCache).not.toBe(
      true,
    );
    expect(executor).toHaveBeenCalledTimes(4);
  });

  it.each([
    'truncated',
    'utf8',
    'overhead',
    'reference',
  ])('rejects %s input before cached pass or paid admission', async (kind) => {
    const diff =
      kind === 'truncated'
        ? `${SAMPLE_DIFF}\n⚠ DIFF TRUNCATED: omitted controller`
        : kind === 'utf8'
          ? `${SAMPLE_DIFF}+${'é'.repeat(500_000)}`
          : SAMPLE_DIFF;
    const executor = vi.fn<ReviewerExecutor>();
    if (kind === 'reference')
      executor.prepare = async () => {
        throw new Error('Reviewer input exceeds the execution bounds');
      };
    const reserve = vi.fn(() => true);
    const f = buildBridgeWithWorktree({
      containerDiff: diff,
      executor,
      reservePreSubmitReview: reserve,
      cachedVerdict: {
        status: 'pass',
        diffHash: hashDiff(diff),
        reasoning: 'Old partial pass',
        issues: [],
        model: 'sonnet',
        checkedAt: 'old',
      },
      runResult: {} as never,
    });
    const result = await f.bridge.runPreSubmitReview(
      f.podId,
      kind === 'overhead' ? { plannedSummary: 'x'.repeat(1_000_000) } : {},
    );
    expect(result).toMatchObject({ status: 'skipped', skipReason: 'incomplete-input' });
    expect(result.reusedCache).not.toBe(true);
    expect(executor).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(mockRunPreSubmitReview).not.toHaveBeenCalled();
  });

  it('uses fallback provider for post-failover pre-submit review', async () => {
    const fallbackCredentials = {
      provider: 'openai' as const,
      authMode: 'api-key' as const,
      apiKey: 'current-bound-key',
    };
    const runResult = {
      status: 'pass' as const,
      reasoning: 'ok',
      issues: [],
      model: 'auto',
      durationMs: 1,
      filesReviewed: 1,
      linesAdded: 1,
      linesRemoved: 0,
    };
    const sourceProfile = {
      name: 'proj',
      modelProvider: 'max' as const,
      defaultRuntime: 'claude' as const,
      defaultModel: 'claude-sonnet-5',
      reviewerModel: 'claude-sonnet-5',
      defaultBranch: 'changed-after-provisioning',
    };
    const effectiveProfile = resolveEffectiveReviewerProfile(
      {
        profileSnapshot: {
          ...sourceProfile,
          modelProvider: 'openai',
          providerAccountId: 'fallback-openai',
          defaultRuntime: 'codex',
          defaultModel: 'gpt-5.6-sol',
          defaultBranch: 'main',
        },
      },
      sourceProfile,
    );
    const { bridge, podId } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      reviewerExecEnv: { OPENAI_API_KEY_FILE: '/run/autopod/openai-api-key' },
      reviewerConfig: {
        profile: effectiveProfile,
        credentials: fallbackCredentials,
      },
      runResult,
    });

    await bridge.runPreSubmitReview(podId, {});

    expect(mockRunPreSubmitReview).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewerProvider: 'openai',
        reviewerModel: 'auto',
        reviewerProviderCredentials: fallbackCredentials,
      }),
      logger,
    );
    expect(effectiveProfile.defaultBranch).toBe('changed-after-provisioning');
    expect(resolveEffectiveReviewerProfile({ profileSnapshot: null }, sourceProfile)).toEqual(
      sourceProfile,
    );
  });

  it('reads the diff from inside the container when one is running', async () => {
    const { bridge, podId, containerExecMock, worktreeGetDiffMock } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      runResult: {
        status: 'pass',
        reasoning: 'looks good',
        issues: [],
        model: 'sonnet',
        diffHash: 'abc',
        durationMs: 42,
      },
    });

    const result = await bridge.runPreSubmitReview(podId, {});

    expect(result.status).toBe('pass');
    // The reviewer was given the container diff, not an empty/stale worktree diff.
    expect(mockRunPreSubmitReview).toHaveBeenCalledWith(
      expect.objectContaining({
        diff: expect.stringContaining('+added'),
      }),
      expect.anything(),
    );
    // In-container exec was invoked.
    const gitDiffCalls = containerExecMock.mock.calls.filter(
      (c: unknown[]) => Array.isArray(c[1]) && (c[1] as string[])[1] === 'diff',
    );
    expect(gitDiffCalls.length).toBeGreaterThan(0);
    // Host worktree was not used as fallback because the container path succeeded.
    expect(worktreeGetDiffMock).not.toHaveBeenCalled();
  });

  it('refuses stale host substitution when the live review source is unavailable', async () => {
    const { bridge, podId, worktreeGetDiffMock } = buildBridgeWithWorktree({
      // Missing live Git output cannot certify the host snapshot as current.
      worktreeDiff: SAMPLE_DIFF,
      runResult: {
        status: 'pass',
        reasoning: 'looks good',
        issues: [],
        model: 'sonnet',
        diffHash: 'abc',
        durationMs: 42,
      },
    });

    await expect(bridge.runPreSubmitReview(podId, {})).rejects.toMatchObject({
      code: 'REVIEW_SOURCE_UNAVAILABLE',
    });
    expect(worktreeGetDiffMock).not.toHaveBeenCalled();
    expect(mockRunPreSubmitReview).not.toHaveBeenCalled();
  });

  it('echoes scope (filesReviewed / linesAdded / linesRemoved) in the response', async () => {
    const { bridge, podId } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      runResult: {
        status: 'pass',
        reasoning: 'ok',
        issues: [],
        model: 'sonnet',
        diffHash: 'h',
        durationMs: 1,
      },
    });

    const result = await bridge.runPreSubmitReview(podId, {});

    expect(result.filesReviewed).toBe(1);
    expect(result.linesAdded).toBe(1);
    expect(result.linesRemoved).toBe(0);
  });

  it('returns a cached pass without re-running the reviewer when the diff metadata matches', async () => {
    // Compute the hash the bridge will derive from the diff so the cache key
    // matches. Use the same hashing the bridge uses (sha256 / first 16 hex chars).
    const { hashDiff } = await import('../validation/pre-submit-review.js');
    const finalizedDiff = SAMPLE_DIFF; // No mode-only sections to strip.
    const expectedHash = hashDiff(finalizedDiff);

    const { bridge, podId, podRepo } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      cachedVerdict: {
        status: 'pass',
        diffHash: expectedHash,
        diffSource: 'container',
        filesReviewed: 1,
        linesAdded: 1,
        linesRemoved: 0,
        containerId: 'container-abc',
        worktreePath: '/tmp/worktree',
        startCommitSha: 'start-sha',
        reasoning: 'cached: looks good',
        issues: [],
        model: 'sonnet',
        checkedAt: '2025-01-01T00:00:00.000Z',
      },
      runResult: {
        // This must NOT be returned — the cache hit short-circuits.
        status: 'pass',
        reasoning: 'should not be visible',
        issues: [],
        model: 'sonnet',
        diffHash: 'fresh',
        durationMs: 1,
      },
    });

    const result = await bridge.runPreSubmitReview(podId, {});

    expect(result.reusedCache).toBe(true);
    expect(result.status).toBe('pass');
    expect(result.reasoning).toBe('cached: looks good');
    expect(result.issues).toEqual([]);
    expect(result.cachedMetadata).toEqual(
      expect.objectContaining({
        diffSource: 'container',
        filesReviewed: 1,
        linesAdded: 1,
        linesRemoved: 0,
        startCommitSha: 'start-sha',
      }),
    );
    expect(mockRunPreSubmitReview).not.toHaveBeenCalled();
    // Cache is not re-written when we just returned from it.
    const update = (podRepo as unknown as { update: ReturnType<typeof vi.fn> }).update;
    expect(update).not.toHaveBeenCalled();
  });

  it('runs a fresh review when a cached failure still matches the diff metadata', async () => {
    const { hashDiff } = await import('../validation/pre-submit-review.js');
    const expectedHash = hashDiff(SAMPLE_DIFF);

    const { bridge, podId, podRepo } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      cachedVerdict: {
        status: 'fail',
        diffHash: expectedHash,
        diffSource: 'container',
        filesReviewed: 1,
        linesAdded: 1,
        linesRemoved: 0,
        containerId: 'container-abc',
        worktreePath: '/tmp/worktree',
        startCommitSha: 'start-sha',
        reasoning: 'cached: missing tests',
        issues: ['src/foo.ts:1: needs a test'],
        model: 'sonnet',
        checkedAt: '2025-01-01T00:00:00.000Z',
      },
      runResult: {
        status: 'pass',
        reasoning: 'fresh pass after fixes',
        issues: [],
        model: 'sonnet',
        diffHash: 'fresh-hash',
        durationMs: 1,
      },
    });

    const result = await bridge.runPreSubmitReview(podId, {});

    expect(result.reusedCache).toBeUndefined();
    expect(result.cachedMetadata).toBeUndefined();
    expect(result.status).toBe('pass');
    expect(result.reasoning).toBe('fresh pass after fixes');
    expect(mockRunPreSubmitReview).toHaveBeenCalledTimes(1);
    const update = (podRepo as unknown as { update: ReturnType<typeof vi.fn> }).update;
    expect(update).toHaveBeenCalledWith(
      podId,
      expect.objectContaining({
        preSubmitReview: expect.objectContaining({
          status: 'pass',
          diffHash: 'fresh-hash',
        }),
      }),
    );
  });

  it('ignores a cached verdict when the diff metadata does not match', async () => {
    const { hashDiff } = await import('../validation/pre-submit-review.js');
    const expectedHash = hashDiff(SAMPLE_DIFF);

    const { bridge, podId } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      cachedVerdict: {
        status: 'pass',
        diffHash: expectedHash,
        diffSource: 'worktree',
        filesReviewed: 99,
        linesAdded: 99,
        linesRemoved: 0,
        containerId: 'old-container',
        worktreePath: '/tmp/worktree',
        startCommitSha: 'start-sha',
        reasoning: 'stale pass',
        issues: [],
        model: 'sonnet',
        checkedAt: '2025-01-01T00:00:00.000Z',
      },
      runResult: {
        status: 'fail',
        reasoning: 'fresh failure',
        issues: ['src/foo.ts:1: still broken'],
        model: 'sonnet',
        diffHash: 'fresh',
        durationMs: 1,
      },
    });

    const result = await bridge.runPreSubmitReview(podId, {});

    expect(result.reusedCache).toBeUndefined();
    expect(result.status).toBe('fail');
    expect(result.reasoning).toBe('fresh failure');
    expect(mockRunPreSubmitReview).toHaveBeenCalledTimes(1);
  });

  it('caches the verdict on the pod via podRepo.update on a fresh review', async () => {
    const { bridge, podId, podRepo } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      runResult: {
        status: 'pass',
        reasoning: 'all good',
        issues: [],
        model: 'sonnet',
        diffHash: 'cached-hash',
        durationMs: 17,
      },
    });

    await bridge.runPreSubmitReview(podId, {});

    const update = (podRepo as unknown as { update: ReturnType<typeof vi.fn> }).update;
    expect(update).toHaveBeenCalledWith(
      podId,
      expect.objectContaining({
        preSubmitReview: expect.objectContaining({
          status: 'pass',
          diffHash: 'cached-hash',
          diffSource: 'container',
          filesReviewed: 1,
          linesAdded: 1,
          linesRemoved: 0,
          containerId: 'container-abc',
          worktreePath: '/tmp/worktree',
          startCommitSha: 'start-sha',
          reasoning: 'all good',
          model: 'sonnet',
        }),
      }),
    );
  });

  it('caps fresh pre-submit reviews without consuming cache hits', async () => {
    const reserve = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    const first = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      reservePreSubmitReview: reserve,
      runResult: {
        status: 'pass',
        reasoning: 'reviewed',
        issues: [],
        model: 'sonnet',
        diffHash: 'first',
        durationMs: 1,
      },
    });
    await first.bridge.runPreSubmitReview(first.podId, {});
    await first.bridge.runPreSubmitReview(first.podId, {});

    const capped = await first.bridge.runPreSubmitReview(first.podId, {});
    expect(capped).toMatchObject({
      status: 'skipped',
      skipReason: 'review_limit_reached',
    });
    expect(mockRunPreSubmitReview).toHaveBeenCalledTimes(2);
    const update = (first.podRepo as unknown as { update: ReturnType<typeof vi.fn> }).update;
    expect(update).toHaveBeenCalledTimes(2);

    const cached = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      cachedVerdict: {
        status: 'pass',
        diffHash: (await import('../validation/pre-submit-review.js')).hashDiff(SAMPLE_DIFF),
        diffSource: 'container',
        filesReviewed: 1,
        linesAdded: 1,
        linesRemoved: 0,
        containerId: 'container-abc',
        worktreePath: '/tmp/worktree',
        startCommitSha: 'start-sha',
        reasoning: 'cached',
        issues: [],
        model: 'sonnet',
        checkedAt: new Date().toISOString(),
      },
      reservePreSubmitReview: reserve,
      runResult: {
        status: 'fail',
        reasoning: 'must not run',
        issues: [],
        model: 'sonnet',
        diffHash: 'unused',
        durationMs: 1,
      },
    });
    expect((await cached.bridge.runPreSubmitReview(cached.podId, {})).reusedCache).toBe(true);

    const noDiff = buildBridgeWithWorktree({
      containerDiff: '',
      reservePreSubmitReview: reserve,
      runResult: {
        status: 'skipped',
        skipReason: 'no-diff',
        reasoning: 'No diff to review.',
        issues: [],
        model: 'sonnet',
        diffHash: '',
        durationMs: 0,
      },
    });
    await noDiff.bridge.runPreSubmitReview(noDiff.podId, {});
    expect(reserve).toHaveBeenCalledTimes(3);
  });

  it('attributes a fresh metered review once while preserving agent usage', async () => {
    const { bridge, podId, podRepo } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      runResult: {
        status: 'pass',
        reasoning: 'all good',
        issues: [],
        model: 'gpt-5',
        diffHash: 'metered-hash',
        durationMs: 17,
        tokenUsage: {
          inputTokens: 20_000,
          cachedInputTokens: 12_000,
          cacheCreationInputTokens: 1_000,
          outputTokens: 800,
          costUsd: 0.0195,
        },
      },
    });

    await bridge.runPreSubmitReview(podId, {});

    const update = (podRepo as unknown as { update: ReturnType<typeof vi.fn> }).update;
    expect(update).toHaveBeenCalledWith(podId, {
      phaseTokenUsage: {
        agent_initial: { inputTokens: 1000, outputTokens: 500, costUsd: 0.25 },
        review: {
          inputTokens: 20_000,
          cachedInputTokens: 12_000,
          cacheCreationInputTokens: 1_000,
          outputTokens: 800,
          costUsd: 0.0195,
        },
      },
    });
  });

  it('does not attribute reviewer usage again when returning a cached verdict', async () => {
    const { hashDiff } = await import('../validation/pre-submit-review.js');
    const expectedHash = hashDiff(SAMPLE_DIFF);
    const { bridge, podId, podRepo } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      cachedVerdict: {
        status: 'pass',
        diffHash: expectedHash,
        diffSource: 'container',
        filesReviewed: 1,
        linesAdded: 1,
        linesRemoved: 0,
        containerId: 'container-abc',
        worktreePath: '/tmp/worktree',
        startCommitSha: 'start-sha',
        reasoning: 'cached pass',
        issues: [],
        model: 'gpt-5',
        checkedAt: '2025-01-01T00:00:00.000Z',
      },
      runResult: {
        status: 'pass',
        reasoning: 'must not run',
        issues: [],
        model: 'gpt-5',
        diffHash: expectedHash,
        durationMs: 1,
        tokenUsage: { inputTokens: 20_000, outputTokens: 800, costUsd: 0.0195 },
      },
    });

    const result = await bridge.runPreSubmitReview(podId, {});

    expect(result.reusedCache).toBe(true);
    expect(mockRunPreSubmitReview).not.toHaveBeenCalled();
    const update = (podRepo as unknown as { update: ReturnType<typeof vi.fn> }).update;
    expect(update).not.toHaveBeenCalled();
  });

  it('passes plannedSummary and plannedDeviations through', async () => {
    const { bridge, podId } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      runResult: {
        status: 'pass',
        reasoning: 'ok',
        issues: [],
        model: 'sonnet',
        diffHash: 'h',
        durationMs: 1,
      },
    });

    await bridge.runPreSubmitReview(podId, {
      plannedSummary: 'hello',
      plannedDeviations: [{ step: 'Step 1', planned: 'A', actual: 'B', reason: 'because' }],
    });

    expect(mockRunPreSubmitReview).toHaveBeenCalledWith(
      expect.objectContaining({
        plannedSummary: 'hello',
        plannedDeviations: [{ step: 'Step 1', planned: 'A', actual: 'B', reason: 'because' }],
      }),
      expect.anything(),
    );
  });

  it('preserves the supplied start fence through the reviewer environment wrapper', async () => {
    const assertCurrent = vi.fn();
    const runResult = {
      status: 'pass',
      reasoning: 'synthetic result',
      issues: [],
      model: 'synthetic-model',
      diffHash: 'synthetic-hash',
      durationMs: 1,
    } satisfies Awaited<ReturnType<typeof runPreSubmitReview>>;
    const f = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      reviewerExecEnv: { SYNTHETIC_FLAG: 'enabled' },
      runResult,
    });
    f.containerStartMock.mockImplementationOnce(
      async (_id: string, options?: Parameters<ContainerManager['start']>[1]) => {
        options?.assertCurrent?.();
      },
    );
    mockRunPreSubmitReview.mockImplementationOnce(async (options) => {
      await options.containerManager?.start('container-abc', { assertCurrent });
      return runResult;
    });
    await f.bridge.runPreSubmitReview(f.podId, {});
    expect(f.containerStartMock).toHaveBeenCalledExactlyOnceWith('container-abc', {
      assertCurrent,
    });
    expect(assertCurrent).toHaveBeenCalledOnce();
  });

  it('passes fresh reviewer exec env into live-container pre-submit review', async () => {
    const reviewerExecEnv = {
      CLAUDE_CODE_OAUTH_TOKEN: 'fresh-token',
      CLAUDE_CONFIG_DIR: '/tmp/autopod/reviewer-claude',
    };
    const runResult = {
      status: 'pass',
      reasoning: 'ok',
      issues: [],
      model: 'sonnet',
      diffHash: 'h',
      durationMs: 1,
    } satisfies Awaited<ReturnType<typeof runPreSubmitReview>>;

    mockRunPreSubmitReview.mockImplementationOnce(async (opts) => {
      await opts.containerManager?.execInContainer(
        'container-abc',
        ['sh', '-c', 'claude -p review'],
        {
          cwd: '/workspace',
          timeout: 90_000,
          env: { EXISTING: 'kept' },
        },
      );
      return runResult;
    });

    const { bridge, podId, containerExecMock } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      reviewerExecEnv,
      runResult,
    });

    await bridge.runPreSubmitReview(podId, {});

    expect(containerExecMock).toHaveBeenCalledWith(
      'container-abc',
      ['sh', '-c', 'claude -p review'],
      expect.objectContaining({
        cwd: '/workspace',
        timeout: 90_000,
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: 'fresh-token',
          CLAUDE_CONFIG_DIR: '/tmp/autopod/reviewer-claude',
          EXISTING: 'kept',
        },
      }),
    );
  });

  it('passes fresh reviewer exec env into streaming pre-submit review', async () => {
    const reviewerExecEnv = {
      CODEX_HOME: '/run/autopod/codex-home',
      OPENAI_API_KEY_FILE: '/run/autopod/openai-api-key',
    };
    const runResult = {
      status: 'pass',
      reasoning: 'ok',
      issues: [],
      model: 'gpt-5',
      diffHash: 'h',
      durationMs: 1,
    } satisfies Awaited<ReturnType<typeof runPreSubmitReview>>;

    mockRunPreSubmitReview.mockImplementationOnce(async (opts) => {
      await opts.containerManager?.execStreaming('container-abc', ['sh', '-c', 'codex exec'], {
        cwd: '/workspace',
        timeout: 300_000,
        env: { EXISTING: 'kept' },
      });
      return runResult;
    });

    const { bridge, podId, containerStreamingExecMock } = buildBridgeWithWorktree({
      containerDiff: SAMPLE_DIFF,
      reviewerExecEnv,
      runResult,
    });

    await bridge.runPreSubmitReview(podId, {});

    expect(containerStreamingExecMock).toHaveBeenCalledWith(
      'container-abc',
      ['sh', '-c', 'codex exec'],
      {
        cwd: '/workspace',
        timeout: 300_000,
        env: {
          CODEX_HOME: '/run/autopod/codex-home',
          OPENAI_API_KEY_FILE: '/run/autopod/openai-api-key',
          EXISTING: 'kept',
        },
      },
    );
  });
});
