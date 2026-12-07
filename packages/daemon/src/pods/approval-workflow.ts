import type { Pod } from '@autopod/shared';
import { AutopodError } from '@autopod/shared';
import { reconcilePublication } from '../worktrees/durable-source-publication.js';
import {
  inspectRecoveryForkFiles,
  recoveryGit,
  verifyRecoveryForkFiles,
} from '../worktrees/recovery-fork-source.js';
import { inspectSupplementalAdoptionGit } from '../worktrees/source-adoption-git.js';
import type { ApprovalEntryCaptured, ApproveSessionOptions } from './approval-contracts.js';
import { assertApprovalAllowed } from './approval-policy.js';
import {
  checkedDeliveryRequiredMessage,
  requiresCheckedDelivery,
} from './checked-delivery-policy.js';
import { assertNoArtifactCheckBypass } from './external-check-policy.js';
import { canonicalFixParent } from './fix-policy.js';
import {
  assertHumanValidationDecision,
  assertManualDeliveryBound,
  assertManualPublicationSource,
  assertManualValidationEligible,
  inspectManualPublicationSource,
} from './manual-validation-delivery.js';
import { assertOperatorTarget } from './operator-target.js';
import { validateTransition } from './state-machine.js';
import { validationSourceError } from './validation-source-evidence.js';

