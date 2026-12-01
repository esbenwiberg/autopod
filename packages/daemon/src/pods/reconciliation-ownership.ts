import type { PodRepository } from './pod-repository.js';
import { assertValidationMutationSettled } from './validation-recovery-policy.js';

export const UNRESOLVED_EXECUTION_RECOVERY_MESSAGE =
  'Recovery paused: task execution or cleanup ownership remains unresolved. Source and resources are retained. Verify the original execution/resource identity and observed termination before retrying; restart or elapsed time is not proof.';

/** Restart/wake is not evidence that a saved worker or cleanup request has stopped. */
export function retainUnresolvedReconciliation(
  podId: string,
  podRepo: PodRepository,
  trigger: 'restart' | 'wake' = 'restart',
): boolean {
  try {
    // A restart is not a new provisioning/validation grant for this exact mode.
    if (podRepo.retainedCheckpoints?.latest(podId)?.savedHost) return true;
    podRepo.retainedFinalizations?.assertAvailable(podId);
    const pod = podRepo.getOrThrow(podId);
    const rewrite = podRepo.approvalRewrites?.latest(pod);
    if (rewrite?.activated && pod.status !== 'queued') {
      podRepo.update(podId, {
        lastRecoveryTrigger: trigger,
        lastCorrectionMessage: `Approval rewrite ${rewrite.id} retains this exact checks invocation. Inspect source-recovery and execution/retry evidence; restart does not authorize a coding agent or another validation dispatch.`,
      });
      return true;
    }
    if (!podRepo.taskExecutions || !podRepo.deletionOwnership)
      throw new Error('Ownership evidence unavailable');
    assertValidationMutationSettled(podRepo, podId);
    podRepo.taskExecutions.assertCanDelete(podId);
    podRepo.deletionOwnership.assertTaskAvailable(podId);
    return false;
  } catch {
    // A failed ownership read is also not permission to replace resources. Do not
    // report the pod killed if even this bounded diagnostic cannot be persisted.
    try {
      podRepo.update(podId, {
        lastRecoveryTrigger: trigger,
        lastCorrectionMessage: UNRESOLVED_EXECUTION_RECOVERY_MESSAGE,
      });
    } catch {
      // Keep the resource untouched even when the database cannot accept a hint.
    }
    return true;
  }
}
