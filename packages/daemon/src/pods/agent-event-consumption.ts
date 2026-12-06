import { setTimeout as sleep } from 'node:timers/promises';
import type {
  RuntimeEvent as AgentEvent,
  Pod,
  ProviderFailureClassification,
} from '@autopod/shared';
import {
  AutopodError,
  budgetCountedTaskTokens,
  describeTaskBudgetUsage,
  PROVIDER_FAILOVER_HANDOFF_PATH,
} from '@autopod/shared';
import { CodexSandboxStartRefusal } from '../containers/codex-sandbox-start-refusal.js';
import { SandboxInfrastructureError } from '../containers/sandbox-api-client.js';
import { atomicPodChange } from '../db/unit-of-work.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import { observeDockerWorker } from '../runtimes/docker-worker-observation-scope.js';
import { providerAccountUnavailableState } from '../runtimes/provider-error-classifier.js';
import type {
  AgentConsumerCaptured,
  AgentExecutionLiveDependencies,
  AgentRunOutcome,
} from './agent-execution-contracts.js';
import {
  agentCompleteEventKey,
  agentPhaseBucketKey,
  hasAlreadyCountedCompleteEvent,
  persistedAgentCompleteEventKeys,
} from './agent-execution-policy.js';
import {
  BUDGET_CONTINUATION_CHECKS_ONLY,
  BUDGET_CONTINUATION_CODING,
  BUDGET_CONTINUATION_PENDING,
} from './budget-stop.js';
import { claudeResultCost } from './claude-cost-cursor.js';
import { assertNoInfrastructureBlocker, isBlockingEscalation } from './escalation-coordinator.js';
import { assertCodingNotHeld } from './implementation-hold.js';
import { TURN_INTERRUPTED_FAILURE_CATEGORY } from './interrupted-turn.js';
import { trackPaginatedWorkspace } from './paginated-workspace-reconciliation.js';
import type { PodUpdates } from './pod-repository.js';
import { getOperationEvidence, getPaginatedTurn } from './process-health-evidence.js';
import { nativeSessionId } from './provider-attempt-policy.js';
import { ProviderAttemptSupersededError } from './provider-attempt-repository.js';
import { waitForRetryBackoff } from './retry-backoff-wait.js';
import { createRuntimeUsageCounter } from './runtime-usage-counter.js';
import { canFail } from './state-machine.js';
import { TaskRetryBlockedError } from './task-retry-ledger.js';
import { ValidationSupersededError } from './validation-ownership.js';
import { workerRetryDeadline } from './worker-retry-deadline.js';
import {
  unavailableWorkerInputs,
  WORKER_RETRY_BACKOFFS_MS,
  workerBindingHash,
} from './worker-retry-history.js';
import { createWorkspaceFileObserver } from './workspace-file-observer.js';
import {
  assessPreUsageProviderRefusal,
  PROVIDER_ACCOUNT_UNAVAILABLE,
} from './zero-work-failure.js';

