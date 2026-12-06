import type {
  AdvisoryBrowserQaResult,
  DeferredCheckReport,
  ExecutionTarget,
  ModelProvider,
  PreSubmitReviewSnapshot,
  ProviderCredentials,
  ReviewBatchResult,
  ReviewProgressSnapshot,
  SpecContract,
  TaskSummary,
  ValidationOverride,
  ValidationPhase,
  ValidationResult,
  ValidationSuite,
} from '@autopod/shared';
import type { ReviewerBudgetAdmissionError } from '../validation/reviewer-budget-admission.js';
import type { BeforeReviewerLaunch } from './reviewer-launch.js';

export interface ValidationEngineConfig {
  /** Daemon-owned retained memory predecessor; never supplied by clients. */
  requiredTestMemory?: import('@autopod/shared').TestProcessMemoryEvidence;
  assertTestMemoryCurrent?: () => Promise<void>;
  assertTestMemoryOwnership?: () => void;
  /** Verify the validation invocation still owns its Docker test and cleanup. */
  assertDockerTestCurrent?: () => void;
  /** Daemon-owned fresh saved-host checks. Verify exact source instead of resetting it. */
  verifyFreshSavedSource?: () => Promise<void>;
  /** Trusted artifact recovery source. No Git reset, baseline or diff-cache reuse. */
  artifactSource?: { sha256: string; assertCurrent?(): void; verify(): Promise<void> };
  /** Trusted per-invocation preflight and ownership fence for actual container reviewer launches. */
  beforeReviewerLaunch?: BeforeReviewerLaunch;
  /** Trusted synchronous ownership fence for host/API reviewer dispatch and tool turns. */
  assertReviewerCurrent?: () => void;
  /** Installed only by the owner of the in-progress final validation. */
  confirmPriorReviewerCleanup?: () => Promise<string | null>;
  /** Trusted receipt writer for the selected profile API client, before each request. */
  recordReviewerApiDispatch?: (dispatchModel: string) => void;
  /** Legacy daemon API-key path; provider/account identity is not established. */
  recordLegacyReviewerApiDispatch?: (dispatchModel: string) => void;
  /** Host CLI receipt after its version probe and immediately before dispatch. */
  recordHostReviewerDispatch?: (
    evidence: import('../runtimes/host-cli-provenance.js').HostCliDispatchEvidence,
  ) => void;
  /** Trusted collector, not a client-provided hash. Missing identity always executes checks. */
  captureEvidenceIdentity?: () => Promise<
    import('@autopod/shared').ValidationInputIdentity | undefined
  >;
  podId: string;
  containerId: string;
  /** Execution backend used to distinguish sandbox resource ceilings from local runner failures. */
  executionTarget?: ExecutionTarget;
  previewUrl: string;
  /** URL reachable from inside the container (e.g. http://127.0.0.1:3000).
   *  Used by Playwright scripts that run in-container. Falls back to previewUrl. */
  containerBaseUrl?: string;
  /**
   * Where validation should probe the preview app from. Docker pods expose
   * `previewUrl` on the daemon host; sandbox pods do not, so they must probe
   * `containerBaseUrl` via exec inside the sandbox.
   */
  webProbeMode?: 'host' | 'container';
  /** Trusted launch routing: repository browser facts use the selected validation
   * image/dependencies, not the daemon host. Absent retains legacy host execution. */
  browserFactExecution?: 'container';
  /** Optional setup command run before all blocking validation phases. */
  validationSetupCommand?: string | null;
  buildCommand: string;
  startCommand: string;
  healthPath: string;
  healthTimeout: number;
  smokePages: import('@autopod/shared').SmokePage[];
  attempt: number;
  validationSuite?: ValidationSuite;
  task: string;
  diff: string;
  /** Clean immutable source observed around diff capture; not itself publication authority. */
  reviewSource?: { head: string; tree: string };
  reviewerModel?: string;
  /** Model provider that owns the reviewer model/auth. Defaults to Anthropic for legacy profiles. */
  reviewerProvider?: ModelProvider | null;
  /** Account captured with the resolved reviewer configuration, never inferred from mutable defaults. */
  reviewerProviderAccountId?: string | null;
  /** Provider credentials from the resolved profile, used to select provider protocol/surface. */
  reviewerProviderCredentials?: ProviderCredentials | null;
  /** Anthropic API key for Tier 2 tool-use review. Defaults to ANTHROPIC_API_KEY env var. */
  reviewerApiKey?: string;
  /**
   * Env vars required when reviewer helpers run through a fresh CLI inside the
   * pod container. This mirrors the agent runtime's provider env (`*_FILE`
   * pointers, `POD_ID`, Foundry endpoint vars) without exposing raw secrets.
   */
  reviewerExecEnv?: Record<string, string>;
  reviewerExecutor?: import('./reviewer-executor.js').ReviewerExecutor;
  testCommand?: string | null;
  /** Subdirectory relative to /workspace where build/test/start commands execute. */
  buildWorkDir?: string | null;
  /** Build phase timeout in ms. Default 300_000 (5 min). */
  buildTimeout?: number;
  /** Test phase timeout in ms. Default 600_000 (10 min). */
  testTimeout?: number;
  /** Trusted source-bound outer-test allowance only; never used by fact/browser/review phases. */
  outerTestTimeout?: number;
  /** Optional lint command (e.g. 'biome lint .'). Phase is skipped when absent. */
  lintCommand?: string | null;
  /** Lint phase timeout in ms. Default 120_000 (2 min). */
  lintTimeout?: number;
  /** Optional SAST command (e.g. 'semgrep --config=p/security-audit .'). Phase is skipped when absent. */
  sastCommand?: string | null;
  dependencyAudit?: import('@autopod/shared').RepositorySetup['dependencyAudit'];
  /** SAST phase timeout in ms. Default 300_000 (5 min). */
  sastTimeout?: number;
  contract?: SpecContract;
  /** Repo-specific review rules loaded from e.g. skills/code-review.md in the worktree */
  codeReviewSkill?: string;
  /** Git commit log between base branch and HEAD (one-line format) */
  commitLog?: string;
  /** Playwright navigation timeout in ms per page. Default 60_000 (1 min). */
  navigationTimeout?: number;
  /** AI review phase timeout in ms. Default 300_000 (5 min). */
  reviewTimeout?: number;
  /** Original plan reported by the agent via report_plan */
  plan?: { summary: string; steps: string[] };
  /** Task summary reported by the agent via report_task_summary */
  taskSummary?: TaskSummary;
  /** Review-only history from retained continuation; never fact evidence, waiver or current pass. */
  historicalDeferredChecks?: DeferredCheckReport[];
  /**
   * Brief-level advisory: files this pod was scoped to modify. Surfaced to the
   * reviewer as guidance, not enforcement — deviations become discussion items
   * in the review, not failures.
   */
  briefTouches?: string[];
  /**
   * Brief-level advisory: files this pod was asked to avoid. Surfaced to the
   * reviewer as guidance, not enforcement.
   */
  briefDoesNotTouch?: string[];
  /** Host worktree path for enriched review context. Enables Tier 0+1 context gathering and Tier 2/3 escalation. */
  worktreePath?: string;
  /** Base commit SHA for scoping diff annotations */
  startCommitSha?: string;
  /** Review depth: 'standard' (Tier 0+1 only), 'auto' (escalate on uncertain, default), 'deep' (always Tier 2+) */
  reviewDepth?: 'standard' | 'auto' | 'deep';
  /** Findings dismissed by human reviewer — exclude from review prompt */
  overrides?: ValidationOverride[];
  /** Whether the project has a web frontend. When false, browser-oriented validation is skipped. */
  hasWebUi?: boolean;
  /**
   * Enables screenshot-backed advisory browser QA. Advisory only: this must not
   * affect validation pass/fail.
   */
  advisoryBrowserQaEnabled?: boolean;
  /**
   * Per-exec env vars injected into build/test/lint/SAST commands.
   *
   * Used to pass private-feed credentials (e.g. VSS_NUGET_EXTERNAL_FEED_ENDPOINTS for
   * the Azure Artifacts Credential Provider) without baking them into the container's
   * creation env, which would expose them via `docker inspect`. The runtime/agent path
   * already gets these via the agent shim; validation runs `dotnet build` directly via
   * execInContainer and would otherwise see no creds — causing NU1301 on cold caches.
   */
  extraExecEnv?: Record<string, string>;
  /** Frozen literal build values only, never resolved credential references.
   * Reapplied inside configured commands after streaming/user wrappers.
   */
  nonSecretExecEnv?: Record<string, string>;
  /**
   * Cached verdict from the agent's `pre_submit_review` tool call. When the
   * cached `diffHash` matches the current diff's hash AND the cached status
   * is `pass`, the Tier 1 single-shot reviewer pass is skipped — we already
   * spent the tokens on this exact diff during the agent's pre-submit pass.
   */
  preSubmitReview?: PreSubmitReviewSnapshot | null;
  /** Validation phases to skip unconditionally (profile-level harness decay control). */
  skipPhases?: ValidationPhase[];
  /** Most recent completed review batch for this pod, never the in-progress attempt. */
  priorReviewBatch?: ReviewBatchResult;
  /** Skip the broad discovery reviewer and use only a fresh frozen council. */
  councilOnly?: boolean;
  /** Run a fresh AI review while preserving deterministic evidence from the caller. */
  reviewOnly?: boolean;
}

export interface ValidationPhaseCallbacks {
  onPhaseStarted?: (phase: ValidationPhase) => void;
  onPhaseCompleted?: (
    phase: ValidationPhase,
    status: 'pass' | 'fail' | 'skip' | 'pending_human',
    result: unknown,
  ) => void;
  onReviewProgress?: (progress: ReviewProgressSnapshot) => void;
  /** Internal evidence for one reservation, not the state of the batch or retry permission. */
  onReviewerBudgetRefused?: (error: ReviewerBudgetAdmissionError) => void;
}

export interface ValidationEngine {
  validate(
    config: ValidationEngineConfig,
    onProgress?: (message: string) => void,
    signal?: AbortSignal,
    callbacks?: ValidationPhaseCallbacks,
  ): Promise<ValidationResult>;

  runAdvisoryBrowserQa?(
    config: ValidationEngineConfig,
    blockingResult: ValidationResult,
    onProgress?: (message: string) => void,
    signal?: AbortSignal,
    callbacks?: ValidationPhaseCallbacks,
  ): Promise<AdvisoryBrowserQaResult | null>;
}
