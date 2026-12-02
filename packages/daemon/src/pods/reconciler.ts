import { access } from 'node:fs/promises';
import type { Pod } from '@autopod/shared';
import type { Logger } from 'pino';
import type { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import {
  ARTIFACT_RESTART_REASON,
  hasInterruptedArtifactCollection,
} from './artifact-finalization-recovery.js';
import type { EventBus } from './event-bus.js';
import {
  assertFleetRecoveryAllowed,
  FleetRetentionFence,
  isOrdinaryFleetTask,
  retainFleetDisposition,
} from './fleet-retention-policy.js';
import type { PodRepository } from './pod-repository.js';
import { retainUnresolvedReconciliation } from './reconciliation-ownership.js';
import { sandboxStartupRetryInput } from './sandbox-startup-admission.js';
import { TaskRetryBlockedError } from './task-retry-ledger.js';
import { ValidationSupersededError } from './validation-ownership.js';
import { captureValidationMutationGuard } from './validation-recovery-policy.js';

export interface ReconcilerDependencies {
  podRepo: PodRepository;
  eventBus: EventBus;
  sandboxContainerManager: SandboxContainerManager;
  preserveWorkspace: (podId: string) => Promise<void>;
  quiesceSandboxAgent: (podId: string) => Promise<void>;
  suspendSandbox: (podId: string) => Promise<void>;
  enqueueSession: (podId: string) => void;
  reconcileInfrastructureBlocker?(podId: string): Promise<void>;
  /**
   * Why the daemon restarted, when the previous process ended without a stop
   * request. Appended to the reasons operators read, so a crash or a host
   * out-of-memory kill is not mistaken for a deploy.
   */
  restartCause?: string;
  logger: Logger;
}

function withRestartCause(reason: string, deps: Pick<ReconcilerDependencies, 'restartCause'>) {
  return deps.restartCause ? `${reason} ${deps.restartCause}` : reason;
}

const MAX_RESTART_RECOVERIES = 3;

/**
 * Reconciles sandbox pods on daemon restart.
 *
 * Finds active or parked pods with executionTarget='sandbox', checks their
 * sandbox state, and preserves recoverable work without restarting the agent.
 */
export async function reconcileSandboxSessions(deps: ReconcilerDependencies): Promise<void> {
  const { podRepo, eventBus, logger } = deps;

  // Paused and awaiting-input pods can still contain workspace state that never
  // reached the host before an earlier crash. Include them so deploying this
  // recovery fix preserves already-parked sandboxes as well as newly interrupted runs.
  const candidateStatuses = ['provisioning', 'running', 'awaiting_input', 'paused'] as const;
  const sandboxSessions = candidateStatuses.flatMap((status) =>
    podRepo
      .list({ status })
      .map((pod) => podRepo.getOrThrow(pod.id))
      .filter(
        (pod) =>
          pod.status === status &&
          pod.executionTarget === 'sandbox' &&
          !retainFleetDisposition(podRepo, pod) &&
          (pod.status === 'provisioning' ||
            Boolean(pod.containerId) ||
            hasInterruptedArtifactCollection(pod)),
      ),
  );

  if (sandboxSessions.length === 0) {
    logger.info('No sandbox pods to reconcile');
    return;
  }

  logger.info({ count: sandboxSessions.length }, 'Reconciling sandbox pods');

  for (const pod of sandboxSessions) {
    if (retainUnresolvedReconciliation(pod.id, podRepo)) continue;
    try {
      await reconcileSession(pod, deps);
    } catch (err) {
      if (err instanceof ValidationSupersededError) {
        logger.info({ podId: pod.id }, 'Superseded sandbox restart recovery discarded');
        continue;
      }
      if (
        err instanceof FleetRetentionFence ||
        retainFleetDisposition(podRepo, podRepo.getOrThrow(pod.id))
      ) {
        logger.info({ err, podId: pod.id }, 'Fleet disposition retained during sandbox recovery');
        continue;
      }
      const reason = withRestartCause(
        `Sandbox workspace preservation failed after daemon restart; the sandbox was retained for operator recovery: ${
          err instanceof Error ? err.message : String(err)
        }`,
        deps,
      );
      logger.error({ err, podId: pod.id }, 'Failed to preserve sandbox pod during reconciliation');
      parkSession(pod, 'failed', reason, podRepo, eventBus);
    }
  }
}

async function reconcileSession(pod: Pod, deps: ReconcilerDependencies): Promise<void> {
  const { sandboxContainerManager, podRepo, eventBus, logger } = deps;
  const assertEpoch = captureValidationMutationGuard(podRepo, pod);
  const assertCurrent = () => {
    assertFleetRecoveryAllowed(podRepo, pod.id);
    assertEpoch();
  };
  assertCurrent();
  if (podRepo.hasInfrastructureBlocker?.(pod.id)) {
    podRepo.update(pod.id, {
      lastRecoveryTrigger: 'restart',
      lastCorrectionMessage:
        'Infrastructure remains blocked. Original execution, source and reports retained; no automatic retry or chat recovery is supported.',
    });
    try {
      await deps.reconcileInfrastructureBlocker?.(pod.id);
    } catch (err) {
      // An unavailable settlement read is not permission to park or release ownership.
      logger.error(
        { err, podId: pod.id },
        'Infrastructure reconciliation retained original ownership',
      );
    }
    return;
  }
  if (podRepo.completionJournal?.hasImplementationHold(pod.id)) return;
  if (hasInterruptedArtifactCollection(pod)) {
    parkSession(pod, 'failed', ARTIFACT_RESTART_REASON, podRepo, eventBus);
    return;
  }
  if (pod.status === 'provisioning') {
    await recoverInterruptedProvisioning(pod, deps, assertCurrent);
    return;
  }
  if (!pod.containerId) return;
  const containerId = pod.containerId;

  const status = await sandboxContainerManager.getStatus(containerId);
  assertCurrent();

  switch (status) {
    case 'running':
    case 'stopped': {
      if (status === 'stopped') await sandboxContainerManager.start(containerId, { assertCurrent });
      // The original streaming exec is no longer observable after daemon restart.
      // Stop that worker before snapshotting so it cannot mutate the workspace while
      // recovery is being prepared. The sandbox itself is retained and suspended.
      assertCurrent();
      await deps.quiesceSandboxAgent(pod.id);
      assertCurrent();
      await deps.preserveWorkspace(pod.id);
      assertCurrent();
      await deps.suspendSandbox(pod.id);
      assertCurrent();
      const reason = withRestartCause(
        'Sandbox workspace and session were preserved after daemon restart. The sandbox is suspended and will resume in place when work continues.',
        deps,
      );
      logger.warn({ podId: pod.id, containerId }, reason);
      parkSession(pod, 'paused', reason, podRepo, eventBus);
      break;
    }

    case 'unknown': {
      // An indeterminate status can be a transient data-plane failure. Keep the
      // sandbox and workspace intact so an operator or a later restart can
      // recover it; only a confirmed stopped state may drive terminal cleanup.
      const reason = withRestartCause(
        'Sandbox status is unavailable after daemon restart; retaining the sandbox and parking the pod for recovery.',
        deps,
      );
      logger.warn({ podId: pod.id, containerId }, reason);
      parkSession(pod, 'paused', reason, podRepo, eventBus);
      break;
    }

    case 'deleted': {
      if (pod.pendingEscalation) {
        parkSession(
          pod,
          'failed',
          'Sandbox is unavailable; the unanswered decision and saved work remain for operator recovery.',
          podRepo,
          eventBus,
        );
        return;
      }
      logger.warn({ podId: pod.id, containerId }, 'Sandbox was deleted, marking pod killed');
      markSessionFailed(pod, podRepo, eventBus, logger);
      break;
    }
  }
}

async function recoverInterruptedProvisioning(
  pod: Pod,
  deps: ReconcilerDependencies,
  assertCurrent: () => void,
): Promise<void> {
  const { podRepo, eventBus, enqueueSession, logger } = deps;
  const hold = (reason: string) => {
    assertCurrent();
    const message = `Sandbox provisioning held after daemon restart: ${reason} No automatic retry or sandbox reuse was attempted. Inspect ap retry-state ${pod.id} --stage sandbox_startup --json and reconcile any original sandbox before trying again.`;
    // A held pod is inspected again on every later start. It keeps the reason and
    // the restart cause recorded when it was first held.
    if (pod.lastRecoveryTrigger === 'restart' && pod.failureReason?.startsWith(message)) return;
    parkSession(pod, 'failed', withRestartCause(message, deps), podRepo, eventBus);
    logger.warn({ podId: pod.id, containerId: pod.containerId }, message);
  };
  if (pod.containerId) {
    hold(`recorded sandbox ${pod.containerId} has no verified provisioning completion.`);
    return;
  }
  const ledger = podRepo.sandboxStartupRetries;
  const evidence = ledger?.inspectCurrentAttempt(pod.id, pod.lifecycleGeneration);
  const attempt = evidence?.current;
  // The startup claim precedes PIM and ordinary provisioning. A started or
  // missing claim cannot rule out create: spawn only returns after upload.
  if (!ledger || !attempt || attempt.startedAt || evidence?.otherUnresolvedStart) {
    hold('allocation is unverified; a missing sandbox ID does not prove create was not sent.');
    return;
  }
  const { identity, bindingHash } = sandboxStartupRetryInput(pod);
  const canRetry = () => {
    try {
      // A settled unstarted admission proves no dispatch for that attempt, not
      // permission to consume a new one. Inspect without allocating or using a grant.
      ledger.preview(pod.id, pod.lifecycleGeneration, identity, bindingHash, [], true);
      return true;
    } catch (err) {
      if (!(err instanceof TaskRetryBlockedError)) throw err;
      hold(
        `startup was not dispatched, but the retry ledger blocks a new admission. ${err.message}.`,
      );
      return false;
    }
  };
  if (!canRetry()) return;
  const nextRecoveryCount = (pod.recoveryCount ?? 0) + 1;
  if (nextRecoveryCount > MAX_RESTART_RECOVERIES) {
    hold(`restart recovery limit of ${MAX_RESTART_RECOVERIES} reached.`);
    return;
  }

  // The same exact admission must still be known not to have dispatched.
  // Preserve a recorded host worktree when it still exists.
  let survivingWorktreePath: string | null = null;
  if (pod.worktreePath) {
    try {
      await access(pod.worktreePath);
      survivingWorktreePath = pod.worktreePath;
    } catch {
      logger.warn(
        { podId: pod.id, worktreePath: pod.worktreePath },
        'Interrupted sandbox provisioning worktree is unavailable; restarting setup',
      );
    }
  }

  assertCurrent();
  const latest = ledger.inspectCurrentAttempt(pod.id, pod.lifecycleGeneration);
  if (latest.current?.id !== attempt.id || latest.current.startedAt || latest.otherUnresolvedStart)
    throw new ValidationSupersededError();
  if (!canRetry()) return;
  const reason = survivingWorktreePath
    ? 'Sandbox provisioning was interrupted by a daemon restart; resuming setup with the surviving worktree.'
    : 'Sandbox provisioning was interrupted by a daemon restart before a recoverable worktree was recorded; restarting setup from the original ref.';
  podRepo.update(pod.id, {
    status: 'queued',
    worktreePath: survivingWorktreePath,
    recoveryWorktreePath: survivingWorktreePath,
    recoveryCount: nextRecoveryCount,
    validationAttempts: 0,
    lastRecoveryTrigger: 'restart',
    completedAt: null,
    failureReason: null,
    lastCorrectionMessage: reason,
  });
  emitStatusChanged(pod.id, pod.status, 'queued', eventBus);
  enqueueSession(pod.id);
  logger.info(
    { podId: pod.id, worktreePath: survivingWorktreePath, recoveryCount: nextRecoveryCount },
    'Interrupted sandbox provisioning re-queued after daemon restart',
  );
}

function emitStatusChanged(
  podId: string,
  previousStatus: Pod['status'],
  newStatus: Pod['status'],
  eventBus: EventBus,
): void {
  eventBus.emit({
    type: 'pod.status_changed',
    timestamp: new Date().toISOString(),
    podId,
    previousStatus,
    newStatus,
  });
}

function parkSession(
  pod: Pod,
  status: 'paused' | 'failed',
  reason: string,
  podRepo: PodRepository,
  eventBus: EventBus,
): void {
  const previousStatus = pod.status;
  const provisioningHold = status === 'failed' && previousStatus === 'provisioning';
  // Do not make an incomplete setup eligible for failed-pod validation/Resume
  // when it has a resource pointer. Keep a pending decision out of running-
  // sandbox recovery too. Neither disposition occupies a processPod slot.
  const keepProvisioning =
    provisioningHold && Boolean(pod.containerId || pod.worktreePath || pod.pendingEscalation);
  const newStatus = keepProvisioning
    ? previousStatus
    : pod.pendingEscalation
      ? 'awaiting_input'
      : status;
  podRepo.update(pod.id, {
    status: newStatus,
    pauseReason:
      status === 'paused'
        ? pod.status === 'paused'
          ? (pod.pauseReason ?? (isOrdinaryFleetTask(podRepo, pod) ? null : 'manual'))
          : isOrdinaryFleetTask(podRepo, pod)
            ? null
            : 'manual'
        : null,
    lastCorrectionMessage: reason,
    ...(status === 'paused' || provisioningHold ? { lastRecoveryTrigger: 'restart' as const } : {}),
    ...(provisioningHold ? { failureReason: reason } : {}),
    ...(newStatus === 'failed' ? { completedAt: new Date().toISOString() } : {}),
  });

  const timestamp = new Date().toISOString();
  if (!keepProvisioning)
    eventBus.emit({
      type: 'pod.status_changed',
      timestamp,
      podId: pod.id,
      previousStatus,
      newStatus,
    });
  eventBus.emit({
    type: 'pod.agent_activity',
    timestamp,
    podId: pod.id,
    event: { type: 'status', timestamp, message: reason },
  });
}

function markSessionFailed(
  pod: Pod,
  podRepo: PodRepository,
  eventBus: EventBus,
  logger: Logger,
): void {
  try {
    const previousStatus = pod.status;
    // Route the interrupted state through killing → killed for terminal cleanup.
    podRepo.update(pod.id, { status: 'killing' });
    podRepo.update(pod.id, {
      status: 'killed',
      completedAt: new Date().toISOString(),
    });

    eventBus.emit({
      type: 'pod.status_changed',
      timestamp: new Date().toISOString(),
      podId: pod.id,
      previousStatus,
      newStatus: 'killed',
    });

    eventBus.emit({
      type: 'pod.completed',
      timestamp: new Date().toISOString(),
      podId: pod.id,
      finalStatus: 'killed',
      summary: {
        id: pod.id,
        profileName: pod.profileName,
        task: pod.task,
        status: 'killed',
        model: pod.model,
        runtime: pod.runtime,
        duration: pod.startedAt ? Date.now() - new Date(pod.startedAt).getTime() : null,
        filesChanged: pod.filesChanged,
        createdAt: pod.createdAt,
      },
    });

    logger.info({ podId: pod.id }, 'Sandbox pod marked as killed after reconciliation');
  } catch (err) {
    logger.error({ err, podId: pod.id }, 'Failed to mark sandbox pod as failed');
  }
}
