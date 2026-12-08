import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import Fastify from 'fastify';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { podRoutes } from '../api/routes/pods.js';
import { CodexRuntime } from '../runtimes/codex-runtime.js';
import { createAgentExecutionFixture } from '../test-utils/agent-execution-helpers.js';
import { codexFixtureJsonl, codexPaginatedFixture } from '../test-utils/codex-paginated-fixture.js';
import { trackPaginatedWorkspace } from './paginated-workspace-reconciliation.js';
import type { PodManager } from './pod-manager.js';
import { createQualityScoreRecorder } from './quality-score-recorder.js';
import { createQualityScoreRepository } from './quality-score-repository.js';
import { computeQualitySignals } from './quality-signals.js';

const controls = [
  { mode: 'complete', reads: 1, edits: 1, coverage: 'complete' },
  { mode: 'multiline mirror', reads: 1, edits: 1, coverage: 'partial' },
  { mode: 'open native turn', reads: 1, edits: 1, coverage: 'partial' },
  { mode: 'open public turn', reads: 1, edits: 1, coverage: 'partial' },
  {
    mode: 'routine search',
    script: "rg --no-config -n 'term' src",
    reads: 1,
    edits: 1,
    coverage: 'complete',
  },
  {
    mode: 'unknown rg config',
    script: 'rg --max-depth 0 term sample.txt',
    reads: 1,
    edits: 1,
    coverage: 'partial',
  },
  {
    mode: 'file listing',
    script: "rg --no-config --files -g '*.ts' src",
    reads: 1,
    edits: 1,
    coverage: 'complete',
  },
  {
    mode: 'explicit file',
    script: 'rg --no-config --max-depth 0 term sample.txt',
    reads: 2,
    edits: 1,
    coverage: 'complete',
  },
  {
    mode: 'preprocessor',
    script: 'rg --no-config --pre helper term sample.txt',
    reads: 1,
    edits: 1,
    coverage: 'partial',
  },
  {
    mode: 'redirect',
    script: 'rg term sample.txt > result.txt',
    reads: 1,
    edits: 1,
    coverage: 'partial',
  },
  {
    mode: 'compound',
    script: 'rg term sample.txt && cat sample.txt',
    reads: 1,
    edits: 1,
    coverage: 'partial',
  },
  { mode: 'output only', script: 'rg --version', reads: 1, edits: 1, coverage: 'partial' },
  {
    mode: 'failed search',
    script: 'rg --no-config --max-depth 0 term sample.txt',
    reads: 1,
    edits: 1,
    coverage: 'partial',
  },
  { mode: 'disputed read', reads: null, edits: 1, coverage: 'partial' },
  { mode: 'replayed public item', reads: 1, edits: 1, coverage: 'complete' },
  { mode: 'conflicting public item', reads: null, edits: 1, coverage: 'partial' },
  { mode: 'disputed patch', reads: 1, edits: null, coverage: 'partial' },
  { mode: 'disputed workspace action', reads: 1, edits: null, coverage: 'partial' },
  { mode: 'foreign turn', reads: null, edits: null, coverage: 'unavailable' },
  { mode: 'foreign public thread', reads: null, edits: null, coverage: 'unavailable' },
  { mode: 'no native proof', reads: null, edits: null, coverage: 'unavailable' },
] as const;

it('excludes the entire group of overlapping mutations but keeps later independent edits', () => {
  const mutation = (start: number, end: number) => ({
    start,
    end,
    activities: [
      { kind: 'mutation', action: 'modify', source: 'file-change', path: 'a.ts' } as const,
    ],
  });
  const workspace = trackPaginatedWorkspace();
  workspace.capture({ start: 1, end: 2, clockStart: 1, clockEnd: 2 }, false);
  workspace.change({ path: 'a.ts', action: 'modify' });
  workspace.capture({ start: 100, end: 101, clockStart: 100, clockEnd: 101 }, true);
  const later = mutation(50, 55);
  const result = workspace.reconcile(
    {
      unresolvedWrite: false,
      ambiguousInspection: false,
      operations: [mutation(5, 40), mutation(10, 12), mutation(15, 20), later],
    },
    true,
  );
  expect(result.unresolvedWrite).toBe(true);
  expect(result.activities).toEqual(later.activities);
});

