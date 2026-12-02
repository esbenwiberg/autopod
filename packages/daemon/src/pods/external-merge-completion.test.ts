import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { createDeliveryFixture, pendingStatus } from '../test-utils/delivery-helpers.js';
import { fixtureGit } from '../test-utils/retained-cleanup-fixture.js';
import { gitWorktreeIdentity } from '../worktrees/allocation-identity.js';
import { reconcileMerge } from '../worktrees/durable-merge.js';
import { createDurablePrManagerFactory } from '../worktrees/durable-pr-manager.js';
import { LocalWorktreeManager } from '../worktrees/local-worktree-manager.js';
import { createDeliveryDisposition } from './delivery-disposition.js';
import { createDeliveryLedger } from './delivery-ledger.js';
import { createOperatorDisposal } from './operator-disposal.js';
import { createResourceCleanup } from './resource-cleanup.js';
import { assertFinalizationPathAvailable } from './retained-finalization-repository.js';
import { createSandboxComputeCost } from './sandbox-compute-cost.js';
import { SandboxOrphanReaper } from './sandbox-orphan-reaper.js';
import { SandboxTerminalReaper } from './sandbox-terminal-reaper.js';

async function fixture(setup?: (f: ReturnType<typeof createDeliveryFixture>) => Promise<void>) {
  const f = createDeliveryFixture(true);
  f.prCaptured.prManagerFactory.mockImplementation((profile) =>
    createDurablePrManagerFactory(createDeliveryLedger(f.db), () => f.provider)(profile),
  );
  await setup?.(f);
  const original = await f.planMerge();
  const status = pendingStatus({
    merged: true,
    open: false,
    headSha: 'c'.repeat(40),
    sourceTarget: original.entry.request.config.expectedTarget,
  });
  const proof = {
    publishedHeadSha: original.publication.commitSha,
    mergedHeadSha: 'c'.repeat(40),
    target: original.entry.request.config.expectedTarget,
    observedAt: new Date().toISOString(),
  };
  f.provider.getPrStatus.mockResolvedValue(status);
  f.provider.verifyMergedSourceAncestry.mockResolvedValue(proof);
  return { f, original, status, proof };
}

