import { randomUUID } from 'node:crypto';
import type { RuntimeEvent, SpawnConfig } from '@autopod/shared';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import {
  AzureSandboxApiClient,
  type WebSocketLike,
} from '../containers/azure-sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import type { PodRepository } from '../pods/pod-repository.js';
import { CodexRuntime } from './codex-runtime.js';

const logger = pino({ level: 'silent' });
const container = 'fixture-sandbox';

function fixture(
  proof: string,
  turn: boolean | 'fatal',
  withExitFrame = false,
  mode: 'legacy' | 'unqualified' | 'wrong-resource' | 'qualified' = 'qualified',
) {
  const podId = randomUUID();
  const pod = {
    status: 'running',
    runtime: 'codex',
    executionTarget: 'sandbox',
    lifecycleGeneration: 1,
    containerId: container,
    model: 'gpt-test',
    codexSessionId: 'native-session',
  };
  const retries = { admit: vi.fn(() => ({ id: 'admission' })), start: vi.fn(), finish: vi.fn() };
  const repo = {
    getOrThrow: () => pod,
    update: vi.fn(),
    codexInterruptionRetries: retries,
  } as unknown as PodRepository;
  const starts: string[] = [];
  const reads: string[] = [];
  const stops: string[] = [];
  let activeExecId: string | undefined;
  let qualificationWithdrawn = false;
  let releaseRead!: () => void;
  const delayedRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  const client = new AzureSandboxApiClient(
    {
      subscriptionId: 'fixture-sub',
      resourceGroup: 'fixture-group',
      location: 'swedencentral',
      sandboxGroup: 'fixture-sandboxes',
      credential: { getToken: async () => ({ token: 'fixture-only' }) },
      fetch: vi.fn(async (input, init) => {
        const path = new URL(String(input)).searchParams.get('path') ?? '';
        if (init?.method !== 'GET' || !path.endsWith('/state.json')) {
          throw new Error('Unexpected non-fixture backend request');
        }
        reads.push(path);
        if (proof === 'missing') return new Response(null, { status: 404 });
        if (proof === 'malformed') return new Response('{');
        if (proof === 'stale') pod.lifecycleGeneration++;
        if (proof === 'delayed' || proof === 'withheld') await delayedRead;
        return Response.json({
          execId: proof === 'wrong' ? randomUUID() : activeExecId,
          observedExit: proof !== 'nonterminal' && (proof !== 'after-stop' || stops.length > 0),
          exitCode: proof === 'after-stop' ? -9 : proof === 'child-exit-7' ? 7 : 0,
          childStarted: proof !== 'not-started' && proof !== 'stop-ack-only',
        });
      }),
      webSocket: () => {
        const socket: WebSocketLike = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          close() {},
          send(raw) {
            const frame = JSON.parse(raw);
            const path = String(frame.start.command);
            starts.push(path);
            activeExecId = /\/run\/autopod-goal-exec-([^/]+)\/supervisor\.py/.exec(path)?.[1];
            const index = starts.length;
            queueMicrotask(() => {
              const lines: object[] = [{ type: 'thread.started', thread_id: 'native-session' }];
              if (turn === 'fatal')
                lines.push({ type: 'turn.failed', error: { message: 'Fixture failure' } });
              else if (turn && index === 1)
                lines.push({ msg: { type: 'turn_aborted', reason: 'interrupted' } });
              socket.onmessage?.({
                data: JSON.stringify({
                  type: 'stdout',
                  data: Buffer.from(
                    lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
                  ).toString('base64'),
                }),
              });
              if (withExitFrame)
                socket.onmessage?.({ data: JSON.stringify({ type: 'exit_code', exitCode: 0 }) });
              else socket.onclose?.({ code: 1006 });
            });
          },
        };
        queueMicrotask(() => {
          if (proof === 'stale-before-send') pod.lifecycleGeneration++;
          if (proof === 'unqualified-before-send') qualificationWithdrawn = true;
          socket.onopen?.({});
        });
        if (proof === 'stale-before-send' || proof === 'unqualified-before-send')
          socket.close = () => socket.onclose?.({ code: 1000 });
        return socket;
      },
    },
    logger,
  );
  vi.spyOn(client, 'writeFile').mockImplementation(async (_id, path) => {
    if (path.endsWith('/stop')) {
      stops.push(path);
      if (proof !== 'after-stop' && proof !== 'stop-ack-only')
        throw new Error('Fixture stop unavailable');
    }
  });
  vi.spyOn(client, 'exec').mockImplementation(async (_id, command) => ({
    stdout: '',
    stderr: '',
    // The old PID-only fallback has no available leader proof.
    exitCode: command.join(' ').includes('Untrusted sandbox exec receipt') ? 1 : 0,
  }));
  const qualifiedResource = mode === 'wrong-resource' ? 'different-sandbox' : container;
  const hasQualification = vi.fn(
    (id: string) => id === qualifiedResource && !qualificationWithdrawn,
  );
  const manager = new SandboxContainerManager(
    mode === 'qualified' || mode === 'wrong-resource'
      ? Object.assign(client, { hasOrdinaryCodexReceiptQualification: hasQualification })
      : client,
    logger,
  );
  vi.spyOn(manager, 'extractDirectoryFromContainer').mockResolvedValue(undefined);
  const runtime = new CodexRuntime(
    logger,
    manager,
    repo,
    undefined,
    mode === 'legacy' ? undefined : { requestSandboxExitReceipt: true },
  );
  const config: SpawnConfig = {
    podId,
    containerId: container,
    executionTarget: 'sandbox',
    task: 'Fixture only',
    model: pod.model,
    reasoningEffort: 'auto',
    workDir: '/workspace',
    env: {},
    mcpServers: [],
  };
  return {
    starts,
    reads,
    stops,
    hasQualification,
    retries,
    releaseRead,
    suspend: () => runtime.suspend(podId),
    async run(mode: 'spawn' | 'resume') {
      const events: RuntimeEvent[] = [];
      const stream =
        mode === 'spawn' ? runtime.spawn(config) : runtime.resume(podId, 'Fixture only', container);
      for await (const event of stream) events.push(event);
      return events;
    },
  };
}

