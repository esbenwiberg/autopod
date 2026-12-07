import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type Dockerode from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRetainedCleanupDocker } from '../containers/retained-cleanup-docker.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { openTestDiskDatabase } from '../test-utils/disk-database.js';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { fixtureGit } from '../test-utils/retained-cleanup-fixture.js';
import { sandboxValidationAbandonmentFixture } from '../test-utils/sandbox-recovery-helpers.js';
import { createRetainedCleanupHost } from '../worktrees/retained-cleanup-host.js';
import { createOperatorDisposal } from './operator-disposal.js';
import { assertNoAzureDisposalResource } from './operator-disposal-repository.js';
import { createPodRepository } from './pod-repository.js';
import { assertSourceAvailable, assertSourceDeliveryAllowed } from './source-custody-guards.js';

const closes: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
const actor = { type: 'human', userId: 'fixture-operator' } as const;
async function fixture(podId = 'ordinary-fixture') {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'operator-disposal-')));
  closes.push(() => rm(root, { recursive: true, force: true }));
  const db = createTestDb();
  closes.push(() => {
    if (db.open) db.close();
  });
  insertTestProfile(db);
  const pods = createPodRepository(db);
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
  await writeFile(path.join(seed, 'README'), 'unpublished fixture');
  await fixtureGit(seed, 'add', 'README');
  await fixtureGit(seed, 'commit', '-m', 'fixture');
  await fixtureGit(root, 'clone', '--bare', '--no-local', seed, bare);
  await fixtureGit(bare, 'worktree', 'add', '-b', podId, worktree, 'main');
  const id = 'a'.repeat(64),
    net = 'b'.repeat(64),
    name = 'fixture-bridge';
  db.prepare("UPDATE pods SET status='running',container_id=?,worktree_path=? WHERE id=?").run(
    id,
    worktree,
    podId,
  );
  const guest = {
    Id: id,
    Name: '/autopod-' + podId,
    Config: { Env: ['POD_ID=' + podId] },
    HostConfig: { NetworkMode: name, RestartPolicy: { Name: 'no' } },
    State: {
      Running: true,
      Paused: false,
      Restarting: false,
      Status: 'running',
      Pid: 42,
      Dead: false,
    },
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
    network = true,
    stops = 0,
    removes = 0,
    lostStop = false,
    lostRemove = false,
    blockRemove = false,
    blockNetworkRemove = false,
    genericContainerNotFound = false;
  const predecessors = new Map<string, typeof guest>();
  const absent = (containerId?: string) => {
    throw Object.assign(new Error('fixture absent'), {
      statusCode: 404,
      json:
        containerId && !genericContainerNotFound
          ? { message: `No such container: ${containerId}` }
          : {},
    });
  };
  const docker = createRetainedCleanupDocker({
    info: async () => ({ ID: 'fixture-engine', Containers: Number(present) + predecessors.size }),
    listContainers: async () =>
      [...(present ? [guest] : []), ...predecessors.values()].map((g) => ({
        ...g,
        State: g.State.Status,
        Names: [g.Name],
      })),
    listNetworks: async () => (network ? [bridge] : []),
    getContainer: (cid: string) => ({
      inspect: async () => (cid === id && present ? guest : (predecessors.get(cid) ?? absent(cid))),
      stop: async () => {
        stops++;
        if (lostStop) throw new Error('lost stop reply');
        const selected = cid === id ? guest : predecessors.get(cid)!;
        selected.State.Running = false;
        selected.State.Status = 'exited';
        selected.State.Pid = 0;
      },
      remove: async () => {
        removes++;
        if (blockRemove) throw new Error('removal outcome unknown');
        if (cid === id) present = false;
        else predecessors.delete(cid);
        if (lostRemove) throw new Error('lost remove reply');
      },
    }),
    getNetwork: () => ({
      inspect: async () => (network ? bridge : absent()),
      remove: async () => {
        removes++;
        if (blockNetworkRemove) throw new Error('network removal outcome unknown');
        network = false;
      },
    }),
  } as unknown as Dockerode);
  const service = (repo = pods, engine = docker) =>
    createOperatorDisposal({
      pods: repo,
      docker: engine,
      isDockerIdle: () => true,
      host: createRetainedCleanupHost(async () => [{ point: '/', root: '/', device: 'fixture' }]),
    });
  const request = (intent: 'kill' | 'delete' = 'kill', key = intent) => ({
    requestKey: key,
    expectedGeneration: 1,
    intent,
    ...(intent === 'delete' ? { acknowledgeDataLoss: true as const } : {}),
  });
  return {
    db,
    pods,
    podId,
    worktree,
    bare,
    guest,
    service,
    docker,
    request,
    addPredecessor() {
      const prior = structuredClone(guest);
      prior.Id = 'c'.repeat(64);
      prior.Name += '-previous';
      predecessors.set(prior.Id, prior);
      db.prepare(
        'INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at,ended_at) VALUES (?,?,1,1,?,?,?)',
      ).run(
        'original-worker',
        podId,
        JSON.stringify({
          runtime: 'codex',
          resource: { executionTarget: 'local', containerId: prior.Id },
        }),
        '2026-01-01',
        '2026-01-02',
      );
    },
    blockRemove: () => {
      blockRemove = true;
    },
    blockNetworkRemove: () => {
      blockNetworkRemove = true;
    },
    confirmNetworkAbsent: () => {
      network = false;
    },
    setGenericContainerNotFound: (enabled: boolean) => {
      genericContainerNotFound = enabled;
    },
    stops: () => stops,
    removes: () => removes,
    loseStop: () => {
      lostStop = true;
    },
    loseRemove: () => {
      lostRemove = true;
    },
  };
}

