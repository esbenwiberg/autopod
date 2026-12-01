import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AuthError, type SavedHostChecksRequest } from '@autopod/shared';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../api/error-handler.js';
import { authPlugin } from '../api/plugins/auth.js';
import { checkpointRecoveryRoutes } from '../api/routes/checkpoint-recovery.js';
import { savedWorkDraftRoutes } from '../api/routes/saved-work-draft-pr.js';
import { resolveLaunchAgentRoute } from '../configuration/agent-route-resolution.js';
import { admitLaunch } from '../configuration/launch-admission.js';
import { resolveLaunchExecutionSettings } from '../configuration/launch-execution-settings.js';
import { createLaunchSnapshotRepository } from '../configuration/launch-snapshot.js';
import { AzureSandboxApiClient } from '../containers/azure-sandbox-api-client.js';
import type { SandboxApiClient } from '../containers/sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { createDatabase } from '../db/connection.js';
import { createProviderAccountStore } from '../provider-accounts/provider-account-store.js';
import {
  createTestConfiguration,
  testExecutionCapabilities,
} from '../test-utils/configuration-helpers.js';
import { createTestContext, createTestDb, logger } from '../test-utils/mock-helpers.js';
import { IsolatedReviewer } from '../validation/isolated-reviewer.js';
import { createLocalValidationEngine } from '../validation/local-validation-engine.js';
import { ReviewerRunRepository } from '../validation/reviewer-run-repository.js';
import { LocalWorktreeManager } from '../worktrees/local-worktree-manager.js';
import { checkpointSandboxWorkspace } from '../worktrees/sandbox-workspace-checkpoint.js';
import { createPodManager } from './pod-manager.js';
import { createPodQueue } from './pod-queue.js';
import { createPodRepository } from './pod-repository.js';
import { reconcileSandboxSessions } from './reconciler.js';
import { captureSandboxCheckpointAuthority } from './sandbox-checkpoint-policy.js';
import { SandboxOrphanReaper } from './sandbox-orphan-reaper.js';
import { createSavedCheckpointCaptureWitness } from './saved-checkpoint-capture.js';
import {
  assertSourceDeliveryAllowed,
  assertSourceResourceReleasable,
} from './source-custody-guards.js';
import { captureValidationMutationGuard } from './validation-recovery-policy.js';
import { WorkspaceCheckpointController } from './workspace-checkpoint-controller.js';
import { createWorkspaceCheckpointRepository } from './workspace-checkpoint-repository.js';

