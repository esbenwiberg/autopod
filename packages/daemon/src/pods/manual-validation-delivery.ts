import { AutopodError, type OperatorActor, type Pod, type ValidationWaiver } from '@autopod/shared';
import { configurationDigest } from '../configuration/configuration-digest.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import type { BranchPublicationSource, WorktreeManager } from '../interfaces/worktree-manager.js';
import { inspectCheckpointSource } from '../worktrees/checkpoint-source-identity.js';
import { publishSource } from '../worktrees/durable-source-publication.js';
import { sourceCommit } from '../worktrees/merge-source-identity.js';
import { buildValidationWaiver } from './approval-policy.js';
import { requiresCheckedDelivery } from './checked-delivery-policy.js';
import type { PodRepository, PodUpdates } from './pod-repository.js';
import { recoveryCheckHash } from './recovery-fork-checks.js';
import { assertTaskExecutionTerminationVerified } from './task-execution-ledger.js';
import { ValidationSupersededError } from './validation-ownership.js';
import { assertValidationMutationSettled } from './validation-recovery-policy.js';
import { publicSourceRepository } from './validation-source-evidence.js';

type Decision = NonNullable<ValidationWaiver['manualDelivery']>;
type Profile = Pick<PodExecutionSettings, 'repoUrl' | 'defaultBranch'>;

export function assertHumanValidationDecision(
  actor: OperatorActor,
): asserts actor is Extract<OperatorActor, { type: 'human' }> {
  if (actor.type !== 'human' || !actor.userId.trim())
    throw new AutopodError(
      'An authenticated human must request and approve delivery without passing validation.',
      'CHECKED_DELIVERY_REQUIRED',
      409,
    );
}

export function manualSkipActor(pod: Pod) {
  const actor = pod.skipValidationActor;
  return pod.skipValidation &&
    actor?.type === 'human' &&
    actor.userId.trim() &&
    actor.manualSkipGeneration === pod.lifecycleGeneration
    ? actor
    : null;
}

function blocked(detail: string): never {
  throw new AutopodError(detail, 'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED', 409);
}

function binding(pod: Pod, profile: Profile) {
  return configurationDigest([
    pod.id,
    pod.lifecycleGeneration,
    pod.finalization?.cycle ?? null,
    pod.launchConfigDigest,
    pod.task,
    pod.executionTarget,
    pod.options,
    pod.containerId,
    pod.worktreePath,
    pod.branch,
    pod.baseBranch ?? profile.defaultBranch ?? 'main',
    pod.prUrl,
    profile.repoUrl ? publicSourceRepository(profile.repoUrl) : null,
    recoveryCheckHash(pod.lastValidationResult),
  ]);
}

export function assertManualValidationEligible(pod: Pod, repo: PodRepository) {
  repo.deletionOwnership?.assertTaskAvailable(pod.id);
  repo.sourceAdoptions?.assertDeliveryAllowed(pod.id);
  assertTaskExecutionTerminationVerified(repo.taskExecutions, pod.id);
  assertValidationMutationSettled(repo, pod.id);
  if (
    !requiresCheckedDelivery(pod) ||
    pod.options.agentMode !== 'auto' ||
    pod.worktreeCompromised ||
    !pod.worktreePath ||
    repo.taskExecutions?.hasActiveRun(pod.id) ||
    repo.hasUnansweredDecision?.(pod.id) ||
    pod.pendingEscalation ||
    repo.completionJournal?.hasImplementationHold(pod.id) ||
    repo.approvalRewrites?.latest(pod) ||
    repo.sourcePublications?.pending?.(pod)
  )
    blocked(
      'Delivery without passing checks requires settled, uncompromised saved source and no pending decision, rewrite or publication. Review Recovery first.',
    );
}

