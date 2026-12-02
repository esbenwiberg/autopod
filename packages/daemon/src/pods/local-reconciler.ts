import { access } from 'node:fs/promises';
import type { Pod, PodGoal, PodStatus } from '@autopod/shared';
import type { Logger } from 'pino';
import type { ContainerManager } from '../interfaces/container-manager.js';
import {
  ARTIFACT_RESTART_REASON,
  hasInterruptedArtifactCollection,
} from './artifact-finalization-recovery.js';
import type { EventBus } from './event-bus.js';
import { dockerNetworkCapacityWait } from './execution-capacity-retry.js';
import {
  assertFleetRecoveryAllowed,
  FleetRetentionFence,
  retainFleetDisposition,
} from './fleet-retention-policy.js';
import type { PodRepository } from './pod-repository.js';
import { retainUnresolvedReconciliation } from './reconciliation-ownership.js';
import type { ValidationRepository } from './validation-repository.js';

export type ReconcileTrigger = 'restart' | 'wake';

export interface LocalReconcilerDependencies {
  podRepo: PodRepository;
  eventBus: EventBus;
  containerManager: ContainerManager;
  enqueueSession: (podId: string) => void;
  validationRepo: ValidationRepository;
  /** Clean up recorded sidecars and the per-pod network before replacement provisioning. */
  cleanupPodResources?: (podId: string) => Promise<void>;
  logger: Logger;
  /** What caused this reconcile pass. Defaults to 'restart' for backwards compat. */
  trigger?: ReconcileTrigger;
  readNativeGoal?(podId: string): PodGoal | null;
  finishCancelledGoal?(podId: string): Promise<void>;
  /** Preserve and park only a positively settled infrastructure-blocked worker. */
  reconcileInfrastructureBlocker?(podId: string): Promise<void>;
}

export interface ReconcileResult {
  recovered: string[];
  killed: string[];
  skipped: string[];
}

/**
 * Reconciles local (Docker) pods on daemon restart.
 *
 * Instead of blindly killing all orphaned pods, this reconciler:
 * - Recovers pods whose worktree still exists on disk (re-queues them)
 * - Kills pods whose worktree is gone (unrecoverable)
 * - Finishes pods that were mid-kill
 * - Skips pods in `queued` (they'll be processed normally)
 *
 * **MUST run to completion BEFORE `rehydrateDependentSessions()` in startup.**
 * Otherwise: rehydrate enqueues a series-dep pod, processPod synchronously
 * transitions it queued→provisioning, then this reconciler iterates the
 * `provisioning` status bucket and kills the pod for missing worktree —
 * because processPod hasn't created the worktree yet. The caller in
 * `index.ts` enforces the ordering by `await`-ing this function.
 */
export async function reconcileLocalSessions(
  deps: LocalReconcilerDependencies,
): Promise<ReconcileResult> {
  const { podRepo, logger } = deps;
  const result: ReconcileResult = { recovered: [], killed: [], skipped: [] };

  const orphanStatuses = [
    'running',
    'provisioning',
    'queued',
    'awaiting_input',
    'validating',
    'paused',
    'killing',
    'handoff',
  ] as const;

  const visited = new Set<string>();
  for (const status of orphanStatuses) {
    const pods = podRepo.list({ status });
    const localSessions = pods.filter((s) => s.executionTarget === 'local');

    for (const pod of localSessions) {
      if (visited.has(pod.id)) continue;
      visited.add(pod.id);
      // Visibility and an explicit human pause are not permission to resume work.
      // Keep unknown worker/accounting claims intact; do not inspect or stop resources.
      if (retainFleetDisposition(podRepo, pod)) {
        result.skipped.push(pod.id);
        continue;
      }
      if (retainUnresolvedReconciliation(pod.id, podRepo, deps.trigger)) {
        result.skipped.push(pod.id);
        continue;
      }
      try {
        const current = podRepo.getOrThrow(pod.id);
        if (current.status !== status || current.executionTarget !== 'local') continue;
        await reconcileSession(current, deps, result);
      } catch (err) {
        if (
          err instanceof FleetRetentionFence ||
          retainFleetDisposition(podRepo, podRepo.getOrThrow(pod.id))
        ) {
          logger.info({ err, podId: pod.id }, 'Fleet disposition retained during local recovery');
          result.skipped.push(pod.id);
          continue;
        }
        logger.error({ err, podId: pod.id }, 'Failed to reconcile local pod');
        markSessionKilled(pod, deps);
        result.killed.push(pod.id);
      }
    }
  }

  return result;
}

