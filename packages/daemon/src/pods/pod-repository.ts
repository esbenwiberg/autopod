import type {
  AgentMode,
  ExecutionTarget,
  IntentionalRerun,
  NetworkPolicyMode,
  OutputMode,
  OutputTarget,
  PhaseTokenUsage,
  PimGroupConfig,
  Pod,
  PodInfrastructureFailure,
  PodOptions,
  PodStatus,
  PreSubmitReviewSnapshot,
  Profile,
  ReadinessReview,
  ReferenceRepo,
  SpecContract,
  SpecFile,
  TaskSummary,
  TokenTelemetryAccuracy,
  ValidationOverride,
  ValidationResult,
  ValidationSuite,
  ValidationWaiver,
} from '@autopod/shared';
import {
  AutopodError,
  DEFAULT_MAX_PR_FIX_ATTEMPTS,
  outputModeFromPodOptions,
  PodNotFoundError,
  podOptionsFromOutputMode,
  readinessReviewSchema,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import {
  createSandboxWakeupJournal,
  type SandboxWakeupJournal,
} from '../containers/sandbox-wakeup-journal.js';
import { registerRetainedPathFunctions } from '../db/retained-path-functions.js';
import { createUnitOfWork, type UnitOfWork } from '../db/unit-of-work.js';
import { InputBundleStore } from '../inputs/input-bundle-store.js';
import { extractFindings } from '../validation/finding-fingerprint.js';
import {
  createRewriteAbandonmentRepository,
  type RewriteAbandonmentRepository,
} from './approval-rewrite-abandonment-repository.js';
import {
  type ApprovalSourceRewriteRepository,
  createApprovalSourceRewriteRepository,
} from './approval-source-rewrite-repository.js';
import { createClaudeCostCursor } from './claude-cost-cursor.js';
import {
  COMPACT_JSON_FIELDS,
  COMPACT_POD_COLUMNS,
  type CompactPodSource,
} from './compact-pod-projection.js';
import { hasUnansweredDecision } from './decision-admission.js';
import {
  assertNoValidationRecovery,
  createDeletionOwnership,
  type DeletionOwnership,
} from './deletion-ownership.js';
import { createDeliveryCleanupHolds, type DeliveryCleanupHolds } from './delivery-cleanup-holds.js';
import { deliveryReadinessBlock, withDeliveryReadiness } from './delivery-readiness.js';
import {
  createDispatchPreflightLedger,
  type DispatchPreflightLedger,
} from './dispatch-preflight-ledger.js';
import { isDisplayEscalation } from './escalation-display.js';
import {
  createExecutionProvenanceLedger,
  type ExecutionProvenanceLedger,
} from './execution-provenance-ledger.js';
import {
  createFleetArchiveRepository,
  type FleetArchiveRepository,
} from './fleet-archive-repository.js';
import { readIndependentRecoveryBinding } from './independent-recovery-launch.js';
import { displayProfile, profileDisplayColumns } from './pod-display-profile.js';
import { displayRepository, repositoryDisplayColumns } from './pod-display-repository.js';
import { type ProviderUsageProjection, readProviderUsage } from './provider-usage-projection.js';
import { withLifecycleReadiness, withRetainedReleaseReadiness } from './readiness-projection.js';
import {
  createRecoveryForkRepository,
  type RecoveryForkRepository,
} from './recovery-fork-repository.js';
import { createRetainedAllocationInventory } from './retained-allocation-inventory.js';
import {
  checkpointError,
  createRetainedCheckpointRepository,
  type RetainedCheckpointRepository,
} from './retained-checkpoint-repository.js';
import {
  createRetainedCodingRepository,
  type RetainedCodingRepository,
} from './retained-coding-repository.js';
import {
  assertFinalizationPathAvailable,
  assertFinalizationResourceAvailable,
  createRetainedFinalizationRepository,
  type RetainedFinalizationRepository,
} from './retained-finalization-repository.js';
import { createSandboxComputeCost } from './sandbox-compute-cost.js';
import {
  createSourceAdoptionRepository,
  type SourceAdoptionRepository,
} from './source-adoption-repository.js';
import {
  assertPublicationMutationAllowed,
  assertSourceAvailable,
  assertSourceDeliveryAllowed,
} from './source-custody-guards.js';
import {
  createSourcePublicationLedger,
  type SourcePublicationLedger,
} from './source-publication-ledger.js';
import {
  assertStalledRecoveryAvailable,
  assertStalledRecoveryResourceAvailable,
  createStalledWorkerRecoveryRepository,
  type StalledWorkerRecoveryRepository,
} from './stalled-worker-recovery-repository.js';
import { createTaskRetryLedger, type TaskRetryLedger } from './task-retry-ledger.js';
import { assertTaskValidationDeletable } from './validation-execution-evidence.js';
import {
  createValidationExecutionLedger,
  listValidationExecutionResourceIds,
  type ValidationExecutionLedger,
} from './validation-execution-ledger.js';
import {
  createValidationSourceEvidence,
  type ValidationSourceEvidence,
} from './validation-source-evidence.js';

export interface NewPod {
  /** Server-only, insertion-only logical task lineage; never PR-fix semantics. */
  executionParentPodId?: string;
  intentionalRerun?: IntentionalRerun;
  dispatchRepository?: string | null;
  rerunRequestHash?: string;
  id: string;
  profileName: string;
  task: string;
  status: PodStatus;
  model: string;
  runtime: string;
  providerAccountIdSnapshot?: string | null;
  providerIdSnapshot?: string | null;
  executionTarget: ExecutionTarget;
  branch: string;
  userId: string;
  /** Email of the human creator (JWT preferred_username). Used for git config inside the container. */
  creatorEmail?: string | null;
  /** Display name of the human creator (JWT name). Used for git config inside the container. */
  creatorName?: string | null;
  maxValidationAttempts: number;
  skipValidation: boolean;
  contract?: SpecContract | null;
  /** New-style pod options. If omitted, derived from `outputMode`. */
  options?: PodOptions;
  /** Legacy field — still persisted for wire back-compat. */
  outputMode: OutputMode;
  /** Optional source branch used as worktree start point. */
  startBranch?: string | null;
  baseBranch?: string | null;
  /** Durable handoff instructions persisted at creation (Pi → workspace flow). */
  handoffInstructions?: string | null;
  /** Local spec files to materialize before the agent starts. */
  specFiles?: SpecFile[] | null;
  /** Local spec files to expose as runtime-only context under /autopod/spec. */
  specContextFiles?: SpecFile[] | null;
  inputBundle?: import('@autopod/shared').InputBundleRef | null;
  linkedPodId?: string | null;
  pimGroups?: PimGroupConfig[] | null;
  /** Existing PR URL (set at creation for fix pods to skip PR creation) */
  prUrl?: string | null;
  /** Token budget override for this pod. null = inherit from profile. */
  tokenBudget?: number | null;
  /** Reference repos to clone read-only into the container. */
  referenceRepos?: ReferenceRepo[] | null;
  /** ID of the scheduled job that spawned this pod. */
  scheduledJobId?: string | null;
  /** IDs of the pods this pod depends on (fan-in supported). */
  dependsOnPodIds?: string[] | null;
  /** @deprecated Legacy single-parent mirror; use `dependsOnPodIds`. */
  dependsOnPodId?: string | null;
  /** Series this pod belongs to. */
  seriesId?: string | null;
  /** Human-readable series name. */
  seriesName?: string | null;
  /** Series purpose (from `purpose.md`) for series pods. */
  seriesDescription?: string | null;
  /** Series design (from `design.md`) for series pods. */
  seriesDesign?: string | null;
  /** Brief title from frontmatter (shown in the pipeline DAG). */
  briefTitle?: string | null;
  /** Per-brief advisory list of files this pod expects to modify. */
  touches?: string[] | null;
  /** Per-brief advisory list of files this pod should not modify. */
  doesNotTouch?: string[] | null;
  /** Series PR mode (single / stacked / none). null for non-series pods. */
  prMode?: 'single' | 'stacked' | 'none' | null;
  /** Stacked-series gate: wait for parent PR to merge before starting. */
  waitForMerge?: boolean;
  /** Names of sidecars to spawn for this pod (e.g. `['dagger']`). */
  requireSidecars?: string[] | null;
  /** Auto-approve on validate. */
  autoApprove?: boolean;
  /** Redirect ask_human to AI. */
  disableAskHuman?: boolean;
}

export interface PodFilters {
  /** Operator visibility only; internal reads include every pod unless explicitly filtered. */
  archive?: 'exclude' | 'include' | 'only';
  repositoryId?: string;
  profileName?: string;
  status?: PodStatus | PodStatus[];
  userId?: string;
  limit?: number;
  since?: string;
  before?: {
    createdAt: string;
    id: string;
  };
}

export interface PodUpdates {
  researchFindings?: Pod['researchFindings'];
  failureCloseout?: { at: string; userId: string };
  status?: PodStatus;
  /**
   * Update the pod's task description. Used by the single fix-pod path when
   * the canonical fix pod is re-enqueued for a new iteration.
   */
  task?: string;
  model?: string;
  runtime?: string;
  executionTarget?: ExecutionTarget;
  requireSidecars?: string[];
  providerAccountIdSnapshot?: string | null;
  providerIdSnapshot?: string | null;
  containerId?: string | null;
  worktreePath?: string | null;
  validationAttempts?: number;
  maxValidationAttempts?: number;
  lastValidationResult?: unknown | null;
  lastCorrectionMessage?: string | null;
  pendingEscalation?: unknown | null;
  escalationCount?: number;
  startedAt?: string | null;
  completedAt?: string | null;
  failureReason?: string | null;
  infrastructureFailure?: PodInfrastructureFailure | null;
  infrastructureRecoveryCount?: number;
  filesChanged?: number;
  linesAdded?: number;
  linesRemoved?: number;
  previewUrl?: string | null;
  prUrl?: string | null;
  mergeBlockReason?: string | null;
  plan?: { summary: string; steps: string[] } | null;
  progress?: {
    phase: string;
    description: string;
    currentPhase: number;
    totalPhases: number;
  } | null;
  claudeSessionId?: string | null;
  codexSessionId?: string | null;
  piSessionId?: string | null;
  contract?: SpecContract | null;
  recoveryWorktreePath?: string | null;
  reworkReason?: string | null;
  reworkCount?: number;
  recoveryCount?: number;
  lastHeartbeatAt?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  tokenTelemetryAccuracy?: TokenTelemetryAccuracy;
  commitCount?: number;
  lastCommitAt?: string | null;
  startCommitSha?: string | null;
  linkedPodId?: string | null;
  taskSummary?: TaskSummary | null;
  preSubmitReview?: PreSubmitReviewSnapshot | null;
  validationOverrides?: ValidationOverride[] | null;
  validationWaiver?: ValidationWaiver | null;
  skipValidationActor?: Pod['skipValidationActor'];
  readinessReview?: ReadinessReview | null;
  profileSnapshot?: Profile | null;
  prFixAttempts?: number;
  fixIteration?: number;
  maxPrFixAttempts?: number;
  fixPodId?: string | null;
  lastFixPodSpawnedAt?: string | null;
  tokenBudget?: number | null;
  budgetExtensionsUsed?: number;
  pauseReason?: 'budget' | 'manual' | 'provider_limit' | null;
  referenceRepos?: ReferenceRepo[] | null;
  artifactsPath?: string | null;
  handoffInstructions?: string | null;
  handoffContext?: string | null;
  options?: PodOptions;
  dependencyStartedAt?: string | null;
  baseBranch?: string | null;
  waitForMerge?: boolean;
  sidecarContainerIds?: Record<string, string> | null;
  testRunBranches?: string[] | null;
  worktreeCompromised?: boolean;
  skipValidation?: boolean;
  autoApprove?: boolean;
  forceCompletedAt?: string | null;
  forceCompletedReason?: string | null;
  lastAgentEventAt?: string | null;
  kickedAt?: string | null;
  kickedReason?: string | null;
  skipAgent?: boolean;
  deployBaselineHashes?: Record<string, string> | null;
  phaseTokenUsage?: PhaseTokenUsage | null;
  networkPolicyResolved?: NetworkPolicyMode | null;
  lastRecoveryTrigger?: 'wake' | 'restart' | null;
  runningAt?: string | null;
}

export interface PodStats {
  total: number;
  byStatus: Record<PodStatus, number>;
  executionClosed?: number;
}

import { HISTORY_JSON_FIELDS, HISTORY_POD_COLUMNS } from '../history/history-pod-projection.js';
import { createArtifactChecksRecoveryRepository } from './artifact-checks-recovery-repository.js';
import { type CompletionJournal, createCompletionJournal } from './completion-journal.js';
import { COST_POD_COLUMNS, type PodCostSource } from './cost-pod-projection.js';
import { createDeliveryLedger, type DeliveryLedger } from './delivery-ledger.js';
import {
  createExternalDeliveryRepository,
  type ExternalDeliveryRepository,
} from './external-delivery-repository.js';
import { createInteractivePreparationStore } from './interactive-preparation-store.js';
import { createMergeJournal, type MergeJournal } from './merge-journal.js';
import {
  assertNoAzureDisposalResource,
  createOperatorDisposalRepository,
  type OperatorDisposalRepository,
} from './operator-disposal-repository.js';
import {
  createRetainedCleanupRepository,
  hasRetainedCleanupSchema,
  type RetainedCleanupRepository,
} from './retained-cleanup-repository.js';
import { createReworkRequestRepository } from './rework-request-repository.js';
import {
  createSavedWorkDraftRepository,
  type SavedWorkDraftRepository,
} from './saved-work-draft-repository.js';
import { createTaskExecutionLedger, type TaskExecutionLedger } from './task-execution-ledger.js';
import { createTaskHistoryArchive } from './task-history-archive.js';
import { createWorkspaceCheckpointRepository } from './workspace-checkpoint-repository.js';

// Compact polling projects one scalar, never the full frozen configuration or commands.
const SANDBOX_PREVIEW_COLUMN = `CASE WHEN pods.execution_target='sandbox' AND pods.launch_config_digest IS NOT NULL THEN
  (SELECT CASE WHEN json_valid(s.payload) THEN
    json_type(s.payload,'$.repository.setup.hasWebUi')='true' AND
    json_type(s.payload,'$.repository.setup.startCommand')='text' AND
    length(trim(json_extract(s.payload,'$.repository.setup.startCommand'), char(9,10,11,12,13,32)))>0
   ELSE 0 END
   FROM (SELECT pod_id,digest,payload FROM pod_launch_snapshots
         UNION ALL SELECT pod_id,digest,payload FROM pod_launch_phases) s
   WHERE s.pod_id=pods.id AND s.digest=pods.launch_config_digest LIMIT 1)
  END AS display_preview`;

export interface PodRepository extends Partial<UnitOfWork> {
  operatorDisposals?: OperatorDisposalRepository;
  savedWorkDrafts?: SavedWorkDraftRepository;
  savedWorkspaceCheckpoints?: ReturnType<typeof createWorkspaceCheckpointRepository>;
  artifactChecks?: import('./artifact-checks-recovery-repository.js').ArtifactChecksRecoveryRepository;
  recoveryForks?: RecoveryForkRepository;
  inputBundles?: InputBundleStore;
  taskRetries?: TaskRetryLedger;
  validationExecutions?: ValidationExecutionLedger;
  retainedFinalizations?: RetainedFinalizationRepository;
  retainedCleanup?: RetainedCleanupRepository;
  stalledRecoveries?: StalledWorkerRecoveryRepository;
  retainedCheckpoints?: RetainedCheckpointRepository;
  retainedCoding?: RetainedCodingRepository;
  sandboxStartupRetries?: TaskRetryLedger;
  codexInterruptionRetries?: TaskRetryLedger;
  workerRetries?: TaskRetryLedger;
  dispatchPreflight?: DispatchPreflightLedger;
  executionProvenance?: ExecutionProvenanceLedger;
  independentRecoveryBinding?(id: string): ReturnType<typeof readIndependentRecoveryBinding>;
  /** Defer external publication while an enclosing SQLite transaction is pending. */
  afterInsertCommitted?(id: string, effect: () => void): void;
  deliveryLedger?: DeliveryLedger;
  approvalRewrites?: ApprovalSourceRewriteRepository;
  rewriteAbandonments?: RewriteAbandonmentRepository;
  sourcePublications?: SourcePublicationLedger;
  validationSources?: ValidationSourceEvidence;
  externalDeliveries?: ExternalDeliveryRepository;
  deliveryCleanupHolds?: DeliveryCleanupHolds;
  sandboxWakeups?: SandboxWakeupJournal;
  sourceAdoptions?: SourceAdoptionRepository;
  mergeJournal?: MergeJournal;
  taskExecutions?: TaskExecutionLedger;
  retainedAllocations?: ReturnType<typeof createRetainedAllocationInventory>;
  deletionOwnership?: DeletionOwnership;
  fleetArchives?: FleetArchiveRepository;
  completionJournal?: CompletionJournal;
  claudeCostCursor?: ReturnType<typeof createClaudeCostCursor>;
  hasUnansweredDecision?(podId: string): boolean;
  hasInfrastructureBlocker?(podId: string): boolean;
  insert(pod: NewPod): void;
  getFindingsReceipts?(id: string): NonNullable<Pod['researchFindings']>[];
  getOrThrow(id: string): Pod;
  getRepositoryForDisplay?(id: string): import('@autopod/shared').PodRepositoryDisplay;
  interactivePreparation?: ReturnType<typeof createInteractivePreparationStore>;
  previewLeases?: {
    held(id: string): boolean;
    owns(id: string, token: string): boolean;
    releaseDeleted(id: string, container: string, generation: number): void;
    reserve(id: string, token: string, container: string, generation: number, port: number): void;
    release(id: string, token: string): void;
  };
  hasSandboxPreviewForDisplay?(id: string): boolean;
  getProfileForDisplay?(id: string): import('@autopod/shared').PodProfileDisplay;
  getActiveTimeForDisplay?(id: string): import('@autopod/shared').PodFleetDisplay['activeTime'];
  /** Read one live or archived pod without admitting further execution. */
  getForHistory?(id: string): Pod;
  update(id: string, changes: PodUpdates): void;
  transaction<T>(operation: () => T): T;
  incrementLifecycleGeneration(id: string): number;
  delete(id: string): void;
  list(filters?: PodFilters): Pod[];
  /** Historical operator projection, including retained deleted pods. */
  listForHistory?(filters?: PodFilters): Pod[];
  /** Operator reads only: preserve healthy records and explicitly identify unreadable JSON. */
  listForDisplay?(filters?: PodFilters): Pod[];
  /** Compact operator projection: bounded display JSON, no full control-plane evidence. */
  listCompactForDisplay?(filters?: PodFilters): CompactPodSource[];
  /** Bounded cost projection; never materializes contracts, prompts or validation payloads. */
  listCostRecords?(completedSince: string): PodCostSource[];
  getCostRecord?(podId: string): PodCostSource;
  getResourceCost?(podId: string): import('@autopod/shared').PodResourceCost | undefined;
  getProviderUsage?(podId: string): ProviderUsageProjection;
  /** All pods whose status is not terminal (`complete` / `killed`). */
  listNonTerminal(): Pod[];
  /** Read-only custody/settlement checks for an explicitly distinct human rerun. */
  assertRerunSourceAvailable(podId: string): void;
  assertFailureCloseoutSettled(
    podId: string,
    confined?: { id: string; providerOrdinal?: number },
    purpose?: 'execution-observation',
  ): void;
  countByStatusAndProfile(status: PodStatus, profileName: string): number;
  getStats(filters?: { profileName?: string }): PodStats;
  getPodsDependingOn(podId: string): Pod[];
  getPodsBySeries(seriesId: string): Pod[];
  listNonTerminalPodIds(): string[];
  /**
   * Current allocations and recorded, unsettled execution resources, including
   * historical resources whose current pod pointer was cleared. Absence is not
   * termination proof; orphan deletion must also honor retention/owner fences.
   */
  listReferencedContainerIds(): string[];
  /**
   * Pods in terminal states (`complete`, `killed`, `failed`) whose `completed_at`
   * is before or equal to `cutoffIso`. Used by the screenshot retention sweeper.
   */
  listTerminalPodsCompletedBefore(cutoffIso: string): Pod[];
}

const SAFE_AZURE_DIAGNOSTIC_HEADERS = new Set([
  'x-ms-request-id',
  'x-ms-correlation-request-id',
  'request-id',
  'traceparent',
  'retry-after',
]);

function serializeInfrastructureFailure(failure: PodInfrastructureFailure): string {
  if (failure.source === 'git-fetch') {
    return JSON.stringify({ ...failure, diagnostics: failure.diagnostics.slice(0, 500) });
  }
  if (failure.source === 'execution-capacity' || failure.source === 'docker-network') {
    return JSON.stringify({
      ...failure,
      ...(failure.source === 'execution-capacity'
        ? { diagnostics: failure.diagnostics.slice(0, 1000) }
        : {}),
      probe: failure.probe
        ? { ...failure.probe, message: failure.probe.message.slice(0, 300) }
        : null,
    });
  }
  const diagnostics = Object.fromEntries(
    Object.entries(failure.diagnostics)
      .filter(
        ([name, value]) => SAFE_AZURE_DIAGNOSTIC_HEADERS.has(name) && typeof value === 'string',
      )
      .map(([name, value]) => [name, value.trim().slice(0, 256)]),
  );
  return JSON.stringify({ ...failure, diagnostics });
}

/**
 * Parse the depends_on_pod_ids JSON array column, falling back to the legacy
 * single-value depends_on_pod_id column for rows that predate migration 048.
 */
function parseDependsOnPodIds(rawArray: unknown, rawSingle: unknown): string[] {
  if (rawArray) {
    try {
      const parsed = JSON.parse(rawArray as string) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
      }
    } catch {
      // fall through to legacy
    }
  }
  if (typeof rawSingle === 'string' && rawSingle.length > 0) {
    return [rawSingle];
  }
  return [];
}

