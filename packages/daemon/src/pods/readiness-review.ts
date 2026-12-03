import type {
  FirewallDeniedEvent,
  Pod,
  QualityInspectionUnavailableReason,
  ReadinessArea,
  ReadinessAreaReview,
  ReadinessAreaStatus,
  ReadinessFinding,
  ReadinessReview,
  ReadinessSourceRef,
  ReadinessStatus,
  ValidationResult,
} from '@autopod/shared';
import type { ActionAuditRepository } from '../actions/audit-repository.js';
import type { ScanRepository, StoredScan } from '../security/scan-repository.js';
import { deliveryReadinessBlock, withDeliveryReadiness } from './delivery-readiness.js';
import type { EscalationRepository } from './escalation-repository.js';
import type { EventRepository } from './event-repository.js';
import { withExternalDeliveryReadiness } from './external-delivery-readiness.js';
import type { PodRepository } from './pod-repository.js';
import type { ProviderAttemptRepository } from './provider-attempt-repository.js';
import { computeScore, isQualityScoreEligible } from './quality-score.js';
import type { QualityScoreRepository } from './quality-score-repository.js';
import { computeQualitySignals } from './quality-signals.js';
import { withLifecycleReadiness } from './readiness-projection.js';
import type { ValidationRepository } from './validation-repository.js';

const READINESS_STATUSES: ReadinessStatus[] = [
  'ready',
  'needs_review',
  'waived',
  'risky',
  'not_available',
];
const AREA_TITLES: Record<ReadinessArea, string> = {
  validation: 'Validation',
  security: 'Security',
  actions: 'Actions',
  network: 'Network',
  scope: 'Scope',
  quality: 'Quality',
  advisory_qa: 'Advisory QA',
  pr: 'PR',
};

const SOURCE_REFS = {
  validation: [{ kind: 'validation', label: 'Validation' }] satisfies ReadinessSourceRef[],
  security: [{ kind: 'evidence', label: 'Security scan' }] satisfies ReadinessSourceRef[],
  actions: [
    { kind: 'evidence', label: 'Action audit', id: 'actions' },
  ] satisfies ReadinessSourceRef[],
  event: [{ kind: 'event', label: 'Pod events' }] satisfies ReadinessSourceRef[],
  quality: [{ kind: 'quality', label: 'Process health' }] satisfies ReadinessSourceRef[],
  pr: [{ kind: 'pr', label: 'Pull request' }] satisfies ReadinessSourceRef[],
  work: [{ kind: 'work', label: 'Worktree' }] satisfies ReadinessSourceRef[],
};

const NON_BLOCKING_DENIED_EGRESS_SNIS = new Set([
  'http-intake.logs.us5.datadoghq.com',
  'telemetry.vercel.com',
  'oraios-software.de',
  // Chromium startup probes (variations/connectivity + GAIA/sync). Benign and
  // launch-flag-suppressed, but downgrade any that slip through to info.
  'www.google.com',
  'accounts.google.com',
]);

type FindingInput = Omit<ReadinessFinding, 'sourceRefs'> & {
  sourceRefs?: ReadinessSourceRef[];
};

export interface ReadinessInputs {
  pod: Pod;
  latestValidation: ValidationResult | null;
  dependencyAuditConfigured?: boolean;
  latestSecurityScan?: StoredScan | null;
  actionAudit?: {
    valid: boolean;
    rowCount: number;
    reason?: string;
    quarantineCount: number;
    piiCount: number;
    piiCategories: string[];
    maxQuarantineScore: number;
  };
  deniedEgressCount?: number;
  nonBlockingDeniedEgressCount?: number;
  preflightOverlapCount?: number;
  qualityScore?: number | null;
  qualityScoreStage?: 'provisional' | 'terminal';
  /** Why process health could not be scored, when known. */
  qualityUnavailableReason?: QualityInspectionUnavailableReason | null;
  advisoryQaInFlight?: boolean;
  computedAt?: string;
}

