import type { InputBundleRef } from '../schemas/input-bundle.schema.js';
import type { OutputMode } from './actions.js';
import type { SpecContract } from './contract.js';
import type { EscalationRequest } from './escalation.js';
import type { ExecutionCapacityProbeFailure } from './launch-config.js';
import type { PodOptions } from './pod-options.js';
import type { OperatorActor } from './podsitter.js';
import type { ExecutionTarget, NetworkPolicyMode, PimGroupConfig, Profile } from './profile.js';
import type { ProviderAccountProvider } from './provider-account.js';
import type { ReadinessReview } from './readiness.js';
import type { ProviderFailureClassification, RuntimeType } from './runtime.js';
import type { TaskSummary } from './task-summary.js';
import type { ValidationFinding, ValidationOverride, ValidationResult } from './validation.js';

export interface PreSubmitReviewSnapshot {
  status: 'pass' | 'fail' | 'uncertain' | 'skipped';
  /** Hash of the diff this verdict applies to. Cache keyed by this. */
  diffHash: string;
  /** Final complete packet identity, including task, summary and reference context. */
  inputHash?: string;
  /** Where the diff was read from when the verdict was produced. */
  diffSource?: 'container' | 'worktree' | 'none';
  /** Scope counters for the reviewed diff. Used to reject stale cache hits. */
  filesReviewed?: number;
  linesAdded?: number;
  linesRemoved?: number;
  /** Pod/worktree identity at review time. Used to avoid cross-container stale hits. */
  containerId?: string | null;
  worktreePath?: string | null;
  startCommitSha?: string | null;
  reasoning: string;
  issues: string[];
  /** The reviewer model used (e.g. 'sonnet'). */
  model: string;
  /** ISO timestamp of when the pre-submit pass ran. */
  checkedAt: string;
}

export interface ReferenceRepo {
  url: string;
  mountPath: string; // derived from last URL segment at pod creation time
  /**
   * Name of the profile that contributed this URL, when the user picked it
   * from the profile list. Lets the daemon resolve GitHub auth while ADO uses
   * the daemon's Azure CLI/managed identity.
   * from the source profile at clone time. Absent for ad-hoc URLs, which
   * clone unauthenticated.
   */
  sourceProfile?: string;
}

export interface SpecFile {
  /** Repo-relative path where the spec file should exist on the pod branch. */
  path: string;
  /** UTF-8 file contents. */
  content: string;
}

/**
 * Token counts per processing phase for a pod. Agent phases use open-ended
 * `agent_rework_N` keys (N >= 1); `agent_initial` covers the first run.
 * `review`, `plan_eval`, and `advisory` cover harness-side AI calls. Indexed as a Partial
 * record so missing phases are treated as zero.
 */
export type PhaseTokenUsage = Partial<
  Record<
    'agent_initial' | `agent_rework_${number}` | 'review' | 'plan_eval' | 'advisory',
    {
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens?: number;
      cacheCreationInputTokens?: number;
      costUsd?: number;
    }
  >
>;

export type TokenTelemetryAccuracy = 'complete' | 'partial' | 'repaired';

export type PodCostBucket = 'work' | 'rework' | 'validation' | 'advisory' | 'unattributed';

/** Stored amounts may themselves be historical estimates. Never a billing receipt. */
export interface CostEvidence {
  basis: 'stored_subtotal';
  billingVerified: false;
  knownEstimatedCostUsd: number;
  /** Recognized phase entries missing a stored amount; unreadable whole payloads have unknown phase counts. */
  unavailablePhaseCount: number;
  conflictingPodCount: number;
  diagnostics: Array<{ podId: string; code: string; message: string }>;
  omittedDiagnosticCount: number;
}

export interface PodCostSegment {
  storedCostUsd?: number | null;
  attribution?: 'stored' | 'unavailable' | 'unattributed';
  bucket: PodCostBucket;
  label: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  sourcePhases: string[];
}

export interface PodCostBreakdownResponse {
  /** Pod-only Azure sandbox compute estimate; absent for Docker and older daemons. */
  resourceCost?: PodResourceCost;
  costEvidence?: CostEvidence;
  taskExecution?: import('./task-execution.js').TaskExecutionSummary | null;
  podId: string;
  model: string | null;
  totalCostUsd: number;
  inputTokens: number;
  outputTokens: number;
  segments: PodCostSegment[];
}

export interface PodResourceCost {
  state: 'estimated' | 'partial' | 'unavailable';
  estimateUsd: number | null;
  observationCutoff: string | null;
}

/** Current recoverable infrastructure incident affecting this pod, if any. */
export interface AzureSandboxInfrastructureFailure {
  source: 'azure-sandbox';
  code: 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN';
  phase: 'setup' | 'agent';
  statusCode: number;
  /** Bounded, allowlisted Azure response diagnostics only. */
  diagnostics: Record<string, string>;
  safeAgentRestart: boolean;
  recoveryDisposition:
    | 'automatic_retry_scheduled'
    | 'automatic_retry_exhausted'
    | 'agent_execution_ambiguous'
    | 'sandbox_cleanup_unconfirmed';
  occurredAt: string;
  retryNotBefore: string | null;
}

