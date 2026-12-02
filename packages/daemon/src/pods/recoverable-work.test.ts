import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EffectiveLaunchConfig, InputBundleRef, JwtPayload } from '@autopod/shared';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../api/error-handler.js';
import { recoverableWorkRoutes } from '../api/routes/recoverable-work.js';
import { resolveLaunchAgentRoute } from '../configuration/agent-route-resolution.js';
import { admitLaunch } from '../configuration/launch-admission.js';
import { resolveLaunchExecutionSettings } from '../configuration/launch-execution-settings.js';
import { launchPodOptions } from '../configuration/launch-pod-options.js';
import { createLaunchSnapshotRepository } from '../configuration/launch-snapshot.js';
import { InputBundleStore } from '../inputs/input-bundle-store.js';
import { createProviderAccountStore } from '../provider-accounts/index.js';
import { createTestConfiguration } from '../test-utils/configuration-helpers.js';
import { createTestContext, createTestDb } from '../test-utils/mock-helpers.js';
import { IsolatedReviewer } from '../validation/isolated-reviewer.js';
import { ReviewerRunRepository } from '../validation/reviewer-run-repository.js';
import { physicalIdentity } from '../worktrees/allocation-identity.js';
import { inspectContractBase } from '../worktrees/contract-base-preflight.js';
import { holdOffer } from './implementation-hold.js';
import {
  createIndependentRecoveryWorkspace,
  type IndependentRecoveryAuthority,
} from './independent-recovery-launch.js';
import { createPodManager } from './pod-manager.js';
import { createPodQueue } from './pod-queue.js';
import { createPodRepository } from './pod-repository.js';
import { createRecoverableWork, type RecoveryExportPolicy } from './recoverable-work.js';
import { assertCheckpointResourceNotRetained } from './retained-checkpoint-repository.js';

const owner: JwtPayload = {
  oid: 'fake-human',
  operatorPrincipal: 'delegated-user',
  aud: 'fake-app',
  iss: 'https://authority.invalid/tenant',
  roles: ['operator'],
  name: 'Owner',
  preferred_username: 'owner@example.invalid',
  exp: 1,
  iat: 0,
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'file',
    },
  }).trim();
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of disposables.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
});

const screenshot = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRBoAAAAASUVORK5CYII=',
  'base64',
);
const contract = {
  contractVersion: 1,
  title: 'Run native checks',
  dependsOn: [],
  scenarios: [
    {
      id: 'layout',
      given: ['a narrow pane'],
      when: ['opening'],
      // biome-ignore lint/suspicious/noThenProperty: frozen scenario format, an array not a thenable
      then: ['no clipping'],
    },
  ],
  humanReview: [],
  requiredFacts: [
    {
      id: 'native',
      kind: 'integration-test',
      proves: ['layout'],
      command: 'swift test --filter Layout',
      artifact: { path: 'report.txt', change: 'create' },
    },
  ],
};

