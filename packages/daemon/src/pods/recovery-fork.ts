import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AutopodError,
  type EffectiveLaunchConfig,
  type EnvironmentQualificationBindingV1,
  generatePodId,
  type OperatorActor,
  outputModeFromPodOptions,
  type Pod,
  type RecoveryForkBudget,
  type RecoveryForkInput,
  type RecoveryForkInspection,
  type RecoveryForkOperation,
  type RecoveryForkPreview,
  type RecoveryForkRequest,
  type RecoveryHandoffPreparation,
  recoveryForkInputSchema,
  recoveryForkRequestSchema,
  recoveryHandoffPreparationSchema,
} from '@autopod/shared';
import { configurationDigest } from '../configuration/configuration-digest.js';
import { launchPodOptions } from '../configuration/launch-pod-options.js';
import {
  RECOVERY_CONTINUATION_INSTRUCTION,
  RECOVERY_FORK_HANDOFF_PATH,
  recoveryForkLaunch,
} from '../configuration/recovery-fork-launch.js';
import {
  type RetainedExecutionSelection,
  retainedContinuationLaunch,
} from '../configuration/retained-continuation-launch.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import { RECOVERY_FILE_LIMITS } from '../interfaces/recovery-files.js';
import type { WorktreeManager } from '../interfaces/worktree-manager.js';
import {
  captureRecoveryForkSelection,
  inspectRecoveryForkFiles,
  prepareRecoveryForkSource,
  recoveryBytesHash,
  recoveryGit,
} from '../worktrees/recovery-fork-source.js';
import { assertCheckpointRepository } from '../worktrees/retained-checkpoint-workspace.js';
import { inspectSupplementalAdoptionGit } from '../worktrees/source-adoption-git.js';
import {
  assertQualificationExecutionContextSupported,
  QUALIFICATION_SOURCE_PROBE,
  qualificationExecutionContextHash,
  qualifyExecutionEnvironment,
} from './environment-qualification.js';
import type { EventRepository } from './event-repository.js';
import type { PodManagerDependencies } from './pod-manager-contracts.js';
import type { PodRepository } from './pod-repository.js';
import { assertRepairableExecutionRequirements } from './prerequisite-blocker.js';
import type { PreparedExecution } from './provisioning-ports.js';
import { recoveryForkContext, recoveryText } from './recovery-fork-context.js';
import {
  RecoveryForkRejectedBeforeClaim,
  RecoveryForkSelectionError,
} from './recovery-fork-rejection.js';
import {
  recoveryForkError as fail,
  type RecoveryForkBinding,
  type RecoveryForkRecord,
  recoveryForkProcessEpoch,
} from './recovery-fork-repository.js';
import { finalizationSourceLocations } from './retained-finalization-repository.js';
import { assertValidationExecutionSettled } from './validation-recovery-policy.js';
import { isDockerValidationResourceKey } from './validation-resource-scope.js';
import {
  unavailableWorkerInputs,
  WORKER_RETRY_BACKOFFS_MS,
  workerBindingHash,
} from './worker-retry-history.js';

function configHasRecoveryPointer(config: EffectiveLaunchConfig | null) {
  return (
    config?.derivation?.kind === 'recovery-fork' ||
    !!config?.work.handoffInstructions?.includes(RECOVERY_FORK_HANDOFF_PATH)
  );
}

