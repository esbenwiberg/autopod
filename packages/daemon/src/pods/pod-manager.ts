import { resolvePolicy as resolveSecurityScanPolicy } from '../security/scan-policy.js';
import { createArtifactChecksExecution } from './artifact-checks-execution.js';
import { createArtifactChecksRecovery } from './artifact-checks-recovery.js';
import { createProvisioningMaterials } from './provisioning-materials.js';
import { buildCodeIntelligenceServers } from './provisioning-runtime-files.js';
import { createProvisioningSandboxState } from './provisioning-sandbox-state.js';
import { createProvisioningToolInstallation } from './provisioning-tool-installation.js';
import { createProvisioningWorkflow } from './provisioning-workflow.js';
import { createRetainedCheckpointRecovery } from './retained-checkpoint-recovery.js';
import { checkpointError } from './retained-checkpoint-repository.js';
import { createRetainedCleanup } from './retained-cleanup.js';
import { createRetainedFinalization } from './retained-finalization.js';
import { createSavedWorkDraftPr } from './saved-work-draft-pr.js';
import { scanSavedWorkPublication } from './saved-work-publication-scan.js';
import { createValidationExecutionRecovery } from './validation-execution-recovery.js';
import { createValidationHeldDockerControl } from './validation-held-docker-control.js';
import { ValidationSupersededError } from './validation-ownership.js';
import {
  assertValidationMutationSettled,
  captureValidationMutationGuard,
} from './validation-recovery-policy.js';

export {
  AGENT_ENV_PATH,
  AGENT_SHIM_PATH,
  AGENT_SHIM_SCRIPT,
} from './provisioning-runtime-files.js';

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { createAdvisoryValidation } from './advisory-validation.js';
import { createAgentActivity } from './agent-activity.js';
import { createAgentEventConsumption } from './agent-event-consumption.js';
import { createAgentProcessWorkflow } from './agent-process-workflow.js';
import { createAgentRunRegistry } from './agent-run-registry.js';
import { createApprovalControls } from './approval-controls.js';
import { createApprovalDeliveryExecution } from './approval-delivery-execution.js';
import { createApprovalDeliveryPreparation } from './approval-delivery-preparation.js';
import { actorLabel, buildValidationWaiver, legacyRespondedBy } from './approval-policy.js';
import { createApprovalReadiness, createReadinessRefresh } from './approval-readiness.js';
import { rewriteError } from './approval-source-rewrite-repository.js';
import { createApprovalWorkflow } from './approval-workflow.js';
import { createArtifactFinalizer } from './artifact-finalizer.js';
import {
  createCompletionDiagnostics,
  formatElapsedDuration,
  operatorErrorMessage,
  sanitizeFailureReason,
  summarizeAgentCompletionBlocker,
} from './completion-diagnostics.js';
import { createCompletionEvents } from './completion-events.js';
import { createCompletionGuards } from './completion-guards.js';
import { createCompletionOwners, createCompletionWorkflow } from './completion-workflow.js';
import { createContinuationContext } from './continuation-context.js';
import { createContinuationControls } from './continuation-controls.js';
import { buildManualReworkReason } from './continuation-policy.js';
import { createControlOperationRegistry } from './control-operation-registry.js';
import { createDeliveryCredentials } from './delivery-credentials.js';
import {
  formatRebaseConflictReason,
  isSinglePrSeriesPod,
  resolvePrBaseBranch,
} from './delivery-policy.js';
import { createDeliveryPolling } from './delivery-polling.js';
import { createDeliveryPr } from './delivery-pr.js';
import { createDeliveryScan } from './delivery-scan.js';
import {
  createDeliveryMergeQueue,
  createDeliveryPollingState,
  createDeliveryProvider,
} from './delivery-state.js';
import { createFailureCloseout } from './failure-closeout.js';
import {
  buildActionableFailureSummary,
  buildPrFixTask,
  createFixCyclePolicy,
} from './fix-policy.js';
import { createOperatorDisposal } from './operator-disposal.js';
import { formatPreparationSummary } from './preparation-timing.js';
import { createProviderAttemptContext } from './provider-attempt-context.js';
import { resolvedReasoningEffort } from './provider-attempt-policy.js';
import { createProviderContinuation } from './provider-continuation.js';
import { createFindingsAcceptance } from './research-findings.js';
import { createRevalidationPassDelivery } from './revalidation-pass-delivery.js';
import { createReviewerContext } from './reviewer-context.js';
import { createRuntimeResumeContext } from './runtime-resume-context.js';
import { createSourceAdoptionController } from './source-adoption-controller.js';
import { sourceAdoptionError } from './source-adoption-identity.js';
import { createValidationAttemptStart } from './validation-attempt-start.js';
import { createValidationEnvironment } from './validation-environment.js';
import { createValidationEvidence } from './validation-evidence.js';
import { createValidationExecution } from './validation-execution.js';
import {
  createValidationInfrastructure,
  isReviewInfrastructureOnlyFailure,
  reviewInfrastructureFailureLabel,
  validationInfrastructureFailureLabel,
} from './validation-infrastructure.js';
import { createValidationInputs } from './validation-inputs.js';
import { createValidationPassDelivery } from './validation-pass-delivery.js';
import { createValidationProgress } from './validation-progress.js';
import { createValidationProvenance } from './validation-provenance.js';
import { createValidationPublication } from './validation-publication.js';
import { createValidationRevalidationWorkflow } from './validation-revalidation-workflow.js';
import { createValidationTriggerWorkflow } from './validation-trigger-workflow.js';
import { createValidationWorkflowControls } from './validation-workflow-controls.js';
import {
  assertProtectedOperationalPathsInScope,
  getPodValidationSkipPhases,
  getPodValidationSuite,
  loadCodeReviewSkill,
  makeUnexpectedValidationFailureResult,
} from './validation-workflow-policy.js';
import { createValidationWorkflowState } from './validation-workflow-state.js';
import { createValidationWorkspace } from './validation-workspace.js';
import { createWorkerRuntimeCredentials } from './worker-runtime-credentials.js';
import { createWorkspacePreservation } from './workspace-preservation.js';
import { createWorkspaceTransfer } from './workspace-transfer.js';

export { buildActionableFailureSummary, buildPrFixTask } from './fix-policy.js';

import { qualifyExecutionEnvironment } from './environment-qualification.js';
import { createFixAdmission } from './fix-admission.js';
import { createFixControls } from './fix-controls.js';
import { createFixDelivery } from './fix-delivery.js';
import { createFixFeedback } from './fix-feedback.js';
import {
  describeAdoptedHistoryRewrite,
  historyRewritePolicyForPod,
} from './fix-history-rewrite-policy.js';
import { createFixParking } from './fix-parking.js';
import { createFixProviderBinding } from './fix-provider-binding.js';
import { createOperatorControls } from './operator-controls.js';
import { createOperatorKill } from './operator-kill.js';
import { createOperatorMessages } from './operator-messages.js';
import { createOperatorPause } from './operator-pause.js';
import { createOperatorRejection } from './operator-rejection.js';
import { createOperatorPauseState } from './operator-state.js';
import { createOperatorTools } from './operator-tools.js';
import {
  allocateHostPort,
  CONTAINER_APP_PORT,
  CONTAINER_CLEANUP_TIMEOUT_MS,
  hostnameFromUrl,
  portFromUrl,
} from './resource-policy.js';
import { sealRetainedCodingSource } from './retained-coding-source.js';

export type { NetworkManager } from './resource-contracts.js';

import { createResourceAdvisoryCleanup, createResourceAdvisoryState } from './resource-advisory.js';
import { createResourceAuxiliary } from './resource-auxiliary.js';
import { createResourceCleanup } from './resource-cleanup.js';
import {
  createResourceCommitPolling,
  createResourceCommitPollingState,
} from './resource-commit-polling.js';
import { createResourceDenials } from './resource-denials.js';
import { createResourceNetwork } from './resource-network.js';
import { createResourcePreview } from './resource-preview.js';
import { createResourcePreviewControls } from './resource-preview-controls.js';
import { createResourcePreviewTimers } from './resource-preview-timers.js';

export type { PodCreator } from './workspace-contracts.js';

import { mergeOverrides, warnIfSinglePrSeriesMissingSeriesMeta } from './admission-policy.js';
import { createExecutionCapacityRetry } from './execution-capacity-retry.js';
import { createSandboxRecovery } from './sandbox-recovery.js';
import { createStalledWorkerRecovery } from './stalled-worker-recovery.js';
import { createWorkspaceArtifactObservation } from './workspace-artifact-observation.js';
import { createWorkspaceBranchSource } from './workspace-branch-source.js';
import { createWorkspaceBranchSync } from './workspace-branch-sync.js';
import { createWorkspaceCompletion } from './workspace-completion.js';
import { createWorkspaceDeletion } from './workspace-deletion.js';
import { createWorkspaceEscapeControls } from './workspace-escape-controls.js';
import { createWorkspaceFences } from './workspace-fences.js';
import { createWorkspaceHostFetchRetry } from './workspace-host-fetch-retry.js';
import { createWorkspaceInfrastructureRecovery } from './workspace-infrastructure-recovery.js';
import { createWorkspaceManualFix } from './workspace-manual-fix.js';
import { createWorkspacePreservationRecovery } from './workspace-preservation-recovery.js';
import { createWorkspacePromotion } from './workspace-promotion.js';
import { createWorkspaceRecoveryCommands } from './workspace-recovery-commands.js';
import {
  createWorkspaceLeaseState,
  createWorkspaceRecoveryState,
} from './workspace-recovery-state.js';
import { createWorkspaceWatchdog } from './workspace-watchdog.js';