/** Durable pre-provision fetch incident. This never represents agent execution. */
export interface GitFetchInfrastructureFailure {
  source: 'git-fetch';
  code: 'GIT_FETCH_TRANSIENT';
  branch: string;
  purpose: 'base' | 'start';
  diagnostics: string;
  attemptCount: number;
  recoveryDisposition: 'automatic_retry_scheduled';
  occurredAt: string;
  retryNotBefore: string;
}

/**
 * Durable pre-provision wait: Docker could not report host capacity, so the queued
 * pod has not created any workspace or container yet and is re-enqueued automatically.
 */
export interface ExecutionCapacityInfrastructureFailure {
  source: 'execution-capacity';
  code: 'EXECUTION_CAPACITY_UNVERIFIED';
  /** The underlying `docker info` failure, when one was recorded. */
  probe: ExecutionCapacityProbeFailure | null;
  /** Bounded operator explanation (sanitized). */
  diagnostics: string;
  attemptCount: number;
  recoveryDisposition: 'automatic_retry_scheduled';
  occurredAt: string;
  retryNotBefore: string;
}

/** Durable wait at the initial Docker bridge allocation, before any pod container or sidecar. */
export interface DockerNetworkCapacityInfrastructureFailure {
  source: 'docker-network';
  code: 'HOST_NETWORK_CAPACITY';
  lifecycleGeneration: number;
  /** Preserve normal vs. recovery execution semantics when reusing the prepared checkout. */
  isRecovery: boolean;
  bareRepoPath: string | null;
  /** Set only if the independent host-size gate also blocks a subsequent pass. */
  probe: ExecutionCapacityProbeFailure | null;
  attemptCount: number;
  recoveryDisposition: 'automatic_retry_scheduled';
  occurredAt: string;
  retryNotBefore: string;
}

export type PodInfrastructureFailure =
  | AzureSandboxInfrastructureFailure
  | GitFetchInfrastructureFailure
  | ExecutionCapacityInfrastructureFailure
  | DockerNetworkCapacityInfrastructureFailure;

export type ProviderAttemptOutcome = 'completed' | 'failed' | 'aborted' | 'quota_exhausted';

/**
 * Immutable identity and terminal accounting for one contiguous provider run.
 * `profileReference` identifies the pod's persisted, resolved profile snapshot
 * by content hash without copying credential-bearing JSON into the ledger or API.
 */
export interface ProviderAttempt {
  podId: string;
  ordinal: number;
  provider: ProviderAccountProvider;
  providerAccountId: string | null;
  runtime: RuntimeType;
  model: string;
  profileReference: string;
  nativeSessionId: string | null;
  startedAt: string;
  endedAt: string | null;
  outcome: ProviderAttemptOutcome | null;
  classification: ProviderFailureClassification | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  preSubmitReviewRuns: number;
  handoffReference: string | null;
}

export type PodStatus =
  | 'queued'
  | 'provisioning'
  | 'running'
  | 'awaiting_input'
  | 'validating'
  | 'validated'
  | 'research_ready'
  | 'failed'
  | 'review_required'
  | 'approved'
  | 'merging'
  | 'merge_pending'
  | 'complete'
  | 'paused'
  | 'handoff'
  | 'killing'
  | 'killed';

export interface ValidationWaiver {
  /** ISO timestamp when an operator bypassed failed validation. */
  waivedAt: string;
  /** Human identity if available; currently "human" for desktop/API force-approve. */
  waivedBy: string;
  /** Structured provenance for new waivers; waivedBy remains for compatibility. */
  actor?: OperatorActor;
  /** Operator-supplied reason or the daemon default. */
  reason: string;
  /** Validation attempt that produced the waived result. */
  attempt: number | null;
  /** Failed validation phases at waiver time (e.g. ["facts", "review"]). */
  failedPhases: string[];
  /** Failed required fact IDs at waiver time. Empty when facts were not the failure. */
  failedFactIds: string[];
  /** Original diagnostic when an override replaces the active blocker, not PR copy. */
  previousBlocker?: string;
  /** Separate human delivery authority; never a passing check or a legacy waiver. */
  manualDelivery?: {
    kind: 'skip' | 'override';
    binding: string;
    commitSha: string;
    treeSha: string;
  };
}

export interface ResearchFindings {
  generation: number;
  cycle: number;
  configDigest: string;
  evidenceHash: string;
  summary: TaskSummary;
  result: string | null;
  artifactsPath: string;
  snapshotHash: string;
  readyAt: string;
  acceptance: { actor: OperatorActor; acceptedAt: string } | null;
}

