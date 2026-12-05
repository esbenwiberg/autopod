import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ValidationInfrastructureFailure } from '@autopod/shared';
import type Dockerode from 'dockerode';
import { afterEach, describe, expect, it } from 'vitest';
import { createRetainedCleanupDocker } from '../containers/retained-cleanup-docker.js';
import { openTestDiskDatabase } from '../test-utils/disk-database.js';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { fixtureGit } from '../test-utils/retained-cleanup-fixture.js';
import { createRetainedCleanupHost } from '../worktrees/retained-cleanup-host.js';
import { createPodRepository } from './pod-repository.js';
import { createRetainedCleanup } from './retained-cleanup.js';
import { validationProviderBinding } from './validation-execution-ledger.js';
import { createValidationHeldDockerControl } from './validation-held-docker-control.js';
import { assertValidationMutationSettled } from './validation-recovery-policy.js';

const closes: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
const actor = { type: 'human', userId: 'fixture-human' } as const;
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'held-docker-')));
  closes.push(() => rm(root, { recursive: true, force: true }));
  const db = createTestDb();
  closes.push(() => {
    if (db.open) db.close();
  });
  insertTestProfile(db);
  const pods = createPodRepository(db);
  const podId = 'held-fixture';
  pods.insert({
    id: podId,
    profileName: 'test-profile',
    task: 'fixture',
    status: 'queued',
    branch: podId,
    model: 'fixture',
    runtime: 'codex',
    executionTarget: 'local',
    userId: actor.userId,
    maxValidationAttempts: 1,
    skipValidation: false,
    outputMode: 'pr',
  });
  const seed = path.join(root, 'seed'),
    bare = path.join(root, 'shared.git'),
    worktree = path.join(root, 'worktree');
  await mkdir(seed);
  await fixtureGit(seed, 'init', '-b', 'main');
  await writeFile(path.join(seed, 'README'), 'retained fixture');
  await fixtureGit(seed, 'add', 'README');
  await fixtureGit(seed, 'commit', '-m', 'fixture');
  await fixtureGit(root, 'clone', '--bare', '--no-local', seed, bare);
  await fixtureGit(bare, 'worktree', 'add', '-b', podId, worktree, 'main');
  const id = 'a'.repeat(64),
    net = 'b'.repeat(64),
    engine = 'fixture-engine',
    name = 'fixture-bridge';
  db.prepare(
    `UPDATE pods SET status='review_required',container_id=?,worktree_path=?,last_validation_result=? WHERE id=?`,
  ).run(
    id,
    worktree,
    JSON.stringify({
      overall: 'fail',
      infrastructureFailure: {
        code: 'EXEC_EXIT_UNVERIFIED',
        phase: 'test',
        retryable: false,
        message: 'unknown fixture exit',
        execution: { cleanup: 'unverified' },
      },
    }),
    podId,
  );
  const guest = {
    Id: id,
    Name: '/autopod-' + podId,
    Config: { Env: ['POD_ID=' + podId] },
    HostConfig: { NetworkMode: name, RestartPolicy: { Name: 'no' } },
    State: { Running: true, Paused: false, Restarting: false, Status: 'running' },
    Mounts: [
      { Type: 'bind', Source: worktree, Destination: '/mnt/worktree' },
      { Type: 'bind', Source: bare, Destination: bare },
    ],
    NetworkSettings: { Networks: { [name]: { NetworkID: net } } },
  };
  const bridge = {
    Id: net,
    Name: name,
    Scope: 'local',
    Driver: 'bridge',
    Ingress: false,
    Labels: { 'com.autopod.pod-id': podId, 'com.autopod.pod-network': 'true' },
    Containers: {},
  };
  let present = true,
    networkPresent = true,
    stops = 0,
    removes = 0,
    uncertain = false,
    uncertainRemove = false,
    idle = true;
  const absent = () => {
    throw Object.assign(new Error('fixture absent'), { statusCode: 404 });
  };
  const docker = createRetainedCleanupDocker({
    info: async () => ({ ID: engine }),
    listContainers: async () => (present ? [{ ...guest, Names: [guest.Name] }] : []),
    listNetworks: async () => (networkPresent ? [bridge] : []),
    getContainer: () => ({
      inspect: async () => (present ? guest : absent()),
      stop: async () => {
        stops++;
        if (uncertain) throw new Error('lost fixture reply');
        guest.State.Running = false;
        guest.State.Status = 'exited';
      },
      remove: async () => {
        removes++;
        if (uncertainRemove) throw new Error('lost removal reply');
        present = false;
      },
    }),
    getNetwork: () => ({
      inspect: async () => (networkPresent ? bridge : absent()),
      remove: async () => {
        removes++;
        networkPresent = false;
      },
    }),
  } as unknown as Dockerode);
  const service = (repo = pods) =>
    createValidationHeldDockerControl({
      pods: repo,
      docker,
      isIdle: () => idle,
      isGoal: () => false,
    });
  const cleanup = () =>
    createRetainedCleanup({
      pods,
      docker,
      isIdle: () => idle,
      isGoal: () => false,
      heldSelection: service().cleanupSelection,
      host: createRetainedCleanupHost(async () => [{ point: '/', root: '/', device: 'fixture' }]),
    });
  async function request() {
    const preview = await service().inspect(podId);
    expect(preview.state).toBe('eligible');
    return {
      requestKey: 'fixture-stop',
      expectedGeneration: preview.generation!,
      expectedBinding: preview.binding!,
      mode: 'stop-retain' as const,
      reason: 'Stop execution and retain all local evidence',
    };
  }
  return {
    db,
    pods,
    podId,
    guest,
    bridge,
    service,
    cleanup,
    request,
    worktree,
    stops: () => stops,
    removes: () => removes,
    absent: () => {
      present = false;
    },
    uncertainRemove: () => {
      uncertainRemove = true;
    },
    reopen: async () => {
      const file = path.join(root, 'restart.db');
      await db.backup(file);
      db.close();
      const reopened = openTestDiskDatabase(file);
      closes.push(() => reopened.close());
      return createPodRepository(reopened);
    },
    uncertain: () => {
      uncertain = true;
    },
    idle: (value: boolean) => {
      idle = value;
    },
  };
}
function recordInterruptedTest(
  f: Awaited<ReturnType<typeof fixture>>,
  options: {
    cause?: 'cancelled';
    phase?: 'facts';
    engine?: string;
    omitExactResult?: boolean;
  } = {},
) {
  const pod = f.pods.getOrThrow(f.podId);
  const taskId = f.pods.taskExecutions?.snapshot(f.podId).taskId;
  const ledger = f.pods.validationExecutions;
  if (!taskId || !ledger || !pod.lastValidationResult) throw new Error('Missing fixture evidence');
  const dispatchId = 'interrupted-test-dispatch';
  const binding = {
    podId: f.podId,
    taskId,
    generation: pod.lifecycleGeneration,
    cycle: 0,
    attempt: 1,
    admissionId: 'interrupted-test-admission',
    executionTarget: 'local',
    containerId: f.guest.Id,
    worktreePath: f.worktree,
    resourceScope: JSON.stringify(['docker', options.engine ?? 'fixture-engine', f.guest.Id]),
    providerBinding: validationProviderBinding(pod),
  };
  const infrastructureFailure: ValidationInfrastructureFailure = {
    code: 'EXEC_INTERRUPTED',
    phase: options.phase ?? 'test',
    retryable: false,
    message: 'Test interrupted with cleanup unverified',
    execution: {
      cause: options.cause ?? 'timeout',
      timeoutMs: 600_000,
      cleanup: 'unverified',
      observedExitCode: 15,
    },
  };
  const result = {
    ...pod.lastValidationResult,
    podId: f.podId,
    attempt: binding.attempt,
    timestamp: new Date().toISOString(),
    executionDispatchId: dispatchId,
    infrastructureFailure,
  };
  f.db
    .prepare('INSERT INTO validation_dispatches VALUES (?,?,?,?,?,?,?,?)')
    .run(
      dispatchId,
      f.podId,
      taskId,
      binding.generation,
      binding.cycle,
      binding.admissionId,
      JSON.stringify(binding),
      result.timestamp,
    );
  if (!options.omitExactResult) {
    ledger.recordOutcome(result, dispatchId);
    ledger.recordResult(result);
  }
  f.db
    .prepare('UPDATE pods SET last_validation_result=? WHERE id=?')
    .run(JSON.stringify(result), f.podId);
  return result;
}