const exec = promisify(execFile);
const git = async (cwd: string, args: string[]) =>
  (
    await exec(
      'git',
      [
        '-c',
        'user.name=Saved source fixture',
        '-c',
        'user.email=fixture@example.test',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {
        cwd,
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
  ).stdout;
const original = 'f90045be-3ee3-45a6-9217-01e3aa64faa1';
const replacement = 'bdfb378d-850d-4c75-b2fa-860d77745b8f';
const scope = 'fixture-sandbox-namespace';
const owner = { authorization: 'Bearer owner' };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
function present<T>(value: T | undefined | null): T {
  if (value == null) throw new Error('Fixture evidence unavailable');
  return value;
}
function appFor(manager: ReturnType<typeof createPodManager>) {
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  authPlugin(app, {
    async validateToken(token) {
      if (!['owner', 'other', 'application'].includes(token)) throw new AuthError('Invalid token');
      return {
        oid: token === 'other' ? 'other' : 'owner',
        preferred_username: token,
        name: token,
        roles: ['admin'],
        aud: 'fixture',
        iss: 'fixture',
        iat: 0,
        exp: 9999999999,
        ...(token !== 'application' ? { operatorPrincipal: 'delegated-user' as const } : {}),
      };
    },
  });
  checkpointRecoveryRoutes(app, manager);
  savedWorkDraftRoutes(app, manager);
  cleanups.push(async () => {
    await app.close();
  });
  return app;
}
async function fixture(
  options: {
    legacy?: boolean;
    unsettled?: boolean;
    mutateAfterChecks?: boolean;
    retryableFailure?: boolean;
    productionGate?: boolean;
    realQueue?: boolean;
    rejectRefusal?: boolean;
    createFailure?: 'upload' | 'unknown' | 'alias';
    redirectAt?: 'upload' | 'extraction' | 'materialization';
    materializationFailure?: 'stale-before-send' | 'stale-after-response' | 'missing-exit';
  } = {},
) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'saved-host-checks-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  vi.stubEnv('DATA_DIR', root);
  const dbPath = path.join(root, 'db.sqlite');
  const template = createTestDb();
  await template.backup(dbPath);
  template.close();
  const db = createDatabase(dbPath, logger, { fileMustExist: true });
  cleanups.push(async () => {
    if (db.open) db.close();
  });
  const ctx = createTestContext({ db });
  if (!options.productionGate) ctx.deps.savedHostChecksRolloutQualified = () => true;
  const cfg = createTestConfiguration(db);
  const ai = cfg.store.get('ai', 'ai');
  cfg.store.write({
    id: ai.id,
    kind: 'ai',
    name: ai.name,
    expectedRevision: ai.revision,
    payload: {
      ...ai.payload,
      reviewer: { mode: 'independent', route: { ...ai.payload.main, model: 'claude-opus-4-6' } },
    },
  });
  const flow = cfg.store.get('workflow', 'flow');
  cfg.store.write({
    id: flow.id,
    kind: 'workflow',
    name: flow.name,
    expectedRevision: flow.revision,
    payload: {
      ...flow.payload,
      validationPhases: ['build', 'test', 'facts', 'review'],
      completion: 'approval',
    },
  });
  vi.mocked(cfg.services.executionCapabilities).mockResolvedValue({
    ...testExecutionCapabilities,
    target: 'sandbox',
  });
  const accounts = createProviderAccountStore(db);
  accounts.create({
    id: 'account',
    name: 'Fixture',
    provider: 'anthropic',
    credentials: { provider: 'anthropic', apiKey: 'fixture' },
  });
  vi.mocked(cfg.services.resolveAgentRoute).mockImplementation((route) =>
    resolveLaunchAgentRoute(route, accounts),
  );
  const snapshots = createLaunchSnapshotRepository(db, cfg.store);
  ctx.deps.providerAccountStore = accounts;
  const reviewer = new IsolatedReviewer({
    runs: new ReviewerRunRepository(db),
    accounts,
    logger,
    manager: () => ctx.containerManager,
    image: () => 'fixture.azurecr.io/reviewer:saved-host',
    readPod: (id) => ctx.podRepo.getOrThrow(id),
    assertAllowed: vi.fn(async () => {}),
  });
  const review = vi.fn(async () => ({
    stdout: JSON.stringify({
      status: 'pass',
      reasoning: 'Fixture review',
      issues: [],
      requirementsCheck: [],
    }),
  }));
  vi.spyOn(reviewer, 'executor').mockReturnValue(review);
  ctx.deps.launchConfiguration = {
    read: snapshots.get,
    reviewer,
    executionSettings: (config) =>
      resolveLaunchExecutionSettings(config, { image: 'fixture.azurecr.io/sandbox:test' }),
    assertCurrentCapabilities: vi.fn(async () => {}),
    prepareEnvironment: vi.fn(async () => 'fixture.azurecr.io/sandbox:test'),
  };
  const worktrees = new LocalWorktreeManager({ logger, cacheDir: root, worktreeDir: root });
  const inspect = vi.fn(worktrees.inspectSourceAdoption.bind(worktrees));
  ctx.worktreeManager.inspectSourceAdoption = inspect;
  ctx.worktreeManager.getChangedPathsAgainstBase =
    worktrees.getChangedPathsAgainstBase.bind(worktrees);
  ctx.worktreeManager.getCommitLog = worktrees.getCommitLog.bind(worktrees);
  ctx.worktreeManager.getDiff = vi.fn(worktrees.getDiff.bind(worktrees));
  const cm = Object.assign(ctx.containerManager, { executionResourceScope: scope });
  const manager = createPodManager(ctx.deps);
  const admitted = await admitLaunch({
    request: {
      repositoryId: 'repo-a',
      profileId: 'profile',
      task: 'Fixture real saved source first checks',
      overrides: { execution: { target: 'sandbox' } },
      work: {
        contract: {
          contractVersion: 1,
          title: 'Source accepted',
          dependsOn: [],
          scenarios: [
            {
              id: 'source',
              given: ['saved source'],
              when: ['checking'],
              // biome-ignore lint/suspicious/noThenProperty: frozen scenario format, an array not a thenable
              then: ['the exact file is used'],
            },
          ],
          humanReview: [],
          requiredFacts: [
            {
              id: 'source-file',
              kind: 'integration-test',
              proves: ['source'],
              command: 'git rev-parse HEAD',
              artifact: { path: 'source.txt', change: 'update' },
            },
          ],
        },
      },
    },
    actorId: 'owner',
    services: cfg.services,
    snapshots,
    createPod: (config) => manager.createResolvedSession(config, 'owner').id,
  });
  const podId = admitted.podId;
  const pod = () => ctx.podRepo.getOrThrow(podId);
  const branch = pod().branch;
  const guest = path.join(root, 'producing-guest');
  const bare = path.join(root, 'host.git');
  const worktree = path.join(root, 'original-host');
  await git(root, ['init', '-b', branch, guest]);
  await writeFile(path.join(guest, 'source.txt'), 'base\n');
  await writeFile(path.join(guest, '.gitignore'), 'ignored-original\n');
  await git(guest, ['add', '.']);
  await git(guest, ['commit', '-m', 'base']);
  const base = (await git(guest, ['rev-parse', 'HEAD'])).trim();
  await git(root, ['clone', '--bare', '--no-local', guest, bare]);
  await git(bare, ['worktree', 'add', '--', worktree, branch]);
  await writeFile(path.join(worktree, 'ignored-original'), 'retain original report');
  await writeFile(path.join(guest, 'source.txt'), 'new source\n');
  await git(guest, ['commit', '-am', 'saved source']);
  const head = (await git(guest, ['rev-parse', 'HEAD'])).trim();
  const tree = (await git(guest, ['rev-parse', 'HEAD^{tree}'])).trim();
  const captureRef = `refs/autopod-checkpoints/${podId}`;
  await git(guest, ['update-ref', captureRef, head]);
  const bundle = path.join(root, 'producing.bundle');
  await git(guest, ['bundle', 'create', bundle, captureRef]);
  ctx.podRepo.update(podId, {
    status: 'running',
    worktreePath: worktree,
    containerId: original,
    startCommitSha: base,
  });
  const tasks = present(ctx.podRepo.taskExecutions);
  present(ctx.podRepo.completionJournal).begin(pod());
  const run = tasks.beginRun(podId, 1, 1, {
    runtime: 'claude',
    model: pod().model,
    providerAccountId: 'account',
    resource: { containerId: original, executionTarget: 'sandbox' },
  });
  vi.mocked(cm.readFile).mockResolvedValue([head, tree, head, tree].join('\n'));
  vi.mocked(cm.readFileBinary).mockImplementation(() => readFile(bundle));
  const records = createWorkspaceCheckpointRepository(db);
  const captureController = new WorkspaceCheckpointController({
    captureAuthority: () =>
      captureSandboxCheckpointAuthority(pod(), captureValidationMutationGuard(ctx.podRepo, pod())),
    records,
    captureSavedCheckpoint: options.legacy
      ? undefined
      : createSavedCheckpointCaptureWitness(
          db,
          (id) => ctx.podRepo.getOrThrow(id),
          () => scope,
        ),
    observe: async () => ({ head, tree, dirty: false }),
    checkpoint: (id, _reason, sequence, assertCurrent) =>
      checkpointSandboxWorkspace({
        containerManager: cm,
        containerId: original,
        podId: id,
        sequence,
        worktreePath: worktree,
        assertCurrent,
        unpublishedSourceBase: base,
      }),
  });
  const captured = present((await captureController.request(podId, 'completion')).result);
  if (!options.unsettled) tasks.finishRun(run, 'completed', null);
  present(ctx.podRepo.completionJournal).settle(pod());
  // Drive the real ordinary pre-admission path once: the fixture refuses the
  // host-side review diff. No validation admission/result is fabricated.
  ctx.deps.sandboxWorkspaceCheckpoint = vi.fn(async () => captured);
  vi.mocked(ctx.worktreeManager.getDiff).mockRejectedValueOnce(
    new Error('Fixture review source unavailable'),
  );
  // Hold the real queue behind an unrelated in-memory slot until after the
  // API response and pre-dispatch assertions, as on a busy daemon.
  const slot = Promise.withResolvers<void>();
  const queue = createPodQueue(
    1,
    (id) => (id === 'occupied-slot' ? slot.promise : setupManager.processPod(id)),
    logger,
  );
  if (options.realQueue) {
    queue.enqueue('occupied-slot');
    const enqueue = ctx.deps.enqueueSession;
    ctx.deps.enqueueSession = (id) => {
      enqueue(id);
      queue.enqueue(id);
    };
    cleanups.push(async () => {
      slot.resolve();
      await queue.drain();
    });
  }
  const refusalWrite = vi.spyOn(
    present(ctx.podRepo.retainedCheckpoints).savedHost,
    'recordRefusal',
  );
  const setupManager = createPodManager(ctx.deps);
  if (options.rejectRefusal)
    db.exec(`CREATE TRIGGER reject_fixture_refusal AFTER INSERT ON saved_host_check_refusals
      BEGIN SELECT RAISE(FAIL,'fixture refuses supplemental write'); END`);
  if (options.unsettled) {
    // Setup the state with genuine refusal under prior completed worker in a
    // separate fixture; this variant exposes no settled worker evidence.
    ctx.podRepo.update(podId, { status: 'review_required' });
  } else {
    await setupManager.triggerValidation(podId);
  }
  expect(pod().status).toBe('review_required');
  expect(pod().validationAttempts).toBe(0);
  expect(pod().lastValidationResult).toBeNull();
  ctx.enqueuedSessions.length = 0;
  const effectIds: string[] = [];
  const guard = (id: string) => {
    effectIds.push(id);
    expect(id).not.toBe(original);
  };
  const candidate = path.join(root, 'fresh-guest');
  let uploadedStore: string | undefined;
  const materialized = vi.fn();
  const redirect = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    expect(init?.redirect).toBe('error');
    return new Response(null, {
      status: 307,
      headers: { Location: 'https://redirect.invalid/never-sent' },
    });
  });
  const transport = new AzureSandboxApiClient(
    {
      subscriptionId: 'fixture',
      resourceGroup: 'fixture',
      location: 'swedencentral',
      sandboxGroup: 'fixture',
      retry: { maxAttempts: 3, baseDelayMs: 0 },
      credential: {
        getToken: async () => ({ token: 'fixture', expiresOnTimestamp: Date.now() + 60_000 }),
      },
      fetch: redirect,
    },
    logger,
  );
  const supersedeCandidate = () =>
    db.prepare("UPDATE pods SET worktree_path='/different-owner' WHERE id=?").run(podId);
  const provider: Pick<
    SandboxApiClient,
    'createRetainedSandbox' | 'destroy' | 'writeFile' | 'exec' | 'supportsBoundedExec'
  > = {
    supportsBoundedExec: true,
    createRetainedSandbox: vi.fn(async (_cfg, custody) => {
      custody.assertCurrent();
      if (options.createFailure === 'unknown') throw new Error('fixture lost the create response');
      const created = options.createFailure === 'alias' ? original.toUpperCase() : replacement;
      custody.acceptCreated(created);
      custody.assertCandidate(created);
      return created;
    }),
    destroy: vi.fn(async () => {
      throw new Error('fixture must never delete');
    }),
    writeFile: vi.fn(async (id, file, content, writeOptions) => {
      expect(id).toBe(replacement);
      expect(pod().containerId).toBe(id);
      expect(writeOptions).toMatchObject({ singleAttempt: true, rejectRedirect: true });
      if (options.redirectAt === 'upload')
        return transport.writeFile(id, file, content, writeOptions);
      writeOptions?.beforeSend?.();
      if (options.createFailure === 'upload') throw new Error('fixture files API failed');
    }),
    exec: vi.fn(async (id, argv, opts) => {
      expect(pod().containerId).toBe(id);
      expect(opts).toMatchObject({
        singleAttempt: true,
        rejectRedirect: true,
        maxOutputBytes: expect.any(Number),
      });
      if (argv[3] === 'autopod-volume-extract') {
        if (options.redirectAt === 'extraction') return transport.exec(id, argv, opts);
        opts?.beforeSend?.();
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      expect(argv[3]).toBe('autopod-saved-host-checkout');
      expect(argv[4]).toBe(branch);
      if (options.redirectAt === 'materialization') return transport.exec(id, argv, opts);
      if (options.materializationFailure === 'missing-exit') {
        const pending = new AzureSandboxApiClient(
          {
            subscriptionId: 'fixture',
            resourceGroup: 'fixture',
            location: 'swedencentral',
            sandboxGroup: 'fixture',
            credential: {
              getToken: async () => ({ token: 'fixture', expiresOnTimestamp: Date.now() + 60_000 }),
            },
            fetch: async () => Response.json({ stdout: 'queued', stderr: '' }),
          },
          logger,
        );
        return pending.exec(id, argv, opts);
      }
      await Promise.resolve(); // Model transport authorization or staging before the send.
      if (options.materializationFailure === 'stale-before-send') supersedeCandidate();
      opts?.beforeSend?.();
      guard(id);
      materialized(id);
      await git(root, [
        'clone',
        '--no-local',
        '--template=',
        '--branch',
        branch,
        present(uploadedStore),
        candidate,
      ]);
      await git(candidate, ['remote', 'remove', 'origin']);
      expect((await git(candidate, ['remote'])).trim()).toBe('');
      await expect(
        readFile(path.join(candidate, '.git/objects/info/alternates')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      if (options.materializationFailure === 'stale-after-response') supersedeCandidate();
      return { stdout: '', stderr: '', exitCode: 0 };
    }),
  };
  const sandbox = new SandboxContainerManager(provider as SandboxApiClient, logger);
  cm.spawnRetainedSandbox = vi.fn(async (cfg, custody) => {
    expect(cfg.volumes?.map((v) => v.container)).toEqual(['/mnt/saved-checkout.git']);
    uploadedStore = cfg.volumes?.[0]?.host;
    expect(uploadedStore).not.toBe(bare);
    return sandbox.spawnRetainedSandbox(cfg, custody);
  });
  cm.execRetainedSandbox = sandbox.execRetainedSandbox.bind(sandbox);
  const defaultExec = present(vi.mocked(cm.execInContainer).getMockImplementation());
  vi.mocked(cm.execInContainer).mockImplementation(async (id, argv, opts) => {
    guard(id);
    if (argv[2]?.includes('autopod-validation-source-v1')) {
      const index = argv.indexOf('/usr/bin/git');
      const stdout = await git(candidate, argv.slice(index + 3));
      return { stdout: stdout + (argv[index - 1] ?? ''), stderr: '', exitCode: 0 };
    }
    if (argv[2]?.startsWith('test -e ') && argv[2].includes('/workspace/source.txt')) {
      await readFile(path.join(candidate, 'source.txt'));
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (argv.some((part) => part.includes('git rev-parse HEAD'))) {
      const stdout = await git(candidate, ['rev-parse', 'HEAD']);
      expect(stdout.trim()).toBe(head);
      return { stdout, stderr: '', exitCode: 0 };
    }
    return defaultExec(id, argv, opts);
  });
  vi.mocked(cm.getStatus).mockImplementation(async (id) => {
    guard(id);
    return 'running';
  });
  for (const fn of [cm.start, cm.stop, cm.kill])
    vi.mocked(fn).mockImplementation(async (id) => {
      guard(id);
    });
  const stream = async function* (value: string) {
    if (value) yield value;
  };
  vi.mocked(cm.execStreaming).mockImplementation(async (id, argv) => {
    guard(id);
    const command = argv.join(' ');
    if (!command.includes('npm run build') && !command.includes('npm test'))
      throw new Error('Unrecognized fixture streaming command');
    expect(await readFile(path.join(candidate, 'source.txt'), 'utf8')).toBe('new source\n');
    return {
      stdout: stream('fixture command ran'),
      stderr: stream(''),
      exitCode: Promise.resolve(0),
      kill: async () => {},
    };
  });
  vi.mocked(cm.spawn).mockClear();
  vi.mocked(cm.writeFile).mockClear();
  vi.mocked(cm.writeFile).mockImplementation(async (id) => {
    guard(id);
  });
  const engine = createLocalValidationEngine(cm, logger);
  vi.mocked(ctx.validationEngine.validate).mockImplementation(
    async (config, progress, signal, callbacks) => {
      expect(config.containerId).toBe(replacement);
      expect(config.reviewSource).toEqual({ head, tree });
      expect(config.startCommitSha).toBe(base);
      expect(config.skipPhases).not.toContain('review');
      expect(config.skipPhases).not.toContain('facts');
      expect(config.reviewerExecutor).toBeTypeOf('function');
      const result = await engine.validate(config, progress, signal, callbacks);
      expect(result.factValidation?.status).toBe('pass');
      expect(result.taskReview?.status).toBe('pass');
      if (options.mutateAfterChecks)
        await writeFile(path.join(candidate, 'source.txt'), 'changed mid-check');
      if (options.retryableFailure) {
        result.overall = 'fail';
        result.infrastructureFailure = {
          phase: 'test',
          code: 'FIXTURE_INCOMPLETE',
          message: 'Test transport failed',
          retryable: true,
        };
      }
      return result;
    },
  );
  const app = appFor(setupManager);
  const url = `/pods/${podId}/saved-host-checks`;
  const inspectRoute = async (headers = owner) =>
    app.inject({ method: 'GET', url: `${url}?sequence=1`, headers });
  const post = (body: SavedHostChecksRequest, headers = owner) =>
    app.inject({ method: 'POST', url, headers, payload: body });
  const request = async (): Promise<SavedHostChecksRequest> => {
    const response = await inspectRoute();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      state: 'requires-selection',
      head,
      tree,
      base,
      originalSandboxContents: 'unknown',
    });
    return {
      id: 'request-1',
      sequence: 1,
      expectedBinding: response.json().expectedBinding,
      acceptUnknownSandboxChanges: true,
      reason: 'Select saved committed source without assuming final original workspace bytes',
    };
  };
  return {
    ctx,
    db,
    dbPath,
    pod,
    podId,
    app,
    url,
    request,
    post,
    inspectRoute,
    manager: setupManager,
    queue: {
      pending: () => queue.pending,
      drain: async () => {
        slot.resolve();
        await queue.drain();
      },
    },
    worktree,
    base,
    head,
    cm,
    provider,
    redirect,
    materialized,
    refusalWrite,
    effectIds,
    inspect,
    cfg,
  };
}

const counts = (f: Awaited<ReturnType<typeof fixture>>) => ({
  admissions: f.ctx.podRepo.taskRetries?.state(f.podId).admissionCount,
  dispatches: f.db.prepare('SELECT count(*) FROM validation_dispatches').pluck().get(),
  publications: f.db.prepare('SELECT count(*) FROM source_publication_intents').pluck().get(),
});

describe('saved-host first checks: authenticated entry and normal queue', () => {
  it('queues exactly once and persists a non-deliverable checked result with no original Sandbox I/O', async () => {
    const f = await fixture({ realQueue: true });
    const req = await f.request();
    expect((await f.post(req)).json()).toMatchObject({
      state: 'queued',
      delivery: 'not-authorized',
    });
    expect((await f.post(req)).json()).toMatchObject({ state: 'queued' });
    expect(f.ctx.enqueuedSessions).toEqual([f.podId]);
    expect(counts(f)).toEqual({ admissions: 0, dispatches: 0, publications: 0 });
    expect(f.queue.pending()).toBe(1);
    await f.queue.drain();
    const view = await f.app.inject({ method: 'GET', url: `${f.url}/${req.id}`, headers: owner });
    expect(view.json()).toMatchObject({
      state: 'checked',
      original: 'retained',
      delivery: 'not-authorized',
      outcome: { result: { overall: 'pass', facts: 'pass', review: 'pass' } },
    });
    expect(f.pod()).toMatchObject({
      status: 'review_required',
      lastValidationResult: null,
      prUrl: null,
    });
    expect(counts(f)).toEqual({ admissions: 1, dispatches: 1, publications: 0 });
    expect(f.cm.spawn).not.toHaveBeenCalled();
    expect(f.cm.spawnRetainedSandbox).toHaveBeenCalledTimes(1);
    expect(f.provider.destroy).not.toHaveBeenCalled();
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.cm.writeFile).not.toHaveBeenCalled();
    expect(f.ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.effectIds.length).toBeGreaterThan(0);
    expect(f.effectIds.every((id) => id === replacement)).toBe(true);
    expect(await readFile(path.join(f.worktree, 'ignored-original'), 'utf8')).toBe(
      'retain original report',
    );
    expect(() => assertSourceDeliveryAllowed(f.db, f.podId)).toThrow('never authorize');
    await expect(f.manager.approveSession(f.podId)).rejects.toMatchObject({
      code: 'SAVED_HOST_CHECKS_ONLY',
    });
    await expect(f.manager.rejectSession(f.podId, 'try rework')).rejects.toMatchObject({
      code: 'SAVED_HOST_CHECKS_ONLY',
    });
    await expect(f.manager.retryCreatePr(f.podId)).rejects.toMatchObject({
      code: 'SAVED_HOST_CHECKS_ONLY',
    });
    await expect(f.manager.triggerValidation(f.podId, { force: true })).rejects.toMatchObject({
      code: 'CONTINUATION_SOURCE_HELD',
    });
    const draft = await f.app.inject({
      method: 'POST',
      url: `/pods/${f.podId}/saved-work-draft/prepare`,
      headers: owner,
      payload: { requestId: 'draft-1', expectedBinding: req.expectedBinding, sourceId: 'current' },
    });
    expect(draft.statusCode).toBe(409);
    expect(draft.json()).toMatchObject({ error: 'SAVED_WORK_DRAFT_BLOCKED' });
    expect(counts(f)).toEqual({ admissions: 1, dispatches: 1, publications: 0 });
    const journal = present(f.ctx.podRepo.retainedCheckpoints?.get(req.id));
    expect(journal).toMatchObject({
      checked: null,
      blocked: { code: 'SAVED_HOST_CHECKS_ONLY' },
      containerId: original,
    });
    expect(() =>
      f.db
        .prepare(
          'INSERT INTO retained_checkpoint_recovery_events(recovery_id,kind,evidence,created_at) VALUES (?,?,?,?)',
        )
        .run(req.id, 'checked', '{}', 'now'),
    ).toThrow('ordinary checked');
    f.db.close();
    const db = createDatabase(f.dbPath, logger, { fileMustExist: true });
    cleanups.push(async () => {
      db.close();
    });
    const pods = createPodRepository(db);
    const restarted = createPodManager({
      ...f.ctx.deps,
      podRepo: pods,
      launchConfiguration: {
        ...present(f.ctx.deps.launchConfiguration),
        read: createLaunchSnapshotRepository(db, f.cfg.store).get,
      },
    });
    const app = appFor(restarted);
    expect(
      (await app.inject({ method: 'POST', url: f.url, headers: owner, payload: req })).json(),
    ).toMatchObject({ state: 'checked' });
    expect(f.ctx.enqueuedSessions).toEqual([f.podId]);
  });

  it('refuses production admission while upgrade/rollback is unqualified', async () => {
    const f = await fixture({ productionGate: true });
    expect((await f.inspectRoute()).json()).toMatchObject({
      state: 'blocked',
      code: 'SAVED_HOST_CHECKS_ROLLOUT_HELD',
    });
    expect(
      (
        await f.post({
          id: 'disabled',
          sequence: 1,
          expectedBinding: '0'.repeat(64),
          acceptUnknownSandboxChanges: true,
          reason: 'Explicitly select known saved source',
        })
      ).statusCode,
    ).toBe(409);
    expect(f.effectIds).toEqual([]);
    expect(f.cm.spawn).not.toHaveBeenCalled();
    expect(f.cm.spawnRetainedSandbox).not.toHaveBeenCalled();
    expect(f.refusalWrite).not.toHaveBeenCalled();
    expect(f.db.prepare('SELECT count(*) FROM saved_host_check_refusals').pluck().get()).toBe(0);
    expect(f.ctx.enqueuedSessions).toEqual([]);
    expect(f.ctx.podRepo.retainedCheckpoints?.latest(f.podId)).toBeNull();
    expect(counts(f)).toEqual({ admissions: 0, dispatches: 0, publications: 0 });
  });

  it('parks normally if a supplemental refusal INSERT was rejected and rolled back', async () => {
    const f = await fixture({ rejectRefusal: true });
    expect(f.pod()).toMatchObject({
      status: 'review_required',
      validationAttempts: 0,
      lastValidationResult: null,
    });
    expect(f.db.prepare('SELECT count(*) FROM saved_host_check_refusals').pluck().get()).toBe(0);
    expect((await f.inspectRoute()).json()).toMatchObject({
      state: 'blocked',
      reason: expect.stringContaining('No exact prospective'),
    });
    expect(counts(f)).toEqual({ admissions: 0, dispatches: 0, publications: 0 });
  });

  it.each([
    'upload',
    'unknown',
    'alias',
  ] as const)('holds after %s failure without deletion or replay', async (createFailure) => {
    const f = await fixture({ realQueue: true, createFailure });
    const req = await f.request();
    expect((await f.post(req)).json()).toMatchObject({ state: 'queued' });
    await f.queue.drain();
    expect((await f.post(req)).json()).toMatchObject({ state: 'held' });
    await f.manager.processPod(f.podId);
    expect(f.ctx.enqueuedSessions).toEqual([f.podId]);
    expect(f.provider.createRetainedSandbox).toHaveBeenCalledTimes(1);
    expect(f.provider.destroy).not.toHaveBeenCalled();
    expect(f.provider.exec).not.toHaveBeenCalled();
    expect(f.effectIds).toEqual([]);
    expect(f.pod()).toMatchObject({
      status: 'failed',
      containerId: createFailure === 'upload' ? replacement : null,
    });
    if (createFailure === 'upload') {
      expect(f.provider.writeFile).toHaveBeenCalledTimes(1);
      const reopened = createDatabase(f.dbPath, logger, { fileMustExist: true });
      try {
        expect(createPodRepository(reopened).getOrThrow(f.podId).containerId).toBe(replacement);
        expect(() => assertSourceResourceReleasable(reopened, replacement)).toThrow(
          'remain in custody',
        );
      } finally {
        reopened.close();
      }
    } else expect(f.provider.writeFile).not.toHaveBeenCalled();
    if (createFailure === 'unknown') {
      const reopened = createDatabase(f.dbPath, logger, { fileMustExist: true });
      try {
        const kill = vi.fn(async () => {});
        const sweep = new SandboxOrphanReaper({
          podRepo: createPodRepository(reopened),
          logger,
          minAgeMs: 0,
          sandboxContainerManager: {
            kill,
            listSandboxes: async () => [
              {
                id: replacement,
                createdAt: '2020-01-01T00:00:00Z',
                labels: { podId: f.podId, managedBy: 'autopod' },
              },
            ],
          },
        });
        expect(await sweep.runSweep()).toMatchObject({ listed: 1, orphans: 0, deleted: 0 });
        expect(kill).not.toHaveBeenCalled();
      } finally {
        reopened.close();
      }
    }
    expect(counts(f)).toEqual({ admissions: 0, dispatches: 0, publications: 0 });
  });

  it.each([
    'upload',
    'extraction',
    'materialization',
  ] as const)('holds on a redirect at %s without another send or deletion', async (redirectAt) => {
    const f = await fixture({ realQueue: true, redirectAt });
    const req = await f.request();
    await f.post(req);
    await f.queue.drain();
    expect((await f.post(req)).json()).toMatchObject({
      state: 'held',
      outcome: { code: 'AZURE_SANDBOX_REDIRECT_REFUSED' },
    });
    expect(f.pod()).toMatchObject({ status: 'failed', containerId: replacement });
    expect(f.redirect).toHaveBeenCalledTimes(1);
    expect(f.redirect.mock.calls[0]?.[0]).toContain(`/sandboxes/${replacement}/`);
    expect(f.provider.exec).toHaveBeenCalledTimes(
      redirectAt === 'upload' ? 0 : redirectAt === 'extraction' ? 1 : 2,
    );
    expect(f.materialized).not.toHaveBeenCalled();
    await f.manager.processPod(f.podId);
    expect(f.redirect).toHaveBeenCalledTimes(1);
    expect(f.provider.destroy).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
    expect(f.ctx.enqueuedSessions).toEqual([f.podId]);
    expect(counts(f)).toEqual({ admissions: 0, dispatches: 0, publications: 0 });
  });

  it.each([
    'stale-before-send',
    'stale-after-response',
    'missing-exit',
  ] as const)('holds materialization on %s and never enters running/checks', async (materializationFailure) => {
    const f = await fixture({ realQueue: true, materializationFailure });
    const req = await f.request();
    await f.post(req);
    await f.queue.drain();
    const missing = materializationFailure === 'missing-exit';
    expect((await f.post(req)).json()).toMatchObject({
      state: 'held',
      outcome: { code: missing ? 'EXEC_EXIT_UNVERIFIED' : 'SAVED_HOST_CANDIDATE_STALE' },
    });
    expect(f.pod()).toMatchObject({
      status: missing ? 'failed' : 'provisioning',
      lifecycleGeneration: 2,
      containerId: replacement,
      runningAt: null,
      ...(missing ? {} : { worktreePath: '/different-owner' }),
    });
    expect(f.provider.exec).toHaveBeenCalledTimes(2);
    expect(f.materialized).toHaveBeenCalledTimes(
      materializationFailure === 'stale-after-response' ? 1 : 0,
    );
    await f.manager.processPod(f.podId);
    expect(f.provider.exec).toHaveBeenCalledTimes(2);
    expect(f.provider.destroy).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
    expect(f.ctx.enqueuedSessions).toEqual([f.podId]);
    expect(counts(f)).toEqual({ admissions: 0, dispatches: 0, publications: 0 });
  });

  it('does not trust legacy projection, changed host bytes, or absent worker settlement', async () => {
    for (const options of [{ legacy: true }, { unsettled: true }, {}]) {
      const f = await fixture(options);
      if (!options.legacy && !options.unsettled)
        await writeFile(path.join(f.worktree, 'source.txt'), 'dirty');
      expect((await f.inspectRoute()).json()).toMatchObject({ state: 'blocked' });
      expect(f.ctx.enqueuedSessions).toEqual([]);
      expect(f.effectIds).toEqual([]);
    }
  });

  it('rejects unauthorized and stale selections and late source drift without dispatch', async () => {
    const f = await fixture();
    const req = await f.request();
    expect((await f.post(req, { authorization: 'Bearer application' })).statusCode).toBe(403);
    expect((await f.post(req, { authorization: 'Bearer other' })).statusCode).toBe(403);
    expect((await f.post({ ...req, expectedBinding: '0'.repeat(64) })).statusCode).toBe(409);
    const real = present(f.inspect.getMockImplementation());
    f.inspect.mockImplementationOnce(async (...args) => {
      const proof = await real(...args);
      f.ctx.podRepo.update(f.podId, { containerId: '33333333-3333-4333-8333-333333333333' });
      return proof;
    });
    expect((await f.post(req)).statusCode).toBe(409);
    expect(f.ctx.enqueuedSessions).toEqual([]);
    expect(f.effectIds).toEqual([]);
    expect(counts(f)).toEqual({ admissions: 0, dispatches: 0, publications: 0 });
  });

  it('coalesces delayed identical claims and rejects competing IDs', async () => {
    const f = await fixture();
    const req = await f.request();
    const real = present(f.inspect.getMockImplementation());
    let release = () => {};
    let started = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    f.inspect.mockImplementationOnce(async (...args) => {
      started();
      await gate;
      return real(...args);
    });
    const late = f.post(req);
    await entered;
    try {
      expect((await f.post(req)).json()).toMatchObject({ state: 'queued' });
      expect((await f.post({ ...req, id: 'different-request' })).statusCode).toBe(409);
    } finally {
      release();
    }
    expect((await late).json()).toMatchObject({ state: 'queued' });
    expect(f.ctx.enqueuedSessions).toEqual([f.podId]);
  });

  it('retains a source change detected after checks, rather than certifying a pass', async () => {
    const f = await fixture({ mutateAfterChecks: true });
    const req = await f.request();
    expect((await f.post(req)).json()).toMatchObject({ state: 'queued' });
    await expect(f.manager.processPod(f.podId)).rejects.toMatchObject({
      code: 'SAVED_CHECKPOINT_SOURCE_UNVERIFIED',
    });
    expect(
      (await f.app.inject({ method: 'GET', url: `${f.url}/${req.id}`, headers: owner })).json(),
    ).toMatchObject({ state: 'held' });
    expect(f.pod().lastValidationResult).toBeNull();
    expect(counts(f)).toEqual({ admissions: 1, dispatches: 1, publications: 0 });
  });

  it('keeps entered checks held through restart reconciliation, without waking or replaying the candidate', async () => {
    const f = await fixture();
    const req = await f.request();
    expect((await f.post(req)).json()).toMatchObject({ state: 'queued' });
    // Model power loss after durable queue entry and candidate allocation, before checks.
    const repo = present(f.ctx.podRepo.retainedCheckpoints);
    repo.owned(req.id, () =>
      present(f.ctx.podRepo.atomically)(() => {
        repo.advanceSavedHost(req.id, 2, 'checking');
        f.ctx.podRepo.update(f.podId, { status: 'running', containerId: replacement });
      }),
    );
    f.db.close();
    const db = createDatabase(f.dbPath, logger, { fileMustExist: true });
    cleanups.push(async () => {
      db.close();
    });
    const podRepo = createPodRepository(db);
    const unexpected = vi.fn(async () => {
      throw new Error('Restart should not touch a held resource');
    });
    await reconcileSandboxSessions({
      podRepo,
      eventBus: f.ctx.eventBus,
      logger,
      sandboxContainerManager: f.cm as unknown as Parameters<
        typeof reconcileSandboxSessions
      >[0]['sandboxContainerManager'],
      enqueueSession: vi.fn(),
      preserveWorkspace: unexpected,
      quiesceSandboxAgent: unexpected,
      suspendSandbox: unexpected,
    });
    const restarted = createPodManager({
      ...f.ctx.deps,
      podRepo,
      launchConfiguration: {
        ...present(f.ctx.deps.launchConfiguration),
        read: createLaunchSnapshotRepository(db, f.cfg.store).get,
      },
    });
    await expect(restarted.processPod(f.podId)).rejects.toMatchObject({
      code: 'SAVED_HOST_CHECKS_ONLY',
    });
    expect(f.effectIds).toEqual([]);
    expect(unexpected).not.toHaveBeenCalled();
    expect(f.cm.spawn).not.toHaveBeenCalled();
    expect(db.prepare('SELECT count(*) FROM validation_dispatches').pluck().get()).toBe(0);
  });

  it('does not auto-retry a transient result', async () => {
    const f = await fixture({ retryableFailure: true });
    const req = await f.request();
    expect((await f.post(req)).json()).toMatchObject({ state: 'queued' });
    await f.manager.processPod(f.podId);
    expect(f.ctx.validationEngine.validate).toHaveBeenCalledTimes(1);
    expect(counts(f)).toEqual({ admissions: 1, dispatches: 1, publications: 0 });
  });
});