/**
 * Reconstruct the PodOptions from row columns. Falls back to deriving from the
 * legacy `output_mode` when the new columns are NULL (older rows) or missing.
 */
function readPodFromRow(row: Record<string, unknown>): PodOptions {
  const agentMode = row.agent_mode as AgentMode | undefined;
  const output = row.output_target as OutputTarget | undefined;
  if (agentMode && output) {
    const validate = row.validate !== undefined ? Boolean(row.validate) : output === 'pr';
    return {
      agentMode,
      output,
      validate,
      validationSuite:
        row.validation_suite !== null && row.validation_suite !== undefined
          ? (row.validation_suite as ValidationSuite)
          : validate
            ? 'full'
            : 'off',
      advisoryBrowserQaEnabled:
        row.advisory_browser_qa_enabled !== undefined
          ? Boolean(row.advisory_browser_qa_enabled)
          : undefined,
      promotable: row.promotable !== undefined ? Boolean(row.promotable) : false,
    };
  }
  return podOptionsFromOutputMode((row.output_mode as OutputMode | undefined) ?? 'pr');
}

/** Map a SQLite row (snake_case) to a Pod (camelCase). */
function decodeSessionRow(row: Record<string, unknown>): Pod {
  // Parse profile_snapshot once so we can derive hasWebUi without a second JSON.parse.
  const profileSnapshotData: Profile | null = row.profile_snapshot
    ? (() => {
        try {
          return JSON.parse(row.profile_snapshot as string) as Profile;
        } catch {
          return null;
        }
      })()
    : null;

  return {
    id: row.id as string,
    profileName: row.profile_name as string,
    completionPolicy: (row.completion_policy as Pod['completionPolicy']) ?? null,
    failureClosedAt: (row.failure_closed_at as string | null) ?? null,
    researchFindings: row.research_findings ? JSON.parse(row.research_findings as string) : null,
    launchConfigDigest: (row.launch_config_digest as string | null | undefined) ?? null,
    task: Buffer.isBuffer(row.task) ? (row.task as Buffer).toString('utf8') : (row.task as string),
    status: row.status as PodStatus,
    model: row.model as string,
    runtime: row.runtime as Pod['runtime'],
    providerAccountIdSnapshot: (row.provider_account_id_snapshot as string) ?? null,
    providerIdSnapshot: (row.provider_id_snapshot as string) ?? null,
    executionTarget: (row.execution_target as Pod['executionTarget']) ?? 'local',
    branch: row.branch as string,
    lifecycleGeneration: (row.lifecycle_generation as number) ?? 1,
    containerId: (row.container_id as string) ?? null,
    worktreePath: (row.worktree_path as string) ?? null,
    validationAttempts: row.validation_attempts as number,
    maxValidationAttempts: row.max_validation_attempts as number,
    lastValidationResult: row.last_validation_result
      ? JSON.parse(row.last_validation_result as string)
      : null,
    lastValidationFindings: (() => {
      if (!row.last_validation_result) return null;
      try {
        const r = JSON.parse(row.last_validation_result as string) as ValidationResult;
        const findings = extractFindings(r);
        return findings.length > 0 ? findings : null;
      } catch {
        return null;
      }
    })(),
    lastCorrectionMessage: (row.last_correction_message as string) ?? null,
    pendingEscalation: row.pending_escalation ? JSON.parse(row.pending_escalation as string) : null,
    escalationCount: row.escalation_count as number,
    skipValidation: Boolean(row.skip_validation),
    skipValidationActor: row.skip_validation_actor
      ? (JSON.parse(row.skip_validation_actor as string) as Pod['skipValidationActor'])
      : null,
    createdAt: row.created_at as string,
    startedAt: (row.started_at as string) ?? null,
    completedAt: (row.completed_at as string) ?? null,
    failureReason: (row.failure_reason as string) ?? null,
    infrastructureFailure: row.infrastructure_failure
      ? (JSON.parse(row.infrastructure_failure as string) as PodInfrastructureFailure)
      : null,
    infrastructureRecoveryCount: (row.infrastructure_recovery_count as number) ?? 0,
    updatedAt: row.updated_at as string,
    userId: row.user_id as string,
    creatorEmail: (row.creator_email as string) ?? null,
    creatorName: (row.creator_name as string) ?? null,
    filesChanged: row.files_changed as number,
    linesAdded: row.lines_added as number,
    linesRemoved: row.lines_removed as number,
    previewUrl: (row.preview_url as string) ?? null,
    hasWebUi: profileSnapshotData ? (profileSnapshotData.hasWebUi ?? true) : true,
    prUrl: (row.pr_url as string) ?? null,
    mergeBlockReason: (row.merge_block_reason as string) ?? null,
    plan: row.plan ? JSON.parse(row.plan as string) : null,
    progress: row.progress ? JSON.parse(row.progress as string) : null,
    contract: row.contract ? (JSON.parse(row.contract as string) as SpecContract) : null,
    claudeSessionId: (row.claude_session_id as string) ?? null,
    codexSessionId: (row.codex_session_id as string) ?? null,
    piSessionId: (row.pi_session_id as string) ?? null,
    options: readPodFromRow(row),
    outputMode: (row.output_mode as OutputMode) ?? 'pr',
    startBranch: (row.start_branch as string) ?? null,
    baseBranch: (row.base_branch as string) ?? null,
    specFiles: row.spec_files ? (JSON.parse(row.spec_files as string) as SpecFile[]) : null,
    specContextFiles: row.spec_context_files
      ? (JSON.parse(row.spec_context_files as string) as SpecFile[])
      : null,
    inputBundle: row.input_bundle ? JSON.parse(row.input_bundle as string) : null,
    recoveryWorktreePath: (row.recovery_worktree_path as string) ?? null,
    reworkReason: (row.rework_reason as string) ?? null,
    reworkCount: (row.rework_count as number) ?? 0,
    recoveryCount: (row.recovery_count as number) ?? 0,
    lastHeartbeatAt: (row.last_heartbeat_at as string) ?? null,
    inputTokens: (row.input_tokens as number) ?? 0,
    outputTokens: (row.output_tokens as number) ?? 0,
    costUsd: (row.cost_usd as number) ?? 0,
    tokenTelemetryAccuracy:
      (row.token_telemetry_accuracy as TokenTelemetryAccuracy | undefined) ?? 'partial',
    commitCount: (row.commit_count as number) ?? 0,
    lastCommitAt: (row.last_commit_at as string) ?? null,
    startCommitSha: (row.start_commit_sha as string) ?? null,
    linkedPodId: (row.linked_pod_id as string) ?? null,
    taskSummary: row.task_summary ? JSON.parse(row.task_summary as string) : null,
    preSubmitReview: row.pre_submit_review
      ? (JSON.parse(row.pre_submit_review as string) as PreSubmitReviewSnapshot)
      : null,
    validationOverrides: row.validation_overrides
      ? JSON.parse(row.validation_overrides as string)
      : null,
    validationWaiver: row.validation_waiver
      ? (JSON.parse(row.validation_waiver as string) as ValidationWaiver)
      : null,
    readinessReview: row.readiness_review
      ? withLifecycleReadiness(
          JSON.parse(row.readiness_review as string) as ReadinessReview,
          row.status as PodStatus,
          row.last_validation_result
            ? (JSON.parse(row.last_validation_result as string) as ValidationResult)
            : null,
          false,
          row.completion_policy === 'accept-findings',
        )
      : null,
    pimGroups: row.pim_groups ? (JSON.parse(row.pim_groups as string) as PimGroupConfig[]) : null,
    profileSnapshot: profileSnapshotData,
    prFixAttempts: (row.pr_fix_attempts as number) ?? 0,
    maxPrFixAttempts: (row.max_pr_fix_attempts as number) ?? DEFAULT_MAX_PR_FIX_ATTEMPTS,
    fixIteration: (row.fix_iteration as number) ?? 0,
    fixPodId: (row.fix_pod_id as string) ?? null,
    lastFixPodSpawnedAt: (row.last_fix_pod_spawned_at as string) ?? null,
    tokenBudget: (row.token_budget as number | null) ?? null,
    budgetExtensionsUsed: (row.budget_extensions_used as number) ?? 0,
    pauseReason: (row.pause_reason as 'budget' | 'manual' | 'provider_limit' | null) ?? null,
    referenceRepos: row.reference_repos
      ? (JSON.parse(row.reference_repos as string) as ReferenceRepo[])
      : null,
    artifactsPath: (row.artifacts_path as string) ?? null,
    handoffInstructions: (row.handoff_instructions as string) ?? null,
    handoffContext: (row.handoff_context as string) ?? null,
    scheduledJobId: (row.scheduled_job_id as string) ?? null,
    dependsOnPodIds: parseDependsOnPodIds(row.depends_on_pod_ids, row.depends_on_pod_id),
    dependsOnPodId: (row.depends_on_pod_id as string) ?? null,
    seriesId: (row.series_id as string) ?? null,
    seriesName: (row.series_name as string) ?? null,
    seriesDescription: (row.series_description as string) ?? null,
    seriesDesign: (row.series_design as string) ?? null,
    briefTitle: (row.brief_title as string) ?? null,
    touches: row.touches ? (JSON.parse(row.touches as string) as string[]) : null,
    doesNotTouch: row.does_not_touch
      ? (JSON.parse(row.does_not_touch as string) as string[])
      : null,
    prMode: (row.pr_mode as 'single' | 'stacked' | 'none' | null) ?? null,
    dependencyStartedAt: (row.dependency_started_at as string) ?? null,
    waitForMerge: Boolean(row.wait_for_merge),
    autoApprove: Boolean(row.auto_approve),
    disableAskHuman: Boolean(row.disable_ask_human),
    requireSidecars: row.require_sidecars
      ? (JSON.parse(row.require_sidecars as string) as string[])
      : [],
    sidecarContainerIds: row.sidecar_container_ids
      ? (JSON.parse(row.sidecar_container_ids as string) as Record<string, string>)
      : null,
    testRunBranches: row.test_run_branches
      ? (JSON.parse(row.test_run_branches as string) as string[])
      : null,
    worktreeCompromised: Boolean(row.worktree_compromised),
    forceCompletedAt: (row.force_completed_at as string) ?? null,
    forceCompletedReason: (row.force_completed_reason as string) ?? null,
    lastAgentEventAt: (row.last_agent_event_at as string) ?? null,
    kickedAt: (row.kicked_at as string) ?? null,
    kickedReason: (row.kicked_reason as string) ?? null,
    skipAgent: Boolean(row.skip_agent),
    deployBaselineHashes: row.deploy_baseline_hashes
      ? (JSON.parse(row.deploy_baseline_hashes as string) as Record<string, string>)
      : null,
    phaseTokenUsage: row.phase_token_usage
      ? (JSON.parse(row.phase_token_usage as string) as PhaseTokenUsage)
      : null,
    networkPolicyResolved: (row.network_policy_resolved as NetworkPolicyMode) ?? null,
    lastRecoveryTrigger: (row.last_recovery_trigger as 'wake' | 'restart' | null) ?? null,
    runningAt: (row.running_at as string) ?? null,
  };
}

