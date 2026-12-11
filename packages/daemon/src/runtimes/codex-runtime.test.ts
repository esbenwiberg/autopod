import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as realDelay } from 'node:timers/promises';
import type {
  AgentErrorEvent,
  RuntimeEvent as AgentEvent,
  AgentStatusEvent,
  SpawnConfig,
  SystemEvent,
} from '@autopod/shared';
import { AutopodError } from '@autopod/shared';
import type Database from 'better-sqlite3';
import pino from 'pino';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecNotDispatchedError } from '../containers/exec-exit-evidence.js';
import { SandboxInfrastructureError } from '../containers/sandbox-api-client.js';
import type { ContainerManager, StreamingExecResult } from '../interfaces/container-manager.js';
import { operatorErrorMessage } from '../pods/completion-diagnostics.js';
import type { EventBus } from '../pods/event-bus.js';
import type { PodRepository } from '../pods/pod-repository.js';
import { createPodRepository } from '../pods/pod-repository.js';
import { getPaginatedTurn } from '../pods/process-health-evidence.js';
import { codexFixtureJsonl, codexPaginatedFixture } from '../test-utils/codex-paginated-fixture.js';
import { openTestDiskDatabase } from '../test-utils/disk-database.js';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { CodexRuntime } from './codex-runtime.js';

const logger = pino({ level: 'silent' });

function createMockHandle(options?: {
  exitCode?: number;
}): StreamingExecResult & { finish: (code?: number) => void } {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let resolveExitCode: (code: number) => void;
  const exitCodePromise = new Promise<number>((resolve) => {
    resolveExitCode = resolve;
  });

  return {
    stdout,
    stderr,
    exitCode: exitCodePromise,
    kill: vi.fn(async () => {
      stdout.destroy();
      stderr.destroy();
      resolveExitCode?.(options?.exitCode ?? 137);
    }),
    finish: (code?: number) => {
      stdout.push(null);
      resolveExitCode?.(code ?? options?.exitCode ?? 0);
    },
  };
}

function createMockContainerManager(handle: StreamingExecResult): ContainerManager {
  return {
    spawn: vi.fn(async () => 'container-123'),
    kill: vi.fn(async () => {}),
    writeFile: vi.fn(async () => {}),
    extractDirectoryFromContainer: vi.fn(async () => {}),
    getStatus: vi.fn(async () => 'running' as const),
    execInContainer: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    execStreaming: vi.fn(async () => handle),
  };
}

function createTaskSummaryEventBus(): {
  eventBus: EventBus;
  whenSubscribed: Promise<void>;
  emitTaskSummary(podId: string): void;
} {
  let subscriber: ((event: SystemEvent) => void) | null = null;
  let markSubscribed = () => {};
  const whenSubscribed = new Promise<void>((resolve) => {
    markSubscribed = resolve;
  });
  const eventBus: EventBus = {
    emit: vi.fn((event: SystemEvent) => {
      subscriber?.(event);
      return 1;
    }),
    subscribe: vi.fn(() => () => {}),
    subscribeToSession: vi.fn((_podId, nextSubscriber) => {
      subscriber = nextSubscriber;
      markSubscribed();
      return vi.fn(() => {
        subscriber = null;
      });
    }),
  };

  return {
    eventBus,
    whenSubscribed,
    emitTaskSummary(podId: string): void {
      eventBus.emit({
        type: 'pod.agent_activity',
        podId,
        timestamp: new Date().toISOString(),
        event: {
          type: 'task_summary',
          timestamp: new Date().toISOString(),
          actualSummary: 'Implementation complete.',
          deviations: [],
        },
      });
    },
  };
}

function createMockPodRepo(
  codexSessionId: string | null = null,
  overrides: Record<string, unknown> = {},
): PodRepository {
  return {
    codexInterruptionRetries: {
      admit: vi.fn(() => ({ id: 'recovery' })),
      start: vi.fn(),
      finish: vi.fn(),
    } as unknown as NonNullable<PodRepository['codexInterruptionRetries']>,
    insert: vi.fn(),
    getOrThrow: vi.fn(
      () =>
        ({
          status: 'running',
          runtime: 'codex',
          containerId: 'container-123',
          codexSessionId,
          ...overrides,
        }) as ReturnType<PodRepository['getOrThrow']>,
    ),
    update: vi.fn(),
    delete: vi.fn(),
    list: vi.fn(() => []),
    listNonTerminal: vi.fn(() => []),
    countByStatusAndProfile: vi.fn(() => 0),
    getStats: vi.fn(() => ({
      total: 0,
      byStatus: {} as ReturnType<PodRepository['getStats']>['byStatus'],
    })),
    getPodsDependingOn: vi.fn(() => []),
    getPodsBySeries: vi.fn(() => []),
    listNonTerminalPodIds: vi.fn(() => []),
    listTerminalPodsCompletedBefore: vi.fn(() => []),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timeout);
        reject(err);
      },
    );
  });
}

function restoreEnv(name: string, previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = previous;
  }
}

