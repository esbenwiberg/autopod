import { createHash, randomUUID } from 'node:crypto';
import {
  AutopodError,
  type AzureSandboxKillPreview,
  type OperatorActor,
  type OperatorDisposalObserver,
  type OperatorDisposalReceipt,
  type OperatorDisposalRequest,
  operatorDisposalRequestSchema,
} from '@autopod/shared';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { hasInterruptedArtifactCollection } from './artifact-finalization-recovery.js';
import type { EventBus } from './event-bus.js';
import type { VerificationAuthority } from './operator-disposal-verification.js';
import type { PodRepository } from './pod-repository.js';
import { assertValidationMutationSettled } from './validation-recovery-policy.js';

type Backend = Pick<
  ContainerManager,
  'executionResourceScope' | 'observeSandboxDisposalSet' | 'dispatchSandboxDisposalDelete'
>;
type Selection = Omit<AzureSandboxKillPreview, 'intent' | 'previewToken'>;
type Worker = { id: string; providerOrdinal?: number };
const refuse = (message: string): never => {
  throw new AutopodError(message, 'AZURE_KILL_BLOCKED', 409);
};
const exactId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const allowed = new Set([
  'running',
  'paused',
  'failed',
  'review_required',
  'validated',
  'complete',
  'killed',
]);

