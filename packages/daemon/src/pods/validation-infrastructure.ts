import type { Pod, ValidationResult } from '@autopod/shared';
import type { Logger } from 'pino';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { PodRepository, PodUpdates } from './pod-repository.js';
import type { TaskRetryBlockedError } from './task-retry-ledger.js';
import { requiresValidationSettlement } from './validation-recovery-policy.js';

interface ValidationInfrastructureDependencies {
  logger: Pick<Logger, 'info' | 'warn'>;
  podRepo: Pick<PodRepository, 'update' | 'retainedCheckpoints'>;
  containerManagerFactory: { get(target: Pod['executionTarget']): ContainerManager };
  transition(pod: Pod, to: 'review_required', extraUpdates?: Partial<PodUpdates>): Pod;
  stopSandboxPreviewProxy(podId: string): Promise<void>;
  emitActivityStatus(podId: string, message: string): void;
  savedHostChecksRolloutQualified?(): boolean;
}

export function isValidationInfrastructureOnlyFailure(result: ValidationResult): boolean {
  return result.overall === 'fail' && result.infrastructureFailure !== undefined;
}

const factOperationLabels = {
  'artifact-stat': 'Facts artifact existence check',
  'artifact-hash': 'Facts artifact hashing',
  command: 'Facts command',
  attachments: 'Facts attachment listing',
} as const;

export function validationInfrastructureFailureLabel(result: ValidationResult): string {
  const failure = result.infrastructureFailure;
  if (!failure) return 'Validation infrastructure failure';
  const diagnostic = result.operationDiagnostic;
  if (diagnostic?.operation === 'workspace_source_probe') return 'Workspace source not verified';
  if (diagnostic?.operation === 'reviewer_budget') return 'Reviewer reservation refused';
  if (diagnostic?.operation === 'reviewer_allocate') return 'Reviewer allocation failed';
  if (diagnostic?.operation === 'reviewer_execution') return 'Reviewer verdict unavailable';
  const factOperation =
    failure.phase === 'facts' && failure.factOperation
      ? factOperationLabels[failure.factOperation]
      : undefined;
  const operation = factOperation ?? failure.phase;
  if (failure.execution?.cause === 'timeout') {
    const budget = failure.execution.timeoutMs;
    return `Validation timed out${budget === undefined ? '' : ` after ${budget / 1_000}s`} during ${operation}; cleanup ${failure.execution.cleanup}; automatic retry blocked`;
  }
  if (requiresValidationSettlement({ lastValidationResult: result }))
    return factOperation
      ? `Validation interrupted; exit unverified during ${factOperation}`
      : 'Validation interrupted; command exit unverified';
  return `Validation infrastructure failure during ${operation}`;
}

export function isReviewInfrastructureOnlyFailure(result: ValidationResult): boolean {
  const councilUnavailable = result.taskReview?.reviewBatch?.infrastructureUnavailable === true;
  const closureStatus = result.taskReview?.reviewBatch?.closureVerification?.status;
  const closureUnavailable = closureStatus === 'unavailable' || closureStatus === 'invalid';
  if (!councilUnavailable && !closureUnavailable && result.taskReview !== null) return false;
  if (
    !councilUnavailable &&
    !closureUnavailable &&
    result.reviewSkipKind !== 'review-timeout' &&
    result.reviewSkipKind !== 'review-failed'
  ) {
    return false;
  }
  if (result.smoke.build.status !== 'pass') return false;
  if (result.smoke.health.status === 'fail') return false;
  if (result.smoke.pages.some((page) => page.status === 'fail')) return false;
  if (result.test?.status === 'fail') return false;
  if (result.lint?.status === 'fail') return false;
  if (result.sast?.status === 'fail') return false;
  if (
    result.factValidation &&
    (result.factValidation.status === 'fail' || result.factValidation.status === 'pending_human')
  ) {
    return false;
  }
  return result.overall === 'fail';
}

export function reviewInfrastructureFailureLabel(result: ValidationResult): string {
  if (result.taskReview?.reviewBatch?.infrastructureUnavailable) {
    return 'Frozen review council infrastructure failure';
  }
  const closureStatus = result.taskReview?.reviewBatch?.closureVerification?.status;
  if (closureStatus === 'unavailable' || closureStatus === 'invalid') {
    return 'Review finding closure infrastructure failure';
  }
  return result.reviewSkipKind === 'review-timeout'
    ? 'Review infrastructure timeout'
    : 'Review infrastructure failure';
}

