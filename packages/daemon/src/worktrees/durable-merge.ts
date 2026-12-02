import type { Pod } from '@autopod/shared';
import type {
  MergePrConfig,
  MergePrResult,
  PrManager,
  PrMergeStatus,
} from '../interfaces/pr-manager.js';
import type { WorktreeManager } from '../interfaces/worktree-manager.js';
import type { MergeJournal, MergeJournalEntry } from '../pods/merge-journal.js';
import type { SourcePublicationLedger } from '../pods/source-publication-ledger.js';
import type { ConfirmedSourcePublication } from './durable-source-publication.js';
import { GitHubDraftMergeRefusal } from './github-draft-gate.js';
import {
  assertMergeSource,
  assertMergeTarget,
  mergeReconciliation,
} from './merge-source-identity.js';
import { inspectionError, RetainedSourceInspectionError } from './source-inspection-diagnostic.js';

export function closedPrRecoveryReason(
  entry: MergeJournalEntry,
  status: Pod['status'] = 'merge_pending',
): string {
  const recovery =
    entry.state === 'merged'
      ? 'A source-bound merge is already recorded; reconcile the conflicting provider status before cleanup.'
      : entry.state === 'admitted' || entry.result?.autoMergeScheduled
        ? 'The recorded merge request remains unresolved; reconcile that request before retrying delivery.'
        : status === 'validated'
          ? 'Reopen the existing PR, then retry approval of the retained validated source.'
          : 'Reopen the existing PR, then use Resume to revalidate retained source before approving delivery.';
  return `PR closed without merging. Original resources retained. ${recovery}`;
}

/** An open/absent PR response never proves that an ambiguous mutation failed. */
export async function reconcileMerge(
  journal: MergeJournal,
  pod: Pod,
  entry: MergeJournalEntry,
  provider: PrManager,
  observedStatus?: PrMergeStatus,
): Promise<MergePrResult> {
  journal.check(pod, entry);
  if (entry.state === 'merged' && entry.result?.merged) {
    if (observedStatus) {
      assertMergeSource(entry.result.source?.headSha, observedStatus.headSha);
      assertMergeTarget(entry.result.source?.target, observedStatus.sourceTarget ?? {});
    }
    return entry.result;
  }
  const status =
    observedStatus ??
    (await provider.getPrStatus({
      prUrl: entry.request.config.prUrl,
      worktreePath: pod.worktreePath ?? undefined,
    }));
  if (status.merged === false && status.open === false) {
    journal.observeStatus(entry.id, status);
    journal.check(pod, entry);
    return mergeReconciliation(closedPrRecoveryReason(entry, pod.status));
  }
  if (status.merged !== true || !status.headSha || !status.sourceTarget)
    return mergeReconciliation(
      'The earlier merge is not confirmed for its admitted source and target.',
    );
  assertMergeTarget(entry.request.config.expectedTarget, status.sourceTarget);
  if (
    status.headSha !== entry.request.config.expectedHeadSha &&
    !status.open &&
    provider.verifyMergedSourceAncestry
  ) {
    const proof = await provider.verifyMergedSourceAncestry({
      prUrl: entry.request.config.prUrl,
      publishedHeadSha: entry.request.config.expectedHeadSha,
      mergedHeadSha: status.headSha,
      expectedTarget: entry.request.config.expectedTarget,
    });
    if (proof) {
      journal.observeDescendant(entry.id, status, proof);
      journal.check(pod, entry);
      return {
        merged: true,
        autoMergeScheduled: false,
        source: {
          headSha: status.headSha,
          target: status.sourceTarget,
          observedAt: proof.observedAt,
        },
      };
    }
  }
  const result: MergePrResult = {
    merged: true,
    autoMergeScheduled: false,
    source: {
      headSha: status.headSha,
      target: status.sourceTarget,
      observedAt: new Date().toISOString(),
    },
  };
  if (entry.attemptId) journal.observe(entry.attemptId, result, 'provider_lookup');
  else journal.observeDisposition(entry.id, result);
  journal.check(pod, entry);
  return result;
}