export function createAzureSandboxKill(deps: {
  pods: PodRepository;
  sandbox?: () => Backend;
  isSandboxIdle?: (id: string) => boolean;
  areSandboxControlsIdle?: (id: string) => boolean;
  activeSandboxWorker?: (id: string) => Worker | null | undefined;
  isGoal?: (id: string) => boolean;
  eventBus?: EventBus;
}) {
  const { pods } = deps;
  const store = pods.operatorDisposals!;
  const previews = new Map<
    string,
    {
      selection: Selection;
      binding: string;
      liveIds: string[];
      user: string;
      expires: number;
    }
  >();
  const dispatching = new Map<string, Promise<OperatorDisposalReceipt>>();
  function backend() {
    const manager = deps.sandbox?.();
    if (
      !manager?.executionResourceScope ||
      !manager.observeSandboxDisposalSet ||
      !manager.dispatchSandboxDisposalDelete
    )
      return refuse('A backend with exact Azure observations and one-shot DELETE is required.');
    return { manager, scope: manager.executionResourceScope };
  }
  function authenticate(actor?: OperatorActor) {
    if (actor?.type !== 'human' || !actor.userId.trim())
      return refuse('An authenticated operator is required.');
    return { type: 'human', userId: actor.userId } as const;
  }
  function subject(selection: Pick<Selection, 'podId' | 'generation' | 'scope'>) {
    const { podId, generation, scope } = selection;
    const pod = pods.getOrThrow(podId);
    if (
      pod.executionTarget !== 'sandbox' ||
      pod.lifecycleGeneration !== generation ||
      deps.sandbox?.().executionResourceScope !== scope
    )
      refuse('Azure pod, generation, or provider namespace changed.');
    return pod;
  }
  function inspect(selection: Pick<Selection, 'podId' | 'generation' | 'scope'>) {
    const { podId, generation, scope } = selection;
    const pod = subject(selection);
    if (
      !allowed.has(pod.status) ||
      !deps.areSandboxControlsIdle?.(podId) ||
      pod.options.agentMode === 'interactive' ||
      pod.seriesId ||
      pod.linkedPodId ||
      pod.fixPodId ||
      pod.dependsOnPodId ||
      pod.dependsOnPodIds.length ||
      pod.requireSidecars?.length ||
      Object.keys(pod.sidecarContainerIds ?? {}).length ||
      pod.testRunBranches?.length ||
      pod.profileSnapshot?.testPipeline ||
      pod.recoveryWorktreePath ||
      deps.isGoal?.(podId) ||
      pod.pendingEscalation ||
      hasInterruptedArtifactCollection(pod) ||
      pod.lastValidationResult?.factValidation?.status === 'pending_human' ||
      pods.hasUnansweredDecision?.(podId) ||
      pods.retainedCheckpoints?.latest(podId) ||
      pods.approvalRewrites?.has(podId) ||
      pods.sourceAdoptions?.hasCustody(podId) ||
      pods.sourceAdoptions?.taskPodIds(podId).some((member) => member !== podId)
    )
      refuse(
        'The pod has active controls, a held decision, or incompatible execution or recovery custody.',
      );
    const { observed, claims } = store.sandboxCandidates(podId);
    const { workers, validations } = store.azureClaims(podId);
    const active = deps.activeSandboxWorker?.(podId);
    const open = workers.filter((w) => !w.ended_at);
    if (
      active === null ||
      (pod.status === 'running'
        ? !active ||
          open.length !== 1 ||
          open[0]?.id !== active.id ||
          open[0].generation !== generation ||
          Boolean(open[0].failure_category)
        : Boolean(active) || open.length !== 0)
    )
      return refuse('The current worker is not settled or bound to this exact execution.');
    pods.assertFailureCloseoutSettled(podId, active);
    pods.validationExecutions?.assertNoPendingRecovery(podId);
    assertValidationMutationSettled(pods, podId);
    pods.sandboxWakeups?.assertPodReleasable(podId);
    pods.externalDeliveries?.assertDeletable(podId);
    store.assertPublicationSettled(podId);
    pods.deliveryCleanupHolds?.assertPodAvailable(podId);
    if (pod.prUrl) pods.mergeJournal?.assertPublicationAllowed?.(pod.prUrl);
    if (
      !observed.length ||
      observed.length > 32 ||
      claims.length > 32 ||
      workers.length > 32 ||
      validations.length > 32
    )
      refuse('Exact Azure allocation history is missing, unbound, or exceeds the supported limit.');

    // Accounting supplies the provider namespace. It may originate in a label
    // observation, so each ID also needs an independent execution binding.
    const ids = new Set<string>();
    for (const candidate of observed) {
      if (
        !exactId.test(candidate.id) ||
        candidate.resourceKey !== JSON.stringify([scope, candidate.id])
      )
        refuse('An Azure allocation lacks an exact binding to the configured group.');
      store.assertAzureUnshared(podId, candidate.id);
      pods.deliveryCleanupHolds?.assertResourceAvailable(candidate.id, 'sandbox');
      pods.externalDeliveries?.assertReleasable(candidate.id);
      pods.sourceAdoptions?.assertReleasable(candidate.id);
      pods.validationExecutions?.assertResourceUnshared(podId, candidate.id);
      pods.rewriteAbandonments?.assertUnshared(podId, candidate.id, []);
      ids.add(candidate.id);
    }
    if (claims.some((id) => !id || !ids.has(id)))
      refuse('A recorded execution has no independent Azure allocation evidence.');
    const bound = new Set<string>();
    for (const worker of workers) {
      const { version, resource } = JSON.parse(worker.binding);
      if (
        version !== 2 ||
        resource?.executionTarget !== 'sandbox' ||
        !ids.has(resource.containerId) ||
        worker.generation < 1 ||
        worker.generation > generation ||
        (!worker.ended_at &&
          (worker.generation !== generation || resource.containerId !== pod.containerId))
      )
        refuse('A worker has incomplete or incompatible sandbox custody.');
      bound.add(resource.containerId);
    }
    for (const validation of validations) {
      const b = JSON.parse(validation.binding);
      if (
        b.executionTarget !== 'sandbox' ||
        b.resourceScope !== scope ||
        b.generation !== validation.generation ||
        validation.generation < 1 ||
        validation.generation > generation ||
        !ids.has(b.containerId)
      )
        refuse('A validation execution lacks settled, scoped ownership.');
      bound.add(b.containerId);
    }
    if (
      [...ids].some((id) => !bound.has(id)) ||
      (pod.containerId ? !ids.has(pod.containerId) : Boolean(active))
    )
      refuse('A label, allocation sample, or pod pointer alone cannot prove sandbox ownership.');
    return {
      ids: [...ids].sort(),
      binding: JSON.stringify([
        pod.containerId,
        pod.status,
        pod.worktreePath,
        pod.branch,
        pod.launchConfigDigest,
        pod.prUrl,
        active,
        workers,
        validations,
        observed,
      ]),
    };
  }
  async function evidence(manager: Backend, selection: Selection) {
    const signal = AbortSignal.timeout(12_000);
    const proof = await manager.observeSandboxDisposalSet!(
      selection.podId,
      selection.sandboxIds,
      signal,
    );
    if (!proof || signal.aborted)
      return refuse('Complete Azure inventory is unavailable or a provider mutation is in flight.');
    const byId = new Map(proof.inventory.map((item) => [item.id.toLowerCase(), item]));
    if (
      byId.size !== proof.inventory.length ||
      proof.inventory.some(
        (item) =>
          (item.owner === selection.podId &&
            !selection.sandboxIds.includes(item.id.toLowerCase())) ||
          (item.managedBy === 'autopod' && !item.owner),
      )
    )
      refuse('Azure inventory contains an unexpected, duplicate, or unattributed sandbox.');
    const exact = new Map(proof.exact.map((item) => [item.id, item.state]));
    if (exact.size !== selection.sandboxIds.length || proof.exact.length !== exact.size)
      refuse('Exact Azure inspection is incomplete.');
    return { byId, exact };
  }
  async function proveOwned(
    manager: Backend,
    selection: Selection,
    dispatch?: { id: string; key: string; liveIds: string[] },
  ) {
    const { byId, exact } = await evidence(manager, selection);
    for (const id of selection.sandboxIds) {
      const item = byId.get(id);
      const state = exact.get(id);
      if (state === 'absent' && !item && dispatch?.id !== id) continue;
      const alreadyDeleting =
        state === 'deleting' &&
        dispatch &&
        store.hasEvent(selection.podId, dispatch.key, 'azure-delete:' + id);
      if (
        !item ||
        item.owner !== selection.podId ||
        item.managedBy !== 'autopod' ||
        (dispatch && !dispatch.liveIds.includes(id)) ||
        (!alreadyDeleting && state !== 'running' && state !== 'stopped')
      )
        refuse(
          'Exact Azure ownership and complete inventory disagree or the selected sandbox changed.',
        );
    }
    return exact;
  }
  const emit = (id: string) =>
    deps.eventBus?.emit({
      type: 'pod.disposal_changed',
      podId: id,
      timestamp: new Date().toISOString(),
    });
  function diagnostic(id: string, key: string, error: unknown) {
    const message =
      error instanceof AutopodError
        ? error.message
        : 'Azure DELETE or absence observation remains unconfirmed. Inspect the receipt; no request is replayed.';
    if (!store.receipt(id, key)?.diagnostics.includes(message))
      store.event(id, key, 'diagnostic', { message });
  }
  async function observe(
    id: string,
    key: string,
    observedBy: OperatorDisposalObserver,
    authority?: VerificationAuthority,
  ) {
    const selection =
      store.azureSelection(id, key) ?? refuse('No confirmed Azure selection exists.');
    const receipt = store.receipt(id, key)!;
    if (receipt.state !== 'cleanup_pending') return receipt;
    try {
      const { manager } = backend();
      const guard = () => {
        const pod = subject(selection);
        if (authority) {
          store.verification.assertCurrent(authority);
          const original = store.subject(id, key);
          if (
            receipt.intent !== 'azure-sandbox-kill' ||
            receipt.actor.type !== 'human' ||
            !receipt.actor.userId.trim() ||
            selection.podId !== id ||
            selection.generation !== receipt.generation ||
            !deps.isSandboxIdle?.(id) ||
            original.worktree_path !== pod.worktreePath ||
            original.branch !== pod.branch
          )
            refuse('Azure verification subject or idle custody changed.');
          const current = inspect(selection);
          if (
            JSON.stringify(current.ids) !== JSON.stringify(selection.sandboxIds) ||
            createHash('sha256').update(current.binding).digest('hex') !== selection.bindingHash
          )
            refuse('Azure verification no longer matches the original execution selection.');
        }
        if (
          store.receipt(id)?.requestKey !== key ||
          pod.containerId !== store.subject(id, key).container_id
        )
          refuse('The recorded Azure subject has changed.');
        const { observed, claims } = store.sandboxCandidates(id);
        if (
          observed.length !== selection.sandboxIds.length ||
          observed.some(
            ({ id: sid, resourceKey }) =>
              !selection.sandboxIds.includes(sid) ||
              resourceKey !== JSON.stringify([selection.scope, sid]),
          ) ||
          claims.some((sid) => !sid || !selection.sandboxIds.includes(sid))
        )
          refuse('Azure allocation claims changed after confirmation.');
        for (const sandboxId of selection.sandboxIds) store.assertAzureUnshared(id, sandboxId);
      };
      guard();
      // Exact GETs precede a fresh complete inventory for absence verification.
      const { byId, exact } = await evidence(manager, selection);
      const absent = selection.sandboxIds.filter(
        (sid) => exact.get(sid) === 'absent' && !byId.has(sid),
      );
      pods.atomically!(() => {
        guard();
        if (store.receipt(id, key)?.state !== 'cleanup_pending') return;
        const observedAt = new Date().toISOString();
        for (const sid of absent) {
          if (!store.hasEvent(id, key, 'absent:' + sid))
            store.event(id, key, 'absent:' + sid, { target: sid, observedAt, observedBy });
        }
        if (absent.length === selection.sandboxIds.length) {
          store.event(id, key, 'azure-sandbox-deletion-verified', {
            proof: 'azure-sandboxes-absent',
            observedAt,
            observedBy,
            scope: selection.scope,
            sandboxIds: selection.sandboxIds,
          });
        } else refuseIncomplete(id, key);
      });
    } catch (error) {
      diagnostic(id, key, error);
      if (authority)
        diagnostic(
          id,
          key,
          new AutopodError(
            'Startup could not verify this confirmed selection. Use ap disposal POD --observe for a fresh authenticated read-only check. No DELETE was replayed.',
            'AZURE_KILL_PENDING',
            409,
          ),
        );
    }
    emit(id);
    return store.receipt(id, key)!;
  }
  function refuseIncomplete(id: string, key: string) {
    diagnostic(
      id,
      key,
      new AutopodError(
        'Azure has not confirmed exact absence of every selected sandbox.',
        'AZURE_KILL_PENDING',
        409,
      ),
    );
  }
  return {
    isActive: (id: string) => dispatching.has(id),
    resumeObservation(a: VerificationAuthority) {
      return observe(a.podId, a.key, { type: 'daemon-recovery', authoritySequence: a.sequence }, a);
    },
    async preview(id: string, actor: OperatorActor): Promise<AzureSandboxKillPreview> {
      const human = authenticate(actor);
      if (store.receipt(id)?.intent === 'azure-sandbox-kill')
        refuse('Azure Kill already has a receipt. Use read-only disposal observation.');
      const { manager, scope } = backend();
      const generation = pods.getOrThrow(id).lifecycleGeneration;
      const candidate = { podId: id, generation, scope };
      const first = inspect(candidate);
      const selection = { ...candidate, sandboxIds: first.ids };
      const live = await proveOwned(manager, selection);
      const liveIds = selection.sandboxIds.filter((sid) => live.get(sid) !== 'absent');
      if (!liveIds.length) refuse('No independently owned sandbox remains in Azure.');
      if (inspect(candidate).binding !== first.binding) refuse('Azure Kill selection changed.');
      const now = Date.now();
      for (const [key, preview] of previews) if (preview.expires <= now) previews.delete(key);
      if (previews.size >= 256)
        refuse('Too many outstanding previews. Try again after they expire.');
      const previewToken = randomUUID();
      previews.set(previewToken, {
        selection,
        binding: first.binding,
        liveIds,
        user: human.userId,
        expires: now + 120_000,
      });
      return { intent: 'azure-sandbox-kill', ...selection, previewToken };
    },
    async confirm(id: string, input: OperatorDisposalRequest, actor: OperatorActor) {
      const human = authenticate(actor);
      const request = operatorDisposalRequestSchema.parse(input);
      const key = request.requestKey;
      if (request.intent !== 'azure-sandbox-kill') refuse('Azure Kill confirmation is required.');
      const preview = previews.get(request.previewToken!);
      if (
        !preview ||
        preview.user !== human.userId ||
        preview.selection.podId !== id ||
        preview.selection.generation !== request.expectedGeneration ||
        preview.expires <= Date.now()
      )
        return refuse('Use a fresh Azure Kill preview for this pod, generation and operator.');
      previews.delete(request.previewToken!);
      const { selection, binding } = preview;
      const { manager } = backend();
      const current = () => {
        const fresh = inspect(selection);
        if (
          fresh.binding !== binding ||
          JSON.stringify(fresh.ids) !== JSON.stringify(selection.sandboxIds)
        )
          refuse('Azure Kill selection changed. Inspect the current pod and its custody.');
      };
      current();
      const live = await proveOwned(manager, selection);
      if (
        JSON.stringify(selection.sandboxIds.filter((sid) => live.get(sid) !== 'absent')) !==
        JSON.stringify(preview.liveIds)
      )
        refuse('Azure sandbox presence changed since preview. Confirm a fresh selection.');
      if (preview.expires <= Date.now()) refuse('The Azure Kill preview expired.');
      const authority = {
        ...selection,
        liveIds: preview.liveIds,
        bindingHash: createHash('sha256').update(binding).digest('hex'),
      };
      const receipt = store.accept(id, request, human, {
        selection: authority,
        assertCurrent: current,
      });
      emit(id);
      const run = async () => {
        for (const sandboxId of selection.sandboxIds) {
          if (live.get(sandboxId) === 'absent') continue;
          try {
            await manager.dispatchSandboxDisposalDelete!(
              sandboxId,
              async () => {
                current();
                await proveOwned(manager, selection, {
                  id: sandboxId,
                  key,
                  liveIds: authority.liveIds,
                });
              },
              () => {
                if (
                  !store.admitEffect(
                    id,
                    key,
                    'azure-delete:' + sandboxId,
                    {
                      sandboxId,
                      scope: selection.scope,
                    },
                    () => {
                      current();
                      if (store.receipt(id)?.requestKey !== key)
                        refuse('Azure DELETE authority was superseded.');
                    },
                  )
                )
                  refuse('Azure DELETE authority was superseded or already dispatched. No replay.');
              },
            );
          } catch (error) {
            diagnostic(id, key, error);
            break;
          }
        }
        return observe(id, key, human);
      };
      const flight = run().finally(() => dispatching.delete(id));
      dispatching.set(id, flight);
      void flight.catch(() => {});
      return receipt;
    },
    async observe(id: string, key: string, actor?: OperatorActor) {
      const human = authenticate(actor);
      await dispatching.get(id);
      return observe(id, key, human);
    },
  };
}
