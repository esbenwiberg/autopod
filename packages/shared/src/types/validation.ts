import type { ValidationPhase } from './events.js';
import type { ValidationSuite } from './pod-options.js';
import type { PageAssertion } from './profile.js';
import type { DeviationsAssessment } from './task-summary.js';

export type ScreenshotSource = 'smoke' | 'fact' | 'review' | 'advisory';

/** Prospective evidence for the direct Node test process, never inferred from GB settings. */
export interface TestProcessMemoryEvidence {
  version: 1;
  kind: 'node-heap';
  commandHash: string;
  containerId: string;
  resourceKey: string;
  imageDigest: string;
  heapLimitBytes: number;
  containerLimitBytes: number;
  processId: number;
}

export interface ScreenshotRef {
  podId: string;
  source: ScreenshotSource;
  filename: string;
  /** Path relative to the data dir, e.g. `screenshots/abc12345/smoke/root.png`. */
  relativePath: string;
}

export type ValidationTargetDispatch = 'not_attempted_proven' | 'attempted' | 'unknown';

/** First-failure observation, never current custody or permission to replay. */
export interface ValidationSafeCause {
  code?: string;
  statusCode?: number;
  adapterOperationId?: string;
}

export type ValidationOperationDiagnostic = {
  version: 1;
  podId: string;
  generation: number;
  admissionId?: string;
  dispatchId?: string;
} & (
  | {
      operation: 'reviewer_allocate' | 'reviewer_execution';
      reviewerRunId: string;
      stage: string;
      allocation: ValidationTargetDispatch;
      modelDispatch: ValidationTargetDispatch;
      cause?: ValidationSafeCause;
      /** Cleanup failure observed after a separate operation had already failed. */
      cleanupCause?: ValidationSafeCause;
    }
  | {
      operation: 'reviewer_budget';
      scope: 'reviewer' | 'task';
      limit: number;
      recordedTokens: number;
      reservation?: { requestId: string; ordinal: number };
    }
  | {
      operation: 'workspace_source_probe';
      stage: 'before_admission' | 'after_preparation';
      /** Provider-issued resource identity, never a path or URL. */
      resourceId?: string;
      refusal:
        | 'resource_unrecorded'
        | 'exec_failed'
        | 'command_failed'
        | 'incomplete_output'
        | 'output_limit'
        | 'source_policy'
        | 'identity_mismatch'
        | 'unclassified';
      gitOperation?:
        | 'config'
        | 'symbolic-ref'
        | 'head'
        | 'tree'
        | 'ls-tree'
        | 'ls-files'
        | 'status';
      probeDispatch: ValidationTargetDispatch;
      observedExitCode?: number;
      cause?: ValidationSafeCause;
    }
  | {
      operation: 'validation_engine';
      phase?: ValidationPhase;
      commandDispatch: ValidationTargetDispatch;
      observedExitCode?: number;
      cause?: ValidationSafeCause;
    }
);

export interface ValidationInfrastructureFailure {
  /** Validation phase that could not execute because the harness or container transport failed. */
  phase: ValidationPhase;
  /** The failing Facts operation, when observed. Attribution never establishes settlement. */
  factOperation?: 'artifact-stat' | 'artifact-hash' | 'command' | 'attachments';
  /** Stable machine-readable transport/harness error code. */
  code: string;
  /** HTTP status when the underlying infrastructure exposed one. */
  statusCode?: number;
  /** Operator-safe diagnostic; must never contain credentials or authorization headers. */
  message: string;
  /** Whether an explicit validation retry may succeed without changing repository code. */
  retryable: boolean;
  /** Positive adapter evidence for this failed target command, never inferred from HTTP status.
   * Earlier commands in the validation may have completed with observed exits.
   */
  nonDispatch?: {
    provider: 'azure-sandbox';
    boundary: 'wrapper-staging' | 'authentication' | 'socket-creation' | 'before-start';
    causeCode?: string;
  };
  /** Safe facts about this command, not the overall validation or a retry grant. */
  command?: {
    dispatch: ValidationTargetDispatch;
    cause?: ValidationSafeCause;
  };
  /** Optional for old records. Cleanup never implies a successful test outcome. */
  execution?: {
    cause: 'timeout' | 'cancelled';
    /** Milliseconds, matching the container exec budget. */
    timeoutMs?: number;
    cleanup: 'confirmed' | 'failed' | 'unverified';
    /** Present only when an actual exit frame or supervisor receipt was observed. */
    observedExitCode?: number;
  };
}