it.each([
  'spawn',
  'resume',
] as const)('settles a lost exit frame for ordinary Codex %s without implicit replay or completion', async (mode) => {
  const f = fixture('exact', false);
  const events = await f.run(mode);
  expect(f.starts).toHaveLength(1);
  expect(f.hasQualification.mock.calls.length).toBeGreaterThan(1);
  expect(f.hasQualification.mock.calls.every(([id]) => id === container)).toBe(true);
  expect(f.reads).toEqual([f.starts[0]?.replace('/supervisor.py', '/state.json')]);
  expect(f.stops).toEqual([]);
  expect(f.retries.admit).not.toHaveBeenCalled();
  expect(events.some((e) => e.type === 'complete')).toBe(false);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'error',
      fatal: true,
      message: expect.stringContaining('without terminal completion'),
    }),
  );
});

it.each([
  'spawn',
  'resume',
] as const)('leaves unrequested ordinary %s on the legacy stream', async (entry) => {
  const f = fixture('not-started', false, true, 'legacy');
  const events = await f.run(entry);
  expect(f.starts).toEqual([expect.stringMatching(/^\/tmp\/\.autopod-execstream-.*\.sh$/)]);
  expect(f.reads).toEqual([]);
  expect(f.stops).toEqual([]);
  expect(f.hasQualification).not.toHaveBeenCalled();
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'error',
      fatal: true,
      message: expect.stringContaining('without terminal completion'),
    }),
  );
});

it.each([
  'spawn',
  'resume',
] as const)('refuses requested unqualified %s before target dispatch', async (entry) => {
  const f = fixture('exact', true, true, 'unqualified');
  await expect(f.run(entry)).rejects.toMatchObject({
    code: 'SANDBOX_CODEX_EXIT_RECEIPT_UNQUALIFIED',
  });
  expect(f.starts).toEqual([]);
  expect(f.reads).toEqual([]);
  expect(f.stops).toEqual([]);
  expect(f.retries.admit).not.toHaveBeenCalled();
});

it('does not use qualification for a different Sandbox resource', async () => {
  const f = fixture('exact', true, true, 'wrong-resource');
  await expect(f.run('spawn')).rejects.toMatchObject({
    code: 'SANDBOX_CODEX_EXIT_RECEIPT_UNQUALIFIED',
  });
  expect(f.hasQualification).toHaveBeenCalledExactlyOnceWith(container);
  expect(f.starts).toEqual([]);
});

it('admits only the existing single recovery for a real interrupted turn with exact exit proof', async () => {
  const f = fixture('exact', true);
  const events = await f.run('spawn');
  expect(f.starts).toHaveLength(2);
  expect(f.reads).toEqual(f.starts.map((path) => path.replace('/supervisor.py', '/state.json')));
  expect(f.stops).toEqual([]);
  expect(f.retries.admit).toHaveBeenCalledTimes(1);
  expect(events.some((e) => e.type === 'complete')).toBe(false);
});

