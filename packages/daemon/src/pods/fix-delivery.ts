import { AutopodError, type Pod } from '@autopod/shared';
import { atomicPodChange } from '../db/unit-of-work.js';
import type { BranchPublicationSource } from '../interfaces/worktree-manager.js';
import {
  assertFixPublicationAllowed,
  publishFixSource,
} from '../worktrees/fix-source-publication.js';
import { assertMergeRepository, mergeReconciliation } from '../worktrees/merge-source-identity.js';
import { formatRebaseConflictReason } from './delivery-policy.js';
import type { FixDeliveryCaptured } from './fix-contracts.js';
import { canonicalFixParent, fixPublicationBlockReason } from './fix-policy.js';
import { recoveryCheckHash } from './recovery-fork-checks.js';
import { isTerminalState } from './state-machine.js';
import { ValidationSupersededError } from './validation-ownership.js';
import { captureValidationDispatchGuard } from './validation-recovery-policy.js';
import {
  changedValidationSource,
  dirtyValidationSource,
  unavailableValidationSource,
  validationSourceError,
} from './validation-source-evidence.js';

function assertExactFixSource(
  source: Pick<BranchPublicationSource, 'commitSha' | 'treeSha' | 'branch'> & {
    worktreeClean: boolean;
  },
  checked: { head: string; tree: string },
  branch: string,
) {
  if (!source.worktreeClean) validationSourceError(dirtyValidationSource);
  if (
    source.commitSha !== checked.head ||
    source.treeSha !== checked.tree ||
    source.branch !== branch
  )
    validationSourceError(changedValidationSource);
}