export interface Pod {
  /** Current question evidence, bound to the generation/cycle by the daemon. */
  questionActivity?: QuestionActivity;
  /** Historical decisions do not become release authority. */
  implementationHolds?: ImplementationHoldReceipt[];
  /** Hidden from the default fleet only; no execution or resource custody is released. */
  fleetArchivedAt?: string | null;
  operatorDisposal?: import('./operator-disposal.js').OperatorDisposalReceipt | null;
  /** Display routing hint only, not eligibility or deletion authority. */
  retainedDockerCustody?: boolean;
  /** Frozen workflow projection; absent on historical launches. */
  completionPolicy?: 'accept-findings' | null;
  researchFindings?: ResearchFindings | null;
  /** Human closeout of the current failure; independent of execution status. */
  failureClosedAt?: string | null;
  /** Present for composable launches; a missing/corrupt snapshot must never fall back to a live profile. */
  launchConfigDigest?: string | null;
  /** Durable worker settlement; this never grants validation or delivery authority. */
  finalization?: {
    generation: number;
    cycle: number;
    phase: 'running' | 'awaiting_human' | 'ready' | 'preserving' | 'finalizing' | 'finished';
    agentSettledAt: string | null;
    result: string | null;
    /** Compact display excerpt only; the complete durable result remains stored. */
    resultTruncated?: boolean;
    pendingDecisionId: string | null;
    sourcePreservedAt: string | null;
  } | null;
  /** Read-only list diagnostics. Raw control-plane reads still reject corrupt state. */
  recordDiagnostics?: Array<{
    field: string;
    code: 'invalid_json' | 'invalid_shape' | 'size_limit';
  }>;

