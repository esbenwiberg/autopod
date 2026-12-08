import { randomUUID } from 'node:crypto';
import type { RuntimeEvent } from '@autopod/shared';
import pino from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import {
  AzureSandboxApiClient,
  type WebSocketLike,
} from '../containers/azure-sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { createPodManager } from '../pods/pod-manager.js';
import type { PodRepository } from '../pods/pod-repository.js';
import { createTestContext } from '../test-utils/mock-helpers.js';
import { CodexRuntime } from './codex-runtime.js';

const logger = pino({ level: 'silent' });

afterEach(() => vi.unstubAllEnvs());

type Ending = 'complete' | 'lost' | 'superseded' | 'interrupted' | 'terminal-without-exit' | 'open';

function streamFixture(
  end: Ending,
  pod: { id: string; containerId: string; lifecycleGeneration: number },
  repo: PodRepository,
) {
  vi.stubEnv('AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS', '100');
  const connected = vi.fn();
  const start = vi.fn();
  let closeRemote = () => {};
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
            if (end !== 'open') socket.onclose?.({ code: end === 'complete' ? 1000 : 1006 });
          },
        };
        closeRemote = () => socket.onclose?.({ code: 1006 });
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
  return {
    snapshot,
    command,
    closeRemote: () => closeRemote(),
    stream: () =>
      runtime.spawn({
        podId: pod.id,
        containerId: pod.containerId,
        executionTarget: 'sandbox',
        task: 'Correct pre-submit review findings',
        model: 'gpt-test',
        reasoningEffort: 'auto',
        workDir: '/workspace',
        env: { OPENAI_API_KEY: 'fixture-only' },
      }),
    expectOneStart() {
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
    },
  };
}

async function run(end: Ending, stopReading = false) {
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
  const fixture = streamFixture(end, pod, repo);
  const events: RuntimeEvent[] = [];
  const consume = async () => {
    for await (const event of fixture.stream()) {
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

  fixture.expectOneStart();
  return { events, snapshot: fixture.snapshot, command: fixture.command, admit };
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

it.each([
  'terminal-without-exit',
  'open',
] as const)('retains the unresolved run in the task ledger and blocks worker, validation and PR retry (%s)', async (ending) => {
  const ctx = createTestContext();
  try {
    const manager = createPodManager(ctx.deps);
    const pod = manager.createSession(
      { profileName: 'test-profile', task: 'Correct pre-submit review findings' },
      'operator',
    );
    const containerId = randomUUID();
    const worktreePath = '/fixture/retained-source';
    ctx.podRepo.update(pod.id, {
      runtime: 'codex',
      executionTarget: 'sandbox',
      status: 'running',
      containerId,
      worktreePath,
    });
    const { lifecycleGeneration } = ctx.podRepo.getOrThrow(pod.id);
    const fixture = streamFixture(
      ending,
      { id: pod.id, containerId, lifecycleGeneration },
      ctx.podRepo,
    );

    const stream = (async function* () {
      for await (const event of fixture.stream()) {
        if (ending === 'open') ctx.podRepo.incrementLifecycleGeneration(pod.id);
        yield event;
      }
    })();
    expect(await manager.consumeAgentEvents(pod.id, stream)).toBe(
      ending === 'open' ? 'stopped' : 'failed',
    );
    expect(manager.getSession(pod.id)).toMatchObject({
      status: ending === 'open' ? 'running' : 'failed',
      containerId,
      worktreePath,
      lastValidationResult: null,
      prUrl: null,
    });
    if (ending !== 'open')
      expect(manager.getSession(pod.id).failureReason).toContain('WebSocket close 1006');
    expect(ctx.podRepo.taskExecutions?.terminationReconciliations(pod.id).pending).toEqual([
      expect.objectContaining({
        podId: pod.id,
        generation: lifecycleGeneration,
        resource: { executionTarget: 'sandbox', containerId },
      }),
    ]);
    expect(ctx.podRepo.taskExecutions?.snapshot(pod.id).agentRunCount).toBe(1);
    if (ending === 'open') fixture.closeRemote();
    await expect(manager.consumeAgentEvents(pod.id, fixture.stream())).rejects.toMatchObject({
      code: 'TASK_AGENT_RUN_ACTIVE',
    });
    await expect(manager.triggerValidation(pod.id)).rejects.toMatchObject({
      code: 'TASK_EXECUTION_TERMINATION_UNVERIFIED',
    });
    await expect(manager.retryCreatePr(pod.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(ctx.validationEngine.validate).not.toHaveBeenCalled();
    expect(ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(ctx.containerManager.kill).not.toHaveBeenCalled();
    expect(ctx.podRepo.taskExecutions?.snapshot(pod.id).agentRunCount).toBe(1);
    fixture.expectOneStart();
    expect(fixture.command).toHaveBeenCalledOnce();
  } finally {
    ctx.db.close();
  }
});
