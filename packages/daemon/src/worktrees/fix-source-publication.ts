import type { Pod } from '@autopod/shared';
import type { PrMergeStatus } from '../interfaces/pr-manager.js';
import type { BranchPublicationSource, WorktreeManager } from '../interfaces/worktree-manager.js';
import type { MergeJournal, MergeJournalEntry } from '../pods/merge-journal.js';
import type { PodRepository } from '../pods/pod-repository.js';
import type { SourcePublicationLedger } from '../pods/source-publication-ledger.js';
import {
  assertMergeRepository,
  assertMergeSource,
  assertMergeTarget,
  mergeReconciliation,
} from './merge-source-identity.js';

/** Never replace an uncertain/scheduled merge with a new source. */
export function assertFixPublicationAllowed(
  journal: MergeJournal,
  parent: Pod,
  entry: MergeJournalEntry,
): void {
  if ((entry.state !== 'planned' && entry.state !== 'pending') || entry.result?.autoMergeScheduled)
    mergeReconciliation('The earlier merge must be reconciled before publishing a fix.');
  // Also checks unresolved requests on the same provider PR from other lifecycles.
  journal.plan(
    parent,
    { ...parent, prUrl: entry.request.publicationPrUrl },
    entry.publicationId,
    entry.request.config,
  );
}

export async function publishFixSource(
  pods: PodRepository,
  parent: Pod,
  fix: Pod,
  repository: string,
  manager: WorktreeManager,
  pat: string | undefined,
  guard: {
    assertPrepared: (source: BranchPublicationSource) => void;
    assertCurrent: () => void;
    retry: boolean;
  },
): Promise<void> {
  const ledger = pods.sourcePublications;
  const journal = pods.mergeJournal;
  const entry = journal?.find(parent);
  if (!ledger || !journal || !entry || !fix.worktreePath)
    return mergeReconciliation('The parent delivery history is unavailable for fix publication.');
  assertFixPublicationAllowed(journal, parent, entry);
  const previousHandoff = ledger.fixForMerge(parent);
  const unsettled = previousHandoff?.publicationId !== entry.publicationId ? previousHandoff : null;
  if (
    unsettled &&
    (!guard.retry ||
      unsettled.confirmed ||
      unsettled.fixPodId !== fix.id ||
      unsettled.fixGeneration !== fix.lifecycleGeneration ||
      unsettled.worktreePath !== fix.worktreePath ||
      unsettled.priorMergeIntentId !== entry.id)
  )
    return mergeReconciliation(
      'The previous fix publication must be reconciled before another push.',
    );
  let publicationId: string | undefined;
  const receipt = await manager.pushBranch(fix.worktreePath, fix.branch, {
    force: true,
    expectedRemoteCommitSha: entry.request.config.expectedHeadSha,
    pat,
    expectedRepository: repository,
    onPrepared(source) {
      guard.assertPrepared(source);
      const currentEntry = journal.find(parent);
      if (currentEntry?.id !== entry.id)
        mergeReconciliation('Parent delivery changed before the fix could be published.');
      assertFixPublicationAllowed(journal, parent, currentEntry);
      assertMergeRepository(entry.request.config.expectedTarget, repository);
      assertMergeTarget(entry.request.config.expectedTarget, {
        repository: source.repository,
        branch: source.branch,
        baseBranch: fix.baseBranch ?? entry.request.config.expectedTarget.baseBranch,
      });
      if (unsettled) {
        assertMergeSource(unsettled.source.commitSha, source.commitSha);
        if (
          unsettled.source.treeSha !== source.treeSha ||
          unsettled.source.remoteRef !== source.remoteRef
        )
          mergeReconciliation('Retry source differs from the original fix publication.');
        publicationId = unsettled.publicationId;
      } else {
        publicationId = ledger.admitFix(parent, fix, source, entry.id);
      }
    },
  });
  if (!publicationId || !receipt)
    return mergeReconciliation('Fix publication requires a durable source receipt.');
  guard.assertCurrent();
  // If the original owner was superseded in flight, the parent can observe
  // the admitted handoff through its independent provider reconciliation.
  ledger.confirm(parent, publicationId, receipt);
  // Plan, do not merge. The parent's poller remains the sole delivery owner.
  journal.plan(parent, parent, publicationId, {
    ...entry.request.config,
    expectedHeadSha: receipt.commitSha,
  });
}

/** Recover the push→receipt→plan crash windows using source-bound provider evidence. */
export function reconcileFixPublication(
  journal: MergeJournal,
  ledger: SourcePublicationLedger,
  parent: Pod,
  entry: MergeJournalEntry,
  status: PrMergeStatus,
): MergeJournalEntry {
  const handoff = ledger.fixForMerge(parent);
  if (!handoff || handoff.publicationId === entry.publicationId) return entry;
  if (handoff.priorMergeIntentId !== entry.id)
    return mergeReconciliation('The fix publication belongs to a different parent merge intent.');
  assertFixPublicationAllowed(journal, parent, entry);
  assertMergeSource(handoff.source.commitSha, status.headSha);
  assertMergeTarget(entry.request.config.expectedTarget, status.sourceTarget ?? {});
  if (!handoff.confirmed) {
    ledger.confirm(parent, handoff.publicationId, {
      ...handoff.source,
      observedRemoteCommitSha: handoff.source.commitSha,
      observedAt: new Date().toISOString(),
    });
  }
  return journal.plan(parent, parent, handoff.publicationId, {
    ...entry.request.config,
    expectedHeadSha: handoff.source.commitSha,
  });
}