  id: string;
  /** Legacy identity key: UUID for composable pods, name for legacy pods. Not a display label. */
  profileName: string;
  /** Read-only captured label and current availability; never launch authority. */
  profileDisplay?: PodProfileDisplay;
  task: string;
  status: PodStatus;
  model: string;
  runtime: RuntimeType;
  /** Provider account selected at creation; null for legacy rows or accountless providers. */
  providerAccountIdSnapshot: string | null;
  /** Provider/product identity selected at creation; null only for legacy rows. */
  providerIdSnapshot: string | null;
  executionTarget: ExecutionTarget;
  branch: string;
  /** Monotonically increasing ownership epoch for async lifecycle continuations. */
  lifecycleGeneration: number;
  containerId: string | null;
  worktreePath: string | null;
  validationAttempts: number;
  maxValidationAttempts: number;
  lastValidationResult: ValidationResult | null;
  lastValidationFindings: ValidationFinding[] | null;
  lastCorrectionMessage: string | null;
  pendingEscalation: EscalationRequest | null;
  escalationCount: number;
  skipValidation: boolean;
  /** Actor that most recently enabled skip-validation, retained until consumed or disabled. */
  skipValidationActor?: (OperatorActor & { manualSkipGeneration?: number }) | null;
  createdAt: string;
  startedAt: string | null;
  runningAt: string | null;
  completedAt: string | null;
  /** Sanitized durable explanation for the latest terminal failure. */
  failureReason: string | null;
  /** Current machine-readable infrastructure failure, separate from validation results. */
  infrastructureFailure: PodInfrastructureFailure | null;
  /** Number of automatic fresh-sandbox recoveries consumed for the current run. */
  infrastructureRecoveryCount: number;
  updatedAt: string;
  userId: string;
  /**
   * Email of the human who created this pod (from the JWT `preferred_username`
   * claim). Used to pre-fill `git config --global user.email` inside the
   * container so interactive commits don't fail with "Author identity unknown".
   * Null for legacy pods predating this field.
   */
  creatorEmail: string | null;
  /**
   * Display name of the human who created this pod (from the JWT `name`
   * claim). Used to pre-fill `git config --global user.name` inside the
   * container. Null for legacy pods predating this field.
   */
  creatorName: string | null;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
  previewUrl: string | null;
  /**
   * Whether this pod's profile has a web UI (derived from profile.hasWebUi at
   * provisioning). Controls visibility of the preview card in the desktop.
   */
  hasWebUi: boolean;
  prUrl: string | null;
  mergeBlockReason: string | null;
  plan: { summary: string; steps: string[] } | null;
  progress: {
    phase: string;
    description: string;
    currentPhase: number;
    totalPhases: number;
  } | null;
  contract?: SpecContract | null;
  claudeSessionId: string | null;
  codexSessionId: string | null;
  piSessionId: string | null;
  /**
   * Orthogonal axes describing how this pod is driven and where its output
   * goes. Replaces the legacy `outputMode` enum.
   */
  options: PodOptions;
  /**
   * @deprecated Mirrors `options` for wire/storage back-compat. New code should
   * read `options` directly. Kept in sync by the pod repository.
   */
  outputMode: OutputMode;
  /**
   * Optional branch/ref used as the worktree start point. When null, the pod
   * starts from `baseBranch`. This lets spec branches provide durable context
   * while the resulting PR still targets `baseBranch` (usually `main`).
   */
  startBranch: string | null;
  baseBranch: string | null;
  /**
   * Local spec files to commit onto the pod branch before the agent starts.
   * Stripped from API wire responses because contents can be large.
   */
  specFiles: SpecFile[] | null;
  /**
   * Local spec files to expose as runtime-only context. These are never
   * committed to the pod branch and are stripped from API wire responses.
   */
  specContextFiles: SpecFile[] | null;
  /** Immutable reference attachments, never materialized in source. */
  inputBundle?: InputBundleRef | null;
  recoveryWorktreePath: string | null;
  reworkReason: string | null;
  reworkCount: number;
  recoveryCount: number;
  lastHeartbeatAt: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  /** Whether token/cost telemetry is complete, partial, or repaired from durable evidence. */
  tokenTelemetryAccuracy: TokenTelemetryAccuracy;
  /**
   * Ordered provider execution history when attempt-ledger persistence is available.
   * Undefined on internal/legacy repository objects; full pod API responses project `[]`.
   */
  providerAttempts?: ProviderAttempt[];
  commitCount: number;
  lastCommitAt: string | null;
  startCommitSha: string | null;
  linkedPodId: string | null;
  taskSummary: TaskSummary | null;
  /**
   * Cached verdict from the agent's `pre_submit_review` tool call. The daemon's
   * full reviewer skips its Tier 1 single-shot pass when this verdict is `pass`
   * AND `diffHash` matches the diff at validation time — i.e. the agent
   * hasn't changed code since the pre-submit pass.
   */
  preSubmitReview: PreSubmitReviewSnapshot | null;
  validationOverrides: ValidationOverride[] | null;
  validationWaiver: ValidationWaiver | null;
  readinessReview?: ReadinessReview | null;
  pimGroups: PimGroupConfig[] | null;
  /** Snapshot of the resolved profile config at pod creation time (after inheritance). */
  profileSnapshot: Profile | null;
  prFixAttempts: number;
  maxPrFixAttempts: number;
  fixPodId: string | null;
  /** Existing retained timestamp for the last fix-pod dispatch, when recorded. */
  lastFixPodSpawnedAt?: string | null;
  /**
   * Iteration counter for fix pods running under `profile.reuseFixPod = true`.
   * 0 for non-fix pods or the first iteration; increments each time the same
   * fix pod is re-enqueued for a new round of CI / review feedback.
   */
  fixIteration: number;
  /** Token budget for this pod (input + output). null = no budget. Inherited from profile at creation. */
  tokenBudget: number | null;
  /** Number of times the user has approved a budget extension for this pod. */
  budgetExtensionsUsed: number;
  /** Why the pod is paused. Provider limits use a distinct queue-driven continuation flow. */
  pauseReason: 'budget' | 'manual' | 'provider_limit' | null;
  /** Reference repos cloned read-only into the container for research pods. */
  referenceRepos: ReferenceRepo[] | null;
  /** Host path where /workspace was extracted on pod completion (artifact mode). */
  artifactsPath: string | null;
  /**
   * Raw human-typed handoff instructions. Set in one of two places:
   *  - at creation, via `CreatePodRequest.handoffInstructions` (the Pi →
   *    interactive-workspace flow); or
   *  - at promote time, when `ap complete` supplies a promotion-time
   *    correction (which replaces any creation-time value — see
   *    `promoteToAuto`).
   * Read once when the recovery restart composes `handoffContext`. Null for
   * pods created without instructions and never promoted with any.
   */
  handoffInstructions: string | null;
  /**
   * Composed handoff blob (instructions + commit log + diff stat) written
   * after `syncWorkspaceBack()` runs on the recovery restart. Rendered as
   * the `## Handoff` section in the agent's CLAUDE.md so the spawned agent
   * picks up after the human's interactive session with full context.
   * Null when the pod was never promoted.
   */
  handoffContext: string | null;
  /** ID of the scheduled job that spawned this pod (null for on-demand pods). */
  scheduledJobId: string | null;
  /**
   * IDs of the pods this pod depends on. A pod is only enqueued once *all*
   * listed parents reach `validated`. Empty array = no dependencies.
   */
  dependsOnPodIds: string[];
  /**
   * @deprecated Legacy single-parent mirror (= dependsOnPodIds[0] or null).
   * New code should read `dependsOnPodIds`. Kept in sync by the repository
   * until the follow-up migration removes the underlying DB column.
   */
  dependsOnPodId: string | null;
  /** Series this pod belongs to (null for standalone pods). */
  seriesId: string | null;
  /** Human-readable series name (null for standalone pods). */
  seriesName: string | null;
  /**
   * Series purpose (from `purpose.md`) for series pods. Used as the PR "Why"
   * section and title instead of the individual brief task, and rendered as
   * `## Purpose` in the agent's CLAUDE.md.
   *
   * The wire/column name `seriesDescription` is preserved for backwards
   * compatibility with desktop clients that decode this field directly.
   */
  seriesDescription: string | null;
  /**
   * Series design (from `design.md`) for series pods. Rendered as `## Design`
   * in the agent's CLAUDE.md alongside the purpose section. Carries seams,
   * cross-pod contracts, UX flows, file map, and reference reading.
   */
  seriesDesign: string | null;
  /**
   * Human-readable title for this pod, sourced from the brief's frontmatter
   * `title` field. Null for standalone (non-series) pods or briefs without a
   * title in their frontmatter.
   */
  briefTitle: string | null;
  /**
   * Per-brief advisory list of files this pod expects to modify. The reviewer
   * flags deviations as discussion items, not failures. Directory shorthand
   * (a path ending in `/`) means "anything under this directory".
   */
  touches: string[] | null;
  /**
   * Per-brief advisory list of files this pod should not modify. The reviewer
   * flags deviations as discussion items, not failures.
   */
  doesNotTouch: string[] | null;
  /**
   * Series PR mode this pod participates in: 'single' (all series pods share
   * one branch + one PR), 'stacked' (each pod owns its own PR), or 'none'
   * (push branches, no PR). null for non-series pods.
   */
  prMode: 'single' | 'stacked' | 'none' | null;
  /** When the dependency pod reached validated and this pod was enqueued. */
  dependencyStartedAt: string | null;
  /**
   * When true (stacked series), this pod waits for its parent to reach `complete`
   * (fully merged) before starting. When false (single-branch series or standalone),
   * it starts as soon as the parent reaches `validated`.
   */
  waitForMerge: boolean;
  /**
   * Names of sidecars this pod requested at creation time (e.g. `['dagger']`).
   * Persisted so daemon-restart recovery can re-resolve + re-spawn them.
   * Empty array when the pod declared no sidecars.
   */
  requireSidecars: string[];
  /**
   * Map of sidecar name → container id for sidecars spawned for this pod.
   * E.g. `{ dagger: 'abc123...' }`. Empty/null when no sidecars were requested.
   * Used for orphan reconciliation and teardown cascade.
   */
  sidecarContainerIds: Record<string, string> | null;
  /**
   * Branch names the daemon pushed to the test repo on behalf of this pod
   * (via `ado.run_test_pipeline`). Cleared on pod end so the branch-cleanup
   * sweep can reap them.
   */
  testRunBranches: string[] | null;
  /**
   * Set by the daemon when the auto-commit deletion guard aborts a commit —
   * almost always because `syncWorkspaceBack()` failed and left the host worktree
   * missing files while the git index still references them. When true, the
   * desktop should disable "Create PR" / merge actions and show a recovery banner:
   * the agent's real work may still live in the container and retrying the push
   * will commit a phantom mass-delete.
   */
  worktreeCompromised: boolean;
  /** When true, the pod is automatically approved once it reaches `validated` — no human gate. */
  autoApprove: boolean;
  /** When true, agent `ask_human` calls are rerouted to the reviewer AI model instead of blocking. */
  disableAskHuman: boolean;
  /**
   * ISO timestamp when an operator force-completed this pod (admin escape hatch
   * that skips remaining push / PR / merge steps). Null when the pod completed
   * normally.
   */
  forceCompletedAt: string | null;
  /** Operator-supplied reason for the force-complete. Null when not force-completed. */
  forceCompletedReason: string | null;
  /**
   * ISO timestamp of the most recent liveness signal for this pod — either an
   * AgentEvent from the runtime stream or a system status emission during
   * bootstrap/recovery. The stuck-pod watchdog reads this to detect `running`
   * pods that have gone silent (container hang, network blip) and auto-fails
   * them so the concurrency slot frees up. Null until the first signal arrives.
   * The DB column is `last_agent_event_at` for historical reasons.
   */
  lastAgentEventAt: string | null;
  /**
   * ISO timestamp when an operator kicked this pod (manual unstick: re-enqueues a
   * stuck queued pod, or kills + fails a stuck running/provisioning pod).
   */
  kickedAt: string | null;
  /** Operator-supplied reason for the kick. */
  kickedReason: string | null;
  /**
   * One-shot flag set by `promoteToAuto` when the operator promoted an
   * interactive pod with `--skip-agent`. `processPod` clears it before
   * handing off to `handleCompletion`, so the agent is skipped exactly once.
   */
  skipAgent: boolean;
  /**
   * SHA-256 hex digests of every script in `profile.deployment.allowedScripts`
   * captured from the bare repo at the base ref when the pod was provisioned.
   * Keyed by repo-relative script path. The deploy handler refuses to execute
   * a script whose current container content does not match its baseline,
   * blocking the agent from editing-then-invoking. `null` for pods without
   * deployment enabled (or pods predating migration 079).
   */
  deployBaselineHashes: Record<string, string> | null;
  /**
   * Token counts consumed by harness-side AI calls (e.g. AI review, plan evaluation)
   * and per-attempt agent runs. Keyed by phase name. Populated as each phase completes;
   * null until any harness AI call or agent run completes.
   */
  phaseTokenUsage: PhaseTokenUsage | null;
  /** Effective network policy mode snapshotted at provisioning (ADR-020). NULL for pre-migration pods. */
  networkPolicyResolved: NetworkPolicyMode | null;
  /**
   * One-shot flag set by the reconciler when it re-queues a pod after host wake or
   * daemon restart. `processPod()` reads this at the validation entry point to decide
   * whether to penalise the pod (wake-recovery: no increment; restart-recovery:
   * increment as normal). Cleared to `null` after the first validation entry so
   * subsequent attempts inside the same recovered run behave normally.
   */
  lastRecoveryTrigger: 'wake' | 'restart' | null;
  /**
   * Number of messages currently queued in `pending_fix_feedback` for this
   * pod's next fix-pod iteration. 0 when no messages are queued. Only
   * meaningful on parent pods (always 0 for fix pods themselves).
   */
  queueLength?: number;
}