describe('exact validation-held Docker human controls', () => {
  it('stops an exactly bound Docker test timeout with an observed exit without settling validation', async () => {
    const f = await fixture();
    const result = recordInterruptedTest(f);
    const request = await f.request();
    expect(f.stops()).toBe(0);
    expect(await f.service().submit(f.podId, request, actor)).toMatchObject({ state: 'stopped' });
    expect(f.pods.getOrThrow(f.podId)).toMatchObject({
      status: 'review_required',
      lastValidationResult: result,
      prUrl: null,
    });
    expect(() => assertValidationMutationSettled(f.pods, f.podId)).toThrow();
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
  });
  it.each([
    { label: 'a cancellation', options: { cause: 'cancelled' }, code: 'UNSUPPORTED_TOPOLOGY' },
    { label: 'a facts phase', options: { phase: 'facts' }, code: 'UNSUPPORTED_TOPOLOGY' },
    { label: 'no exact result', options: { omitExactResult: true }, code: 'UNSUPPORTED_HISTORY' },
    { label: 'a different Engine', options: { engine: 'other' }, code: 'UNSUPPORTED_HISTORY' },
  ] as const)('rejects interrupted execution with $label', async ({ options, code }) => {
    const f = await fixture();
    recordInterruptedTest(f, options);
    expect(await f.service().inspect(f.podId)).toMatchObject({
      state: 'blocked',
      blockers: [{ code }],
    });
    expect(f.stops()).toBe(0);
  });
  it.each([
    'facts',
    'pages',
    'review',
  ])('refuses unqualified %s execution topology', async (phase) => {
    const f = await fixture();
    const result = f.pods.getOrThrow(f.podId).lastValidationResult!;
    f.db.prepare('UPDATE pods SET last_validation_result=? WHERE id=?').run(
      JSON.stringify({
        ...result,
        infrastructureFailure: { ...result.infrastructureFailure, phase },
      }),
      f.podId,
    );
    expect(await f.service().inspect(f.podId)).toMatchObject({
      state: 'blocked',
      blockers: [{ code: 'UNSUPPORTED_TOPOLOGY' }],
    });
    expect(f.stops()).toBe(0);
  });
  it('distinguishes an authoritative missing receipt from an uncertain native outcome', async () => {
    const f = await fixture();
    expect(() => f.service().receipt(f.podId, 'never-admitted')).toThrowError(
      expect.objectContaining({ code: 'POD_NOT_FOUND' }),
    );
    const request = await f.request();
    expect(await f.service().submit(f.podId, request, actor)).toMatchObject({ state: 'stopped' });
    expect(() => f.service().receipt(f.podId, 'wrong-key')).toThrowError(
      expect.objectContaining({ code: 'RETAINED_CLEANUP_CONFLICT' }),
    );
  });
  it('qualifies the current exact-dispatch equivalent without settling validation or delivering', async () => {
    const f = await fixture();
    const taskId = f.pods.taskExecutions!.snapshot(f.podId).taskId;
    const binding = {
      podId: f.podId,
      taskId,
      generation: 1,
      cycle: 1,
      attempt: 1,
      admissionId: 'exact-admission',
      executionTarget: 'local',
      containerId: f.guest.Id,
      worktreePath: f.worktree,
      resourceScope: JSON.stringify(['docker', 'fixture-engine', f.guest.Id]),
      providerBinding: 'fixture-provider',
    };
    f.db
      .prepare('INSERT INTO validation_dispatches VALUES (?,?,?,?,?,?,?,?)')
      .run(
        'exact-dispatch',
        f.podId,
        taskId,
        1,
        1,
        'exact-admission',
        JSON.stringify(binding),
        new Date().toISOString(),
      );
    expect(await f.service().submit(f.podId, await f.request(), actor)).toMatchObject({
      state: 'stopped',
    });
    expect(() => assertValidationMutationSettled(f.pods, f.podId)).toThrow();
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM validation_recovery_intents').get()).toEqual({
      n: 0,
    });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM source_publication_intents').get()).toEqual({
      n: 0,
    });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM delivery_intents').get()).toEqual({ n: 0 });
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
  });
  it('refuses an unresolved durable worker admission even when no in-process worker is active', async () => {
    const f = await fixture();
    f.db
      .prepare(`INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at)
      VALUES (?,?,1,1,?,?)`)
      .run(
        'unsettled-worker',
        f.podId,
        JSON.stringify({
          runtime: 'codex',
          model: 'fixture',
          providerAccountId: null,
          resource: { containerId: f.guest.Id, executionTarget: 'local' },
        }),
        new Date().toISOString(),
      );
    expect(await f.service().inspect(f.podId)).toMatchObject({
      state: 'blocked',
      blockers: [{ code: 'NOT_SETTLED' }],
    });
    expect(f.stops()).toBe(0);
  });
  it('stops legacy execution while retaining the validation fence, then separately discards', async () => {
    const f = await fixture(),
      body = await f.request();
    const original = f.pods.getOrThrow(f.podId).lastValidationResult;
    expect(f.stops()).toBe(0);
    expect(await f.service().submit(f.podId, body, actor)).toMatchObject({ state: 'stopped' });
    expect(f.pods.getOrThrow(f.podId)).toMatchObject({
      status: 'review_required',
      lastValidationResult: original,
    });
    expect(() => assertValidationMutationSettled(f.pods, f.podId)).toThrow();
    expect(await f.service().submit(f.podId, body, actor)).toMatchObject({ state: 'stopped' });
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
    const preview = await f.cleanup().inspect(f.podId);
    if (preview.state !== 'eligible') throw new Error(JSON.stringify(preview));
    const result = await f.cleanup().submit(
      f.podId,
      {
        id: 'fixture-discard',
        expectedGeneration: preview.plan.generation,
        expectedBinding: preview.plan.binding,
        expectedSessionId: preview.plan.sessionId,
        reason: 'Accept loss of all selected local work',
        acknowledgeDataLoss: true,
      },
      actor,
    );
    expect(result.state).toBe('deleted');
    expect(f.removes()).toBe(2);
    expect(f.db.prepare('SELECT status FROM retained_pods WHERE id=?').get(f.podId)).toEqual({
      status: 'review_required',
    });
    expect(
      f.db.prepare('SELECT COUNT(*) AS n FROM validation_dispatches WHERE pod_id=?').get(f.podId),
    ).toEqual({ n: 0 });
  });
  it('does not replay uncertain Stop after service reconstruction and rejects actor/key conflicts', async () => {
    const f = await fixture(),
      body = await f.request();
    f.uncertain();
    expect(await f.service().submit(f.podId, body, actor)).toMatchObject({ state: 'unknown' });
    const restarted = f.service(await f.reopen());
    expect(await restarted.submit(f.podId, body, actor)).toMatchObject({ state: 'unknown' });
    expect(f.stops()).toBe(1);
    await expect(restarted.submit(f.podId, body, { ...actor, userId: 'other' })).rejects.toThrow();
    await expect(
      restarted.submit(f.podId, { ...body, requestKey: 'other' }, actor),
    ).rejects.toThrow();
    f.guest.State.Running = false;
    f.guest.State.Status = 'exited';
    expect(await restarted.submit(f.podId, body, actor)).toMatchObject({ state: 'stopped' });
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
  });
  it('blocks stale selections, non-human callers, foreign identity and active custody', async () => {
    const f = await fixture(),
      body = await f.request();
    await expect(
      f.service().submit(f.podId, { ...body, expectedGeneration: 2 }, actor),
    ).rejects.toThrow();
    await expect(
      f
        .service()
        .submit(f.podId, body, { type: 'agent', userId: 'worker' } as unknown as typeof actor),
    ).rejects.toThrow();
    f.idle(false);
    expect(await f.service().inspect(f.podId)).toMatchObject({
      state: 'blocked',
      blockers: [{ code: 'NOT_SETTLED' }],
    });
    f.idle(true);
    f.bridge.Labels['com.autopod.pod-id'] = 'foreign';
    expect(await f.service().inspect(f.podId)).toMatchObject({
      state: 'blocked',
      blockers: [{ code: 'IDENTITY_CHANGED' }],
    });
    expect(f.stops()).toBe(0);
    expect(f.removes()).toBe(0);
  });
  it('can Stop without destructive tree readiness and keeps the card on blocked Discard', async () => {
    const f = await fixture(),
      request = await f.request();
    await mkdir(path.join(f.worktree, 'nested', '.git'), { recursive: true });
    expect(await f.service().submit(f.podId, request, actor)).toMatchObject({ state: 'stopped' });
    expect(await f.cleanup().inspect(f.podId)).toMatchObject({
      state: 'blocked',
      blockers: [{ code: 'HOST_PROOF_UNAVAILABLE' }],
    });
    expect(f.pods.getOrThrow(f.podId).status).toBe('review_required');
    expect(f.removes()).toBe(0);
  });
  it('keeps partial Discard owned and reconciles positive absence without repeating removal', async () => {
    const f = await fixture();
    await f.service().submit(f.podId, await f.request(), actor);
    const preview = await f.cleanup().inspect(f.podId);
    if (preview.state !== 'eligible') throw new Error(JSON.stringify(preview));
    const request = {
      id: 'discard-once',
      expectedGeneration: preview.plan.generation,
      expectedBinding: preview.plan.binding,
      expectedSessionId: preview.plan.sessionId,
      reason: 'Explicitly discard this local experiment',
      acknowledgeDataLoss: true as const,
    };
    f.uncertainRemove();
    expect(await f.cleanup().submit(f.podId, request, actor)).toMatchObject({ state: 'partial' });
    expect(await f.cleanup().submit(f.podId, request, actor)).toMatchObject({ state: 'partial' });
    expect(f.removes()).toBe(1);
    expect(f.pods.getOrThrow(f.podId).status).toBe('review_required');
    f.absent();
    expect(await f.cleanup().submit(f.podId, request, actor)).toMatchObject({ state: 'deleted' });
    expect(f.removes()).toBe(2);
  });
  it.each([
    'dependent',
    'unresolved-allocation',
    'foreign-claim',
    'engine-dispatch',
  ])('blocks %s historical custody without effects', async (kind) => {
    const f = await fixture();
    if (kind === 'dependent')
      f.db.prepare('UPDATE pods SET depends_on_pod_id=? WHERE id=?').run(f.podId, f.podId);
    if (kind === 'unresolved-allocation')
      f.pods.retainedAllocations!.scope(f.podId)!.begin('container', 'unobserved-create');
    if (kind === 'foreign-claim') {
      f.pods.insert({
        id: 'foreign',
        profileName: 'test-profile',
        task: 'foreign fixture',
        status: 'queued',
        branch: 'foreign',
        model: 'fixture',
        runtime: 'codex',
        executionTarget: 'local',
        userId: 'other',
        maxValidationAttempts: 1,
        skipValidation: false,
        outputMode: 'pr',
      });
      f.db.prepare('UPDATE pods SET container_id=? WHERE id=?').run(f.guest.Id, 'foreign');
    }
    if (kind === 'engine-dispatch') {
      const taskId = f.pods.taskExecutions!.snapshot(f.podId).taskId;
      f.db.prepare('INSERT INTO validation_dispatches VALUES (?,?,?,?,?,?,?,?)').run(
        'historical',
        f.podId,
        taskId,
        1,
        1,
        'historical-admission',
        JSON.stringify({
          podId: f.podId,
          taskId,
          generation: 1,
          executionTarget: 'local',
          containerId: f.guest.Id,
          worktreePath: f.worktree,
          resourceScope: JSON.stringify(['docker', 'foreign-engine', f.guest.Id]),
        }),
        new Date().toISOString(),
      );
    }
    expect((await f.service().inspect(f.podId)).state).toBe('blocked');
    expect(f.stops()).toBe(0);
    expect(f.removes()).toBe(0);
  });
});
