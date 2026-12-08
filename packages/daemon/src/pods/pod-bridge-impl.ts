import type {
  PendingRequests,
  PodBridge,
  PreSubmitReviewInput,
  PreSubmitReviewToolResult,
  ScopedPodTools,
  ValidationPhaseName,
  ValidationPhaseResult,
} from '@autopod/escalation-mcp';
import type {
  ActionDefinition,
  ActionResponse,
  DeferredCheck,
  DeferredCheckReport,
  EffectiveLaunchConfig,
  EscalationRequest,
  EscalationResponse,
  FactEvidence,
  MemoryEntry,
  MemoryOutcomeItem,
  MemoryScope,
  MemoryUsageEvent,
  MemoryUsageKind,
  MemoryUsageOutcome,
  PimActivationConfig,
  Pod,
  ReferencePreviewPreset,
  ReviewFeedbackResponseItem,
} from '@autopod/shared';
import {
  AutopodError,
  externalCheckReferenceSchema,
  generateId,
  MAX_DIFF_LENGTH,
} from '@autopod/shared';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { ActionEngine } from '../actions/action-engine.js';
import { resolveEffectiveActionPolicy } from '../actions/policy-resolver.js';
import { isPrivateIp } from '../api/ssrf-guard.js';
import { configurationDigest } from '../configuration/configuration-digest.js';
import { ExecInterruptedError, ExecNotDispatchedError } from '../containers/exec-exit-evidence.js';
import { atomicPodChange } from '../db/unit-of-work.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import type { WorktreeManager } from '../interfaces/worktree-manager.js';
import type { ProfileStore } from '../profiles/index.js';
import { runContainerReviewer } from '../validation/container-reviewer-runner.js';
import type { HostBrowserRunner } from '../validation/host-browser-runner.js';
import {
  getPreSubmitCacheDecision,
  hashDiff,
  preparePreSubmitReview,
  runPreSubmitReview,
} from '../validation/pre-submit-review.js';
import { isolatedReviewDiffLimit } from '../validation/reviewer-input-bounds.js';
import { runValidationCommand } from '../validation/run-validation-command.js';
import { isBlockingEscalation, persistEscalation } from './escalation-coordinator.js';
import type { EscalationRepository } from './escalation-repository.js';
import type { EventBus } from './event-bus.js';
import { checkedArtifactTask } from './external-check-policy.js';
import type { MemoryRepository } from './memory-repository.js';
import type { MemoryUsageRepository } from './memory-usage-repository.js';
import type { NudgeRepository } from './nudge-repository.js';
import type {
  SessionBridgeContainerFactory,
  SessionBridgeManagerPort,
} from './pod-bridge-ports.js';
import { computePodDiff, summarizeDiff } from './pod-diff-fetcher.js';
import type { PodRepository } from './pod-repository.js';
import { validatePrerequisiteBlocker } from './prerequisite-blocker.js';
import type { ProgressEventRepository } from './progress-event-repository.js';
import {
  memoryMatchesProjectSetup,
  memoryScopeId,
  projectMemoryScope,
} from './project-memory-scope.js';
import type { ProviderAttemptRepository } from './provider-attempt-repository.js';
import { buildValidationExecEnv, wrapValidationExecCommand } from './registry-injector.js';
import {
  resolveEffectiveReviewerProfile,
  resolveReviewerModel,
  resolveReviewerProvider,
} from './runtime-resolver.js';
import { probeWorkspaceCleanliness } from './workspace-cleanliness-probe.js';

// Validate direct bridge callers independently of the MCP schema.
const deferredChecksSchema = z
  .array(
    z
      .object({
        id: z.string().trim().min(1).max(128),
        check: z.string().trim().min(1).max(2000),
        reason: z.string().trim().min(1).max(2000),
        expectedExecutor: z.string().trim().min(1).max(256),
        requiredFactId: z.string().trim().min(1).max(128).optional(),
      })
      .strict(),
  )
  .max(50);

function mergeDeferredChecks(
  pod: Pod,
  input: DeferredCheck[] | undefined,
): DeferredCheckReport[] | undefined {
  const previous = pod.taskSummary?.deferredChecks;
  if (input === undefined) return previous;
  const incoming = deferredChecksSchema.parse(input);
  const merged = new Map((previous ?? []).map((check) => [check.id, check]));
  for (const check of incoming) {
    const declared = pod.contract?.externalChecks?.find(({ id }) => id === check.id);
    if (
      declared &&
      (check.check !== declared.check ||
        check.expectedExecutor !== declared.expectedExecutor ||
        check.requiredFactId)
    ) {
      throw new AutopodError(
        'Deferred check does not match the declared label and executor.',
        'INVALID_DEFERRED_CHECK',
        400,
      );
    }
    if (
      check.requiredFactId &&
      !pod.contract?.requiredFacts.some((fact) => fact.id === check.requiredFactId)
    ) {
      throw new AutopodError(
        'Deferred check references an unknown required fact.',
        'INVALID_DEFERRED_CHECK',
        400,
      );
    }
    const recorded = merged.get(check.id);
    if (recorded) {
      if (
        recorded.check !== check.check ||
        recorded.reason !== check.reason ||
        recorded.expectedExecutor !== check.expectedExecutor ||
        recorded.requiredFactId !== check.requiredFactId
      ) {
        throw new AutopodError(
          'Deferred check ID already has different content.',
          'DEFERRED_CHECK_ID_CONFLICT',
          409,
        );
      }
      // A replay does not reattribute historical context to a new lifecycle.
      continue;
    }
    merged.set(check.id, { ...check, lifecycleGeneration: pod.lifecycleGeneration });
  }
  if (merged.size > 50) {
    throw new AutopodError(
      'At most 50 deferred checks may be preserved in the task summary.',
      'DEFERRED_CHECK_LIMIT',
      400,
    );
  }
  return [...merged.values()];
}

export interface SessionBridgeDependencies {
  podManager: SessionBridgeManagerPort;
  scopedTools?: (podId: string) => ScopedPodTools | undefined;
  podRepo: PodRepository;
  eventBus: EventBus;
  progressEventRepo?: ProgressEventRepository;
  providerAttemptRepo?: ProviderAttemptRepository;
  escalationRepo: EscalationRepository;
  nudgeRepo: NudgeRepository;
  profileStore: ProfileStore;
  memoryRepo?: MemoryRepository;
  memoryUsageRepo?: MemoryUsageRepository;
  makeActionEngine?: (profile: PodExecutionSettings) => ActionEngine;
  containerManagerFactory: SessionBridgeContainerFactory;
  pendingRequestsByPod: Map<string, PendingRequests>;
  logger: Logger;
  hostBrowserRunner?: HostBrowserRunner;
  referencePreviews?: Pick<
    import('../inputs/reference-preview-service.js').ReferencePreviewService,
    'renderAdmitted'
  >;
  worktreeManager?: WorktreeManager;
  screenshotStore?: import('./screenshot-store.js').ScreenshotStore;
}

const VALIDATION_ACTIVITY_INTERVAL_MS = 60_000;
// Match the finite Codex pre-submit review allowance. This includes isolated
// reviewer allocation/preflight; browser execution keeps its separate MCP budget.
const BROWSER_SCRIPT_REVIEW_TIMEOUT_MS = 300_000;

