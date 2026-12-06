import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { AgentEvent } from '@autopod/shared';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexRuntime } from '../runtimes/codex-runtime.js';
import { CodexStreamParser } from '../runtimes/codex-stream-parser.js';
import {
  agentEvents,
  createAgentExecutionFixture,
  syntheticComplete,
} from '../test-utils/agent-execution-helpers.js';
import { codexFixtureJsonl, codexPaginatedFixture } from '../test-utils/codex-paginated-fixture.js';
import { createAgentEventConsumption } from './agent-event-consumption.js';
import { createQualityScoreRecorder } from './quality-score-recorder.js';
import { createQualityScoreRepository } from './quality-score-repository.js';
import { computeQualitySignals } from './quality-signals.js';
import { createReadinessService } from './readiness-review.js';

const fixtures: ReturnType<typeof createAgentExecutionFixture>[] = [];
function fixture(disk = false) {
  const f = createAgentExecutionFixture(disk);
  fixtures.push(f);
  return f;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const f of fixtures.splice(0).reverse()) f.close();
});

describe('agent event consumption owner', () => {
  it.each([
    'covered',
    'failed read',
    'opaque command',
    'clock step',
    'read overlap',
    'overlapping observations',
    'unmatched later write',
    'write crossing capture',
    'failed observation',
  ] as const)('settles paginated process health after a workspace checkpoint with %s', async (mode) => {
    const f = fixture(true);
    f.accounts.create({
      id: 'fixture-openai',
      name: 'Codex fixture',
      provider: 'openai',
      credentials: { provider: 'openai', authJson: '{"OPENAI_API_KEY":"synthetic-fixture"}' },
    });
    f.profiles.update('test-profile', {
      modelProvider: 'openai',
      providerAccountId: 'fixture-openai',
    });
    f.podRepo.update('prepare', {
      runtime: 'codex',
      model: 'gpt-5.5',
      providerAccountIdSnapshot: 'fixture-openai',
      providerIdSnapshot: 'openai',
    });
    f.running();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const dir = await mkdtemp(join(tmpdir(), 'autopod-paginated-consumer-'));
    vi.stubEnv('AUTOPOD_CODEX_STATE_DIR', dir);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const runtime = new CodexRuntime(pino({ level: 'silent' }), f.cm, f.podRepo);
    const now = Date.now();
    const { thread, records, publicItems, publicStart, publicEnd } = codexPaginatedFixture(now);
    const publicRead = publicItems[0];
    if (!publicRead) throw new Error('Missing fixture command');
    const read = records[3]?.payload as { completed_at_ms: number; item: Record<string, unknown> };
    const third = records[6]?.payload as { started_at_ms: number; completed_at_ms: number };
    if (mode === 'failed read') {
      Object.assign(read.item, { status: 'failed', exit_code: 1 });
      Object.assign(publicRead, { status: 'failed', exit_code: 1 });
    }
    if (mode === 'opaque command') {
      read.item.command = ['/bin/bash', '-lc', 'echo x > sample.txt'];
      Object.assign(publicRead, { command: "/bin/bash -lc 'echo x > sample.txt'" });
    }
    if (mode === 'read overlap') read.completed_at_ms = now + 31;
    if (mode === 'unmatched later write') {
      third.started_at_ms = now + 45;
      third.completed_at_ms = now + 46;
    }
    if (mode === 'write crossing capture') {
      third.started_at_ms = now + 53;
    }
    const snapshot = (start: number, sample: string, blind: string) => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        version: 1,
        complete: true,
        files: [
          ['sample.txt', `100644:${sample.repeat(40)}`],
          ['blind.txt', `100644:${blind.repeat(40)}`],
        ],
        capture: {
          start: now + start,
          end: now + start + (mode === 'overlapping observations' && start === 50 ? 160 : 5),
          clockStart: 10_000 + start + (mode === 'clock step' && start > 0 ? 20 : 0),
          clockEnd:
            10_000 +
            start +
            (mode === 'overlapping observations' && start === 50 ? 160 : 5) +
            (mode === 'clock step' && start > 0 ? 20 : 0),
        },
      }),
    });
    vi.mocked(f.cm.execInContainer)
      .mockResolvedValueOnce(snapshot(0, 'a', 'a'))
      .mockResolvedValueOnce(
        mode === 'failed observation'
          ? { stdout: '', stderr: '', exitCode: 1 }
          : snapshot(50, 'c', 'a'),
      )
      .mockResolvedValueOnce(snapshot(200, 'd', 'b'));
    vi.mocked(f.cm.execStreaming).mockResolvedValue({
      stdout,
      stderr,
      exitCode: Promise.resolve(0),
      kill: vi.fn(async () => {}),
    });
    const live: AgentEvent[] = [];
    f.deps.eventBus.subscribe((event) => {
      if (event.type === 'pod.agent_activity') live.push(event.event);
    });
    const run = runtime.spawn({
      podId: 'prepare',
      task: 'Fixture',
      model: 'gpt-5.5',
      reasoningEffort: 'auto',
      workDir: '/workspace',
      containerId: 'container-123',
      env: {},
    });
    const items = publicItems.map((item) => ({ type: 'item.completed', item }));
    stdout.write(codexFixtureJsonl([...publicStart, ...items]));
    const stream = (async function* () {
      let advanced = false;
      for await (const event of run) {
        yield event;
        if (!advanced && event.type === 'tool_use' && event.tool === 'Bash') {
          advanced = true;
          await vi.advanceTimersByTimeAsync(15_000);
          expect(f.cm.execInContainer).toHaveBeenCalledTimes(2);
          const namespace = f.podRepo.retainedCoding?.sessionNamespace('prepare') ?? 'prepare';
          await mkdir(join(dir, namespace), { recursive: true });
          await writeFile(
            join(dir, namespace, `rollout-${thread}.jsonl`),
            codexFixtureJsonl(records),
          );
          stdout.end(codexFixtureJsonl(publicEnd));
        }
      }
    })();

    try {
      expect(await f.consumer.consumeAgentEvents('prepare', stream)).toBe('completed');
      expect(live.filter((event) => event.type === 'complete')).toHaveLength(1);
      expect(live.filter((event) => event.type === 'file_change')).toHaveLength(
        mode === 'failed observation' ? 2 : 3,
      );
      expect(live.filter((event) => event.type === 'file_change')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ source: 'workspace', path: 'blind.txt' }),
        ]),
      );
      f.reopen();
      const covered = mode === 'covered';
      const qualityScoreRepo = createQualityScoreRepository(f.db);
      const qualityDeps = { ...f.deps, qualityScoreRepo };
      expect(computeQualitySignals('prepare', qualityDeps)).toMatchObject({
        readCount: covered ? 1 : null,
        editCount: 4,
        readEditRatio: covered ? 1 / 4 : null,
        editsWithoutPriorRead: covered ? 1 : null,
        editChurnCount: 1,
        inspectionAvailability: covered ? 'available' : 'unavailable',
        tokens: { input: 20, output: 10 },
        score: null,
      });
      const privateRows = f.deps.eventRepo
        .getForSession('prepare', { includeProcessHealthEvidence: true })
        .flatMap((row) => (row.processHealthEvidence ? [row.processHealthEvidence] : []));
      expect(JSON.stringify(privateRows)).not.toMatch(/unified_diff|cat sample\.txt|echo x/);
      const readiness = createReadinessService(qualityDeps);
      expect(
        readiness.computePodReadiness('prepare').areas.find(({ area }) => area === 'quality')
          ?.summary,
      ).toMatch(covered ? /Provisional process health is low \(55\)/ : /unavailable/);
      const recorder = createQualityScoreRecorder(qualityDeps);
      recorder.start();
      try {
        f.deps.eventBus.emit({
          type: 'pod.completed',
          timestamp: new Date().toISOString(),
          podId: 'prepare',
          finalStatus: 'complete',
          summary: {
            id: 'prepare',
            profileName: 'test-profile',
            task: 'Fixture',
            status: 'complete',
            model: f.pod().model,
            runtime: 'codex',
            duration: 1000,
            filesChanged: 2,
            createdAt: new Date().toISOString(),
          },
        });
        expect(qualityScoreRepo.get('prepare')).toMatchObject({ score: covered ? 55 : null });
      } finally {
        recorder.stop();
      }
      f.reopen();
      expect(createQualityScoreRepository(f.db).get('prepare')?.score).toBe(covered ? 55 : null);
    } finally {
      stdout.destroy();
      stderr.destroy();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    'covered rollout',
    'failed patch',
    'display-only read',
    'missing observer',
  ])('process-health-edit-evidence retains native edits with %s', async (mode) => {
    const f = fixture(true);
    f.running();
    const supported = mode === 'covered rollout';
    const missingObserver = mode === 'missing observer';
    if (missingObserver) f.podRepo.update('prepare', { containerId: null });
    const snapshot = (hash: string) => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        version: 1,
        complete: true,
        files: [['src/a.ts', `100644:${hash.repeat(40)}`]],
      }),
    });
    vi.mocked(f.cm.execInContainer)
      .mockResolvedValueOnce(snapshot('a'))
      .mockResolvedValueOnce(snapshot('b'));
    const live: AgentEvent[] = [];
    f.deps.eventBus.subscribe((event) => {
      if (event.type === 'pod.agent_activity') live.push(event.event);
    });
    const rollout = (payload: Record<string, unknown>) => ({ type: 'event_msg', payload });
    const rolloutRead = [
      {
        type: 'function_call',
        call_id: 'read-1',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'sed -n 1,20p a.ts', workdir: '/workspace/src' }),
      },
      {
        type: 'exec_command_begin',
        call_id: 'read-1',
        command: ['/bin/bash', '-lc', 'sed -n 1,20p a.ts'],
        cwd: '/workspace/src',
      },
      { type: 'exec_command_end', call_id: 'read-1', exit_code: 0, stdout: 'old' },
    ].map(rollout);
    const item = {
      id: 'item_13',
      type: 'command_execution',
      command: "/bin/bash -lc 'sed -n 1,20p src/a.ts'",
    };
    const displayRead = [
      { type: 'item.started', item },
      rollout({
        type: 'function_call',
        call_id: 'call_opaque',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'exec "$@"', workdir: '/workspace' }),
      }),
      {
        type: 'item.completed',
        item: { ...item, exit_code: 0, status: 'completed', aggregated_output: 'old' },
      },
    ];
    const edits = [
      ...['edit-1', 'edit-2', 'edit-3'].flatMap((call_id) => [
        { type: 'custom_tool_call', name: 'apply_patch', call_id },
        {
          type: 'patch_apply_end',
          call_id,
          success: true,
          changes: {
            '/workspace/src/a.ts': {
              type: 'update',
              unified_diff: `@@ -1 +1 @@\n-old\n+${call_id}\n`,
            },
          },
        },
      ]),
      {
        type: 'patch_apply_end',
        call_id: 'no-op',
        success: true,
        changes: { '/workspace/src/a.ts': { type: 'update', unified_diff: '' } },
      },
      ...(mode === 'failed patch'
        ? [
            {
              type: 'patch_apply_end',
              call_id: 'failed',
              success: false,
              changes: { '/workspace/phantom.ts': { type: 'add', content: 'never applied' } },
            },
          ]
        : []),
    ].map(rollout);
    const lines = [...(mode === 'display-only read' ? displayRead : rolloutRead), ...edits];
    const stream = (async function* () {
      yield* CodexStreamParser.parse(
        Readable.from(lines.map((line) => `${JSON.stringify(line)}\n`)),
        'prepare',
        pino({ level: 'silent' }),
      );
      yield syntheticComplete;
    })();
    expect(await f.consumer.consumeAgentEvents('prepare', stream)).toBe('completed');
    f.reopen();
    expect(live.filter((event) => event.type === 'file_change')).toMatchObject(
      missingObserver
        ? Array.from({ length: 3 }, () => ({ action: 'modify', path: '/workspace/src/a.ts' }))
        : [{ source: 'workspace', action: 'modify', path: 'src/a.ts' }],
    );
    const stored = f.deps.eventRepo.getForSession('prepare', { type: 'pod.agent_activity' });
    expect(stored.map((row) => row.payload)).toMatchObject(live.map((event) => ({ event })));
    expect(f.deps.eventRepo.getSince(0).every((row) => !row.processHealthEvidence)).toBe(true);
    const visible = f.deps.eventRepo.getForSession('prepare');
    const diagnostic = Object.assign(vi.fn(), {
      budget: { remainingRows: visible.length, remainingBytes: 32_000 },
    });
    expect(
      f.deps.eventRepo.getForSession('prepare', { includeRetained: true, diagnostic }),
    ).toEqual(visible);
    expect(diagnostic).not.toHaveBeenCalled();
    const evidence = f.deps.eventRepo.getForSession('prepare', {
      includeProcessHealthEvidence: true,
    });
    if (mode === 'display-only read') {
      expect(
        live.filter((event) => event.type === 'tool_use' && event.input.call_id === item.id),
      ).toMatchObject([
        { tool: 'Bash', input: { call_id: item.id, command: item.command } },
        { tool: 'Bash', input: { call_id: item.id }, output: 'old (exit 0)' },
      ]);
      expect(
        evidence.some((row) => row.processHealthEvidence?.kind === 'inspection_finished'),
      ).toBe(false);
    }
    expect(
      evidence.flatMap((row) => {
        const item = row.processHealthEvidence;
        return item?.kind === 'activity' ? [item.activity] : [];
      }),
    ).toMatchObject(
      ['edit-1', 'edit-2', 'edit-3'].map((callId) => ({ source: 'file-change', callId })),
    );
    const qualityScoreRepo = createQualityScoreRepository(f.db);
    const qualityDeps = { ...f.deps, qualityScoreRepo };
    expect(computeQualitySignals('prepare', qualityDeps)).toMatchObject({
      inspectionAvailability: supported ? 'available' : 'unavailable',
      inspectionUnavailableReason: supported ? null : 'unresolved_write',
      readCount: supported ? 1 : null,
      editCount: 3,
      readEditRatio: supported ? 1 / 3 : null,
      editsWithoutPriorRead: supported ? 0 : null,
      editChurnCount: 1,
      score: null,
    });
    const readiness = createReadinessService(qualityDeps);
    const qualityArea = () =>
      readiness.computePodReadiness('prepare').areas.find(({ area }) => area === 'quality');
    expect(qualityArea()?.summary).toMatch(
      supported ? /Provisional process health is 63/ : /unavailable/,
    );

    const recorder = createQualityScoreRecorder(qualityDeps);
    recorder.start();
    try {
      f.deps.eventBus.emit({
        type: 'pod.completed',
        timestamp: syntheticComplete.timestamp,
        podId: 'prepare',
        finalStatus: 'complete',
        summary: {
          id: 'prepare',
          profileName: 'test-profile',
          task: 'Fixture task',
          status: 'complete',
          model: f.pod().model,
          runtime: f.pod().runtime,
          duration: 1_000,
          filesChanged: 1,
          createdAt: syntheticComplete.timestamp,
        },
      });
      expect(qualityScoreRepo.get('prepare')).toMatchObject({
        score: supported ? 63 : null,
        inspectionUnavailableReason: supported ? null : 'unresolved_write',
      });
      expect(qualityArea()?.summary).toMatch(supported ? /^Process health is 63/ : /unavailable/);
    } finally {
      recorder.stop();
    }
  });

  it('rechecks a report arriving during persisted cooldown before starting another worker', async () => {
    const f = fixture();
    f.running();
    vi.useFakeTimers({ now: Date.now() });
    const delay = vi.fn(async (milliseconds: number) => {
      vi.setSystemTime(Date.now() + milliseconds);
      f.deps.escalationRepo.insert({
        id: 'cooldown-infra',
        podId: 'prepare',
        type: 'report_blocker',
        timestamp: new Date().toISOString(),
        response: null,
        payload: {
          kind: 'infrastructure',
          requiresResponse: false,
          lifecycleGeneration: f.pod().lifecycleGeneration,
          description: 'Runner unavailable',
          attempted: [],
          needs: 'Qualified execution',
        },
      });
    });
    const consumer = createAgentEventConsumption(
      {
        ...f.deps,
        workerInfrastructureRetryBackoffMs: [1000],
        workerInfrastructureRetryDelay: delay,
      },
      f.consumerCaptured,
    );
    await consumer.consumeAgentEvents(
      'prepare',
      agentEvents({
        type: 'error',
        timestamp: syntheticComplete.timestamp,
        message: 'Transient provider failure',
        fatal: true,
        classification: {
          category: 'transient',
          definitive: false,
          sanitizedMessage: 'Transient provider failure',
        },
      }),
    );
    f.running();
    const executed = f.podRepo.workerRetries?.state('prepare').executedCount;
    let pulled = false;
    await expect(
      consumer.consumeAgentEvents(
        'prepare',
        (async function* () {
          pulled = true;
          yield syntheticComplete;
        })(),
      ),
    ).rejects.toMatchObject({ code: 'INFRASTRUCTURE_BLOCKED' });
    expect(delay).toHaveBeenCalledOnce();
    expect(pulled).toBe(false);
    expect(f.podRepo.workerRetries?.state('prepare').executedCount).toBe(executed);
    expect(f.consumerCaptured.reconcileInfrastructureBlocker).toHaveBeenCalledExactlyOnceWith(
      'prepare',
    );
  });
  it('does not start a worker when infrastructure is reported during baseline capture', async () => {
    const f = fixture();
    f.running();
    let resolve!: (value: { stdout: string; stderr: string; exitCode: number }) => void;
    vi.mocked(f.cm.execInContainer).mockImplementationOnce(
      async () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    let pulled = false;
    const consuming = f.consumer.consumeAgentEvents(
      'prepare',
      (async function* () {
        pulled = true;
        yield syntheticComplete;
      })(),
    );
    // A below-threshold report is durable without changing lifecycle or pause intent.
    f.deps.escalationRepo.insert({
      id: 'baseline-infra',
      podId: 'prepare',
      type: 'report_blocker',
      timestamp: new Date().toISOString(),
      response: null,
      payload: {
        kind: 'infrastructure',
        requiresResponse: false,
        lifecycleGeneration: f.pod().lifecycleGeneration,
        description: 'Runner unavailable',
        attempted: [],
        needs: 'Qualified execution',
      },
    });
    expect(f.pod().status).toBe('running');
    expect(f.consumerCaptured.pauseIntents.has('prepare')).toBe(false);
    const rejected = expect(consuming).rejects.toMatchObject({ code: 'INFRASTRUCTURE_BLOCKED' });
    resolve({
      stdout: JSON.stringify({ version: 1, complete: true, files: [] }),
      stderr: '',
      exitCode: 0,
    });
    await rejected;
    expect(pulled).toBe(false);
    expect(f.deps.eventRepo.getForSession('prepare', { type: 'pod.agent_activity' })).toEqual([]);
    expect(f.consumerCaptured.reconcileInfrastructureBlocker).toHaveBeenCalledExactlyOnceWith(
      'prepare',
    );
    expect(f.registry.activeAgentRuns.size).toBe(0);
  });

  it.each([
    'claude',
    'codex',
    'pi',
    'copilot',
  ] as const)('publishes one observed File event for %s shell edits before completion, preserving tool events', async (runtime) => {
    const f = fixture();
    f.running();
    f.podRepo.update('prepare', { runtime });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: f.directory });
    git('init', '-q');
    git('config', 'user.name', 'Observer Test');
    git('config', 'user.email', 'observer@example.invalid');
    git('config', 'core.hooksPath', '/dev/null');
    writeFileSync(join(f.directory, '.gitignore'), '*\n');
    writeFileSync(join(f.directory, 'source.ts'), 'initial');
    git('add', '-f', 'source.ts', '.gitignore');
    git('commit', '-qm', 'initial');
    vi.mocked(f.cm.execInContainer).mockImplementation(async (_id, command, options) => {
      options?.assertCurrent?.();
      return {
        stdout: execFileSync(process.execPath, command.slice(1), {
          cwd: f.directory,
          encoding: 'utf8',
        }),
        stderr: '',
        exitCode: 0,
      };
    });
    const live: AgentEvent[] = [];
    f.deps.eventBus.subscribe((event) => {
      if (event.type === 'pod.agent_activity') live.push(event.event);
    });
    // This test varies event runtime only; provider eligibility is covered
    // by provider-attempt tests rather than synthetic cross-provider accounts.
    const consumer = createAgentEventConsumption(
      { ...f.deps, providerAttemptRepo: undefined },
      {
        ...f.consumerCaptured,
        resolveEffectiveBoundProfile: () => f.profiles.get('test-profile'),
        ensureProviderAttempt: () => null,
        closeProviderAttempt: vi.fn(),
      },
    );
    const stream = (async function* () {
      // The baseline must exist before the first iterator pull edits anything.
      execFileSync('/bin/sh', ['-c', 'printf edited > source.ts'], { cwd: f.directory });
      yield {
        type: 'tool_use',
        timestamp: syntheticComplete.timestamp,
        tool: 'Bash',
        input: { command: 'edit via shell' },
      } as const;
      // A duplicate native patch report and even a failed/no-op phantom must
      // not produce additional File rows when observation is authoritative.
      yield {
        type: 'file_change',
        timestamp: syntheticComplete.timestamp,
        path: '/workspace/source.ts',
        action: 'modify',
      } as const;
      yield {
        type: 'file_change',
        timestamp: syntheticComplete.timestamp,
        path: 'phantom.ts',
        action: 'create',
      } as const;
      git('add', 'source.ts');
      git('commit', '-qm', 'agent edit');
      yield syntheticComplete;
    })();
    expect(await consumer.consumeAgentEvents('prepare', stream)).toBe('completed');
    expect(live.map((event) => event.type)).toEqual(['tool_use', 'file_change', 'complete']);
    expect(live[1]).toMatchObject({ path: 'source.ts', action: 'modify', source: 'workspace' });
    const stored = f.deps.eventRepo.getForSession('prepare', { type: 'pod.agent_activity' });
    expect(stored.map((entry) => entry.payload)).toMatchObject(
      live.map((event) => ({ type: 'pod.agent_activity', podId: 'prepare', event })),
    );
  });

  it.each([
    'pause',
    'replacement',
  ] as const)('does not start the worker or publish file events after %s during baseline capture', async (change) => {
    const f = fixture();
    f.running();
    let resolve!: (value: { stdout: string; stderr: string; exitCode: number }) => void;
    vi.mocked(f.cm.execInContainer).mockImplementationOnce(
      async () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    let pulled = false;
    const consuming = f.consumer.consumeAgentEvents(
      'prepare',
      (async function* () {
        pulled = true;
        yield syntheticComplete;
      })(),
    );
    if (change === 'pause') f.consumerCaptured.pauseIntents.set('prepare', Symbol('pause'));
    else f.podRepo.incrementLifecycleGeneration('prepare');
    resolve({
      stdout: JSON.stringify({ version: 1, complete: true, files: [] }),
      stderr: '',
      exitCode: 0,
    });
    expect(await consuming).toBe(change === 'pause' ? 'paused' : 'stopped');
    expect(pulled).toBe(false);
    expect(f.deps.eventRepo.getForSession('prepare', { type: 'pod.agent_activity' })).toEqual([]);
  });

  it.each([
    'pause',
    'replacement',
  ] as const)('drops a final snapshot and completion after %s while terminal observation is in flight', async (change) => {
    const f = fixture();
    f.running();
    let finishStarted!: () => void;
    const started = new Promise<void>((done) => {
      finishStarted = done;
    });
    let resolve!: (value: { stdout: string; stderr: string; exitCode: number }) => void;
    vi.mocked(f.cm.execInContainer)
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ version: 1, complete: true, files: [] }),
        stderr: '',
        exitCode: 0,
      })
      .mockImplementationOnce(async () => {
        finishStarted();
        return new Promise((done) => {
          resolve = done;
        });
      });
    const consuming = f.consumer.consumeAgentEvents('prepare', agentEvents(syntheticComplete));
    await started;
    if (change === 'pause') f.consumerCaptured.pauseIntents.set('prepare', Symbol('pause'));
    else f.podRepo.incrementLifecycleGeneration('prepare');
    resolve({
      stdout: JSON.stringify({
        version: 1,
        complete: true,
        files: [['late.ts', `100644:${'a'.repeat(40)}`]],
      }),
      stderr: '',
      exitCode: 0,
    });
    expect(await consuming).toBe(change === 'pause' ? 'paused' : 'stopped');
    expect(f.deps.eventRepo.getForSession('prepare', { type: 'pod.agent_activity' })).toEqual([]);
    expect(f.pod().inputTokens).toBe(0);
  });

  it.each([
    'paused',
    'superseded',
  ] as const)('retains bound unverified termination before suppressing %s events', async (mode) => {
    const f = fixture(true);
    f.running();
    const stream = (async function* () {
      if (mode === 'paused') f.consumerCaptured.pauseIntents.set('prepare', Symbol('pause'));
      else f.podRepo.incrementLifecycleGeneration('prepare');
      yield {
        type: 'error' as const,
        timestamp: syntheticComplete.timestamp,
        message: 'Native termination not confirmed',
        fatal: true,
        executionTermination: 'unverified' as const,
      };
    })();
    expect(await f.consumer.consumeAgentEvents('prepare', stream)).toBe(
      mode === 'paused' ? 'paused' : 'stopped',
    );
    expect(f.podRepo.taskExecutions?.hasUnverifiedTermination('prepare')).toBe(true);
    expect(f.podRepo.taskExecutions?.hasActiveRun('prepare')).toBe(true);
    expect(f.pod().status).toBe('running');
    expect(f.registry.activeAgentRuns.size).toBe(0);
    const reopened = f.reopen();
    expect(reopened.pods.taskExecutions?.hasUnverifiedTermination('prepare')).toBe(true);
    expect(reopened.pods.taskExecutions?.hasActiveRun('prepare')).toBe(true);
  });
  it('records a repeated completion once and settles every shared run owner', async () => {
    const f = fixture();
    f.running();
    expect(
      await f.consumer.consumeAgentEvents(
        'prepare',
        agentEvents(syntheticComplete, syntheticComplete),
      ),
    ).toBe('completed');
    expect(f.pod()).toMatchObject({
      inputTokens: 2,
      outputTokens: 3,
      costUsd: 0.01,
      phaseTokenUsage: { agent_initial: { inputTokens: 2, outputTokens: 3, costUsd: 0.01 } },
    });
    expect(f.repo.list('prepare')).toMatchObject([
      { outcome: 'completed', inputTokens: 2, outputTokens: 3 },
    ]);
    expect(f.registry.activeAgentRuns.size).toBe(0);
    expect(f.registry.activeAgentRunResolvers.size).toBe(0);
    expect(f.activity.lastEventWriteAt.size).toBe(0);
    expect(f.consumerCaptured.startCommitPolling).toHaveBeenCalledExactlyOnceWith('prepare');
    expect(f.consumerCaptured.stopCommitPolling).toHaveBeenCalledExactlyOnceWith('prepare');
    expect(f.podRepo.taskExecutions?.snapshot('prepare').agentRunCount).toBe(1);
  });
  it('rejects a superseded lifecycle before pulling the iterator or admitting a run', async () => {
    const f = fixture();
    f.running();
    const old = f.pod();
    f.podRepo.incrementLifecycleGeneration('prepare');
    let consumed = false;
    expect(
      await f.consumer.consumeAgentEvents(
        'prepare',
        (async function* () {
          consumed = true;
          yield syntheticComplete;
        })(),
        0,
        { generation: old.lifecycleGeneration, containerId: old.containerId },
      ),
    ).toBe('stopped');
    expect(consumed).toBe(false);
    expect(f.podRepo.taskExecutions?.snapshot('prepare').agentRunCount).toBe(0);
    expect(f.consumerCaptured.startCommitPolling).not.toHaveBeenCalled();
  });
  it('rethrows the original stream error after durable failure settlement and cleanup', async () => {
    const f = fixture();
    f.running();
    const failure = new Error('Synthetic stream transport failure');
    await expect(
      f.consumer.consumeAgentEvents(
        'prepare',
        (async function* () {
          yield await Promise.reject(failure);
        })(),
      ),
    ).rejects.toBe(failure);
    expect(f.repo.list('prepare').at(-1)?.outcome).toBe('failed');
    expect(f.podRepo.taskExecutions?.hasActiveRun('prepare')).toBe(false);
    expect(f.registry.activeAgentRuns.size).toBe(0);
    expect(f.registry.activeAgentRunResolvers.size).toBe(0);
    expect(f.consumerCaptured.stopCommitPolling).toHaveBeenCalledOnce();
  });
  it('honors pause intent without publishing the blocked event and releases its run', async () => {
    const f = fixture();
    f.running();
    f.consumerCaptured.pauseIntents.set('prepare', Symbol('pause'));
    expect(await f.consumer.consumeAgentEvents('prepare', agentEvents(syntheticComplete))).toBe(
      'paused',
    );
    expect(f.pod().inputTokens).toBe(0);
    expect(f.repo.list('prepare').at(-1)?.outcome).toBe('aborted');
    expect(f.registry.activeAgentRuns.size).toBe(0);
    expect(f.podRepo.taskExecutions?.hasActiveRun('prepare')).toBe(false);
  });
  it('settles its own promise while retaining replacement maps, polling and liveness', async () => {
    const f = fixture();
    f.running();
    const token = Symbol('replacement');
    const resolve = vi.fn();
    let settled: Promise<void> | undefined;
    const replacement = { token, settled: Promise.resolve(), isCurrent: () => true };
    const stream = (async function* () {
      settled = f.registry.activeAgentRuns.get('prepare')?.settled;
      f.registry.activeAgentRuns.set('prepare', replacement);
      f.registry.activeAgentRunResolvers.set('prepare', { token, resolve });
      f.activity.lastEventWriteAt.set('prepare', 1);
      yield syntheticComplete;
    })();
    expect(await f.consumer.consumeAgentEvents('prepare', stream)).toBe('stopped');
    await expect(settled).resolves.toBeUndefined();
    expect(f.registry.activeAgentRuns.get('prepare')).toBe(replacement);
    expect(f.registry.activeAgentRunResolvers.get('prepare')?.resolve).toBe(resolve);
    expect(resolve).not.toHaveBeenCalled();
    expect(f.activity.lastEventWriteAt.get('prepare')).toBe(1);
    expect(f.consumerCaptured.stopCommitPolling).not.toHaveBeenCalled();
    expect(f.pod().inputTokens).toBe(0);
  });
  it('settles a first linked repair without inheriting the parent run as unmeasured usage', async () => {
    const f = fixture();
    f.running();
    f.podRepo.update('prepare', { tokenBudget: 100 });
    await f.consumer.consumeAgentEvents('prepare', agentEvents(syntheticComplete));
    expect(f.pod().tokenTelemetryAccuracy).toBe('complete');
    const parent = f.pod();
    f.podRepo.insert({
      id: 'repair',
      profileName: parent.profileName,
      task: 'Repair PR',
      status: 'running',
      model: parent.model,
      runtime: parent.runtime,
      executionTarget: parent.executionTarget,
      branch: 'repair',
      userId: parent.userId,
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      linkedPodId: parent.id,
      providerAccountIdSnapshot: parent.providerAccountIdSnapshot,
      providerIdSnapshot: parent.providerIdSnapshot,
    });
    f.podRepo.update('repair', { containerId: 'repair-container' });
    const task = () => f.podRepo.taskExecutions?.snapshot('repair');
    expect(task()).toMatchObject({ agentRunCount: 1, tokenBudget: 100 });
    await f.consumer.consumeAgentEvents('repair', agentEvents(syntheticComplete));
    expect(f.podRepo.getOrThrow('repair').tokenTelemetryAccuracy).toBe('complete');
    expect(task()).toMatchObject({
      agentRunCount: 2,
      budgetCountedTokens: 10,
      budgetCheck: { status: 'below_recorded_limit' },
    });
    f.podRepo.update('prepare', { tokenTelemetryAccuracy: 'partial' });
    expect(task()?.budgetCheck).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('pod prepare provider attempt #1'),
    });
  });

  it('preserves terminal usage/provider/task history through private SQLite close and reopen', async () => {
    const f = fixture(true);
    f.running();
    await f.consumer.consumeAgentEvents('prepare', agentEvents(syntheticComplete));
    const pod = f.pod();
    const task = f.podRepo.taskExecutions?.snapshot('prepare');
    const before = f.db.prepare('SELECT * FROM provider_attempts WHERE pod_id = ?').all('prepare');
    const unrelated = f.profiles.get('test-profile');
    const next = f.reopen();
    expect(f.db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(f.db.pragma('foreign_key_check')).toEqual([]);
    expect(next.pods.getOrThrow('prepare')).toEqual(pod);
    expect(next.pods.taskExecutions?.snapshot('prepare')).toEqual(task);
    expect(f.db.prepare('SELECT * FROM provider_attempts WHERE pod_id = ?').all('prepare')).toEqual(
      before,
    );
    expect(next.profiles.get('test-profile')).toEqual(unrelated);
  });
  it('retains unverified task admission through actual SQLite reopen without leaking in-memory ownership', async () => {
    const f = fixture(true);
    f.running();
    expect(
      await f.consumer.consumeAgentEvents(
        'prepare',
        agentEvents({
          type: 'error',
          timestamp: syntheticComplete.timestamp,
          message: 'Synthetic unverified exit',
          fatal: true,
          executionTermination: 'unverified',
        }),
      ),
    ).toBe('failed');
    expect(f.podRepo.taskExecutions?.hasActiveRun('prepare')).toBe(true);
    expect(f.registry.activeAgentRuns.size).toBe(0);
    expect(f.registry.activeAgentRunResolvers.size).toBe(0);
    const task = f.podRepo.taskExecutions?.snapshot('prepare');
    const next = f.reopen();
    expect(f.db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(f.db.pragma('foreign_key_check')).toEqual([]);
    expect(next.pods.taskExecutions?.hasActiveRun('prepare')).toBe(true);
    expect(next.pods.taskExecutions?.snapshot('prepare')).toEqual(task);
  });
});
