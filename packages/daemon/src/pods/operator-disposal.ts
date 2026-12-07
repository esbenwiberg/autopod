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
import {
  beginVerification,
  type VerificationAuthority,
  verificationSelection,
} from './operator-disposal-verification.js';
import type { PodRepository } from './pod-repository.js';
import { CleanupBlocked } from './retained-cleanup-proof.js';
import { overlaps, type Target } from './retained-cleanup-repository.js';

const LINKED_AZURE_EXECUTION = 'DISPOSAL_LINKED_AZURE_EXECUTION';
const ADDITIONAL_CUSTODY =
  'Additional execution or recovery custody requires its own reconciliation.';

type VerificationActor = Extract<OperatorActor, { type: 'human' }> | VerificationAuthority;
function authenticated(actor?: OperatorActor) {
  return actor?.type === 'human' && actor.userId.trim()
    ? ({ type: 'human', userId: actor.userId } as const)
    : undefined;
}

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
  isDockerIdle?: (id: string) => boolean;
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
  const hasFlight = (id: string) => [...flights.keys()].some((key) => key.startsWith(`${id}:`));
  function pending(message: string): never {
    throw new AutopodError(message, 'DISPOSAL_CLEANUP_PENDING', 409);
  }
  async function observeSandboxExecution(
    receipt: OperatorDisposalReceipt,
    guard: () => void,
    actor?: VerificationActor,
  ): Promise<void> {
    const { podId: id, requestKey: key } = receipt;
    if (!actor) return pending('An authenticated operator must observe Azure disposal.');
    const manager = deps.sandbox?.();
    const scope = manager?.executionResourceScope;
    const inventory = manager?.listSandboxDisposalInventory?.bind(manager);
    const observeAbsence = manager?.observeSandboxDisposalAbsence?.bind(manager);
    if (!scope || !manager || !inventory || !observeAbsence || !pods.atomically)
      return pending('Exact Azure inventory or durable observation is unavailable.');

    const inspect = () => {
      guard();
      if (
        manager.executionResourceScope !== scope ||
        deps.sandbox?.().executionResourceScope !== scope ||
        !deps.isSandboxIdle?.(id)
      )
        pending('Azure scope changed or a control operation remains active.');
      const pod = pods.getOrThrow(id);
      if (
        pod.linkedPodId ||
        pod.fixPodId ||
        pods.sourceAdoptions?.taskPodIds(id).some((member) => member !== id)
      )
        throw new AutopodError(ADDITIONAL_CUSTODY, LINKED_AZURE_EXECUTION, 409);
      if (
        pod.executionTarget !== 'sandbox' ||
        pod.seriesId ||
        pod.dependsOnPodId ||
        pod.dependsOnPodIds.length ||
        pod.requireSidecars?.length ||
        pod.testRunBranches?.length ||
        pod.profileSnapshot?.testPipeline ||
        pod.recoveryWorktreePath ||
        Object.keys(pod.sidecarContainerIds ?? {}).length ||
        pods.retainedCheckpoints?.latest(id) ||
        pods.approvalRewrites?.has(id)
      )
        pending(ADDITIONAL_CUSTODY);
      store.assertProviderAccountingFenced(id);
      pods.assertFailureCloseoutSettled(id, undefined, 'execution-observation');
      pods.taskExecutions?.assertCanDelete(id);
      let validationBinding: string | null = null;
      try {
        pods.validationExecutions?.assertTaskSettled(id);
      } catch (error) {
        if (!(error instanceof AutopodError) || error.code !== 'VALIDATION_EXECUTION_UNVERIFIED')
          throw error;
        // This capture grants no deletion, result publication or retry authority.
        // It identifies the original execution for an absence-only observation.
        validationBinding = pod.containerId
          ? pods.validationExecutions!.captureAbandonment(pod, pod.containerId, scope)
          : null;
        if (!validationBinding)
          pending('Unverified validation has no immutable Azure execution binding.');
      }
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
        store.assertAzureUnshared(id, candidate.id);
        pods.deliveryCleanupHolds?.assertResourceAvailable(candidate.id, 'sandbox');
        ids.add(candidate.id);
      }
      if (claims.some((candidate) => !candidate || !ids.has(candidate)))
        pending('A recorded Azure allocation or execution lacks independent identity evidence.');
      const claimsBinding = store.azureClaims(id);
      return { ids: [...ids].sort(), validationBinding, claimsBinding };
    };
    const snapshot = inspect();
    const { ids, validationBinding } = snapshot;
    // A GET on each exact ID provides absence evidence. The complete group list
    // also checks for label-owned allocations that never reached the pod row.
    const probes = async () => {
      if (validationBinding) {
        const proof = await manager.observeSandboxDisposalSet?.(
          id,
          ids,
          AbortSignal.timeout(12_000),
        );
        if (
          !proof ||
          proof.inventory.length > 4096 ||
          new Set(proof.inventory.map((entry) => entry.id.toLowerCase())).size !==
            proof.inventory.length ||
          proof.exact.length !== ids.length ||
          JSON.stringify(proof.exact.map((entry) => entry.id).sort()) !== JSON.stringify(ids) ||
          proof.exact.some((entry) => entry.state !== 'absent') ||
          proof.inventory.some(
            (entry) =>
              ids.includes(entry.id.toLowerCase()) ||
              entry.owner === id ||
              (entry.managedBy === 'autopod' && !entry.owner),
          )
        )
          pending(
            'Unverified validation requires exact Azure absence and a consistent complete inventory.',
          );
        return;
      }
      const absent = await Promise.all(ids.map((sandboxId) => observeAbsence(sandboxId)));
      if (absent.some((observed) => !observed))
        pending('At least one recorded sandbox still exists or Azure could not confirm absence.');
      const listed = await inventory();
      if (
        listed.length > 4096 ||
        new Set(listed.map((entry) => entry.id.toLowerCase())).size !== listed.length ||
        listed.some(
          (entry) =>
            ids.includes(entry.id.toLowerCase()) ||
            entry.labels.podId === id ||
            (entry.labels.managedBy === 'autopod' && !entry.labels.podId),
        )
      )
        pending('The Azure inventory still contains a matching or unattributed Autopod sandbox.');
    };
    const verification = beginVerification(
      store.verification,
      id,
      key,
      actor,
      verificationSelection('azure-execution', scope, ids, snapshot),
    );
    try {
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
        verification.guard();
        if (JSON.stringify(inspect()) !== JSON.stringify(snapshot))
          pending('Recorded Azure allocation identities changed during observation.');
        if (store.hasEvent(id, key, 'sandbox-execution-closed')) return;
        store.event(id, key, 'sandbox-execution-closed', {
          proof: 'azure-sandboxes-absent',
          observedAt: new Date().toISOString(),
          observedBy: verification.observedBy,
          scope,
          sandboxIds: ids,
          ...(validationBinding && { validationBinding }),
        } satisfies NonNullable<OperatorDisposalReceipt['executionClosure']>);
      });
    } finally {
      verification.finish();
    }
  }

  async function observeSandboxSubjectAbsence(
    receipt: OperatorDisposalReceipt,
    guard: () => void,
    actor?: VerificationActor,
  ) {
    const { podId: id, generation, requestKey: key } = receipt;
    const kind = 'azure-subject-absent';
    if (store.hasEvent(id, key, kind) || !actor) return;
    const manager = deps.sandbox?.();
    const scope = manager?.executionResourceScope;
    if (!scope || !manager?.observeSandboxDisposalSet || !pods.atomically) return;

    const check = () => {
      guard();
      const pod = pods.getOrThrow(id);
      const sandboxId = pod.containerId;
      if (
        pod.executionTarget !== 'sandbox' ||
        !sandboxId ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(sandboxId) ||
        !deps.isSandboxIdle?.(id) ||
        manager.executionResourceScope !== scope ||
        deps.sandbox?.().executionResourceScope !== scope
      )
        return null;
      store.assertAzureUnshared(id, sandboxId);
      const dispatches = store.scopedAzureValidationSubject(id, generation, scope, sandboxId);
      return dispatches.length && dispatches.length <= 32 ? { sandboxId, dispatches } : null;
    };
    const snapshot = check();
    if (!snapshot) return;
    const { sandboxId } = snapshot;
    const verification = beginVerification(
      store.verification,
      id,
      key,
      actor,
      verificationSelection('azure-subject', scope, [sandboxId], snapshot),
    );
    try {
      const signal = AbortSignal.timeout(12_000);
      const proof = await manager.observeSandboxDisposalSet(id, [sandboxId], signal);
      if (
        !proof ||
        signal.aborted ||
        proof.exact.length !== 1 ||
        proof.exact[0]?.id !== sandboxId ||
        proof.exact[0]?.state !== 'absent' ||
        proof.inventory.length > 4096 ||
        new Set(proof.inventory.map((entry) => entry.id.toLowerCase())).size !==
          proof.inventory.length ||
        proof.inventory.some((entry) => entry.id.toLowerCase() === sandboxId)
      )
        return;
      pods.atomically(() => {
        verification.guard();
        if (JSON.stringify(check()) !== JSON.stringify(snapshot) || store.hasEvent(id, key, kind))
          return;
        // Physical evidence for this exact resource only. It cannot settle another
        // execution or qualify the pod for restart, delivery, or cleanup.
        store.event(id, key, kind, {
          target: { kind: 'azure_sandbox', id: sandboxId, namespace: scope },
          observedAt: new Date().toISOString(),
          observedBy: verification.observedBy,
        });
      });
    } finally {
      verification.finish();
    }
  }

  async function observeDockerExecution(
    receipt: OperatorDisposalReceipt,
    guard: () => void,
    actor?: VerificationActor,
  ) {
    const { podId: id, requestKey: key, generation } = receipt;
    if (!actor) return pending('An authenticated operator must observe Docker execution closure.');
    const retained = pods.retainedCleanup;
    if (!docker || !retained || !pods.retainedFinalizations || !pods.atomically)
      return pending('Exact Docker history or scoped observation is unavailable.');
    const inspect = () => {
      guard();
      const pod = pods.getOrThrow(id);
      const history = retained.heldHistory(id);
      const context = retained.context(id, 'execution-observation');
      if (!deps.isDockerIdle?.(id))
        pending('An in-flight Docker control or execution prevents closure observation.');
      if (context.unsettled)
        pending(
          'An open retry admission or reviewer operation prevents Docker closure observation.',
        );
      if (
        history.members.length !== 1 ||
        history.extra.length ||
        context.lineage.length ||
        context.incompatible ||
        pod.linkedPodId ||
        pod.fixPodId ||
        pod.seriesId ||
        pod.dependsOnPodId ||
        pod.dependsOnPodIds.length ||
        pod.requireSidecars?.length ||
        Object.keys(pod.sidecarContainerIds ?? {}).length ||
        pod.testRunBranches?.length ||
        pod.recoveryWorktreePath ||
        pod.profileSnapshot?.testPipeline
      )
        pending('Linked, auxiliary or unresolved recovery custody prevents Docker closure.');
      store.assertProviderAccountingFenced(id);
      pods.assertFailureCloseoutSettled(id, undefined, 'execution-observation');
      pods.taskExecutions?.assertCanDelete(id);
      pods.validationExecutions?.assertTaskSettled(id);
      store.assertDockerValidationHistory(id);
      const ids = new Set(pods.retainedFinalizations!.historicalClaims(id).resources);
      if (!pod.containerId) return pending('Current Docker execution identity is missing.');
      ids.add(pod.containerId);
      const namespaces = new Map<string, string>();
      const bind = (cid: string, namespace: string) => {
        if (
          typeof cid !== 'string' ||
          typeof namespace !== 'string' ||
          !namespace ||
          (namespaces.has(cid) && namespaces.get(cid) !== namespace)
        )
          pending('Docker Engine history has conflicting identities.');
        namespaces.set(cid, namespace);
      };
      for (const resource of store.dockerTargetClaims(id, generation)) {
        ids.add(resource.id);
        bind(resource.id, resource.namespace);
      }
      for (const { binding, generation: atGeneration } of history.workers) {
        const { resource } = JSON.parse(binding);
        if (
          atGeneration < 1 ||
          atGeneration > generation ||
          resource?.executionTarget !== 'local' ||
          !resource.containerId
        )
          pending('Historical worker has no exact Docker binding.');
        ids.add(resource.containerId);
      }
      for (const { binding } of history.dispatches) {
        const dispatch = JSON.parse(binding);
        const [kind, namespace, cid] = JSON.parse(dispatch.resourceScope);
        if (
          !Number.isInteger(dispatch.generation) ||
          dispatch.generation < 1 ||
          dispatch.generation > generation ||
          dispatch.executionTarget !== 'local' ||
          dispatch.podId !== id ||
          dispatch.taskId !== context.membership?.task_id ||
          dispatch.worktreePath !== pod.worktreePath ||
          kind !== 'docker' ||
          cid !== dispatch.containerId
        )
          pending('Historical validation has no exact Docker binding.');
        ids.add(cid);
        bind(cid, namespace);
      }
      for (const allocation of history.allocations) {
        if (
          allocation.kind !== 'owned' ||
          allocation.generation < 1 ||
          allocation.generation > generation ||
          !allocation.evidence
        )
          pending('Docker allocation history is incomplete.');
        if (
          allocation.role !== 'container' &&
          allocation.role !== 'bridge' &&
          allocation.role !== 'original-worktree'
        )
          pending('Docker allocation topology is unsupported.');
        if (allocation.role !== 'container') continue;
        const evidence = JSON.parse(allocation.evidence!);
        ids.add(evidence.id);
        bind(evidence.id, evidence.engineId);
      }
      const containerIds = [...ids].sort();
      const engines = new Set(namespaces.values());
      if (
        containerIds.length > 32 ||
        engines.size !== 1 ||
        containerIds.some((cid) => !/^[a-f0-9]{64}$/.test(cid) || !namespaces.has(cid))
      )
        return pending('Docker execution history lacks a complete binding to one Engine.');
      const engineId = engines.values().next().value!;
      store.assertSettledDockerRecovery(id, generation, engineId, containerIds);
      retained.assertForeignClaims(id, containerIds, []);
      for (const cid of containerIds) {
        store.assertStopUnshared(id, cid);
        pods.validationExecutions?.assertResourceUnshared(id, cid);
        pods.rewriteAbandonments?.assertUnshared(id, cid, []);
      }
      return { containerIds, engineId, history };
    };
    const before = inspect();
    const verification = beginVerification(
      store.verification,
      id,
      key,
      actor,
      verificationSelection('docker-execution', before.engineId, before.containerIds, before),
    );
    try {
      const timeout = AbortSignal.timeout(15_000);
      await docker.observeOwnedStops(id, before.containerIds, before.engineId, () => {
        guard();
        if (timeout.aborted) pending('Scoped Docker execution observation timed out.');
      });
      pods.atomically(() => {
        verification.guard();
        if (JSON.stringify(inspect()) !== JSON.stringify(before))
          pending('Docker execution history changed during observation.');
        if (store.hasEvent(id, key, 'docker-execution-closed')) return;
        store.event(id, key, 'docker-execution-closed', {
          proof: 'docker-containers-stopped',
          observedAt: new Date().toISOString(),
          observedBy: verification.observedBy,
          engineId: before.engineId,
          containerIds: before.containerIds,
        } satisfies NonNullable<OperatorDisposalReceipt['dockerExecutionClosure']>);
      });
    } finally {
      verification.finish();
    }
  }

  async function reconcile(
    id: string,
    key: string,
    actor?: VerificationActor,
    closureOnly = false,
  ): Promise<OperatorDisposalReceipt> {
    const receipt = store.receipt(id, key) ?? pending('No disposal receipt exists.');
    if (
      receipt.state !== 'cleanup_pending' ||
      receipt.executionClosure ||
      (closureOnly && receipt.dockerExecutionClosure)
    )
      return receipt;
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
        p.worktreePath !== subject.worktree_path ||
        p.branch !== subject.branch
      )
        pending('Exact subject identity changed; no replacement target is inferred.');
    };
    try {
      guard();
      const p = pods.getOrThrow(id);
      if (closureOnly && p.executionTarget === 'local') {
        await observeDockerExecution(receipt, guard, actor);
        deps.eventBus?.emit({
          type: 'pod.disposal_changed',
          podId: id,
          timestamp: new Date().toISOString(),
        });
        return store.receipt(id, key)!;
      }
      if (p.executionTarget === 'sandbox') {
        try {
          await observeSandboxExecution(receipt, guard, actor);
        } catch (error) {
          if (
            error instanceof AutopodError &&
            (error.code === LINKED_AZURE_EXECUTION || error.code === 'FAILURE_CLOSEOUT_BLOCKED')
          ) {
            try {
              await observeSandboxSubjectAbsence(receipt, guard, actor);
            } catch {
              // Partial evidence is optional. Retain the original execution hold.
            }
          }
          throw error;
        }
        deps.eventBus?.emit({
          type: 'pod.disposal_changed',
          podId: id,
          timestamp: new Date().toISOString(),
        });
        return store.receipt(id, key) ?? pending('Disposal receipt disappeared after observation.');
      }
      if (closureOnly) pending('Execution closure is unsupported for this backend.');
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
        error instanceof AutopodError || (closureOnly && error instanceof CleanupBlocked)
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
  function observe(id: string, key: string, actor?: OperatorActor, closureOnly = false) {
    const token = id + ':' + key;
    const modern = store.receipt(id, key)?.intent === 'azure-sandbox-kill';
    const human = authenticated(actor);
    if (modern && !human)
      return Promise.reject(
        new AutopodError('An authenticated operator is required.', 'AZURE_KILL_BLOCKED', 409),
      );
    const running = flights.get(token);
    if (running) return running;
    const flight = modern ? azure.observe(id, key, human) : reconcile(id, key, human, closureOnly);
    const promise = flight.finally(() => flights.delete(token));
    flights.set(token, promise);
    return promise;
  }
  let startupPass: Promise<void> | undefined;
  async function recoverVerifications() {
    const through = store.verification.highWater();
    let after = 0;
    let unreadable = 0;
    while (after < through) {
      const page = store.verification.page(after, through);
      if (!page.length) break;
      for (const authority of page) {
        const { podId: id, key, sequence } = authority;
        after = sequence;
        const token = id + ':' + key;
        if (hasFlight(id) || azure.isActive(id)) continue;
        // Never call ordinary Docker reconciliation: that path can admit effects.
        const flight =
          authority.kind === 'azure-selection-v1'
            ? azure.resumeObservation(authority)
            : reconcile(id, key, authority, true);
        flights.set(token, flight);
        try {
          await flight;
        } catch {
          // A malformed historical receipt must not strand later requests in this boot's page.
          unreadable++;
          const kind = `verification-unreadable:${sequence}`;
          if (!store.hasEvent(id, key, kind)) store.event(id, key, kind, {});
        } finally {
          flights.delete(token);
        }
      }
    }
    if (unreadable)
      throw new Error(
        `Could not read ${unreadable} disposal verification receipt(s); no effect was replayed.`,
      );
  }
  return {
    resumeInterruptedDisposalVerifications() {
      startupPass ??= recoverVerifications();
      return startupPass;
    },
    isRestartIdle(id: string): boolean {
      return deps.isSandboxIdle?.(id) === true && !azure.isActive(id) && !hasFlight(id);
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
    observeExecution(id: string, key: string, actor: OperatorActor) {
      if (actor.type !== 'human' || !actor.userId.trim())
        throw new AutopodError('Authenticated operator required', 'UNAUTHORIZED', 401);
      return observe(id, key, actor, true);
    },
  };
}