export function createSessionBridge(deps: SessionBridgeDependencies): PodBridge {
  const {
    podManager,
    podRepo,
    eventBus,
    progressEventRepo,
    providerAttemptRepo,
    escalationRepo,
    nudgeRepo,
    profileStore,
    memoryRepo,
    memoryUsageRepo,
    makeActionEngine,
    containerManagerFactory,
    pendingRequestsByPod: _pendingRequestsBySession,
    logger,
    hostBrowserRunner,
    referencePreviews,
    worktreeManager,
    screenshotStore,
  } = deps;

  function launchForPod(pod: Pod): EffectiveLaunchConfig | null {
    if (pod.launchConfigDigest) {
      const launch = podManager.getLaunchConfiguration?.(pod.id);
      if (!launch || launch.digest !== pod.launchConfigDigest)
        throw new AutopodError(
          'Frozen pod configuration is unavailable',
          'CONFIG_SNAPSHOT_UNAVAILABLE',
          503,
        );
      return launch;
    }
    return null;
  }
  function legacyProfileForPod(pod: Pod): PodExecutionSettings {
    if (pod.launchConfigDigest)
      throw new AutopodError(
        'A composed pod cannot read legacy configuration',
        'CONFIG_API_VERSION_UNSUPPORTED',
        410,
      );
    return profileStore.get(pod.profileName);
  }
  function escalationForPod(pod: Pod) {
    const launch = launchForPod(pod);
    return launch ? launch.workflow.escalation : legacyProfileForPod(pod).escalation;
  }
  function reviewerProfileForPod(pod: Pod): PodExecutionSettings {
    return pod.launchConfigDigest
      ? podManager.getReviewerConfig(pod).profile
      : resolveEffectiveReviewerProfile(pod, legacyProfileForPod(pod));
  }

  function assertAgentWriteAllowed(podId: string, toolName: string): void {
    const pod = podRepo.getOrThrow(podId);
    if (
      pod.status === 'running' ||
      (pod.status === 'awaiting_input' && toolName === 'report_task_summary')
    )
      return;

    logger.warn(
      { podId, status: pod.status, toolName },
      'Rejected agent MCP state write after pod left running state',
    );
    throw new Error(
      `${toolName} is only accepted while the pod is running (current status: ${pod.status}).`,
    );
  }

  function emitValidationActivity(podId: string, message: string): void {
    const timestamp = new Date().toISOString();
    eventBus.emit({
      type: 'pod.agent_activity',
      timestamp,
      podId,
      event: { type: 'status', timestamp, message },
    });
  }

  return {
    ...(referencePreviews
      ? {
          async renderReference(podId: string, path: string, preset?: ReferencePreviewPreset) {
            assertAgentWriteAllowed(podId, 'render_reference');
            const pod = podRepo.getOrThrow(podId);
            const generation = pod.lifecycleGeneration;
            const configDigest = pod.launchConfigDigest;
            const launch = launchForPod(pod);
            const ref = launch ? launch.work.inputBundle : pod.inputBundle;
            if (!ref)
              throw new AutopodError(
                'This pod has no admitted references',
                'REFERENCE_RENDER_INPUT',
                400,
              );
            podManager.touchHeartbeat(podId);
            const preview = await referencePreviews.renderAdmitted(ref, pod.userId, path, preset);
            assertAgentWriteAllowed(podId, 'render_reference');
            const current = podRepo.getOrThrow(podId);
            if (
              current.lifecycleGeneration !== generation ||
              current.launchConfigDigest !== configDigest
            )
              throw new AutopodError(
                'Pod changed during reference rendering',
                'REFERENCE_RENDER_STALE',
                409,
              );
            if (preview.bytes.length > 512 * 1024)
              throw new AutopodError(
                'Rendered reference exceeds native tool image limit (512 KiB); supply a companion raster or simplify the reference',
                'REFERENCE_PREVIEW_TOOL_LIMIT',
                413,
              );
            return { receipt: preview.receipt, base64: preview.bytes.toString('base64') };
          },
        }
      : {}),
    getScopedTools(podId: string) {
      const pod = podRepo.getOrThrow(podId);
      if (!pod.launchConfigDigest) return undefined;
      return deps.scopedTools?.(podId);
    },
    getExecutionPrerequisites(podId: string) {
      const pod = podRepo.getOrThrow(podId);
      if (!pod.launchConfigDigest) return null;
      const launch = podManager.getLaunchConfiguration?.(podId);
      if (!launch || launch.digest !== pod.launchConfigDigest) return null;
      const requirements = launch.work.contract?.executionRequirements;
      return requirements?.version === 2
        ? {
            requirements: structuredClone(requirements),
            requirementsHash: configurationDigest(requirements),
          }
        : null;
    },
    getDeclaredExternalChecks(podId) {
      const pod = podRepo.getOrThrow(podId);
      if (!checkedArtifactTask(pod)) return null;
      const launch = launchForPod(pod);
      const checks = launch?.work.contract?.externalChecks;
      return launch && checks?.length
        ? {
            generation: pod.lifecycleGeneration,
            launchDigest: launch.digest,
            checks: structuredClone(checks),
          }
        : null;
    },
    createEscalation(request: EscalationRequest): void {
      let escalation = request;
      if (
        request.type === 'report_blocker' &&
        'externalCheck' in request.payload &&
        request.payload.externalCheck !== undefined
      ) {
        const pod = podRepo.getOrThrow(request.podId);
        const payload = request.payload;
        const ref = externalCheckReferenceSchema.safeParse(payload.externalCheck);
        const launch = podManager.getLaunchConfiguration?.(pod.id);
        const check = ref.success
          ? launch?.work.contract?.externalChecks?.find(({ id }) => id === ref.data.id)
          : undefined;
        if (
          payload.kind !== 'expected-external-deferral' ||
          payload.deferral !== undefined ||
          payload.prerequisiteBlocker !== undefined ||
          request.response !== null ||
          pod.status !== 'running' ||
          !checkedArtifactTask(pod) ||
          !ref.success ||
          ref.data.generation !== pod.lifecycleGeneration ||
          ref.data.launchDigest !== pod.launchConfigDigest ||
          ref.data.launchDigest !== launch?.digest ||
          !check
        ) {
          throw new AutopodError(
            'External check does not match the active frozen launch. No deferral recorded.',
            'INVALID_EXTERNAL_CHECK_DEFERRAL',
            409,
          );
        }
        escalation = {
          ...request,
          payload: {
            kind: 'expected-external-deferral',
            externalCheck: ref.data,
            deferral: { check: check.check, expectedExecutor: check.expectedExecutor },
            description: payload.description,
            attempted: payload.attempted,
            needs: payload.needs,
            phase: payload.phase,
          },
        };
      }
      if (
        request.type === 'report_blocker' &&
        'prerequisiteBlocker' in request.payload &&
        request.payload.prerequisiteBlocker !== undefined
      ) {
        const pod = podRepo.getOrThrow(request.podId);
        const launch = podManager.getLaunchConfiguration?.(request.podId);
        if (
          !launch ||
          !pod.launchConfigDigest ||
          launch.digest !== pod.launchConfigDigest ||
          !('kind' in request.payload) ||
          request.payload.kind !== 'infrastructure'
        )
          throw new AutopodError(
            'Typed prerequisite reporting requires the current frozen launch',
            'INVALID_PREREQUISITE_BLOCKER',
            400,
          );
        const payload = request.payload;
        if (
          Object.keys(payload).some(
            (key) =>
              ![
                'kind',
                'owner',
                'phase',
                'lifecycleGeneration',
                'requiresResponse',
                'description',
                'attempted',
                'needs',
                'prerequisiteBlocker',
              ].includes(key),
          ) ||
          Buffer.byteLength(JSON.stringify(payload)) > 65536 ||
          request.response !== null ||
          typeof payload.phase !== 'string' ||
          !payload.phase.trim() ||
          payload.phase.length > 256 ||
          payload.requiresResponse !== false ||
          !['autopod', 'parent', 'validation'].includes(payload.owner ?? '') ||
          typeof payload.description !== 'string' ||
          !payload.description.trim() ||
          typeof payload.needs !== 'string' ||
          !payload.needs.trim() ||
          !Array.isArray(payload.attempted) ||
          payload.attempted.length > 50 ||
          payload.attempted.some((item) => typeof item !== 'string' || item.length > 4000)
        )
          throw new AutopodError(
            'Typed blocker is a complete prerequisite claim, never worker proof or authority',
            'INVALID_PREREQUISITE_BLOCKER',
            400,
          );
        validatePrerequisiteBlocker(
          request.payload.prerequisiteBlocker,
          launch.work.contract?.executionRequirements,
        );
      }
      podManager.touchHeartbeat(escalation.podId);
      if (
        escalation.type === 'report_blocker' &&
        'kind' in escalation.payload &&
        (escalation.payload.kind === 'infrastructure' ||
          escalation.payload.kind === 'expected-external-deferral')
      ) {
        escalation = {
          ...escalation,
          payload: {
            ...escalation.payload,
            requiresResponse: false,
            lifecycleGeneration: podRepo.getOrThrow(escalation.podId).lifecycleGeneration,
          },
        };
      }
      persistEscalation(podRepo, escalationRepo, escalation, () => {
        logger.info(
          { escalationId: escalation.id, podId: escalation.podId, type: escalation.type },
          'Escalation created',
        );
        // Transition pod to awaiting_input so the TUI shows the pending question/approval
        if (isBlockingEscalation(escalation)) {
          podManager.notifyEscalation(escalation.podId, escalation);
        }
        if (
          escalation.type === 'report_blocker' &&
          'kind' in escalation.payload &&
          escalation.payload.kind === 'infrastructure'
        ) {
          const pod = podRepo.getOrThrow(escalation.podId);
          if (!['running', 'awaiting_input'].includes(pod.status))
            throw new AutopodError(
              'Infrastructure reporting requires the current active worker or its pending decision; retain settled evidence instead of changing another lifecycle.',
              'ESCALATION_STATE_CONFLICT',
              409,
            );
          const report = escalation.payload;
          const reason = `Worker reported an infrastructure blocker${report.phase ? ` during ${report.phase}` : ''}: ${report.description}. Claimed responsible system: ${report.owner ?? 'autopod'}. Reported need: ${report.needs}. Check results are recorded separately. Inspect the worker report before supported recovery; no answer, receipt or waiver is requested.`;
          podRepo.update(pod.id, { failureReason: reason });
          const reports = escalationRepo
            .listBySession(pod.id)
            .filter(
              (entry) =>
                entry.type === 'report_blocker' &&
                'kind' in entry.payload &&
                entry.payload.kind === 'infrastructure' &&
                entry.payload.lifecycleGeneration === pod.lifecycleGeneration,
            );
          // Infrastructure reports alone consume this stop boundary. AI advice and
          // true questions must neither trigger it nor be displaced by it.
          if (
            pod.status === 'running' &&
            !pod.pendingEscalation &&
            reports.length >= (escalationForPod(pod)?.autoPauseAfter ?? 3) &&
            podManager.pauseSession
          ) {
            podRepo.afterCommit?.(() => {
              void podManager.pauseSession?.(pod.id).catch((error: unknown) => {
                if (error instanceof AutopodError && error.code === 'PAUSE_SETTLING') return;
                logger.warn(
                  { error, podId: pod.id },
                  'Infrastructure stop did not settle; retain execution ownership and reports',
                );
              });
            });
          }
        }
      });
    },

    resolveEscalation(escalationId: string, response: EscalationResponse): void {
      atomicPodChange(podRepo, () => {
        const recorded = escalationRepo.getOrThrow(escalationId).response;
        if (recorded) {
          if (
            recorded.response !== response.response ||
            recorded.respondedBy !== response.respondedBy
          )
            throw new AutopodError(
              'This escalation already has a different recorded response.',
              'ESCALATION_RESPONSE_CONFLICT',
              409,
            );
          // The waiter finishing is not a second decision or a new responder.
          return;
        }
        escalationRepo.update(escalationId, response);
      });
      logger.info({ escalationId }, 'Escalation resolved');
    },

    getAiEscalationCount(podId: string): number {
      return escalationRepo.countBySessionAndType(podId, 'ask_ai');
    },

    getAutoPauseCount(podId: string): number {
      return (
        escalationRepo.countBySessionAndType(podId, 'ask_ai') +
        escalationRepo.countBySessionAndType(podId, 'report_blocker')
      );
    },

    getMaxAiCalls(podId: string): number {
      const pod = podManager.getSession(podId);
      return escalationForPod(pod)?.askAi.maxCalls ?? 5;
    },

    getAutoPauseThreshold(podId: string): number {
      const pod = podManager.getSession(podId);
      return escalationForPod(pod)?.autoPauseAfter ?? 3;
    },

    getHumanResponseTimeout(podId: string): number {
      const pod = podManager.getSession(podId);
      return escalationForPod(pod)?.humanResponseTimeout ?? 3600;
    },

    getHumanResponseOnTimeout(podId: string): 'continue' | 'ask_ai' {
      const pod = podManager.getSession(podId);
      return escalationForPod(pod)?.askHumanOnTimeout ?? 'continue';
    },

    logEscalationAnswer(podId: string, who: 'human' | 'ai', answer: string): void {
      logger.info({ pod: podId, who, answer }, 'Escalation answer received');
    },

    getAdvisorModel(podId: string): string {
      const pod = podManager.getSession(podId);
      const profile = pod.launchConfigDigest
        ? podManager.getReviewerConfig(pod, 'advisor').profile
        : reviewerProfileForPod(pod);
      return resolveReviewerModel(profile, logger);
    },

    async callAdvisorModel(
      podId: string,
      question: string,
      context?: string,
    ): Promise<{ response: string; model: string }> {
      const pod = podManager.getSession(podId);
      const profile = pod.launchConfigDigest
        ? podManager.getReviewerConfig(pod, 'advisor').profile
        : reviewerProfileForPod(pod);
      const model = resolveReviewerModel(profile, logger);

      // Enrich the prompt with pod state so Advisor has full context
      // beyond what the agent manually passes.
      const contextParts: string[] = [];

      contextParts.push(`Task: ${pod.task}`);

      if (pod.plan) {
        contextParts.push(`Plan: ${pod.plan.summary}`);
        if (pod.plan.steps.length > 0) {
          contextParts.push(
            `Steps:\n${pod.plan.steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`,
          );
        }
      }

      if (pod.progress) {
        contextParts.push(
          `Progress: Phase ${pod.progress.currentPhase}/${pod.progress.totalPhases}` +
            ` — ${pod.progress.phase}: ${pod.progress.description}`,
        );
      }

      if (pod.commitCount > 0) {
        contextParts.push(`Commits so far: ${pod.commitCount}`);
      }

      if (context) {
        contextParts.push(`Agent-provided context:\n${context}`);
      }

      const prompt = `${contextParts.join('\n\n')}\n\nQuestion:\n${question}`;

      logger.info(
        {
          podId,
          model,
          provider: resolveReviewerProvider(profile),
          question: question.slice(0, 100),
        },
        'Calling Advisor model',
      );

      try {
        if (!pod.containerId) {
          return {
            response: 'AI consultation failed: Advisor requires a live pod container',
            model,
          };
        }
        const cm = containerManagerFactory.get(pod.executionTarget);
        const containerStatus = await cm.getStatus(pod.containerId);
        if (containerStatus !== 'running') {
          return {
            response: 'AI consultation failed: Advisor requires a live pod container',
            model,
          };
        }
        const reviewerExecEnv = pod.launchConfigDigest
          ? undefined
          : await podManager.getReviewerExecEnv(pod);
        const { stdout, model: executedModel } = await runContainerReviewer({
          executor: pod.launchConfigDigest
            ? podManager.getReviewerExecutor(pod, 'review', 'advisor')
            : undefined,
          podId,
          containerId: pod.containerId,
          containerManager: withReviewerExecEnv(cm, reviewerExecEnv),
          profile,
          model,
          prompt,
          timeout: 60_000,
          logger,
        });

        return { response: stdout.trim(), model: executedModel ?? model };
      } catch (err) {
        logger.error({ err, podId }, 'Advisor model call failed');
        return {
          response: `AI consultation failed: ${err instanceof Error ? err.message : String(err)}`,
          model,
        };
      }
    },

    async generateBrowserValidationScript(podId: string, prompt: string): Promise<string> {
      const pod = podManager.getSession(podId);
      const profile = reviewerProfileForPod(pod);
      const model = resolveReviewerModel(profile, logger);
      const cm = containerManagerFactory.get(pod.executionTarget);

      try {
        const reviewerExecEnv = await podManager.getReviewerExecEnv(pod);
        const { stdout } = await runContainerReviewer({
          executor: pod.launchConfigDigest ? podManager.getReviewerExecutor(pod) : undefined,
          podId,
          containerId: pod.containerId,
          containerManager: withReviewerExecEnv(cm, reviewerExecEnv),
          profile,
          model,
          prompt,
          timeout: BROWSER_SCRIPT_REVIEW_TIMEOUT_MS,
          logger,
        });
        return stdout.trim();
      } catch (err) {
        logger.error({ err, podId }, 'Browser validation script reviewer failed');
        throw err;
      }
    },

    incrementEscalationCount(podId: string): void {
      const pod = podManager.getSession(podId);
      // The pod manager tracks escalation count via pod updates
      // This is a no-op here since the pod manager handles it via consumeAgentEvents
      logger.debug({ podId, currentCount: pod.escalationCount }, 'Escalation count incremented');
    },

    reportPlan(
      podId: string,
      summary: string,
      steps: string[],
      memoryIntents?: Array<{ memoryId: string; reason: string }>,
    ): void {
      assertAgentWriteAllowed(podId, 'report_plan');
      podManager.touchHeartbeat(podId);
      const requiredMemoryIds = selectedMemoryIdsForPod(memoryUsageRepo, podId);
      if (requiredMemoryIds.length > 0 || memoryIntents?.length) {
        validateMemoryPlanIntents(requiredMemoryIds, memoryIntents);
      }
      for (const intent of memoryIntents ?? []) {
        recordMemoryUsage(memoryUsageRepo, podId, intent.memoryId, 'plan_reported', {
          outcome: 'intended',
          reason: intent.reason.trim(),
        });
      }
      logger.info(
        { podId, summary, stepCount: steps.length, memoryIntentCount: memoryIntents?.length ?? 0 },
        'Agent reported plan',
      );
      podRepo.update(podId, { plan: { summary, steps } });
      eventBus.emit({
        type: 'pod.agent_activity',
        timestamp: new Date().toISOString(),
        podId,
        event: { type: 'plan', summary, steps, timestamp: new Date().toISOString() },
      });
    },

    reportProgress(
      podId: string,
      phase: string,
      description: string,
      currentPhase: number,
      totalPhases: number,
    ): void {
      assertAgentWriteAllowed(podId, 'report_progress');
      podManager.touchHeartbeat(podId);
      logger.info({ podId, phase, currentPhase, totalPhases }, 'Agent reported progress');
      podRepo.update(podId, {
        progress: { phase, description, currentPhase, totalPhases },
      });
      progressEventRepo?.insert(podId, phase, description, currentPhase, totalPhases);
      eventBus.emit({
        type: 'pod.agent_activity',
        timestamp: new Date().toISOString(),
        podId,
        event: {
          type: 'progress',
          phase,
          description,
          currentPhase,
          totalPhases,
          timestamp: new Date().toISOString(),
        },
      });
    },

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
    ): void {
      assertAgentWriteAllowed(podId, 'report_task_summary');
      const existing = podRepo.getOrThrow(podId);
      const preservedDeferredChecks = mergeDeferredChecks(existing, deferredChecks);
      podManager.touchHeartbeat(podId);
      const requiredMemoryIds = selectedMemoryIdsForPod(memoryUsageRepo, podId);
      if (requiredMemoryIds.length > 0 || memoryOutcomes?.length) {
        validateMemoryOutcomes(requiredMemoryIds, memoryOutcomes);
      }
      for (const outcome of memoryOutcomes ?? []) {
        recordMemoryUsage(memoryUsageRepo, podId, outcome.memoryId, 'summary_reported', {
          outcome: outcome.outcome,
          reason: outcome.reason.trim(),
        });
      }
      // Lock taskSummary on first write. Validation failures loop the same
      // pod back through running → validating, and the system prompt tells
      // the agent to call report_task_summary "as your very last step" each
      // time. Without this guard, the original task summary gets clobbered
      // by a fix-cycle summary like "Fixed the two medium-severity issues…".
      const summaryAlreadySet = existing.taskSummary != null;
      logger.info(
        {
          podId,
          deviationCount: deviations.length,
          factEvidenceCount: factEvidence?.length ?? 0,
          factDeviationCount: factDeviations?.length ?? 0,
          memoryOutcomeCount: memoryOutcomes?.length ?? 0,
          reviewFeedbackResponseCount: reviewFeedbackResponses?.length ?? 0,
          actualSummary: actualSummary.slice(0, 100),
          preservedExistingSummary: summaryAlreadySet,
        },
        summaryAlreadySet
          ? 'Agent reported task summary again — preserving original, ignoring overwrite'
          : 'Agent reported task summary',
      );
      const updates: Parameters<typeof podRepo.update>[1] = {};
      if (!summaryAlreadySet) {
        updates.taskSummary = {
          actualSummary,
          how,
          deviations,
          factEvidence,
          factDeviations,
          memoryOutcomes,
          reviewFeedbackResponses,
          ...(preservedDeferredChecks !== undefined
            ? { deferredChecks: preservedDeferredChecks }
            : {}),
        };
      } else if (
        existing.taskSummary &&
        (factEvidence != null ||
          factDeviations != null ||
          memoryOutcomes != null ||
          reviewFeedbackResponses != null ||
          deferredChecks != null)
      ) {
        updates.taskSummary = {
          ...existing.taskSummary,
          ...(factEvidence != null ? { factEvidence } : {}),
          ...(factDeviations != null ? { factDeviations } : {}),
          ...(memoryOutcomes != null ? { memoryOutcomes } : {}),
          ...(reviewFeedbackResponses != null ? { reviewFeedbackResponses } : {}),
          ...(preservedDeferredChecks !== undefined
            ? { deferredChecks: preservedDeferredChecks }
            : {}),
        };
      }
      if (Object.keys(updates).length > 0) {
        podRepo.update(podId, updates);
      }
      eventBus.emit({
        type: 'pod.agent_activity',
        timestamp: new Date().toISOString(),
        podId,
        event: {
          type: 'task_summary',
          actualSummary,
          how,
          deviations,
          factEvidence,
          factDeviations,
          memoryOutcomes,
          reviewFeedbackResponses,
          ...(preservedDeferredChecks !== undefined
            ? { deferredChecks: preservedDeferredChecks }
            : {}),
          timestamp: new Date().toISOString(),
        },
      });
    },

    readOperatorGuidance(podId: string) {
      podManager.touchHeartbeat(podId);
      return nudgeRepo.readPending(podId);
    },

    acknowledgeOperatorGuidance(podId: string, deliveryId: string) {
      podManager.touchHeartbeat(podId);
      nudgeRepo.acknowledgeDelivery(podId, deliveryId);
    },

    actionRequiresApproval(podId: string, actionName: string): boolean {
      const pod = podManager.getSession(podId);
      if (pod.launchConfigDigest) return false;
      const profile = legacyProfileForPod(pod);
      if (!profile.actionPolicy) return false;
      const override = (profile.actionPolicy.actionOverrides ?? []).find(
        (o) => o.action === actionName && !o.disabled,
      );
      return override?.requiresApproval ?? false;
    },

    async executeAction(
      podId: string,
      actionName: string,
      params: Record<string, unknown>,
      options?: {
        skipApprovalCheck?: boolean;
        approvalContext?: Record<string, unknown>;
      },
    ): Promise<ActionResponse> {
      const pod = podManager.getSession(podId);
      if (pod.launchConfigDigest)
        return {
          success: false,
          error:
            'Legacy generic actions are unavailable for this launch. Use its scoped GitHub and PIM tools.',
          sanitized: false,
          quarantined: false,
        };
      const profile = legacyProfileForPod(pod);

      if (!makeActionEngine) {
        return {
          success: false,
          error: 'Action engine not configured',
          sanitized: false,
          quarantined: false,
        };
      }

      const effectivePolicy = resolveEffectiveActionPolicy(profile);
      if (!effectivePolicy) {
        return {
          success: false,
          error: 'No action policy configured for this profile',
          sanitized: false,
          quarantined: false,
        };
      }

      // PIM actions: enforce that agents can only use groups pre-configured on the pod.
      // principal_id is always pod.userId — agents cannot supply or override it.
      let resolvedParams = params;
      if (actionName === 'activate_pim_group' || actionName === 'deactivate_pim_group') {
        const groupId = params.group_id as string | undefined;
        if (!groupId) {
          return {
            success: false,
            error: 'Missing required parameter: group_id',
            sanitized: false,
            quarantined: false,
          };
        }
        const allowed = pod.pimGroups ?? [];
        const match = allowed.find((g) => g.groupId === groupId);
        if (!match) {
          return {
            success: false,
            error: `PIM group '${groupId}' is not configured for this pod. Configured groups: ${allowed.map((g) => g.displayName ?? g.groupId).join(', ') || 'none'}`,
            sanitized: false,
            quarantined: false,
          };
        }
        resolvedParams = {
          ...params,
          principal_id: pod.userId,
          duration: match.duration ?? 'PT8H',
        };
      }
      if (actionName === 'list_pim_activations') {
        resolvedParams = { ...params, principal_id: pod.userId };
      }
      if (actionName === 'activate_pim_role' || actionName === 'deactivate_pim_role') {
        const scope = params.scope as string | undefined;
        const roleDefinitionId = params.role_definition_id as string | undefined;
        if (!scope || !roleDefinitionId) {
          return {
            success: false,
            error: 'Missing required parameters: scope, role_definition_id',
            sanitized: false,
            quarantined: false,
          };
        }
        const allowedRbac = (profile.pimActivations ?? []).filter(
          (a): a is Extract<PimActivationConfig, { type: 'rbac_role' }> => a.type === 'rbac_role',
        );
        const normScopeStr = (s: string) => (s.startsWith('/') ? s.slice(1) : s);
        const match = allowedRbac.find(
          (a) =>
            normScopeStr(a.scope) === normScopeStr(scope) &&
            a.roleDefinitionId === roleDefinitionId,
        );
        if (!match) {
          return {
            success: false,
            error: `PIM RBAC role '${roleDefinitionId}' at scope '${scope}' is not configured for this profile. Configured roles: ${allowedRbac.map((a) => a.displayName ?? a.roleDefinitionId).join(', ') || 'none'}`,
            sanitized: false,
            quarantined: false,
          };
        }
        resolvedParams = {
          ...params,
          principal_id: pod.userId,
          duration: match.duration ?? 'PT8H',
        };
      }

      const actionEngine = makeActionEngine(profile);
      logger.info({ podId, actionName }, 'Executing action via bridge');
      podManager.touchHeartbeat(podId);
      return actionEngine.execute(
        {
          podId,
          actionName,
          params: resolvedParams,
          skipApprovalCheck: options?.skipApprovalCheck,
          approvalContext: options?.approvalContext,
        },
        effectivePolicy,
      );
    },

    async getActionApprovalContext(
      podId: string,
      actionName: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown> | undefined> {
      if (actionName !== 'run_deploy_script') return undefined;

      const pod = podManager.getSession(podId);
      if (pod.launchConfigDigest) return undefined;
      const profile = legacyProfileForPod(pod);
      if (!profile.deployment?.enabled) return undefined;
      if (!pod.containerId) return undefined;

      const scriptPath = params.script_path;
      if (
        typeof scriptPath !== 'string' ||
        scriptPath.length === 0 ||
        scriptPath.startsWith('/') ||
        scriptPath.includes('..')
      ) {
        return undefined; // invalid path — let the handler emit the proper error
      }

      const { createHash } = await import('node:crypto');
      const cm = containerManagerFactory.get(pod.executionTarget);
      const scriptContent = await cm.readFile(pod.containerId, `/workspace/${scriptPath}`);
      const scriptHash = createHash('sha256').update(scriptContent, 'utf8').digest('hex');
      // Surface the baseline status so the human approval UI can flag scripts
      // that were modified during the pod session. The deploy handler enforces
      // the baseline check independently via `pod.deployBaselineHashes` — this
      // is purely informational for the reviewer.
      const baselineHash = pod.deployBaselineHashes?.[scriptPath] ?? null;
      const matchesBaseline = baselineHash !== null ? scriptHash === baselineHash : null;
      return { scriptContent, scriptHash, baselineHash, matchesBaseline };
    },

    getAvailableActions(podId: string): ActionDefinition[] {
      if (!makeActionEngine) return [];

      const pod = podManager.getSession(podId);
      if (pod.launchConfigDigest) return [];
      const profile = legacyProfileForPod(pod);

      const effectivePolicy = resolveEffectiveActionPolicy(profile);
      if (!effectivePolicy) return [];
      return makeActionEngine(profile).getAvailableActions(effectivePolicy);
    },

    async writeFileInContainer(podId: string, path: string, content: string): Promise<void> {
      podManager.touchHeartbeat(podId);
      const pod = podManager.getSession(podId);
      if (!pod.containerId) {
        throw new Error(`Pod ${podId} has no container`);
      }
      const cm = containerManagerFactory.get(pod.executionTarget);
      await cm.writeFile(pod.containerId, path, content);
    },

    async execInContainer(
      podId: string,
      command: string[],
      options?: { cwd?: string; timeout?: number },
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
      podManager.touchHeartbeat(podId);
      const pod = podManager.getSession(podId);
      if (!pod.containerId) {
        throw new Error(`Pod ${podId} has no container`);
      }
      const cm = containerManagerFactory.get(pod.executionTarget);
      return cm.execInContainer(pod.containerId, command, options);
    },

    async inspectWorkspaceCleanliness(podId: string) {
      const pod = podManager.getSession(podId);
      // Only Git delivery reads committed source; artifact/findings outputs may
      // legitimately leave files in the workspace.
      if (
        !pod.containerId ||
        (pod.options.output !== 'pr' && pod.options.output !== 'branch') ||
        pod.options.agentMode === 'interactive' ||
        pod.completionPolicy === 'accept-findings'
      )
        return null;
      const containerId = pod.containerId;
      const cm = containerManagerFactory.get(pod.executionTarget);
      try {
        return await probeWorkspaceCleanliness(
          (command, options) => cm.execInContainer(containerId, command, options),
          // Recovery forks deliberately exclude server-selected supplemental files.
          { includeLocallyExcluded: !podRepo.recoveryForks?.child(podId) },
        );
      } catch (err) {
        logger.debug({ err, podId }, 'Workspace cleanliness probe unavailable');
        return null;
      }
    },

    getPreviewUrl(podId: string): string | null {
      const pod = podManager.getSession(podId);
      return pod.previewUrl ?? null;
    },

    async runBrowserOnHost(
      podId: string,
      script: string,
      timeout: number,
    ): Promise<{ stdout: string; stderr: string; exitCode: number } | null> {
      if (!hostBrowserRunner || !(await hostBrowserRunner.isAvailable())) {
        return null;
      }
      return hostBrowserRunner.runScript(script, { timeout, podId });
    },

    async readHostScreenshot(path: string): Promise<string | null> {
      if (!hostBrowserRunner) return null;
      try {
        return await hostBrowserRunner.readScreenshot(path);
      } catch {
        return null;
      }
    },

    async storeScreenshot(podId, source, filename, bytes) {
      if (!screenshotStore) {
        throw new Error('Screenshot store not available — daemon not wired with screenshotStore');
      }
      return screenshotStore.write(podId, source, filename, bytes);
    },

    getHostScreenshotDir(podId: string): string | null {
      if (!hostBrowserRunner) return null;
      return hostBrowserRunner.screenshotDir(podId);
    },

    getLinkedPodId(podId: string): string | null {
      const pod = podManager.getSession(podId);
      return pod.linkedPodId;
    },

    isAskHumanDisabled(podId: string): boolean {
      try {
        return podRepo.getOrThrow(podId).disableAskHuman;
      } catch {
        return false;
      }
    },

    async revalidateLinkedPod(
      linkedPodId: string,
    ): Promise<{ newCommits: boolean; result: 'pass' | 'fail' }> {
      logger.info({ linkedPodId }, 'Triggering revalidation of linked worker pod');
      return podManager.revalidateSession(linkedPodId);
    },

    listMemories(podId: string, scope: MemoryScope): MemoryEntry[] {
      if (!memoryRepo) return [];
      const pod = podManager.getSession(podId);
      const project = pod.launchConfigDigest
        ? podManager.getProjectMemoryScope(pod)
        : projectMemoryScope(pod);
      const scopeId = memoryScopeId(
        pod,
        scope,
        pod.launchConfigDigest ? podManager.getProjectMemoryScope(pod) : projectMemoryScope(pod),
      );
      return memoryRepo
        .list(scope, scopeId, true)
        .filter((entry) => memoryMatchesProjectSetup(entry, project));
    },

    readMemory(podId: string, id: string): MemoryEntry {
      if (!memoryRepo) throw new Error('Memory store not available');
      const entry = memoryRepo.getOrThrow(id);
      // Enforce scope boundary — the caller pod must be allowed to see this entry.
      // Without this check, a pod could read any memory by ID, including another
      // pod's private pod-scoped entries or unapproved pending suggestions.
      const pod = podManager.getSession(podId);
      const expectedScopeId = memoryScopeId(
        pod,
        entry.scope,
        pod.launchConfigDigest ? podManager.getProjectMemoryScope(pod) : projectMemoryScope(pod),
      );
      const project = pod.launchConfigDigest
        ? podManager.getProjectMemoryScope(pod)
        : projectMemoryScope(pod);
      if (entry.scopeId !== expectedScopeId || !memoryMatchesProjectSetup(entry, project)) {
        throw new Error(`Memory ${id} is not readable from this pod`);
      }
      // Unapproved entries are only readable by the pod that suggested them.
      if (!entry.approved && entry.createdByPodId !== podId) {
        throw new Error(`Memory ${id} is pending approval`);
      }
      recordMemoryUsage(memoryUsageRepo, podId, entry.id, 'read');
      return entry;
    },

    searchMemories(podId: string, scope: MemoryScope, query: string): MemoryEntry[] {
      if (!memoryRepo) return [];
      const pod = podManager.getSession(podId);
      const project = pod.launchConfigDigest
        ? podManager.getProjectMemoryScope(pod)
        : projectMemoryScope(pod);
      const scopeId = memoryScopeId(
        pod,
        scope,
        pod.launchConfigDigest ? podManager.getProjectMemoryScope(pod) : projectMemoryScope(pod),
      );
      const results = memoryRepo
        .search(query, scope, scopeId)
        .filter(
          (entry) =>
            (entry.approved || entry.createdByPodId === podId) &&
            memoryMatchesProjectSetup(entry, project),
        );
      for (const entry of results) {
        recordMemoryUsage(memoryUsageRepo, podId, entry.id, 'searched', {
          reason: `Matched memory_search query: ${query.slice(0, 200)}`,
        });
      }
      return results;
    },

    suggestMemory(
      podId: string,
      scope: MemoryScope,
      path: string,
      content: string,
      rationale: string,
    ): string {
      if (!memoryRepo) throw new Error('Memory store not available');
      const trimmedRationale = rationale.trim();
      if (!trimmedRationale) {
        throw new Error(
          'Memory suggestion rejected: rationale is required and must name the specific future-pod scenario this saves. If you cannot articulate the stuck moment concretely, do not suggest the memory.',
        );
      }
      // Rate-limit agent-sourced suggestions per pod to curb approval-fatigue
      // prompt-injection attacks on the global/profile memory pool.
      if (scope !== 'pod') {
        const limit = consumeSuggestBudget(podId);
        if (limit.denied) {
          throw new Error(
            `Memory suggestion rate limit exceeded (${SUGGEST_LIMIT_PER_WINDOW} per ${SUGGEST_WINDOW_MS / 60_000}m). Retry after ${limit.retryAfterSeconds}s.`,
          );
        }
      }
      const pod = podManager.getSession(podId);
      const scopeId = memoryScopeId(
        pod,
        scope,
        pod.launchConfigDigest ? podManager.getProjectMemoryScope(pod) : projectMemoryScope(pod),
      );
      const id = generateId(8);
      // Pod-scoped memories are ephemeral working notes — auto-approve to avoid
      // interrupting users for things that only affect a single pod run.
      const approved = scope === 'pod';
      const project = pod.launchConfigDigest
        ? podManager.getProjectMemoryScope(pod)
        : projectMemoryScope(pod);
      const entry = memoryRepo.insert({
        id,
        scope,
        scopeId,
        ...(scope === 'repository' && project?.setupId
          ? { repositorySetupId: project.setupId }
          : {}),
        path,
        content,
        rationale: trimmedRationale,
        kind: null,
        tags: [],
        appliesWhen: null,
        avoidWhen: null,
        confidence: null,
        sourceEvidence: [],
        impactSummary: null,
        approved,
        createdByPodId: podId,
      });
      if (!approved) {
        eventBus.emit({
          type: 'memory.suggestion_created',
          podId,
          memoryEntry: entry,
          timestamp: new Date().toISOString(),
        });
      }
      logger.info(
        { podId, memoryId: entry.id, scope, path, approved },
        'Memory suggestion created',
      );
      return entry.id;
    },

    async runPreSubmitReview(
      podId: string,
      input: PreSubmitReviewInput,
    ): Promise<PreSubmitReviewToolResult> {
      podManager.touchHeartbeat(podId);
      const pod = podManager.getSession(podId);
      const { profile, credentials: reviewerProviderCredentials } =
        podManager.getReviewerConfig(pod);
      const reviewerModel = resolveReviewerModel(profile, logger);
      const reviewerProvider = resolveReviewerProvider(profile);
      const launch = launchForPod(pod);
      const defaultBranch =
        pod.baseBranch ??
        (launch ? launch.repository?.setup.defaultBranch : profile.defaultBranch) ??
        'main';

      // Read the diff from inside the live container when possible — the
      // host worktree is only synced at validation/handoff checkpoints, so
      // mid-run it is stale and would hide every commit the agent has made.
      // Falls back to the host worktree if the container is gone.
      const containerManager = pod.containerId
        ? containerManagerFactory.get(pod.executionTarget)
        : undefined;
      const { diff, source: diffSource } = await computePodDiff({
        pod: {
          containerId: pod.containerId ?? null,
          worktreePath: pod.worktreePath ?? null,
          startCommitSha: pod.startCommitSha ?? null,
        },
        defaultBranch,
        containerManager,
        worktreeManager,
        maxLength: isolatedReviewDiffLimit(pod.launchConfigDigest) ?? MAX_DIFF_LENGTH,
        purpose: 'review',
        logger,
      });

      const scope = summarizeDiff(diff);
      const startedAt = Date.now();

      const reviewOpts = {
        task: pod.task ?? '',
        diff,
        reviewerModel,
        reviewerProvider,
        reviewerProviderCredentials,
        podId,
        containerId: pod.containerId,
        reviewerExecutor: pod.launchConfigDigest ? podManager.getReviewerExecutor(pod) : undefined,
        plannedSummary: input.plannedSummary,
        plannedDeviations: input.plannedDeviations,
      };
      let prepared: Awaited<ReturnType<typeof preparePreSubmitReview>>;
      try {
        prepared = await preparePreSubmitReview(reviewOpts);
      } catch (error) {
        return {
          status: 'skipped',
          skipReason: 'incomplete-input',
          reasoning: `Pre-submit input was not admitted: ${error instanceof Error ? error.message : String(error)}`,
          issues: [],
          model: reviewerModel,
          durationMs: Date.now() - startedAt,
          ...scope,
        };
      }

      // Reuse only a complete, unchanged prepared packet. Source equality alone
      // cannot certify changed task claims or appended reference context.
      const currentDiffHash = hashDiff(diff);
      const cached = pod.preSubmitReview;
      const currentCacheScope = {
        diffHash: currentDiffHash,
        inputHash: prepared.inputHash,
        diffSource,
        filesReviewed: scope.filesReviewed,
        linesAdded: scope.linesAdded,
        linesRemoved: scope.linesRemoved,
        containerId: pod.containerId ?? null,
        worktreePath: pod.worktreePath ?? null,
        startCommitSha: pod.startCommitSha ?? null,
      };
      const cacheDecision = getPreSubmitCacheDecision(cached, currentCacheScope, {
        requireMetadata: [
          'inputHash',
          'diffSource',
          'filesReviewed',
          'linesAdded',
          'linesRemoved',
          'containerId',
          'worktreePath',
          'startCommitSha',
        ],
      });
      if (diff && cached && cacheDecision.reusable) {
        logger.info(
          { podId, diffHash: currentDiffHash, diffSource, status: cached.status },
          'pre-submit review: returning cached verdict for unchanged diff',
        );
        return {
          status: cached.status,
          reasoning: cached.reasoning,
          issues: cached.issues,
          ...(cached.status === 'skipped' ? { skipReason: 'cached' } : {}),
          model: cached.model,
          durationMs: Date.now() - startedAt,
          filesReviewed: scope.filesReviewed,
          linesAdded: scope.linesAdded,
          linesRemoved: scope.linesRemoved,
          reusedCache: true,
          cachedMetadata: {
            diffSource: cached.diffSource,
            filesReviewed: cached.filesReviewed,
            linesAdded: cached.linesAdded,
            linesRemoved: cached.linesRemoved,
            startCommitSha: cached.startCommitSha,
          },
        };
      }
      if (diff && cached && !cacheDecision.reusable) {
        logger.info(
          {
            podId,
            reason: cacheDecision.reason,
            cachedStatus: cached.status,
            cachedDiffHash: cached.diffHash,
            currentDiffHash,
            cachedSource: cached.diffSource,
            currentSource: diffSource,
            cachedFilesReviewed: cached.filesReviewed,
            currentFilesReviewed: scope.filesReviewed,
            cachedLinesAdded: cached.linesAdded,
            currentLinesAdded: scope.linesAdded,
            cachedLinesRemoved: cached.linesRemoved,
            currentLinesRemoved: scope.linesRemoved,
            cachedContainerId: cached.containerId,
            currentContainerId: pod.containerId ?? null,
            cachedWorktreePath: cached.worktreePath,
            currentWorktreePath: pod.worktreePath ?? null,
            cachedStartCommitSha: cached.startCommitSha,
            currentStartCommitSha: pod.startCommitSha ?? null,
          },
          'pre-submit review: ignoring cached verdict',
        );
      }

      const reviewerExecEnv = containerManager
        ? await podManager.getReviewerExecEnv(pod)
        : undefined;
      const reviewerContainerManager = containerManager
        ? withReviewerExecEnv(containerManager, reviewerExecEnv)
        : undefined;

      if (
        diff.trim() &&
        providerAttemptRepo &&
        !providerAttemptRepo.reservePreSubmitReview(podId)
      ) {
        const reasoning =
          'The two fresh pre-submit reviews for this provider attempt are exhausted. Fix known findings, disclose remaining uncertainty, and finish so independent daemon validation can perform final review.';
        emitValidationActivity(podId, `Pre-submit review limit reached — ${reasoning}`);
        return {
          status: 'skipped',
          skipReason: 'review_limit_reached',
          reasoning,
          issues: [],
          model: reviewerModel,
          durationMs: Date.now() - startedAt,
          filesReviewed: scope.filesReviewed,
          linesAdded: scope.linesAdded,
          linesRemoved: scope.linesRemoved,
        };
      }

      const result = await runPreSubmitReview(
        {
          ...prepared.opts,
          containerManager: reviewerContainerManager,
        },
        logger,
      );

      if (result.tokenUsage) {
        const currentPod = podRepo.getOrThrow(podId);
        const existingUsage = currentPod.phaseTokenUsage ?? {};
        const previousReview = existingUsage.review ?? { inputTokens: 0, outputTokens: 0 };
        const cachedInputTokens =
          (previousReview.cachedInputTokens ?? 0) + (result.tokenUsage.cachedInputTokens ?? 0);
        const cacheCreationInputTokens =
          (previousReview.cacheCreationInputTokens ?? 0) +
          (result.tokenUsage.cacheCreationInputTokens ?? 0);
        const costUsd = (previousReview.costUsd ?? 0) + (result.tokenUsage.costUsd ?? 0);
        podRepo.update(podId, {
          phaseTokenUsage: {
            ...existingUsage,
            review: {
              inputTokens: previousReview.inputTokens + result.tokenUsage.inputTokens,
              outputTokens: previousReview.outputTokens + result.tokenUsage.outputTokens,
              ...(cachedInputTokens > 0 && { cachedInputTokens }),
              ...(cacheCreationInputTokens > 0 && { cacheCreationInputTokens }),
              ...(costUsd > 0 && { costUsd }),
            },
          },
        });
      }

      // Cache the verdict on the pod so the daemon's full reviewer can skip
      // Tier 1 when the diff hasn't changed since this pre-submit pass.
      try {
        podRepo.update(podId, {
          preSubmitReview: {
            status: result.status,
            diffHash: result.diffHash,
            inputHash: prepared.inputHash,
            diffSource,
            filesReviewed: scope.filesReviewed,
            linesAdded: scope.linesAdded,
            linesRemoved: scope.linesRemoved,
            containerId: pod.containerId ?? null,
            worktreePath: pod.worktreePath ?? null,
            startCommitSha: pod.startCommitSha ?? null,
            issues: result.issues,
            reasoning: result.reasoning,
            model: result.model,
            checkedAt: new Date().toISOString(),
          },
        });
      } catch (err) {
        logger.warn({ err, podId }, 'pre-submit review: failed to cache verdict');
      }

      return {
        status: result.status,
        reasoning: result.reasoning,
        issues: result.issues,
        ...(result.skipReason ? { skipReason: result.skipReason } : {}),
        model: result.model,
        durationMs: result.durationMs,
        filesReviewed: scope.filesReviewed,
        linesAdded: scope.linesAdded,
        linesRemoved: scope.linesRemoved,
      };
    },

    async runValidationPhase(
      podId: string,
      phase: ValidationPhaseName,
    ): Promise<ValidationPhaseResult> {
      podManager.touchHeartbeat(podId);
      const pod = podManager.getSession(podId);
      if (!pod.containerId) {
        throw new Error(`Pod ${podId} has no container`);
      }
      const launch = launchForPod(pod);
      const legacy = launch ? null : legacyProfileForPod(pod);
      const commands = launch ? (launch.repository?.setup ?? null) : legacy;
      const skipSetup = launch
        ? !launch.workflow.validationPhases.includes('setup')
        : !!legacy?.skipValidationPhases?.includes('setup');
      const phaseConfig = resolveValidationPhase(phase, commands, skipSetup);
      if (!phaseConfig.command) {
        return {
          phase,
          configured: false,
          passed: false,
          exitCode: null,
          command: null,
          durationMs: 0,
          output: '',
        };
      }

      const cwd = commands?.buildWorkDir ? `/workspace/${commands.buildWorkDir}` : '/workspace';
      if (launch && !podManager.getValidationEnvironment)
        throw new AutopodError(
          'Scoped validation environment is unavailable',
          'SECRET_EXECUTION_ADAPTER_REQUIRED',
          503,
        );
      const env = launch
        ? await podManager.getValidationEnvironment?.(podId)
        : buildValidationExecEnv(
            legacy?.privateRegistries ?? [],
            legacy?.registryPat ?? null,
            legacy?.buildEnv ?? null,
          );
      // Like final validation, reapply only admitted literals after streaming's
      // user/transport wrappers. Resolved credentials stay in the scoped env.
      const nonSecretEnv = launch
        ? Object.fromEntries(
            Object.entries(launch.repository?.setup.buildEnv ?? {}).flatMap(([name, value]) =>
              'value' in value ? [[name, value.value]] : [],
            ),
          )
        : undefined;
      const cm = containerManagerFactory.get(pod.executionTarget);

      const startedAt = Date.now();
      emitValidationActivity(podId, `Self-validation ${phase} started`);
      let activityTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= phaseConfig.timeoutMs) {
          if (activityTimer) clearInterval(activityTimer);
          activityTimer = null;
          return;
        }
        podManager.touchHeartbeat(podId);
        emitValidationActivity(
          podId,
          `Self-validation ${phase} still running (${formatElapsedSeconds(elapsedMs)} elapsed)`,
        );
      }, VALIDATION_ACTIVITY_INTERVAL_MS);
      activityTimer.unref?.();

      try {
        const result = await runValidationCommand(
          cm,
          pod.executionTarget,
          pod.containerId,
          wrapValidationExecCommand(phaseConfig.command, env, nonSecretEnv),
          {
            cwd,
            timeout: phaseConfig.timeoutMs,
            ...(env ? { env } : {}),
          },
        );
        const durationMs = Date.now() - startedAt;
        const combined = `${result.stdout}\n${result.stderr}`.trim();
        podManager.touchHeartbeat(podId);
        emitValidationActivity(
          podId,
          result.exitCode === 0
            ? `Self-validation ${phase} command exited 0 (${formatElapsedSeconds(durationMs)} elapsed; outputs not verified)`
            : `Self-validation ${phase} failed (${formatElapsedSeconds(durationMs)} elapsed, exit ${result.exitCode})`,
        );
        return {
          phase,
          configured: true,
          passed: result.exitCode === 0,
          exitCode: result.exitCode,
          command: phaseConfig.command,
          durationMs,
          output: truncateOutput(combined),
        };
      } catch (err) {
        const durationMs = Date.now() - startedAt;
        const message = err instanceof Error ? err.message : String(err);
        const partial = (err as { partialOutput?: string })?.partialOutput ?? '';
        const interruption = isSelfValidationTimeout(err, message)
          ? 'timeout'
          : err instanceof ExecInterruptedError && err.execution?.cause === 'cancelled'
            ? 'cancelled'
            : undefined;
        const activity =
          interruption === 'timeout'
            ? 'timed out'
            : interruption === 'cancelled'
              ? 'interrupted'
              : 'errored';
        podManager.touchHeartbeat(podId);
        emitValidationActivity(
          podId,
          `Self-validation ${phase} ${activity} (${formatElapsedSeconds(durationMs)} elapsed)`,
        );
        return {
          phase,
          configured: true,
          passed: false,
          exitCode: null,
          ...(interruption ? { interruption } : {}),
          command: phaseConfig.command,
          durationMs,
          output: truncateOutput(
            partial ? `${message}\n\n--- partial output ---\n${partial}` : message,
          ),
        };
      } finally {
        if (activityTimer) clearInterval(activityTimer);
      }
    },

    validateBrowserUrl(_podId: string, url: string): void {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`validate_in_browser: invalid URL: ${url}`);
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(
          `validate_in_browser: only http(s) URLs are allowed. Got: ${parsed.protocol}`,
        );
      }
      const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
      // Allow only localhost / 127.0.0.1; block all other addresses including
      // private IP ranges and cloud metadata services.
      const isLoopbackFqdn = hostname === 'localhost';
      const isLoopbackIpv4 = /^\d+\.\d+\.\d+\.\d+$/.test(hostname) && hostname.startsWith('127.');
      const isPrivate = isPrivateIp(hostname);
      if (!isLoopbackFqdn && !isLoopbackIpv4) {
        if (isPrivate) {
          throw new Error(
            `validate_in_browser: private/metadata addresses are not allowed. Got: ${hostname}`,
          );
        }
        throw new Error(
          `validate_in_browser: only localhost or 127.x addresses are allowed. Got: ${hostname}`,
        );
      }
    },
  };
}

