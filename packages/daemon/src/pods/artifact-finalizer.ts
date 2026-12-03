import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { AutopodError, type Pod } from '@autopod/shared';
import type { Logger } from 'pino';
import { atomicPodChange } from '../db/unit-of-work.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import type { WorktreeManager } from '../interfaces/worktree-manager.js';
import { collectArtifactSnapshot } from './artifact-preservation.js';
import { verifyArtifactSnapshot } from './artifact-snapshot-receipt.js';
import {
  checkedArtifactFactsPassed,
  checkedArtifactTask,
  externalReviewPendingReason,
} from './external-check-policy.js';
import {
  captureArtifactPartialResearchReport,
  isPartialResearchPod,
} from './partial-research-report.js';
import type { PodRepository, PodUpdates } from './pod-repository.js';
import { retainFindings } from './research-findings.js';
import { type CheckedSource, observeValidationSource } from './validation-source-evidence.js';

const execFileAsync = promisify(execFile);

interface ArtifactFinalizerDependencies {
  podRepo: Pick<PodRepository, 'getOrThrow' | 'update' | 'completionJournal' | 'atomically'>;
  getContainerManager(target: Pod['executionTarget']): ContainerManager;
  ownsArtifactCompletion(
    pod: Pod,
    allowRemovedContainer?: boolean,
    allowQueuedGuidance?: boolean,
    expectedStatus?: 'running' | 'validating',
  ): boolean;
  executionForPod(pod: Pod): PodExecutionSettings;
  syncSandboxSeriesHandover(podId: string): Promise<void>;
  resolveGitCredential(profile: PodExecutionSettings): Promise<string | undefined>;
  worktreeManager: Pick<WorktreeManager, 'create' | 'commitPendingChanges' | 'pushBranch'>;
  cleanupContainer(
    pod: Pod,
    label: string,
    mode: 'kill',
    assertReleaseAllowed: () => void,
    strict?: boolean,
  ): Promise<void>;
  killSidecarsForPod(podId: string, strict: boolean, assertCurrent: () => void): Promise<void>;
  destroyPodNetwork(podId: string, strict: boolean): Promise<void>;
  assertExecutionTerminationVerified(podId: string): void;
  transition(
    pod: Pod,
    to: 'failed' | 'complete' | 'research_ready' | 'review_required',
    updates?: Partial<PodUpdates>,
  ): Pod;
  logger: Pick<Logger, 'error' | 'warn' | 'info'>;
  emitActivityStatus(podId: string, message: string): void;
  emitActivityError(podId: string, message: string, fatal: boolean): void;
}