export async function prepareManualValidationWaiver(input: {
  pod: Pod;
  podRepo: PodRepository;
  profile: Profile;
  worktreeManager: WorktreeManager;
  actor: OperatorActor;
  reason: string;
  kind: Decision['kind'];
}): Promise<Partial<PodUpdates>> {
  const { pod, podRepo, profile, worktreeManager, actor, reason, kind } = input;
  assertHumanValidationDecision(actor);
  const identity = binding(pod, profile);
  const assertCurrent = () => {
    const current = podRepo.getOrThrow(pod.id);
    assertManualValidationEligible(current, podRepo);
    if (
      current.status !== pod.status ||
      current.failureReason !== pod.failureReason ||
      binding(current, profile) !== identity ||
      (kind === 'skip' &&
        configurationDigest(manualSkipActor(current)) !== configurationDigest(actor))
    )
      blocked('The task or its validation changed. Review the current source before trying again.');
  };

  assertCurrent();
  const worktreePath = pod.worktreePath ?? '';
  const source = await worktreeManager.inspectSourceAdoption?.(worktreePath, pod.branch);
  assertCurrent();
  if (
    !source?.worktreeClean ||
    source.branch !== pod.branch ||
    !sourceCommit(source.commitSha) ||
    !sourceCommit(source.treeSha)
  )
    blocked(
      'No clean, exact saved Git source is available. Review Recovery before overriding validation.',
    );
  let savedSource = '';
  if (pod.executionTarget === 'sandbox') {
    // A clean host checkout may still be the original base. Require a verified,
    // promoted capture that matches its current bytes, not a guessed host HEAD.
    const checkpoint = await podRepo.savedWorkspaceCheckpoints?.latestVerified(pod.id);
    assertCurrent();
    const saved = checkpoint?.result;
    if (
      !checkpoint?.verifiedAt ||
      checkpoint.error ||
      !saved?.transferVerified ||
      !saved.bundleVerified ||
      !saved.hostImported ||
      !saved.lineageVerified ||
      !saved.promoted ||
      !saved.materialized ||
      saved.snapshotCommit !== source.commitSha ||
      saved.snapshotTree !== source.treeSha
    )
      blocked(
        'No verified sandbox checkpoint matches the saved branch. Review Recovery; unsaved workspace changes cannot be published.',
      );
    await inspectCheckpointSource({
      podId: pod.id,
      worktreePath,
      branch: pod.branch,
      head: saved.snapshotCommit,
      tree: saved.snapshotTree,
      worktreeManager,
      assertCurrent,
    });
    savedSource =
      ' Uses saved Git checkpoint only; uncaptured workspace files and reports are not included.';
  }
  assertCurrent();
  const previousBlocker = pod.validationWaiver?.previousBlocker ?? pod.failureReason?.trim();
  return {
    skipValidation: false,
    skipValidationActor: null,
    failureReason: null,
    validationWaiver: {
      ...buildValidationWaiver(pod.lastValidationResult, reason + savedSource, actor),
      ...(previousBlocker ? { previousBlocker } : {}),
      manualDelivery: {
        kind,
        binding: identity,
        commitSha: source.commitSha,
        treeSha: source.treeSha,
      },
    },
  };
}

export function assertManualDeliveryBound(pod: Pod, profile: Profile, decision: Decision) {
  const waiver = pod.validationWaiver;
  if (
    waiver?.actor?.type !== 'human' ||
    !waiver.actor.userId.trim() ||
    !waiver.reason.trim() ||
    configurationDigest(waiver.manualDelivery ?? null) !== configurationDigest(decision) ||
    binding(pod, profile) !== decision.binding
  )
    blocked(
      'The manual validation decision no longer matches this exact task and validation. Review the current source and record a new decision.',
    );
}