export interface ValidationResult {
  operationDiagnostic?: ValidationOperationDiagnostic;
  /** Daemon-owned dispatch identity; absent on historical results. */
  executionDispatchId?: string;
  podId: string;
  attempt: number;
  timestamp: string;
  /** Autopod validation suite used for this run. Undefined means legacy full validation. */
  validationSuite?: ValidationSuite;
  setup?: SetupResult;
  smoke: SmokeResult;
  test?: {
    status: 'pass' | 'fail' | 'skip';
    duration: number;
    stdout?: string;
    stderr?: string;
    memoryEvidence?: TestProcessMemoryEvidence;
    reusedEvidence?: import('./validation-evidence.js').ReusedValidationEvidence;
  };
  lint?: LintResult;
  sast?: SastResult;
  dependencyAudit?: DependencyAuditResult;
  factValidation?: FactValidationResult | null;
  taskReview: TaskReviewResult | null;
  /** Metered reviewer usage when a paid call ran but did not produce a parseable verdict. */
  reviewTokenUsage?: TaskReviewResult['tokenUsage'];
  /**
   * Screenshot-backed exploratory browser QA. Advisory only: required facts
   * remain the blocking proof layer and this result must not affect `overall`.
   */
  advisoryBrowserQa?: AdvisoryBrowserQaResult | null;
  /** Human-readable reason when taskReview is null (e.g. "No code changes detected") */
  reviewSkipReason?: string;
  /** Machine-readable kind for taskReview skip — paired with reviewSkipReason. */
  reviewSkipKind?:
    | 'upstream-failed'
    | 'profile-skip'
    | 'no-changes'
    | 'review-failed'
    | 'review-timeout';
  /** Blocking harness/container failure, distinct from a command that ran and exited non-zero. */
  infrastructureFailure?: ValidationInfrastructureFailure;
  overall: 'pass' | 'fail';
  duration: number;
}

export interface SetupResult {
  status: 'pass' | 'fail' | 'skip';
  output: string;
  duration: number;
  error?: string;
}

export interface SmokeResult {
  status: 'pass' | 'fail';
  build: BuildResult;
  health: HealthResult;
  pages: PageResult[];
}

export interface BuildResult {
  /** A skipped build did not execute and is not passing build evidence. */
  status: 'pass' | 'fail' | 'skip';
  output: string;
  duration: number;
  /**
   * Warnings parsed from build output. Populated when the build emits a
   * recognizable warning summary (e.g. MSBuild's "succeeded with N warning(s)").
   * Diagnostic only: build pass/fail follows the build command's exit code so
   * project-level warning policy remains authoritative.
   */
  warningCount?: number;
}

export interface LintResult {
  reusedEvidence?: import('./validation-evidence.js').ReusedValidationEvidence;
  status: 'pass' | 'fail' | 'skip';
  output: string;
  duration: number;
}

export type DependencyAuditSeverity = 'info' | 'low' | 'moderate' | 'high' | 'critical';

export interface DependencyAuditFinding {
  package: string;
  severity: DependencyAuditSeverity;
  advisories: string[];
  fix: 'available' | 'none_reported' | 'unknown';
}

export interface DependencyAuditResult {
  status: 'clean' | 'findings' | 'incomplete';
  failOn: 'never' | Exclude<DependencyAuditSeverity, 'info'>;
  thresholdFailed: boolean;
  highestSeverity?: DependencyAuditSeverity;
  totalFindings: number;
  findings: DependencyAuditFinding[];
}

export interface SastResult {
  status: 'pass' | 'fail' | 'skip';
  output: string;
  duration: number;
}

export interface HealthResult {
  status: 'pass' | 'fail' | 'skip';
  url: string;
  responseCode: number | null;
  duration: number;
  /** Response body from the health endpoint (truncated to 2 KB, only on pass) */
  responseBody?: string;
  /** Stdout/stderr captured from the start command (only populated on failure for diagnostics) */
  startOutput?: string;
}

export interface PageResult {
  path: string;
  status: 'pass' | 'fail';
  screenshotPath: string;
  /** Reference to the on-disk screenshot (populated after collection from host filesystem) */
  screenshot?: ScreenshotRef;
  consoleErrors: string[];
  assertions: AssertionResult[];
  loadTime: number;
}

export interface AssertionResult {
  selector: string;
  type: PageAssertion['type'];
  expected: string | undefined;
  actual: string | undefined;
  passed: boolean;
}