export { selectMemoryBriefingForPod } from './admission-memory-briefing.js';

import { createAdmissionAnalysisWorkspaces } from './admission-analysis-workspaces.js';
import { createAdmissionDependents } from './admission-dependents.js';
import { createAdmissionExecutionContext } from './admission-execution-context.js';
import { createAdmissionLegacy } from './admission-legacy.js';
import { createAdmissionMemoryContext } from './admission-memory-context.js';
import { createAdmissionQueries } from './admission-queries.js';
import { createAdmissionResolved } from './admission-resolved.js';
import { createAdmissionSeriesDeletion } from './admission-series-deletion.js';
import type { PodManager, PodManagerDependencies } from './pod-manager-contracts.js';

export type {
  ContainerManagerFactory,
  PodManager,
  PodManagerDependencies,
} from './pod-manager-contracts.js';

import { createPodManagerFacade } from './pod-manager-facade.js';
import { createRecoveryFork } from './recovery-fork.js';
import { createTerminationReconciliation } from './termination-reconciliation.js';
import { createZeroWorkFailureRelease } from './zero-work-failure-release.js';

export type { ApproveAllSkippedPod, ApproveSessionOptions } from './approval-contracts.js';

const execFileAsync = promisify(execFile);

export type { AgentRunOutcome } from './agent-execution-contracts.js';

