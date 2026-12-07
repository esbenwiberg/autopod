import path from 'node:path';
import type { Pod } from '@autopod/shared';
import { AutopodError } from '@autopod/shared';
import type { WorktreeManager } from '../interfaces/index.js';
import {
  closedPrRecoveryReason,
  inspectRetainedMergeSource,
  reconcileMerge,
} from '../worktrees/durable-merge.js';
import {
  publishCommittedSource,
  publishSource,
  reconcilePublication,
} from '../worktrees/durable-source-publication.js';
import { assertMergeRepository, mergeReconciliation } from '../worktrees/merge-source-identity.js';
import type { ApprovalDeliveryPreparationCaptured } from './approval-contracts.js';
import { reconcileExternalApproval } from './approval-external-delivery.js';
import {
  APPROVAL_REPORT_EXPORT_TIMEOUT_MS,
  APPROVAL_SNAPSHOT_EXCLUDES,
} from './approval-policy.js';
import {
  verifiedApprovalReportSnapshot,
  waitForApprovalReportSnapshot,
} from './approval-report-snapshot.js';
import { rewriteConfiguration } from './approval-source-rewrite.js';
import { rewriteError } from './approval-source-rewrite-repository.js';
import { collectArtifactSnapshot } from './artifact-preservation.js';
import { verifiedCheckpointApprovalSnapshot } from './checkpoint-approval-snapshot.js';
import type {
  ApprovalPreparationContext,
  ApprovalPreparationResult,
} from './delivery-contracts.js';
import { canonicalFixParent } from './fix-policy.js';
import { publishManuallyWaivedSource } from './manual-validation-delivery.js';
import { publishValidatedSource } from './validated-source-publication.js';
export function createApprovalDeliveryPreparation(captured: ApprovalDeliveryPreparationCaptured) {
  const {
    podRepo,
    assertApprovalCurrent,
    executionForPod,
    worktreeManager,
    emitActivityError,
    containerManagerFactory,
    logger,
    prManagerFactory,
    emitActivityStatus,
    failBranchPreservation,
    forceWithLeaseAllowances,
    transition,
    persistReadinessApproval,
    cleanupContainerAfterAdvisorySettles,
    eventBus,
    maybeTriggerDependents,
  } = captured;
  async function prepareApprovalDelivery({
    podId,
    options,
    pod,
    readiness,
    actor,
    approvalReason,
    manualDelivery,
  }: ApprovalPreparationContext): Promise<ApprovalPreparationResult> {
    const isWorkspacePod = pod.options?.agentMode === 'interactive';
    const parentBoundWaiver = manualDelivery && canonicalFixParent(podRepo, pod);
    const publishApprovalBranch = async (
      anchor: Pod,
      pushOptions?: { force?: boolean; pat?: string },
    ) => {
      assertApprovalCurrent(anchor);
      if (anchor.prUrl) podRepo.mergeJournal?.assertPublicationAllowed?.(anchor.prUrl);
      const ledger = podRepo.sourcePublications;
      const repository = executionForPod(anchor).repoUrl;
      if (!ledger || !repository)
        throw new AutopodError(
          'Durable source publication is unavailable; retain resources and reconcile delivery.',
          'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED',
          409,
        );
      if (manualDelivery) {
        if (podRepo.approvalRewrites?.latest(anchor) || forceWithLeaseAllowances.has(anchor.id))
          rewriteError('A source rewrite requires fresh checks, not a validation override.');
        return publishManuallyWaivedSource({
          pod: anchor,
          podRepo,
          profile: executionForPod(anchor),
          worktreeManager,
          pat: pushOptions?.pat,
          assertCurrent: () => assertApprovalCurrent(anchor),
          decision: manualDelivery,
        });
      }
      const rewrite = podRepo.approvalRewrites?.assertDelivery(anchor, true);
      const selection = podRepo.approvalRewrites?.latest(anchor);
      if (selection) {
        if (
          selection.binding.configurationHash !==
          rewriteConfiguration(anchor, executionForPod(anchor))
        )
          rewriteError('Candidate configuration changed after selection.');
        const source = await worktreeManager.inspectSource?.(
          anchor.worktreePath ?? '',
          anchor.branch,
        );
        assertApprovalCurrent(anchor);
        if (
          !source?.worktreeClean ||
          source.branch !== anchor.branch ||
          source.commitSha !==
            (rewrite?.checked?.head ?? selection.binding.predecessor.commitSha) ||
          source.treeSha !== (rewrite?.checked?.tree ?? selection.binding.predecessor.treeSha)
        )
          rewriteError('Candidate source changed after checks.');
      }
      // Compatibility with an explicitly requested legacy update-from-base:
      // an ephemeral hint alone cannot authorize replacement. Require an
      // immutable earlier publication; absent evidence needs reconciliation.
      const legacyLease =
        !selection && forceWithLeaseAllowances.has(anchor.id)
          ? (ledger.latestConfirmed?.(anchor) ??
            rewriteError(
              'Legacy update-from-base has no confirmed predecessor publication. Inspect source recovery before retrying.',
            ))
          : null;
      if (legacyLease)
        assertMergeRepository(
          { repository, branch: anchor.branch, baseBranch: anchor.baseBranch ?? 'main' },
          legacyLease.repository,
        );
      const lease = rewrite?.binding.predecessor.commitSha ?? legacyLease?.commitSha;
      const options = {
        ...pushOptions,
        ...(lease ? { force: true, expectedRemoteCommitSha: lease } : {}),
      };
      const prior =
        !selection && anchor.options.agentMode === 'auto'
          ? ledger.latestConfirmedForMerge?.(anchor)
          : null;
      const local = prior
        ? await worktreeManager.inspectSource?.(anchor.worktreePath ?? '', anchor.branch)
        : null;
      assertApprovalCurrent(anchor);
      const unchanged =
        prior &&
        prior.publicationPrUrl === anchor.prUrl &&
        local?.worktreeClean &&
        local.branch === prior.branch &&
        local.commitSha === prior.commitSha &&
        local.treeSha === prior.treeSha;
      // Existing source may be re-observed without inventing old checks. Any
      // NEW ordinary publication needs current immutable source proof. Owned
      // rewrite and interactive authority stay in their explicit protocols.
      const published =
        !selection && anchor.options.agentMode === 'auto' && !unchanged
          ? await publishValidatedSource({
              pod: anchor,
              podRepo,
              profile: executionForPod(anchor),
              worktreeManager,
              pat: options.pat,
              pushOptions: options,
              assertCurrent: () => assertApprovalCurrent(anchor),
            })
          : unchanged && prior
            ? await reconcilePublication(
                ledger,
                anchor,
                repository,
                worktreeManager,
                { id: prior.publicationId, source: prior },
                () => {
                  assertApprovalCurrent(anchor);
                  ledger.assertDeliveryAllowed?.(anchor, prior);
                },
                options.pat,
              )
            : await publishSource(ledger, anchor, repository, worktreeManager, options);
      forceWithLeaseAllowances.delete(anchor.id);
      return published;
    };
    const commitAndPublishApprovalBranch = (
      anchor: Pod,
      config: Parameters<WorktreeManager['mergeBranch']>[0],
    ) => {
      assertApprovalCurrent(anchor);
      if (anchor.prUrl) podRepo.mergeJournal?.assertPublicationAllowed?.(anchor.prUrl);
      const ledger = podRepo.sourcePublications;
      const repository = executionForPod(anchor).repoUrl;
      if (!ledger || !repository)
        throw new AutopodError(
          'Durable source publication is unavailable; retain resources and reconcile delivery.',
          'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED',
          409,
        );
      if (anchor.options.agentMode !== 'interactive')
        return publishApprovalBranch(anchor, { pat: config.pat });
      return publishCommittedSource(ledger, anchor, repository, worktreeManager, config);
    };
    assertApprovalCurrent(pod);
    const continuation = podRepo.retainedCheckpoints?.latest(podId);
    if (
      continuation?.binding.continuation &&
      continuation.activated?.generation === pod.lifecycleGeneration &&
      (actor.type !== 'human' || !actor.userId.trim())
    )
      throw new AutopodError(
        'Retained continuation requires a fresh authenticated human approval. Original resources remain retained.',
        'DELIVERY_RECONCILIATION_REQUIRED',
        409,
      );
    const selectedRewrite = podRepo.approvalRewrites?.assertDelivery(pod, true);
    const rewriteSelection = podRepo.approvalRewrites?.latest(pod);
    if (
      rewriteSelection &&
      rewriteSelection.binding.configurationHash !== rewriteConfiguration(pod, executionForPod(pod))
    )
      rewriteError('Source rewrite configuration changed; prior checks cannot be reused.');
    if (selectedRewrite && actor.type !== 'human')
      rewriteError('Rebased source requires a fresh authenticated human approval.');
    if (pod.options.output === 'pr' || pod.options.output === 'branch') {
      const missingIdentity = !pod.worktreePath?.trim()
        ? 'Worktree identity is unavailable.'
        : !pod.branch?.trim()
          ? 'Branch identity is unavailable.'
          : null;
      if (missingIdentity) {
        const reason = `Approval delivery failed. ${missingIdentity} Original resources retained; repair delivery and retry approval.`;
        podRepo.update(podId, { failureReason: reason });
        emitActivityError(podId, reason, false);
        throw new AutopodError(reason, 'DELIVERY_RECONCILIATION_REQUIRED', 409);
      }
    }

    // A factual, exact-source external merge is observed before any sandbox
    // wakeup. Its durable receipt pins unpreserved reports against all cleanup.
    if (podRepo.sourcePublications?.pending?.(pod)) {
      // The pending ledger forces publishSource down its read-only observation
      // path. Failure retains the original admission; it never retries a push.
      const pat = await captured.resolveGitCredential(executionForPod(pod));
      assertApprovalCurrent(pod);
      await publishApprovalBranch(pod, { pat });
      assertApprovalCurrent(pod);
    }
    if (!options.publishOnly && !parentBoundWaiver) {
      try {
        if (
          await reconcileExternalApproval(captured, {
            podId,
            options,
            pod,
            readiness,
            actor,
            approvalReason,
          })
        )
          return { kind: 'halted' };
      } catch (error) {
        if (error instanceof AutopodError) throw error;
        assertApprovalCurrent(pod);
        const reason =
          'Approval delivery observation unavailable. Original resources retained; restore provider availability and retry approval, not coding.';
        logger.warn({ err: error, podId }, 'Pre-approval delivery observation failed');
        podRepo.update(podId, { failureReason: reason });
        emitActivityError(podId, reason, false);
        throw new AutopodError(reason, 'APPROVAL_DELIVERY_FAILED', 502);
      }
    }

    // Git checkpoints omit ignored reports. Preserve the complete sandbox
    // workspace before publication or either approval cleanup path removes it.
    if (
      pod.executionTarget === 'sandbox' &&
      pod.containerId &&
      (pod.options.output === 'branch' || pod.options.output === 'pr')
    ) {
      const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), '.autopod-data');
      const isCurrent = () => {
        try {
          assertApprovalCurrent(pod);
          return true;
        } catch {
          return false;
        }
      };
      try {
        await waitForApprovalReportSnapshot(podRepo, podId);
        assertApprovalCurrent(pod);
        // Read again after advisory/pre-stop collection: the approval anchor may
        // predate both the final advisory result and the published report path.
        const current = podRepo.getOrThrow(podId);
        const saved =
          (await verifiedCheckpointApprovalSnapshot({
            pod: current,
            podRepo,
            worktreeManager,
            artifactRoot: path.join(dataDir, 'artifacts', pod.id),
            assertCurrent: () => assertApprovalCurrent(pod),
          })) ??
          (await verifiedApprovalReportSnapshot({
            pod: current,
            podRepo,
            worktreeManager,
            assertCurrent: () => assertApprovalCurrent(pod),
          }));
        const artifactsPath =
          saved ??
          (await collectArtifactSnapshot({
            containerManager: containerManagerFactory.get(pod.executionTarget),
            containerId: pod.containerId,
            artifactRoot: path.join(dataDir, 'artifacts', pod.id),
            generation: pod.lifecycleGeneration,
            cycle: pod.finalization?.cycle ?? 0,
            isCurrent,
            excludes: APPROVAL_SNAPSHOT_EXCLUDES,
            wakeupTimeoutMs: 150_000,
            timeoutMs: APPROVAL_REPORT_EXPORT_TIMEOUT_MS,
            onStage: (stage) =>
              emitActivityStatus(
                podId,
                stage === 'wakeup'
                  ? 'Waking retained sandbox for approval…'
                  : 'Preserving workspace reports…',
              ),
          }));
        assertApprovalCurrent(pod);
        podRepo.update(podId, { artifactsPath });
      } catch (error) {
        logger.error(
          { err: error, cause: error instanceof Error ? error.cause : undefined, podId },
          'Approval workspace preservation failed; resources retained',
        );
        assertApprovalCurrent(pod);
        const detail =
          error instanceof AutopodError &&
          (error.code === 'ARTIFACT_PRESERVATION_FAILED' ||
            error.code.startsWith('SANDBOX_WAKEUP_'))
            ? error.message
            : 'Workspace preservation failed. Original resources retained; retry approval.';
        const reason = `Approval delivery failed. ${detail}`;
        podRepo.update(podId, { failureReason: reason });
        emitActivityError(podId, reason, false);
        throw error;
      }
    }

    let recoveredMerge = false;
    if (pod.prUrl && podRepo.mergeJournal && !parentBoundWaiver) {
      try {
        const entry = podRepo.mergeJournal.find(pod);
        const provider = entry ? prManagerFactory?.(executionForPod(pod)) : null;
        const observedStatus =
          entry &&
          provider &&
          (entry.state === 'planned' ||
            (entry.state === 'pending' && !entry.result?.autoMergeScheduled))
            ? await provider.getPrStatus({
                prUrl: entry.request.config.prUrl,
                worktreePath: pod.worktreePath ?? undefined,
              })
            : undefined;
        assertApprovalCurrent(pod);
        if (
          entry &&
          observedStatus?.merged === false &&
          (observedStatus.open === false || entry.prDisposition === 'closed')
        ) {
          podRepo.mergeJournal.observeStatus(entry.id, observedStatus);
          if (!observedStatus.open) mergeReconciliation(closedPrRecoveryReason(entry, pod.status));
        }
        if (
          entry &&
          (observedStatus?.merged ||
            (entry.state !== 'pending' && entry.state !== 'planned') ||
            entry.result?.autoMergeScheduled)
        ) {
          if (options.squash !== undefined && entry.request.config.squash !== options.squash)
            mergeReconciliation('An earlier admitted merge uses a different method.');
          if (!provider) mergeReconciliation('The original merge provider is unavailable.');
          const result = await reconcileMerge(
            podRepo.mergeJournal,
            pod,
            entry,
            provider,
            observedStatus,
          );
          assertApprovalCurrent(pod);
          await inspectRetainedMergeSource(
            podRepo.mergeJournal,
            podRepo.sourcePublications,
            pod,
            entry,
            worktreeManager,
          );
          assertApprovalCurrent(pod);
          recoveredMerge = result.merged;
        }
      } catch (error) {
        assertApprovalCurrent(pod);
        const reason = `Approval delivery failed. ${error instanceof Error ? error.message : String(error)} Original resources retained; reconcile delivery before retrying approval.`;
        podRepo.update(podId, { failureReason: reason });
        emitActivityError(podId, reason, false);
        if (error instanceof AutopodError && error.code === 'DELIVERY_RECONCILIATION_REQUIRED')
          throw new AutopodError(reason, error.code, 409);
        throw new AutopodError(reason, 'APPROVAL_DELIVERY_FAILED', 502);
      }
    }

    // No-change fast-path: skip PR creation and complete directly.
    // Workspace pods are excluded — their human edits live in the container until
    // mergeBranch() runs container→host sync-back, so they MUST take the normal
    // merge path. Re-check stats from the worktree (cached pod.filesChanged is
    // stale after force-approve / human-fix). A pod can have zero new changes
    // since startCommitSha while still carrying older work on its branch after
    // a failed/reworked run, so only suppress the branch push when the whole
    // branch is proven empty against its base.
    if (!isWorkspacePod && pod.worktreePath && !pod.prUrl) {
      assertApprovalCurrent(pod);
      let trulyNoChanges = false;
      let branchHasAccumulatedChanges: boolean | null = null;
      try {
        const profile = executionForPod(pod);
        const defaultBranch = profile.defaultBranch ?? 'main';
        const sinceCommit = pod.startCommitSha ?? undefined;
        const baseBranchForStats = pod.baseBranch ?? defaultBranch;
        const stats = await worktreeManager.getDiffStats(
          pod.worktreePath,
          baseBranchForStats,
          sinceCommit,
        );
        assertApprovalCurrent(pod);
        if (
          stats.filesChanged !== pod.filesChanged ||
          stats.linesAdded !== pod.linesAdded ||
          stats.linesRemoved !== pod.linesRemoved
        ) {
          podRepo.update(podId, {
            filesChanged: stats.filesChanged,
            linesAdded: stats.linesAdded,
            linesRemoved: stats.linesRemoved,
          });
        }
        trulyNoChanges = stats.filesChanged === 0;
        if (trulyNoChanges && worktreeManager.hasChangesAgainstBase) {
          try {
            branchHasAccumulatedChanges = await worktreeManager.hasChangesAgainstBase(
              pod.worktreePath,
              baseBranchForStats,
            );
          } catch (err) {
            logger.warn(
              { err, podId, baseBranch: baseBranchForStats },
              'Failed to prove no-change branch is empty; preserving branch push',
            );
          }
        }
      } catch (err) {
        assertApprovalCurrent(pod);
        logger.warn(
          { err, podId },
          'getDiffStats failed in approveSession; falling back to normal merge path',
        );
        trulyNoChanges = false;
      }

      assertApprovalCurrent(pod);
      if (trulyNoChanges) {
        if (options.publishOnly)
          throw new AutopodError(
            'There are no PR changes to publish; source/resources remain retained for separate reconciliation',
            'PR_PUBLICATION_NO_CHANGES',
            409,
          );
        const shouldPushBranch = branchHasAccumulatedChanges !== false;
        emitActivityStatus(
          podId,
          shouldPushBranch
            ? 'No new changes to merge — pushing existing branch and completing pod'
            : 'No changes to merge — completing without branch push',
        );
        if (shouldPushBranch) {
          if (!pod.branch) failBranchPreservation(pod);
          try {
            await publishApprovalBranch(pod);
          } catch (err) {
            logger.warn(
              { err, podId },
              'Branch preservation failed in no-changes approval; retaining resources',
            );
            failBranchPreservation(pod);
          }
          assertApprovalCurrent(pod);
        }
        // transition publishes status synchronously and returns the current row.
        // A listener can replace that row; retain the original approval identity.
        const approvedAnchor: Pod = { ...pod, status: 'approved' };
        const mergingAnchor: Pod = { ...pod, status: 'merging' };
        const s1 = transition(pod, 'approved');
        assertApprovalCurrent(approvedAnchor);
        persistReadinessApproval(podId, readiness, actor, approvalReason);
        assertApprovalCurrent(approvedAnchor);
        const s2 = transition(s1, 'merging');
        assertApprovalCurrent(mergingAnchor);
        await cleanupContainerAfterAdvisorySettles(s2, 'approve-no-changes', 'kill', () =>
          assertApprovalCurrent(mergingAnchor, {
            allowRemovedContainer: true,
            allowComplete: true,
          }),
        );
        assertApprovalCurrent(mergingAnchor, { allowRemovedContainer: true });
        const noChangePod = transition(s2, 'complete', {
          completedAt: new Date().toISOString(),
          ...(pod.failureReason?.startsWith('Branch preservation failed.') ||
          pod.failureReason?.startsWith('Approval delivery failed.')
            ? { failureReason: null }
            : {}),
        });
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
            filesChanged: 0,
            createdAt: pod.createdAt,
          },
        });
        logger.info(
          { podId, branchPushed: shouldPushBranch },
          'Pod approved with no changes — completed without PR',
        );
        assertApprovalCurrent({ ...pod, status: 'complete' }, { allowRemovedContainer: true });
        maybeTriggerDependents(noChangePod);
        return { kind: 'halted' };
      }
    }
    return { kind: 'ready', recoveredMerge, publishApprovalBranch, commitAndPublishApprovalBranch };
  }
  return { prepareApprovalDelivery };
}