export interface SeriesReadinessReview {
  status: ReadinessStatus;
  summary: string;
  computedAt: string;
  scope: 'series';
  seriesId: string;
  memberCount: number;
  memberStatuses: Array<{
    podId: string;
    status: ReadinessStatus;
    summary: string;
  }>;
  findings: ReadinessFinding[];
}

export interface ReadinessService {
  computePodReadiness(podId: string, options?: { advisoryQaInFlight?: boolean }): ReadinessReview;
  refreshPodReadiness(podId: string, options?: { advisoryQaInFlight?: boolean }): ReadinessReview;
  computeSeriesReadiness(seriesId: string): SeriesReadinessReview;
}

export interface ReadinessServiceDeps {
  podRepo: PodRepository;
  readLaunch?: (podId: string) => import('@autopod/shared').EffectiveLaunchConfig | null;
  validationRepo?: ValidationRepository;
  scanRepo?: ScanRepository;
  actionAuditRepo?: ActionAuditRepository;
  eventRepo?: EventRepository;
  escalationRepo?: EscalationRepository;
  providerAttemptRepo?: ProviderAttemptRepository;
  qualityScoreRepo?: QualityScoreRepository;
}

export function createReadinessService(deps: ReadinessServiceDeps): ReadinessService {
  const computePodReadiness = (
    podId: string,
    options: { advisoryQaInFlight?: boolean } = {},
  ): ReadinessReview => {
    const pod = deps.podRepo.getOrThrow(podId);
    // Null is an explicit invalidation, not permission to resurrect a prior cycle's pass.
    const latestValidation = pod.lastValidationResult;
    const audit = deps.actionAuditRepo?.verifyAuditChain(podId);
    const actionSafety = deps.actionAuditRepo?.getSafetySummary(podId);
    const deniedEgress = summarizeDeniedEgressEvents(
      deps.eventRepo?.getForSession(podId, { type: 'pod.firewall_denied' }) ?? [],
    );
    const persistedQuality = deps.qualityScoreRepo?.get(podId) ?? null;
    let qualityScore = persistedQuality?.score ?? null;
    let qualityScoreStage: ReadinessInputs['qualityScoreStage'] =
      persistedQuality === null ? undefined : 'terminal';
    let qualityUnavailableReason = persistedQuality?.inspectionUnavailableReason ?? null;
    if (persistedQuality === null && deps.eventRepo && deps.escalationRepo) {
      const signals = computeQualitySignals(podId, {
        podRepo: deps.podRepo,
        eventRepo: deps.eventRepo,
        escalationRepo: deps.escalationRepo,
        validationRepo: deps.validationRepo,
        providerAttemptRepo: deps.providerAttemptRepo,
      });
      const attempts = deps.providerAttemptRepo?.list(podId) ?? [];
      const hasPiAttempt =
        pod.runtime === 'pi' || attempts.some((attempt) => attempt.runtime === 'pi');
      const hasNonPiAttempt =
        pod.runtime !== 'pi' || attempts.some((attempt) => attempt.runtime !== 'pi');
      if (isQualityScoreEligible({ signals, hasPiAttempt, hasNonPiAttempt })) {
        qualityScore = computeScore({ signals, stage: { kind: 'provisional' } });
        qualityScoreStage = 'provisional';
      } else {
        qualityUnavailableReason =
          signals.inspectionUnavailableReason ??
          (hasPiAttempt && hasNonPiAttempt ? 'mixed_pi_runtime' : null);
      }
    }
    return withExternalDeliveryReadiness(
      withDeliveryReadiness(
        deriveReadinessReview({
          pod,
          latestValidation,
          dependencyAuditConfigured:
            !latestValidation?.dependencyAudit &&
            Boolean(
              pod.launchConfigDigest && deps.readLaunch?.(podId)?.repository?.setup.dependencyAudit,
            ),
          latestSecurityScan: deps.scanRepo?.getLatestForPod(podId, 'push') ?? null,
          actionAudit: audit
            ? {
                valid: audit.valid,
                rowCount: audit.rowCount,
                reason: audit.reason,
                quarantineCount: actionSafety?.quarantineCount ?? 0,
                piiCount: actionSafety?.piiCount ?? 0,
                piiCategories: actionSafety?.piiCategories ?? [],
                maxQuarantineScore: actionSafety?.maxQuarantineScore ?? 0,
              }
            : undefined,
          deniedEgressCount: deniedEgress.total,
          nonBlockingDeniedEgressCount: deniedEgress.nonBlocking,
          preflightOverlapCount:
            deps.eventRepo?.countForSession(podId, 'pod.preflight_overlap') ?? 0,
          qualityScore,
          qualityScoreStage,
          qualityUnavailableReason,
          advisoryQaInFlight: options.advisoryQaInFlight,
        }),
        deliveryReadinessBlock(pod, deps.podRepo.mergeJournal),
      ),
      deps.podRepo.externalDeliveries?.get(podId) ?? null,
    );
  };

  return {
    computePodReadiness,

    refreshPodReadiness(podId, options = {}) {
      const review = computePodReadiness(podId, options);
      deps.podRepo.update(podId, { readinessReview: review });
      return review;
    },

    computeSeriesReadiness(seriesId: string): SeriesReadinessReview {
      return deriveSeriesReadiness(seriesId, deps.podRepo.getPodsBySeries(seriesId));
    },
  };
}

