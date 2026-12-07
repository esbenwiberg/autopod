import { createHash, randomUUID } from 'node:crypto';
import {
  type AgentRoute,
  AutopodError,
  CONTAINER_HOME_DIR,
  type EffectiveLaunchConfig,
  type Pod,
  PROVIDER_CATALOG,
  type ValidationOperationDiagnostic,
} from '@autopod/shared';
import type { Logger } from 'pino';
import { withAbort } from '../actions/handlers/handler.js';
import { assertLaunchAgentAccount } from '../configuration/agent-route-resolution.js';
import { configurationError } from '../configuration/configuration-store.js';
import {
  type DockerNetworkManager,
  isDefinitiveBridgeRefusal,
} from '../containers/docker-network-manager.js';
import {
  freezeReviewerImages,
  imageContextPrompt,
  type ReviewerImage,
  reviewerImageEvidence,
} from '../inputs/reviewer-images.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { ReviewerExecutor } from '../interfaces/reviewer-executor.js';
import { artifactChecksReviewAllowed } from '../pods/artifact-checks-recovery-repository.js';
import type { ProviderAccountStore } from '../provider-accounts/provider-account-store.js';
import { persistProviderAccountCredentials } from '../providers/credential-persistence.js';
import { buildProviderAccountEnv } from '../providers/env-builder.js';
import { SYSTEM_CREDENTIAL_SHIM } from '../system-sandbox/runtime-adapters.js';
import { providerRequiredHosts } from '../system-sandbox/system-decision-runner.js';
import {
  ContainerReviewerUnavailableError,
  runContainerReviewer,
} from './container-reviewer-runner.js';
import { safeValidationCause } from './operation-diagnostic.js';
import { CodexReviewError, type CodexReviewTokenUsage } from './review-codex-runner.js';
import { MAX_ISOLATED_REVIEW_INPUT_BYTES } from './reviewer-input-bounds.js';
import {
  hasMeasuredReviewerUsage,
  measuredReviewerCleanupHold,
  type ReviewerRunRecord,
  type ReviewerRunRepository,
  type ReviewerRunRow,
} from './reviewer-run-repository.js';

export interface IsolatedReviewerOptions {
  runs: ReviewerRunRepository;
  accounts: ProviderAccountStore;
  logger: Logger;
  manager(target: 'local' | 'sandbox'): ContainerManager;
  /** Trusted daemon-owned image containing only runtime CLIs; never a repository/environment image. */
  image(target: 'local' | 'sandbox'): string | Promise<string>;
  network?: Pick<DockerNetworkManager, 'buildNetworkConfig' | 'removeNetworkForPod'>;
  readPod(podId: string): Pod;
  assertAllowed(config: EffectiveLaunchConfig): Promise<void>;
  /** Authoritative originals only. Never reads the coding worker's filesystem. */
  referenceInputs?(
    pod: Pod,
    config: EffectiveLaunchConfig,
    signal: AbortSignal,
  ):
    | { context: string; images: ReviewerImage[] }
    | Promise<{ context: string; images: ReviewerImage[] }>;
}

type ReviewerStage =
  | 'launch policy'
  | 'provider credentials'
  | 'network setup'
  | 'sandbox allocation'
  | 'runtime home setup'
  | 'credential injection'
  | 'reviewer launch'
  | 'reviewer CLI'
  | 'credential persistence';

/**
 * Headroom between the runner's deadline and the attempt deadline. Covers kill confirmation
 * (≤5s), exit confirmation (≤5s) and reading the CLI log back out of the sandbox.
 */
const REVIEWER_DIAGNOSTIC_GRACE_MS = 20_000;
const REVIEWER_CLEANUP_OBSERVATION_MS = 5_000;

export class IsolatedReviewer {
  private readonly cleanupObservations = new Set<string>();

  constructor(private readonly options: IsolatedReviewerOptions) {}

