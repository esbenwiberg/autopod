import { randomUUID } from 'node:crypto';
import type { RuntimeEvent } from '@autopod/shared';
import pino from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AzureSandboxApiClient,
  type WebSocketLike,
} from '../containers/azure-sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import type { PodRepository } from '../pods/pod-repository.js';
import { CodexRuntime } from './codex-runtime.js';

const logger = pino({ level: 'silent' });

afterEach(() => vi.unstubAllEnvs());

async function run(
  end: 'complete' | 'lost' | 'superseded' | 'interrupted' | 'terminal-without-exit',
  stopReading = false,
) {
  vi.stubEnv('AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS', '100');
  const pod = {
    id: randomUUID(),
    containerId: 'fixture-sandbox',
    status: 'running',
    runtime: 'codex',
    executionTarget: 'sandbox',
    lifecycleGeneration: 1,
    codexSessionId: null,
  };
  const admit = vi.fn(() => {
    throw new Error('Unexpected Codex recovery admission');
  });
  const repo = {
    getOrThrow: () => pod,
    update: vi.fn(),
    codexInterruptionRetries: { admit },
  } as unknown as PodRepository;
  const connected = vi.fn();
  const start = vi.fn();
  const client = new AzureSandboxApiClient(
    {
      subscriptionId: 'fixture-sub',
      resourceGroup: 'fixture-group',
      location: 'swedencentral',
      credential: { getToken: async () => ({ token: 'fixture-only' }) },
      fetch: vi.fn(async () => {
        throw new Error('Unexpected non-fixture backend request');
      }),
      webSocket: () => {
        connected();
        const socket: WebSocketLike = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          close() {},
          send(raw) {
            start(JSON.parse(raw));
            const emit = (frame: object) => socket.onmessage?.({ data: JSON.stringify(frame) });
            const lines: object[] = [
              { type: 'thread.started', thread_id: 'fixture-session' },
              ...Array.from({ length: 166 }, (_, index) => ({
                id: `correction-${index}`,
                msg: { type: 'agent_message', message: `Correcting review finding ${index}` },
              })),
            ];
            if (end === 'complete' || end === 'terminal-without-exit')
              lines.push({
                msg: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done' },
              });
            if (end === 'interrupted')
              lines.push({ msg: { type: 'turn_aborted', reason: 'interrupted' } });
            emit({
              type: 'stdout',
              data: Buffer.from(
                `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
              ).toString('base64'),
            });
            if (end === 'superseded') pod.lifecycleGeneration++;
            if (end === 'complete') emit({ type: 'exit_code', exitCode: 0 });
            socket.onclose?.({ code: end === 'complete' ? 1000 : 1006 });
          },
        };
        queueMicrotask(() => socket.onopen?.({}));
        return socket;
      },
    },
    logger,
  );
  const write = vi.spyOn(client, 'writeFile').mockResolvedValue(undefined);
  // Even a fulfilled PID-wrapper cleanup cannot supply the missing child exit.
  const command = vi.spyOn(client, 'exec').mockResolvedValue({
    stdout: '',
    stderr: '',
    exitCode: 0,
  });
  const manager = new SandboxContainerManager(client, logger);
  const snapshot = vi.spyOn(manager, 'extractDirectoryFromContainer').mockResolvedValue(undefined);
  const runtime = new CodexRuntime(logger, manager, repo);
  const events: RuntimeEvent[] = [];
  const stream = runtime.spawn({
    podId: pod.id,
    containerId: pod.containerId,
    executionTarget: 'sandbox',
    task: 'Correct pre-submit review findings',
    model: 'gpt-test',
    reasoningEffort: 'auto',
    workDir: '/workspace',
    env: { OPENAI_API_KEY: 'fixture-only' },
  });
  const consume = async () => {
    for await (const event of stream) {
      events.push(event);
      if (stopReading) {
        pod.lifecycleGeneration++;
        break;
      }
    }
  };
  if (stopReading) {
    await expect(consume()).rejects.toMatchObject({
      code: 'EXEC_EXIT_UNVERIFIED',
      message: expect.stringContaining('WebSocket close 1006'),
    });
  } else {
    await consume();
  }

  expect(connected).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      start: expect.objectContaining({
        command: expect.stringMatching(/^\/tmp\/\.autopod-execstream-/),
      }),
    }),
  );
  expect(write).toHaveBeenCalledOnce();
  expect(command).toHaveBeenNthCalledWith(
    1,
    pod.containerId,
    ['chmod', '0755', expect.stringMatching(/^\/tmp\/\.autopod-execstream-/)],
    expect.anything(),
  );
  return { events, snapshot, command, admit };
}

it('preserves ordinary completion when the terminal record and exit frame arrive', async () => {
  const { events, command, admit } = await run('complete');
  expect(events.filter((event) => event.type === 'complete')).toHaveLength(1);
  expect(events.filter((event) => event.type === 'error')).toEqual([]);
  expect(command).toHaveBeenCalledOnce();
  expect(admit).not.toHaveBeenCalled();
});

it('retains the unresolved exit when the consumer stops reading a stale stream', async () => {
  const { events, command, admit } = await run('lost', true);
  expect(events).toHaveLength(1);
  expect(command).toHaveBeenCalledOnce();
  expect(admit).not.toHaveBeenCalled();
});

it('retains a terminal record but holds validation when the exit frame was lost', async () => {
  const { events, command, admit } = await run('terminal-without-exit');
  expect(events.filter((event) => event.type === 'complete')).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({
    type: 'error',
    fatal: true,
    executionTermination: 'unverified',
    message: expect.stringContaining('Terminal record retained.'),
  });
  expect(command).toHaveBeenCalledOnce();
  expect(admit).not.toHaveBeenCalled();
});

it.each([
  'lost',
  'interrupted',
  'superseded',
] as const)('holds ordinary Codex with no exit, replayed command or retry admission (%s)', async (end) => {
  const { events, snapshot, command, admit } = await run(end);
  if (end === 'lost') expect(snapshot).toHaveBeenCalled();
  expect(events.filter((event) => event.type === 'complete')).toEqual([]);
  expect(events.filter((event) => event.type === 'error')).toEqual([
    expect.objectContaining({
      message: expect.stringMatching(/stream lost.*1006.*reconcile/i),
      executionTermination: 'unverified',
      fatal: true,
    }),
  ]);
  expect(command).toHaveBeenCalledOnce();
  expect(admit).not.toHaveBeenCalled();
});
