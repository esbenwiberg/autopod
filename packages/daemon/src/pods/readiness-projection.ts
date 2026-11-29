import type {
  Pod,
  PodStatus,
  ReadinessFinding,
  ReadinessReview,
  ValidationResult,
} from '@autopod/shared';
import {
  checkpointHash,
  type RetainedCheckpointRepository,
} from './retained-checkpoint-repository.js';

const DELIVERY_STATES = new Set<PodStatus>([
  'validated',
  'approved',
  'merging',
  'merge_pending',
  'complete',
]);

/** Passing checks are not a release decision until this retained execution has its receipt.
 * This is a read projection, not a replacement for the source/report verification at approval.
 */
export function withRetainedReleaseReadiness(
  pod: Pod,
  review: ReadinessReview | null,
  checkpoints: Pick<RetainedCheckpointRepository, 'latest'>,
  currentReportCycle: () => number,
): ReadinessReview | null {
  if (pod.status !== 'validated' || pod.lastValidationResult?.overall !== 'pass') return review;
  const operation = checkpoints.latest(pod.id);
  if (
    !operation?.binding.continuation ||
    operation.activated?.generation !== pod.lifecycleGeneration ||
    operation.checking?.generation !== pod.lifecycleGeneration
  )
    return review;

  const receipt = operation.checked;
  const snapshot = receipt?.snapshot;
  if (
    !operation.blocked &&
    receipt?.result.overall === 'pass' &&
    receipt.resultHash === checkpointHash(pod.lastValidationResult) &&
    operation.prepared?.worktree === pod.worktreePath &&
    operation.binding.branch === pod.branch &&
    snapshot &&
    snapshot.path === pod.artifactsPath &&
    snapshot.containerId === pod.containerId &&
    snapshot.cycle === currentReportCycle()
  )
    return review;

  const blocked = Boolean(operation.blocked || receipt);
  const summary = blocked
    ? 'Retained release is blocked: reports or checked custody could not be verified. Inspect the retained operation.'
    : 'Checks passed. Saving reports and recording the checked receipt…';
  const finding: ReadinessFinding = {
    id: blocked ? 'retained-release-blocked' : 'retained-release-saving-reports',
    area: 'validation',
    severity: blocked ? 'error' : 'info',
    title: blocked ? 'Retained release blocked' : 'Saving retained reports',
    detail: summary,
    sourceRefs: [{ kind: 'event', label: 'Retained checkpoint recovery' }],
  };
  return {
    computedAt: pod.updatedAt,
    scope: 'pod',
    areas: [],
    ...review,
    status: 'not_available',
    summary,
    findings: [...(review?.findings ?? []), finding],
  };
}

/** A cached pass/approval must not conceal a later failed or invalidated lifecycle. */
export function withLifecycleReadiness(
  review: ReadinessReview,
  status: PodStatus,
  currentValidation: ValidationResult | null,
  sourceHeld = false,
  findingsContract = false,
): ReadinessReview {
  if (
    findingsContract &&
    !sourceHeld &&
    currentValidation === null &&
    ['research_ready', 'complete'].includes(status) &&
    review.areas.some((area) => area.area === 'validation' && area.status === 'not_applicable')
  )
    return review;
  if (
    !sourceHeld &&
    review.status !== 'ready' &&
    !review.findings.some((finding) => finding.id === 'lifecycle-readiness-unresolved')
  )
    return review;
  const unresolved = sourceHeld || !DELIVERY_STATES.has(status);
  const missingProof =
    currentValidation === null &&
    (review.status === 'ready' ||
      review.findings.some(
        (finding) =>
          finding.id === 'lifecycle-readiness-unresolved' && finding.severity === 'error',
      ));
  if (!unresolved && !missingProof) return review;
  const detail = sourceHeld
    ? 'Source adoption custody is not released. Source checks do not authorize publication, merge or report cleanup.'
    : unresolved
      ? `Pod is ${status}, not in a release-ready lifecycle. Code delivery, current validation and report preservation must be assessed separately.`
      : 'Current validation proof is unavailable. Historical validation must not replace an explicitly cleared current result.';
  const attention: ReadinessFinding = {
    id: sourceHeld ? 'source-custody-unreleased' : 'lifecycle-readiness-unresolved',
    area: 'validation',
    severity: missingProof || sourceHeld ? 'error' : 'warning',
    title: unresolved ? 'Pod recovery unresolved' : 'Current validation proof unavailable',
    detail,
    sourceRefs: [{ kind: 'event', label: 'Current pod lifecycle and validation' }],
  };
  return {
    ...review,
    status: review.status === 'risky' || missingProof || sourceHeld ? 'risky' : 'needs_review',
    summary: detail,
    areas: review.areas.map((area) =>
      area.area === 'validation'
        ? {
            ...area,
            status:
              area.status === 'risky' || missingProof || sourceHeld ? 'risky' : 'needs_review',
            summary: detail,
          }
        : area,
    ),
    findings: [...review.findings.filter((finding) => finding.id !== attention.id), attention],
  };
}
