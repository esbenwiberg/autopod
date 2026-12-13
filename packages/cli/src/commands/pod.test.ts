vi.mock('../config/launch-store.js', () => ({
  saveLaunchReceipt: vi.fn(() => '/tmp/fixture-launch.json'),
}));

import { createServer } from 'node:http';
import { AutopodError } from '@autopod/shared';
import { Command } from 'commander';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AutopodClient } from '../api/client.js';
import { printRepositoryPreparation, registerPodCommands } from './pod.js';

vi.mock('ora', () => ({
  default: () => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    stop: vi.fn().mockReturnThis(),
  }),
}));

function createMockClient() {
  return {
    listSessions: vi.fn().mockResolvedValue([]),
    getValidationExecutionRecovery: vi.fn().mockResolvedValue({
      generation: 1,
      resultHash: 'a'.repeat(64),
      required: true,
      settled: false,
      allowed: false,
    }),
    reconcileValidationExecution: vi.fn().mockResolvedValue({ generation: 1, settled: true }),
    getCheckpointRecoveries: vi.fn().mockResolvedValue({ operations: [] }),
    recoverCheckpoint: vi
      .fn()
      .mockResolvedValue({ operation: { id: 'selection-1', checked: null } }),
    authorizeValidationRecoveryBudget: vi.fn().mockResolvedValue({ seconds: 900 }),
    getTaskExecution: vi.fn().mockRejectedValue(new Error('Unavailable on older daemon')),
    getTerminationReconciliations: vi.fn().mockResolvedValue({
      pending: [
        {
          runId: 'run-1',
          podId: 'other-bonobo',
          generation: 1,
          cycle: 1,
          resource: { containerId: 'sandbox-id', executionTarget: 'sandbox' },
        },
      ],
      receipts: [],
    }),
    reconcileTermination: vi.fn().mockResolvedValue({ runId: 'run-1' }),
    getSession: vi.fn().mockResolvedValue({
      id: 'abcd1234',
      profileName: 'test',
      task: 'do things',
      status: 'validated',
      model: 'opus',
      runtime: 'claude',
      branch: 'ap/abcd1234',
      containerId: 'ctr1',
      worktreePath: null,
      validationAttempts: 1,
      maxValidationAttempts: 3,
      lastValidationResult: null,
      pendingEscalation: null,
      escalationCount: 0,
      skipValidation: false,
      createdAt: '2024-01-01T00:00:00Z',
      startedAt: '2024-01-01T00:00:01Z',
      completedAt: null,
      updatedAt: '2024-01-01T00:00:01Z',
      userId: 'user1',
      filesChanged: 5,
      linesAdded: 100,
      linesRemoved: 20,
      previewUrl: null,
      readinessReview: null,
    }),
    getSessionEvents: vi.fn().mockResolvedValue([
      {
        type: 'status',
        timestamp: '2026-06-02T08:00:00.000Z',
        message: 'Creating worktree...',
      },
    ]),
    getFirewallDenials: vi.fn().mockResolvedValue([]),
    getSessionLogs: vi.fn().mockResolvedValue('build log output'),
    updateFromBase: vi.fn().mockResolvedValue({ ok: true, action: 'queued_after_abort' }),
    continueProvider: vi.fn().mockResolvedValue({ ok: true, action: 'same-provider' }),
    acceptUnmeasuredUsage: vi.fn().mockResolvedValue({
      receipt: { id: 'receipt-1', providerAttemptOrdinal: 1 },
      continuation: 'queued',
    }),
  } as unknown as AutopodClient;
}

describe('reconcile-termination command', () => {
  async function run(...args: string[]) {
    const client = createMockClient();
    const program = new Command().exitOverride();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'reconcile-termination', 'other-bonobo', ...args]);
    return client;
  }

  it('inspects without performing a backend mutation', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const client = await run('--json');
      expect(client.getTerminationReconciliations).toHaveBeenCalledWith('other-bonobo');
      expect(client.reconcileTermination).not.toHaveBeenCalled();
      expect(JSON.parse(log.mock.calls.map(([chunk]) => String(chunk)).join(''))).toMatchObject({
        pending: [{ runId: 'run-1' }],
      });
    } finally {
      log.mockRestore();
    }
  });

  it('submits exact run and human reason, without starting a worker', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const client = await run('--run', 'run-1', '--reason', 'Verified deletion of sandbox');
      expect(client.reconcileTermination).toHaveBeenCalledWith(
        'other-bonobo',
        'run-1',
        'Verified deletion of sandbox',
      );
      expect(client.getTerminationReconciliations).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join(' ')).toContain('No worker started');
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ['--run', 'run-1'],
    ['--reason', 'Verified deletion of sandbox'],
  ])('requires both mutation flags: %s', async (...args) => {
    await expect(run(...args)).rejects.toThrow('both --run and --reason');
  });
});

describe('accept-unmeasured-usage command', () => {
  async function run(...args: string[]) {
    const client = createMockClient();
    const program = new Command().exitOverride();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'accept-unmeasured-usage', 'positive-urial', ...args]);
    return client;
  }

  it('submits the owner reason and expected attempt, reporting the queued failover', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const client = await run('--reason', 'Refused before any output', '--attempt', '1');
      expect(client.acceptUnmeasuredUsage).toHaveBeenCalledWith('positive-urial', {
        reason: 'Refused before any output',
        attempt: 1,
      });
      const output = log.mock.calls.flat().join(' ');
      expect(output).toContain('provider attempt #1 usage accepted as unmeasured');
      expect(output).toContain('Configured provider failover queued.');
    } finally {
      log.mockRestore();
    }
  });

  it('requires a reason', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(run()).rejects.toThrow(/--reason/);
    } finally {
      stderr.mockRestore();
    }
  });

  it('rejects a non-positive attempt before calling the daemon', async () => {
    let client: AutopodClient | undefined;
    await expect(
      (async () => {
        client = createMockClient();
        const program = new Command().exitOverride();
        registerPodCommands(program, () => client as AutopodClient);
        await program.parseAsync([
          'node',
          'ap',
          'accept-unmeasured-usage',
          'positive-urial',
          '--reason',
          'Refused before any output',
          '--attempt',
          '0',
        ]);
      })(),
    ).rejects.toThrow('--attempt must be a positive integer');
    expect(client?.acceptUnmeasuredUsage).not.toHaveBeenCalled();
  });
});

describe('continue-provider command', () => {
  let program: Command;
  let mockClient: AutopodClient;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.exitOverride();
    mockClient = createMockClient();
    registerPodCommands(program, () => mockClient);
  });

  it('requests explicit profile-primary recovery', async () => {
    (mockClient.continueProvider as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      action: 'primary-provider',
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await program.parseAsync(['node', 'ap', 'continue-provider', 'positive-urial', '--primary']);

    expect(mockClient.continueProvider).toHaveBeenCalledWith('positive-urial', {
      primary: true,
    });
    expect(logSpy).toHaveBeenCalledWith(
      'Pod positive-urial queued on its profile primary provider.',
    );
    logSpy.mockRestore();
  });

  it('preserves paused provider-limit continuation', async () => {
    await program.parseAsync(['node', 'ap', 'continue-provider', 'positive-urial']);

    expect(mockClient.continueProvider).toHaveBeenCalledWith('positive-urial', {
      primary: undefined,
    });
  });
});

