import type { FactEvidence } from './contract.js';
import type { NativeGoalProcessHooks, NativeGoalSession } from './goal.js';
import type { ExecutionTarget, ReasoningEffort } from './profile.js';
import type {
  DeferredCheckReport,
  MemoryOutcomeItem,
  ReviewFeedbackResponseItem,
} from './task-summary.js';

export type RuntimeType = 'claude' | 'codex' | 'copilot' | 'pi';

export type ProviderFailureCategory =
  | 'transient'
  | 'quota_exhausted'
  /** Canonical wire value for the design's authentication failure category. */
  | 'auth'
  | 'provider_unavailable'
  | 'unknown';

export interface ProviderFailureClassification {
  category: ProviderFailureCategory;
  definitive: boolean;
  sanitizedMessage: string;
  retryAfter?: string | null;
}

export interface Runtime {
  type: RuntimeType;
  /** Creates a lazy native adapter. Execution starts only after the daemon admits a Goal attempt. */
  nativeGoalSession?(
    config: SpawnConfig,
    hooks?: NativeGoalProcessHooks,
    options?: { singleAgent?: boolean },
  ): NativeGoalSession;
  spawn(config: SpawnConfig): AsyncIterable<RuntimeEvent>;
  resume(
    podId: string,
    message: string,
    containerId: string,
    env?: Record<string, string>,
  ): AsyncIterable<RuntimeEvent>;
  abort(podId: string): Promise<void>;
  suspend(podId: string): Promise<void>;
  /** Live-usage stop requires an owned native execution; absence is not termination proof. */
  suspendForUsage?(podId: string): Promise<void>;
}

export interface SpawnConfig {
  podId: string;
  task: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  /** Request the provider's paid fast tier for this worker invocation. */
  fastMode?: boolean;
  workDir: string;
  containerId: string;
  customInstructions?: string;
  env: Record<string, string>;
  mcpServers?: McpServerConfig[];
  /**
   * Execution backend for this pod. Runtimes use it to pick file permissions that
   * work on the target: on `sandbox`, the Azure files API materializes uploads as
   * root-owned and exec runs as a non-root, non-`autopod` user, so agent-visible
   * config must be owner-neutral (world-readable) rather than `autopod`-only.
   */
  executionTarget?: ExecutionTarget;
}

export type McpServerConfig = HttpMcpServerConfig | StdioMcpServerConfig;

export interface HttpMcpServerConfig {
  type?: 'http';
  name: string;
  url: string;
  headers?: Record<string, string>;
}