async function reconcileSession(
  pod: Pod,
  deps: LocalReconcilerDependencies,
  result: ReconcileResult,
): Promise<void> {
  const { podRepo, eventBus, containerManager, enqueueSession, logger } = deps;

  assertFleetRecoveryAllowed(podRepo, pod.id);
  // A daemon restart is not an answer to a human decision. Retain its identity
  // and resources; a later explicit reply drives recovery rather than auto-dispatch.
  if (pod.status === 'awaiting_input' || pod.pendingEscalation) {
    podRepo.update(pod.id, {
      lastRecoveryTrigger: 'restart',
      lastCorrectionMessage:
        'Human decision remains pending after daemon restart. Review the pending question; preserved worker state may require recovery before continuation.',
    });
    result.skipped.push(pod.id);
    return;
  }

  if (podRepo.hasInfrastructureBlocker?.(pod.id)) {
    podRepo.update(pod.id, {
      lastRecoveryTrigger: deps.trigger ?? 'restart',
      lastCorrectionMessage:
        'Infrastructure remains blocked. Original execution, source and reports retained; no automatic retry or chat recovery is supported.',
    });
    try {
      const goal = deps.readNativeGoal?.(pod.id);
      if (goal?.fence && !goal.executionStopped) {
        result.skipped.push(pod.id);
        return;
      }
      await deps.reconcileInfrastructureBlocker?.(pod.id);
    } catch (err) {
      // Failed reads/preservation must not reach the generic mark-killed fallback.
      logger.error(
        { err, podId: pod.id },
        'Infrastructure reconciliation retained original ownership',
      );
    }
    result.skipped.push(pod.id);
    return;
  }

  if (podRepo.completionJournal?.hasImplementationHold(pod.id)) {
    // Keep active/unknown execution and source evidence intact; restart is not release.
    result.skipped.push(pod.id);
    return;
  }

  const nativeGoal = deps.readNativeGoal?.(pod.id);
  if (
    nativeGoal?.fence &&
    !hasInterruptedArtifactCollection(pod) &&
    !(pod.status === 'queued' && nativeGoal.controlIntent === 'resume')
  ) {
    if (!nativeGoal.executionStopped) {
      result.skipped.push(pod.id);
      return;
    }
    if (nativeGoal.state === 'achieved') {
      podRepo.update(pod.id, { skipAgent: true });
    } else if (nativeGoal.state === 'cancelled' && deps.finishCancelledGoal) {
      await deps.finishCancelledGoal(pod.id);
      result.killed.push(pod.id);
      return;
    } else {
      podRepo.update(pod.id, {
        status: 'paused',
        lastRecoveryTrigger: deps.trigger ?? 'restart',
        pauseReason: 'Native Goal was recovered. Resume explicitly when ready.',
      });
      if (pod.status !== 'paused') emitStatusChanged(pod.id, pod.status, 'paused', eventBus);
      result.skipped.push(pod.id);
      return;
    }
  }

  if (hasInterruptedArtifactCollection(pod)) {
    podRepo.update(pod.id, {
      status: 'failed',
      failureReason: ARTIFACT_RESTART_REASON,
      lastRecoveryTrigger: deps.trigger ?? 'restart',
      lastCorrectionMessage: ARTIFACT_RESTART_REASON,
    });
    emitStatusChanged(pod.id, pod.status, 'failed', eventBus);
    result.skipped.push(pod.id);
    return;
  }

  // 0. Workspace pods whose container is still alive — restore running status in-place.
  //    Docker containers are independent processes and survive daemon restarts, so there
  //    is no reason to kill and re-provision them. Preserves user state (e.g. Claude auth
  //    from /login) across daemon restarts without touching the container at all.
  if (pod.outputMode === 'workspace' && pod.containerId) {
    try {
      const containerStatus = await containerManager.getStatus(pod.containerId);
      assertFleetRecoveryAllowed(podRepo, pod.id);
      if (containerStatus === 'running') {
        const previousStatus = pod.status;
        podRepo.update(pod.id, { status: 'running' });
        emitStatusChanged(pod.id, previousStatus, 'running', eventBus);
        result.recovered.push(pod.id);
        logger.info(
          { podId: pod.id, containerId: pod.containerId },
          'Workspace pod container still running — restored without re-provisioning',
        );
        return;
      }
    } catch (err) {
      if (err instanceof FleetRetentionFence) throw err;
      // getStatus threw — container is gone; fall through to normal reconciliation
    }
  }

  // 1. Sessions in `handoff` → re-enqueue with status preserved so processPod's
  //    handoff branch runs (sync workspace from interactive container, stop it,
  //    compose handoffContext, then transition to provisioning). The interactive
  //    container typically survives the daemon restart since Docker is independent.
  if (pod.status === 'handoff') {
    enqueueSession(pod.id);
    result.recovered.push(pod.id);
    logger.info(
      { podId: pod.id, containerId: pod.containerId, worktreePath: pod.worktreePath },
      'Handoff pod re-enqueued — processPod will resume handoff flow',
    );
    return;
  }

  // 2. Sessions already in `killing` → finish the kill
  if (pod.status === 'killing') {
    logger.info({ podId: pod.id }, 'Finishing kill for pod stuck in killing state');
    podRepo.update(pod.id, {
      status: 'killed',
      completedAt: new Date().toISOString(),
    });
    emitStatusChanged(pod.id, 'killing', 'killed', eventBus);
    emitCompleted(pod, 'killed', eventBus);
    result.killed.push(pod.id);
    return;
  }

  // 2. Sessions in `queued` → re-enqueue. The queue is in-memory only, so a
  //    daemon restart drops every pod that was waiting in it. Without this,
  //    queued pods sit forever (no code path enqueues them post-startup).
  //
  //    Series dependents are skipped here — `rehydrateDependentSessions()`
  //    runs later in startup and enqueues only the deps whose parents are
  //    actually done. Enqueueing them here would race the parent's worktree.
  if (pod.status === 'queued') {
    const networkWait = dockerNetworkCapacityWait(pod);
    const hasUnresolvedDeps = pod.dependsOnPodIds.length > 0 || !!pod.dependsOnPodId;
    // A subnet wait already passed dependency admission and prepared its source.
    if (hasUnresolvedDeps && !networkWait) {
      result.skipped.push(pod.id);
      logger.debug({ podId: pod.id }, 'Queued series dep — leaving for rehydrateDependentSessions');
      return;
    }
    // Queued automatic retries keep their durable deadline across a restart.
    const queuedRetry =
      networkWait ??
      (pod.infrastructureFailure?.source === 'git-fetch' ||
      pod.infrastructureFailure?.source === 'execution-capacity'
        ? pod.infrastructureFailure
        : null);
    const retryNotBefore = queuedRetry ? new Date(queuedRetry.retryNotBefore).getTime() : null;
    if (queuedRetry && retryNotBefore && retryNotBefore > Date.now()) {
      const remaining = retryNotBefore - Date.now();
      const timer = setTimeout(() => {
        let current: Pod;
        try {
          current = podRepo.getOrThrow(pod.id);
        } catch {
          return;
        }
        if (
          current.status === 'queued' &&
          current.lifecycleGeneration === pod.lifecycleGeneration &&
          current.infrastructureFailure?.source === queuedRetry.source &&
          current.infrastructureFailure.retryNotBefore === queuedRetry.retryNotBefore
        ) {
          enqueueSession(pod.id);
        }
      }, remaining);
      timer.unref();
      result.recovered.push(pod.id);
      logger.info(
        { podId: pod.id, remaining, source: queuedRetry.source },
        'Queued provisioning retry rehydrated after restart',
      );
      return;
    }
    enqueueSession(pod.id);
    result.recovered.push(pod.id);
    logger.info({ podId: pod.id }, 'Queued pod re-enqueued after daemon restart');
    return;
  }

  // 3. Sessions with a worktree that still exists → recover
  const survivingWorktree = pod.worktreePath && (await pathExists(pod.worktreePath));
  assertFleetRecoveryAllowed(podRepo, pod.id);
  if (survivingWorktree) {
    await recoverSession(pod, deps, result);
    return;
  }

  // 4. Interactive pods (workspace) can always be re-provisioned with a fresh
  //    container — there is no agent state to recover. Re-queue without recovery
  //    worktree so processPod starts clean.
  if (pod.outputMode === 'workspace') {
    result.recovered.push(pod.id);
    const previousStatus = pod.status;
    podRepo.update(pod.id, { status: 'queued', containerId: null, recoveryWorktreePath: null });
    emitStatusChanged(pod.id, previousStatus, 'queued', eventBus);
    enqueueSession(pod.id);
    logger.info(
      { podId: pod.id, previousStatus },
      'Interactive pod re-queued with fresh container (no worktree to recover)',
    );
    return;
  }

  // 5. Sessions whose worktree is gone → kill (unrecoverable)
  logger.warn(
    { podId: pod.id, worktreePath: pod.worktreePath },
    'Worktree missing — killing unrecoverable pod',
  );
  markSessionKilled(pod, deps);
  result.killed.push(pod.id);
}

