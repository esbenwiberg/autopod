import type {
  ActionDefinition,
  ActionResponse,
  DeferredCheck,
  EscalationRequest,
  EscalationResponse,
  ExecutionRequirements,
  ExternalCheck,
  FactEvidence,
  GitHubMutation,
  GitHubReadRequest,
  MemoryEntry,
  MemoryOutcomeItem,
  MemoryScope,
  OperatorGuidanceDelivery,
  PimSelection,
  ReferencePreviewPreset,
  ReferencePreviewResponse,
  ReviewFeedbackResponseItem,
  ScreenshotRef,
  ScreenshotSource,
  ServiceAccessRule,
  ServiceReadRequest,
} from '@autopod/shared';

export interface MemoryPlanIntentItem {
  memoryId: string;
  reason: string;
}

export interface ScopedPodTools {
  managedChildRequest?(request: {
    requestKey: string;
    recipe: string;
    brief: string;
    from?: number[];
  }): Promise<unknown>;
  managedFamily?(): Promise<unknown>;
  managedResults?(input: unknown): Promise<unknown>;
  managedWait?(input: unknown): Promise<unknown>;
  deploymentPrepare?(request: import('@autopod/shared').DeploymentRequest): Promise<unknown>;
  deploymentStatus?(runId: string): Promise<unknown>;
  serviceRules?(): Promise<ServiceAccessRule[]>;
  serviceRead?(request: ServiceReadRequest): Promise<unknown>;
  githubRead?(request: GitHubReadRequest): Promise<unknown>;
  githubMutate?(request: GitHubMutation): Promise<unknown>;
  pimSelections?(): Promise<PimSelection[]>;
  pimActivate?(
    type: PimSelection['type'],
    eligibilityId: string,
    requestId: string,
  ): Promise<unknown>;
}

export interface DeclaredExternalChecks {
  generation: number;
  launchDigest: string;
  checks: ExternalCheck[];
}