it.each([
  'missing',
  'wrong',
  'malformed',
  'stale',
  'nonterminal',
  'not-started',
])('refuses resume and completion after %s process proof', async (proof) => {
  const f = fixture(proof, true);
  const events = await f.run('resume');
  expect(f.starts).toHaveLength(1);
  expect(f.reads[0]).toBe(f.starts[0]?.replace('/supervisor.py', '/state.json'));
  expect(f.retries.admit).not.toHaveBeenCalled();
  expect(events.some((e) => e.type === 'complete')).toBe(false);
  expect(events).toContainEqual(
    expect.objectContaining({ type: 'error', fatal: true, executionTermination: 'unverified' }),
  );
  if (proof === 'stale') expect(f.stops).toEqual([]);
});

it('does not send a delayed start after lifecycle ownership changes', async () => {
  const f = fixture('stale-before-send', true);
  await expect(f.run('spawn')).rejects.toMatchObject({ code: 'EXEC_NOT_DISPATCHED' });
  expect(f.starts).toEqual([]);
  expect(f.reads).toEqual([]);
  expect(f.retries.admit).not.toHaveBeenCalled();
});

it('does not send a delayed start after qualification is withdrawn', async () => {
  const f = fixture('unqualified-before-send', true);
  await expect(f.run('spawn')).rejects.toMatchObject({
    code: 'EXEC_NOT_DISPATCHED',
    cause: expect.objectContaining({ code: 'SANDBOX_CODEX_EXIT_RECEIPT_UNQUALIFIED' }),
  });
  expect(f.hasQualification.mock.calls.length).toBeGreaterThan(1);
  expect(f.starts).toEqual([]);
  expect(f.reads).toEqual([]);
  expect(f.stops).toEqual([]);
  expect(f.retries.admit).not.toHaveBeenCalled();
});

it('lets an intentional suspension settle before reading any replacement turn', async () => {
  const f = fixture('delayed', true);
  const operation = f.run('spawn');
  await vi.waitFor(() => expect(f.reads).toHaveLength(1));
  const suspended = f.suspend();
  f.releaseRead();
  await suspended;
  const events = await operation;
  expect(f.starts).toHaveLength(1);
  expect(f.stops).toEqual([]);
  expect(f.retries.admit).not.toHaveBeenCalled();
  expect(events.some((e) => e.type === 'error' || e.type === 'complete')).toBe(false);
});

it('does not accept a normal transport exit frame when child proof is absent', async () => {
  const f = fixture('not-started', false, true);
  expect(await f.run('spawn')).toContainEqual(
    expect.objectContaining({ type: 'error', fatal: true, executionTermination: 'unverified' }),
  );
  expect(f.retries.admit).not.toHaveBeenCalled();
});

it('uses the child exit code rather than the supervisor WebSocket exit code', async () => {
  const f = fixture('child-exit-7', false, true);
  expect(await f.run('resume')).toContainEqual(
    expect.objectContaining({
      type: 'error',
      fatal: true,
      message: 'Codex process exited with code 7',
    }),
  );
  expect(f.stops).toEqual([]);
});

it('does not settle after a successful stop RPC with only a pre-start sentinel', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture('stop-ack-only', true);
    const operation = f.run('resume');
    await vi.waitFor(() => expect(f.stops).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await operation).toContainEqual(
      expect.objectContaining({ type: 'error', fatal: true, executionTermination: 'unverified' }),
    );
    expect(f.starts).toHaveLength(1);
    expect(f.retries.admit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('only settles a requested stop after reading actual child exit', async () => {
  const f = fixture('after-stop', false);
  expect(await f.run('spawn')).toContainEqual(
    expect.objectContaining({
      type: 'error',
      fatal: true,
      message: 'Codex process exited with code 137',
    }),
  );
  expect(f.stops).toEqual([f.starts[0]?.replace('/supervisor.py', '/stop')]);
  expect(f.reads).toEqual(Array(2).fill(f.starts[0]?.replace('/supervisor.py', '/state.json')));
  expect(f.retries.admit).not.toHaveBeenCalled();
});

it('does not release unknown execution on a preceding fatal turn error', async () => {
  const f = fixture('missing', 'fatal');
  expect(await f.run('spawn')).toContainEqual(
    expect.objectContaining({ type: 'error', fatal: true, executionTermination: 'unverified' }),
  );
  expect(f.retries.admit).not.toHaveBeenCalled();
});

it('bounds a withheld receipt read and ignores its late success', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture('withheld', true);
    const operation = f.run('resume');
    await vi.waitFor(() => expect(f.reads).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await operation).toContainEqual(
      expect.objectContaining({ type: 'error', fatal: true, executionTermination: 'unverified' }),
    );
    f.releaseRead();
    expect(f.retries.admit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
