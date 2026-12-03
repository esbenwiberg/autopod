import type {
  ExecutionTarget,
  OperatorActor,
  Pod,
  ReadinessApproval,
  ReadinessReview,
  ReadinessStatus,
  ScanFinding,
  ValidationResult,
} from '@autopod/shared';
import type { Logger } from 'pino';
import type { ActionAuditRepository } from '../actions/audit-repository.js';
import type { ContainerManager, PrManager, WorktreeManager } from '../interfaces/index.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import type { ScanRepository } from '../security/scan-repository.js';
import type { MergeQueue } from '../worktrees/merge-queue.js';
import type { createApprovalDeliveryExecution } from './approval-delivery-execution.js';
import type { createApprovalDeliveryPreparation } from './approval-delivery-preparation.js';
import type { createApprovalReadiness, createReadinessRefresh } from './approval-readiness.js';
import type { createCompletionEvents } from './completion-events.js';
import type { createCompletionGuards } from './completion-guards.js';
import type { EscalationRepository } from './escalation-repository.js';
import type { EventBus } from './event-bus.js';
import type { EventRepository } from './event-repository.js';
import type { createFixDelivery } from './fix-delivery.js';
import type { NudgeRepository } from './nudge-repository.js';
import type { PodRepository } from './pod-repository.js';
import type { ProviderAttemptRepository } from './provider-attempt-repository.js';
import type { QualityScoreRepository } from './quality-score-repository.js';
import type { createReadinessService } from './readiness-review.js';
import type { ValidationRepository } from './validation-repository.js';

export interface ApproveSessionOptions {
  /** Recorded validation/question identity inspected by an external operator. */
  expectedTarget?: string;
  /** Explicit human publication of checked retained source; no merge or completion. */
  publishOnly?: boolean;
  squash?: boolean;
  reason?: string;
  automation?: boolean;
  actor?: OperatorActor;
}

export interface ApproveAllSkippedPod {
  podId: string;
  status: ReadinessStatus;
  reason: string;
}

export type ApprovalReadiness = {
  status: ReadinessStatus;
  summary: string;
  scope: ReadinessApproval['scope'];
  seriesId?: string;
  podReview: ReadinessReview;
};

export interface ApprovalControlCalls {
  approveSession(podId: string, options?: ApproveSessionOptions): Promise<void>;
  revalidateSession(
    podId: string,
    options?: { force?: boolean },
  ): Promise<{ newCommits: boolean; result: 'pass' | 'fail' }>;
}

export interface ApprovalConstructionLiveDependencies {
  actionAuditRepo?: ActionAuditRepository;
  eventRepo?: EventRepository;
  providerAttemptRepo?: ProviderAttemptRepository;
}

export interface ReadinessRefreshCaptured {
  readLaunch?: (podId: string) => import('@autopod/shared').EffectiveLaunchConfig | null;
  podRepo: PodRepository;
  validationRepo: ValidationRepository | undefined;
  scanRepo: ScanRepository | undefined;
  escalationRepo: EscalationRepository;
  qualityScoreRepo: QualityScoreRepository | undefined;
  logger: Logger;
}

export interface ApprovalReadinessCaptured {
  assertGuidanceCollected: ReturnType<typeof createCompletionGuards>['assertGuidanceCollected'];
  advisoryRuns: Map<string, Promise<ValidationResult>>;
  readinessService: ReturnType<typeof createReadinessService>;
  emitActivityStatus: ReturnType<typeof createCompletionEvents>['emitActivityStatus'];
  isSinglePrSeriesPod: (pod: Pick<Pod, 'prMode' | 'seriesId'>) => boolean;
  podRepo: PodRepository;
  eventBus: EventBus;
  assertExecutionTerminationVerified: ReturnType<
    typeof createCompletionGuards
  >['assertExecutionTerminationVerified'];
}

