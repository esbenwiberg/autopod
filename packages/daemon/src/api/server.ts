import type { PendingRequests, PodBridge } from '@autopod/escalation-mcp';
import type { ExecutionTarget } from '@autopod/shared';
import websocket from '@fastify/websocket';
import type Database from 'better-sqlite3';
import type Dockerode from 'dockerode';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import pino from 'pino';
import { build as buildPrettyStream } from 'pino-pretty';
import type { ActionRegistry } from '../actions/action-registry.js';
import type { ActionAuditRepository } from '../actions/audit-repository.js';
import type { PodTokenIssuer } from '../crypto/pod-tokens.js';
import type { DbBackupManager } from '../db/backup.js';
import type { DaemonGitHubAuth } from '../github/daemon-github-auth.js';
import type { ImageBuilder } from '../images/index.js';
import type { AuthModule } from '../interfaces/index.js';
import type { WorktreeManager } from '../interfaces/worktree-manager.js';
import type { IssueWatcherRepository } from '../issue-watcher/issue-watcher-repository.js';
import type { ManagedComponentsConfig, managedComponents } from '../managed/bootstrap.js';
import {
  type ManagedUserBinding,
  registerManagedUserComponentRoutes,
  registerManagedUserRoutes,
} from '../managed/user-auth.js';
import type { NamedRunnerRegistry } from '../named-runners/registry.js';
import { type OperatorRunsConfig, registerOperatorRuns } from '../orchestration/operator-runs.js';
import { createDeliveryDisposition } from '../pods/delivery-disposition.js';
import type {
  ContainerManagerFactory,
  EscalationRepository,
  EventBus,
  EventRepository,
  MemoryCandidateRepository,
  MemoryExtractionAttemptRepository,
  MemoryRepository,
  MemoryUsageRepository,
  PendingOverrideRepository,
  PodManager,
  PodQueue,
  PodRepository,
  QualityScoreRepository,
} from '../pods/index.js';
import {
  assertRetainedCleanupAvailable,
  assertRetainedCleanupResourceAvailable,
} from '../pods/retained-cleanup-repository.js';
import type { ScreenshotStore } from '../pods/screenshot-store.js';
import type { TokenTelemetryRepair } from '../pods/token-telemetry-repair.js';
import type { UnmeasuredUsageAcceptance } from '../pods/unmeasured-usage-acceptance.js';
import type { ValidationRepository } from '../pods/validation-repository.js';
import type { PodsitterRepository } from '../podsitter/podsitter-repository.js';
import type { PodsitterService } from '../podsitter/podsitter-service.js';
import type { ProfileStore } from '../profiles/index.js';
import type { ProviderAccountStore } from '../provider-accounts/index.js';
import type { ProviderAccountHealthStore } from '../provider-accounts/provider-account-health.js';
import type { AzureDevOpsAuth } from '../providers/azure-devops-auth.js';
import type { SafetyEventsRepository } from '../safety/safety-events-repository.js';
import type { ScanOperatorService } from '../scheduled-jobs/scan-operator-service.js';
import type { ScheduledJobManager } from '../scheduled-jobs/scheduled-job-manager.js';
import { errorHandler } from './error-handler.js';
import { mcpHandler } from './mcp-handler.js';
import { mcpProxyHandler } from './mcp-proxy-handler.js';
import { authenticateOperatorRequest, authPlugin } from './plugins/auth.js';
import { corsPlugin } from './plugins/cors.js';
import { mobileStaticPlugin } from './plugins/mobile-static.js';
import { rateLimitPlugin } from './plugins/rate-limit.js';
import { requestLoggerPlugin } from './plugins/request-logger.js';
import { actionRoutes } from './routes/actions.js';
import { cliAuthBrokerRoutes } from './routes/cli-auth-broker.js';
import {
  type ConfigurationRouteDependencies,
  configurationRoutes,
} from './routes/configuration.js';
import { deliveryDispositionRoutes } from './routes/delivery-disposition.js';
import { diffRoutes } from './routes/diff.js';
import { fileRecoveryRoutes } from './routes/file-recovery.js';
import { filesRoutes } from './routes/files.js';
import { type HealthDeps, healthRoutes } from './routes/health.js';
import { historyRoutes } from './routes/history.js';
import { inputBundleRoutes } from './routes/input-bundles.js';
import { issueWatcherRoutes } from './routes/issue-watcher.js';
import { memoryRoutes } from './routes/memory.js';
import { memoryWorkspaceRoutes } from './routes/memory-workspace.js';
import { modelProviderRoutes } from './routes/model-providers.js';
import { type PimRouteDependencies, pimRoutes } from './routes/pim.js';
import { podRoutes } from './routes/pods.js';
import { podsitterRoutes } from './routes/podsitter.js';
import { profileRoutes } from './routes/profiles.js';
import { providerAccountRoutes } from './routes/provider-accounts.js';
import { recoverableWorkRoutes } from './routes/recoverable-work.js';
import { retainedNetworkRoutes } from './routes/retained-networks.js';
import { runtimeInventoryRoutes } from './routes/runtime-inventory.js';
import { scanReportRoutes } from './routes/scan-reports.js';
import { scheduledJobRoutes } from './routes/scheduled-jobs.js';
import { screenshotRoutes } from './routes/screenshots.js';
import { seriesRoutes } from './routes/series.js';
import { skillRoutes } from './routes/skills.js';
import { terminalRoutes } from './routes/terminal.js';
import { tokenTelemetryRoutes } from './routes/token-telemetry.js';
import { unmeasuredUsageRoutes } from './routes/unmeasured-usage.js';
import { websocketHandler } from './websocket.js';
import './types.js';