/** A display projection is never used for state transitions or approval decisions. */
function decodeDisplaySessionRow(source: Record<string, unknown>): Pod {
  const row = { ...source };
  const diagnostics: NonNullable<Pod['recordDiagnostics']> = [];
  const arrayFields = new Set([
    'does_not_touch',
    'pim_groups',
    'reference_repos',
    'require_sidecars',
    'spec_context_files',
    'spec_files',
    'test_run_branches',
    'touches',
    'validation_overrides',
  ]);
  for (const field of [
    'contract',
    'deploy_baseline_hashes',
    'does_not_touch',
    'infrastructure_failure',
    'input_bundle',
    'last_validation_result',
    'pending_escalation',
    'phase_token_usage',
    'pim_groups',
    'plan',
    'pre_submit_review',
    'profile_snapshot',
    'progress',
    'readiness_review',
    'reference_repos',
    'require_sidecars',
    'sidecar_container_ids',
    'skip_validation_actor',
    'spec_context_files',
    'spec_files',
    'task_summary',
    'research_findings',
    'test_run_branches',
    'touches',
    'validation_overrides',
    'validation_waiver',
  ]) {
    if (row[field] === null || row[field] === undefined || row[field] === '') continue;
    try {
      const value: unknown = JSON.parse(String(row[field]));
      if (value === null) continue;
      if (typeof value !== 'object' || Array.isArray(value) !== arrayFields.has(field)) {
        diagnostics.push({ field, code: 'invalid_shape' });
        row[field] = null;
      }
    } catch {
      diagnostics.push({ field, code: 'invalid_json' });
      row[field] = null;
    }
  }
  if (row.task_summary) {
    const summary = JSON.parse(String(row.task_summary)) as Record<string, unknown> | null;
    if (
      summary &&
      ['actualSummary', 'how'].some(
        (key) =>
          summary[key] !== undefined && summary[key] !== null && typeof summary[key] !== 'string',
      )
    ) {
      diagnostics.push({ field: 'task_summary', code: 'invalid_shape' });
      row.task_summary = null;
    }
  }
  if (row.pending_escalation && !isDisplayEscalation(JSON.parse(String(row.pending_escalation)))) {
    diagnostics.push({ field: 'pending_escalation', code: 'invalid_shape' });
    row.pending_escalation = null;
  }
  for (const [field, keys] of [['progress', ['phase', 'description']]] as const) {
    if (!row[field]) continue;
    const value = JSON.parse(String(row[field])) as Record<string, unknown>;
    if (value && keys.some((key) => typeof value[key] !== 'string')) {
      diagnostics.push({ field, code: 'invalid_shape' });
      row[field] = null;
    }
  }
  // Keep unknown or malformed cost telemetry explicit, never NaN or invented zero phase costs.
  if (row.phase_token_usage) {
    const phases = JSON.parse(String(row.phase_token_usage)) as Record<string, unknown>;
    if (
      phases &&
      Object.values(phases).some((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
        const bucket = value as Record<string, unknown>;
        return (
          ['inputTokens', 'outputTokens'].some(
            (key) =>
              typeof bucket[key] !== 'number' ||
              !Number.isFinite(bucket[key]) ||
              (bucket[key] as number) < 0,
          ) ||
          (bucket.costUsd !== undefined &&
            (typeof bucket.costUsd !== 'number' ||
              !Number.isFinite(bucket.costUsd) ||
              bucket.costUsd < 0))
        );
      })
    ) {
      diagnostics.push({ field: 'phase_token_usage', code: 'invalid_shape' });
      row.phase_token_usage = null;
    }
  }
  return { ...decodeSessionRow(row), recordDiagnostics: diagnostics };
}