// Per-pod rate limit for non-pod scope suggestions. In-memory only —
// this is a defensive bound against a single pod spamming the approval queue,
// not a durable policy control.
const SUGGEST_LIMIT_PER_WINDOW = 5;
const SUGGEST_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const suggestBudget = new Map<string, { count: number; windowStart: number }>();

function consumeSuggestBudget(podId: string): {
  denied: boolean;
  retryAfterSeconds: number;
} {
  const now = Date.now();
  const entry = suggestBudget.get(podId);
  if (!entry || now - entry.windowStart >= SUGGEST_WINDOW_MS) {
    suggestBudget.set(podId, { count: 1, windowStart: now });
    return { denied: false, retryAfterSeconds: 0 };
  }
  if (entry.count >= SUGGEST_LIMIT_PER_WINDOW) {
    const retryAfterSeconds = Math.ceil((entry.windowStart + SUGGEST_WINDOW_MS - now) / 1000);
    return { denied: true, retryAfterSeconds };
  }
  entry.count += 1;
  return { denied: false, retryAfterSeconds: 0 };
}

/** Test-only: reset the per-pod suggestion rate-limit window. */
export function __resetSuggestBudgetForTests(): void {
  suggestBudget.clear();
}

function selectedMemoryIdsForPod(
  usageRepo: MemoryUsageRepository | undefined,
  podId: string,
): string[] {
  if (!usageRepo) return [];
  const ids = new Set<string>();
  for (const event of usageRepo.listByPod(podId)) {
    if (event.kind === 'selected' || event.kind === 'injected') {
      ids.add(event.memoryId);
    }
  }
  return [...ids].sort();
}