export function createAgentEventConsumption(
  deps: Pick<
    AgentExecutionLiveDependencies,
    | 'launchConfiguration'
    | 'providerAttemptRepo'
    | 'workerInfrastructureRetryBackoffMs'
    | 'eventRepo'
    | 'workerInfrastructureRetryDelay'
  >,
  captured: AgentConsumerCaptured,
) {
  const {
    podRepo,
    containerManagerFactory,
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
    stopCommitPolling,
    lastEventWriteAt,
  } = captured;

  async function consumeAgentEvents(
    podId: string,
    events: AsyncIterable<AgentEvent>,
    attempt = 0,
    lifecycle?: { generation: number; containerId: string | null; nativeGoal?: boolean },
  ): Promise<AgentRunOutcome> {
    const initialPod = podRepo.getOrThrow(podId);
    if (deps.launchConfiguration?.read(podId)?.intent === 'goal' && !lifecycle?.nativeGoal)
      throw new AutopodError(
        'Native Goals must resume through their native lifecycle',
        'GOAL_NATIVE_RESUME_REQUIRED',
        409,
      );
    const expected = lifecycle
      ? { ...lifecycle }
      : {
          generation: initialPod.lifecycleGeneration,
          containerId: initialPod.containerId,
        };
    const ownsExpectedLifecycle = (): boolean => {
      try {
        const current = podRepo.getOrThrow(podId);
        return (
          current.operatorDisposal?.intent !== 'azure-sandbox-kill' &&
          current.lifecycleGeneration === expected.generation &&
          current.containerId === expected.containerId &&
          current.runtime === initialPod.runtime &&
          current.model === initialPod.model &&
          current.providerIdSnapshot === initialPod.providerIdSnapshot &&
          current.providerAccountIdSnapshot === initialPod.providerAccountIdSnapshot &&
          current.executionTarget === initialPod.executionTarget &&
          current.worktreePath === initialPod.worktreePath
        );
      } catch {
        return false;
      }
    };
    if (!ownsExpectedLifecycle()) return 'stopped';
    const runToken = Symbol(podId);
    let resolveRunSettled: () => void = () => {};
    const runSettled = new Promise<void>((resolve) => {
      resolveRunSettled = resolve;
    });
    const runOwner: {
      token: symbol;
      settled: Promise<void>;
      providerOrdinal?: number;
      taskRunId?: string;
      isCurrent?: () => boolean;
    } = {
      token: runToken,
      settled: runSettled,
    };
    const settleActiveRun = (): void => {
      resolveRunSettled();
      const activeResolver = activeAgentRunResolvers.get(podId);
      if (activeResolver?.token !== runToken) return;
      activeAgentRunResolvers.delete(podId);
      activeAgentRuns.delete(podId);
    };
    const ownsRun = () =>
      activeAgentRuns.get(podId)?.token === runToken &&
      ownsExpectedLifecycle() &&
      (!deps.providerAttemptRepo ||
        (runOwner.providerOrdinal !== undefined &&
          deps.providerAttemptRepo.getActive(podId)?.ordinal === runOwner.providerOrdinal));
    runOwner.isCurrent = ownsRun;
    const runtimeUsageDelta = createRuntimeUsageCounter();
    // The durable cursor belongs to the native session, not the attempt, phase
    // or pod totals. Keep an invocation-local fallback for streams without an ID.
    let localClaudeCursor: { sessionId?: string; total: number } | undefined;
    let claudeResultObserved = false;
    let claudeTokensIncomplete = false;
    // Accuracy describes this pod's counters. Task-wide admission separately
    // checks every member, including the parent of a first-run PR fix pod.
    const priorRunOrAttemptExposure =
      podRepo.taskExecutions?.hasPriorPodAgentUsageExposure?.(podId) ??
      ((podRepo.taskExecutions?.podRunCount?.(podId) ?? 0) > 0 ||
        (deps.providerAttemptRepo?.listRaw(podId).some((p) => p.endedAt !== null) ?? false));
    const priorUsageIncomplete =
      initialPod.tokenTelemetryAccuracy === 'partial' &&
      (initialPod.inputTokens > 0 ||
        initialPod.outputTokens > 0 ||
        initialPod.costUsd > 0 ||
        priorRunOrAttemptExposure);
    const stopUsageWorker = async () => {
      if (!ownsRun()) return;
      try {
        const runtime = captured.runtimeRegistry.get(initialPod.runtime);
        if (!runtime.suspendForUsage) throw new Error('Runtime cannot verify an owned usage stop');
        await runtime.suspendForUsage(podId);
      } catch {
        retainUnverifiedTermination();
        throw new AutopodError(
          'Usage stop could not verify native process termination; source and execution claim retained.',
          'EXEC_EXIT_UNVERIFIED',
          409,
        );
      }
    };
    let budgetStopVerified = false;
    // The runtime proved this turn unfinished after verified termination (#648).
    let turnInterrupted = false;
    let superseded = false;
    let accountFailover = false;
    let eventError: unknown;
    let hasEventError = false;
    let attemptPod: Pod;
    let attemptProfile: PodExecutionSettings;
    let seenCompleteEvents: Set<string>;
    let taskRunId: string | undefined;
    let completionCycle: number | undefined;
    const observeQuestionActivity = (eventAt: string) => {
      if (!ownsRun() || completionCycle === undefined) return;
      try {
        podRepo.completionJournal?.observeQuestionActivity(
          podRepo.getOrThrow(podId),
          completionCycle,
          eventAt,
        );
      } catch (error) {
        // Presentation evidence cannot affect the execution or decision fence.
        logger.warn({ error, podId }, 'Could not record observation while a question was open');
      }
    };
    let workerAdmissionId: string | undefined;
    let workerStartedAt: number | undefined;
    let workerNotBefore: string | undefined;
    let fileObserver: ReturnType<typeof createWorkspaceFileObserver> | undefined;
    let observationFailed = false;
    let terminalObservationSeen = false;
    let processHealthRunOpen = false;
    const paginatedWorkspace =
      initialPod.runtime === 'codex' ? trackPaginatedWorkspace() : undefined;
    let qualityCompletion: Extract<AgentEvent, { type: 'complete' }> | undefined;
    const recordedMutations = new Map<string, string>();
    try {
      const initialized = atomicPodChange(podRepo, () => {
        assertNoInfrastructureBlocker(podRepo, podId);
        const currentPod = podRepo.getOrThrow(podId);
        const currentProfile = resolveEffectiveBoundProfile(currentPod);
        assertCodingNotHeld(podRepo, podId);
        podRepo.completionJournal?.begin(currentPod);
        completionCycle = podRepo.completionJournal?.get(
          podId,
          currentPod.lifecycleGeneration,
        )?.cycle;
        let runId: string | undefined;
        if (podRepo.taskExecutions) {
          podRepo.taskExecutions.register(podId);
          if (completionCycle === undefined)
            throw new Error('Task execution requires a durable completion cycle');
          runId = podRepo.taskExecutions.beginRun(
            podId,
            currentPod.lifecycleGeneration,
            completionCycle,
            {
              runtime: currentPod.runtime,
              model: currentPod.model,
              providerAccountId: currentProfile.providerAccountId ?? null,
              resource: {
                containerId: currentPod.containerId,
                executionTarget: currentPod.executionTarget,
              },
            },
          );
        }
        const workerAdmission = runId
          ? podRepo.workerRetries?.admit(
              podId,
              currentPod.lifecycleGeneration,
              unavailableWorkerInputs,
              workerBindingHash({
                runtime: currentPod.runtime,
                model: currentPod.model,
                providerAccountId: currentProfile.providerAccountId ?? null,
              }),
              [...(deps.workerInfrastructureRetryBackoffMs ?? WORKER_RETRY_BACKOFFS_MS)],
              runId,
            )
          : undefined;
        const providerOrdinal = ensureProviderAttempt(currentPod, currentProfile)?.ordinal;
        // The old budget interruption ends only after the new run, retry grant
        // and provider segment were admitted atomically. Later worker failures
        // must retain their real cause rather than masquerading as another cap.
        if (currentPod.reworkReason === BUDGET_CONTINUATION_PENDING)
          podRepo.update(podId, {
            pauseReason: null,
            failureReason: null,
            reworkReason: BUDGET_CONTINUATION_CODING,
          });
        if (podRepo.retainedCoding?.isOwner(podId)) {
          if (!runId || !workerAdmission || providerOrdinal === undefined)
            throw new Error('Coding requires durable worker/retry/provider accounting');
          const cycle = podRepo.completionJournal?.get(
            podId,
            currentPod.lifecycleGeneration,
          )?.cycle;
          if (cycle === undefined) throw new Error('Coding completion cycle unavailable');
          podRepo.retainedCoding.bindWorker(podId, runId, cycle, providerOrdinal);
        }
        return {
          currentPod: podRepo.getOrThrow(podId),
          currentProfile,
          runId,
          providerOrdinal,
          workerAdmission,
        };
      });
      attemptPod = initialized.currentPod;
      attemptProfile = initialized.currentProfile;
      taskRunId = initialized.runId;
      runOwner.taskRunId = taskRunId;
      workerAdmissionId = initialized.workerAdmission?.id;
      workerNotBefore = initialized.workerAdmission?.notBefore;
      runOwner.providerOrdinal = initialized.providerOrdinal;
      seenCompleteEvents = persistedAgentCompleteEventKeys(deps.eventRepo, podId);
      activeAgentRuns.set(podId, runOwner);
      activeAgentRunResolvers.set(podId, { token: runToken, resolve: resolveRunSettled });
      startCommitPolling(podId);
    } catch (err) {
      if (taskRunId) podRepo.taskExecutions?.finishRun(taskRunId, 'failed', 'initialization');
      if (workerAdmissionId) podRepo.workerRetries?.finish(workerAdmissionId, 'unknown', null);
      settleActiveRun();
      throw err;
    }
    // Legacy/injected managers without the ledger retain the historical empty-stream
    // completion behavior. Production always injects the ledger and fails closed.
    let outcome: AgentRunOutcome = deps.providerAttemptRepo ? 'failed' : 'completed';
    let observedTerminalOutcome: 'completed' | 'failed' | null = null;
    let terminalClassification: ProviderFailureClassification | null = null;
    let executionTerminationUnverified = false;
    let workerEventObserved = false;
    // Any runtime event besides status or the fatal error itself (including usage
    // checkpoints) means this run may have consumed model tokens (#646).
    let modelWorkObserved = false;
    let usageIncompleteObserved = false;
    let finalProofRefused = false;
    let providerRetryNotBefore: string | null = null;
    const retainUnverifiedTermination = () => {
      executionTerminationUnverified = true;
      if (taskRunId) podRepo.taskExecutions?.retainUnverifiedRun(taskRunId);
    };
    /**
     * A provider refusal that ended this pod's only run before any model output
     * provably consumed no tokens: settle it as measured zero so the configured
     * failover is admitted by the task ledger instead of failing at spawn (#646).
     * Anything uncertain keeps the partial accuracy and its budget block.
     */
    const settlePreUsageRefusal = (classification: ProviderFailureClassification): void => {
      if (modelWorkObserved || usageIncompleteObserved || executionTerminationUnverified) return;
      const pod = podRepo.getOrThrow(podId);
      const taskRunCount = podRepo.taskExecutions?.podRunCount?.(podId);
      if (taskRunCount === undefined) return;
      const assessment = assessPreUsageProviderRefusal(pod, classification, {
        taskRunCount,
        eventRepo: deps.eventRepo,
        providerAttemptRepo: deps.providerAttemptRepo,
      });
      if (!assessment.qualifies) {
        logger.info(
          { podId, reason: assessment.reason },
          'Provider refusal token accounting left unsettled',
        );
        return;
      }
      podRepo.update(podId, {
        tokenTelemetryAccuracy: 'complete',
        ...(pod.phaseTokenUsage === null && {
          phaseTokenUsage: { [agentPhaseBucketKey(attempt)]: { inputTokens: 0, outputTokens: 0 } },
        }),
      });
      const source = deps.providerAttemptRepo
        ?.list(podId)
        .findLast((candidate) => candidate.ordinal === runOwner.providerOrdinal);
      emitActivityStatus(
        podId,
        `Provider refused ${source ? `attempt #${source.ordinal} (${source.runtime}/${source.model})` : 'the attempt'} before any model usage; recorded zero token usage.`,
      );
    };
    try {
      if (!ownsRun()) {
        outcome = 'stopped';
        return outcome;
      }
      if (workerNotBefore && Date.parse(workerNotBefore) > Date.now()) {
        await waitForRetryBackoff(
          workerNotBefore,
          deps.workerInfrastructureRetryDelay ?? sleep,
          () => {
            assertNoInfrastructureBlocker(podRepo, podId);
            if (!ownsRun() || pauseIntents.has(podId))
              throw new TaskRetryBlockedError(
                'Worker admission was cancelled or superseded during cooldown',
              );
          },
        );
        if (!ownsRun() || pauseIntents.has(podId))
          throw new TaskRetryBlockedError(
            'Worker admission was cancelled or superseded before execution',
          );
        resolveEffectiveBoundProfile(podRepo.getOrThrow(podId));
      }
      assertNoInfrastructureBlocker(podRepo, podId);
      if (workerAdmissionId) podRepo.workerRetries?.start(workerAdmissionId);
      workerStartedAt = performance.now();
      if (initialPod.containerId) {
        fileObserver = createWorkspaceFileObserver({
          containerManager: containerManagerFactory.get(initialPod.executionTarget),
          containerId: initialPod.containerId,
          isCurrent: () => {
            if (!ownsRun() || pauseIntents.has(podId)) return false;
            const status = podRepo.getOrThrow(podId).status;
            return status === 'running' || status === 'awaiting_input';
          },
          emit: (event) => {
            paginatedWorkspace?.change(event);
            observeQuestionActivity(event.timestamp);
            eventBus.emit({ type: 'pod.agent_activity', timestamp: event.timestamp, podId, event });
          },
          capture: paginatedWorkspace?.capture,
          checkpoint: (terminal) => {
            if (processHealthRunOpen) {
              deps.eventRepo?.insertProcessHealthEvidence(podId, {
                kind: 'observation_checkpoint',
              });
              if (terminal) terminalObservationSeen = true;
            }
          },
          unavailable: () => {
            observationFailed = true;
            logger.warn({ podId }, 'Workspace file observation unavailable or incomplete');
            emitActivityStatus(
              podId,
              'File tracking is incomplete: workspace observation failed; logs may omit edits.',
            );
          },
        });
        // Runtime streams are lazy: baseline after provisioning, before pulling
        // the first event starts the coding worker. Resume establishes a new
        // baseline rather than replaying old edits as new activity.
        await fileObserver.start();
        if (!ownsRun()) return 'stopped';
        if (pauseIntents.has(podId)) {
          outcome = 'paused';
          return outcome;
        }
      }
      // Baseline capture awaits native I/O. A current-lifecycle report may have
      // arrived without changing status or reaching the automatic pause threshold.
      assertNoInfrastructureBlocker(podRepo, podId);
      assertCodingNotHeld(podRepo, podId);
      const workerEvents =
        !lifecycle?.nativeGoal &&
        initialPod.runtime === 'codex' &&
        initialPod.executionTarget === 'local' &&
        initialPod.containerId
          ? observeDockerWorker(events, {
              podId,
              containerId: initialPod.containerId,
              isCurrent: () => {
                try {
                  return (
                    ownsRun() &&
                    !pauseIntents.has(podId) &&
                    ['running', 'awaiting_input'].includes(podRepo.getOrThrow(podId).status)
                  );
                } catch {
                  return false;
                }
              },
            })
          : events;
      for await (const event of workerEvents) {
        workerEventObserved = true;
        const claudeUsage = event.type === 'claude_result_usage';
        if (!claudeUsage && event.type !== 'status' && event.type !== 'error')
          modelWorkObserved = true;
        if (event.type === 'error' && event.usageIncomplete) usageIncompleteObserved = true;
        // Negative termination evidence belongs to this immutable run, even
        // when ordinary events are suppressed by pause or lifecycle replacement.
        if (event.type === 'error' && event.executionTermination === 'unverified')
          retainUnverifiedTermination();
        if (!ownsRun()) {
          logger.info(
            { podId, containerId: expected.containerId, generation: expected.generation },
            'Stopped processing stale lifecycle agent events',
          );
          outcome = 'stopped';
          return outcome;
        }
        if (event.type === 'error' && event.usageIncomplete) {
          const refusal = event.fatal ? event.codexFinalProofRefusal : undefined;
          atomicPodChange(podRepo, () => {
            podRepo.update(podId, { tokenTelemetryAccuracy: 'partial' });
            if (taskRunId && refusal)
              podRepo.taskExecutions?.recordCodexFinalProofRefusal?.(taskRunId, refusal);
          });
          finalProofRefused = Boolean(refusal);
        }
        const claudeSessionReady =
          initialPod.runtime === 'claude' && event.type === 'status' && !!event.sessionId;
        if (
          pauseIntents.has(podId) &&
          event.type !== 'usage' &&
          !claudeUsage &&
          !claudeSessionReady &&
          !finalProofRefused
        ) {
          outcome = 'paused';
          continue;
        }
        if (event.type === 'complete') {
          const completeKey = agentCompleteEventKey(event);
          if (
            seenCompleteEvents.has(completeKey) &&
            hasAlreadyCountedCompleteEvent(podRepo.getOrThrow(podId), attempt, event)
          ) {
            logger.info(
              { podId, timestamp: event.timestamp },
              'Skipping duplicate agent complete event replay',
            );
            continue;
          }
          seenCompleteEvents.add(completeKey);
        }

        if (!processHealthRunOpen) {
          deps.eventRepo?.insertProcessHealthEvidence(podId, { kind: 'run_started' });
          processHealthRunOpen = true;
        }
        if (event.type === 'complete') {
          await fileObserver?.finish();
          if (!ownsRun()) return 'stopped';
          if (pauseIntents.has(podId)) {
            outcome = 'paused';
            continue;
          }
          qualityCompletion = event;
        }
        const evidence = getOperationEvidence(event);
        if (evidence) {
          const mutation =
            evidence.kind === 'activity' && evidence.activity.kind === 'mutation'
              ? evidence.activity
              : null;
          const key =
            mutation?.callId && JSON.stringify([mutation.source, mutation.callId, mutation.path]);
          const previousAction = key ? recordedMutations.get(key) : undefined;
          if (previousAction === undefined) {
            deps.eventRepo?.insertProcessHealthEvidence(podId, evidence);
            if (key && mutation) recordedMutations.set(key, mutation.action);
          } else if (previousAction !== mutation?.action) {
            deps.eventRepo?.insertProcessHealthEvidence(podId, { kind: 'opaque_write' });
          }
        } else if (event.type === 'file_change' && event.source !== 'workspace') {
          // Legacy runtime file notices can represent a tool attempt.
          deps.eventRepo?.insertProcessHealthEvidence(podId, { kind: 'opaque_write' });
        } else if (
          event.type === 'tool_use' &&
          event.output === undefined &&
          /^(bash|shell|exec_command|write_stdin|apply_patch|edit|write|notebookedit)$/i.test(
            event.tool,
          )
        ) {
          deps.eventRepo?.insertProcessHealthEvidence(podId, { kind: 'opaque_write' });
        }
        if (event.type === 'file_change' && fileObserver?.active) {
          // One authoritative observed event per changed path per snapshot,
          // regardless of runtime, avoids native/observer duplicate File rows
          // and does not mistake an attempted native edit for a mutation.
          bumpActivityTimestamp(podId);
          touchHeartbeat(podId);
          continue;
        }
        if (event.type === 'tool_use' || event.type === 'file_change')
          observeQuestionActivity(event.timestamp);
        // Usage checkpoints are runtime metadata, not a new public agent-activity wire type.
        if (event.type !== 'usage' && !claudeUsage)
          eventBus.emit({
            type: 'pod.agent_activity',
            timestamp: event.timestamp,
            podId,
            event,
          });

        bumpActivityTimestamp(podId);

        if (event.type === 'escalation') {
          const pod = podRepo.getOrThrow(podId);
          if (pod.status === 'running' && isBlockingEscalation(event.payload)) {
            const escalationPayload = event.payload.payload;
            const escalationSummary =
              'question' in escalationPayload
                ? escalationPayload.question
                : 'description' in escalationPayload
                  ? escalationPayload.description
                  : 'Agent requested input';
            emitActivityStatus(
              podId,
              `Waiting for human input [${event.escalationType}]: ${escalationSummary}`,
            );
            transition(pod, 'awaiting_input', {
              pendingEscalation: event.payload,
              escalationCount: pod.escalationCount + 1,
            });
          }
        } else if (event.type === 'plan') {
          podRepo.update(podId, {
            plan: { summary: event.summary, steps: event.steps },
          });
        } else if (event.type === 'progress') {
          podRepo.update(podId, {
            progress: {
              phase: event.phase,
              description: event.description,
              currentPhase: event.currentPhase,
              totalPhases: event.totalPhases,
            },
          });
          progressEventRepo?.insert(
            podId,
            event.phase,
            event.description,
            event.currentPhase,
            event.totalPhases,
          );
        } else if (event.type === 'task_summary') {
          podRepo.update(podId, {
            taskSummary: {
              actualSummary: event.actualSummary,
              how: event.how,
              deviations: event.deviations,
              factEvidence: event.factEvidence,
              memoryOutcomes: event.memoryOutcomes,
            },
          });
        } else if (event.type === 'status' && event.sessionId) {
          // Persist session ID to DB for pause/resume survival across daemon restarts
          const sessionPod = podRepo.getOrThrow(podId);
          const activeAttemptBeforeSessionUpdate = deps.providerAttemptRepo?.getActive(podId);
          if (
            activeAttemptBeforeSessionUpdate?.nativeSessionId &&
            activeAttemptBeforeSessionUpdate.nativeSessionId !== event.sessionId
          ) {
            // Provider-attempt identity is append-and-close only. A recovered
            // runtime can accept the requested resume yet report a replacement
            // native session. Close the old segment before recording the new ID
            // instead of attempting to rewrite historical execution identity.
            rotateProviderAttemptForFreshSegment(sessionPod, attemptProfile, true, runToken);
          }
          const sessionUpdate: PodUpdates = {};
          if (sessionPod.runtime === 'claude') sessionUpdate.claudeSessionId = event.sessionId;
          else if (sessionPod.runtime === 'codex') sessionUpdate.codexSessionId = event.sessionId;
          else if (sessionPod.runtime === 'pi') sessionUpdate.piSessionId = event.sessionId;
          if (sessionPod.runtime === 'claude') {
            atomicPodChange(podRepo, () => {
              podRepo.update(podId, sessionUpdate);
              const cursors = podRepo.claudeCostCursor;
              const sessionId = event.sessionId;
              // A new native session is known to start at zero even if the
              // process/daemon dies before it observes the first result.
              if (
                sessionId &&
                sessionId !== sessionPod.claudeSessionId &&
                cursors &&
                cursors.get(podId, sessionId) === undefined
              )
                cursors.set(podId, sessionId, 0);
            });
          } else if (Object.keys(sessionUpdate).length > 0) podRepo.update(podId, sessionUpdate);
          const activeAttempt = deps.providerAttemptRepo?.getActive(podId);
          if (activeAttempt) {
            deps.providerAttemptRepo?.updateActive(podId, {
              expectedOrdinal: runOwner.providerOrdinal,
              nativeSessionId: event.sessionId,
              inputTokens: activeAttempt.inputTokens,
              outputTokens: activeAttempt.outputTokens,
              costUsd: activeAttempt.costUsd,
            });
          }
        } else if (event.type === 'usage' || event.type === 'complete' || claudeUsage) {
          const currentSession = podRepo.getOrThrow(podId);
          let usage: ReturnType<ReturnType<typeof createRuntimeUsageCounter>>;
          let rejectedFinalCounters = false;
          let nextClaudeCursor: number | undefined;
          try {
            if (
              event.type === 'usage' &&
              (!event.usageSegmentId || event.sessionId !== nativeSessionId(currentSession))
            )
              throw new AutopodError(
                'Runtime usage does not match the admitted native session',
                'RUNTIME_USAGE_CONFLICT',
                409,
              );
            if (claudeUsage) {
              if (
                currentSession.runtime !== 'claude' ||
                (event.sessionId && event.sessionId !== currentSession.claudeSessionId)
              ) {
                throw new AutopodError(
                  'Claude result usage does not match the admitted native session',
                  'RUNTIME_USAGE_CONFLICT',
                  409,
                );
              }
              const previous =
                (event.sessionId && podRepo.claudeCostCursor
                  ? podRepo.claudeCostCursor.get(podId, event.sessionId)
                  : undefined) ??
                (localClaudeCursor?.sessionId === event.sessionId
                  ? localClaudeCursor?.total
                  : undefined);
              const cost = claudeResultCost(event, previous);
              nextClaudeCursor = cost.cursor;
              usage = { ...event, costUsd: cost.delta };
              claudeResultObserved = true;
              claudeTokensIncomplete ||=
                event.totalInputTokens === undefined || event.totalOutputTokens === undefined;
              usageIncompleteObserved ||= claudeTokensIncomplete;
              modelWorkObserved ||=
                (usage.totalInputTokens ?? 0) > 0 ||
                (usage.totalOutputTokens ?? 0) > 0 ||
                (usage.costUsd ?? 0) > 0;
              if (
                cost.delta === undefined &&
                event.cumulativeCostUsd !== undefined &&
                event.cumulativeCostUsd > 0
              )
                logger.warn(
                  { podId },
                  'Claude result cost is missing a usable baseline or native delta',
                );
            } else {
              try {
                usage = runtimeUsageDelta(event);
              } catch (error) {
                if (
                  event.type !== 'complete' ||
                  !(error instanceof AutopodError) ||
                  error.code !== 'RUNTIME_USAGE_CONFLICT'
                )
                  throw error;
                // Completion belongs to the turn, not its accounting attachment.
                // Keep previously charged checkpoints; never charge a disputed remainder.
                usage = {};
                rejectedFinalCounters = true;
                logger.warn(
                  { podId },
                  'Ignoring invalid final usage; keeping measured usage partial',
                );
              }
            }
            const tokenUpdates: PodUpdates = {};
            if (
              usage.totalInputTokens !== undefined ||
              usage.totalOutputTokens !== undefined ||
              (claudeUsage && usage.costUsd !== undefined && usage.costUsd > 0)
            ) {
              tokenUpdates.inputTokens = currentSession.inputTokens + (usage.totalInputTokens ?? 0);
              tokenUpdates.outputTokens =
                currentSession.outputTokens + (usage.totalOutputTokens ?? 0);
              const bucketKey = agentPhaseBucketKey(attempt);
              const existing = currentSession.phaseTokenUsage ?? {};
              const prev = existing[bucketKey] ?? { inputTokens: 0, outputTokens: 0 };
              tokenUpdates.phaseTokenUsage = {
                ...existing,
                [bucketKey]: {
                  ...prev,
                  inputTokens: prev.inputTokens + (usage.totalInputTokens ?? 0),
                  outputTokens: prev.outputTokens + (usage.totalOutputTokens ?? 0),
                  ...((prev.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0) > 0
                    ? {
                        cachedInputTokens:
                          (prev.cachedInputTokens ?? 0) + (usage.cachedInputTokens ?? 0),
                      }
                    : {}),
                  ...((prev.cacheCreationInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0) >
                  0
                    ? {
                        cacheCreationInputTokens:
                          (prev.cacheCreationInputTokens ?? 0) +
                          (usage.cacheCreationInputTokens ?? 0),
                      }
                    : {}),
                  ...((prev.costUsd ?? 0) + (usage.costUsd ?? 0) > 0
                    ? { costUsd: (prev.costUsd ?? 0) + (usage.costUsd ?? 0) }
                    : {}),
                },
              };
            }
            if (usage.costUsd !== undefined)
              tokenUpdates.costUsd = currentSession.costUsd + usage.costUsd;
            if (event.type !== 'complete') tokenUpdates.tokenTelemetryAccuracy = 'partial';
            else if (
              (claudeResultObserved
                ? !claudeTokensIncomplete
                : event.totalInputTokens !== undefined && event.totalOutputTokens !== undefined) &&
              !rejectedFinalCounters &&
              !event.usageIncomplete &&
              !runtimeUsageDelta.hasUnsettledSegments()
            )
              tokenUpdates.tokenTelemetryAccuracy = priorUsageIncomplete
                ? 'partial'
                : initialPod.tokenTelemetryAccuracy === 'repaired'
                  ? 'repaired'
                  : 'complete';
            else tokenUpdates.tokenTelemetryAccuracy = 'partial';
            atomicPodChange(podRepo, () => {
              podRepo.update(podId, tokenUpdates);
              if (claudeUsage && event.sessionId && nextClaudeCursor !== undefined)
                podRepo.claudeCostCursor?.set(podId, event.sessionId, nextClaudeCursor);
              const activeAttempt = deps.providerAttemptRepo?.getActive(podId);
              if (activeAttempt)
                deps.providerAttemptRepo?.updateActive(podId, {
                  expectedOrdinal: runOwner.providerOrdinal,
                  nativeSessionId: nativeSessionId(currentSession),
                  inputTokens: activeAttempt.inputTokens + (usage.totalInputTokens ?? 0),
                  outputTokens: activeAttempt.outputTokens + (usage.totalOutputTokens ?? 0),
                  costUsd: activeAttempt.costUsd + (usage.costUsd ?? 0),
                });
              if (event.type === 'complete') {
                podRepo.completionJournal?.settle(podRepo.getOrThrow(podId), event.result);
                // Completion can park on a soft budget before the original
                // caller reaches handleCompletion. Carry the one-turn boundary
                // through later human budget approval as well.
                if (currentSession.reworkReason === BUDGET_CONTINUATION_CODING)
                  podRepo.update(podId, { reworkReason: BUDGET_CONTINUATION_CHECKS_ONLY });
              }
            });
          } catch (error) {
            // A live worker cannot continue spending after its counters become unusable.
            if (event.type === 'usage') await stopUsageWorker();
            throw error;
          }
          if (claudeUsage) {
            if (nextClaudeCursor !== undefined)
              localClaudeCursor = { sessionId: event.sessionId, total: nextClaudeCursor };
            // Claude checkpoints count spend, not completion or a live budget stop.
            // Budget enforcement still happens at the final result.
            continue;
          }
          if (event.type === 'complete') {
            outcome = 'completed';
            observedTerminalOutcome = 'completed';
          }
          const newInputTokens = currentSession.inputTokens + (usage.totalInputTokens ?? 0);
          const newOutputTokens = currentSession.outputTokens + (usage.totalOutputTokens ?? 0);

          const blockerSummary =
            event.type === 'complete' ? summarizeAgentCompletionBlocker(event.result) : null;
          // A recorded infrastructure report owns preservation after native
          // settlement; its completion wording must not bypass that gate.
          if (blockerSummary && !podRepo.hasInfrastructureBlocker?.(podId)) {
            const s = podRepo.getOrThrow(podId);
            if (s.status === 'running') {
              emitActivityStatus(podId, `Agent reported blocker: ${blockerSummary}`);
              transition(s, 'failed', {
                completedAt: new Date().toISOString(),
                lastCorrectionMessage: blockerSummary,
              });
            }
            outcome = 'failed';
            observedTerminalOutcome = 'failed';
            break;
          }

          // Token budget enforcement — only when token data is available
          const taskUsage = podRepo.taskExecutions?.snapshot(podId);
          const effectiveBudget = taskUsage ? taskUsage.tokenBudget : currentSession.tokenBudget;
          const totalUsed = taskUsage
            ? budgetCountedTaskTokens(taskUsage)
            : newInputTokens + newOutputTokens;
          const usedText = taskUsage
            ? describeTaskBudgetUsage(taskUsage, effectiveBudget)
            : `${totalUsed}/${effectiveBudget} tokens used`;
          const nativeAchievement =
            lifecycle?.nativeGoal &&
            deps.launchConfiguration?.goals?.get(podId)?.state === 'achieved';
          if (
            !nativeAchievement &&
            effectiveBudget !== null &&
            effectiveBudget > 0 &&
            totalUsed > 0
          ) {
            const profile = executionForPod(currentSession);
            const warnAt = profile.tokenBudgetWarnAt ?? 0.8;

            if (totalUsed >= Math.floor(effectiveBudget * warnAt) && totalUsed < effectiveBudget) {
              eventBus.emit({
                type: 'pod.token_budget_warning',
                timestamp: new Date().toISOString(),
                podId,
                tokensUsed: totalUsed,
                tokenBudget: effectiveBudget,
                percentUsed: totalUsed / effectiveBudget,
              });
            }

            if (totalUsed >= effectiveBudget) {
              const maxExtensions = profile.maxBudgetExtensions;
              const extensionsUsed = currentSession.budgetExtensionsUsed;
              const canExtend = maxExtensions === null || extensionsUsed < maxExtensions;
              const policy = profile.tokenBudgetPolicy ?? 'soft';
              // Extensible soft limits retain terminal-check semantics. Killing a
              // live native invocation here would turn a normal extension into an
              // unknown-final-usage hold. Hard/non-extendable limits still stop now.
              if (event.type === 'usage' && policy === 'soft' && canExtend) continue;

              emitActivityStatus(
                podId,
                `Token budget exceeded (${usedText}).${canExtend && policy === 'soft' ? ' Waiting for user approval to continue.' : ' Pod will be stopped.'}`,
              );
              eventBus.emit({
                type: 'pod.token_budget_exceeded',
                timestamp: new Date().toISOString(),
                podId,
                tokensUsed: totalUsed,
                tokenBudget: effectiveBudget,
                budgetExtensionsUsed: extensionsUsed,
                maxBudgetExtensions: maxExtensions,
              });

              if (podRepo.hasInfrastructureBlocker?.(podId)) {
                // Usage and the exceeded event remain durable. Do not grant an
                // extension or park before the settled infrastructure owner can
                // preserve source. Continue draining for termination evidence.
                emitActivityStatus(
                  podId,
                  'Token budget exhausted with infrastructure blocked — preserving after verified settlement, no continuation authorized',
                );
                continue;
              }
              if (event.type === 'usage') {
                observedTerminalOutcome = 'failed';
                await stopUsageWorker();
                if (!ownsRun()) return 'stopped';
                budgetStopVerified = !lifecycle?.nativeGoal;
              }
              if (policy === 'hard' || !canExtend) {
                emitActivityStatus(podId, 'Token budget hard limit reached — failing pod');
                const s = podRepo.getOrThrow(podId);
                if (s.status === 'running') {
                  transition(s, 'failed', {
                    completedAt: new Date().toISOString(),
                    failureReason:
                      event.type === 'complete'
                        ? `Token budget reached after coding completed (${usedText}). Adjust the task budget, then retry checks; no interrupted coding worker remains.`
                        : `Token budget exceeded (${usedText}).`,
                    pauseReason: event.type === 'complete' ? null : 'budget',
                    ...(event.type === 'complete'
                      ? { reworkReason: BUDGET_CONTINUATION_CHECKS_ONLY }
                      : {}),
                  });
                }
                outcome = 'failed';
                observedTerminalOutcome = 'failed';
              } else {
                // Soft policy: pause and await user approval
                const s = podRepo.getOrThrow(podId);
                if (s.status === 'running') {
                  transition(s, 'paused', { pauseReason: 'budget' });
                  logger.info(
                    { podId, totalUsed, effectiveBudget },
                    'Pod paused: token budget exceeded',
                  );
                }
                outcome = 'paused';
              }
              break;
            }
          } else if (effectiveBudget !== null && effectiveBudget > 0 && totalUsed === 0) {
            logger.warn(
              { podId, runtime: currentSession.runtime },
              'Token budget set but runtime emits no token data — budget not enforced',
            );
          }
        } else if (
          event.type === 'error' &&
          (event.fatal || event.executionTermination === 'unverified')
        ) {
          const pod = podRepo.getOrThrow(podId);
          if (event.fatal && event.turnInterrupted) turnInterrupted = true;
          terminalClassification =
            event.classification ??
            ({
              category: 'unknown',
              definitive: false,
              sanitizedMessage: sanitizeFailureReason(event.message, 'Agent failed'),
              retryAfter: null,
            } satisfies ProviderFailureClassification);
          if (
            terminalClassification.category === 'transient' ||
            terminalClassification.category === 'provider_unavailable'
          )
            providerRetryNotBefore = workerRetryDeadline(
              terminalClassification.retryAfter,
              Date.now(),
            );
          if (canFail(pod.status) && !podRepo.hasInfrastructureBlocker?.(podId)) {
            const failureReason = sanitizeFailureReason(
              event.workerExitDiagnostic
                ? `${event.message}. ${event.workerExitDiagnostic}`
                : event.message,
              terminalClassification.category === 'auth'
                ? PROVIDER_ACCOUNT_UNAVAILABLE
                : 'Agent failed',
            );
            emitActivityStatus(podId, failureReason);
            const accountFailoverAvailability = providerAccountUnavailableState(
              terminalClassification,
            )
              ? captured.providerFailoverAvailability?.(pod)
              : undefined;
            if (
              terminalClassification.category === 'quota_exhausted' &&
              terminalClassification.definitive
            ) {
              transition(pod, 'paused', {
                pauseReason: 'provider_limit',
                failureReason,
              });
            } else if (accountFailoverAvailability?.available) {
              // A refused account cannot serve this task; continue on the next configured
              // account through the provider-limit handoff instead of failing the task.
              transition(pod, 'paused', {
                pauseReason: 'provider_limit',
                failureReason,
              });
              accountFailover = true;
            } else {
              // Name failover targets passed over as known-unhealthy before failing.
              for (const line of accountFailoverAvailability?.skipped ?? [])
                emitActivityStatus(podId, line);
              transition(pod, 'failed', {
                completedAt: new Date().toISOString(),
                failureReason,
              });
            }
          }
          // The run handed over to another account; it is not a worker failure to retry.
          outcome = accountFailover ? 'paused' : 'failed';
          observedTerminalOutcome = 'failed';
          break;
        } else if (event.type === 'tool_use' || event.type === 'file_change') {
          touchHeartbeat(podId);
        }
      }
    } catch (err) {
      if (err instanceof AutopodError && err.code === 'EXEC_EXIT_UNVERIFIED')
        retainUnverifiedTermination();
      if (!ownsRun()) {
        outcome = 'stopped';
        return outcome;
      }
      outcome = 'failed';
      observedTerminalOutcome = 'failed';
      terminalClassification = {
        // Preserve the typed pre-agent sandbox recovery path. Other thrown
        // failures do not acquire an automatic worker retry allowance.
        category:
          err instanceof SandboxInfrastructureError &&
          (attemptPod.runtime !== 'codex' ||
            attemptPod.executionTarget !== 'sandbox' ||
            err instanceof CodexSandboxStartRefusal) &&
          !workerEventObserved &&
          !hasDurableAgentExecutionEvidence(attemptPod)
            ? 'transient'
            : 'unknown',
        definitive: false,
        sanitizedMessage: sanitizeFailureReason(
          err instanceof Error ? err.message : String(err),
          'Agent failed',
        ),
        retryAfter: null,
      };
      providerRetryNotBefore = null;
      eventError = err;
      hasEventError = true;
    } finally {
      // Also flush finite streams which synthesize completion outside the
      // parser. Never observe after cancellation, failure or uncertain exit.
      if (outcome === 'completed' && !executionTerminationUnverified) await fileObserver?.finish();
      await fileObserver?.stop();
      if (!ownsRun()) {
        superseded = true;
        // No terminal event was accepted for this run after it lost ownership.
        outcome = 'stopped';
      } else if (pauseIntents.has(podId) && !finalProofRefused) outcome = 'paused';
      if (processHealthRunOpen && ownsRun()) {
        try {
          const observationComplete =
            terminalObservationSeen &&
            !observationFailed &&
            outcome === 'completed' &&
            !executionTerminationUnverified;
          const paginatedTurn = qualityCompletion && getPaginatedTurn(qualityCompletion);
          deps.eventRepo?.insertProcessHealthEvidence(podId, {
            kind: 'run_finished',
            observationComplete,
            ...(paginatedTurn &&
              paginatedWorkspace && {
                paginated: paginatedWorkspace.reconcile(paginatedTurn, observationComplete),
              }),
          });
        } catch (error) {
          // An unclosed evidence run remains partial. Continue settling the worker.
          logger.warn({ error, podId }, 'Could not settle process health evidence');
        }
      }
      // An accepted old completion is historical evidence even when control
      // must stop before touching a replacement lifecycle.
      const recordedOutcome = superseded ? (observedTerminalOutcome ?? outcome) : outcome;
      try {
        if (
          !superseded &&
          !executionTerminationUnverified &&
          !(eventError instanceof CodexSandboxStartRefusal && !workerEventObserved)
        )
          await syncSandboxRuntimeSessionState(attemptPod, ownsRun);
      } finally {
        try {
          if (!ownsRun()) superseded = true;
          if (!superseded) {
            const current = podRepo.getOrThrow(podId);
            const providerLimit =
              (current.pauseReason === 'provider_limit' ||
                podRepo.hasInfrastructureBlocker?.(podId)) &&
              terminalClassification?.category === 'quota_exhausted' &&
              terminalClassification.definitive;
            if (providerLimit) {
              closeProviderAttempt(
                podId,
                'quota_exhausted',
                terminalClassification,
                PROVIDER_FAILOVER_HANDOFF_PATH,
                runOwner.providerOrdinal,
              );
              if (terminalClassification) settlePreUsageRefusal(terminalClassification);
              if (
                terminalClassification &&
                !podRepo.hasInfrastructureBlocker?.(podId) &&
                !podRepo.retainedCoding?.isOwner(podId)
              )
                await handleProviderLimit(podId, terminalClassification);
            } else if (
              accountFailover &&
              terminalClassification &&
              current.status === 'paused' &&
              current.pauseReason === 'provider_limit'
            ) {
              closeProviderAttempt(
                podId,
                'failed',
                terminalClassification,
                PROVIDER_FAILOVER_HANDOFF_PATH,
                runOwner.providerOrdinal,
              );
              settlePreUsageRefusal(terminalClassification);
              let continuation: Awaited<ReturnType<typeof handleProviderLimit>> = 'not_queued';
              if (
                !podRepo.hasInfrastructureBlocker?.(podId) &&
                !podRepo.retainedCoding?.isOwner(podId)
              )
                continuation = await handleProviderLimit(podId, terminalClassification);
              // No continuation was queued: an account refusal has no reset to wait for.
              // A budget-accounting block stays paused so the owner can reconcile and continue.
              const settled = podRepo.getOrThrow(podId);
              if (
                continuation !== 'budget_blocked' &&
                settled.status === 'paused' &&
                settled.pauseReason === 'provider_limit'
              )
                transition(settled, 'failed', {
                  completedAt: new Date().toISOString(),
                  pauseReason: null,
                });
            } else if (
              current.pauseReason === 'provider_limit' &&
              outcome === 'failed' &&
              terminalClassification
            ) {
              closeProviderAttempt(
                podId,
                'failed',
                terminalClassification,
                null,
                runOwner.providerOrdinal,
              );
            } else if (outcome === 'paused' || current.status === 'paused') {
              closeProviderAttempt(podId, 'aborted', null, null, runOwner.providerOrdinal);
            } else if (outcome === 'completed' || outcome === 'failed') {
              const classification =
                outcome === 'failed'
                  ? (terminalClassification ?? {
                      category: 'unknown',
                      definitive: false,
                      sanitizedMessage: 'Provider attempt ended without classified evidence',
                      retryAfter: null,
                    })
                  : null;
              closeProviderAttempt(podId, outcome, classification, null, runOwner.providerOrdinal);
            }
          }
        } catch (err) {
          if (err instanceof ProviderAttemptSupersededError) superseded = true;
          else {
            eventError = err;
            hasEventError = true;
          }
        } finally {
          try {
            if (taskRunId) {
              if (executionTerminationUnverified)
                podRepo.taskExecutions?.retainUnverifiedRun(taskRunId);
              else
                podRepo.taskExecutions?.finishRun(
                  taskRunId,
                  recordedOutcome,
                  budgetStopVerified
                    ? 'token_budget'
                    : turnInterrupted && recordedOutcome === 'failed'
                      ? TURN_INTERRUPTED_FAILURE_CATEGORY
                      : (terminalClassification?.category ?? null),
                );
            }
            if (workerAdmissionId)
              podRepo.workerRetries?.finish(
                workerAdmissionId,
                executionTerminationUnverified
                  ? 'unknown'
                  : recordedOutcome === 'completed'
                    ? 'pass'
                    : recordedOutcome === 'paused' || recordedOutcome === 'stopped'
                      ? 'cancelled'
                      : terminalClassification?.category === 'auth'
                        ? 'nonretryable'
                        : terminalClassification?.category === 'transient' ||
                            terminalClassification?.category === 'provider_unavailable'
                          ? 'transient'
                          : 'unknown',
                workerStartedAt === undefined || executionTerminationUnverified
                  ? null
                  : Math.max(0, Math.round(performance.now() - workerStartedAt)),
                executionTerminationUnverified || recordedOutcome !== 'failed'
                  ? null
                  : providerRetryNotBefore,
              );
            // A verified cap stop is settlement, not successful completion. Record
            // it only after run accounting closed, and preserve before allowing a
            // human coding continuation. No result/review/usage finality is invented.
            const ownsStoppedRun = () =>
              activeAgentRuns.get(podId)?.token === runToken &&
              ownsExpectedLifecycle() &&
              (!deps.providerAttemptRepo ||
                deps.providerAttemptRepo.listRaw(podId).at(-1)?.ordinal ===
                  runOwner.providerOrdinal);
            if (budgetStopVerified && !hasEventError && !superseded && ownsStoppedRun()) {
              const stopped = podRepo.getOrThrow(podId);
              const cycle = stopped.finalization?.cycle;
              if (
                stopped.status === 'failed' &&
                cycle !== undefined &&
                podRepo.taskExecutions?.hasSettledRun?.(stopped, cycle, 'token_budget')
              ) {
                podRepo.completionJournal?.settle(stopped);
                if (stopped.containerId && stopped.worktreePath) {
                  try {
                    const assertStoppedOwner = () => {
                      const current = podRepo.getOrThrow(podId);
                      if (
                        !ownsStoppedRun() ||
                        current.status !== 'failed' ||
                        current.containerId !== stopped.containerId ||
                        current.executionTarget !== stopped.executionTarget ||
                        current.worktreePath !== stopped.worktreePath ||
                        current.finalization?.cycle !== cycle ||
                        !podRepo.taskExecutions?.hasSettledRun?.(current, cycle, 'token_budget')
                      )
                        throw new ValidationSupersededError();
                    };
                    assertStoppedOwner();
                    await captured.preservePodWorkspace(
                      stopped,
                      'verified token-budget stop',
                      undefined,
                      assertStoppedOwner,
                    );
                    assertStoppedOwner();
                    podRepo.completionJournal?.mark(podRepo.getOrThrow(podId), 'ready', true);
                  } catch (error) {
                    logger.error(
                      { error, podId },
                      'Budget-stop preservation failed; retaining source',
                    );
                    emitActivityStatus(
                      podId,
                      'Token-budget worker stopped, but preservation is incomplete. Original resources retained; coding continuation remains blocked.',
                    );
                  }
                }
              }
            }
            // An interrupted turn (#648) is a verified stop of unfinished coding:
            // preserve its uncommitted/untracked source through the same owner as
            // the budget stop before anything can replace the worker resource.
            if (
              turnInterrupted &&
              recordedOutcome === 'failed' &&
              !hasEventError &&
              !superseded &&
              ownsStoppedRun()
            ) {
              const stopped = podRepo.getOrThrow(podId);
              const cycle = stopped.finalization?.cycle;
              if (
                stopped.status === 'failed' &&
                cycle !== undefined &&
                podRepo.taskExecutions?.hasSettledRun?.(
                  stopped,
                  cycle,
                  TURN_INTERRUPTED_FAILURE_CATEGORY,
                )
              ) {
                podRepo.completionJournal?.settle(stopped);
                if (stopped.containerId && stopped.worktreePath) {
                  try {
                    await captured.preservePodWorkspace(stopped, 'interrupted agent turn');
                    const current = podRepo.getOrThrow(podId);
                    if (ownsStoppedRun() && current.finalization?.cycle === cycle)
                      podRepo.completionJournal?.mark(current, 'ready', true);
                  } catch (error) {
                    logger.error(
                      { error, podId },
                      'Interrupted-turn preservation failed; retaining source',
                    );
                    emitActivityStatus(
                      podId,
                      'Interrupted agent turn: workspace preservation is incomplete. Original resources retained; Rework preserves the workspace again before replacing them.',
                    );
                  }
                }
              }
            }
          } finally {
            if (activeAgentRuns.get(podId)?.token === runToken) {
              stopCommitPolling(podId);
              lastEventWriteAt.delete(podId);
            }
            settleActiveRun();
            // Every caller (initial process, rejection, messages and correction)
            // shares this settlement boundary. Never leave fatal continuations
            // depending on a completed-only caller or a later watchdog.
            if (!superseded && ownsExpectedLifecycle() && podRepo.hasInfrastructureBlocker?.(podId))
              await captured.reconcileInfrastructureBlocker(podId);
          }
        }
      }
    }
    if (superseded) return 'stopped';
    if (hasEventError) throw eventError;
    return outcome;
  }
  return { consumeAgentEvents };
}