export interface ServerDependencies {
  authModule: AuthModule;
  runtimeInventory?: () => Promise<import('@autopod/shared').RuntimeInventoryReportV1>;
  /** Deliberately absent unless a qualified per-human repository/export policy is composed. */
  recoverableWork?: import('../pods/recoverable-work.js').RecoverableWork;
  namedRunners?: {
    registry: Pick<NamedRunnerRegistry, 'inventory'>;
    privateListener: { start(): Promise<void>; close(): Promise<void> };
  };
  operatorRuns?: OperatorRunsConfig;
  parentManaged?: Pick<
    import('../orchestration/parent-managed-launch.js').ParentManagedLaunch,
    'registerFamily' | 'withIngress'
  >;
  /** Absent by default; adding routes never enables starts implicitly. */
  managed?:
    | { config: ManagedComponentsConfig; bindings: readonly ManagedUserBinding[] }
    | {
        components: ReturnType<typeof managedComponents>;
        config: Pick<ManagedComponentsConfig, 'db' | 'store'>;
        bindings: readonly ManagedUserBinding[];
      };
  podManager: PodManager;
  profileStore: ProfileStore;
  /** Internal opt-in during cutover; absent in the deployed composition until acceptance. */
  configuration?: ConfigurationRouteDependencies;
  pim?: PimRouteDependencies;
  providerAccountStore?: ProviderAccountStore;
  providerAccountHealth?: ProviderAccountHealthStore;
  podsitterRepository?: PodsitterRepository;
  podsitterService?: PodsitterService;
  systemDecisionExecutionTarget?: ExecutionTarget;
  systemDecisionHostedImage?: string;
  worktreeManager?: WorktreeManager;
  eventBus: EventBus;
  eventRepo: EventRepository;
  podRepo?: PodRepository;
  escalationRepo?: EscalationRepository;
  qualityScoreRepo?: QualityScoreRepository;
  validationRepo?: ValidationRepository;
  podBridge: PodBridge;
  pendingRequestsByPod: Map<string, PendingRequests>;
  containerManagerFactory?: ContainerManagerFactory;
  docker?: Dockerode;
  db?: Database.Database;
  podQueue?: PodQueue;
  maxConcurrency?: number;
  imageBuilder?: ImageBuilder;
  githubAuth?: DaemonGitHubAuth;
  azureDevOpsAuth?: AzureDevOpsAuth;
  actionRegistry?: ActionRegistry;
  actionAuditRepo?: ActionAuditRepository;
  sessionTokenIssuer?: PodTokenIssuer;
  memoryRepo?: MemoryRepository;
  memoryCandidateRepo?: MemoryCandidateRepository;
  memoryExtractionAttemptRepo?: MemoryExtractionAttemptRepository;
  memoryUsageRepo?: MemoryUsageRepository;
  pendingOverrideRepo?: PendingOverrideRepository;
  scheduledJobManager?: ScheduledJobManager;
  scanOperatorService?: ScanOperatorService;
  safetyEventsRepo?: SafetyEventsRepository;
  issueWatcherRepo?: IssueWatcherRepository;
  screenshotStore?: ScreenshotStore;
  tokenTelemetryRepair?: TokenTelemetryRepair;
  unmeasuredUsageAcceptance?: UnmeasuredUsageAcceptance;
  logLevel?: string;
  prettyLog?: boolean;
  onShutdown?: () => void;
  modelManager?: import('../security/model-manager.js').ModelManager;
  securityMlEnabled?: boolean;
  backupManager?: DbBackupManager;
  processHealth?: HealthDeps['processHealth'];
  hostedRestartObserver?: HealthDeps['hostedRestartObserver'];
}