export function deriveReadinessReview(inputs: ReadinessInputs): ReadinessReview {
  const computedAt = inputs.computedAt ?? new Date().toISOString();
  const areas = [
    validationArea(inputs),
    securityArea(inputs),
    actionsArea(inputs),
    networkArea(inputs),
    scopeArea(inputs),
    qualityArea(inputs),
    advisoryQaArea(inputs),
    prArea(inputs),
  ];
  const findings = areas.flatMap(({ findings: areaFindings }) => areaFindings);
  const status = deriveTopStatus(
    areas.map(({ area }) => area.status),
    findings,
  );

  return withDeliveryReadiness(
    withLifecycleReadiness(
      {
        status,
        summary: summarizePodReadiness(status, findings),
        computedAt,
        scope: 'pod',
        areas: areas.map(({ area }) => area),
        findings,
        approval: inputs.pod.readinessReview?.approval ?? null,
      },
      inputs.pod.status,
      inputs.latestValidation,
      false,
      inputs.pod.completionPolicy === 'accept-findings',
    ),
    deliveryReadinessBlock(inputs.pod),
  );
}

export function deriveSeriesReadiness(
  seriesId: string,
  pods: Pod[],
  computedAt = new Date().toISOString(),
): SeriesReadinessReview {
  const findings: ReadinessFinding[] = [];
  const statuses: ReadinessStatus[] = [];

  for (const pod of pods) {
    if (!pod.readinessReview) {
      findings.push({
        id: `series:${seriesId}:missing:${pod.id}`,
        area: 'quality',
        severity: 'warning',
        title: 'Member readiness unavailable',
        detail: `Pod ${pod.id} has no Readiness Review snapshot.`,
        sourceRefs: SOURCE_REFS.work,
      });
      continue;
    }
    statuses.push(pod.readinessReview.status);
    findings.push(
      ...pod.readinessReview.findings.map((finding) => ({
        ...finding,
        id: `series:${seriesId}:${pod.id}:${finding.id}`,
        title: `${pod.id}: ${finding.title}`,
      })),
    );
  }

  const status = worstSeriesStatus(statuses, findings);
  const affectedPods = new Set(
    findings
      .map((finding) => finding.id.split(':')[2])
      .filter((podId): podId is string => typeof podId === 'string' && podId.length > 0),
  );

  return {
    status,
    summary:
      findings.length === 0
        ? `${pods.length} member pod(s) are ready.`
        : `${findings.length} finding(s) across ${affectedPods.size} of ${pods.length} pod(s).`,
    computedAt,
    scope: 'series',
    seriesId,
    memberCount: pods.length,
    memberStatuses: pods.map((pod) => ({
      podId: pod.id,
      status: pod.readinessReview?.status ?? 'not_available',
      summary: pod.readinessReview?.summary ?? 'Readiness unavailable.',
    })),
    findings,
  };
}