/** Artifact delivery after manager admission; captured lifecycle/cycle remains authority. */
export function createArtifactFinalizer(deps: ArtifactFinalizerDependencies): {
  preserveArtifacts(pod: Pod): Promise<string>;
  finalizeArtifactPod(pod: Pod, checkedSource?: CheckedSource): Promise<void>;
} {
  const {
    podRepo,
    getContainerManager,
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
  } = deps;

  // Pause then Message can start a new worker cycle in the same generation/container.
  function ownsArtifactFinalization(pod: Pod, allowRemovedContainer = false): boolean {
    return (
      ownsArtifactCompletion(
        pod,
        allowRemovedContainer,
        false,
        checkedArtifactTask(pod) ? 'validating' : 'running',
      ) && (podRepo.getOrThrow(pod.id).finalization?.cycle ?? 0) === (pod.finalization?.cycle ?? 0)
    );
  }

  function assertArtifactFinalizationCurrent(pod: Pod, allowRemovedContainer = false): void {
    deps.assertExecutionTerminationVerified(pod.id);
    if (!ownsArtifactFinalization(pod, allowRemovedContainer))
      throw new AutopodError(
        'Artifact finalization was superseded; current resources retained.',
        'STALE_ARTIFACT_COLLECTION',
        409,
      );
  }

  async function preserveArtifacts(pod: Pod, checkedSource?: CheckedSource): Promise<string> {
    assertArtifactFinalizationCurrent(pod);
    const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), '.autopod-data');
    const artifactRoot = path.join(dataDir, 'artifacts', pod.id);
    if (
      !checkedSource &&
      pod.finalization?.phase === 'preserving' &&
      pod.finalization.sourcePreservedAt &&
      pod.artifactsPath
    ) {
      await verifyArtifactSnapshot(
        pod.artifactsPath,
        artifactRoot,
        pod.lifecycleGeneration,
        pod.finalization.cycle,
      );
      if (!ownsArtifactFinalization(pod))
        throw new AutopodError(
          'Artifact finalization was superseded.',
          'STALE_ARTIFACT_COLLECTION',
          409,
        );
      return pod.artifactsPath;
    }
    podRepo.completionJournal?.mark(pod, 'preserving');
    emitActivityStatus(pod.id, 'Collecting artifacts…');
    try {
      const containerManager = getContainerManager(pod.executionTarget);
      const artifactsPath = await collectArtifactSnapshot({
        containerManager,
        ...(checkedSource && {
          verifySource: async () => {
            assertArtifactFinalizationCurrent(pod);
            const actual = await observeValidationSource(containerManager, pod);
            assertArtifactFinalizationCurrent(pod);
            if (actual?.head !== checkedSource.head || actual.tree !== checkedSource.tree)
              throw new AutopodError(
                'Workspace source no longer matches the checked commit and tree.',
                'CHECKED_ARTIFACT_SOURCE_CHANGED',
                409,
              );
          },
        }),
        containerId: pod.containerId,
        artifactRoot,
        generation: pod.lifecycleGeneration,
        cycle: pod.finalization?.cycle ?? 0,
        isCurrent: () => ownsArtifactFinalization(pod),
      });
      if (!ownsArtifactFinalization(pod))
        throw new AutopodError(
          'Artifact collection belongs to an older lifecycle; current resources retained.',
          'STALE_ARTIFACT_COLLECTION',
          409,
        );
      podRepo.update(pod.id, { artifactsPath });
      podRepo.completionJournal?.mark(pod, 'preserving', true);
      return artifactsPath;
    } catch (err) {
      logger.error({ err, podId: pod.id }, 'Artifact preservation failed; source retained');
      if (ownsArtifactFinalization(pod)) {
        const failureReason = checkedSource
          ? 'Could not collect an artifact matching the checked source. Original container retained.'
          : 'Artifact preservation failed. Original container retained; retry collection before completing.';
        podRepo.update(pod.id, { failureReason });
        emitActivityError(pod.id, failureReason, false);
      }
      throw err;
    }
  }

  async function finalizeArtifactPod(pod: Pod, checkedSource?: CheckedSource): Promise<void> {
    const podId = pod.id;
    if (!ownsArtifactFinalization(pod)) return;
    await syncSandboxSeriesHandover(podId);
    if (!ownsArtifactFinalization(pod)) return;
    deps.assertExecutionTerminationVerified(pod.id);
    if (
      checkedArtifactTask(pod) &&
      (!checkedSource ||
        pod.lastValidationResult?.overall !== 'pass' ||
        !checkedArtifactFactsPassed(pod, pod.lastValidationResult))
    )
      throw new AutopodError(
        'Cannot finalize checked artifacts without passing configured validation.',
        'CHECKED_ARTIFACT_GATES_REQUIRED',
        409,
      );
    const findingsOnly = pod.completionPolicy === 'accept-findings';
    const profile = executionForPod(pod);
    const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), '.autopod-data');
    let artifactsPath: string;
    try {
      artifactsPath = await preserveArtifacts(pod, checkedSource);
    } catch {
      if (ownsArtifactFinalization(pod)) {
        transition(podRepo.getOrThrow(podId), 'failed');
      }
      return;
    }

    // Legacy research profiles selected a destination repository for publication.
    // Native artifact output only authorizes a preserved file snapshot; selecting
    // a source repository is not authorization to push an artifact branch.
    if (!findingsOnly && profile.repoUrl && !pod.launchConfigDigest) {
      const repoBranch = pod.branch ?? `research/${podId}`;
      try {
        emitActivityStatus(podId, 'Pushing artifact branch…');
        const tempWorktreeParent = path.join(dataDir, 'artifact-worktrees');
        await mkdir(tempWorktreeParent, { recursive: true });
        if (!ownsArtifactFinalization(pod)) return;
        const pat = await resolveGitCredential(profile);
        if (!ownsArtifactFinalization(pod)) return;
        const worktreeResult = await worktreeManager.create({
          repoUrl: profile.repoUrl,
          branch: repoBranch,
          baseBranch: pod.baseBranch ?? profile.defaultBranch ?? 'main',
          pat,
        });
        if (!ownsArtifactFinalization(pod)) return;
        // Copy artifacts into the worktree (cp -a copies contents, trailing /. required)
        await execFileAsync('cp', ['-a', `${artifactsPath}/.`, `${worktreeResult.worktreePath}/`]);
        if (!ownsArtifactFinalization(pod)) return;
        await worktreeManager.commitPendingChanges(
          worktreeResult.worktreePath,
          `research: ${pod.task.slice(0, 72)}`,
          { maxDeletions: 1000 },
        );
        if (!ownsArtifactFinalization(pod)) return;
        await worktreeManager.pushBranch(worktreeResult.worktreePath, repoBranch);
        logger.info({ podId, branch: repoBranch }, 'Artifact branch pushed');
      } catch (err) {
        logger.warn({ err, podId }, 'Failed to push artifact branch — artifacts available via API');
      }
    }

    let current = podRepo.getOrThrow(podId);
    const settlement = current.finalization;
    if (
      findingsOnly &&
      current.launchConfigDigest &&
      settlement?.agentSettledAt &&
      settlement.generation === pod.lifecycleGeneration &&
      !current.taskSummary?.actualSummary.trim()
    ) {
      const capture = isPartialResearchPod(current)
        ? await captureArtifactPartialResearchReport(
            path.join(dataDir, 'artifacts', podId),
            artifactsPath,
            pod.lifecycleGeneration,
            settlement.cycle,
          )
        : undefined;
      if (!ownsArtifactFinalization(pod)) return;
      deps.assertExecutionTerminationVerified(podId);
      current = podRepo.getOrThrow(podId);
      if (current.artifactsPath !== artifactsPath) return;
      if (!current.taskSummary?.actualSummary.trim()) {
        const failureReason =
          'Research worker finished without a stored report_task_summary. Findings cannot be accepted. Original resources retained.' +
          (capture?.content ? ` Read the incomplete report with ap files ${podId} --partial.` : '');
        atomicPodChange(podRepo, () => {
          if (capture)
            podRepo.completionJournal?.recordPartialResearch(current, settlement.cycle, capture);
          transition(current, 'failed', { failureReason });
        });
        emitActivityError(podId, failureReason, true);
        return;
      }
    }
    if (checkedArtifactTask(current)) {
      assertArtifactFinalizationCurrent(pod);
      const pending = externalReviewPendingReason(current);
      if (pending) {
        transition(current, 'review_required', { failureReason: pending });
        emitActivityStatus(podId, pending);
        return;
      }
    }
    const findings = findingsOnly ? await retainFindings(current) : null;

    // Release only after receipt verification and task-wide termination checks.
    if (!ownsArtifactFinalization(pod)) return;
    try {
      const assertCurrent = () => assertArtifactFinalizationCurrent(pod);
      if (findingsOnly) {
        await cleanupContainer(pod, 'research-ready', 'kill', assertCurrent, true);
        const assertReleased = () => assertArtifactFinalizationCurrent(pod, true);
        assertReleased();
        await deps.killSidecarsForPod(podId, true, assertReleased);
        assertReleased();
        await deps.destroyPodNetwork(podId, true);
        assertReleased();
      } else {
        await cleanupContainer(pod, 'artifact-complete', 'kill', assertCurrent);
      }
    } catch (err) {
      if (err instanceof AutopodError && err.code === 'STALE_ARTIFACT_COLLECTION') return;
      throw err;
    }
    if (!ownsArtifactFinalization(pod, true)) return;
    deps.assertExecutionTerminationVerified(podId);
    if (
      findings &&
      (JSON.stringify(podRepo.getOrThrow(podId).taskSummary) !== JSON.stringify(findings.summary) ||
        podRepo.getOrThrow(podId).finalization?.result !== findings.result)
    )
      throw new AutopodError(
        'Native findings changed during cleanup; review finalization before retrying',
        'FINDINGS_CONFLICT',
        409,
      );
    atomicPodChange(podRepo, () => {
      if (findings)
        podRepo.update(podId, {
          researchFindings: { ...findings, readyAt: new Date().toISOString() },
        });
      transition(podRepo.getOrThrow(podId), findingsOnly ? 'research_ready' : 'complete');
    });
  }

  return { preserveArtifacts, finalizeArtifactPod };
}