async function recoverSession(
  pod: Pod,
  deps: LocalReconcilerDependencies,
  result: ReconcileResult,
): Promise<void> {
  const { podRepo, eventBus, containerManager, enqueueSession, logger } = deps;
  const trigger: ReconcileTrigger = deps.trigger ?? 'restart';
  assertFleetRecoveryAllowed(podRepo, pod.id);

  // If the pod was mid-validation when the daemon crashed and validation had already
  // passed (result persisted in DB) + the PR was already created, recover directly to
  // `validated` — no need to re-run the agent or re-run validation.
  if (pod.status === 'validating' && pod.prUrl) {
    const stored = deps.validationRepo.getForSession(pod.id);
    const lastResult = stored[stored.length - 1];
    if (lastResult?.result.overall === 'pass') {
      if (pod.containerId) {
        try {
          await containerManager.kill(pod.containerId);
        } catch {
          // Container already gone — expected after a crash/restart
        }
      }
      assertFleetRecoveryAllowed(podRepo, pod.id);
      podRepo.update(pod.id, { status: 'validated', containerId: null });
      emitStatusChanged(pod.id, 'validating', 'validated', eventBus);
      logger.info(
        { podId: pod.id, prUrl: pod.prUrl },
        'Pod recovered — validation already passed, skipping re-validation',
      );
      result.recovered.push(pod.id);
      return;
    }
  }

  // Cap how many times we'll re-queue a pod across daemon restarts. Without this,
  // a pod whose validation reliably hangs or crashes the daemon can be re-spawned
  // forever — burning cycles on every dev-mode reload. After the cap, transition
  // to `failed` so the human can decide what to do (Rework / Fix Manually / Delete).
  // A user-driven force-rework resets this counter (see pod-manager.triggerValidation).
  // Wake-recovery skips the cap entirely — the pod was interrupted by a host sleep,
  // not by a repeating crash, so penalising it would incorrectly mark healthy pods failed.
  const MAX_RECOVERIES = 3;
  if (trigger !== 'wake') {
    const nextRecoveryCount = (pod.recoveryCount ?? 0) + 1;
    if (nextRecoveryCount > MAX_RECOVERIES) {
      logger.warn(
        {
          podId: pod.id,
          recoveryCount: pod.recoveryCount,
          maxRecoveries: MAX_RECOVERIES,
          previousStatus: pod.status,
        },
        'Pod exceeded recovery cap — marking failed instead of re-queueing',
      );
      assertFleetRecoveryAllowed(podRepo, pod.id);
      if (pod.containerId) {
        try {
          await containerManager.kill(pod.containerId);
        } catch {
          // Container already gone — expected after a crash/restart
        }
      }
      assertFleetRecoveryAllowed(podRepo, pod.id);
      const previousStatus = pod.status;
      podRepo.update(pod.id, {
        status: 'failed',
        containerId: null,
        completedAt: new Date().toISOString(),
      });
      emitStatusChanged(pod.id, previousStatus, 'failed', eventBus);
      result.killed.push(pod.id);
      return;
    }
    podRepo.update(pod.id, { recoveryCount: nextRecoveryCount });
  }

  // Kill the old container (best-effort — it may already be gone after daemon restart)
  assertFleetRecoveryAllowed(podRepo, pod.id);
  if (pod.containerId) {
    try {
      await containerManager.kill(pod.containerId);
    } catch {
      // Container already gone — expected after a crash/restart
    }
  }

  assertFleetRecoveryAllowed(podRepo, pod.id);
  // A non-terminal pod's sidecars are intentionally excluded from global orphan
  // reconciliation. Clean up this pod's recorded resources before enqueueing a
  // replacement, otherwise sidecar spawn can collide with the surviving name.
  if (deps.cleanupPodResources) {
    try {
      await deps.cleanupPodResources(pod.id);
      assertFleetRecoveryAllowed(podRepo, pod.id);
    } catch (err) {
      if (err instanceof FleetRetentionFence) throw err;
      if (retainFleetDisposition(podRepo, podRepo.getOrThrow(pod.id))) {
        logger.error(
          { err, podId: pod.id },
          'Cleanup ended after a fleet disposition; no further recovery effects admitted',
        );
        throw new FleetRetentionFence(pod.id);
      }
      const previousStatus = pod.status;
      const failureReason = `Restart recovery could not clean up stale pod resources: ${
        err instanceof Error ? err.message : String(err)
      }`;
      podRepo.update(pod.id, {
        status: 'failed',
        completedAt: new Date().toISOString(),
        failureReason,
      });
      emitStatusChanged(pod.id, previousStatus, 'failed', eventBus);
      logger.error({ err, podId: pod.id }, 'Pod resource cleanup failed during recovery');
      result.killed.push(pod.id);
      return;
    }
  }

  // Bypass the state machine for recovery: direct update to `queued`.
  //
  // Why bypass? The normal state machine doesn't allow transitions like
  // running → queued or validating → queued. This is a crash recovery path,
  // not normal flow. The pod will get a fresh container with the
  // surviving worktree bind-mounted, so all file state is preserved.
  const previousStatus = pod.status;
  podRepo.update(pod.id, {
    status: 'queued',
    containerId: null,
    recoveryWorktreePath: pod.worktreePath,
    validationAttempts: 0,
    lastRecoveryTrigger: trigger,
    // A pod in `validating` has already completed its agent run. After a daemon
    // restart, re-provision a fresh container and jump straight back to
    // validation instead of spawning/resuming the agent and risking duplicate
    // edits.
    ...(previousStatus === 'validating' ? { skipAgent: true } : {}),
  });

  emitStatusChanged(pod.id, previousStatus, 'queued', eventBus);
  enqueueSession(pod.id);

  logger.info(
    { podId: pod.id, worktreePath: pod.worktreePath, previousStatus, trigger },
    'Pod recovered — re-queued with surviving worktree',
  );
  result.recovered.push(pod.id);
}