describe('CodexRuntime', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    'covered',
    'sandbox snapshot',
    'public only',
    'missing ordinal',
    'foreign turn',
    'foreign session',
    'extra stdout',
    'mismatched stdout',
    'late stdout',
    'rollout first',
    'quoted stdout',
  ] as const)('paginated process health keeps accounting and completion independent with %s', async (mode) => {
    const saved = process.env.AUTOPOD_CODEX_STATE_DIR;
    const savedPoll = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
    const dir = await mkdtemp(join(tmpdir(), 'autopod-paginated-runtime-'));
    process.env.AUTOPOD_CODEX_STATE_DIR = dir;
    const { thread, records, publicStart, publicItems, publicEnd } = codexPaginatedFixture(
      Date.now(),
    );
    const publicRead = publicItems[0];
    if (!publicRead) throw new Error('Missing fixture command');
    const handle = createMockHandle();
    const cm = createMockContainerManager(handle);
    const sandbox = mode === 'sandbox snapshot';
    const rolloutFirst = mode === 'rollout first';
    if (rolloutFirst) process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '5';
    const executionTarget = sandbox ? 'sandbox' : 'local';
    const runtime = new CodexRuntime(logger, cm, createMockPodRepo(null, { executionTarget }));
    const podId = 'paginated-runtime';
    try {
      await mkdir(join(dir, podId));
      if (mode === 'missing ordinal') records.splice(4, 1);
      if (mode === 'foreign turn') Object.assign(records[3]?.payload ?? {}, { turn_id: 'foreign' });
      if (mode === 'foreign session') Object.assign(records[0]?.payload ?? {}, { id: 'foreign' });
      if (mode === 'quoted stdout') {
        const read = records[3];
        if (!read) throw new Error('Missing fixture command record');
        (read.payload as { item: Record<string, unknown> }).item.command = [
          '/bin/bash',
          '-lc',
          "sed -n '1,1p' sample.txt",
        ];
        Object.assign(publicRead, {
          command: `/bin/bash -lc "sed -n '1,1p' sample.txt"`,
        });
      }
      if (sandbox) {
        vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(
          async (_id, _from, to, _, options) => {
            options?.assertCurrent?.();
            await writeFile(join(to, `rollout-${thread}.jsonl`), codexFixtureJsonl(records));
          },
        );
      } else if (mode !== 'public only') {
        await writeFile(join(dir, podId, `rollout-${thread}.jsonl`), codexFixtureJsonl(records));
      }
      const items = publicItems.map((item) => ({ type: 'item.completed', item }));
      if (mode === 'extra stdout') {
        items.push({ type: 'item.completed', item: { ...publicRead, id: 'item_extra' } });
      }
      if (mode === 'mismatched stdout')
        Object.assign(items[0]?.item ?? {}, { command: 'cat extra.txt' });
      const extra =
        mode === 'late stdout'
          ? [{ type: 'item.completed', item: { ...publicRead, id: 'item_late' } }]
          : [];
      (handle.stdout as PassThrough).write(
        codexFixtureJsonl([...publicStart, ...items, ...(rolloutFirst ? [] : publicEnd), ...extra]),
      );
      if (!rolloutFirst) handle.finish();
      const completions = [];
      for await (const event of runtime.spawn({
        podId,
        task: 'Fixture',
        model: 'gpt-5.5',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
        executionTarget,
      })) {
        if (event.type === 'complete') {
          completions.push(event);
          if (rolloutFirst) {
            (handle.stdout as PassThrough).write(codexFixtureJsonl(publicEnd));
            handle.finish();
          }
        }
      }
      expect(completions).toHaveLength(1);
      const completion = completions[0];
      if (!completion) throw new Error('Missing terminal event');
      expect(completion).toMatchObject({
        result: 'Done',
        totalInputTokens: 20,
        totalOutputTokens: 10,
      });
      const covered = mode === 'covered' || sandbox || rolloutFirst || mode === 'quoted stdout';
      const partial = mode === 'extra stdout' || mode === 'mismatched stdout';
      const operations = getPaginatedTurn(completion)?.operations ?? [];
      expect(operations).toHaveLength(covered ? 5 : partial ? 4 : 0);
      if (partial)
        expect(operations.flatMap(({ activities }) => activities.map(({ kind }) => kind))).toEqual(
          Array(4).fill('mutation'),
        );
      expect(getPaginatedTurn(completion)?.unresolvedWrite ?? true).toBe(!covered);
      if (sandbox) expect(cm.extractDirectoryFromContainer).toHaveBeenCalled();
    } finally {
      restoreEnv('AUTOPOD_CODEX_STATE_DIR', saved);
      restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', savedPoll);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    true,
    false,
  ])('paginated process health attributes resume only with a pinned prefix (%s)', async (baselineAvailable) => {
    const saved = process.env.AUTOPOD_CODEX_STATE_DIR;
    const dir = await mkdtemp(join(tmpdir(), 'autopod-paginated-resume-'));
    process.env.AUTOPOD_CODEX_STATE_DIR = dir;
    const podId = 'paginated-resume';
    const now = Date.now();
    const prior = codexPaginatedFixture(now - 1000).records;
    const { thread, records, publicStart, publicItems, publicEnd } = codexPaginatedFixture(
      now + 100,
    );
    const rollout = join(dir, podId, `rollout-${thread}.jsonl`);
    const prefix = codexFixtureJsonl(
      prior.map((record) => ({
        ...record,
        payload: {
          ...record.payload,
          turn_id: 'prior-turn',
        },
      })),
    );
    const suffix = codexFixtureJsonl([
      {
        type: 'event_msg',
        payload: { type: 'thread_settings_applied' },
        timestamp: new Date(now + 100).toISOString(),
        ordinal: prior.length,
      },
      ...records.slice(1).map((record) => ({ ...record, ordinal: record.ordinal + prior.length })),
    ]);
    const handle = createMockHandle();
    const cm = createMockContainerManager(handle);
    const runtime = new CodexRuntime(logger, cm, createMockPodRepo(thread, { model: 'gpt-5.5' }));
    try {
      await mkdir(join(dir, podId));
      if (baselineAvailable) await writeFile(rollout, prefix);
      vi.mocked(cm.execStreaming).mockImplementationOnce(async () => {
        await writeFile(rollout, prefix + suffix);
        (handle.stdout as PassThrough).write(
          codexFixtureJsonl([
            ...publicStart,
            ...publicItems.map((item) => ({ type: 'item.completed', item })),
            ...publicEnd,
          ]),
        );
        handle.finish();
        return handle;
      });
      const completions = [];
      for await (const event of runtime.resume(podId, 'Fixture resume', 'container-123')) {
        if (event.type === 'complete') completions.push(event);
      }
      expect(completions).toHaveLength(1);
      const completion = completions[0];
      if (!completion) throw new Error('Missing terminal event');
      expect(completion).toMatchObject({ totalInputTokens: 20, totalOutputTokens: 10 });
      expect(getPaginatedTurn(completion)?.operations.length).toBe(baselineAvailable ? 5 : 0);
      expect(getPaginatedTurn(completion)?.unresolvedWrite).toBe(!baselineAvailable);
    } finally {
      restoreEnv('AUTOPOD_CODEX_STATE_DIR', saved);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    'local',
    'sandbox',
  ] as const)('opens a lazy %s native Goal process with persisted SQLite state and never falls back to exec', async (target) => {
    const handle = createMockHandle();
    const stdin = new PassThrough();
    handle.stdin = stdin;
    const requests: Array<{ id?: number; method: string; params?: unknown }> = [];
    stdin.on('data', (chunk) => {
      const request = JSON.parse(chunk.toString()) as {
        id?: number;
        method: string;
        params?: unknown;
      };
      requests.push(request);
      if (!request.id) return;
      const result =
        request.method === 'initialize'
          ? {}
          : request.method === 'thread/start'
            ? { thread: { id: 'native-thread' } }
            : { goal: null };
      (handle.stdout as PassThrough).write(`${JSON.stringify({ id: request.id, result })}\n`);
    });
    const cm = createMockContainerManager(handle);
    const repo = createMockPodRepo(null, {
      lifecycleGeneration: 1,
      launchConfigDigest: 'a'.repeat(64),
    });
    const runtime = new CodexRuntime(logger, cm, repo);
    const config: SpawnConfig = {
      podId: 'pod',
      containerId: 'container-123',
      task: 'Objective',
      model: 'gpt-5.5',
      reasoningEffort: 'high',
      workDir: '/workspace',
      env: {},
      customInstructions: 'Daemon instructions',
      mcpServers: [{ name: 'escalation', url: 'http://daemon/mcp' }],
    };
    config.executionTarget = target;
    Object.assign(cm, { supportsExecRecovery: true });
    const hooks = { processCreated: vi.fn(), processStarted: vi.fn() };
    const session = runtime.nativeGoalSession(config, hooks);
    expect(cm.execStreaming).not.toHaveBeenCalled();
    expect(await session.open(null)).toBe('native-thread');
    expect(requests.find((request) => request.method === 'thread/start')?.params).toMatchObject({
      sandbox: target === 'sandbox' ? 'danger-full-access' : 'workspace-write',
    });
    expect(cm.execStreaming).toHaveBeenCalledWith(
      'container-123',
      [
        'sh',
        '/run/autopod/agent-shim.sh',
        'codex',
        '-c',
        'sqlite_home="/home/autopod/.codex/sessions/.autopod-goal-state"',
        'app-server',
      ],
      {
        cwd: '/workspace',
        env: {},
        stdin: true,
        onProcessCreated: expect.any(Function),
        onProcessStarted: expect.any(Function),
      },
    );
    expect(repo.update).toHaveBeenCalledWith('pod', { codexSessionId: 'native-thread' });
    expect(requests.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'thread/start',
    ]);
    const other = runtime.nativeGoalSession(config, hooks);
    await expect(other.open(null)).rejects.toThrow('active process');
    await other.stop();
    await expect(runtime.spawn(config)[Symbol.asyncIterator]().next()).rejects.toThrow(
      'native Goal',
    );
    expect(await session.get()).toBeNull();
    await session.stop();
    expect(handle.kill).toHaveBeenCalledTimes(1);
    expect(cm.execStreaming).toHaveBeenCalledTimes(1);
  });

  describe('buildSpawnArgs', () => {
    it('builds correct args from config', () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      // biome-ignore lint/suspicious/noExplicitAny: accessing private method in test
      const args = (runtime as any).buildSpawnArgs({
        podId: 'abc123',
        task: 'Fix the bug',
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      });
      expect(args).toEqual([
        'exec',
        '--model',
        'o3-mini',
        '--dangerously-bypass-approvals-and-sandbox',
        '--json',
        'Fix the bug',
      ]);
    });

    it('omits --model for the auto sentinel so Codex chooses the account default', () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      // biome-ignore lint/suspicious/noExplicitAny: accessing private method in test
      const args = (runtime as any).buildSpawnArgs({
        podId: 'abc123',
        task: 'Fix the bug',
        model: 'auto',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      });
      expect(args).toEqual([
        'exec',
        '--dangerously-bypass-approvals-and-sandbox',
        '--json',
        'Fix the bug',
      ]);
    });

    it('prefixes the Codex prompt with Autopod custom instructions when provided', () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      // biome-ignore lint/suspicious/noExplicitAny: accessing private method in test
      const args = (runtime as any).buildSpawnArgs({
        podId: 'abc123',
        task: 'Fix the bug',
        model: 'auto',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        customInstructions: '# Autopod Pod\n\nCall report_plan first.',
        env: {},
      });
      expect(args.at(-1)).toContain('# Autopod Pod');
      expect(args.at(-1)).toContain('## Current Codex Turn');
      expect(args.at(-1)).toContain('Fix the bug');
    });
  });

  describe('spawn', () => {
    it('calls execStreaming and yields events from stdout', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      setTimeout(() => {
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ id: '1', msg: { type: 'agent_message', message: 'Starting' } })}\n`,
        );
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ id: '2', msg: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done' } })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      const events = [];
      for await (const event of runtime.spawn({
        podId: 'test-sess',
        task: 'Do the thing',
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        events.push(event);
      }

      expect(events).toHaveLength(2);
      expect(events[0]?.type).toBe('reasoning');
      expect(events[1]?.type).toBe('complete');

      expect(cm.execStreaming).toHaveBeenCalledWith(
        'container-123',
        [
          'sh',
          '/run/autopod/agent-shim.sh',
          'codex',
          'exec',
          '--model',
          'o3-mini',
          '--dangerously-bypass-approvals-and-sandbox',
          '--json',
          'Do the thing',
        ],
        expect.objectContaining({ cwd: '/workspace' }),
      );
    });

    it.each([
      {
        name: 'same-invocation completion',
        terminal: { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } },
        expected: { type: 'complete', totalInputTokens: 10, totalOutputTokens: 2 },
      },
      {
        name: 'explicit turn failure with reconnect wording',
        terminal: { type: 'turn.failed', error: { message: 'Reconnecting... 1/5' } },
        expected: { type: 'error', fatal: true, message: 'Reconnecting... 1/5' },
      },
      {
        name: 'ordinary fatal error',
        terminal: { type: 'error', message: 'Unexpected stream failure' },
        expected: { type: 'error', fatal: true, message: 'Unexpected stream failure' },
      },
      {
        name: 'clean exit without completion',
        terminal: null,
        expected: {
          type: 'error',
          fatal: true,
          message: expect.stringContaining('without terminal completion'),
        },
      },
    ])('lets Codex reconnect progress settle as $name', async ({ terminal, expected }) => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      const events = runtime.spawn({
        podId: 'reconnect-spawn',
        task: 'Do the thing',
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      });

      try {
        (handle.stdout as PassThrough).write(
          '{"type":"error","message":"Reconnecting... 1/5 (Selected model is at capacity. Please try a different model.)"}\n',
        );
        const notice = await events.next();
        if (terminal) (handle.stdout as PassThrough).write(`${JSON.stringify(terminal)}\n`);
        handle.finish();

        expect(notice.value).toMatchObject({
          type: 'status',
          message: 'Reconnecting... 1/5',
        });

        const remaining: AgentEvent[] = [];
        for await (const event of events) remaining.push(event);
        expect(remaining).toEqual([expect.objectContaining(expected)]);
        expect(cm.execStreaming).toHaveBeenCalledTimes(1);
      } finally {
        await events.return(undefined);
      }
    });

    it('recovers an interrupted initial turn in the same Codex session', async () => {
      const firstHandle = createMockHandle();
      const recoveryHandle = createMockHandle();
      const cm = createMockContainerManager(firstHandle);
      vi.mocked(cm.execStreaming)
        .mockResolvedValueOnce(firstHandle)
        .mockResolvedValueOnce(recoveryHandle);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo(null, { model: 'gpt-5.6-sol' }),
      );

      setTimeout(() => {
        (firstHandle.stdout as PassThrough).write(
          `${JSON.stringify({ type: 'thread.started', thread_id: 'spawn-session-123' })}\n`,
        );
        (firstHandle.stdout as PassThrough).write(
          `${JSON.stringify({
            id: 'abort-1',
            msg: { type: 'turn_aborted', reason: 'interrupted', turn_id: 'turn-1' },
          })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (firstHandle as any).finish(0);
      }, 5);
      setTimeout(() => {
        (recoveryHandle.stdout as PassThrough).write(
          `${JSON.stringify({
            id: 'complete-2',
            msg: {
              type: 'task_complete',
              turn_id: 'turn-2',
              last_agent_message: 'Initial task recovered.',
            },
          })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (recoveryHandle as any).finish(0);
      }, 25);

      const events: AgentEvent[] = [];
      for await (const event of runtime.spawn({
        podId: 'interrupted-spawn',
        task: 'Do the thing',
        model: 'gpt-5.6-sol',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        events.push(event);
      }

      expect(cm.execStreaming).toHaveBeenCalledTimes(2);
      const recoveryArgs = vi.mocked(cm.execStreaming).mock.calls[1]?.[1] as string[];
      expect(recoveryArgs).toContain('spawn-session-123');
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'complete', result: 'Initial task recovered.' }),
        ]),
      );
    });

    it('does not treat turn_complete as final task completion', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      setTimeout(() => {
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ id: '1', msg: { type: 'turn_complete', turn_id: 't1', last_agent_message: 'advisor answered' } })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      const events: AgentEvent[] = [];
      for await (const event of runtime.spawn({
        podId: 'turn-only',
        task: 'Do the thing',
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        events.push(event);
      }

      expect(events.some((event) => event.type === 'complete')).toBe(false);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'status', message: 'Codex turn complete' }),
          expect.objectContaining({
            type: 'error',
            fatal: true,
            message: expect.stringContaining('without terminal completion'),
          }),
        ]),
      );
    });

    it('redacts large task in spawn log but passes full task to execStreaming', async () => {
      const bigStr = 'X'.repeat(50_000);
      const infoSpy = vi.spyOn(logger, 'info');

      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      for await (const _ of runtime.spawn({
        podId: 'redact-spawn',
        task: bigStr,
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        /* consume */
      }

      const spawnCall = infoSpy.mock.calls.find(
        (c) =>
          typeof c[0] === 'object' &&
          c[0] !== null &&
          (c[0] as Record<string, unknown>).msg === 'Spawning codex in container',
      );
      expect(spawnCall).toBeDefined();
      const logObj = spawnCall?.[0] as Record<string, unknown>;
      const loggedArgs = logObj.args as string[];
      expect(loggedArgs.at(-1)).toMatch(/^<task: 50000 bytes>$/);
      expect(JSON.stringify(logObj).includes(bigStr)).toBe(false);

      // Real args to execStreaming still contain the full task
      const execArgs = (cm.execStreaming as ReturnType<typeof vi.fn>).mock
        .calls[0]?.[1] as string[];
      expect(execArgs).toContain(bigStr);
    });

    it('yields error event on non-zero exit code', async () => {
      const handle = createMockHandle({ exitCode: 1 });
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(1);
      }, 10);

      const events = [];
      for await (const event of runtime.spawn({
        podId: 'test-sess',
        task: 'Fail',
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        events.push(event);
      }

      const errorEvent = events.find((e) => e.type === 'error');
      expect(errorEvent).toBeDefined();
      // biome-ignore lint/suspicious/noExplicitAny: accessing runtime event fields in test
      expect((errorEvent as any).message).toContain('exited with code 1');
      // biome-ignore lint/suspicious/noExplicitAny: accessing runtime event fields in test
      expect((errorEvent as any).fatal).toBe(true);
    });

    it('proceeds to validation when Codex exits non-zero after terminal completion', async () => {
      const handle = createMockHandle({ exitCode: 1 });
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      setTimeout(() => {
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ type: 'thread.started', thread_id: 'completed-exit-one' })}\n`,
        );
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({
            type: 'item.completed',
            item: { id: 'final-message', type: 'agent_message', text: 'Work is complete.' },
          })}\n`,
        );
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({
            type: 'turn.completed',
            usage: {
              input_tokens: 10,
              cached_input_tokens: 0,
              output_tokens: 5,
              reasoning_output_tokens: 1,
            },
          })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(1);
      }, 10);

      const events = [];
      for await (const event of runtime.spawn({
        podId: 'completed-exit-one',
        task: 'Complete, then exit one',
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        events.push(event);
      }

      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'complete', result: 'Work is complete.' }),
          expect.objectContaining({
            type: 'error',
            message: expect.stringContaining('Codex exited with code 1 after task completion'),
            fatal: false,
          }),
        ]),
      );
      expect(events).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'error', fatal: true })]),
      );
    });

    it('maps exit code 127 to a missing Codex CLI error', async () => {
      const handle = createMockHandle({ exitCode: 127 });
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(127);
      }, 10);

      const events = [];
      for await (const event of runtime.spawn({
        podId: 'missing-codex',
        task: 'Fail',
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        events.push(event);
      }

      const errorEvent = events.find((e) => e.type === 'error');
      expect(errorEvent).toBeDefined();
      // biome-ignore lint/suspicious/noExplicitAny: accessing runtime event fields in test
      expect((errorEvent as any).message).toContain('Codex CLI not found');
      // biome-ignore lint/suspicious/noExplicitAny: accessing runtime event fields in test
      expect((errorEvent as any).fatal).toBe(true);
    });

    it('ignores a completed rollout from the previous session when spawning again', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPollMs = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      const previousGraceMs = process.env.AUTOPOD_POST_COMPLETE_GRACE_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-spawn-session-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '5';
      process.env.AUTOPOD_POST_COMPLETE_GRACE_MS = '20';

      try {
        const podId = 'spawn-active-session';
        const rolloutDir = join(tmpRoot, podId, '2026', '07', '16');
        await mkdir(rolloutDir, { recursive: true });
        await writeFile(
          join(rolloutDir, 'rollout-2026-07-16T08-00-00-old-session.jsonl'),
          JSON.stringify({
            timestamp: '2026-07-16T08:00:00.000Z',
            type: 'event_msg',
            payload: { type: 'task_complete', last_agent_message: 'Previous completion.' },
          }),
        );

        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
        runtime.codexSessionIds.set(podId, 'old-session');

        setTimeout(() => {
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({ type: 'thread.started', thread_id: 'new-session' })}\n`,
          );
          (handle.stdout as PassThrough).write(`${JSON.stringify({ type: 'turn.started' })}\n`);
        }, 5);
        setTimeout(() => {
          if (!(handle.stdout as PassThrough).writableEnded) {
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'item.completed',
                item: { id: 'new-message', type: 'agent_message', text: 'New completion.' },
              })}\n`,
            );
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'turn.completed',
                usage: {
                  input_tokens: 10,
                  cached_input_tokens: 0,
                  output_tokens: 5,
                  reasoning_output_tokens: 1,
                },
              })}\n`,
            );
          }
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }, 50);

        const events: AgentEvent[] = [];
        for await (const event of runtime.spawn({
          podId,
          task: 'Start a fresh turn.',
          model: 'gpt-5.6-sol',
          reasoningEffort: 'auto',
          workDir: '/workspace',
          containerId: 'container-123',
          env: {},
        })) {
          events.push(event);
        }

        expect(runtime.codexSessionIds.get(podId)).toBe('new-session');
        expect(events.filter((event) => event.type === 'complete')).toEqual([
          expect.objectContaining({ result: 'New completion.' }),
        ]);
        expect(events).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'complete', result: 'Previous completion.' }),
          ]),
        );
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', previousPollMs);
        restoreEnv('AUTOPOD_POST_COMPLETE_GRACE_MS', previousGraceMs);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('retains completion but refuses validation when stalled exec termination is unverified', async () => {
      const previous = process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS;
      process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS = '10';
      const handle = createMockHandle();
      vi.mocked(handle.kill).mockRejectedValue(new Error('process group remains alive'));
      (handle.stdout as PassThrough).end(
        `${JSON.stringify({ id: 'complete', msg: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Retain completed source' } })}\n`,
      );
      const cm = createMockContainerManager(handle);
      const events: AgentEvent[] = [];
      try {
        for await (const event of new CodexRuntime(logger, cm, createMockPodRepo()).spawn({
          podId: 'pod',
          task: 'Task',
          model: 'model',
          reasoningEffort: 'auto',
          workDir: '/workspace',
          containerId: 'container-123',
          env: {},
        }))
          events.push(event);
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'complete', result: 'Retain completed source' }),
            expect.objectContaining({
              type: 'error',
              fatal: true,
              message: expect.stringContaining('termination is unverified'),
              executionTermination: 'unverified',
            }),
          ]),
        );
        expect(cm.execStreaming).toHaveBeenCalledTimes(1);
      } finally {
        restoreEnv('AUTOPOD_EXIT_CODE_TIMEOUT_MS', previous);
      }
    });

    it('preserves completion and proceeds only after verified kill resolves a stalled exec', async () => {
      // The initial exit wait stalls; this fixture's kill verifies termination
      // and resolves the owned exit. Preserve its completion for validation.
      process.env.AUTOPOD_POST_COMPLETE_GRACE_MS = '50';
      process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS = '50';

      try {
        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

        setTimeout(() => {
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({
              id: '1',
              msg: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done' },
            })}\n`,
          );
          // Deliberately do NOT close stdout or resolve exit code.
        }, 10);

        const events: AgentEvent[] = [];
        const start = Date.now();
        for await (const event of runtime.spawn({
          podId: 'wedged-codex',
          task: 'Task',
          model: 'o3-mini',
          reasoningEffort: 'auto',
          workDir: '/workspace',
          containerId: 'container-123',
          env: {},
        })) {
          events.push(event);
        }
        const elapsed = Date.now() - start;

        expect(elapsed).toBeLessThan(500);
        expect((handle.stdout as PassThrough).writableEnded).toBe(true);

        const completeEvent = events.find((e) => e.type === 'complete');
        expect(completeEvent).toBeDefined();

        const wedgeError = events.find(
          (e) =>
            e.type === 'error' &&
            (e as AgentErrorEvent).fatal === false &&
            (e as AgentErrorEvent).message.includes('Codex exit code did not resolve'),
        );
        expect(wedgeError).toBeDefined();
        expect(handle.kill).toHaveBeenCalledOnce();
      } finally {
        // biome-ignore lint/performance/noDelete: must actually unset, `= undefined` stringifies to "undefined"
        delete process.env.AUTOPOD_POST_COMPLETE_GRACE_MS;
        // biome-ignore lint/performance/noDelete: must actually unset, `= undefined` stringifies to "undefined"
        delete process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS;
      }
    });

    it.each([
      { timing: 'after-start', operation: 'spawn' },
      { timing: 'during-launch', operation: 'spawn' },
      { timing: 'during-launch', operation: 'resume' },
    ] as const)('recovers sandbox completion after final task summary when stdout stalls ($operation, $timing)', async ({
      timing,
      operation,
    }) => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousSummaryGrace = process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS;
      const previousExitTimeout = process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-summary-recovery-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS = '20';
      process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS = '20';

      try {
        const podId = 'summary-recovery';
        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const extract = vi.mocked(cm.extractDirectoryFromContainer);
        extract.mockImplementation(async (_containerId, _containerPath, hostPath) => {
          const rolloutDir = join(hostPath, '2026', '07', '13');
          await mkdir(rolloutDir, { recursive: true });
          await writeFile(
            join(rolloutDir, 'rollout-2026-07-13T18-00-00-thread-summary.jsonl'),
            [
              JSON.stringify({
                timestamp: '2026-07-13T18:00:00.000Z',
                type: 'event_msg',
                payload: {
                  type: 'task_complete',
                  last_agent_message: 'Recovered from sandbox rollout.',
                },
              }),
            ].join('\n'),
          );
        });
        const summaryEvents = createTaskSummaryEventBus();
        const runtime = new CodexRuntime(
          logger,
          cm,
          createMockPodRepo(null, { executionTarget: 'sandbox', model: 'gpt-5.5' }),
          summaryEvents.eventBus,
        );

        const reportSummary = () => {
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({
              type: 'thread.started',
              thread_id: 'thread-summary',
            })}\n`,
          );
          summaryEvents.emitTaskSummary(podId);
        };
        if (timing === 'during-launch') {
          vi.mocked(cm.execStreaming).mockImplementationOnce(async () => {
            reportSummary();
            return handle;
          });
        } else void summaryEvents.whenSubscribed.then(() => setTimeout(reportSummary, 10));

        const events: AgentEvent[] = [];
        const run = (async () => {
          const spawnConfig: SpawnConfig = {
            podId,
            task: 'Finish after the summary.',
            model: 'gpt-5.5',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            containerId: 'container-123',
            executionTarget: 'sandbox',
            env: {},
          };
          const invocation =
            operation === 'resume'
              ? runtime.resume(podId, spawnConfig.task, spawnConfig.containerId, {})
              : runtime.spawn(spawnConfig);
          for await (const event of invocation) {
            events.push(event);
          }
        })();

        try {
          await withTimeout(run, 250);
        } finally {
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }

        expect(extract).toHaveBeenCalledWith(
          'container-123',
          '/home/autopod/.codex/sessions',
          join(tmpRoot, podId),
          undefined,
          expect.objectContaining({
            signal: expect.any(AbortSignal),
            assertCurrent: expect.any(Function),
          }),
        );
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'complete',
              result: 'Recovered from sandbox rollout.',
            }),
          ]),
        );
        expect(events.filter((event) => event.type === 'complete')).toHaveLength(1);
        expect(
          vi.mocked(summaryEvents.eventBus.subscribeToSession).mock.results[0]?.value,
        ).toHaveBeenCalledOnce();
      } finally {
        if (previousStateDir === undefined) {
          // biome-ignore lint/performance/noDelete: tests must restore absent env vars exactly
          delete process.env.AUTOPOD_CODEX_STATE_DIR;
        } else {
          process.env.AUTOPOD_CODEX_STATE_DIR = previousStateDir;
        }
        if (previousSummaryGrace === undefined) {
          // biome-ignore lint/performance/noDelete: tests must restore absent env vars exactly
          delete process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS;
        } else {
          process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS = previousSummaryGrace;
        }
        if (previousExitTimeout === undefined) {
          // biome-ignore lint/performance/noDelete: tests must restore absent env vars exactly
          delete process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS;
        } else {
          process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS = previousExitTimeout;
        }
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it.each([
      'spawn',
      'resume',
    ] as const)('disposes the summary listener when %s launch fails', async (operation) => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      vi.mocked(cm.execStreaming).mockRejectedValueOnce(new Error('Launch unavailable'));
      const summaries = createTaskSummaryEventBus();
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo(null, { executionTarget: 'sandbox' }),
        summaries.eventBus,
      );
      const invocation =
        operation === 'resume'
          ? runtime.resume('launch-failure', 'Continue', 'container-123', {})
          : runtime.spawn({
              podId: 'launch-failure',
              task: 'Start',
              model: 'gpt-5.5',
              reasoningEffort: 'auto',
              workDir: '/workspace',
              containerId: 'container-123',
              executionTarget: 'sandbox',
              env: {},
            });
      await expect(invocation[Symbol.asyncIterator]().next()).rejects.toThrow('Launch unavailable');
      expect(summaries.eventBus.subscribeToSession).toHaveBeenCalledOnce();
      expect(
        vi.mocked(summaries.eventBus.subscribeToSession).mock.results[0]?.value,
      ).toHaveBeenCalledOnce();
      expect(handle.kill).not.toHaveBeenCalled();
    });

    it('fails bounded when final task summary has no terminal proof', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousSummaryGrace = process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS;
      const previousExitTimeout = process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-summary-missing-terminal-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS = '20';
      process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS = '20';

      try {
        const podId = 'summary-missing-terminal';
        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(
          async (_containerId, _containerPath, hostPath) => {
            const rolloutDir = join(hostPath, '2026', '07', '13');
            await mkdir(rolloutDir, { recursive: true });
            await writeFile(
              join(rolloutDir, 'rollout-2026-07-13T18-00-00-thread-incomplete.jsonl'),
              JSON.stringify({
                timestamp: '2026-07-13T18:00:00.000Z',
                type: 'event_msg',
                payload: {
                  type: 'token_count',
                  info: { total_token_usage: { input_tokens: 25, output_tokens: 5 } },
                },
              }),
            );
          },
        );
        const summaryEvents = createTaskSummaryEventBus();
        const runtime = new CodexRuntime(logger, cm, createMockPodRepo(), summaryEvents.eventBus);

        setTimeout(() => {
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-incomplete' })}\n`,
          );
          summaryEvents.emitTaskSummary(podId);
        }, 10);

        const events: AgentEvent[] = [];
        const run = (async () => {
          for await (const event of runtime.spawn({
            podId,
            task: 'Finish without terminal proof.',
            model: 'gpt-5.5',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            containerId: 'container-123',
            executionTarget: 'sandbox',
            env: {},
          })) {
            events.push(event);
          }
        })();

        try {
          await withTimeout(run, 250);
        } finally {
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }

        expect(events.filter((event) => event.type === 'complete')).toHaveLength(0);
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'error',
              fatal: true,
              message: expect.stringContaining(
                'active sandbox rollout contained no terminal completion proof',
              ),
            }),
          ]),
        );
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_SUMMARY_GRACE_MS', previousSummaryGrace);
        restoreEnv('AUTOPOD_EXIT_CODE_TIMEOUT_MS', previousExitTimeout);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('deduplicates recovered and delayed live completion', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousSummaryGrace = process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS;
      const previousExitTimeout = process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-summary-race-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS = '20';
      process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS = '20';

      try {
        const podId = 'summary-race';
        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(
          async (_containerId, _containerPath, hostPath) => {
            const rolloutDir = join(hostPath, '2026', '07', '13');
            await mkdir(rolloutDir, { recursive: true });
            await writeFile(
              join(rolloutDir, 'rollout-2026-07-13T18-00-00-thread-race.jsonl'),
              [
                JSON.stringify({
                  timestamp: '2026-07-13T18:00:00.000Z',
                  type: 'event_msg',
                  payload: {
                    type: 'token_count',
                    info: { total_token_usage: { input_tokens: 111, output_tokens: 22 } },
                  },
                }),
                JSON.stringify({
                  timestamp: '2026-07-13T18:00:01.000Z',
                  type: 'event_msg',
                  payload: { type: 'task_complete', last_agent_message: 'Recovered once.' },
                }),
              ].join('\n'),
            );
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'turn.completed',
                usage: {
                  input_tokens: 111,
                  cached_input_tokens: 10,
                  output_tokens: 22,
                  reasoning_output_tokens: 3,
                },
              })}\n`,
            );
            await new Promise((resolve) => setTimeout(resolve, 5));
          },
        );
        const summaryEvents = createTaskSummaryEventBus();
        const runtime = new CodexRuntime(logger, cm, createMockPodRepo(), summaryEvents.eventBus);

        setTimeout(() => {
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-race' })}\n`,
          );
          summaryEvents.emitTaskSummary(podId);
        }, 10);

        const events: AgentEvent[] = [];
        const run = (async () => {
          for await (const event of runtime.spawn({
            podId,
            task: 'Finish once despite a delayed stream event.',
            model: 'gpt-5.5',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            containerId: 'container-123',
            executionTarget: 'sandbox',
            env: {},
          })) {
            events.push(event);
          }
        })();

        try {
          await withTimeout(run, 250);
        } finally {
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }

        const completions = events.filter((event) => event.type === 'complete');
        expect(completions).toHaveLength(1);
        expect(completions[0]).toMatchObject({
          result: 'Recovered once.',
          totalInputTokens: 111,
          totalOutputTokens: 22,
          costUsd: expect.any(Number),
        });
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_SUMMARY_GRACE_MS', previousSummaryGrace);
        restoreEnv('AUTOPOD_EXIT_CODE_TIMEOUT_MS', previousExitTimeout);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('recovers only the active Codex turn rollout', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousSummaryGrace = process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS;
      const previousExitTimeout = process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-active-rollout-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_SUMMARY_GRACE_MS = '20';
      process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS = '20';

      try {
        const podId = 'active-rollout';
        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(
          async (_containerId, _containerPath, hostPath) => {
            const rolloutDir = join(hostPath, '2026', '07', '13');
            await mkdir(rolloutDir, { recursive: true });
            await writeFile(
              join(rolloutDir, 'rollout-2026-07-13T18-00-00-thread-current.jsonl'),
              JSON.stringify({
                timestamp: '2026-07-13T18:00:00.000Z',
                type: 'event_msg',
                payload: { type: 'task_complete', last_agent_message: 'Current turn.' },
              }),
            );
            await new Promise((resolve) => setTimeout(resolve, 5));
            await writeFile(
              join(rolloutDir, 'rollout-2026-07-13T18-05-00-thread-older.jsonl'),
              JSON.stringify({
                timestamp: '2026-07-13T18:05:00.000Z',
                type: 'event_msg',
                payload: { type: 'task_complete', last_agent_message: 'Wrong older turn.' },
              }),
            );
          },
        );
        const summaryEvents = createTaskSummaryEventBus();
        const runtime = new CodexRuntime(logger, cm, createMockPodRepo(), summaryEvents.eventBus);

        setTimeout(() => {
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-current' })}\n`,
          );
          summaryEvents.emitTaskSummary(podId);
        }, 10);

        const events: AgentEvent[] = [];
        const run = (async () => {
          for await (const event of runtime.spawn({
            podId,
            task: 'Recover the active rollout only.',
            model: 'gpt-5.5',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            containerId: 'container-123',
            executionTarget: 'sandbox',
            env: {},
          })) {
            events.push(event);
          }
        })();

        try {
          await withTimeout(run, 250);
        } finally {
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }

        expect(events.filter((event) => event.type === 'complete')).toEqual([
          expect.objectContaining({ result: 'Current turn.' }),
        ]);
        expect(events).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'complete', result: 'Wrong older turn.' }),
          ]),
        );
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_SUMMARY_GRACE_MS', previousSummaryGrace);
        restoreEnv('AUTOPOD_EXIT_CODE_TIMEOUT_MS', previousExitTimeout);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('cleans up handle tracking after completion', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      for await (const _ of runtime.spawn({
        podId: 'track-test',
        task: 'test',
        model: 'o3-mini',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        /* consume */
      }

      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      expect((runtime as any).handles.has('track-test')).toBe(false);
    });

    it('populates codexSessionIds map from AgentStatusEvent.sessionId during spawn', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      setTimeout(() => {
        // Emit a session_configured status event with sessionId set
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({
            id: '1',
            msg: { type: 'session_configured', session_id: 'sess-abc-123', model: 'gpt-4o' },
          })}\n`,
        );
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ id: '2', msg: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done' } })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      for await (const _ of runtime.spawn({
        podId: 'map-test',
        task: 'test',
        model: 'gpt-4o',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'container-123',
        env: {},
      })) {
        /* consume */
      }

      expect(runtime.codexSessionIds.get('map-test')).toBe('sess-abc-123');
    });

    it('replays the latest rollout JSONL when stdout produces no Codex events', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-runtime-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;

      try {
        const podId = 'rollout-fallback';
        const rolloutDir = join(tmpRoot, podId, '2026', '05', '25');
        await mkdir(rolloutDir, { recursive: true });
        await writeFile(
          join(rolloutDir, 'rollout-2026-05-25T20-44-42-019e60e1.jsonl'),
          [
            JSON.stringify({
              timestamp: '2026-05-25T20:44:42.000Z',
              type: 'session_meta',
              payload: { id: 'sess-rollout-123', cwd: '/workspace' },
            }),
            JSON.stringify({
              timestamp: '2026-05-25T20:44:43.000Z',
              type: 'event_msg',
              payload: { type: 'task_started', turn_id: 'turn-1' },
            }),
            JSON.stringify({
              timestamp: '2026-05-25T20:44:44.000Z',
              type: 'turn_context',
              payload: { model: 'gpt-5.5' },
            }),
            JSON.stringify({
              timestamp: '2026-05-25T20:44:45.000Z',
              type: 'response_item',
              payload: {
                type: 'function_call',
                name: 'exec_command',
                arguments: JSON.stringify({ cmd: 'git status --short', workdir: '/workspace' }),
                call_id: 'call-1',
              },
            }),
            JSON.stringify({
              timestamp: '2026-05-25T20:44:46.000Z',
              type: 'response_item',
              payload: {
                type: 'function_call_output',
                call_id: 'call-1',
                output: 'clean',
              },
            }),
            JSON.stringify({
              timestamp: '2026-05-25T20:44:47.000Z',
              type: 'event_msg',
              payload: {
                type: 'token_count',
                info: {
                  total_token_usage: {
                    input_tokens: 123,
                    output_tokens: 45,
                  },
                },
              },
            }),
            JSON.stringify({
              timestamp: '2026-05-25T20:44:48.000Z',
              type: 'event_msg',
              payload: {
                type: 'task_complete',
                last_agent_message: 'Probe complete',
              },
            }),
          ].join('\n'),
        );

        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

        setTimeout(() => {
          // Finish with an empty stdout stream, matching the observed Docker/Codex path.
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }, 10);

        const events: AgentEvent[] = [];
        for await (const event of runtime.spawn({
          podId,
          task: 'Probe event streaming',
          model: 'gpt-5.5',
          reasoningEffort: 'auto',
          workDir: '/workspace',
          containerId: 'container-123',
          env: {},
        })) {
          events.push(event);
        }

        expect(runtime.codexSessionIds.get(podId)).toBe('sess-rollout-123');
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'status',
              message: 'Codex session ready',
              sessionId: 'sess-rollout-123',
            }),
            expect.objectContaining({
              type: 'tool_use',
              tool: 'Bash',
              input: expect.objectContaining({
                command: 'git status --short',
                cwd: '/workspace',
              }),
            }),
            expect.objectContaining({
              type: 'tool_use',
              output: 'clean',
            }),
            expect.objectContaining({
              type: 'complete',
              result: 'Probe complete',
              totalInputTokens: 123,
              totalOutputTokens: 45,
            }),
          ]),
        );
      } finally {
        if (previousStateDir === undefined) {
          // biome-ignore lint/performance/noDelete: tests must restore absent env vars exactly
          delete process.env.AUTOPOD_CODEX_STATE_DIR;
        } else {
          process.env.AUTOPOD_CODEX_STATE_DIR = previousStateDir;
        }
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it.each([
      'settle',
      'fast',
      'compacted',
      'lagged',
      'late-duplicate',
      'missing-final',
      'conflict',
      'unverified',
    ] as const)('streams native per-response checkpoints safely (%s)', async (mode) => {
      const root = await mkdtemp(join(tmpdir(), 'codex-live-response-'));
      const previous = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPoll = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      process.env.AUTOPOD_CODEX_STATE_DIR = root;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '10';
      const handle = createMockHandle();
      if (mode === 'unverified')
        vi.mocked(handle.kill).mockRejectedValueOnce(new Error('No termination proof'));
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      const session = '01a1cb85-db30-7561-99e5-ea0a4d74bde2';
      const dir = join(root, 'pod-1', '2026', '11', '11');
      const settling = mode !== 'conflict' && mode !== 'unverified';
      const terminalLine = `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Done' } })}\n`;
      const usage = (id: string, input: number, output: number) => ({
        type: 'token_usage_record',
        timestamp: '2026-11-11T17:00:00.000Z',
        payload: {
          thread_id: session,
          response_id: id,
          turn_id: 'current-turn',
          turn_token_usage: {
            input_tokens: id === 'response-b' ? 300 : input,
            cached_input_tokens: id === 'response-b' ? 160 : 80,
            output_tokens: id === 'response-b' ? 20 : output,
          },
          usage: { input_tokens: input, cached_input_tokens: 80, output_tokens: output },
        },
      });
      const remainder = async (stream: AsyncIterator<AgentEvent>) => {
        const result: AgentEvent[] = [];
        for (;;) {
          const next = await withTimeout(stream.next(), 2000);
          if (next.done) return result;
          result.push(next.value);
        }
      };
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, `rollout-2026-11-11-${session}.jsonl`),
          [
            { type: 'session_meta', payload: { id: session } },
            usage('response-a', 100, 10),
            usage(settling ? 'response-b' : 'response-a', settling ? 200 : 101, 10),
          ]
            .map((r) => JSON.stringify(r))
            .join('\n') + '\n',
        );
        if (mode === 'fast')
          await appendFile(join(dir, `rollout-2026-11-11-${session}.jsonl`), terminalLine);
        const stream = runtime
          .spawn({
            podId: 'pod-1',
            containerId: 'container-123',
            task: 'Measure usage',
            model: 'gpt-6.1-sol',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            env: {},
          })
          [Symbol.asyncIterator]();
        (handle.stdout as PassThrough).write(
          JSON.stringify({ type: 'thread.started', thread_id: session }) + '\n',
        );
        if (mode === 'fast')
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 300, cached_input_tokens: 160, output_tokens: 20 } })}\n`,
          );
        expect((await withTimeout(stream.next(), 2000)).value).toMatchObject({
          type: 'status',
          sessionId: session,
        });
        const nextMeasured = async () => {
          for (let i = 0; i < 10; i++) {
            const next = await withTimeout(stream.next(), 2000);
            if (next.value?.type !== 'status') return next.value;
          }
          throw new Error('Native usage did not arrive');
        };
        const first = await nextMeasured();
        expect(first).toMatchObject({
          type: 'usage',
          totalInputTokens: 100,
          totalOutputTokens: 10,
        });
        if (first?.type !== 'usage') throw new Error('Expected checkpoint');
        expect(first.usageSegmentId).not.toBe('codex-parser');
        const second = await nextMeasured();
        if (settling) {
          if (mode !== 'lagged' && mode !== 'missing-final' && mode !== 'fast')
            await appendFile(join(dir, `rollout-2026-11-11-${session}.jsonl`), terminalLine);
          expect(second).toMatchObject({
            type: 'usage',
            totalInputTokens: 300,
            totalOutputTokens: 20,
            usageSegmentId: first.usageSegmentId,
          });
          const delivered = mode === 'late-duplicate' ? await nextMeasured() : undefined;
          if (delivered) {
            expect(delivered).toMatchObject({ type: 'complete', totalInputTokens: 300 });
            // Hold the consumer on rollout completion; stdout's duplicate cannot obtain proof.
            await rm(join(dir, `rollout-2026-11-11-${session}.jsonl`));
          }
          (handle.stdout as PassThrough).write(
            JSON.stringify({
              type: 'turn.completed',
              usage: {
                input_tokens: mode === 'compacted' ? 250 : 300,
                cached_input_tokens: 160,
                output_tokens: 20,
              },
            }) + '\n',
          );
          if (delivered) await new Promise((resolve) => setImmediate(resolve));
          const pending = remainder(stream);
          if (mode === 'lagged') {
            await new Promise((resolve) => setTimeout(resolve, 30));
            await appendFile(join(dir, `rollout-2026-11-11-${session}.jsonl`), terminalLine);
          }
          (handle as unknown as { finish(): void }).finish();
          const rest = await pending;
          if (delivered) {
            expect(
              rest.filter((e) => e.type === 'complete' || (e.type === 'error' && e.fatal)),
            ).toEqual([]);
            expect(handle.kill).not.toHaveBeenCalled();
            return;
          }
          if (mode === 'missing-final') {
            const completions = rest.filter((e) => e.type === 'complete');
            expect(completions).toHaveLength(1);
            expect(completions[0]).toMatchObject({
              usageIncomplete: true,
              usageSegmentId: first.usageSegmentId,
            });
            expect(completions[0]).not.toHaveProperty('totalInputTokens');
            expect(rest.filter((e) => e.type === 'error' && e.fatal)).toEqual([]);
            expect(handle.kill).not.toHaveBeenCalled();
            return;
          }
          expect(rest.filter((e) => e.type === 'complete')).toHaveLength(1);
          expect(rest.find((e) => e.type === 'complete')).toMatchObject({
            totalInputTokens: 300,
            totalOutputTokens: 20,
            usageSegmentId: first.usageSegmentId,
          });
          expect(handle.kill).not.toHaveBeenCalled();
        } else {
          expect(second).toMatchObject({ type: 'error', fatal: true, codexUsageConflict: true });
          expect(handle.kill).toHaveBeenCalledOnce();
          if (mode === 'unverified')
            expect(second).toMatchObject({ executionTermination: 'unverified' });
          else expect(second).not.toHaveProperty('executionTermination');
          expect(await remainder(stream)).toEqual([]);
          expect(cm.execStreaming).toHaveBeenCalledOnce();
        }
      } finally {
        handle.stdout.destroy();
        handle.stderr.destroy();
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previous);
        restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', previousPoll);
        await rm(root, { recursive: true, force: true });
      }
    });

    it.each([
      'runtime-config',
      'wrapper-staging',
      'unknown',
    ] as const)('preserves positive Codex sandbox non-dispatch separately from unknown dispatch (%s)', async (boundary) => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      const cause = new SandboxInfrastructureError(403, { requestId: 'synthetic' });
      if (boundary === 'runtime-config') vi.mocked(cm.writeFile).mockRejectedValueOnce(cause);
      if (boundary === 'wrapper-staging') {
        handle.exitCode = Promise.reject(new ExecNotDispatchedError(boundary, cause));
        void handle.exitCode.catch(() => {});
        (handle.stdout as PassThrough).end();
      }
      if (boundary === 'unknown') vi.mocked(cm.execStreaming).mockRejectedValueOnce(cause);
      const run = runtime
        .spawn({
          podId: 'pod-1',
          containerId: 'container-123',
          task: 'Finish',
          model: 'gpt-6.1-sol',
          workDir: '/workspace',
          executionTarget: 'sandbox',
        })
        [Symbol.asyncIterator]();
      try {
        await expect(run.next()).rejects.toMatchObject(
          boundary === 'unknown'
            ? { code: 'EXEC_EXIT_UNVERIFIED' }
            : { name: 'CodexSandboxStartRefusal', boundary, statusCode: 403 },
        );
        expect(cm.execStreaming).toHaveBeenCalledTimes(boundary === 'runtime-config' ? 0 : 1);
        expect(handle.kill).not.toHaveBeenCalled();
      } finally {
        handle.stdout.destroy();
        handle.stderr.destroy();
      }
    });

    it.each([
      'upload',
      'install',
      'readability',
    ] as const)('reports the first failed sandbox config operation (%s) without dispatching Codex', async (operation) => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      const cause = new SandboxInfrastructureError(403, { 'x-ms-request-id': 'config-request' });
      const operations: string[] = [];
      vi.mocked(cm.writeFile).mockImplementationOnce(async () => {
        operations.push('upload');
        if (operation === 'upload') throw cause;
      });
      vi.mocked(cm.execInContainer).mockImplementation(async (_id, argv) => {
        const kind = argv[0] === 'rm' ? 'cleanup' : argv[0] === 'test' ? 'readability' : 'install';
        operations.push(kind);
        if (kind === operation) throw cause;
        if (kind === 'cleanup') throw new Error('synthetic-cleanup-error');
        return { exitCode: 0, stdout: '', stderr: '' };
      });
      try {
        const configSecret = 'synthetic-toml-header-value';
        const result = await runtime
          .spawn({
            podId: 'pod-1',
            containerId: 'container-123',
            task: 'Finish',
            model: 'gpt-6.1-sol',
            workDir: '/workspace',
            executionTarget: 'sandbox',
            env: {},
            reasoningEffort: 'auto',
            mcpServers: [
              {
                name: 'fixture',
                url: 'https://fixture.invalid',
                headers: { Authorization: configSecret },
              },
            ],
          })
          [Symbol.asyncIterator]()
          .next()
          .catch((error: unknown) => error);
        expect(cm.execStreaming).not.toHaveBeenCalled();
        expect(handle.kill).not.toHaveBeenCalled();
        expect(cm.writeFile).toHaveBeenCalledExactlyOnceWith(
          'container-123',
          expect.stringContaining('.pending-'),
          expect.stringContaining(configSecret),
        );
        expect(operations).toEqual(
          {
            upload: ['upload'],
            install: ['upload', 'install', 'cleanup'],
            readability: ['upload', 'install', 'readability', 'cleanup'],
          }[operation],
        );
        expect(result).toMatchObject({
          name: 'CodexSandboxStartRefusal',
          boundary: 'runtime-config',
          statusCode: 403,
          diagnostics: cause.diagnostics,
          configOperation: operation,
        });
        expect(operatorErrorMessage(result, 'agent')).toBe(
          `Could not start this Codex invocation: runtime config ${operation === 'readability' ? 'readability check' : operation} failed (HTTP 403).`,
        );
        expect(JSON.stringify(result)).not.toMatch(
          /synthetic-toml-header-value|synthetic-cleanup-error/,
        );
      } finally {
        handle.stdout.destroy();
        handle.stderr.destroy();
      }
    });

    it.each([
      'stale',
      'absent',
      'lagged',
      'slow-live',
      'resumed',
      'failed',
      'timed-out',
      'timed-out-without-exit',
      'missing-final',
    ] as const)('refreshes native sandbox proof before stdout completion (%s)', async (mode) => {
      const root = await mkdtemp(join(tmpdir(), 'codex-sandbox-final-'));
      const previous = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousTimeout = process.env.AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS;
      const previousLiveTimeout = process.env.AUTOPOD_CODEX_SUMMARY_RECOVERY_TIMEOUT_MS;
      const previousPoll = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      process.env.AUTOPOD_CODEX_STATE_DIR = root;
      process.env.AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS =
        mode === 'slow-live' ? '30000' : '150';
      if (mode === 'slow-live') {
        process.env.AUTOPOD_CODEX_SUMMARY_RECOVERY_TIMEOUT_MS = '30000';
        process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '5';
      }
      const session = 'native-sandbox-session';
      const handle = createMockHandle();
      if (mode === 'timed-out-without-exit') {
        vi.stubEnv('AUTOPOD_EXIT_CODE_TIMEOUT_MS', '20');
        handle.exitCode = new Promise(() => {});
      }
      if (mode.startsWith('timed-out'))
        vi.mocked(handle.kill).mockRejectedValue(new Error('Exec stop unavailable'));
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo(mode === 'resumed' ? session : null, { executionTarget: 'sandbox' }),
      );
      let timestamp = new Date().toISOString();
      const usage = (id: string, input: number, total: number) => ({
        type: 'token_usage_record',
        timestamp,
        payload: {
          thread_id: session,
          turn_id: 'turn',
          response_id: id,
          usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 10 },
          turn_token_usage: {
            input_tokens: total,
            cached_input_tokens: 0,
            output_tokens: id === 'a' ? 10 : 20,
          },
        },
      });
      const prefix = [
        { type: 'session_meta', payload: { id: session, cli_version: '0.160.1' } },
        usage('a', 100, 100),
      ];
      const terminal = {
        type: 'event_msg',
        timestamp,
        payload: { type: 'task_complete', last_agent_message: 'Done' },
      };
      const writeSnapshot = async (rows: unknown[]) => {
        const dir = join(root, 'pod-1', '2026', '11', '13');
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, `rollout-${session}.jsonl`),
          `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`,
        );
      };
      const oldRows = [
        {
          ...usage('old', 1000, 1000),
          timestamp: '2020-01-01T00:00:00Z',
          payload: {
            ...usage('old', 1000, 1000).payload,
            turn_id: 'old-turn',
          },
        },
        { ...terminal, timestamp: '2020-01-01T00:00:01Z' },
      ];
      let snapshots = 0;
      let releaseLiveSnapshot = () => {};
      const liveSnapshot = new Promise<void>((resolve) => {
        releaseLiveSnapshot = resolve;
      });
      vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(
        async (_id, _path, _host, _excludes, options) => {
          snapshots++;
          if (mode === 'slow-live' && snapshots === 1) await liveSnapshot;
          if (mode === 'slow-live' && snapshots > 1) return new Promise<void>(() => {});
          if (mode === 'failed') throw new Error('Sandbox files unavailable');
          if (mode.startsWith('timed-out')) return new Promise<void>(() => {});
          options?.assertCurrent?.();
          if (mode === 'resumed' && snapshots === 1) {
            await writeSnapshot(oldRows);
            return;
          }
          timestamp = new Date().toISOString();
          await writeSnapshot([
            ...(mode === 'resumed' ? oldRows : []),
            prefix[0],
            usage('a', 100, 100),
            usage('b', 200, 300),
            ...(mode === 'missing-final' || (mode === 'lagged' && snapshots === 1)
              ? []
              : [{ ...terminal, timestamp }]),
          ]);
        },
      );
      let slowLiveEvents: AgentEvent[] | undefined;
      try {
        if (mode !== 'absent') await writeSnapshot(prefix);
        if (mode === 'slow-live')
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        const result = (async () => {
          const events: AgentEvent[] = [];
          const stream =
            mode === 'resumed'
              ? runtime.resume('pod-1', 'Continue', 'container-123')
              : runtime.spawn({
                  podId: 'pod-1',
                  containerId: 'container-123',
                  task: 'Finish',
                  model: 'gpt-6.1-sol',
                  reasoningEffort: 'auto',
                  workDir: '/workspace',
                  env: {},
                  executionTarget: 'sandbox',
                });
          for await (const event of stream) events.push(event);
          if (mode === 'slow-live') slowLiveEvents = events;
          return events;
        })();
        (handle.stdout as PassThrough).write(
          JSON.stringify({ type: 'thread.started', thread_id: session }) + '\n',
        );
        if (mode === 'slow-live') {
          await vi.waitFor(() => expect(snapshots).toBe(1));
          await vi.advanceTimersByTimeAsync(20_000);
        }
        (handle.stdout as PassThrough).write(
          JSON.stringify({
            type: 'turn.completed',
            usage: { input_tokens: 250, output_tokens: 20 },
          }) + '\n',
        );
        (handle as unknown as { finish(): void }).finish();
        if (mode === 'slow-live') {
          // The copy is ready after the old live deadline, but well within the
          // stdout terminal window. The next read would not finish in time.
          await vi.advanceTimersByTimeAsync(15_000);
          releaseLiveSnapshot();
          if (snapshots > 1) await vi.advanceTimersByTimeAsync(15_100);
          await vi.waitFor(() => expect(slowLiveEvents).toBeDefined());
        }
        const events = await withTimeout(result, 2000);
        if (mode === 'failed' || mode.startsWith('timed-out') || mode === 'missing-final') {
          const completions = events.filter((e) => e.type === 'complete');
          expect(completions).toHaveLength(1);
          expect(completions[0]).toMatchObject({ usageIncomplete: true });
          expect(completions[0]).not.toHaveProperty('totalInputTokens');
          const fatals = events.filter((e) => e.type === 'error' && e.fatal);
          if (mode === 'timed-out-without-exit') {
            expect(fatals).toEqual([
              expect.objectContaining({ executionTermination: 'unverified' }),
            ]);
          } else {
            expect(fatals).toEqual([]);
            expect(handle.kill).not.toHaveBeenCalled();
          }
        } else {
          expect(events.filter((e) => e.type === 'error' && e.fatal)).toEqual([]);
          expect(events.filter((e) => e.type === 'complete')).toHaveLength(1);
          expect(events.find((e) => e.type === 'complete')).toMatchObject({
            totalInputTokens: 300,
            totalOutputTokens: 20,
          });
        }
        expect(snapshots).toBeGreaterThan(0);
        if (mode === 'slow-live') {
          expect(snapshots).toBe(1);
          expect(cm.execStreaming).toHaveBeenCalledOnce();
          expect(handle.kill).not.toHaveBeenCalled();
        }
      } finally {
        if (mode === 'timed-out-without-exit') vi.unstubAllEnvs();
        if (mode === 'slow-live') {
          await runtime.suspend('pod-1');
          releaseLiveSnapshot();
          vi.useRealTimers();
        }
        handle.stdout.destroy();
        handle.stderr.destroy();
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previous);
        restoreEnv('AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS', previousTimeout);
        restoreEnv('AUTOPOD_CODEX_SUMMARY_RECOVERY_TIMEOUT_MS', previousLiveTimeout);
        restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', previousPoll);
        await rm(root, { recursive: true, force: true });
      }
    });

    it.each([
      'stdout-final',
      'rollout-final',
      'rollout-backpressure-timeout',
      'rollout-backpressure-unavailable',
      'rollout-eof',
    ] as const)('refreshes native sandbox usage while stdout stays busy (%s)', async (mode) => {
      const holdCompletion = mode.startsWith('rollout-backpressure');
      const root = await mkdtemp(join(tmpdir(), 'codex-sandbox-live-'));
      const env = [
        'AUTOPOD_CODEX_STATE_DIR',
        'AUTOPOD_CODEX_ROLLOUT_POLL_MS',
        'AUTOPOD_CODEX_SANDBOX_USAGE_POLL_MS',
        'AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS',
      ] as const;
      const previous = env.map((key) => process.env[key]);
      process.env.AUTOPOD_CODEX_STATE_DIR = root;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '5';
      process.env.AUTOPOD_CODEX_SANDBOX_USAGE_POLL_MS = '10';
      if (holdCompletion) process.env.AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS = '100';
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo(null, { executionTarget: 'sandbox' }),
      );
      const events: AgentEvent[] = [];
      let snapshots = 0;
      let terminal = false;
      let refuseSnapshots = false;
      let duplicateReadStarted = false;
      let releaseCompletion = () => {};
      const completionReleased = new Promise<void>((resolve) => {
        releaseCompletion = resolve;
      });
      let completed = () => {};
      const completionObserved = new Promise<void>((resolve) => {
        completed = resolve;
      });
      let measured = () => {};
      const usageObserved = new Promise<void>((resolve) => {
        measured = resolve;
      });
      vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(
        async (_id, _path, host, _excludes, options) => {
          snapshots++;
          if (refuseSnapshots) {
            duplicateReadStarted = true;
            if (mode === 'rollout-backpressure-timeout') return new Promise<void>(() => {});
            throw new Error('Later snapshot unavailable');
          }
          const records: unknown[] = [
            { type: 'session_meta', payload: { id: 'live-thread', cli_version: '0.160.1' } },
          ];
          for (const [id, input, total, output] of snapshots === 1
            ? ([['a', 100, 100, 10]] as const)
            : ([
                ['a', 100, 100, 10],
                ['b', 200, 300, 20],
              ] as const)) {
            records.push({
              type: 'token_usage_record',
              timestamp: new Date().toISOString(),
              payload: {
                thread_id: 'live-thread',
                turn_id: 'turn',
                response_id: id,
                usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 10 },
                turn_token_usage: {
                  input_tokens: total,
                  cached_input_tokens: 0,
                  output_tokens: output,
                },
              },
            });
          }
          if (terminal)
            records.push({
              type: 'event_msg',
              payload: { type: 'task_complete', last_agent_message: 'Done' },
            });
          const dir = join(host, '2026', '11', '13');
          await mkdir(dir, { recursive: true });
          options?.assertCurrent?.();
          await writeFile(
            join(dir, 'rollout-live-thread.jsonl'),
            `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
          );
        },
      );
      const run = (async () => {
        for await (const event of runtime.spawn({
          podId: 'pod',
          containerId: 'container-123',
          task: 'Work',
          model: 'gpt-6.1-sol',
          reasoningEffort: 'auto',
          workDir: '/workspace',
          env: {},
          executionTarget: 'sandbox',
        })) {
          events.push(event);
          if (event.type === 'usage' && event.totalInputTokens === 300) measured();
          if (event.type === 'complete') {
            completed();
            if (holdCompletion) await completionReleased;
          }
        }
      })();
      (handle.stdout as PassThrough).write(
        `${JSON.stringify({ type: 'thread.started', thread_id: 'live-thread' })}\n`,
      );
      const heartbeat = setInterval(() => {
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Still working' } })}\n`,
        );
      }, 2);
      try {
        await withTimeout(usageObserved, 2000);
        expect(events.some((e) => e.type === 'complete')).toBe(false);
        expect(events.some((e) => e.type === 'reasoning')).toBe(true);
        clearInterval(heartbeat);
        terminal = true;
        if (mode !== 'stdout-final') {
          await withTimeout(completionObserved, 2000);
          refuseSnapshots = true;
        }
        if (holdCompletion) vi.useFakeTimers();
        if (mode !== 'rollout-eof')
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 300, output_tokens: 20 } })}\n`,
          );
        (handle as unknown as { finish(): void }).finish();
        if (holdCompletion) {
          // The consumer already has native completion, but has not asked for
          // another event. Let the concurrent duplicate read finish without proof.
          await vi.waitFor(() => expect(duplicateReadStarted).toBe(true));
          await vi.advanceTimersByTimeAsync(150);
          releaseCompletion();
          vi.useRealTimers();
        }
        await withTimeout(run, 2000);
        expect(events.filter((e) => e.type === 'error' && e.fatal)).toEqual([]);
        expect(events.filter((e) => e.type === 'complete')).toHaveLength(1);
        expect(
          events
            .filter((e) => e.type === 'usage')
            .map((e) => (e.type === 'usage' ? e.totalInputTokens : 0)),
        ).toEqual([100, 300]);
        expect(handle.kill).not.toHaveBeenCalled();
      } finally {
        if (holdCompletion) {
          releaseCompletion();
          vi.useRealTimers();
        }
        clearInterval(heartbeat);
        (handle as unknown as { finish(): void }).finish();
        handle.stdout.destroy();
        handle.stderr.destroy();
        await run.catch(() => {});
        env.forEach((key, i) => {
          restoreEnv(key, previous[i]);
        });
        await rm(root, { recursive: true, force: true });
      }
    });

    it('refuses historical sandbox replay when stdout never identifies the active session', async () => {
      const root = await mkdtemp(join(tmpdir(), 'codex-sandbox-unknown-session-'));
      const previous = process.env.AUTOPOD_CODEX_STATE_DIR;
      process.env.AUTOPOD_CODEX_STATE_DIR = root;
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(async (_id, _path, host) => {
        const dir = join(host, '2026', '11', '13');
        await mkdir(dir, { recursive: true });
        await writeFile(
          join(dir, 'rollout-old-thread.jsonl'),
          [
            { type: 'session_meta', payload: { id: 'old-thread', cli_version: '0.160.1' } },
            {
              type: 'token_usage_record',
              payload: {
                thread_id: 'old-thread',
                turn_id: 'old-turn',
                response_id: 'old-response',
                usage: { input_tokens: 100, output_tokens: 10 },
                turn_token_usage: { input_tokens: 100, output_tokens: 10 },
              },
            },
            {
              type: 'event_msg',
              payload: { type: 'task_complete', last_agent_message: 'Old task' },
            },
          ]
            .map((row) => JSON.stringify(row))
            .join('\n'),
        );
      });
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo('old-thread', { executionTarget: 'sandbox' }),
      );
      (handle as unknown as { finish(code: number): void }).finish(1);
      try {
        const events: AgentEvent[] = [];
        for await (const event of runtime.spawn({
          podId: 'pod',
          containerId: 'container-123',
          task: 'New task',
          model: 'gpt-6.1-sol',
          reasoningEffort: 'auto',
          workDir: '/workspace',
          env: {},
          executionTarget: 'sandbox',
        }))
          events.push(event);
        expect(events.some((e) => e.type === 'complete' || e.type === 'usage')).toBe(false);
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'error',
            fatal: true,
            message: 'Codex process exited with code 1',
          }),
        );
        expect(cm.extractDirectoryFromContainer).not.toHaveBeenCalled();
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previous);
        await rm(root, { recursive: true, force: true });
      }
    });

    it.each([
      'suspend',
      'generation',
    ] as const)('does not accept a late sandbox completion after %s', async (change) => {
      const root = await mkdtemp(join(tmpdir(), 'codex-sandbox-cancel-'));
      const previous = process.env.AUTOPOD_CODEX_STATE_DIR;
      process.env.AUTOPOD_CODEX_STATE_DIR = root;
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const repo = createMockPodRepo(null, { executionTarget: 'sandbox', lifecycleGeneration: 1 });
      const current = repo.getOrThrow('pod');
      vi.mocked(repo.getOrThrow).mockReturnValue(current);
      const runtime = new CodexRuntime(logger, cm, repo);
      let opened = () => {};
      let release = () => {};
      const started = new Promise<void>((resolve) => {
        opened = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      let published = false;
      vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(
        async (_id, _path, _host, _excludes, options) => {
          opened();
          await waiting;
          options?.assertCurrent?.();
          published = true;
        },
      );
      const events: AgentEvent[] = [];
      const run = (async () => {
        for await (const event of runtime.spawn({
          podId: 'pod',
          containerId: 'container-123',
          task: 'Finish',
          model: 'gpt-6.1-sol',
          reasoningEffort: 'auto',
          workDir: '/workspace',
          env: {},
          executionTarget: 'sandbox',
        }))
          events.push(event);
      })();
      (handle.stdout as PassThrough).write(
        `${JSON.stringify({ type: 'thread.started', thread_id: 'thread' })}\n`,
      );
      (handle.stdout as PassThrough).write(
        `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 300, output_tokens: 20 } })}\n`,
      );
      (handle as unknown as { finish(): void }).finish();
      try {
        await withTimeout(started, 2000);
        if (change === 'suspend') await runtime.suspend('pod');
        else current.lifecycleGeneration++;
        release();
        await withTimeout(run, 2000);
        expect(published).toBe(false);
        expect(events.some((e) => e.type === 'complete')).toBe(false);
        expect(events.some((e) => e.type === 'usage')).toBe(false);
      } finally {
        release();
        handle.stdout.destroy();
        handle.stderr.destroy();
        await run.catch(() => {});
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previous);
        await rm(root, { recursive: true, force: true });
      }
    });

    it('deduplicates usage across stdout and rollout recovery', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPollMs = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-runtime-dual-complete-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '10';

      try {
        const podId = 'dual-complete';
        const rolloutDir = join(tmpRoot, podId, '2026', '07', '12');
        await mkdir(rolloutDir, { recursive: true });
        await writeFile(
          join(rolloutDir, 'rollout-2026-07-12T15-00-00-thread-123.jsonl'),
          [
            JSON.stringify({
              timestamp: '2026-07-12T15:00:00.000Z',
              type: 'event_msg',
              payload: {
                type: 'token_count',
                info: {
                  total_token_usage: {
                    input_tokens: 120,
                    cached_input_tokens: 20,
                    output_tokens: 30,
                  },
                  last_token_usage: {
                    input_tokens: 120,
                    cached_input_tokens: 20,
                    output_tokens: 30,
                  },
                },
              },
            }),
            JSON.stringify({
              timestamp: '2026-07-12T15:00:01.000Z',
              type: 'event_msg',
              payload: { type: 'task_complete', last_agent_message: 'Finished from rollout.' },
            }),
          ].join('\n'),
        );

        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
        const iterator = runtime
          .spawn({
            podId,
            task: 'Finish once',
            model: 'gpt-5.5',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            containerId: 'container-123',
            env: {},
          })
          [Symbol.asyncIterator]();

        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-123' })}\n`,
        );
        const sessionEvent = await withTimeout(iterator.next(), 1_000);
        expect(sessionEvent.value).toMatchObject({ type: 'status', sessionId: 'thread-123' });
        const first = await withTimeout(iterator.next(), 1_000);
        expect(first.value).toMatchObject({ type: 'complete', result: 'Finished from rollout.' });

        (handle.stdout as PassThrough).write(
          `${JSON.stringify({
            type: 'item.completed',
            item: { id: 'item-1', type: 'agent_message', text: 'Finished from stdout.' },
          })}\n`,
        );
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({
            type: 'turn.completed',
            usage: {
              input_tokens: 120,
              cached_input_tokens: 20,
              output_tokens: 30,
              reasoning_output_tokens: 5,
            },
          })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);

        const events: AgentEvent[] = [sessionEvent.value as AgentEvent, first.value as AgentEvent];
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          events.push(next.value);
        }

        const completions = events.filter((event) => event.type === 'complete');
        expect(completions).toHaveLength(1);
        expect(completions[0]).toMatchObject({
          totalInputTokens: 120,
          totalOutputTokens: 30,
          costUsd: expect.any(Number),
        });
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'status', sessionId: 'thread-123' }),
            expect.objectContaining({ type: 'reasoning', text: 'Finished from stdout.' }),
          ]),
        );
      } finally {
        if (previousStateDir === undefined) {
          // biome-ignore lint/performance/noDelete: tests must restore absent env vars exactly
          delete process.env.AUTOPOD_CODEX_STATE_DIR;
        } else {
          process.env.AUTOPOD_CODEX_STATE_DIR = previousStateDir;
        }
        if (previousPollMs === undefined) {
          // biome-ignore lint/performance/noDelete: tests must restore absent env vars exactly
          delete process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
        } else {
          process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = previousPollMs;
        }
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('yields rollout MCP tool events while stdout is still open', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPollMs = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-runtime-live-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '10';

      try {
        const podId = 'rollout-live';
        const rolloutDir = join(tmpRoot, podId, '2026', '05', '26');
        const rolloutPath = join(rolloutDir, 'rollout-2026-05-26T15-31-16-019e64e9.jsonl');
        await mkdir(rolloutDir, { recursive: true });

        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
        const iterator = runtime
          .spawn({
            podId,
            task: 'Deploy',
            model: 'gpt-5.5',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            containerId: 'container-123',
            env: {},
          })
          [Symbol.asyncIterator]();

        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ type: 'thread.started', thread_id: '019e64e9' })}\n`,
        );
        const sessionEvent = await withTimeout(iterator.next(), 1_000);
        expect(sessionEvent.value).toMatchObject({ type: 'status', sessionId: '019e64e9' });
        const firstEvent = withTimeout(iterator.next(), 1_000);
        setTimeout(() => {
          void writeFile(
            rolloutPath,
            [
              JSON.stringify({
                timestamp: '2026-05-26T15:31:40.000Z',
                type: 'event_msg',
                payload: {
                  type: 'mcp_tool_call_end',
                  call_id: 'call-deploy',
                  invocation: {
                    server: 'escalation',
                    tool: 'run_deploy_script',
                    arguments: { script_path: 'infra/azure/acr-deploy.sh' },
                  },
                  result: { Ok: { content: [{ type: 'text', text: 'exit 0' }] } },
                },
              }),
              JSON.stringify({
                timestamp: '2026-05-26T15:31:41.000Z',
                type: 'event_msg',
                payload: {
                  type: 'task_complete',
                  last_agent_message: 'Deployment complete',
                },
              }),
            ].join('\n'),
          );
        }, 20);

        const first = await firstEvent;
        expect(first.done).toBe(false);
        expect(first.value).toMatchObject({
          type: 'tool_use',
          tool: 'mcp__escalation__run_deploy_script',
          input: expect.objectContaining({
            call_id: 'call-deploy',
            server: 'escalation',
            script_path: 'infra/azure/acr-deploy.sh',
          }),
          output: expect.stringContaining('exit 0'),
        });

        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
        const rest: AgentEvent[] = [];
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          rest.push(next.value);
        }

        expect(rest).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'complete',
              result: 'Deployment complete',
            }),
          ]),
        );
      } finally {
        if (previousStateDir === undefined) {
          // biome-ignore lint/performance/noDelete: tests must restore absent env vars exactly
          delete process.env.AUTOPOD_CODEX_STATE_DIR;
        } else {
          process.env.AUTOPOD_CODEX_STATE_DIR = previousStateDir;
        }
        if (previousPollMs === undefined) {
          // biome-ignore lint/performance/noDelete: tests must restore absent env vars exactly
          delete process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
        } else {
          process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = previousPollMs;
        }
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('emits timestamp-less growing rollout records once', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPollMs = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-runtime-growing-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '10';

      try {
        const podId = 'growing-rollout';
        const rolloutDir = join(tmpRoot, podId, '2026', '07', '15');
        const rolloutPath = join(rolloutDir, 'rollout-2026-07-15T20-00-00-thread-grow.jsonl');
        await mkdir(rolloutDir, { recursive: true });
        await writeFile(
          rolloutPath,
          `${JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'function_call',
              name: 'exec_command',
              call_id: 'call-first',
              arguments: JSON.stringify({ cmd: 'git status --short' }),
            },
          })}\n`,
        );

        const handle = createMockHandle();
        const runtime = new CodexRuntime(
          logger,
          createMockContainerManager(handle),
          createMockPodRepo(),
        );
        const iterator = runtime
          .spawn({
            podId,
            task: 'Tail a growing rollout once',
            model: 'gpt-5.5',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            containerId: 'container-123',
            env: {},
          })
          [Symbol.asyncIterator]();

        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ type: 'thread.started', thread_id: 'thread-grow' })}\n`,
        );
        const sessionEvent = await withTimeout(iterator.next(), 1_000);
        expect(sessionEvent.value).toMatchObject({ type: 'status', sessionId: 'thread-grow' });
        const first = await withTimeout(iterator.next(), 1_000);
        expect(first.value).toMatchObject({
          type: 'tool_use',
          input: expect.objectContaining({ call_id: 'call-first' }),
        });

        await appendFile(
          rolloutPath,
          `${[
            JSON.stringify({
              type: 'response_item',
              payload: {
                type: 'function_call',
                name: 'exec_command',
                call_id: 'call-second',
                arguments: JSON.stringify({ cmd: 'git diff --stat' }),
              },
            }),
            JSON.stringify({
              type: 'event_msg',
              payload: { type: 'task_complete', last_agent_message: 'Tail complete.' },
            }),
          ].join('\n')}\n`,
        );

        const second = await withTimeout(iterator.next(), 1_000);
        expect(second.value).toMatchObject({
          type: 'tool_use',
          input: expect.objectContaining({ call_id: 'call-second' }),
        });
        const complete = await withTimeout(iterator.next(), 1_000);
        expect(complete.value).toMatchObject({ type: 'complete', result: 'Tail complete.' });

        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
        const events = [first.value, second.value, complete.value] as AgentEvent[];
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          events.push(next.value);
        }

        const callIds = events.flatMap((event) => {
          if (event.type !== 'tool_use') return [];
          const callId = event.input.call_id;
          return typeof callId === 'string' ? [callId] : [];
        });
        expect(callIds).toEqual(['call-first', 'call-second']);
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', previousPollMs);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('preserves partial and repeated rollout records', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPollMs = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-runtime-partial-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '10';

      const abort = new AbortController();
      try {
        const podId = 'partial-rollout';
        const rolloutDir = join(tmpRoot, podId, '2026', '07', '15');
        const rolloutPath = join(rolloutDir, 'rollout-2026-07-15T20-00-00-thread-partial.jsonl');
        const repeated = JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            call_id: 'call-repeat',
            arguments: JSON.stringify({ cmd: 'git status --short' }),
          },
        });
        const split = JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            call_id: 'call-split',
            arguments: JSON.stringify({ cmd: 'git diff --stat' }),
          },
        });
        const splitAt = Math.floor(split.length / 2);
        await mkdir(rolloutDir, { recursive: true });
        await writeFile(rolloutPath, `${repeated}\n${split.slice(0, splitAt)}`);

        const runtime = new CodexRuntime(
          logger,
          createMockContainerManager(createMockHandle()),
          createMockPodRepo(),
        );
        runtime.codexSessionIds.set(podId, 'thread-partial');
        // biome-ignore lint/suspicious/noExplicitAny: focused coverage of the rollout tailer
        const iterator = (runtime as any)
          .pollLatestRollout(podId, abort.signal, 'gpt-5.5')
          [Symbol.asyncIterator]() as AsyncIterator<AgentEvent>;

        const first = await withTimeout(iterator.next(), 1_000);
        expect(first.value).toMatchObject({
          type: 'tool_use',
          input: expect.objectContaining({ call_id: 'call-repeat' }),
        });

        await appendFile(rolloutPath, `${split.slice(splitAt)}\n${repeated}\n`);

        const second = await withTimeout(iterator.next(), 1_000);
        const third = await withTimeout(iterator.next(), 1_000);
        expect([second.value, third.value]).toEqual([
          expect.objectContaining({
            type: 'tool_use',
            input: expect.objectContaining({ call_id: 'call-split' }),
          }),
          expect.objectContaining({
            type: 'tool_use',
            input: expect.objectContaining({ call_id: 'call-repeat' }),
          }),
        ]);
      } finally {
        abort.abort();
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', previousPollMs);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  it('requires a tracked native handle for a live-usage stop', async () => {
    const handle = createMockHandle();
    const runtime = new CodexRuntime(
      logger,
      createMockContainerManager(handle),
      createMockPodRepo(),
    );
    await expect(runtime.suspendForUsage('untracked')).rejects.toMatchObject({
      code: 'EXEC_EXIT_UNVERIFIED',
    });
    expect(handle.kill).not.toHaveBeenCalled();
  });

  describe('sandbox task-summary observation', () => {
    async function until(check: () => boolean) {
      // Let actual rollout filesystem I/O settle without advancing observation time.
      const deadline = process.hrtime.bigint() + 1_000_000_000n;
      while (!check()) {
        if (process.hrtime.bigint() >= deadline) throw new Error('Summary fixture did not settle');
        await realDelay(1);
      }
    }

    async function observe(
      options: { resume?: boolean; discover?: boolean; pollMs?: number; idleMs?: number } = {},
    ) {
      const podId = 'summary-window';
      const session = 'summary-window-thread';
      const root = await mkdtemp(join(tmpdir(), 'autopod-codex-summary-window-'));
      const dir = join(root, podId);
      await mkdir(dir);
      const rollout = join(dir, `rollout-${session}.jsonl`);
      const jsonl = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
      const timestamped = (row: object) => ({ timestamp: new Date().toISOString(), ...row });
      const terminal = (result: string) => ({
        type: 'event_msg',
        payload: { type: 'task_complete', last_agent_message: result },
      });
      const usage = (id: string, input: number, turnId = 'current-turn') => ({
        type: 'token_usage_record',
        payload: {
          thread_id: session,
          turn_id: turnId,
          response_id: id,
          usage: { input_tokens: input, output_tokens: 7 },
          turn_token_usage: { input_tokens: input, output_tokens: 7 },
        },
      });
      const historical = [usage('old', 1000, 'old-turn'), terminal('Prior turn')].map((row) => ({
        ...row,
        timestamp: '2020-01-01T00:00:00Z',
      }));
      if (options.resume && !options.discover) await writeFile(rollout, jsonl(historical));
      else if (!options.discover) await writeFile(rollout, '');
      vi.stubEnv('AUTOPOD_CODEX_STATE_DIR', root);
      vi.stubEnv('AUTOPOD_CODEX_SUMMARY_GRACE_MS', undefined);
      vi.stubEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', String(options.pollMs ?? 300_000));
      vi.stubEnv('AUTOPOD_CODEX_SANDBOX_IDLE_RECOVERY_MS', String(options.idleMs ?? 300_000));
      vi.stubEnv('AUTOPOD_CODEX_SUMMARY_RECOVERY_TIMEOUT_MS', '30000');
      vi.stubEnv('AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS', '30000');
      vi.stubEnv('AUTOPOD_EXIT_CODE_TIMEOUT_MS', '20');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });

      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const summaries = createTaskSummaryEventBus();
      const history: { reason: string; at: number }[] = [];
      const testLogger = pino({ level: 'silent' });
      const warnings = vi.spyOn(testLogger, 'warn').mockImplementation((entry) => {
        if (typeof entry === 'object' && entry && 'reason' in entry)
          history.push({ reason: String(entry.reason), at: performance.now() });
      });
      const repo = createMockPodRepo(options.resume ? session : null, {
        executionTarget: 'sandbox',
      });
      const runtime = new CodexRuntime(testLogger, cm, repo, summaries.eventBus, {
        requestSandboxExitReceipt: true,
      });
      const events: AgentEvent[] = [];
      let settled = false;
      let onEvent: (event: AgentEvent) => void | Promise<void> = () => {};
      let unpause = () => {};
      const stream = options.resume
        ? runtime.resume(podId, 'Continue', 'container-123')
        : runtime.spawn({
            podId,
            containerId: 'container-123',
            task: 'Observe same invocation',
            model: 'gpt-6.1-sol',
            reasoningEffort: 'auto',
            workDir: '/workspace',
            env: {},
            executionTarget: 'sandbox',
          });
      const run = (async () => {
        for await (const event of stream) {
          events.push(event);
          await onEvent(event);
        }
      })().finally(() => {
        settled = true;
      });
      void run.catch(() => {});
      const stdout = handle.stdout as PassThrough;
      const send = (row: object) => stdout.write(jsonl([row]));
      const finish = (code = 0) =>
        (handle as unknown as { finish(code: number): void }).finish(code);
      const append = (...rows: object[]) => appendFile(rollout, jsonl(rows.map(timestamped)));
      const snapshot = vi.mocked(cm.extractDirectoryFromContainer);
      const complete = () => events.filter((event) => event.type === 'complete');
      const fatal = () => events.filter((event) => event.type === 'error' && event.fatal);
      const checkOneLaunch = () => {
        expect(cm.execStreaming).toHaveBeenCalledOnce();
        expect(repo.codexInterruptionRetries?.admit).not.toHaveBeenCalled();
      };
      return {
        events,
        history,
        warnings,
        snapshot,
        rollout,
        handle,
        stdout,
        send,
        finish,
        append,
        complete,
        fatal,
        checkOneLaunch,
        appendHistorical: () => appendFile(rollout, jsonl(historical)),
        appendUsage: () => append(usage('a', 100)),
        appendTerminal: () => append(terminal('Current turn')),
        appendProof: () => append(usage('a', 100), terminal('Current turn')),
        unrelatedProof: () => writeFile(join(dir, 'rollout-unrelated.jsonl'), jsonl(historical)),
        async start() {
          await summaries.whenSubscribed;
          send({ type: 'thread.started', thread_id: session });
          await until(() =>
            events.some((event) => event.type === 'status' && event.sessionId === session),
          );
          summaries.emitTaskSummary(podId);
          await vi.advanceTimersByTimeAsync(0);
        },
        async at(ms: number) {
          await vi.advanceTimersByTimeAsync(ms - performance.now());
        },
        toolRow(id: string) {
          return timestamped({
            type: 'item.completed',
            item: { type: 'command_execution', id, aggregated_output: 'Synthetic tool result' },
          });
        },
        async tool(id: string) {
          send(this.toolRow(id));
          await until(
            () =>
              fatal().length > 0 ||
              events.some((event) => event.type === 'tool_use' && event.input.call_id === id),
          );
          expect(fatal()).toEqual([]);
        },
        holdOnStatus() {
          const gate = new Promise<void>((resolve) => {
            unpause = resolve;
          });
          onEvent = (event) =>
            event.type === 'status' && event.message === 'Warning: hold' ? gate : undefined;
          send({ type: 'event_msg', payload: { type: 'warning', message: 'hold' } });
          return () => unpause();
        },
        onEvent(fn: typeof onEvent) {
          onEvent = fn;
        },
        async done() {
          await until(() => settled);
          await run;
          checkOneLaunch();
        },
        stop: () => runtime.suspend(podId),
        async dispose() {
          unpause();
          finish();
          await runtime.suspend(podId).catch(() => {});
          stdout.destroy();
          handle.stderr.destroy();
          vi.useRealTimers();
          vi.unstubAllEnvs();
          await rm(root, { recursive: true, force: true });
        },
      };
    }

    it.each([
      { toolsAt: [31_000, 34_000], proofAt: 42_000, name: 'incident shape' },
      { toolsAt: [34_000, 59_000, 83_000], proofAt: 105_000, name: 'quiet extensions' },
    ])('accepts delayed native proof on the same invocation ($name)', async ({
      toolsAt,
      proofAt,
    }) => {
      const f = await observe();
      try {
        await f.start();
        for (const ms of toolsAt) {
          await f.at(ms);
          expect(f.fatal()).toEqual([]);
          expect(f.history).toEqual([]);
          await f.tool(`tool-${ms}`);
        }
        await f.at(proofAt);
        expect(f.complete()).toEqual([]);
        await f.appendProof();
        f.send({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 7 } });
        f.finish();
        await f.done();
        expect(f.fatal()).toEqual([]);
        expect(f.history).toEqual([]);
        expect(f.complete()).toEqual([
          expect.objectContaining({ totalInputTokens: 100, totalOutputTokens: 7 }),
        ]);
        expect(f.handle.kill).not.toHaveBeenCalled();
      } finally {
        await f.dispose();
      }
    });

    it.each([
      { repeated: true, deadline: 60_000 },
      { repeated: false, deadline: 64_000 },
    ])('settles at the quiet deadline, not at every status or duplicate ($deadline ms)', async ({
      repeated,
      deadline,
    }) => {
      const f = await observe();
      try {
        await f.start();
        const duplicate = f.toolRow('duplicate');
        if (repeated) f.send(duplicate);
        for (const ms of [10_000, 20_000, 34_000, 45_000, 59_000]) {
          await f.at(ms);
          f.send({ type: 'event_msg', payload: { type: 'warning', message: `Status ${ms}` } });
          if (repeated) f.send(duplicate);
          if (!repeated && ms === 34_000) await f.tool('meaningful');
        }
        await f.at(deadline - 1);
        expect(f.history).toEqual([]);
        await f.at(deadline);
        await f.done();
        expect(f.history).toEqual([{ reason: 'quiet', at: deadline }]);
        expect(f.complete()).toEqual([]);
        expect(f.fatal()).toEqual([
          expect.objectContaining({
            message: expect.stringContaining('no terminal completion proof'),
          }),
        ]);
        expect(f.events.filter((event) => event.type === 'tool_use')).toHaveLength(1);
      } finally {
        await f.dispose();
      }
    });

    it('checks the hard deadline even when a busy stdout outruns the summary timer', async () => {
      const f = await observe();
      try {
        await f.start();
        for (const ms of [25_000, 50_000, 75_000, 100_000, 119_000]) {
          await f.at(ms);
          await f.tool(`busy-${ms}`);
        }
        expect(f.history).toEqual([]);
        // Simulate elapsed monotonic time while the timer callback cannot run.
        f.onEvent((event) => {
          if (event.type === 'tool_use' && event.input.call_id === 'cross')
            vi.spyOn(performance, 'now').mockReturnValue(120_000);
        });
        f.send(f.toolRow('cross'));
        for (let i = 0; i < 80; i++) f.send(f.toolRow(`chatter-${i}`));
        await f.done();
        expect(f.history).toEqual([{ reason: 'hard', at: 120_000 }]);
        expect(f.complete()).toEqual([]);
        expect(f.fatal()).toHaveLength(1);
        expect(
          f.events.some(
            (event) => event.type === 'tool_use' && event.input.call_id === 'chatter-79',
          ),
        ).toBe(false);
      } finally {
        await f.dispose();
      }
    });

    it('delivers a prefetched rollout terminal even if the final read sees no new bytes', async () => {
      const f = await observe({ pollMs: 59_000 });
      try {
        await f.start();
        await f.at(58_000);
        const release = f.holdOnStatus();
        await until(() =>
          f.events.some((event) => event.type === 'status' && event.message === 'Warning: hold'),
        );
        // The malformed fixture sentinel tells us the poller has already taken
        // the delta. Its first usable event is usage, not the terminal behind it.
        await appendFile(f.rollout, 'poll-read-barrier\n');
        await f.appendProof();
        await f.at(59_000);
        await until(() =>
          f.warnings.mock.calls.some(([entry]) =>
            JSON.stringify(entry).includes('poll-read-barrier'),
          ),
        );
        await f.at(60_000);
        release();
        await until(() => f.complete().length > 0);
        f.finish();
        await f.done();
        expect(f.history).toEqual([{ reason: 'quiet', at: 60_000 }]);
        expect(f.fatal()).toEqual([]);
        expect(f.complete()).toEqual([
          expect.objectContaining({
            result: 'Current turn',
            totalInputTokens: 100,
            totalOutputTokens: 7,
          }),
        ]);
      } finally {
        await f.dispose();
      }
    });

    it.each([
      false,
      true,
    ])('defers to an in-flight stdout native proof read (mirror catches up: %s)', async (proof) => {
      const f = await observe();
      try {
        await f.start();
        await f.at(59_000);
        await f.appendUsage();
        f.send({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 7 } });
        await until(() => f.snapshot.mock.calls.length > 0);
        await f.at(60_000);
        await until(() => f.history.length === 1);
        expect(f.history).toEqual([{ reason: 'quiet', at: 60_000 }]);
        expect(f.fatal()).toEqual([]);
        if (proof) {
          await f.appendTerminal();
          f.finish();
          await f.at(61_000);
        } else {
          // The original final-usage timeout remains authoritative, not a
          // fresh 30s window starting at the summary observation deadline.
          f.finish();
          for (let ms = 89_050; ms <= 89_500 && f.complete().length === 0; ms += 50) {
            await f.at(ms);
            await realDelay(1);
          }
        }
        await f.done();
        if (proof) {
          expect(f.fatal()).toEqual([]);
          expect(f.complete()).toEqual([
            expect.objectContaining({ totalInputTokens: 100, totalOutputTokens: 7 }),
          ]);
        } else {
          expect(f.fatal()).toEqual([]);
          expect(f.complete()).toEqual([expect.objectContaining({ usageIncomplete: true })]);
          expect(f.complete()[0]).not.toHaveProperty('totalInputTokens');
        }
      } finally {
        await f.dispose();
      }
    });

    it('counts unique idle-rollout file activity, not the snapshot itself', async () => {
      const f = await observe({ idleMs: 34_000 });
      try {
        f.snapshot.mockImplementationOnce(async () => {
          await f.append({
            type: 'item.completed',
            item: { type: 'file_change', changes: [{ path: 'example.ts', kind: 'update' }] },
          });
        });
        await f.start();
        await f.at(34_000);
        await until(() => f.events.some((event) => event.type === 'file_change'));
        await f.at(63_999);
        expect(f.history).toEqual([]);
        await f.at(64_000);
        await f.done();
        expect(f.history).toEqual([{ reason: 'quiet', at: 64_000 }]);
        expect(f.fatal()).toHaveLength(1);
        expect(f.complete()).toEqual([]);
      } finally {
        await f.dispose();
      }
    });

    it('bounds the final snapshot independently of the observation deadline', async () => {
      const f = await observe();
      try {
        f.snapshot.mockImplementationOnce(() => new Promise(() => {}));
        await f.start();
        await f.at(60_000);
        await until(() => f.snapshot.mock.calls.length === 1);
        await f.at(89_999);
        expect(f.fatal()).toEqual([]);
        await f.at(90_000);
        await f.done();
        expect(f.complete()).toEqual([]);
        expect(f.fatal()).toEqual([
          expect.objectContaining({ message: expect.stringContaining('timed out') }),
        ]);
        expect(f.snapshot.mock.calls[0]?.[4]?.signal?.aborted).toBe(true);
        expect(f.snapshot).toHaveBeenCalledOnce();
      } finally {
        await f.dispose();
      }
    });

    it('cancels the final sandbox snapshot on suspension without accepting late proof', async () => {
      const f = await observe();
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        f.snapshot.mockImplementationOnce(async (_id, _from, _to, _excludes, options) => {
          await held;
          options?.assertCurrent?.();
          await f.appendProof();
        });
        await f.start();
        await f.at(60_000);
        await until(() => f.snapshot.mock.calls.length > 0);
        const signal = f.snapshot.mock.calls[0]?.[4]?.signal;
        expect(signal?.aborted).toBe(false);
        await f.stop();
        release();
        await f.done();
        expect(signal?.aborted).toBe(true);
        expect(f.complete()).toEqual([]);
        expect(f.fatal()).toEqual([]);
        await f.at(120_000);
        expect(f.snapshot).toHaveBeenCalledOnce();
      } finally {
        release();
        await f.dispose();
      }
    });

    it.each([
      false,
      true,
    ])('refuses stale same-thread and unrelated proof (first discovery: %s)', async (discover) => {
      const f = await observe({ resume: true, discover });
      try {
        await f.start();
        await f.unrelatedProof();
        await f.at(34_000);
        await f.appendHistorical();
        await f.tool('current-activity');
        await f.at(63_999);
        expect(f.history).toEqual([]);
        await f.at(64_000);
        await f.done();
        expect(f.history).toEqual([{ reason: 'quiet', at: 64_000 }]);
        expect(f.fatal()).toHaveLength(1);
        expect(f.complete()).toEqual([]);
        expect(f.events.some((event) => event.type === 'usage')).toBe(false);
      } finally {
        await f.dispose();
      }
    });

    it.each([
      false,
      true,
    ])('checks EOF immediately; terminal proof cannot substitute for exit (proof: %s)', async (proof) => {
      const f = await observe();
      try {
        await f.start();
        await f.at(10_000);
        if (proof) {
          f.handle.exitCode = new Promise(() => {});
          vi.mocked(f.handle.kill).mockRejectedValue(new Error('Cannot verify stop'));
          await f.appendProof();
          f.stdout.end();
          await until(() => f.complete().length === 1);
          await vi.advanceTimersByTimeAsync(21);
        } else {
          f.finish();
        }
        await f.done();
        expect(f.history).toEqual([{ reason: 'eof', at: 10_000 }]);
        expect(f.complete()).toHaveLength(proof ? 1 : 0);
        expect(f.fatal()).toEqual([
          expect.objectContaining(
            proof
              ? { executionTermination: 'unverified' }
              : { message: expect.stringContaining('no terminal completion proof') },
          ),
        ]);
      } finally {
        await f.dispose();
      }
    });
  });

  describe('resume', () => {
    it.each([
      'root',
      'fix',
    ])('does not reset automatic interruption recovery after disk restart for %s', async (nextPodId) => {
      const db = createTestDb();
      insertTestProfile(db);
      const repo = createPodRepository(db);
      for (const [id, parent] of [
        ['root', null],
        ['fix', 'root'],
      ] as const) {
        repo.insert({
          id,
          profileName: 'test-profile',
          task: 'Recover',
          status: 'running',
          model: 'model',
          runtime: 'codex',
          executionTarget: 'local',
          branch: id,
          userId: 'user',
          maxValidationAttempts: 3,
          skipValidation: false,
          outputMode: 'pr',
          linkedPodId: parent,
        });
        repo.update(id, { containerId: 'container-123', codexSessionId: `session-${id}` });
      }
      const interrupted = () => {
        const handle = createMockHandle();
        (handle.stdout as PassThrough).end(
          `${JSON.stringify({ id: 'abort', msg: { type: 'turn_aborted', reason: 'interrupted', turn_id: 'turn' } })}\n`,
        );
        (handle as StreamingExecResult & { finish(code: number): void }).finish(0);
        return handle;
      };
      const complete = () => {
        const handle = createMockHandle();
        (handle.stdout as PassThrough).end(
          `${JSON.stringify({ id: 'complete', msg: { type: 'task_complete', turn_id: 'recovered', last_agent_message: 'Recovered' } })}\n`,
        );
        (handle as StreamingExecResult & { finish(code: number): void }).finish(0);
        return handle;
      };
      const cm = createMockContainerManager(interrupted());
      vi.mocked(cm.execStreaming)
        .mockResolvedValueOnce(interrupted())
        .mockResolvedValueOnce(complete());
      const collect = async (runtime: CodexRuntime, podId: string) => {
        const events: AgentEvent[] = [];
        for await (const event of runtime.resume(podId, 'Continue', 'container-123'))
          events.push(event);
        return events;
      };
      const directory = await mkdtemp(join(tmpdir(), 'codex-task-recovery-'));
      let reopened: Database.Database | undefined;
      try {
        expect(await collect(new CodexRuntime(logger, cm, repo), 'root')).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'complete' })]),
        );
        expect(cm.execStreaming).toHaveBeenCalledTimes(2);
        await writeFile(join(directory, 'state.db'), db.serialize());
        db.close();
        reopened = openTestDiskDatabase(join(directory, 'state.db'));
        const nextRepo = createPodRepository(reopened);
        vi.mocked(cm.execStreaming)
          .mockResolvedValueOnce(interrupted())
          .mockResolvedValueOnce(complete());
        const events = await collect(new CodexRuntime(logger, cm, nextRepo), nextPodId);
        expect(cm.execStreaming).toHaveBeenCalledTimes(3);
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'error',
              fatal: true,
              message: expect.stringContaining('task-wide Codex interruption recovery'),
            }),
          ]),
        );
        const ledger = nextRepo.codexInterruptionRetries;
        if (!ledger) throw new Error('Missing durable recovery ledger');
        ledger.authorize(
          nextPodId,
          'extend-recovery',
          'Inspected prior work and response before another inner recovery',
          { type: 'human', userId: 'operator' },
        );
        vi.mocked(cm.execStreaming)
          .mockReset()
          .mockResolvedValueOnce(interrupted())
          .mockResolvedValueOnce(complete());
        expect(await collect(new CodexRuntime(logger, cm, nextRepo), nextPodId)).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'complete' })]),
        );
        expect(cm.execStreaming).toHaveBeenCalledTimes(2);
        expect(ledger.state(nextPodId)).toMatchObject({
          admissionCount: 2,
          executedCount: 2,
          latest: { retryKind: 'override', outcome: 'pass' },
        });
        expect(ledger.state(nextPodId).authorizations[0]?.usedByAttemptId).toBeTruthy();
        expect(reopened.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
        expect(reopened.pragma('foreign_key_check')).toEqual([]);
      } finally {
        if (db.open) db.close();
        reopened?.close();
        await rm(directory, { recursive: true, force: true });
      }
    });

    it.each([
      'generation',
      'binding',
      'question',
      'session',
      'budget',
    ] as const)('fences an inner recovery when %s changes during config preparation', async (change) => {
      const handle = createMockHandle();
      (handle.stdout as PassThrough).end(
        `${JSON.stringify({ id: 'abort', msg: { type: 'turn_aborted', reason: 'interrupted', turn_id: 'turn' } })}\n`,
      );
      (handle as StreamingExecResult & { finish(code: number): void }).finish(0);
      const cm = createMockContainerManager(handle);
      const repo = createMockPodRepo('session-123', { model: 'model', lifecycleGeneration: 1 });
      const current = repo.getOrThrow('pod');
      vi.mocked(repo.getOrThrow).mockImplementation(() => current);
      let calls = 0;
      // Local config preparation is the 0600 config upload; change state during the recovery's.
      vi.mocked(cm.writeFile).mockImplementation(async () => {
        calls++;
        if (calls === 2) {
          if (change === 'generation') current.lifecycleGeneration++;
          if (change === 'binding') current.model = 'replacement';
          if (change === 'question') current.status = 'awaiting_input';
          if (change === 'session') current.codexSessionId = 'replacement-session';
          if (change === 'budget')
            repo.taskExecutions = {
              snapshot: () => ({
                budgetCheck: { status: 'exhausted', reason: 'Task budget exhausted' },
              }),
            } as unknown as NonNullable<PodRepository['taskExecutions']>;
        }
      });
      const events: AgentEvent[] = [];
      for await (const event of new CodexRuntime(logger, cm, repo).spawn({
        podId: 'pod',
        task: 'Continue',
        containerId: 'container-123',
        model: 'model',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        env: {},
        mcpServers: [{ name: 'synthetic', url: 'http://fixture.invalid' }],
      }))
        events.push(event);
      expect(calls).toBe(2);
      expect(cm.execStreaming).toHaveBeenCalledTimes(1);
      expect(repo.codexInterruptionRetries?.start).not.toHaveBeenCalled();
      expect(repo.codexInterruptionRetries?.finish).toHaveBeenCalledWith(
        'recovery',
        'cancelled',
        null,
      );
      expect(events).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'error', fatal: true })]),
      );
    });
    it.each([
      ['verified', null],
      ['rejected', 'Termination verification failed.'],
      ['timed-out', 'Termination verification timed out'],
      [
        'AZURE_SANDBOX_CLEANUP_RECORD_UNAVAILABLE',
        'Termination verification failed (process record unavailable)',
      ],
      [
        'AZURE_SANDBOX_CLEANUP_IDENTITY_UNVERIFIED',
        'Termination verification failed (process record rejected or identity unverified)',
      ],
      [
        'AZURE_SANDBOX_CLEANUP_GROUP_UNVERIFIED',
        'Termination verification failed (process group absence unverified after bounded cleanup)',
      ],
      [
        'AZURE_SANDBOX_CLEANUP_UNKNOWN',
        'Termination verification failed (cleanup evidence unknown)',
      ],
    ] as const)('handles %s termination verification after an interrupted turn', async (outcome, diagnostic) => {
      const first = createMockHandle();
      first.exitCode = Promise.reject(
        new AutopodError('Unobserved exit', 'EXEC_EXIT_UNVERIFIED', 409),
      );
      void first.exitCode.catch(() => {});
      vi.mocked(first.kill).mockImplementation(async () => {
        if (outcome === 'rejected') throw new Error('private backend termination detail');
        if (outcome === 'timed-out') await new Promise<void>(() => {});
        if (outcome.startsWith('AZURE_SANDBOX_'))
          throw new AutopodError('private backend termination detail', outcome, 500);
      });
      (first.stdout as PassThrough).end(
        `${JSON.stringify({ id: 'abort', msg: { type: 'turn_aborted', reason: 'interrupted', turn_id: 't1' } })}\n`,
      );
      const second = createMockHandle();
      (second.stdout as PassThrough).end(
        `${JSON.stringify({ id: 'complete', msg: { type: 'task_complete', turn_id: 't2', last_agent_message: 'Recovered' } })}\n`,
      );
      (second as StreamingExecResult & { finish(code: number): void }).finish(0);
      const cm = createMockContainerManager(first);
      vi.mocked(cm.execStreaming).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const repo = createMockPodRepo('session-123', {
        executionTarget: outcome.startsWith('AZURE_SANDBOX_') ? 'sandbox' : 'local',
      });
      const events: AgentEvent[] = [];
      const timeoutKey = 'AUTOPOD_CODEX_STALLED_EXEC_KILL_TIMEOUT_MS';
      const previousTimeout = process.env[timeoutKey];
      process.env[timeoutKey] = '5';
      try {
        for await (const event of new CodexRuntime(logger, cm, repo).resume(
          'pod',
          'Continue',
          'container-123',
        ))
          events.push(event);
      } finally {
        restoreEnv(timeoutKey, previousTimeout);
      }
      expect(first.kill).toHaveBeenCalledTimes(1);
      expect(cm.execStreaming).toHaveBeenCalledTimes(diagnostic === null ? 2 : 1);
      if (diagnostic === null)
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'complete', result: 'Recovered' }),
          ]),
        );
      else {
        expect(events).toEqual([
          expect.objectContaining({
            type: 'error',
            fatal: true,
            message: expect.stringContaining(`could not be terminated safely. ${diagnostic}`),
            executionTermination: 'unverified',
          }),
        ]);
        expect(JSON.stringify(events)).not.toContain('private backend termination detail');
        expect(repo.codexInterruptionRetries?.admit).not.toHaveBeenCalled();
      }
    });

    it('automatically resumes one interrupted Codex turn', async () => {
      const firstHandle = createMockHandle();
      const recoveryHandle = createMockHandle();
      const cm = createMockContainerManager(firstHandle);
      vi.mocked(cm.execStreaming)
        .mockResolvedValueOnce(firstHandle)
        .mockResolvedValueOnce(recoveryHandle);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo('session-123', { model: 'gpt-5.6-sol' }),
      );

      const events: AgentEvent[] = [];
      const run = (async () => {
        for await (const event of runtime.resume(
          'interrupted-once',
          'Continue the task.',
          'container-123',
          { OPENAI_API_KEY: 'test-key' },
        )) {
          events.push(event);
        }
      })();

      await vi.waitFor(() => expect(cm.execStreaming).toHaveBeenCalledTimes(1));
      (firstHandle.stdout as PassThrough).write(
        `${JSON.stringify({
          id: 'abort-1',
          msg: { type: 'turn_aborted', reason: 'interrupted', turn_id: 'turn-1' },
        })}\n`,
      );
      (firstHandle.stdout as PassThrough).push(null);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(cm.execStreaming).toHaveBeenCalledTimes(1);

      // Recovery must not start merely because stdout ended; the previous exec
      // has to settle first.
      // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
      (firstHandle as any).finish(0);
      await vi.waitFor(() => expect(cm.execStreaming).toHaveBeenCalledTimes(2));
      (recoveryHandle.stdout as PassThrough).write(
        `${JSON.stringify({
          id: 'complete-2',
          msg: {
            type: 'task_complete',
            turn_id: 'turn-2',
            last_agent_message: 'Recovered and finished.',
          },
        })}\n`,
      );
      // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
      (recoveryHandle as any).finish(0);
      await withTimeout(run, 1_000);

      expect(cm.execStreaming).toHaveBeenCalledTimes(2);
      const recoveryArgs = vi.mocked(cm.execStreaming).mock.calls[1]?.[1] as string[];
      expect(recoveryArgs).toContain('session-123');
      expect(recoveryArgs.at(-1)).toContain('previous Codex turn was interrupted unexpectedly');
      expect(recoveryArgs.at(-1)).toContain('MCP operation');
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'status',
            message: 'Codex turn was interrupted — resuming the same session once',
          }),
          expect.objectContaining({ type: 'complete', result: 'Recovered and finished.' }),
        ]),
      );
      expect(events).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'error', message: 'Codex turn aborted' }),
        ]),
      );
    });

    it('fails after a repeated interrupted Codex turn', async () => {
      const firstHandle = createMockHandle();
      const recoveryHandle = createMockHandle();
      const cm = createMockContainerManager(firstHandle);
      vi.mocked(cm.execStreaming)
        .mockResolvedValueOnce(firstHandle)
        .mockResolvedValueOnce(recoveryHandle);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo('session-123', { model: 'gpt-5.6-sol' }),
      );

      setTimeout(() => {
        (firstHandle.stdout as PassThrough).write(
          `${JSON.stringify({
            id: 'abort-1',
            msg: { type: 'turn_aborted', reason: 'interrupted', turn_id: 'turn-1' },
          })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (firstHandle as any).finish(0);
      }, 5);
      setTimeout(() => {
        (recoveryHandle.stdout as PassThrough).write(
          `${JSON.stringify({
            id: 'abort-2',
            msg: { type: 'turn_aborted', reason: 'interrupted', turn_id: 'turn-2' },
          })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (recoveryHandle as any).finish(0);
      }, 25);

      const events: AgentEvent[] = [];
      for await (const event of runtime.resume(
        'interrupted-twice',
        'Continue the task.',
        'container-123',
      )) {
        events.push(event);
      }

      expect(cm.execStreaming).toHaveBeenCalledTimes(2);
      expect(events.filter((event) => event.type === 'error' && event.fatal)).toEqual([
        expect.objectContaining({
          message: 'Codex turn was interrupted again after automatic recovery',
        }),
      ]);
    });

    it('does not recover a non-recoverable turn abort', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo('session-123', { model: 'gpt-5.6-sol' }),
      );

      setTimeout(() => {
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({
            id: 'abort-1',
            msg: { type: 'turn_aborted', reason: 'replaced', turn_id: 'turn-1' },
          })}\n`,
        );
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 5);

      const events: AgentEvent[] = [];
      for await (const event of runtime.resume(
        'replaced-turn',
        'Continue the task.',
        'container-123',
      )) {
        events.push(event);
      }

      expect(cm.execStreaming).toHaveBeenCalledTimes(1);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'error', fatal: true, message: 'Codex turn aborted' }),
        ]),
      );
    });

    it('does not recover an intentional suspension', async () => {
      const handle = createMockHandle();
      vi.mocked(handle.kill).mockImplementation(async () => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(137);
      });
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo('session-123', { model: 'gpt-5.6-sol' }),
      );
      const events: AgentEvent[] = [];
      const run = (async () => {
        for await (const event of runtime.resume(
          'intentionally-suspended',
          'Continue the task.',
          'container-123',
        )) {
          events.push(event);
        }
      })();

      await new Promise((resolve) => setTimeout(resolve, 5));
      (handle.stdout as PassThrough).write(
        `${JSON.stringify({
          id: 'abort-1',
          msg: { type: 'turn_aborted', reason: 'interrupted', turn_id: 'turn-1' },
        })}\n`,
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      await runtime.suspend('intentionally-suspended');
      await withTimeout(run, 1_000);

      expect(cm.execStreaming).toHaveBeenCalledTimes(1);
      expect(handle.kill).toHaveBeenCalledOnce();
      expect(events).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('resuming the same session'),
          }),
        ]),
      );
    });

    it('ignores completed rollouts from a different session while a resume is active', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPollMs = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      const previousGraceMs = process.env.AUTOPOD_POST_COMPLETE_GRACE_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-resume-session-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '5';
      process.env.AUTOPOD_POST_COMPLETE_GRACE_MS = '20';

      try {
        const podId = 'resume-active-session';
        const rolloutDir = join(tmpRoot, podId, '2026', '07', '16');
        await mkdir(rolloutDir, { recursive: true });
        await writeFile(
          join(rolloutDir, 'rollout-2026-07-16T08-00-00-old-session.jsonl'),
          JSON.stringify({
            timestamp: '2026-07-16T08:00:00.000Z',
            type: 'event_msg',
            payload: { type: 'task_complete', last_agent_message: 'Stale completion.' },
          }),
        );

        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const runtime = new CodexRuntime(
          logger,
          cm,
          createMockPodRepo('current-session', { model: 'gpt-5.6-sol' }),
        );

        setTimeout(() => {
          (handle.stdout as PassThrough).write(
            `${JSON.stringify({ type: 'thread.started', thread_id: 'current-session' })}\n`,
          );
          (handle.stdout as PassThrough).write(`${JSON.stringify({ type: 'turn.started' })}\n`);
        }, 5);
        setTimeout(() => {
          if (!(handle.stdout as PassThrough).writableEnded) {
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'item.completed',
                item: { id: 'current-message', type: 'agent_message', text: 'Current completion.' },
              })}\n`,
            );
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'turn.completed',
                usage: {
                  input_tokens: 10,
                  cached_input_tokens: 0,
                  output_tokens: 5,
                  reasoning_output_tokens: 1,
                },
              })}\n`,
            );
          }
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }, 50);

        const events: AgentEvent[] = [];
        for await (const event of runtime.resume(
          podId,
          'Fix the validation finding.',
          'container-123',
        )) {
          events.push(event);
        }

        expect(events.filter((event) => event.type === 'complete')).toEqual([
          expect.objectContaining({ result: 'Current completion.' }),
        ]);
        expect(events).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'complete', result: 'Stale completion.' }),
          ]),
        );
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', previousPollMs);
        restoreEnv('AUTOPOD_POST_COMPLETE_GRACE_MS', previousGraceMs);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('starts a resumed rollout tail after the previous turn completion', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPollMs = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      const previousGraceMs = process.env.AUTOPOD_POST_COMPLETE_GRACE_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-resume-turn-tail-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '5';
      process.env.AUTOPOD_POST_COMPLETE_GRACE_MS = '20';

      try {
        const podId = 'resume-same-session';
        const rolloutDir = join(tmpRoot, podId, '2026', '07', '16');
        await mkdir(rolloutDir, { recursive: true });
        await writeFile(
          join(rolloutDir, 'rollout-2026-07-16T08-00-00-current-session.jsonl'),
          JSON.stringify({
            timestamp: '2026-07-16T08:00:00.000Z',
            type: 'event_msg',
            payload: { type: 'task_complete', last_agent_message: 'Previous turn completion.' },
          }),
        );

        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const runtime = new CodexRuntime(
          logger,
          cm,
          createMockPodRepo('current-session', { model: 'gpt-5.6-sol' }),
        );

        setTimeout(() => {
          if (!(handle.stdout as PassThrough).writableEnded) {
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({ type: 'thread.started', thread_id: 'current-session' })}\n`,
            );
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'item.completed',
                item: {
                  id: 'current-turn-message',
                  type: 'agent_message',
                  text: 'Current turn completion.',
                },
              })}\n`,
            );
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'turn.completed',
                usage: {
                  input_tokens: 10,
                  cached_input_tokens: 0,
                  output_tokens: 5,
                  reasoning_output_tokens: 1,
                },
              })}\n`,
            );
          }
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }, 50);

        const events: AgentEvent[] = [];
        for await (const event of runtime.resume(
          podId,
          'Continue the same session.',
          'container-123',
        )) {
          events.push(event);
        }

        expect(events.filter((event) => event.type === 'complete')).toEqual([
          expect.objectContaining({ result: 'Current turn completion.' }),
        ]);
        expect(events).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'complete', result: 'Previous turn completion.' }),
          ]),
        );
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', previousPollMs);
        restoreEnv('AUTOPOD_POST_COMPLETE_GRACE_MS', previousGraceMs);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('skips prior records when the resumed rollout appears after launch', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousPollMs = process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS;
      const previousGraceMs = process.env.AUTOPOD_POST_COMPLETE_GRACE_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-late-resume-rollout-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS = '5';
      process.env.AUTOPOD_POST_COMPLETE_GRACE_MS = '20';

      try {
        const podId = 'resume-late-rollout';
        const rolloutDir = join(tmpRoot, podId, '2026', '07', '16');
        const rolloutPath = join(rolloutDir, 'rollout-2026-07-16T08-00-00-current-session.jsonl');
        const handle = createMockHandle();
        const cm = createMockContainerManager(handle);
        const runtime = new CodexRuntime(
          logger,
          cm,
          createMockPodRepo('current-session', { model: 'gpt-5.6-sol' }),
        );

        // The mount creates an empty file first; its prior-turn contents arrive
        // only once exec starts. A byte offset of zero is not fresh-turn proof.
        await mkdir(rolloutDir, { recursive: true });
        await writeFile(rolloutPath, '');
        vi.mocked(cm.execStreaming).mockImplementationOnce(async () => {
          await writeFile(
            rolloutPath,
            JSON.stringify({
              timestamp: '2026-07-16T08:00:00.000Z',
              type: 'event_msg',
              payload: { type: 'task_complete', last_agent_message: 'Previous late completion.' },
            }),
          );
          return handle;
        });
        setTimeout(() => {
          if (!(handle.stdout as PassThrough).writableEnded) {
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({ type: 'thread.started', thread_id: 'current-session' })}\n`,
            );
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'item.completed',
                item: {
                  id: 'current-late-message',
                  type: 'agent_message',
                  text: 'Current late completion.',
                },
              })}\n`,
            );
            (handle.stdout as PassThrough).write(
              `${JSON.stringify({
                type: 'turn.completed',
                usage: {
                  input_tokens: 10,
                  cached_input_tokens: 0,
                  output_tokens: 5,
                  reasoning_output_tokens: 1,
                },
              })}\n`,
            );
          }
          // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
          (handle as any).finish(0);
        }, 60);

        const events: AgentEvent[] = [];
        for await (const event of runtime.resume(
          podId,
          'Continue after the rollout mount appears.',
          'container-123',
        )) {
          events.push(event);
        }

        expect(events.filter((event) => event.type === 'complete')).toEqual([
          expect.objectContaining({ result: 'Current late completion.' }),
        ]);
        expect(events).not.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: 'complete', result: 'Previous late completion.' }),
          ]),
        );
      } finally {
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_ROLLOUT_POLL_MS', previousPollMs);
        restoreEnv('AUTOPOD_POST_COMPLETE_GRACE_MS', previousGraceMs);
        await rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('preserves recovered rollout completion after verified sandbox exec termination', async () => {
      const previousStateDir = process.env.AUTOPOD_CODEX_STATE_DIR;
      const previousIdleRecovery = process.env.AUTOPOD_CODEX_SANDBOX_IDLE_RECOVERY_MS;
      const previousExitTimeout = process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS;
      const tmpRoot = await mkdtemp(join(tmpdir(), 'autopod-codex-live-recovery-'));
      process.env.AUTOPOD_CODEX_STATE_DIR = tmpRoot;
      process.env.AUTOPOD_CODEX_SANDBOX_IDLE_RECOVERY_MS = '20';
      process.env.AUTOPOD_EXIT_CODE_TIMEOUT_MS = '20';

      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      let extractionCount = 0;
      vi.mocked(cm.extractDirectoryFromContainer).mockImplementation(
        async (_containerId, _containerPath, hostPath) => {
          extractionCount += 1;
          const rolloutDir = join(hostPath, '2026', '07', '13');
          await mkdir(rolloutDir, { recursive: true });
          const records = [
            JSON.stringify({
              timestamp: '2026-07-13T21:00:00.000Z',
              type: 'event_msg',
              payload: {
                type: 'task_complete',
                last_agent_message: 'Previous turn completion.',
              },
            }),
          ];
          if (extractionCount >= 2) {
            records.push(
              JSON.stringify({
                timestamp: new Date().toISOString(),
                type: 'event_msg',
                payload: {
                  type: 'patch_apply_end',
                  changes: { 'lib/control-plane.ts': { type: 'update' } },
                },
              }),
            );
          }
          if (extractionCount >= 3) {
            records.push(
              JSON.stringify({
                timestamp: new Date().toISOString(),
                type: 'event_msg',
                payload: {
                  type: 'task_complete',
                  last_agent_message: 'Recovered terminal completion.',
                },
              }),
            );
          }
          await writeFile(
            join(rolloutDir, 'rollout-2026-07-13T21-53-14-sandbox-session.jsonl'),
            records.join('\n'),
          );
        },
      );
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo('sandbox-session', {
          executionTarget: 'sandbox',
          model: 'auto',
          status: 'running',
        }),
      );
      const events: AgentEvent[] = [];
      const run = (async () => {
        for await (const event of runtime.resume(
          'stalled-resume',
          'Fix the validation findings',
          'sandbox-123',
        )) {
          events.push(event);
        }
      })();

      setTimeout(() => {
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ type: 'thread.started', thread_id: 'sandbox-session' })}\n`,
        );
        (handle.stdout as PassThrough).write(`${JSON.stringify({ type: 'turn.started' })}\n`);
        // The sandbox and its control plane remain reachable, but the active
        // Codex exec never emits another event or closes its stream.
      }, 5);

      try {
        await withTimeout(run, 2000);
      } finally {
        // Let a failing implementation unwind after the assertion times out.
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
        await run.catch(() => {});
        restoreEnv('AUTOPOD_CODEX_STATE_DIR', previousStateDir);
        restoreEnv('AUTOPOD_CODEX_SANDBOX_IDLE_RECOVERY_MS', previousIdleRecovery);
        restoreEnv('AUTOPOD_EXIT_CODE_TIMEOUT_MS', previousExitTimeout);
        await rm(tmpRoot, { recursive: true, force: true });
      }

      // Baseline, live snapshot, idle recovery and final stdout/legacy proof refresh.
      expect(cm.extractDirectoryFromContainer).toHaveBeenCalledTimes(4);
      expect(handle.kill).toHaveBeenCalledOnce();
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'file_change',
            path: 'lib/control-plane.ts',
            action: 'modify',
          }),
          expect.objectContaining({
            type: 'complete',
            result: 'Recovered terminal completion.',
          }),
          expect.objectContaining({
            type: 'error',
            fatal: false,
            message: expect.stringContaining('process-group termination verified'),
          }),
        ]),
      );
    });

    it('redacts large message in resume log args (no session ID — full-auto path)', async () => {
      const bigStr = 'X'.repeat(50_000);
      const infoSpy = vi.spyOn(logger, 'info');

      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo(null));

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      for await (const _ of runtime.resume('sess-redact', bigStr, 'container-123')) {
        /* consume */
      }

      const resumeCall = infoSpy.mock.calls.find(
        (c) =>
          typeof c[0] === 'object' &&
          c[0] !== null &&
          (c[0] as Record<string, unknown>).msg ===
            'Resuming codex with follow-up message in container',
      );
      expect(resumeCall).toBeDefined();
      const logObj = resumeCall?.[0] as Record<string, unknown>;
      const loggedArgs = logObj.args as string[];
      expect(loggedArgs.at(-1)).toMatch(/^<task: 50000 bytes>$/);
      expect(JSON.stringify(logObj).includes(bigStr)).toBe(false);

      // Real args to execStreaming still contain the full message
      const execArgs = (cm.execStreaming as ReturnType<typeof vi.fn>).mock
        .calls[0]?.[1] as string[];
      expect(execArgs).toContain(bigStr);
    });

    it('calls execStreaming with message as task in full-auto mode when no session ID', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo(null));

      setTimeout(() => {
        (handle.stdout as PassThrough).write(
          `${JSON.stringify({ id: '1', msg: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Fixed' } })}\n`,
        );
        (handle.stdout as PassThrough).push(null);
        // Resolve exitCode after stdout ends
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      const events = [];
      for await (const event of runtime.resume(
        'sess-1',
        'Fix the validation errors',
        'container-123',
      )) {
        events.push(event);
      }

      expect(cm.execStreaming).toHaveBeenCalledWith(
        'container-123',
        [
          'sh',
          '/run/autopod/agent-shim.sh',
          'codex',
          'exec',
          '--dangerously-bypass-approvals-and-sandbox',
          '--json',
          'Fix the validation errors',
        ],
        expect.any(Object),
      );
      expect(events).toHaveLength(1);
      expect(events[0]?.type).toBe('complete');
    });

    it('prefixes no-session resume prompts with stored Autopod instructions', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo(null));
      // biome-ignore lint/suspicious/noExplicitAny: accessing private map in test
      (runtime as any).customInstructionsBySession.set('sess-1', '# Autopod Pod');

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      for await (const _ of runtime.resume(
        'sess-1',
        'Fix the validation errors',
        'container-123',
      )) {
        /* consume */
      }

      const execArgs = (cm.execStreaming as ReturnType<typeof vi.fn>).mock
        .calls[0]?.[1] as string[];
      expect(execArgs.at(-1)).toContain('# Autopod Pod');
      expect(execArgs.at(-1)).toContain('Fix the validation errors');
    });

    it('uses exec resume subcommand when pod has codexSessionId in DB', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const mockRepo = createMockPodRepo('session-from-db-xyz');
      const runtime = new CodexRuntime(logger, cm, mockRepo);

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      for await (const _ of runtime.resume('pod-abc', 'continue the task', 'container-123')) {
        /* consume */
      }

      expect(cm.execStreaming).toHaveBeenCalledWith(
        'container-123',
        [
          'sh',
          '/run/autopod/agent-shim.sh',
          'codex',
          'exec',
          'resume',
          'session-from-db-xyz',
          '--dangerously-bypass-approvals-and-sandbox',
          '--json',
          'continue the task',
        ],
        expect.any(Object),
      );
    });

    it('uses exec resume subcommand when pod has sessionId in in-memory map', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      // DB returns null but the in-memory map has the session ID
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo(null));
      runtime.codexSessionIds.set('pod-xyz', 'in-memory-session-id');

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      for await (const _ of runtime.resume('pod-xyz', 'continue', 'container-123')) {
        /* consume */
      }

      expect(cm.execStreaming).toHaveBeenCalledWith(
        'container-123',
        [
          'sh',
          '/run/autopod/agent-shim.sh',
          'codex',
          'exec',
          'resume',
          'in-memory-session-id',
          '--dangerously-bypass-approvals-and-sandbox',
          '--json',
          'continue',
        ],
        expect.any(Object),
      );
    });

    it('in-memory map takes priority over DB session ID', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo('db-session-id'));
      runtime.codexSessionIds.set('pod-priority', 'map-session-id');

      setTimeout(() => {
        // biome-ignore lint/suspicious/noExplicitAny: accessing test helper method
        (handle as any).finish(0);
      }, 10);

      for await (const _ of runtime.resume('pod-priority', 'continue', 'container-123')) {
        /* consume */
      }

      const execArgs = (cm.execStreaming as ReturnType<typeof vi.fn>).mock
        .calls[0]?.[1] as string[];
      expect(execArgs).toContain('map-session-id');
      expect(execArgs).not.toContain('db-session-id');
    });
  });

  describe('abort', () => {
    it('calls handle.kill() for the tracked pod', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      (runtime as any).handles.set('sess-1', handle);

      await runtime.abort('sess-1');

      expect(handle.kill).toHaveBeenCalled();
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      expect((runtime as any).handles.has('sess-1')).toBe(false);
    });

    it('is a no-op when no handle is tracked', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      await runtime.abort('nonexistent');
    });

    it('clears stored MCP servers and custom instructions for the aborted pod', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      (runtime as any).handles.set('sess-1', handle);
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      (runtime as any).mcpServersBySession.set('sess-1', [
        { name: 'escalation', url: 'http://h/mcp' },
      ]);
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      (runtime as any).customInstructionsBySession.set('sess-1', '# Autopod Pod');

      await runtime.abort('sess-1');

      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      expect((runtime as any).mcpServersBySession.has('sess-1')).toBe(false);
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      expect((runtime as any).customInstructionsBySession.has('sess-1')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // writeMcpConfig
  // ---------------------------------------------------------------------------

  describe('writeMcpConfig', () => {
    type WriteMcp = (
      containerId: string,
      mcpServers: SpawnConfig['mcpServers'],
      executionTarget?: SpawnConfig['executionTarget'],
      reasoningEffort?: SpawnConfig['reasoningEffort'],
      env?: SpawnConfig['env'],
    ) => Promise<void>;

    function callWriteMcpConfig(runtime: CodexRuntime): WriteMcp {
      return (runtime as unknown as { writeMcpConfig: WriteMcp }).writeMcpConfig.bind(runtime);
    }

    function lastWrittenContent(cm: ContainerManager): string {
      const calls = (cm.writeFile as ReturnType<typeof vi.fn>).mock.calls;
      const last = calls[calls.length - 1];
      return last?.[2] as string;
    }

    it('writes a streamable HTTP entry to ~/.codex/config.toml', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', [
        {
          name: 'escalation',
          url: 'http://host.docker.internal:3100/mcp/abc',
          headers: { Authorization: 'Bearer tok123' },
        },
      ]);

      expect(cm.writeFile).toHaveBeenCalledWith(
        'c1',
        '/home/autopod/.codex/config.toml',
        expect.any(String),
        { mode: 0o600 },
      );

      const written = lastWrittenContent(cm);
      expect(written).toContain('[mcp_servers.escalation]');
      expect(written).toContain('url = "http://host.docker.internal:3100/mcp/abc"');
      expect(written).toContain('http_headers = { Authorization = "Bearer tok123" }');
      expect(written).toContain('tool_timeout_sec = 3900.0');
      // HTTP entries must not emit stdio fields.
      expect(written).not.toContain('command =');
    });

    it('locks the generated config to the autopod user (0600) on local/Docker', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', [
        {
          name: 'escalation',
          url: 'http://host.docker.internal:3100/mcp/abc',
          headers: { Authorization: 'Bearer tok123' },
        },
      ]);

      // Docker pods drop every capability: root cannot chown/chmod afterwards, so the
      // upload itself must land the file 0600 as the container user.
      expect(cm.writeFile).toHaveBeenCalledWith(
        'c1',
        '/home/autopod/.codex/config.toml',
        expect.stringContaining('[mcp_servers.escalation]'),
        { mode: 0o600 },
      );
      expect(cm.execInContainer).not.toHaveBeenCalled();
    });

    it('installs sandbox config atomically with the effective user and verifies runtime readability', async () => {
      const cm = createMockContainerManager(createMockHandle());
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      await callWriteMcpConfig(runtime)(
        'c1',
        [{ name: 'escalation', url: 'http://h/mcp' }],
        'sandbox',
      );
      const command = vi.mocked(cm.execInContainer).mock.calls[0]?.[1];
      expect(command?.[2]).toContain('effective_uid=$(id -u)');
      expect(command?.[2]).toContain('if [ "$effective_uid" = 0 ]; then chown');
      expect(command?.[2]).toContain('mktemp');
      expect(command?.[2]).toContain('chmod 0644');
      expect(cm.execInContainer).toHaveBeenCalledWith(
        'c1',
        ['test', '-r', '/home/autopod/.codex/config.toml'],
        { timeout: 30_000 },
      );
    });

    it('does not launch when the effective runtime user cannot read the sandbox config', async () => {
      const cm = createMockContainerManager(createMockHandle());
      vi.mocked(cm.execInContainer)
        .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 })
        .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1 });
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      await expect(callWriteMcpConfig(runtime)('c1', [], 'sandbox')).rejects.toThrow(
        'effective runtime user cannot read',
      );
      expect(cm.execStreaming).not.toHaveBeenCalled();
    });

    it('uses HTTP streaming for ChatGPT-authenticated Codex in sandbox', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)(
        'c1',
        [{ name: 'escalation', url: 'http://host.docker.internal:3100/mcp/abc' }],
        'sandbox',
      );

      const written = lastWrittenContent(cm);
      expect(written).toContain('model_provider = "chatgpt-http"');
      expect(written).toContain('[model_providers.chatgpt-http]');
      expect(written).toContain('base_url = "https://chatgpt.com/backend-api/codex"');
      expect(written).toContain('wire_api = "responses"');
      expect(written).toContain('requires_openai_auth = true');
      expect(written).toContain('supports_websockets = false');
    });

    it('does not replace the provider for API-key-authenticated Codex in sandbox', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)(
        'c1',
        [{ name: 'escalation', url: 'http://host.docker.internal:3100/mcp/abc' }],
        'sandbox',
        undefined,
        { OPENAI_API_KEY: 'test-key' },
      );

      expect(lastWrittenContent(cm)).not.toContain('model_provider =');
    });

    it.each([
      undefined,
      'sandbox',
    ] as const)('routes Foundry Codex through the Azure v1 provider (target %s)', async (target) => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', [], target, undefined, {
        AUTOPOD_CODEX_MODEL_PROVIDER: 'azure-foundry',
        OPENAI_BASE_URL: 'https://res.services.ai.azure.com/openai/v1',
        OPENAI_API_KEY_FILE: '/run/autopod/foundry-openai-key',
      });

      const written = lastWrittenContent(cm);
      expect(written).toContain('model_provider = "azure-foundry"');
      expect(written).toContain('[model_providers.azure-foundry]');
      expect(written).toContain('base_url = "https://res.services.ai.azure.com/openai/v1"');
      expect(written).toContain('env_key = "OPENAI_API_KEY"');
      expect(written).toContain('wire_api = "responses"');
      expect(written).toContain('supports_websockets = false');
      expect(written).not.toContain('chatgpt');
    });

    it('refuses a Foundry provider marker without a base URL', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await expect(
        callWriteMcpConfig(runtime)('c1', [], undefined, undefined, {
          AUTOPOD_CODEX_MODEL_PROVIDER: 'azure-foundry',
        }),
      ).rejects.toThrow('without OPENAI_BASE_URL');
      expect(cm.writeFile).not.toHaveBeenCalled();
    });

    it('retries an idempotent sandbox config ownership command after a transport timeout', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      vi.mocked(cm.execInContainer)
        .mockRejectedValueOnce(
          new AutopodError(
            'Azure Sandboxes POST /executeShellCommand timed out',
            'AZURE_SANDBOX_TIMEOUT',
            504,
          ),
        )
        .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 });
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)(
        'c1',
        [{ name: 'escalation', url: 'http://host.docker.internal:3100/mcp/abc' }],
        'sandbox',
      );

      expect(cm.execInContainer).toHaveBeenCalledTimes(4);
      expect(cm.execInContainer).toHaveBeenNthCalledWith(2, 'c1', expect.any(Array), {
        timeout: 30_000,
        user: 'root',
      });
    });

    it('fails closed when the generated config permissions cannot be secured', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      vi.mocked(cm.writeFile).mockRejectedValueOnce(new Error('archive mode rejected'));
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await expect(
        callWriteMcpConfig(runtime)('c1', [
          {
            name: 'escalation',
            url: 'http://host.docker.internal:3100/mcp/abc',
          },
        ]),
      ).rejects.toThrow('archive mode rejected');
    });

    it('emits stdio entries with command/args/env (not url)', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', [
        {
          type: 'stdio',
          name: 'serena',
          command: 'serena',
          args: ['--project', '/workspace'],
        },
        {
          type: 'stdio',
          name: 'roslyn-codelens',
          command: 'roslyn-codelens-mcp',
          env: { LOG_LEVEL: 'info' },
        },
      ]);

      const written = lastWrittenContent(cm);
      expect(written).toContain('[mcp_servers.serena]');
      expect(written).toContain('command = "serena"');
      expect(written).toContain('args = ["--project", "/workspace"]');
      expect(written).toContain('[mcp_servers.roslyn-codelens]');
      expect(written).toContain('command = "roslyn-codelens-mcp"');
      expect(written).toContain('env = { LOG_LEVEL = "info" }');
      expect(written).toContain('tool_timeout_sec = 3900.0');
      expect(written).not.toContain('url =');
      expect(written).not.toContain('http_headers =');
    });

    it('mixes http and stdio entries in the same config file', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', [
        { name: 'escalation', url: 'http://h/mcp' },
        { type: 'stdio', name: 'serena', command: 'serena' },
      ]);

      const written = lastWrittenContent(cm);
      expect(written).toContain('[mcp_servers.escalation]');
      expect(written).toContain('url = "http://h/mcp"');
      expect(written).toContain('[mcp_servers.serena]');
      expect(written).toContain('command = "serena"');
    });

    it('quotes server names that contain TOML-reserved characters', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', [{ name: 'name.with.dots', url: 'http://h/mcp' }]);

      const written = lastWrittenContent(cm);
      expect(written).toContain('[mcp_servers."name.with.dots"]');
    });

    it('escapes double quotes and backslashes in string values', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', [
        {
          name: 'escalation',
          url: 'http://h/mcp',
          headers: { 'X-Quote': 'a"b\\c' },
        },
      ]);

      const written = lastWrittenContent(cm);
      expect(written).toContain('X-Quote = "a\\"b\\\\c"');
    });

    it('does not write a config when mcpServers is empty', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', []);

      expect(cm.writeFile).not.toHaveBeenCalled();
    });

    it('does not write a config when mcpServers is undefined', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await callWriteMcpConfig(runtime)('c1', undefined);

      expect(cm.writeFile).not.toHaveBeenCalled();
    });
  });

  describe('reasoning effort', () => {
    const efforts = ['low', 'medium', 'high', 'xhigh'] as const;
    type WriteConfig = (
      containerId: string,
      mcpServers: SpawnConfig['mcpServers'],
      executionTarget?: SpawnConfig['executionTarget'],
      reasoningEffort?: SpawnConfig['reasoningEffort'],
    ) => Promise<void>;

    function writer(runtime: CodexRuntime): WriteConfig {
      return (runtime as unknown as { writeMcpConfig: WriteConfig }).writeMcpConfig.bind(runtime);
    }

    it.each(
      efforts,
    )('writes exact %s effort without MCP servers and secures the file', async (effort) => {
      const cm = createMockContainerManager(createMockHandle());
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await writer(runtime)('c1', [], undefined, effort);

      expect(cm.writeFile).toHaveBeenCalledWith(
        'c1',
        '/home/autopod/.codex/config.toml',
        `model_reasoning_effort = "${effort}"\n`,
        { mode: 0o600 },
      );
    });

    it('omits auto and does not create an empty config', async () => {
      const cm = createMockContainerManager(createMockHandle());
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await writer(runtime)('c1', [], undefined, 'auto');

      expect(cm.writeFile).not.toHaveBeenCalled();
      expect(cm.execInContainer).not.toHaveBeenCalled();
    });

    it('preserves mixed HTTP/stdio MCP sections and timeouts beside effort', async () => {
      const cm = createMockContainerManager(createMockHandle());
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      await writer(runtime)(
        'c1',
        [
          { name: 'escalation', url: 'http://h/mcp', headers: { Authorization: 'Bearer token' } },
          {
            type: 'stdio',
            name: 'serena',
            command: 'serena',
            args: ['--project', '/workspace'],
            env: { LOG_LEVEL: 'info' },
          },
        ],
        'sandbox',
        'xhigh',
      );

      const content = vi.mocked(cm.writeFile).mock.calls[0]?.[2] as string;
      expect(content).toContain('model_reasoning_effort = "xhigh"');
      expect(content).toContain('[mcp_servers.escalation]');
      expect(content).toContain('http_headers = { Authorization = "Bearer token" }');
      expect(content).toContain('[mcp_servers.serena]');
      expect(content).toContain('args = ["--project", "/workspace"]');
      expect(content).toContain('env = { LOG_LEVEL = "info" }');
      expect(content.match(/tool_timeout_sec = 3900\.0/g)).toHaveLength(2);
      expect(cm.execInContainer).toHaveBeenCalledWith(
        'c1',
        expect.arrayContaining(['sh', '-c', expect.stringContaining('chmod 0644')]),
        { timeout: 30_000, user: 'root' },
      );
    });

    it.each([
      true,
      false,
    ])('keeps effort and the requested Fast setting (%s) through spawn and resume', async (fastMode) => {
      const first = createMockHandle();
      const second = createMockHandle();
      const cm = createMockContainerManager(first);
      vi.mocked(cm.execStreaming).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo(null, { model: 'gpt-6.2-sol' }),
      );

      const spawnDone = (async () => {
        for await (const _ of runtime.spawn({
          podId: 'sess-1',
          task: 'work',
          model: 'gpt-6.2-sol',
          reasoningEffort: 'high',
          fastMode,
          workDir: '/workspace',
          containerId: 'c1',
          env: {},
          mcpServers: [],
        })) {
          // drain
        }
      })();
      first.finish(0);
      await spawnDone;
      vi.mocked(cm.writeFile).mockClear();

      const resumeDone = (async () => {
        for await (const _ of runtime.resume('sess-1', 'continue', 'c2', {})) {
          // drain
        }
      })();
      second.finish(0);
      await resumeDone;

      expect(cm.writeFile).toHaveBeenCalledWith(
        'c2',
        '/home/autopod/.codex/config.toml',
        'model_reasoning_effort = "high"\n',
        { mode: 0o600 },
      );
      const calls = vi.mocked(cm.execStreaming).mock.calls;
      expect(calls).toHaveLength(2);
      for (const [, args] of calls) {
        expect(args.slice(3, fastMode ? 6 : 4)).toEqual(
          fastMode ? ['-c', 'service_tier="priority"', 'exec'] : ['exec'],
        );
      }
    });

    it('rehydrates effort and Fast for durable recovery in a fresh runtime', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(
        logger,
        cm,
        createMockPodRepo(null, { model: 'gpt-6.2-sol' }),
      );
      runtime.codexSessionIds.set('sess-1', 'codex-session');
      runtime.setCodexResumeConfig('sess-1', [], 'xhigh', true);

      const resumeDone = (async () => {
        for await (const _ of runtime.resume('sess-1', 'continue', 'c2', {})) {
          // drain
        }
      })();
      handle.finish(0);
      await resumeDone;

      expect(vi.mocked(cm.execStreaming).mock.calls[0]?.[1].slice(3, 10)).toEqual([
        '-c',
        'service_tier="priority"',
        'exec',
        'resume',
        'codex-session',
        '--model',
        'gpt-6.2-sol',
      ]);
      expect(cm.writeFile).toHaveBeenCalledWith(
        'c2',
        '/home/autopod/.codex/config.toml',
        'model_reasoning_effort = "xhigh"\n',
        { mode: 0o600 },
      );
    });
  });

  // ---------------------------------------------------------------------------
  // spawn / resume MCP wiring
  // ---------------------------------------------------------------------------

  describe('spawn / resume MCP wiring', () => {
    it('writes MCP config and stores servers in the session map on spawn', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      const iter = runtime.spawn({
        podId: 'sess-1',
        task: 'do thing',
        model: 'gpt-5-codex',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        containerId: 'c1',
        env: {},
        mcpServers: [{ name: 'escalation', url: 'http://h/mcp' }],
      });

      // Start consuming so spawn() advances past the writeMcpConfig + execStreaming call.
      const consume = (async () => {
        for await (const _ of iter) {
          // drain
        }
      })();
      (handle as unknown as { finish: (c?: number) => void }).finish(0);
      await consume;

      expect(cm.writeFile).toHaveBeenCalledWith(
        'c1',
        '/home/autopod/.codex/config.toml',
        expect.stringContaining('[mcp_servers.escalation]'),
        { mode: 0o600 },
      );
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      const stored = (runtime as any).mcpServersBySession.get('sess-1');
      expect(stored).toEqual([{ name: 'escalation', url: 'http://h/mcp' }]);
    });

    it('re-writes MCP config from the stored map on resume', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      // Simulate a prior spawn that populated the map.
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      (runtime as any).mcpServersBySession.set('sess-1', [
        { name: 'escalation', url: 'http://h/mcp' },
      ]);

      const iter = runtime.resume('sess-1', 'continue', 'c2', {});

      const consume = (async () => {
        for await (const _ of iter) {
          // drain
        }
      })();
      (handle as unknown as { finish: (c?: number) => void }).finish(0);
      await consume;

      // writeFile should target c2 (the new container) with the same config shape.
      expect(cm.writeFile).toHaveBeenCalledWith(
        'c2',
        '/home/autopod/.codex/config.toml',
        expect.stringContaining('[mcp_servers.escalation]'),
        { mode: 0o600 },
      );
    });

    it('resume skips writeFile entirely when no servers were stored', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());

      const iter = runtime.resume('sess-1', 'continue', 'c2', {});

      const consume = (async () => {
        for await (const _ of iter) {
          // drain
        }
      })();
      (handle as unknown as { finish: (c?: number) => void }).finish(0);
      await consume;

      expect(cm.writeFile).not.toHaveBeenCalled();
    });

    it('suspend preserves the mcpServersBySession entry', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      (runtime as any).handles.set('sess-1', handle);
      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      (runtime as any).mcpServersBySession.set('sess-1', [
        { name: 'escalation', url: 'http://h/mcp' },
      ]);

      await runtime.suspend('sess-1');

      // biome-ignore lint/suspicious/noExplicitAny: accessing private field in test
      expect((runtime as any).mcpServersBySession.has('sess-1')).toBe(true);
    });

    it('suppresses terminal errors for intentional suspension', async () => {
      const handle = createMockHandle();
      const cm = createMockContainerManager(handle);
      const runtime = new CodexRuntime(logger, cm, createMockPodRepo());
      // biome-ignore lint/suspicious/noExplicitAny: exercising intentional exit classification
      (runtime as any).handles.set('sess-1', handle);
      await runtime.suspend('sess-1');
      // biome-ignore lint/suspicious/noExplicitAny: exercising intentional exit classification
      const event = await (runtime as any).codexExitError('sess-1', handle, {
        events: 0,
        nonStatusEvents: 0,
        sawComplete: false,
        sawFatal: false,
      });

      expect(handle.kill).toHaveBeenCalledTimes(1);
      expect(event).toBeNull();
    });
  });
});