function validationArea(inputs: ReadinessInputs): {
  area: ReadinessAreaReview;
  findings: ReadinessFinding[];
} {
  const { pod, latestValidation } = inputs;
  const refs = SOURCE_REFS.validation;
  if (pod.completionPolicy === 'accept-findings' && !latestValidation) {
    return area('validation', 'not_applicable', 'Not required for this research task', []);
  }
  const forceApproved = pod.lastCorrectionMessage?.startsWith('[FORCE APPROVED]') === true;
  const forceApprovedWithoutPassingValidation =
    forceApproved && latestValidation?.overall !== 'pass';
  if (pod.validationWaiver || forceApprovedWithoutPassingValidation) {
    const waiverActor = pod.validationWaiver?.actor;
    const waivedBy =
      waiverActor?.type === 'podsitter'
        ? `Podsitter decision ${waiverActor.decisionId}`
        : waiverActor?.type === 'automation'
          ? `automation ${waiverActor.id}`
          : pod.validationWaiver?.waivedBy || 'an operator';
    const manual = pod.validationWaiver?.manualDelivery;
    const summary = manual
      ? `Validation ${manual.kind === 'skip' ? 'deferred' : 'overridden'} by ${waivedBy} for saved commit ${manual.commitSha.slice(0, 12)}. No passing result recorded.`
      : `Validation was waived by ${waivedBy}.`;
    return area('validation', 'waived', summary, [
      finding({
        id: 'validation-waiver',
        area: 'validation',
        severity: 'warning',
        title: 'Validation waiver recorded',
        detail: pod.validationWaiver?.reason || 'Validation proof was bypassed by force approval.',
        sourceRefs: refs,
      }),
    ]);
  }
  if (pod.skipValidation) {
    return area('validation', 'waived', 'Validation was skipped.', [
      finding({
        id: 'validation-skipped',
        area: 'validation',
        severity: 'warning',
        title: 'Validation skipped',
        detail: 'The pod was configured to bypass normal validation proof.',
        sourceRefs: refs,
      }),
    ]);
  }
  const infrastructureUnavailable =
    latestValidation === null &&
    pod.infrastructureFailure?.source === 'azure-sandbox' &&
    pod.infrastructureFailure.code === 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN' &&
    (pod.infrastructureFailure.phase === 'setup' || pod.infrastructureFailure.phase === 'agent');
  if (infrastructureUnavailable) {
    return area(
      'validation',
      'needs_review',
      'Validation was unavailable because Azure sandbox infrastructure failed.',
      [
        finding({
          id: 'azure-infrastructure-unavailable',
          area: 'validation',
          severity: 'warning',
          title: 'Azure sandbox infrastructure unavailable',
          detail:
            'The worker did not reach validation because Azure Sandboxes rejected a pre-agent data-plane request. This does not indicate code risk.',
          sourceRefs: refs,
        }),
      ],
    );
  }
  if (!latestValidation) {
    return area('validation', 'risky', 'No blocking validation result is available.', [
      finding({
        id: 'validation-unknown',
        area: 'validation',
        severity: 'error',
        title: 'Blocking validation unknown',
        detail: 'The pod reached a decision state without a stored validation result.',
        sourceRefs: refs,
      }),
    ]);
  }
  if (latestValidation.overall !== 'pass') {
    return area('validation', 'risky', 'Blocking validation failed.', [
      finding({
        id: 'validation-failed',
        area: 'validation',
        severity: 'error',
        title: 'Blocking validation failed',
        detail: 'Latest validation overall status is fail.',
        sourceRefs: refs,
      }),
    ]);
  }
  return area('validation', 'ready', 'Blocking validation passed.', []);
}