export interface FactCheckResult {
  factId: string;
  proves: string[];
  kind?: string;
  artifactPath: string;
  command: string;
  passed: boolean;
  status?: 'pass' | 'fail' | 'waived' | 'replaced' | 'pending_human';
  exitCode?: number;
  durationMs?: number;
  artifact?: {
    path: string;
    change?: string;
    exists: boolean;
    changed: boolean;
    hash?: string;
  };
  attachments?: FactEvidenceAttachment[];
  reasoning: string;
  stdout?: string;
  stderr?: string;
}

export interface FactEvidenceAttachment {
  kind: 'screenshot' | 'trace' | 'video' | 'report' | 'log' | 'artifact';
  path: string;
  label?: string;
  /** Reference to the on-disk screenshot when this attachment is a collected PNG screenshot. */
  screenshot?: ScreenshotRef;
}

export interface FactValidationResult {
  status: 'pass' | 'fail' | 'skip' | 'pending_human';
  results: FactCheckResult[];
}

export interface RequirementsCheckItem {
  criterion: string;
  met: boolean;
  note?: string;
}

export interface TaskReviewResult {
  status: 'pass' | 'fail' | 'uncertain';
  reasoning: string;
  issues: string[];
  model: string;
  screenshots: ScreenshotRef[];
  diff: string;
  /** Per-contract human-review requirements coverage check */
  requirementsCheck?: RequirementsCheckItem[];
  /** Reviewer's assessment of agent-reported and detected deviations */
  deviationsAssessment?: DeviationsAssessment;
  /** Token counts from the LLM call(s) that produced this result. Absent for unmetered CLI reviews. */
  tokenUsage?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    costUsd?: number;
  };
  /** Optional frozen multi-axis review metadata. Kept in validation JSON for compatibility. */
  reviewBatch?: ReviewBatchResult;
  /** Structured first-gate overflow state; never inferred from model issue text. */
  firstGateOverflow?: { reportedCount: number; retainedFindingCount: number };
  /** Canonical identities paired with bounded first-gate issue text. */
  firstGateFindings?: InitialReviewFinding[];
}

export type ReviewAxis =
  | 'contract_completeness'
  | 'security_authority'
  | 'lifecycle_reliability'
  | 'persistence_reproducibility'
  | 'tests_integration';

export interface StructuredReviewFinding {
  id: string;
  axis: ReviewAxis;
  severity: 'MEDIUM' | 'HIGH' | 'CRITICAL';
  path: string;
  line?: number;
  symbol?: string;
  claim: string;
  evidence: string;
  remediation: string;
  confidence: number;
  state?: 'new' | 'fixed' | 'open' | 'regressed';
}

/** Exact source record from the standard first-gate reviewer; no metadata is inferred. */
export interface InitialReviewFinding {
  id: string;
  source: 'initial-review';
  issue: string;
}

export type ReviewFindingCandidate = StructuredReviewFinding | InitialReviewFinding;

export interface ReviewAxisRun {
  axis: ReviewAxis;
  status: 'completed' | 'unavailable';
  attempts: number;
  /** Elapsed time across all attempts for this isolated axis. Optional for frozen historical batches. */
  durationMs?: number;
  error?: string;
  /** Typed, bounded failure detail for new review batches. */
  failure?: ReviewFailure;
}

export type ReviewFailureKind =
  | 'invalid-response'
  | 'timeout'
  | 'provider-unavailable'
  | 'runner-failed'
  | 'head-changed';

export type ReviewProgressStage = 'axes' | 'synthesis' | 'closure' | 'finalizing';

export type ReviewProgressAxisStatus = 'queued' | 'running' | 'completed' | 'unavailable';

/** Safe operational state for one required frozen-review axis. */
export interface ReviewProgressAxis {
  axis: ReviewAxis;
  status: ReviewProgressAxisStatus;
  attempt: number;
  durationMs?: number;
  failureKind?: ReviewFailureKind;
}

/**
 * Independently renderable progress for the currently running Review phase.
 * This is operational telemetry only: it carries no prompts, provider output,
 * findings, or review authority.
 */
export interface ReviewProgressSnapshot {
  attempt: number;
  startedAt: string;
  updatedAt: string;
  elapsedMs: number;
  guardrailMs: number;
  stage: ReviewProgressStage;
  axes: ReviewProgressAxis[];
}

export interface ReviewFailure {
  kind: ReviewFailureKind;
  code: string;
  message: string;
  retryable: boolean;
}