export interface StdioMcpServerConfig {
  type: 'stdio';
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export type AgentEvent =
  | AgentStatusEvent
  | AgentToolUseEvent
  | AgentFileChangeEvent
  | AgentCompleteEvent
  | AgentErrorEvent
  | AgentEscalationEvent
  | AgentPlanEvent
  | AgentProgressEvent
  | AgentTaskSummaryEvent
  | AgentReasoningEvent;

/** Internal runtime transport metadata is not part of the public agent-activity union. */
export type RuntimeEvent = AgentEvent | AgentUsageEvent | ClaudeResultUsageEvent;

/** Claude stream-json result accounting, independent of turn completion. */
export interface ClaudeResultUsageEvent {
  type: 'claude_result_usage';
  timestamp: string;
  sessionId?: string;
  /** The CLI started a new native session rather than resuming this one. */
  freshSession: boolean;
  /** Session-wide balance, not a billable delta. */
  cumulativeCostUsd?: number;
  /** Sum of native per-model cost since the previous result, when available. */
  resultCostUsd?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export interface AgentStatusEvent {
  type: 'status';
  timestamp: string;
  message: string;
  /** Populated when this status event represents a runtime session-ready emission. */
  sessionId?: string;
}

export interface AgentReasoningEvent {
  type: 'reasoning';
  timestamp: string;
  text: string;
  /** true for Codex agent_reasoning_raw_content (full raw); false/undefined for summary reasoning. */
  isRaw?: boolean;
}

export interface AgentToolUseEvent {
  type: 'tool_use';
  timestamp: string;
  tool: string;
  input: Record<string, unknown>;
  output?: string;
}

export interface AgentFileChangeEvent {
  type: 'file_change';
  timestamp: string;
  path: string;
  action: 'create' | 'modify' | 'delete';
  /** Workspace snapshots report net changes at observation time, not individual tool operations. */
  source?: 'workspace';
  diff?: string;
}

/** Runtime-only observed counters, not task completion or final/billing-complete usage. */
export interface AgentUsageEvent {
  type: 'usage';
  timestamp: string;
  /** One native CLI invocation; shared by its checkpoints and terminal event. */
  usageSegmentId: string;
  /** Monotonic native checkpoint ordinal, used to distinguish queued stale snapshots from regressions. */
  usageSequence: number;
  sessionId: string;
  totalInputTokens: number;
  totalOutputTokens: number;
  cachedInputTokens?: number;
  costUsd?: number;
}

export interface AgentCompleteEvent {
  type: 'complete';
  timestamp: string;
  result: string;
  /** Present when runtime checkpoints have already attributed part of these totals. */
  usageSegmentId?: string;
  /** Native partial evidence must never become complete accounting at settlement. */
  usageIncomplete?: boolean;
  /** Per-run input delta including cached and cache-creation input. */
  totalInputTokens?: number;
  totalOutputTokens?: number;
  /** Cached-input subset of totalInputTokens, when reported by the provider. */
  cachedInputTokens?: number;
  /** Cache-creation subset of totalInputTokens, when reported separately. */
  cacheCreationInputTokens?: number;
  costUsd?: number;
}

/** Redacted native Codex final-usage refusal, not source or exit evidence. */
export type CodexFinalProofRefusal =
  | 'missing_session'
  | 'missing_rollout'
  | 'missing_response'
  | 'missing_terminal'
  | 'missing_aggregate'
  | 'aggregate_mismatch'
  | 'sequence_mismatch'
  | 'invalid_metadata'
  | 'snapshot_unavailable'
  | 'timeout';

export interface AgentErrorEvent {
  type: 'error';
  timestamp: string;
  message: string;
  fatal: boolean;
  /** Adapter-normalized terminal provider evidence. Absent for non-provider/runtime errors. */
  classification?: ProviderFailureClassification;
  /** Trusted runtime adapter evidence; transport settlement is not process termination. */
  executionTermination?: 'unverified';
  /** A trusted adapter detected an accounting gap; does not imply an execution-exit failure. */
  usageIncomplete?: true;
  codexFinalProofRefusal?: CodexFinalProofRefusal;
  /** Bounded Docker worker diagnostic for status and activity, independent of provider outcome. */
  workerExitDiagnostic?: string;
  /**
   * Trusted runtime adapter evidence, set only after verified process exit, that the
   * agent's turn ended unfinished (stopped mid-turn or while waiting on background
   * work). Previously observed usage does not imply a finished turn.
   */
  turnInterrupted?: true;
}

export interface AgentEscalationEvent {
  type: 'escalation';
  timestamp: string;
  escalationType: 'ask_human' | 'ask_ai' | 'report_blocker';
  payload: import('./escalation.js').EscalationRequest;
}

export interface AgentPlanEvent {
  type: 'plan';
  timestamp: string;
  summary: string;
  steps: string[];
}

export interface AgentProgressEvent {
  type: 'progress';
  timestamp: string;
  phase: string;
  description: string;
  currentPhase: number;
  totalPhases: number;
}

export interface AgentTaskSummaryEvent {
  type: 'task_summary';
  timestamp: string;
  actualSummary: string;
  how?: string;
  deviations: Array<{
    step: string;
    planned: string;
    actual: string;
    reason: string;
    kind?: 'constraint' | 'tradeoff' | 'scope' | 'bugfix' | 'other';
    impact?: string;
  }>;
  /** Preserved worker-reported NOT-RUN context, with daemon lifecycle attribution. */
  deferredChecks?: DeferredCheckReport[];
  /** Agent-reported evidence for required executable facts. */
  factEvidence?: FactEvidence[];
  /** Final outcome for each memory selected/injected for this pod. */
  memoryOutcomes?: MemoryOutcomeItem[];
  /** Host-posted responses to PR review feedback. Intended for fix pods only. */
  reviewFeedbackResponses?: ReviewFeedbackResponseItem[];
}