function securityArea(inputs: ReadinessInputs): {
  area: ReadinessAreaReview;
  findings: ReadinessFinding[];
} {
  const push = pushSecurityArea(inputs);
  const audit = inputs.latestValidation?.dependencyAudit;
  if (!audit && !inputs.dependencyAuditConfigured) return push;
  const incomplete = !audit || audit.status === 'incomplete';
  const failed = audit?.thresholdFailed === true;
  const severity = failed
    ? 'error'
    : incomplete || audit?.highestSeverity === 'high' || audit?.highestSeverity === 'critical'
      ? 'warning'
      : 'info';
  const title = failed
    ? 'Dependency audit threshold reached'
    : incomplete
      ? 'Dependency audit incomplete'
      : audit.status === 'clean'
        ? 'Dependency audit clean'
        : 'Dependency audit findings';
  const detail = incomplete
    ? 'This validation attempt has no complete npm audit report.'
    : audit.status === 'clean'
      ? 'npm audit reported no vulnerable packages.'
      : [
          `${audit.totalFindings} vulnerable package(s). Highest severity: ${audit.highestSeverity}.`,
          ...audit.findings.slice(0, 5).map((item) => `${item.package} (${item.severity})`),
        ].join(' ');
  const status =
    push.area.status === 'risky' || failed
      ? 'risky'
      : push.area.status === 'needs_review' || severity === 'warning'
        ? 'needs_review'
        : push.area.status;
  const summary = push.findings.length || status === 'not_available' ? push.area.summary : title;
  return area('security', status, summary, [
    ...push.findings,
    finding({
      id: 'dependency-audit',
      area: 'security',
      severity,
      title,
      detail,
      sourceRefs: [{ kind: 'evidence', label: 'Dependency Audit' }],
    }),
  ]);
}

function pushSecurityArea(inputs: ReadinessInputs): ReturnType<typeof securityArea> {
  const scan = inputs.latestSecurityScan;
  if (!scan) return area('security', 'not_available', 'No push security scan is available.', []);
  if (scan.decision === 'block') {
    return area('security', 'risky', 'Security scan blocked release.', [
      finding({
        id: 'security-block',
        area: 'security',
        severity: 'error',
        title: 'Security scan blocked',
        detail: `Latest scan blocked with ${scan.findings.length} finding(s).`,
        sourceRefs: SOURCE_REFS.security,
      }),
    ]);
  }
  if (scan.decision === 'warn' || scan.decision === 'escalate' || scan.scanIncomplete) {
    const title = scan.scanIncomplete ? 'Security scan incomplete' : 'Security scan warning';
    return area('security', 'needs_review', 'Security scan needs operator review.', [
      finding({
        id: scan.scanIncomplete ? 'security-scan-incomplete' : 'security-warning',
        area: 'security',
        severity: 'warning',
        title,
        detail: `Latest scan decision is ${scan.decision} with ${scan.findings.length} finding(s).`,
        sourceRefs: SOURCE_REFS.security,
      }),
    ]);
  }
  return area('security', 'ready', 'No security findings requiring review.', []);
}