it.each(controls)('settles $mode evidence through the quality API', async (control) => {
  const { mode, reads, edits, coverage } = control;
  const f = createAgentExecutionFixture(true);
  const app = Fastify();
  const dir = await mkdtemp(join(tmpdir(), 'autopod-partial-quality-'));
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  try {
    vi.stubEnv('AUTOPOD_CODEX_STATE_DIR', dir);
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
    const now = Date.now();
    const { thread, records, publicItems, publicStart, publicEnd } = codexPaginatedFixture(now);
    records.splice(5, 3);
    publicItems.splice(2);
    const [publicRead, publicPatch] = publicItems;
    const [publicThread] = publicStart;
    const nativeRead = records[3];
    if (!publicRead || !publicPatch || !publicThread || !nativeRead)
      throw new Error('Missing fixture operation or thread');
    if (mode === 'open native turn') records.pop();
    if ('script' in control || mode === 'multiline mirror') {
      const script =
        'script' in control ? control.script : "printf '%s\n' fixture\nprintf '%s' done";
      const exit = mode === 'failed search' ? 1 : 0;
      const status = exit ? 'failed' : 'completed';
      records.splice(5, 0, {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          thread_id: thread,
          turn_id: 'turn-fixture',
          started_at_ms: now + 60,
          completed_at_ms: now + 61,
          item: {
            type: 'CommandExecution',
            id: 'exec-fixture-extra',
            command: ['/bin/zsh', '-lc', script],
            cwd: 'file:///workspace',
            status,
            exit_code: exit,
          },
        },
        ordinal: 5,
        timestamp: new Date(now + 75).toISOString(),
      });
      const publicCommand = {
        type: 'command_execution',
        id: 'item_58',
        command: `/bin/zsh -lc "${script}"`,
        aggregated_output: 'fixture output',
        status,
        exit_code: exit,
      };
      publicItems.push(publicCommand);
    }
    if (mode === 'disputed read') Object.assign(publicRead, { command: 'cat other.txt' });
    if (mode === 'disputed patch')
      Object.assign(publicPatch, {
        changes: [{ path: '/workspace/other.txt', kind: 'update' }],
      });
    if (mode === 'foreign turn') Object.assign(nativeRead.payload, { turn_id: 'foreign' });
    if (mode === 'foreign public thread') Object.assign(publicThread, { thread_id: 'foreign' });
    if (mode === 'replayed public item') publicItems.push({ ...publicRead });
    if (mode === 'conflicting public item')
      publicItems.push({ ...publicRead, command: 'cat other.txt' });
    const snapshot = (start: number, blob: string) => ({
      exitCode: 0,
      stderr: '',
      stdout: JSON.stringify({
        version: 1,
        complete: true,
        files: [['sample.txt', `100644:${blob.repeat(40)}`]],
        capture: {
          start: now + start,
          end: now + start + 5,
          clockStart: 10_000 + start,
          clockEnd: 10_005 + start,
        },
      }),
    });
    vi.mocked(f.cm.execInContainer)
      .mockResolvedValueOnce(snapshot(0, 'a'))
      .mockResolvedValueOnce(snapshot(200, mode === 'disputed workspace action' ? 'a' : 'b'));
    vi.mocked(f.cm.execStreaming).mockResolvedValue({
      stdout,
      stderr,
      exitCode: Promise.resolve(0),
      kill: vi.fn(async () => {}),
    });
    const runtime = new CodexRuntime(pino({ level: 'silent' }), f.cm, f.podRepo);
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
    if (mode === 'multiline mirror') {
      const opaque = publicItems.at(-1);
      if (!opaque) throw new Error('Missing fixture multiline command');
      items.splice(2, 0, {
        type: 'item.started',
        item: { ...opaque, status: 'in_progress' },
      });
    }
    stdout.write(codexFixtureJsonl([...publicStart, ...items]));
    const stream = (async function* () {
      let advanced = false;
      for await (const event of run) {
        yield event;
        if (advanced || event.type !== 'tool_use' || event.tool !== 'Bash') continue;
        advanced = true;
        expect(computeQualitySignals('prepare', f.deps).operationEvidence).toEqual({
          coverage: 'pending',
          verifiedReads: null,
          verifiedEdits: null,
        });
        if (mode !== 'no native proof') {
          const namespace = f.podRepo.retainedCoding?.sessionNamespace('prepare') ?? 'prepare';
          await mkdir(join(dir, namespace), { recursive: true });
          await writeFile(
            join(dir, namespace, `rollout-${thread}.jsonl`),
            codexFixtureJsonl(records.map((record, ordinal) => ({ ...record, ordinal }))),
          );
        }
        stdout.end(
          codexFixtureJsonl(mode === 'open public turn' ? publicEnd.slice(0, 1) : publicEnd),
        );
      }
    })();

    expect(await f.consumer.consumeAgentEvents('prepare', stream)).toBe('completed');
    const reopened = f.reopen();
    const scoreRepo = createQualityScoreRepository(f.db);
    const recorder = createQualityScoreRecorder({ ...f.deps, qualityScoreRepo: scoreRepo });
    recorder.start();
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
        model: 'gpt-5.5',
        runtime: 'codex',
        duration: 1000,
        filesChanged: 1,
        createdAt: new Date().toISOString(),
      },
    });
    recorder.stop();
    const manager = { getSession: reopened.pods.getOrThrow } as PodManager;
    podRoutes(
      app,
      manager,
      f.deps.eventRepo,
      undefined,
      reopened.pods,
      f.deps.escalationRepo,
      scoreRepo,
    );
    const response = await app.inject('/pods/prepare/quality');
    expect(response.statusCode).toBe(200);
    const complete = coverage === 'complete';
    expect(response.json()).toMatchObject({
      operationEvidence: { coverage, verifiedReads: reads, verifiedEdits: edits },
      readCount: complete ? reads : null,
      editCount: edits ?? 0,
      readEditRatio: complete ? reads : null,
      editsWithoutPriorRead: complete ? 0 : null,
      score: complete ? expect.any(Number) : null,
      ...(!['no native proof', 'open native turn', 'foreign public thread'].includes(mode) && {
        tokens: { input: 20, output: 10 },
      }),
    });
    expect(scoreRepo.get('prepare')?.score).toBe(complete ? response.json().score : null);
    const evidence = f.deps.eventRepo
      .getForSession('prepare', { includeProcessHealthEvidence: true })
      .flatMap((record) => record.processHealthEvidence ?? []);
    expect(JSON.stringify(evidence)).not.toMatch(
      /unified_diff|cat sample\.txt|printf|aggregated_output/,
    );
  } finally {
    stdout.destroy();
    stderr.destroy();
    await app.close();
    f.close();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