function validateMemoryPlanIntents(
  requiredMemoryIds: string[],
  intents: Array<{ memoryId: string; reason: string }> | undefined,
): void {
  validateMemoryReportItems({
    requiredMemoryIds,
    items: intents,
    fieldName: 'memoryIntents',
    outcomeRequired: false,
  });
}

function validateMemoryOutcomes(
  requiredMemoryIds: string[],
  outcomes: MemoryOutcomeItem[] | undefined,
): void {
  validateMemoryReportItems({
    requiredMemoryIds,
    items: outcomes,
    fieldName: 'memoryOutcomes',
    outcomeRequired: true,
  });
}

function validateMemoryReportItems(args: {
  requiredMemoryIds: string[];
  items: Array<{ memoryId: string; reason: string; outcome?: string }> | undefined;
  fieldName: 'memoryIntents' | 'memoryOutcomes';
  outcomeRequired: boolean;
}): void {
  const { requiredMemoryIds, items, fieldName, outcomeRequired } = args;
  if (!items) {
    throw new Error(
      `${fieldName} is required because selected/injected memories exist. Include one item per memory: ${requiredMemoryIds.join(', ')}.`,
    );
  }

  const required = new Set(requiredMemoryIds);
  const seen = new Set<string>();
  const invalid: string[] = [];
  for (const item of items) {
    if (!required.has(item.memoryId)) {
      invalid.push(item.memoryId);
      continue;
    }
    if (seen.has(item.memoryId)) {
      throw new Error(`${fieldName} contains duplicate memoryId: ${item.memoryId}`);
    }
    seen.add(item.memoryId);
    if (!item.reason.trim()) {
      throw new Error(`${fieldName} reason is required for memoryId: ${item.memoryId}`);
    }
    if (
      outcomeRequired &&
      item.outcome !== 'applied' &&
      item.outcome !== 'not_applicable' &&
      item.outcome !== 'harmful_stale'
    ) {
      throw new Error(
        `${fieldName} outcome for memoryId ${item.memoryId} must be applied, not_applicable, or harmful_stale.`,
      );
    }
  }

  if (invalid.length > 0) {
    throw new Error(
      `${fieldName} references memory IDs that were not selected/injected for this pod: ${invalid.join(', ')}.`,
    );
  }

  const missing = requiredMemoryIds.filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new Error(`${fieldName} is missing selected/injected memory IDs: ${missing.join(', ')}.`);
  }
}