export function createPodManager(
  deps: PodManagerDependencies,
): PodManager & { isHostedRestartIdle(podId: string): boolean } {
  const {
    podRepo,
    escalationRepo,
    nudgeRepo,
    fixFeedbackRepo,
    profileStore,
    providerAccountStore,
    providerCatalog,
    eventBus,
    containerManagerFactory,
    worktreeManager,
    runtimeRegistry,
    validationEngine,
    networkManager,
    sidecarManager,
    prManagerFactory: rawPrManagerFactory,
    enqueueSession,
    clearStuckQueueEntry,
    mcpBaseUrl,
    daemonConfig,
    logger,
    validationRepo,
    progressEventRepo,
    repoScanner,
    scanRepo,
    screenshotStore,
    hostScreenshotDir,
    safetyEventsRepo,
    qualityScoreRepo,
  } = deps;
  const { assertExecutionTerminationVerified, assertGuidanceCollected, ownsLifecycle } =
    createCompletionGuards({ podRepo, nudgeRepo });
  const admissionDependents = createAdmissionDependents({
    podRepo,
    logger,
    eventBus,
    enqueueSession,
  });
  const { maybeTriggerDependents } = admissionDependents;

  const { materializeSpecFiles, captureDeployBaselineHashes } =
    createProvisioningMaterials(execFileAsync);
  const {
    assertSandboxAgentStreamingExecSupported,
    syncSandboxRuntimeSessionState,
    syncSandboxSeriesHandover,
  } = createProvisioningSandboxState(deps, { podRepo, containerManagerFactory, logger });
  const { installGhBinary, installAzViaPip } = createProvisioningToolInstallation({ logger });
  const { executionForPod, executionCredentialsFor, injectionsForPod, resolveGitCredential } =
    createAdmissionExecutionContext(deps, { profileStore, daemonConfig });

  const { validationEnvironmentForPod } = createValidationEnvironment(deps, {
    executionCredentialsFor,
    containerManagerFactory,
  });
  const { prManagerFactory } = createDeliveryProvider(rawPrManagerFactory, podRepo);
  const { scheduleHostFetchRetry } = createWorkspaceHostFetchRetry({
    podRepo,
    enqueueSession,
    emitActivityStatus: (podId, message) => emitActivityStatus(podId, message),
  });

  const { primeRuntimeForResume } = createRuntimeResumeContext(deps, {
    containerManagerFactory,
    executionForPod,
    executionCredentialsFor,
    injectionsForPod,
    mcpBaseUrl,
    buildCodeIntelligenceServers,
    resolvedReasoningEffort,
  });
  const { mergeQueue } = createDeliveryMergeQueue();
  const { startHaproxyDenyReceiver, stopHaproxyDenyReceiver } = createResourceDenials({
    containerManagerFactory,
    eventBus,
    logger,
  });

  const { readinessService, refreshReadiness } = createReadinessRefresh(deps, {
    readLaunch: deps.launchConfiguration?.read,
    podRepo,
    validationRepo,
    scanRepo,
    escalationRepo,
    qualityScoreRepo,
    logger,
  });
  const resourceNetwork = createResourceNetwork(deps, {
    networkManager,
    logger,
    profileStore,
    podRepo,
    daemonConfig,
    sidecarManager,
    providerAccountStore,
    providerCatalog,
    mcpBaseUrl,
    containerManagerFactory,
  });
  const { destroyPodNetwork } = resourceNetwork;

  const { startSandboxPreview, sandboxPreviewStatus, stopSandboxPreviewProxy } =
    createResourcePreview({
      containerManagerFactory,
      logger,
      podRepo,
    });

  const { killSidecarsForPod, cleanupTestRunBranches } = createResourceAuxiliary(deps, {
    sidecarManager,
    podRepo,
    logger,
    executionForPod,
  });

  const { clearPreviewTimer, schedulePreviewAutoStop } = createResourcePreviewTimers({
    podRepo,
    stopSandboxPreviewProxy,
    containerManagerFactory,
    logger,
  });

  const { commitPolling } = createResourceCommitPollingState({ logger });

  const { mergePolling, DEFAULT_MERGE_POLL_INTERVAL_MS } = createDeliveryPollingState(logger);

  /** Active AbortControllers for in-progress validation runs, keyed by podId. */
  const { validationAbortControllers, attemptExtensionRuns, pendingUpdateFromBaseIntents } =
    createValidationWorkflowState();
  const {
    validationResumeRuns,
    artifactResumeRuns,
    artifactCompletionRuns,
    coordinateInteractiveCompletion,
  } = createWorkspaceRecoveryState();

  const { pauseIntents } = createOperatorPauseState();

  const { activeAgentRuns, activeAgentRunResolvers } = createAgentRunRegistry();
  const {
    ensureProviderAttempt,
    rotateProviderAttemptForFreshSegment,
    closeProviderAttempt,
    selectProviderFailoverTarget,
    providerFailoverUnavailableActivity,
    providerFailoverSkippedActivity,
    providerFailoverPolicy,
    profileForProviderTarget,
    resolveEffectiveBoundProfile,
    openProviderTargetAttempt,
    rememberMaxCredentialLineage,
    forgetMaxCredentialLineage,
    maxCredentialLineageByPod,
  } = createProviderAttemptContext(deps, {
    podRepo,
    providerAccountStore,
    providerCatalog,
    profileStore,
    executionForPod,
    activeAgentRuns,
  });
  const { cleanupContainer } = createResourceCleanup(deps, {
    podRepo,
    logger,
    ownsLifecycle,
    stopSandboxPreviewProxy,
    stopHaproxyDenyReceiver,
    containerManagerFactory,
    forgetMaxCredentialLineage,
  });
  const { acquireAdvisoryQaSlot, releaseAdvisoryQaSlot, advisoryRuns } =
    createResourceAdvisoryState();
  const { forceWithLeaseAllowances } = createWorkspaceLeaseState();

  const { lastEventWriteAt, bumpActivityTimestamp, touchHeartbeat, recordNotReportedMemoryUsage } =
    createAgentActivity(deps, { podRepo, logger });
  const { emitActivityStatus, emitActivityError, transition, emitPodCompletedEvent } =
    createCompletionEvents({
      eventBus,
      bumpActivityTimestamp,
      recordNotReportedMemoryUsage,
      podRepo,
      refreshReadiness,
    });
  const { scheduleExecutionCapacityRetry, scheduleDockerNetworkCapacityRetry } =
    createExecutionCapacityRetry({ podRepo, enqueueSession, emitActivityStatus, transition });
  const { hasDurableAgentExecutionEvidence, tryRecoverTransientSandboxFailure } =
    createWorkspaceInfrastructureRecovery(deps, {
      ownsLifecycle,
      podRepo,
      emitActivityStatus,
      containerManagerFactory,
      logger,
      closeProviderAttempt,
      killSidecarsForPod,
      destroyPodNetwork,
    });

  const { releaseZeroWorkFailure } = createZeroWorkFailureRelease({
    podRepo,
    eventRepo: deps.eventRepo,
    providerAttemptRepo: deps.providerAttemptRepo,
    launchConfiguration: deps.launchConfiguration,
    ownsLifecycle,
    killSidecarsForPod,
    cleanupContainer,
    destroyPodNetwork,
    emitActivityStatus,
    logger,
  });

  const { cleanupContainerAfterAdvisorySettles } = createResourceAdvisoryCleanup({
    assertGuidanceCollected,
    advisoryRuns,
    cleanupContainer,
    emitActivityStatus,
    logger,
  });

  const { resolveApprovalReadiness, persistReadinessApproval, assertApprovalCurrent } =
    createApprovalReadiness({
      assertGuidanceCollected,
      advisoryRuns,
      readinessService,
      emitActivityStatus,
      isSinglePrSeriesPod,
      podRepo,
      eventBus,
      assertExecutionTerminationVerified,
    });
  const {
    handleDeletionGuardError,
    ownsArtifactCompletion,
    failInteractivePreservation,
    failBranchPreservation,
    assertInteractiveCompletionCurrent,
    parkOnWorktreeSyncFailure,
  } = createWorkspaceFences({
    podRepo,
    logger,
    eventBus,
    emitActivityStatus,
    nudgeRepo,
    emitActivityError,
    assertApprovalCurrent,
    assertGuidanceCollected,
    transition,
  });

  const { emitBlockingSecurityScanFindings } = createCompletionDiagnostics({ emitActivityError });
  const { runPushCheckpointScan, getLatestPushFindings } = createDeliveryScan({
    repoScanner,
    emitActivityStatus,
    logger,
    emitBlockingSecurityScanFindings,
    scanRepo,
  });

  const { parkOnCredentialFailure } = createDeliveryCredentials({
    podRepo,
    escalationRepo,
    transition,
    emitActivityStatus,
    logger,
  });

  const {
    ensurePrBaseBranchOnOrigin,
    pushAndCreatePr,
    retryCreatePr,
    reconcilePendingPublication,
  } = createDeliveryPr({
    worktreeManager,
    logger,
    resolveGitCredential,
    emitActivityStatus,
    assertGuidanceCollected,
    executionForPod,
    prManagerFactory,
    handleDeletionGuardError,
    getLatestPushFindings,
    podRepo,
  });
  const workspaceWatchdog = createWorkspaceWatchdog(deps, {
    ownsAgentRun: (podId) => activeAgentRuns.get(podId)?.isCurrent?.() === true,
    logger,
    podRepo,
    stopSandboxPreviewProxy,
    containerManagerFactory,
    transition,
    emitActivityStatus,
    eventBus,
    enqueueSession,
    validationRepo,
  });

  const { resolveBranchSource } = createWorkspaceBranchSource({ podRepo, logger });

  const { isFixCycleTerminal, isFixPodRecyclable } = createFixCyclePolicy();

  const { providerBindingForFixPod } = createFixProviderBinding(deps);

  const { parkFixPodDeliveryFailure, isParkedHostPushRecovery, isRetryableFixDeliveryFailure } =
    createFixParking({ parkOnCredentialFailure, logger, emitActivityStatus, transition });

  const { maybeSpawnFixSession } = createFixAdmission(deps, {
    podRepo,
    logger,
    isFixCycleTerminal,
    emitActivityStatus,
    isFixPodRecyclable,
    transition,
    stopMergePolling: (podId) => stopMergePolling(podId),
    executionForPod,
    resolveBranchSource,
    cleanupContainer,
    providerBindingForFixPod,
    enqueueSession,
    eventBus,
  });

  const { postFixPodReviewFeedbackReplies } = createFixFeedback({
    executionForPod,
    prManagerFactory,
    logger,
    emitActivityStatus,
  });

  const { completeFixPodAfterPush } = createFixDelivery({
    assertGuidanceCollected,
    executionForPod,
    podRepo,
    logger,
    emitActivityStatus,
    mergeQueue,
    worktreeManager,
    resolveGitCredential,
    parkFixPodDeliveryFailure,
    postFixPodReviewFeedbackReplies,
    cleanupContainer,
    transition,
    eventBus,
  });

  const validationWorkflowControls = createValidationWorkflowControls(deps, {
    actorLabel,
    legacyRespondedBy,
    buildValidationWaiver,
    mergeOverrides,
    podRepo,
    escalationRepo,
    nudgeRepo,
    worktreeManager,
    logger,
    executionForPod,
    assertExecutionTerminationVerified,
    resolveGitCredential,
    validationAbortControllers,
    attemptExtensionRuns,
    pendingUpdateFromBaseIntents,
    forceWithLeaseAllowances,
    emitActivityStatus,
    transition,
    maybeTriggerDependents,
  });
  const { runUpdateFromBaseAfterAbort, applySkipValidationDecision, claimValidation } =
    validationWorkflowControls;
  const { startMergePolling, stopMergePolling, resumeMergePolling } = createDeliveryPolling({
    podRepo,
    assertApprovalCurrent,
    executionForPod,
    prManagerFactory,
    transition,
    emitActivityStatus,
    worktreeManager,
    mergeQueue,
    cleanupContainer,
    eventBus,
    logger,
    maybeTriggerDependents,
    buildActionableFailureSummary,
    fixFeedbackRepo,
    maybeSpawnFixSession,
    DEFAULT_MERGE_POLL_INTERVAL_MS,
    mergePolling,
  });

  // Resume merge polling on startup
  resumeMergePolling();
  const { startCommitPolling, stopCommitPolling } = createResourceCommitPolling(deps, {
    podRepo,
    commitPolling,
    containerManagerFactory,
    logger,
    emitActivityStatus,
  });

  const { getResumeEnv, persistRuntimeCredentialsForPod } = createWorkerRuntimeCredentials(deps, {
    podRepo,
    providerAccountStore,
    providerCatalog,
    profileStore,
    containerManagerFactory,
    logger,
    maxCredentialLineageByPod,
    resolveEffectiveBoundProfile,
    validationEnvironmentForPod,
    rememberMaxCredentialLineage,
  });

  const { buildReviewerExecEnv, getEffectiveReviewerConfig, getReviewerExecutor } =
    createReviewerContext(deps, {
      providerAccountStore,
      providerCatalog,
      profileStore,
      containerManagerFactory,
      logger,
      maxCredentialLineageByPod,
      executionForPod,
      resolveEffectiveBoundProfile,
    });
  const admissionMemory = createAdmissionMemoryContext(deps, {
    getReviewerExecutor,
    getEffectiveReviewerConfig,
  });

  const { syncWorkspaceBack, recoverWorktreeFromContainer, adoptContainerHistoryRewrite } =
    createWorkspaceTransfer({
      logger,
      captureAuthority: (podId, containerId, worktreePath) => {
        const pod = podRepo.getOrThrow(podId);
        if (pod.containerId !== containerId || pod.worktreePath !== worktreePath)
          throw new ValidationSupersededError();
        return captureValidationMutationGuard(podRepo, pod);
      },
      historyRewritePolicy: (podId) => {
        const pod = podRepo.getOrThrow(podId);
        if (!pod.linkedPodId) return null;
        try {
          const parent = podRepo.getOrThrow(pod.linkedPodId);
          return historyRewritePolicyForPod(pod, parent, executionForPod(pod).defaultBranch);
        } catch {
          // Missing parent or execution settings: no rewrite authority (fail closed).
          return null;
        }
      },
      onHistoryRewriteAdopted: (podId, adoption) =>
        emitActivityStatus(podId, describeAdoptedHistoryRewrite(adoption)),
    });

  const continuationContext = createContinuationContext(deps, {
    podRepo,
    nudgeRepo,
    containerManagerFactory,
    runtimeRegistry,
    mcpBaseUrl,
    executionForPod,
    primeRuntimeForResume,
    resolveEffectiveBoundProfile,
    getResumeEnv,
    emitActivityStatus,
  });
  const {
    appendDecisionContext,
    buildRecoveryTask,
    buildContinuationPrompt,
    buildReworkTask,
    recordContinuationProvenance,
    beginGoalTaskRework,
    taskFeedbackEvents,
  } = continuationContext;

  const providerContinuation = createProviderContinuation(deps, {
    podRepo,
    profileStore,
    providerAccountStore,
    containerManagerFactory,
    worktreeManager,
    runtimeRegistry,
    enqueueSession,
    logger,
    executionForPod,
    assertExecutionTerminationVerified,
    stopHaproxyDenyReceiver,
    CONTAINER_CLEANUP_TIMEOUT_MS,
    stopSandboxPreviewProxy,
    closeProviderAttempt,
    selectProviderFailoverTarget,
    providerFailoverUnavailableActivity,
    providerFailoverSkippedActivity,
    providerFailoverPolicy,
    profileForProviderTarget,
    openProviderTargetAttempt,
    forgetMaxCredentialLineage,
    syncWorkspaceBack,
    emitActivityStatus,
    operatorErrorMessage,
    transition,
  });
  const { handleProviderLimit } = providerContinuation;

  const continuationControls = createContinuationControls(deps, {
    podRepo,
    containerManagerFactory,
    enqueueSession,
    logger,
    assertExecutionTerminationVerified,
    assertGuidanceCollected,
    hasDurableAgentExecutionEvidence,
    validationResumeRuns,
    artifactResumeRuns,
    activeAgentRuns,
    resolveEffectiveBoundProfile,
    ownsLifecycle,
    isRetryableFixDeliveryFailure,
    completeFixPodAfterPush,
    emitActivityStatus,
    pushAndCreatePr,
    reconcilePendingPublication,
    transition,
  });

  const { prepareWorkspaceForValidation } = createValidationWorkspace({
    logger,
    syncWorkspaceBack,
    adoptContainerHistoryRewrite,
  });

  const { preservePodWorkspace, checkpointSandboxWorkspaceForPod } = createWorkspacePreservation({
    captureAuthority: (pod) => captureValidationMutationGuard(podRepo, pod),
    getContainerManager: (target) => containerManagerFactory.get(target),
    syncWorkspaceBack,
    workspaceCheckpointController: deps.workspaceCheckpointController,
    sandboxWorkspaceCheckpoint: deps.sandboxWorkspaceCheckpoint,
    logger,
    emitActivityStatus,
  });
  const { preserveWorkspaceAfterAgentFailure, tryRecoverAfterWorkspaceSyncFailure } =
    createWorkspacePreservationRecovery({
      podRepo,
      preservePodWorkspace,
      cleanupContainer,
      emitActivityStatus,
      logger,
      containerManagerFactory,
      recoverWorktreeFromContainer,
    });

  const { holdCompletionForHumanWork, prepareSourceForCompletion, applyCompletionDecision } =
    createCompletionOwners({
      podRepo,
      escalationRepo,
      nudgeRepo,
      preservePodWorkspace,
      ownsArtifactCompletion,
      transition,
      logger,
      emitActivityStatus,
      containerManagerFactory,
      worktreeManager,
      checkpointSandboxWorkspaceForPod,
      syncSandboxSeriesHandover,
      syncWorkspaceBack,
      tryRecoverAfterWorkspaceSyncFailure,
      recoverWorktreeFromContainer,
      parkOnWorktreeSyncFailure,
      handleDeletionGuardError,
      executionForPod,
      cleanupContainer,
      emitPodCompletedEvent,
      maybeTriggerDependents,
    });

  const { startValidationAttempt } = createValidationAttemptStart({
    assertGuidanceCollected,
    runPushCheckpointScan,
    podRepo,
    transition,
    eventBus,
    getPodValidationSuite,
    emitActivityStatus,
  });

  const { prepareValidationInputs } = createValidationInputs({
    logger,
    worktreeManager,
    podRepo,
    validationRepo,
    overrideSource: deps,
    validationEnvironmentForPod,
    assertProtectedOperationalPathsInScope,
    loadCodeReviewSkill,
    getEffectiveReviewerConfig,
    buildReviewerExecEnv,
    mergeOverrides,
    getReviewerExecutor,
    getPodValidationSkipPhases,
    emitActivityStatus,
  });

  const { buildPhaseEventCallbacks, ownedValidationCallbacks } = createValidationProgress({
    eventBus,
    timing: validationRepo?.phaseTimings,
    logger,
  });

  const { recordValidationProvenance, withReviewerLaunchPreflight, prepareValidationRepository } =
    createValidationProvenance({
      podRepo,
      containerManagerFactory,
      resolveEffectiveBoundProfile,
      readLaunch: (id) => deps.launchConfiguration?.read(id) ?? null,
      preparationSecrets: async (launch) =>
        (await executionCredentialsFor(launch)?.registries(launch))?.redactionSecrets ?? [],
      reportPreparation: (podId, evidence) => {
        logger.info(
          {
            podId,
            purpose: 'validation',
            status: evidence.status,
            timing: evidence.timing,
            cache: evidence.cache,
          },
          'Repository preparation timing',
        );
        emitActivityStatus(podId, `Validation: ${formatPreparationSummary(evidence)}`);
      },
    });

  const { publishValidationResult } = createValidationPublication({
    podRepo,
    validationRepo,
    eventBus,
  });

  const { validateWithInfrastructureRetries } = createValidationExecution({
    prepareValidationRepository,
    verifySelectedSource: (podId) => checkpointRecovery?.verifySource(podId) ?? Promise.resolve(),
    logger,
    containerManagerFactory,
    podRepo,
    validationEngine,
    retrySource: deps,
    recordValidationProvenance,
    resolveEffectiveBoundProfile,
    withReviewerLaunchPreflight,
    ownedValidationCallbacks,
    emitActivityStatus,
    publishValidationResult,
    makeUnexpectedValidationFailureResult,
    validationInfrastructureFailureLabel,
    isReviewInfrastructureOnlyFailure,
    reviewInfrastructureFailureLabel,
  });

  const { collectValidationEvidence } = createValidationEvidence({
    logger,
    containerManagerFactory,
    checkpointSandboxWorkspaceForPod,
    syncWorkspaceBack,
    screenshotStore,
    hostScreenshotDir,
    emitActivityStatus,
    formatElapsedDuration,
  });

  const {
    parkOnRetryAdmission,
    parkOnValidationInfrastructureFailure,
    parkOnReviewInfrastructureFailure,
  } = createValidationInfrastructure({
    logger,
    podRepo,
    containerManagerFactory,
    transition,
    stopSandboxPreviewProxy,
    emitActivityStatus,
    savedHostChecksRolloutQualified: deps.savedHostChecksRolloutQualified,
  });

  const { advisoryPublicationOwnership, runAdvisoryAfterValidation } = createAdvisoryValidation({
    podRepo,
    nudgeRepo,
    validationRepo,
    validationEngine,
    logger,
    advisoryRuns,
    acquireAdvisoryQaSlot,
    releaseAdvisoryQaSlot,
    buildPhaseEventCallbacks,
    ownedValidationCallbacks,
    refreshReadiness,
    emitActivityStatus,
  });

  const acceptFindings = createFindingsAcceptance({
    podRepo,
    assertExecutionTerminationVerified,
    assertGuidanceCollected,
    transition,
    emitPodCompletedEvent,
    maybeTriggerDependents,
  });
  const { preserveArtifacts, finalizeArtifactPod } = createArtifactFinalizer({
    killSidecarsForPod,
    destroyPodNetwork,
    assertExecutionTerminationVerified,
    podRepo,
    getContainerManager: (target) => containerManagerFactory.get(target),
    ownsArtifactCompletion,
    executionForPod,
    syncSandboxSeriesHandover,
    resolveGitCredential,
    worktreeManager,
    cleanupContainer,
    transition,
    logger,
    emitActivityStatus,
    emitActivityError,
  });
  const { completeValidationPass } = createValidationPassDelivery({
    warnIfSinglePrSeriesMissingSeriesMeta,
    resolvePrBaseBranch,
    podRepo,
    containerManagerFactory,
    worktreeManager,
    validationEngine,
    logger,
    prManagerFactory,
    resolveGitCredential,
    refreshReadiness,
    getLatestPushFindings,
    stopSandboxPreviewProxy,
    pendingUpdateFromBaseIntents,
    completeFixPodAfterPush,
    emitActivityStatus,
    advisoryPublicationOwnership,
    runAdvisoryAfterValidation,
    parkOnCredentialFailure,
    handleDeletionGuardError,
    ensurePrBaseBranchOnOrigin,
    transition,
    maybeTriggerDependents,
  });
  const validationTriggerWorkflow = createValidationTriggerWorkflow(
    deps,
    {
      buildManualReworkReason,
      mergeOverrides,
      podRepo,
      escalationRepo,
      eventBus,
      containerManagerFactory,
      validationEngine,
      enqueueSession,
      logger,
      validationRepo,
      scanRepo,
      assertExecutionTerminationVerified,
      resolveEffectiveBoundProfile,
      beginGoalTaskRework,
      taskFeedbackEvents,
      destroyPodNetwork,
      cleanupContainer,
      stopSandboxPreviewProxy,
      killSidecarsForPod,
      cleanupTestRunBranches,
      validationAbortControllers,
      ownsLifecycle,
      pendingUpdateFromBaseIntents,
      parkFixPodDeliveryFailure,
      isParkedHostPushRecovery,
      runUpdateFromBaseAfterAbort,
      persistRuntimeCredentialsForPod,
      prepareWorkspaceForValidation,
      preservePodWorkspace,
      checkpointSandboxWorkspaceForPod,
      startValidationAttempt,
      prepareValidationInputs,
      buildPhaseEventCallbacks,
      ownedValidationCallbacks,
      recordValidationProvenance,
      withReviewerLaunchPreflight,
      validateWithInfrastructureRetries,
      collectValidationEvidence,
      publishValidationResult,
      parkOnRetryAdmission,
      parkOnValidationInfrastructureFailure,
      parkOnReviewInfrastructureFailure,
      emitActivityStatus,
      emitActivityError,
      sanitizeFailureReason,
      tryRecoverAfterWorkspaceSyncFailure,
      parkOnWorktreeSyncFailure,
      transition,
      applySkipValidationDecision,
      claimValidation,
      maybeTriggerDependents,
      completeValidationPass,
      finalizeCheckedArtifact: finalizeArtifactPod,
    },
    () => checkpointRecovery?.savedHostChecks,
  );

  const { completeRevalidationPass } = createRevalidationPassDelivery({
    completeFixPodAfterPush,
    warnIfSinglePrSeriesMissingSeriesMeta,
    resolvePrBaseBranch,
    podRepo,
    containerManagerFactory,
    worktreeManager,
    validationEngine,
    logger,
    prManagerFactory,
    resolveGitCredential,
    refreshReadiness,
    getLatestPushFindings,
    emitActivityStatus,
    advisoryPublicationOwnership,
    runAdvisoryAfterValidation,
    handleDeletionGuardError,
    ensurePrBaseBranchOnOrigin,
    transition,
    maybeTriggerDependents,
  });
  const validationRevalidationWorkflow = createValidationRevalidationWorkflow(deps, {
    CONTAINER_APP_PORT,
    podRepo,
    eventBus,
    containerManagerFactory,
    worktreeManager,
    validationEngine,
    enqueueSession,
    logger,
    validationRepo,
    executionForPod,
    validationEnvironmentForPod,
    assertExecutionTerminationVerified,
    assertGuidanceCollected,
    resolveGitCredential,
    runPushCheckpointScan,
    validationAbortControllers,
    buildReviewerExecEnv,
    getEffectiveReviewerConfig,
    getReviewerExecutor,
    prepareWorkspaceForValidation,
    buildPhaseEventCallbacks,
    validateWithInfrastructureRetries,
    publishValidationResult,
    parkOnRetryAdmission,
    parkOnValidationInfrastructureFailure,
    parkOnReviewInfrastructureFailure,
    emitActivityStatus,
    emitActivityError,
    sanitizeFailureReason,
    tryRecoverAfterWorkspaceSyncFailure,
    parkOnWorktreeSyncFailure,
    transition,
    applySkipValidationDecision,
    claimValidation,
    maybeTriggerDependents,
    completeRevalidationPass,
  });

  const provisioningWorkflow = createProvisioningWorkflow(deps, {
    scheduleDockerNetworkCapacityRetry,
    // Keep live dependencies by reference; this private integration callback is
    // captured separately so late-bound cooldown/provider controls stay live.
    qualifyCodingCandidate: async (input) => {
      if (podRepo.recoveryForks?.child(input.pod.id)) await recoveryFork!.qualifyChild(input);
      else if (podRepo.retainedCoding?.isOwner(input.pod.id))
        await checkpointRecovery!.repair!.qualify(input);
    },
    materializeSpecFiles,
    captureDeployBaselineHashes,
    podRepo,
    profileStore,
    providerAccountStore,
    providerCatalog,
    containerManagerFactory,
    worktreeManager,
    logger,
    repoScanner,
    executionCredentialsFor,
    resolveGitCredential,
    assertSandboxAgentStreamingExecSupported,
    destroyPodNetwork,
    stopSandboxPreviewProxy,
    killSidecarsForPod,
    closeProviderAttempt,
    resolveEffectiveBoundProfile,
    openProviderTargetAttempt,
    persistRuntimeCredentialsForPod,
    syncWorkspaceBack,
    transition,
    allocateHostPort,
    CONTAINER_APP_PORT,
    execFileAsync,
    networkManager,
    sidecarManager,
    mcpBaseUrl,
    injectionsForPod,
    startHaproxyDenyReceiver,
    hostnameFromUrl,
    portFromUrl,
    buildPrFixTask,
    fixFeedbackRepo,
    escalationRepo,
    validationRepo,
    progressEventRepo,
    safetyEventsRepo,
    rememberMaxCredentialLineage,
    emitActivityStatus,
  });
  const processWorkflow = createAgentProcessWorkflow(deps, {
    assertCodingCandidateCurrent: (id) =>
      podRepo.recoveryForks?.child(id)
        ? recoveryFork!.assertConsumptionCurrent(id)
        : checkpointRecovery!.repair!.assertCandidateCurrent(id),
    podRepo,
    logger,
    emitActivityStatus,
    resolveEffectiveBoundProfile,
    provisioningWorkflow,
    runtimeRegistry,
    ensureProviderAttempt,
    activeAgentRuns,
    touchHeartbeat,
    rotateProviderAttemptForFreshSegment,
    buildReworkTask,
    buildContinuationPrompt,
    buildRecoveryTask,
    recordContinuationProvenance,
    primeRuntimeForResume,
    appendDecisionContext,
    ownsLifecycle,
    persistRuntimeCredentialsForPod,
    preserveWorkspaceAfterAgentFailure,
    releaseZeroWorkFailure,
    hasDurableAgentExecutionEvidence,
    tryRecoverTransientSandboxFailure,
    closeProviderAttempt,
    scheduleHostFetchRetry,
    scheduleExecutionCapacityRetry,
    emitActivityError,
    transition,
    escalationRepo,
    operatorErrorMessage,
    containerManagerFactory,
    CONTAINER_CLEANUP_TIMEOUT_MS,
  });

  const agentEventConsumption = createAgentEventConsumption(deps, {
    preservePodWorkspace,
    runtimeRegistry,
    reconcileInfrastructureBlocker: (id) => completionWorkflow.reconcileInfrastructureBlocker(id),
    containerManagerFactory,
    podRepo,
    activeAgentRunResolvers,
    activeAgentRuns,
    resolveEffectiveBoundProfile,
    ensureProviderAttempt,
    startCommitPolling,
    pauseIntents,
    logger,
    eventBus,
    bumpActivityTimestamp,
    emitActivityStatus,
    transition,
    progressEventRepo,
    rotateProviderAttemptForFreshSegment,
    summarizeAgentCompletionBlocker,
    executionForPod,
    sanitizeFailureReason,
    touchHeartbeat,
    hasDurableAgentExecutionEvidence,
    syncSandboxRuntimeSessionState,
    closeProviderAttempt,
    handleProviderLimit,
    providerFailoverAvailability: (pod) => {
      const selection = selectProviderFailoverTarget(pod);
      return {
        available: selection.target !== null,
        skipped: providerFailoverSkippedActivity(selection),
      };
    },
    stopCommitPolling,
    lastEventWriteAt,
  });
  const completionWorkflow = createCompletionWorkflow(deps, {
    podRepo,
    holdCompletionForHumanWork,
    artifactCompletionRuns,
    finalizeArtifactPod,
    prepareSourceForCompletion,
    applyCompletionDecision,
    sealRetainedCodingSource: (pod) =>
      sealRetainedCodingSource({
        pod,
        podRepo,
        worktreeManager,
        containerManager: containerManagerFactory.get(pod.executionTarget),
      }),
  });
  const { prepareApprovalDelivery } = createApprovalDeliveryPreparation({
    resolveGitCredential,
    podRepo,
    assertApprovalCurrent,
    executionForPod,
    worktreeManager,
    emitActivityError,
    containerManagerFactory,
    logger,
    prManagerFactory,
    emitActivityStatus,
    failBranchPreservation,
    forceWithLeaseAllowances,
    transition,
    persistReadinessApproval,
    cleanupContainerAfterAdvisorySettles,
    eventBus,
    maybeTriggerDependents,
  });
  const { executeApprovalDelivery } = createApprovalDeliveryExecution({
    eventBus,
    maybeTriggerDependents,
    isGoal: (id) =>
      deps.launchConfiguration?.read(id)?.intent === 'goal' ||
      Boolean(deps.launchConfiguration?.goals?.get(id)),
    enqueueSession,
    podRepo,
    assertApprovalCurrent,
    executionForPod,
    worktreeManager,
    emitActivityError,
    logger,
    prManagerFactory,
    emitActivityStatus,
    forceWithLeaseAllowances,
    transition,
    resolveGitCredential,
    mergeQueue,
    formatRebaseConflictReason,
    startMergePolling,
    resolvePrBaseBranch,
    ensurePrBaseBranchOnOrigin,
    getLatestPushFindings,
    handleDeletionGuardError,
  });
  const approvalWorkflow = createApprovalWorkflow({
    podRepo,
    assertExecutionTerminationVerified,
    executionForPod,
    worktreeManager,
    resolveGitCredential,
    resolveApprovalReadiness,
    assertApprovalCurrent,
    logger,
    emitActivityStatus,
    transition,
    persistReadinessApproval,
    cleanupContainerAfterAdvisorySettles,
    eventBus,
    maybeTriggerDependents,
    prepareApprovalDelivery,
    executeApprovalDelivery,
    runPushCheckpointScan,
    completeFixPodAfterPush,
  });

  const approvalControls = createApprovalControls({
    podRepo,
    worktreeManager,
    executionForPod,
    resolveApprovalReadiness,
    logger,
    nudgeRepo,
    validationRepo,
    emitActivityStatus,
    escalationRepo,
    transition,
    maybeTriggerDependents,
    refreshReadiness,
  });
  const fixControls = createFixControls({
    podRepo,
    executionForPod,
    transition,
    emitActivityStatus,
    startMergePolling,
    logger,
    fixFeedbackRepo,
    maybeSpawnFixSession,
    isFixCycleTerminal,
  });
  const operatorMessages = createOperatorMessages(deps, {
    reconcileInfrastructureBlocker: (id) => completionWorkflow.reconcileInfrastructureBlocker(id),
    pauseIntents,
    podRepo,
    activeAgentRuns,
    executionForPod,
    emitActivityStatus,
    transition,
    logger,
    resolveGitCredential,
    escalationRepo,
    enqueueSession,
    worktreeManager,
    prManagerFactory,
    ensurePrBaseBranchOnOrigin,
    getLatestPushFindings,
    completeFixPodAfterPush,
    maybeTriggerDependents,
    stopSandboxPreviewProxy,
    containerManagerFactory,
    parkOnCredentialFailure,
    nudgeRepo,
    beginGoalTaskRework,
    mergeOverrides,
    taskFeedbackEvents,
    persistRuntimeCredentialsForPod,
    getResumeEnv,
    runtimeRegistry,
    recordContinuationProvenance,
    primeRuntimeForResume,
    buildRecoveryTask,
    resolveEffectiveBoundProfile,
  });
  const operatorRejection = createOperatorRejection({
    hasLaunchConfiguration: Boolean(deps.launchConfiguration),
    reconcileInfrastructureBlocker: (id) => completionWorkflow.reconcileInfrastructureBlocker(id),
    podRepo,
    resolveEffectiveBoundProfile,
    beginGoalTaskRework,
    emitActivityStatus,
    transition,
    containerManagerFactory,
    logger,
    taskFeedbackEvents,
    persistRuntimeCredentialsForPod,
  });
  const operatorPause = createOperatorPause(deps, {
    reconcileInfrastructureBlocker: (id) => completionWorkflow.reconcileInfrastructureBlocker(id),
    pauseIntents,
    podRepo,
    emitActivityStatus,
    activeAgentRuns,
    logger,
    runtimeRegistry,
    transition,
  });
  const operatorKill = createOperatorKill(deps, {
    podRepo,
    clearPreviewTimer,
    stopSandboxPreviewProxy,
    stopMergePolling,
    emitActivityStatus,
    transition,
    validationAbortControllers,
    killSidecarsForPod,
    cleanupTestRunBranches,
    containerManagerFactory,
    persistRuntimeCredentialsForPod,
    ownsLifecycle,
    logger,
    destroyPodNetwork,
    runtimeRegistry,
    worktreeManager,
    forgetMaxCredentialLineage,
    eventBus,
  });
  const operatorControls = createOperatorControls({
    podRepo,
    nudgeRepo,
    emitActivityStatus,
    logger,
    transition,
  });
  const operatorTools = createOperatorTools({
    podRepo,
    containerManagerFactory,
    emitActivityStatus,
    installGhBinary,
    installAzViaPip,
  });
  const resourcePreviewControls = createResourcePreviewControls({
    podRepo,
    containerManagerFactory,
    executionForPod,
    startSandboxPreview,
    sandboxPreviewStatus,
    schedulePreviewAutoStop,
    logger,
    clearPreviewTimer,
    stopSandboxPreviewProxy,
  });
  const workspaceArtifactObservation = createWorkspaceArtifactObservation(deps, {
    assertExecutionTerminationVerified,
    assertGuidanceCollected,
    podRepo,
    artifactResumeRuns,
    artifactCompletionRuns,
  });

  const workspaceEscapeControls = createWorkspaceEscapeControls({
    podRepo,
    cleanupContainer,
    transition,
    emitActivityStatus,
    logger,
    maybeTriggerDependents,
    clearStuckQueueEntry,
    enqueueSession,
    validationAbortControllers,
  });

  const workspaceDeletion = createWorkspaceDeletion({
    podRepo,
    executionForPod,
    clearPreviewTimer,
    stopSandboxPreviewProxy,
    killSidecarsForPod,
    containerManagerFactory,
    destroyPodNetwork,
    cleanupTestRunBranches,
    worktreeManager,
    pendingUpdateFromBaseIntents,
    forceWithLeaseAllowances,
    logger,
  });

  const workspaceManualFix = createWorkspaceManualFix(deps, {
    podRepo,
    assertExecutionTerminationVerified,
    logger,
    emitActivityStatus,
  });

  const workspaceRecoveryCommands = createWorkspaceRecoveryCommands({
    preservePodWorkspace,
    podRepo,
    containerManagerFactory,
    emitActivityStatus,
    killSidecarsForPod,
    destroyPodNetwork,
    checkpointSandboxWorkspaceForPod,
    recoverWorktreeFromContainer,
    executionForPod,
    worktreeManager,
    logger,
  });

  const workspaceBranchSync = createWorkspaceBranchSync({
    podRepo,
    containerManagerFactory,
    syncWorkspaceBack,
    logger,
    executionForPod,
    worktreeManager,
    resolveGitCredential,
  });

  const workspaceCompletion = createWorkspaceCompletion(deps, {
    podRepo,
    coordinateInteractiveCompletion,
    assertInteractiveCompletionCurrent,
    preserveArtifacts,
    failInteractivePreservation,
    containerManagerFactory,
    syncWorkspaceBack,
    logger,
    executionForPod,
    runPushCheckpointScan,
    resolveGitCredential,
    worktreeManager,
    handleDeletionGuardError,
    emitActivityStatus,
    cleanupContainer,
    transition,
    eventBus,
  });

  const workspacePromotion = createWorkspacePromotion(deps, {
    podRepo,
    executionForPod,
    transition,
    enqueueSession,
    logger,
    profileStore,
    eventBus,
  });
  const admissionSeries = createAdmissionSeriesDeletion({ podRepo, logger });

  const admissionQueries = createAdmissionQueries(deps, {
    podRepo,
    executionCredentialsFor,
    executionForPod,
    injectionsForPod,
    validationRepo,
  });

  const admissionAnalysis = createAdmissionAnalysisWorkspaces(deps);

  const admissionLegacy = createAdmissionLegacy(deps, {
    podRepo,
    profileStore,
    providerAccountStore,
    providerCatalog,
    containerManagerFactory,
    assertSandboxAgentStreamingExecSupported,
    executionForPod,
    logger,
    eventBus,
    enqueueSession,
  });

  const admissionResolved = createAdmissionResolved(deps, {
    isRerunSourceIdle: (id) =>
      !activeAgentRuns.has(id) &&
      !controlOperations.isActive(id) &&
      !checkpointRecovery?.isActive(id) &&
      !retainedFinalization?.isActive(id) &&
      !stalledWorkerRecovery?.isActive(id),
    providerAccountStore,
    providerCatalog,
    containerManagerFactory,
    assertSandboxAgentStreamingExecSupported,
    podRepo,
    eventBus,
    enqueueSession,
    maybeTriggerDependents,
  });

  const terminationReconciliation = createTerminationReconciliation({
    podRepo,
    getContainerManager: () => containerManagerFactory.get('sandbox'),
    isAgentActive: (podId) => activeAgentRuns.has(podId),
    emitActivityStatus,
  });

  const isCodingWorkerActive = (podId: string, runId: string): boolean => {
    const owner = activeAgentRuns.get(podId);
    return owner?.taskRunId === runId && owner.isCurrent?.() === true;
  };
  const controlOperations = createControlOperationRegistry((podId, operation) => {
    podRepo.operatorDisposals?.assertAvailable(podId);
    podRepo.rewriteAbandonments?.assertAvailable(podId);
    podRepo.savedWorkDrafts?.assertAvailable(podId);
    podRepo.artifactChecks?.assertAvailable(podId);
    podRepo.recoveryForks?.assertOriginalAvailable(podId);
    podRepo.recoveryForks?.assertTaskExecutionAllowed(podId);
    podRepo.stalledRecoveries?.assertAvailable(podId);
    if (stalledWorkerRecovery?.isActive(podId))
      checkpointError('Stop-and-retain preflight owns this control.');
    podRepo.retainedFinalizations?.assertAvailable(podId);
    if (retainedFinalization?.isActive(podId))
      checkpointError('Retained finalization preflight owns this control.');
    // Reply admission is rechecked inside its own scoped facade capability.
    // An active repair question must not inherit generic resume/mutation permission.
    const codingDecision =
      operation === 'sendMessage'
        ? podRepo.retainedCoding?.workerDecision(podRepo.getOrThrow(podId))
        : null;
    if (
      operation === 'sendMessage' &&
      (podRepo.retainedCheckpoints?.repairDecision(podRepo.getOrThrow(podId)) ||
        (codingDecision?.facts.worker &&
          isCodingWorkerActive(podId, codingDecision.facts.worker.runId)))
    ) {
      sandboxRecovery.assertAvailable(podId, operation);
      assertValidationMutationSettled(podRepo, podId);
      podRepo.validationExecutions?.assertNoPendingRecovery(podId);
      if (podRepo.sourceAdoptions?.hasCustody(podId))
        sourceAdoptionError(
          'Source/report custody blocks this repair reply.',
          'SOURCE_CUSTODY_HELD',
        );
      return;
    }
    const metadataOnly = new Set([
      'interruptValidation',
      'notifyEscalation',
      'nudgeSession',
      'setSkipValidation',
      'authorizeValidationRecoveryBudget',
      'refreshReadinessAfterQualityScore',
      'createMemoryWorkspace',
      'createHistoryWorkspace',
      'refreshNetworkPolicy',
      'deleteSeriesWithCascade',
    ]);
    // Some registry calls take a profile name, not a pod ID. Query custody
    // first rather than resolving an unrelated first string as a pod.
    const rewritePod = podRepo.approvalRewrites?.has(podId) ? podRepo.getOrThrow(podId) : undefined;
    const rewrite = rewritePod ? podRepo.approvalRewrites?.latest(rewritePod) : null;
    const continuation = podRepo.retainedCheckpoints?.latest(podId);
    if (continuation?.savedHost && !['processPod', 'triggerValidation'].includes(operation))
      checkpointError(
        'Saved-host checks never authorize approval, release, rework or competing work.',
        'SAVED_HOST_CHECKS_ONLY',
      );
    const successorChecks =
      rewrite &&
      !rewrite.checked &&
      rewritePod &&
      podRepo.approvalRewrites?.isRepairSuccessor(rewritePod);

    if (
      continuation?.binding.continuation &&
      !(
        podRepo.retainedCoding?.isOwner(podId) &&
        ['consumeAgentEvents', 'handleCompletion', 'reconcileInfrastructureBlocker'].includes(
          operation,
        )
      ) &&
      ![
        'approveSession',
        'processPod',
        'interruptValidation',
        'notifyEscalation',
        'nudgeSession',
        'refreshReadinessAfterQualityScore',
        'authorizeValidationRecoveryBudget',
        ...(podRepo.retainedCheckpoints?.ownsRepairExecution(podId)
          ? ['consumeAgentEvents', 'handleCompletion', 'reconcileInfrastructureBlocker']
          : []),
        ...(((!continuation.checked && continuation.activated) || successorChecks) &&
        podRepo.getOrThrow(podId).status === 'running'
          ? ['triggerValidation']
          : []),
      ].includes(operation)
    )
      checkpointError(
        `Retained continuation owns this source. Use exact candidate selection or fresh human approval; legacy Rework, budget resets and competing source changes are not authorized (${operation}).`,
        'CONTINUATION_SOURCE_HELD',
      );
    if (
      rewrite &&
      ![
        'approveSession',
        'processPod',
        'interruptValidation',
        'notifyEscalation',
        'nudgeSession',
        'refreshReadinessAfterQualityScore',
        'authorizeValidationRecoveryBudget',
        ...(rewrite.activated && !rewrite.checked && rewritePod?.status === 'running'
          ? ['triggerValidation']
          : []),
      ].includes(operation)
    )
      rewriteError(
        `Rewrite ${rewrite.id} owns candidate checks/publication. Competing source mutation is not authorized.`,
      );
    if (
      operation === 'triggerValidation' &&
      podRepo.retainedCoding?.latest(podId) &&
      !podRepo.retainedCoding.finalSource(podId, podRepo.getOrThrow(podId).lifecycleGeneration)
    )
      checkpointError('Coding must positively settle and seal source before checks');
    sandboxRecovery.assertAvailable(podId, operation);
    if (operation !== 'processPod') podRepo.retainedCheckpoints?.assertAvailable(podId);
    if (!metadataOnly.has(operation)) assertValidationMutationSettled(podRepo, podId);
    podRepo.validationExecutions?.assertNoPendingRecovery(podId);
    if (podRepo.sourceAdoptions?.hasCustody(podId))
      sourceAdoptionError(
        'Source/report custody owns this task. Use source-recovery status/actions; competing controls cannot mutate or release it.',
        'SOURCE_CUSTODY_HELD',
      );
  });
  const validationExecutionRecovery = createValidationExecutionRecovery({
    podRepo,
    getContainerManager: () => containerManagerFactory.get('sandbox'),
    isActive: (id, exceptCurrent) =>
      Boolean(stalledWorkerRecovery?.isActive(id)) ||
      Boolean(retainedFinalization?.isActive(id)) ||
      controlOperations.isActive(id, exceptCurrent) ||
      activeAgentRuns.has(id) ||
      validationAbortControllers.has(id) ||
      validationResumeRuns.has(id) ||
      artifactResumeRuns.has(id) ||
      artifactCompletionRuns.has(id) ||
      attemptExtensionRuns.has(id),
  });
  const sourceAdoption = createSourceAdoptionController({
    podRepo,
    worktreeManager,
    getContainerManager: (target) => containerManagerFactory.get(target),
    executionForPod,
    isNativeGoal: (podId) =>
      deps.launchConfiguration?.read(podId)?.intent === 'goal' ||
      Boolean(deps.launchConfiguration?.goals?.get(podId)),
    assertGuidanceCollected,
    assertIdle: (podId) => {
      if (stalledWorkerRecovery?.isActive(podId))
        checkpointError('Stop-and-retain preflight is active.');
      podRepo.stalledRecoveries?.assertAvailable(podId);
      if (retainedFinalization?.isActive(podId))
        checkpointError('Finalization preflight is active.');
      podRepo.retainedFinalizations?.assertAvailable(podId);
      sandboxRecovery.assertAvailable(podId);
      if (
        controlOperations.isActive(podId) ||
        activeAgentRuns.has(podId) ||
        validationAbortControllers.has(podId) ||
        validationResumeRuns.has(podId) ||
        artifactResumeRuns.has(podId) ||
        artifactCompletionRuns.has(podId) ||
        attemptExtensionRuns.has(podId)
      )
        sourceAdoptionError(
          'An original worker/validation/recovery invocation remains active',
          'SOURCE_ORIGINAL_INVOCATION_ACTIVE',
        );
    },
    revalidate: validationRevalidationWorkflow.revalidateAdoptedSource,
    archiveRoot: path.join(
      process.env.DATA_DIR ??
        (process.env.DB_PATH
          ? path.dirname(path.resolve(process.env.DB_PATH))
          : path.join(process.cwd(), '.autopod-data')),
      'source-adoptions',
    ),
    emit: emitActivityStatus,
  });
  const checkpointRecovery: ReturnType<typeof createRetainedCheckpointRecovery> | undefined =
    podRepo.retainedCheckpoints
      ? createRetainedCheckpointRecovery({
          podRepo,
          executionForPod,
          worktreeManager,
          getContainerManager: (target = 'sandbox') => containerManagerFactory.get(target),
          readLaunch: deps.launchConfiguration?.read,
          beforeCodingActivation: (pod) => closeProviderAttempt(pod.id, 'aborted'),
          savedHostChecksRolloutQualified: deps.savedHostChecksRolloutQualified,
          isCodingWorkerActive,
          qualifyCoding: async (binding, input, assertCurrent) => {
            const result = await qualifyExecutionEnvironment({
              binding,
              pod: input.pod,
              profile: input.profile,
              launchConfig: input.launchConfig!,
              containerManager: input.containerManager,
              preparationCompleted: true,
              assertCurrent,
            });
            if (result.provenance)
              podRepo.executionProvenance?.record(
                input.pod.id,
                input.pod.lifecycleGeneration,
                result.provenance,
              );
            return result.evidence;
          },
          executionSettings: deps.launchConfiguration?.executionSettings,
          previewExecution: deps.launchConfiguration?.previewRetainedExecution,
          isIdle: (id) =>
            !stalledWorkerRecovery?.isActive(id) &&
            !retainedFinalization?.isActive(id) &&
            !controlOperations.isActive(id) &&
            !activeAgentRuns.has(id) &&
            !validationAbortControllers.has(id) &&
            !validationResumeRuns.has(id) &&
            !artifactResumeRuns.has(id) &&
            !artifactCompletionRuns.has(id) &&
            !attemptExtensionRuns.has(id),
          isGoal: (id) =>
            deps.launchConfiguration?.read(id)?.intent === 'goal' ||
            Boolean(deps.launchConfiguration?.goals?.get(id)),
          assertGuidanceCollected,
          enqueue: enqueueSession,
          logger,
          transition,
          emit: emitActivityStatus,
          onReadinessSettled: (podId, generation, blocked) => {
            const current = podRepo.getOrThrow(podId);
            if (current.lifecycleGeneration !== generation || current.status !== 'validated')
              return;
            if (!blocked) refreshReadiness(podId, { advisoryQaInFlight: false });
            // Existing clients refetch the pod on this event. Retained receipt
            // settlement changes release readiness, not the lifecycle state.
            eventBus.emit({
              type: 'pod.status_changed',
              timestamp: new Date().toISOString(),
              podId,
              previousStatus: 'validated',
              newStatus: 'validated',
            });
          },
          root: path.join(
            process.env.DATA_DIR ??
              (process.env.DB_PATH
                ? path.dirname(path.resolve(process.env.DB_PATH))
                : path.join(process.cwd(), '.autopod-data')),
            'checkpoint-recoveries',
          ),
        })
      : undefined;
  const recoveryFork = podRepo.recoveryForks
    ? createRecoveryFork({
        pods: podRepo,
        launch: deps.launchConfiguration,
        events: deps.eventRepo,
        worktrees: worktreeManager,
        container: (target) => containerManagerFactory.get(target),
        settings: executionForPod,
        assertGuidanceCollected,
        isIdle: (id) =>
          !stalledWorkerRecovery?.isActive(id) &&
          !retainedFinalization?.isActive(id) &&
          !controlOperations.isActive(id) &&
          !activeAgentRuns.has(id) &&
          !validationAbortControllers.has(id) &&
          !validationResumeRuns.has(id) &&
          !artifactResumeRuns.has(id) &&
          !artifactCompletionRuns.has(id) &&
          !attemptExtensionRuns.has(id),
        isGoal: (id) =>
          deps.launchConfiguration?.read(id)?.intent === 'goal' ||
          Boolean(deps.launchConfiguration?.goals?.get(id)),
        enqueue: enqueueSession,
        created: (pod) =>
          eventBus.emit({
            type: 'pod.created',
            timestamp: new Date().toISOString(),
            pod: {
              id: pod.id,
              profileName: pod.profileName,
              task: pod.task,
              status: pod.status,
              model: pod.model,
              runtime: pod.runtime,
              branch: pod.branch,
              baseBranch: pod.baseBranch,
              duration: null,
              filesChanged: pod.filesChanged,
              createdAt: pod.createdAt,
            },
          }),
        root: path.join(
          process.env.DATA_DIR ??
            (process.env.DB_PATH
              ? path.dirname(path.resolve(process.env.DB_PATH))
              : path.join(process.cwd(), '.autopod-data')),
          'recovery-forks',
        ),
      })
    : undefined;
  const retainedFinalization: ReturnType<typeof createRetainedFinalization> | undefined =
    podRepo.retainedFinalizations
      ? createRetainedFinalization({
          podRepo,
          executionForPod,
          worktreeManager,
          // Observational proof must not rewrite the legacy delivery ledger.
          prManagerFactory: rawPrManagerFactory,
          eventBus,
          getContainerManager: (target) => containerManagerFactory.get(target),
          isIdle: (id) =>
            !stalledWorkerRecovery?.isActive(id) &&
            !checkpointRecovery?.isActive(id) &&
            !controlOperations.isActive(id) &&
            !activeAgentRuns.has(id) &&
            !validationAbortControllers.has(id) &&
            !validationResumeRuns.has(id) &&
            !artifactResumeRuns.has(id) &&
            !artifactCompletionRuns.has(id) &&
            !attemptExtensionRuns.has(id),
          isGoal: (id) =>
            deps.launchConfiguration?.read(id)?.intent === 'goal' ||
            Boolean(deps.launchConfiguration?.goals?.get(id)),
          assertGuidanceCollected,
        })
      : undefined;
  const savedWorkDraft = podRepo.savedWorkDrafts
    ? createSavedWorkDraftPr({
        podRepo,
        executionForPod,
        worktreeManager,
        prManagerFactory: rawPrManagerFactory,
        root: path.join(
          process.env.DATA_DIR ?? path.join(process.cwd(), '.autopod-data'),
          'saved-work-drafts',
        ),
        isGoal: (id) =>
          deps.launchConfiguration?.read(id)?.intent === 'goal' ||
          Boolean(deps.launchConfiguration?.goals?.get(id)),
        isIdle: (id) =>
          !controlOperations.isActive(id) &&
          !activeAgentRuns.has(id) &&
          !validationAbortControllers.has(id) &&
          !validationResumeRuns.has(id) &&
          !artifactResumeRuns.has(id) &&
          !artifactCompletionRuns.has(id) &&
          !attemptExtensionRuns.has(id) &&
          !stalledWorkerRecovery?.isActive(id) &&
          !retainedFinalization?.isActive(id) &&
          !checkpointRecovery?.isActive(id),
        scanPublication: repoScanner
          ? (pod, worktree, { baseCommit }) =>
              scanSavedWorkPublication({
                scanner: repoScanner,
                podId: pod.id,
                worktree,
                policy: resolveSecurityScanPolicy(executionForPod(pod).securityScan),
                baseCommit,
              })
          : undefined,
      })
    : undefined;
  const sandboxRecovery = createSandboxRecovery({
    podRepo,
    getContainerManager: () => containerManagerFactory.get('sandbox'),
    isIdle: (id) =>
      !stalledWorkerRecovery?.isActive(id) &&
      !retainedFinalization?.isActive(id) &&
      !controlOperations.isActive(id) &&
      !activeAgentRuns.has(id) &&
      !validationAbortControllers.has(id) &&
      !validationResumeRuns.has(id) &&
      !artifactResumeRuns.has(id) &&
      !artifactCompletionRuns.has(id) &&
      !attemptExtensionRuns.has(id),
    isGoal: (id) =>
      deps.launchConfiguration?.read(id)?.intent === 'goal' ||
      Boolean(deps.launchConfiguration?.goals?.get(id)),
    deleteSession: workspaceDeletion.deleteSession,
    onArchived: (podId) =>
      eventBus.emit({ type: 'pod.disposal_changed', podId, timestamp: new Date().toISOString() }),
    worktreeManager,
  });
  const stalledWorkerRecovery: ReturnType<typeof createStalledWorkerRecovery> | undefined =
    podRepo.stalledRecoveries
      ? createStalledWorkerRecovery({
          podRepo,
          getContainerManager: () => containerManagerFactory.get('local'),
          worktreeManager,
          isIdle: (id) =>
            !controlOperations.isActive(id) &&
            !activeAgentRuns.has(id) &&
            !validationAbortControllers.has(id) &&
            !validationResumeRuns.has(id) &&
            !artifactResumeRuns.has(id) &&
            !artifactCompletionRuns.has(id) &&
            !attemptExtensionRuns.has(id) &&
            !checkpointRecovery?.isActive(id) &&
            !retainedFinalization?.isActive(id),
          isGoal: (id) =>
            deps.launchConfiguration?.read(id)?.intent === 'goal' ||
            Boolean(deps.launchConfiguration?.goals?.get(id)),
          assertGuidanceCollected,
          preserveWorkspace: (pod, archivePath) =>
            syncWorkspaceBack(
              pod.containerId!,
              pod.worktreePath!,
              containerManagerFactory.get('local'),
              pod.id,
              'local',
              { archiveOnly: true, preservedWorkspace: archivePath },
            ).then(() => {}),
          transition,
          emit: emitActivityStatus,
          root: path.join(
            process.env.DATA_DIR ??
              (process.env.DB_PATH
                ? path.dirname(path.resolve(process.env.DB_PATH))
                : path.join(process.cwd(), '.autopod-data')),
            'stalled-worker-recoveries',
          ),
        })
      : undefined;
  const artifactChecksRecovery =
    podRepo.artifactChecks && deps.launchConfiguration
      ? createArtifactChecksRecovery({
          podRepo,
          readLaunch: deps.launchConfiguration.read,
          executionForPod,
          cm: () => containerManagerFactory.get('local'),
          assertGuidanceCollected,
          isIdle: (id) =>
            !controlOperations.isActive(id) &&
            !activeAgentRuns.has(id) &&
            !validationAbortControllers.has(id) &&
            !validationResumeRuns.has(id) &&
            !artifactResumeRuns.has(id) &&
            !artifactCompletionRuns.has(id) &&
            !attemptExtensionRuns.has(id) &&
            !checkpointRecovery?.isActive(id) &&
            !retainedFinalization?.isActive(id) &&
            !stalledWorkerRecovery?.isActive(id),
          root: path.join(
            process.env.DATA_DIR ?? path.join(process.cwd(), '.autopod-data'),
            'artifact-checks',
          ),
          execute: createArtifactChecksExecution({
            podRepo,
            get cm() {
              return containerManagerFactory.get('local');
            },
            network: networkManager,
            prepareEnvironment: deps.launchConfiguration.prepareEnvironment,
            assertCapabilities: deps.launchConfiguration.assertCurrentCapabilities,
            executionForPod,
            reviewer: getEffectiveReviewerConfig,
            reviewerExecutor: getReviewerExecutor,
            engine: validationEngine,
            logger,
          }),
        })
      : undefined;
  const validationHeldDocker = createValidationHeldDockerControl({
    pods: podRepo,
    docker: deps.retainedCleanupDocker,
    isIdle: (id) =>
      !controlOperations.isActive(id) &&
      !activeAgentRuns.has(id) &&
      !validationAbortControllers.has(id) &&
      !validationResumeRuns.has(id) &&
      !artifactResumeRuns.has(id) &&
      !artifactCompletionRuns.has(id) &&
      !attemptExtensionRuns.has(id) &&
      !checkpointRecovery?.isActive(id) &&
      !stalledWorkerRecovery?.isActive(id) &&
      !retainedFinalization?.isActive(id) &&
      !mergePolling.isActive(id),
    isGoal: (id) =>
      deps.launchConfiguration?.read(id)?.intent === 'goal' ||
      Boolean(deps.launchConfiguration?.goals?.get(id)),
  });
  const retainedCleanup =
    podRepo.retainedCleanup &&
    createRetainedCleanup({
      pods: podRepo,
      docker: deps.retainedCleanupDocker,
      heldSelection: validationHeldDocker.cleanupSelection,
      isIdle: (id) =>
        !controlOperations.isActive(id) &&
        !activeAgentRuns.has(id) &&
        !validationAbortControllers.has(id) &&
        !validationResumeRuns.has(id) &&
        !artifactResumeRuns.has(id) &&
        !artifactCompletionRuns.has(id) &&
        !attemptExtensionRuns.has(id) &&
        !checkpointRecovery?.isActive(id) &&
        !stalledWorkerRecovery?.isActive(id) &&
        !retainedFinalization?.isActive(id),
      isGoal: (id) =>
        deps.launchConfiguration?.read(id)?.intent === 'goal' ||
        Boolean(deps.launchConfiguration?.goals?.get(id)),
    });
  const closeFailure = createFailureCloseout({
    pods: podRepo,
    eventBus,
    manager: (target) => containerManagerFactory.get(target),
    isGoal: (id) => deps.launchConfiguration?.read(id)?.intent === 'goal',
    isIdle: (id) =>
      !controlOperations.isActive(id, 'closeFailure') &&
      !activeAgentRuns.has(id) &&
      !validationAbortControllers.has(id) &&
      !validationResumeRuns.has(id) &&
      !artifactResumeRuns.has(id) &&
      !artifactCompletionRuns.has(id) &&
      !attemptExtensionRuns.has(id) &&
      !mergePolling.isActive(id) &&
      !checkpointRecovery?.isActive(id) &&
      !stalledWorkerRecovery?.isActive(id) &&
      !retainedFinalization?.isActive(id),
  });
  const areSandboxDisposalControlsIdle = (id: string) =>
    !validationAbortControllers.has(id) &&
    !validationResumeRuns.has(id) &&
    !artifactResumeRuns.has(id) &&
    !artifactCompletionRuns.has(id) &&
    !attemptExtensionRuns.has(id) &&
    !mergePolling.isActive(id) &&
    !checkpointRecovery?.isActive(id) &&
    !stalledWorkerRecovery?.isActive(id) &&
    !retainedFinalization?.isActive(id);
  const isDisposalExecutionIdle = (id: string) =>
    !controlOperations.isActive(id) &&
    !activeAgentRuns.has(id) &&
    areSandboxDisposalControlsIdle(id);
  return controlOperations.wrap(
    createPodManagerFacade({
      operatorDisposal: createOperatorDisposal({
        pods: podRepo,
        docker: deps.retainedCleanupDocker,
        sandbox: () => containerManagerFactory.get('sandbox'),
        isSandboxIdle: isDisposalExecutionIdle,
        isDockerIdle: isDisposalExecutionIdle,
        areSandboxControlsIdle: (id) =>
          areSandboxDisposalControlsIdle(id) &&
          (activeAgentRuns.get(id)?.taskRunId
            ? !controlOperations.hasControlsBeyondBoundWorker(id)
            : !controlOperations.isActive(id)),
        activeSandboxWorker: (id) => {
          const worker = activeAgentRuns.get(id);
          if (!worker) return undefined;
          return worker.taskRunId
            ? { id: worker.taskRunId, providerOrdinal: worker.providerOrdinal }
            : null;
        },
        isGoal: (id) => deps.launchConfiguration?.read(id)?.intent === 'goal',
        eventBus,
      }),
      closeFailure,
      retainedCleanup,
      validationHeldDocker,
      recoveryFork,
      stalledWorkerRecovery,
      sandboxRecovery,
      retainedFinalization,
      savedWorkDraft,
      checkpointRecovery,
      artifactChecksRecovery,
      acceptFindings,
      sourceAdoption,
      validationExecutionRecovery,
      terminationReconciliation,
      admissionQueries,
      admissionResolved,
      admissionLegacy,
      admissionAnalysis,
      continuationControls,
      processWorkflow,
      agentEventConsumption,
      completionWorkflow,
      operatorMessages,
      approvalWorkflow,
      operatorRejection,
      operatorPause,
      operatorControls,
      operatorKill,
      workspacePromotion,
      workspaceCompletion,
      workspaceBranchSync,
      workspaceRecoveryCommands,
      validationTriggerWorkflow,
      validationRevalidationWorkflow,
      workspaceManualFix,
      touchHeartbeat,
      getEffectiveReviewerConfig,
      buildReviewerExecEnv,
      getReviewerExecutor,
      admissionMemory,
      workspaceDeletion,
      resourcePreviewControls,
      approvalControls,
      podRepo,
      validationEnvironmentForPod,
      executionForPod,
      admissionDependents,
      admissionSeries,
      validationWorkflowControls,
      fixControls,
      resourceNetwork,
      operatorTools,
      retryCreatePr,
      workspaceArtifactObservation,
      providerContinuation,
      workspaceEscapeControls,
      workspaceWatchdog,
    }),
  );
}