describe('exact operator disposal', () => {
  describe('confirmed Azure sandbox Kill', () => {
    const sandboxId = '98569aa8-8588-4254-8cc4-fd91bed3bcc8';
    const otherId = '247597ca-17d2-4e21-80bf-a6cca35ea05f';
    const scope = JSON.stringify(['endpoint', 'subscription', 'group', 'sandbox-group']);
    async function azureKillFixture(running = true, generation = 1) {
      const f = await fixture();
      const originalStatus = running ? 'running' : 'review_required';
      f.db
        .prepare(
          "UPDATE pods SET execution_target='sandbox',status=?,container_id=?,lifecycle_generation=? WHERE id=?",
        )
        .run(originalStatus, sandboxId, generation, f.podId);
      f.db
        .prepare(
          'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
        )
        .run(JSON.stringify([scope, sandboxId]), sandboxId, f.podId, '{}');
      f.db
        .prepare(
          'INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at,ended_at) VALUES (?,?,?,1,?,?,?)',
        )
        .run(
          'bound-worker',
          f.podId,
          generation,
          JSON.stringify({
            version: 2,
            resource: { executionTarget: 'sandbox', containerId: sandboxId },
          }),
          '2026-01-01',
          running ? null : '2026-01-02',
        );
      type State = 'running' | 'stopped' | 'absent' | 'deleting' | 'unknown';
      const states = new Map<string, State>([[sandboxId, running ? 'running' : 'stopped']]);
      let listed = [sandboxId];
      let owner = f.podId;
      const transport = vi.fn(async (_id: string) => {});
      const backend = {
        executionResourceScope: scope,
        observeSandboxDisposalSet: vi.fn(
          async (_podId: string, ids: string[], _signal: AbortSignal) => ({
            inventory: listed.map((id) => ({ id, owner, managedBy: 'autopod', state: 'Running' })),
            exact: ids.map((id) => ({ id, state: states.get(id) ?? ('unknown' as const) })),
          }),
        ),
        dispatchSandboxDisposalDelete: vi.fn(
          async (id: string, validate: () => Promise<void>, admit: () => void) => {
            expect(() => assertSourceDeliveryAllowed(f.db, f.podId)).toThrow(/disposal/);
            await validate();
            admit();
            expect(
              f.pods.operatorDisposals!.receipt(f.podId)?.resources?.find((r) => r.id === id)
                ?.discardDispatched,
            ).toBe(true);
            await transport(id);
          },
        ),
      };
      const service = (pods = f.pods) =>
        createOperatorDisposal({
          pods,
          sandbox: () => backend,
          isSandboxIdle: () => !running,
          areSandboxControlsIdle: () => true,
          activeSandboxWorker: () => (running ? { id: 'bound-worker' } : undefined),
        });
      function request(previewToken: string) {
        return {
          requestKey: 'azure-decision',
          expectedGeneration: generation,
          intent: 'azure-sandbox-kill',
          acknowledgeDataLoss: true,
          previewToken,
        } as const;
      }
      return {
        ...f,
        backend,
        transport,
        service,
        request,
        originalStatus,
        setState: (value: State, id = sandboxId) => {
          states.set(id, value);
        },
        setListed: (ids: string[]) => {
          listed = ids;
        },
        setOwner: (id: string) => {
          owner = id;
        },
        addSettledPredecessor() {
          f.db
            .prepare(
              'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
            )
            .run(JSON.stringify([scope, otherId]), otherId, f.podId, '{}');
          f.db
            .prepare(
              'INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at,ended_at) VALUES (?,?,1,2,?,?,?)',
            )
            .run(
              'bound-predecessor',
              f.podId,
              JSON.stringify({
                version: 2,
                resource: { executionTarget: 'sandbox', containerId: otherId },
              }),
              '2025-01-01',
              '2025-01-02',
            );
          states.set(otherId, 'stopped');
          listed.push(otherId);
        },
      };
    }

    it('fences and deletes a bound running worker before it exits while retaining its history and host source', async () => {
      const f = await azureKillFixture();
      const s = f.service();
      const preview = await s.previewAzureSandboxKill(f.podId, actor);
      expect(preview).toMatchObject({
        podId: f.podId,
        generation: 1,
        scope,
        sandboxIds: [sandboxId],
      });
      expect(f.pods.operatorDisposals!.receipt(f.podId)).toBeNull();
      f.transport.mockImplementationOnce(async () => {
        expect(() => assertNoAzureDisposalResource(f.db, sandboxId)).toThrow(/owns this sandbox/);
        f.setState('absent');
        f.setListed([]);
      });
      expect(
        await s.confirmAzureSandboxKill(f.podId, f.request(preview.previewToken), actor),
      ).toMatchObject({
        contract: 'azure-sandbox-kill-v1',
        scope: 'azure-sandboxes-only',
        state: 'cleanup_pending',
      });
      const receipt = await s.observe(f.podId, 'azure-decision', actor);
      expect(receipt).toMatchObject({
        state: 'sandbox_deleted',
        executionClosure: { scope, sandboxIds: [sandboxId] },
        resources: [expect.objectContaining({ id: sandboxId, observedAbsent: true })],
      });
      expect(f.transport).toHaveBeenCalledExactlyOnceWith(sandboxId);
      expect(f.backend.observeSandboxDisposalSet).toHaveBeenLastCalledWith(
        f.podId,
        [sandboxId],
        expect.any(AbortSignal),
      );
      expect(f.pods.getOrThrow(f.podId).status).toBe(f.originalStatus);
      expect(
        f.db.prepare("SELECT ended_at FROM task_agent_runs WHERE id='bound-worker'").get(),
      ).toEqual({ ended_at: null });
      expect(await readFile(path.join(f.worktree, 'README'), 'utf8')).toBe('unpublished fixture');
      expect(await fixtureGit(f.bare, 'show-ref', '--verify', 'refs/heads/' + f.podId)).toContain(
        f.podId,
      );
    });

    it.each([
      'absent',
      'still present',
      'active control',
      'changed binding',
      'lost bound worker',
      'changed while probing',
    ] as const)('recovers confirmed Azure verification, not DELETE: %s', async (mode) => {
      const f = await azureKillFixture(mode === 'lost bound worker');
      const s = f.service();
      const preview = await s.previewAzureSandboxKill(f.podId, actor);
      const input = f.request(preview.previewToken);
      f.transport.mockRejectedValueOnce(new Error('uncertain DELETE'));
      await s.confirmAzureSandboxKill(f.podId, input, actor);
      expect((await s.observe(f.podId, input.requestKey, actor)).state).toBe('cleanup_pending');
      expect(f.transport).toHaveBeenCalledOnce();
      const disk = path.join(path.dirname(f.worktree), 'restart.db');
      await f.db.backup(disk);
      const db = openTestDiskDatabase(disk);
      closes.push(() => db.close());
      const pods = createPodRepository(db);
      const workers = db.prepare('SELECT * FROM task_agent_runs').all();
      const accounting = db.prepare('SELECT * FROM provider_attempts').all();
      const backend = { ...f.backend, start: vi.fn(), wake: vi.fn() };
      const reopened = createOperatorDisposal({
        pods,
        sandbox: () => backend,
        isSandboxIdle: () => mode !== 'active control',
        areSandboxControlsIdle: () => true,
      });
      if (mode === 'changed binding')
        db.prepare("UPDATE pods SET launch_config_digest='changed' WHERE id=?").run(f.podId);
      if (mode !== 'still present') {
        f.setState('absent');
        f.setListed([]);
      }
      f.backend.observeSandboxDisposalSet.mockClear();
      if (mode === 'changed while probing') {
        f.backend.observeSandboxDisposalSet.mockImplementationOnce(async () => {
          db.prepare("UPDATE pods SET launch_config_digest='changed' WHERE id=?").run(f.podId);
          return { exact: [{ id: sandboxId, state: 'absent' }], inventory: [] };
        });
      }
      await reopened.resumeInterruptedDisposalVerifications();
      await reopened.resumeInterruptedDisposalVerifications();
      const receipt = pods.operatorDisposals!.receipt(f.podId, input.requestKey)!;
      if (mode === 'absent') {
        const authority = db
          .prepare(
            "SELECT sequence FROM operator_disposal_events WHERE pod_id=? AND request_key=? AND kind='azure-selection-v1'",
          )
          .get(f.podId, input.requestKey) as { sequence: number };
        expect(receipt).toMatchObject({
          state: 'sandbox_deleted',
          actor,
          executionClosure: {
            sandboxIds: [sandboxId],
            scope,
            observedBy: { type: 'daemon-recovery', authoritySequence: authority.sequence },
          },
        });
      } else {
        expect(receipt.state).toBe('cleanup_pending');
        expect(receipt.executionClosure).toBeUndefined();
      }
      expect(f.backend.observeSandboxDisposalSet).toHaveBeenCalledTimes(
        ['absent', 'still present', 'changed while probing'].includes(mode) ? 1 : 0,
      );
      if (mode === 'lost bound worker')
        expect(receipt.diagnostics.join(' ')).toMatch(/fresh authenticated read-only/);
      expect(backend.start).not.toHaveBeenCalled();
      expect(backend.wake).not.toHaveBeenCalled();
      expect(db.prepare('SELECT * FROM task_agent_runs').all()).toEqual(workers);
      expect(db.prepare('SELECT * FROM provider_attempts').all()).toEqual(accounting);
      expect(f.backend.dispatchSandboxDisposalDelete).toHaveBeenCalledTimes(1);
      expect(f.transport).toHaveBeenCalledTimes(1);
      expect(pods.getOrThrow(f.podId).status).toBe(f.originalStatus);
    });

    it('dispatches a settled earlier-generation sandbox and records partial absence separately', async () => {
      const f = await azureKillFixture(false, 2);
      f.addSettledPredecessor();
      const s = f.service();
      const preview = await s.previewAzureSandboxKill(f.podId, actor);
      expect(preview.generation).toBe(2);
      expect(preview.sandboxIds).toEqual([otherId, sandboxId]);
      f.transport.mockImplementation(async (id) => {
        f.setState(id === otherId ? 'deleting' : 'absent', id);
        if (id === sandboxId) f.setListed([otherId]);
      });
      await s.confirmAzureSandboxKill(f.podId, f.request(preview.previewToken), actor);
      const pending = await s.observe(f.podId, 'azure-decision', actor);
      expect(pending.state).toBe('cleanup_pending');
      expect(pending.resources).toEqual([
        expect.objectContaining({ id: otherId, discardDispatched: true, observedAbsent: false }),
        expect.objectContaining({ id: sandboxId, discardDispatched: true, observedAbsent: true }),
      ]);
      expect(f.transport.mock.calls).toEqual([[otherId], [sandboxId]]);
      expect(f.pods.listReferencedContainerIds()).toEqual(
        expect.arrayContaining([otherId, sandboxId]),
      );
    });

    it('requires fresh actor-bound consent for historical receipts and refuses changes at final dispatch', async () => {
      const f = await azureKillFixture(false);
      const s = f.service();
      const legacy = s.submit(
        f.podId,
        {
          requestKey: 'legacy',
          intent: 'kill',
          expectedGeneration: 1,
        },
        actor,
      );
      expect(await s.observe(f.podId, legacy.requestKey, actor)).toMatchObject({
        intent: 'kill',
        cleanupBlocker: 'sandbox_unsupported',
      });
      expect(f.backend.dispatchSandboxDisposalDelete).not.toHaveBeenCalled();
      const preview = await s.previewAzureSandboxKill(f.podId, actor);
      const request = f.request(preview.previewToken);
      await expect(
        s.confirmAzureSandboxKill(f.podId, request, { ...actor, userId: 'other' }),
      ).rejects.toThrow('fresh Azure Kill preview');
      await expect(
        s.confirmAzureSandboxKill(f.podId, { ...request, acknowledgeDataLoss: undefined }, actor),
      ).rejects.toThrow('data loss');
      f.backend.dispatchSandboxDisposalDelete.mockImplementationOnce(
        async (id, validate, admit) => {
          f.setListed([sandboxId, otherId]);
          await validate();
          admit();
          await f.transport(id);
        },
      );
      await s.confirmAzureSandboxKill(f.podId, request, actor);
      const result = await s.observe(f.podId, request.requestKey, actor);
      expect(result.state).toBe('cleanup_pending');
      expect(result.diagnostics.join(' ')).toContain('unexpected');
      expect(result.resources).toEqual([
        expect.objectContaining({ id: sandboxId, discardDispatched: false }),
      ]);
      expect(f.transport).not.toHaveBeenCalled();
      expect(f.pods.operatorDisposals!.receipt(f.podId, 'legacy')?.intent).toBe('kill');
    });

    it('refuses label-only, shared, or foreign live identity during preview', async () => {
      const f = await azureKillFixture(false);
      const s = f.service();
      f.setOwner('foreign-owner');
      await expect(s.previewAzureSandboxKill(f.podId, actor)).rejects.toThrow('ownership');
      f.setOwner(f.podId);
      f.db
        .prepare(
          'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
        )
        .run(JSON.stringify(['foreign-scope', sandboxId]), sandboxId, 'foreign-owner', '{}');
      await expect(s.previewAzureSandboxKill(f.podId, actor)).rejects.toThrow('Another pod');
      f.db.prepare("DELETE FROM sandbox_compute_cost WHERE pod_id='foreign-owner'").run();
      f.db.prepare('DELETE FROM task_agent_runs WHERE pod_id=?').run(f.podId);
      await expect(s.previewAzureSandboxKill(f.podId, actor)).rejects.toThrow('alone');
      expect(f.backend.dispatchSandboxDisposalDelete).not.toHaveBeenCalled();
    });

    it.each([
      'accepted',
      'timeout',
    ])('keeps %s pending across database reopen until exact GET and inventory agree', async (outcome) => {
      const f = await azureKillFixture(false);
      const s = f.service();
      const preview = await s.previewAzureSandboxKill(f.podId, actor);
      f.transport.mockImplementationOnce(async () => {
        f.setState('unknown');
        f.setListed([]);
        if (outcome === 'timeout') throw new Error('transport outcome unknown');
      });
      const input = f.request(preview.previewToken);
      await s.confirmAzureSandboxKill(f.podId, input, actor);
      expect((await s.observe(f.podId, input.requestKey, actor)).state).toBe('cleanup_pending');
      expect(f.pods.list({ archive: 'exclude' })).toHaveLength(1);
      const dbPath = path.join(path.dirname(f.worktree), 'azure-disposal.db');
      await f.db.backup(dbPath);
      const db = openTestDiskDatabase(dbPath);
      closes.push(() => {
        db.close();
      });
      const reopened = f.service(createPodRepository(db));
      await expect(reopened.confirmAzureSandboxKill(f.podId, input, actor)).rejects.toThrow(
        'fresh Azure Kill preview',
      );
      expect((await reopened.observe(f.podId, input.requestKey, actor)).state).toBe(
        'cleanup_pending',
      );
      f.setState('absent');
      f.setListed([sandboxId]);
      expect((await reopened.observe(f.podId, input.requestKey, actor)).state).toBe(
        'cleanup_pending',
      );
      f.setListed([]);
      expect((await reopened.observe(f.podId, input.requestKey, actor)).state).toBe(
        'sandbox_deleted',
      );
      expect(f.transport).toHaveBeenCalledExactlyOnceWith(sandboxId);
    });
  });
  it.each([
    'kill',
    'delete',
  ] as const)('reports unsupported Azure %s without attempting cleanup or growing diagnostics', async (intent) => {
    const f = await fixture();
    f.db
      .prepare("UPDATE pods SET execution_target='sandbox',status='review_required' WHERE id=?")
      .run(f.podId);
    const disposal = f.service();
    const receipt = disposal.submit(f.podId, f.request(intent), actor);
    expect(receipt).toMatchObject({
      state: 'cleanup_pending',
      cleanupBlocker: 'sandbox_unsupported',
      resources: [],
    });
    expect(receipt.diagnostics).toEqual([
      expect.stringContaining('Retrying will not release the sandbox'),
    ]);
    expect(await disposal.observe(f.podId, receipt.requestKey)).toEqual(receipt);
    f.pods.operatorDisposals?.event(f.podId, receipt.requestKey, 'diagnostic', {
      message:
        'Backend lacks independently verified exact cleanup support. Intent is durable; cleanup remains pending.',
    });
    expect(await disposal.observe(f.podId, receipt.requestKey)).toEqual(receipt);
    expect(f.db.prepare('SELECT count(*) AS count FROM operator_disposal_events').get()).toEqual({
      count: 1,
    });
    expect(() => assertSourceDeliveryAllowed(f.db, f.podId)).toThrow('Operator disposal fences');
    expect(await readFile(path.join(f.worktree, 'README'), 'utf8')).toBe('unpublished fixture');
  });
  describe('Azure execution closure', () => {
    function heldAzureSubjectFixture(hold: 'linked pod' | 'reviewer') {
      const f = sandboxValidationAbandonmentFixture();
      closes.push(() => {
        f.db.close();
      });
      const { id, lifecycleGeneration } = f.pod();
      const scope = f.cm.executionResourceScope;
      f.db
        .prepare(
          'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
        )
        .run(JSON.stringify([scope, f.sandboxId]), f.sandboxId, id, '{}');
      if (hold === 'linked pod') {
        f.insertFix('running');
      } else {
        f.db
          .prepare(`INSERT INTO isolated_reviewer_runs
            (id,pod_id,lifecycle_generation,configuration_digest,account_id,runtime,model,
             execution_target,state,cleanup,allocation_attempted,created_at,updated_at)
            VALUES ('held-reviewer',?,?,'fixture','fixture','codex','fixture',
              'sandbox','failed','uncertain',1,'2026-01-01','2026-01-01')`)
          .run(id, lifecycleGeneration);
      }
      const proof = vi.fn<NonNullable<ContainerManager['observeSandboxDisposalSet']>>(async () => ({
        exact: [{ id: f.sandboxId, state: 'absent' }],
        inventory: [
          {
            id: '247597ca-17d2-4e21-80bf-a6cca35ea05f',
            owner: 'fix-child',
            managedBy: 'autopod',
            state: 'Running',
          },
        ],
      }));
      const serviceFor = (pods = f.podRepo) =>
        createOperatorDisposal({
          pods,
          sandbox: () => ({
            executionResourceScope: scope,
            observeSandboxDisposalSet: proof,
            observeSandboxDisposalAbsence: vi.fn(),
            listSandboxDisposalInventory: vi.fn(),
          }),
          isSandboxIdle: () => true,
        });
      const key = 'held-subject-observation';
      const service = serviceFor();
      service.submit(
        id,
        { requestKey: key, expectedGeneration: lifecycleGeneration, intent: 'kill' },
        f.actor,
      );
      return { ...f, serviceFor, key, proof, observe: () => service.observe(id, key, f.actor) };
    }

    it.each([
      'linked pod',
      'reviewer',
    ] as const)('records Azure subject absence without settling a %s hold', async (hold) => {
      const f = heldAzureSubjectFixture(hold);
      const before = f.pod();
      const reviewers = f.db.prepare('SELECT * FROM isolated_reviewer_runs').all();
      const receipt = await f.observe();
      expect(receipt).toMatchObject({
        state: 'cleanup_pending',
        resources: [
          {
            id: f.sandboxId,
            kind: 'azure_sandbox',
            namespace: f.cm.executionResourceScope,
            observedAbsent: true,
            discardDispatched: false,
          },
        ],
      });
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.diagnostics.join(' ')).toContain(
        hold === 'linked pod'
          ? 'Additional execution or recovery custody'
          : 'has no settled outcome',
      );
      expect(f.pod()).toEqual({ ...before, operatorDisposal: receipt });
      expect(f.db.prepare('SELECT * FROM isolated_reviewer_runs').all()).toEqual(reviewers);
      expect(() => f.validations.assertTaskSettled(before.id)).toThrow('termination is unverified');
      expect(await f.observe()).toEqual(receipt);
      expect(f.proof).toHaveBeenCalledExactlyOnceWith(
        before.id,
        [f.sandboxId],
        expect.any(AbortSignal),
      );
      expect(f.cm.kill).not.toHaveBeenCalled();
      expect(f.cm.start).not.toHaveBeenCalled();
    });

    it('recovers interrupted subject absence without settling the linked execution', async () => {
      const f = heldAzureSubjectFixture('linked pod');
      const dir = await mkdtemp(path.join(os.tmpdir(), 'interrupted-subject-'));
      closes.push(() => rm(dir, { recursive: true, force: true }));
      const disk = path.join(dir, 'snapshot.db');
      f.proof.mockImplementationOnce(async () => {
        await f.db.backup(disk);
        throw new Error('injected loss');
      });
      await f.observe();
      const db = openTestDiskDatabase(disk);
      closes.push(() => db.close());
      const repo = createPodRepository(db);
      await f.serviceFor(repo).resumeInterruptedDisposalVerifications();
      const receipt = repo.operatorDisposals!.receipt(f.pod().id, f.key)!;
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt).toMatchObject({
        state: 'cleanup_pending',
        resources: [{ id: f.sandboxId, observedAbsent: true, discardDispatched: false }],
      });
      expect(() => repo.validationExecutions!.assertTaskSettled(f.pod().id)).toThrow(
        'termination is unverified',
      );
      expect(f.cm.kill).not.toHaveBeenCalled();
      expect(f.cm.start).not.toHaveBeenCalled();
    });

    it('records Azure subject absence when only durable task membership links the pods', async () => {
      const f = heldAzureSubjectFixture('linked pod');
      const id = f.pod().id;
      f.db.prepare('UPDATE pods SET fix_pod_id=NULL WHERE id=?').run(id);
      expect(f.pod()).toMatchObject({ fixPodId: null, linkedPodId: null });
      expect(f.sourceAdoptions.taskPodIds(id)).toContain('fix-child');
      const receipt = await f.observe();
      expect(receipt.state).toBe('cleanup_pending');
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.resources).toEqual([
        expect.objectContaining({ id: f.sandboxId, observedAbsent: true }),
      ]);
    });

    it('does not record Azure subject absence for contradictory provider evidence', async () => {
      const f = heldAzureSubjectFixture('linked pod');
      f.proof.mockResolvedValueOnce({
        exact: [{ id: f.sandboxId, state: 'absent' }],
        inventory: [{ id: f.sandboxId, owner: f.pod().id, managedBy: 'autopod', state: 'Stopped' }],
      });
      expect((await f.observe()).resources).toEqual([]);
      expect(f.proof).toHaveBeenCalledOnce();
    });

    it('does not probe Azure subject absence if a linked execution also claims the ID', async () => {
      const f = heldAzureSubjectFixture('linked pod');
      f.db.prepare('UPDATE pods SET container_id=? WHERE id=?').run(f.sandboxId, 'fix-child');
      expect((await f.observe()).resources).toEqual([]);
      expect(f.proof).not.toHaveBeenCalled();
    });

    it('does not record Azure subject absence if scope custody drifts during observation', async () => {
      const f = heldAzureSubjectFixture('reviewer');
      f.proof.mockImplementationOnce(async () => {
        f.db.prepare('DELETE FROM sandbox_compute_cost WHERE pod_id=?').run(f.pod().id);
        return { exact: [{ id: f.sandboxId, state: 'absent' }], inventory: [] };
      });
      expect((await f.observe()).resources).toEqual([]);
      expect(f.proof).toHaveBeenCalledOnce();
    });

    const sandboxId = '98569aa8-8588-4254-8cc4-fd91bed3bcc8';
    const scope = JSON.stringify(['endpoint', 'subscription', 'group', 'sandbox-group']);
    it('records fenced physical validation closure without changing the original result or custody', async () => {
      const f = sandboxValidationAbandonmentFixture();
      closes.push(() => {
        f.db.close();
      });
      const before = f.pod();
      const validationRows = f.db.prepare('SELECT * FROM validation_dispatch_results').all();
      f.db
        .prepare(
          'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
        )
        .run(
          JSON.stringify([f.cm.executionResourceScope, f.sandboxId]),
          f.sandboxId,
          before.id,
          '{}',
        );
      const proof = vi.fn<NonNullable<ContainerManager['observeSandboxDisposalSet']>>(async () => ({
        exact: [{ id: f.sandboxId, state: 'running' }],
        inventory: [],
      }));
      const service = createOperatorDisposal({
        pods: f.podRepo,
        sandbox: () => ({
          executionResourceScope: f.cm.executionResourceScope,
          observeSandboxDisposalSet: proof,
          observeSandboxDisposalAbsence: vi.fn(),
          listSandboxDisposalInventory: vi.fn(),
        }),
        isSandboxIdle: () => true,
      });
      const request = {
        requestKey: 'validation-abandon',
        expectedGeneration: before.lifecycleGeneration,
        intent: 'kill' as const,
      };
      service.submit(before.id, request, f.actor);
      const observe = () => service.observe(before.id, request.requestKey, f.actor);
      expect((await observe()).executionClosure).toBeUndefined();
      proof.mockResolvedValueOnce({
        exact: [{ id: f.sandboxId, state: 'absent' }],
        inventory: [{ id: f.sandboxId, owner: before.id, managedBy: 'autopod', state: 'Stopped' }],
      });
      expect((await observe()).executionClosure).toBeUndefined();
      proof.mockResolvedValue({
        exact: [{ id: f.sandboxId, state: 'absent' }],
        inventory: [],
      });
      const receipt = await observe();
      expect(receipt).toMatchObject({
        state: 'cleanup_pending',
        executionClosure: { proof: 'azure-sandboxes-absent', sandboxIds: [f.sandboxId] },
      });
      expect(await observe()).toEqual(receipt);
      expect(proof).toHaveBeenCalledTimes(3);
      expect(f.pod()).toEqual({ ...before, operatorDisposal: receipt });
      expect(f.db.prepare('SELECT * FROM validation_dispatch_results').all()).toEqual(
        validationRows,
      );
      expect(() => f.validations.assertTaskSettled(before.id)).toThrow('termination is unverified');
      expect(f.cm.kill).not.toHaveBeenCalled();
      expect(f.cm.start).not.toHaveBeenCalled();
    });
    async function azureFixture(hasContainer = false, recordedScope = scope) {
      const f = await fixture();
      f.db
        .prepare("UPDATE pods SET execution_target='sandbox',status=?,container_id=? WHERE id=?")
        .run(hasContainer ? 'running' : 'provisioning', hasContainer ? sandboxId : null, f.podId);
      f.db
        .prepare(
          'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence,settled) VALUES(?,?,?,?,1)',
        )
        .run(JSON.stringify([recordedScope, sandboxId]), sandboxId, f.podId, '{}');
      const backend = {
        executionResourceScope: scope,
        observeSandboxDisposalAbsence: vi.fn(async (_id: string) => true),
        listSandboxDisposalInventory: vi.fn(
          async (): Promise<Array<{ id: string; labels: Record<string, string> }>> => [],
        ),
      };
      const service = createOperatorDisposal({
        pods: f.pods,
        sandbox: () => backend,
        isSandboxIdle: () => true,
      });
      const receipt = service.submit(f.podId, f.request('delete'), actor);
      return {
        ...f,
        backend,
        service: { observe: (id: string, key: string) => service.observe(id, key, actor) },
        receipt,
      };
    }

    it.each([
      true,
      false,
    ])('records only execution closure (pod has current ID: %s)', async (hasId) => {
      const f = await azureFixture(hasId);
      f.db
        .prepare(`INSERT INTO provider_attempts(pod_id,ordinal,provider,runtime,model,
          profile_reference,profile_snapshot,started_at)
          VALUES (?,12,'fixture','codex','fixture-model','fixture','{}','2026-01-01')`)
        .run(f.podId);
      const attempts = f.db.prepare('SELECT * FROM provider_attempts').all();
      expect(f.backend.observeSandboxDisposalAbsence).not.toHaveBeenCalled();
      const receipt = await f.service.observe(f.podId, f.receipt.requestKey);
      expect(f.backend.observeSandboxDisposalAbsence).toHaveBeenCalledExactlyOnceWith(sandboxId);
      expect(receipt).toMatchObject({
        state: 'cleanup_pending',
        executionClosure: {
          proof: 'azure-sandboxes-absent',
          scope,
          sandboxIds: [sandboxId],
          observedBy: actor,
        },
      });
      expect(receipt.cleanupBlocker).toBeUndefined();
      const originalStatus = hasId ? 'running' : 'provisioning';
      expect(f.pods.getOrThrow(f.podId).status).toBe(originalStatus);
      expect(f.pods.getStats({ profileName: 'test-profile' })).toMatchObject({
        total: 1,
        executionClosed: 1,
        byStatus: { [originalStatus]: 0 },
      });
      expect(await readFile(path.join(f.worktree, 'README'), 'utf8')).toBe('unpublished fixture');
      expect(await f.service.observe(f.podId, f.receipt.requestKey)).toEqual(receipt);
      expect(f.backend.observeSandboxDisposalAbsence).toHaveBeenCalledTimes(1);
      expect(f.db.prepare('SELECT * FROM provider_attempts').all()).toEqual(attempts);
    });

    it('refuses a changed execution backend even when generation and pointers are unchanged', async () => {
      const f = await azureFixture(true);
      f.db.prepare("UPDATE pods SET execution_target='local' WHERE id=?").run(f.podId);
      const receipt = await f.service.observe(f.podId, f.receipt.requestKey);
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.diagnostics.join(' ')).toContain('Exact subject identity changed');
      expect(f.backend.observeSandboxDisposalAbsence).not.toHaveBeenCalled();
    });

    it('refuses to observe a provider attempt started after the disposal fence', async () => {
      const f = await azureFixture(true);
      // Exercise contradictory legacy history independently of the current admission constraint.
      f.db.exec('DROP INDEX provider_attempts_one_active_per_pod');
      f.db
        .prepare(`INSERT INTO provider_attempts(pod_id,ordinal,provider,runtime,model,
          profile_reference,profile_snapshot,started_at)
          VALUES (?,11,'fixture','codex','fixture-model','fixture','{}','2026-01-01'),
            (?,12,'fixture','codex','fixture-model','fixture','{}','2099-01-01')`)
        .run(f.podId, f.podId);
      const receipt = await f.service.observe(f.podId, f.receipt.requestKey);
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.diagnostics.at(-1)).toContain(
        'Provider attempt 12 postdates the disposal fence',
      );
      expect(f.backend.observeSandboxDisposalAbsence).not.toHaveBeenCalled();
    });

    it('never queries a different provider namespace', async () => {
      const f = await azureFixture(false, 'different namespace');
      const receipt = await f.service.observe(f.podId, f.receipt.requestKey);
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.diagnostics.join(' ')).toContain('no exact binding');
      expect(f.backend.observeSandboxDisposalAbsence).not.toHaveBeenCalled();
    });

    it('keeps pending if a create left no recorded resource ID', async () => {
      const f = await azureFixture();
      f.db.prepare('DELETE FROM sandbox_compute_cost WHERE pod_id=?').run(f.podId);
      const receipt = await f.service.observe(f.podId, f.receipt.requestKey);
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.diagnostics.join(' ')).toContain('allocation identity is missing');
    });

    it('keeps pending if a retained allocation still has no ID', async () => {
      const f = await azureFixture();
      f.db
        .prepare(
          "INSERT INTO managed_sandbox_allocations(pod_id,spec_digest,phase) VALUES (?,'fixture','creating')",
        )
        .run(f.podId);
      const receipt = await f.service.observe(f.podId, f.receipt.requestKey);
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.diagnostics.join(' ')).toContain('lacks independent identity evidence');
      expect(f.backend.observeSandboxDisposalAbsence).not.toHaveBeenCalled();
    });

    it('keeps pending if inventory fails or shows another sandbox for the pod', async () => {
      const f = await azureFixture();
      f.backend.listSandboxDisposalInventory.mockRejectedValueOnce(new Error('403'));
      expect(
        (await f.service.observe(f.podId, f.receipt.requestKey)).executionClosure,
      ).toBeUndefined();
      f.backend.listSandboxDisposalInventory.mockResolvedValueOnce([
        { id: 'alternate-sandbox', labels: { podId: f.podId } },
      ]);
      const receipt = await f.service.observe(f.podId, f.receipt.requestKey);
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.diagnostics.join(' ')).toContain('inventory still contains');
    });

    it('rechecks the recorded identity set after awaiting Azure', async () => {
      const f = await azureFixture();
      const other = '247597ca-17d2-4e21-80bf-a6cca35ea05f';
      f.backend.listSandboxDisposalInventory.mockImplementationOnce(async () => {
        f.db
          .prepare(
            'INSERT INTO sandbox_compute_cost(resource_key,sandbox_id,pod_id,evidence) VALUES(?,?,?,?)',
          )
          .run(JSON.stringify([scope, other]), other, f.podId, '{}');
        return [];
      });
      const receipt = await f.service.observe(f.podId, f.receipt.requestKey);
      expect(receipt.executionClosure).toBeUndefined();
      expect(receipt.diagnostics.join(' ')).toContain('identities changed');
    });
  });
  it('journals before effects, clears attention, fences late callbacks and preserves outcome/files for Kill', async () => {
    const f = await fixture();
    const s = f.service();
    expect(s.submit(f.podId, f.request(), actor).state).toBe('cleanup_pending');
    expect(f.stops()).toBe(0);
    expect(f.pods.list({ archive: 'exclude' })).toHaveLength(0);
    expect((await s.observe(f.podId, 'kill')).state).toBe('stopped');
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
    expect(await readFile(path.join(f.worktree, 'README'), 'utf8')).toBe('unpublished fixture');
    expect(f.pods.getOrThrow(f.podId).status).toBe('running');
    expect(() => assertSourceAvailable(f.db, f.podId)).toThrow(/disposal/);
    expect(() => assertSourceDeliveryAllowed(f.db, f.podId)).toThrow(/disposal/);
    expect(() => f.pods.update(f.podId, { status: 'validated' })).toThrow(/disposal/);
  });
  it('supports explicit Delete upgrade, lost removal reply and actual Git worktree removal without branch mutation', async () => {
    const f = await fixture();
    const s = f.service();
    s.submit(f.podId, f.request(), actor);
    await s.observe(f.podId, 'kill');
    f.loseRemove();
    s.submit(f.podId, f.request('delete'), actor);
    const result = await s.observe(f.podId, 'delete');
    expect(result.state, JSON.stringify(result)).toBe('discarded');
    expect(f.removes()).toBe(2);
    await expect(readFile(path.join(f.worktree, 'README'))).rejects.toThrow();
    expect(await fixtureGit(f.bare, 'show-ref', '--verify', 'refs/heads/' + f.podId)).toContain(
      f.podId,
    );
    expect(f.pods.operatorDisposals!.receipt(f.podId, 'kill')?.intent).toBe('kill');
  });
  it.each([
    'queued',
    'running',
    'complete',
    'killed',
    'failed',
    'review_required',
    'validating',
    'merge_pending',
  ])('accepts %s and persists fences after repository restart', async (status) => {
    const f = await fixture();
    f.db.prepare('UPDATE pods SET status=? WHERE id=?').run(status, f.podId);
    const s = f.service();
    s.submit(f.podId, f.request(), actor);
    await s.observe(f.podId, 'kill');
    const restarted = createPodRepository(f.db);
    expect(restarted.operatorDisposals!.receipt(f.podId)?.actor.userId).toBe(actor.userId);
    expect(() => restarted.assertRerunSourceAvailable(f.podId)).toThrow(/disposal/);
    expect(restarted.getOrThrow(f.podId).status).toBe(status);
  });
  it('refuses stale, missing exact subject, missing actor and unacknowledged Delete before journaling', async () => {
    const f = await fixture();
    const s = f.service();
    expect(() => s.submit(f.podId, { ...f.request(), expectedGeneration: 2 }, actor)).toThrow(
      /Stale/,
    );
    expect(() => s.submit('missing', f.request(), actor)).toThrow();
    expect(() => s.submit(f.podId, { ...f.request(), intent: 'delete' }, actor)).toThrow(
      /data loss/,
    );
    expect(() => s.submit(f.podId, f.request(), { type: 'human', userId: '' })).toThrow();
    expect(f.stops()).toBe(0);
    expect(f.pods.operatorDisposals!.receipt(f.podId)).toBeNull();
  });
  it('binds previewed Docker Kill to the container even when generation has not changed', async () => {
    const f = await fixture();
    const s = f.service();
    const request = { ...f.request(), expectedContainerId: f.guest.Id };
    const setContainer = f.db.prepare('UPDATE pods SET container_id=? WHERE id=?');
    setContainer.run('b'.repeat(64), f.podId);
    expect(() => s.submit(f.podId, request, actor)).toThrow(/previewed Docker container changed/);
    expect(() => s.submit(f.podId, { ...request, expectedContainerId: null }, actor)).toThrow(
      /previewed Docker container changed/,
    );
    expect(f.pods.operatorDisposals!.receipt(f.podId)).toBeNull();
    expect(f.stops()).toBe(0);
    setContainer.run(f.guest.Id, f.podId);
    s.submit(f.podId, request, actor);
    expect((await s.observe(f.podId, 'kill')).state).toBe('stopped');
    expect(f.stops()).toBe(1);
  });
  it('keeps lost stop pending without replay after restart or duplicate acceptance', async () => {
    const f = await fixture();
    f.loseStop();
    const s = f.service();
    s.submit(f.podId, f.request(), actor);
    expect((await s.observe(f.podId, 'kill')).state).toBe('cleanup_pending');
    const file = path.join(path.dirname(f.worktree), 'restart.db');
    await f.db.backup(file);
    const reopened = openTestDiskDatabase(file);
    closes.push(() => {
      if (reopened.open) reopened.close();
    });
    const restart = f.service(createPodRepository(reopened));
    restart.submit(f.podId, f.request(), actor);
    expect((await restart.observe(f.podId, 'kill')).state).toBe('cleanup_pending');
    expect(f.stops()).toBe(1);
    expect(() => s.submit(f.podId, f.request(), { type: 'human', userId: 'another' })).toThrow(
      /Idempotency/,
    );
  });
  it.each([
    'favourite-salmon',
    'statutory-tortoise',
  ])('accounts for generation-1 %s original worker on earlier Docker ID (#715)', async (podId) => {
    const f = await fixture(podId);
    const result = {
      overall: 'fail',
      infrastructureFailure: {
        code: 'EXEC_EXIT_UNVERIFIED',
        phase: 'test',
        retryable: false,
        message: 'ordinary Docker validation exit unknown',
      },
    };
    f.db
      .prepare("UPDATE pods SET status='review_required',last_validation_result=? WHERE id=?")
      .run(JSON.stringify(result), podId);
    // Validation-only retry stays on the same task/generation and reuses the checkout,
    // but its current worker container differs from the original coding worker below.
    f.db
      .prepare(`INSERT INTO task_retry_attempts(id,task_id,pod_id,execution_id,generation,stage,identity,binding_hash,admitted_at,not_before,started_at,ended_at,outcome)
      SELECT 'validation-only-retry',task_id,pod_id,execution_id,1,'validation','{}','fixture-binding','2026-01-02','2026-01-02','2026-01-02','2026-01-03','unknown' FROM task_executions WHERE pod_id=?`)
      .run(podId);
    f.db
      .prepare(
        'INSERT INTO task_agent_runs(id,pod_id,generation,cycle,binding,started_at,ended_at) VALUES (?,?,1,1,?,?,?)',
      )
      .run(
        'original-worker',
        podId,
        JSON.stringify({
          runtime: 'codex',
          resource: { executionTarget: 'local', containerId: 'c'.repeat(64) },
        }),
        '2026-01-01',
        '2026-01-02',
      );
    expect(
      f.db.prepare('SELECT 1 FROM validation_dispatches WHERE pod_id=?').get(podId),
    ).toBeUndefined();
    const s = f.service();
    s.submit(podId, f.request('delete'), actor);
    expect((await s.observe(podId, 'delete')).state).toBe('cleanup_pending');
    expect(f.pods.list({ archive: 'exclude' })).toHaveLength(0);
    // Independently owned replacement is stopped; predecessor closure is still unknown.
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
    expect(f.pods.getOrThrow(podId).lastValidationResult).toEqual(result);
  });
  it('accepts unsupported Sandbox but never reports physical completion', async () => {
    const f = await fixture();
    f.db.prepare("UPDATE pods SET execution_target='sandbox' WHERE id=?").run(f.podId);
    const s = f.service();
    s.submit(f.podId, f.request('delete'), actor);
    expect((await s.observe(f.podId, 'delete')).state).toBe('cleanup_pending');
    expect(f.stops()).toBe(0);
  });
  it('stops exact owned execution without branch/worktree evidence and keeps discard pending', async () => {
    const f = await fixture();
    f.addPredecessor();
    f.db.prepare("UPDATE pods SET worktree_path=NULL,branch='' WHERE id=?").run(f.podId);
    const s = f.service();
    s.submit(f.podId, f.request('delete'), actor);
    const r = await s.observe(f.podId, 'delete');
    expect(r.state).toBe('cleanup_pending');
    expect(f.stops()).toBe(2);
    expect(f.removes()).toBe(0);
    expect(r.resources?.some((t) => t.observedStopped)).toBe(true);
  });
  it('stops owned execution during an unconfirmed publication without replaying or discarding it', async () => {
    const f = await fixture();
    f.addPredecessor();
    f.db
      .prepare(`INSERT INTO source_publication_intents(id,identity,pod_id,task_id,generation,source_identity,admitted_at)
      SELECT 'publication','publication-identity',pod_id,task_id,1,'{}','2026-01-01' FROM task_executions WHERE pod_id=?`)
      .run(f.podId);
    const s = f.service();
    s.submit(f.podId, f.request('delete'), actor);
    const r = await s.observe(f.podId, 'delete');
    expect(r.state).toBe('cleanup_pending');
    expect(f.stops()).toBe(2);
    expect(f.removes()).toBe(0);
    expect(f.db.prepare('SELECT 1 FROM source_publication_receipts').get()).toBeUndefined();
    expect(r.diagnostics.join(' ')).toMatch(/publication/);
    const predecessor = 'c'.repeat(64);
    const original = f.db
      .prepare('SELECT binding FROM task_agent_runs WHERE id=?')
      .get('original-worker') as { binding: string };
    f.db
      .prepare(`INSERT INTO stalled_worker_recoveries
        (request_key,pod_id,task_id,container_id,request_hash,binding,receipt,archive_path,original_evidence)
        SELECT 'recovery',pod_id,task_id,?,'fixture',?,?,'/fixture/archive','{}'
        FROM task_executions WHERE pod_id=?`)
      .run(
        predecessor,
        JSON.stringify({
          run: { id: 'original-worker', podId: f.podId, generation: 1, binding: original.binding },
          resourceKey: JSON.stringify(['docker', 'fixture-engine', predecessor]),
        }),
        JSON.stringify({ state: 'settled', settledAt: '2026-01-03T00:00:00Z' }),
        f.podId,
      );
    const recoveryRows = f.db.prepare('SELECT * FROM stalled_worker_recoveries').all();
    const [closed, concurrent] = await Promise.all([
      s.observeExecution(f.podId, 'delete', actor),
      f.service().observeExecution(f.podId, 'delete', actor),
    ]);
    expect(closed).toMatchObject({
      state: 'cleanup_pending',
      dockerExecutionClosure: {
        proof: 'docker-containers-stopped',
        engineId: 'fixture-engine',
        containerIds: [f.guest.Id, 'c'.repeat(64)],
        observedBy: actor,
      },
    });
    expect(await s.observeExecution(f.podId, 'delete', actor)).toEqual(closed);
    expect(concurrent).toEqual(closed);
    expect(
      f.db
        .prepare(
          "SELECT count(*) AS count FROM operator_disposal_events WHERE kind='docker-execution-closed'",
        )
        .get(),
    ).toEqual({ count: 1 });
    expect(f.stops()).toBe(2);
    expect(f.removes()).toBe(0);
    expect(f.db.prepare('SELECT * FROM stalled_worker_recoveries').all()).toEqual(recoveryRows);
    expect(await readFile(path.join(f.worktree, 'README'), 'utf8')).toBe('unpublished fixture');
  });
  it('observes a pending Docker stop without sending another stop', async () => {
    const f = await fixture();
    f.loseStop();
    const s = f.service();
    s.submit(f.podId, f.request(), actor);
    await s.observe(f.podId, 'kill');
    const pending = await s.observeExecution(f.podId, 'kill', actor);
    expect(pending.dockerExecutionClosure).toBeUndefined();
    expect(pending.diagnostics.at(-1)).toContain('Docker exact stop');
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
  });
  it('resumes only authenticated Docker verification of an uncertain stop after a crash', async () => {
    const f = await fixture();
    f.loseStop();
    const s = f.service();
    s.submit(f.podId, f.request(), actor);
    await s.observe(f.podId, 'kill');
    const disk = path.join(path.dirname(f.worktree), 'interrupted.db');
    const event = vi.fn(async () => {
      await f.db.backup(disk);
      throw new Error('injected loss');
    });
    await f
      .service(f.pods, { ...f.docker, observeOwnedStops: event })
      .observeExecution(f.podId, 'kill', actor);
    expect(event).toHaveBeenCalledOnce();
    const db = openTestDiskDatabase(disk);
    closes.push(() => db.close());
    const pods = createPodRepository(db);
    const sequence = (
      db
        .prepare(
          "SELECT sequence FROM operator_disposal_events WHERE kind='verification-requested-v1'",
        )
        .get() as { sequence: number }
    ).sequence;
    // Outcome becomes independently observable after power loss. Recovery cannot stop or remove it.
    Object.assign(f.guest.State, { Running: false, Status: 'exited', Pid: 0 });
    const recovered = f.service(pods);
    await recovered.resumeInterruptedDisposalVerifications();
    await f.service(pods).resumeInterruptedDisposalVerifications();
    expect(pods.operatorDisposals!.receipt(f.podId, 'kill')).toMatchObject({
      state: 'cleanup_pending',
      actor,
      dockerExecutionClosure: {
        proof: 'docker-containers-stopped',
        engineId: 'fixture-engine',
        containerIds: [f.guest.Id],
        observedBy: { type: 'daemon-recovery', authoritySequence: sequence },
      },
    });
    expect(
      db
        .prepare(
          "SELECT count(*) AS count FROM operator_disposal_events WHERE kind='docker-execution-closed'",
        )
        .get(),
    ).toEqual({ count: 1 });
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
    expect(pods.getOrThrow(f.podId).status).toBe('running');
  });

  it('never replays an uncertain Kill stop when explicitly upgrading to Delete', async () => {
    const f = await fixture();
    f.loseStop();
    const s = f.service();
    s.submit(f.podId, f.request(), actor);
    await s.observe(f.podId, 'kill');
    s.submit(f.podId, f.request('delete'), actor);
    expect((await s.observe(f.podId, 'delete')).state).toBe('cleanup_pending');
    expect(f.stops()).toBe(1);
    expect(f.removes()).toBe(0);
  });
  it('fences a previously admitted validation retry before its next start', async () => {
    const f = await fixture();
    const admission = f.pods.taskRetries!.admit(
      f.podId,
      1,
      {
        source: 'a'.repeat(64),
        contract: 'b'.repeat(64),
        commands: 'c'.repeat(64),
        environment: null,
        implementation: null,
      },
      'd'.repeat(64),
      [],
    );
    const s = f.service();
    s.submit(f.podId, f.request(), actor);
    await s.observe(f.podId, 'kill');
    expect(() => f.pods.taskRetries!.start(admission.id)).toThrow(/disposal/);
  });
  it('accepts an archived record independently of visibility and keeps both histories', async () => {
    const f = await fixture();
    f.db.prepare("UPDATE pods SET status='failed' WHERE id=?").run(f.podId);
    f.pods.fleetArchives!.archive(f.podId, actor.userId, 'Archived fixture before disposal');
    const s = f.service();
    s.submit(f.podId, f.request(), actor);
    await s.observe(f.podId, 'kill');
    expect(f.pods.getOrThrow(f.podId).fleetArchivedAt).toBeTruthy();
    expect(f.pods.getOrThrow(f.podId).operatorDisposal?.intent).toBe('kill');
    expect(() => f.pods.delete(f.podId)).toThrow(/disposal/);
  });
  it('refuses effects on foreign live identity while retaining intent', async () => {
    const f = await fixture();
    f.guest.Config.Env = ['POD_ID=foreign'];
    const s = f.service();
    s.submit(f.podId, f.request('delete'), actor);
    expect((await s.observe(f.podId, 'delete')).state).toBe('cleanup_pending');
    expect(f.removes()).toBe(0);
    expect(f.stops()).toBe(0);
  });
  it('disposes an owned replacement only after positively accounting for its present predecessor', async () => {
    const f = await fixture();
    f.addPredecessor();
    const s = f.service();
    s.submit(f.podId, f.request('delete'), actor);
    const result = await s.observe(f.podId, 'delete');
    expect(result.state, JSON.stringify(result)).toBe('discarded');
    expect(f.stops()).toBe(2);
    expect(f.removes()).toBe(3);
  });
  it('retains a partial discard and never repeats an uncertain removal', async () => {
    const f = await fixture();
    f.blockRemove();
    const s = f.service();
    s.submit(f.podId, f.request('delete'), actor);
    expect((await s.observe(f.podId, 'delete')).state).toBe('cleanup_pending');
    expect((await f.service().observe(f.podId, 'delete')).state).toBe('cleanup_pending');
    expect(f.removes()).toBe(1);
    expect(await readFile(path.join(f.worktree, 'README'), 'utf8')).toBe('unpublished fixture');
  });
  it('reconciles a removed guest across restart using its journaled Engine identity without replay', async () => {
    const f = await fixture();
    f.blockNetworkRemove();
    const s = f.service();
    s.submit(f.podId, f.request('delete'), actor);
    expect((await s.observe(f.podId, 'delete')).state).toBe('cleanup_pending');
    expect((await f.service().observe(f.podId, 'delete')).state).toBe('cleanup_pending');
    expect(f.removes()).toBe(2);
    f.setGenericContainerNotFound(true);
    const refused = await f.service().observeExecution(f.podId, 'delete', actor);
    expect(refused.dockerExecutionClosure).toBeUndefined();
    expect(refused.diagnostics.at(-1)).toContain('Docker exact absence is unverified');
    f.setGenericContainerNotFound(false);
    const observed = await f.service().observeExecution(f.podId, 'delete', actor);
    expect(observed).toMatchObject({
      state: 'cleanup_pending',
      dockerExecutionClosure: { containerIds: [f.guest.Id], engineId: 'fixture-engine' },
    });
    expect(f.removes()).toBe(2);
    f.confirmNetworkAbsent();
    const r = await f.service().observe(f.podId, 'delete');
    expect(r.state, JSON.stringify(r)).toBe('discarded');
    expect(f.removes()).toBe(2);
  });
});
