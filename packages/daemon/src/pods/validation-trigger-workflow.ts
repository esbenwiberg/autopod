import type { EscalationRequest, Pod, ReviewBatchResult, ValidationFinding } from '@autopod/shared';
import { AutopodError, generateId } from '@autopod/shared';
import { atomicPodChange } from '../db/unit-of-work.js';
import type { ValidationEngine } from '../interfaces/index.js';
import { detectRecurringFindings, extractFindings } from '../validation/finding-fingerprint.js';
import { reviewerBudgetDiagnostic } from '../validation/operation-diagnostic.js';
import { applyOverrides } from '../validation/override-applicator.js';
import { addTokenUsage } from '../validation/review-synthesizer.js';
import { assertSourceReadyForChecks, isAgentStageInterrupted } from './agent-stage-interruption.js';
import {
  assertBudgetCodingNotInterrupted,
  BUDGET_CONTINUATION_CHECKS_ONLY,
  continueBudgetStoppedCoding,
  isBudgetStopped,
} from './budget-stop.js';
import { AgentContinuationSupersededError } from './continuation-preflight.js';
import { buildCorrectionMessage } from './correction-context.js';
import { assertNoInfrastructureBlocker, persistEscalation } from './escalation-coordinator.js';
import {
  assertCheckedArtifactLaunch,
  assertCheckedArtifactWorkerSettled,
  checkedArtifactFactsPassed,
  checkedArtifactTask,
  externalReviewPendingReason,
} from './external-check-policy.js';
import {
  assertCodingNotHeld,
  heldValidationReason,
  unrelatedCorrectionHeld,
} from './implementation-hold.js';
import { assertAgentTurnNotInterrupted, isInterruptedAgentTurn } from './interrupted-turn.js';
import { RetainedCheckpointReportsError } from './retained-checkpoint-repository.js';
import { resolvePodModel, resolvePodRuntime } from './runtime-resolver.js';
import { isTerminalState } from './state-machine.js';
import { TaskRetryBlockedError } from './task-retry-ledger.js';
import {
  isReviewInfrastructureOnlyFailure,
  isValidationInfrastructureOnlyFailure,
  reviewInfrastructureFailureLabel,
} from './validation-infrastructure.js';
import { captureValidationOwnership, ValidationSupersededError } from './validation-ownership.js';
import {
  assertFailedValidationRecoverable,
  assertValidationExecutionSettled,
  assertValidationMutationSettled,
  captureValidationDispatchGuard,
  guardValidationContainer,
  requiresValidationSettlement,
} from './validation-recovery-policy.js';
import { buildDirtySourceCorrection, ReviewSourceDirtyError } from './validation-review-source.js';
import { observeValidationSource } from './validation-source-evidence.js';
import {
  failedValidationPhases,
  hasPendingFactDecision,
  makeUnexpectedValidationFailureResult,
  summarizeValidationPhases,
} from './validation-workflow-policy.js';
import type {
  AgentRunOutcome,
  ValidationTriggerCaptured,
  ValidationWorkflowCalls,
  ValidationWorkflowLiveDependencies,
} from './validation-workflow-ports.js';
import { ValidationWorkspaceReconcileError } from './validation-workspace.js';
import { waitForContainerReachable } from './workspace-transfer.js';