export async function finishManualValidationSkip(input: {
  pod: Pod;
  podRepo: PodRepository;
  profile: Profile;
  worktreeManager: WorktreeManager;
  transition: (
    pod: Pod,
    status: 'validated' | 'review_required',
    updates: Partial<PodUpdates>,
  ) => Pod;
  emitActivityStatus(podId: string, message: string): void;
}): Promise<Pod | null> {
  const { pod, podRepo, profile, transition, emitActivityStatus } = input;
  const actor = manualSkipActor(pod);
  if (!actor) return null;
  const originalBinding = binding(pod, profile);
  const originalActor = configurationDigest(actor);
  const currentSettlement = () => {
    const current = podRepo.getOrThrow(pod.id);
    // Returning null permits the caller to continue the validation pipeline.
    // That is safe for a cancelled skip, but never for a replacement run.
    if (
      current.status !== pod.status ||
      current.failureReason !== pod.failureReason ||
      binding(current, profile) !== originalBinding
    )
      throw new ValidationSupersededError();
    return current;
  };
  let updates: Partial<PodUpdates>;
  try {
    updates = await prepareManualValidationWaiver({
      ...input,
      actor,
      kind: 'skip',
      reason: 'Operator deferred Autopod validation.',
    });
  } catch (error) {
    if (!(error instanceof AutopodError)) throw error;
    const current = currentSettlement();
    if (configurationDigest(manualSkipActor(current)) !== originalActor) return null;
    const parked = transition(current, 'review_required', {
      failureReason: error.message,
      skipValidation: false,
      skipValidationActor: null,
    });
    emitActivityStatus(pod.id, error.message);
    return parked;
  }
  const current = currentSettlement();
  if (configurationDigest(manualSkipActor(current)) !== originalActor) return null;
  assertManualValidationEligible(current, podRepo);
  const waiver = updates.validationWaiver;
  if (!waiver?.manualDelivery) blocked('Manual validation decision is missing.');
  assertManualDeliveryBound(
    { ...current, validationWaiver: waiver },
    profile,
    waiver.manualDelivery,
  );
  const ready = transition(current, 'validated', updates);
  emitActivityStatus(
    pod.id,
    'Validation deferred — review the saved source and approve when ready. Checks have not been marked passed.',
  );
  return ready;
}

export function assertManualPublicationSource(
  pod: Pod,
  profile: Profile,
  decision: Decision,
  source: Pick<BranchPublicationSource, 'worktreeClean' | 'branch' | 'commitSha' | 'treeSha'>,
) {
  assertManualDeliveryBound(pod, profile, decision);
  if (
    !source.worktreeClean ||
    source.branch !== pod.branch ||
    source.commitSha !== decision.commitSha ||
    source.treeSha !== decision.treeSha
  )
    blocked(
      'Saved source changed after the manual validation decision. No new publication was admitted.',
    );
}

export async function inspectManualPublicationSource(
  pod: Pod,
  profile: Profile,
  decision: Decision,
  worktreeManager: WorktreeManager,
  assertCurrent: () => void,
) {
  assertCurrent();
  const source = await worktreeManager.inspectSourceAdoption?.(pod.worktreePath ?? '', pod.branch);
  assertCurrent();
  if (!source) blocked('Exact saved Git source could not be inspected.');
  assertManualPublicationSource(pod, profile, decision, source);
}

/** Called only from explicit approval, never as a fallback from automated checked publication. */
export async function publishManuallyWaivedSource(input: {
  pod: Pod;
  podRepo: PodRepository;
  profile: PodExecutionSettings;
  worktreeManager: WorktreeManager;
  pat?: string;
  pushOptions?: { force?: boolean; expectedRemoteCommitSha?: string };
  assertCurrent(): void;
  decision: Decision;
}) {
  const { pod, podRepo, profile, worktreeManager, decision } = input;
  const ledger = podRepo.sourcePublications;
  const repository = profile.repoUrl;
  if (!ledger || !repository) blocked('Durable source publication is unavailable.');
  if (pod.prUrl) podRepo.mergeJournal?.assertPublicationAllowed?.(pod.prUrl);
  const assertCurrent = () => {
    input.assertCurrent();
    const current = podRepo.getOrThrow(pod.id);
    assertManualValidationEligible(current, podRepo);
    assertManualDeliveryBound(current, profile, decision);
  };
  const verifySource = (source: Parameters<typeof assertManualPublicationSource>[3]) => {
    assertCurrent();
    assertManualPublicationSource(pod, profile, decision, source);
  };
  assertCurrent();
  // Check before invoking the adapter, and again in its synchronous durable
  // admission callback. Reconciliation may observe only the same bound source.
  await inspectManualPublicationSource(pod, profile, decision, worktreeManager, assertCurrent);
  const publication = await publishSource(
    ledger,
    pod,
    repository,
    worktreeManager,
    { ...input.pushOptions, pat: input.pat },
    verifySource,
  );
  assertCurrent();
  return publication;
}
