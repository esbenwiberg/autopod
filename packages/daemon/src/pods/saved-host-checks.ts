import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  AutopodError,
  type EffectiveLaunchConfig,
  type OperatorActor,
  type Pod,
  type SavedHostChecksRequest,
  type ValidationResult,
} from '@autopod/shared';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import type { WorktreeManager } from '../interfaces/worktree-manager.js';
import { assertCheckpointRepository } from '../worktrees/retained-checkpoint-workspace.js';
import {
  prepareSavedCheckpointCheckout,
  verifySavedCheckpointObjects,
} from '../worktrees/saved-checkpoint-checkout.js';
import type { PodRepository } from './pod-repository.js';
import {
  type CheckpointRecoveryRecord,
  checkpointHash,
  type RetainedCheckpointRepository,
} from './retained-checkpoint-repository.js';
import {
  SAVED_HOST_CHECKS_HOLD,
  SAVED_HOST_CHECKS_MODE,
  savedHostError,
} from './saved-host-checks-evidence.js';
import { requiresValidationSettlement } from './validation-recovery-policy.js';
import { inspectValidationSource } from './validation-source-evidence.js';

export function createSavedHostChecks(deps: {
  pods: PodRepository;
  repo: RetainedCheckpointRepository;
  root: string;
  worktreeManager: WorktreeManager;
  sandbox(): ContainerManager;
  readLaunch?(podId: string): EffectiveLaunchConfig | null;
  executionForPod(pod: Pod): PodExecutionSettings;
  configuration(pod: Pod): string;
  assertFence(pod: Pod): void;
  transition(pod: Pod, status: 'queued' | 'review_required' | 'failed'): Pod;
  enqueue(podId: string): void;
  rolloutQualified?(): boolean;
  emit(podId: string, message: string): void;
}) {
  const { pods, repo } = deps;
  const active = new Map<string, Promise<void>>();
  const atomic = <T>(run: () => T): T =>
    (pods.atomically ?? savedHostError('Atomic custody unavailable'))(run);
  function human(podId: string, actor: OperatorActor) {
    const pod = pods.getOrThrow(podId);
    if (actor.type !== 'human' || !actor.userId.trim() || actor.userId !== pod.userId)
      throw new AutopodError(
        'Only the authenticated pod owner may select saved host source.',
        'FORBIDDEN',
        403,
      );
    return { pod, actor };
  }
  function assertRolloutQualified() {
    if (!deps.rolloutQualified?.())
      savedHostError(
        'Saved-host checks require the enforced upgrade/rollback fence before production activation.',
        'SAVED_HOST_CHECKS_ROLLOUT_HELD',
      );
  }
  function eligible(pod: Pod, sequence: number) {
    assertRolloutQualified();
    const capture = repo.savedHost.capture(pod, sequence);
    const launch = deps.readLaunch?.(pod.id);
    if (
      pod.status !== 'review_required' ||
      pod.lifecycleGeneration !== 1 ||
      pod.validationAttempts !== 0 ||
      pod.lastValidationResult ||
      pod.worktreeCompromised ||
      !pod.worktreePath ||
      pod.pendingEscalation ||
      pods.hasUnansweredDecision?.(pod.id) ||
      pod.prUrl ||
      pod.linkedPodId ||
      pod.seriesId ||
      pod.fixPodId ||
      pod.pauseReason ||
      pod.artifactsPath ||
      pod.specContextFiles?.length ||
      pod.handoffInstructions ||
      pod.reworkCount ||
      pod.recoveryCount ||
      pod.infrastructureRecoveryCount ||
      pod.infrastructureFailure ||
      pod.skipAgent ||
      pod.skipValidation ||
      pod.validationWaiver ||
      pod.validationOverrides?.length ||
      pod.requireSidecars.length ||
      Object.keys(pod.sidecarContainerIds ?? {}).length ||
      pod.options.agentMode !== 'auto' ||
      pod.options.output !== 'pr' ||
      pod.autoApprove ||
      !launch ||
      launch.digest !== capture.launchDigest ||
      launch.intent !== 'task' ||
      launch.execution.target !== 'sandbox' ||
      launch.workflow.completion !== 'approval' ||
      launch.workflow.output !== 'pr' ||
      launch.ai.reviewer.mode !== 'independent' ||
      !launch.workflow.validationPhases.includes('review') ||
      (pod.contract?.requiredFacts.length && !launch.workflow.validationPhases.includes('facts')) ||
      launch.requiredSidecarIds.length ||
      launch.pim.length ||
      launch.references.length ||
      launch.work.inputBundle ||
      pod.referenceRepos?.length ||
      pod.fleetArchivedAt ||
      deps.executionForPod(pod).privateRegistries.length ||
      deps.executionForPod(pod).deployment?.enabled
    )
      savedHostError(
        'Only an ordinary held Sandbox approval task with frozen independent checks qualifies.',
      );
    if (deps.sandbox().executionResourceScope !== capture.resourceScope)
      savedHostError('Configured Sandbox namespace differs from the capture.');
    deps.assertFence(pod);
    repo.savedHost.assertOriginal(pod, capture);
    repo.savedHost.assertRefusal(capture);
    if (repo.hasUnsettledReviewer(capture.taskId)) savedHostError('Reviewer custody is unsettled.');
    const configuration = deps.configuration(pod);
    const binding = checkpointHash([
      SAVED_HOST_CHECKS_MODE,
      pod.userId,
      pod.worktreePath,
      capture,
      configuration,
    ]);
    return { capture, configuration, binding };
  }
  async function verifyOriginal(
    pod: Pod,
    chosen: ReturnType<typeof eligible>,
    assertCurrent: () => void,
  ) {
    assertCurrent();
    const observed = await deps.worktreeManager.inspectSourceAdoption?.(
      pod.worktreePath ?? '',
      pod.branch,
    );
    assertCurrent();
    if (
      !observed?.worktreeClean ||
      observed.branch !== pod.branch ||
      observed.commitSha !== chosen.capture.head ||
      observed.treeSha !== chosen.capture.tree
    )
      savedHostError('Original saved host HEAD/tree is changed, dirty or unavailable.');
    await verifySavedCheckpointObjects(chosen.capture, assertCurrent);
    assertCurrent();
  }
  function view(record: CheckpointRecoveryRecord) {
    const outcome = record.savedHost?.outcome;
    const state =
      outcome?.state ?? (record.checking ? 'checking' : record.activated ? 'queued' : 'preparing');
    const summary =
      outcome?.state === 'checked'
        ? {
            state: outcome.state,
            source: outcome.source,
            result: {
              overall: outcome.result.overall,
              attempt: outcome.result.attempt,
              dispatchId: outcome.result.executionDispatchId,
              review: outcome.result.taskReview?.status,
              facts: outcome.result.factValidation?.status,
            },
          }
        : outcome;
    return {
      version: 1 as const,
      mode: SAVED_HOST_CHECKS_MODE,
      id: record.id,
      state,
      checkGeneration: record.activated?.generation ?? null,
      outcome: summary ?? null,
      original: 'retained' as const,
      delivery: 'not-authorized' as const,
    };
  }
  function observe(podId: string, id: string, actor: OperatorActor) {
    const authorized = human(podId, actor);
    const op = repo.get(id);
    if (
      !op?.savedHost ||
      op.podId !== podId ||
      op.actor.type !== 'human' ||
      op.actor.userId !== authorized.actor.userId
    )
      throw new AutopodError(
        'Saved-host check request unavailable',
        'SAVED_HOST_CHECKS_NOT_FOUND',
        404,
      );
    return view(op);
  }
  async function inspect(podId: string, sequence: number, actor: OperatorActor) {
    const { pod } = human(podId, actor);
    try {
      const chosen = eligible(pod, sequence);
      await verifyOriginal(pod, chosen, () => {
        if (eligible(human(podId, actor).pod, sequence).binding !== chosen.binding)
          savedHostError('Selection changed during inspection', 'STALE_SAVED_HOST_CHECKS');
      });
      const { head, tree, base, branch, generation, cycle, launchDigest } = chosen.capture;
      return {
        version: 1 as const,
        mode: SAVED_HOST_CHECKS_MODE,
        state: 'requires-selection' as const,
        sequence,
        head,
        tree,
        base,
        branch,
        generation,
        cycle,
        launchDigest,
        expectedBinding: chosen.binding,
        originalSandboxContents: 'unknown' as const,
        delivery: 'not-authorized' as const,
      };
    } catch (error) {
      if (error instanceof AutopodError && error.statusCode === 409)
        return {
          version: 1 as const,
          mode: SAVED_HOST_CHECKS_MODE,
          state: 'blocked' as const,
          code: error.code,
          ...(error.code.startsWith('SAVED_') || error.code.startsWith('STALE_SAVED_')
            ? { reason: error.message }
            : {}),
        };
      if (
        error instanceof Error &&
        'code' in error &&
        [1, 128, 'ENOENT'].includes(error.code as string | number)
      )
        return {
          version: 1 as const,
          mode: SAVED_HOST_CHECKS_MODE,
          state: 'blocked' as const,
          code: 'SAVED_CHECKPOINT_SOURCE_UNVERIFIED',
        };
      throw error;
    }
  }
  async function select(podId: string, input: SavedHostChecksRequest, caller: OperatorActor) {
    const { pod, actor } = human(podId, caller);
    if (
      !/^[a-zA-Z0-9-]{1,64}$/.test(input.id) ||
      !Number.isSafeInteger(input.sequence) ||
      input.sequence < 1 ||
      !/^[a-f0-9]{64}$/.test(input.expectedBinding) ||
      input.acceptUnknownSandboxChanges !== true ||
      input.reason.trim().length < 10 ||
      input.reason.length > 4000
    )
      savedHostError(
        'Exact selection, immutable request ID and explicit host-only acknowledgement required.',
      );
    const { id, sequence, expectedBinding } = input;
    const reason = input.reason.trim();
    const requestHash = checkpointHash([
      SAVED_HOST_CHECKS_MODE,
      podId,
      actor.userId,
      id,
      sequence,
      expectedBinding,
      true,
      reason,
    ]);
    const observePrior = () => {
      const prior = repo.get(id);
      if (!prior) return null;
      if (!prior.savedHost || prior.podId !== podId || prior.requestHash !== requestHash)
        savedHostError('Request ID belongs to another operation', 'CHECKPOINT_RECOVERY_CONFLICT');
      return view(prior);
    };
    const prior = observePrior();
    if (prior) return prior;
    const chosen = eligible(pod, sequence);
    const assertCurrent = () => {
      if (eligible(human(podId, actor).pod, sequence).binding !== expectedBinding)
        savedHostError(
          'Original source or configuration changed; inspect it again.',
          'STALE_SAVED_HOST_CHECKS',
        );
    };
    assertCurrent();
    const repository =
      deps.executionForPod(pod).repoUrl ?? savedHostError('Frozen repository unavailable');
    assertCheckpointRepository(repository);
    try {
      await verifyOriginal(pod, chosen, assertCurrent);
    } catch (error) {
      const replay = observePrior();
      if (replay) return replay;
      if (error instanceof AutopodError) throw error;
      savedHostError(
        'Saved Git objects could not be verified.',
        'SAVED_CHECKPOINT_SOURCE_UNVERIFIED',
      );
    }
    const after = observePrior();
    if (after) return after;
    repo.claimSavedHost({
      id,
      pod,
      actor,
      requestHash,
      reason,
      assertCurrent,
      binding: {
        branch: pod.branch,
        head: chosen.capture.head,
        cycle: chosen.capture.cycle,
        repository,
        resultHash: null,
        configurationHash: chosen.configuration,
        savedHostChecks: {
          mode: SAVED_HOST_CHECKS_MODE,
          capture: chosen.capture,
          selection: expectedBinding,
        },
        continuation: { prepareOnly: false, reviewPolicy: 'independent-v1' },
      },
    });
    await repo.owned(id, async () => {
      try {
        await mkdir(deps.root, { recursive: true, mode: 0o700 });
        const prepared = await prepareSavedCheckpointCheckout({
          source: chosen.capture,
          root: path.join(deps.root, `saved-host-${id}`),
          assertCurrent,
        });
        await verifyOriginal(pod, chosen, assertCurrent);
        atomic(() => {
          assertCurrent();
          repo.appendSavedHost(id, 'prepared', prepared);
          const generation = pods.incrementLifecycleGeneration(podId);
          pods.update(podId, {
            worktreePath: prepared.worktree,
            recoveryWorktreePath: prepared.worktree,
            containerId: null,
            skipAgent: true,
            failureReason: null,
            readinessReview: null,
            preSubmitReview: null,
            lastRecoveryTrigger: null,
            lastCorrectionMessage: null,
            artifactsPath: null,
            previewUrl: null,
            autoApprove: false,
            claudeSessionId: null,
            codexSessionId: null,
            piSessionId: null,
          });
          repo.advanceSavedHost(id, generation, 'activated');
          deps.transition(pods.getOrThrow(podId), 'queued');
        });
      } catch {
        atomic(() =>
          repo.appendSavedHost(id, 'outcome', {
            state: 'held',
            code: 'SAVED_HOST_PREPARATION_UNVERIFIED',
          }),
        );
        return;
      }
      deps.enqueue(podId);
    });
    return observe(podId, id, actor);
  }
  function activeRecord(podId: string, expectedId?: string) {
    assertRolloutQualified();
    const record = repo.latest(podId);
    const pod = pods.getOrThrow(podId);
    const source = record?.binding.savedHostChecks?.capture;
    const prepared = record?.savedHost?.prepared;
    if (
      !record ||
      !source ||
      !prepared ||
      record.savedHost?.outcome ||
      !record.activated ||
      (expectedId !== undefined && record.id !== expectedId) ||
      pod.lifecycleGeneration !== record.activated.generation ||
      pod.worktreePath !== prepared.worktree ||
      pod.containerId === source.allocationId ||
      pod.launchConfigDigest !== source.launchDigest ||
      deps.sandbox().executionResourceScope !== source.resourceScope ||
      deps.configuration(pod) !== record.binding.configurationHash ||
      pod.pendingEscalation ||
      pods.hasUnansweredDecision?.(podId)
    )
      savedHostError(
        'Fresh checks no longer match their exact selected source and configuration.',
        SAVED_HOST_CHECKS_HOLD,
      );
    repo.assertAvailable(podId);
    return { record, pod, source, prepared };
  }
  async function verify(podId: string, provider: boolean) {
    const { record, pod, source, prepared } = activeRecord(podId);
    const assertCurrent = () => {
      if (activeRecord(podId, record.id).pod.containerId !== pod.containerId)
        savedHostError('Fresh check resource changed.');
    };
    const host = await deps.worktreeManager
      .inspectSourceAdoption?.(prepared.worktree, source.branch)
      .catch(() => {
        assertCurrent();
        savedHostError(
          'Prepared saved host source is dirty or unavailable.',
          'SAVED_CHECKPOINT_SOURCE_UNVERIFIED',
        );
      });
    assertCurrent();
    if (
      !host?.worktreeClean ||
      host.branch !== source.branch ||
      host.commitSha !== source.head ||
      host.treeSha !== source.tree
    )
      savedHostError(
        'Prepared saved host source is dirty or changed.',
        'SAVED_CHECKPOINT_SOURCE_UNVERIFIED',
      );
    if (provider) {
      if (!pod.containerId || !/^[a-f0-9-]{36}$/i.test(pod.containerId))
        savedHostError('Exact fresh Sandbox allocation unavailable.');
      const actual = await inspectValidationSource(deps.sandbox(), pod);
      assertCurrent();
      if (actual.source?.head !== source.head || actual.source.tree !== source.tree)
        savedHostError(
          'Fresh Sandbox source differs from the selection.',
          'SAVED_CHECKPOINT_SOURCE_UNVERIFIED',
        );
    }
    return { head: source.head, tree: source.tree };
  }
  async function process(record: CheckpointRecoveryRecord, run: () => Promise<void>) {
    const { id, podId } = record;
    if (record.savedHost?.outcome) return;
    const prior = active.get(podId);
    if (prior) return prior;
    const task = repo
      .owned(id, async () => {
        // A refused replay must not race the exact invocation that got there first.
        atomic(() => {
          const { pod } = activeRecord(podId, id);
          if (pod.status !== 'queued' || !pod.skipAgent || pod.containerId || record.checking)
            savedHostError('Saved-host checks cannot replay queue entry.', SAVED_HOST_CHECKS_HOLD);
          repo.advanceSavedHost(id, pod.lifecycleGeneration, 'checking');
        });
        try {
          await verify(podId, false);
          await run();
          if (!repo.get(id)?.savedHost?.outcome) savedHostError('No verified fresh checks outcome');
        } catch (error) {
          if (!repo.get(id)?.savedHost?.outcome)
            atomic(() => {
              const pod = pods.getOrThrow(podId);
              // A stale candidate invocation may record its own hold, not
              // park a lifecycle that no longer belongs to that invocation.
              if (
                pod.lifecycleGeneration === record.activated?.generation &&
                !(error instanceof AutopodError && error.code === 'SAVED_HOST_CANDIDATE_STALE')
              ) {
                if (pod.status === 'validating') deps.transition(pod, 'review_required');
                else if (['queued', 'provisioning', 'running'].includes(pod.status))
                  deps.transition(pod, 'failed');
              }
              const code =
                error instanceof AutopodError && /^[A-Z0-9_]{1,96}$/.test(error.code)
                  ? error.code
                  : 'SAVED_HOST_CHECKS_UNVERIFIED';
              repo.appendSavedHost(id, 'outcome', { state: 'held', code });
            });
          throw error;
        }
      })
      .finally(() => active.delete(podId));
    active.set(podId, task);
    return task;
  }
  function finish(podId: string, result: ValidationResult) {
    const { pod, record, source } = activeRecord(podId);
    return atomic(() => {
      if (!record.checking || pod.status !== 'validating' || !pod.containerId)
        savedHostError('Checks outcome is not owned by the exact fresh execution.');
      if (requiresValidationSettlement({ lastValidationResult: result })) {
        deps.transition(pod, 'review_required');
        repo.appendSavedHost(record.id, 'outcome', {
          state: 'held',
          code: 'VALIDATION_EXECUTION_UNVERIFIED',
        });
        return;
      }
      repo.savedHost.assertExactOutcome(pod, result, source.taskId, source.resourceScope);
      const facts = pod.contract?.requiredFacts ?? [];
      if (
        result.overall === 'pass' &&
        (result.taskReview?.status !== 'pass' ||
          (facts.length &&
            (result.factValidation?.status !== 'pass' ||
              facts.some(
                (fact) =>
                  !result.factValidation?.results.some(
                    (observed) =>
                      observed.factId === fact.id &&
                      observed.kind === fact.kind &&
                      observed.status === 'pass' &&
                      observed.passed,
                  ),
              ))))
      )
        savedHostError('Independent review and required Facts were not verified.');
      deps.transition(pod, 'review_required');
      repo.appendSavedHost(record.id, 'outcome', {
        state: 'checked',
        result,
        source: { head: source.head, tree: source.tree },
        allocationId: pod.containerId,
      });
      deps.emit(
        podId,
        'Saved-host checks finished. Original retained; no approval, publication, dependents or merge authorized.',
      );
    });
  }
  return { inspect, select, observe, process, verify, finish };
}
