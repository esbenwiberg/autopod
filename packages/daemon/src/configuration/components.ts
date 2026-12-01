import {
  type AgentRoute,
  DEFAULT_MAX_PR_FIX_ATTEMPTS,
  type EffectiveLaunchConfig,
  type JwtPayload,
  type LaunchRequest,
  launchRequestSchema,
  MAX_INPUT_BUNDLE_BYTES,
  MAX_INPUT_FILE_BYTES,
  MAX_INPUT_FILES,
  type Pod,
  PodNotFoundError,
  type ScheduledJob,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import type { Logger } from 'pino';
import type { ActionAuditRepository } from '../actions/audit-repository.js';
import { createDeploymentRunRepository } from '../actions/deployment-run-repository.js';
import {
  createDeploymentService,
  type DeploymentServiceOptions,
} from '../actions/deployment-service.js';
import type { ServiceReadTransport } from '../actions/service-read-broker.js';
import type { ConfigurationRouteDependencies } from '../api/routes/configuration.js';
import { atomicPodChange } from '../db/unit-of-work.js';
import { GitHubDiscovery } from '../github/discovery.js';
import type { GitHubMutationClient } from '../github/mutation-broker.js';
import type { GitHubDownloadClient } from '../github/read-broker.js';
import type { ImageBuilder } from '../images/image-builder.js';
import { InputBundleStore } from '../inputs/input-bundle-store.js';
import { ReferencePreviewService } from '../inputs/reference-preview-service.js';
import type { ReferenceRenderer } from '../inputs/reference-renderer.js';
import { createWatcherBindingRepository } from '../issue-watcher/watcher-binding-repository.js';
import { createPimActivationRepository } from '../pim/activation-repository.js';
import type { PimActivationProvider } from '../pim/activation-service.js';
import { createPimActivationService } from '../pim/activation-service.js';
import type { PimEligibilityService } from '../pim/eligibility-service.js';
import { createPimPodLifecycle } from '../pim/pod-lifecycle.js';
import { createPodGoalService } from '../pods/pod-goal-service.js';
import type { PodManager, PodManagerDependencies } from '../pods/pod-manager.js';
import type { PodRepository } from '../pods/pod-repository.js';
import { RecoveryForkSelectionError } from '../pods/recovery-fork-rejection.js';
import type { ProviderAccountHealthStore } from '../provider-accounts/provider-account-health.js';
import type { ProviderAccountStore } from '../provider-accounts/provider-account-store.js';
import { IsolatedReviewer, type IsolatedReviewerOptions } from '../validation/isolated-reviewer.js';
import { ReviewerBudgetRevisions } from '../validation/reviewer-budget-revisions.js';
import { ReviewerRunRepository } from '../validation/reviewer-run-repository.js';
import { assertLaunchAgentAccount, resolveLaunchAgentRoute } from './agent-route-resolution.js';
import { assertAnalysisWorkspace } from './analysis-workspace.js';
import { ExecutionCapacityUnverifiedError } from './backend-capabilities.js';
import { configurationError, createConfigurationStore } from './configuration-store.js';
import { resolveLaunchCredentialReferences } from './credential-references.js';
import type { ConfigurationCredentialStore } from './credential-store.js';
import { deriveLaunch } from './derive-launch.js';
import { createLaunchExecutionCredentials } from './execution-credentials.js';
import { admitLaunch } from './launch-admission.js';
import { resolveLaunchExecutionSettings } from './launch-execution-settings.js';
import { assertLaunchRequirements } from './launch-requirement-preflight.js';
import {
  configurationDigest,
  type LaunchResolutionServices,
  resolveLaunch,
} from './launch-resolver.js';
import { createLaunchSnapshotRepository } from './launch-snapshot.js';
import { nativeGoalCapabilities } from './native-goal-capabilities.js';
import { resolveExecution } from './resolve-execution.js';
import {
  type RetainedExecutionSelection,
  retainedContinuationLaunch,
} from './retained-continuation-launch.js';
import {
  createSavedDelegationLaunchLane,
  type SavedDelegationLaunchHost,
} from './saved-delegation-launch-lane.js';
import { createScanLaunches } from './scan-launches.js';
import { createScopedPodTools } from './scoped-pod-tools.js';
import { ConfigurationSecurityPolicyStore } from './security-policy.js';
import { createSeriesLaunches } from './series-launches.js';
import { createWatcherLaunches } from './watcher-launches.js';

export interface ConfigurationComponentsOptions {
  db: Database.Database;
  logger: Logger;
  pods: PodRepository;
  accounts: ProviderAccountStore;
  /** Passive account health (#566); launches reject a known-unhealthy primary account. */
  accountHealth?: Pick<ProviderAccountHealthStore, 'current'>;
  credentials: ConfigurationCredentialStore;
  images: Pick<ImageBuilder, 'resolveEnvironment' | 'buildEnvironmentImage'>;
  github: GitHubMutationClient & GitHubDownloadClient;
  audit: ActionAuditRepository;
  serviceReadTransport?: ServiceReadTransport;
  deployment?: Pick<
    DeploymentServiceOptions,
    'target' | 'publishedDefault' | 'archive' | 'run' | 'stop'
  >;
  pim?: { eligibility: PimEligibilityService; provider: PimActivationProvider };
  reviewer: Pick<IsolatedReviewerOptions, 'manager' | 'image' | 'network'>;
  referenceRenderer?: ReferenceRenderer;
  ports: Pick<
    LaunchResolutionServices,
    | 'referenceRevision'
    | 'skillContent'
    | 'executionCapabilities'
    | 'assertCapabilities'
    | 'resolveNativeGoalImage'
  >;
  /** Closed until the explicit migration/caller cutover is complete. */
  admissionReady(): { ready: boolean; reason?: string };
  /** Exact provider/backend/image acceptance receipts, supplied by the daemon operator only. */
  nativeGoalEvidence?: readonly unknown[];
  /** Bound after constructing PodManager, before admitting or recovering any launch. */
  podManager(): PodManager;
  parentCandidate?: {
    requireLaunch(request: LaunchRequest): void;
    assertLaunch(config: EffectiveLaunchConfig): void;
    assertNetworkHeadroom?(): Promise<void>;
  };
  savedDelegationHost?: SavedDelegationLaunchHost;
  authorizeParentLaunch?: (
    requestId: string | undefined,
    principal: Pick<JwtPayload, 'oid' | 'iss' | 'aud'> | undefined,
  ) => ((podId: string, config: EffectiveLaunchConfig) => void) | undefined;
}

/** The daemon composition shares one frozen resolver and one current operator ceiling everywhere. */
export function createConfigurationComponents(options: ConfigurationComponentsOptions) {
  const { db } = options;
  const store = createConfigurationStore(db);
  const inputBundles = new InputBundleStore(db);
  const referencePreviews = options.referenceRenderer
    ? new ReferencePreviewService(inputBundles, options.referenceRenderer)
    : undefined;
  const watchers = createWatcherBindingRepository(db);
  const snapshots = createLaunchSnapshotRepository(db, store);
  const policy = new ConfigurationSecurityPolicyStore(db);
  const executionCredentials = createLaunchExecutionCredentials(options.credentials);
  const deployments = options.deployment
    ? createDeploymentService({
        ...options.deployment,
        runs: createDeploymentRunRepository(db),
        context(podId) {
          const pod = options.pods.getOrThrow(podId);
          const config = snapshots.get(podId);
          if (pod.status !== 'running' || !config || config.digest !== pod.launchConfigDigest)
            configurationError(
              'Deployment requires the original running pod',
              'DEPLOYMENT_POD_UNAVAILABLE',
              409,
            );
          return { config, ownerId: pod.userId };
        },
        assertCurrent(config) {
          policy.assertLaunch(config);
          if (
            configurationDigest(resolveLaunchCredentialReferences(config, options.credentials)) !==
            configurationDigest(config.credentialReferences)
          )
            configurationError(
              'Deployment credential authority changed',
              'CONFIG_CREDENTIAL_CHANGED',
              403,
            );
        },
        async credentials(config) {
          return (await executionCredentials.deployment(config))?.env ?? {};
        },
        credentialRevisions(config) {
          const references = Object.values(
            config.repository?.setup.integrations.deployment?.env ?? {},
          ).flatMap((value) => ('secretId' in value ? [value.secretId] : []));
          return Object.fromEntries(
            references.map((id) => [id, options.credentials.get(id).revision]),
          );
        },
      })
    : undefined;
  const github = new GitHubDiscovery(options.github);
  const pimRepository = createPimActivationRepository(db);
  const activation = options.pim
    ? createPimActivationService(pimRepository, options.pim.eligibility, options.pim.provider)
    : undefined;
  const assertPimAllowed = (selection: Parameters<typeof policy.assertPimAllowed>[0]) =>
    policy.assertPimAllowed(selection);
  async function assertCurrent(config: EffectiveLaunchConfig, requireVerifiedHostSize = false) {
    // Check the final work contract, not only templates that happened to use resolveLaunch().
    assertLaunchRequirements(config);
    policy.assertLaunch(config);
    if (config.repository?.setup.integrations.deployment?.enabled) {
      if (!deployments)
        configurationError(
          'Deployment runner is unavailable',
          'DEPLOYMENT_ISOLATION_UNAVAILABLE',
          503,
        );
      deployments.assertAvailable(config);
    }
    if (config.repository?.setup.integrations.serviceAccess.length && !options.serviceReadTransport)
      configurationError(
        'Scoped service read transport is unavailable',
        'SERVICE_READ_UNAVAILABLE',
        503,
      );
    const checkRoute = (route: AgentRoute) => {
      for (const selected of [route, ...route.failover])
        assertLaunchAgentAccount(
          { ...selected, failover: [], maxHops: 0 },
          config.agentAccounts[selected.providerAccountId],
          options.accounts,
        );
    };
    checkRoute(config.ai.main);
    if (config.ai.reviewer.mode === 'independent') checkRoute(config.ai.reviewer.route);
    if (config.ai.advisor?.mode === 'independent') checkRoute(config.ai.advisor.route);
    const currentReferences = resolveLaunchCredentialReferences(config, options.credentials);
    if (configurationDigest(currentReferences) !== configurationDigest(config.credentialReferences))
      configurationError(
        'Service credential identity or scope changed after admission',
        'CONFIG_CREDENTIAL_CHANGED',
        403,
      );
    const capabilities = await options.ports.executionCapabilities(config.execution.target);
    const allocation = resolveExecution({
      environment: config.environment,
      execution: {
        ...config.execution,
        main: config.resolvedExecution.main,
        sidecars: config.resolvedExecution.sidecars,
      },
      requiredSidecarIds: config.requiredSidecarIds,
      trustedRepository: !!config.repository?.config.trustedSetupIds.includes(
        config.repository.setup.id,
      ),
      capabilities,
    });
    if (configurationDigest(allocation) !== configurationDigest(config.resolvedExecution))
      configurationError(
        'The backend can no longer provide the frozen allocation',
        'EXECUTION_CAPABILITIES_CHANGED',
        409,
      );
    for (const selection of config.pim) {
      if (!options.pim)
        configurationError('PIM user account is not configured', 'PIM_ACCOUNT_UNAVAILABLE', 503);
      await options.pim.eligibility.selected(selection);
    }
    assertAnalysisWorkspace(config);
    await options.ports.assertCapabilities(config);
    policy.assertLaunch(config);
    if (requireVerifiedHostSize && capabilities.hostCapacity?.state === 'unverified')
      throw new ExecutionCapacityUnverifiedError(capabilities.hostCapacity);
  }
  const resolution: LaunchResolutionServices = {
    ...options.ports,
    deploymentAvailable: !!deployments,
    assertInputBundle(ref, actorId) {
      if (!actorId)
        configurationError('Attachment owner identity is required', 'INPUT_OWNER_REQUIRED', 403);
      inputBundles.assert(ref, actorId);
    },
    readLaunch: snapshots.get,
    store,
    resolveEnvironment: (environment, target, clis) =>
      options.images.resolveEnvironment(environment, target, clis),
    githubRepositories: (rule, repository) => github.resolveRepositories(rule, repository),
    githubWorkflows: (rule) => github.resolveWorkflows(rule),
    resolveAgentRoute: async (route) => resolveLaunchAgentRoute(route, options.accounts),
    ...(options.accountHealth ? { agentAccountHealth: options.accountHealth } : {}),
    resolveCredentialReferences: async (config) =>
      resolveLaunchCredentialReferences(config, options.credentials),
    assertCapabilities: assertCurrent,
  };
  if (options.savedDelegationHost && options.parentCandidate)
    throw new Error('saved-delegation-cannot-share-signed-candidate-runtime');
  const delegation = options.savedDelegationHost
    ? createSavedDelegationLaunchLane(db, resolution, options.savedDelegationHost)
    : undefined;
  const reviewerRuns = new ReviewerRunRepository(db, (id) => {
    if (!options.pods.taskExecutions)
      configurationError('Whole-task accounting is unavailable', 'TASK_BUDGET_UNAVAILABLE', 503);
    return options.pods.taskExecutions.snapshot(id);
  });
  const reviewerBudget = new ReviewerBudgetRevisions(db, {
    readPod: (id) => options.pods.getOrThrow(id),
    readConfig: snapshots.get,
    assertSettled(podId) {
      if (!options.pods.taskExecutions || !options.pods.validationExecutions)
        configurationError(
          'Task execution accounting is unavailable',
          'TASK_BUDGET_UNAVAILABLE',
          503,
        );
      options.pods.taskExecutions.assertCanDelete(podId);
      options.pods.validationExecutions.assertTaskSettled(podId);
      const usage = options.pods.taskExecutions.snapshot(podId);
      if (usage.budgetCheck?.status === 'unavailable')
        configurationError(usage.budgetCheck.reason, 'REVIEWER_RECONCILIATION_REQUIRED', 409);
    },
  });
  const reviewer = new IsolatedReviewer({
    ...options.reviewer,
    runs: reviewerRuns,
    accounts: options.accounts,
    logger: options.logger,
    readPod: (id) => options.pods.getOrThrow(id),
    assertAllowed: assertCurrent,
    referenceInputs: async (pod, config, signal) => {
      const ref = config.work.inputBundle;
      if (!ref) return { context: '', images: [] };
      const previews = referencePreviews
        ? await referencePreviews.forReview(ref, pod.userId, signal)
        : [];
      return inputBundles.reviewInputs(ref, pod.userId, previews);
    },
  });
  const scopedTools = createScopedPodTools({
    db,
    deployments,
    snapshots,
    pods: options.pods,
    github: options.github,
    audit: options.audit,
    serviceReads: options.serviceReadTransport
      ? {
          transport: options.serviceReadTransport,
          assertAllowed: (config) => policy.assertLaunch(config),
        }
      : undefined,
    githubCeiling: async (config) => policy.githubCeiling(config),
    assertPimAllowed,
    pim:
      options.pim && activation ? { eligibility: options.pim.eligibility, activation } : undefined,
  });
  const goals = createPodGoalService({
    db,
    pods: options.pods,
    recovery: { readConfig: snapshots.get, manager: options.reviewer.manager },
    evidence: options.nativeGoalEvidence ?? [],
    assertAllowed: assertCurrent,
    assertCurrent(config) {
      policy.assertLaunch(config);
      for (const route of [config.ai.main, ...config.ai.main.failover])
        assertLaunchAgentAccount(
          { ...route, failover: [], maxHops: 0 },
          config.agentAccounts[route.providerAccountId],
          options.accounts,
        );
    },
    publish(goal) {
      options.logger.info(
        { podId: goal.podId, state: goal.state, tokens: goal.observedTokens },
        'Native Goal state observed',
      );
    },
  });
  const launchConfiguration: NonNullable<PodManagerDependencies['launchConfiguration']> = {
    assertRecoveryAdmissionReady() {
      const ready = options.admissionReady();
      if (!ready.ready)
        throw new RecoveryForkSelectionError(
          ready.reason ?? 'Configuration cutover is incomplete',
          'CONFIG_CUTOVER_REQUIRED',
        );
    },
    availableRecoveryProfiles: () =>
      store.list('profile').map((p) => ({ id: p.id, label: p.name })),
    async admitRecoveryFork(operationId, createPod, initializePod) {
      const operation = options.pods.recoveryForks?.get(operationId);
      if (!operation)
        configurationError('Recovery operation unavailable', 'CONFIG_SOURCE_MISSING', 409);
      launchConfiguration.assertRecoveryAdmissionReady!();
      await assertCurrent(operation.binding.execution);
      return atomicPodChange(options.pods, () => {
        launchConfiguration.assertRecoveryAdmissionReady!();
        return snapshots.admitRecoveryFork(operationId, createPod, initializePod);
      });
    },
    goals,
    read: snapshots.get,
    executionSettings: (config) =>
      resolveLaunchExecutionSettings(config, { image: config.resolvedEnvironment.pinnedBase }),
    assertCurrentCapabilities: assertCurrent,
    // Provisioning gate (#665): new containers need a live or recently reported Docker
    // host size. Unverified is transient, so the caller keeps the pod queued.
    assertExecutionCapacity: (config) => assertCurrent(config, true),
    async previewRetainedExecution(podId, profileId, previewOptions) {
      const parent = snapshots.get(podId);
      if (!parent?.repository)
        configurationError('Original task launch unavailable', 'CONFIG_SOURCE_MISSING', 409);
      const template = await resolveLaunch(
        {
          repositoryId: parent.repository.id,
          repositorySetupId: parent.repository.setup.id,
          profileId,
          task: parent.task,
        },
        // Only software/resources are taken from this template; the original AI routes stay
        // frozen, so the template profile's account health is not an admission input.
        previewOptions?.readOnly
          ? {
              ...resolution,
              agentAccountHealth: undefined,
              resolveEnvironment: (environment, target, clis) =>
                options.images.resolveEnvironment(environment, target, clis, { allowPull: false }),
            }
          : { ...resolution, agentAccountHealth: undefined },
      );
      if (
        template.requiredSidecarIds.length ||
        Object.keys(template.resolvedExecution.sidecars).length
      )
        configurationError(
          'Replacement sidecars are not supported',
          'CONTINUATION_EXECUTION_INVALID',
          409,
        );
      const selection: RetainedExecutionSelection = {
        profileId,
        parentDigest: parent.digest,
        environment: template.environment,
        resolvedEnvironment: template.resolvedEnvironment,
        target: template.execution.target,
        main: template.resolvedExecution.main,
        resolvedExecution: template.resolvedExecution,
        digest: '',
      };
      const config = retainedContinuationLaunch(parent, podId, selection);
      await assertCurrent(config);
      return { ...selection, digest: config.digest };
    },
    async beginGoalRework(podId, task, apply) {
      const owner = options.pods.getOrThrow(podId);
      const parent = snapshots.get(podId);
      if (!parent) configurationError('Goal launch is unavailable', 'CONFIG_SOURCE_MISSING', 409);
      const config = deriveLaunch(parent, {
        source: { podId, digest: parent.digest, kind: 'goal-rework' },
        task,
      });
      await assertCurrent(config);
      atomicPodChange(options.pods, () =>
        snapshots.activateGoalRework({
          config,
          expectedGeneration: owner.lifecycleGeneration,
          apply: () => apply(config),
        }),
      );
    },
    async prepareWorker(input, apply) {
      const owner = options.pods.getOrThrow(input.source.podId);
      const parent = snapshots.get(owner.id);
      if (!parent)
        configurationError('Workspace launch is unavailable', 'CONFIG_SOURCE_MISSING', 409);
      const config = deriveLaunch(parent, input);
      await assertCurrent(config);
      atomicPodChange(options.pods, () =>
        snapshots.prepareWorker({
          config,
          expectedGeneration: owner.lifecycleGeneration,
          apply: () => apply(config),
        }),
      );
    },
    async activateWorker(podId, generation, apply) {
      const config = snapshots.getPendingWorker(podId);
      if (!config) return false;
      await assertCurrent(config);
      return atomicPodChange(options.pods, () =>
        snapshots.activateWorker(podId, generation, apply),
      );
    },
    async admitDerived(input, createPod) {
      const owner = options.pods.getOrThrow(input.source.podId);
      const isFix = input.source.kind === 'fix';
      const ordinal = input.fixAttempt === undefined ? 1 : input.fixAttempt;
      if (
        (input.fixAttempt !== undefined && !isFix) ||
        !Number.isSafeInteger(ordinal) ||
        ordinal < 1 ||
        (isFix && ordinal > (owner.maxPrFixAttempts ?? DEFAULT_MAX_PR_FIX_ATTEMPTS))
      )
        configurationError('Invalid PR fix admission ordinal', 'CONFIG_DERIVATION_INVALID');
      if (
        isFix &&
        (owner.linkedPodId ||
          ['failed', 'complete', 'killed'].includes(owner.status) ||
          input.work?.linkedPodId !== owner.id)
      )
        configurationError('PR fix must belong to its root parent', 'CONFIG_SOURCE_CHANGED', 409);
      const parent = snapshots.get(input.source.podId);
      if (!parent)
        configurationError('Derived launch source is unavailable', 'CONFIG_SOURCE_MISSING', 409);
      const config = deriveLaunch(parent, input);
      await assertCurrent(config);
      // Preserve the original request key for attempt one, including legacy receipts.
      const { fixAttempt: _, ...legacyInput } = input;
      const requestId = `derived-${configurationDigest(ordinal === 1 ? legacyInput : input)}`;
      const requestDigest = configurationDigest({ source: input.source, config: config.digest });
      return atomicPodChange(options.pods, () => {
        const current = options.pods.getOrThrow(owner.id);
        if (
          owner.lifecycleGeneration !== current.lifecycleGeneration ||
          owner.status !== current.status ||
          current.launchConfigDigest !== parent.digest ||
          (isFix &&
            (owner.maxPrFixAttempts !== current.maxPrFixAttempts ||
              current.linkedPodId ||
              owner.branch !== current.branch ||
              owner.baseBranch !== current.baseBranch ||
              owner.prUrl !== current.prUrl ||
              owner.userId !== current.userId ||
              owner.model !== current.model ||
              owner.runtime !== current.runtime ||
              owner.executionTarget !== current.executionTarget ||
              owner.providerAccountIdSnapshot !== current.providerAccountIdSnapshot ||
              owner.providerIdSnapshot !== current.providerIdSnapshot))
        )
          configurationError(
            'Derived launch parent changed during preflight',
            'CONFIG_SOURCE_CHANGED',
            409,
          );
        const previous = snapshots.findRequest(requestId, requestDigest);
        if (previous) {
          let child: Pod;
          try {
            child = options.pods.getOrThrow(previous);
          } catch (error) {
            if (!(error instanceof PodNotFoundError)) throw error;
            configurationError(
              'The previously admitted child was deleted; its admission is retained in history',
              'CONFIG_ADMISSION_POD_DELETED',
              409,
            );
          }
          if (
            child.launchConfigDigest !== config.digest ||
            (isFix &&
              (current.fixPodId !== previous ||
                current.prFixAttempts !== ordinal ||
                child.linkedPodId !== current.id))
          )
            configurationError('Admitted child ownership changed', 'CONFIG_SOURCE_CHANGED', 409);
          return previous;
        }
        if (isFix) {
          if (
            owner.prFixAttempts !== current.prFixAttempts ||
            owner.fixPodId !== current.fixPodId ||
            ordinal !== (current.prFixAttempts ?? 0) + 1
          )
            configurationError(
              'PR fix attempt changed during preflight',
              'CONFIG_SOURCE_CHANGED',
              409,
            );
          if (
            db
              .prepare(`SELECT 1 FROM pods p JOIN pod_launch_snapshots s ON s.pod_id=p.id
                WHERE p.linked_pod_id=? AND json_extract(s.payload,'$.derivation.kind')='fix'
                LIMIT 1`)
              .get(current.id)
          )
            configurationError(
              'An admitted PR fix child still exists for this parent',
              'CONFIG_SOURCE_CHANGED',
              409,
            );
          if (current.fixPodId) {
            try {
              options.pods.getOrThrow(current.fixPodId);
              configurationError(
                'A canonical PR fix child already exists',
                'CONFIG_SOURCE_CHANGED',
                409,
              );
            } catch (error) {
              if (!(error instanceof PodNotFoundError)) throw error;
            }
          }
        }
        return snapshots.admit({
          config,
          requestId,
          requestDigest,
          createPod: () => {
            const id = createPod(config);
            if (isFix) options.pods.update(owner.id, { fixPodId: id, prFixAttempts: ordinal });
            return id;
          },
        }).podId;
      });
    },
    async prepareEnvironment(config) {
      await assertCurrent(config);
      if (config.intent === 'goal' && config.nativeGoalImage) return config.nativeGoalImage;
      const built = await options.images.buildEnvironmentImage(
        { environment: config.environment, ...config.resolvedEnvironment },
        { publish: config.execution.target === 'sandbox' },
      );
      await assertCurrent(config);
      return built.tag;
    },
    credentials: createLaunchExecutionCredentials(options.credentials),
    pim: activation
      ? createPimPodLifecycle({
          readPod: (id) => options.pods.getOrThrow(id),
          readSnapshot: snapshots.get,
          assertAllowed: assertPimAllowed,
          activation,
          repository: pimRepository,
        })
      : undefined,
    reviewer,
  };
  const routes: ConfigurationRouteDependencies = {
    inputBundles,
    referencePreviews,
    // The ledger closure does not depend on `this`; absence keeps the route a 503.
    dispatchPreview: options.pods.dispatchPreflight?.preview,
    reviewerBudget,
    reviewerRuns: {
      list: (podId) => reviewerRuns.list(podId),
      reconcile: (podId, runId, actorId, note, usage) =>
        reviewer.reconcile(podId, runId, actorId, note, usage),
    },
    deployments,
    series: createSeriesLaunches({
      db,
      resolution,
      snapshots,
      ready: () => options.admissionReady().ready && !policy.get().payload.suspended,
      read: (id) => options.pods.getForHistory?.(id) ?? options.pods.getOrThrow(id),
      create(config, owner) {
        const manager = options.podManager();
        if (!manager.createResolvedSession)
          configurationError(
            'Composable execution is unavailable',
            'CONFIG_EXECUTION_UNAVAILABLE',
            503,
          );
        return manager.createResolvedSession(config, owner);
      },
    }),
    watchers,
    async raiseBudget(podId, tokenBudget, expectedBudget, actorId) {
      const ledger = options.pods.taskExecutions;
      if (!ledger)
        configurationError('Task accounting unavailable', 'TASK_IDENTITY_UNAVAILABLE', 503);
      const summary = ledger.raiseBudget(podId, tokenBudget, expectedBudget, actorId);
      const members = db
        .prepare('SELECT pod_id AS podId FROM retained_task_executions WHERE task_id=?')
        .all(summary.taskId) as { podId: string }[];
      for (const member of members) await goals.refreshBudget(member.podId);
      return ledger.snapshot(podId);
    },
    goals: {
      get: goals.get,
      async control(podId, intent, revision) {
        const goal = goals.get(podId);
        if (!goal || goal.revision !== revision)
          configurationError('Goal changed before control', 'GOAL_CHANGED', 409);
        const manager = options.podManager();
        if (intent === 'pause') await manager.pauseSession(podId);
        else await manager.killSession(podId);
        const current = goals.get(podId);
        if (!current) configurationError('Pod Goal is unavailable', 'GOAL_NOT_FOUND', 404);
        return current;
      },
      resume: (podId, revision) => {
        const manager = options.podManager();
        if (!manager.resumeNativeGoal)
          configurationError('Native Goal resume is unavailable', 'GOAL_UNAVAILABLE', 503);
        return manager.resumeNativeGoal(podId, revision);
      },
    },
    db,
    resolution,
    ...(delegation && { listDelegationPolicies: delegation.list }),
    ...((delegation || options.parentCandidate?.assertNetworkHeadroom) && {
      async previewLaunch(raw: unknown, principal: JwtPayload) {
        const request = launchRequestSchema.parse(raw);
        if (request.delegation && delegation) return delegation.preview(request, principal);
        const candidate = options.parentCandidate;
        if (candidate && request.requireParentEnrollment) {
          candidate.requireLaunch(request);
          if (!options.authorizeParentLaunch?.(request.requestId, principal))
            configurationError(
              'Enrolled parent operator required',
              'PARENT_OPERATOR_REQUIRED',
              403,
            );
        }
        const config = await resolveLaunch(request, resolution, principal.oid);
        if (candidate && request.requireParentEnrollment) {
          candidate.assertLaunch(config);
          await candidate.assertNetworkHeadroom?.();
        }
        return config;
      },
    }),
    credentials: options.credentials,
    githubDiscovery: github,
    securityPolicy: policy,
    capabilities: async () => {
      const ready = options.admissionReady();
      const suspended = policy.get().payload.suspended;
      const execution = await Promise.all(
        (['local', 'sandbox'] as const).map(options.ports.executionCapabilities),
      );
      return {
        schemaVersion: 1,
        ...(delegation && {
          savedDelegation: { available: ready.ready && !suspended && delegation.available() },
        }),
        inputBundles: {
          available: true,
          maxFiles: MAX_INPUT_FILES,
          maxFileBytes: MAX_INPUT_FILE_BYTES,
          maxBundleBytes: MAX_INPUT_BUNDLE_BYTES,
          visualReview: { available: true, automatic: false, requiresAdvisoryBrowserQa: true },
          isolatedImageReview: { maxImages: 8, maxBytes: 8 * 1024 * 1024 },
          htmlRendering: {
            configured: !!referencePreviews,
            available: referencePreviews ? await referencePreviews.available() : false,
            viewport: { width: 1280, height: 900 },
            network: 'none',
          },
        },
        launchAvailable: ready.ready && !suspended,
        launchUnavailableReason: suspended
          ? 'Execution is suspended by the operator'
          : ready.reason,
        execution,
        nativeGoals: nativeGoalCapabilities(
          options.accounts.list(),
          options.nativeGoalEvidence ?? [],
          options.reviewer.manager,
          (target) => execution.some((item) => item.target === target && item.available),
        ),
        deployment: { available: !!deployments, source: 'published-default', backend: 'local' },
      };
    },
    async admit(request, identity) {
      const ready = options.admissionReady();
      if (!ready.ready)
        configurationError(
          ready.reason ?? 'Configuration cutover is incomplete',
          'CONFIG_CUTOVER_REQUIRED',
          409,
        );
      const manager = options.podManager();
      if (!manager.createResolvedSession)
        configurationError(
          'Composable pod execution is unavailable',
          'CONFIG_EXECUTION_UNAVAILABLE',
          503,
        );
      const createSession = manager.createResolvedSession.bind(manager);
      const prepareSession = manager.prepareResolvedSession?.bind(manager);
      const parsed = launchRequestSchema.parse(request);
      if (parsed.delegation && delegation) {
        const admitted = await delegation.admit(
          parsed,
          identity.principal,
          identity.userId,
          (config) => {
            if (!options.admissionReady().ready)
              configurationError(
                'Configuration cutover is incomplete',
                'CONFIG_CUTOVER_REQUIRED',
                409,
              );
            policy.assertLaunch(config);
            return createSession(
              config,
              identity.userId,
              { name: identity.name, email: identity.email },
              identity.actor,
            ).id;
          },
        );
        return options.pods.getOrThrow(admitted.podId);
      }
      const admitted = await admitLaunch({
        request,
        actorId: identity.userId,
        authorize: (requestId) => options.authorizeParentLaunch?.(requestId, identity.principal),
        assertRequest: options.parentCandidate?.requireLaunch,
        assertResolved:
          options.parentCandidate &&
          (async (config) => {
            options.parentCandidate?.assertLaunch(config);
            await options.parentCandidate?.assertNetworkHeadroom?.();
          }),
        services: resolution,
        snapshots,
        ...(prepareSession
          ? {
              preparePod: async (config: EffectiveLaunchConfig) => {
                const create = await prepareSession(
                  config,
                  identity.userId,
                  { name: identity.name, email: identity.email },
                  identity.actor,
                );
                return () => create().id;
              },
            }
          : {}),
        createPod: (config) =>
          createSession(
            config,
            identity.userId,
            { name: identity.name, email: identity.email },
            identity.actor,
          ).id,
      });
      return options.pods.getOrThrow(admitted.podId);
    },
  };
  return {
    scanLaunches: createScanLaunches({
      db,
      resolution,
      snapshots,
      pods: options.pods,
      ready: () => options.admissionReady().ready && !policy.get().payload.suspended,
      create(config, ownerUserId) {
        const manager = options.podManager();
        if (!manager.createResolvedSession)
          configurationError(
            'Composable execution unavailable',
            'CONFIG_EXECUTION_UNAVAILABLE',
            503,
          );
        return manager.createResolvedSession(config, ownerUserId, undefined, {
          type: 'human',
          userId: ownerUserId,
        });
      },
    }),
    watcherLaunches: createWatcherLaunches({
      bindings: watchers,
      store,
      snapshots,
      pods: options.pods,
      resolution,
      ready: () => options.admissionReady().ready && !policy.get().payload.suspended,
      create(config, ownerUserId) {
        const manager = options.podManager();
        if (!manager.createResolvedSession)
          configurationError(
            'Composable execution is unavailable',
            'CONFIG_EXECUTION_UNAVAILABLE',
            503,
          );
        return manager.createResolvedSession(config, ownerUserId);
      },
    }),
    store,
    snapshots,
    parentReviewer: reviewer,
    policy,
    resolution,
    routes,
    launchConfiguration,
    scopedTools,
    async launchScheduled(job: ScheduledJob, task: string, runKey: string) {
      if (!job.launch || !job.ownerUserId || job.scan)
        configurationError(
          'Scheduled launch binding is incomplete',
          'SCHEDULE_CONVERSION_REQUIRED',
          409,
        );
      const ready = options.admissionReady();
      if (!ready.ready)
        configurationError(
          ready.reason ?? 'Configuration cutover is incomplete',
          'CONFIG_CUTOVER_REQUIRED',
          409,
        );
      const manager = options.podManager();
      if (!manager.createResolvedSession)
        configurationError(
          'Composable execution is unavailable',
          'CONFIG_EXECUTION_UNAVAILABLE',
          503,
        );
      const create = manager.createResolvedSession.bind(manager);
      const ownerUserId = job.ownerUserId;
      const admitted = await admitLaunch({
        request: {
          ...job.launch,
          task,
          requestId: `schedule-${configurationDigest({ jobId: job.id, runKey })}`,
        },
        actorId: job.ownerUserId,
        origin: { kind: 'schedule', jobId: job.id, runKey },
        services: resolution,
        snapshots,
        createPod: (config) => {
          const current = db
            .prepare('SELECT launch_selection,owner_user_id,enabled FROM scheduled_jobs WHERE id=?')
            .get(job.id) as
            | { launch_selection: string | null; owner_user_id: string | null; enabled: number }
            | undefined;
          if (
            !current?.launch_selection ||
            current.owner_user_id !== ownerUserId ||
            configurationDigest(JSON.parse(current.launch_selection)) !==
              configurationDigest(job.launch) ||
            (!current.enabled && runKey.startsWith('scheduled:'))
          )
            configurationError(
              'Schedule changed during launch resolution',
              'SCHEDULE_CHANGED',
              409,
            );
          return create(config, ownerUserId).id;
        },
      });
      return options.pods.getOrThrow(admitted.podId);
    },
    async recover() {
      scopedTools.recoverInterrupted();
      createDeploymentRunRepository(db).recoverInterrupted();
      await deployments?.recover();
      pimRepository.recoverInterrupted();
      await reviewer.recover();
      const interruptedGoals = db
        .prepare(`SELECT g.pod_id FROM pod_goals g WHERE g.execution_stopped=0 OR EXISTS(
          SELECT 1 FROM task_agent_runs r WHERE r.id=g.attempt_id AND r.pod_id=g.pod_id
          AND r.generation=g.generation AND r.ended_at IS NULL)`)
        .all() as { pod_id: string }[];
      for (const { pod_id: podId } of interruptedGoals) {
        try {
          await goals.recover(podId);
        } catch {
          options.logger.warn(
            { podId },
            'Native Goal recovery remains unconfirmed; continuation is blocked',
          );
        }
      }
    },
  };
}