function markSessionKilled(pod: Pod, deps: LocalReconcilerDependencies): void {
  const { podRepo, eventBus, logger } = deps;
  try {
    const previousStatus = pod.status;

    // Transition through killing → killed to keep the audit trail clean
    if (previousStatus !== 'killing') {
      podRepo.update(pod.id, { status: 'killing' });
    }
    podRepo.update(pod.id, {
      status: 'killed',
      completedAt: new Date().toISOString(),
    });

    emitStatusChanged(pod.id, previousStatus, 'killed', eventBus);
    emitCompleted(pod, 'killed', eventBus);

    logger.info({ podId: pod.id }, 'Local pod marked as killed after reconciliation');
  } catch (err) {
    logger.error({ err, podId: pod.id }, 'Failed to mark local pod as killed');
  }
}

function emitStatusChanged(
  podId: string,
  previousStatus: PodStatus,
  newStatus: PodStatus,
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

function emitCompleted(pod: Pod, finalStatus: 'killed', eventBus: EventBus): void {
  eventBus.emit({
    type: 'pod.completed',
    timestamp: new Date().toISOString(),
    podId: pod.id,
    finalStatus,
    summary: {
      id: pod.id,
      profileName: pod.profileName,
      task: pod.task,
      status: finalStatus,
      model: pod.model,
      runtime: pod.runtime,
      duration: pod.startedAt ? Date.now() - new Date(pod.startedAt).getTime() : null,
      filesChanged: pod.filesChanged,
      createdAt: pod.createdAt,
    },
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