it('shows compact evidence omissions through the actual HTTP client and CLI command', async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify([
        {
          id: 'bounded-list',
          profileName: 'profile-uuid',
          profileDisplay: { id: 'profile-uuid', name: 'Works Claude', state: 'active' },
          status: 'complete',
          title: 'Preserved work',
          startedAt: null,
          completedAt: null,
          recordDiagnostics: [{ field: 'task_summary', code: 'size_limit' }],
        },
      ]),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'ls', '--compact', '--limit', '10']);
    const output = log.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Preserved work');
    expect(output).toContain('Works Claude');
    expect(output).not.toContain('profile-uuid');
    expect(output).toContain(
      'bounded-list: Evidence unavailable in this view: task_summary (size_limit)',
    );
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (!request) throw new Error('CLI did not send its list request');
    const url = new URL(request.slice(4), 'http://localhost');
    expect(url.pathname).toBe('/pods');
    expect(url.searchParams.get('compact')).toBe('true');
    expect(url.searchParams.get('limit')).toBe('10');
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('ls command', () => {
  let program: Command;
  let mockClient: AutopodClient;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.exitOverride();
    mockClient = createMockClient();
    registerPodCommands(program, () => mockClient);
  });

  it('shows readable profiles in lists and status while keeping IDs available', async () => {
    const baseline = await mockClient.getSession('abcd1234');
    const pod = {
      ...baseline,
      profileName: 'profile-uuid',
      profileDisplay: { id: 'profile-uuid', name: 'Works Claude', state: 'active' as const },
    };
    vi.mocked(mockClient.getSession).mockResolvedValue(pod);
    vi.mocked(mockClient.listSessions).mockResolvedValue([pod]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await program.parseAsync(['node', 'ap', 'ls']);
      let output = log.mock.calls.flat().join('\n');
      expect(output).toContain('Works Claude');
      expect(output).not.toContain('profile-uuid');
      log.mockClear();
      await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
      output = log.mock.calls.flat().join('\n');
      expect(output).toContain('Works Claude');
      expect(output).toContain('Profile ID:');
      expect(output).toContain('profile-uuid');
    } finally {
      log.mockRestore();
    }
  });

  it('ls since forwards a duration filter as an ISO timestamp', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-08T00:00:00.000Z'));
    try {
      await program.parseAsync(['node', 'ap', 'ls', '--since', '7d']);
      expect(mockClient.listSessions).toHaveBeenCalledWith({
        status: undefined,
        profile: undefined,
        limit: undefined,
        since: '2026-02-01T00:00:00.000Z',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('prints settled worker evidence without treating pending input as completion', async () => {
    const baseline = await mockClient.getSession('abcd1234');
    vi.mocked(mockClient.getSession).mockResolvedValueOnce({
      ...baseline,
      status: 'awaiting_input',
      finalization: {
        generation: 1,
        cycle: 1,
        phase: 'awaiting_human',
        agentSettledAt: '2026-09-07T08:00:00Z',
        pendingDecisionId: 'selection',
        sourcePreservedAt: null,
        result: 'Report collected',
      },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
      const output = log.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain('Agent settled:');
      expect(output).toContain('not verified');
      expect(output).toContain('Human decision remains unanswered');
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    [
      'preserved',
      { sourcePreservedAt: '2026-11-23T08:00:00Z' },
      'Agent failed: provider error',
      '2026-11-23T08:00:00Z',
    ],
    [
      'not preserved',
      { sourcePreservedAt: null },
      'Agent failed: provider error Workspace preservation failed: sync exec failed. Original container c1 retained — it is the only copy of uncommitted work. Next: ap rework abcd1234 retries preservation',
      'NOT saved — original container retained',
    ],
  ] as const)('shows Source saved for an abnormal worker exit (%s, #670)', async (_label, saved, failureReason, expected) => {
    const baseline = await mockClient.getSession('abcd1234');
    vi.mocked(mockClient.getSession).mockResolvedValueOnce({
      ...baseline,
      status: 'failed',
      failureReason,
      finalization: {
        generation: 1,
        cycle: 1,
        phase: 'running',
        agentSettledAt: null,
        pendingDecisionId: null,
        result: null,
        ...saved,
      },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
      const output = log.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain('Source saved:');
      expect(output).toContain(expected);
      if (saved.sourcePreservedAt === null) expect(output).toContain('ap rework abcd1234');
    } finally {
      log.mockRestore();
    }
  });

  it('rejects unsupported status before listing pods', async () => {
    await expect(program.parseAsync(['node', 'ap', 'ls', '--status', 'blocked'])).rejects.toThrow(
      /Unsupported pod status: blocked.*Supported statuses:/,
    );
    expect(mockClient.listSessions).not.toHaveBeenCalled();
  });

  it('rejects malformed ISO since values before listing pods', async () => {
    await expect(program.parseAsync(['node', 'ap', 'ls', '--since', '2026-02-30'])).rejects.toThrow(
      /since must be a duration/,
    );
    expect(mockClient.listSessions).not.toHaveBeenCalled();
  });
});

describe('update-from-base command', () => {
  let program: Command;
  let mockClient: AutopodClient;

  beforeEach(() => {
    vi.clearAllMocks();
    program = new Command();
    program.exitOverride();
    mockClient = createMockClient();
    registerPodCommands(program, () => mockClient);
  });

  it('registers update-from-base <id>', async () => {
    await program.parseAsync(['node', 'ap', 'update-from-base', 'abcd1234']);
    expect(mockClient.updateFromBase).toHaveBeenCalledWith('abcd1234');
  });

  it('resolves short ID before calling updateFromBase', async () => {
    const fullId = 'abcd1234';
    (mockClient.listSessions as ReturnType<typeof vi.fn>).mockResolvedValueOnce([{ id: fullId }]);
    await program.parseAsync(['node', 'ap', 'update-from-base', 'abcd']);
    expect(mockClient.listSessions).toHaveBeenCalled();
    expect(mockClient.updateFromBase).toHaveBeenCalledWith(fullId);
  });

  it('rebased: prints base branch and exits 0', async () => {
    (mockClient.updateFromBase as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      action: 'rebased',
      baseBranch: 'main',
      validation: 'started',
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync(['node', 'ap', 'update-from-base', 'abcd1234']);
    expect(logSpy).toHaveBeenCalledWith('Rebased onto main. Validation restarted.');
    logSpy.mockRestore();
  });

  it('queued_after_abort: prints queued message and exits 0', async () => {
    (mockClient.updateFromBase as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      action: 'queued_after_abort',
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync(['node', 'ap', 'update-from-base', 'abcd1234']);
    expect(logSpy).toHaveBeenCalledWith(
      'Validation is stopping. Update from base will run before the next validation step.',
    );
    logSpy.mockRestore();
  });

  it('already_up_to_date: prints no validation started and exits 0', async () => {
    (mockClient.updateFromBase as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      action: 'already_up_to_date',
      baseBranch: 'main',
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program.parseAsync(['node', 'ap', 'update-from-base', 'abcd1234']);
    expect(logSpy).toHaveBeenCalledWith(
      'Pod abcd1234 already contains latest main. No validation started.',
    );
    logSpy.mockRestore();
  });

  it('INVALID_STATE: AutopodError propagates instead of being swallowed', async () => {
    const daemonError = new AutopodError(
      "Cannot run update-from-base on pod abcd1234 in status 'running'",
      'INVALID_STATE',
      409,
    );
    (mockClient.updateFromBase as ReturnType<typeof vi.fn>).mockRejectedValueOnce(daemonError);
    await expect(program.parseAsync(['node', 'ap', 'update-from-base', 'abcd1234'])).rejects.toBe(
      daemonError,
    );
  });

  it('conflict: prints all conflicted files and exits 1', async () => {
    (mockClient.updateFromBase as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      action: 'conflict',
      baseBranch: 'main',
      conflicts: ['packages/foo/package.json', 'pnpm-lock.yaml'],
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    try {
      await program.parseAsync(['node', 'ap', 'update-from-base', 'abcd1234']);
    } catch {
      // process.exit throws in tests
    }
    expect(logSpy).toHaveBeenCalledWith('Rebase conflict while updating from main:');
    expect(logSpy).toHaveBeenCalledWith('  packages/foo/package.json');
    expect(logSpy).toHaveBeenCalledWith('  pnpm-lock.yaml');
    expect(exitSpy).toHaveBeenCalledWith(1);
    logSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('prints non-follow logs from persisted events', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await program.parseAsync(['node', 'ap', 'logs', 'abcd1234']);

    expect(mockClient.getSessionEvents).toHaveBeenCalledWith('abcd1234');
    expect(mockClient.getFirewallDenials).toHaveBeenCalledWith('abcd1234');
    expect(mockClient.getSessionLogs).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.map((call) => call.join(' ')).join('\n')).toContain(
      'Creating worktree...',
    );
    logSpy.mockRestore();
  });

  it('prints non-follow firewall denials from persisted events', async () => {
    (mockClient.getSessionEvents as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    (mockClient.getFirewallDenials as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      {
        eventId: 283824,
        timestamp: '2026-06-08T07:32:18.686Z',
        sni: 'oraios-software.de',
        src: '172.19.0.2',
      },
    ]);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await program.parseAsync(['node', 'ap', 'logs', 'abcd1234']);

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('[firewall denied]');
    expect(output).toContain('oraios-software.de from 172.19.0.2');
    logSpy.mockRestore();
  });

  it('prints compact readiness when present', async () => {
    (mockClient.getSession as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'abcd1234',
      profileName: 'test',
      task: 'do things',
      status: 'validated',
      model: 'opus',
      runtime: 'claude',
      branch: 'ap/abcd1234',
      containerId: 'ctr1',
      worktreePath: null,
      validationAttempts: 1,
      maxValidationAttempts: 3,
      lastValidationResult: null,
      pendingEscalation: null,
      escalationCount: 0,
      skipValidation: false,
      createdAt: '2024-01-01T00:00:00Z',
      startedAt: '2024-01-01T00:00:01Z',
      completedAt: null,
      updatedAt: '2024-01-01T00:00:01Z',
      userId: 'user1',
      filesChanged: 5,
      linesAdded: 100,
      linesRemoved: 20,
      previewUrl: null,
      readinessReview: {
        status: 'needs_review',
        summary: '2 findings before approval',
        computedAt: '2026-06-07T12:00:00.000Z',
        scope: 'pod',
        areas: [],
        findings: [
          {
            id: 'network-denied-egress',
            area: 'network',
            severity: 'warning',
            title: 'Denied egress observed',
            detail: 'Operator should inspect network events.',
            sourceRefs: [{ kind: 'event', label: 'Network events' }],
          },
        ],
      },
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Readiness: needs_review - 2 findings before approval');
    expect(output).not.toContain('Denied egress observed');
    expect(output).not.toContain('Operator should inspect network events.');
    logSpy.mockRestore();
  });

  it('prints task-wide counts and partial cost without treating attempts as delivered PRs', async () => {
    vi.mocked(mockClient.getTaskExecution).mockResolvedValueOnce({
      taskId: 'logical-root',
      executionId: 'fix-execution',
      rootPodId: 'original',
      podCount: 2,
      agentRunCount: 3,
      failedRunCount: 1,
      transientFailureCount: 0,
      providerAttemptCount: 4,
      validationExecutionCount: 5,
      tokenBudget: 100,
      recordedInputTokens: 90,
      recordedOutputTokens: 10,
      recordedCostUsd: 1.25,
      infrastructureCostUsd: null,
      telemetry: 'partial',
      diagnostics: ['Infrastructure cost unavailable'],
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
      const output = log.mock.calls.map((call) => call.join(' ')).join('\n');
      expect(output).toContain('logical-root (2 pods)');
      expect(output).toContain('3 recorded agent runs, 4 provider attempts, 5 validations');
      expect(output).toContain('100/100');
      expect(output).toContain('$1.2500 (partial telemetry)');
      expect(output).toContain('Infrastructure cost unavailable');
      expect(output).not.toContain('4 delivered');
    } finally {
      log.mockRestore();
    }
  });

  it('prints readiness pending when missing', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);

    const output = logSpy.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Readiness: pending/unavailable');
    logSpy.mockRestore();
  });
});

it.each([
  true,
  false,
])('status command renders HTTP delivery accounting and reused evidence (disposition available: %s)', async (hasDisposition) => {
  const pod = await createMockClient().getSession('abcd1234');
  const evidence = {
    receiptId: 'local-receipt',
    originalExecutedAt: '2026-09-07T10:00:00Z',
    originalDurationMs: 1200,
  };
  const task = {
    taskId: 'logical-root',
    executionId: 'execution-fixture',
    podCount: 2,
    agentRunCount: 3,
    providerAttemptCount: 4,
    validationExecutionCount: 5,
    ...(hasDisposition
      ? {
          recordedInputTokens: 1850000,
          recordedOutputTokens: 38511,
          recordedTotalTokens: 1888511,
          recordedCachedInputTokens: 1804032,
          budgetCountedTokens: 264883,
          tokenBudget: 2000000,
        }
      : { recordedInputTokens: 90, recordedOutputTokens: 10, tokenBudget: 100 }),
    budgetCheck: {
      status: 'unavailable',
      reason: 'Task token accounting incomplete; reconcile prior execution telemetry.',
    },
    recordedCostUsd: 1.25,
    costEvidence: {
      basis: 'stored_subtotal',
      billingVerified: false,
      knownEstimatedCostUsd: 0.5,
      unavailablePhaseCount: 1,
      conflictingPodCount: 1,
      omittedDiagnosticCount: 2,
      diagnostics: [
        {
          podId: 'root',
          code: 'PHASE_COST_CONFLICT',
          message: 'Stored phase costs conflict; no proportional allocation applied.',
        },
      ],
    },
    telemetry: 'partial',
    ...(hasDisposition
      ? {
          merge: {
            closedPrCount: 1,
            prCount: 3,
            requestCount: 3,
            mergedPrCount: 1,
            mergedWithoutRecordedRequestCount: 1,
            unresolvedPrCount: 1,
            scope: 'source-bound-journal-only',
            basis: 'last-recorded',
            liveVerified: false,
          },
        }
      : {}),
    diagnostics: [
      'Infrastructure cost unavailable',
      '1 deleted pod record retains task accounting and execution evidence.',
      '1 unsettled worker run blocks another task run; live execution state unverified.',
      'Oldest unsettled run recorded local container original-container; this reference does not prove process termination or a unique remote instance.',
    ],
    delivery: {
      intentCount: 2,
      receiptCount: 1,
      unresolvedCount: 1,
      scope: 'durable-receipts-only',
      ...(hasDisposition
        ? {
            disposition: {
              openCount: 0,
              mergedCount: 1,
              closedCount: 0,
              unavailableCount: 0,
              basis: 'last-recorded',
              liveVerified: false,
            },
          }
        : {}),
    },
  };
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? '');
    expect(req.method).toBe('GET');
    expect(req.headers.authorization).toBe('Bearer local-fixture-only');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/pods/abcd1234/task-execution') res.end(JSON.stringify(task));
    else if (req.url === '/pods/abcd1234')
      res.end(
        JSON.stringify({
          ...pod,
          status: 'failed',
          failureReason:
            'Codex execution termination is unverified; retain completion and source before another execution.',
          lastValidationResult: {
            overall: 'pass',
            attempt: 1,
            test: { reusedEvidence: evidence },
          },
        }),
      );
    else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    const command = () => {
      const program = new Command();
      registerPodCommands(program, () => client);
      return program;
    };
    await command().parseAsync(['node', 'ap', 'status', 'abcd1234']);
    const output = log.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Stored task cost subtotal:');
    expect(output).toContain(
      '1 deleted pod record retains task accounting and execution evidence.',
    );
    expect(output).toContain(
      '1 unsettled worker run blocks another task run; live execution state unverified.',
    );
    expect(output).toContain('Oldest unsettled run recorded local container original-container');
    expect(output).toContain(
      'Codex execution termination is unverified; retain completion and source before another execution.',
    );
    expect(output).toContain('Billing unverified');
    expect(output).toContain(
      'Known estimates: $0.5000; 1 identified phases with unavailable cost; 1 pods with conflicting attribution',
    );
    expect(output).toContain('Stored phase costs conflict; no proportional allocation applied.');
    expect(output).toContain('2 additional cost diagnostics omitted.');
    expect(output).toContain('1 confirmed, 1 unresolved of 2 intents');
    expect(output).toContain('historical URLs excluded');
    expect(output).toContain(
      hasDisposition
        ? 'Last recorded PR status: 0 open · 1 merged · 0 closed · 0 unavailable'
        : 'PR disposition observations unavailable.',
    );
    expect(output).toContain(
      hasDisposition
        ? 'Source-bound merges: 1 merged PRs · 3 recorded requests · 1 unresolved of 3 PRs'
        : 'Source-bound merge evidence unavailable.',
    );
    if (hasDisposition)
      expect(output).toContain(
        '1 merged PRs observed with no recorded request; merge actor is not inferred.',
      );
    if (hasDisposition) expect(output).toContain('Last recorded closed PRs: 1');
    expect(output).toContain('Current provider status unverified.');
    expect(output).toContain(
      hasDisposition
        ? 'Task tokens: 264883/2000000 budget-counted tokens used; 1888511 recorded incl. 1804032 cache reads at 0.1x'
        : 'Task tokens: 100/100 tokens used',
    );
    expect(output).toContain(
      'Task token accounting incomplete; reconcile prior execution telemetry.',
    );
    expect(output).toContain(
      'test: reused receipt local-receipt; originally executed 2026-09-07T10:00:00Z (1200 ms)',
    );
    log.mockClear();
    await command().parseAsync(['node', 'ap', 'status', 'abcd1234', '--json']);
    const structured = JSON.parse(stdout.mock.calls.map((call) => String(call[0])).join(''));
    expect(structured.taskExecution.costEvidence).toEqual(task.costEvidence);
    expect(structured.taskExecution.delivery).toEqual(task.delivery);
    expect(structured.taskExecution.merge).toEqual(task.merge);
    expect(paths).toEqual([
      '/pods/abcd1234',
      '/pods/abcd1234/task-execution',
      '/pods/abcd1234',
      '/pods/abcd1234/task-execution',
    ]);
  } finally {
    log.mockRestore();
    stdout.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  'validation',
  'sandbox_startup',
  'codex_interruption',
  'worker',
] as const)('drives %s retry inspection, idempotent authorization and separate Resume through the real HTTP client', async (stage) => {
  const calls: Array<{ path: string; method: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    calls.push({ path: request.url ?? '', method: request.method ?? '', body });
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify(
        request.url?.includes('retry-state')
          ? {
              taskId: 'task',
              stage,
              executedCount: 3,
              admissionCount: 4,
              backoffsMs: [0, 0],
              transientRetryCount: 2,
              measuredDurationMs: 15,
              interruptedCount: 1,
              latest: { outcome: 'unknown', providerRetryNotBefore: '2026-09-09T12:00:00.000Z' },
              authorizations: [],
              telemetry: 'partial',
            }
          : request.url?.endsWith('retry-authorizations')
            ? { id: 'grant', ...JSON.parse(body) }
            : request.url?.endsWith('resume')
              ? { ok: true, action: 'revalidate' }
              : { id: 'abcd1234' },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'fixture-token',
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const run = async (args: string[]) => {
    const program = new Command();
    program.exitOverride();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', ...args]);
  };
  try {
    await run(['retry-state', 'abcd1234', '--stage', stage]);
    expect(
      calls.some(
        (call) =>
          call.path ===
          `/pods/abcd1234/retry-state${stage === 'validation' ? '' : `?stage=${stage}`}`,
      ),
    ).toBe(true);
    expect(output.mock.calls.flat().join('\n')).toContain('3 executed / 4 admitted');
    if (stage === 'worker') {
      expect(output.mock.calls.flat().join('\n')).toContain('2/2 transient retry admissions');
      expect(output.mock.calls.flat().join('\n')).toContain('unknown causes');
      expect(output.mock.calls.flat().join('\n')).toContain(
        'Provider retry not before: 2026-09-09T12:00:00.000Z',
      );
    }
    await run([
      'authorize-retry',
      '--stage',
      stage,
      'abcd1234',
      '--reason',
      'External condition verified',
      '--request-key',
      'stable-key',
    ]);
    await run([
      'authorize-retry',
      '--stage',
      stage,
      'abcd1234',
      '--reason',
      'External condition verified',
      '--request-key',
      'stable-key',
    ]);
    expect(calls.filter((call) => call.path.endsWith('resume'))).toHaveLength(0);
    const decisions = calls.filter((call) => call.path.endsWith('retry-authorizations'));
    expect(decisions).toHaveLength(2);
    expect(decisions[0]?.body).toBe(decisions[1]?.body);
    expect(JSON.parse(decisions[0]?.body ?? '{}')).toEqual({
      requestKey: 'stable-key',
      reason: 'External condition verified',
      ...(stage === 'validation' ? {} : { stage }),
    });
    await run([stage === 'worker' ? 'rework' : 'resume', 'abcd1234']);
    expect(
      calls.filter((call) => call.path.endsWith(stage === 'worker' ? 'validate' : 'resume')),
    ).toHaveLength(1);
    if (stage === 'worker')
      expect(calls.filter((call) => call.path.endsWith('resume'))).toHaveLength(0);
    expect(output.mock.calls.flat().join('\n')).toContain('Inspect status and retry-state');
  } finally {
    output.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('sends the same explicit rerun decision through the actual CLI HTTP client and prints dispatch evidence', async () => {
  const requests: unknown[] = [];
  let createdBranch = 'autopod/rerun-id';
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    expect(request.headers.authorization).toBe('Bearer local-fixture-only');
    if (request.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.end(JSON.stringify({ id: 'rerun-id', status: 'queued', branch: createdBranch }));
    } else if (request.url?.endsWith('/configuration'))
      response.end(JSON.stringify({ work: { branch: 'feature/requested' } }));
    else if (request.url?.endsWith('rerun-template'))
      response.end(
        JSON.stringify({
          repositoryId: 'repo',
          profileId: 'profile',
          task: 'Exact original task',
          source: { podId: 'abcd1234', digest: 'a'.repeat(64), configuration: 'original' },
        }),
      );
    else if (request.url?.endsWith('dispatch-preflight'))
      response.end(
        JSON.stringify({
          latest: {
            status: 'review_required',
            repository: 'host/repo',
            baseBranch: 'main',
            baseCommitSha: 'a'.repeat(40),
            executionId: 'execution',
            checkedAt: 'today',
            conflicts: [
              {
                podId: 'other',
                status: 'paused',
                evidence: 'dispatch_receipt',
                assessment: { classification: 'stale', reasons: ['no source changes'] },
              },
            ],
            rerun: null,
          },
        }),
      );
    else response.end(JSON.stringify({ id: 'abcd1234' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const command = () => {
    const program = new Command();
    registerPodCommands(program, () => client);
    return program;
  };
  try {
    for (let i = 0; i < 2; i++)
      await command().parseAsync([
        'node',
        'ap',
        'rerun',
        'abcd1234',
        '--reason',
        'Reviewed independent repeat',
        '--request-key',
        'same-key',
      ]);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).toMatchObject({
      requestId: 'same-key',
      work: {
        intentionalRerun: {
          ofPodId: 'abcd1234',
          reason: 'Reviewed independent repeat',
          requestKey: 'same-key',
        },
      },
    });
    const fallback =
      "Requested branch 'feature/requested' is in use by another unfinished pod (or is the base branch); the rerun uses 'autopod/rerun-id'.";
    expect(log.mock.calls.flat()).toContain(fallback);
    log.mockClear();
    createdBranch = 'feature/requested';
    await command().parseAsync([
      'node',
      'ap',
      'rerun',
      'abcd1234',
      '--reason',
      'Reviewed independent repeat',
      '--request-key',
      'other-key',
    ]);
    expect(log.mock.calls.flat().join('\n')).toContain('on branch feature/requested');
    expect(log.mock.calls.flat().join('\n')).not.toContain('Requested branch');
    await command().parseAsync(['node', 'ap', 'dispatch-preflight', 'abcd1234']);
    expect(log.mock.calls.flat().join('\n')).toContain('review_required: host/repo main');
    expect(log.mock.calls.flat().join('\n')).toContain(
      'other: paused (dispatch_receipt) — stale: no source changes',
    );
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  undefined,
  'reviewer',
  'api',
  'legacy-api',
  'host',
] as const)('reads subject=%s provenance through the real HTTP client with legacy and reviewer identity', async (subject) => {
  const server = createServer((request, response) => {
    expect(request.method).toBe('GET');
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify(
        request.url?.endsWith('execution-provenance?schemaVersion=2')
          ? {
              latest: {
                status: 'blocked',
                purpose: subject ? 'review' : 'validation',
                subject: subject ? 'reviewer' : undefined,
                providerId:
                  subject && subject !== 'legacy-api' && subject !== 'host' ? 'anthropic' : null,
                providerAccountId:
                  subject && subject !== 'legacy-api' && subject !== 'host'
                    ? 'review-account'
                    : null,
                checkedAt: 'today',
                executionId: 'execution',
                generation: 1,
                runtime:
                  subject === 'api' || subject === 'legacy-api'
                    ? null
                    : subject === 'host'
                      ? 'claude'
                      : 'codex',
                ...(subject === 'api' || subject === 'legacy-api'
                  ? { version: 2, surface: 'provider-api', dispatchModel: 'resolved-model' }
                  : {}),
                model: 'fixture',
                ...(subject === 'host'
                  ? {
                      version: 2,
                      surface: 'host-cli',
                      dispatchModel: 'fixture',
                      cliPath: '/fixture/claude',
                    }
                  : {}),
                cliVersion: '0.144.4',
                release: { commitSha: null },
                imageDigest: null,
                contractHash: 'a'.repeat(64),
                validationImplementationHash: null,
                capabilities: { memoryLimitBytes: null, cpuLimit: null },
                commands: {
                  requirements: [
                    { source: 'fact:compile', executable: 'dotnet', available: false },
                  ],
                },
                diagnostics: [
                  {
                    code:
                      subject === 'legacy-api'
                        ? 'REVIEWER_LEGACY_API_DISPATCH_PREFLIGHT'
                        : 'PREFLIGHT_COMMAND_UNAVAILABLE',
                    detail:
                      subject === 'legacy-api'
                        ? 'Legacy daemon API-key client prepared; provider and account unverified.'
                        : 'Required launcher is missing',
                  },
                ],
              },
            }
          : { id: 'abcd1234' },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'fixture-token',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'execution-provenance', 'abcd1234']);
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain(`${subject ? 'review' : 'validation'} preflight blocked`);
    expect(output).toContain(
      subject === 'api' || subject === 'legacy-api'
        ? 'Reviewer: Provider API'
        : subject === 'host'
          ? 'Reviewer: Host claude CLI 0.144.4'
          : `${subject ? 'Reviewer' : 'Configured worker'}: codex CLI 0.144.4`,
    );
    expect(output).toContain(
      subject && subject !== 'legacy-api' && subject !== 'host'
        ? 'Provider anthropic; account review-account'
        : 'Provider unverified; account not recorded',
    );
    expect(output).toContain('Memory unverified bytes; CPU unverified');
    expect(output).toContain(
      `Daemon unverified; image ${subject === 'api' || subject === 'legacy-api' || subject === 'host' ? 'not applicable' : 'unverified'}`,
    );
    if (subject === 'api' || subject === 'legacy-api') {
      expect(output).toContain('dispatch model resolved-model');
      expect(output).not.toContain('CLI');
    }
    if (subject === 'legacy-api')
      expect(output).toContain(
        'Legacy daemon API-key client prepared; provider and account unverified.',
      );
    expect(output).toContain('dotnet missing');
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  'Branch preservation',
  'Approval delivery',
  'Source reconciliation',
])('does not report approval when %s fails over HTTP and permits explicit retry', async (failure) => {
  const pod = await createMockClient().getSession('abcd1234');
  let attempts = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST' && req.url === '/pods/abcd1234/approve') {
      attempts++;
      if (attempts === 1) {
        res.statusCode = failure === 'Source reconciliation' ? 409 : 502;
        res.end(
          JSON.stringify({
            error:
              failure === 'Source reconciliation'
                ? 'DELIVERY_RECONCILIATION_REQUIRED'
                : failure === 'Branch preservation'
                  ? 'BRANCH_PRESERVATION_FAILED'
                  : 'APPROVAL_DELIVERY_FAILED',
            message: `${failure} failed. Original resources retained; repair remote access and retry approval.`,
          }),
        );
      } else res.end(JSON.stringify({ ok: true }));
    } else if (req.method === 'GET' && req.url === '/pods/abcd1234') res.end(JSON.stringify(pod));
    else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture address');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const command = () => {
    const program = new Command();
    registerPodCommands(program, () => client);
    return program;
  };
  try {
    await expect(command().parseAsync(['node', 'ap', 'approve', 'abcd1234'])).rejects.toThrow(
      'retry approval',
    );
    expect(log.mock.calls.flat().join(' ')).not.toContain('approved.');
    await command().parseAsync(['node', 'ap', 'approve', 'abcd1234']);
    expect(log.mock.calls.flat().join(' ')).toContain('Pod abcd1234 approved.');
    expect(attempts).toBe(2);
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each([
  200, 404,
])('PR-only publication uses only its dedicated endpoint, status=%s', async (status) => {
  const requests: string[] = [];
  const pod = await createMockClient().getSession('abcd1234');
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/pods/abcd1234') {
      res.end(JSON.stringify(pod));
      return;
    }
    requests.push(req.url ?? '');
    res.statusCode = status;
    res.end(
      JSON.stringify(
        status === 200
          ? { ok: true }
          : { error: 'NOT_FOUND', message: 'Publication-only endpoint unavailable' },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture address');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const program = new Command().exitOverride();
  registerPodCommands(program, () => client);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const request = program.parseAsync([
      'node',
      'ap',
      'approve',
      'abcd1234',
      '--publish-only',
      '--reason',
      'Publish checked source for PR review only',
    ]);
    if (status === 200) await request;
    else await expect(request).rejects.toThrow('unavailable');
    expect(requests).toEqual(['/pods/abcd1234/publish-pr']);
    expect(log.mock.calls.flat().join(' ')).not.toContain('Pod abcd1234 approved.');
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
it.each([
  { flags: ['--all-validated'] },
  { flags: ['--squash'] },
  { flags: [] },
])('rejects ambiguous or unreasoned PR-only approval: $flags', async ({ flags }) => {
  const getClient = vi.fn(createMockClient);
  const program = new Command().exitOverride();
  registerPodCommands(program, getClient);
  const args = ['node', 'ap', 'approve', 'abcd1234', '--publish-only', ...flags];
  if (flags.length) args.push('--reason', 'Approve only this source publication');
  await expect(program.parseAsync(args)).rejects.toThrow('--publish-only requires');
  expect(getClient).not.toHaveBeenCalled();
});

it('shows a queued Docker capacity wait and its reason in status, not as a fatal failure', async () => {
  const client = createMockClient();
  const pod = await client.getSession('abcd1234');
  const retryNotBefore = '2026-11-23T10:00:30.000Z';
  vi.mocked(client.getSession).mockResolvedValue({
    ...pod,
    status: 'queued',
    failureReason: null,
    infrastructureFailure: {
      source: 'execution-capacity',
      code: 'EXECUTION_CAPACITY_UNVERIFIED',
      probe: {
        kind: 'error',
        message: 'engine busy',
        durationMs: 15,
        at: '2026-11-23T10:00:00.000Z',
      },
      diagnostics: 'Docker did not report its capacity',
      attemptCount: 1,
      recoveryDisposition: 'automatic_retry_scheduled',
      occurredAt: '2026-11-23T10:00:00.000Z',
      retryNotBefore,
    },
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
    const text = output.mock.calls.flat().join('\n');
    expect(text).toContain(`Waiting for Docker host capacity check — retry 1 at ${retryNotBefore}`);
    expect(text).toContain('last check failed after 15 ms: engine busy');
    expect(text).not.toContain('Failure:');
  } finally {
    output.mockRestore();
  }
});

it('shows a queued subnet wait separately from the Docker host-size check', async () => {
  const client = createMockClient();
  const pod = await client.getSession('abcd1234');
  const retryNotBefore = '2026-11-23T10:00:30.000Z';
  vi.mocked(client.getSession).mockResolvedValue({
    ...pod,
    status: 'queued',
    lifecycleGeneration: 1,
    failureReason: null,
    infrastructureFailure: {
      source: 'docker-network',
      code: 'HOST_NETWORK_CAPACITY',
      lifecycleGeneration: 1,
      isRecovery: false,
      bareRepoPath: null,
      attemptCount: 1,
      probe: null,
      recoveryDisposition: 'automatic_retry_scheduled',
      occurredAt: '2026-11-23T10:00:00.000Z',
      retryNotBefore,
    },
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
    const text = output.mock.calls.flat().join('\n');
    expect(text).toContain(
      `Waiting for a free Docker subnet (HOST_NETWORK_CAPACITY) — retry 1 at ${retryNotBefore}`,
    );
    expect(text).not.toContain('Waiting for Docker host capacity check');
    expect(text).not.toContain('Failure:');
  } finally {
    output.mockRestore();
  }
});

it('shows the unavailable-review reason through real status HTTP and preserves findings in JSON', async () => {
  const reason =
    'Review failed: Foundry tool review unavailable on the selected provider binding; reconcile it before retry.';
  const pod = {
    ...(await createMockClient().getSession('abcd1234')),
    status: 'review_required',
    lastValidationResult: {
      overall: 'fail',
      attempt: 2,
      reviewSkipKind: 'review-failed',
      reviewSkipReason: reason,
      taskReview: { status: 'fail', reasoning: reason, issues: ['Retained original finding'] },
    },
  };
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && request.url === '/pods/abcd1234')
      response.end(JSON.stringify(pod));
    else {
      response.statusCode = 404;
      response.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    const command = () => {
      const program = new Command();
      registerPodCommands(program, () => client);
      return program;
    };
    await command().parseAsync(['node', 'ap', 'status', 'abcd1234']);
    expect(output.mock.calls.flat().join('\n')).toContain(reason);
    output.mockClear();
    await command().parseAsync(['node', 'ap', 'status', 'abcd1234', '--json']);
    const json = JSON.parse(stdout.mock.calls.map(([chunk]) => String(chunk)).join(''));
    expect(json.lastValidationResult.taskReview.issues).toEqual(['Retained original finding']);
    expect(json.lastValidationResult.reviewSkipKind).toBe('review-failed');
    expect(requests.every((request) => request.startsWith('GET '))).toBe(true);
  } finally {
    output.mockRestore();
    stdout.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('handoff evidence distinguishes recorded checks from the charged attempt budget', async () => {
  const client = createMockClient();
  const pod = await client.getSession('abcd1234');
  vi.mocked(client.getSession).mockResolvedValue({
    ...pod,
    status: 'review_required',
    validationAttempts: 0,
    maxValidationAttempts: 3,
    lastValidationResult: {
      podId: pod.id,
      attempt: 1,
      timestamp: '2026-12-07T12:00:00Z',
      executionDispatchId: 'dispatch-1',
      duration: 100,
      overall: 'fail',
      smoke: {
        status: 'pass',
        build: { status: 'pass', duration: 10, output: '' },
        health: { status: 'skip', duration: 0, url: '', responseCode: null },
        pages: [],
      },
      taskReview: null,
      infrastructureFailure: {
        phase: 'facts',
        factOperation: 'artifact-hash',
        code: 'EXEC_EXIT_UNVERIFIED',
        retryable: false,
        message: 'Unknown exit',
      },
    },
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
    const text = output.mock.calls.flat().join('\n');
    expect(text).toContain('Validation budget used: 0/3');
    expect(text).toContain('attempt 1');
    expect(text).toContain('dispatch-1');
    expect(text).toContain('Facts artifact hashing');
    expect(text).toContain('exit unverified');
  } finally {
    output.mockRestore();
  }
});

it('prioritizes the current source park over the prior reviewer operation in status', async () => {
  const client = createMockClient();
  const pod = await client.getSession('abcd1234');
  vi.mocked(client.getSession).mockResolvedValue({
    ...pod,
    status: 'review_required',
    failureReason: 'Workspace source not verified before admission. Checks not started.',
    lastValidationResult: {
      podId: pod.id,
      attempt: 1,
      timestamp: '2026-12-02T12:00:00Z',
      duration: 1,
      overall: 'fail',
      smoke: {
        status: 'pass',
        build: { status: 'pass', duration: 1, output: '' },
        health: { status: 'skip', duration: 0, url: '', responseCode: null },
        pages: [],
      },
      taskReview: null,
      test: { status: 'pass', duration: 1 },
      reviewSkipKind: 'review-failed',
      reviewSkipReason: 'Old reviewer failure',
      operationDiagnostic: {
        version: 1,
        operation: 'reviewer_allocate',
        podId: pod.id,
        generation: pod.lifecycleGeneration,
        reviewerRunId: 'old-reviewer-run',
        modelDispatch: 'not_attempted_proven',
        allocation: 'attempted',
        stage: 'sandbox allocation',
      },
    },
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
    const text = output.mock.calls.flat().join('\n');
    expect(text).toContain('Last attempt evidence: Reviewer allocation failed');
    expect(text.indexOf('Workspace source not verified')).toBeLessThan(
      text.indexOf('old-reviewer-run'),
    );
    expect(text).not.toContain('ap authorize-retry');
  } finally {
    output.mockRestore();
  }
});

it('propagates an HTTP Resume termination conflict without printing accepted execution', async () => {
  const message =
    'A worker in this logical task has unverified process termination. Retain its source and resources; reconcile termination before Resume, Rework, validation or delivery.';
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    res.statusCode = 409;
    res.end(JSON.stringify({ error: message, code: 'TASK_EXECUTION_TERMINATION_UNVERIFIED' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await expect(program.parseAsync(['node', 'ap', 'resume', 'abcd1234'])).rejects.toMatchObject({
      message,
      statusCode: 409,
    });
    expect(requests).toEqual(['POST /pods/abcd1234/resume']);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  'resume',
  'rework',
] as const)('propagates an HTTP %s cleanup conflict without printing accepted execution', async (action) => {
  const message =
    'Pod deletion cleanup ownership is unresolved. Retain its resources and reconcile the saved cleanup attempt before retrying or starting work.';
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    res.statusCode = 409;
    res.end(JSON.stringify({ error: 'POD_DELETE_CLEANUP_UNVERIFIED', message }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await expect(program.parseAsync(['node', 'ap', action, 'abcd1234'])).rejects.toMatchObject({
      message,
      statusCode: 409,
    });
    expect(requests).toEqual([
      `POST /pods/abcd1234/${action === 'resume' ? 'resume' : 'validate'}`,
    ]);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('cost reads a deleted exact ID without requiring a live-list lookup and preserves JSON evidence', async () => {
  const payload = {
    podId: 'deleted-root',
    model: null,
    totalCostUsd: 2,
    inputTokens: 90,
    outputTokens: 10,
    segments: [{ label: 'Unattributed', costUsd: 2, attribution: 'unattributed' }],
    costEvidence: {
      diagnostics: [
        {
          podId: 'deleted-root',
          code: 'RETAINED_DELETED_POD',
          message: 'Deleted pod retained in recorded cost totals.',
        },
      ],
      omittedDiagnosticCount: 0,
    },
    taskExecution: {
      taskId: 'original-task',
      podCount: 2,
      recordedCostUsd: 3,
      diagnostics: ['2 deleted pod records retain task accounting and execution evidence.'],
    },
  };
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url ?? '');
    expect(req.method).toBe('GET');
    expect(req.headers.authorization).toBe('Bearer local-fixture-only');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/pods/deleted-root/cost') res.end(JSON.stringify(payload));
    else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    const command = () => {
      const program = new Command();
      registerPodCommands(program, () => client);
      return program;
    };
    await command().parseAsync(['node', 'ap', 'cost', 'deleted-root']);
    const output = log.mock.calls.map((call) => call.join(' ')).join('\n');
    expect(output).toContain('Pod deleted-root stored cost subtotal: $2.0000');
    expect(output).toContain('Recorded tokens: 100');
    expect(output).toContain('Deleted pod retained in recorded cost totals.');
    expect(output).toContain('Logical task: original-task (2 pods)');
    expect(output).toContain('Stored task cost subtotal: $3.0000');
    expect(output).toContain(
      '2 deleted pod records retain task accounting and execution evidence.',
    );
    await command().parseAsync(['node', 'ap', 'cost', 'deleted-root', '--json']);
    expect(JSON.parse(stdout.mock.calls.map((call) => String(call[0])).join(''))).toEqual(payload);
    expect(paths).toEqual(['/pods/deleted-root/cost', '/pods/deleted-root/cost']);
  } finally {
    log.mockRestore();
    stdout.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('sends profile-primary recovery through HTTP and inspects its target-bound worker permission', async () => {
  const calls: Array<{ path: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const route = request.url ?? '';
    calls.push({ path: route, body });
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify(
        route.endsWith('/continue-provider')
          ? { ok: true, action: 'primary-provider' }
          : route.includes('/retry-state')
            ? {
                taskId: 'task',
                stage: 'worker',
                backoffsMs: [],
                admissionCount: 1,
                executedCount: 1,
                transientRetryCount: 0,
                measuredDurationMs: 0,
                interruptedCount: 0,
                latest: { id: 'auth-failure', outcome: 'nonretryable' },
                authorizations: [
                  {
                    id: 'target-grant',
                    targetBindingHash: 'a'.repeat(64),
                    reason:
                      'Operator selected claude/opus on account primary after worker failure.',
                    usedByAttemptId: null,
                  },
                ],
                telemetry: 'partial',
              }
            : { id: 'abcd1234' },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'synthetic',
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const run = async (args: string[]) => {
    const program = new Command();
    program.exitOverride();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', ...args]);
  };
  try {
    await run(['continue-provider', 'abcd1234', '--primary']);
    await run(['retry-state', 'abcd1234', '--stage', 'worker', '--json']);
    const sent = calls.filter((c) => c.path.endsWith('/continue-provider'));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]?.body ?? '{}')).toEqual({ primary: true });
    expect(calls.some((c) => c.path.endsWith('/resume') || c.path.endsWith('/validate'))).toBe(
      false,
    );
    expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
      'Operator selected claude/opus on account primary after worker failure.',
    );
    expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
      'targetBindingHash',
    );
  } finally {
    output.mockRestore();
    stdout.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  'nudge',
  'tell',
] as const)('sends %s through HTTP and reports recorded operator input', async (command) => {
  const requests: Array<{ url: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ url: request.url ?? '', body });
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'local-fixture-only',
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', command, 'abcd1234', 'Preserve source']);
    expect(requests).toEqual([
      {
        url: `/pods/abcd1234/${command === 'nudge' ? 'nudge' : 'message'}`,
        body: JSON.stringify({ message: 'Preserve source' }),
      },
    ]);
    expect(log.mock.calls.flat().join('\n')).toContain(
      command === 'nudge'
        ? 'Nudge saved. It remains pending until the worker acknowledges receipt.'
        : 'Message recorded.',
    );
  } finally {
    log.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  false,
  true,
])('renders unavailable duration evidence through retry-state HTTP (legacy daemon: %s)', async (legacy) => {
  const state = {
    taskId: 'task',
    stage: 'worker',
    admissionCount: 1,
    executedCount: 1,
    transientRetryCount: 0,
    backoffsMs: [],
    measuredDurationMs: legacy ? 0 : null,
    interruptedCount: 0,
    latest: { id: 'old', outcome: 'pass' },
    authorizations: [],
    telemetry: 'partial',
    ...(!legacy
      ? {
          durationEvidence: {
            measuredRecordCount: 0,
            unavailableRecordCount: 1,
            pendingRecordCount: 0,
            basis: 'stage_elapsed_subtotal',
            additiveAcrossStages: false,
          },
        }
      : {}),
  };
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(state));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'synthetic',
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'retry-state', 'abcd1234', '--stage', 'worker']);
    const text = output.mock.calls.flat().join('\n');
    expect(text).toContain(
      legacy ? 'Duration coverage unavailable from this daemon.' : '1 records without duration',
    );
    if (!legacy) expect(text).toContain('Measured duration unavailable');
    expect(text).toContain('Stage durations can overlap; do not add them.');
    expect(text).not.toContain('null ms');
    expect(requests.every((r) => r.startsWith('GET '))).toBe(true);
  } finally {
    output.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('shows a retained recovery hint through actual status HTTP without implying worker settlement', async () => {
  const note =
    'Recovery paused: task execution or cleanup ownership remains unresolved. Source and resources are retained.';
  const pod = {
    ...(await createMockClient().getSession('abcd1234')),
    status: 'running',
    lastRecoveryTrigger: 'restart',
    lastCorrectionMessage: note,
  };
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/pods/abcd1234') res.end(JSON.stringify(pod));
    else {
      res.statusCode = 503;
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const client = new AutopodClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    getToken: async () => 'synthetic',
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'status', 'abcd1234']);
    expect(output.mock.calls.flat().join('\n')).toContain(note);
    expect(requests.every((r) => r.startsWith('GET '))).toBe(true);
  } finally {
    output.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe('validation execution recovery commands', () => {
  async function run(command: string, ...args: string[]) {
    const client = createMockClient();
    const program = new Command().exitOverride();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', command, 'recovery-example', ...args]);
    return client;
  }
  it('inspects without requesting deletion, checks or a coding worker', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const client = await run('reconcile-validation', '--json');
      expect(client.getValidationExecutionRecovery).toHaveBeenCalledWith('recovery-example');
      expect(client.reconcileValidationExecution).not.toHaveBeenCalled();
      expect(client.authorizeValidationRecoveryBudget).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
  it('requires an explicit apply and exact generation/result before recovery', async () => {
    await expect(run('reconcile-validation', '--apply')).rejects.toThrow('--apply requires');
    await expect(run('reconcile-validation', '--reason', 'Preserve source first')).rejects.toThrow(
      'require --apply',
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const client = await run(
        'reconcile-validation',
        '--apply',
        '--generation',
        '1',
        '--result-hash',
        'a'.repeat(64),
        '--reason',
        'Preserve source first',
      );
      expect(client.reconcileValidationExecution).toHaveBeenCalledWith('recovery-example', {
        expectedGeneration: 1,
        expectedResultHash: 'a'.repeat(64),
        reason: 'Preserve source first',
      });
      expect(client.getValidationExecutionRecovery).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
  it('inspects checkpoint selections without dispatch and requires the complete explicit selection', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const client = await run('checkpoint-recovery');
      expect(client.getCheckpointRecoveries).toHaveBeenCalledWith('recovery-example');
      expect(client.recoverCheckpoint).not.toHaveBeenCalled();
      await expect(run('checkpoint-recovery', '--apply')).rejects.toThrow('--apply requires');
      await expect(run('checkpoint-recovery', '--head', 'b'.repeat(40))).rejects.toThrow(
        'require --apply',
      );
      const applied = await run(
        'checkpoint-recovery',
        '--apply',
        '--request-id',
        'selection-1',
        '--generation',
        '1',
        '--result-hash',
        'a'.repeat(64),
        '--head',
        'b'.repeat(40),
        '--reason',
        'Choose this saved source; retain unknown original content',
      );
      expect(applied.recoverCheckpoint).toHaveBeenCalledExactlyOnceWith('recovery-example', {
        id: 'selection-1',
        expectedGeneration: 1,
        expectedResultHash: 'a'.repeat(64),
        checkpointHead: 'b'.repeat(40),
        reason: 'Choose this saved source; retain unknown original content',
      });
      expect(applied.reconcileValidationExecution).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join('\n')).toContain('not successful validation');
    } finally {
      log.mockRestore();
    }
  });
  it('sends a separately audited budget in seconds, without settlement', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const client = await run(
        'validation-recovery-budget',
        '--seconds',
        '900',
        '--generation',
        '1',
        '--result-hash',
        'a'.repeat(64),
        '--reason',
        'Measured healthy suite exceeds 600 seconds',
      );
      expect(client.authorizeValidationRecoveryBudget).toHaveBeenCalledWith('recovery-example', {
        testTimeoutSeconds: 900,
        expectedGeneration: 1,
        expectedResultHash: 'a'.repeat(64),
        reason: 'Measured healthy suite exceeds 600 seconds',
      });
      expect(client.reconcileValidationExecution).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

it.each([
  false,
  true,
])('distinguishes infrastructure from legacy pending input (legacy=%s)', async (legacy) => {
  const client = createMockClient();
  const pod = await client.getSession('husky-booby');
  vi.mocked(client.getSession).mockResolvedValue({
    ...pod,
    id: 'husky-booby',
    status: legacy ? 'awaiting_input' : 'failed',
    failureReason: legacy
      ? null
      : 'Infrastructure blocked: Runner unavailable. Checks remain incomplete.',
    pendingEscalation: legacy
      ? {
          id: 'legacy',
          podId: 'husky-booby',
          type: 'report_blocker',
          timestamp: '2026-11-03T00:00:00Z',
          payload: { description: 'Legacy decision', attempted: [], needs: 'Reply' },
          response: null,
        }
      : null,
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command();
    registerPodCommands(program, () => client);
    await program.parseAsync(['node', 'ap', 'status', 'husky-booby']);
    const rendered = output.mock.calls.flat().join('\n');
    expect(rendered).toContain(
      legacy ? 'Pending escalation:' : 'Infrastructure blocked: Runner unavailable',
    );
    if (!legacy) expect(rendered).not.toContain('Pending escalation:');
  } finally {
    output.mockRestore();
  }
});

describe('printRepositoryPreparation', () => {
  it('prints per-stage timing, cache signals and the reuse decision', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      printRepositoryPreparation({
        status: 'failed',
        containerId: 'c',
        commandHash: null,
        configurationHash: null,
        source: null,
        exitCode: 1,
        timing: {
          totalMs: 742_000,
          commandMs: 740_000,
          preflightMs: 1_200,
          sourceProbeMs: 800,
          stageTiming: 'measured',
          stages: [
            { index: 1, label: 'npm ci', durationMs: 701_000, status: 'passed' },
            { index: 2, label: 'npm run bootstrap', durationMs: 39_000, status: 'failed' },
            { index: 3, label: 'node', durationMs: null, status: 'not-run' },
          ],
        },
        cache: { signals: [{ name: 'npm-cache', state: 'absent' }] },
        reuse: { decision: 'refused', reason: 'dependency-inputs-changed' },
      });
      const output = log.mock.calls.flat().join('\n');
      expect(output).toContain(
        'Repository preparation failed in 742s (command 740s; probes 0.8s; preflight 1.2s)',
      );
      expect(output).toContain('Reuse: refused — dependency-inputs-changed');
      expect(output).toContain('[1] npm ci: passed 701s');
      expect(output).toContain('[2] npm run bootstrap: failed 39s');
      expect(output).toContain('[3] node: not-run');
      expect(output).toContain('Caches before: npm-cache absent');
    } finally {
      log.mockRestore();
    }
  });
});
