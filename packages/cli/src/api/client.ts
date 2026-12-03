import type {
  AgentEvent,
  AzureSandboxKillPreview,
  BudgetContinuationResponse,
  CompactPod,
  ConfigurationEntity,
  ConfigurationKind,
  CreatePodRequest,
  CreateScheduledJobRequest,
  CreateScheduledJobTemplateRequest,
  DaemonHealthSummary,
  DiffResponse,
  DispatchPreflightEvidence,
  DispatchPreview,
  EffectiveLaunchConfig,
  ExecutionCapabilities,
  ExecutionProvenance,
  IssueWatcherBinding,
  IssueWatcherBindingPayload,
  LaunchRequest,
  ModelProvider,
  OperatorDisposalReceipt,
  OperatorDisposalRequest,
  PimDiscovery,
  Pod,
  PodCostBreakdownResponse,
  PodGoal,
  PodStatus,
  PodsitterActivation,
  PodsitterBudgets,
  PodsitterConfiguration,
  PodsitterDecisionRecord,
  PodsitterDecisionTarget,
  PodsitterProviderState,
  Profile,
  ProfileEditorPayload,
  ProviderAccountProvider,
  ProviderCredentials,
  ProviderFailoverPolicy,
  PublicProfile,
  PublicProviderAccount,
  PublicProviderCatalog,
  ReadinessStatus,
  RepairContinuationPreviewQueryV1,
  RepairContinuationRequestV1,
  RetainedCleanupRequest,
  RetainedFinalizationReceipt,
  RetainedFinalizationRequest,
  RetainedFinalizationView,
  RetainedNetworkReleasePlan,
  RetainedNetworkReleaseReport,
  ReviewerBudgetRevision,
  ReviewerBudgetRevisionRequest,
  ReviewerBudgetView,
  ReworkEligibility,
  ReworkRequestInput,
  ReworkRequestReceipt,
  ScanDecisionPage,
  ScanFindingPage,
  ScanRepairDispatch,
  ScanReportDetail,
  ScanReportPage,
  ScanReportView,
  ScanTriageDecision,
  ScanTriageRequest,
  ScheduledJob,
  ScheduledJobTemplate,
  ScheduledScanReport,
  SourceAdoptionList,
  SourceAdoptionRequest,
  SourceAdoptionState,
  TaskExecutionSummary,
  TaskRetryAuthorization,
  TaskRetryStage,
  TaskRetryState,
  UpdateFromBaseResponse,
  UpdateScheduledJobRequest,
  UpdateScheduledJobTemplateRequest,
  ValidationOperationDiagnostic,
  ValidationResult,
  WatchedIssue,
} from '@autopod/shared';
import {
  AuthError,
  AutopodError,
  InvalidStateTransitionError,
  PodNotFoundError,
  ProfileNotFoundError,
  repairContinuationPreviewQueryV1Schema,
  repairContinuationRequestV1Schema,
  retainedCleanupRequestIdSchema,
  retainedCleanupRequestSchema,
  ValidationError,
  validationHeldStopRequestSchema,
} from '@autopod/shared';
import { heldDockerViewSchema } from './validation-held-docker.js';

export type CreateSeriesRequest = import('@autopod/shared').SeriesLaunchRequest;

export interface SeriesResponse {
  seriesId: string;
  seriesName: string;
  pods: Pod[];
  tokenUsageSummary: {
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
    unclassifiedTokens?: number;
    totalTokens?: number;
  };
  statusCounts: Record<string, number>;
}

/** Daemon-owned isolated reviewer run; mirrors the daemon's ReviewerRunRecord. */
export interface ReviewerRun {
  id: string;
  podId: string;
  executionTarget: 'local' | 'sandbox';
  containerId: string | null;
  runtime: string;
  model: string;
  state: 'preparing' | 'running' | 'completed' | 'failed' | 'uncertain';
  cleanup: 'pending' | 'clean' | 'uncertain';
  failureKind: string | null;
  allocationAttempted?: boolean | null;
  bridgeCreateState?: 'not_started' | 'outstanding' | 'returned' | 'refused' | null;
  operationDiagnostic?: ValidationOperationDiagnostic | null;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
  updatedAt: string;
  reconciledAt: string | null;
  reconciledBy: string | null;
  reconciliationNote: string | null;
  usageBasis: 'operator-reported' | 'unknown-accepted' | null;
  reviewerBudgetRevisionId?: number | null;
  requiresReconciliation: boolean;
}

/** Receipt of the pod owner's decision to count failed-attempt usage as unmeasured. */
export interface UnmeasuredUsageAcceptanceResponse {
  receipt: {
    id: string;
    podId: string;
    providerAttemptOrdinal: number;
    taskId: string;
    acceptedBy: string;
    authorizationBasis: 'pod_owner';
    reason: string;
    priorAccuracy: string;
    recordedInputTokens: number;
    recordedOutputTokens: number;
    recordedCostUsd: number;
    acceptedAt: string;
  };
  continuation: 'queued' | 'not_applicable' | 'unavailable';
  message?: string;
}

export interface FirewallDenial {
  eventId: number;
  timestamp: string;
  sni: string;
  src: string;
}

export interface ApproveAllValidatedResponse {
  approved: string[];
  skipped?: Array<{
    podId: string;
    status: ReadinessStatus;
    reason: string;
  }>;
}

export interface PodsitterStatusResponse {
  configuration: PodsitterConfiguration | null;
  activation: {
    active: boolean;
    windowId: string | null;
    windowStartedAt: string | null;
    windowEndsAt: string | null;
    reason: 'active' | 'disabled' | 'expired' | 'outside_window';
  } | null;
  provider: PodsitterProviderState | null;
  queueCount: number;
}

export interface UpdatePodsitterConfigurationRequest {
  enabled: boolean;
  activation: PodsitterActivation;
  authorizedUntil: string | null;
  profileScope: string[] | null;
  decisionTarget: PodsitterDecisionTarget | null;
  budgets: PodsitterBudgets;
}

import { fetch, request as sendHttp } from 'undici';
import { repairInspection, repairOperation, repairPreview } from './repair-continuation.js';
import {
  cleanupInspection,
  cleanupPodPath,
  cleanupReceipt,
  cleanupSubmission,
} from './retained-cleanup.js';

export class DaemonUnreachableError extends AutopodError {
  constructor(url: string) {
    super(`Cannot reach daemon at ${url}`, 'DAEMON_UNREACHABLE', 503);
    this.name = 'DaemonUnreachableError';
  }
}

interface ClientConfig {
  baseUrl: string;
  getToken: () => Promise<string>;
}

export interface TokenTelemetryRepairReport {
  mode: 'dry-run' | 'apply';
  startedAt: string;
  completedAt: string;
  repairedPods: number;
  partialPods: number;
  skippedPods: number;
  entries: Array<{
    podId: string;
    status: 'repaired' | 'partial' | 'skipped';
    reason: string;
    corrections: number;
    originalInputTokens: number;
    originalOutputTokens: number;
    originalCostUsd: number;
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
  }>;
}