export async function mergePublishedSource(
  journal: MergeJournal,
  pod: Pod,
  publicationPod: Pod,
  publication: ConfirmedSourcePublication,
  provider: PrManager,
  config: MergePrConfig,
): Promise<MergePrResult> {
  const previous = journal.find(pod);
  if (
    previous &&
    ((previous.state !== 'pending' && previous.state !== 'planned') ||
      previous.result?.autoMergeScheduled)
  ) {
    if (
      previous.publicationId !== publication.publicationId ||
      previous.request.config.squash !== (config.squash === true)
    )
      return mergeReconciliation(
        'The earlier merge source or method requires reconciliation before another request.',
      );
    return reconcileMerge(journal, pod, previous, provider);
  }
  let attemptId: string | undefined;
  // Preserve the original requested identity separately from the provider's object.
  const expected = {
    ...config,
    expectedTarget: config.expectedTarget ? { ...config.expectedTarget } : undefined,
  };
  try {
    const result = await provider.mergePr({
      ...config,
      expectedTarget: config.expectedTarget ? { ...config.expectedTarget } : undefined,
      onPrepared() {
        config.onPrepared?.();
        if (attemptId)
          return mergeReconciliation('The provider attempted merge admission more than once.');
        attemptId = journal.claim(pod, publicationPod, publication.publicationId, expected);
      },
    });
    if (!attemptId)
      return mergeReconciliation('The provider did not establish durable merge admission.');
    journal.observe(attemptId, result, 'merge_response');
    const admitted = journal.find(pod);
    if (!admitted)
      return mergeReconciliation('The merge lifecycle changed before confirmation was consumed.');
    journal.check(pod, admitted);
    return result;
  } catch (error) {
    if (attemptId) {
      const admitted = journal.find(pod);
      if (admitted) {
        try {
          return await reconcileMerge(journal, pod, admitted, provider);
        } catch (reconciliationError) {
          if (error instanceof GitHubDraftMergeRefusal)
            return mergeReconciliation(
              `${error.message} The admitted merge request remains unresolved; this refusal does not authorize replay.`,
            );
          throw reconciliationError;
        }
      }
    }
    throw error;
  }
}

/** Durable proof of the published source, independent of a disposable checkout. */
export function confirmedMergeSource(
  journal: MergeJournal,
  publications: SourcePublicationLedger | undefined,
  pod: Pod,
  entry: MergeJournalEntry,
): ConfirmedSourcePublication {
  journal.check(pod, entry);
  const source = publications?.confirmedForMerge(
    { ...pod, prUrl: entry.request.publicationPrUrl },
    pod,
    entry.publicationId,
  );
  if (!source) return mergeReconciliation('Confirmed source publication is unavailable.');
  return { ...source, publicationId: entry.publicationId };
}

/** Read-only proof before retrying an original source or releasing local resources. */
export async function inspectRetainedMergeSource(
  journal: MergeJournal,
  publications: SourcePublicationLedger | undefined,
  pod: Pod,
  entry: MergeJournalEntry,
  manager: WorktreeManager,
): Promise<ConfirmedSourcePublication> {
  if (!pod.worktreePath) throw inspectionError('path_not_bound', 'binding');
  if (!manager.inspectSource) throw inspectionError('inspection_unavailable', 'snapshot');
  const source = confirmedMergeSource(journal, publications, pod, entry);
  const snapshot = await manager
    .inspectSource(pod.worktreePath, pod.branch)
    .catch((error: unknown) => {
      if (error instanceof RetainedSourceInspectionError) throw error;
      throw inspectionError('inspection_unavailable', 'snapshot');
    });
  journal.check(pod, entry);
  if (!snapshot.worktreeClean) throw inspectionError('dirty_worktree', 'snapshot');
  if (snapshot.branch !== source.branch) throw inspectionError('wrong_branch', 'snapshot');
  if (snapshot.commitSha !== source.commitSha) throw inspectionError('head_changed', 'snapshot');
  if (snapshot.treeSha !== source.treeSha) throw inspectionError('tree_changed', 'snapshot');
  if (manager.inspectSourceAdoption) {
    const strict = await manager
      .inspectSourceAdoption(pod.worktreePath, pod.branch)
      .catch((error: unknown) => {
        if (error instanceof RetainedSourceInspectionError) throw error;
        throw inspectionError('strict_identity_unverified', 'strict_adoption');
      });
    journal.check(pod, entry);
    if (
      !strict.worktreeClean ||
      strict.commitSha !== snapshot.commitSha ||
      strict.treeSha !== snapshot.treeSha ||
      strict.branch !== snapshot.branch
    )
      throw inspectionError('strict_identity_unverified', 'strict_adoption');
  }
  journal.check(pod, entry);
  return { ...source, publicationId: entry.publicationId };
}