function actionsArea(inputs: ReadinessInputs): {
  area: ReadinessAreaReview;
  findings: ReadinessFinding[];
} {
  const audit = inputs.actionAudit;
  if (!audit)
    return area('actions', 'not_available', 'No action audit repository is available.', []);
  if (!audit.valid) {
    return area('actions', 'risky', 'Action audit hash chain is invalid.', [
      finding({
        id: 'actions-audit-invalid',
        area: 'actions',
        severity: 'error',
        title: 'Action audit chain invalid',
        detail: audit.reason ?? 'The action audit hash chain failed verification.',
        sourceRefs: SOURCE_REFS.actions,
      }),
    ]);
  }

  const findings: ReadinessFinding[] = [];
  if (audit.quarantineCount > 0) {
    findings.push(
      finding({
        id: 'actions-quarantine',
        area: 'actions',
        severity: 'warning',
        title: 'Action quarantine signal',
        detail: `${audit.quarantineCount} action audit row(s) recorded quarantine score above zero.`,
        sourceRefs: SOURCE_REFS.actions,
      }),
    );
  }
  if (audit.piiCount > 0 || audit.piiCategories.length > 0) {
    findings.push(
      finding({
        id: 'actions-pii',
        area: 'actions',
        severity: 'warning',
        title: 'Action PII signal',
        detail:
          audit.piiCategories.length > 0
            ? `PII categories detected: ${audit.piiCategories.join(', ')}.`
            : `${audit.piiCount} action audit row(s) detected PII.`,
        sourceRefs: SOURCE_REFS.actions,
      }),
    );
  }

  return area(
    'actions',
    findings.length > 0 ? 'needs_review' : 'ready',
    findings.length > 0
      ? 'Action audit includes safety signals.'
      : `Action audit chain valid (${audit.rowCount} row(s)).`,
    findings,
  );
}

function networkArea(inputs: ReadinessInputs): {
  area: ReadinessAreaReview;
  findings: ReadinessFinding[];
} {
  const total = inputs.deniedEgressCount ?? 0;
  if (total === 0) return area('network', 'ready', 'No denied egress events recorded.', []);

  const nonBlocking = Math.min(inputs.nonBlockingDeniedEgressCount ?? 0, total);
  const reviewCount = total - nonBlocking;
  const findings: ReadinessFinding[] = [];

  if (reviewCount > 0) {
    findings.push(
      finding({
        id: 'network-denied-egress',
        area: 'network',
        severity: 'warning',
        title: 'Denied egress observed',
        detail: `The pod recorded ${reviewCount} outbound connection attempt(s) blocked by policy.`,
        sourceRefs: SOURCE_REFS.event,
      }),
    );
  }

  if (nonBlocking > 0) {
    findings.push(
      finding({
        id: 'network-known-tool-egress',
        area: 'network',
        severity: 'info',
        title: 'Known tool egress blocked',
        detail: `${nonBlocking} blocked connection attempt(s) matched known runtime/tool telemetry or update endpoints.`,
        sourceRefs: SOURCE_REFS.event,
      }),
    );
  }

  if (reviewCount === 0) {
    return area(
      'network',
      'ready',
      `${nonBlocking} known tool egress event(s) blocked; no review needed.`,
      findings,
    );
  }

  const summary =
    nonBlocking > 0
      ? `${reviewCount} denied egress event(s) need review; ${nonBlocking} known tool event(s) recorded.`
      : `${reviewCount} denied egress event(s) recorded.`;
  return area('network', 'needs_review', summary, findings);
}

function scopeArea(inputs: ReadinessInputs): {
  area: ReadinessAreaReview;
  findings: ReadinessFinding[];
} {
  if (inputs.pod.worktreeCompromised) {
    return area('scope', 'risky', 'Worktree is marked compromised.', [
      finding({
        id: 'scope-worktree-compromised',
        area: 'scope',
        severity: 'error',
        title: 'Worktree compromised',
        detail: 'The daemon marked the worktree as compromised by a deletion/sync safety guard.',
        sourceRefs: SOURCE_REFS.work,
      }),
    ]);
  }
  const overlapCount = inputs.preflightOverlapCount ?? 0;
  if (overlapCount > 0) {
    return area('scope', 'needs_review', `${overlapCount} preflight overlap event(s).`, [
      finding({
        id: 'scope-preflight-overlap',
        area: 'scope',
        severity: 'warning',
        title: 'Scope overlap observed',
        detail: 'The pod overlapped another in-flight pod scope at creation time.',
        sourceRefs: SOURCE_REFS.event,
      }),
    ]);
  }
  return area('scope', 'ready', 'No scope drift signals recorded.', []);
}

