import type { Pod, ReadinessReview } from '@autopod/shared';
import { REWORK_IN_PROGRESS_PREFIX } from './continuation-policy.js';

/** A manual rework clears the current validation result, but can leave the prior
 * readiness snapshot. Project the operator view without changing stored evidence
 * or any readiness/retry/approval decision.
 */
export function readinessForOperator(pod: Pod): ReadinessReview | null {
  const review = pod.readinessReview ?? null;
  if (
    review?.scope !== 'pod' ||
    review.status !== 'risky' ||
    pod.lastValidationResult !== null ||
    !['queued', 'provisioning', 'running', 'awaiting_input', 'paused', 'validating'].includes(
      pod.status,
    ) ||
    !(pod.reworkReason || pod.lastCorrectionMessage?.startsWith(`${REWORK_IN_PROGRESS_PREFIX} `)) ||
    !review.findings.some(({ id }) => id === 'validation-failed') ||
    review.findings.some(({ id }) => id === 'source-custody-unreleased' || id === 'pr-blocked')
  ) {
    return review;
  }

  const pending = 'Validation is pending for the current rework.';
  const areas = review.areas.map((area) =>
    area.area === 'validation'
      ? { ...area, status: 'not_available' as const, summary: pending }
      : area,
  );
  const findings = review.findings.filter(({ id }) => id !== 'validation-failed');
  const status =
    areas.some((area) => area.status === 'risky') ||
    findings.some((item) => item.severity === 'error')
      ? 'risky'
      : areas.some((area) => area.status === 'waived')
        ? 'waived'
        : areas.some((area) => area.status === 'needs_review') ||
            findings.some((item) => item.severity === 'warning')
          ? 'needs_review'
          : 'not_available';
  const summary =
    status === 'risky'
      ? `${pending} Other risks require a human decision.`
      : status === 'needs_review'
        ? `${pending} Other findings need operator review.`
        : pending;
  return { ...review, status, summary, areas, findings };
}