async function fixture(
  kind: 'thoughtful' | 'envious' | 'distant',
  enabled = true,
  canLaunch = false,
  nativeChecks = false,
) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'ap-copy-'));
  vi.stubEnv('DATA_DIR', path.join(root, 'data'));
  vi.stubEnv('AUTOPOD_CLAUDE_STATE_DIR', path.join(root, 'claude-state'));
  vi.stubEnv('AUTOPOD_CODEX_STATE_DIR', path.join(root, 'codex-state'));
  disposables.push(() => rm(root, { force: true, recursive: true }));
  const db = createTestDb();
  disposables.push(() => db.close());
  const inputs = new InputBundleStore(db);
  const pods = createPodRepository(db);
  const { store, services } = createTestConfiguration(db);
  const flow = store.get('workflow', 'flow');
  store.write({
    kind: 'workflow',
    id: flow.id,
    name: flow.name,
    expectedRevision: flow.revision,
    payload: {
      ...flow.payload,
      validationPhases: canLaunch
        ? ['build', 'test', 'facts', 'review']
        : ['build', 'test', 'facts'],
    },
  });
  const snapshots = createLaunchSnapshotRepository(db, store);
  let inputBundle: InputBundleRef | undefined;
  if (kind === 'distant') {
    const bundle = inputs.create(
      {
        requestKey: randomUUID(),
        files: [
          {
            path: 'screenshot.png',
            mediaType: 'image/png',
            sha256: sha256(screenshot),
            byteLength: screenshot.length,
          },
        ],
      },
      owner.oid,
    );
    inputs.put(bundle.id, owner.oid, 0, screenshot);
    const { status: _, ...ref } = inputs.seal(bundle.id, owner.oid);
    inputBundle = ref;
    services.assertInputBundle = (ref, ownerId) => inputs.assert(ref, ownerId);
  }
  const src = path.join(root, 'producer');
  await mkdir(src);
  git(src, 'init', '-b', 'main');
  const commit = (title: string) => {
    git(src, 'add', '-A');
    git(
      src,
      '-c',
      'user.name=Local Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      title,
    );
    return git(src, 'rev-parse', 'HEAD');
  };
  await writeFile(path.join(src, 'start.txt'), 'original\n');
  const base = commit('start');
  let head = base;
  if (kind !== 'distant') {
    await writeFile(path.join(src, 'start.txt'), 'edited\n');
    await writeFile(path.join(src, 'mode.sh'), 'inert fixture\n');
    await chmod(path.join(src, 'mode.sh'), 0o755);
    head = commit('saved worker change');
  }
  const tree = git(src, 'rev-parse', 'HEAD^{tree}');
  const saved = path.join(root, 'checkpoint.git');
  git(root, 'clone', '--bare', '--no-local', src, saved);
  const branch = `${kind}/worker`;
  const ref = `refs/autopod-quarantine/${kind}/1-committed`;
  git(saved, 'update-ref', ref, head);
  const admitted = await admitLaunch({
    request: {
      repositoryId: 'repo-a',
      task: 'Untruncated original brief for the fixture',
      work: {
        branch,
        contract:
          canLaunch && !nativeChecks
            ? {
                ...contract,
                requiredFacts: [
                  {
                    ...contract.requiredFacts[0],
                    id: 'linux-local-proof',
                    command: 'test -f start.txt',
                  },
                ],
              }
            : contract,
        inputBundle,
      },
    },
    services,
    snapshots,
    actorId: owner.oid,
    createPod(config: EffectiveLaunchConfig) {
      pods.insert({
        id: kind,
        profileName: config.profileId,
        dispatchRepository: config.repository?.config.remote ?? null,
        task: config.task,
        contract: config.work.contract,
        status: 'queued',
        model: config.ai.main.model,
        runtime: config.ai.main.runtime,
        executionTarget: 'sandbox',
        branch,
        baseBranch: 'main',
        userId: owner.oid,
        options: launchPodOptions(config),
        skipValidation: false,
        maxValidationAttempts: 3,
      });
      return kind;
    },
  });
  pods.update(kind, {
    startCommitSha: base,
    status: kind === 'distant' ? 'failed' : 'review_required',
    worktreePath: '/must-not-read/live',
    containerId: 'must-not-exec',
  });
  const member = db
    .prepare('SELECT task_id,execution_id FROM task_executions WHERE pod_id=?')
    .get(kind) as { task_id: string; execution_id: string };
  const timestamp = new Date().toISOString();
  db.prepare(
    "INSERT INTO workspace_checkpoints(pod_id,sequence,fingerprint,result,verified_at,attempts) VALUES(?,1,'{}','{}',?,1)",
  ).run(kind, timestamp);
  const evidence = {
    version: 1,
    podId: kind,
    sequence: 1,
    taskId: member.task_id,
    executionId: member.execution_id,
    runId: 'saved-run',
    generation: 1,
    cycle: 1,
    allocationId: 'synthetic',
    resourceScope: 'synthetic',
    launchDigest: admitted.config.digest,
    objectStore: saved,
    recoveryObjectStore: await physicalIdentity(saved, 'directory'),
    ref,
    head,
    tree,
    base,
    branch,
    recordedAt: timestamp,
  };
  db.prepare('INSERT INTO saved_checkpoint_captures VALUES (?,1,?)').run(
    kind,
    JSON.stringify(evidence),
  );
  const policy = {
    authorize: vi.fn<RecoveryExportPolicy['authorize']>(async () => ({
      originalHumanOwner: true,
      currentRepositoryRead: true,
      explicitExport: true,
    })),
    authorizeInput: vi.fn(async () => true),
    scan: vi.fn<RecoveryExportPolicy['scan']>(async () => 'passed'),
  };
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  let principal = owner;
  app.decorateRequest('user', null);
  app.addHook('preHandler', async (request) => {
    request.user = principal;
  });
  const isolated = await mkdtemp(path.join(root, 'launches-'));
  let basePin = {
    physical: evidence.recoveryObjectStore,
    head: base,
    tree: git(saved, 'rev-parse', `${base}^{tree}`),
    base,
    ancestors: [] as string[],
  };
  let denyBudget = false;
  let revokeAtCommit = false;
  const authority: IndependentRecoveryAuthority = {
    check: vi.fn(async ({ config }) => {
      if (config.work.contract?.requiredFacts.some((fact) => fact.command.startsWith('swift ')))
        return {
          allowed: false,
          code: 'runner',
          reason: 'Mandatory Swift layout check requires a qualified Mac runner, not Linux Docker.',
        };
      if (denyBudget)
        return { allowed: false, code: 'budget', reason: 'No independent budget grant.' };
      return {
        allowed: true,
        qualification: 'offline fixture only',
        normalBase: basePin,
        assertCurrent() {
          if (revokeAtCommit) throw new Error('test transaction-time revocation');
        },
      };
    }),
  };
  const ctx = canLaunch ? createTestContext({ db }) : undefined;
  let manager: ReturnType<typeof createPodManager> | undefined;
  const dispatched: string[] = [];
  let release!: () => void;
  const pause = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queue =
    ctx &&
    createPodQueue(
      1,
      async (id) => {
        dispatched.push(id);
        await pause;
        if (id === kind) throw new Error('Original dispatched!');
        await manager?.processPod(id);
      },
      ctx.deps.logger,
    );
  const assertNormalAdmission = vi.fn();
  const guest = path.join(root, 'guest');
  await mkdir(guest);
  const immutableImage = `sha256:${'c'.repeat(64)}`;
  let workspaceStorage: 'container' | 'mounted' = 'container';
  if (ctx && queue) {
    ctx.containerManager.getExecutionMetadata = vi.fn(async (id) => {
      if (id === 'must-not-exec') throw new Error('Original inspected');
      const spawn = vi.mocked(ctx.containerManager.spawn).mock.calls.at(-1)?.[0];
      return {
        containerId: id,
        workspaceStorage,
        podId: spawn?.podId,
        resourceIdentity: spawn?.resourceIdentity,
        imageDigest: immutableImage,
        memoryLimitBytes: null,
        cpuLimit: null,
        networkMode: null,
      };
    });
    // Simulate only the provider transport: execute the real local Git commands in a second
    // isolated directory, never in the original or the real /workspace.
    const normal = vi.mocked(ctx.containerManager.execInContainer).getMockImplementation();
    vi.mocked(ctx.containerManager.execInContainer).mockImplementation(
      async (id, argv, options) => {
        if (['independent-checkout-copy', 'independent-checkout-proof'].includes(argv[3] ?? '')) {
          const [shell, flags, script, label, , ...args] = argv;
          if (
            id === 'must-not-exec' ||
            !shell ||
            !['sh', 'node'].includes(shell) ||
            !flags ||
            !script ||
            !label
          )
            throw new Error('Invalid original/candidate invocation');
          try {
            const stdout = execFileSync(
              shell === 'node' ? process.execPath : shell,
              [flags, script, label, guest, ...args],
              {
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
              },
            );
            return { exitCode: 0, stdout, stderr: '' };
          } catch {
            return { exitCode: 1, stdout: '', stderr: 'Independent fixture check refused' };
          }
        }
        if (!normal || id === 'must-not-exec') throw new Error('Original launched or inspected');
        return normal(id, argv, options);
      },
    );
    const accounts = createProviderAccountStore(db);
    accounts.create({
      id: 'account',
      name: 'Offline Fixture',
      provider: 'anthropic',
      credentials: { provider: 'anthropic', apiKey: 'fixture' },
    });
    services.resolveAgentRoute = async (route) => resolveLaunchAgentRoute(route, accounts);
    ctx.deps.providerAccountStore = accounts;
    ctx.deps.launchConfiguration = {
      read: snapshots.get,
      executionSettings: (config) =>
        resolveLaunchExecutionSettings(config, { image: immutableImage }),
      assertCurrentCapabilities: async () => {},
      prepareEnvironment: async () => immutableImage,
      reviewer: new IsolatedReviewer({
        runs: new ReviewerRunRepository(db),
        accounts,
        logger: ctx.deps.logger,
        manager: () => ctx.containerManager,
        image: () => 'fixture-only',
        readPod: pods.getOrThrow,
        assertAllowed: async () => {},
      }),
    };
    ctx.deps.independentRecoveryWorkspace = createIndependentRecoveryWorkspace(
      db,
      isolated,
      async () => {},
    );
    ctx.worktreeManager.inspectContractBase = vi.fn(inspectContractBase);
    vi.mocked(ctx.worktreeManager.create).mockRejectedValue(new Error('No remote substitution'));
    vi.mocked(ctx.runtime.spawn).mockImplementation(async function* () {
      yield {
        type: 'error',
        fatal: true,
        timestamp: new Date().toISOString(),
        message: 'Fixture stopped after predispatch proof',
      };
    });
    ctx.deps.enqueueSession = vi.fn(queue.enqueue);
    manager = createPodManager(ctx.deps);
  }
  const service = createRecoverableWork({
    db,
    pods,
    snapshots,
    inputs,
    roots: [root],
    policy,
    ...(manager && {
      independentLaunch: {
        authority,
        workspaceRoot: isolated,
        resolution: services,
        snapshots,
        manager,
        assertNormalAdmission,
      },
    }),
  });
  recoverableWorkRoutes(app, enabled ? service : undefined);
  disposables.push(() => app.close());
  const endpoint = `/pods/${kind}/recoverable-work`;
  const discover = () => app.inject({ method: 'GET', url: endpoint });
  const prepare = (c: { id: string; digest: string }, requestId = randomUUID()) =>
    app.inject({
      method: 'POST',
      url: `${endpoint}/prepare`,
      payload: {
        candidateId: c.id,
        expectedDigest: c.digest,
        requestId,
        mode: c.id === 'brief' ? 'brief' : 'copy',
      },
    });
  const download = (id: string, path = endpoint) =>
    app.inject({ method: 'GET', url: `${path}/exports/${id}` });
  const original = () => ({
    row: pods.getOrThrow(kind),
    refs: git(saved, 'show-ref'),
    tasks: db.prepare('SELECT * FROM task_executions').all(),
    recovery: db.prepare('SELECT * FROM retained_checkpoint_recovery_events').all(),
  });
  const review = (c: { id: string; digest: string }) =>
    app.inject({
      method: 'POST',
      url: `${endpoint}/new-task/review`,
      payload: {
        candidateId: c.id,
        expectedDigest: c.digest,
        mode: c.id === 'brief' ? 'brief' : 'copy',
        scope: 'Finish only the small saved layout change; no unrelated work',
        taskTokens: 10_000,
        reviewerTokens: 4_000,
        validationRetries: 1,
      },
    });
  const confirm = ({ requestId, digest }: { requestId: string; digest: string }) =>
    app.inject({
      method: 'POST',
      url: `${endpoint}/new-task/confirm`,
      payload: { requestId, digest },
    });
  const observe = (requestId: string) =>
    app.inject({ method: 'GET', url: `${endpoint}/new-task/requests/${requestId}` });
  async function retained() {
    const id = 'checks-owner';
    const privateRoot = path.join(root, id);
    await mkdir(privateRoot, { mode: 0o700 });
    const bare = path.join(privateRoot, 'repository.git');
    // Independently prepare a base successor AND integrate the saved worker commit. The resulting
    // selected commit is retained only as an unreferenced object in the private store.
    git(src, 'checkout', '--detach', base);
    await writeFile(path.join(src, 'base-only'), 'new pinned base\n');
    const pinned = commit('pinned base');
    git(
      src,
      '-c',
      'user.name=Local Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'merge',
      '--no-ff',
      '-m',
      'integrate saved work',
      head,
    );
    const integrated = git(src, 'rev-parse', 'HEAD');
    const integratedTree = git(src, 'rev-parse', 'HEAD^{tree}');
    git(src, 'update-ref', 'refs/heads/integrated', integrated);
    git(root, 'clone', '--bare', '--no-local', src, bare);
    git(bare, 'update-ref', '-d', 'refs/heads/integrated');
    git(bare, 'update-ref', 'refs/heads/main', head);
    git(src, 'update-ref', '-d', 'refs/heads/integrated');
    const binding = {
      repository: admitted.config.repository?.config.remote,
      branch,
      head,
      cycle: 1,
      continuation: { prepareOnly: true },
    };
    db.prepare(`INSERT INTO retained_checkpoint_recoveries (id,pod_id,task_id,generation,container_id,resource_key,
      worktree_path,request_hash,actor,reason,binding,original_evidence,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      kind,
      member.task_id,
      1,
      'must-not-exec',
      'original-scope',
      '/must-not-read/live',
      'request-hash',
      JSON.stringify({ type: 'human', userId: owner.oid }),
      'checks only',
      JSON.stringify(binding),
      '{}',
      timestamp,
    );
    const prepared = {
      worktree: '/must-not-read/retained-checkout',
      bare,
      head,
      tree,
      baseCommitSha: pinned,
      baseIntegrationRequired: 'integrate pinned base',
    };
    db.prepare(
      "INSERT INTO retained_checkpoint_recovery_events(recovery_id,kind,evidence,created_at) VALUES(?,'prepared',?,?)",
    ).run(id, JSON.stringify(prepared), timestamp);
    db.prepare(`INSERT INTO retained_allocation_attempts(id,version,task_id,execution_id,pod_id,generation,role,locator,recovery_id)
      VALUES('owned-source',1,?,?,?,1,'prepared-source',?,?)`).run(
      member.task_id,
      member.execution_id,
      kind,
      privateRoot,
      id,
    );
    db.prepare("INSERT INTO retained_allocation_facts VALUES('owned-source','owned',?)").run(
      JSON.stringify({
        privateRoot: await physicalIdentity(privateRoot, 'directory'),
        privateGit: {
          commonStoreOwnership: 'private-prepared',
          commonStore: await physicalIdentity(bare, 'directory'),
        },
        sourceReference: { commonStore: evidence.recoveryObjectStore },
      }),
    );
    const select = () =>
      db
        .prepare('INSERT INTO retained_continuation_sources VALUES(?,?,?,?)')
        .run(
          id,
          'selection-hash',
          JSON.stringify({ head: integrated, tree: integratedTree, requestHash: 'selection-hash' }),
          timestamp,
        );
    basePin = {
      physical: await physicalIdentity(bare, 'directory'),
      head: pinned,
      tree: git(bare, 'rev-parse', `${pinned}^{tree}`),
      base: pinned,
      ancestors: [],
    };
    return { select, old: head, head: integrated, tree: integratedTree, base: pinned, bare };
  }
  return {
    db,
    pods,
    snapshots,
    ctx,
    store,
    authority,
    assertNormalAdmission,
    guest,
    setWorkspaceMounted: () => {
      workspaceStorage = 'mounted';
    },
    dispatched,
    inputBundle,
    review,
    confirm,
    observe,
    principal: owner,
    setBudgetDenied: () => {
      denyBudget = true;
    },
    setTransactionDenied: () => {
      revokeAtCommit = true;
    },
    runQueue: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      await queue?.drain();
    },
    policy,
    discover,
    prepare,
    download,
    original,
    saved,
    setBase: (head: string, tree: string) => {
      basePin = { ...basePin, head, tree, base: head };
    },
    base,
    head,
    tree,
    retained,
    noLaunch: () => app.inject({ method: 'POST', url: `${endpoint}/launch`, payload: {} }),
    advance: () => db.prepare('UPDATE pods SET lifecycle_generation=2 WHERE id=?').run(kind),
    setUser: (human: JwtPayload) => {
      principal = human;
    },
  };
}

describe('independent new-task admission on an ordinary local runner', () => {
  it('refuses pre-hold previews and either paid reuse mode without taking away export', async () => {
    const f = await fixture('envious', true, true);
    const copy = await choose(f, 'checkpoint-1');
    const brief = await choose(f, 'brief');
    const preview = await f.review(copy);
    expect(preview.statusCode, preview.body).toBe(200);
    const pod = f.pods.getOrThrow('envious');
    const q = {
      id: 'api-hold',
      podId: pod.id,
      type: 'ask_human' as const,
      timestamp: new Date().toISOString(),
      payload: { kind: 'decision' as const, question: 'Hold native work?' },
      response: null,
    };
    f.db.prepare('UPDATE pods SET contract=? WHERE id=?').run(JSON.stringify(contract), pod.id);
    f.pods.update(pod.id, { status: 'awaiting_input', pendingEscalation: q });
    const current = f.pods.getOrThrow(pod.id);
    const { availableFactIds, ...offer } = holdOffer(current)!;
    f.pods.completionJournal!.recordReply(
      current,
      'Hold that scope',
      { type: 'human', userId: pod.userId },
      { ...offer, factIds: availableFactIds },
    );
    f.pods.update(pod.id, { status: pod.status, pendingEscalation: null });
    expect((await f.confirm(preview.json())).json().error).toBe('IMPLEMENTATION_HELD');
    expect((await f.discover()).json()).toMatchObject({
      launchAvailable: false,
      launchBlocker: expect.stringContaining('implementation hold'),
    });
    for (const candidate of [copy, brief]) {
      expect((await f.review(candidate)).json().error).toBe('IMPLEMENTATION_HELD');
      const prepared = await f.prepare(candidate);
      expect(prepared.statusCode, prepared.body).toBe(200);
      expect((await f.download(prepared.json().id)).statusCode).toBe(200);
    }
    await f.runQueue();
    expect(f.dispatched).toEqual([]);
  }, 15_000);
  const count = (f: Awaited<ReturnType<typeof fixture>>) =>
    (f.db.prepare('SELECT count(*) AS n FROM independent_recovery_launches').get() as { n: number })
      .n;
  const choose = async (f: Awaited<ReturnType<typeof fixture>>, id?: string) =>
    (await f.discover())
      .json()
      .candidates.find((c: { id: string }) =>
        id ? c.id === id : c.id.startsWith('retained-selection-'),
      );

  it('reviews a selected private integrated OID, seals it and dispatches precisely one new ordinary task after lossy reply', async () => {
    const f = await fixture('thoughtful', true, true);
    const retained = await f.retained();
    retained.select();
    const before = f.original();
    const chosen = await choose(f);
    const reviewed = await f.review(chosen);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const preview = reviewed.json();
    expect(preview).toMatchObject({
      head: retained.head,
      tree: retained.tree,
      base: retained.base,
      checks: ['build', 'test', 'facts', 'review'],
      requiredFacts: [{ id: 'linux-local-proof' }],
      validationRetries: 1,
      taskTokens: 10_000,
      reviewerTokens: 4_000,
    });
    expect(count(f)).toBe(0);
    expect((await f.observe(preview.requestId)).statusCode).toBe(404);
    const competing = (await f.review(chosen)).json();
    const [first, replay] = await Promise.all([f.confirm(preview), f.confirm(preview)]);
    expect(first.statusCode, first.body).toBe(200);
    expect(replay.json()).toMatchObject({ error: 'INDEPENDENT_CONFIRM_IN_PROGRESS' });
    expect((await f.confirm(preview)).json()).toEqual(first.json());
    const receipt = (await f.observe(preview.requestId)).json();
    expect(receipt).toEqual(first.json());
    expect((await f.confirm(competing)).statusCode).toBe(409);
    expect(count(f)).toBe(1);
    const id = receipt.podId;
    expect(id).not.toBe('thoughtful');
    expect(f.pods.getOrThrow(id)).toMatchObject({
      status: 'queued',
      userId: f.principal.oid,
      branch: preview.branch,
      maxValidationAttempts: 2,
      tokenBudget: 10_000,
      skipValidation: false,
      autoApprove: false,
      linkedPodId: null,
    });
    const newTask = f.snapshots.get(id);
    expect(newTask).toMatchObject({
      intent: 'task',
      workflow: {
        validationPhases: preview.checks,
        reviewerTokenBudget: 4_000,
        tokenBudgetPolicy: 'hard',
        maxBudgetExtensions: 0,
      },
      work: { contract: { requiredFacts: preview.requiredFacts } },
    });
    expect(newTask?.derivation).toBeUndefined();
    expect(newTask?.origin).toBeUndefined();
    expect(f.original()).toMatchObject({
      row: before.row,
      refs: before.refs,
      recovery: before.recovery,
    });
    expect(f.original().tasks[0]).toEqual(before.tasks[0]);
    expect(f.original().tasks).toHaveLength(2);
    const sourceRefs = git(retained.bare, 'show-ref');
    expect(sourceRefs).not.toContain(retained.head);
    await rm(retained.bare, { force: true, recursive: true });
    const ctx = f.ctx;
    if (!ctx) throw new Error('Missing execution fixture');
    let checked = false;
    vi.mocked(ctx.runtime.spawn).mockImplementation(async function* () {
      const current = f.pods.getOrThrow(id);
      const checkout = current.worktreePath;
      if (!checkout || !current.startCommitSha) throw new Error('No pinned worktree');
      expect(git(checkout, 'rev-parse', 'HEAD', 'HEAD^{tree}', 'refs/remotes/origin/main')).toBe(
        [retained.head, retained.tree, retained.base].join('\n'),
      );
      expect(git(checkout, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${preview.branch}`);
      expect((await readFile(path.join(checkout, 'start.txt'))).toString()).toBe('edited\n');
      expect(git(checkout, 'diff', '--name-only', current.startCommitSha, 'HEAD')).toBe(
        'mode.sh\nstart.txt',
      );
      expect(current.startCommitSha).toBe(retained.base);
      expect(git(f.guest, 'rev-parse', 'HEAD', 'HEAD^{tree}', 'refs/remotes/origin/main')).toBe(
        [retained.head, retained.tree, retained.base].join('\n'),
      );
      expect(git(f.guest, 'status', '--porcelain')).toBe('');
      await expect(
        readFile(path.join(f.guest, '.git/objects/info/alternates')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      checked = true;
      yield {
        type: 'error',
        fatal: true,
        timestamp: new Date().toISOString(),
        message: 'Fixture stopped after predispatch proof',
      };
    });
    await f.runQueue();
    expect(checked, f.pods.getOrThrow(id).failureReason ?? '').toBe(true);
    expect(f.dispatched).toEqual([id]);
    expect(ctx.runtime.spawn).toHaveBeenCalledOnce();
    const volumes = vi.mocked(ctx.containerManager.spawn).mock.calls[0]?.[0].volumes ?? [];
    expect(volumes.some((volume) => volume.host.endsWith('/repository.git'))).toBe(true);
    expect(
      volumes.some(
        (volume) => volume.container === '/mnt/worktree' && volume.host.endsWith('/checkout'),
      ),
    ).toBe(true);
    expect(
      volumes.every(
        (volume) => !volume.host.includes('must-not-read') && volume.host !== retained.bare,
      ),
    ).toBe(true);
    expect(ctx.worktreeManager.create).not.toHaveBeenCalled();
    expect(ctx.worktreeManager.inspectContractBase).toHaveBeenCalledOnce();
    expect(f.original()).toMatchObject({
      row: before.row,
      refs: before.refs,
      recovery: before.recovery,
    });
  }, 15_000);

  it('checks original owner, stale generation, separate budget, and rolls back an ordinary insertion when transaction-time authority expires', async () => {
    const f = await fixture('envious', true, true);
    const before = f.original();
    const c = await choose(f, 'checkpoint-1');
    const p = (await f.review(c)).json();
    f.setUser({ ...f.principal, oid: 'other' });
    expect((await f.review(c)).statusCode).toBe(403);
    expect((await f.confirm(p)).statusCode).toBe(409);
    f.setUser({ ...f.principal, iss: 'https://other.invalid' });
    expect((await f.confirm(p)).statusCode).toBe(409);
    f.setUser(f.principal);
    f.setTransactionDenied();
    expect((await f.confirm(p)).statusCode).toBe(500);
    expect(count(f)).toBe(0);
    expect(f.original()).toEqual(before);
    f.advance();
    expect((await f.confirm(p)).statusCode).toBe(409);
    const updated = await choose(f, 'checkpoint-1');
    f.setBudgetDenied();
    const denied = await f.review(updated);
    expect(denied.statusCode).toBe(409);
    expect(denied.json().error).toBe('INDEPENDENT_LAUNCH_BUDGET');
    expect((await f.prepare(updated)).statusCode).toBe(200);
    await f.runQueue();
    expect(f.dispatched).toEqual([]);
  }, 15_000);

  it('restarts from a reviewed normal pin only; missing inputs and predispatch graph loss refuse without fallback', async () => {
    const f = await fixture('distant', true, true);
    const c = await choose(f, 'brief');
    f.policy.authorizeInput.mockResolvedValueOnce(false);
    const noInput = await f.review(c);
    expect(noInput.statusCode).toBe(409);
    expect(noInput.json().error).toBe('INDEPENDENT_LAUNCH_INPUTS');
    const reviewed = await f.review(c);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const p = reviewed.json();
    expect(p).toMatchObject({
      head: f.base,
      base: f.base,
      tree: f.tree,
      mode: 'brief',
      attachments: [{ path: 'screenshot.png', sha256: sha256(screenshot) }],
    });
    const response = await f.confirm(p);
    expect(response.statusCode, response.body).toBe(200);
    const id = response.json().podId;
    expect(f.snapshots.get(id)?.work.inputBundle).toEqual(f.inputBundle);
    f.db.prepare('UPDATE independent_recovery_launches SET pack=NULL WHERE new_pod_id=?').run(id);
    await f.runQueue();
    expect(f.dispatched).toEqual([id]);
    expect(f.ctx?.worktreeManager.create).not.toHaveBeenCalled();
    expect(f.ctx?.runtime.spawn).not.toHaveBeenCalled();
    expect(f.ctx?.containerManager.spawn).not.toHaveBeenCalled();
    expect(f.pods.getOrThrow(id)).toMatchObject({
      status: 'failed',
      failureReason: expect.stringMatching(
        /reviewed source|reviewed Git|reviewed source, destination/i,
      ),
    });
    expect((await f.observe(p.requestId)).json().podId).toBe(id);
  }, 15_000);

  it('refuses growth beyond the exact tree bound with the actual file count and no brief substitution', async () => {
    const f = await fixture('distant', true, true);
    const input = (argv: string[], stdin: string) =>
      execFileSync('git', argv, { cwd: f.saved, input: stdin, encoding: 'utf8' }).trim();
    const blob = input(['hash-object', '-w', '--stdin'], 'fixture\n');
    const tree = input(
      ['mktree'],
      Array.from(
        { length: 2001 },
        (_, index) => `100644 blob ${blob}\tfile-${String(index).padStart(4, '0')}.txt\n`,
      ).join(''),
    );
    const head = input(
      [
        '-c',
        'user.name=Local Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit-tree',
        tree,
        '-p',
        f.base,
      ],
      'oversized explicit target\n',
    );
    f.setBase(head, tree);
    const response = await f.review(await choose(f, 'brief'));
    expect(response.statusCode).toBe(409);
    expect(response.json().message).toContain('2001 files; the recovery limit is 2000');
    expect(response.json().message).toContain('No files were truncated.');
    expect(count(f)).toBe(0);
    expect(f.dispatched).toEqual([]);
  });

  it.each([
    'tracked',
    'ignored',
    'index',
    'remote',
    'alternate',
    'control-file',
  ] as const)('does not dispatch on %s drift after isolated copy', async (drift) => {
    const f = await fixture('distant', true, true);
    const previewResponse = await f.review(await choose(f, 'brief'));
    expect(previewResponse.statusCode, previewResponse.body).toBe(200);
    const preview = previewResponse.json();
    const ctx = f.ctx;
    if (!ctx) throw new Error('Missing execution fixture');
    const exec = vi.mocked(ctx.containerManager.execInContainer);
    const copy = exec.getMockImplementation();
    if (!copy) throw new Error('Missing real Git guest fixture');
    exec.mockImplementation(async (...args) => {
      if (args[1][3] === 'independent-checkout-proof') {
        if (drift === 'tracked')
          await writeFile(path.join(f.guest, 'start.txt'), 'unreviewed drift\n');
        if (drift === 'ignored') {
          await mkdir(path.join(f.guest, '.git/info'), { recursive: true });
          await writeFile(path.join(f.guest, '.git/info/exclude'), 'ignored-new.txt\n');
          await writeFile(path.join(f.guest, 'ignored-new.txt'), 'unexpected bytes\n');
          expect(git(f.guest, 'status', '--porcelain')).toBe('');
        }
        if (drift === 'control-file') {
          await mkdir(path.join(f.guest, '.git/hooks'), { recursive: true });
          await writeFile(path.join(f.guest, '.git/hooks/unexpected'), 'inert fixture');
        }
        if (drift === 'index') git(f.guest, 'update-index', '--skip-worktree', 'start.txt');
        if (drift === 'remote')
          git(f.guest, 'remote', 'set-url', 'origin', 'https://other.invalid/repo');
        if (drift === 'alternate')
          await writeFile(
            path.join(f.guest, '.git/objects/info/alternates'),
            `${path.join(f.saved, 'objects')}\n`,
          );
      }
      return copy(...args);
    });
    const admitted = await f.confirm(preview);
    expect(admitted.statusCode, admitted.body).toBe(200);
    await f.runQueue();
    expect(ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.pods.getOrThrow(admitted.json().podId)).toMatchObject({
      status: 'failed',
      failureReason: expect.stringContaining('checkout no longer matches'),
    });
  }, 15_000);

  it.each([
    'container',
    'mounted',
  ] as const)('refuses a nonempty or unproven runner workspace, preserving the sentinel (%s)', async (storage) => {
    const f = await fixture('distant', true, true);
    const sentinel = path.join(f.guest, 'unowned-source');
    await writeFile(sentinel, 'owner sentinel\n');
    if (storage === 'mounted') f.setWorkspaceMounted();
    const reviewed = await f.review(await choose(f, 'brief'));
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const response = await f.confirm(reviewed.json());
    expect(response.statusCode, response.body).toBe(200);
    await f.runQueue();
    expect((await readFile(sentinel)).toString()).toBe('owner sentinel\n');
    await expect(readFile(path.join(f.guest, '.git/config'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(f.ctx?.runtime.spawn).not.toHaveBeenCalled();
    expect(f.pods.getOrThrow(response.json().podId)).toMatchObject({
      status: 'failed',
      failureReason: expect.stringContaining(
        storage === 'container'
          ? 'requires an empty private runner workspace'
          : 'No private, image-bound workspace was proved',
      ),
    });
  }, 15_000);

  it('leaves required native checks blocked on unsupported local Linux without weakening export', async () => {
    const f = await fixture('envious', true, true, true);
    const c = await choose(f, 'checkpoint-1');
    const blocked = await f.review(c);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({
      error: 'INDEPENDENT_LAUNCH_RUNNER',
      message: expect.stringContaining('Swift layout'),
    });
    expect((await f.prepare(c)).statusCode).toBe(200);
    expect(count(f)).toBe(0);
    expect(f.dispatched).toEqual([]);
  });
});

describe('independent exact-tree recovery HTTP contract', () => {
  it('thoughtful: selects integrated private bytes when available; original custody never moves', async () => {
    const f = await fixture('thoughtful');
    const retained = await f.retained();
    const pre = (await f.discover()).json();
    expect(pre.originalRecovery).toMatchObject({
      needsIntegration: true,
      pinnedBase: retained.base,
    });
    expect(pre.candidates[0]).toMatchObject({ kind: 'retained-prepared', head: retained.old });
    retained.select();
    expect((await f.prepare(pre.candidates[0])).statusCode).toBe(409);
    const before = f.original();
    const discovery = (await f.discover()).json();
    expect(discovery.candidates[0]).toMatchObject({
      head: retained.head,
      tree: retained.tree,
      comparisonBase: retained.base,
      blocker: null,
      changedCount: 2,
    });
    expect(discovery.candidates[1].head).toBe(retained.old);
    const key = randomUUID();
    const response = await f.prepare(discovery.candidates[0], key);
    expect(response.statusCode, response.body).toBe(200);
    const receipt = response.json();
    expect((await f.prepare(discovery.candidates[0], key)).json()).toEqual(receipt);
    // The sealed copy is independent of the original/recovery object's lifetime after preparation.
    await rm(retained.bare, { recursive: true });
    const afterGc = (await f.discover()).json();
    expect(afterGc.candidates[0].blocker).toBeTruthy();
    expect(
      afterGc.candidates.find((c: { id: string }) => c.id === 'checkpoint-1').blocker,
    ).toBeNull();
    const downloaded = await f.download(receipt.id);
    expect(downloaded.headers['cache-control']).toBe('no-store');
    const data = downloaded.json();
    expect(sha256(Buffer.from(data.manifest))).toBe(receipt.manifestHash);
    expect(
      data.files.find((file: { path: string }) => file.path === 'source/base-only').base64,
    ).toBe(Buffer.from('new pinned base\n').toString('base64'));
    expect(() => assertCheckpointResourceNotRetained(f.db, 'must-not-exec')).toThrow();
    expect(f.original()).toEqual(before);
  });

  it('envious: saved objects work without an exec or exit proof; unsafe object stores refuse', async () => {
    const f = await fixture('envious');
    const before = f.original();
    const discover = (await f.discover()).json();
    const copy = discover.candidates[0];
    expect(copy).toMatchObject({ head: f.head, changedCount: 2, blocker: null });
    const prepared = await f.prepare(copy);
    const exported = (await f.download(prepared.json().id)).json();
    expect(
      exported.files.map((file: { path: string; mode: string }) => [file.path, file.mode]),
    ).toEqual([
      ['brief.json', '100644'],
      ['source/mode.sh', '100755'],
      ['source/start.txt', '100644'],
    ]);
    expect(exported.manifest).not.toContain('must-not');
    expect(f.policy.scan).toHaveBeenCalledTimes(2); // exact bytes at seal and release
    expect(f.original()).toEqual(before);
    await symlink(
      '/must-not-read/alternate-storage',
      path.join(f.saved, 'objects', 'info', 'alternates'),
    );
    expect((await f.discover()).json().candidates[0].blocker).toBeTruthy();
    expect((await f.prepare(copy)).statusCode).toBe(409);
  });

  it('distant: distinguishes proven zero from inaccessible source and exports the brief, facts and screenshot', async () => {
    const f = await fixture('distant');
    const before = f.original();
    const discovery = (await f.discover()).json();
    expect(discovery.candidates[0]).toMatchObject({ changedCount: 0, head: f.base });
    const brief = discovery.candidates[1];
    expect(brief).toMatchObject({ id: 'brief', head: null, changedCount: null });
    const prepared = await f.prepare(brief);
    expect(prepared.statusCode, prepared.body).toBe(200);
    const exported = (await f.download(prepared.json().id)).json();
    expect(exported.files.map((file: { path: string }) => file.path)).toEqual([
      'brief.json',
      'inputs/screenshot.png',
    ]);
    expect(
      JSON.parse(Buffer.from(exported.files[0].base64, 'base64').toString()).contract
        .requiredFacts[0].command,
    ).toBe('swift test --filter Layout');
    expect(exported.files[1].base64).toBe(screenshot.toString('base64'));
    expect((await f.noLaunch()).statusCode).toBe(404);
    expect(f.original()).toEqual(before);
    f.policy.authorizeInput.mockResolvedValue(false);
    expect((await f.download(prepared.json().id)).statusCode).toBe(403);
    const packetOnly = (await f.prepare(brief)).json();
    expect(
      JSON.parse((await f.download(packetOnly.id)).json().manifest).omittedInputs,
    ).toHaveLength(1);
  });

  it('refuses generation drift during sealing and does not downgrade to a brief', async () => {
    const f = await fixture('envious');
    const before = (await f.discover()).json();
    f.policy.scan.mockImplementationOnce(async () => {
      f.advance();
      return 'passed';
    });
    expect((await f.prepare(before.candidates[0])).json().error).toBe('RECOVERY_SELECTION_STALE');
    const fresh = await f.discover();
    expect(fresh.json().generation).toBe(2);
    expect((await f.prepare(fresh.json().candidates[0])).statusCode).toBe(200);
  });

  it('denies default composition, wrong owner, missing repo grants and incomplete scans', async () => {
    const off = await fixture('envious', false);
    expect((await off.discover()).statusCode).toBe(503);
    expect(off.policy.authorize).not.toHaveBeenCalled();
    const f = await fixture('distant');
    f.setUser({ ...owner, oid: 'another-admin', roles: ['admin'] });
    expect((await f.discover()).statusCode).toBe(403);
    expect(f.policy.authorize).not.toHaveBeenCalled();
    f.setUser(owner);
    f.policy.authorize.mockResolvedValueOnce({
      originalHumanOwner: true,
      currentRepositoryRead: false,
      explicitExport: true,
    });
    expect((await f.discover()).statusCode).toBe(403);
    const brief = (await f.discover()).json().candidates[1];
    f.policy.scan.mockResolvedValueOnce('incomplete');
    expect((await f.prepare(brief)).statusCode).toBe(409);
    const receipt = (await f.prepare(brief)).json();
    f.setUser({ ...owner, iss: 'https://other.invalid' });
    expect((await f.download(receipt.id)).statusCode).toBe(409);
    f.setUser(owner);
    f.policy.scan.mockResolvedValueOnce('incomplete');
    const declined = await f.download(receipt.id);
    expect(declined.statusCode).toBe(409);
    expect(declined.json().files).toBeUndefined();
    f.policy.authorize.mockResolvedValueOnce({
      originalHumanOwner: true,
      currentRepositoryRead: true,
      explicitExport: false,
    });
    expect((await f.download(receipt.id)).statusCode).toBe(403);
  });
});