function qualityArea(inputs: ReadinessInputs): {
  area: ReadinessAreaReview;
  findings: ReadinessFinding[];
} {
  const score = inputs.qualityScore;
  if (score === null || score === undefined) {
    const reason = inputs.qualityUnavailableReason;
    return area(
      'quality',
      'not_available',
      reason
        ? `Process health unavailable: ${QUALITY_UNAVAILABLE_REASONS[reason]}`
        : 'No eligible process-health score is available yet.',
      [],
    );
  }
  const provisional = inputs.qualityScoreStage === 'provisional';
  const label = provisional ? 'Provisional process health' : 'Process health';
  if (score < 60) {
    return area('quality', 'needs_review', `${label} is low (${score}).`, [
      finding({
        id: 'quality-low-score',
        area: 'quality',
        severity: 'warning',
        title: 'Low process health',
        detail: `The ${provisional ? 'provisional' : 'persisted'} pod process-health score is ${score}.`,
        sourceRefs: SOURCE_REFS.quality,
      }),
    ]);
  }
  return area('quality', 'ready', `${label} is ${score}.`, []);
}

// Keep in sync with SessionQualityCard.unavailableReasonDescription on desktop.
const QUALITY_UNAVAILABLE_REASONS: Record<QualityInspectionUnavailableReason, string> = {
  no_activity: 'no quality-relevant activity was retained for this session.',
  ambiguous_inspection: 'inspection commands could not be verified safely.',
  unresolved_write: 'native write activity could not be resolved safely.',
  mixed_pi_runtime: 'mixed Pi and non-Pi runtime evidence cannot be scored.',
  historical_pi: 'historical Pi activity does not retain compatible evidence.',
};

function advisoryQaArea(inputs: ReadinessInputs): {
  area: ReadinessAreaReview;
  findings: ReadinessFinding[];
} {
  const advisory = inputs.latestValidation?.advisoryBrowserQa;
  const refs = SOURCE_REFS.validation;
  if (inputs.advisoryQaInFlight) {
    return area('advisory_qa', 'not_available', 'Advisory browser QA is still running.', [
      finding({
        id: 'advisory-qa-in-flight',
        area: 'advisory_qa',
        severity: 'warning',
        title: 'Advisory QA in flight',
        detail: 'Advisory browser QA has not finished yet.',
        sourceRefs: refs,
      }),
    ]);
  }
  if (!advisory || advisory.status === 'skip') {
    return area('advisory_qa', 'not_applicable', 'Advisory browser QA did not run.', []);
  }
  if (advisory.status === 'pass') {
    return area('advisory_qa', 'ready', 'Advisory browser QA passed.', []);
  }
  return area('advisory_qa', 'needs_review', 'Advisory browser QA raised concerns.', [
    finding({
      id: 'advisory-qa-concern',
      area: 'advisory_qa',
      severity: 'warning',
      title: 'Advisory QA concern',
      detail: advisory.reasoning || `Advisory browser QA status is ${advisory.status}.`,
      sourceRefs: refs,
    }),
  ]);
}

function prArea(inputs: ReadinessInputs): {
  area: ReadinessAreaReview;
  findings: ReadinessFinding[];
} {
  const pod = inputs.pod;
  if (pod.mergeBlockReason) {
    return area('pr', 'risky', 'PR or merge gate is blocked.', [
      finding({
        id: 'pr-blocked',
        area: 'pr',
        severity: 'error',
        title: 'PR gate blocked',
        detail: pod.mergeBlockReason,
        sourceRefs: SOURCE_REFS.pr,
      }),
    ]);
  }
  if (!pod.prUrl && pod.options.output === 'pr') {
    return area('pr', 'not_available', 'No PR has been created yet.', []);
  }
  if (pod.options.output === 'pr') {
    return area('pr', 'ready', 'PR is available and no blocked gate is recorded.', []);
  }
  return area('pr', 'not_applicable', 'Pod output does not require a PR.', []);
}