function rowToCostSource(row: Record<string, unknown>): PodCostSource {
  // Display decoding diagnoses corrupt siblings; reconciliation needs raw values
  // to preserve healthy costs and report unavailable phases independently.
  const rawPhases = row.phase_token_usage;
  const pod = decodeDisplaySessionRow(row);
  let phaseTokenUsage: unknown = null;
  try {
    phaseTokenUsage = rawPhases ? JSON.parse(String(rawPhases)) : null;
  } catch {
    /* already diagnosed */
  }
  if (row.phase_token_usage_oversized)
    pod.recordDiagnostics?.push({ field: 'phase_token_usage', code: 'size_limit' });
  return { ...pod, phaseTokenUsage, historyArchived: row.history_archived === 1 };
}

export function createPodRepository(db: Database.Database): PodRepository {
  registerRetainedPathFunctions(db);
  const inputBundles = new InputBundleStore(db);
  const completionJournal = createCompletionJournal(db);
  const externalDeliveries = createExternalDeliveryRepository(db);
  const deliveryCleanupHolds = createDeliveryCleanupHolds(db);
  const sandboxWakeups = createSandboxWakeupJournal(db);
  const sourceAdoptions = createSourceAdoptionRepository(db);
  const mergeJournal = createMergeJournal(db);
  const retainedCheckpoints = createRetainedCheckpointRepository(db);
  const readinessProjection = (pod: Pod): Pod => {
    let review = pod.readinessReview ?? null;
    if (review) {
      if (sourceAdoptions.hasCustody(pod.id))
        review = withLifecycleReadiness(review, pod.status, pod.lastValidationResult, true);
      review = withDeliveryReadiness(review, deliveryReadinessBlock(pod, mergeJournal));
    }
    const projected = withRetainedReleaseReadiness(
      pod,
      review,
      retainedCheckpoints,
      () => completionJournal.get(pod.id, pod.lifecycleGeneration)?.cycle ?? 0,
    );
    return projected ? { ...pod, readinessReview: projected } : pod;
  };
  const fleetArchives = createFleetArchiveRepository(db);
  const operatorDisposals = createOperatorDisposalRepository(db);
  const retainedDockerCustody = db.prepare(
    'SELECT 1 FROM retained_checkpoint_recoveries WHERE pod_id = ? LIMIT 1',
  );
  const withFleetArchive = (pod: Pod): Pod => ({
    ...readinessProjection(pod),
    fleetArchivedAt: fleetArchives.archivedAt(pod.id),
    operatorDisposal: operatorDisposals.receipt(pod.id),
    retainedDockerCustody:
      pod.executionTarget === 'local' && Boolean(retainedDockerCustody.get(pod.id)),
  });
  const rowToSession = (row: Record<string, unknown>) => withFleetArchive(decodeSessionRow(row));
  const rowToDisplaySession = (row: Record<string, unknown>) =>
    withFleetArchive({
      ...decodeDisplaySessionRow(row),
      ...('display_profile' in row ? { profileDisplay: displayProfile(row) } : {}),
    });
  const dispatchPreflight = createDispatchPreflightLedger(db);
  const taskExecutions = createTaskExecutionLedger(db);
  const deletionOwnership = createDeletionOwnership(db);
  const archiveTaskHistory = createTaskHistoryArchive(db);
  function listRows(
    filters?: PodFilters,
    columns = '*',
    table: 'pods' | 'retained_pods' = 'pods',
  ): Iterable<Record<string, unknown>> {
    const whereClauses: string[] = [];
    const params: Record<string, unknown> = {};

    if (filters?.archive === 'exclude' || filters?.archive === 'only') {
      whereClauses.push(`${filters.archive === 'exclude' ? 'NOT ' : ''}EXISTS (
        SELECT 1 FROM pod_fleet_archives archive
        WHERE archive.pod_id = ${table}.id AND archive.restored_at IS NULL)`);
    }
    if (filters?.archive === 'exclude')
      whereClauses.push(
        `NOT EXISTS (
          SELECT 1 FROM operator_disposal_intents d WHERE d.pod_id=${table}.id
            AND d.rowid=(SELECT max(latest.rowid) FROM operator_disposal_intents latest WHERE latest.pod_id=d.pod_id)
            AND (json_extract(d.request,'$.intent')<>'azure-sandbox-kill' OR EXISTS (
              SELECT 1 FROM operator_disposal_events v WHERE v.pod_id=d.pod_id
                AND v.request_key=d.request_key AND v.kind='azure-sandbox-deletion-verified'
            ))
        )`,
      );
    if (filters?.repositoryId !== undefined) {
      whereClauses.push(`EXISTS (SELECT 1 FROM retained_pod_launch_snapshots launch
        WHERE launch.pod_id = ${table}.id AND json_extract(launch.payload, '$.repository.id') = @repositoryId)`);
      params.repositoryId = filters.repositoryId;
    }
    if (filters?.profileName !== undefined) {
      whereClauses.push('profile_name = @profileName');
      params.profileName = filters.profileName;
    }
    if (filters?.status !== undefined) {
      const statuses = Array.isArray(filters.status) ? filters.status : [filters.status];
      const placeholders = statuses.map((status, index) => {
        const key = `status${index}`;
        params[key] = status;
        return `@${key}`;
      });
      whereClauses.push(`status IN (${placeholders.join(', ')})`);
    }
    if (filters?.userId !== undefined) {
      whereClauses.push('user_id = @userId');
      params.userId = filters.userId;
    }
    if (filters?.since !== undefined) {
      whereClauses.push('created_at >= @since');
      params.since = filters.since;
    }
    if (filters?.before !== undefined) {
      whereClauses.push(
        '(created_at < @beforeCreatedAt OR (created_at = @beforeCreatedAt AND id < @beforeId))',
      );
      params.beforeCreatedAt = filters.before.createdAt;
      params.beforeId = filters.before.id;
    }

    const where = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const limit = filters?.limit === undefined ? '' : ' LIMIT @limit';
    if (filters?.limit !== undefined) params.limit = filters.limit;
    return db
      .prepare(`SELECT ${columns} FROM ${table} ${where} ORDER BY created_at DESC, id DESC${limit}`)
      .iterate(params) as Iterable<Record<string, unknown>>;
  }

  return {
    operatorDisposals,
    independentRecoveryBinding: (id) => readIndependentRecoveryBinding(db, id),
    ...createUnitOfWork(db),
    inputBundles,
    fleetArchives,
    afterInsertCommitted(id, effect) {
      if (!db.inTransaction) {
        effect();
        return;
      }
      // SQLite transactions are synchronous. The next event-loop turn observes
      // the outer commit or rollback, before publishing or starting any worker.
      const execution = db
        .prepare('SELECT execution_id FROM task_executions WHERE pod_id = ?')
        .get(id) as { execution_id: string } | undefined;
      setImmediate(() => {
        if (!db.open || !execution) return;
        const committed = db
          .prepare('SELECT execution_id FROM task_executions WHERE pod_id = ?')
          .get(id) as { execution_id: string } | undefined;
        if (committed?.execution_id === execution.execution_id) effect();
      });
    },
    artifactChecks: createArtifactChecksRecoveryRepository(db),
    taskRetries: createTaskRetryLedger(db),
    validationExecutions: createValidationExecutionLedger(db),
    savedWorkDrafts: createSavedWorkDraftRepository(db),
    savedWorkspaceCheckpoints: createWorkspaceCheckpointRepository(db),
    retainedFinalizations: createRetainedFinalizationRepository(db),
    retainedCleanup: hasRetainedCleanupSchema(db) ? createRetainedCleanupRepository(db) : undefined,
    stalledRecoveries: createStalledWorkerRecoveryRepository(db),
    retainedCheckpoints,
    retainedAllocations: createRetainedAllocationInventory(db),
    retainedCoding: createRetainedCodingRepository(db),
    recoveryForks: createRecoveryForkRepository(db),
    sandboxStartupRetries: createTaskRetryLedger(db, 'sandbox_startup'),
    codexInterruptionRetries: createTaskRetryLedger(db, 'codex_interruption'),
    workerRetries: createTaskRetryLedger(db, 'worker'),
    dispatchPreflight,
    executionProvenance: createExecutionProvenanceLedger(db),
    completionJournal,
    claudeCostCursor: createClaudeCostCursor(db),
    hasUnansweredDecision: (podId) => hasUnansweredDecision(db, podId),
    hasInfrastructureBlocker: (podId) =>
      Boolean(
        db
          .prepare(`SELECT 1 FROM escalations e JOIN pods p ON p.id=e.pod_id
      WHERE p.id=? AND e.type='report_blocker' AND json_extract(e.payload,'$.kind')='infrastructure'
      AND json_extract(e.payload,'$.lifecycleGeneration')=p.lifecycle_generation LIMIT 1`)
          .get(podId),
      ),
    deliveryLedger: createDeliveryLedger(db),
    approvalRewrites: createApprovalSourceRewriteRepository(db),
    rewriteAbandonments: createRewriteAbandonmentRepository(db),
    sourcePublications: createSourcePublicationLedger(db),
    validationSources: createValidationSourceEvidence(db),
    externalDeliveries,
    deliveryCleanupHolds,
    sandboxWakeups,
    sourceAdoptions,
    mergeJournal,
    taskExecutions,
    deletionOwnership,
    insert: db.transaction((pod: NewPod): void => {
      // Schedulers and internal launches share the same durable admission
      // boundary as POST /pods, including after an asynchronous preflight.
      if (
        db
          .prepare('SELECT 1 FROM hosted_deploy_drain WHERE singleton=1 AND expires_at>?')
          .get(new Date().toISOString())
      ) {
        throw new AutopodError(
          'Hosted daemon deployment is in progress. Retry admission after maintenance.',
          'HOSTED_DEPLOY_DRAIN',
          503,
        );
      }
      if (pod.inputBundle) inputBundles.pin(pod.inputBundle, pod.userId, pod.id);
      // Keep legacy output_mode and new pod columns in sync.
      const podOpts: PodOptions = pod.options ?? podOptionsFromOutputMode(pod.outputMode);
      const legacyOutputMode: OutputMode = pod.options
        ? outputModeFromPodOptions(podOpts)
        : pod.outputMode;
      // Normalize legacy single-parent input into the array form; keep the old
      // column in sync as depends_on_pod_ids[0] for back-compat readers.
      const depIds: string[] =
        pod.dependsOnPodIds && pod.dependsOnPodIds.length > 0
          ? pod.dependsOnPodIds
          : pod.dependsOnPodId
            ? [pod.dependsOnPodId]
            : [];
      db.prepare(`
        INSERT INTO pods (
          id, profile_name, task, status, model, runtime,
          provider_account_id_snapshot, provider_id_snapshot, execution_target, branch,
          user_id, creator_email, creator_name, max_validation_attempts, skip_validation, contract,
          output_mode, agent_mode, output_target, validate, validation_suite, advisory_browser_qa_enabled, promotable,
          start_branch, base_branch, handoff_instructions, spec_files, spec_context_files, input_bundle, linked_pod_id, pim_groups, pr_url,
          token_budget, reference_repos, scheduled_job_id,
          depends_on_pod_id, depends_on_pod_ids, series_id, series_name, series_description,
          series_design, brief_title, touches, does_not_touch, pr_mode, wait_for_merge,
          require_sidecars, auto_approve, disable_ask_human
        ) VALUES (
          @id, @profileName, @task, @status, @model, @runtime,
          @providerAccountIdSnapshot, @providerIdSnapshot, @executionTarget, @branch,
          @userId, @creatorEmail, @creatorName, @maxValidationAttempts, @skipValidation, @contract,
          @outputMode, @agentMode, @outputTarget, @validate, @validationSuite, @advisoryBrowserQaEnabled, @promotable,
          @startBranch, @baseBranch, @handoffInstructions, @specFiles, @specContextFiles, @inputBundle, @linkedPodId, @pimGroups, @prUrl,
          @tokenBudget, @referenceRepos, @scheduledJobId,
          @dependsOnPodId, @dependsOnPodIds, @seriesId, @seriesName, @seriesDescription,
          @seriesDesign, @briefTitle, @touches, @doesNotTouch, @prMode, @waitForMerge,
          @requireSidecars, @autoApprove, @disableAskHuman
        )
      `).run({
        id: pod.id,
        profileName: pod.profileName,
        task: pod.task,
        status: pod.status,
        model: pod.model,
        runtime: pod.runtime,
        providerAccountIdSnapshot: pod.providerAccountIdSnapshot ?? null,
        providerIdSnapshot: pod.providerIdSnapshot ?? null,
        executionTarget: pod.executionTarget,
        branch: pod.branch,
        userId: pod.userId,
        creatorEmail: pod.creatorEmail ?? null,
        creatorName: pod.creatorName ?? null,
        maxValidationAttempts: pod.maxValidationAttempts,
        skipValidation: pod.skipValidation ? 1 : 0,
        contract: pod.contract ? JSON.stringify(pod.contract) : null,
        outputMode: legacyOutputMode,
        agentMode: podOpts.agentMode,
        outputTarget: podOpts.output,
        validate: podOpts.validate ? 1 : 0,
        validationSuite: podOpts.validationSuite ?? null,
        advisoryBrowserQaEnabled: podOpts.advisoryBrowserQaEnabled ? 1 : 0,
        promotable: podOpts.promotable ? 1 : 0,
        startBranch: pod.startBranch ?? null,
        baseBranch: pod.baseBranch ?? null,
        handoffInstructions: pod.handoffInstructions ?? null,
        specFiles: pod.specFiles ? JSON.stringify(pod.specFiles) : null,
        specContextFiles: pod.specContextFiles ? JSON.stringify(pod.specContextFiles) : null,
        inputBundle: pod.inputBundle ? JSON.stringify(pod.inputBundle) : null,
        linkedPodId: pod.linkedPodId ?? null,
        pimGroups: pod.pimGroups ? JSON.stringify(pod.pimGroups) : null,
        prUrl: pod.prUrl ?? null,
        tokenBudget: pod.tokenBudget ?? null,
        referenceRepos: pod.referenceRepos ? JSON.stringify(pod.referenceRepos) : null,
        scheduledJobId: pod.scheduledJobId ?? null,
        dependsOnPodId: depIds[0] ?? null,
        dependsOnPodIds: depIds.length > 0 ? JSON.stringify(depIds) : null,
        seriesId: pod.seriesId ?? null,
        seriesName: pod.seriesName ?? null,
        seriesDescription: pod.seriesDescription ?? null,
        seriesDesign: pod.seriesDesign ?? null,
        briefTitle: pod.briefTitle ?? null,
        touches: pod.touches && pod.touches.length > 0 ? JSON.stringify(pod.touches) : null,
        doesNotTouch:
          pod.doesNotTouch && pod.doesNotTouch.length > 0 ? JSON.stringify(pod.doesNotTouch) : null,
        prMode: pod.prMode ?? null,
        waitForMerge: pod.waitForMerge ? 1 : 0,
        requireSidecars:
          pod.requireSidecars && pod.requireSidecars.length > 0
            ? JSON.stringify(pod.requireSidecars)
            : null,
        autoApprove: pod.autoApprove ? 1 : 0,
        disableAskHuman: pod.disableAskHuman ? 1 : 0,
      });
      taskExecutions.register(pod.id, pod.executionParentPodId);
      // Metadata insertion precedes the atomic recovery admission fact. This does
      // not grant execution/source effects: every later guard requires the exact child.
      assertSourceAvailable(db, pod.id, '', true);
      assertSourceDeliveryAllowed(db, pod.id, true);
      dispatchPreflight.registerRequest(pod.id, pod.dispatchRepository);
      if (pod.intentionalRerun)
        dispatchPreflight.registerRerun(
          pod.id,
          pod.intentionalRerun,
          pod.userId,
          pod.rerunRequestHash ?? '',
          pod.dispatchRepository,
        );
    }),

    getOrThrow(id: string): Pod {
      const row = db.prepare('SELECT * FROM pods WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined;
      if (!row) throw new PodNotFoundError(id);
      const pod = rowToSession(row);
      return {
        ...pod,
        finalization: completionJournal.get(pod.id, pod.lifecycleGeneration),
        questionActivity: completionJournal.questionActivity(pod),
        implementationHolds: completionJournal.implementationHolds(pod.id),
      };
    },

    getForHistory(id: string): Pod {
      const live = db.prepare('SELECT * FROM pods WHERE id=?').get(id) as
        | Record<string, unknown>
        | undefined;
      if (live) return rowToSession(live);
      const row = db
        .prepare(
          `SELECT ${HISTORY_POD_COLUMNS},series_id,series_name,brief_title,pr_mode,base_branch,launch_config_digest FROM retained_pods WHERE id=?`,
        )
        .get(id) as Record<string, unknown> | undefined;
      if (!row) throw new PodNotFoundError(id);
      const pod = rowToDisplaySession(row);
      for (const field of HISTORY_JSON_FIELDS)
        if (row[`${field}_oversized`]) pod.recordDiagnostics?.push({ field, code: 'size_limit' });
      return pod;
    },

    getFindingsReceipts(id: string) {
      return (
        db
          .prepare(
            'SELECT receipt FROM research_findings_receipts WHERE pod_id=? ORDER BY generation,cycle,accepted',
          )
          .all(id) as Array<{ receipt: string }>
      ).map((row) => JSON.parse(row.receipt) as NonNullable<Pod['researchFindings']>);
    },
    update(id: string, changes: PodUpdates): void {
      createRecoveryForkRepository(db).assertOriginalAvailable(id);
      assertStalledRecoveryAvailable(db, id);
      createRetainedFinalizationRepository(db).assertAvailable(id);
      if (changes.containerId) {
        assertNoAzureDisposalResource(db, changes.containerId);
        deliveryCleanupHolds.assertResourceAvailable(changes.containerId, changes.executionTarget);
        assertStalledRecoveryResourceAvailable(db, changes.containerId);
        assertFinalizationResourceAvailable(db, changes.containerId);
      }
      if (changes.worktreePath) assertFinalizationPathAvailable(db, changes.worktreePath);
      if (changes.recoveryWorktreePath)
        assertFinalizationPathAvailable(db, changes.recoveryWorktreePath);
      createRetainedCheckpointRepository(db).assertAvailable(id);
      // Any mutation during validation preservation could invalidate its evidence.
      assertNoValidationRecovery(db, id);
      if (
        changes.containerId &&
        db
          .prepare(`SELECT 1 FROM validation_recovery_intents i
        JOIN validation_dispatches d ON d.id=i.dispatch_id WHERE i.receipt IS NULL
        AND json_extract(d.binding,'$.containerId')=?`)
          .get(changes.containerId)
      )
        throw new Error('Container is reserved by an unresolved validation recovery');
      if (
        [
          'containerId',
          'executionTarget',
          'worktreePath',
          'task',
          'runtime',
          'model',
          'branch',
          'baseBranch',
          'profileSnapshot',
          'options',
          'contract',
          'startCommitSha',
          'launchConfigDigest',
          'providerIdSnapshot',
          'providerAccountIdSnapshot',
        ].some((field) => Object.hasOwn(changes, field))
      ) {
        assertPublicationMutationAllowed(db, id);
        assertSourceAvailable(db, id, '');
      }
      if (
        [
          'status',
          'lastValidationResult',
          'preSubmitReview',
          'failureReason',
          'worktreeCompromised',
          'validationAttempts',
          'maxValidationAttempts',
          'skipValidation',
          'validationWaiver',
          'readinessReview',
          'sidecarContainerIds',
          'testRunBranches',
        ].some((field) => Object.hasOwn(changes, field))
      )
        assertSourceAvailable(db, id);
      if (
        [
          'status',
          'containerId',
          'executionTarget',
          'worktreePath',
          'runtime',
          'profileName',
          'sidecarContainerIds',
          'testRunBranches',
        ].some((field) => Object.hasOwn(changes, field))
      )
        deletionOwnership.assertTaskAvailable(id);
      const setClauses: string[] = [];
      const params: Record<string, unknown> = { id };

      if (changes.status !== undefined) {
        setClauses.push('status = @status');
        params.status = changes.status;
      }
      if (changes.task !== undefined) {
        setClauses.push('task = @task');
        params.task = changes.task;
      }
      if (changes.model !== undefined) {
        setClauses.push('model = @model');
        params.model = changes.model;
      }
      if (changes.runtime !== undefined) {
        setClauses.push('runtime = @runtime');
        params.runtime = changes.runtime;
      }
      if (changes.providerAccountIdSnapshot !== undefined) {
        setClauses.push('provider_account_id_snapshot = @providerAccountIdSnapshot');
        params.providerAccountIdSnapshot = changes.providerAccountIdSnapshot;
      }
      if (changes.providerIdSnapshot !== undefined) {
        setClauses.push('provider_id_snapshot = @providerIdSnapshot');
        params.providerIdSnapshot = changes.providerIdSnapshot;
      }
      if (changes.containerId !== undefined) {
        setClauses.push('container_id = @containerId');
        params.containerId = changes.containerId;
      }
      if (changes.executionTarget !== undefined) {
        const existing = db.prepare('SELECT container_id FROM pods WHERE id=?').get(id) as
          | { container_id: string | null }
          | undefined;
        if (existing?.container_id)
          throw new Error('Cannot change execution target while a container is attached');
        setClauses.push('execution_target = @executionTarget');
        params.executionTarget = changes.executionTarget;
      }
      if (changes.requireSidecars !== undefined) {
        setClauses.push('require_sidecars = @requireSidecars');
        params.requireSidecars = JSON.stringify(changes.requireSidecars);
      }
      if (changes.worktreePath !== undefined) {
        setClauses.push('worktree_path = @worktreePath');
        params.worktreePath = changes.worktreePath;
      }
      if (changes.validationAttempts !== undefined) {
        setClauses.push('validation_attempts = @validationAttempts');
        params.validationAttempts = changes.validationAttempts;
      }
      if (changes.maxValidationAttempts !== undefined) {
        setClauses.push('max_validation_attempts = @maxValidationAttempts');
        params.maxValidationAttempts = changes.maxValidationAttempts;
      }
      if (changes.lastValidationResult !== undefined) {
        setClauses.push('last_validation_result = @lastValidationResult');
        params.lastValidationResult =
          changes.lastValidationResult !== null
            ? JSON.stringify(changes.lastValidationResult)
            : null;
      }
      if (changes.lastCorrectionMessage !== undefined) {
        setClauses.push('last_correction_message = @lastCorrectionMessage');
        params.lastCorrectionMessage = changes.lastCorrectionMessage;
      }
      if (changes.pendingEscalation !== undefined) {
        setClauses.push('pending_escalation = @pendingEscalation');
        params.pendingEscalation =
          changes.pendingEscalation !== null ? JSON.stringify(changes.pendingEscalation) : null;
      }
      if (changes.escalationCount !== undefined) {
        setClauses.push('escalation_count = @escalationCount');
        params.escalationCount = changes.escalationCount;
      }
      if (changes.startedAt !== undefined) {
        setClauses.push('started_at = @startedAt');
        params.startedAt = changes.startedAt;
      }
      if (changes.completedAt !== undefined) {
        setClauses.push('completed_at = @completedAt');
        params.completedAt = changes.completedAt;
      }
      if (changes.failureReason !== undefined) {
        setClauses.push('failure_reason = @failureReason');
        params.failureReason = changes.failureReason;
      }
      if (changes.infrastructureFailure !== undefined) {
        setClauses.push('infrastructure_failure = @infrastructureFailure');
        params.infrastructureFailure =
          changes.infrastructureFailure !== null
            ? serializeInfrastructureFailure(changes.infrastructureFailure)
            : null;
      }
      if (changes.infrastructureRecoveryCount !== undefined) {
        if (
          !Number.isInteger(changes.infrastructureRecoveryCount) ||
          changes.infrastructureRecoveryCount < 0
        ) {
          throw new RangeError('infrastructureRecoveryCount must be a non-negative integer');
        }
        setClauses.push('infrastructure_recovery_count = @infrastructureRecoveryCount');
        params.infrastructureRecoveryCount = changes.infrastructureRecoveryCount;
      }
      if (changes.filesChanged !== undefined) {
        setClauses.push('files_changed = @filesChanged');
        params.filesChanged = changes.filesChanged;
      }
      if (changes.linesAdded !== undefined) {
        setClauses.push('lines_added = @linesAdded');
        params.linesAdded = changes.linesAdded;
      }
      if (changes.linesRemoved !== undefined) {
        setClauses.push('lines_removed = @linesRemoved');
        params.linesRemoved = changes.linesRemoved;
      }
      if (changes.previewUrl !== undefined) {
        setClauses.push('preview_url = @previewUrl');
        params.previewUrl = changes.previewUrl;
      }
      if (changes.prUrl !== undefined) {
        setClauses.push('pr_url = @prUrl');
        params.prUrl = changes.prUrl;
      }
      if (changes.mergeBlockReason !== undefined) {
        setClauses.push('merge_block_reason = @mergeBlockReason');
        params.mergeBlockReason = changes.mergeBlockReason;
      }
      if (changes.plan !== undefined) {
        setClauses.push('plan = @plan');
        params.plan = changes.plan !== null ? JSON.stringify(changes.plan) : null;
      }
      if (changes.progress !== undefined) {
        setClauses.push('progress = @progress');
        params.progress = changes.progress !== null ? JSON.stringify(changes.progress) : null;
      }
      if (changes.claudeSessionId !== undefined) {
        setClauses.push('claude_session_id = @claudeSessionId');
        params.claudeSessionId = changes.claudeSessionId;
      }
      if (changes.codexSessionId !== undefined) {
        setClauses.push('codex_session_id = @codexSessionId');
        params.codexSessionId = changes.codexSessionId;
      }
      if (changes.piSessionId !== undefined) {
        setClauses.push('pi_session_id = @piSessionId');
        params.piSessionId = changes.piSessionId;
      }
      if (changes.contract !== undefined) {
        setClauses.push('contract = @contract');
        params.contract = changes.contract !== null ? JSON.stringify(changes.contract) : null;
      }
      if (changes.lastHeartbeatAt !== undefined) {
        setClauses.push('last_heartbeat_at = @lastHeartbeatAt');
        params.lastHeartbeatAt = changes.lastHeartbeatAt;
      }
      if (changes.recoveryWorktreePath !== undefined) {
        setClauses.push('recovery_worktree_path = @recoveryWorktreePath');
        params.recoveryWorktreePath = changes.recoveryWorktreePath;
      }
      if (changes.reworkReason !== undefined) {
        setClauses.push('rework_reason = @reworkReason');
        params.reworkReason = changes.reworkReason;
      }
      if (changes.reworkCount !== undefined) {
        setClauses.push('rework_count = @reworkCount');
        params.reworkCount = changes.reworkCount;
      }
      if (changes.recoveryCount !== undefined) {
        setClauses.push('recovery_count = @recoveryCount');
        params.recoveryCount = changes.recoveryCount;
      }
      if (changes.inputTokens !== undefined) {
        setClauses.push('input_tokens = @inputTokens');
        params.inputTokens = changes.inputTokens;
      }
      if (changes.outputTokens !== undefined) {
        setClauses.push('output_tokens = @outputTokens');
        params.outputTokens = changes.outputTokens;
      }
      if (changes.costUsd !== undefined) {
        setClauses.push('cost_usd = @costUsd');
        params.costUsd = changes.costUsd;
      }
      if (changes.tokenTelemetryAccuracy !== undefined) {
        setClauses.push('token_telemetry_accuracy = @tokenTelemetryAccuracy');
        params.tokenTelemetryAccuracy = changes.tokenTelemetryAccuracy;
      }
      if (changes.commitCount !== undefined) {
        setClauses.push('commit_count = @commitCount');
        params.commitCount = changes.commitCount;
      }
      if (changes.lastCommitAt !== undefined) {
        setClauses.push('last_commit_at = @lastCommitAt');
        params.lastCommitAt = changes.lastCommitAt;
      }
      if (changes.startCommitSha !== undefined) {
        setClauses.push('start_commit_sha = @startCommitSha');
        params.startCommitSha = changes.startCommitSha;
      }
      if (changes.linkedPodId !== undefined) {
        setClauses.push('linked_pod_id = @linkedPodId');
        params.linkedPodId = changes.linkedPodId;
      }
      if (changes.failureCloseout !== undefined) {
        setClauses.push(
          'failure_closed_at = @failureClosedAt',
          'failure_closed_by = @failureClosedBy',
        );
        params.failureClosedAt = changes.failureCloseout.at;
        params.failureClosedBy = changes.failureCloseout.userId;
      }
      if (changes.researchFindings !== undefined) {
        setClauses.push('research_findings = @researchFindings');
        params.researchFindings = changes.researchFindings
          ? JSON.stringify(changes.researchFindings)
          : null;
      }
      if (changes.taskSummary !== undefined) {
        setClauses.push('task_summary = @taskSummary');
        params.taskSummary =
          changes.taskSummary !== null ? JSON.stringify(changes.taskSummary) : null;
      }
      if (changes.preSubmitReview !== undefined) {
        setClauses.push('pre_submit_review = @preSubmitReview');
        params.preSubmitReview =
          changes.preSubmitReview !== null ? JSON.stringify(changes.preSubmitReview) : null;
      }
      if (changes.validationOverrides !== undefined) {
        setClauses.push('validation_overrides = @validationOverrides');
        params.validationOverrides =
          changes.validationOverrides !== null ? JSON.stringify(changes.validationOverrides) : null;
      }
      if (changes.validationWaiver !== undefined) {
        setClauses.push('validation_waiver = @validationWaiver');
        params.validationWaiver =
          changes.validationWaiver !== null ? JSON.stringify(changes.validationWaiver) : null;
      }
      if (changes.skipValidationActor !== undefined) {
        setClauses.push('skip_validation_actor = @skipValidationActor');
        params.skipValidationActor =
          changes.skipValidationActor !== null ? JSON.stringify(changes.skipValidationActor) : null;
      }
      if (changes.readinessReview !== undefined) {
        setClauses.push('readiness_review = @readinessReview');
        params.readinessReview =
          changes.readinessReview !== null
            ? JSON.stringify(readinessReviewSchema.parse(changes.readinessReview))
            : null;
      }
      if (changes.profileSnapshot !== undefined) {
        setClauses.push('profile_snapshot = @profileSnapshot');
        params.profileSnapshot =
          changes.profileSnapshot !== null ? JSON.stringify(changes.profileSnapshot) : null;
      }
      if (changes.prFixAttempts !== undefined) {
        setClauses.push('pr_fix_attempts = @prFixAttempts');
        params.prFixAttempts = changes.prFixAttempts;
      }
      if (changes.fixIteration !== undefined) {
        setClauses.push('fix_iteration = @fixIteration');
        params.fixIteration = changes.fixIteration;
      }
      if (changes.maxPrFixAttempts !== undefined) {
        setClauses.push('max_pr_fix_attempts = @maxPrFixAttempts');
        params.maxPrFixAttempts = changes.maxPrFixAttempts;
      }
      if (changes.fixPodId !== undefined) {
        setClauses.push('fix_pod_id = @fixPodId');
        params.fixPodId = changes.fixPodId;
      }
      if (changes.lastFixPodSpawnedAt !== undefined) {
        setClauses.push('last_fix_pod_spawned_at = @lastFixPodSpawnedAt');
        params.lastFixPodSpawnedAt = changes.lastFixPodSpawnedAt ?? null;
      }
      if (changes.tokenBudget !== undefined) {
        setClauses.push('token_budget = @tokenBudget');
        params.tokenBudget = changes.tokenBudget ?? null;
      }
      if (changes.budgetExtensionsUsed !== undefined) {
        setClauses.push('budget_extensions_used = @budgetExtensionsUsed');
        params.budgetExtensionsUsed = changes.budgetExtensionsUsed;
      }
      if (changes.pauseReason !== undefined) {
        setClauses.push('pause_reason = @pauseReason');
        params.pauseReason = changes.pauseReason ?? null;
      }
      if (changes.referenceRepos !== undefined) {
        setClauses.push('reference_repos = @referenceRepos');
        params.referenceRepos =
          changes.referenceRepos !== null ? JSON.stringify(changes.referenceRepos) : null;
      }
      if (changes.artifactsPath !== undefined) {
        setClauses.push('artifacts_path = @artifactsPath');
        params.artifactsPath = changes.artifactsPath ?? null;
      }
      if (changes.handoffInstructions !== undefined) {
        setClauses.push('handoff_instructions = @handoffInstructions');
        params.handoffInstructions = changes.handoffInstructions ?? null;
      }
      if (changes.handoffContext !== undefined) {
        setClauses.push('handoff_context = @handoffContext');
        params.handoffContext = changes.handoffContext ?? null;
      }
      if (changes.dependencyStartedAt !== undefined) {
        setClauses.push('dependency_started_at = @dependencyStartedAt');
        params.dependencyStartedAt = changes.dependencyStartedAt ?? null;
      }
      if (changes.baseBranch !== undefined) {
        setClauses.push('base_branch = @baseBranch');
        params.baseBranch = changes.baseBranch ?? null;
      }
      if (changes.waitForMerge !== undefined) {
        setClauses.push('wait_for_merge = @waitForMerge');
        params.waitForMerge = changes.waitForMerge ? 1 : 0;
      }
      if (changes.sidecarContainerIds !== undefined) {
        setClauses.push('sidecar_container_ids = @sidecarContainerIds');
        params.sidecarContainerIds = changes.sidecarContainerIds
          ? JSON.stringify(changes.sidecarContainerIds)
          : null;
      }
      if (changes.testRunBranches !== undefined) {
        setClauses.push('test_run_branches = @testRunBranches');
        params.testRunBranches =
          changes.testRunBranches && changes.testRunBranches.length > 0
            ? JSON.stringify(changes.testRunBranches)
            : null;
      }
      if (changes.worktreeCompromised !== undefined) {
        setClauses.push('worktree_compromised = @worktreeCompromised');
        params.worktreeCompromised = changes.worktreeCompromised ? 1 : 0;
      }
      if (changes.skipValidation !== undefined) {
        setClauses.push('skip_validation = @skipValidation');
        params.skipValidation = changes.skipValidation ? 1 : 0;
      }
      if (changes.autoApprove !== undefined) {
        setClauses.push('auto_approve = @autoApprove');
        params.autoApprove = changes.autoApprove ? 1 : 0;
      }
      if (changes.forceCompletedAt !== undefined) {
        setClauses.push('force_completed_at = @forceCompletedAt');
        params.forceCompletedAt = changes.forceCompletedAt;
      }
      if (changes.forceCompletedReason !== undefined) {
        setClauses.push('force_completed_reason = @forceCompletedReason');
        params.forceCompletedReason = changes.forceCompletedReason;
      }
      if (changes.lastAgentEventAt !== undefined) {
        setClauses.push('last_agent_event_at = @lastAgentEventAt');
        params.lastAgentEventAt = changes.lastAgentEventAt;
      }
      if (changes.kickedAt !== undefined) {
        setClauses.push('kicked_at = @kickedAt');
        params.kickedAt = changes.kickedAt;
      }
      if (changes.kickedReason !== undefined) {
        setClauses.push('kicked_reason = @kickedReason');
        params.kickedReason = changes.kickedReason;
      }
      if (changes.skipAgent !== undefined) {
        setClauses.push('skip_agent = @skipAgent');
        params.skipAgent = changes.skipAgent ? 1 : 0;
      }
      if (changes.deployBaselineHashes !== undefined) {
        setClauses.push('deploy_baseline_hashes = @deployBaselineHashes');
        params.deployBaselineHashes =
          changes.deployBaselineHashes !== null
            ? JSON.stringify(changes.deployBaselineHashes)
            : null;
      }
      if (changes.phaseTokenUsage !== undefined) {
        setClauses.push('phase_token_usage = @phaseTokenUsage');
        params.phaseTokenUsage =
          changes.phaseTokenUsage !== null ? JSON.stringify(changes.phaseTokenUsage) : null;
      }
      if (changes.networkPolicyResolved !== undefined) {
        setClauses.push('network_policy_resolved = @networkPolicyResolved');
        params.networkPolicyResolved = changes.networkPolicyResolved ?? null;
      }
      if (changes.lastRecoveryTrigger !== undefined) {
        setClauses.push('last_recovery_trigger = @lastRecoveryTrigger');
        params.lastRecoveryTrigger = changes.lastRecoveryTrigger ?? null;
      }
      if (changes.runningAt !== undefined) {
        setClauses.push('running_at = @runningAt');
        params.runningAt = changes.runningAt;
      }
      if (changes.options !== undefined) {
        // Keep legacy output_mode synced with the new orthogonal columns so
        // older readers (desktop client, etc.) continue to see a valid value.
        setClauses.push(
          'agent_mode = @agentMode',
          'output_target = @outputTarget',
          'validate = @validate',
          'validation_suite = @validationSuite',
          'advisory_browser_qa_enabled = @advisoryBrowserQaEnabled',
          'promotable = @promotable',
          'output_mode = @outputMode',
        );
        params.agentMode = changes.options.agentMode;
        params.outputTarget = changes.options.output;
        params.validate = changes.options.validate ? 1 : 0;
        params.validationSuite = changes.options.validationSuite ?? null;
        params.advisoryBrowserQaEnabled = changes.options.advisoryBrowserQaEnabled ? 1 : 0;
        params.promotable = changes.options.promotable ? 1 : 0;
        params.outputMode = outputModeFromPodOptions(changes.options);
      }

      if (setClauses.length === 0) return;

      // Always update the timestamp
      setClauses.push('updated_at = @updatedAt');
      params.updatedAt = new Date().toISOString();

      const result = db
        .prepare(`UPDATE pods SET ${setClauses.join(', ')} WHERE id = @id`)
        .run(params);

      if (result.changes === 0) throw new PodNotFoundError(id);
    },

    transaction<T>(operation: () => T): T {
      return db.transaction(() => {
        const value = operation();
        if (value && typeof value === 'object' && 'then' in value)
          throw new Error('Repository transaction must be synchronous');
        return value;
      })();
    },
    incrementLifecycleGeneration(id: string): number {
      assertPublicationMutationAllowed(db, id);
      assertStalledRecoveryAvailable(db, id);
      createRetainedFinalizationRepository(db).assertAvailable(id);
      assertSourceAvailable(db, id);
      deletionOwnership.assertTaskAvailable(id);
      const result = db
        .prepare(
          'UPDATE pods SET lifecycle_generation = lifecycle_generation + 1, research_findings = NULL, updated_at = ? WHERE id = ?',
        )
        .run(new Date().toISOString(), id);
      if (result.changes === 0) throw new PodNotFoundError(id);
      return (
        db.prepare('SELECT lifecycle_generation FROM pods WHERE id = ?').get(id) as {
          lifecycle_generation: number;
        }
      ).lifecycle_generation;
    },

    list(filters?: PodFilters): Pod[] {
      return Array.from(listRows(filters), rowToSession);
    },

    listForHistory(filters?: PodFilters): Pod[] {
      return Array.from(
        listRows(
          filters,
          `${HISTORY_POD_COLUMNS}, launch_config_digest, ${profileDisplayColumns('retained_pods')}`,
          'retained_pods',
        ),
        (row) => {
          const pod = rowToDisplaySession(row);
          for (const field of HISTORY_JSON_FIELDS)
            if (row[`${field}_oversized`])
              pod.recordDiagnostics?.push({ field, code: 'size_limit' });
          return pod;
        },
      );
    },

    getActiveTimeForDisplay(id: string) {
      const row = db
        .prepare('SELECT elapsed_ms, active_since FROM pod_active_time WHERE pod_id = ?')
        .get(id) as { elapsed_ms: number; active_since: string | null } | undefined;
      return row ? { elapsedMs: row.elapsed_ms, activeSince: row.active_since } : null;
    },

    interactivePreparation: createInteractivePreparationStore(db),
    previewLeases: {
      held(id) {
        return !!db.prepare('SELECT 1 FROM sandbox_app_preview_leases WHERE pod_id=?').get(id);
      },
      owns(id, token) {
        return !!db
          .prepare('SELECT 1 FROM sandbox_app_preview_leases WHERE pod_id=? AND token=?')
          .get(id, token);
      },
      releaseDeleted(id, container, generation) {
        db.prepare(
          'DELETE FROM sandbox_app_preview_leases WHERE pod_id=? AND container_id=? AND generation=?',
        ).run(id, container, generation);
      },
      reserve(id, token, container, generation, port) {
        db.prepare(
          'INSERT INTO sandbox_app_preview_leases(pod_id,token,container_id,generation,port,created_at) VALUES(?,?,?,?,?,?)',
        ).run(id, token, container, generation, port, new Date().toISOString());
      },
      release(id, token) {
        db.prepare('DELETE FROM sandbox_app_preview_leases WHERE pod_id=? AND token=?').run(
          id,
          token,
        );
      },
    },
    hasSandboxPreviewForDisplay(id: string) {
      const row = db.prepare(`SELECT ${SANDBOX_PREVIEW_COLUMN} FROM pods WHERE id=?`).get(id) as
        | { display_preview: number | null }
        | undefined;
      return row?.display_preview === 1;
    },

    getProfileForDisplay(id: string) {
      const row = db
        .prepare(`SELECT profile_name, launch_config_digest, ${profileDisplayColumns('retained_pods')}
        FROM retained_pods WHERE id=?`)
        .get(id) as Record<string, unknown> | undefined;
      return row ? displayProfile(row) : { id: null, name: null, state: 'unavailable' };
    },

    getRepositoryForDisplay(id: string) {
      const row = db
        .prepare(`SELECT ${repositoryDisplayColumns('retained_pods')},
        CASE WHEN length(CAST(profile_snapshot AS BLOB)) <= 65536 THEN profile_snapshot END AS profile_snapshot
        FROM retained_pods WHERE id=?`)
        .get(id) as Record<string, unknown> | undefined;
      if (!row) return { kind: 'unavailable' };
      const pod = rowToDisplaySession(row);
      return displayRepository(row, pod.profileSnapshot?.repoUrl ?? undefined);
    },

    listCompactForDisplay(filters?: PodFilters): CompactPodSource[] {
      return Array.from(
        listRows(
          filters,
          `${COMPACT_POD_COLUMNS}, ${repositoryDisplayColumns('pods')}, ${profileDisplayColumns('pods')}, ${SANDBOX_PREVIEW_COLUMN}`,
        ),
        (row) => {
          const pod = rowToDisplaySession(row);
          for (const field of COMPACT_JSON_FIELDS) {
            if (row[`${field}_oversized`])
              pod.recordDiagnostics?.push({ field, code: 'size_limit' });
          }
          if (row.depends_on_pod_id_oversized)
            pod.recordDiagnostics?.push({ field: 'depends_on_pod_id', code: 'size_limit' });
          return {
            ...pod,
            ...(pod.executionTarget === 'sandbox' &&
              pod.launchConfigDigest && {
                hasWebUi: row.display_preview === 1,
                previewUrl: null, // Only status/start can attest to live sandbox readiness.
              }),
            repositoryDisplay: displayRepository(row, pod.profileSnapshot?.repoUrl ?? undefined),
            activeTime:
              typeof row.active_elapsed_ms === 'number'
                ? {
                    elapsedMs: row.active_elapsed_ms,
                    activeSince: typeof row.active_since === 'string' ? row.active_since : null,
                  }
                : null,
            finalization:
              completionJournal.getForDisplay?.(pod.id, pod.lifecycleGeneration) ?? null,
            questionActivity: completionJournal.questionActivity(pod),
            implementationHolds: completionJournal.implementationHolds(pod.id),
          };
        },
      );
    },

    listForDisplay(filters?: PodFilters): Pod[] {
      return Array.from(listRows(filters, `*, ${profileDisplayColumns('pods')}`), (row) => {
        const pod = rowToDisplaySession(row);
        return {
          ...pod,
          finalization: completionJournal.get(pod.id, pod.lifecycleGeneration),
          questionActivity: completionJournal.questionActivity(pod),
          implementationHolds: completionJournal.implementationHolds(pod.id),
        };
      });
    },

    getProviderUsage: (podId) => readProviderUsage(db, podId, true),

    getCostRecord(podId: string): PodCostSource {
      const row = db
        .prepare(`SELECT ${COST_POD_COLUMNS}, history_archived FROM retained_pods WHERE id = ?`)
        .get(podId) as Record<string, unknown> | undefined;
      if (!row) throw new PodNotFoundError(podId);
      return rowToCostSource(row);
    },

    getResourceCost(podId: string) {
      const row = db.prepare('SELECT execution_target FROM retained_pods WHERE id=?').get(podId) as
        | { execution_target: string }
        | undefined;
      if (row?.execution_target !== 'sandbox') return undefined;
      try {
        return createSandboxComputeCost(db).get(podId);
      } catch {
        return { state: 'unavailable', estimateUsd: null, observationCutoff: null };
      }
    },

    listCostRecords(completedSince: string): PodCostSource[] {
      const rows = db
        .prepare(`SELECT ${COST_POD_COLUMNS}, history_archived FROM retained_pods WHERE status IN ('complete','killed','failed','rejected')
          AND agent_mode != 'interactive' AND completed_at >= ?
        ORDER BY completed_at, id`)
        .iterate(completedSince) as Iterable<Record<string, unknown>>;
      return Array.from(rows, rowToCostSource);
    },

    listReferencedContainerIds(): string[] {
      const rows = db
        .prepare(
          `SELECT container_id FROM pods WHERE container_id IS NOT NULL AND container_id != ''
           UNION
           SELECT sandbox_id AS container_id FROM managed_sandbox_allocations
           WHERE sandbox_id IS NOT NULL AND sandbox_id != ''
           UNION
           SELECT json_extract(binding, '$.resource.containerId') AS container_id
           FROM task_agent_runs WHERE ended_at IS NULL AND
             CASE WHEN json_valid(binding) THEN
               json_type(binding, '$.resource.containerId') = 'text' AND
               json_extract(binding, '$.resource.containerId') != ''
             ELSE 0 END
           UNION SELECT sandbox_id AS container_id FROM sandbox_wakeup_intents w
           WHERE ended_at IS NULL AND NOT EXISTS (
             SELECT 1 FROM sandbox_recovery_requests r,json_each(r.intent_ids) i
             WHERE r.resource_key=w.resource_key AND r.action='abandon'
               AND r.completed_at IS NOT NULL AND i.value=w.id
           )
           UNION SELECT sandbox_id AS container_id FROM sandbox_recovery_requests
           WHERE action='abandon' AND completed_at IS NULL
           UNION SELECT json_extract(binding,'$.containerId') AS container_id FROM source_adoptions
           UNION SELECT container_id FROM retained_checkpoint_recoveries
           UNION SELECT json_extract(evidence,'$.containerId') FROM retained_coding_facts WHERE kind='candidate'
           UNION SELECT container_id FROM artifact_checks_recoveries
           UNION SELECT json_extract(evidence,'$.containerId') FROM artifact_checks_recovery_events WHERE kind='allocated'
           UNION SELECT s.value FROM operator_disposal_events e,json_each(e.evidence,'$.sandboxIds') s
             WHERE e.kind='azure-selection-v1'`,
        )
        .all() as { container_id: string }[];
      return [
        ...new Set([
          ...rows.map((r) => r.container_id),
          ...(
            db
              .prepare(`SELECT s.container_id FROM source_publication_resources s
            LEFT JOIN source_publication_receipts r ON r.intent_id=s.intent_id
            WHERE r.intent_id IS NULL AND s.container_id IS NOT NULL`)
              .all() as { container_id: string }[]
          ).map((row) => row.container_id),
          ...externalDeliveries.retainedSandboxIds(),
          ...createApprovalSourceRewriteRepository(db).retainedSandboxIds(),
          ...listValidationExecutionResourceIds(db),
          ...createRetainedFinalizationRepository(db).resourceIds(),
        ]),
      ];
    },

    listNonTerminalPodIds(): string[] {
      const rows = db
        .prepare("SELECT id FROM pods WHERE status NOT IN ('complete', 'killed')")
        .all() as { id: string }[];
      return rows.map((r) => r.id);
    },

    assertFailureCloseoutSettled(podId, confined, purpose) {
      createReworkRequestRepository(db).assertIdle(podId);
      if (
        db
          .prepare(`SELECT 1 FROM provider_attempts WHERE pod_id=@podId AND ended_at IS NULL
            AND ordinal IS NOT @providerOrdinal AND NOT @observation
          UNION ALL SELECT 1 FROM task_retry_attempts WHERE pod_id=@podId AND ended_at IS NULL
            AND NOT (stage='worker' AND id IS @runId)
          UNION ALL SELECT 1 FROM isolated_reviewer_runs WHERE pod_id=@podId
            AND (state IN ('preparing','running','uncertain') OR cleanup<>'clean')
          UNION ALL SELECT 1 FROM podsitter_action_audit WHERE pod_id=@podId AND dispatch_state='dispatching'
          UNION ALL SELECT 1 FROM retained_allocation_attempts a
            WHERE a.task_id=(SELECT task_id FROM task_executions WHERE pod_id=@podId)
              AND a.role='container' AND NOT EXISTS (
                SELECT 1 FROM retained_allocation_facts f WHERE f.attempt_id=a.id AND f.kind='owned')`)
          .get({
            podId,
            runId: confined?.id ?? null,
            providerOrdinal: confined?.providerOrdinal ?? null,
            observation: purpose === 'execution-observation' ? 1 : 0,
          })
      )
        throw new AutopodError(
          'An execution or operation has no settled outcome. Inspect Recovery before closing the failure.',
          'FAILURE_CLOSEOUT_BLOCKED',
          409,
        );
    },

    assertRerunSourceAvailable(podId: string): void {
      assertPublicationMutationAllowed(db, podId);
      assertSourceAvailable(db, podId, '');
      createRetainedFinalizationRepository(db).assertAvailable(podId);
      deletionOwnership.assertTaskAvailable(podId);
      createValidationExecutionLedger(db).assertTaskSettled(podId);
      createTaskExecutionLedger(db).assertCanDelete(podId);
    },

    listNonTerminal(): Pod[] {
      const rows = db
        .prepare(
          "SELECT * FROM pods WHERE status NOT IN ('complete', 'killed') ORDER BY created_at DESC",
        )
        .all() as Record<string, unknown>[];
      return rows.map(rowToSession);
    },

    delete: db.transaction((id: string): void => {
      deliveryCleanupHolds.assertPodAvailable(id);
      operatorDisposals.assertAvailable(id);
      createSavedWorkDraftRepository(db).assertAvailable(id);
      createRecoveryForkRepository(db).assertOriginalAvailable(id);
      assertStalledRecoveryAvailable(db, id);
      createRetainedFinalizationRepository(db).assertAvailable(id);
      if (createRetainedCheckpointRepository(db).latest(id))
        checkpointError(
          'Original checkpoint recovery resources/evidence remain retained; deletion and archival are unavailable.',
          'CHECKPOINT_ORIGINAL_RETAINED',
        );
      assertTaskValidationDeletable(db, id);
      sourceAdoptions.assertDeletable(id);
      taskExecutions.assertCanDelete(id);
      externalDeliveries.assertDeletable(id);
      createApprovalSourceRewriteRepository(db).assertDeletable(id);
      sandboxWakeups.assertPodReleasable(id);
      archiveTaskHistory(id);
      // Null out self-referential FKs from other pods before deleting.
      // These were added without ON DELETE SET NULL (SQLite can't ALTER COLUMN),
      // so we nullify them at the application level.
      db.prepare('UPDATE pods SET linked_pod_id = NULL WHERE linked_pod_id = ?').run(id);
      db.prepare('UPDATE pods SET fix_pod_id = NULL WHERE fix_pod_id = ?').run(id);
      db.prepare('UPDATE pods SET depends_on_pod_id = NULL WHERE depends_on_pod_id = ?').run(id);
      // Remove the deleted pod from any dependsOnPodIds arrays.
      db.prepare(
        `UPDATE pods
         SET depends_on_pod_ids = (
           SELECT json_group_array(value) FROM json_each(depends_on_pod_ids)
           WHERE value != ?
         )
         WHERE depends_on_pod_ids IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM json_each(depends_on_pod_ids) WHERE json_each.value = ?
           )`,
      ).run(id, id);
      const result = db.prepare('DELETE FROM pods WHERE id = ?').run(id);
      if (result.changes === 0) throw new PodNotFoundError(id);
    }),

    countByStatusAndProfile(status: PodStatus, profileName: string): number {
      const row = db
        .prepare(
          'SELECT COUNT(*) as count FROM pods WHERE status = @status AND profile_name = @profileName',
        )
        .get({ status, profileName }) as { count: number };
      return row.count;
    },

    getStats(filters?: { profileName?: string }): PodStats {
      const where = filters?.profileName !== undefined ? 'WHERE profile_name = @profileName' : '';
      const params = filters?.profileName !== undefined ? { profileName: filters.profileName } : {};

      const rows = db
        .prepare(`
        SELECT CASE WHEN p.execution_target='sandbox'
          AND p.status NOT IN ('failed','complete','killed')
          AND EXISTS (
            SELECT 1 FROM operator_disposal_events e
            JOIN operator_disposal_intents i ON i.pod_id=e.pod_id AND i.request_key=e.request_key
            WHERE i.pod_id=p.id AND i.generation=p.lifecycle_generation
              AND i.rowid=(SELECT max(latest.rowid) FROM operator_disposal_intents latest WHERE latest.pod_id=p.id)
              AND e.kind=CASE WHEN json_extract(i.request,'$.intent')='azure-sandbox-kill'
                THEN 'azure-sandbox-deletion-verified' ELSE 'sandbox-execution-closed' END
          ) THEN 'execution_closed' ELSE p.status END AS bucket, COUNT(*) AS count
        FROM pods p ${where} GROUP BY bucket
      `)
        .all(params) as { bucket: PodStatus | 'execution_closed'; count: number }[];

      const allStatuses: PodStatus[] = [
        'queued',
        'provisioning',
        'running',
        'awaiting_input',
        'validating',
        'validated',
        'research_ready',
        'failed',
        'review_required',
        'approved',
        'merging',
        'merge_pending',
        'complete',
        'paused',
        'handoff',
        'killing',
        'killed',
      ];
      const byStatus = Object.fromEntries(allStatuses.map((s) => [s, 0])) as Record<
        PodStatus,
        number
      >;

      let total = 0;
      let executionClosed = 0;
      for (const row of rows) {
        if (row.bucket === 'execution_closed') executionClosed = row.count;
        else byStatus[row.bucket] = row.count;
        total += row.count;
      }

      return { total, byStatus, ...(executionClosed ? { executionClosed } : {}) };
    },

    getPodsDependingOn(podId: string): Pod[] {
      // Match either the legacy single column or membership in the new JSON
      // array. Using EXISTS on json_each handles fan-in (multi-parent) rows.
      const rows = db
        .prepare(
          `SELECT * FROM pods
           WHERE depends_on_pod_id = ?
              OR (depends_on_pod_ids IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM json_each(depends_on_pod_ids)
                    WHERE json_each.value = ?
                  ))
           ORDER BY created_at ASC`,
        )
        .all(podId, podId) as Record<string, unknown>[];
      return rows.map(rowToSession);
    },

    getPodsBySeries(seriesId: string): Pod[] {
      const rows = db
        .prepare('SELECT * FROM pods WHERE series_id = ? ORDER BY created_at ASC')
        .all(seriesId) as Record<string, unknown>[];
      return rows.map(rowToSession);
    },

    listTerminalPodsCompletedBefore(cutoffIso: string): Pod[] {
      const rows = db
        .prepare(
          `SELECT * FROM pods
           WHERE status IN ('complete', 'killed', 'failed')
             AND completed_at IS NOT NULL
             AND completed_at <= @cutoffIso
             AND NOT EXISTS (SELECT 1 FROM retained_finalizations f WHERE f.pod_id = pods.id)
             AND NOT EXISTS (SELECT 1 FROM delivery_cleanup_holds h WHERE h.pod_id = pods.id)
           ORDER BY completed_at ASC`,
        )
        .all({ cutoffIso }) as Record<string, unknown>[];
      return rows.map(rowToSession);
    },
  };
}