export function createValidationInfrastructure(deps: ValidationInfrastructureDependencies): {
  parkOnRetryAdmission(pod: Pod, error: TaskRetryBlockedError): Promise<void>;
  parkOnValidationInfrastructureFailure(pod: Pod, result: ValidationResult): Promise<void>;
  parkOnReviewInfrastructureFailure(pod: Pod): Promise<void>;
} {
  const {
    logger,
    podRepo,
    containerManagerFactory,
    transition,
    stopSandboxPreviewProxy,
    emitActivityStatus,
  } = deps;

  async function parkOnRetryAdmission(pod: Pod, error: TaskRetryBlockedError): Promise<void> {
    if (pod.status !== 'validating') return;
    emitActivityStatus(pod.id, error.message);
    transition(pod, 'review_required', { failureReason: error.message });
    podRepo.update(pod.id, { validationAttempts: Math.max(0, pod.validationAttempts - 1) });
    // Supplementary evidence cannot roll back the ordinary park. No collection
    // or table access while the saved-host mode is inactive.
    if (
      deps.savedHostChecksRolloutQualified?.() &&
      podRepo.retainedCheckpoints?.savedHost.recordRefusal(pod, error.code) === 'rejected'
    )
      logger.warn({ podId: pod.id }, 'Supplemental saved-host refusal receipt was not recorded');
    if (error.diagnostic?.operation === 'workspace_source_probe') return;
    if (pod.containerId) {
      try {
        await stopSandboxPreviewProxy(pod.id);
        await containerManagerFactory.get(pod.executionTarget).stop(pod.containerId);
      } catch (err) {
        logger.warn(
          { err, podId: pod.id },
          'Failed to stop container after retry admission was denied',
        );
      }
    }
  }

  async function parkOnValidationInfrastructureFailure(
    pod: Pod,
    result: ValidationResult,
  ): Promise<void> {
    const label = validationInfrastructureFailureLabel(result);
    const diagnostic = result.operationDiagnostic;
    const failure = result.infrastructureFailure;
    const settlementRequired = requiresValidationSettlement({ lastValidationResult: result });
    const recoveryGuidance = settlementRequired
      ? `retain source and reports; inspect ap reconcile-validation ${pod.id} --json. Retry, repair and source mutation remain blocked`
      : diagnostic?.operation === 'workspace_source_probe'
        ? `inspect workspace/checkpoint and the owning recovery or ap retry-state ${pod.id} --stage validation --json; unchanged source could not qualify`
        : diagnostic?.operation === 'reviewer_budget'
          ? `inspect ${diagnostic.scope === 'reviewer' ? 'reviewer' : 'task'} usage and budget; this reservation did not start`
          : diagnostic?.operation === 'reviewer_allocate' ||
              diagnostic?.operation === 'reviewer_execution'
            ? `inspect exact run ${diagnostic.reviewerRunId} with ap reviewer-runs ${pod.id}; this is not a review verdict`
            : failure?.code === 'PROCESS_MEMORY_EXHAUSTED'
              ? failure.phase === 'test' && pod.executionTarget === 'local'
                ? 'inspect retained checks recovery; effective command memory improvement and retry permission are required'
                : `qualify runner and process memory before retrying; inspect ap retry-state ${pod.id} --stage validation --json for retry admission`
              : failure?.retryable
                ? 'parked for explicit Resume within the retry budget'
                : `plain Resume is blocked for unchanged nonretryable inputs; inspect ap retry-state ${pod.id} --stage validation --json, change relevant conditions or use ap authorize-retry ${pod.id} --stage validation --reason <reason> --request-key <key> before Resume`;
    emitActivityStatus(pod.id, `${label} — ${recoveryGuidance}`);
    if (pod.failureReason && !diagnostic && !settlementRequired) transition(pod, 'review_required');
    else
      transition(pod, 'review_required', {
        failureReason: `${label}: ${result.infrastructureFailure?.message ?? 'Execution unavailable'}. Responsible system: Autopod validation. Checks remain incomplete; ${recoveryGuidance}.`,
      });
    podRepo.update(pod.id, {
      validationAttempts: Math.max(0, pod.validationAttempts - 1),
      lastCorrectionMessage: null,
    });

    if (settlementRequired || diagnostic?.operation === 'workspace_source_probe') return;

    if (pod.containerId) {
      try {
        emitActivityStatus(pod.id, 'Stopping post-validation container…');
        await stopSandboxPreviewProxy(pod.id);
        const cm = containerManagerFactory.get(pod.executionTarget);
        await cm.stop(pod.containerId);
        logger.info(
          { podId: pod.id, infrastructureFailure: result.infrastructureFailure },
          'Container stopped after validation infrastructure failure',
        );
      } catch (stopErr) {
        logger.warn(
          { err: stopErr, podId: pod.id },
          'Failed to stop container after validation infrastructure failure',
        );
      }
    }
  }

  async function parkOnReviewInfrastructureFailure(pod: Pod): Promise<void> {
    const reason =
      'Review infrastructure unavailable. Responsible system: Autopod review. Review remains incomplete; no reviewer approval or coding correction is implied. Inspect review diagnostics before supported recovery.';
    if (pod.failureReason) transition(pod, 'review_required');
    else transition(pod, 'review_required', { failureReason: reason });

    if (pod.containerId) {
      try {
        emitActivityStatus(pod.id, 'Stopping post-validation container…');
        await stopSandboxPreviewProxy(pod.id);
        const cm = containerManagerFactory.get(pod.executionTarget);
        await cm.stop(pod.containerId);
        logger.info({ podId: pod.id }, 'Container stopped after review infrastructure failure');
      } catch (stopErr) {
        logger.warn(
          { err: stopErr, podId: pod.id },
          'Failed to stop container after review infrastructure failure',
        );
      }
    }
  }

  return {
    parkOnRetryAdmission,
    parkOnValidationInfrastructureFailure,
    parkOnReviewInfrastructureFailure,
  };
}