export function createFixDelivery(captured: FixDeliveryCaptured) {
  const {
    assertGuidanceCollected,
    executionForPod,
    podRepo,
    logger,
    emitActivityStatus,
    mergeQueue,
    worktreeManager,
    resolveGitCredential,
    parkFixPodDeliveryFailure,
    postFixPodReviewFeedbackReplies,
    cleanupContainer,
    transition,
    eventBus,
  } = captured;
  async function completeFixPodAfterPush(
    fixPod: Pod,
    {
      assertManualSource,
      retry = false,
    }: { assertManualSource?: (source: BranchPublicationSource) => void; retry?: boolean } = {},
  ): Promise<void> {
    const assertCurrent = captureValidationDispatchGuard(podRepo, fixPod);
    assertGuidanceCollected(fixPod.id);
    const podId = fixPod.id;
    const profile = executionForPod(fixPod);
    const baseBranch = fixPod.baseBranch ?? profile.defaultBranch ?? 'main';
    const branch = fixPod.branch ?? '';
    const worktreePath = fixPod.worktreePath;
    const canonicalParent = canonicalFixParent(podRepo, fixPod);
    const validationHash = recoveryCheckHash(fixPod.lastValidationResult);
    let branchPushed = false;
    const sameParentAttempt = (parent: Pod | null) =>
      parent?.id === canonicalParent?.id &&
      parent?.lifecycleGeneration === canonicalParent?.lifecycleGeneration &&
      parent?.prFixAttempts === canonicalParent?.prFixAttempts &&
      parent?.prUrl === canonicalParent?.prUrl &&
      parent?.branch === canonicalParent?.branch &&
      parent?.baseBranch === canonicalParent?.baseBranch;
    const linkedParentIsTerminal = () =>
      fixPod.linkedPodId !== null && isTerminalState(podRepo.getOrThrow(fixPod.linkedPodId).status);
    const assertFixBinding = (current: Pod) => {
      if (
        current.linkedPodId !== fixPod.linkedPodId ||
        current.task !== fixPod.task ||
        current.prUrl !== fixPod.prUrl ||
        current.launchConfigDigest !== fixPod.launchConfigDigest ||
        current.finalization?.cycle !== fixPod.finalization?.cycle ||
        current.fixIteration !== fixPod.fixIteration ||
        recoveryCheckHash(current.lastValidationResult) !== validationHash
      )
        throw new ValidationSupersededError();
      if (canonicalParent && !sameParentAttempt(canonicalFixParent(podRepo, current)))
        throw new ValidationSupersededError();
      return current;
    };
    const assertFixCurrent = () => assertFixBinding(assertCurrent());
    const recordCheckedBlock = (child: Pod, detail: string) => {
      const parent = atomicPodChange(podRepo, () => {
        const owner = canonicalFixParent(podRepo, child);
        if (!sameParentAttempt(owner)) return null;
        podRepo.update(podId, { failureReason: detail });
        if (owner?.status !== 'merge_pending' || child.lastValidationResult?.overall !== 'pass')
          return null;
        const reason = fixPublicationBlockReason(podId, detail);
        if (owner.mergeBlockReason === reason) return null;
        podRepo.update(owner.id, { mergeBlockReason: reason });
        return { parentId: owner.id, reason };
      });
      if (parent) emitActivityStatus(parent.parentId, parent.reason);
      emitActivityStatus(podId, detail);
    };

    if (linkedParentIsTerminal()) {
      if (assertManualSource)
        mergeReconciliation('The parent PR no longer accepts new fix delivery.');
      logger.info(
        { podId, parentId: fixPod.linkedPodId },
        'Skipping fix-pod delivery because linked parent is already terminal',
      );
      emitActivityStatus(podId, 'Linked parent is already complete; skipping branch delivery');
    } else if (worktreePath && branch) {
      let assertPublicationOwner = assertFixCurrent;
      try {
        const predecessor = canonicalParent && podRepo.mergeJournal?.find(canonicalParent);
        const checked =
          canonicalParent && !assertManualSource
            ? podRepo.validationSources?.checked(assertFixCurrent(), profile)
            : null;
        if (canonicalParent && !assertManualSource && !checked)
          validationSourceError('Checked fix publication evidence is unavailable.');

        await mergeQueue.enqueueMerge(profile.repoUrl ?? null, baseBranch, async () => {
          const current = assertFixCurrent();
          if (linkedParentIsTerminal()) {
            if (assertManualSource)
              mergeReconciliation('The parent PR no longer accepts new fix delivery.');
            logger.info(
              { podId, parentId: fixPod.linkedPodId },
              'Skipping queued fix-pod delivery because linked parent became terminal',
            );
            return;
          }

          const parent = fixPod.linkedPodId ? podRepo.getOrThrow(fixPod.linkedPodId) : null;
          const journal = podRepo.mergeJournal;
          const entry = parent && journal?.find(parent);
          if (canonicalParent && entry?.id !== predecessor?.id)
            throw new ValidationSupersededError();
          if (!parent || !journal || !entry || !profile.repoUrl)
            return mergeReconciliation(
              'The parent delivery history is unavailable for fix publication.',
            );
          if (canonicalParent) {
            const target = entry.request.config.expectedTarget;
            assertMergeRepository(target, profile.repoUrl);
            if (baseBranch !== target.baseBranch)
              mergeReconciliation('The fix base differs from the parent merge target.');
          }
          assertFixPublicationAllowed(journal, parent, entry);
          const handoff = podRepo.sourcePublications?.fixForMerge(parent);
          if (!retry && handoff && handoff.publicationId !== entry.publicationId)
            return mergeReconciliation(
              'The previous fix publication must be reconciled before another rebase.',
            );

          assertPublicationOwner = () => {
            const child = assertFixCurrent();
            const owner = podRepo.getOrThrow(parent.id);
            if (
              owner.lifecycleGeneration !== parent.lifecycleGeneration ||
              owner.status !== parent.status ||
              journal.find(owner)?.id !== entry.id
            )
              throw new ValidationSupersededError();
            return child;
          };
          if (canonicalParent) {
            const checkpoint = podRepo.retainedCheckpoints?.latest(podId);
            if (
              checkpoint?.activated?.generation === current.lifecycleGeneration ||
              podRepo.approvalRewrites?.latest(current) ||
              podRepo.recoveryForks?.child(podId)
            )
              validationSourceError('The selected source is held for its own delivery workflow.');
            podRepo.sourceAdoptions?.assertDeliveryAllowed(podId);
          }

          if (checked) {
            const source = await worktreeManager.inspectSourceAdoption?.(worktreePath, branch);
            assertPublicationOwner();
            if (!source) validationSourceError(unavailableValidationSource);
            assertExactFixSource(source, checked, branch);
          }

          const pat = await resolveGitCredential(profile);
          assertPublicationOwner();
          // Ordinary GitHub delivery preserves the exact checked head and lets
          // the parent/provider own mergeability. ADO still requires base
          // ancestry, but replay cannot reuse or replace the checked source.
          // A waiver or retry of an admitted push must keep its original source.
          if (
            !assertManualSource &&
            (!checked || profile.prProvider === 'ado') &&
            (!handoff || handoff.publicationId === entry.publicationId)
          ) {
            emitActivityStatus(
              podId,
              checked
                ? `Checking ancestry of origin/${baseBranch}…`
                : `Rebasing onto origin/${baseBranch}…`,
            );
            const rebase = await worktreeManager.rebaseOntoBase({
              worktreePath,
              baseBranch,
              pat,
              ...(checked ? { requireUnchanged: true } : {}),
            });
            assertFixCurrent();
            if (linkedParentIsTerminal()) return;
            assertPublicationOwner();
            if (!rebase.rebased) {
              const reason = formatRebaseConflictReason(baseBranch, rebase.conflicts);
              if (checked) validationSourceError(reason);
              throw new AutopodError(reason, 'GIT_REBASE_CONFLICT', 409);
            }
          }

          await publishFixSource(podRepo, parent, fixPod, profile.repoUrl, worktreeManager, pat, {
            retry,
            assertCurrent: assertPublicationOwner,
            assertPrepared(source) {
              const child = assertPublicationOwner();
              assertManualSource?.(source);
              if (checked) {
                if (
                  podRepo.validationSources?.checked(child, profile).validationId !==
                  checked.validationId
                )
                  throw new ValidationSupersededError();
                assertExactFixSource(source, checked, branch);
              }
              if (canonicalParent)
                podRepo.sourcePublications?.assertDeliveryAllowed?.(
                  child,
                  source,
                  checked?.validationId,
                );
            },
          });
          assertFixCurrent();
          branchPushed = true;
          emitActivityStatus(
            podId,
            assertManualSource
              ? 'Fix branch pushed with a human validation override'
              : 'Fix branch pushed',
          );
        });
      } catch (err) {
        if (assertManualSource) throw err;
        if (err instanceof ValidationSupersededError) return;
        // An adapter can fail after custody changes, before reaching onPrepared.
        let current: Pod;
        try {
          current = assertPublicationOwner();
        } catch {
          return;
        }
        if (canonicalParent && err instanceof AutopodError) {
          recordCheckedBlock(current, err.message);
          return;
        }
        if (canonicalParent)
          recordCheckedBlock(
            current,
            'Git transport failed; inspect the retained fix and publication evidence before any retry.',
          );
        parkFixPodDeliveryFailure(current, err);
        return;
      }
    } else if (canonicalParent) {
      const failureReason = 'Fix delivery requires an available checked worktree and branch.';
      recordCheckedBlock(assertFixCurrent(), failureReason);
      return;
    }

    assertFixCurrent();
    if (branchPushed) {
      await postFixPodReviewFeedbackReplies(podRepo.getOrThrow(podId));
    }

    assertFixCurrent();
    emitActivityStatus(podId, 'Fix pod complete — parent poller owns the merge');
    await cleanupContainer(fixPod, 'fix-pod-pushed', 'kill', assertFixCurrent);
    // Sandbox cleanup may clear its own container ID. The cleanup callback
    // fences release before that synchronous update.
    const afterCleanup = podRepo.getOrThrow(podId);
    const completionAnchor =
      fixPod.executionTarget === 'sandbox' && afterCleanup.containerId === null
        ? { ...fixPod, containerId: null }
        : fixPod;
    const approved = transition(
      assertFixBinding(captureValidationDispatchGuard(podRepo, completionAnchor)()),
      'approved',
      {
        failureReason: null,
      },
    );
    const merging = transition(approved, 'merging');
    const completed = transition(merging, 'complete', {
      completedAt: new Date().toISOString(),
    });

    eventBus.emit({
      type: 'pod.completed',
      timestamp: new Date().toISOString(),
      podId,
      finalStatus: 'complete',
      summary: {
        id: podId,
        profileName: completed.profileName,
        task: completed.task,
        status: 'complete',
        model: completed.model,
        runtime: completed.runtime,
        duration: completed.startedAt ? Date.now() - new Date(completed.startedAt).getTime() : null,
        filesChanged: completed.filesChanged,
        createdAt: completed.createdAt,
      },
    });

    logger.info(
      { podId, parentId: fixPod.linkedPodId },
      'Fix pod completed after push — parent merge poller will re-attempt merge',
    );
  }
  return { completeFixPodAfterPush };
}