describe('completion after a human extends and merges a published PR', () => {
  it('completes a merged descendant even with a missing checkout, without rewriting publication or claiming our merge succeeded', async () => {
    const { f, original, proof } = await fixture(async (f) => {
      const root = await realpath(f.directory);
      const worktreePath = path.join(root, 'bound-checkout');
      const seed = path.join(root, 'seed');
      const bare = path.join(root, 'fixture.git');
      await mkdir(seed);
      await fixtureGit(seed, 'init', '-b', 'main');
      await writeFile(path.join(seed, 'README'), 'fixture');
      await fixtureGit(seed, 'add', 'README');
      await fixtureGit(seed, 'commit', '-m', 'fixture');
      await fixtureGit(f.directory, 'clone', '--bare', '--no-local', seed, bare);
      await fixtureGit(bare, 'worktree', 'add', '-b', 'branch', worktreePath, 'main');
      await fixtureGit(
        bare,
        'worktree',
        'add',
        '-b',
        'unrelated',
        path.join(root, 'unrelated'),
        'main',
      );
      f.podRepo.update('prepare', { containerId: null });
      f.podRepo.update('prepare', { executionTarget: 'sandbox', worktreePath });
      f.podRepo.update('prepare', {
        containerId: 'container-123',
        profileSnapshot: {
          ...f.deps.profileStore.get('test-profile'),
          repoUrl: 'https://github.com/org/repo',
          prProvider: 'github',
        },
      });
      const registered = await gitWorktreeIdentity(worktreePath, 'shared-cache', bare, 'branch');
      f.podRepo.retainedAllocations
        ?.scope('prepare')
        ?.begin('original-worktree', worktreePath)
        .owned(registered);
    });
    const checkout = f.pod().worktreePath!;
    await rm(checkout, { recursive: true });
    const local = new LocalWorktreeManager({
      logger: f.deps.logger,
      assertPathMutable: (p) => assertFinalizationPathAvailable(f.db, p),
    });
    f.worktreeManager.inspectSource = local.inspectSource.bind(local);
    const meter = {
      resourceKey: JSON.stringify(['fixture-sandbox-scope', 'container-123']),
      sandboxId: 'container-123',
      podId: 'prepare',
      state: 'running' as const,
      region: 'northeurope',
      cpu: 1,
      gib: 2,
      at: Date.now() - 15_000,
    };
    createSandboxComputeCost(f.db).observe(meter);
    f.polling().startMergePolling('prepare');
    await vi.waitFor(() => expect(f.pod().status).toBe('complete'));
    expect(f.pollingCaptured.maybeTriggerDependents).toHaveBeenCalledOnce();
    expect(f.pollingCaptured.cleanupContainer).not.toHaveBeenCalled();
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    expect(f.worktreeManager.rebaseOntoBase).not.toHaveBeenCalled();
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM merge_attempts').get()).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM merge_observations').get()).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM merge_disposition_observations').get()).toEqual({
      n: 0,
    });
    const observed = f.db
      .prepare('SELECT ancestry, result FROM merge_external_observations WHERE intent_id = ?')
      .get(original.entry.id) as { ancestry: string; result: string };
    expect(JSON.parse(observed.ancestry)).toEqual(proof);
    expect(JSON.parse(observed.result).source.headSha).toBe(proof.mergedHeadSha);
    const receipt = f.podRepo.sourcePublications?.get(original.publication.publicationId);
    expect(receipt?.receipt?.commitSha).toBe(original.publication.commitSha);
    expect(f.podRepo.taskExecutions?.snapshot('prepare').merge).toMatchObject({
      mergedPrCount: 1,
      unresolvedPrCount: 0,
      requestCount: 0,
      mergedWithoutRecordedRequestCount: 1,
    });
    f.polling().stopMergePolling('prepare');
    const { next, captured, poll } = f.reopenPolling();
    poll.resumeMergePolling();
    expect(f.provider.getPrStatus).toHaveBeenCalledOnce();
    expect(captured.maybeTriggerDependents).toHaveBeenCalledOnce();
    const pod = next.pods.getOrThrow('prepare');
    const holds = next.pods.deliveryCleanupHolds!.list(pod.id);
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({
      intent_id: original.entry.id,
      publication_id: original.publication.publicationId,
      container_id: 'container-123',
      execution_namespace: 'fixture-sandbox-scope',
      worktree_path: checkout,
    });
    expect(JSON.parse(holds[0]!.diagnostic)).toMatchObject({
      code: 'cwd_missing_at_probe',
      phase: 'post_merge_cleanup',
      step: 'branch',
      cwd: 'missing',
      git: 'control_spawn_ok',
      syscall: 'spawn',
    });
    const disposition = createDeliveryDisposition(f.db, next.pods);
    const actor = {
      oid: pod.userId,
      iss: 'fixture',
      aud: 'fixture',
      roles: ['operator'] as Array<'operator'>,
      operatorPrincipal: 'delegated-user' as const,
      preferred_username: 'fixture',
      name: 'Fixture',
      exp: 0,
      iat: 0,
    };
    const projection = disposition.read('prepare', actor);
    expect(projection.execution.status).toBe('complete');
    expect(projection.delivery).toEqual([
      expect.objectContaining({
        kind: 'provider_merged',
        relation: 'includes_source',
        scope: 'published_source',
        mergedHeadSha: proof.mergedHeadSha,
        headSha: proof.publishedHeadSha,
        operationId: original.entry.id,
      }),
    ]);
    expect(projection.custody).toMatchObject({
      costs: 'may_continue',
      disposition: 'held',
      records: [
        {
          diagnostic: 'cwd_missing_at_probe',
          resources: [
            { kind: 'sandbox', disposition: 'held', presence: 'unverified' },
            { kind: 'worktree', disposition: 'held', presence: 'unverified' },
          ],
        },
      ],
    });
    expect(JSON.stringify(projection)).not.toContain(checkout);
    expect(JSON.stringify(projection)).not.toContain('container-123');
    expect(next.pods.externalDeliveries?.get(pod.id)).toBeNull();
    expect(JSON.parse(holds[0]!.registered_paths ?? '[]')).toEqual(
      expect.arrayContaining([expect.stringContaining('/fixture.git')]),
    );
    expect(() =>
      assertFinalizationPathAvailable(f.db, path.join(f.directory, 'fixture.git')),
    ).toThrow('Delivery cleanup is held');
    expect(projection.associationBinding).toBeTruthy();
    const report = disposition.report(pod.id, actor, {
      requestKey: randomUUID(),
      expectedGeneration: pod.lifecycleGeneration,
      expectedBinding: projection.associationBinding!,
      prUrl: pod.prUrl!,
      relation: 'independent_reimplementation',
      reason: 'Uncorroborated conflicting human association',
    });
    const conflict = disposition.read(pod.id, actor);
    expect(conflict.delivery).toEqual([...projection.delivery, report]);
    expect(conflict.deliveryReconciliationRequired).toBe(true);
    expect(conflict.custody).toEqual(projection.custody);
    await expect(local.cleanup(checkout)).rejects.toMatchObject({ code: 'DELIVERY_CLEANUP_HELD' });
    // Cleanup of an unrelated checkout should work, but repo-wide prune must
    // not remove the now-missing held checkout's Git registration.
    await local.cleanup(path.join(f.directory, 'unrelated'));
    const afterPrune = await fixtureGit(
      path.join(f.directory, 'fixture.git'),
      'worktree',
      'list',
      '--porcelain',
    );
    expect(afterPrune).toContain('/bound-checkout');
    expect(afterPrune).not.toContain('/unrelated');
    expect(() => assertFinalizationPathAvailable(f.db, f.directory)).toThrow(
      'Delivery cleanup is held',
    );
    expect(() => next.pods.delete(pod.id)).toThrow('Delivery cleanup is held');
    expect(() =>
      createOperatorDisposal({ pods: next.pods }).submit(
        pod.id,
        {
          intent: 'delete',
          requestKey: 'fixture-disposal',
          expectedGeneration: pod.lifecycleGeneration,
          acknowledgeDataLoss: true,
        },
        { type: 'human', userId: pod.userId },
      ),
    ).toThrow('Delivery cleanup is held');
    const cleanup = createResourceCleanup(
      {},
      {
        podRepo: next.pods,
        logger: f.deps.logger,
        ownsLifecycle: () => false,
        stopSandboxPreviewProxy: vi.fn(async () => {}),
        stopHaproxyDenyReceiver: vi.fn(async () => {}),
        containerManagerFactory: f.deps.containerManagerFactory,
        forgetMaxCredentialLineage: vi.fn(),
      },
    );
    await expect(
      cleanup.cleanupContainer({ ...pod, id: 'foreign-pod' }, 'alias cleanup', 'stop'),
    ).rejects.toMatchObject({ code: 'DELIVERY_CLEANUP_HELD' });
    const kill = vi.fn(async () => {});
    const manager = {
      kill,
      listSandboxes: async () =>
        ['container-123', 'unrelated-old'].map((id) => ({
          id,
          labels: { managedBy: 'autopod' },
          createdAt: '2021-01-01T00:00:00Z',
        })),
    } as unknown as SandboxContainerManager;
    const deps = { podRepo: next.pods, logger: f.deps.logger, sandboxContainerManager: manager };
    await new SandboxTerminalReaper(deps).runSweep();
    expect(kill).not.toHaveBeenCalled();
    next.pods.update(pod.id, { containerId: null, worktreePath: null });
    await new SandboxOrphanReaper(deps).runSweep();
    expect(kill.mock.calls).toEqual([['unrelated-old']]);
    const costs = createSandboxComputeCost(f.db);
    expect(costs.last(meter.resourceKey)).toEqual(meter);
    costs.observe({ ...meter, at: meter.at + 15_000 });
    expect(costs.get(pod.id).estimateUsd).toBeGreaterThan(0);
    expect(costs.tracked().map((o) => o.resourceKey)).toContain(meter.resourceKey);
    expect(f.db.pragma('foreign_key_check')).toEqual([]);
  });

  it('replays durable external evidence after restart without another ancestry lookup', async () => {
    vi.useFakeTimers();
    const { f, original, status, proof } = await fixture();
    const journal = f.podRepo.mergeJournal;
    if (!journal) throw new Error('Missing journal');
    const result = await reconcileMerge(journal, f.pod(), original.entry, f.provider, status);
    expect(result.source?.headSha).toBe(proof.mergedHeadSha);
    expect(journal.find(f.pod())?.request.config.expectedHeadSha).toBe(
      original.publication.commitSha,
    );
    const restart = f.reopenPolling();
    restart.poll.resumeMergePolling();
    await vi.advanceTimersByTimeAsync(0);
    expect(restart.next.pods.getOrThrow('prepare').status).toBe('complete');
    expect(f.provider.verifyMergedSourceAncestry).toHaveBeenCalledOnce();
    expect(restart.captured.cleanupContainer).toHaveBeenCalledOnce();
    expect(f.db.pragma('foreign_key_check')).toEqual([]);
  });

  it.each([
    'no proof',
    'wrong ancestor',
    'wrong descendant',
    'wrong target',
    'different repository',
    'lookup error',
    'open PR',
  ] as const)('does not complete or mutate the PR for %s', async (failure) => {
    vi.useFakeTimers();
    const { f, status, proof } = await fixture();
    if (failure === 'no proof') f.provider.verifyMergedSourceAncestry.mockResolvedValue(null);
    if (failure === 'wrong ancestor')
      f.provider.verifyMergedSourceAncestry.mockResolvedValue({
        ...proof,
        publishedHeadSha: 'e'.repeat(40),
      });
    if (failure === 'wrong descendant')
      f.provider.verifyMergedSourceAncestry.mockResolvedValue({
        ...proof,
        mergedHeadSha: 'e'.repeat(40),
      });
    if (failure === 'wrong target')
      f.provider.verifyMergedSourceAncestry.mockResolvedValue({
        ...proof,
        target: { ...proof.target, baseBranch: 'other' },
      });
    if (failure === 'different repository')
      f.provider.getPrStatus.mockResolvedValue({
        ...status,
        sourceTarget: { ...proof.target, repository: 'https://github.com/org/other' },
      });
    if (failure === 'lookup error')
      f.provider.verifyMergedSourceAncestry.mockRejectedValue(new Error('provider unavailable'));
    if (failure === 'open PR')
      f.provider.getPrStatus.mockResolvedValue({ ...status, merged: false, open: true });
    f.polling().startMergePolling('prepare');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.pod().status).toBe('merge_pending');
    expect(f.pollingCaptured.cleanupContainer).not.toHaveBeenCalled();
    expect(f.pollingCaptured.maybeTriggerDependents).not.toHaveBeenCalled();
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM merge_external_observations').get()).toEqual({
      n: 0,
    });
    if (failure === 'open PR' || failure === 'different repository')
      expect(f.provider.verifyMergedSourceAncestry).not.toHaveBeenCalled();
  });

  it('fences completion if the lifecycle changes during ancestry lookup', async () => {
    vi.useFakeTimers();
    const { f, proof } = await fixture();
    f.provider.verifyMergedSourceAncestry.mockImplementationOnce(async () => {
      f.podRepo.incrementLifecycleGeneration('prepare');
      return proof;
    });
    f.polling().startMergePolling('prepare');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.pod().status).toBe('merge_pending');
    expect(f.pollingCaptured.cleanupContainer).not.toHaveBeenCalled();
    expect(f.pollingCaptured.maybeTriggerDependents).not.toHaveBeenCalled();
  });
});