type Launch = NonNullable<PodManagerDependencies['launchConfiguration']>;
export function createRecoveryFork(deps: {
  pods: PodRepository;
  launch?: Launch;
  events?: EventRepository;
  worktrees: WorktreeManager;
  container(target: Pod['executionTarget']): ContainerManager;
  settings(pod: Pod): PodExecutionSettings;
  assertGuidanceCollected(podId: string): void;
  isIdle(podId: string): boolean;
  isGoal(podId: string): boolean;
  enqueue(podId: string): void;
  created?(pod: Pod): void;
  root: string;
}) {
  const pods = deps.pods;
  const store = pods.recoveryForks ?? fail('Recovery storage unavailable');
  const launch = () => deps.launch ?? fail('Frozen launch configuration unavailable');
  const events = () => deps.events ?? fail('Visible event history unavailable');
  async function bundleHash(file: string) {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_073_741_824)
      fail('Saved checkpoint bundle is not a bounded regular file');
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of createReadStream(file)) {
      bytes += chunk.length;
      if (bytes > 1_073_741_824) fail('Saved checkpoint exceeds preparation bounds');
      hash.update(chunk);
    }
    return hash.digest('hex');
  }
  async function preparedReceipt(podId: string) {
    const generation = pods.getOrThrow(podId).lifecycleGeneration;
    const saved = store.preparation(podId, generation);
    if (saved?.source) {
      const file =
        store.preparationArchive(podId, generation) ??
        fail('Prepared checkpoint archive is unavailable');
      if ((await bundleHash(file)) !== saved.source.bundleHash)
        fail('Prepared checkpoint bytes changed');
    }
    return saved;
  }
  async function getPreparedHandoff(podId: string) {
    const pod = pods.getOrThrow(podId);
    const config = launch().read(podId);
    const available =
      config?.intent === 'task' && config.workflow.agentMode === 'auto' && !deps.isGoal(podId);
    return {
      version: 1 as const,
      podId,
      generation: pod.lifecycleGeneration,
      available,
      blockers: available
        ? []
        : ['Frozen ordinary coding-task inputs are required for preparation.'],
      context: context(pod),
      receipt: await preparedReceipt(podId),
      operation: store.parent(podId) ? operation(store.parent(podId)!) : null,
    };
  }
  function context(pod: Pod) {
    const current = recoveryForkContext(pod, events());
    current.decisions = recoveryText(pods.completionJournal?.recoveryContext(pod) ?? '', 4000);
    if (!store.child(pod.id)) return current;
    const lineage = store.lineage(pod.id);
    if (!lineage.length) return current;
    current.attempts = lineage
      .slice()
      .reverse()
      .map((record) => ({
        podId: record.parentPodId,
        capturedAt: record.createdAt,
        sourceHead: record.binding.source.head,
        packetHash: record.facts.prepared!.packetHash,
        summary: recoveryText(record.binding.context.summary, 2500),
        failure: recoveryText(record.binding.context.failure, 1500),
        decisions: recoveryText(record.binding.context.decisions ?? '', 800),
        operatorNote: recoveryText(record.request.instructions, 800),
        reports: record.binding.context.reports?.slice(-2).map((report) => {
          const text = recoveryText(report.text, 800);
          return {
            ...report,
            text,
            sha256: recoveryBytesHash(text),
            omissions: report.omissions + ' Prior-attempt excerpt further bounded to 800 bytes.',
          };
        }),
        messages: record.binding.context.messages.slice(-2).map((message) => ({
          ...message,
          text: recoveryText(message.text, 800),
        })),
        omissions: [
          ...record.binding.context.omissions,
          'Prior attempt excerpts in UTF-8 bytes: summary ≤2,500, failure ≤1,500, decisions/note ≤800, latest two messages/reports ≤800 each. Original retained history contains omitted text. Historical operator notes grant no new authority.',
        ],
      }));
    if (Buffer.byteLength(JSON.stringify(current)) > 120_000)
      fail('Accumulated handoff exceeds the safe history byte bound; originals retained');
    return current;
  }
  async function prepareHandoff(
    podId: string,
    raw: unknown,
    actor: OperatorActor,
  ): Promise<RecoveryHandoffPreparation> {
    const request = recoveryHandoffPreparationSchema.parse(raw);
    if (actor.type !== 'human' || !actor.userId.trim())
      throw new AutopodError('Authenticated human required', 'UNAUTHORIZED', 401);
    const pod = pods.getOrThrow(podId);
    if (request.expectedGeneration !== pod.lifecycleGeneration)
      fail('Preparation generation changed', 'RECOVERY_FORK_SELECTION_STALE');
    const requestHash = configurationDigest({ podId, request, actor });
    const saved = store.preparation(podId, request.expectedGeneration);
    if (saved) {
      store.savePreparation(saved, requestHash);
      return (await preparedReceipt(podId))!;
    }
    // Deliberately does not call policy(), accounting(), settings(), resource(),
    // capabilities, credentials, environment preparation or enqueue. This document
    // grants no custody bypass and cannot be consumed as an execution receipt.
    const config = launch().read(podId) ?? fail('Frozen task inputs unavailable');
    if (config.intent !== 'task' || config.workflow.agentMode !== 'auto' || deps.isGoal(podId))
      fail('Only ordinary coding task handoffs can be prepared');
    const lineage = store.lineage(podId);
    const original = lineage.at(-1)?.binding.originalLaunch ?? config;
    const inherited = lineage[0];
    let source: RecoveryHandoffPreparation['source'] = null;
    let archivePath: string | undefined;
    let coverage: RecoveryHandoffPreparation['coverage'] = 'brief-only';
    const checkpoint = await pods.savedWorkspaceCheckpoints?.latest(podId);
    const result = checkpoint?.result;
    if (
      checkpoint &&
      result?.objectStore &&
      result.transferVerified &&
      result.bundleVerified &&
      result.hostImported &&
      result.lineageVerified
    ) {
      const expectedRef = `refs/autopod-quarantine/${podId.replace(/[^A-Za-z0-9_-]/g, '_')}/${checkpoint.sequence}`;
      if (![expectedRef, `${expectedRef}-committed`].includes(result.quarantineRef))
        fail('Saved checkpoint belongs to another pod');
      const git = recoveryGit(result.objectStore);
      if (
        (await git(['rev-parse', '--is-bare-repository'])).stdout.trim() !== 'true' ||
        (await git(['rev-parse', `${result.quarantineRef}^{commit}`])).stdout.trim() !==
          result.snapshotCommit ||
        (await git(['rev-parse', `${result.snapshotCommit}^{tree}`])).stdout.trim() !==
          result.snapshotTree
      )
        fail('Saved checkpoint object identity changed');
      if (!pod.startCommitSha) fail('Saved checkpoint task base unavailable');
      await git(['merge-base', '--is-ancestor', pod.startCommitSha, result.snapshotCommit]);
      await mkdir(deps.root, { recursive: true, mode: 0o700 });
      const archive = path.join(deps.root, `prepared-${randomUUID()}`);
      await mkdir(archive, { mode: 0o700 });
      archivePath = path.join(archive, 'source.bundle');
      await git(['bundle', 'create', archivePath, result.quarantineRef]);
      await git(['bundle', 'verify', archivePath]);
      const advertised = (await git(['bundle', 'list-heads', archivePath])).stdout
        .trim()
        .split('\n');
      if (
        advertised.length !== 1 ||
        advertised[0] !== `${result.snapshotCommit} ${result.quarantineRef}` ||
        (await git(['rev-parse', `${result.quarantineRef}^{commit}`])).stdout.trim() !==
          result.snapshotCommit
      )
        fail(
          'Saved checkpoint changed while preserving its independent bundle',
          'RECOVERY_FORK_SELECTION_STALE',
        );
      const hash = await bundleHash(archivePath);
      if (
        configurationDigest(checkpoint) !==
        configurationDigest(await pods.savedWorkspaceCheckpoints!.latest(podId))
      )
        fail('Saved checkpoint selection changed', 'RECOVERY_FORK_SELECTION_STALE');
      source = {
        podId,
        head: result.snapshotCommit,
        tree: result.snapshotTree,
        bundleHash: hash,
        savedAt: checkpoint.capturedAt ?? checkpoint.verifiedAt ?? 'not recorded',
      };
      coverage = 'saved-checkpoint';
    } else if (inherited) {
      // Only the prior daemon's independently saved immutable bundle. Never
      // inspect the unresolved worker's checkout, container or current HEAD.
      const prepared = inherited.facts.prepared!;
      if ((await bundleHash(prepared.bundle)) !== prepared.bundleHash)
        fail('Saved immutable checkpoint changed');
      archivePath = prepared.bundle;
      source = {
        podId: inherited.parentPodId,
        head: prepared.head,
        tree: prepared.tree,
        bundleHash: prepared.bundleHash,
        savedAt: inherited.createdAt,
      };
      coverage = 'inherited-checkpoint';
    }
    const createdAt = new Date().toISOString();
    const packet = JSON.stringify({
      version: 1,
      podId,
      capturedAt: createdAt,
      continuationInstruction: RECOVERY_CONTINUATION_INSTRUCTION,
      task: original.task,
      contract: original.work.contract ?? null,
      originalFrozenHandoffInstructions: original.work.handoffInstructions ?? null,
      originalInputs: original.work.inputBundle ?? null,
      source,
      coverage:
        coverage === 'saved-checkpoint'
          ? 'Independently saved checkpoint; later edits may be missing.'
          : source
            ? 'Inherited checkpoint only; this is not the unresolved replacement’s latest saved work.'
            : 'Brief only; no independently archived code bytes are selected.',
      quotedHistoricalContext: context(pod),
      optionalOperatorNote: request.instructions,
      omissions: [
        'No old worker or live checkout was accessed. Later, unsynced and inaccessible edits, supplemental files outside the immutable Git bundle and final reports are not captured.',
        ...(checkpoint && coverage !== 'saved-checkpoint'
          ? [
              'The latest checkpoint record lacks a supported independently verifiable object-store binding; its bytes are not claimed as recovered.',
            ]
          : []),
      ],
      nextSteps:
        'Inspect this document. Resolve prior worker ownership, then separately inspect and select the latest verified checkpoint and a freshly qualified execution environment. Preparation never starts automatically.',
      constraints:
        'No execution grant, new credentials, model call, allocation, approval, validation result or delivery. Original task authority and spending/retry history remain in force.',
    });
    if (
      pod.lifecycleGeneration !== pods.getOrThrow(podId).lifecycleGeneration ||
      config.digest !== launch().read(podId)?.digest
    )
      fail('Task inputs changed during preparation', 'RECOVERY_FORK_SELECTION_STALE');
    if (Buffer.byteLength(packet) > 512_000) fail('Prepared handoff exceeds the packet byte bound');
    return store.savePreparation(
      {
        version: 1,
        podId,
        generation: request.expectedGeneration,
        actorId: actor.userId,
        createdAt,
        coverage,
        source,
        packet,
        packetHash: recoveryBytesHash(packet),
        workerStarted: false,
      },
      requestHash,
      archivePath,
    );
  }
  function accounting(pod: Pod) {
    const task = pods.taskExecutions?.snapshot(pod.id) ?? fail('Task accounting unavailable');
    if (!['unlimited', 'below_recorded_limit'].includes(task.budgetCheck?.status ?? ''))
      fail('Task budget unavailable or exhausted', 'RECOVERY_FORK_BUDGET_BLOCKED');
    pods.taskExecutions!.assertCanDelete(pod.id);
    const retry = pods.workerRetries ?? fail('Worker retry ledger unavailable');
    const preview = retry.preview(
      pod.id,
      pod.lifecycleGeneration,
      unavailableWorkerInputs,
      workerBindingHash({
        runtime: pod.runtime,
        model: pod.model,
        providerAccountId: deps.settings(pod).providerAccountId ?? null,
      }),
      [...WORKER_RETRY_BACKOFFS_MS],
      true,
    );
    if (preview.authorizationAvailable)
      fail(
        'Original-pod retry authorization cannot be granted to a new recovery execution',
        'RECOVERY_FORK_RETRY_BLOCKED',
      );
    return task;
  }
  function budget(pod: Pod): RecoveryForkBudget {
    const task = pods.taskExecutions?.snapshot(pod.id) ?? fail('Task accounting unavailable');
    let retryAuthorizationRequired: boolean | null = null;
    try {
      accounting(pod);
      retryAuthorizationRequired = false;
    } catch (error) {
      if (error instanceof AutopodError && error.code.startsWith('TASK_RETRY_'))
        retryAuthorizationRequired = true;
    }
    return {
      taskId: task.taskId,
      status: task.budgetCheck?.status ?? 'unavailable',
      tokenBudget: task.tokenBudget,
      recordedTokens: task.recordedTotalTokens ?? null,
      retryAuthorizationRequired,
    };
  }
  function policy(podId: string, owned = false) {
    const pod = pods.getOrThrow(podId);
    (
      launch().assertRecoveryAdmissionReady ??
      fail('Recovery admission readiness evidence unavailable')
    )();
    const lineage = store.lineage(podId);
    if (configHasRecoveryPointer(launch().read(podId)) && !lineage.length)
      fail(
        'Pointer-only recovery history is unsupported; daemon-owned admission is required',
        'RECOVERY_FORK_CHAIN_UNSUPPORTED',
      );
    if (lineage.length >= 7)
      fail('Recovery history is limited to eight attempts; originals retained');
    if (!pods.hasUnansweredDecision) fail('Durable human-decision evidence unavailable');
    if (pods.completionJournal?.hasImplementationHold(podId))
      fail(
        'Cannot carry an implementation hold into a new coding selection. Start a separately scoped task; original evidence is retained.',
      );
    if (!owned) store.assertOriginalAvailable(podId);
    const config = launch().read(podId) ?? fail('Original frozen task launch required');
    if (
      config.intent !== 'task' ||
      deps.isGoal(podId) ||
      config.workflow.agentMode !== 'auto' ||
      pod.options.agentMode !== 'auto' ||
      !['failed', 'review_required'].includes(pod.status) ||
      !['pr', 'branch'].includes(config.workflow.output) ||
      !config.workflow.validationPhases.length ||
      !config.repository ||
      config.digest !== pod.launchConfigDigest ||
      !pod.startCommitSha ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pod.startCommitSha) ||
      !pod.worktreePath ||
      pod.worktreeCompromised ||
      !pod.containerId ||
      !['local', 'sandbox'].includes(pod.executionTarget) ||
      pod.executionTarget !== config.execution.target ||
      pod.pendingEscalation ||
      pods.hasUnansweredDecision?.(podId) ||
      pod.skipValidation ||
      pod.validationWaiver ||
      (pod.validationOverrides?.length ?? 0) ||
      pod.linkedPodId ||
      pod.prUrl ||
      pod.seriesId ||
      config.pim.length ||
      pod.requireSidecars.length ||
      Object.keys(pod.sidecarContainerIds ?? {}).length ||
      config.requiredSidecarIds.length ||
      Object.keys(config.resolvedExecution.sidecars).length
    )
      fail(
        'Only settled ordinary automatic tasks with frozen source, enabled checks and no decisions, waivers, sidecars, PIM or delivery are supported',
      );
    if (
      ![
        pod.prFixAttempts,
        pod.maxPrFixAttempts,
        pod.validationAttempts,
        pod.maxValidationAttempts,
      ].every((value) => Number.isSafeInteger(value) && value >= 0)
    )
      fail('Unsupported original retry allowance; recovery cannot infer or reset counters');
    // The normal independent reviewer is frozen, not an inherited historical pass.
    if (
      config.ai.reviewer.mode !== 'independent' ||
      !config.workflow.validationPhases.includes('review')
    )
      fail('Frozen enabled independent review route required');
    if (
      pod.validationAttempts >=
      Math.min(pod.maxValidationAttempts, config.workflow.maxValidationAttempts)
    )
      fail('Original validation allowance is exhausted; recovery does not reset attempts');
    if (config.work.contract?.executionRequirements !== undefined)
      assertRepairableExecutionRequirements(config.work.contract.executionRequirements);
    assertCheckpointRepository(config.repository.config.remote);
    const previousAdmission = store.child(podId);
    if (previousAdmission && !store.workerSettled(podId))
      fail(
        'Exact prior recovery worker qualification and settlement are required; uncertain attempts remain held',
      );
    // A recovery child's normal validation failure can precede the generic
    // finalization preservation mark. Its exact settled local worker plus the
    // independently verified clean host Git checkpoint (checked below before
    // claim and again by the importer) is a separate source proof. This never
    // admits unknown exits or reads unsynced worker bytes.
    const settledLocalChild =
      pod.executionTarget === 'local' &&
      previousAdmission?.facts.qualified?.evidence.outcome === 'qualified' &&
      store.workerSettled(podId);
    if (
      !pod.finalization?.agentSettledAt ||
      (!pod.finalization.sourcePreservedAt && !settledLocalChild) ||
      !pods.taskExecutions?.hasSettledRun?.(pod, pod.finalization.cycle)
    )
      fail('Positive exact original worker settlement and preserved host source required');
    deps.assertGuidanceCollected(podId);
    if (
      !pods.validationExecutions ||
      !pods.deletionOwnership ||
      !pods.sourceAdoptions ||
      !pods.sandboxWakeups ||
      !pods.retainedCheckpoints ||
      !pods.retainedFinalizations ||
      !pods.stalledRecoveries
    )
      fail('Owning custody/settlement ledgers unavailable');
    assertValidationExecutionSettled(pod, pods.validationExecutions.isSettled(pod));
    pods.validationExecutions.assertTaskSettled(podId);
    pods.validationExecutions.assertNoPendingRecovery(podId);
    pods.validationExecutions.assertResourceUnshared(podId, pod.containerId);
    if (pods.validationExecutions.hasGoal(podId))
      fail('Native Goal state cannot be adopted as an ordinary recovery fork');
    store.assertUnsharedSource(podId, pod.worktreePath);
    pods.deletionOwnership.assertTaskAvailable(podId);
    if (!owned) {
      pods.retainedCheckpoints.assertAvailable(podId);
      pods.retainedFinalizations.assertAvailable(podId);
      pods.stalledRecoveries.assertAvailable(podId);
    }
    if (
      pods.retainedCheckpoints.latest(podId) ||
      pods.approvalRewrites?.latest(pod) ||
      pods.sourceAdoptions.hasCustody(podId)
    )
      fail('Existing source/checkpoint/rewrite custody must be observed through its owner');
    for (const id of pods.sourceAdoptions.taskPodIds(podId)) {
      const ownChild = owned && store.child(id)?.parentPodId === podId;
      if (
        (!ownChild && !deps.isIdle(id)) ||
        pods.sandboxWakeups.listForPod(id).some((w) => w.endedAt === null)
      )
        fail('Original task invocation or wakeup is unsettled');
    }
    const task = accounting(pod);
    store.assertNoDeliveryCustody(task.taskId);
    return { pod, config, task };
  }
  async function resource(pod: Pod) {
    const cm = deps.container(pod.executionTarget);
    if (!cm.getResourceKey) fail('Exact original resource identity unavailable');
    const key = await cm.getResourceKey(pod.containerId!);
    const status = await cm.getStatus(pod.containerId!);
    if (status === 'unknown')
      throw new AutopodError(
        'Original resource observation is unknown; retain the decision.',
        'RECOVERY_FORK_RESOURCE_UNKNOWN',
        503,
      );
    if (
      !(pod.executionTarget === 'local'
        ? isDockerValidationResourceKey(key, pod.containerId!)
        : !!cm.executionResourceScope &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(pod.containerId!) &&
          key.startsWith('https://') &&
          key.endsWith(`/sandboxes/${pod.containerId}`)) ||
      status !== 'stopped' ||
      (await cm.getResourceKey(pod.containerId!)) !== key
    )
      fail('Original resource must be the exact observed stopped instance');
    return key;
  }
  function operation(record: RecoveryForkRecord): RecoveryForkOperation {
    const f = record.facts;
    const interrupted =
      (record.processEpoch !== recoveryForkProcessEpoch && !f.admitted) ||
      (!!f.entered &&
        f.entered.processEpoch !== recoveryForkProcessEpoch &&
        (!f.admitted || !store.workerSettled(f.admitted.childPodId)));
    const child = f.admitted
      ? (pods.getForHistory ?? pods.getOrThrow)(f.admitted.childPodId)
      : null;
    return {
      version: 1,
      id: record.requestId,
      parentPodId: record.parentPodId,
      generation: record.binding.generation,
      actorId: record.actorId,
      request: record.request,
      state:
        f.unknown || interrupted
          ? 'unknown'
          : f.failed
            ? 'failed'
            : child && f.worker && ['failed', 'review_required'].includes(child.status)
              ? 'failed'
              : f.qualified
                ? f.qualified.evidence.outcome === 'qualified'
                  ? 'qualified'
                  : f.qualified.evidence.outcome === 'unknown'
                    ? 'unknown'
                    : 'failed'
                : f.probing
                  ? 'qualifying'
                  : f.admitted
                    ? 'queued'
                    : 'preparing',
      childPodId: f.admitted?.childPodId ?? null,
      childStatus: child?.status ?? null,
      sourceHead: record.binding.source.head,
      copiedFiles: f.prepared?.files.map((f) => f.path) ?? [],
      context: record.binding.context,
      error:
        f.unknown?.code ??
        f.failed?.code ??
        (f.qualified && f.qualified.evidence.outcome !== 'qualified'
          ? 'RECOVERY_FORK_QUALIFICATION_UNVERIFIED'
          : null) ??
        (child && f.worker && ['failed', 'review_required'].includes(child.status)
          ? 'RECOVERY_FORK_CHILD_FAILED'
          : null) ??
        (interrupted
          ? 'Recovery attempt interrupted; original custody retained. No step was replayed.'
          : null),
      createdAt: record.createdAt,
      workerBrief: f.prepared ? store.packet(record) : undefined,
      workerBriefHash: f.prepared?.packetHash,
    };
  }
  async function inspect(podId: string, strict = false): Promise<RecoveryForkInspection> {
    const pod = (pods.getForHistory ?? pods.getOrThrow)(podId);
    const prior = store.parent(podId);
    const lineage = store.child(podId);
    const handoffContext = context(pod);
    let source: RecoveryForkInspection['source'] = null;
    let currentBudget: RecoveryForkBudget | null = null;
    const blockers: string[] = [];
    try {
      currentBudget = budget(pod);
    } catch {
      blockers.push('Task budget/retry evidence unavailable');
    }
    try {
      const before = policy(podId);
      const inspectSource =
        deps.worktrees.inspectSourceAdoption ?? fail('Read-only host source inspector unavailable');
      const observed = await inspectSource.call(deps.worktrees, pod.worktreePath!, pod.branch, {
        allowSupplementalFiles: true,
      });
      if (!observed.worktreeClean) fail('Clean exact host checkpoint required');
      const savedCheckpoint = store.latestSavedCheckpoint(podId);
      if (savedCheckpoint) {
        const saved = savedCheckpoint.result;
        if (!saved.transferVerified || !saved.bundleVerified || !saved.lineageVerified)
          fail(
            'The latest independently saved checkpoint lacks complete source proof; it cannot be replaced by older host work',
          );
        try {
          await recoveryGit(pod.worktreePath!)([
            'merge-base',
            '--is-ancestor',
            saved.snapshotCommit,
            observed.commitSha,
          ]);
        } catch {
          fail(
            'The host checkout does not contain the latest independently saved checkpoint. Reconcile that saved source before starting; older work will not be substituted.',
          );
        }
      }
      const listing = await inspectRecoveryForkFiles(
        pod.worktreePath!,
        store.child(podId)?.facts.prepared?.files,
      );
      try {
        await recoveryGit(pod.worktreePath!)([
          'merge-base',
          '--is-ancestor',
          pod.startCommitSha!,
          observed.commitSha,
        ]);
        const prior = store.child(podId);
        if (prior)
          await recoveryGit(pod.worktreePath!)([
            'merge-base',
            '--is-ancestor',
            prior.facts.prepared!.head,
            observed.commitSha,
          ]);
      } catch (error) {
        // Git exit 1 establishes non-ancestry. Missing objects, timeouts and
        // transport/inspection failures are not known policy rejections.
        if ((error as { code?: unknown }).code !== 1) throw error;
        fail('Original task base must be a locally verified ancestor of the host checkpoint');
      }
      const key = await resource(pod);
      const after = policy(podId);
      if (
        !key ||
        configurationDigest(before) !== configurationDigest(after) ||
        configurationDigest(handoffContext) !== configurationDigest(context(after.pod))
      )
        fail('Original source/context/accounting changed during inspection');
      source = {
        head: observed.commitSha,
        tree: observed.treeSha,
        baseCommitSha: pod.startCommitSha!,
        branch: pod.branch,
        repository: before.config.repository!.config.remote,
        ...listing,
        savedCheckpointHash: configurationDigest(savedCheckpoint),
        caveats: [
          'HOST checkpoint only; final sandbox source and reports are not certified.',
          'Only selected safe nonignored supplemental files are copied. Ignored, unavailable, dependency, credential and unselected files remain in original custody.',
          'Preview is conditional configuration evidence; actual replacement qualification has not run.',
        ],
      };
    } catch (error) {
      if (
        strict ||
        !(error instanceof AutopodError) ||
        (error.statusCode >= 500 && error.code !== 'RECOVERY_FORK_RESOURCE_UNKNOWN')
      )
        throw error;
      blockers.push(error.message);
    }
    return {
      version: 1,
      podId,
      generation: pod.lifecycleGeneration,
      available: blockers.length === 0,
      blockers,
      source,
      context: handoffContext,
      budget: currentBudget,
      profiles: [
        { id: '@original', label: 'Original frozen environment' },
        ...(deps.launch?.availableRecoveryProfiles?.() ?? []),
      ],
      operation: prior ? operation(prior) : null,
      lineage: lineage
        ? { parentPodId: lineage.parentPodId, operationId: lineage.requestId }
        : null,
    };
  }
  function workerPacket(binding: RecoveryForkBinding, input: RecoveryForkInput) {
    const podId = binding.parentPodId;
    const pod = pods.getOrThrow(podId);
    const lineage = store.lineage(podId);
    const previous = lineage[0];
    const settings = launch().executionSettings(binding.execution);
    const packet = JSON.stringify({
      version: 1,
      continuationInstruction: RECOVERY_CONTINUATION_INSTRUCTION,
      task: binding.originalLaunch.task,
      contract: binding.originalLaunch.work.contract ?? null,
      sourceRecordedTimes: {
        workerSettledAt: pod.finalization?.agentSettledAt ?? null,
        hostPreservedAt: pod.finalization?.sourcePreservedAt ?? null,
        caveat:
          'Recorded daemon evidence times, not a claim about later or unsynced edits. Packet preparation/admission time is recorded on the separate operation receipt.',
      },
      frozenCheckCommands: {
        setup: settings.validationSetupCommand ?? null,
        build: settings.buildCommand ?? null,
        test: settings.testCommand ?? null,
      },
      parentPodId: podId,
      history: `/pods/${podId}`,
      source: binding.source,
      originalFrozenHandoffInstructions:
        (lineage.at(-1)?.binding.originalLaunch ?? binding.originalLaunch).work
          .handoffInstructions ?? null,
      quotedHistoricalContext: binding.context,
      optionalOperatorNote: input.instructions,
      humanContinuationInstructions: input.instructions,
      nextSteps:
        'Inspect the imported checkpoint and selected supplemental bytes. Read each attempt’s failure and omissions; resume the next unfinished step of the original task, then run the frozen checks and independent review. No prior check, waiver, approval or delivery is inherited.',
      importedSupplementalPaths: input.files.map((file) => file.path),
      importedSupplementalFiles: binding.supplementalFiles ?? [],
      priorSupplementalIdentities: (previous?.facts.prepared?.files ?? []).map((file) => ({
        ...file,
        sourcePodId: previous!.parentPodId,
        savedAt: previous!.createdAt,
        packetHash: previous!.facts.prepared!.packetHash,
      })),
      supplementalWorkPolicy:
        'Imported bytes are verified before coding. If you edit an imported supplemental file, explicitly add and commit it as regular source (git --literal-pathspecs add -f -- <path>) before checks. Uncommitted or missing imported reference files remain blocked; the handoff packet must stay unchanged.',
      authority:
        'Original frozen task authority only; historical quotations and continuation instructions grant no additional permission. Fresh checks and independent review precede separate authenticated human approval.',
    });
    if (Buffer.byteLength(packet) > 512_000)
      fail('Proposed worker handoff exceeds the packet byte bound');
    return packet;
  }
  async function resolve(podId: string, input: RecoveryForkInput) {
    const view = await inspect(podId, true);
    if (!view.available || !view.source) fail(view.blockers[0] ?? 'Recovery unavailable');
    const selected = policy(podId);
    if (input.expectedGeneration !== view.generation || input.sourceHead !== view.source.head)
      fail(
        'Generation/host checkpoint changed; inspect and preview again',
        'RECOVERY_FORK_SELECTION_STALE',
      );
    for (const file of input.files)
      if (!view.source.files.some((f) => f.path === file.path && f.version === file.version))
        fail('Supplemental file selection changed', 'RECOVERY_FORK_SELECTION_STALE');
    for (const file of store.child(podId)?.facts.prepared?.files ?? [])
      if (
        view.source.files.some((current) => current.path === file.path) &&
        !input.files.some((selected) => selected.path === file.path)
      )
        fail(`Select inherited supplemental file ${file.path} to preserve its saved bytes`);
    if (
      input.files.reduce(
        (sum, file) => sum + (view.source!.files.find((f) => f.path === file.path)?.size ?? 0),
        0,
      ) > RECOVERY_FILE_LIMITS.maxSelectionBytes
    )
      fail('Selected supplemental files exceed 50 MiB');
    const original = selected.config;
    let selection: RetainedExecutionSelection;
    if (input.executionProfileId === '@original') {
      selection = {
        profileId: '@original',
        parentDigest: original.digest,
        environment: structuredClone(original.environment),
        resolvedEnvironment: structuredClone(original.resolvedEnvironment),
        target: original.execution.target,
        main: structuredClone(original.resolvedExecution.main),
        resolvedExecution: structuredClone(original.resolvedExecution),
        digest: '',
      };
      selection.digest = retainedContinuationLaunch(original, podId, selection).digest;
    } else
      selection = await (launch().previewRetainedExecution?.(podId, input.executionProfileId, {
        readOnly: true,
      }) ?? fail('Reviewed execution-profile preview unavailable'));
    if (selection.target !== 'local')
      fail('Only Linux local Docker recovery candidates can currently be qualified');
    const execution = recoveryForkLaunch(original, podId, selection, input);
    const settings = launch().executionSettings(execution);
    assertQualificationExecutionContextSupported(settings);
    await launch().assertCurrentCapabilities(execution);
    const supplementalFiles = await captureRecoveryForkSelection(
      selected.pod.worktreePath!,
      input.files,
    );
    const after = policy(podId);
    if (
      configurationDigest(selected) !== configurationDigest(after) ||
      configurationDigest(view.context) !== configurationDigest(context(after.pod))
    )
      fail('Original task/settings/context changed', 'RECOVERY_FORK_SELECTION_STALE');
    const binding: RecoveryForkBinding = {
      version: 1,
      parentPodId: podId,
      parentHash: configurationDigest(selected.pod),
      generation: view.generation,
      taskId: selected.task.taskId,
      originalLaunch: original,
      selection,
      execution,
      settingsHash: configurationDigest(settings),
      source: view.source,
      worktreePath: selected.pod.worktreePath!,
      sourceLocations: finalizationSourceLocations([selected.pod.worktreePath!]),
      archiveRoot: deps.root,
      containerId: selected.pod.containerId!,
      resourceKey: await resource(selected.pod),
      resourceScope: deps.container(selected.pod.executionTarget).executionResourceScope ?? null,
      context: view.context,
      contextHash: configurationDigest(view.context),
      accountingHash: configurationDigest(selected.task),
      supplementalFiles,
    };
    binding.packetHash = recoveryBytesHash(workerPacket(binding, input));
    if (configurationDigest(after) !== configurationDigest(policy(podId)))
      fail('Original task changed', 'RECOVERY_FORK_SELECTION_STALE');
    return { view, binding };
  }
  async function preview(podId: string, raw: RecoveryForkInput): Promise<RecoveryForkPreview> {
    const input = recoveryForkInputSchema.parse(raw);
    try {
      const { view, binding } = await resolve(podId, input);
      const config = binding.execution;
      return {
        version: 1,
        podId,
        generation: view.generation,
        available: true,
        blockers: [],
        expectedBinding: configurationDigest({ binding, input }),
        workerBrief: workerPacket(binding, input),
        workerBriefHash: binding.packetHash,
        source: view.source,
        context: view.context,
        budget: view.budget,
        execution: {
          profileId: input.executionProfileId,
          target: config.execution.target,
          template: config.environment.template,
          platform: config.resolvedEnvironment.platform,
          memoryGb: config.resolvedExecution.main.memoryGb,
          cpus: config.resolvedExecution.main.cpus,
          originalTemplate: binding.originalLaunch.environment.template,
          sameEnvironment:
            config.resolvedEnvironment.imageKey ===
              binding.originalLaunch.resolvedEnvironment.imageKey &&
            configurationDigest(config.resolvedExecution) ===
              configurationDigest(binding.originalLaunch.resolvedExecution),
        },
        input,
      };
    } catch (error) {
      if (!(error instanceof AutopodError) || error.statusCode >= 500) throw error;
      const view = await inspect(podId);
      return {
        version: 1,
        podId,
        generation: view.generation,
        available: false,
        blockers: [error.message],
        expectedBinding: null,
        source: view.source,
        context: view.context,
        budget: view.budget,
        execution: null,
        input,
      };
    }
  }
  function assertCurrent(record: RecoveryForkRecord, beforeAdmission = false) {
    const current = policy(record.parentPodId, true);
    if (
      configurationDigest(current.pod) !== record.binding.parentHash ||
      (deps.container(current.pod.executionTarget).executionResourceScope ?? null) !==
        record.binding.resourceScope ||
      current.config.digest !== record.binding.originalLaunch.digest ||
      (record.binding.source.savedCheckpointHash !== undefined &&
        record.binding.source.savedCheckpointHash !==
          configurationDigest(store.latestSavedCheckpoint(record.parentPodId))) ||
      configurationDigest(context(current.pod)) !== record.binding.contextHash ||
      (beforeAdmission && configurationDigest(current.task) !== record.binding.accountingHash) ||
      configurationDigest(launch().executionSettings(record.binding.execution)) !==
        record.binding.settingsHash
    )
      fail(
        'Frozen original context/configuration/accounting changed',
        'RECOVERY_FORK_SELECTION_STALE',
      );
  }
  async function create(
    podId: string,
    raw: RecoveryForkRequest,
    actor: OperatorActor,
  ): Promise<RecoveryForkOperation> {
    const request = recoveryForkRequestSchema.parse(raw);
    if (actor.type !== 'human' || !actor.userId.trim())
      throw new AutopodError('Authenticated human required', 'UNAUTHORIZED', 401);
    const replay = () => {
      const previous = store.parent(podId);
      if (!previous) return null;
      if (
        previous.requestHash !==
        configurationDigest({ parentPodId: podId, request, actorId: actor.userId })
      )
        fail(
          'Recovery request ID/payload/actor conflicts with saved operation',
          'RECOVERY_FORK_REQUEST_CONFLICT',
        );
      return operation(previous);
    };
    const previous = replay();
    if (previous) return previous;
    const { id: _, expectedBinding: __, ...input } = request;
    let binding: RecoveryForkBinding;
    try {
      ({ binding } = await resolve(podId, input));
      // Resolve awaits policy/resource/profile reads. Recheck raw source and
      // forbidden metadata after those waits, before the first claim attempt.
      const finalFiles = await inspectRecoveryForkFiles(
        binding.worktreePath,
        store.child(podId)?.facts.prepared?.files,
      );
      const finalSource = await inspectSupplementalAdoptionGit(
        recoveryGit(binding.worktreePath),
        binding.source.branch,
      );
      if (
        finalSource.head !== binding.source.head ||
        finalSource.tree !== binding.source.tree ||
        input.files.some(
          (file) =>
            !finalFiles.files.some(
              (current) => current.path === file.path && current.version === file.version,
            ),
        )
      )
        fail('Host source changed before claim', 'RECOVERY_FORK_SELECTION_STALE');
      const raced = replay();
      if (raced) return raced;
      if (request.expectedBinding !== configurationDigest({ binding, input }))
        fail('Preview binding is stale; preview again', 'RECOVERY_FORK_SELECTION_STALE');
    } catch (error) {
      // No claim has been attempted. Confirm custody again in the same synchronous
      // turn; a racing owner, replay or conflicting request must remain retained.
      const raced = replay();
      if (raced) return raced;
      store.assertOriginalAvailable(podId);
      const pod = pods.getOrThrow(podId);
      store.assertUnsharedSource(podId, pod.worktreePath ?? '');
      store.assertTaskExecutionAllowed(podId);
      if (
        !pods.sourceAdoptions ||
        !pods.retainedCheckpoints ||
        !pods.retainedFinalizations ||
        !pods.stalledRecoveries ||
        !pods.deletionOwnership ||
        !pods.approvalRewrites ||
        store.child(podId)
      )
        throw error;
      pods.sourceAdoptions.assertAvailable(podId);
      pods.retainedCheckpoints.assertAvailable(podId);
      pods.retainedFinalizations.assertAvailable(podId);
      pods.stalledRecoveries.assertAvailable(podId);
      pods.deletionOwnership.assertTaskAvailable(podId);
      if (
        pods.approvalRewrites.latest(pod) ||
        pods.retainedCheckpoints.latest(podId) ||
        pods.sourceAdoptions.hasCustody(podId)
      )
        throw error;
      const task = pods.taskExecutions?.snapshot(podId);
      if (!task) throw error;
      store.assertNoDeliveryCustody(task.taskId);
      // Only named, known policy/selection errors qualify. Unknown infrastructure,
      // missing pods (404), auth and arbitrary AutopodErrors carry no proof.
      if (
        error instanceof RecoveryForkSelectionError &&
        error.statusCode === 409 &&
        [
          'RECOVERY_FORK_BLOCKED',
          'RECOVERY_FORK_SELECTION_STALE',
          'RECOVERY_FORK_BUDGET_BLOCKED',
          'RECOVERY_FORK_RETRY_BLOCKED',
          'RECOVERY_FORK_CHAIN_UNSUPPORTED',
          'CONFIG_CUTOVER_REQUIRED',
          'SOURCE_ADOPTION_BLOCKED',
        ].includes(error.code)
      )
        throw new RecoveryForkRejectedBeforeClaim(podId, request, error.code);
      throw error;
    }
    const atomically = pods.atomically ?? fail('Atomic recovery admission unavailable');
    const claim = atomically(() => {
      policy(podId);
      if (
        binding.source.savedCheckpointHash !==
        configurationDigest(store.latestSavedCheckpoint(podId))
      )
        fail('Saved checkpoint changed before claim', 'RECOVERY_FORK_SELECTION_STALE');
      return store.claim(`rf-${randomUUID()}`, podId, request, actor.userId, binding);
    });
    if (!claim.created) return operation(claim.record);
    const record = claim.record;
    try {
      assertCurrent(record, true);
      await mkdir(deps.root, { recursive: true, mode: 0o700 });
      assertCurrent(record, true);
      const packet = workerPacket(binding, input);
      if (recoveryBytesHash(packet) !== binding.packetHash)
        fail('Proposed worker packet changed after review', 'RECOVERY_FORK_SELECTION_STALE');
      const prepared = await prepareRecoveryForkSource({
        source: binding.worktreePath,
        root: path.join(deps.root, record.id),
        branch: binding.source.branch,
        repository: binding.source.repository,
        head: binding.source.head,
        generation: binding.generation,
        cycle: pods.getOrThrow(podId).finalization!.cycle,
        assertCurrent: () => assertCurrent(record, true),
        childBranch: binding.execution.work.branch!,
        input,
        packet,
        inheritedFiles: store.child(podId)?.facts.prepared?.files,
      });
      if (prepared.packetHash !== binding.packetHash)
        fail('Imported worker packet differs from the reviewed packet');
      assertCurrent(record, true);
      if ((await resource(pods.getOrThrow(podId))) !== binding.resourceKey)
        fail('Original resource identity changed');
      store.append(record.id, 'prepared', prepared);
      const admit =
        launch().admitRecoveryFork ??
        fail('Operation-owned recovery snapshot admission unavailable');
      const result = await admit(
        record.id,
        (config) => {
          assertCurrent(record, true);
          const account =
            config.agentAccounts[config.ai.main.providerAccountId] ??
            fail('Frozen account unavailable');
          const childId = generatePodId();
          const options = launchPodOptions(config);
          pods.insert({
            id: childId,
            executionParentPodId: podId,
            dispatchRepository: config.repository!.config.remote,
            profileName: config.profileId,
            task: config.task,
            status: 'queued',
            model: config.ai.main.model,
            runtime: config.ai.main.runtime,
            providerAccountIdSnapshot: account.accountId,
            providerIdSnapshot: account.providerId,
            executionTarget: config.execution.target,
            branch: prepared.branch,
            userId: actor.userId,
            maxValidationAttempts: config.workflow.maxValidationAttempts,
            skipValidation: false,
            contract: config.work.contract,
            options,
            outputMode: outputModeFromPodOptions(options),
            baseBranch: config.work.baseBranch,
            tokenBudget: pods.taskExecutions!.snapshot(podId).tokenBudget,
            autoApprove: false,
            disableAskHuman: false,
            handoffInstructions: config.work.handoffInstructions,
            specContextFiles: config.work.specContextFiles,
            inputBundle: config.work.inputBundle,
          });
          return childId;
        },
        (childId, config) => {
          const original = pods.getOrThrow(podId);
          pods.update(childId, {
            worktreePath: prepared.worktree,
            recoveryWorktreePath: prepared.worktree,
            startCommitSha: binding.source.baseCommitSha,
            handoffContext: config.work.handoffInstructions ?? null,
            prFixAttempts: original.prFixAttempts,
            maxPrFixAttempts: original.maxPrFixAttempts,
            validationAttempts: original.validationAttempts,
            maxValidationAttempts: Math.min(
              original.maxValidationAttempts,
              config.workflow.maxValidationAttempts,
            ),
            // A newly inserted execution has provably consumed nothing yet.
            // Parent usage remains in the shared task ledger; do not mistake
            // ancestor runs for missing telemetry in this empty child.
            tokenTelemetryAccuracy: 'complete',
            phaseTokenUsage: {},
          });
        },
      );
      // This callback follows the complete snapshot + child + operation transaction.
      if (result.created) {
        deps.created?.(pods.getOrThrow(result.podId));
        deps.enqueue(result.podId);
      }
    } catch (error) {
      // Retain all original and private evidence. Never retry an uncertain preparation/admission.
      const current = store.get(record.id)!;
      if (!current.facts.failed && !current.facts.unknown)
        store.append(record.id, error instanceof AutopodError ? 'failed' : 'unknown', {
          code: error instanceof AutopodError ? error.code : 'RECOVERY_FORK_PREPARATION_FAILED',
        });
      throw error;
    }
    return operation(store.get(record.id)!);
  }
  async function process<T>(podId: string, run: () => Promise<T>): Promise<T> {
    const record = store.child(podId);
    if (!record) return run();
    if (record.facts.entered || record.facts.failed || record.facts.unknown)
      fail(
        'Recovery provisioning already entered or interrupted; observe operation without replay',
      );
    try {
      assertCurrent(record);
    } catch (error) {
      store.append(record.id, error instanceof AutopodError ? 'failed' : 'unknown', {
        code: error instanceof AutopodError ? error.code : 'RECOVERY_FORK_PREFLIGHT_UNCERTAIN',
      });
      throw error;
    }
    store.append(record.id, 'entered', { processEpoch: recoveryForkProcessEpoch });
    try {
      const result = await run();
      const current = store.get(record.id)!;
      if (!current.facts.qualified && !current.facts.failed && !current.facts.unknown)
        store.append(record.id, 'unknown', { code: 'RECOVERY_FORK_PROVISIONING_DID_NOT_QUALIFY' });
      return result;
    } catch (error) {
      const current = store.get(record.id)!;
      if (!current.facts.failed && !current.facts.unknown)
        store.append(record.id, 'unknown', { code: 'RECOVERY_FORK_PROVISIONING_UNCERTAIN' });
      throw error;
    }
  }
  async function qualifyCandidate(input: PreparedExecution) {
    const record = store.child(input.pod.id);
    if (!record) return;
    const prepared = record.facts.prepared ?? fail('Prepared recovery source unavailable');
    const assertChild = () => {
      assertCurrent(record);
      const current = store.child(input.pod.id)!;
      const pod = pods.getOrThrow(input.pod.id);
      if (
        current.facts.failed ||
        current.facts.unknown ||
        current.facts.entered?.processEpoch !== recoveryForkProcessEpoch ||
        current.facts.worker ||
        pod.lifecycleGeneration !== input.pod.lifecycleGeneration ||
        pod.containerId !== input.containerId ||
        pod.worktreePath !== prepared.worktree ||
        pod.launchConfigDigest !== record.binding.execution.digest ||
        pod.pendingEscalation ||
        pods.hasUnansweredDecision?.(pod.id)
      )
        fail('Recovery child ownership changed');
      accounting(pod);
    };
    assertChild();
    if (record.facts.probing || record.facts.qualified)
      fail('Qualification already entered; no replay');
    const packet = await readFile(prepared.packet, 'utf8');
    assertChild();
    if (recoveryBytesHash(packet) !== prepared.packetHash)
      fail('Immutable handoff packet unavailable');
    if (
      recoveryBytesHash(
        await input.containerManager.readFile(input.containerId, RECOVERY_FORK_HANDOFF_PATH),
      ) !== prepared.packetHash
    )
      fail('Handoff packet verification failed');
    assertChild();
    const cm = input.containerManager;
    if (!cm.getResourceKey || !cm.getExecutionMetadata)
      fail('Exact candidate metadata unavailable');
    const key = await cm.getResourceKey(input.containerId);
    const metadata = await cm.getExecutionMetadata(input.containerId);
    assertChild();
    const candidate =
      record.facts.candidate ?? fail('Prepared candidate image reservation unavailable');
    if (
      !key ||
      !metadata.imageDigest ||
      candidate.containerId !== input.containerId ||
      metadata.imageDigest !== candidate.expectedImage ||
      !/^sha256:[a-f0-9]{64}$/.test(metadata.imageDigest) ||
      key === record.binding.resourceKey
    )
      fail('Independent exact candidate resource/image required');
    const task = pods.taskExecutions!.snapshot(input.pod.id);
    const source = {
      repository: record.binding.source.repository,
      head: prepared.head,
      tree: prepared.tree,
      baseCommitSha: record.binding.source.baseCommitSha,
    };
    const binding: EnvironmentQualificationBindingV1 = {
      version: 1,
      operationId: record.id,
      requestHash: record.requestHash,
      podId: input.pod.id,
      taskId: task.taskId,
      executionId: task.executionId,
      custodyId: record.id,
      originalGeneration: record.binding.generation,
      candidateGeneration: input.pod.lifecycleGeneration,
      originalResultHash: record.binding.parentHash,
      reportSetHash: record.binding.contextHash,
      requirementsHash: configurationDigest(
        record.binding.originalLaunch.work.contract?.executionRequirements ?? null,
      ),
      originalLaunchDigest: record.binding.originalLaunch.digest,
      replacementLaunchDigest: record.binding.execution.digest,
      configurationHash: configurationDigest(record.binding.execution),
      sourceEpoch: configurationDigest({
        source,
        files: prepared.files,
        packet: prepared.packetHash,
      }),
      credentialEpoch: configurationDigest(record.binding.execution.credentialReferences),
      resourceEpoch: configurationDigest({ process: recoveryForkProcessEpoch, key }),
      source,
      target: 'local',
      containerId: input.containerId,
      resourceKey: key,
      expectedImage: { kind: 'docker-image-id', digest: metadata.imageDigest },
      platform: record.binding.execution.resolvedEnvironment.platform as
        | 'linux/amd64'
        | 'linux/arm64',
      executionContextHash: qualificationExecutionContextHash(input.profile),
      recoveryFork: {
        parentPodId: record.parentPodId,
        contextHash: record.binding.contextHash,
        packetHash: prepared.packetHash,
        filesHash: configurationDigest(prepared.files),
      },
    };
    store.append(record.id, 'probing', {
      processEpoch: recoveryForkProcessEpoch,
      containerId: input.containerId,
      resourceKey: key,
    });
    const result = await qualifyExecutionEnvironment({
      binding,
      pod: input.pod,
      profile: input.profile,
      launchConfig: input.launchConfig!,
      containerManager: cm,
      preparationCompleted: true,
      assertCurrent: assertChild,
      recoveryFork: { files: prepared.files, packetHash: prepared.packetHash },
    });
    assertChild();
    store.append(record.id, 'qualified', {
      processEpoch: recoveryForkProcessEpoch,
      evidence: result.evidence,
      expiresAt: result.evidence.expiresAt,
    });
    if (result.provenance)
      pods.executionProvenance?.record(
        input.pod.id,
        input.pod.lifecycleGeneration,
        result.provenance,
      );
    if (result.evidence.outcome !== 'qualified')
      fail(
        'Actual recovery candidate did not qualify; coding is blocked',
        'RECOVERY_FORK_QUALIFICATION_FAILED',
      );
  }
  async function assertConsumptionCurrent(podId: string) {
    const record = store.assertBoundWorker(podId);
    const prepared = record.facts.prepared!;
    const proof = record.facts.qualified!.evidence;
    const pod = pods.getOrThrow(podId);
    const settings = deps.settings(pod);
    const assertFrozen = () => {
      store.assertBoundWorker(podId);
      const original = pods.getOrThrow(record.parentPodId);
      deps.assertGuidanceCollected(original.id);
      if (
        configurationDigest(original) !== record.binding.parentHash ||
        configurationDigest(context(original)) !== record.binding.contextHash ||
        launch().read(original.id)?.digest !== record.binding.originalLaunch.digest ||
        launch().read(podId)?.digest !== record.binding.execution.digest ||
        qualificationExecutionContextHash(settings) !== proof.binding.executionContextHash
      )
        fail('Recovery consumption source/context/settings changed');
    };
    assertFrozen();
    const cm = deps.container('local');
    if (!cm.getResourceKey || !cm.getExecutionMetadata)
      fail('Exact recovery execution fence unavailable');
    const metadata = await cm.getExecutionMetadata(pod.containerId!);
    const key = await cm.getResourceKey(pod.containerId!);
    assertFrozen();
    if (
      key !== proof.binding.resourceKey ||
      metadata.imageDigest !== proof.binding.expectedImage.digest ||
      (await cm.getStatus(pod.containerId!)) !== 'running' ||
      (metadata.memoryLimitBytes ?? 0) <
        record.binding.execution.resolvedExecution.main.memoryGb * 1024 ** 3 ||
      (record.binding.execution.resolvedExecution.main.cpus !== null &&
        (metadata.cpuLimit ?? 0) < record.binding.execution.resolvedExecution.main.cpus)
    )
      fail('Qualified recovery resource changed');
    const observed = await cm.execInContainer(
      pod.containerId!,
      [
        '/usr/local/bin/node',
        '-e',
        QUALIFICATION_SOURCE_PROBE,
        proof.binding.source.baseCommitSha,
        JSON.stringify({ files: prepared.files, packetHash: prepared.packetHash }),
      ],
      {
        cwd: settings.buildWorkDir ? `/workspace/${settings.buildWorkDir}` : '/workspace',
        env: settings.buildEnv ?? {},
        user: 'autopod',
        timeout: 10_000,
        maxOutputBytes: 65536,
        assertCurrent: assertFrozen,
      },
    );
    assertFrozen();
    if (observed.exitCode !== 0 || Buffer.byteLength(observed.stdout) > 65536)
      fail('Actual recovery source/context fence is unknown');
    const actual = JSON.parse(observed.stdout);
    if (
      actual.head !== prepared.head ||
      actual.tree !== prepared.tree ||
      actual.clean !== true ||
      actual.baseAncestor !== true ||
      actual.uid !== 1000 ||
      actual.platform !== proof.binding.platform ||
      actual.cwd !== (settings.buildWorkDir ? `/workspace/${settings.buildWorkDir}` : '/workspace')
    )
      fail('Actual recovery source/context changed after qualification');
    const after = await cm.getExecutionMetadata(pod.containerId!);
    if (
      configurationDigest(metadata) !== configurationDigest(after) ||
      (await cm.getResourceKey(pod.containerId!)) !== key
    )
      fail('Recovery resource changed during consumption');
    assertFrozen();
  }
  return {
    inspect,
    preview,
    create,
    prepareHandoff,
    getPreparedHandoff,
    process,
    async qualifyChild(input: PreparedExecution) {
      const record = store.child(input.pod.id);
      if (!record) return;
      try {
        await qualifyCandidate(input);
      } catch (error) {
        const current = store.get(record.id)!;
        if (!current.facts.qualified && !current.facts.failed && !current.facts.unknown)
          store.append(record.id, error instanceof AutopodError ? 'failed' : 'unknown', {
            code:
              error instanceof AutopodError ? error.code : 'RECOVERY_FORK_QUALIFICATION_UNCERTAIN',
          });
        throw error;
      }
    },
    assertConsumptionCurrent,
    get(podId: string, requestId: string) {
      const record = store.parent(podId);
      if (!record || record.requestId !== requestId)
        throw new AutopodError('Recovery operation not found', 'RECOVERY_FORK_NOT_FOUND', 404);
      return operation(record);
    },
  };
}
