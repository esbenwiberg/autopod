import type { Pod } from '@autopod/shared';
import {
  recoveryError,
  type SandboxRecoveryReceipt,
} from '../containers/sandbox-recovery-journal.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { PodRepository } from './pod-repository.js';

// Recovery may finish an exact legacy Delete, never relax the fence on normal operations.
export function createFencedSandboxRecovery(pods: PodRepository) {
  const store = pods.operatorDisposals;
  const legacyDelete = (pod: Pod) => {
    const receipt = pod.operatorDisposal;
    return pod.executionTarget === 'sandbox' &&
      pod.options.agentMode === 'interactive' &&
      receipt?.contract === 'operator-disposal-v1' &&
      receipt.intent === 'delete'
      ? receipt
      : undefined;
  };
  const dispatchEvent = (sandboxId: string) => `azure-recovery-delete:${sandboxId}`;
  function select(pod: Pod, sandboxId: string, cm: ContainerManager) {
    const receipt = legacyDelete(pod);
    const scope = cm.executionResourceScope;
    const { atomically, fleetArchives: archive } = pods;
    const ledger = pods.sandboxWakeups?.recovery;
    if (
      !receipt ||
      !store ||
      !archive ||
      !atomically ||
      !ledger ||
      !scope ||
      !cm.observeSandboxDisposalSet
    )
      return recoveryError('Exact Azure inspection or durable Recovery closeout is unavailable.');
    const subject = store.subject(pod.id, receipt.requestKey);
    if (
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(sandboxId) ||
      receipt.actor.type !== 'human' ||
      !receipt.actor.userId.trim() ||
      receipt.actor.type !== 'human' ||
      !receipt.actor.userId.trim() ||
      receipt.generation !== pod.lifecycleGeneration ||
      subject.lifecycle_generation !== pod.lifecycleGeneration ||
      pod.containerId !== sandboxId ||
      subject.container_id !== sandboxId ||
      subject.status !== pod.status ||
      subject.execution_target !== 'sandbox' ||
      subject.worktree_path !== pod.worktreePath ||
      subject.branch !== pod.branch ||
      receipt.state !== 'cleanup_pending' ||
      (receipt.executionClosure &&
        (receipt.executionClosure.scope !== scope ||
          receipt.executionClosure.sandboxIds?.length !== 1 ||
          receipt.executionClosure.sandboxIds[0] !== sandboxId))
    )
      recoveryError('The original Delete selection or Azure namespace changed.');
    if (
      pod.linkedPodId ||
      pod.fixPodId ||
      pod.seriesId ||
      pod.dependsOnPodId ||
      pod.dependsOnPodIds.length ||
      pod.requireSidecars?.length ||
      Object.keys(pod.sidecarContainerIds ?? {}).length ||
      pod.testRunBranches?.length ||
      pod.profileSnapshot?.testPipeline ||
      pod.recoveryWorktreePath ||
      pod.prUrl
    )
      recoveryError('Other execution, source, or delivery custody blocks this workspace cleanup.');
    const { observed, claims } = store.sandboxCandidates(pod.id);
    const { workers, validations } = store.azureClaims(pod.id);
    if (
      workers.length ||
      validations.length ||
      observed.length !== 1 ||
      observed[0]?.id !== sandboxId ||
      observed[0].resourceKey !== JSON.stringify([scope, sandboxId]) ||
      claims.length !== 1 ||
      claims[0] !== sandboxId
    )
      recoveryError('This Delete does not independently bind exactly one workspace sandbox.');
    pods.deliveryCleanupHolds?.assertPodAvailable(pod.id);
    pods.deliveryCleanupHolds?.assertResourceAvailable(sandboxId, 'sandbox');
    if (pod.worktreePath) pods.deliveryCleanupHolds?.assertPathAvailable(pod.worktreePath);
    pods.externalDeliveries?.assertReleasable(sandboxId);
    pods.sourceAdoptions?.assertReleasable(sandboxId);
    pods.validationExecutions?.assertNoPendingRecovery(pod.id);
    pods.validationExecutions?.assertResourceUnshared(pod.id, sandboxId);
    pods.rewriteAbandonments?.assertUnshared(pod.id, sandboxId, []);
    pods.assertFailureCloseoutSettled(pod.id);
    store.assertAzureUnshared(pod.id, sandboxId);
    store.assertPublicationSettled(pod.id);
    return {
      receipt,
      scope,
      store,
      atomically,
      archive,
      ledger,
      observeSet: cm.observeSandboxDisposalSet.bind(cm),
    };
  }
  async function observe(pod: Pod, sandboxId: string, cm: ContainerManager) {
    const selection = select(pod, sandboxId, cm);
    const signal = AbortSignal.timeout(12_000);
    const proof = await selection.observeSet(pod.id, [sandboxId], signal).catch(() => null);
    if (
      !proof ||
      signal.aborted ||
      proof.inventory.length > 4096 ||
      proof.exact.length !== 1 ||
      proof.exact[0]?.id !== sandboxId
    )
      return recoveryError('Exact Azure state or complete inventory is unverified.');
    const byId = new Map(proof.inventory.map((item) => [item.id.toLowerCase(), item]));
    if (
      byId.size !== proof.inventory.length ||
      proof.inventory.some(
        (item) =>
          (item.owner === pod.id && item.id.toLowerCase() !== sandboxId) ||
          (item.managedBy === 'autopod' && !item.owner),
      )
    )
      return recoveryError(
        'Azure inventory includes duplicate, additional, or unattributed sandbox ownership.',
      );
    const item = byId.get(sandboxId);
    const state = proof.exact[0].state;
    if (!item && state === 'absent') return state;
    if (selection.receipt.executionClosure)
      return recoveryError('Azure state disagrees with the previously verified absence.');
    if (state === 'unknown') return recoveryError('Exact Azure sandbox state is unknown.');
    if (!item || item.owner !== pod.id || item.managedBy !== 'autopod' || state === 'absent')
      return recoveryError('Exact Azure sandbox ownership and inventory do not agree.');
    if (
      !cm.dispatchSandboxDisposalDelete &&
      !selection.store.hasEvent(pod.id, selection.receipt.requestKey, dispatchEvent(sandboxId))
    )
      return recoveryError('The Azure backend cannot dispatch exact deletion.');
    return state;
  }
  async function execute(
    record: SandboxRecoveryReceipt,
    cm: ContainerManager,
    assertCurrent: () => Pod,
  ) {
    const id = record.podId;
    const sid = record.sandboxId;
    const selected = select(assertCurrent(), sid, cm);
    const { store, atomically, archive, ledger } = selected;
    const key = selected.receipt.requestKey;
    const current = () => {
      const pod = assertCurrent();
      const selection = select(pod, sid, cm);
      if (selection.receipt.requestKey !== key || selection.scope !== selected.scope)
        recoveryError('The selected Azure resource or original Delete changed.');
      return pod;
    };
    const observeCurrent = async () => {
      const state = await observe(current(), sid, cm);
      current();
      return state;
    };
    const state = await observeCurrent();
    const target = { kind: 'azure_sandbox', id: sid, namespace: selected.scope };
    if (state !== 'absent') {
      if (state === 'deleting' || store.hasEvent(id, key, dispatchEvent(sid)))
        return recoveryError(
          'Azure deletion is still unconfirmed. Check status; no DELETE is replayed.',
        );
      const dispatch = cm.dispatchSandboxDisposalDelete?.bind(cm);
      if (!dispatch) return recoveryError('The Azure backend cannot dispatch exact deletion.');
      try {
        await ledger.withAbandonment(record.id, current, () =>
          dispatch(
            sid,
            async () => {
              const state = await observeCurrent();
              if (state !== 'stopped' && state !== 'running')
                recoveryError('Azure sandbox changed before DELETE admission.');
            },
            () => {
              if (
                !store.admitEffect(
                  id,
                  key,
                  dispatchEvent(sid),
                  { target, recoveryId: record.id },
                  current,
                )
              )
                recoveryError('Azure DELETE was already admitted; no replay.');
            },
          ),
        );
      } catch (error) {
        // A transport reply is not deletion evidence. Only the exact observation below can close it.
        if (!store.hasEvent(id, key, dispatchEvent(sid))) throw error;
      }
      if ((await observeCurrent()) !== 'absent')
        return recoveryError(
          'Azure deletion is still unconfirmed. Check status; no DELETE is replayed.',
        );
    }
    atomically(() => {
      current();
      if (!store.hasEvent(id, key, 'sandbox-execution-closed')) {
        store.event(id, key, 'sandbox-execution-closed', {
          proof: 'azure-sandboxes-absent',
          observedAt: new Date().toISOString(),
          observedBy: { type: 'human', userId: record.userId },
          scope: selected.scope,
          sandboxIds: [sid],
        });
      }
      if (!store.hasEvent(id, key, 'azure-subject-absent'))
        store.event(id, key, 'azure-subject-absent', { target });
      store.event(id, key, 'complete', { state: 'sandbox_deleted', recoveryId: record.id });
      ledger.complete(record.id, 'deleted');
      archive.archiveRecoveredSandbox(id, record.id);
    });
  }
  return { legacyDelete, select, observe, execute };
}
