import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EffectiveLaunchConfig, InputBundleRef, JwtPayload } from '@autopod/shared';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../api/error-handler.js';
import { recoverableWorkRoutes } from '../api/routes/recoverable-work.js';
import { admitLaunch } from '../configuration/launch-admission.js';
import { launchPodOptions } from '../configuration/launch-pod-options.js';
import { createLaunchSnapshotRepository } from '../configuration/launch-snapshot.js';
import { InputBundleStore } from '../inputs/input-bundle-store.js';
import { createTestConfiguration } from '../test-utils/configuration-helpers.js';
import { createTestDb } from '../test-utils/mock-helpers.js';
import { physicalIdentity } from '../worktrees/allocation-identity.js';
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

async function fixture(kind: 'thoughtful' | 'envious' | 'distant', enabled = true) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'ap-copy-'));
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
    payload: { ...flow.payload, validationPhases: ['build', 'test', 'facts'] },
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
      work: { branch, contract, inputBundle },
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
  const service = createRecoverableWork({ db, pods, snapshots, inputs, roots: [root], policy });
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
    return { select, old: head, head: integrated, tree: integratedTree, base: pinned, bare };
  }
  return {
    db,
    policy,
    discover,
    prepare,
    download,
    original,
    saved,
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