function area(
  areaName: ReadinessArea,
  status: ReadinessAreaStatus,
  summary: string,
  findings: ReadinessFinding[],
): { area: ReadinessAreaReview; findings: ReadinessFinding[] } {
  const sourceRefs = findings.flatMap((findingItem) => findingItem.sourceRefs);
  return {
    area: {
      area: areaName,
      status,
      title: AREA_TITLES[areaName],
      summary,
      sourceRefs: dedupeRefs(sourceRefs),
    },
    findings,
  };
}

function finding(input: FindingInput): ReadinessFinding {
  return {
    ...input,
    sourceRefs: input.sourceRefs ?? [],
  };
}

function deriveTopStatus(
  areaStatuses: ReadinessAreaStatus[],
  findings: ReadinessFinding[],
): ReadinessStatus {
  if (areaStatuses.includes('risky') || findings.some((item) => item.severity === 'error')) {
    return 'risky';
  }
  if (areaStatuses.includes('waived')) return 'waived';
  if (
    areaStatuses.includes('needs_review') ||
    findings.some((item) => item.severity === 'warning')
  ) {
    return 'needs_review';
  }
  return 'ready';
}

function worstSeriesStatus(
  statuses: ReadinessStatus[],
  findings: ReadinessFinding[],
): ReadinessStatus {
  if (statuses.includes('not_available')) return 'not_available';
  if (statuses.includes('risky')) return 'risky';
  if (
    statuses.includes('needs_review') ||
    findings.some((findingItem) => findingItem.severity === 'warning')
  ) {
    return 'needs_review';
  }
  if (statuses.includes('waived')) return 'waived';
  return statuses.length === 0 ? 'needs_review' : 'ready';
}

function summarizePodReadiness(status: ReadinessStatus, findings: ReadinessFinding[]): string {
  if (status === 'ready') return 'Ready to release.';
  if (status === 'waived') return 'Validation proof was waived.';
  if (status === 'risky') {
    const count = findings.filter((findingItem) => findingItem.severity === 'error').length;
    return `${count || findings.length} risky finding(s) require a human decision.`;
  }
  const count = findings.filter((findingItem) => findingItem.severity === 'warning').length;
  return `${count || findings.length} finding(s) need operator review.`;
}

function summarizeDeniedEgressEvents(events: Array<{ payload: unknown }>): {
  total: number;
  nonBlocking: number;
} {
  let total = 0;
  let nonBlocking = 0;
  for (const event of events) {
    if (!isFirewallDeniedEvent(event.payload)) continue;
    total += 1;
    if (isNonBlockingDeniedEgressSni(event.payload.sni)) nonBlocking += 1;
  }
  return { total, nonBlocking };
}

function isFirewallDeniedEvent(payload: unknown): payload is FirewallDeniedEvent {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { type?: unknown }).type === 'pod.firewall_denied'
  );
}

function isNonBlockingDeniedEgressSni(sni: string): boolean {
  return NON_BLOCKING_DENIED_EGRESS_SNIS.has(normalizeSni(sni));
}

function normalizeSni(sni: string): string {
  return sni.trim().toLowerCase().replace(/\.$/, '');
}

function dedupeRefs(refs: ReadinessSourceRef[]): ReadinessSourceRef[] {
  const seen = new Set<string>();
  const result: ReadinessSourceRef[] = [];
  for (const ref of refs) {
    const key = `${ref.kind}:${ref.label}:${ref.id ?? ''}:${ref.href ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }
  return result;
}

export function readinessStatusRank(status: ReadinessStatus): number {
  return READINESS_STATUSES.indexOf(status);
}