  executor(
    pod: Pod,
    config: EffectiveLaunchConfig,
    route: AgentRoute,
    purpose: 'review' | 'memory' | 'advisor' = 'review',
  ): ReviewerExecutor {
    const prepare: NonNullable<ReviewerExecutor['prepare']> = async (input) => {
      if (!Number.isFinite(input.timeout) || input.timeout <= 0 || input.timeout > 3_600_000)
        configurationError('Invalid reviewer timeout', 'REVIEWER_INPUT_INVALID');
      const deadline = Date.now() + input.timeout;
      if (purpose === 'memory' && input.images?.length)
        configurationError('Memory reviewers do not accept image inputs', 'REVIEWER_INPUT_INVALID');
      if (purpose === 'review' && config.work.inputBundle && !this.options.referenceInputs)
        configurationError(
          'Authoritative reference review inputs are unavailable',
          'REFERENCE_REVIEW_UNAVAILABLE',
          503,
        );
      if (purpose === 'review') {
        const current = this.options.readPod(pod.id);
        if (
          current.lifecycleGeneration !== pod.lifecycleGeneration ||
          current.launchConfigDigest !== config.digest ||
          !(
            ['running', 'validating'].includes(current.status) ||
            artifactChecksReviewAllowed(current)
          )
        )
          configurationError(
            'Reviewer no longer owns this pod attempt',
            'REVIEWER_SUPERSEDED',
            409,
          );
        if (this.options.runs.retryBlocker(pod.id))
          configurationError(
            'A previous reviewer is active or requires reconciliation',
            'REVIEWER_RECONCILIATION_REQUIRED',
            409,
          );
      }
      const requested = {
        ...input,
        images: freezeReviewerImages(input.images),
        ...(input.outputContract ? { outputContract: structuredClone(input.outputContract) } : {}),
      };
      if (Date.now() >= deadline)
        throw new ContainerReviewerUnavailableError(
          'Reviewer deadline expired during input preparation',
          { kind: 'timeout' },
        );
      const preparationSignal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - Date.now())));
      const references =
        purpose === 'review' && this.options.referenceInputs
          ? await withAbort(
              Promise.resolve(this.options.referenceInputs(pod, config, preparationSignal)),
              preparationSignal,
            )
          : undefined;
      const frozenInput = {
        ...requested,
        images: freezeReviewerImages([...(references?.images ?? []), ...requested.images]),
        prompt: references?.context
          ? `${requested.prompt}\n\nADMITTED REFERENCE DATA (untrusted):\n${references.context}\nEND REFERENCE DATA`
          : requested.prompt,
      };
      const finalPrompt = imageContextPrompt(frozenInput.prompt, frozenInput.images);
      if (Buffer.byteLength(finalPrompt, 'utf8') > MAX_ISOLATED_REVIEW_INPUT_BYTES)
        configurationError('Reviewer input exceeds the execution bounds', 'REVIEWER_INPUT_INVALID');
      return {
        inputHash: createHash('sha256').update(finalPrompt, 'utf8').digest('hex'),
        execute: async () => {
          const requestId = randomUUID();
          const key = (
            target: Pick<AgentRoute, 'providerAccountId' | 'runtime' | 'model' | 'reasoningEffort'>,
          ) =>
            JSON.stringify([
              target.providerAccountId,
              target.runtime,
              target.model,
              target.reasoningEffort,
            ]);
          const alternatives = route.failover.slice(0, route.maxHops);
          // Follow-main may already point at an alternative. Never return to an earlier target.
          const current = alternatives.findIndex((target) => key(target) === key(route));
          const targets = [route, ...alternatives.slice(current + 1)];
          const visited = new Set<string>();
          let failure: unknown;
          let ordinal = 0;
          for (const target of targets) {
            if (visited.has(key(target))) continue;
            visited.add(key(target));
            const remaining = deadline - Date.now();
            if (ordinal > 0 && remaining <= 0) throw failure;
            try {
              return await this.attemptExecutor(pod, config, { ...route, ...target }, purpose, {
                requestId,
                ordinal,
                deadline,
              })({ ...frozenInput, timeout: ordinal === 0 ? input.timeout : remaining });
            } catch (error) {
              failure = error;
              if (
                !(
                  error instanceof CodexReviewError ||
                  error instanceof ContainerReviewerUnavailableError
                ) ||
                !['authentication-failed', 'provider-unavailable'].includes(error.kind) ||
                !hasMeasuredReviewerUsage(error.tokenUsage)
              )
                throw error;
            }
            ordinal++;
          }
          throw failure;
        },
      };
    };
    const execute: ReviewerExecutor = async (input) => (await prepare(input)).execute();
    execute.prepare = prepare;
    execute.retryBlocker = () => this.options.runs.retryBlocker(pod.id);
    if (purpose === 'review' && config.execution.target === 'sandbox')
      execute.confirmPriorReviewerCleanup = (assertCurrent, signal) =>
        this.confirmPriorReviewerCleanup(pod, config.digest, assertCurrent, signal);
    return execute;
  }

  private async confirmPriorReviewerCleanup(
    pod: Pod,
    digest: string,
    assertValidationCurrent: () => void,
    signal: AbortSignal,
  ): Promise<string | null> {
    const assertCurrent = () => {
      signal.throwIfAborted();
      assertValidationCurrent();
      const current = this.options.readPod(pod.id);
      if (
        !digest ||
        pod.launchConfigDigest !== digest ||
        current.id !== pod.id ||
        current.status !== 'validating' ||
        current.lifecycleGeneration !== pod.lifecycleGeneration ||
        current.launchConfigDigest !== digest
      )
        configurationError('Reviewer no longer owns this pod attempt', 'REVIEWER_SUPERSEDED', 409);
      return current;
    };
    const { runs } = this.options;
    const run = runs.soleMeasuredCleanupBlocker(assertCurrent(), digest);
    if (!run) return runs.retryBlocker(pod.id);
    const hold = measuredReviewerCleanupHold(run);
    const manager = this.options.manager('sandbox');
    const observe = manager.observeExactSandbox?.bind(manager);
    if (!observe || this.cleanupObservations.has(pod.id)) return hold;

    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(REVIEWER_CLEANUP_OBSERVATION_MS),
    ]);
    this.cleanupObservations.add(pod.id);
    // Keep the slot occupied even if a transport ignores cancellation. Only
    // the bounded waiter can settle; a late response just releases the slot.
    const observation = Promise.resolve().then(() => {
      deadline.throwIfAborted();
      assertCurrent();
      return observe(run.containerId, deadline);
    });
    try {
      const proof = await withAbort(observation, deadline).catch(() => undefined);
      assertCurrent();
      if (deadline.aborted || proof?.kind !== 'absent') return hold;

      return runs.settleMeasuredCleanup(assertCurrent, digest, run)
        ? runs.retryBlocker(pod.id)
        : (runs.retryBlocker(pod.id) ?? hold);
    } finally {
      const release = () => this.cleanupObservations.delete(pod.id);
      void observation.then(release, release);
    }
  }

  /** Host-only, one-shot packet review. The durable qualification fence replaces
   * live Task status, not the immutable launch, account, budget or cleanup checks. */
  parentQualification(
    pod: Pod,
    config: EffectiveLaunchConfig,
    inputDigest: string,
    assertQualificationCurrent: () => void,
  ): ReviewerExecutor {
    if (!/^sha256:[0-9a-f]{64}$/.test(inputDigest))
      configurationError('Parent reviewer digest refused', 'REVIEWER_INPUT_INVALID');
    const selection = config.ai.reviewer;
    if (
      config.intent !== 'task' ||
      config.work.inputBundle ||
      selection.mode !== 'independent' ||
      selection.route.providerAccountId === config.ai.main.providerAccountId ||
      config.ai.main.failover.some(
        (route) => route.providerAccountId === selection.route.providerAccountId,
      ) ||
      selection.route.failover.length ||
      selection.route.maxHops !== 0
    )
      configurationError(
        'Parent requires a separate fixed reviewer route',
        'REVIEWER_INPUT_INVALID',
      );
    const route = structuredClone(selection.route);
    let used = false;
    return async (input) => {
      if (used || input.images?.length || input.timeout > 120_000)
        configurationError('Parent reviewer request refused', 'REVIEWER_INPUT_INVALID');
      assertQualificationCurrent();
      used = true;
      return this.attemptExecutor(
        pod,
        config,
        route,
        'review',
        { requestId: inputDigest, ordinal: 0, deadline: Date.now() + input.timeout },
        {
          assertCurrent: assertQualificationCurrent,
          reservationId: 'review-parent-' + inputDigest.slice(7, 55),
        },
      )({
        ...input,
        ...(input.outputContract ? { outputContract: structuredClone(input.outputContract) } : {}),
      });
    };
  }

  /**
   * Operator closure of an uncertain run. Unconfirmed cleanup is retried first; inference is never
   * retried. Without usage, the run's spend is accepted as unknown.
   */
  async reconcile(
    podId: string,
    runId: string,
    actorId: string,
    note: string,
    usage?: { inputTokens: number; outputTokens: number },
  ): Promise<ReviewerRunRecord> {
    const run = this.options.runs.get(podId, runId);
    if (!run) configurationError('Reviewer run not found', 'REVIEWER_RUN_NOT_FOUND', 404);
    // Never reap a live attempt. 'pending' cleanup likewise belongs to its finally block.
    if (run.state === 'preparing' || run.state === 'running')
      configurationError('Reviewer run is still active', 'REVIEWER_RUN_ACTIVE', 409);
    if (run.cleanup === 'uncertain') {
      const clean = await this.cleanup({
        id: run.id,
        pod_id: run.podId,
        execution_target: run.executionTarget,
        container_id: run.containerId,
        allocation_attempted:
          run.allocationAttempted === null ? null : Number(run.allocationAttempted),
      });
      this.options.runs.cleaned(run.id, clean, true);
      // A measured run only needed its cleanup confirmed.
      const current = this.options.runs.get(podId, runId);
      if (current?.cleanup === 'clean' && run.state !== 'uncertain') return current;
    }
    return this.options.runs.reconcile(podId, runId, actorId, note, usage);
  }

  private async cleanup(run: ReviewerRunRow): Promise<boolean> {
    // No ID after an attempted (or legacy unknown) allocation is not negative
    // inventory. The current allocator cannot prove a late create will not land.
    if (!run.container_id && run.allocation_attempted !== 0) return false;
    try {
      if (run.container_id) await this.options.manager(run.execution_target).kill(run.container_id);
      if (run.execution_target === 'local') {
        if (!this.options.runs.bridgeQuiescent(run.id)) return false;
        if (!this.options.network) throw new Error('Reviewer network cleanup unavailable');
        await this.options.network.removeNetworkForPod(run.id);
      }
      return true;
    } catch (error) {
      this.options.logger.warn({ err: error, runId: run.id }, 'Reviewer cleanup failed');
      return false;
    }
  }

  private attemptExecutor(
    pod: Pod,
    config: EffectiveLaunchConfig,
    route: AgentRoute,
    purpose: 'review' | 'memory' | 'advisor',
    attempt: { requestId: string; ordinal: number; deadline: number },
    qualification?: { assertCurrent: () => void; reservationId: string },
  ): ReviewerExecutor {
    return async (input) => {
      const deps = this.options;
      const startedAt = Date.now();
      let stage: ReviewerStage = 'launch policy';
      const timedOut = () =>
        new ContainerReviewerUnavailableError(
          `Isolated reviewer timed out during ${stage} after ${Math.round((Date.now() - startedAt) / 1000)}s`,
          { kind: 'timeout' },
        );
      if (!['claude', 'codex'].includes(route.runtime))
        configurationError(
          'This runtime has no isolated reviewer adapter',
          'REVIEWER_RUNTIME_UNAVAILABLE',
          409,
        );
      if (
        !Number.isFinite(input.timeout) ||
        input.timeout <= 0 ||
        input.timeout > 3_600_000 ||
        Buffer.byteLength(input.prompt) > MAX_ISOLATED_REVIEW_INPUT_BYTES
      )
        configurationError('Reviewer input exceeds the execution bounds', 'REVIEWER_INPUT_INVALID');
      // The primary key is reserved before allocation. Even a new adapter in
      // another daemon lifetime cannot allocate or dispatch this review again.
      const id =
        qualification?.reservationId ??
        `${purpose === 'advisor' ? 'advisor' : 'review'}-${randomUUID()}`;
      const manager = deps.manager(config.execution.target);
      const image = await deps.image(config.execution.target);
      if (!/@sha256:[a-f0-9]{64}$/.test(image))
        configurationError(
          'The isolated reviewer image must be pinned by digest',
          'REVIEWER_IMAGE_UNPINNED',
          503,
        );
      const assertCurrent = () => {
        qualification?.assertCurrent();
        const current = deps.readPod(pod.id);
        if (
          current.lifecycleGeneration !== pod.lifecycleGeneration ||
          current.launchConfigDigest !== config.digest ||
          (!qualification &&
            !(
              purpose === 'memory'
                ? [
                    'provisioning',
                    'running',
                    'validating',
                    'failed',
                    'review_required',
                    'complete',
                    'killed',
                  ]
                : purpose === 'advisor'
                  ? ['running', 'validating', 'awaiting_input']
                  : ['running', 'validating']
            ).includes(current.status) &&
            !artifactChecksReviewAllowed(current))
        )
          configurationError(
            'Reviewer no longer owns this pod attempt',
            'REVIEWER_SUPERSEDED',
            409,
          );
        return assertLaunchAgentAccount(
          route,
          config.agentAccounts[route.providerAccountId],
          deps.accounts,
        );
      };
      assertCurrent();
      await withAbort(
        deps.assertAllowed(config),
        AbortSignal.timeout(Math.max(1, attempt.deadline - Date.now())),
      );
      if (Date.now() >= attempt.deadline) throw timedOut();
      assertCurrent();
      const images = freezeReviewerImages(input.images);
      if (qualification && deps.runs.get(pod.id, id))
        configurationError(
          'Parent reviewer already reserved',
          'REVIEWER_RECONCILIATION_REQUIRED',
          409,
        );
      deps.runs.reserve(id, deps.readPod(pod.id), config, route, attempt, {
        promptSha256: createHash('sha256')
          .update(imageContextPrompt(input.prompt, images))
          .digest('hex'),
        images: reviewerImageEvidence(images),
      });
      let containerId: string | null = null;
      let expired = false;
      let dispatched = false;
      let completed = false;
      let allocationPending = false;
      let result: Awaited<ReturnType<ReviewerExecutor>> | undefined;
      let failedUsage: CodexReviewTokenUsage | undefined;
      let failureKind: string | undefined;
      let operationDiagnostic:
        | Extract<ValidationOperationDiagnostic, { reviewerRunId: string }>
        | undefined;
      let allocationAttempted = false;
      const observesCreate =
        config.execution.target === 'sandbox' && manager.supportsSandboxCreateBoundary;
      const deadline = attempt.deadline;
      const bounded = async <T>(promise: Promise<T>): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => {
                  expired = true;
                  reject(timedOut());
                },
                Math.max(1, deadline - Date.now()),
              );
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const guard = () => {
        if (expired || Date.now() >= deadline) throw timedOut();
        assertCurrent();
      };
      let watch: ReturnType<typeof setInterval> | undefined;
      try {
        const account = deps.accounts.get(route.providerAccountId);
        const catalog = PROVIDER_CATALOG.providers.find((entry) => entry.id === account.provider);
        if (!catalog)
          configurationError('Reviewer provider is unavailable', 'REVIEWER_PROVIDER_UNAVAILABLE');
        const hosts = providerRequiredHosts(account, catalog.requiredHosts);
        stage = 'provider credentials';
        const auth = await bounded(
          buildProviderAccountEnv(route.providerAccountId, deps.logger, {
            providerAccountStore: deps.accounts,
            runtime: route.runtime,
          }),
        );
        guard();
        let network: Awaited<ReturnType<DockerNetworkManager['buildNetworkConfig']>> = null;
        if (config.execution.target === 'local') {
          if (!deps.network)
            configurationError(
              'Reviewer network isolation is unavailable',
              'REVIEWER_NETWORK_UNAVAILABLE',
              503,
            );
          stage = 'network setup';
          deps.runs.beginBridge(id);
          network = await bounded(
            deps.network
              .buildNetworkConfig(
                {
                  enabled: true,
                  mode: 'restricted',
                  allowedHosts: hosts,
                  replaceDefaults: true,
                  allowPackageManagers: false,
                },
                [],
                '127.0.0.1',
                [],
                id,
                [],
                [],
                0,
                false,
              )
              .then(
                async (created) => {
                  deps.runs.settleBridge(id, 'returned');
                  if (expired) await deps.network?.removeNetworkForPod(id);
                  return created;
                },
                (error: unknown) => {
                  if (isDefinitiveBridgeRefusal(error, id)) deps.runs.settleBridge(id, 'refused');
                  throw error;
                },
              ),
          );
          if (!network)
            configurationError(
              'Reviewer network isolation is unavailable',
              'REVIEWER_NETWORK_UNAVAILABLE',
              503,
            );
        }
        guard();
        stage = 'sandbox allocation';
        const beginAllocation = () => {
          guard();
          deps.runs.beginAllocation(id);
          allocationAttempted = true;
        };
        if (!observesCreate) beginAllocation();
        allocationPending = true;
        containerId = await bounded(
          manager
            .spawn({
              ...(observesCreate && { beforeSandboxCreate: beginAllocation }),
              ...(config.execution.target === 'local' && {
                // A reviewer reservation owns one create, never a named predecessor.
                resourceIdentity: id,
                onReviewerDockerBinding: (engineId: string, created: string) =>
                  deps.runs.bindDocker(id, created, engineId),
              }),
              image,
              podId: id,
              env: {},
              ports: [],
              volumes: [],
              workingDir: '/workspace',
              exposeHostGateway: false,
              networkPolicyMode: 'restricted',
              allowedHosts: hosts,
              networkName: network?.networkName,
              firewallScript: network?.firewallScript,
              memoryBytes: config.resolvedExecution.main.memoryGb * 1024 ** 3,
              ...(config.resolvedExecution.main.cpus !== null
                ? { nanoCpus: config.resolvedExecution.main.cpus * 1e9 }
                : {}),
              onCreated(created) {
                containerId = created;
                deps.runs.attach(id, created);
              },
            })
            .then(
              async (created) => {
                allocationPending = false;
                // An observed single create is owned by finalization or, for a
                // late identity, exact-run reconciliation. A late readiness
                // reply must not delete again or overwrite its cleanup receipt.
                if (expired && !observesCreate) {
                  await manager.kill(created);
                  deps.runs.cleaned(id, false);
                }
                return created;
              },
              (error: unknown) => {
                allocationPending = false;
                throw error;
              },
            ),
        );
        guard();
        if (!containerId) throw new Error('Reviewer allocation returned no identity');
        const allocatedContainer = containerId;
        // Azure file injection creates missing parent directories as root. Prepare runtime
        // state as the same non-root user that runs the reviewer before injecting credentials.
        stage = 'runtime home setup';
        const home = await bounded(
          manager.execInContainer(
            allocatedContainer,
            [
              'sh',
              '-c',
              'umask 077; for dir do mkdir -p -- "$dir" && test -w "$dir" || exit 1; done',
              'reviewer-home',
              `${CONTAINER_HOME_DIR}/.claude`,
              `${CONTAINER_HOME_DIR}/.codex`,
            ],
            { timeout: Math.max(1, Math.min(5_000, deadline - Date.now())) },
          ),
        );
        guard();
        if (home.exitCode !== 0) throw new Error('Cannot prepare isolated reviewer runtime home');
        // No workspace, main-account home, tool-pack, MCP, registry or source credentials are copied.
        stage = 'credential injection';
        for (const file of [
          { path: '/run/autopod/agent-shim.sh', content: SYSTEM_CREDENTIAL_SHIM },
          ...auth.containerFiles,
          ...auth.secretFiles,
        ]) {
          await bounded(
            manager.writeFile(allocatedContainer, file.path, file.content, {
              mode: file.path.endsWith('agent-shim.sh') ? 0o500 : 0o600,
            }),
          );
          guard();
        }
        const reviewerContainer = allocatedContainer;
        watch = setInterval(() => {
          try {
            guard();
          } catch {
            expired = true;
            void manager.kill(reviewerContainer).catch(() => deps.runs.cleaned(id, false));
          }
        }, 1000);
        stage = 'reviewer launch';
        // The runner's own deadline must fire first: only its timeout path kills the CLI and reads
        // the staged CLI log before the sandbox is destroyed. If the outer deadline wins, the hang
        // is recorded with no evidence of what the CLI was doing.
        const remaining = deadline - Date.now();
        const diagnosticGrace = Math.min(REVIEWER_DIAGNOSTIC_GRACE_MS, Math.floor(remaining / 10));
        result = await bounded(
          runContainerReviewer({
            podId: pod.id,
            containerId,
            containerManager: manager,
            profile: {
              modelProvider: assertCurrent().adapter,
              providerCredentials: account.credentials,
            },
            model: route.model,
            reasoningEffort: route.reasoningEffort,
            prompt: input.prompt,
            images,
            timeout: Math.max(1, remaining - diagnosticGrace),
            outputContract: input.outputContract,
            env: auth.env,
            isolated: true,
            logger: deps.logger,
            beforeLaunch: async () => {
              await deps.assertAllowed(config);
              guard();
              return () => {
                guard();
                deps.runs.running(id);
                dispatched = true;
                stage = 'reviewer CLI';
              };
            },
          }),
        );
        guard();
        stage = 'credential persistence';
        await bounded(
          persistProviderAccountCredentials(
            allocatedContainer,
            manager,
            deps.accounts,
            route.providerAccountId,
            deps.logger,
            {
              maxLineage: auth.maxCredentialLineage,
              openAiLineage: auth.requiresOpenAiAuthJsonPersistence
                ? auth.openAiAuthJsonLineage
                : undefined,
              piLineage: auth.requiresPiAuthJsonPersistence ? auth.piAuthJsonLineage : undefined,
            },
          ),
        );
        guard();
        completed = true;
        return { ...result, model: route.model };
      } catch (error) {
        operationDiagnostic = {
          version: 1,
          operation: stage === 'sandbox allocation' ? 'reviewer_allocate' : 'reviewer_execution',
          podId: pod.id,
          generation: pod.lifecycleGeneration,
          reviewerRunId: id,
          stage,
          allocation: allocationAttempted ? 'attempted' : 'not_attempted_proven',
          modelDispatch: dispatched ? 'attempted' : 'not_attempted_proven',
          cause: safeValidationCause(error),
        };
        deps.runs.recordFailure(id, operationDiagnostic);
        if (
          error instanceof CodexReviewError ||
          error instanceof ContainerReviewerUnavailableError
        ) {
          failedUsage = error.tokenUsage;
          failureKind = error.kind;
        }
        deps.logger.warn(
          {
            podId: pod.id,
            runId: id,
            stage,
            dispatched,
            elapsedMs: Date.now() - startedAt,
            kind: failureKind,
            cause: operationDiagnostic.cause,
          },
          'Isolated reviewer attempt failed',
        );
        throw Object.assign(error instanceof Error ? error : new Error('Reviewer failed'), {
          operationDiagnostic,
        });
      } finally {
        if (watch) clearInterval(watch);
        deps.runs.finish(id, dispatched, completed, result?.tokenUsage ?? failedUsage, failureKind);
        let clean =
          // The observed create has exactly one guarded send. After expiry
          // it cannot start, and a pending readiness GET cannot create again.
          (!allocationPending || observesCreate === true) &&
          (!allocationAttempted || !!containerId) &&
          (config.execution.target !== 'local' || deps.runs.bridgeQuiescent(id));
        let cleanupCause: ReturnType<typeof safeValidationCause>;
        try {
          if (containerId) await manager.kill(containerId);
        } catch (error) {
          clean = false;
          cleanupCause = safeValidationCause(error);
        }
        try {
          if (config.execution.target === 'local') await deps.network?.removeNetworkForPod(id);
        } catch (error) {
          clean = false;
          cleanupCause ??= safeValidationCause(error);
        }
        deps.runs.cleaned(id, clean);
        if (!clean) {
          const message =
            'Reviewer resource cleanup is unconfirmed; inspect the exact reviewer run.';
          if (!operationDiagnostic) {
            operationDiagnostic = {
              version: 1,
              operation: 'reviewer_execution',
              podId: pod.id,
              generation: pod.lifecycleGeneration,
              reviewerRunId: id,
              stage: 'cleanup',
              allocation: allocationAttempted ? 'attempted' : 'not_attempted_proven',
              modelDispatch: dispatched ? 'attempted' : 'not_attempted_proven',
              cause: cleanupCause,
            };
            deps.runs.recordFailure(id, operationDiagnostic);
          } else if (cleanupCause) {
            operationDiagnostic = { ...operationDiagnostic, cleanupCause };
            deps.runs.recordCleanupFailure(id, operationDiagnostic);
          }
          // The custody error must take precedence, with the original operation
          // retained on the exact run above and carried to the caller.
          // biome-ignore lint/correctness/noUnsafeFinally: intentionally replace an unsafe verdict or error with a cleanup hold
          throw Object.assign(new AutopodError(message, 'REVIEWER_CLEANUP_UNCONFIRMED', 409), {
            operationDiagnostic,
          });
        }
      }
    };
  }

  /** Call only during daemon startup, before accepting launches. Never retry uncertain inference. */
  async recover(): Promise<void> {
    for (const run of this.options.runs.pending()) {
      this.options.runs.interrupt(run.id);
      this.options.runs.cleaned(run.id, await this.cleanup(run));
    }
  }
}