export class AutopodClient {
  async operatorRun(op: 'start' | 'status' | 'cancel' | 'cleanup', slot: string): Promise<unknown> {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(slot)) throw new Error('Invalid orchestration slot');
    return this.request(
      op === 'status' ? 'GET' : 'POST',
      `/orchestration/runs/${slot}/${op}`,
      undefined,
      false,
      'error',
    );
  }

  async listDeployments(): Promise<unknown[]> {
    return this.request('GET', '/deployments');
  }
  async reconcileDeployment(
    runId: string,
    digest: string,
    externalOutcome: 'deployed' | 'not-deployed',
    note: string,
  ): Promise<unknown> {
    return this.request('POST', `/deployments/${encodeURIComponent(runId)}/reconcile`, {
      digest,
      externalOutcome,
      note,
    });
  }
  async requestDeployment(
    podId: string,
    request: import('@autopod/shared').DeploymentRequest,
  ): Promise<unknown> {
    return this.request('POST', `/pods/${encodeURIComponent(podId)}/deployments`, request);
  }
  async getDeployment(runId: string, review = false): Promise<unknown> {
    return this.request(
      'GET',
      `/deployments/${encodeURIComponent(runId)}${review ? '/review' : ''}`,
    );
  }
  async decideDeployment(
    runId: string,
    digest: string,
    decision: 'approve' | 'deny',
  ): Promise<unknown> {
    return this.request('POST', `/deployments/${encodeURIComponent(runId)}/decision`, {
      digest,
      decision,
    });
  }
  async getPodLaunchConfiguration(id: string): Promise<EffectiveLaunchConfig> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/configuration`);
  }
  private baseUrl: string;
  private getToken: () => Promise<string>;

  constructor(config: ClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.getToken = config.getToken;
  }

  // Sessions
  async getGoal(podId: string): Promise<PodGoal> {
    return this.request('GET', `/pods/${encodeURIComponent(podId)}/goal`);
  }

  async controlGoal(
    podId: string,
    revision: number,
    intent: 'pause' | 'resume' | 'cancel',
  ): Promise<PodGoal> {
    return this.request('POST', `/pods/${encodeURIComponent(podId)}/goal/control`, {
      revision,
      intent,
    });
  }

  async createInputBundle(
    request: import('@autopod/shared').CreateInputBundleRequest,
  ): Promise<import('@autopod/shared').InputBundleResponse> {
    return this.request('POST', '/input-bundles', request);
  }
  async uploadInputFile(id: string, index: number, bytes: Buffer): Promise<void> {
    return this.request('PUT', `/input-bundles/${encodeURIComponent(id)}/files/${index}`, bytes);
  }
  async sealInputBundle(id: string): Promise<import('@autopod/shared').InputBundleResponse> {
    return this.request('POST', `/input-bundles/${encodeURIComponent(id)}/seal`);
  }

  async getConfigurationCapabilities(): Promise<{ execution: ExecutionCapabilities[] }> {
    return this.request('GET', '/configuration/capabilities');
  }

  async resolveLaunch(request: LaunchRequest): Promise<EffectiveLaunchConfig> {
    return this.request('POST', '/launch/resolve', request);
  }

  /** Read-only equivalent-work check. `null` when the daemon lacks or disables the check. */
  async previewDispatch(request: LaunchRequest): Promise<DispatchPreview | null> {
    try {
      return await this.request('POST', '/launch/dispatch-preview', request);
    } catch (error) {
      if (
        error instanceof AutopodError &&
        (error.statusCode === 404 ||
          (error.statusCode === 503 && error.code === 'DISPATCH_PREVIEW_UNAVAILABLE'))
      )
        return null;
      throw error;
    }
  }

  async launchPod(request: LaunchRequest): Promise<Pod> {
    return this.request('POST', '/pods', request);
  }

  async listWatcherBindings(): Promise<IssueWatcherBinding[]> {
    return this.request('GET', '/configuration/watchers');
  }
  async writeWatcherBinding(input: {
    id?: string;
    expectedRevision?: number;
    payload: IssueWatcherBindingPayload;
  }): Promise<IssueWatcherBinding> {
    return this.request('POST', '/configuration/watchers', input);
  }
  async listRegistryCredentials(): Promise<
    Array<{ id: string; revision: number; name: string; revoked: boolean }>
  > {
    return this.request('GET', '/configuration/credentials');
  }

  async saveRegistryCredential(id: string | null, body: unknown): Promise<unknown> {
    return this.request(
      id ? 'PUT' : 'POST',
      `/configuration/credentials${id ? `/${encodeURIComponent(id)}` : ''}`,
      body,
    );
  }

  async testPackageFeed(id: string, expectedRevision: number): Promise<unknown> {
    return this.request('POST', `/configuration/package-feeds/${encodeURIComponent(id)}/test`, {
      expectedRevision,
    });
  }

  async listConfigurations<K extends ConfigurationKind>(
    kind: K,
  ): Promise<ConfigurationEntity<K>[]> {
    return this.request('GET', configurationPath(kind));
  }

  async getConfiguration<K extends ConfigurationKind>(
    kind: K,
    id: string,
  ): Promise<ConfigurationEntity<K>> {
    return this.request('GET', `${configurationPath(kind)}/${encodeURIComponent(id)}`);
  }

  async writeConfiguration(
    kind: ConfigurationKind,
    input: { id?: string; name: string; payload: unknown; expectedRevision?: number },
  ): Promise<ConfigurationEntity> {
    if (input.expectedRevision !== undefined && !input.id)
      throw new Error('Updating configuration requires its ID.');
    return this.request(
      input.expectedRevision === undefined ? 'POST' : 'PUT',
      `${configurationPath(kind)}${input.expectedRevision === undefined ? '' : `/${encodeURIComponent(input.id ?? '')}`}`,
      input,
    );
  }

  async archiveConfiguration(
    kind: ConfigurationKind,
    id: string,
    expectedRevision: number,
  ): Promise<void> {
    return this.request('DELETE', `${configurationPath(kind)}/${encodeURIComponent(id)}`, {
      expectedRevision,
    });
  }

  async pimEligibility(): Promise<PimDiscovery> {
    return this.request('GET', '/pim/eligibility');
  }

  async createSession(req: CreatePodRequest): Promise<Pod> {
    return this.request<Pod>('POST', '/pods', req);
  }

  // Series
  async createSeries(req: CreateSeriesRequest): Promise<SeriesResponse> {
    return this.request<SeriesResponse>('POST', '/pods/series', req);
  }

  async getSeries(seriesId: string): Promise<SeriesResponse> {
    return this.request<SeriesResponse>('GET', `/pods/series/${seriesId}`);
  }

  async listSessions(filters?: {
    status?: string;
    profile?: string;
    limit?: number;
    since?: string;
    compact?: false;
    archive?: 'exclude' | 'include' | 'only';
  }): Promise<Pod[]>;
  async listSessions(filters: {
    status?: string;
    profile?: string;
    limit?: number;
    since?: string;
    compact: true;
    archive?: 'exclude' | 'include' | 'only';
  }): Promise<CompactPod[]>;
  async listSessions(filters?: {
    status?: string;
    profile?: string;
    limit?: number;
    since?: string;
    compact?: boolean;
    archive?: 'exclude' | 'include' | 'only';
  }): Promise<Pod[] | CompactPod[]> {
    const params = new URLSearchParams();
    if (filters?.status) params.set('status', filters.status);
    if (filters?.profile) params.set('profile', filters.profile);
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));
    if (filters?.since) params.set('since', filters.since);
    if (filters?.compact) params.set('compact', 'true');
    if (filters?.archive) params.set('archive', filters.archive);
    const qs = params.toString();
    return this.request<Pod[] | CompactPod[]>('GET', `/pods${qs ? `?${qs}` : ''}`);
  }

  async getSessionStats(filters?: {
    profile?: string;
  }): Promise<{ total: number; byStatus: Record<string, number>; executionClosed?: number }> {
    const params = new URLSearchParams();
    if (filters?.profile) params.set('profile', filters.profile);
    const qs = params.toString();
    return this.request('GET', `/pods/stats${qs ? `?${qs}` : ''}`);
  }

  async getFindingsReceipts(id: string): Promise<NonNullable<Pod['researchFindings']>[]> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/findings-receipts`);
  }
  async getFindingsFile(
    id: string,
    generation: number,
    cycle: number,
    evidenceHash: string,
    filePath: string,
  ): Promise<{ content: string; encoding: 'base64' }> {
    const query = new URLSearchParams({ evidenceHash, path: filePath });
    return this.request(
      'GET',
      `/pods/${encodeURIComponent(id)}/findings-receipts/${generation}/${cycle}/content?${query}`,
    );
  }
  async acceptFindings(
    id: string,
    evidence: { expectedGeneration: number; expectedCycle: number; expectedEvidenceHash: string },
  ): Promise<Pod['researchFindings']> {
    return this.request('POST', `/pods/${encodeURIComponent(id)}/accept-findings`, evidence);
  }

  async getSession(id: string): Promise<Pod> {
    return this.request<Pod>('GET', `/pods/${id}`);
  }

  inspectSavedWorkDraft(id: string): Promise<import('@autopod/shared').SavedWorkDraftPreview> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/saved-work-draft`);
  }
  cancelSavedWorkDraftPreparation(
    id: string,
    input: import('@autopod/shared').SavedWorkDraftPrepare,
  ): Promise<import('@autopod/shared').SavedWorkDraftPreparationCancellation> {
    return this.request(
      'POST',
      `/pods/${encodeURIComponent(id)}/saved-work-draft/cancel-preparation`,
      input,
    );
  }
  cancelSavedWorkDraft(
    id: string,
    input: import('@autopod/shared').SavedWorkDraftCancel,
  ): Promise<import('@autopod/shared').SavedWorkDraftOperation> {
    return this.request('POST', `/pods/${encodeURIComponent(id)}/saved-work-draft/cancel`, input);
  }
  observeSavedWorkDraft(
    id: string,
    requestId: string,
  ): Promise<import('@autopod/shared').SavedWorkDraftOperation> {
    return this.request(
      'GET',
      `/pods/${encodeURIComponent(id)}/saved-work-draft/${encodeURIComponent(requestId)}`,
    );
  }
  prepareSavedWorkDraft(
    id: string,
    input: import('@autopod/shared').SavedWorkDraftPrepare,
  ): Promise<import('@autopod/shared').SavedWorkDraftOperation> {
    return this.request('POST', `/pods/${encodeURIComponent(id)}/saved-work-draft/prepare`, input);
  }
  confirmSavedWorkDraft(
    id: string,
    input: import('@autopod/shared').SavedWorkDraftConfirm,
  ): Promise<import('@autopod/shared').SavedWorkDraftOperation> {
    return this.request('POST', `/pods/${encodeURIComponent(id)}/saved-work-draft/confirm`, input);
  }

  async unarchivePod(id: string): Promise<{ fleetArchivedAt: null; retainedResources: true }> {
    return this.request('DELETE', `/pods/${encodeURIComponent(id)}/archive`);
  }

  async getPodDiff(id: string): Promise<DiffResponse> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/diff`);
  }

  async getPodCost(id: string): Promise<PodCostBreakdownResponse> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/cost`);
  }

  async raiseTaskBudget(
    id: string,
    tokenBudget: number | null,
    expectedBudget: number | null,
  ): Promise<TaskExecutionSummary> {
    return this.request('POST', `/pods/${id}/budget`, { tokenBudget, expectedBudget });
  }

  async inspectReviewerBudget(id: string): Promise<ReviewerBudgetView> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/reviewer-budget`);
  }

  async reviseReviewerBudget(
    id: string,
    input: ReviewerBudgetRevisionRequest,
  ): Promise<ReviewerBudgetRevision> {
    return this.request('POST', `/pods/${encodeURIComponent(id)}/reviewer-budget`, input);
  }

  async listReviewerRuns(id: string): Promise<ReviewerRun[]> {
    return this.request('GET', `/pods/${id}/reviewer-runs`);
  }

  async reconcileReviewerRun(
    id: string,
    runId: string,
    body: { note: string; inputTokens?: number; outputTokens?: number },
  ): Promise<ReviewerRun> {
    return this.request(
      'POST',
      `/pods/${id}/reviewer-runs/${encodeURIComponent(runId)}/reconcile`,
      body,
    );
  }

  async getTaskExecution(id: string): Promise<TaskExecutionSummary> {
    return this.request('GET', `/pods/${id}/task-execution`);
  }

  async getExecutionProvenance(id: string): Promise<{ latest: ExecutionProvenance | null }> {
    return this.request('GET', `/pods/${id}/execution-provenance?schemaVersion=2`);
  }

  async getRerunTemplate(id: string): Promise<LaunchRequest> {
    return this.request('GET', `/pods/${id}/rerun-template`);
  }

  async getDispatchPreflight(id: string): Promise<{ latest: DispatchPreflightEvidence | null }> {
    return this.request('GET', `/pods/${id}/dispatch-preflight`);
  }

  async getRetryState(id: string, stage: TaskRetryStage = 'validation'): Promise<TaskRetryState> {
    return this.request(
      'GET',
      `/pods/${id}/retry-state${stage === 'validation' ? '' : `?stage=${stage}`}`,
    );
  }
  async authorizeRetry(
    id: string,
    requestKey: string,
    reason: string,
    stage: TaskRetryStage = 'validation',
    expectedFailureOrRepair?: string | import('@autopod/shared').RewriteRepairRetryTarget,
  ): Promise<TaskRetryAuthorization> {
    const expectedFailureId =
      typeof expectedFailureOrRepair === 'string' ? expectedFailureOrRepair : undefined;
    const rewriteRepair =
      typeof expectedFailureOrRepair === 'object' ? expectedFailureOrRepair : undefined;
    if (rewriteRepair && stage !== 'validation')
      throw new Error('Rewrite repair retry targets require validation stage');
    const grant = await this.request<TaskRetryAuthorization>(
      'POST',
      `/pods/${id}/retry-authorizations${rewriteRepair ? '/rewrite-repair' : ''}`,
      {
        requestKey,
        reason,
        ...(stage === 'validation' ? {} : { stage }),
        ...(expectedFailureId === undefined ? {} : { expectedFailureId }),
        ...(rewriteRepair ? { rewriteRepair } : {}),
      },
    );
    if (
      rewriteRepair &&
      (grant.stage !== 'validation' ||
        grant.rewriteRepair?.recoveryId !== rewriteRepair.recoveryId ||
        grant.rewriteRepair?.candidateHead !== rewriteRepair.candidateHead ||
        grant.rewriteRepair?.candidateTree !== rewriteRepair.candidateTree)
    )
      throw new Error(
        'Server did not confirm the exact rewrite repair retry target; inspect status, never retry without the target',
      );
    return grant;
  }
  async getSourceAdoptions(id: string): Promise<SourceAdoptionList> {
    return this.request<SourceAdoptionList>('GET', `/pods/${id}/source-adoptions`);
  }
  async adoptSource(id: string, input: SourceAdoptionRequest): Promise<SourceAdoptionState> {
    return this.request<SourceAdoptionState>('POST', `/pods/${id}/source-adoptions`, input);
  }

  async getTerminationReconciliations(
    id: string,
  ): Promise<import('@autopod/shared').TerminationReconciliationState> {
    return this.request('GET', `/pods/${id}/termination-reconciliations`);
  }

  async reconcileTermination(
    id: string,
    runId: string,
    reason: string,
  ): Promise<import('@autopod/shared').TerminationReconciliationReceipt> {
    return this.request('POST', `/pods/${id}/termination-reconciliations`, { runId, reason });
  }

  async getValidationExecutionRecovery(
    id: string,
  ): Promise<import('@autopod/shared').ValidationExecutionRecoveryState> {
    return this.request('GET', `/pods/${id}/validation-execution-recovery`);
  }
  async reconcileValidationExecution(
    id: string,
    input: import('@autopod/shared').ValidationExecutionRecoveryRequest,
  ): Promise<import('@autopod/shared').ValidationExecutionRecoveryState> {
    return this.request('POST', `/pods/${id}/validation-execution-recovery`, input);
  }
  async inspectSavedHostChecks(id: string, sequence: number): Promise<unknown> {
    return this.request(
      'GET',
      `/pods/${encodeURIComponent(id)}/saved-host-checks?sequence=${sequence}`,
    );
  }
  async observeSavedHostChecks(id: string, requestId: string): Promise<unknown> {
    return this.request(
      'GET',
      `/pods/${encodeURIComponent(id)}/saved-host-checks/${encodeURIComponent(requestId)}`,
    );
  }
  async selectSavedHostChecks(
    id: string,
    input: import('@autopod/shared').SavedHostChecksRequest,
  ): Promise<unknown> {
    return this.request(
      'POST',
      `/pods/${encodeURIComponent(id)}/saved-host-checks`,
      { ...input },
      false,
    );
  }
  async getCheckpointRecoveries(id: string): Promise<unknown> {
    return this.request('GET', `/pods/${id}/checkpoint-recovery`);
  }
  async recoverCheckpoint(
    id: string,
    input: import('@autopod/shared').CheckpointRecoveryRequest,
  ): Promise<unknown> {
    return this.request('POST', `/pods/${id}/checkpoint-recovery`, input);
  }
  async inspectRetainedFinalization(id: string): Promise<RetainedFinalizationView> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/retained-finalization`);
  }

  async finalizeRetained(
    id: string,
    input: RetainedFinalizationRequest,
  ): Promise<RetainedFinalizationReceipt> {
    // Snapshot the exact selection before authentication awaits. Replay is manual, even on 401.
    const saved = { ...input };
    const receipt = await this.request<RetainedFinalizationReceipt | null>(
      'POST',
      `/pods/${encodeURIComponent(id)}/retained-finalization`,
      saved,
      false,
    );
    if (
      !receipt ||
      receipt.podId !== id ||
      !['pending', 'finalized'].includes(receipt.state) ||
      receipt.resourcesRetained !== true ||
      typeof receipt.message !== 'string' ||
      (Object.keys(saved) as Array<keyof RetainedFinalizationRequest>).some(
        (key) => receipt.request?.[key] !== saved[key],
      ) ||
      (receipt.state === 'finalized' &&
        (!receipt.finalizedAt || !Number.isFinite(Date.parse(receipt.finalizedAt))))
    )
      throw new Error(
        'Unconfirmed finalization response; preserve the original request and inspect before reconciling. No terminal outcome is inferred.',
      );
    return receipt;
  }

  async inspectRepairContinuation(id: string) {
    return repairInspection(
      await this.request('GET', `/pods/${encodeURIComponent(id)}/repair-continuation-v1`),
      id,
    );
  }
  async previewRepairContinuation(id: string, input: RepairContinuationPreviewQueryV1) {
    const query = repairContinuationPreviewQueryV1Schema.parse(input);
    const search = new URLSearchParams(query).toString();
    return repairPreview(
      await this.request(
        'GET',
        `/pods/${encodeURIComponent(id)}/repair-continuation-v1/preview?${search}`,
      ),
      id,
      query,
    );
  }
  async authorizeRepairContinuation(id: string, input: RepairContinuationRequestV1) {
    const request = repairContinuationRequestV1Schema.parse(input);
    return repairOperation(
      await this.request('POST', `/pods/${encodeURIComponent(id)}/repair-continuation-v1`, request),
      id,
      request.id,
      request,
    );
  }
  async observeRepairContinuation(id: string, requestId: string) {
    repairContinuationRequestV1Schema.shape.id.parse(requestId);
    return repairOperation(
      await this.request(
        'GET',
        `/pods/${encodeURIComponent(id)}/repair-continuation-v1/requests/${encodeURIComponent(requestId)}`,
      ),
      id,
      requestId,
    );
  }

  async previewRetainedExecution(
    id: string,
    profileId: string,
    buildOnlyEnvironmentKeys?: string[],
  ): Promise<unknown> {
    return this.request(
      'GET',
      `/pods/${id}/retained-continuation/execution?profileId=${encodeURIComponent(profileId)}${buildOnlyEnvironmentKeys ? `&buildOnlyEnvironmentKeys=${encodeURIComponent(buildOnlyEnvironmentKeys.join(','))}` : ''}`,
    );
  }
  async getRewriteAbandonment(id: string): Promise<unknown> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/approval-rewrite-abandonment`);
  }
  async abandonRewrite(
    id: string,
    input: import('@autopod/shared').ApprovalRewriteAbandonmentRequest,
  ): Promise<unknown> {
    return this.request(
      'POST',
      `/pods/${encodeURIComponent(id)}/approval-rewrite-abandonment`,
      input,
    );
  }
  async getRewriteRepairs(id: string): Promise<unknown> {
    return this.request('GET', `/pods/${id}/approval-rewrite-repair`);
  }
  async prepareRewriteRepair(
    id: string,
    input: import('@autopod/shared').ApprovalRewriteRepairRequest,
  ): Promise<unknown> {
    return this.request('POST', `/pods/${id}/approval-rewrite-repair`, input);
  }
  async checkRewriteRepair(
    id: string,
    recoveryId: string,
    input: import('@autopod/shared').ApprovalRewriteRepairCheckRequest,
  ): Promise<unknown> {
    return this.request('POST', `/pods/${id}/approval-rewrite-repair/${recoveryId}/check`, input);
  }
  async recoverInfrastructure(
    id: string,
    input: import('@autopod/shared').InfrastructureRecoveryRequest,
    reconcile = false,
  ): Promise<unknown> {
    return this.request(
      'POST',
      `/pods/${id}/infrastructure-recovery${reconcile ? '/reconcile' : ''}`,
      input,
    );
  }
  async inspectArtifactChecksRecovery(id: string): Promise<unknown> {
    return this.request('GET', `/pods/${id}/artifact-checks-recovery`);
  }
  async recoverArtifactChecks(
    id: string,
    input: import('@autopod/shared').ArtifactChecksRecoveryRequest,
    reconcile = false,
  ): Promise<unknown> {
    return this.request(
      'POST',
      `/pods/${id}/artifact-checks-recovery${reconcile ? '/reconcile' : ''}`,
      input,
    );
  }
  async continueRetained(
    id: string,
    input: import('@autopod/shared').RetainedContinuationRequest,
  ): Promise<unknown> {
    return this.request('POST', `/pods/${id}/retained-continuation`, input);
  }
  async checkRetainedCandidate(
    id: string,
    recoveryId: string,
    input: import('@autopod/shared').RetainedContinuationCheckRequest,
  ): Promise<unknown> {
    return this.request(
      'POST',
      `/pods/${id}/retained-continuation/${recoveryId}/${input.testBudget ? 'check-budgeted' : 'check'}`,
      input,
    );
  }
  async authorizeValidationRecoveryBudget(
    id: string,
    input: import('@autopod/shared').ValidationExecutionRecoveryRequest & {
      testTimeoutSeconds: number;
    },
  ): Promise<unknown> {
    return this.request('POST', `/pods/${id}/validation-recovery-budget`, input);
  }
  async getOperatorTarget(id: string): Promise<import('@autopod/shared').OperatorTarget> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/operator-target-v1`);
  }

  async guardedOperatorAction(
    id: string,
    input: import('@autopod/shared').GuardedOperatorAction,
  ): Promise<{ ok: boolean; action: string; expectedTarget: string }> {
    // Never fall back to a legacy endpoint: older daemons must refuse.
    return this.request('POST', `/pods/${encodeURIComponent(id)}/operator-action-v1`, input);
  }

  async resumePod(id: string): Promise<{ ok: boolean; action: string }> {
    return this.request('POST', `/pods/${id}/resume`);
  }

  async getPodFile(
    id: string,
    filePath: string,
  ): Promise<{
    path: string;
    content: string;
    size: number;
    encoding?: 'base64';
  }> {
    return this.request(
      'GET',
      `/pods/${encodeURIComponent(id)}/files/content?path=${encodeURIComponent(filePath)}`,
    );
  }

  async getPartialResearch(id: string): Promise<import('@autopod/shared').PartialResearchReport> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/files/partial-research`);
  }

  async listPodFiles(
    id: string,
  ): Promise<{ files: Array<{ path: string; size: number; modified: number }> }> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/files`);
  }

  /** A reply to a budget-paused pod approves one extension; validation continues in the background. */
  async sendMessage(
    id: string,
    message: string,
  ): Promise<{ ok: boolean; action?: 'continue-budget'; validation?: 'started' } | undefined> {
    return this.request('POST', `/pods/${id}/message`, { message });
  }

  /** Approve one soft token-budget extension for a budget-paused pod. */
  async continueBudget(id: string): Promise<BudgetContinuationResponse> {
    return this.request('POST', `/pods/${id}/continue-budget`);
  }

  async getValidations(
    id: string,
  ): Promise<Array<{ id: string; attempt: number; result: ValidationResult; createdAt: string }>> {
    return this.request('GET', `/pods/${id}/validations`);
  }

  async getReworkEligibility(id: string): Promise<ReworkEligibility> {
    return this.request('GET', `/pods/${id}/rework-v1/eligibility`);
  }
  async requestRework(id: string, input: ReworkRequestInput): Promise<ReworkRequestReceipt> {
    return this.request('POST', `/pods/${id}/rework-v1`, input);
  }
  async getReworkRequest(id: string, requestKey: string): Promise<ReworkRequestReceipt> {
    return this.request('GET', `/pods/${id}/rework-v1/requests/${encodeURIComponent(requestKey)}`);
  }
  async triggerValidation(id: string): Promise<void> {
    await this.request<void>('POST', `/pods/${id}/validate`);
  }

  async revalidatePod(id: string): Promise<void> {
    await this.request('POST', `/pods/${id}/revalidate`);
  }

  async publishSessionPr(id: string, reason: string): Promise<void> {
    // Never fall back to /approve: old daemons must refuse rather than merge.
    try {
      await this.request<void>('POST', `/pods/${encodeURIComponent(id)}/publish-pr`, { reason });
    } catch (error) {
      if (error instanceof AutopodError && error.statusCode === 404)
        throw new AutopodError(
          'PR-only publication is unavailable for this pod or daemon. Verify the pod and deployed support; no merge was requested.',
          'PR_PUBLICATION_UNAVAILABLE',
          404,
        );
      throw error;
    }
  }

  async approveSession(id: string, opts?: { squash?: boolean; reason?: string }): Promise<void> {
    await this.request<void>('POST', `/pods/${id}/approve`, opts);
  }

  async rejectSession(id: string, feedback: string): Promise<void> {
    await this.request<void>('POST', `/pods/${id}/reject`, { feedback });
  }

  async pauseSession(id: string): Promise<void> {
    await this.request<void>('POST', `/pods/${id}/pause`);
  }

  async nudgeSession(id: string, message: string): Promise<void> {
    await this.request<void>('POST', `/pods/${id}/nudge`, { message });
  }

  async requestOperatorDisposal(
    id: string,
    request: OperatorDisposalRequest,
  ): Promise<OperatorDisposalReceipt> {
    const path = `/pods/${encodeURIComponent(id)}/operator-disposal`;
    return request.intent === 'azure-sandbox-kill'
      ? this.request('POST', path, request, false, 'error')
      : this.request('POST', path, request);
  }

  previewAzureSandboxKill(id: string): Promise<AzureSandboxKillPreview> {
    return this.request(
      'GET',
      `/pods/${encodeURIComponent(id)}/operator-disposal/azure-kill/preview`,
      undefined,
      true,
      'error',
    );
  }

  async getOperatorDisposal(id: string): Promise<{ receipt: OperatorDisposalReceipt | null }> {
    return this.request('GET', `/pods/${encodeURIComponent(id)}/operator-disposal`);
  }

  async observeOperatorDisposal(id: string, key: string): Promise<OperatorDisposalReceipt> {
    return this.request(
      'POST',
      `/pods/${encodeURIComponent(id)}/operator-disposal/${encodeURIComponent(key)}/observe`,
    );
  }
  async observeOperatorExecutionClosure(id: string, key: string): Promise<OperatorDisposalReceipt> {
    return this.request(
      'POST',
      `/pods/${encodeURIComponent(id)}/operator-disposal/${encodeURIComponent(key)}/observe-execution`,
    );
  }

  async killSession(id: string): Promise<void> {
    await this.request<void>('POST', `/pods/${id}/kill`);
  }

  async kickPod(
    id: string,
    reason?: string,
  ): Promise<{ ok: boolean; action: 'requeued' | 'failed' }> {
    return this.request<{ ok: boolean; action: 'requeued' | 'failed' }>(
      'POST',
      `/pods/${id}/kick`,
      reason ? { reason } : undefined,
    );
  }

  async continueProvider(
    id: string,
    options?: { primary?: boolean },
  ): Promise<{
    ok: boolean;
    action: 'same-provider' | 'alternate-provider' | 'primary-provider';
  }> {
    return this.request<{
      ok: boolean;
      action: 'same-provider' | 'alternate-provider' | 'primary-provider';
    }>('POST', `/pods/${id}/continue-provider`, options?.primary ? { primary: true } : undefined);
  }

  /** Pod owner only: count the latest failed provider attempt's usage as unmeasured. */
  async acceptUnmeasuredUsage(
    id: string,
    input: { reason: string; attempt?: number },
  ): Promise<UnmeasuredUsageAcceptanceResponse> {
    return this.request<UnmeasuredUsageAcceptanceResponse>(
      'POST',
      `/pods/${id}/accept-unmeasured-usage`,
      input.attempt === undefined ? { reason: input.reason } : input,
    );
  }

  async updateFromBase(id: string): Promise<UpdateFromBaseResponse> {
    const path = `/pods/${id}/update-from-base`;
    const url = `${this.baseUrl}${path}`;
    let token: string;

    try {
      token = await this.getToken();
    } catch {
      throw new AuthError('Not authenticated. Try: ap login');
    }

    const doFetch = (t: string) =>
      fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${t}` } });

    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await doFetch(token);
    } catch {
      throw new DaemonUnreachableError(this.baseUrl);
    }

    if (response.status === 401) {
      try {
        token = await this.getToken();
      } catch {
        throw new AuthError('Token refresh failed. Try: ap login');
      }
      try {
        response = await doFetch(token);
      } catch {
        throw new DaemonUnreachableError(this.baseUrl);
      }
    }

    // 409 has two meanings for this route: typed conflict response or INVALID_STATE error.
    if (response.status === 409) {
      let body: Record<string, unknown> = {};
      try {
        body = (await response.json()) as Record<string, unknown>;
      } catch {
        // not JSON
      }
      if (body.action === 'conflict') {
        return body as UpdateFromBaseResponse;
      }
      const message = (body.message as string | undefined) ?? `HTTP 409 on ${path}`;
      const code = (body.code as string | undefined) ?? 'CONFLICT';
      throw new AutopodError(message, code, 409);
    }

    if (!response.ok) {
      await this.handleError(response, path);
    }

    return (await response.json()) as UpdateFromBaseResponse;
  }

  async completeSession(
    id: string,
    options?: {
      promoteTo?: 'pr' | 'branch' | 'artifact' | 'none';
      instructions?: string;
      skipAgent?: boolean;
    },
  ): Promise<{
    ok: boolean;
    pushError?: string;
    promotedTo?: 'pr' | 'branch' | 'artifact' | 'none';
  }> {
    return this.request<{
      ok: boolean;
      pushError?: string;
      promotedTo?: 'pr' | 'branch' | 'artifact' | 'none';
    }>('POST', `/pods/${id}/complete`, options ?? undefined);
  }

  async promoteSession(
    id: string,
    targetOutput: 'pr' | 'branch' | 'artifact' | 'none',
    options?: { instructions?: string; skipAgent?: boolean },
  ): Promise<{ ok: boolean; promotedTo: string }> {
    return this.request<{ ok: boolean; promotedTo: string }>('POST', `/pods/${id}/promote`, {
      targetOutput,
      ...(options?.instructions ? { instructions: options.instructions } : {}),
      ...(options?.skipAgent ? { skipAgent: true } : {}),
    });
  }

  async injectCredential(id: string, service: 'github' | 'ado'): Promise<void> {
    await this.request<void>('POST', `/pods/${id}/inject-credential`, { service });
  }

  async installCliTool(id: string, tool: 'gh' | 'az'): Promise<void> {
    await this.request<void>('POST', `/pods/${id}/install-cli`, { tool });
  }

  async deleteSession(id: string): Promise<void> {
    await this.request<void>('DELETE', `/pods/${id}`);
  }

  async createHistoryWorkspace(params: {
    profileName: string;
    since?: string;
    limit?: number;
    failuresOnly?: boolean;
  }): Promise<Pod> {
    return this.request<Pod>('POST', '/pods/history-workspace', params);
  }

  async getSessionLogs(id: string, buildLogs?: boolean): Promise<string> {
    if (!buildLogs) {
      const events = await this.getSessionEvents(id);
      return events
        .map(
          (event) => `${event.timestamp} ${event.type} ${'message' in event ? event.message : ''}`,
        )
        .join('\n');
    }
    const params = buildLogs ? '?build=true' : '';
    return this.request<string>('GET', `/pods/${id}/logs${params}`);
  }

  async getSessionEvents(id: string, limit?: number): Promise<AgentEvent[]> {
    const params = limit ? `?limit=${encodeURIComponent(String(limit))}` : '';
    return this.request<AgentEvent[]>('GET', `/pods/${id}/events${params}`);
  }

  async getFirewallDenials(id: string, limit?: number, until?: string): Promise<FirewallDenial[]> {
    const params = new URLSearchParams();
    if (limit) params.set('limit', String(limit));
    if (until) params.set('until', until);
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    return this.request<FirewallDenial[]>('GET', `/pods/${id}/firewall-denials${suffix}`);
  }

  async startPreview(id: string): Promise<{ previewUrl: string }> {
    return this.request<{ previewUrl: string }>('POST', `/pods/${id}/preview`);
  }

  async stopPreview(id: string): Promise<void> {
    await this.request<void>('DELETE', `/pods/${id}/preview`);
  }

  // Profiles
  async listProfiles(): Promise<PublicProfile[]> {
    return this.request<PublicProfile[]>('GET', '/profiles');
  }

  async getProfile(name: string): Promise<PublicProfile> {
    return this.request<PublicProfile>('GET', `/profiles/${name}`);
  }

  async getProfileEditor(name: string): Promise<ProfileEditorPayload> {
    return this.request<ProfileEditorPayload>('GET', `/profiles/${name}/editor`);
  }

  async getGitHubAuthStatus(): Promise<
    | { available: true; login: string | null; setup: string }
    | { available: false; reason: string; setup: string }
  > {
    return this.request('GET', '/profiles/github-auth/status');
  }

  async createProfile(profile: Partial<Profile>): Promise<PublicProfile> {
    return this.request<PublicProfile>('POST', '/profiles', profile);
  }

  async updateProfile(name: string, updates: Partial<Profile>): Promise<PublicProfile> {
    return this.request<PublicProfile>('PATCH', `/profiles/${name}`, updates);
  }

  async deleteProfile(name: string): Promise<void> {
    await this.request<void>('DELETE', `/profiles/${name}`);
  }

  async warmProfile(name: string, rebuild?: boolean): Promise<void> {
    await this.request<void>('POST', `/profiles/${name}/warm`, { rebuild });
  }

  async setProfileCredentials(
    name: string,
    credentials: {
      modelProvider: ModelProvider;
      providerCredentials: ProviderCredentials;
      defaultRuntime?: Profile['defaultRuntime'];
      defaultModel?: string;
    },
  ): Promise<PublicProfile> {
    return this.request<PublicProfile>('PATCH', `/profiles/${name}`, credentials);
  }

  // Provider Accounts
  async getModelProviderCatalog(): Promise<PublicProviderCatalog> {
    return this.request<PublicProviderCatalog>('GET', '/model-providers');
  }

  async listProviderAccounts(filters?: {
    provider?: ProviderAccountProvider;
  }): Promise<PublicProviderAccount[]> {
    const params = new URLSearchParams();
    if (filters?.provider) params.set('provider', filters.provider);
    const qs = params.toString();
    return this.request<PublicProviderAccount[]>('GET', `/provider-accounts${qs ? `?${qs}` : ''}`);
  }

  async getProviderAccount(id: string): Promise<PublicProviderAccount> {
    return this.request<PublicProviderAccount>('GET', `/provider-accounts/${id}`);
  }

  async createProviderAccount(account: {
    id?: string;
    name: string;
    provider: ProviderAccountProvider;
    credentials?: ProviderCredentials | null;
    failoverPolicy?: ProviderFailoverPolicy | null;
  }): Promise<PublicProviderAccount> {
    return this.request<PublicProviderAccount>('POST', '/provider-accounts', account);
  }

  async updateProviderAccount(
    id: string,
    changes: {
      name?: string;
      credentials?: ProviderCredentials | null;
      failoverPolicy?: ProviderFailoverPolicy | null;
    },
  ): Promise<PublicProviderAccount> {
    return this.request<PublicProviderAccount>('PATCH', `/provider-accounts/${id}`, changes);
  }

  async markProviderAccountOk(id: string, reason: string): Promise<PublicProviderAccount> {
    return this.request<PublicProviderAccount>(
      'POST',
      `/provider-accounts/${encodeURIComponent(id)}/health/mark-ok`,
      { reason },
    );
  }

  async deleteProviderAccount(id: string): Promise<void> {
    await this.request<void>('DELETE', `/provider-accounts/${id}`);
  }

  async linkProviderAccount(
    id: string,
    profileName: string,
    options?: { clearLegacyCredentials?: boolean },
  ): Promise<{ account: PublicProviderAccount; profile: PublicProfile }> {
    return this.request<{ account: PublicProviderAccount; profile: PublicProfile }>(
      'POST',
      `/provider-accounts/${id}/link-profile`,
      // Omit when unset so the daemon default (clear on link) applies.
      { profileName, clearLegacyCredentials: options?.clearLegacyCredentials },
    );
  }

  async setProfileProviderAccount(
    profileName: string,
    accountId: string | null,
    options?: { clearLegacyCredentials?: boolean },
  ): Promise<PublicProfile> {
    return this.request<PublicProfile>('POST', `/profiles/${profileName}/provider-account`, {
      accountId,
      // Omit when unset so the daemon picks the right default per direction
      // (clear on link, preserve on unlink).
      clearLegacyCredentials: options?.clearLegacyCredentials,
    });
  }

  async unlinkProfileProviderAccount(profileName: string): Promise<void> {
    await this.request<void>('DELETE', `/profiles/${profileName}/provider-account`);
  }

  async importProviderAccountFromProfile(request: {
    profileName: string;
    accountId?: string;
    accountName?: string;
    linkProfileNames?: string[];
    clearLegacyCredentials?: boolean;
  }): Promise<{
    account: PublicProviderAccount;
    linkedProfiles: PublicProfile[];
    legacyCredentialsCleared: boolean;
  }> {
    return this.request<{
      account: PublicProviderAccount;
      linkedProfiles: PublicProfile[];
      legacyCredentialsCleared: boolean;
    }>('POST', '/provider-accounts/import-from-profile', request);
  }

  // Scheduled Jobs
  async createScheduledJobTemplate(
    req: CreateScheduledJobTemplateRequest,
  ): Promise<ScheduledJobTemplate> {
    return this.request<ScheduledJobTemplate>('POST', '/scheduled-job-templates', req);
  }

  async listScheduledJobTemplates(): Promise<ScheduledJobTemplate[]> {
    return this.request<ScheduledJobTemplate[]>('GET', '/scheduled-job-templates');
  }

  async getScheduledJobTemplate(id: string): Promise<ScheduledJobTemplate> {
    return this.request<ScheduledJobTemplate>('GET', `/scheduled-job-templates/${id}`);
  }

  async updateScheduledJobTemplate(
    id: string,
    req: UpdateScheduledJobTemplateRequest,
  ): Promise<ScheduledJobTemplate> {
    return this.request<ScheduledJobTemplate>('PUT', `/scheduled-job-templates/${id}`, req);
  }

  async deleteScheduledJobTemplate(id: string): Promise<void> {
    await this.request<void>('DELETE', `/scheduled-job-templates/${id}`);
  }

  async createScheduledJob(req: CreateScheduledJobRequest): Promise<ScheduledJob> {
    return this.request<ScheduledJob>('POST', '/scheduled-jobs', req);
  }

  async listScheduledJobs(): Promise<ScheduledJob[]> {
    return this.request<ScheduledJob[]>('GET', '/scheduled-jobs');
  }

  async getScheduledJob(id: string): Promise<ScheduledJob> {
    return this.request<ScheduledJob>('GET', `/scheduled-jobs/${id}`);
  }

  async updateScheduledJob(id: string, req: UpdateScheduledJobRequest): Promise<ScheduledJob> {
    return this.request<ScheduledJob>('PUT', `/scheduled-jobs/${id}`, req);
  }

  async deleteScheduledJob(id: string): Promise<void> {
    await this.request<void>('DELETE', `/scheduled-jobs/${id}`);
  }

  async runScheduledJobCatchup(id: string): Promise<Pod | ScheduledScanReport> {
    return this.request<Pod | ScheduledScanReport>('POST', `/scheduled-jobs/${id}/catchup`);
  }

  async skipScheduledJobCatchup(id: string): Promise<void> {
    await this.request<void>('DELETE', `/scheduled-jobs/${id}/catchup`);
  }

  async triggerScheduledJob(id: string): Promise<Pod | ScheduledScanReport> {
    return this.request<Pod | ScheduledScanReport>('POST', `/scheduled-jobs/${id}/trigger`);
  }

  async listScanReportPage(jobId: string, before?: string): Promise<ScanReportPage> {
    return this.request(
      'GET',
      `/scheduled-jobs/${encodeURIComponent(jobId)}/report-page${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    );
  }
  async listScanReports(jobId: string): Promise<ScanReportView[]> {
    return this.request('GET', `/scheduled-jobs/${encodeURIComponent(jobId)}/reports`);
  }
  async getScanReportReview(reportId: string): Promise<ScanReportDetail> {
    return this.request('GET', `/scan-reports/${encodeURIComponent(reportId)}/review`);
  }
  async getScanFindings(reportId: string, after?: string): Promise<ScanFindingPage> {
    return this.request(
      'GET',
      `/scan-reports/${encodeURIComponent(reportId)}/findings${after ? `?after=${encodeURIComponent(after)}` : ''}`,
    );
  }
  async getScanDecisions(reportId: string, before?: string): Promise<ScanDecisionPage> {
    return this.request(
      'GET',
      `/scan-reports/${encodeURIComponent(reportId)}/decisions${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    );
  }
  async getScanReport(reportId: string): Promise<ScanReportDetail> {
    return this.request('GET', `/scan-reports/${encodeURIComponent(reportId)}`);
  }
  async triageScanReport(
    reportId: string,
    request: ScanTriageRequest,
  ): Promise<ScanTriageDecision> {
    return this.request('POST', `/scan-reports/${encodeURIComponent(reportId)}/triage`, request);
  }
  async launchScanRepair(reportId: string, selectionId: string): Promise<ScanRepairDispatch> {
    return this.request('POST', `/scan-reports/${encodeURIComponent(reportId)}/repairs`, {
      selectionId,
    });
  }

  // Bulk
  async approveAllValidated(): Promise<ApproveAllValidatedResponse> {
    return this.request<ApproveAllValidatedResponse>('POST', '/pods/approve-all');
  }

  async killAllFailed(): Promise<{ killed: string[] }> {
    return this.request<{ killed: string[] }>('POST', '/pods/kill-failed');
  }

  async stopDaemon(): Promise<void> {
    await this.request<void>('POST', '/shutdown');
  }

  // Daemon-native Podsitter
  async getPodsitterStatus(): Promise<PodsitterStatusResponse> {
    return this.request<PodsitterStatusResponse>('GET', '/podsitter');
  }

  async updatePodsitterConfiguration(
    req: UpdatePodsitterConfigurationRequest,
  ): Promise<PodsitterConfiguration> {
    return this.request<PodsitterConfiguration>('PUT', '/podsitter/config', req);
  }

  async disablePodsitter(): Promise<PodsitterConfiguration> {
    return this.request<PodsitterConfiguration>('POST', '/podsitter/disable');
  }

  async checkPodsitter(): Promise<{ queued: number; processed: number }> {
    return this.request<{ queued: number; processed: number }>('POST', '/podsitter/check');
  }

  async probePodsitterProvider(): Promise<{ recovered: boolean }> {
    return this.request<{ recovered: boolean }>('POST', '/podsitter/provider/probe');
  }

  async listPodsitterDecisions(filters?: {
    podId?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: PodsitterDecisionRecord[]; total: number }> {
    const params = new URLSearchParams();
    if (filters?.podId) params.set('podId', filters.podId);
    if (filters?.limit !== undefined) params.set('limit', String(filters.limit));
    if (filters?.offset !== undefined) params.set('offset', String(filters.offset));
    const query = params.toString();
    return this.request<{ items: PodsitterDecisionRecord[]; total: number }>(
      'GET',
      `/podsitter/decisions${query ? `?${query}` : ''}`,
    );
  }

  async repairTokenTelemetry(apply = false): Promise<TokenTelemetryRepairReport> {
    return this.request<TokenTelemetryRepairReport>('POST', '/admin/token-telemetry/repair', {
      apply,
      ...(apply && { confirmation: 'APPLY_TOKEN_TELEMETRY_REPAIR' }),
    });
  }

  async planRetainedNetworkRelease(): Promise<RetainedNetworkReleasePlan> {
    return this.request<RetainedNetworkReleasePlan>('GET', '/maintenance/retained-networks');
  }

  async releaseRetainedNetworks(limit?: number): Promise<RetainedNetworkReleaseReport> {
    return this.request<RetainedNetworkReleaseReport>(
      'POST',
      '/maintenance/retained-networks/release',
      limit === undefined ? {} : { limit },
    );
  }

  // Issue watcher
  async listWatchedIssues(filters?: {
    profile?: string;
    status?: string;
  }): Promise<WatchedIssue[]> {
    const params = new URLSearchParams();
    if (filters?.profile) params.set('profile', filters.profile);
    if (filters?.status) params.set('status', filters.status);
    const qs = params.toString();
    return this.request<WatchedIssue[]>('GET', `/issue-watcher${qs ? `?${qs}` : ''}`);
  }

  // Health
  async checkHealth(detail?: 'full'): Promise<DaemonHealthSummary> {
    return this.request<DaemonHealthSummary>('GET', detail ? '/health?detail=full' : '/health');
  }

  // WebSocket helpers
  async fetchToken(): Promise<string> {
    return this.getToken();
  }

  getWebSocketUrl(path: string): string {
    return this.baseUrl.replace(/^http/, 'ws') + path;
  }

  get cleanupDaemonIdentity(): string {
    const url = new URL(this.baseUrl);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error('Invalid daemon endpoint for retained cleanup.');
    return url.href.replace(/\/+$/, '');
  }

  async inspectRetainedCleanup(podId: string) {
    return this.request(
      'GET',
      cleanupPodPath(podId),
      undefined,
      false,
      'error',
      (value, status) => {
        if (status !== 200) throw new Error('Unexpected cleanup preview HTTP status.');
        return cleanupInspection(value, podId);
      },
    );
  }

  async validationHeldDocker(
    podId: string,
    input?: import('@autopod/shared').ValidationHeldStopRequest | string,
  ) {
    const path = cleanupPodPath(podId).replace('/retained-cleanup', '/validation-held-docker');
    const decode = (value: unknown) => {
      const parsed = heldDockerViewSchema.parse(value);
      if (
        parsed.podId !== podId ||
        (input !== undefined &&
          parsed.requestKey !== (typeof input === 'string' ? input : input.requestKey)) ||
        (typeof input === 'object' &&
          (parsed.generation !== input.expectedGeneration ||
            parsed.binding !== input.expectedBinding))
      )
        throw new Error('Held Docker reply does not match the exact selection.');
      return parsed;
    };
    if (typeof input !== 'object')
      return this.request(
        'GET',
        input ? `${path}/${retainedCleanupRequestIdSchema.parse(input)}` : path,
        undefined,
        false,
        'error',
        decode,
      );
    const request = validationHeldStopRequestSchema.parse(input);
    const token = await this.getToken();
    const response = await sendHttp(`${this.cleanupDaemonIdentity}${path}`, {
      method: 'POST',
      idempotent: false,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(120_000),
    });
    if (response.statusCode < 200 || response.statusCode >= 300)
      await this.handleError(
        { status: response.statusCode, json: () => response.body.json() },
        path,
      );
    const result = decode(await response.body.json());
    if (response.statusCode !== (['unknown', 'pending'].includes(result.state) ? 202 : 200))
      throw new Error('Unexpected held Docker submission HTTP status.');
    return result;
  }

  async observeRetainedCleanup(podId: string, expected: string | RetainedCleanupRequest) {
    const key = retainedCleanupRequestIdSchema.parse(
      typeof expected === 'string' ? expected : expected.id,
    );
    return this.request(
      'GET',
      `${cleanupPodPath(podId)}/${key}`,
      undefined,
      false,
      'error',
      (value, status) => {
        if (status !== 200) throw new Error('Unexpected cleanup observation HTTP status.');
        return cleanupReceipt(value, podId, expected);
      },
    );
  }

  async submitRetainedCleanup(podId: string, input: RetainedCleanupRequest) {
    const request = retainedCleanupRequestSchema.parse(input);
    const path = cleanupPodPath(podId);
    const daemon = this.cleanupDaemonIdentity;
    const payload = JSON.stringify(request);
    let token: string;
    try {
      token = await this.getToken();
    } catch {
      throw new AuthError('Not authenticated. Try: ap login');
    }

    // Fetch can replay a buffered POST on HTTP 421, even with redirects off.
    // A direct, non-idempotent dispatch has no Fetch, redirect or auth retry.
    let response: Awaited<ReturnType<typeof sendHttp>>;
    try {
      response = await sendHttp(`${daemon}${path}`, {
        method: 'POST',
        idempotent: false,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: payload,
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new DaemonUnreachableError(daemon);
    }
    const status = response.statusCode;
    if (status < 200 || status >= 300) {
      await this.handleError({ status, json: () => response.body.json() }, path);
    }
    const result = cleanupSubmission(await response.body.json(), podId, request);
    if (status !== (result.state === 'pending' || result.state === 'partial' ? 202 : 200))
      throw new Error('Unexpected cleanup submission HTTP status.');
    return result;
  }

  // Internal
  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    retryAuth = true,
    redirect: 'follow' | 'error' = 'follow',
    decode?: (value: unknown, status: number) => T,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const binary = Buffer.isBuffer(body);
    const contentType = binary ? 'application/octet-stream' : 'application/json';
    const payload = body === undefined ? undefined : binary ? body : JSON.stringify(body);
    let token: string;

    try {
      token = await this.getToken();
    } catch {
      throw new AuthError('Not authenticated. Try: ap login');
    }

    let response: Awaited<ReturnType<typeof fetch>>;
    try {
      response = await fetch(url, {
        method,
        ...(redirect === 'error' && { redirect }),
        headers: {
          ...(body !== undefined ? { 'Content-Type': contentType } : {}),
          Authorization: `Bearer ${token}`,
        },
        body: payload,
      });
    } catch {
      throw new DaemonUnreachableError(this.baseUrl);
    }

    if (response.status === 401 && retryAuth) {
      // Single retry with fresh token
      try {
        await response.body?.cancel();
      } catch {
        // A closed/errored rejected body must not prevent the existing auth retry.
      }
      try {
        token = await this.getToken();
        response = await fetch(url, {
          method,
          headers: {
            ...(body !== undefined ? { 'Content-Type': contentType } : {}),
            Authorization: `Bearer ${token}`,
          },
          body: payload,
        });
      } catch {
        throw new AuthError('Token refresh failed. Try: ap login');
      }
    }

    if (!response.ok) {
      await this.handleError(response, path);
    }

    if (decode) {
      return decode(response.status === 204 ? undefined : await response.json(), response.status);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const responseContentType = response.headers.get('content-type') ?? '';
    if (responseContentType.includes('text/plain')) {
      return (await response.text()) as T;
    }

    return (await response.json()) as T;
  }

  private async handleError(
    response: Pick<Awaited<ReturnType<typeof fetch>>, 'status' | 'json'>,
    path: string,
  ): Promise<never> {
    let errorBody: {
      error?: string;
      message?: string;
      code?: string;
      from?: PodStatus;
      to?: PodStatus;
    } = {};
    try {
      errorBody = (await response.json()) as typeof errorBody;
    } catch {
      // response body wasn't JSON
    }

    const message = errorBody.message ?? errorBody.error ?? `HTTP ${response.status} on ${path}`;

    switch (response.status) {
      case 401:
        throw new AuthError(message);
      case 403:
        throw new AutopodError(message, errorBody.code ?? 'FORBIDDEN', 403);
      case 404: {
        if (
          /^\/pods\/[^/]+\/logs\?build=true$/.test(path) &&
          errorBody.code !== 'POD_NOT_FOUND' &&
          errorBody.error !== 'POD_NOT_FOUND'
        ) {
          throw new AutopodError(
            'Build logs are unavailable. Inspect recorded outcomes with `ap status <id>` or `ap logs <id>`.',
            'BUILD_LOGS_UNAVAILABLE',
            404,
          );
        }
        if (/^\/pods\/[^/]+\/retained-cleanup(?:\/|$)/.test(path)) {
          throw new AutopodError(message, errorBody.code ?? 'ROUTE_NOT_FOUND', 404);
        }
        if (path.includes('/profiles/')) {
          const name = path.split('/profiles/')[1]?.split('/')[0] ?? 'unknown';
          throw new ProfileNotFoundError(name);
        }
        if (path.includes('/pods/')) {
          const id = path.split('/pods/')[1]?.split('/')[0] ?? 'unknown';
          throw new PodNotFoundError(id);
        }
        throw new AutopodError(message, 'NOT_FOUND', 404);
      }
      case 409: {
        if (errorBody.from && errorBody.to) {
          const id = path.split('/pods/')[1]?.split('/')[0] ?? 'unknown';
          throw new InvalidStateTransitionError(id, errorBody.from, errorBody.to);
        }
        // The daemon error handler sends the stable code as `error`.
        const code =
          errorBody.code ??
          (/^[A-Z][A-Z0-9_]+$/.test(errorBody.error ?? '') ? errorBody.error : undefined);
        throw new AutopodError(message, code ?? 'CONFLICT', 409);
      }
      case 422:
        throw new ValidationError(message);
      default:
        throw new AutopodError(message, errorBody.code ?? 'UNKNOWN', response.status);
    }
  }
}

function configurationPath(kind: ConfigurationKind): string {
  return kind === 'repository'
    ? '/repositories'
    : kind === 'profile'
      ? '/profiles'
      : `/presets/${kind}`;
}