export async function createServer(deps: ServerDependencies): Promise<FastifyInstance> {
  // Fail closed in production: MCP escalation and proxy endpoints rely on the
  // pod-token issuer to isolate pods from one another. Missing it would
  // silently downgrade to user-token-only auth, which a containerised agent
  // cannot present — effectively locking itself out or (worse) opening the
  // door if a future refactor adds `auth: false`.
  if (process.env.NODE_ENV === 'production' && !deps.sessionTokenIssuer) {
    throw new Error(
      'sessionTokenIssuer is required in production — refusing to start server without it',
    );
  }

  // Use pino-pretty as a direct stream (not a transport) to avoid worker-thread crashes
  const fastifyLogger = deps.prettyLog
    ? pino({ level: deps.logLevel ?? 'info' }, buildPrettyStream({ colorize: true }))
    : { level: deps.logLevel ?? 'info' };

  const app = Fastify({
    disableRequestLogging: true,
    ...(deps.prettyLog
      ? { loggerInstance: fastifyLogger as import('pino').Logger }
      : { logger: fastifyLogger }),
  });

  // Error handler
  app.setErrorHandler(errorHandler);

  // Plugins
  await corsPlugin(app);
  await rateLimitPlugin(app);
  authPlugin(app, deps.authModule, deps.sessionTokenIssuer);
  requestLoggerPlugin(app);
  if (deps.runtimeInventory) runtimeInventoryRoutes(app, deps.runtimeInventory);
  const namedRunners = deps.namedRunners;
  if (namedRunners) {
    app.addHook('onReady', () => namedRunners.privateListener.start());
    app.addHook('preClose', () => namedRunners.privateListener.close());
    app.get('/named-runners', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (request.user?.operatorPrincipal !== 'delegated-user' || !request.user.roles.length) {
        return reply.code(403).send({ error: 'Request denied' });
      }
      return namedRunners.registry.inventory();
    });
  }
  const inputBundles = deps.configuration?.inputBundles;
  if (inputBundles)
    await app.register(async (scope) =>
      inputBundleRoutes(scope, inputBundles, deps.configuration?.referencePreviews, (request) =>
        authenticateOperatorRequest(request, deps.authModule),
      ),
    );
  const operatorRuns = deps.operatorRuns;
  if (operatorRuns)
    await app.register(async (scope) => {
      registerOperatorRuns(scope, operatorRuns, deps.authModule);
    });
  const managed = deps.managed;
  if (managed) {
    await app.register(async (managedApp) => {
      if ('components' in managed) {
        registerManagedUserComponentRoutes(
          managedApp,
          managed.components,
          managed.config,
          deps.authModule,
          managed.bindings,
        );
      } else {
        registerManagedUserRoutes(managedApp, managed.config, deps.authModule, managed.bindings);
      }
    });
  }

  // WebSocket support
  await app.register(websocket);

  // Routes
  healthRoutes(app, {
    onShutdown: deps.onShutdown,
    docker: deps.docker,
    db: deps.db,
    podQueue: deps.podQueue,
    maxConcurrency: deps.maxConcurrency,
    modelManager: deps.modelManager,
    securityMlEnabled: deps.securityMlEnabled,
    backupManager: deps.backupManager,
    processHealth: deps.processHealth,
    hostedRestartObserver: deps.hostedRestartObserver,
  });
  cliAuthBrokerRoutes(app);
  const disposition =
    deps.db && deps.podRepo ? createDeliveryDisposition(deps.db, deps.podRepo) : undefined;
  if (disposition) deliveryDispositionRoutes(app, disposition);
  recoverableWorkRoutes(app, deps.recoverableWork, disposition);
  podRoutes(
    app,
    deps.podManager,
    deps.eventRepo,
    deps.pendingOverrideRepo,
    deps.podRepo,
    deps.escalationRepo,
    deps.qualityScoreRepo,
    deps.validationRepo,
    deps.db,
    deps.safetyEventsRepo,
    deps.actionAuditRepo,
    deps.configuration,
  );
  if (deps.worktreeManager) {
    seriesRoutes(app, deps.podManager, deps.profileStore, deps.worktreeManager, deps.configuration);
  } else {
    // Preview-branch endpoint is unavailable without a WorktreeManager (e.g.
    // in tests that don't exercise it). Existing series endpoints still work.
    seriesRoutes(
      app,
      deps.podManager,
      deps.profileStore,
      {
        readBranchFolder: async () => {
          throw new Error('WorktreeManager not configured — preview-branch unavailable');
        },
      } as unknown as WorktreeManager,
      deps.configuration,
    );
  }
  historyRoutes(app, deps.podManager, Boolean(deps.configuration));
  if (deps.tokenTelemetryRepair) {
    tokenTelemetryRoutes(app, deps.tokenTelemetryRepair);
  }
  if (deps.unmeasuredUsageAcceptance) {
    unmeasuredUsageRoutes(app, deps.unmeasuredUsageAcceptance);
  }
  memoryWorkspaceRoutes(app, deps.podManager, Boolean(deps.configuration));
  modelProviderRoutes(app);
  if (deps.configuration) {
    configurationRoutes(app, deps.configuration);
    if (deps.pim) pimRoutes(app, deps.pim);
  } else {
    profileRoutes(
      app,
      deps.profileStore,
      (profileName) => deps.podManager.refreshNetworkPolicy(profileName),
      deps.imageBuilder,
      deps.providerAccountStore,
      deps.githubAuth,
      deps.azureDevOpsAuth,
    );
  }
  if (deps.providerAccountStore) {
    providerAccountRoutes(
      app,
      deps.providerAccountStore,
      deps.profileStore,
      undefined,
      Boolean(deps.configuration),
      deps.providerAccountHealth,
    );
  }
  if (deps.providerAccountStore && deps.podsitterRepository && deps.podsitterService) {
    podsitterRoutes(app, {
      repository: deps.podsitterRepository,
      service: deps.podsitterService,
      providerAccountStore: deps.providerAccountStore,
      eventBus: deps.eventBus,
      executionTarget: deps.systemDecisionExecutionTarget,
      hostedImage: deps.systemDecisionHostedImage,
    });
  }

  if (deps.docker && deps.db) retainedNetworkRoutes(app, { docker: deps.docker, db: deps.db });

  // Scheduled jobs routes
  if (deps.scanOperatorService) scanReportRoutes(app, deps.scanOperatorService);
  if (deps.scheduledJobManager) {
    scheduledJobRoutes(app, deps.scheduledJobManager, deps.db);
  }

  // Memory store routes
  if (deps.memoryRepo) {
    memoryRoutes(app, {
      memoryRepo: deps.memoryRepo,
      memoryCandidateRepo: deps.memoryCandidateRepo,
      memoryExtractionAttemptRepo: deps.memoryExtractionAttemptRepo,
      memoryUsageRepo: deps.memoryUsageRepo,
    });
  }

  // Issue watcher routes
  if (deps.issueWatcherRepo) {
    issueWatcherRoutes(app, { issueWatcherRepo: deps.issueWatcherRepo });
  }

  // Action catalog
  if (deps.actionRegistry) {
    actionRoutes(app, deps.actionRegistry);
  }

  // Builtin skills catalog
  skillRoutes(app);

  // Diff routes (requires container manager)
  if (deps.containerManagerFactory) {
    diffRoutes(
      app,
      deps.podManager,
      deps.containerManagerFactory,
      deps.profileStore,
      deps.worktreeManager,
    );
  }

  // Files routes — browse/read files from pod worktree (markdown viewer, etc.)
  filesRoutes(app, deps.podManager, deps.containerManagerFactory, deps.podRepo?.completionJournal);
  fileRecoveryRoutes(app, deps.podManager);

  // Screenshot routes — serve proof-of-work PNG screenshots by pod/source/filename
  if (deps.screenshotStore) {
    screenshotRoutes(app, deps.screenshotStore);
  }

  // Terminal WebSocket (requires docker instance)
  if (deps.containerManagerFactory && deps.docker) {
    terminalRoutes(
      app,
      deps.podManager,
      deps.containerManagerFactory,
      deps.authModule,
      deps.docker,
      (podId, containerId) => {
        if (!deps.db) return;
        assertRetainedCleanupAvailable(deps.db, podId);
        if (containerId) assertRetainedCleanupResourceAvailable(deps.db, containerId);
      },
    );
  }

  // WebSocket handler
  websocketHandler(app, deps.authModule, deps.eventBus, deps.eventRepo);

  deps.parentManaged?.registerFamily(app, deps.authModule);
  // MCP handler for escalation tools
  mcpHandler(
    app,
    deps.podBridge,
    deps.pendingRequestsByPod,
    app.log as unknown as import('pino').Logger,
    deps.sessionTokenIssuer,
    (podId, run) => {
      const coding = () =>
        deps.podRepo?.retainedCoding
          ? deps.podRepo.retainedCoding.withWorkerScope(podId, run)
          : run();
      return deps.podRepo?.retainedCheckpoints
        ? deps.podRepo.retainedCheckpoints.withWorkerScope(podId, coding)
        : coding();
    },
    deps.parentManaged &&
      ((podId, token, run) => deps.parentManaged!.withIngress(podId, token, run)),
  );

  // MCP proxy handler — forwards agent requests to injected profile MCP servers,
  // stamping the real auth headers server-side so the agent never sees them.
  // Auth is enforced at the route level (pod-token, matches path podId).
  mcpProxyHandler(app, {
    getServersForPod: (podId) => deps.podManager.getInjectedMcpServers(podId),
    ...(deps.podManager.getInjectedMcpServer
      ? {
          getServerForPod: (podId: string, name: string) =>
            deps.podManager.getInjectedMcpServer!(podId, name),
        }
      : {}),
    safetyEventsRepo: deps.safetyEventsRepo,
    logger: app.log as unknown as import('pino').Logger,
  });

  // Mobile PWA — serves packages/mobile-web/dist at /mobile/*. Skipped at
  // startup if the bundle isn't built. Static assets are public; the SPA
  // enforces auth client-side.
  await mobileStaticPlugin(app);

  return app;
}
