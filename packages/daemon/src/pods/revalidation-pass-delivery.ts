import { publishScreenshotArtifacts } from '../validation/screenshot-artifacts.js';
import {
  approvalReportPreservationFailure,
  needsApprovalReportSnapshot,
  preserveApprovalReportSnapshot,
} from './approval-report-snapshot.js';
import { requiresCheckedDelivery } from './checked-delivery-policy.js';
import { canonicalFixParent } from './fix-policy.js';
import { reportPrDescriptionFallback } from './pr-description-fallback.js';
import { isTerminalState } from './state-machine.js';
import { publishValidatedSource } from './validated-source-publication.js';
import { retainChecksWithBlockedDelivery } from './validation-delivery-block.js';
import { ValidationSupersededError } from './validation-ownership.js';
import {
  assertValidationExecutionSettled,
  captureValidationDispatchGuard,
} from './validation-recovery-policy.js';
import { ValidationSourceError, validationSourceError } from './validation-source-evidence.js';
import type {
  RevalidationPassCaptured,
  RevalidationPassContext,
  ValidationWorkflowCalls,
} from './validation-workflow-ports.js';
export function createRevalidationPassDelivery(captured: RevalidationPassCaptured) {
  const {
    warnIfSinglePrSeriesMissingSeriesMeta,
    resolvePrBaseBranch,
    podRepo,
    containerManagerFactory,
    worktreeManager,
    validationEngine,
    logger,
    prManagerFactory,
    resolveGitCredential,
    refreshReadiness,
    getLatestPushFindings,
    emitActivityStatus,
    advisoryPublicationOwnership,
    runAdvisoryAfterValidation,
    handleDeletionGuardError,
    ensurePrBaseBranchOnOrigin,
    transition,
    maybeTriggerDependents,
    completeFixPodAfterPush,
  } = captured;
  async function completeRevalidationPass(
    this: Pick<ValidationWorkflowCalls, 'approveSession'>,
    {
      podId,
      profile,
      s2,
      result,
      revalDefaultBranch,
      newCommits,
      validationConfig,
      validationRecord,
      sourceCertificationBlock,
      checksOnly = false,
    }: RevalidationPassContext,
  ): Promise<{ newCommits: boolean; result: 'pass' | 'fail' }> {
    assertValidationExecutionSettled({ ...s2, lastValidationResult: result });
    const fixParent = canonicalFixParent(podRepo, s2);
    const checkpoint = fixParent && podRepo.retainedCheckpoints?.latest(podId);
    const deliveryHeld =
      checksOnly ||
      Boolean(podRepo.recoveryForks?.child(podId)) ||
      Boolean(fixParent && podRepo.approvalRewrites?.latest(s2)) ||
      Boolean(checkpoint && checkpoint.activated?.generation === s2.lifecycleGeneration);
    const assertCurrent = captureValidationDispatchGuard(podRepo, s2);
    emitActivityStatus(
      podId,
      checksOnly
        ? 'Validation checks passed — delivery was not requested.'
        : 'Revalidation passed — human fix worked!',
    );
    let prUrl: string | null = s2.prUrl ?? null;
    const prManager =
      !deliveryHeld && !fixParent && prManagerFactory ? prManagerFactory(profile) : null;
    if (!checksOnly && prManager && s2.worktreePath && s2.options.output === 'pr') {
      if (s2.prUrl) {
        try {
          podRepo.mergeJournal?.assertPublicationAllowed?.(s2.prUrl);
        } catch (error) {
          // Passing checks do not authorize replacing an ambiguous merge. Keep
          // the passing result visible, but leave that owner and source intact.
          assertCurrent();
          const failureReason = `Checks passed; publication remains held by the original merge owner. ${error instanceof Error ? error.message : String(error)}`;
          transition(s2, 'validated', { failureReason });
          emitActivityStatus(podId, failureReason);
          refreshReadiness(podId, { advisoryQaInFlight: false });
          return { newCommits, result: 'pass' };
        }
      }
      let pushPat: string | undefined;
      try {
        if (sourceCertificationBlock) validationSourceError(sourceCertificationBlock);
        pushPat = await resolveGitCredential(profile);
        assertCurrent();
        // revalidateSession runs on a worktree just pushed by a human — nothing should
        // be uncommitted. If git add -A finds phantom deletions, it's a sync artifact,
        // not real work; block it.
        await publishValidatedSource({
          pod: s2,
          podRepo,
          worktreeManager,
          profile,
          assertCurrent,
          pat: pushPat,
        });
      } catch (err) {
        if (!(err instanceof ValidationSourceError))
          logger.warn({ err, podId }, 'Failed to push branch for PR');
        if (podRepo.sourcePublications?.pending?.(s2)) {
          const failureReason =
            'Source publication outcome is unconfirmed. Validated source and original resources are retained. Use human approval to observe the original publication; no coding rerun or second push is authorized.';
          transition(
            s2,
            podRepo.getOrThrow(podId).lastValidationResult?.overall === 'pass'
              ? 'validated'
              : 'review_required',
            { failureReason },
          );
          emitActivityStatus(podId, failureReason);
          refreshReadiness(podId, { advisoryQaInFlight: false });
          return { newCommits, result: 'pass' };
        }
        if (handleDeletionGuardError(podId, err)) {
          const compromised = podRepo.getOrThrow(podId);
          if (compromised.status === 'validating') transition(compromised, 'failed');
          return { newCommits, result: 'fail' };
        }
        if (
          err instanceof ValidationSourceError &&
          retainChecksWithBlockedDelivery(captured, result, assertCurrent, err.detail)
        )
          return { newCommits, result: 'pass' };
        throw err;
      }

      // The separate screenshot ref cannot publish ahead of the checked source.
      assertCurrent();
      if (profile.prProvider !== 'ado') {
        await publishScreenshotArtifacts({
          worktreeManager,
          logger,
          podId,
          worktreePath: s2.worktreePath,
          pat: pushPat,
        });
        assertCurrent();
      }

      try {
        const failSinceCommit = s2.startCommitSha ?? undefined;
        const failBaseBranch = s2.baseBranch ?? revalDefaultBranch;
        const stats = await worktreeManager.getDiffStats(
          s2.worktreePath,
          failBaseBranch,
          failSinceCommit,
        );
        podRepo.update(podId, {
          filesChanged: stats.filesChanged,
          linesAdded: stats.linesAdded,
          linesRemoved: stats.linesRemoved,
        });
      } catch (err) {
        logger.warn({ err, podId }, 'Failed to recompute diff stats');
      }

      if (!prUrl) {
        try {
          emitActivityStatus(podId, 'Creating PR…');
          const s3 = podRepo.getOrThrow(podId);
          warnIfSinglePrSeriesMissingSeriesMeta(s2, logger);
          const baseBranch = resolvePrBaseBranch(s2, profile);
          assertCurrent();
          await ensurePrBaseBranchOnOrigin(s2, profile, baseBranch, 'revalidation_pass');
          assertCurrent();
          const createResult = await prManager.createPr({
            // biome-ignore lint/style/noNonNullAssertion: worktreePath is non-null here — PR creation only occurs for non-artifact pods which always have a worktree
            worktreePath: s2.worktreePath!,
            repoUrl: profile.repoUrl ?? undefined,
            branch: s2.branch,
            baseBranch,
            podId,
            task: s2.task,
            briefTitle: s2.briefTitle ?? undefined,
            contractTitle: s2.contract?.title ?? undefined,
            profileName: s2.profileName,
            profile,
            podModel: s2.model,
            handoffInstructions: s2.handoffInstructions ?? undefined,
            validationResult: result,
            validationWaiver: s3.validationWaiver,
            filesChanged: s3.filesChanged,
            linesAdded: s3.linesAdded,
            linesRemoved: s3.linesRemoved,
            previewUrl: s2.previewUrl,
            screenshots: [],
            taskSummary: s3.taskSummary ?? undefined,
            seriesDescription: s2.seriesDescription ?? undefined,
            seriesName: s2.seriesName ?? undefined,
            securityFindings: getLatestPushFindings(podId),
          });
          prUrl = createResult.url;
          reportPrDescriptionFallback({
            result: createResult,
            podId,
            context: 'revalidation',
            profile,
            logger,
            emitActivityStatus,
          });
          if (prUrl) emitActivityStatus(podId, `PR created: ${prUrl}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.warn({ err, podId }, 'Failed to create PR — pod still validated');
          emitActivityStatus(podId, `PR creation failed: ${message} — pod still validated`);
        }
      } else {
        emitActivityStatus(podId, `Carrying forward existing PR: ${prUrl}`);
      }
    } else if (!deliveryHeld && requiresCheckedDelivery(s2) && sourceCertificationBlock) {
      if (
        retainChecksWithBlockedDelivery(captured, result, assertCurrent, sourceCertificationBlock)
      )
        return { newCommits, result: 'pass' };
      validationSourceError(sourceCertificationBlock);
    }
    assertCurrent();
    const revalidatedPod = transition(s2, 'validated', { prUrl });
    refreshReadiness(podId, {
      advisoryQaInFlight:
        !checksOnly &&
        validationConfig.advisoryBrowserQaEnabled &&
        !!validationEngine.runAdvisoryBrowserQa,
    });
    if (!deliveryHeld && !fixParent) maybeTriggerDependents(revalidatedPod);
    if (!checksOnly) {
      await runAdvisoryAfterValidation(
        podId,
        validationConfig,
        result,
        validationRecord?.id,
        revalidatedPod,
      );
      advisoryPublicationOwnership(revalidatedPod, result, validationRecord?.id).assertCurrent();
    }
    const postAdvisoryPod = podRepo.getOrThrow(podId);
    if (isTerminalState(postAdvisoryPod.status) || postAdvisoryPod.status === 'killing') {
      return { newCommits, result: 'pass' };
    }
    if (
      !checksOnly &&
      needsApprovalReportSnapshot(postAdvisoryPod) &&
      !podRepo.sourceAdoptions?.retains(postAdvisoryPod.containerId ?? '')
    ) {
      const assertReportsCurrent = () =>
        advisoryPublicationOwnership(revalidatedPod, result, validationRecord?.id).assertCurrent();
      try {
        await preserveApprovalReportSnapshot({
          pod: postAdvisoryPod,
          podRepo,
          worktreeManager,
          containerManager: containerManagerFactory.get(postAdvisoryPod.executionTarget),
          assertCurrent: assertReportsCurrent,
          onStage: () => emitActivityStatus(podId, 'Preserving workspace reports before stop…'),
        });
      } catch (err) {
        if (err instanceof ValidationSupersededError) throw err;
        assertReportsCurrent();
        logger.error({ err, podId }, 'Pre-stop approval report preservation failed');
        const failureReason = approvalReportPreservationFailure(err);
        podRepo.update(podId, { failureReason });
        emitActivityStatus(podId, failureReason);
        refreshReadiness(podId, { advisoryQaInFlight: false });
        return { newCommits, result: 'pass' };
      }
    }
    if (!deliveryHeld && fixParent) {
      if (
        canonicalFixParent(podRepo, postAdvisoryPod)?.lifecycleGeneration !==
        fixParent.lifecycleGeneration
      )
        throw new ValidationSupersededError();
      await completeFixPodAfterPush(postAdvisoryPod);
      return { newCommits, result: 'pass' };
    }
    // The source coordinator still needs the original Running resource for its
    // final exact-source verification. A pass does not release source/report
    // custody or authorize a stop that would make that verification impossible.
    if (
      postAdvisoryPod.containerId &&
      !podRepo.sourceAdoptions?.retains(postAdvisoryPod.containerId)
    ) {
      try {
        emitActivityStatus(podId, 'Stopping post-validation container…');
        const cm2 = containerManagerFactory.get(postAdvisoryPod.executionTarget);
        await cm2.stop(postAdvisoryPod.containerId);
      } catch (err) {
        logger.warn({ err, podId }, 'Failed to stop container post-revalidation');
      }
    }
    if (!deliveryHeld && postAdvisoryPod.autoApprove) {
      emitActivityStatus(podId, 'Auto-approving…');
      logger.info({ podId }, 'Auto-approving pod after revalidation');
      setImmediate(() => {
        this.approveSession(podId, { automation: true }).catch((err) =>
          logger.warn({ err, podId }, 'Auto-approve failed after revalidation'),
        );
      });
    }
    return { newCommits, result: 'pass' };
  }
  return { completeRevalidationPass };
}