function recordMemoryUsage(
  usageRepo: MemoryUsageRepository | undefined,
  podId: string,
  memoryId: string,
  kind: MemoryUsageKind,
  options?: {
    outcome?: MemoryUsageOutcome;
    reason?: string;
    relevanceReason?: string;
  },
): MemoryUsageEvent | undefined {
  return usageRepo?.record({
    id: generateId(8),
    memoryId,
    podId,
    kind,
    outcome: options?.outcome ?? null,
    reason: options?.reason ?? null,
    relevanceReason: options?.relevanceReason ?? null,
  });
}

function withReviewerExecEnv(
  containerManager: ContainerManager,
  reviewerExecEnv: Record<string, string> | undefined,
): ContainerManager {
  if (!reviewerExecEnv) return containerManager;

  return {
    supportsStreamingExec: containerManager.supportsStreamingExec,
    spawn(config) {
      return containerManager.spawn(config);
    },
    kill(containerId) {
      return containerManager.kill(containerId);
    },
    refreshFirewall(containerId, script) {
      return containerManager.refreshFirewall(containerId, script);
    },
    stop(containerId) {
      return containerManager.stop(containerId);
    },
    start(containerId, options) {
      return containerManager.start(containerId, options);
    },
    writeFile(containerId, path, content) {
      return containerManager.writeFile(containerId, path, content);
    },
    readFile(containerId, path) {
      return containerManager.readFile(containerId, path);
    },
    readFileBinary(containerId, path) {
      return containerManager.readFileBinary(containerId, path);
    },
    extractDirectoryFromContainer(containerId, containerPath, hostPath, excludes) {
      return containerManager.extractDirectoryFromContainer(
        containerId,
        containerPath,
        hostPath,
        excludes,
      );
    },
    getStatus(containerId) {
      return containerManager.getStatus(containerId);
    },
    execInContainer(containerId, command, options) {
      return containerManager.execInContainer(containerId, command, {
        ...options,
        env: { ...reviewerExecEnv, ...options?.env },
      });
    },
    execStreaming(containerId, command, options) {
      return containerManager.execStreaming(containerId, command, {
        ...options,
        env: { ...reviewerExecEnv, ...options?.env },
      });
    },
  };
}

