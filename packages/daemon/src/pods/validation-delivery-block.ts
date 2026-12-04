import type { Pod, ValidationResult } from '@autopod/shared';
import { recoveryCheckHash } from './recovery-fork-checks.js';
import type { ValidationPassCaptured } from './validation-workflow-ports.js';

export const validationDeliveryBlockedPrefix = 'Checks passed; delivery blocked.';

/** Retain the completed checks and resource without granting approval or starting rework. */
export function retainChecksWithBlockedDelivery(
  captured: Pick<ValidationPassCaptured, 'transition' | 'emitActivityStatus' | 'refreshReadiness'>,
  result: ValidationResult,
  assertCurrent: () => Pod,
  detail: string,
): boolean {
  const current = assertCurrent();
  if (
    result.overall !== 'pass' ||
    result.infrastructureFailure ||
    current.status !== 'validating' ||
    current.lastValidationResult?.overall !== 'pass' ||
    recoveryCheckHash(current.lastValidationResult) !== recoveryCheckHash(result)
  )
    return false;

  const failureReason = `${validationDeliveryBlockedPrefix} ${detail} Inspect the retained workspace and source recovery before requesting delivery or fresh checks.`;
  captured.transition(current, 'review_required', { failureReason });
  captured.emitActivityStatus(current.id, failureReason);
  captured.refreshReadiness(current.id, { advisoryQaInFlight: false });
  return true;
}
