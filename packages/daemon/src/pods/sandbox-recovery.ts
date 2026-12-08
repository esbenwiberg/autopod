import { randomUUID } from 'node:crypto';
import { type OperatorActor, type Pod, PodNotFoundError } from '@autopod/shared';
import {
  recoveryError,
  recoveryHash,
  type SandboxRecoveryReceipt,
  type SandboxRecoveryRequest,
} from '../containers/sandbox-recovery-journal.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import {
  type RecoveryFileContent,
  type RecoveryFileSelection,
  type RecoveryFileSource,
  recoveryFileError,
} from '../interfaces/recovery-files.js';
import type { WorktreeManager } from '../interfaces/worktree-manager.js';
import { createApprovalRewriteAbandonment } from './approval-rewrite-abandonment.js';
import { createFileRecovery, fileRecoveryHash } from './file-recovery.js';
import type { PodRepository } from './pod-repository.js';
import { createFencedSandboxRecovery } from './sandbox-recovery-fenced.js';
import { assertValidationMutationSettled } from './validation-recovery-policy.js';

export function createSandboxRecovery(deps: {
  podRepo: PodRepository;
  getContainerManager(): ContainerManager;
  isIdle(podId: string): boolean;
  isGoal(podId: string): boolean;
  deleteSession(podId: string): Promise<void>;
  onArchived?(podId: string): void;
  worktreeManager?: Pick<WorktreeManager, 'cleanup'>;
}) {
  const journal = deps.podRepo.sandboxWakeups;
  const ledger = journal?.recovery;
  const fenced = createFencedSandboxRecovery(deps.podRepo);
  const flights = new Map<string, Promise<void>>();
  const active = new Map<string, string>();
  const binding = (p: Pod) =>
    recoveryHash([
      p.id,
      p.lifecycleGeneration,
      p.status,
      p.containerId,
      p.executionTarget,
      p.worktreePath,
      p.branch,
      p.runtime,
      p.launchConfigDigest,
      p.lastValidationResult,
    ]);
  const validationEvidence = (pod: Pod, sandboxId: string) => {
    const validations = deps.podRepo.validationExecutions;
    if (!validations) recoveryError('Durable validation custody ledger is required');
    return validations.captureAbandonment(
      pod,
      sandboxId,
      deps.getContainerManager().executionResourceScope,
    );
  };
  const selectionBinding = (pod: Pod, evidence: string | null) => {
    const legacy = fenced.legacyDelete(pod);
    if (legacy) return recoveryHash([binding(pod), evidence, legacy.requestKey]);
    return evidence ? recoveryHash([binding(pod), evidence]) : binding(pod);
  };
  function policy(
    podId: string,
    action: 'start' | 'abandon',
    owner?: string,
    sandboxId?: string,
    completedCleanup?: SandboxRecoveryReceipt,
  ) {
    deps.podRepo.retainedFinalizations?.assertAvailable(podId);
    if (active.has(podId) && active.get(podId) !== owner)
      recoveryError('Another sandbox recovery is in flight');
    const pod = deps.podRepo.getOrThrow(podId);
    if (!journal || !ledger) recoveryError('Durable sandbox recovery is unavailable');
    const finishLegacyDelete = action === 'abandon' && fenced.legacyDelete(pod);
    if (
      pod.executionTarget !== 'sandbox' ||
      (!['failed', 'review_required', 'validated', 'complete', 'killed'].includes(pod.status) &&
        !(finishLegacyDelete && pod.status === 'paused' && pod.pauseReason === 'manual'))
    )
      recoveryError(
        'Recovery requires an idle retained sandbox pod. Pause/stop active work through its normal controls first.',
      );
    if (!deps.isIdle(podId)) recoveryError('A task invocation is still active');
    if (deps.isGoal(podId))
      recoveryError(
        'Native Goal custody requires Goal-aware recovery; these sandbox-only controls cannot override it.',
      );
    if (action === 'start') assertValidationMutationSettled(deps.podRepo, podId);
    else validationEvidence(pod, sandboxId ?? pod.containerId ?? '');
    if (
      !deps.podRepo.taskExecutions ||
      !deps.podRepo.sourceAdoptions ||
      !deps.podRepo.externalDeliveries
    )
      recoveryError('Worker, source and delivery custody ledgers are required');
    deps.podRepo.taskExecutions.assertCanDelete(podId);
    if (finishLegacyDelete) {
      if (deps.podRepo.sourceAdoptions.hasCustody(podId))
        recoveryError('Source adoption custody retains this workspace.');
    } else deps.podRepo.sourceAdoptions.assertDeletable(podId);
    deps.podRepo.externalDeliveries.assertDeletable(podId);
    deps.podRepo.approvalRewrites?.assertDeletable(podId);
    if (finishLegacyDelete) {
      // This never enters normal deleteSession or relaxes its ownership check.
      // The exact legacy fence remains in place for all other operations.
      fenced.select(pod, sandboxId ?? '', deps.getContainerManager());
    } else if (
      !completedCleanup?.completedAt ||
      completedCleanup.sandboxId !== sandboxId ||
      selectionBinding(pod, validationEvidence(pod, completedCleanup.sandboxId)) !==
        completedCleanup.binding
    ) {
      // Post-404 cleanup resumes through deleteSession's exact durable cleanup claim.
      deps.podRepo.deletionOwnership?.assertTaskAvailable(podId);
    }
    if (deps.podRepo.retainedCheckpoints?.latest(podId))
      recoveryError('Retained checkpoint recovery still owns original evidence');
    if (pod.pendingEscalation || deps.podRepo.hasUnansweredDecision?.(podId))
      recoveryError('Resolve pending task decisions first');
    return pod;
  }
  const reasonFor = (operation: () => void) => {
    try {
      operation();
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Recovery is blocked';
    }
  };
  async function inspect(podId: string) {
    const pod = deps.podRepo.getOrThrow(podId);
    if (!ledger || !journal) recoveryError('Durable sandbox recovery is unavailable');
    const original = binding(pod);
    const podArchived = Boolean(
      pod.fleetArchivedAt && fenced.legacyDelete(pod)?.state === 'sandbox_deleted',
    );
    const resources = ledger.resources(podId);
    const cm =
      pod.executionTarget === 'sandbox' || resources.length
        ? deps.getContainerManager()
        : undefined;
    if (
      pod.executionTarget === 'sandbox' &&
      pod.containerId &&
      !resources.some((r) => r.sandboxId === pod.containerId)
    ) {
      if (!cm?.getResourceKey) recoveryError('Exact provider resource binding is unavailable');
      resources.push({
        sandboxId: pod.containerId,
        resourceKey: await cm.getResourceKey(pod.containerId),
      });
    }
    const operations = ledger.list(podId);
    const observations = [];
    for (const resource of resources) {
      let providerState: 'running' | 'stopped' | 'deleted' | 'unknown' = 'unknown';
      let observationError: string | null = null;
      let namespaceVerified = false;
      const finishLegacyDelete = fenced.legacyDelete(pod) && resource.sandboxId === pod.containerId;
      try {
        if (
          !cm?.getResourceKey ||
          (await cm.getResourceKey(resource.sandboxId)) !== resource.resourceKey
        )
          recoveryError('Original resource belongs to a different provider namespace');
        namespaceVerified = true;
        if (finishLegacyDelete) {
          if (podArchived) {
            providerState = 'deleted';
          } else {
            const state = await fenced.observe(pod, resource.sandboxId, cm);
            providerState =
              state === 'absent' ? 'deleted' : state === 'deleting' ? 'unknown' : state;
          }
        } else {
          providerState = await cm.getStatus(resource.sandboxId);
        }
      } catch (error) {
        observationError = error instanceof Error ? error.message : 'Provider observation failed';
      }
      if (selectionBinding(deps.podRepo.getOrThrow(podId), null) !== selectionBinding(pod, null))
        recoveryError('Pod changed during inspection. Refresh.', 'STALE_SANDBOX_RECOVERY');
      if (providerState === 'running' && !observationError) {
        for (const operation of operations) {
          if (
            operation.action === 'start' &&
            !operation.completedAt &&
            operation.resourceKey === resource.resourceKey &&
            operation.binding === original
          )
            ledger.complete(operation.id, 'running');
        }
      }
      const pendingIntentIds = ledger.pendingIntents(resource.resourceKey);
      const abandoned = [...operations]
        .reverse()
        .find((r) => r.action === 'abandon' && r.resourceKey === resource.resourceKey);
      const policyBlock = reasonFor(() => {
        policy(podId, 'start');
      });
      let currentAbandonment: SandboxRecoveryReceipt | undefined;
      const abandonmentPolicyBlock = reasonFor(() => {
        const evidence = validationEvidence(pod, resource.sandboxId);
        currentAbandonment =
          abandoned?.binding === selectionBinding(pod, evidence) ? abandoned : undefined;
        policy(
          podId,
          'abandon',
          undefined,
          resource.sandboxId,
          currentAbandonment?.completedAt ? currentAbandonment : undefined,
        );
      });
      const startBlocked =
        observationError ??
        policyBlock ??
        (abandoned
          ? 'Sandbox has an explicit abandonment decision.'
          : providerState === 'deleted'
            ? 'Sandbox was deleted.'
            : providerState === 'unknown'
              ? 'Provider readiness is unknown.'
              : pendingIntentIds.length
                ? 'Original resume outcome is unknown. No blind replay is permitted; Azure operation evidence is required.'
                : resource.sandboxId !== pod.containerId
                  ? 'Original resource is no longer the current pod sandbox.'
                  : null);
      // Explicit loss acceptance authorizes DELETE, not a readiness inference.
      // Unavailable state can never authorize START, but need not strand abandonment.
      const abandonBlocked =
        (namespaceVerified && !finishLegacyDelete ? null : observationError) ??
        abandonmentPolicyBlock;
      observations.push({
        ...resource,
        providerState,
        observedAt:
          (podArchived ? pod.operatorDisposal?.executionClosure?.observedAt : undefined) ??
          new Date().toISOString(),
        observationError,
        pendingIntentIds,
        startBlocked,
        abandonBlocked,
        abandonment: currentAbandonment ?? null,
      });
    }
    return {
      podId,
      generation: pod.lifecycleGeneration,
      podArchived,
      resources: observations,
      operations: ledger.list(podId),
      wakeups: journal.listForPod(podId),
    };
  }
  async function execute(record: SandboxRecoveryReceipt) {
    if (!ledger || !journal) recoveryError('Durable sandbox recovery is unavailable');
    const cm = deps.getContainerManager();
    const assertCurrent = () => {
      const pod = policy(record.podId, record.action, record.id, record.sandboxId);
      const evidence =
        record.action === 'abandon' ? validationEvidence(pod, record.sandboxId) : null;
      if (
        evidence !== record.validationEvidence ||
        pod.lifecycleGeneration !== record.generation ||
        selectionBinding(pod, evidence) !== record.binding
      )
        recoveryError(
          'Recovery selection was superseded. No mutation was authorized.',
          'STALE_SANDBOX_RECOVERY',
        );
      return pod;
    };
    assertCurrent();
    if (!cm.getResourceKey || (await cm.getResourceKey(record.sandboxId)) !== record.resourceKey)
      recoveryError('Exact provider namespace changed', 'STALE_SANDBOX_RECOVERY');
    const pod = assertCurrent();
    if (record.action === 'abandon' && fenced.legacyDelete(pod)) {
      await fenced.execute(record, cm, assertCurrent);
      deps.onArchived?.(pod.id);
      return;
    }
    let status: Awaited<ReturnType<ContainerManager['getStatus']>>;
    try {
      status = await cm.getStatus(record.sandboxId);
    } catch (error) {
      if (record.action === 'start') throw error;
      status = 'unknown';
    }
    assertCurrent();
    if (record.action === 'start') {
      if (status === 'running') {
        ledger.complete(record.id, 'running');
        return;
      }
      journal.recovery.assertWakeable(record.sandboxId);
      if (ledger.hasDispatched(record.id))
        recoveryError(
          'This start request was already admitted. Check status; reusing its ID never dispatches another resume.',
          'SANDBOX_RECOVERY_OUTCOME_UNVERIFIED',
        );
      // The Azure adapter commits/rechecks its own durable single-resume intent.
      ledger.append(record.id, 'dispatch');
      await cm.start(record.sandboxId, { assertCurrent });
      assertCurrent();
      if ((await cm.getStatus(record.sandboxId)) !== 'running')
        recoveryError('Sandbox startup is unverified');
      assertCurrent();
      ledger.complete(record.id, 'running');
      return;
    }
    if (status !== 'deleted') {
      ledger.append(record.id, 'dispatch');
      await ledger.withAbandonment(record.id, assertCurrent, () => cm.kill(record.sandboxId));
    }
    assertCurrent();
    if ((await cm.getStatus(record.sandboxId)) !== 'deleted')
      recoveryError(
        'Deletion is not confirmed. Resource and original wakeup evidence remain retained.',
      );
    assertCurrent();
    ledger.complete(record.id, 'deleted');
  }
  async function submit(podId: string, input: SandboxRecoveryRequest, actor: OperatorActor) {
    if (!ledger || !journal) recoveryError('Durable sandbox recovery is unavailable');
    if (
      actor.type !== 'human' ||
      !actor.userId.trim() ||
      input.reason.trim().length < 10 ||
      input.reason.length > 4000 ||
      !/^[a-zA-Z0-9-]{1,64}$/.test(input.id)
    )
      recoveryError('Authenticated human, stable request ID and meaningful reason required');
    if (input.action === 'abandon' && !input.acknowledgeDataLoss)
      recoveryError('Explicit acknowledgement of unpreserved data loss is required');
    const hash = recoveryHash([podId, input, actor]);
    let record = ledger.get(input.id);
    if (record && record.requestHash !== hash)
      recoveryError('Recovery request ID conflict', 'SANDBOX_RECOVERY_CONFLICT');
    if (!record) {
      const pod = policy(podId, input.action, undefined, input.sandboxId);
      if (pod.lifecycleGeneration !== input.expectedGeneration)
        recoveryError('Pod generation changed. Refresh.', 'STALE_SANDBOX_RECOVERY');
      const snapshot = await inspect(podId);
      const resource = snapshot.resources.find(
        (r) => r.sandboxId === input.sandboxId && r.resourceKey === input.expectedResourceKey,
      );
      if (!resource) recoveryError('Selected original sandbox is unavailable');
      const block = input.action === 'start' ? resource.startBlocked : resource.abandonBlocked;
      if (block) recoveryError(block);
      const current = policy(podId, input.action, undefined, input.sandboxId);
      if (selectionBinding(current, null) !== selectionBinding(pod, null))
        recoveryError('Pod changed. Refresh.', 'STALE_SANDBOX_RECOVERY');
      record = ledger.admit({
        id: input.id,
        podId,
        sandboxId: input.sandboxId,
        resourceKey: input.expectedResourceKey,
        generation: input.expectedGeneration,
        action: input.action,
        userId: actor.userId,
        reason: input.reason,
        requestHash: hash,
        binding: selectionBinding(
          pod,
          input.action === 'abandon' ? validationEvidence(pod, input.sandboxId) : null,
        ),
        intentIds: resource.pendingIntentIds,
        validationEvidence:
          input.action === 'abandon' ? validationEvidence(pod, input.sandboxId) : null,
      });
    }
    if (!record.completedAt) {
      const running = flights.get(record.id);
      if (running) await running;
      else {
        // A repeated start request is observation only after the first admission.
        // Existing wakeup intent also prevents replay across process restart.
        active.set(podId, record.id);
        const operation = execute(record);
        flights.set(record.id, operation);
        try {
          await operation;
        } catch (error) {
          ledger.append(record.id, 'unverified');
          throw error;
        } finally {
          flights.delete(record.id);
          active.delete(podId);
        }
      }
    }
    let podDeleted = false;
    let podArchived = false;
    let cleanupError: string | null = null;
    if (record.action === 'abandon' && ledger.get(record.id)?.completedAt) {
      let current: Pod | undefined;
      try {
        current = deps.podRepo.getOrThrow(podId);
      } catch (error) {
        if (!(error instanceof PodNotFoundError)) throw error;
      }
      if (!current) podDeleted = true;
      else if (fenced.legacyDelete(current)) {
        podArchived =
          Boolean(current.fleetArchivedAt) && current.operatorDisposal?.state === 'sandbox_deleted';
      } else {
        try {
          const completed = record;
          const assertCleanupCurrent = () => {
            const selected = deps.podRepo.getOrThrow(podId);
            const evidence = validationEvidence(selected, completed.sandboxId);
            if (
              evidence !== completed.validationEvidence ||
              selectionBinding(selected, evidence) !== completed.binding
            )
              recoveryError(
                'Original pod or validation selection changed; sandbox deletion does not authorize deleting its replacement.',
                'STALE_SANDBOX_RECOVERY',
              );
          };
          await ledger.withAbandonmentCleanup(completed.id, assertCleanupCurrent, () =>
            deps.deleteSession(podId),
          );
          podDeleted = true;
        } catch (error) {
          cleanupError = error instanceof Error ? error.message : 'Pod cleanup remains blocked';
        }
      }
    }
    return {
      operation: ledger.get(record.id) ?? recoveryError('Recovery receipt unavailable'),
      podDeleted,
      podArchived,
      cleanupError,
    };
  }
  function assertAvailable(podId: string, operation?: string) {
    if (active.has(podId)) recoveryError('Sandbox recovery is in flight');
    ledger?.assertAvailable(podId);
    if (operation !== 'deleteSession' && ledger?.list(podId).some((r) => r.action === 'abandon'))
      recoveryError(
        'Sandbox was explicitly abandoned. Finish pod deletion; continuing work is not authorized.',
        'SANDBOX_ABANDONED',
      );
  }
  async function originalFiles(
    podId: string,
    selection?: RecoveryFileSelection,
    includeFiles = false,
  ): Promise<{ source: RecoveryFileSource; content?: RecoveryFileContent }> {
    const pod = deps.podRepo.getOrThrow(podId);
    const original = binding(pod);
    const source: RecoveryFileSource = {
      id: 'original',
      kind: 'original',
      label: 'Current retained environment',
      binding: '',
      status: 'unavailable',
      detail: 'Original sandbox file browsing is unavailable for this task.',
      files: [],
      truncated: false,
      skippedEntries: 0,
      ...(pod.executionTarget === 'sandbox' && pod.containerId
        ? { sandboxId: pod.containerId }
        : {}),
    };
    if (!source.sandboxId) {
      if (selection) recoveryFileError();
      return { source };
    }
    const owner = `files:${randomUUID()}`;
    if (active.has(podId)) {
      if (selection) recoveryFileError('Another recovery operation is in progress.');
      return {
        source: {
          ...source,
          status: 'blocked',
          detail: 'Another recovery operation is in progress.',
        },
      };
    }
    active.set(podId, owner);
    let key: string | undefined;
    const assertCurrent = () => {
      const current = policy(podId, 'start', owner);
      if (binding(current) !== original) recoveryFileError();
      if (ledger?.list(podId).some((op) => op.action === 'abandon'))
        recoveryFileError('An abandonment decision owns this original.');
      if (key && ledger?.pendingIntents(key).length)
        recoveryFileError(
          'An earlier start has an unknown outcome. Check its status; no new start or file read was attempted.',
        );
    };
    try {
      assertCurrent();
      const cm = deps.getContainerManager();
      if (!cm.getResourceKey) recoveryFileError('Exact resource identity is unavailable.');
      key = await cm.getResourceKey(source.sandboxId);
      source.binding = fileRecoveryHash([original, 'file-recovery', key]);
      if (
        selection &&
        (selection.sourceId !== 'original' ||
          selection.generation !== pod.lifecycleGeneration ||
          selection.binding !== source.binding)
      )
        recoveryFileError();
      assertCurrent();
      const state = await cm.getStatus(source.sandboxId);
      assertCurrent();
      if (state !== 'running') {
        if (selection)
          recoveryFileError(
            'Original environment is not running; no automatic start was attempted.',
          );
        source.status = state === 'stopped' ? 'stopped' : 'unavailable';
        source.detail =
          state === 'stopped'
            ? 'The original environment is off. Start it explicitly to browse files that were not saved on the host.'
            : 'Original environment readiness is unknown or it has been deleted. No automatic start or fallback was attempted.';
        return { source };
      }
      if (!cm.listRecoveryFiles || !cm.readRecoveryFile)
        recoveryFileError('This backend does not support safe original-file browsing.');
      if (!selection && !includeFiles) {
        source.status = 'ready';
        source.detail =
          'The original is running. Choose Browse files to inspect it; no guest file probe has run yet.';
        return { source };
      }
      const result = selection
        ? await cm.readRecoveryFile(source.sandboxId, selection.path, selection.version, {
            assertCurrent,
          })
        : await cm.listRecoveryFiles(source.sandboxId, { assertCurrent });
      assertCurrent();
      if ((await cm.getResourceKey(source.sandboxId)) !== key) recoveryFileError();
      assertCurrent();
      source.status = 'available';
      source.detail =
        'Read directly from the exact current retained sandbox, not historical resources. Files may change; this is not a final archive or proof that all work is preserved.';
      return selection
        ? { source, content: result as RecoveryFileContent }
        : { source: { ...source, ...result } };
    } catch (error) {
      if (selection) throw error;
      source.status = 'blocked';
      source.detail =
        error instanceof Error ? error.message : 'Original files could not be inspected.';
      return { source };
    } finally {
      active.delete(podId);
    }
  }
  const files = createFileRecovery({
    getPod: (id) => deps.podRepo.getOrThrow(id),
    original: originalFiles,
  });
  const rewriteAbandonment =
    deps.worktreeManager && deps.podRepo.rewriteAbandonments
      ? createApprovalRewriteAbandonment({ ...deps, worktreeManager: deps.worktreeManager })
      : undefined;
  return { inspect, submit, assertAvailable, files, rewriteAbandonment };
}