const VALIDATE_LOCALLY_OUTPUT_BUDGET = 6_000;

/**
 * Truncate combined stdout+stderr to fit the agent's context.
 *
 * Failures usually surface near the end of build/test output, so we keep the
 * tail and drop the middle when the output is large. The head is retained too
 * because some failures (Biome rule errors, lint errors with file paths) are
 * easier to grok with a bit of preamble showing the command's shape.
 */
function truncateOutput(text: string): string {
  if (text.length <= VALIDATE_LOCALLY_OUTPUT_BUDGET) return text;
  const headLen = 1_000;
  const tailLen = VALIDATE_LOCALLY_OUTPUT_BUDGET - headLen - 80;
  const omitted = text.length - headLen - tailLen;
  const head = text.slice(0, headLen);
  const tail = text.slice(text.length - tailLen);
  return `${head}\n\n... [truncated ${omitted} chars in the middle] ...\n\n${tail}`;
}

function formatElapsedSeconds(elapsedMs: number): string {
  return `${Math.max(0, Math.floor(elapsedMs / 1_000))}s`;
}

function isSelfValidationTimeout(error: unknown, message: string): boolean {
  const cause = error instanceof ExecNotDispatchedError ? error.cause : error;
  if (cause instanceof ExecInterruptedError) return cause.execution?.cause === 'timeout';
  if (cause instanceof AutopodError) {
    if (cause.code === 'AZURE_SANDBOX_TIMEOUT') return true;
    if (cause.code === 'EXEC_EXIT_UNVERIFIED') {
      // Buffered staging exceptions serialize timeoutMs even for non-timeout failures.
      const { transport } = cause as AutopodError & {
        transport?: { operation?: unknown; failure?: unknown };
      };
      return transport?.operation === 'exec' && transport.failure === 'timeout';
    }
  }
  // Retain legacy untyped timeout diagnostics without matching metadata names.
  return /\b(?:timed?\s*out|timeout)\b/i.test(message);
}

interface ResolvedPhase {
  command: string | null;
  timeoutMs: number;
}

interface ValidationCommandSettings {
  validationSetupCommand?: string | null;
  lintCommand?: string | null;
  buildCommand?: string | null;
  testCommand?: string | null;
  buildTimeout?: number | null;
  lintTimeout?: number | null;
  testTimeout?: number | null;
}

function resolveValidationPhase(
  phase: ValidationPhaseName,
  settings: ValidationCommandSettings | null,
  skipSetup: boolean,
): ResolvedPhase {
  const profile = settings ?? {};
  switch (phase) {
    case 'setup':
      return {
        command: skipSetup ? null : (profile.validationSetupCommand?.trim() ?? null),
        timeoutMs: (profile.buildTimeout ?? 300) * 1_000,
      };
    case 'lint':
      return {
        command: profile.lintCommand ?? null,
        timeoutMs: (profile.lintTimeout ?? 120) * 1_000,
      };
    case 'build':
      return {
        command: profile.buildCommand ?? null,
        timeoutMs: (profile.buildTimeout ?? 300) * 1_000,
      };
    case 'tests':
      return {
        command: profile.testCommand ?? null,
        timeoutMs: (profile.testTimeout ?? 600) * 1_000,
      };
  }
}