export interface ReviewBatchResult {
  id: string;
  diffHash: string;
  reviewedHead: string;
  promptVersion: string;
  schemaVersion: string;
  model: string;
  axes: ReviewAxisRun[];
  candidates: ReviewFindingCandidate[];
  /** Source-addressable findings produced by the standard first-gate review. */
  initialFindings: InitialReviewFinding[];
  accepted: ReviewFindingCandidate[];
  rejected: Array<{ sourceIds: string[]; reason: string }>;
  merged: Array<{ finding: StructuredReviewFinding; sourceIds: string[] }>;
  synthesis: 'model' | 'deterministic-fallback' | 'unavailable';
  durationMs: number;
  infrastructureUnavailable?: boolean;
  /** Explicit authority for new batches; absent batches retain conservative legacy handling. */
  quality?: 'healthy' | 'degraded';
  /** Stable, bounded machine-readable explanations for a degraded council. */
  degradationReasons?: string[];
  tokenUsage?: TaskReviewResult['tokenUsage'];
  /** Cross-attempt finding history. Optional so historical validation JSON stays readable. */
  ledger?: ReviewFindingLedgerEntry[];
  /** Whether the repair delta was trustworthy enough to support closure decisions. */
  repairDelta?: ReviewRepairDelta;
  /** Fail-closed closure verification metadata for the prior active findings. */
  closureVerification?: ReviewClosureVerification;
  /** Bounded marker that the first gate reported findings beyond the retained identity cap. */
  firstGateOverflow?: { reportedCount: number; retainedFindingCount: number };
  /** Independent second-opinion provenance for recurring-finding adjudication. */
  adjudication?: ReviewAdjudication;
}

export interface ReviewAdjudication {
  kind: 'recurrence-hoist';
  originalReviewBatchId?: string;
  candidateFindingIds: string[];
  confirmedFindingIds: string[];
}

export interface ReviewFindingLedgerEntry {
  semanticId: string;
  finding: ReviewFindingCandidate;
  state: 'new' | 'open' | 'fixed' | 'regressed';
  priorSourceIds: string[];
  currentSourceIds: string[];
  closureEvidence?: string;
  /** Durable proof for a verified fixed finding. Cleared when it regresses. */
  resolution?: ReviewFindingResolution;
}

export interface ReviewFindingResolution {
  reviewedHead: string;
  repairDiffHash?: string;
  evidence: string;
}

export interface ReviewRepairDelta {
  status: 'available' | 'unavailable';
  fromHead: string;
  toHead: string;
  diffHash?: string;
  reason?: string;
}

export interface ReviewClosureVerification {
  status: 'completed' | 'unavailable' | 'invalid';
  decisions: Array<{ semanticId: string; fixed: boolean; evidence?: string }>;
  reason?: string;
}

export interface AdvisoryBrowserQaObservation {
  id: string;
  /** Scenario this observation relates to, when scenario-backed QA was possible. */
  scenarioId?: string;
  status: 'pass' | 'fail' | 'uncertain';
  summary: string;
  details?: string;
  screenshots: ScreenshotRef[];
  /** Suggestions for required facts when advisory evidence exposes a weak proof boundary. */
  suggestedFacts?: string[];
}

export interface AdvisoryBrowserQaResult {
  status: 'pass' | 'fail' | 'uncertain' | 'skip';
  reasoning: string;
  model?: string;
  durationMs?: number;
  observations: AdvisoryBrowserQaObservation[];
  screenshots: ScreenshotRef[];
  /** Token counts from advisory reviewer calls, when available. */
  tokenUsage?: {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    cacheCreationInputTokens?: number;
    costUsd?: number;
  };
}

/** A single failed finding extracted from a ValidationResult for recurring-detection. */
export interface ValidationFinding {
  /** Stable ID: 'fact:<hash>' | 'review:<hash>' | 'req:<hash>' */
  id: string;
  source: 'fact_validation' | 'task_review' | 'requirements_check';
  /** Human-readable description of the finding */
  description: string;
  /** Reviewer or validator reasoning */
  reasoning?: string;
  /** Whether this finding was observed now, carried from history, or requires human judgment. */
  provenance?: 'current' | 'carried' | 'human_requirement';
  /** Immutable review identity when the finding came from an AI review packet. */
  reviewedHead?: string;
  diffHash?: string;
}

/** A human decision to dismiss or provide guidance for a recurring validation finding. */
export interface ValidationOverride {
  findingId: string;
  /** Original finding description (for display + reviewer prompt context) */
  description: string;
  action: 'dismiss' | 'guidance';
  /** Human's reason for dismissal */
  reason?: string;
  /** Human's guidance for the agent on how to fix this */
  guidance?: string;
  createdAt: string;
}
