import path from 'node:path';
import { publishScreenshotArtifacts } from '../validation/screenshot-artifacts.js';
import { buildGitHubImageUrl } from '../validation/screenshot-collector.js';
import { inspectCheckpointSource } from '../worktrees/checkpoint-source-identity.js';
import { GitCredentialError } from '../worktrees/local-worktree-manager.js';
import { APPROVAL_SNAPSHOT_EXCLUDES } from './approval-policy.js';
import {
  approvalReportPreservationFailure,
  needsApprovalReportSnapshot,
  preserveApprovalReportSnapshot,
} from './approval-report-snapshot.js';
import { verifyApprovalRewriteSource } from './approval-source-rewrite.js';
import { rewriteError, rewriteHash } from './approval-source-rewrite-repository.js';
import { collectArtifactSnapshot } from './artifact-preservation.js';
import { requiresCheckedDelivery } from './checked-delivery-policy.js';
import { canonicalFixParent } from './fix-policy.js';
import { reportPrDescriptionFallback } from './pr-description-fallback.js';
import {
  checkpointError,
  RetainedCheckpointReportsError,
} from './retained-checkpoint-repository.js';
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
  ValidationPassCaptured,
  ValidationPassContext,
  ValidationWorkflowCalls,
} from './validation-workflow-ports.js';
export function createValidationPassDelivery(captured: ValidationPassCaptured) {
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
    stopSandboxPreviewProxy,
    pendingUpdateFromBaseIntents,
    completeFixPodAfterPush,
    emitActivityStatus,
    advisoryPublicationOwnership,
    runAdvisoryAfterValidation,
    parkOnCredentialFailure,
    handleDeletionGuardError,
    ensurePrBaseBranchOnOrigin,
    transition,
    maybeTriggerDependents,
  } = captured;
  async function completeValidationPass(
    this: Pick<ValidationWorkflowCalls, 'approveSession'>,
    {
      podId,
      profile,
      s2,
      result,
      attempt,
      validationConfig,
      validationRecord,
      sourceCertificationBlock,
    }: ValidationPassContext,
  ): Promise<void> {
    assertValidationExecutionSettled({ ...s2, lastValidationResult: result });
    const assertCurrent = captureValidationDispatchGuard(podRepo, s2);
    emitActivityStatus(podId, `Validation passed (attempt ${attempt})`);
    const checkpoint = podRepo.retainedCheckpoints?.latest(podId);
    const checksOnly =
      checkpoint?.activated?.generation === s2.lifecycleGeneration && !checkpoint.checked;
    if (checksOnly) {
      if (!s2.worktreePath) checkpointError('Selected checkpoint worktree unavailable');
      if (!checkpoint.prepared) checkpointError('Selected checkpoint identity unavailable');
      await inspectCheckpointSource({
        podId,
        worktreePath: s2.worktreePath,
        branch: s2.branch,
        head:
          podRepo.retainedCoding?.finalSource(podId, s2.lifecycleGeneration)?.head ??
          checkpoint.infrastructure?.candidate?.head ??
          checkpoint.selected?.head ??
          checkpoint.prepared.head,
        tree:
          podRepo.retainedCoding?.finalSource(podId, s2.lifecycleGeneration)?.tree ??
          checkpoint.infrastructure?.candidate?.tree ??
          checkpoint.selected?.tree ??
          checkpoint.prepared.tree,
        worktreeManager,
        assertCurrent,
      });
      emitActivityStatus(
        podId,
        'Selected checkpoint checks passed; publication, dependents, approval and merge were not requested.',
      );
    }
    const rewrite = podRepo.approvalRewrites?.latest(s2);
    const rewriteChecks = Boolean(rewrite?.activated && !rewrite.checked);
    if (rewriteChecks) {
      await verifyApprovalRewriteSource(podRepo, s2, worktreeManager, assertCurrent);
      if (result.overall !== 'pass' || result.taskReview?.status !== 'pass')
        rewriteError('Rebased candidate requires passing checks and independent review.');
    }
    if (rewrite && !rewriteChecks)
      rewriteError(
        'Candidate checks are already settled or not selected; validation cannot publish source or consume a prior approval.',
      );
    const deliveryHeld =
      checksOnly || Boolean(rewrite) || Boolean(podRepo.recoveryForks?.child(podId));
    const fixParent = canonicalFixParent(podRepo, s2);
    const passDefaultBranch = profile.defaultBranch ?? 'main';
    let prUrl: string | null = s2.prUrl ?? null;
    const prManager =
      !deliveryHeld && !fixParent && prManagerFactory ? prManagerFactory(profile) : null;
    if (prManager && s2.worktreePath && s2.options.output === 'pr') {
      // Publish only the committed source actually checked. Dirty/changed source
      // cannot be auto-committed after review or admitted to the push ledger.
      let pushPat: string | undefined;
      try {
        if (sourceCertificationBlock) validationSourceError(sourceCertificationBlock);
        emitActivityStatus(podId, 'Branch validated — pushing…');
        pushPat = await resolveGitCredential(profile);
        assertCurrent();
        await publishValidatedSource({
          pod: s2,
          podRepo,
          worktreeManager,
          profile,
          assertCurrent,
          pat: pushPat,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!(err instanceof ValidationSourceError))
          logger.warn({ err, podId }, 'Failed to push branch for PR');
        if (podRepo.sourcePublications?.pending?.(s2)) {
          const failureReason =
            'Source publication outcome is unconfirmed. Validated source and original resources are retained. Use human approval to observe the original publication before any PR creation or merge; no coding rerun or second push is authorized.';
          transition(
            s2,
            podRepo.getOrThrow(podId).lastValidationResult?.overall === 'pass'
              ? 'validated'
              : 'review_required',
            { failureReason },
          );
          emitActivityStatus(podId, failureReason);
          refreshReadiness(podId, { advisoryQaInFlight: false });
          return;
        }
        // Credential-class failures are recoverable: park the pod in
        // awaiting_input so the operator can update the PAT and resume,
        // instead of burning the validated work on a fixable error.
        if (err instanceof GitCredentialError) {
          parkOnCredentialFailure(podId, err);
          return;
        }
        if (handleDeletionGuardError(podId, err)) {
          const compromised = podRepo.getOrThrow(podId);
          if (compromised.status === 'validating') {
            transition(compromised, 'failed');
          }
          return;
        }
        if (
          err instanceof ValidationSourceError &&
          retainChecksWithBlockedDelivery(captured, result, assertCurrent, err.detail)
        )
          return;
        emitActivityStatus(podId, `Branch push failed: ${message}`);
        throw err;
      }

      assertCurrent();
      // No auxiliary ref can publish ahead of the exact-source gate. ADO pods
      // upload PR attachments later instead of publishing a screenshot ref.
      const screenshotBranch =
        profile.prProvider === 'ado'
          ? null
          : await publishScreenshotArtifacts({
              worktreeManager,
              logger,
              podId,
              worktreePath: s2.worktreePath,
              pat: pushPat,
            });
      assertCurrent();
      // Refresh presentation statistics after confirmed publication.
      try {
        const prSinceCommit = s2.startCommitSha ?? undefined;
        const prBaseBranch = s2.baseBranch ?? passDefaultBranch;
        const stats = await worktreeManager.getDiffStats(
          s2.worktreePath,
          prBaseBranch,
          prSinceCommit,
        );
        podRepo.update(podId, {
          filesChanged: stats.filesChanged,
          linesAdded: stats.linesAdded,
          linesRemoved: stats.linesRemoved,
        });
      } catch (err) {
        logger.warn({ err, podId }, 'Failed to recompute diff stats after merge');
      }

      // Build screenshot refs for the PR body, provider-aware.
      // GitHub: embed raw GitHub URLs against the artifact ref. Requires the
      //         ref to exist — screenshotBranch is null when the push failed,
      //         and linking to a missing ref would only render broken images.
      // ADO: pass stored on-disk refs so AdoPrManager can upload them as
      //      PR attachments and embed the returned attachment URLs instead
      //      of GitHub URLs that would 404 on ADO reviewers.
      const isAdoPod = profile.prProvider === 'ado';
      const repoUrlForScreenshots = profile.repoUrl;
      const screenshotRefs =
        !isAdoPod && repoUrlForScreenshots && screenshotBranch
          ? result.smoke.pages
              .filter((p) => p.screenshotPath)
              .map((p) => ({
                pagePath: p.path,
                imageUrl: buildGitHubImageUrl(
                  repoUrlForScreenshots,
                  screenshotBranch,
                  p.screenshotPath.replace(/^\/workspace\//, ''),
                ),
              }))
          : [];
      // Raw refs for ADO: page.screenshot is set by collectScreenshots above.
      const rawScreenshots = isAdoPod
        ? result.smoke.pages.flatMap((p) =>
            p.screenshot != null ? [{ pagePath: p.path, ref: p.screenshot }] : [],
          )
        : undefined;

      if (!prUrl) {
        try {
          emitActivityStatus(podId, 'Creating PR…');
          const s3 = podRepo.getOrThrow(podId);
          warnIfSinglePrSeriesMissingSeriesMeta(s2, logger);
          const baseBranch = resolvePrBaseBranch(s2, profile);
          assertCurrent();
          await ensurePrBaseBranchOnOrigin(s2, profile, baseBranch, 'validation_pass');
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
            screenshots: screenshotRefs,
            rawScreenshots,
            taskSummary: s3.taskSummary ?? undefined,
            seriesDescription: s2.seriesDescription ?? undefined,
            seriesName: s2.seriesName ?? undefined,
            securityFindings: getLatestPushFindings(podId),
          });
          prUrl = createResult.url;
          reportPrDescriptionFallback({
            result: createResult,
            podId,
            context: 'validation',
            profile,
            logger,
            emitActivityStatus,
          });
          if (prUrl) {
            emitActivityStatus(podId, `PR created: ${prUrl}`);
          }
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
        return;
      validationSourceError(sourceCertificationBlock);
    }
    assertCurrent();
    podRepo.update(podId, { lastCorrectionMessage: null });
    pendingUpdateFromBaseIntents.delete(podId);
    const validatedPod = transition(s2, 'validated', { prUrl });
    refreshReadiness(podId, {
      advisoryQaInFlight:
        validationConfig.advisoryBrowserQaEnabled && !!validationEngine.runAdvisoryBrowserQa,
    });
    if (!deliveryHeld && !fixParent) maybeTriggerDependents(validatedPod);
    await runAdvisoryAfterValidation(
      podId,
      validationConfig,
      result,
      validationRecord?.id,
      validatedPod,
    );
    advisoryPublicationOwnership(validatedPod, result, validationRecord?.id).assertCurrent();
    const postAdvisoryPod = podRepo.getOrThrow(podId);
    if (isTerminalState(postAdvisoryPod.status) || postAdvisoryPod.status === 'killing') {
      return;
    }
    if (rewriteChecks && rewrite && !rewrite.repairId) {
      const assertRewriteCurrent = () =>
        advisoryPublicationOwnership(validatedPod, result, validationRecord?.id).assertCurrent();
      const { source } = await verifyApprovalRewriteSource(
        podRepo,
        postAdvisoryPod,
        worktreeManager,
        assertRewriteCurrent,
      );
      podRepo.approvalRewrites?.append(rewrite.id, 'checked', {
        head: source.head,
        tree: source.tree,
        validationHash: rewriteHash(postAdvisoryPod.lastValidationResult),
      });
      emitActivityStatus(
        podId,
        'Rebased source checks and review passed — ready for a new approval. No candidate publication or merge was requested.',
      );
    }
    if (checksOnly && postAdvisoryPod.containerId) {
      // Capture while this verified execution resource is still Running. Approval
      // can verify the exact receipt without a second cold resume just to read reports.
      const assertReportsCurrent = () =>
        advisoryPublicationOwnership(validatedPod, result, validationRecord?.id).assertCurrent();
      try {
        const artifactsPath = await collectArtifactSnapshot({
          containerManager: containerManagerFactory.get(postAdvisoryPod.executionTarget),
          containerId: postAdvisoryPod.containerId,
          artifactRoot: path.join(
            process.env.DATA_DIR ?? path.join(process.cwd(), '.autopod-data'),
            'artifacts',
            podId,
          ),
          generation: postAdvisoryPod.lifecycleGeneration,
          cycle: postAdvisoryPod.finalization?.cycle ?? 0,
          isCurrent: () => {
            try {
              assertReportsCurrent();
              return true;
            } catch {
              return false;
            }
          },
          excludes: APPROVAL_SNAPSHOT_EXCLUDES,
          wakeupTimeoutMs: 150_000,
        });
        assertReportsCurrent();
        podRepo.update(podId, { artifactsPath });
      } catch (err) {
        if (!checkpoint.binding.continuation || err instanceof ValidationSupersededError) throw err;
        assertReportsCurrent();
        // Let the checkpoint owner record the block even when a pod-row write
        // fails or an old path is already present. Do not attempt another row write.
        throw new RetainedCheckpointReportsError(err);
      }
    }
    if (!checksOnly && needsApprovalReportSnapshot(postAdvisoryPod)) {
      const assertReportsCurrent = () =>
        advisoryPublicationOwnership(validatedPod, result, validationRecord?.id).assertCurrent();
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
        return;
      }
    }
    if (!deliveryHeld && postAdvisoryPod.linkedPodId) {
      if (
        fixParent &&
        canonicalFixParent(podRepo, postAdvisoryPod)?.lifecycleGeneration !==
          fixParent.lifecycleGeneration
      )
        throw new ValidationSupersededError();
      await completeFixPodAfterPush(postAdvisoryPod);
      return;
    }
    if (postAdvisoryPod.containerId) {
      try {
        emitActivityStatus(podId, 'Stopping post-validation container…');
        await stopSandboxPreviewProxy(podId);
        const cm = containerManagerFactory.get(postAdvisoryPod.executionTarget);
        await cm.stop(postAdvisoryPod.containerId);
        logger.info({ podId }, 'Container stopped post-validation');
      } catch (err) {
        logger.warn({ err, podId }, 'Failed to stop container post-validation');
      }
    }
    if (!deliveryHeld && postAdvisoryPod.autoApprove) {
      emitActivityStatus(podId, 'Auto-approving…');
      logger.info({ podId }, 'Auto-approving pod after validation');
      setImmediate(() => {
        this.approveSession(podId, { automation: true }).catch((err) =>
          logger.warn({ err, podId }, 'Auto-approve failed'),
        );
      });
    }
  }
  return { completeValidationPass };
}