export interface CreatePodRequest {
  intentionalRerun?: import('./dispatch-preflight.js').IntentionalRerun;
  profileName: string;
  task: string;
  model?: string;
  runtime?: RuntimeType;
  executionTarget?: ExecutionTarget;
  branch?: string;
  /** Override the profile's branch prefix for this pod (e.g. 'hotfix/'). Ignored when branch is set. */
  branchPrefix?: string;
  skipValidation?: boolean;
  contract?: SpecContract;
  /**
   * Per-pod override of the profile's pod options. Each field is
   * independently overridable — `{agentMode:'interactive'}` keeps the
   * profile's `output` choice.
   */
  options?: Partial<PodOptions>;
  /**
   * @deprecated Prefer `options`. When set, resolves to the corresponding
   * `PodOptions` via `podOptionsFromOutputMode()`. Ignored if `options` is set.
   */
  outputMode?: OutputMode;
  /** Optional checkout/source branch. Defaults to baseBranch/profile default. */
  startBranch?: string;
  baseBranch?: string;
  /**
   * Durable handoff instructions to persist on the pod at creation time —
   * used by the Pi → interactive-workspace flow so the reasoning handoff
   * survives independently of the originating Pi session. Persisted through
   * the same `handoffInstructions` mechanism used at promotion, mirrored into
   * the workspace at `/workspace/.autopod/pi-handoff.md`, and reused as the
   * promoted agent's handoff unless a promotion-time correction replaces it.
   * Rejected when empty; capped at `MAX_HANDOFF_INSTRUCTIONS_LENGTH`.
   */
  handoffInstructions?: string;
  /** Local spec files to materialize onto the pod branch before the agent starts. */
  specFiles?: SpecFile[];
  /** Local spec files to expose as runtime-only context under /autopod/spec. */
  specContextFiles?: SpecFile[];
  /** Sealed user-owned reference attachments; null explicitly clears inherited inputs. */
  inputBundle?: InputBundleRef | null;
  linkedPodId?: string;
  /** PIM groups to activate for the duration of this pod */
  pimGroups?: PimGroupConfig[];
  /** Existing PR URL to carry forward (used for fix pods — skips PR creation) */
  prUrl?: string | null;
  /** Override the profile's token budget. Omit to inherit; explicit null disables the limit. */
  tokenBudget?: number | null;
  /**
   * Reference repos to clone read-only into the container. Mount paths are
   * derived automatically. When `sourceProfile` is set, the daemon resolves
   * GitHub auth from that profile at clone time; ADO uses daemon Entra auth. Ad-hoc
   * URLs (no `sourceProfile`) clone unauthenticated — must be public/SSH.
   */
  referenceRepos?: { url: string; sourceProfile?: string }[];
  /** ID of the scheduled job that spawned this pod (null for on-demand pods). */
  scheduledJobId?: string | null;
  /**
   * IDs of the pods this pod depends on. The pod stays `queued` until *all*
   * listed parents reach `validated`. Multi-parent enables fan-in (e.g. an
   * integration pod waiting on both a frontend and a backend pod).
   */
  dependsOnPodIds?: string[];
  /**
   * @deprecated Prefer `dependsOnPodIds`. When provided, it is upgraded to a
   * single-element array. Ignored if `dependsOnPodIds` is also set.
   */
  dependsOnPodId?: string | null;
  /** Series this pod belongs to. */
  seriesId?: string | null;
  /** Human-readable series name. */
  seriesName?: string | null;
  /** Series purpose (from `purpose.md`). Used as the PR "Why" section and rendered as `## Purpose` in CLAUDE.md. */
  seriesDescription?: string | null;
  /** Series design (from `design.md`). Rendered as `## Design` in CLAUDE.md. */
  seriesDesign?: string | null;
  /** Brief title from frontmatter (shown in the pipeline DAG). */
  briefTitle?: string | null;
  /** Per-brief advisory list of files this pod expects to modify. */
  touches?: string[];
  /** Per-brief advisory list of files this pod should not modify. */
  doesNotTouch?: string[];
  /** Series PR mode (single / stacked / none). Set by the series route on each created pod. */
  prMode?: 'single' | 'stacked' | 'none' | null;
  /**
   * Gate the next pod in a stacked series on this pod's PR being merged (complete).
   * Defaults to false — set to true for stacked-series non-root pods.
   */
  waitForMerge?: boolean;
  /**
   * Names of sidecars to spawn for this pod (e.g. `['dagger']`). Each name
   * must correspond to an enabled entry in `profile.sidecars`. Privileged
   * sidecars additionally require `profile.trustedSource: true`.
   */
  requireSidecars?: string[];
  /** Auto-approve the pod once it reaches `validated` — no human gate. Useful for overnight series. */
  autoApprove?: boolean;
  /** Redirect agent `ask_human` calls to the reviewer AI model instead of blocking. */
  disableAskHuman?: boolean;
}