export function createValidationTriggerWorkflow(
  deps: ValidationWorkflowLiveDependencies,
  captured: ValidationTriggerCaptured,
  savedHostOwner?: () =>
    | Pick<
        ReturnType<typeof import('./saved-host-checks.js').createSavedHostChecks>,
        'verify' | 'finish'
      >
    | undefined,
) {
  const {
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
    finalizeCheckedArtifact,
  } = captured;

  async function triggerValidation(
    this: Pick<
      ValidationWorkflowCalls,
      | 'triggerValidation'
      | 'assertCanRework'
      | 'approveSession'
      | 'consumeAgentEvents'
      | 'handleCompletion'
    >,
    podId: string,
    options?: {
      force?: boolean;
      validationOnly?: boolean;
      continueAttempts?: boolean;
      onReworkQueued?: (generation: number, mode?: 'retained-budget') => void;
    },
  ): Promise<void> {
    assertExecutionTerminationVerified(podId);
    assertNoInfrastructureBlocker(podRepo, podId);
    if (options?.force && !options.validationOnly) assertCodingNotHeld(podRepo, podId);
    let pod = podRepo.getOrThrow(podId);
    const launch = deps.launchConfiguration?.read(podId);
    const checkedArtifact = checkedArtifactTask(pod);
    const checkedArtifactFailed =
      checkedArtifact && ['failed', 'review_required'].includes(pod.status);
    const checkedArtifactRework =
      checkedArtifactFailed && options?.force && !options.validationOnly;
    const checkedArtifactRetry = checkedArtifactFailed && options?.force && options.validationOnly;
    if (checkedArtifact) {
      if (
        !launch ||
        launch.digest !== pod.launchConfigDigest ||
        !launch.work.contract?.externalChecks?.length
      )
        throw new AutopodError(
          'Checked artifact task requires its exact frozen launch.',
          'CONFIG_SNAPSHOT_UNAVAILABLE',
          503,
        );
      assertCheckedArtifactLaunch(launch);
      const externalPending = externalReviewPendingReason(pod);
      if (externalPending && pod.failureReason === externalPending)
        throw new AutopodError(externalPending, 'EXTERNAL_ACCEPTANCE_PENDING', 409);
      if (checkedArtifactRework) {
        this.assertCanRework(podId);
      } else {
        if (checkedArtifactRetry)
          assertFailedValidationRecoverable(pod, podRepo.validationExecutions?.isSettled(pod));
        else if (pod.status !== 'running')
          throw new AutopodError(
            'Use Retry checks or Rework for a failed checked artifact.',
            'INVALID_STATE',
            409,
          );
        assertCheckedArtifactWorkerSettled(pod, podRepo.taskExecutions);
      }
    }
    const isSavedHost = Boolean(podRepo.retainedCheckpoints?.latest(podId)?.savedHost);
    const savedHost = isSavedHost ? savedHostOwner?.() : undefined;
    if (isSavedHost && (!savedHost || !options?.validationOnly || options.force))
      throw new AutopodError(
        'Saved-host checks do not authorize a retry or rework',
        'SAVED_HOST_CHECKS_ONLY',
        409,
      );
    if (pod.completionPolicy === 'accept-findings')
      throw new AutopodError(
        'Research findings have no native validation phases; resume interrupted finalization or launch new work explicitly',
        'FINDINGS_VALIDATION_NOT_APPLICABLE',
        409,
      );
    assertValidationExecutionSettled(pod, podRepo.validationExecutions?.isSettled(pod));
    if (launch?.intent === 'goal') {
      const goal = deps.launchConfiguration?.goals?.get(podId);
      if (goal?.state !== 'achieved' || !goal.executionStopped)
        throw new AutopodError(
          'Native Goal must be achieved before the delivery validation pipeline',
          'GOAL_NOT_ACHIEVED',
          409,
        );
    }
    if (
      options?.force &&
      !options.validationOnly &&
      ['failed', 'review_required', 'validated'].includes(pod.status)
    ) {
      await beginGoalTaskRework(pod, buildManualReworkReason(pod));
      pod = podRepo.getOrThrow(podId);
    }
    const lifecycleGeneration = pod.lifecycleGeneration;
    const lifecycleContainerId = pod.containerId;
    const force = options?.force ?? false;
    if (!force || options?.validationOnly) {
      assertBudgetCodingNotInterrupted(pod);
      assertAgentTurnNotInterrupted(podRepo, pod);
      if (pod.reworkReason !== BUDGET_CONTINUATION_CHECKS_ONLY)
        assertSourceReadyForChecks(pod, podRepo);
    }
    const validationOnly =
      (checkedArtifact && !checkedArtifactRework) ||
      options?.validationOnly ||
      pod.reworkReason === BUDGET_CONTINUATION_CHECKS_ONLY;

    const triggerValidationFromUpdateIntent = () => {
      setImmediate(() =>
        this.triggerValidation(podId).catch((e: unknown) =>
          logger.error({ err: e, podId }, 'update-from-base follow-up validation failed'),
        ),
      );
    };
    // Must be checked before sending correction feedback to the agent.
    const tryConsumeUpdateIntent = (): boolean => {
      if (!pendingUpdateFromBaseIntents.has(podId)) return false;
      pendingUpdateFromBaseIntents.delete(podId);
      runUpdateFromBaseAfterAbort(podId, triggerValidationFromUpdateIntent).catch((e: unknown) =>
        logger.error({ err: e, podId }, 'update-from-base after abort failed'),
      );
      return true;
    };

    // Set only for a budget refusal while admitting a correction for this attempt.
    let correctionBlockedByBudget: string | undefined;
    // Resume the live agent with correction feedback, then re-enter completion.
    const resumeAgentWithCorrection = async (
      current: Pod,
      correctionMessage: string,
      goalRework: boolean,
      attempt: number,
      failedCheck?: 'Tests' | 'Validation',
    ): Promise<boolean> => {
      assertCodingNotHeld(podRepo, podId);
      podRepo.update(podId, { lastCorrectionMessage: correctionMessage });

      // Transition back to running for retry
      transition(current, 'running');

      // Only the runtime may retry a known idempotent setup command.
      // Replaying a whole turn after a timeout is unsafe even before the
      // first event: the provider may have accepted execution already.
      if (!current.containerId) throw new Error(`Pod ${podId} has no container`);
      let outcome: AgentRunOutcome;
      emitActivityStatus(podId, 'Preparing the correction run…');
      try {
        const events = await taskFeedbackEvents(podId, correctionMessage, goalRework);
        outcome = await this.consumeAgentEvents(podId, events, attempt);
      } catch (error) {
        if (failedCheck && error instanceof AutopodError && error.code === 'TASK_BUDGET_EXHAUSTED')
          correctionBlockedByBudget = `${failedCheck} failed. Task token budget blocked automatic correction`;
        if (error instanceof AutopodError && error.code === 'AZURE_SANDBOX_TIMEOUT')
          throw new AutopodError(
            'Agent continuation timed out with an unverified execution outcome. No automatic replay was started; retained workspace and provider history require reconciliation before another turn.',
            'CONTINUATION_OUTCOME_UNVERIFIED',
            409,
          );
        throw error;
      }
      if (outcome === 'stopped') return false;
      await persistRuntimeCredentialsForPod(
        podId,
        'Failed to persist rotated credentials after validation-feedback resume',
      );
      if (outcome !== 'completed') {
        logger.info(
          { podId, attempt, maxAttempts: current.maxValidationAttempts, outcome },
          'Validation retry agent run did not complete',
        );
        return false;
      }
      emitActivityStatus(podId, 'Correction run complete. Preparing to save the workspace…');
      await this.handleCompletion(podId);
      return true;
    };

    // Dirty review source is worker-correctable: while the agent can still be
    // resumed within its attempt budget, name the exact paths instead of parking.
    const returnDirtySourceToAgent = async (
      error: ReviewSourceDirtyError,
      attempt: number,
    ): Promise<boolean> => {
      const current = podRepo.getOrThrow(podId);
      if (
        current.status !== 'validating' ||
        !ownsLifecycle(podId, lifecycleGeneration, lifecycleContainerId) ||
        !current.containerId ||
        current.options.agentMode === 'interactive' ||
        !(force || attempt < current.maxValidationAttempts) ||
        validationOnly ||
        podRepo.completionJournal?.hasImplementationHold(podId) ||
        podRepo.retainedCoding?.isOwner(podId) ||
        podRepo.retainedCheckpoints?.latest(podId)?.binding.continuation?.infrastructure
      )
        return false;
      emitActivityStatus(
        podId,
        `Review source has uncommitted files (${error.summary}) — returning cleanup to the agent (attempt ${attempt}/${current.maxValidationAttempts})`,
      );
      const correctionMessage = buildDirtySourceCorrection(error.changes);
      const goalRework = await beginGoalTaskRework(current, correctionMessage);
      logger.info(
        { podId, attempt, summary: error.summary },
        'Returning dirty review source to agent',
      );
      await resumeAgentWithCorrection(current, correctionMessage, goalRework, attempt);
      return true;
    };

    if (pod.worktreeCompromised) {
      emitActivityStatus(
        podId,
        'Validation blocked — recover the worktree before retrying validation.',
      );
      throw new AutopodError(
        `Pod ${podId} worktree is compromised — recover it before validation`,
        'WORKTREE_COMPROMISED',
        409,
      );
    }

    const profile = resolveEffectiveBoundProfile(pod);

    // When force-reworking from a terminal state, re-provision the pod from scratch
    // instead of trying to restart a potentially stale container. Docker Desktop's VirtioFS
    // mounts can break after long idle periods, making the old container unreachable.
    const fromTerminal =
      pod.status === 'failed' ||
      pod.status === 'review_required' ||
      pod.status === 'killed' ||
      pod.status === 'validated';
    // Interactive pods can always be re-provisioned: no agent, no validation, no worktree required.
    const isInteractive = pod.options.agentMode === 'interactive';
    if (force && !options?.validationOnly && fromTerminal && isBudgetStopped(pod)) {
      await continueBudgetStoppedCoding(pod, this, {
        repo: podRepo,
        container: containerManagerFactory.get(pod.executionTarget),
        transition,
        taskFeedbackEvents,
        persistRuntimeCredentialsForPod,
        emitActivityStatus,
        ...(options?.onReworkQueued ? { onReworkQueued: options.onReworkQueued } : {}),
      });
      return;
    }
    if (
      force &&
      !validationOnly &&
      fromTerminal &&
      (pod.worktreePath || isInteractive || !pod.containerId)
    ) {
      this.assertCanRework(podId);
      emitActivityStatus(podId, 'Re-provisioning pod with fresh container…');

      // An interrupted turn whose verified-stop preservation did not complete still
      // holds unfinished edits only inside its Docker container (#648). Preserve it
      // like a sandbox before teardown; failure retains the container. The recorded
      // reason is generation-independent, so a refused Rework can be retried.
      const unpreservedInterruptedTurn =
        !isInteractive &&
        pod.executionTarget !== 'sandbox' &&
        !pod.finalization?.sourcePreservedAt &&
        isInterruptedAgentTurn(podRepo, pod);

      // An interrupted local worker's uncommitted/untracked source may exist only
      // in its container's /workspace overlay. (Validation-stage failures were
      // already synced and committed at completion; re-syncing them could import
      // validation-generated files.) Removing the container below would
      // discard it, so copy it to the host worktree first (idempotent when the
      // agent-failure path already preserved it). A container Docker reports as
      // already gone has nothing left to copy; an unknown status fails closed.
      let preserveLocalFailedWorker =
        !isInteractive &&
        pod.executionTarget === 'local' &&
        (isAgentStageInterrupted(podRepo, pod) || unpreservedInterruptedTurn) &&
        !!pod.containerId &&
        !!pod.worktreePath;
      // The worker ledger and finalization journal are keyed by generation. Keep
      // that identity until a local copy succeeds so retries see the same run.
      // Other Reworks still fence stale cleanup before their first await.
      const assertCurrent = preserveLocalFailedWorker
        ? captureValidationDispatchGuard(podRepo, pod)
        : undefined;
      let reworkGeneration = assertCurrent
        ? pod.lifecycleGeneration
        : podRepo.incrementLifecycleGeneration(podId);
      validationAbortControllers.get(podId)?.abort();
      if (preserveLocalFailedWorker && pod.containerId) {
        const status = await containerManagerFactory
          .get(pod.executionTarget)
          .getStatus(pod.containerId)
          .catch(() => 'unknown' as const);
        assertCurrent?.();
        if (status === 'deleted') {
          preserveLocalFailedWorker = false;
          emitActivityStatus(
            podId,
            'Old container no longer exists — Rework continues from the host worktree; container-only changes could not be recovered.',
          );
        }
      }
      if (
        (!isInteractive &&
          pod.executionTarget === 'sandbox' &&
          pod.containerId &&
          pod.worktreePath) ||
        preserveLocalFailedWorker
      ) {
        try {
          await preservePodWorkspace(
            { ...pod, lifecycleGeneration: reworkGeneration },
            'forced Rework',
          );
        } catch (preserveErr) {
          emitActivityStatus(
            podId,
            'Rework blocked — the old workspace could not be preserved. The container was retained for recovery.',
          );
          throw new AutopodError(
            `Pod ${podId} workspace could not be preserved before Rework: ${preserveErr instanceof Error ? preserveErr.message : String(preserveErr)}`,
            'WORKSPACE_SYNC_FAILED',
            409,
          );
        }
      }

      if (assertCurrent) {
        assertCurrent();
        reworkGeneration = podRepo.incrementLifecycleGeneration(podId);
      }

      // Kill the old container with the same hard ceiling used by terminal cleanup.
      // Azure sandbox deletion can stall while polling the data plane; rework must
      // still clear the stale container reference and return to the provisioning queue.
      await killSidecarsForPod(podId);
      await cleanupTestRunBranches(podId);
      await cleanupContainer(pod, 'Rework');
      // The new container will be attached to a freshly-created per-pod
      // bridge below; blow away any stale bridge from the prior attempt.
      await destroyPodNetwork(podId);

      const failedBeforeAgentWork =
        pod.status === 'failed' &&
        // A recorded worker reservation is enough to retain its existing source.
        // Missing session/token/summary telemetry does not prove no work happened.
        (podRepo.workerRetries?.state(podId).admissionCount ?? 0) === 0 &&
        pod.validationAttempts === 0 &&
        pod.lastValidationResult === null &&
        pod.taskSummary === null &&
        pod.claudeSessionId === null &&
        pod.codexSessionId === null &&
        pod.piSessionId === null &&
        pod.prUrl === null;
      const recoveryWorktreePath = failedBeforeAgentWork ? null : (pod.worktreePath ?? null);

      // Re-queue through processPod. Preserve the worktree only when the
      // previous run got far enough that it may contain agent-authored work.
      // Setup-only failures (image pull, provider auth, registry probes, etc.)
      // need a fresh baseline; otherwise a persistent hosted daemon can
      // resurrect stale VM worktree/branch state and show it as this run's diff.
      // Clear claudeSessionId so the agent gets a fresh spawn instead of resuming
      // a stale/broken pod context. Set reworkReason so processPod builds
      // a rework-specific prompt instead of the generic "you were interrupted" recovery prompt.
      // Interactive pods don't need a rework prompt — they get a fresh container.
      let blockedPushScan: import('../security/index.js').StoredScan | undefined;
      if (
        !isInteractive &&
        pod.status === 'failed' &&
        pod.failureReason?.includes('Pre-push security scan blocked') &&
        scanRepo
      ) {
        try {
          const latestPushScan = scanRepo.getLatestForPod(pod.id, 'push');
          if (latestPushScan?.decision === 'block') blockedPushScan = latestPushScan;
        } catch (err) {
          logger.warn({ err, podId }, 'Failed to load blocked push scan for manual rework context');
        }
      }
      const reworkReason = isInteractive ? null : buildManualReworkReason(pod, blockedPushScan);
      const runtime = resolvePodRuntime(profile, pod.runtime, logger);
      const model = resolvePodModel(profile, pod.model, runtime, logger);
      const queueRework = () => {
        podRepo.update(podId, {
          runtime,
          model,
          validationAttempts: 0,
          lastValidationResult: null,
          containerId: null,
          worktreePath: recoveryWorktreePath,
          claudeSessionId: null,
          codexSessionId: null,
          piSessionId: null,
          recoveryWorktreePath,
          reworkReason,
          reworkCount: (pod.reworkCount ?? 0) + 1,
          recoveryCount: 0,
          preSubmitReview: null,
          completedAt: null,
          failureReason: null,
          infrastructureFailure: null,
          infrastructureRecoveryCount: pod.infrastructureRecoveryCount,
          ...(failedBeforeAgentWork
            ? {
                filesChanged: 0,
                linesAdded: 0,
                linesRemoved: 0,
                commitCount: 0,
                lastCommitAt: null,
                startCommitSha: null,
              }
            : {}),
        });
        transition(podRepo.getOrThrow(podId), 'queued');
        options?.onReworkQueued?.(reworkGeneration);
        if (podRepo.afterCommit) podRepo.afterCommit(() => enqueueSession(podId));
        else enqueueSession(podId);
      };
      if (options?.onReworkQueued) atomicPodChange(podRepo, queueRework);
      else queueRework();
      logger.info(
        {
          podId,
          worktreePath: pod.worktreePath,
          reworkReason,
          isInteractive,
          previousRuntime: pod.runtime,
          runtime,
          previousModel: pod.model,
          model,
        },
        'Rework: re-queued with fresh container provisioning',
      );
      return;
    }

    const { s1, attempt, validationSuite } = await startValidationAttempt(
      pod,
      profile,
      fromTerminal && !(checkedArtifactRetry && options.continueAttempts),
    );

    const assertPreflight = captureValidationDispatchGuard(podRepo, s1);

    try {
      if (!pod.containerId) {
        throw new Error(`Pod ${podId} has no container — cannot validate`);
      }

      // Restart the container if it was stopped (e.g. after max attempts exhausted)
      if (force) {
        const cm = guardValidationContainer(
          containerManagerFactory.get(pod.executionTarget),
          assertPreflight,
        );
        await cm.start(pod.containerId);
      } else {
        // Guard: if the container exited before we got here (e.g. agent gave up after a
        // push rejection), fail fast with a human-readable message instead of getting a
        // cryptic Docker 409 "container stopped/paused" error from the exec call below.
        const cm = guardValidationContainer(
          containerManagerFactory.get(pod.executionTarget),
          assertPreflight,
        );
        const containerStatus = await cm.getStatus(pod.containerId);
        if (containerStatus === 'unknown') {
          emitActivityStatus(
            podId,
            'Sandbox status is unavailable before validation — waiting for recovery…',
          );
          const recovery = await waitForContainerReachable(pod.containerId, cm, 30_000);
          if (recovery !== 'ready') {
            const result = makeUnexpectedValidationFailureResult(
              podId,
              attempt,
              new Error(`Sandbox status remained ${recovery} before validation could run`),
            );
            result.infrastructureFailure = {
              phase: 'setup',
              code: 'SANDBOX_STATUS_UNAVAILABLE',
              message: `Sandbox status remained ${recovery} before validation could run`,
              retryable: true,
            };
            podRepo.update(podId, { lastValidationResult: result });
            validationRepo?.insert(podId, attempt, result);
            eventBus.emit({
              type: 'pod.validation_completed',
              timestamp: new Date().toISOString(),
              podId,
              result,
            });
            await parkOnValidationInfrastructureFailure(podRepo.getOrThrow(podId), result);
            return;
          }
        } else if (containerStatus !== 'running') {
          throw new Error(
            `Container exited before validation could run — check agent logs for errors (container status: ${containerStatus})`,
          );
        }
      }

      // Sync workspace back before reading diff/commit log from host worktree
      emitActivityStatus(podId, 'Syncing workspace…');
      let validationSyncOk = true;
      if (savedHost) await savedHost.verify(podId, true);
      if (!savedHost && pod.containerId && pod.worktreePath) {
        try {
          if (pod.executionTarget === 'sandbox') {
            const checkpoint = await checkpointSandboxWorkspaceForPod(s1);
            validationSyncOk =
              checkpoint.promoted && checkpoint.materialized && checkpoint.lineageVerified;
          } else {
            const cm = guardValidationContainer(
              containerManagerFactory.get(pod.executionTarget),
              assertPreflight,
            );
            await prepareWorkspaceForValidation(
              pod.containerId,
              pod.worktreePath,
              cm,
              podId,
              pod.executionTarget,
            );
          }
        } catch (err) {
          logger.warn({ err, podId }, 'Failed to sync workspace before validation');
          validationSyncOk =
            err instanceof ValidationWorkspaceReconcileError
              ? false
              : await tryRecoverAfterWorkspaceSyncFailure(s1, err, 'validation');
        }
      }
      if (!validationSyncOk) {
        parkOnWorktreeSyncFailure(
          podId,
          'Workspace sync failed before validation — validation blocked.',
        );
        return;
      }

      let preparedInputs: Awaited<ReturnType<typeof prepareValidationInputs>>;
      try {
        preparedInputs = await prepareValidationInputs(pod, profile, s1, attempt, validationSuite);
      } catch (inputError) {
        if (
          inputError instanceof ReviewSourceDirtyError &&
          (await returnDirtySourceToAgent(inputError, attempt))
        )
          return;
        throw inputError;
      }
      const { validationConfig, previousValidation } = preparedInputs;

      let result: Awaited<ReturnType<typeof validationEngine.validate>>;
      let sourceCertificationBlock: string | undefined;
      const validationController = new AbortController();
      const ownership = claimValidation(pod, validationController);
      const confirmCleanup =
        pod.status === 'running' && !options?.force && !options?.validationOnly
          ? validationConfig.reviewerExecutor?.confirmPriorReviewerCleanup
          : undefined;
      // A status-only terminal change does not erase already completed local
      // evidence. This grants metadata publication only, never checkpoint/exec.
      const metadataOwnership = captureValidationOwnership(s1, {
        statuses: ['validating', 'killing', 'killed', 'complete'],
        readCurrent: () => podRepo.getOrThrow(podId),
        isCurrentInvocation: () => validationAbortControllers.get(podId) === validationController,
        hasPendingDecision: () => false,
      });
      try {
        result = await validateWithInfrastructureRetries(
          confirmCleanup
            ? {
                ...validationConfig,
                confirmPriorReviewerCleanup: () =>
                  confirmCleanup(ownership.assertCurrent, validationController.signal),
              }
            : validationConfig,
          validationController,
          buildPhaseEventCallbacks(podId, { config: validationConfig, profile }),
          'Validation engine threw unexpectedly',
          ownership,
          (detail) => {
            sourceCertificationBlock = detail;
          },
        );
        ownership.assertCurrent();
        emitActivityStatus(podId, 'Validation checks finished — finalizing result…');
        if (savedHost) {
          if (!requiresValidationSettlement({ lastValidationResult: result }))
            await savedHost.verify(podId, true);
          savedHost.finish(podId, result);
          return;
        }
        validationSyncOk = await collectValidationEvidence(
          podId,
          s1,
          result,
          validationSyncOk,
          () => {
            const current = metadataOwnership.assertCurrent();
            if (!isTerminalState(current.status) && current.status !== 'killing')
              ownership.assertCurrent();
            assertExecutionTerminationVerified(podId);
            assertValidationMutationSettled(podRepo, podId);
          },
          ownership.assertCurrent,
        );
        const collectedOwner = metadataOwnership.assertCurrent();
        if (!isTerminalState(collectedOwner.status) && collectedOwner.status !== 'killing')
          ownership.assertCurrent();
      } finally {
        if (validationAbortControllers.get(podId) === validationController)
          validationAbortControllers.delete(podId);
      }

      if (!ownsLifecycle(podId, lifecycleGeneration, lifecycleContainerId)) {
        logger.info(
          { podId, containerId: lifecycleContainerId, generation: lifecycleGeneration },
          'Discarded stale lifecycle validation result',
        );
        return;
      }

      const validationRecord = publishValidationResult(podId, attempt, result);

      let s2 = podRepo.getOrThrow(podId);

      // Pod may have been killed while validation was running — bail out
      if (isTerminalState(s2.status) || s2.status === 'killing') {
        logger.info(
          { podId, status: s2.status },
          'Pod killed during validation, skipping post-validation',
        );
        return;
      }

      // Emit detailed validation result
      emitActivityStatus(
        podId,
        `Validation ${result.overall} — ${summarizeValidationPhases(result)}`,
      );

      // Surface review feedback so the user can see why it failed
      if (result.taskReview && result.taskReview.status !== 'pass') {
        if (result.taskReview.reasoning) {
          emitActivityStatus(podId, `Review: ${result.taskReview.reasoning}`);
        }
        for (const issue of result.taskReview.issues) {
          emitActivityStatus(podId, `  → ${issue}`);
        }
      }

      // Native termination evidence is independent of overall, dismissals and waivers.
      if (
        requiresValidationSettlement({ lastValidationResult: result }) ||
        result.operationDiagnostic?.operation === 'workspace_source_probe' ||
        result.operationDiagnostic?.operation === 'reviewer_budget' ||
        (result.infrastructureFailure &&
          (result.operationDiagnostic?.operation === 'reviewer_allocate' ||
            result.operationDiagnostic?.operation === 'reviewer_execution'))
      ) {
        await parkOnValidationInfrastructureFailure(s2, result);
        return;
      }
      assertValidationMutationSettled(podRepo, podId);

      const holdReason = heldValidationReason(podRepo, s2, result);
      if (
        holdReason &&
        !(
          isValidationInfrastructureOnlyFailure(result) || isReviewInfrastructureOnlyFailure(result)
        )
      ) {
        const reason = `${holdReason}${validationSyncOk ? ' Source and checks retained.' : ' Source sync not verified; original resources and reports retained.'}`;
        transition(s2, 'failed', { failureReason: reason });
        emitActivityStatus(podId, reason);
        return;
      }

      if (checkedArtifactTask(s2)) {
        // Only this attempt's unmodified result can trigger artifact collection.
        // Never feed an external execution gap back to the coding agent.
        if (isValidationInfrastructureOnlyFailure(result)) {
          await parkOnValidationInfrastructureFailure(s2, result);
        } else if (isReviewInfrastructureOnlyFailure(result)) {
          await parkOnReviewInfrastructureFailure(s2);
        } else if (
          result.overall === 'pass' &&
          validationSyncOk &&
          validationConfig.reviewSource &&
          checkedArtifactFactsPassed(s2, result) &&
          (!launch?.workflow.validationPhases.includes('review') ||
            result.taskReview?.status === 'pass')
        ) {
          await finalizeCheckedArtifact(s2, validationConfig.reviewSource);
        } else {
          const reason = validationSyncOk
            ? 'Configured artifact checks did not produce all required passing evidence. Original work retained.'
            : 'Could not verify the checked artifact source. Original work retained.';
          transition(s2, 'review_required', { failureReason: reason });
          emitActivityStatus(podId, reason);
        }
        return;
      }

      // ── Validation overrides: apply existing dismissals, detect recurring findings ──
      let effectiveResult = result;
      if (s2.validationOverrides && s2.validationOverrides.length > 0) {
        effectiveResult = applyOverrides(result, s2.validationOverrides);
        if (effectiveResult.overall !== result.overall) {
          logger.info(
            {
              podId,
              originalOverall: result.overall,
              patchedOverall: effectiveResult.overall,
            },
            'Validation overrides changed overall result',
          );
          emitActivityStatus(podId, 'Human overrides applied — re-evaluated result');
        }
      }

      // Container/data-plane failures are daemon infrastructure, not agent work.
      if (isValidationInfrastructureOnlyFailure(effectiveResult)) {
        if (tryConsumeUpdateIntent()) return;
        await parkOnValidationInfrastructureFailure(s2, effectiveResult);
        return;
      }

      // Reviewer process failures are daemon infrastructure, not agent work.
      if (isReviewInfrastructureOnlyFailure(effectiveResult)) {
        if (tryConsumeUpdateIntent()) return;
        await parkOnReviewInfrastructureFailure(s2);
        return;
      }

      // Retry-cycle review findings need an independent council on the same
      // frozen bytes before they can trigger another correction or escalation.
      if (effectiveResult.overall === 'fail' && previousValidation) {
        const previousResult = previousValidation.result;

        if (previousResult) {
          const currentFindings = extractFindings(effectiveResult);
          const previousFindings = extractFindings(previousResult);
          const reviewCandidates = currentFindings.filter(
            (finding) => finding.source === 'task_review',
          );
          const recurring = detectRecurringFindings(reviewCandidates, previousFindings);
          const retryBatchHealthy = effectiveResult.taskReview?.reviewBatch?.quality === 'healthy';
          const closureStatus =
            effectiveResult.taskReview?.reviewBatch?.closureVerification?.status;
          const closureConclusive = closureStatus === undefined || closureStatus === 'completed';

          if (reviewCandidates.length > 0 && retryBatchHealthy && closureConclusive) {
            logger.info(
              {
                podId,
                candidateCount: reviewCandidates.length,
                recurringCount: recurring.length,
                attempt,
              },
              'Retry validation findings require independent confirmation',
            );
            emitActivityStatus(
              podId,
              `${reviewCandidates.length} retry finding(s) detected — confirming with an independent council`,
            );

            // Re-run only a fresh council. Deterministic evidence is already
            // durable for this exact attempt; a second opinion must not execute
            // the suite or revive the broad discovery reviewer.
            let hoistedResult: typeof effectiveResult | null = null;
            let hoistError: unknown;
            let confirmedRecurring: ValidationFinding[] = [];
            let confirmedNew: ValidationFinding[] = [];
            let adjudicationReviewBatch: ReviewBatchResult | undefined;
            const recurringIds = new Set(recurring.map((finding) => finding.id));
            const candidateIds = new Set(reviewCandidates.map((finding) => finding.id));
            const candidateFindingIds = [...candidateIds].sort();
            const originalReviewBatchId = effectiveResult.taskReview?.reviewBatch?.id;
            const councilController = new AbortController();
            const councilOwnership = claimValidation(pod, councilController);
            try {
              const reviewConfig: Parameters<ValidationEngine['validate']>[0] = {
                ...validationConfig,
                reviewDepth: 'deep',
                reviewOnly: true,
                councilOnly: true,
                preSubmitReview: null,
                // This is an independent adjudication of the current bytes,
                // not another ledger-reconciliation pass. Reusing the prior
                // batch here can carry the same historical finding into both
                // opinions without either reviewer rediscovering the defect.
                priorReviewBatch: undefined,
                skipPhases: ['setup', 'lint', 'sast', 'build', 'test', 'health', 'pages', 'facts'],
              };
              await recordValidationProvenance(
                reviewConfig,
                'review',
                councilOwnership.assertCurrent,
              );
              councilOwnership.assertCurrent();
              const reviewPod = councilOwnership.assertCurrent();
              const reviewCm = containerManagerFactory.get(reviewPod.executionTarget);
              const reviewSource = podRepo.validationSources
                ? await observeValidationSource(reviewCm, reviewPod)
                : null;
              councilOwnership.assertCurrent();
              const reviewRefusal: { diagnostic?: ReturnType<typeof reviewerBudgetDiagnostic> } =
                {};
              const reviewOnly = await validationEngine.validate(
                withReviewerLaunchPreflight(reviewConfig, councilOwnership),
                (phase) => {
                  if (councilOwnership.isCurrent()) emitActivityStatus(podId, phase);
                },
                councilController.signal,
                ownedValidationCallbacks(councilOwnership, {
                  ...buildPhaseEventCallbacks(podId),
                  onReviewerBudgetRefused: (error) => {
                    reviewRefusal.diagnostic ??= reviewerBudgetDiagnostic(reviewPod, error);
                  },
                }),
              );
              const current = councilOwnership.assertCurrent();
              if (
                reviewRefusal.diagnostic &&
                reviewOnly.infrastructureFailure?.phase === 'review'
              ) {
                // A refused second opinion cannot accept, dismiss, or replace primary findings.
                const heldResult: typeof result = {
                  ...result,
                  overall: 'fail',
                  reviewSkipReason: reviewOnly.reviewSkipReason,
                  reviewSkipKind: reviewOnly.reviewSkipKind,
                  infrastructureFailure: reviewOnly.infrastructureFailure,
                  operationDiagnostic: reviewRefusal.diagnostic,
                  reviewTokenUsage: addTokenUsage(
                    result.reviewTokenUsage ?? result.taskReview?.tokenUsage,
                    reviewOnly.reviewTokenUsage,
                  ),
                  duration: result.duration + reviewOnly.duration,
                };
                podRepo.update(podId, { lastValidationResult: heldResult });
                if (validationRecord) validationRepo?.updateResult(validationRecord.id, heldResult);
                await parkOnValidationInfrastructureFailure(current, heldResult);
                return;
              }
              if (
                isReviewInfrastructureOnlyFailure(reviewOnly) ||
                reviewOnly.taskReview?.reviewBatch?.quality !== 'healthy'
              ) {
                throw new Error('Independent retry-finding council did not complete healthily');
              }
              const independentFindings = extractFindings(reviewOnly);
              const confirmed = independentFindings.filter((finding) =>
                candidateIds.has(finding.id),
              );
              const confirmedIds = new Set(confirmed.map((finding) => finding.id));
              confirmedRecurring = confirmed.filter((finding) => recurringIds.has(finding.id));
              confirmedNew = confirmed.filter((finding) => !recurringIds.has(finding.id));
              adjudicationReviewBatch = reviewOnly.taskReview?.reviewBatch;
              const primaryTaskReview = effectiveResult.taskReview;
              const hasUnmetRequirements =
                primaryTaskReview?.requirementsCheck?.some((item) => !item.met) ?? false;
              const combinedReviewUsage = addTokenUsage(
                primaryTaskReview?.tokenUsage,
                reviewOnly.taskReview?.tokenUsage,
              );
              const adjudicatedTaskReview = primaryTaskReview
                ? {
                    ...primaryTaskReview,
                    status:
                      confirmed.length > 0 || hasUnmetRequirements
                        ? ('fail' as const)
                        : ('pass' as const),
                    reasoning:
                      confirmed.length > 0
                        ? `Independent council confirmed ${confirmed.length} retry finding(s).`
                        : 'Independent council did not reproduce any retry finding.',
                    issues: reviewCandidates
                      .filter((finding) => confirmedIds.has(finding.id))
                      .map((finding) => finding.description),
                    ...(combinedReviewUsage ? { tokenUsage: combinedReviewUsage } : {}),
                    ...(primaryTaskReview.reviewBatch
                      ? {
                          reviewBatch: {
                            ...primaryTaskReview.reviewBatch,
                            ledger: primaryTaskReview.reviewBatch.ledger?.filter(
                              (entry) =>
                                !candidateIds.has(entry.semanticId) ||
                                confirmedIds.has(entry.semanticId),
                            ),
                            adjudication: {
                              kind: 'recurrence-hoist' as const,
                              ...(originalReviewBatchId ? { originalReviewBatchId } : {}),
                              candidateFindingIds,
                              confirmedFindingIds: [...confirmedIds].sort(),
                            },
                          },
                        }
                      : {}),
                  }
                : null;
              const deterministicFailures = failedValidationPhases(effectiveResult).filter(
                (phase) => phase !== 'review',
              );
              hoistedResult = {
                ...effectiveResult,
                taskReview: adjudicatedTaskReview,
                reviewSkipReason: reviewOnly.reviewSkipReason,
                reviewSkipKind: reviewOnly.reviewSkipKind,
                reviewTokenUsage: combinedReviewUsage,
                duration: effectiveResult.duration + reviewOnly.duration,
                overall:
                  deterministicFailures.length === 0 && adjudicatedTaskReview?.status === 'pass'
                    ? 'pass'
                    : 'fail',
              };
              if (s2.validationOverrides && s2.validationOverrides.length > 0) {
                hoistedResult = applyOverrides(hoistedResult, s2.validationOverrides);
              }
              if (hoistedResult.overall === 'pass' && reviewSource && podRepo.validationSources) {
                const afterReview = await observeValidationSource(
                  reviewCm,
                  councilOwnership.assertCurrent(),
                );
                councilOwnership.assertCurrent();
                if (afterReview)
                  podRepo.validationSources.adjudicate(
                    councilOwnership.assertCurrent(),
                    resolveEffectiveBoundProfile(reviewPod),
                    reviewSource,
                    afterReview,
                    effectiveResult,
                    reviewOnly,
                    hoistedResult,
                  );
              }
              // Persist the second opinion even when it remains blocking.
              podRepo.update(podId, { lastValidationResult: hoistedResult });
              // The first pass for this attempt is already recorded. Replace
              // exactly that immutable history row with its adjudicated result.
              if (validationRecord) {
                validationRepo?.updateResult(validationRecord.id, hoistedResult);
              }
            } catch (err) {
              councilOwnership.assertCurrent();
              hoistError = err;
              logger.warn({ err, podId }, 'Auto-hoist deeper review failed');
            } finally {
              if (validationAbortControllers.get(podId) === councilController)
                validationAbortControllers.delete(podId);
            }

            // The review call is asynchronous: honor a concurrent kill or
            // skip-validation update instead of continuing with stale s2.
            s2 = podRepo.getOrThrow(podId);
            if (isTerminalState(s2.status) || s2.status === 'killing') return;
            if (hoistError && !s2.skipValidation) {
              emitActivityStatus(
                podId,
                'Independent retry-finding review failed — moving to review required',
              );
              transition(s2, 'review_required');
              return;
            }
            if (
              hoistedResult &&
              isReviewInfrastructureOnlyFailure(hoistedResult) &&
              !s2.skipValidation
            ) {
              emitActivityStatus(
                podId,
                `${reviewInfrastructureFailureLabel(hoistedResult)} during deeper review — moving to review required`,
              );
              await parkOnReviewInfrastructureFailure(s2);
              return;
            }

            if (hoistedResult && hoistedResult.overall === 'pass') {
              // Independent review did not reproduce the candidates.
              effectiveResult = hoistedResult;
              emitActivityStatus(podId, 'Independent council cleared retry findings');
              logger.info({ podId }, 'Independent council cleared retry findings');
            } else {
              // Recurring findings need a human decision; confirmed new
              // findings continue through ordinary correction.
              if (confirmedRecurring.length > 0) {
                emitActivityStatus(
                  podId,
                  `Deeper review still flagged ${confirmedRecurring.length} recurring finding(s) — escalating to human`,
                );

                const adjudicationBatch = adjudicationReviewBatch;

                const escalation: EscalationRequest = {
                  id: generateId(12),
                  podId,
                  type: 'validation_override',
                  timestamp: new Date().toISOString(),
                  payload: {
                    findings: confirmedRecurring,
                    attempt,
                    maxAttempts: s2.maxValidationAttempts,
                    adjudication: {
                      ...(adjudicationBatch?.reviewedHead
                        ? { reviewedHead: adjudicationBatch.reviewedHead }
                        : {}),
                      ...(adjudicationBatch?.diffHash
                        ? { diffHash: adjudicationBatch.diffHash }
                        : {}),
                      ...(originalReviewBatchId ? { originalReviewBatchId } : {}),
                      ...(adjudicationBatch?.id
                        ? { adjudicationReviewBatchId: adjudicationBatch.id }
                        : {}),
                      candidateFindingIds,
                      confirmedFindingIds: confirmedRecurring.map((finding) => finding.id).sort(),
                    },
                  },
                  response: null,
                };

                persistEscalation(podRepo, escalationRepo, escalation, () => {
                  transition(s2, 'awaiting_input', {
                    pendingEscalation: escalation,
                    escalationCount: s2.escalationCount + 1,
                  });
                });

                logger.info(
                  {
                    podId,
                    escalationId: escalation.id,
                    findingCount: confirmedRecurring.length,
                  },
                  'Validation override escalation created — waiting for human',
                );
                return; // Wait for human response via sendMessage()
              }
              if (confirmedNew.length > 0) {
                emitActivityStatus(
                  podId,
                  `Independent council confirmed ${confirmedNew.length} new retry finding(s)`,
                );
              }
              // Only primary retry findings reproduced by the independent
              // council remain actionable. Findings first seen by the second
              // opinion are evidence, never a fresh correction-cycle veto.
              if (hoistedResult) effectiveResult = hoistedResult;
            }
          }
        }
      }

      // Downstream persistence, PR metadata, and advisory QA must all use the
      // independently adjudicated result rather than the pre-adjudication pass.
      result = effectiveResult;

      // Skip-validation may have been toggled while this run was in flight — bypass result.
      const skip = podRepo.approvalRewrites?.latest(s2)
        ? null
        : applySkipValidationDecision(s2, result);
      const skipValidatedPod = skip instanceof Promise ? await skip : skip;
      if (skipValidatedPod) {
        if (
          skipValidatedPod.status === 'validated' &&
          !skipValidatedPod.validationWaiver?.manualDelivery
        )
          maybeTriggerDependents(skipValidatedPod);
        return;
      }

      if (hasPendingFactDecision(effectiveResult)) {
        emitActivityStatus(
          podId,
          'Required fact pending human decision — moving to review required',
        );
        transition(s2, 'review_required');

        if (s2.containerId) {
          try {
            emitActivityStatus(podId, 'Stopping post-validation container…');
            await stopSandboxPreviewProxy(podId);
            const cm = containerManagerFactory.get(s2.executionTarget);
            await cm.stop(s2.containerId);
            logger.info({ podId }, 'Container stopped while awaiting fact deviation decision');
          } catch (stopErr) {
            logger.warn({ err: stopErr, podId }, 'Failed to stop container post-validation');
          }
        }
        return;
      }

      if (isReviewInfrastructureOnlyFailure(effectiveResult)) {
        emitActivityStatus(
          podId,
          `${reviewInfrastructureFailureLabel(effectiveResult)} — retry budget exhausted, moving to review required`,
        );
        transition(s2, 'review_required');

        if (s2.containerId) {
          try {
            emitActivityStatus(podId, 'Stopping post-validation container…');
            await stopSandboxPreviewProxy(podId);
            const cm = containerManagerFactory.get(s2.executionTarget);
            await cm.stop(s2.containerId);
            logger.info(
              { podId },
              'Container stopped after review infrastructure retries exhausted',
            );
          } catch (stopErr) {
            logger.warn({ err: stopErr, podId }, 'Failed to stop container post-validation');
          }
        }
        return;
      }

      if (effectiveResult.overall === 'pass') {
        // Review overrides/adjudication cannot turn missing held fact evidence
        // into a passing required check.
        const reason = heldValidationReason(podRepo, s2, effectiveResult);
        if (reason) {
          transition(s2, 'failed', { failureReason: reason });
          emitActivityStatus(podId, reason);
          return;
        }
        await completeValidationPass.call(this, {
          podId,
          pod,
          profile,
          s2,
          result,
          validationSyncOk,
          attempt,
          validationConfig,
          validationRecord,
          sourceCertificationBlock,
        });
      } else if (force || attempt < s2.maxValidationAttempts) {
        if (tryConsumeUpdateIntent()) return;

        if (podRepo.completionJournal?.hasImplementationHold(podId)) {
          transition(s2, 'failed', { failureReason: unrelatedCorrectionHeld });
          emitActivityStatus(podId, unrelatedCorrectionHeld);
          return;
        }
        if (
          validationOnly ||
          podRepo.retainedCoding?.isOwner(podId) ||
          podRepo.retainedCheckpoints?.latest(podId)?.binding.continuation?.infrastructure
        ) {
          emitActivityStatus(podId, 'Validation-only resume failed — agent rework was not started');
          transition(s2, 'failed');
          return;
        }

        emitActivityStatus(
          podId,
          `Validation failed (attempt ${attempt}/${s2.maxValidationAttempts}) — retrying`,
        );
        // Build correction message with structured feedback for the agent
        emitActivityStatus(podId, 'Sending validation feedback to agent…');
        const cm = containerManagerFactory.get(s2.executionTarget);
        let correctionMessage = await buildCorrectionMessage(s2, profile, effectiveResult, cm);
        const goalRework = await beginGoalTaskRework(s2, correctionMessage);

        // Flush overrides that arrived during the await above (race window: pod was still
        // `validating` so the override route couldn't queue a nudge for a running agent)
        const raceOverrides = deps.pendingOverrideRepo?.flush(podId) ?? [];
        if (raceOverrides.length > 0) {
          const merged = mergeOverrides(s2.validationOverrides ?? [], raceOverrides);
          podRepo.update(podId, { validationOverrides: merged });
          const overrideLines = raceOverrides.map((o) => {
            const detail =
              o.action === 'guidance' && o.guidance
                ? `Guidance: ${o.guidance}`
                : `Dismissed${o.reason ? `: ${o.reason}` : ''}`;
            return `- "${o.description}" — ${detail}`;
          });
          correctionMessage += `\n\n### Overridden Findings (a human reviewed these — do NOT address them)\n${overrideLines.join('\n')}`;
        }

        const failedCheck = effectiveResult.test?.status === 'fail' ? 'Tests' : 'Validation';
        if (
          !(await resumeAgentWithCorrection(
            s2,
            correctionMessage,
            goalRework,
            attempt,
            failedCheck,
          ))
        )
          return;

        logger.info(
          {
            podId,
            attempt,
            maxAttempts: s2.maxValidationAttempts,
          },
          'Retrying after validation failure',
        );
      } else {
        if (tryConsumeUpdateIntent()) return;

        emitActivityStatus(
          podId,
          `Validation failed — max attempts (${s2.maxValidationAttempts}) exhausted, needs review`,
        );
        transition(s2, 'review_required');

        // Stop the container (not remove) so it can be restarted for preview
        if (s2.containerId) {
          try {
            emitActivityStatus(podId, 'Stopping post-validation container…');
            await stopSandboxPreviewProxy(podId);
            const cm = containerManagerFactory.get(s2.executionTarget);
            await cm.stop(s2.containerId);
            logger.info({ podId }, 'Container stopped after max validation attempts');
          } catch (stopErr) {
            logger.warn({ err: stopErr, podId }, 'Failed to stop container post-validation');
          }
        }
      }
    } catch (err) {
      if (savedHost || err instanceof RetainedCheckpointReportsError) throw err;
      if (
        err instanceof AgentContinuationSupersededError ||
        err instanceof ValidationSupersededError
      )
        return;
      logger.error({ err, podId }, 'Validation error');
      // The shared consumer/preservation owner retains current reports and
      // unknown exits. Do not overwrite its state or stop retained resources.
      if (podRepo.hasInfrastructureBlocker?.(podId)) return;
      const s2 = podRepo.getOrThrow(podId);
      if (err instanceof TaskRetryBlockedError) {
        await parkOnRetryAdmission(s2, err);
        return;
      }

      if (isParkedHostPushRecovery(s2)) {
        logger.info({ podId, status: s2.status }, 'Validation error already parked for retry');
        return;
      }
      if (s2.status === 'validated' && s2.linkedPodId) {
        parkFixPodDeliveryFailure(s2, err);
        return;
      }

      if (podRepo.validationExecutions?.unsettled(podId) || requiresValidationSettlement(s2)) {
        emitActivityStatus(
          podId,
          'Validation custody remains held; original source and reports retained. Inspect execution recovery evidence before any retry or source mutation.',
        );
        if (s2.status === 'validating') transition(s2, 'review_required');
        return;
      }
      // Pod is still `validating`; runUpdateFromBaseAfterAbort handles status transitions.
      if (tryConsumeUpdateIntent()) return;

      const failureReason = sanitizeFailureReason(
        err,
        correctionBlockedByBudget ?? 'Validation failed before checks could complete',
      );
      emitActivityError(podId, failureReason);
      transition(s2, 'failed', { failureReason });

      // Stop the container (not remove) so it can be restarted for preview
      if (s2.containerId) {
        try {
          emitActivityStatus(podId, 'Stopping post-validation container…');
          await stopSandboxPreviewProxy(podId);
          const cm = containerManagerFactory.get(s2.executionTarget);
          await cm.stop(s2.containerId);
        } catch (stopErr) {
          logger.warn({ err: stopErr, podId }, 'Failed to stop container post-validation');
        }
      }
    }
  }

  return { triggerValidation };
}