export interface PodBridge {
  /** Scope captured by the MCP server; verified again by the daemon on report. */
  getDeclaredExternalChecks?(podId: string): DeclaredExternalChecks | null;
  renderReference?(
    podId: string,
    path: string,
    preset?: ReferencePreviewPreset,
  ): Promise<ReferencePreviewResponse>;
  getScopedTools?(podId: string): ScopedPodTools | undefined;
  /** Read-only declaration for the report tool schema; never qualification, status or authority. */
  getExecutionPrerequisites?(podId: string): {
    requirements: Extract<ExecutionRequirements, { version: 2 }>;
    requirementsHash: string;
  } | null;
  createEscalation(escalation: EscalationRequest): void;
  resolveEscalation(escalationId: string, response: EscalationResponse): void;
  getAiEscalationCount(podId: string): number;
  getAutoPauseCount(podId: string): number;
  getMaxAiCalls(podId: string): number;
  getAutoPauseThreshold(podId: string): number;
  getHumanResponseTimeout(podId: string): number;
  getHumanResponseOnTimeout(podId: string): 'continue' | 'ask_ai';
  logEscalationAnswer(podId: string, who: 'human' | 'ai', answer: string): void;
  getAdvisorModel(podId: string): string;
  callAdvisorModel(
    podId: string,
    question: string,
    context?: string,
  ): Promise<{ response: string; model: string }>;
  /**
   * Generate the Playwright script for validate_in_browser through a live
   * pod-container reviewer path. This must not fall back to daemon-side SDK
   * billing credentials because subscription-backed profiles authenticate in
   * the container CLI.
   */
  generateBrowserValidationScript(podId: string, prompt: string): Promise<string>;
  incrementEscalationCount(podId: string): void;
  reportPlan(
    podId: string,
    summary: string,
    steps: string[],
    memoryIntents?: MemoryPlanIntentItem[],
  ): void;
  reportProgress(
    podId: string,
    phase: string,
    description: string,
    currentPhase: number,
    totalPhases: number,
  ): void;
  reportTaskSummary(
    podId: string,
    actualSummary: string,
    deviations: Array<{
      step: string;
      planned: string;
      actual: string;
      reason: string;
      kind?: 'constraint' | 'tradeoff' | 'scope' | 'bugfix' | 'other';
      impact?: string;
    }>,
    how?: string,
    factEvidence?: FactEvidence[],
    factDeviations?: Array<{
      factId: string;
      action: 'waive' | 'replace';
      reason: string;
      whyImpossible: string;
      decision?: 'approved_waive' | 'approved_replace' | 'rejected';
      replacement?: {
        artifactPath: string;
        command: string;
        proves?: string[];
      };
    }>,
    memoryOutcomes?: MemoryOutcomeItem[],
    reviewFeedbackResponses?: ReviewFeedbackResponseItem[],
    deferredChecks?: DeferredCheck[],
  ): void;
  /** Reading retains guidance until the current worker acknowledges its receipt. */
  readOperatorGuidance(podId: string): OperatorGuidanceDelivery | null;
  acknowledgeOperatorGuidance(podId: string, deliveryId: string): void;
  /** Check if an action requires human approval before execution */
  actionRequiresApproval(podId: string, actionName: string): boolean;
  /**
   * Optionally called before creating a human-approval escalation.
   * Handlers that need to show additional context to the reviewer (e.g. deploy
   * script content) implement this. The returned object is:
   *  - Included in the escalation payload so the human sees it before approving
   *  - Forwarded to the action handler after approval as `request.approvalContext`
   *    so it can perform post-approval verification (e.g. hash check).
   * Returns undefined when the action has no special approval context.
   */
  getActionApprovalContext?(
    podId: string,
    actionName: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined>;
  /** Execute an action via the action control plane */
  executeAction(
    podId: string,
    actionName: string,
    params: Record<string, unknown>,
    options?: { skipApprovalCheck?: boolean; approvalContext?: Record<string, unknown> },
  ): Promise<ActionResponse>;
  /** Get all action definitions available for a pod's profile */
  getAvailableActions(podId: string): ActionDefinition[];

  /** Write a file into the pod's container. Throws if no container. */
  writeFileInContainer(podId: string, path: string, content: string): Promise<void>;

  /**
   * Advisory view of workspace paths outside committed source while the
   * worker can still act. Null when not applicable to the pod's output.
   */
  inspectWorkspaceCleanliness?(podId: string): Promise<WorkspaceCleanliness | null>;

  /** Execute a command in the pod's container. Throws if no container. */
  execInContainer(
    podId: string,
    command: string[],
    options?: { cwd?: string; timeout?: number },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;

  /** Get the host-accessible URL for the pod's app (e.g. http://127.0.0.1:45678). */
  getPreviewUrl(podId: string): string | null;

  /**
   * Run a Playwright script on the daemon host (not inside the container).
   * Returns null if host-side Playwright is not available.
   */
  runBrowserOnHost(
    podId: string,
    script: string,
    timeout: number,
  ): Promise<{ stdout: string; stderr: string; exitCode: number } | null>;

  /** Read a file from the daemon host filesystem as base64. Returns null if not found. */
  readHostScreenshot(path: string): Promise<string | null>;

  /**
   * Write screenshot bytes to the daemon's on-disk screenshot store.
   * Returns the canonical ScreenshotRef for the stored file.
   */
  storeScreenshot(
    podId: string,
    source: ScreenshotSource,
    filename: string,
    bytes: Buffer,
  ): Promise<ScreenshotRef>;

  /** Get the host-side screenshot directory for a pod, or null if host browser unavailable. */
  getHostScreenshotDir(podId: string): string | null;

  /** Get the linked pod ID for a workspace (if any). */
  getLinkedPodId(podId: string): string | null;

  /** Returns true if ask_human calls should be auto-resolved via the reviewer model (series unattended mode). */
  isAskHumanDisabled(podId: string): boolean;

  /** List approved memories for the given scope. */
  listMemories(podId: string, scope: MemoryScope): MemoryEntry[];

  /** Read a single memory entry by ID. */
  readMemory(podId: string, id: string): MemoryEntry;

  /** Search memories by text within the given scope. */
  searchMemories(podId: string, scope: MemoryScope, query: string): MemoryEntry[];

  /**
   * Suggest a new memory (pending human approval).
   * Returns the new entry ID.
   */
  suggestMemory(
    podId: string,
    scope: MemoryScope,
    path: string,
    content: string,
    rationale: string,
  ): string;

  /** Trigger revalidation on a linked failed worker pod (pull + validate, no agent). */
  revalidateLinkedPod(
    linkedPodId: string,
  ): Promise<{ newCommits: boolean; result: 'pass' | 'fail' }>;

  /**
   * Daemon-side gate for validate_in_browser URLs.
   *
   * Throws if the URL is not a safe browser validation target. The daemon
   * validates independently of the escalation-mcp package to provide
   * defence-in-depth: even if the client-side check is bypassed, the daemon
   * will still refuse to generate/execute the Playwright script.
   *
   * Rules:
   *  - Only http(s) protocols are accepted.
   *  - Only localhost / 127.0.0.1 hostnames are allowed (the tool is meant to
   *    test the application running inside the container).
   *  - All other hostnames — including private IP ranges and cloud metadata
   *    services — are blocked to prevent SSRF via URL rewriting.
   */
  validateBrowserUrl(podId: string, url: string): void;

  /**
   * Run one of the profile's configured validation commands (setup, lint,
   * build, or tests) inside the pod's container, using the same cwd / env / timeout the
   * daemon's post-completion validation pipeline uses. Used by the
   * `validate_locally` tool so agents can catch failures pre-completion in
   * their own context, instead of being looped back through the full
   * validation cycle.
   *
   * Returns structured results regardless of pass/fail. `configured: false`
   * when the profile has no command for that phase. `output` is truncated by
   * the daemon to keep the agent's context manageable.
   */
  runValidationPhase(podId: string, phase: ValidationPhaseName): Promise<ValidationPhaseResult>;

  /**
   * Run a fast critic pass on the pod's current diff using the profile's
   * reviewer model. Used by the `pre_submit_review` tool so agents get a
   * sanity-check before calling `report_task_summary`.
   *
   * The verdict is also recorded on the pod so the daemon's full reviewer can
   * skip Tier 1 when the diff hasn't changed since this pre-submit pass.
   */
  runPreSubmitReview(
    podId: string,
    input: PreSubmitReviewInput,
  ): Promise<PreSubmitReviewToolResult>;
}

export type ValidationPhaseName = 'setup' | 'lint' | 'build' | 'tests';

export interface WorkspaceCleanliness {
  untracked: string[];
  changed: string[];
  /** Untracked paths hidden only by container-local excludes such as `.git/info/exclude`. */
  hiddenByLocalExclude: string[];
}

export interface PreSubmitReviewInput {
  /** Optional preview of the agent's planned task summary. */
  plannedSummary?: string;
  /** Optional preview of deviations the agent intends to disclose. */
  plannedDeviations?: Array<{
    step: string;
    planned: string;
    actual: string;
    reason: string;
  }>;
}

export interface PreSubmitReviewToolResult {
  /** 'pass'/'fail'/'uncertain' from the model; 'skipped' when the critic couldn't run. */
  status: 'pass' | 'fail' | 'uncertain' | 'skipped';
  reasoning: string;
  /** List of issues to address before declaring done; empty on a clean pass. */
  issues: string[];
  /** Reason the critic was skipped (no diff, no model, parse failure, timeout). */
  skipReason?: string;
  model: string;
  durationMs: number;
  /**
   * Number of files in the diff that was reviewed. Echoed back so the agent has
   * a ground-truth anchor for what scope the verdict applies to (the cumulative
   * pod delta, not just the latest commit).
   */
  filesReviewed: number;
  /** Sum of '+' lines in the reviewed diff (excluding headers). */
  linesAdded: number;
  /** Sum of '-' lines in the reviewed diff (excluding headers). */
  linesRemoved: number;
  /** True when the call returned a previously-cached verdict for an unchanged diff. */
  reusedCache?: boolean;
  /** Metadata from the cached verdict, included on cache hits for agent sanity checks. */
  cachedMetadata?: {
    diffSource?: 'container' | 'worktree' | 'none';
    filesReviewed?: number;
    linesAdded?: number;
    linesRemoved?: number;
    startCommitSha?: string | null;
  };
}

export interface ValidationPhaseResult {
  phase: ValidationPhaseName;
  /** False when the profile has no command for this phase. */
  configured: boolean;
  /** Internal phase sequencing only: true for a normal zero exit, not verified outputs. */
  passed: boolean;
  /** Normal command exit code; null when unavailable, including interrupted execution. */
  exitCode: number | null;
  /** Known executor interruption. It overrides any exit observed during cleanup. */
  interruption?: 'timeout' | 'cancelled';
  /** The exact command line that was run (or null when not configured). */
  command: string | null;
  durationMs: number;
  /** Combined stdout+stderr, head+tail truncated to fit the agent's context. */
  output: string;
}