export interface PodSummary {
  id: string;
  profileName: string;
  task: string;
  status: PodStatus;
  model: string;
  runtime: RuntimeType;
  branch?: string | null;
  baseBranch?: string | null;
  duration: number | null;
  filesChanged: number;
  createdAt: string;
}

/** Lightweight pod representation for monitoring and discovery consumers. */
/** Read-only, credential-free identity from the captured launch, never launch authority. */
export type PodRepositoryDisplay =
  | { kind: 'repository'; remote: string }
  | { kind: 'empty' }
  | { kind: 'unavailable' };

/** Profile name at launch, stable identity, and current editability. Missing snapshots stay explicit. */
export interface PodProfileDisplay {
  id: string | null;
  name: string | null;
  state: 'active' | 'archived' | 'deleted' | 'unavailable' | 'legacy';
}

export interface PodFleetDisplay {
  repository: PodRepositoryDisplay;
  progress: Pod['progress'];
  /** Running/validating state time, not CPU or billing. Null/absent means historical coverage unavailable. */
  activeTime?: { elapsedMs: number; activeSince: string | null } | null;
}

export interface ImplementationHoldTarget {
  version: 1;
  decisionId: string;
  generation: number;
  contractDigest: string;
}

export interface ImplementationHoldSelection extends ImplementationHoldTarget {
  factIds: string[];
}