export interface ApprovalWorkflowCaptured {
  podRepo: PodRepository;
  assertExecutionTerminationVerified: ReturnType<
    typeof createCompletionGuards
  >['assertExecutionTerminationVerified'];
  resolveApprovalReadiness: ReturnType<typeof createApprovalReadiness>['resolveApprovalReadiness'];
  assertApprovalCurrent: ReturnType<typeof createApprovalReadiness>['assertApprovalCurrent'];
  executionForPod: (pod: Pod) => PodExecutionSettings;
  worktreeManager: WorktreeManager;
  emitActivityError: ReturnType<typeof createCompletionEvents>['emitActivityError'];
  containerManagerFactory: { get(target: ExecutionTarget): ContainerManager };
  logger: Logger;
  prManagerFactory: ((profile: PodExecutionSettings) => PrManager | null) | undefined;
  emitActivityStatus: ReturnType<typeof createCompletionEvents>['emitActivityStatus'];
  failBranchPreservation: (pod: Pod) => never;
  forceWithLeaseAllowances: Set<string>;
  enqueueSession: (podId: string) => void;
  isGoal?: (podId: string) => boolean;
  transition: ReturnType<typeof createCompletionEvents>['transition'];
  persistReadinessApproval: ReturnType<typeof createApprovalReadiness>['persistReadinessApproval'];
  cleanupContainerAfterAdvisorySettles: (
    pod: Pod,
    label: string,
    mode?: 'kill' | 'stop',
    assertReleaseAllowed?: (() => void) | undefined,
  ) => Promise<void>;
  eventBus: EventBus;
  maybeTriggerDependents: (completedPod: Pod) => void;
  resolveGitCredential: (profile: PodExecutionSettings) => Promise<string | undefined>;
  mergeQueue: MergeQueue;
  formatRebaseConflictReason: (baseBranch: string, conflicts: readonly string[]) => string;
  startMergePolling: (podId: string) => void;
  resolvePrBaseBranch: (pod: Pod, profile: PodExecutionSettings) => string;
  ensurePrBaseBranchOnOrigin: (
    pod: Pod,
    profile: PodExecutionSettings,
    baseBranch: string,
    callerLabel: string,
  ) => Promise<void>;
  getLatestPushFindings: (podId: string) => ScanFinding[];
  runPushCheckpointScan(pod: Pod, profile: PodExecutionSettings): Promise<void>;
  handleDeletionGuardError: (podId: string, err: unknown) => boolean;
}

export interface ApprovalControlsCaptured {
  podRepo: PodRepository;
  worktreeManager: WorktreeManager;
  executionForPod: (pod: Pod) => PodExecutionSettings;
  resolveApprovalReadiness: ReturnType<typeof createApprovalReadiness>['resolveApprovalReadiness'];
  logger: Logger;
  nudgeRepo: NudgeRepository;
  validationRepo: ValidationRepository | undefined;
  emitActivityStatus: ReturnType<typeof createCompletionEvents>['emitActivityStatus'];
  escalationRepo: EscalationRepository;
  transition: ReturnType<typeof createCompletionEvents>['transition'];
  maybeTriggerDependents: (completedPod: Pod) => void;
  refreshReadiness: ReturnType<typeof createReadinessRefresh>['refreshReadiness'];
}

export type ApprovalDeliveryPreparationCaptured = Pick<
  ApprovalWorkflowCaptured,
  | 'podRepo'
  | 'assertApprovalCurrent'
  | 'executionForPod'
  | 'worktreeManager'
  | 'emitActivityError'
  | 'containerManagerFactory'
  | 'logger'
  | 'prManagerFactory'
  | 'emitActivityStatus'
  | 'failBranchPreservation'
  | 'forceWithLeaseAllowances'
  | 'transition'
  | 'persistReadinessApproval'
  | 'cleanupContainerAfterAdvisorySettles'
  | 'eventBus'
  | 'maybeTriggerDependents'
  | 'resolveGitCredential'
>;

export type ApprovalDeliveryExecutionCaptured = Pick<
  ApprovalWorkflowCaptured,
  | 'podRepo'
  | 'assertApprovalCurrent'
  | 'executionForPod'
  | 'worktreeManager'
  | 'emitActivityError'
  | 'logger'
  | 'prManagerFactory'
  | 'emitActivityStatus'
  | 'forceWithLeaseAllowances'
  | 'transition'
  | 'resolveGitCredential'
  | 'mergeQueue'
  | 'formatRebaseConflictReason'
  | 'enqueueSession'
  | 'isGoal'
  | 'startMergePolling'
  | 'resolvePrBaseBranch'
  | 'ensurePrBaseBranchOnOrigin'
  | 'getLatestPushFindings'
  | 'handleDeletionGuardError'
  | 'eventBus'
  | 'maybeTriggerDependents'
>;

export type ApprovalEntryCaptured = Pick<
  ApprovalWorkflowCaptured,
  | 'podRepo'
  | 'assertExecutionTerminationVerified'
  | 'executionForPod'
  | 'worktreeManager'
  | 'resolveGitCredential'
  | 'resolveApprovalReadiness'
  | 'assertApprovalCurrent'
  | 'logger'
  | 'emitActivityStatus'
  | 'transition'
  | 'persistReadinessApproval'
  | 'cleanupContainerAfterAdvisorySettles'
  | 'eventBus'
  | 'maybeTriggerDependents'
  | 'runPushCheckpointScan'
> & {
  completeFixPodAfterPush?: ReturnType<typeof createFixDelivery>['completeFixPodAfterPush'];
  prepareApprovalDelivery: ReturnType<
    typeof createApprovalDeliveryPreparation
  >['prepareApprovalDelivery'];
  executeApprovalDelivery: ReturnType<
    typeof createApprovalDeliveryExecution
  >['executeApprovalDelivery'];
};
