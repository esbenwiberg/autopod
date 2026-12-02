import {
  AutopodError,
  type OperatorActor,
  type OperatorDisposalReceipt,
  type OperatorDisposalRequest,
} from '@autopod/shared';
import type { RetainedCleanupDocker } from '../containers/retained-cleanup-docker.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { gitWorktreeIdentity } from '../worktrees/allocation-identity.js';
import {
  createRetainedCleanupHost,
  qualifyRetainedGit,
  type RetainedCleanupHost,
} from '../worktrees/retained-cleanup-host.js';
import type { EventBus } from './event-bus.js';
import { createAzureSandboxKill } from './operator-disposal-azure.js';
import type { PodRepository } from './pod-repository.js';
import { overlaps, type Target } from './retained-cleanup-repository.js';

/** Intent admission never depends on physical cleanup eligibility. No PodStatus is rewritten. */
export function createOperatorDisposal(deps: {
  pods: PodRepository;
  docker?: RetainedCleanupDocker;
  sandbox?: () => Pick<
    ContainerManager,
    | 'executionResourceScope'
    | 'observeSandboxDisposalAbsence'
    | 'listSandboxDisposalInventory'
    | 'observeSandboxDisposalSet'
    | 'dispatchSandboxDisposalDelete'
  >;
  isSandboxIdle?: (id: string) => boolean;
  areSandboxControlsIdle?: (id: string) => boolean;
  activeSandboxWorker?: (id: string) => { id: string; providerOrdinal?: number } | null | undefined;
  isGoal?: (id: string) => boolean;
  host?: RetainedCleanupHost;
  eventBus?: EventBus;
}) {
  const { pods, docker } = deps;
  const store = pods.operatorDisposals!;
  const azure = createAzureSandboxKill(deps);
  const host = deps.host ?? createRetainedCleanupHost();
  const flights = new Map<string, Promise<OperatorDisposalReceipt>>();
  function pending(message: string): never {
    throw new AutopodError(message, 'DISPOSAL_CLEANUP_PENDING', 409);
  }
  async function observeSandboxExecution(
    receipt: OperatorDisposalReceipt,
    guard: () => void,
    actor?: OperatorActor,
  ): Promise<void> {
    const { podId: id, requestKey: key } = receipt;
    if (actor?.type !== 'human' || !actor.userId.trim())
      return pending('An authenticated operator must observe Azure disposal.');
    const observedBy = { type: 'human', userId: actor.userId } as const;
    const manager = deps.sandbox?.();
    const scope = manager?.executionResourceScope;
    const inventory = manager?.listSandboxDisposalInventory?.bind(manager);
    const observeAbsence = manager?.observeSandboxDisposalAbsence?.bind(manager);
    if (!scope || !manager || !inventory || !observeAbsence || !pods.atomically)
      return pending('Exact Azure inventory or durable observation is unavailable.');

    const inspect = () => {
      guard();
      if (manager.executionResourceScope !== scope || !deps.isSandboxIdle?.(id))
        pending('Azure scope changed or a control operation remains active.');
      const pod = pods.getOrThrow(id);
      if (
        pod.executionTarget !== 'sandbox' ||
        pod.linkedPodId ||
        pod.fixPodId ||
        pod.recoveryWorktreePath ||
        Object.keys(pod.sidecarContainerIds ?? {}).length ||
        pods.sourceAdoptions?.taskPodIds(id).some((member) => member !== id) ||
        pods.retainedCheckpoints?.latest(id) ||
        pods.approvalRewrites?.has(id)
      )
        pending('Additional execution or recovery custody requires its own reconciliation.');
      pods.assertFailureCloseoutSettled(id);
      pods.taskExecutions?.assertCanDelete(id);
      pods.validationExecutions?.assertTaskSettled(id);
      pods.sandboxWakeups?.assertPodReleasable(id);
      const { observed, claims } = store.sandboxCandidates(id);
      if (!observed.length || observed.length > 32 || claims.length > 32)
        pending('Recorded Azure allocation identity is missing or exceeds the observation limit.');
      const ids = new Set<string>();
      for (const candidate of observed) {
        if (
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(candidate.id) ||
          candidate.resourceKey !== JSON.stringify([scope, candidate.id])
        )
          pending('A recorded sandbox has no exact binding to the configured Azure group.');
        store.assertSandboxUnshared(id, candidate.id);
        ids.add(candidate.id);
      }
      if (claims.some((candidate) => !candidate || !ids.has(candidate)))
        pending('A recorded Azure allocation or execution lacks independent identity evidence.');
      return [...ids].sort();
    };
    const ids = inspect();
    // A GET on each exact ID provides absence evidence. The complete group list
    // also checks for label-owned allocations that never reached the pod row.
    const probes = async () => {
      const absent = await Promise.all(ids.map((sandboxId) => observeAbsence(sandboxId)));
      if (absent.some((observed) => !observed))
        pending('At least one recorded sandbox still exists or Azure could not confirm absence.');
      const listed = await inventory();
      if (
        listed.some(
          (entry) =>
            ids.includes(entry.id) ||
            entry.labels.podId === id ||
            (entry.labels.managedBy === 'autopod' && !entry.labels.podId),
        )
      )
        pending('The Azure inventory still contains a matching or unattributed Autopod sandbox.');
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        probes(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Azure inventory observation timed out')),
            15_000,
          );
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    pods.atomically(() => {
      if (JSON.stringify(inspect()) !== JSON.stringify(ids))
        pending('Recorded Azure allocation identities changed during observation.');
      store.event(id, key, 'sandbox-execution-closed', {
        proof: 'azure-sandboxes-absent',
        observedAt: new Date().toISOString(),
        observedBy,
        scope,
        sandboxIds: ids,
      } satisfies NonNullable<OperatorDisposalReceipt['executionClosure']>);
    });
  }

  async function reconcile(
    id: string,
    key: string,
    actor?: OperatorActor,
  ): Promise<OperatorDisposalReceipt> {
    const receipt = store.receipt(id, key) ?? pending('No disposal receipt exists.');
    if (receipt.state !== 'cleanup_pending' || receipt.executionClosure) return receipt;
    if (receipt.cleanupBlocker === 'sandbox_unsupported' && !deps.sandbox) return receipt;
    const subject = store.subject(id, key);
    const guard = () => {
      pods.deliveryCleanupHolds?.assertPodAvailable(id);
      if (subject.container_id)
        pods.deliveryCleanupHolds?.assertResourceAvailable(
          subject.container_id,
          subject.execution_target,
        );
      if (subject.worktree_path)
        pods.deliveryCleanupHolds?.assertPathAvailable(subject.worktree_path);
      if (store.receipt(id)?.requestKey !== key)
        pending('A later explicit disposition supersedes this cleanup attempt.');
      const p = pods.getOrThrow(id);
      if (
        p.lifecycleGeneration !== receipt.generation ||
        p.executionTarget !== subject.execution_target ||
        p.containerId !== subject.container_id ||
        p.worktreePath !== subject.worktree_path
      )
        pending('Exact subject identity changed; no replacement target is inferred.');
    };
    try {
      guard();
      const p = pods.getOrThrow(id);
      if (p.executionTarget === 'sandbox') {
        await observeSandboxExecution(receipt, guard, actor);
        deps.eventBus?.emit({
          type: 'pod.disposal_changed',
          podId: id,
          timestamp: new Date().toISOString(),
        });
        return store.receipt(id, key) ?? pending('Disposal receipt disappeared after observation.');
      }
      if (
        !docker ||
        !pods.retainedCleanup ||
        !pods.retainedFinalizations ||
        p.executionTarget !== 'local'
      )
        pending(
          'Backend lacks independently verified exact cleanup support. Intent is durable; cleanup remains pending.',
        );
      const history = pods.retainedCleanup.heldHistory(id);
      const context = pods.retainedCleanup.context(id);
      // Stop independently of publication, source preservation and discard eligibility.
      // Missing evidence for other resources leaves the overall receipt pending.
      const stopIds = new Set<string>(p.containerId ? [p.containerId] : []);
      for (const cid of pods.retainedFinalizations.historicalClaims(id).resources) stopIds.add(cid);
      for (const worker of history.workers) {
        try {
          const b = JSON.parse(worker.binding);
          if (b.resource?.executionTarget === 'local' && typeof b.resource.containerId === 'string')
            stopIds.add(b.resource.containerId);
        } catch {
          /* Malformed evidence cannot authorize an effect; full closure remains pending below. */
        }
      }
      for (const dispatch of history.dispatches) {
        try {
          const b = JSON.parse(dispatch.binding);
          if (b.executionTarget === 'local' && typeof b.containerId === 'string')
            stopIds.add(b.containerId);
        } catch {
          /* Full inventory qualification below still fails closed. */
        }
      }
      let unconfirmedStop = false;
      for (const cid of stopIds) {
        const stopGuard = () => {
          guard();
          store.assertStopUnshared(id, cid);
          pods.validationExecutions!.assertResourceUnshared(id, cid);
          pods.rewriteAbandonments!.assertUnshared(id, cid, []);
          pods.retainedCleanup!.assertForeignClaims(id, [cid], []);
        };
        try {
          const knownNamespace = store
            .receipt(id, key)
            ?.resources?.find((t) => t.kind === 'docker_container' && t.id === cid)?.namespace;
          const observed = await docker.stopOwned(
            id,
            cid,
            stopGuard,
            (target) => store.admitEffect(id, key, 'stop:' + target.id, { target }),
            knownNamespace,
          );
          stopGuard();
          if (!observed.stopped)
            pending('Exact stop is unconfirmed; any prior dispatch is not replayed.');
          store.event(id, key, 'stopped:' + observed.id, { target: observed });
          if ('absent' in observed && observed.absent)
            store.event(id, key, 'absent:' + observed.id, { target: observed.id });
        } catch {
          unconfirmedStop = true;
          store.event(id, key, 'diagnostic', {
            message:
              'Owned execution ' +
              cid +
              ' lacks independently verified stop closure. No uncertain effect is replayed.',
          });
        }
      }
      if (unconfirmedStop)
        pending(
          'One or more recorded predecessor/current executions lack stop closure; independently verified stops are retained, overall cleanup is pending.',
        );
      if (
        history.extra.length ||
        context.incompatible ||
        context.lineage.length ||
        history.members.length !== 1 ||
        p.linkedPodId ||
        p.fixPodId ||
        p.dependsOnPodId ||
        p.dependsOnPodIds.length ||
        p.requireSidecars?.length ||
        Object.keys(p.sidecarContainerIds ?? {}).length ||
        p.testRunBranches?.length ||
        p.recoveryWorktreePath ||
        p.profileSnapshot?.testPipeline
      )
        pending(
          'Additional execution, linkage or recovery custody requires separate exact closure evidence.',
        );
      if (!p.containerId || !p.worktreePath || !p.branch)
        pending(
          'Complete physical resource inventory is unavailable. Absence is not inferred from missing pod fields.',
        );
      const prior = pods.retainedFinalizations.historicalClaims(id);
      if (prior.sourceLocations.some((v) => v !== p.worktreePath))
        pending('Historical source locations exceed the selected checkout.');
      // Include earlier workers: a validation-only retry can replace Docker without changing generation.
      const ids = new Set([p.containerId, ...prior.resources]);
      for (const w of history.workers) {
        const b = JSON.parse(w.binding);
        if (
          w.generation !== receipt.generation ||
          b.resource?.executionTarget !== 'local' ||
          !b.resource?.containerId
        )
          pending('Historical worker resource identity is incomplete.');
        ids.add(b.resource.containerId);
      }
      for (const d of history.dispatches) {
        const b = JSON.parse(d.binding);
        if (
          b.executionTarget !== 'local' ||
          b.worktreePath !== p.worktreePath ||
          b.generation !== receipt.generation ||
          !b.containerId
        )
          pending('Historical validation topology is not covered.');
        ids.add(b.containerId);
      }
      const saved = store.hasEvent(id, key, 'targets');
      // A restart observes saved immutable targets rather than rediscovering or replaying an effect.
      let targets: Target[];
      if (saved) {
        targets = store.targets(id, key)!;
      } else {
        const git = await gitWorktreeIdentity(p.worktreePath, 'shared-cache', undefined, p.branch);
        guard();
        qualifyRetainedGit(git);
        targets = [
          {
            kind: 'host_worktree',
            role: 'original_checkout',
            id: git.worktree.path,
            namespace: [git.worktree.device, git.worktree.inode, git.worktree.birthtimeNs].join(
              ':',
            ),
            git,
          },
        ];
        for (const cid of ids)
          targets.push(...(await docker.discover(id, cid, p.worktreePath, guard)));
        targets = targets.filter(
          (t, i, all) => all.findIndex((q) => q.kind === t.kind && q.id === t.id) === i,
        );
        for (const a of history.allocations) {
          const e = a.evidence && JSON.parse(a.evidence);
          if (
            a.kind !== 'owned' ||
            a.generation !== receipt.generation ||
            !e ||
            (a.role === 'original-worktree'
              ? e.worktree?.path !== p.worktreePath
              : !targets.some((t) => t.id === e.id && t.namespace === e.engineId))
          )
            pending('An allocation or predecessor lacks exact closure evidence.');
        }
        guard();
        store.event(id, key, 'targets', targets);
      }
      const exact = () => {
        guard();
        store.assertPublicationSettled(id);
        if (JSON.stringify(pods.retainedCleanup!.heldHistory(id)) !== JSON.stringify(history))
          pending('Historical allocation or execution inventory changed during cleanup.');
        if (
          [...ids].some(
            (cid) => !targets.some((t) => t.kind === 'docker_container' && t.id === cid),
          )
        )
          pending('Saved cleanup targets do not cover every predecessor.');
        pods.retainedCleanup!.assertForeignClaims(id, [...ids], [p.worktreePath!]);
        for (const cid of ids) {
          pods.validationExecutions!.assertResourceUnshared(id, cid);
          pods.rewriteAbandonments!.assertUnshared(id, cid, [p.worktreePath!]);
        }
        for (const a of pods.retainedCleanup!.foreignAllocations(context.membership!.task_id)) {
          const e = a.evidence && JSON.parse(a.evidence);
          if (e && targets.some((t) => t.namespace === e.engineId && t.id === e.id))
            pending('Foreign allocation claims an exact target.');
          if (
            ['original-worktree', 'prepared-source'].includes(a.role) &&
            overlaps(a.locator, p.worktreePath!)
          )
            pending('Foreign allocation claims this checkout.');
        }
        pods.retainedCleanup!.assertAllocationTransportsSettled(
          targets.filter((t) => t.kind === 'docker_bridge').map((t) => t.name),
          [p.worktreePath!],
        );
        // External effects already admitted remain in their original ledgers; never replay them.
        for (const cid of ids) pods.externalDeliveries?.assertReleasable(cid);
        if (p.prUrl) pods.mergeJournal?.assertPublicationAllowed?.(p.prUrl);
      };
      exact();
      await host.proof(targets, exact, true);
      await docker.proof(targets, exact, true);
      for (const t of targets.filter((t) => t.kind === 'docker_container')) {
        if (!(await docker.stopped(targets, exact, t.id))) {
          exact();
          if (!store.admitEffect(id, key, 'stop:' + t.id, { target: t }))
            pending(
              'A stop was dispatched but independent closure is still unknown; no replay, including after a Delete upgrade.',
            );
          try {
            await docker.stop(targets, exact, t.id);
          } catch {
            /* Observe independently even after a lost reply. */
          }
          if (!(await docker.stopped(targets, exact, t.id)))
            pending('Execution stop is not independently confirmed.');
        }
        exact();
        store.event(id, key, 'stopped:' + t.id, { target: t.id });
      }
      if (pods.retainedCleanup.context(id).unsettled)
        pending(
          'Exact guest stop was observed, but an admitted worker, retry or reviewer still lacks settlement. Overall cleanup remains pending.',
        );
      if (receipt.intent === 'kill') {
        store.event(id, key, 'complete', { state: 'stopped' });
      } else {
        const ordered = [...targets].sort(
          (a, b) =>
            ['docker_container', 'docker_bridge', 'host_worktree', 'host_prepared_root'].indexOf(
              a.kind,
            ) -
            ['docker_container', 'docker_bridge', 'host_worktree', 'host_prepared_root'].indexOf(
              b.kind,
            ),
        );
        for (const t of ordered) {
          const absent = t.kind.startsWith('docker_')
            ? await docker.proof(targets, exact)
            : await host.proof(targets, exact, true);
          if (absent.has(t.id)) {
            exact();
            store.event(id, key, 'absent:' + t.id, { target: t.id });
            continue;
          }
          const dispatch = () => {
            exact();
            return store.admitEffect(id, key, 'remove:' + t.id, { target: t });
          };
          try {
            if (t.kind === 'docker_container' || t.kind === 'docker_bridge')
              await docker.remove(t, exact, dispatch);
            else await host.remove(t, targets, exact, dispatch, exact);
          } catch {
            /* A transport reply is not an absence receipt. */
          }
          const after = t.kind.startsWith('docker_')
            ? await docker.proof(targets, exact)
            : await host.proof(targets, exact, true);
          if (!after.has(t.id))
            pending('Partial or unknown discard; inspect recorded exact dispatches. No replay.');
          exact();
          store.event(id, key, 'absent:' + t.id, { target: t.id });
        }
        store.event(id, key, 'complete', { state: 'discarded' });
      }
    } catch (error) {
      const message =
        error instanceof AutopodError
          ? error.message
          : receipt.cleanupBlocker === 'sandbox_unsupported'
            ? 'Complete Azure absence observation failed or timed out.'
            : 'Exact ownership or physical closure observation failed; retained diagnostics require inspection.';
      if (!store.receipt(id, key)?.diagnostics.includes(message))
        store.event(id, key, 'diagnostic', { message });
    }
    deps.eventBus?.emit({
      type: 'pod.disposal_changed',
      podId: id,
      timestamp: new Date().toISOString(),
    });
    return store.receipt(id, key)!;
  }
  function observe(id: string, key: string, actor?: OperatorActor) {
    if (store.receipt(id, key)?.intent === 'azure-sandbox-kill')
      return azure.observe(id, key, actor);
    const token = id + ':' + key;
    const running = flights.get(token);
    if (running) return running;
    const promise = reconcile(id, key, actor).finally(() => flights.delete(token));
    flights.set(token, promise);
    return promise;
  }
  return {
    isRestartIdle(id: string): boolean {
      return (
        deps.isSandboxIdle?.(id) === true &&
        !azure.isActive(id) &&
        ![...flights.keys()].some((key) => key.startsWith(id + ':'))
      );
    },
    previewAzureSandboxKill: azure.preview,
    confirmAzureSandboxKill: azure.confirm,
    submit(id: string, request: OperatorDisposalRequest, actor: OperatorActor) {
      if (actor.type !== 'human')
        throw new AutopodError('Authenticated operator required', 'UNAUTHORIZED', 401);
      pods.deliveryCleanupHolds?.assertPodAvailable(id);
      store.accept(id, request, { type: 'human', userId: actor.userId });
      deps.eventBus?.emit({
        type: 'pod.disposal_changed',
        podId: id,
        timestamp: new Date().toISOString(),
      });
      // Azure is explicit observation only. Docker effects run after durable intent.
      const receipt = store.receipt(id, request.requestKey)!;
      if (store.subject(id, request.requestKey).execution_target !== 'sandbox')
        void observe(id, request.requestKey);
      return receipt;
    },
    observe,
  };
}