export interface ImplementationHoldReceipt extends ImplementationHoldSelection {
  actor: OperatorActor;
  respondedAt: string;
  responseDigest: string;
}

export interface QuestionActivity {
  decisionId: string;
  workerActivityAt?: string;
  agentSettledAt?: string;
  sourcePreservedAt?: string;
}

export interface CompactPod {
  questionActivity?: QuestionActivity;
  implementationHolds?: ImplementationHoldReceipt[];
  operatorDisposal?: import('./operator-disposal.js').OperatorDisposalReceipt | null;
  /** Normalized parents; absent on older daemons or when compact metadata is unavailable. */
  dependsOnPodIds?: string[];
  fleetArchivedAt?: string | null;
  retainedDockerCustody?: boolean;
  completionPolicy?: Pod['completionPolicy'];
  failureClosedAt?: string | null;
  /** Absent on older daemons; present with null progress means no reported milestone. */
  display?: PodFleetDisplay;
  finalization?: Pod['finalization'];
  /** Read-only list diagnostics. Raw control-plane reads still reject corrupt state. */
  recordDiagnostics?: Array<{
    field: string;
    code: 'invalid_json' | 'invalid_shape' | 'size_limit';
  }>;

  id: string;
  title: string;
  taskExcerpt: string;
  taskSummary: string | null;
  /** Legacy identity key; prefer profileDisplay for presentation. */
  profileName: string;
  profileDisplay?: PodProfileDisplay;
  status: PodStatus;
  /** Present for paused pods; missing on older daemons. Null means no recorded reason. */
  pauseContext?: { reason: Pod['pauseReason'] };
  model: string;
  runtime: RuntimeType;
  executionTarget: ExecutionTarget;
  branch: string;
  baseBranch: string | null;
  seriesId: string | null;
  seriesName: string | null;
  options: PodOptions;
  hasWebUi: boolean;
  previewUrl: string | null;
  containerId: string | null;
  worktreePath: string | null;
  createdAt: string;
  startedAt: string | null;
  runningAt: string | null;
  updatedAt: string;
  completedAt: string | null;
  lastHeartbeatAt: string | null;
  failureReason: string | null;
  mergeBlockReason: string | null;
  lastCorrectionMessage: string | null;
  lastRecoveryTrigger?: 'wake' | 'restart' | null;
  pendingEscalationSummary: string | null;
  progressSummary: string | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  tokenTelemetryAccuracy: TokenTelemetryAccuracy;
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

/** Bounded keyset page used by fleet-discovery clients. */
export interface CompactPodPage {
  pods: CompactPod[];
  nextCursor: string | null;
}

/**
 * Per-pod process telemetry derived from the agent event stream plus
 * escalation/pod state. It describes how the agent worked, not whether the
 * resulting code is correct.
 */
export type QualityGrade = 'green' | 'yellow' | 'red';
export type QualityInspectionAvailability = 'available' | 'unavailable';
export type QualityInspectionUnavailableReason =
  | 'no_activity'
  | 'ambiguous_inspection'
  | 'unresolved_write'
  | 'mixed_pi_runtime'
  | 'historical_pi';

export interface QualitySignals {
  podId: string;
  /** Coverage of current operation evidence. Omitted on legacy responses. */
  operationEvidence?: {
    coverage: 'complete' | 'partial' | 'pending' | 'unavailable';
    /** Positive lower bounds when coverage is incomplete. Null means no verified count. */
    verifiedReads: number | null;
    verifiedEdits: number | null;
  };
  /** Whether retained events support inspection-dependent judgments. */
  inspectionAvailability: QualityInspectionAvailability;
  /** Non-sensitive explanation when inspection evidence is unavailable. */
  inspectionUnavailableReason: QualityInspectionUnavailableReason | null;
  /** Inspection-looking shell commands that could not be resolved safely. */
  ambiguousInspectionCount: number;
  /** Count of recognized repository inspections (`null` when unavailable). */
  readCount: number | null;
  /** Count of `create` + `modify` file-change events. */
  editCount: number;
  /** Distinct existing files modified; denominator for size-normalized process penalties. */
  modifiedFileCount: number;
  /** `readCount / max(editCount, 1)` — higher is better; `null` when unavailable. */
  readEditRatio: number | null;
  /** Distinct existing files modified before inspection; `null` when unavailable. */
  editsWithoutPriorRead: number | null;
  /** Human-attention escalations; excludes autonomous credential vending and terminal state. */
  userInterrupts: number;
  /** Distinct files with 3+ modify events — indicates thrashing. */
  editChurnCount: number;
  /** Stop-phrase/hedging/give-up patterns detected in agent output text. */
  tellsCount: number;
  /** Number of PR fix cycles the pod went through. */
  prFixAttempts: number;
  /** Whether the latest validation attempt passed (null = no validation ran). */
  validationPassed: boolean | null;
  /**
   * Aggregate of agent-driven `validate_in_browser` MCP calls, parsed from
   * tool_use events. `null` when the agent never invoked the tool.
   */
  browserChecks: {
    /** Number of `validate_in_browser` invocations. */
    calls: number;
    /** Sum of individual checks across all invocations. */
    totalChecks: number;
    /** Sum of passing checks across all invocations. */
    passedChecks: number;
  } | null;
  tokens: { input: number; output: number; costUsd: number };
  grade: QualityGrade;
  /**
   * Persisted numeric score (0..100) from `pod_quality_scores`, or `null`
   * if the pod hasn't reached a terminal state yet.
   */
  score: number | null;
  /** Exact model string at completion time, e.g. `'claude-opus-4-7'`. */
  model: string | null;
}

/**
 * Persisted process-health record written to `pod_quality_scores` on completion.
 * The table/field names remain for wire compatibility across score versions.
 */
export interface PodQualityScore {
  podId: string;
  /** Null when inspection-dependent scoring cannot be supported honestly. */
  score: number | null;
  algorithmVersion: number;
  inspectionAvailability: QualityInspectionAvailability;
  inspectionUnavailableReason: QualityInspectionUnavailableReason | null;
  ambiguousInspectionCount: number;
  readCount: number | null;
  editCount: number;
  modifiedFileCount: number;
  readEditRatio: number | null;
  editsWithoutPriorRead: number | null;
  userInterrupts: number;
  editChurnCount: number;
  tellsCount: number;
  prFixAttempts: number;
  validationPassed: boolean | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  runtime: RuntimeType;
  profileName: string;
  model: string | null;
  finalStatus: 'complete' | 'killed';
  completedAt: string;
  computedAt: string;
}

/**
 * One data point from `GET /pods/quality/trends` — daily average score
 * per runtime/model over the trailing N days.
 */
export interface QualityTrend {
  day: string;
  avgScore: number;
  podCount: number;
  runtime: string;
  model: string | null;
}

/** One queued message awaiting injection into the next fix-pod iteration. */
export interface FixFeedback {
  id: string;
  podId: string;
  message: string;
  createdAt: number;
}

/**
 * Response shape for `POST /pods/:podId/spawn-fix`.
 * `queued: false` only when this is the first message and the daemon spawned a
 * brand-new fix pod synchronously (queue was empty, fix pod created inline).
 */
export type SpawnFixResponse =
  | { ok: true; queued: boolean; queueLength: number; fixPodId: string | null }
  | { ok: false; reason: 'parent_terminal' };

export type UpdateFromBaseResponse =
  | { ok: true; action: 'queued_after_abort' }
  | { ok: true; action: 'already_up_to_date'; baseBranch: string }
  | { ok: true; action: 'rebased'; baseBranch: string; validation: 'started' }
  | { ok: false; action: 'conflict'; baseBranch: string; conflicts: string[] };