export function createApprovalWorkflow(captured: ApprovalEntryCaptured) {
  const {
    podRepo,
    resolveApprovalReadiness,
    assertApprovalCurrent,
    logger,
    emitActivityStatus,
    transition,
    persistReadinessApproval,
    cleanupContainerAfterAdvisorySettles,
    eventBus,
    maybeTriggerDependents,
    prepareApprovalDelivery,
    executeApprovalDelivery,
  } = captured;

  const inFlight = new Set<string>();
  async function approveSession(podId: string, options: ApproveSessionOptions = {}): Promise<void> {
    if (inFlight.has(podId)) {
      throw new AutopodError(
        'Approval is already in progress. Wait for its outcome before retrying.',
        'APPROVAL_IN_PROGRESS',
        409,
      );
    }
    inFlight.add(podId);
    try {
      await performApproval(podId, options);
    } finally {
      inFlight.delete(podId);
    }
  }
  async function performApproval(
    podId: string,
    options: ApproveSessionOptions = {},
  ): Promise<void> {
    const actor =
      options.actor ??
      (options.automation
        ? { type: 'automation' as const, id: 'auto-approve' }
        : { type: 'automation' as const, id: 'direct-pod-manager' });
    const pod = podRepo.getOrThrow(podId);
    const manualDelivery =
      requiresCheckedDelivery(pod) && pod.lastValidationResult?.overall !== 'pass'
        ? pod.validationWaiver?.manualDelivery
        : undefined;
    const fixParent = canonicalFixParent(podRepo, pod);
    const assertFixParentCurrent = () => {
      if (
        fixParent &&
        canonicalFixParent(podRepo, podRepo.getOrThrow(podId))?.lifecycleGeneration !==
          fixParent.lifecycleGeneration
      )
        validationSourceError('The parent no longer owns this fix delivery.');
    };
    if (fixParent) {
      if (!manualDelivery || options.automation || options.publishOnly)
        throw new AutopodError(
          `The parent pod ${fixParent.id} owns PR delivery. This fix pod only accepts human approval of an exact validation waiver.`,
          'PR_FIX_PARENT_OWNS_DELIVERY',
          409,
        );
      assertHumanValidationDecision(actor);
      assertManualValidationEligible(pod, podRepo);
      if (!pod.prUrl || !captured.completeFixPodAfterPush)
        validationSourceError('The parent PR fix delivery owner is unavailable.');
    }
    assertNoArtifactCheckBypass(pod);
    assertOperatorTarget(pod, options.expectedTarget);
    if (options.publishOnly) {
      const continuation = podRepo.retainedCheckpoints?.latest(podId);
      if (
        actor.type !== 'human' ||
        !actor.userId?.trim() ||
        !continuation?.binding.continuation ||
        continuation.checked?.result.overall !== 'pass' ||
        (pod.options.output ?? 'pr') !== 'pr' ||
        (options.reason?.trim().length ?? 0) < 10
      )
        throw new AutopodError(
          'PR-only publication requires fresh human approval of checked retained source with a reason',
          'PR_PUBLICATION_APPROVAL_REQUIRED',
          409,
        );
    }
    const external = pod.status === 'complete' ? podRepo.externalDeliveries?.get(podId) : null;
    if (
      external &&
      external.generation === pod.lifecycleGeneration &&
      external.prUrl === pod.prUrl &&
      external.retainedSandboxId === pod.containerId &&
      external.worktreePath === pod.worktreePath
    )
      return; // Lost completion replies observe the immutable receipt, never repeat delivery.
    if (pod.completionPolicy === 'accept-findings')
      throw new AutopodError(
        'Use exact-evidence findings acceptance after research is ready',
        'FINDINGS_ACCEPTANCE_REQUIRED',
        409,
      );
    validateTransition(pod.id, pod.status, 'approved');
    const publication = podRepo.sourcePublications;
    const pending = publication?.pending?.(pod);
    if (publication && pending) {
      // The owning approval path may observe its already-admitted physical
      // operation before evaluating NEW delivery permission. Do not reuse the
      // failed check projection as authority or release any other custody.
      captured.assertExecutionTerminationVerified(podId);
      const profile = captured.executionForPod(pod);
      await reconcilePublication(
        publication,
        pod,
        profile.repoUrl ?? '',
        captured.worktreeManager,
        pending,
        undefined,
        await captured.resolveGitCredential(profile),
      );
      emitActivityStatus(
        podId,
        'Original publication observed; current checks and approval authority remain unchanged.',
      );
    }
    if (
      requiresCheckedDelivery(pod) &&
      podRepo.getOrThrow(podId).lastValidationResult?.overall !== 'pass'
    ) {
      if (!manualDelivery || options.automation || options.publishOnly)
        throw new AutopodError(checkedDeliveryRequiredMessage, 'CHECKED_DELIVERY_REQUIRED', 409);
      assertHumanValidationDecision(actor);
      const profile = captured.executionForPod(pod);
      assertManualDeliveryBound(podRepo.getOrThrow(podId), profile, manualDelivery);
      const assertCurrent = () => {
        assertApprovalCurrent(pod);
        const current = podRepo.getOrThrow(podId);
        assertManualValidationEligible(current, podRepo);
        assertManualDeliveryBound(current, profile, manualDelivery);
      };
      await inspectManualPublicationSource(
        pod,
        profile,
        manualDelivery,
        captured.worktreeManager,
        assertCurrent,
      );
      // In the checked flow this scan normally runs on validation entry. A
      // manual waiver must not bypass configured publication security policy.
      await captured.runPushCheckpointScan(pod, profile);
      await inspectManualPublicationSource(
        pod,
        profile,
        manualDelivery,
        captured.worktreeManager,
        assertCurrent,
      );
    }
    emitActivityStatus(podId, 'Preparing approval…');
    const readiness = await resolveApprovalReadiness(pod, { waitForAdvisory: true });
    assertOperatorTarget(podRepo.getOrThrow(podId), options.expectedTarget);
    const recovery = podRepo.recoveryForks?.child(podId);
    assertApprovalCurrent(pod, { approvalEntry: !!recovery });
    const approvalReason = assertApprovalAllowed(podId, readiness, options);
    if (podRepo.getOrThrow(podId).worktreeCompromised)
      validationSourceError('Compromised source cannot be authorized by a readiness reason.');
    if (recovery) {
      if (actor.type !== 'human' || !actor.userId.trim() || options.automation)
        throw new AutopodError(
          'Recovery requires separate authenticated human approval',
          'RECOVERY_FORK_DELIVERY_HELD',
          409,
        );
      if (!pod.worktreePath)
        throw new AutopodError('Recovery source unavailable', 'RECOVERY_FORK_DELIVERY_HELD', 409);
      if (!recovery.facts.prepared)
        throw new AutopodError(
          'Recovery source inventory unavailable',
          'RECOVERY_FORK_DELIVERY_HELD',
          409,
        );
      await inspectRecoveryForkFiles(pod.worktreePath);
      await verifyRecoveryForkFiles(pod.worktreePath, recovery.facts.prepared.files);
      const source = await inspectSupplementalAdoptionGit(
        recoveryGit(pod.worktreePath),
        pod.branch,
      );
      assertApprovalCurrent(pod, { approvalEntry: true });
      // Preparation may publish. Bind this human decision durably BEFORE entering it.
      podRepo.recoveryForks!.approve(podId, actor, source);
      persistReadinessApproval(podId, readiness, actor, approvalReason);
    }
    assertOperatorTarget(podRepo.getOrThrow(podId), options.expectedTarget);
    assertFixParentCurrent();
    const prepared = await prepareApprovalDelivery({
      podId,
      options,
      pod,
      readiness,
      actor,
      approvalReason,
      manualDelivery,
    });
    if (prepared.kind === 'halted') return;

    assertOperatorTarget(podRepo.getOrThrow(podId), options.expectedTarget);
    assertApprovalCurrent(pod);
    assertFixParentCurrent();
    if (manualDelivery && pod.linkedPodId) {
      if (!pod.prUrl || !captured.completeFixPodAfterPush)
        validationSourceError('The parent PR fix delivery owner is unavailable.');
      persistReadinessApproval(podId, readiness, actor, approvalReason);
      await captured.completeFixPodAfterPush(pod, {
        assertManualSource(source) {
          assertApprovalCurrent(pod);
          const current = podRepo.getOrThrow(podId);
          assertManualValidationEligible(current, podRepo);
          assertManualPublicationSource(
            current,
            captured.executionForPod(pod),
            manualDelivery,
            source,
          );
        },
      });
      return;
    }
    if (options.publishOnly) {
      if (prepared.recoveredMerge)
        throw new AutopodError(
          'An earlier merge needs its own reconciliation; publication-only does not adopt it',
          'DELIVERY_RECONCILIATION_REQUIRED',
          409,
        );
      // Remain validated throughout, including across a crash. Publication approval
      // must never leave a merging state that startup/polling could interpret as merge authority.
      persistReadinessApproval(
        podId,
        readiness,
        actor,
        `PR publication only. ${approvalReason ?? options.reason}`,
      );
      emitActivityStatus(
        podId,
        'Approved for PR publication only; merge remains a separate human action',
      );
      await executeApprovalDelivery({
        podId,
        options,
        pod,
        mergingAnchor: pod,
        s2: pod,
        ...prepared,
      });
      return;
    }
    emitActivityStatus(podId, 'Approved — merging changes…');
    assertApprovalCurrent(pod);
    const approvedAnchor: Pod = { ...pod, status: 'approved' };
    const mergingAnchor: Pod = { ...pod, status: 'merging' };
    const s1 = transition(pod, 'approved');
    assertApprovalCurrent(approvedAnchor);
    persistReadinessApproval(podId, readiness, actor, approvalReason);
    assertApprovalCurrent(approvedAnchor);
    const s2 = transition(s1, 'merging');
    assertApprovalCurrent(mergingAnchor);
    const executed = await executeApprovalDelivery({
      podId,
      options,
      pod,
      mergingAnchor,
      s2,
      manualDelivery,
      ...prepared,
    });
    if (executed.kind === 'halted') return;

    assertApprovalCurrent(mergingAnchor);
    await cleanupContainerAfterAdvisorySettles(s2, 'approve-complete', 'kill', () =>
      assertApprovalCurrent(mergingAnchor, { allowRemovedContainer: true, allowComplete: true }),
    );
    assertApprovalCurrent(mergingAnchor, { allowRemovedContainer: true });
    const completedPod = transition(s2, 'complete', {
      completedAt: new Date().toISOString(),
      ...(pod.failureReason?.startsWith('Approval delivery failed.')
        ? { failureReason: null }
        : {}),
    });
    assertApprovalCurrent({ ...pod, status: 'complete' }, { allowRemovedContainer: true });

    emitActivityStatus(podId, 'Pod complete');
    assertApprovalCurrent({ ...pod, status: 'complete' }, { allowRemovedContainer: true });
    eventBus.emit({
      type: 'pod.completed',
      timestamp: new Date().toISOString(),
      podId,
      finalStatus: 'complete',
      summary: {
        id: podId,
        profileName: pod.profileName,
        task: pod.task,
        status: 'complete',
        model: pod.model,
        runtime: pod.runtime,
        duration: pod.startedAt ? Date.now() - new Date(pod.startedAt).getTime() : null,
        filesChanged: pod.filesChanged,
        createdAt: pod.createdAt,
      },
    });

    logger.info({ podId, prUrl: pod.prUrl }, 'Pod approved and completed');
    assertApprovalCurrent({ ...pod, status: 'complete' }, { allowRemovedContainer: true });
    maybeTriggerDependents(completedPod);
  }
  return { approveSession };
}
