import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PendingRequests } from '@autopod/escalation-mcp';
import { AuthError } from '@autopod/shared';
import { config as loadDotenv } from 'dotenv';
import pino from 'pino';
import {
  createActionAuditRepository,
  createActionEngine,
  createActionRegistry,
} from './actions/index.js';
import { createServer } from './api/server.js';
import { createDevAuthModule } from './auth/dev-auth-module.js';
import { createEntraAuthModule, defaultEntraAudiences } from './auth/entra-auth-module.js';
import { configurationCutoverReadiness } from './configuration/cutover-readiness.js';
import {
  createHostConfigurationComponents,
  loadHostConfigurationSettings,
} from './configuration/host-components.js';
import { boundedDockerCall } from './containers/docker-bounds.js';
import { DockerContainerManager } from './containers/docker-container-manager.js';
import { inspectNetworkCapacity } from './containers/docker-network-capacity.js';
import { DockerNetworkManager } from './containers/docker-network-manager.js';
import { createDockerRuntimeInventory } from './containers/docker-runtime-inventory.js';
import { createRetainedCleanupDocker } from './containers/retained-cleanup-docker.js';
import { RoutingContainerManager } from './containers/routing-container-manager.js';
import {
  DEFAULT_SANDBOX_TIER,
  parseSandboxDefaultTier,
  type SandboxDefaultTier,
} from './containers/sandbox-tiers.js';
import { DockerSidecarManager } from './containers/sidecar-manager.js';
import { loadOrCreateKey } from './crypto/credentials-cipher.js';
import { createPodTokenIssuer } from './crypto/pod-tokens.js';
import { createDbBackupManager } from './db/backup.js';
import { createDatabase } from './db/connection.js';
import { runMigrationsWithBackups } from './db/migrate.js';
import { GhCliDaemonGitHubAuth } from './github/daemon-github-auth.js';
import { getConfiguredBaseImage } from './images/dockerfile-generator.js';
import type { AuthModule, ContainerManager } from './interfaces/index.js';
import type { PodExecutionSettings } from './interfaces/pod-execution-settings.js';
import {
  composeManagedAcceptance,
  parseManagedAcceptanceConfig,
} from './managed/acceptance-config.js';
import { composeManagedCatalog } from './managed/catalog.js';
import { composeDarkManagedCli, parseManagedCliConfig } from './managed/cli-config.js';
import {
  composeManagedProfileSet,
  parseManagedProfileSetConfig,
} from './managed/profile-set-config.js';
import {
  createNamedRunnerPrivateServer,
  loadNamedRunnerConfig,
} from './named-runners/private-server.js';
import { createNamedRunnerRegistry } from './named-runners/registry.js';
import type { NotificationConfig } from './notifications/index.js';
import {
  createNotificationService,
  createRateLimiter,
  createTeamsAdapter,
} from './notifications/index.js';
import { bindHostedControllerProfile } from './orchestration/hosted-controller-profile.js';
import { bindInspectionCodex } from './orchestration/inspection-codex.js';
import { claimDaemonLifetime } from './orchestration/local-recovery-claim.js';
import { createManagedLaneOwnership } from './orchestration/managed-lane-ownership.js';
import {
  assertOperatorRecovery,
  composeOperatorEnrollment,
  enrolledOperator,
  parseOperatorEnrollment,
} from './orchestration/operator-enrollment.js';
import { operatorPartition } from './orchestration/operator-partition.js';
import { operatorRunId } from './orchestration/operator-runs.js';
import { composeOperatorSandboxTarget } from './orchestration/operator-sandbox-target.js';
import { combineParentLanes } from './orchestration/parent-family-lanes.js';
import { delegationOwnerDigest } from './orchestration/saved-delegation-policy.js';
import { clearUnusedResourceTimings } from './performance-cleanup.js';
import { readDockerRuntimeClaims } from './pods/docker-runtime-inventory-ledger.js';
import { createHostedRestartObserverReadiness } from './pods/hosted-restart-observer-readiness.js';
import {
  createEscalationRepository,
  createEventBus,
  createEventRepository,
  createFixFeedbackRepository,
  createMemoryCandidateRecorder,
  createMemoryCandidateRepository,
  createMemoryExtractionAttemptRepository,
  createMemoryRepository,
  createMemoryUsageRepository,
  createNudgeRepository,
  createPendingOverrideRepository,
  createPodManager,
  createPodQueue,
  createPodRepository,
  createProgressEventRepository,
  createProviderAttemptRepository,
  createQualityScoreRecorder,
  createQualityScoreRepository,
  createValidationRepository,
} from './pods/index.js';
import { createSessionBridge } from './pods/pod-bridge-impl.js';
import { sweepPreparedDependencySnapshots } from './pods/prepared-dependency-snapshot.js';
import { checkpointCredentialEpoch } from './pods/retained-checkpoint-repository.js';
import { assertFinalizationPathAvailable } from './pods/retained-finalization-repository.js';
import { createRuntimeInventory } from './pods/runtime-inventory.js';
import { readRuntimeClaims } from './pods/runtime-inventory-ledger.js';
import {
  captureSandboxCheckpointAuthority,
  unpublishedSandboxSourceBase,
} from './pods/sandbox-checkpoint-policy.js';
import { SandboxOrphanReaper } from './pods/sandbox-orphan-reaper.js';
import { SandboxTerminalReaper } from './pods/sandbox-terminal-reaper.js';
import { createSavedCheckpointCaptureWitness } from './pods/saved-checkpoint-capture.js';
import { ScreenshotRetention } from './pods/screenshot-retention.js';
import { createScreenshotStore, resolveDataDir } from './pods/screenshot-store.js';
import { createTokenTelemetryRepair } from './pods/token-telemetry-repair.js';
import { createUnmeasuredUsageAcceptance } from './pods/unmeasured-usage-acceptance.js';
import { captureValidationMutationGuard } from './pods/validation-recovery-policy.js';
import { WorkspaceCheckpointController } from './pods/workspace-checkpoint-controller.js';
import { createWorkspaceCheckpointRepository } from './pods/workspace-checkpoint-repository.js';
import { PodsitterActionExecutor } from './podsitter/action-executor.js';
import { createDaemonPodsitterEvidenceProvider } from './podsitter/daemon-evidence-provider.js';
import { createPodsitterRepository } from './podsitter/podsitter-repository.js';
import { createPodsitterService } from './podsitter/podsitter-service.js';
import { createProfileStore } from './profiles/index.js';
import { createProviderAccountStore } from './provider-accounts/index.js';
import { createProviderAccountHealthStore } from './provider-accounts/provider-account-health.js';
import { createAzureDevOpsAuth } from './providers/azure-devops-auth.js';
import {
  ClaudeRuntime,
  CodexRuntime,
  CopilotRuntime,
  createRuntimeRegistry,
  PiRuntime,
} from './runtimes/index.js';
import { createSafetyEventsRepository } from './safety/safety-events-repository.js';
import { auditNpmLockfile } from './scheduled-jobs/npm-lock-audit.js';
import { createScanCoordinator } from './scheduled-jobs/scan-coordinator.js';
import { createFrozenScanJudge } from './scheduled-jobs/scan-judge.js';
import { createScanOperatorService } from './scheduled-jobs/scan-operator-service.js';
import { createScanReportRepository } from './scheduled-jobs/scan-report-repository.js';
import { createScheduledJobManager } from './scheduled-jobs/scheduled-job-manager.js';
import { createScheduledJobRepository } from './scheduled-jobs/scheduled-job-repository.js';
import { createScheduledJobScheduler } from './scheduled-jobs/scheduled-job-scheduler.js';
import { createScheduledJobTemplateRepository } from './scheduled-jobs/scheduled-job-template-repository.js';
import { createModelManager, createRepoScanner, createScanRepository } from './security/index.js';
import {
  resolveSystemDecisionExecutionTarget,
  SystemDecisionRunner,
} from './system-sandbox/index.js';
import { startDaemonRunRecord } from './util/daemon-run-record.js';
import { startEventLoopDelayMonitor } from './util/event-loop-delay.js';
import { capLargeStrings } from './util/log-sanitizer.js';
import { createHostBrowserRunner } from './validation/host-browser-runner.js';
import { createLocalValidationEngine } from './validation/local-validation-engine.js';
import { createValidationEvidenceCache } from './validation/validation-evidence-cache.js';
import { AdoPrManager, parseAdoRepoUrl } from './worktrees/ado-pr-manager.js';
import { LocalWorktreeManager } from './worktrees/local-worktree-manager.js';
import { GhPrManager } from './worktrees/pr-manager.js';
import {
  checkpointSandboxWorkspace,
  observeSandboxWorkspace,
} from './worktrees/sandbox-workspace-checkpoint.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const candidateSelected = process.argv.slice(2).includes('--parent-candidate');
if (candidateSelected && process.argv.length !== 3)
  throw new Error('parent-candidate-entrypoint-arguments');
if (!candidateSelected) loadDotenv(); // never inherit the ordinary dotenv in candidate mode
const enrollment = parseOperatorEnrollment(process.env.AUTOPOD_OPERATOR_ENROLLMENT);
const candidate = await (
  await import('./orchestration/parent-candidate-host.js')
).prepareParentCandidate(candidateSelected, process.env, enrollment);

const LOG_LEVEL = process.env.LOG_LEVEL ?? 'info';
const IS_DEV = process.env.NODE_ENV !== 'production';
const PORT = Number.parseInt(process.env.PORT || '3100', 10);
const HOST = process.env.HOST ?? '127.0.0.1';
const MCP_BASE_URL = resolveMcpBaseUrl();
const DB_PATH = process.env.DB_PATH ?? './autopod.db';
const managedAcceptanceConfig = parseManagedAcceptanceConfig(
  process.env.AUTOPOD_MANAGED_ACCEPTANCE,
);
const managedProfileSetConfig = parseManagedProfileSetConfig(
  process.env.AUTOPOD_MANAGED_PROFILE_SET,
);
if (managedAcceptanceConfig && managedProfileSetConfig)
  throw new Error('managed-runtime-config-ambiguous');
const MAX_CONCURRENCY = Number.parseInt(process.env.MAX_CONCURRENCY ?? '3', 10);
const SANDBOX_TERMINAL_REAPER_INTERVAL_MS = parsePositiveInterval(
  process.env.SANDBOX_TERMINAL_REAPER_INTERVAL_MS,
  5 * 60 * 1000,
);
const SANDBOX_ORPHAN_REAPER_INTERVAL_MS = parsePositiveInterval(
  process.env.SANDBOX_ORPHAN_REAPER_INTERVAL_MS,
  30 * 60 * 1000,
);
const SANDBOX_ORPHAN_REAPER_MIN_AGE_MS = parsePositiveInterval(
  process.env.SANDBOX_ORPHAN_REAPER_MIN_AGE_MS,
  60 * 60 * 1000,
);
const TEAMS_WEBHOOK_URL = process.env.TEAMS_WEBHOOK_URL;
const ACR_REGISTRY_URL = process.env.ACR_REGISTRY_URL;
const AZURE_DEVOPS_TENANT_ID = process.env.AZURE_DEVOPS_TENANT_ID;
const ENTRA_TENANT_ID = process.env.ENTRA_TENANT_ID ?? process.env.AUTOPOD_TENANT_ID;
const ENTRA_CLIENT_ID = process.env.ENTRA_CLIENT_ID ?? process.env.AUTOPOD_CLIENT_ID;
const ENTRA_AUDIENCES = parseEnvList(process.env.ENTRA_AUDIENCE ?? process.env.AUTOPOD_AUDIENCE);

function resolveMcpBaseUrl(): string {
  const explicit = process.env.AUTOPOD_MCP_BASE_URL?.trim();
  if (explicit) {
    try {
      return new URL(explicit).toString().replace(/\/+$/, '');
    } catch {
      throw new Error('AUTOPOD_MCP_BASE_URL must be an absolute URL, e.g. https://daemon.example');
    }
  }

  return `http://${process.env.AUTOPOD_CONTAINER_HOST ?? 'host.docker.internal'}:${PORT}`;
}

function parsePositiveInterval(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 1_000 && parsed <= 24 * 60 * 60 * 1000) {
    return parsed;
  }
  return fallback;
}

// Fields to redact from all log records — covers common credential field names.
const LOG_REDACT_PATHS = [
  '*.token',
  '*.pat',
  '*.apiKey',
  '*.api_key',
  '*.password',
  '*.secret',
  '*.accessToken',
  '*.access_token',
  '*.refreshToken',
  '*.refresh_token',
  '*.oauthToken',
  '*.oauth_token',
  '*.authToken',
  '*.auth_token',
  '*.privateKey',
  '*.private_key',
  'token',
  'pat',
  'password',
  'secret',
];

const PINO_BASE_OPTIONS = {
  level: LOG_LEVEL,
  redact: { paths: LOG_REDACT_PATHS, censor: '[REDACTED]' },
  hooks: {
    logMethod(this: pino.Logger, args: Parameters<pino.LogFn>, method: pino.LogFn) {
      if (args.length > 0 && typeof args[0] === 'object' && args[0] !== null) {
        args[0] = capLargeStrings(args[0]) as object;
      }
      return method.apply(this, args);
    },
  },
};

// Logger — use pino-pretty as a direct stream (not a transport) to avoid worker-thread issues
const logger = IS_DEV
  ? pino(PINO_BASE_OPTIONS, (await import('pino-pretty')).build({ colorize: true }))
  : pino(PINO_BASE_OPTIONS);
if (candidate) logger.info({ receiptTrust: candidate.receiptTrust }, 'Isolated parent candidate');
const githubAuth = new GhCliDaemonGitHubAuth();
const azureDevOpsAuth = createAzureDevOpsAuth(logger, {
  tenantId: AZURE_DEVOPS_TENANT_ID,
});

// Node's `fetch` (undici) calls `performance.mark()` per request for the
// Resource Timing API. Over a long-running daemon (PR polling, issue watcher,
// MCP proxy, action HTTP handlers) the global mark buffer fills up and Node
// emits MaxPerformanceEntryBufferExceededWarning. We don't read these entries,
// so it's safe to clear them periodically.
const perfClearTimer = setInterval(() => {
  clearUnusedResourceTimings();
}, 60_000);
perfClearTimer.unref();

// Database
const managedCliConfig = parseManagedCliConfig(
  process.env.AUTOPOD_MANAGED_CLI,
  process.env.AUTOPOD_ALLOW_DEV_AUTH === '1',
);

const db = createDatabase(DB_PATH, logger);
const lifetimeOwner = claimDaemonLifetime(db);
// The lifetime claim makes this process the only writer of the run record.
const daemonRun = startDaemonRunRecord({ file: `${DB_PATH}.daemon-run.json`, logger });

// Migrations
const migrationsDir =
  [
    path.join(__dirname, 'db', 'migrations'),
    path.join(__dirname, '..', 'src', 'db', 'migrations'),
  ].find((dir) => fs.existsSync(dir)) ?? path.join(__dirname, '..', 'src', 'db', 'migrations');

await runMigrationsWithBackups(db, migrationsDir, logger, DB_PATH);

const backupManager = createDbBackupManager(db, DB_PATH, logger, {
  intervalMs: process.env.AUTOPOD_BACKUP_INTERVAL_MS
    ? Number.parseInt(process.env.AUTOPOD_BACKUP_INTERVAL_MS, 10)
    : undefined,
  retain: process.env.AUTOPOD_BACKUP_RETAIN
    ? Number.parseInt(process.env.AUTOPOD_BACKUP_RETAIN, 10)
    : undefined,
});
backupManager.start();

const actionAuditRepo = createActionAuditRepository(db);
const actionRegistry = createActionRegistry(logger);
const safetyEventsRepo = createSafetyEventsRepository(db);

// Credentials encryption key (generated on first run, persisted at ~/.autopod/secrets.key)
const secretsKeyPath = path.join(os.homedir(), '.autopod', 'secrets.key');
const credentialsCipher = loadOrCreateKey(secretsKeyPath);

// Pod token issuer (HMAC-based, derived from secrets.key).
// Declared early so it can be passed to createPodManager for container authentication.
const sessionTokenIssuer = createPodTokenIssuer(secretsKeyPath, (podId) =>
  checkpointCredentialEpoch(db, podId),
);

// Repositories
const profileStore = createProfileStore(db, credentialsCipher);
const providerAccountStore = createProviderAccountStore(db, credentialsCipher);
const providerAccountHealth = createProviderAccountHealthStore(db, providerAccountStore);
const podsitterRepo = createPodsitterRepository(db);
// Stores that let daemon-side LLM helpers (PR body, auto-commit message) resolve
// the same live provider-account credentials the agent authenticates with.
const llmDeps = { profileStore, providerAccountStore };
const podRepo = createPodRepository(db);
// Before controls/polling are exposed: only interrupted isolated preparation
// may return to approval. Execution and merge uncertainty remain retained.
const { reconcileApprovalRewritesOnStartup } = await import(
  './pods/approval-rewrite-reconciliation.js'
);
reconcileApprovalRewritesOnStartup(podRepo);
podRepo.taskRetries?.recoverInterrupted();
podRepo.sandboxStartupRetries?.recoverInterrupted();
podRepo.codexInterruptionRetries?.recoverInterrupted();
podRepo.workerRetries?.recoverInterrupted();
const providerAttemptRepo = createProviderAttemptRepository(db);
const tokenTelemetryRepair = createTokenTelemetryRepair({
  db,
  podRepo,
  providerAttemptRepo,
  getContainerManager: () => containerManager,
});
const unmeasuredUsageAcceptance = createUnmeasuredUsageAcceptance({
  db,
  podRepo,
  providerAttemptRepo,
  continueAfterAcceptance: (podId) => podManager.continueAfterAcceptedUsage(podId),
});
const eventRepo = createEventRepository(db);
const escalationRepo = createEscalationRepository(db);
const nudgeRepo = createNudgeRepository(db);
const fixFeedbackRepo = createFixFeedbackRepository(db);
const validationRepo = createValidationRepository(db);
const progressEventRepo = createProgressEventRepository(db);
const memoryRepo = createMemoryRepository(db);
const memoryCandidateRepo = createMemoryCandidateRepository(db);
const memoryExtractionAttemptRepo = createMemoryExtractionAttemptRepository(db);
const memoryUsageRepo = createMemoryUsageRepository(db);
const pendingOverrideRepo = createPendingOverrideRepository(db);
const qualityScoreRepo = createQualityScoreRepository(db);
const scanRepo = createScanRepository(db);
// ML detectors are opt-in via env. Enable AUTOPOD_SECURITY_ML to load
// the prompt-injection and PII classifiers (ONNX, lazy-loaded). Disabled
// by default to keep daemon RAM low and avoid first-run model downloads.
const securityMlEnabled = process.env.AUTOPOD_SECURITY_ML === 'true';
const modelManager = securityMlEnabled ? createModelManager({ logger }) : undefined;
const repoScanner = createRepoScanner({ scanRepo, modelManager, logger });

// Event bus
const eventBus = createEventBus(eventRepo, logger);

// Auth module (dev stub — real Entra ID module plugs in for production)
//
// Dev auth requires AUTOPOD_ALLOW_DEV_AUTH=1 to be set explicitly.
// Without the flag, even NODE_ENV=development requests are rejected so
// that accidentally-started dev daemons don't become open relays.
//
// When enabled, a random token is generated on first run and written to
// ~/.autopod/dev-token (chmod 600). The CLI reads it automatically so
// `ap` commands work without `ap login`.
const ALLOW_DEV_AUTH = IS_DEV && process.env.AUTOPOD_ALLOW_DEV_AUTH === '1';

function getOrCreateDevToken(): string {
  const dir = path.join(os.homedir(), '.autopod');
  const tokenPath = path.join(dir, 'dev-token');
  fs.mkdirSync(dir, { recursive: true });
  try {
    return fs.readFileSync(tokenPath, 'utf-8').trim();
  } catch {
    const token = randomBytes(32).toString('hex');
    fs.writeFileSync(tokenPath, token, { mode: 0o600 });
    return token;
  }
}

const DEV_AUTH_TOKEN = ALLOW_DEV_AUTH ? getOrCreateDevToken() : null;

if (IS_DEV) {
  if (ALLOW_DEV_AUTH) {
    logger.info({ path: path.join(os.homedir(), '.autopod', 'dev-token') }, 'Dev auth token path');
  } else {
    logger.warn(
      'Dev auth is disabled — set AUTOPOD_ALLOW_DEV_AUTH=1 to accept dev tokens. All API requests will be rejected.',
    );
  }
}

const devAuthModule: AuthModule = createDevAuthModule({
  allowDevAuth: ALLOW_DEV_AUTH,
  devToken: DEV_AUTH_TOKEN,
  isDev: IS_DEV,
});

function createRejectingAuthModule(reason: string): AuthModule {
  return {
    async validateToken() {
      throw new AuthError(reason);
    },
    validateTokenSync() {
      throw new AuthError(reason);
    },
  };
}

function createConfiguredAuthModule(): AuthModule {
  if (ALLOW_DEV_AUTH) return devAuthModule;

  if (ENTRA_TENANT_ID && ENTRA_CLIENT_ID) {
    return createEntraAuthModule({
      tenantId: ENTRA_TENANT_ID,
      clientId: ENTRA_CLIENT_ID,
      acceptedAudiences: ENTRA_AUDIENCES.length
        ? ENTRA_AUDIENCES
        : defaultEntraAudiences(ENTRA_CLIENT_ID),
      logger,
    });
  }

  const reason = IS_DEV
    ? 'Dev auth not enabled — set AUTOPOD_ALLOW_DEV_AUTH=1'
    : 'Entra auth not configured — set ENTRA_TENANT_ID and ENTRA_CLIENT_ID';
  logger.warn(reason);
  return createRejectingAuthModule(reason);
}

function parseEnvList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

const authModule: AuthModule = createConfiguredAuthModule();
const namedRunnerConfig = loadNamedRunnerConfig(
  process.env,
  !ALLOW_DEV_AUTH && Boolean(ENTRA_TENANT_ID && ENTRA_CLIENT_ID),
);

const worktreeManager = new LocalWorktreeManager({
  assertPathMutable: (location) => assertFinalizationPathAvailable(db, location),
  logger,
  llmDeps,
  githubAuth,
  azureDevOpsAuth,
});

const MOCK_DOCKER = process.env.AUTOPOD_MOCK_DOCKER === 'true';

// Docker is required for real pods — all agent work runs inside containers.
// Enable AUTOPOD_MOCK_DOCKER to skip Docker entirely (API/health-check dev mode).
const Dockerode = (await import('dockerode')).default;
type DockerodeInstance = InstanceType<typeof Dockerode>;

let docker: DockerodeInstance | undefined;
let inventoryDockerEngine: string | undefined;
let containerManager: ContainerManager;
let networkManager: DockerNetworkManager | undefined;
let acr: import('./images/acr-client.js').AcrClient | null = null;
// Spawns companion sidecars (e.g. Dagger engine) on the pod's isolated
// network. Only wired when real Docker is available — mock mode skips
// sidecars entirely and the pod manager surfaces MISCONFIGURED_DAEMON if a
// pod requests one, which is the correct behaviour in that mode.
let sidecarManager: DockerSidecarManager | undefined;

if (MOCK_DOCKER) {
  logger.warn('AUTOPOD_MOCK_DOCKER=true — Docker disabled. Sessions will not run real containers.');
  const { createDevMockContainerManager } = await import('./containers/mock-container-manager.js');
  containerManager = createDevMockContainerManager();
} else {
  // Verify Docker is reachable before proceeding
  const d = new Dockerode();
  try {
    await d.ping();
    logger.info('Docker connection verified');
  } catch (err) {
    logger.fatal(
      { err },
      'autopod requires Docker Desktop — docker.ping() failed. Set AUTOPOD_MOCK_DOCKER=true to start without Docker.',
    );
    process.exit(1);
  }
  // Warn if the Docker engine's memory ceiling can't back the worst-case
  // concurrent pod load. Per-container memory limits set by autopod are fake
  // headroom if the VM doesn't actually have that much RAM — the kernel OOM
  // killer fires first (most visible on Docker Desktop's small Linux VM).
  try {
    const info = await d.info();
    inventoryDockerEngine = info.ID;
    const memTotalBytes =
      typeof (info as { MemTotal?: unknown }).MemTotal === 'number'
        ? ((info as { MemTotal: number }).MemTotal as number)
        : undefined;
    if (memTotalBytes && memTotalBytes > 0) {
      const { DEFAULT_CONTAINER_MEMORY_GB } = await import('@autopod/shared');
      const worstCaseBytes = DEFAULT_CONTAINER_MEMORY_GB * MAX_CONCURRENCY * 1024 ** 3;
      const memTotalGb = (memTotalBytes / 1024 ** 3).toFixed(2);
      if (memTotalBytes < worstCaseBytes) {
        logger.warn(
          {
            dockerMemTotalGb: Number(memTotalGb),
            defaultContainerMemoryGb: DEFAULT_CONTAINER_MEMORY_GB,
            maxConcurrency: MAX_CONCURRENCY,
            worstCaseGb: DEFAULT_CONTAINER_MEMORY_GB * MAX_CONCURRENCY,
          },
          'Docker engine memory is undersized for configured concurrency — heavy builds may be OOM-killed. Raise Docker Desktop Settings → Resources → Memory, lower MAX_CONCURRENCY, or set profile.containerMemoryGb on memory-light profiles.',
        );
      } else {
        logger.info(
          {
            dockerMemTotalGb: Number(memTotalGb),
            worstCaseGb: DEFAULT_CONTAINER_MEMORY_GB * MAX_CONCURRENCY,
          },
          'Docker engine memory budget OK',
        );
      }
    }
  } catch (err) {
    logger.debug({ err }, 'docker.info() failed — skipping memory headroom check');
  }
  docker = d;
  if (ACR_REGISTRY_URL) {
    const { AcrClient } = await import('./images/acr-client.js');
    acr = new AcrClient({ registryUrl: ACR_REGISTRY_URL }, d);
  }
  containerManager = new DockerContainerManager({
    docker: d,
    logger,
    imagePuller: acr,
    managedDatabase: db,
  });
  networkManager = new DockerNetworkManager({ docker: d, logger, managedDatabase: db });
  sidecarManager = new DockerSidecarManager({ docker: d, logger, managedDatabase: db });
}

// Surface sidecar wiring in startup output so a missing manager is obvious
// from the first line of log, not only when a pod tries to use one.
if (sidecarManager) {
  logger.info('SidecarManager: configured (Docker)');
} else {
  logger.warn(
    'SidecarManager: disabled (mock mode). Pods that set requireSidecars will fail with MISCONFIGURED_DAEMON.',
  );
}

function parseSandboxTier(value: string | undefined): SandboxDefaultTier | undefined {
  // Fleet default only: XL–3XL are per-repository opt-in and are rejected like
  // any unknown value (warn, ignore, fall back to the L default).
  const parsed = parseSandboxDefaultTier(value);
  if (parsed.warning) logger.warn({ value }, parsed.warning);
  return parsed.tier;
}

function parseSandboxRegistryCredentials(): { username: string; token: string } | undefined {
  const username =
    process.env.AZURE_SANDBOX_REGISTRY_USERNAME ?? process.env.SANDBOX_REGISTRY_USERNAME;
  const token = process.env.AZURE_SANDBOX_REGISTRY_TOKEN ?? process.env.SANDBOX_REGISTRY_TOKEN;
  if (!username && !token) return undefined;
  if (!username || !token) {
    throw new Error(
      'Both AZURE_SANDBOX_REGISTRY_USERNAME and AZURE_SANDBOX_REGISTRY_TOKEN must be set when using sandbox registry credentials.',
    );
  }
  return { username, token };
}

let imageBuilder: import('./images/index.js').ImageBuilder | undefined;
if (docker) {
  const { ImageBuilder } = await import('./images/image-builder.js');
  imageBuilder = new ImageBuilder({ docker, acr, profileStore });
  logger.info(
    { acrRegistry: ACR_REGISTRY_URL ?? null, mode: acr ? 'acr-push' : 'local-only' },
    'Environment image preparation enabled',
  );
}

// Software is pinned by environment revision and prepared on demand. The old
// profile scheduler rebuilt repository-containing images with source credentials.
if (process.env.AUTOPOD_WARM_IMAGE_MAINTENANCE) {
  logger.warn(
    'AUTOPOD_WARM_IMAGE_MAINTENANCE is retired. Composable environments prepare software images on demand.',
  );
}

const hostBrowserRunner = createHostBrowserRunner(logger);
const screenshotStore = createScreenshotStore(resolveDataDir(), (id) =>
  podRepo.retainedFinalizations?.assertAvailable(id),
);

const retentionDays = Number.parseInt(process.env.AUTOPOD_SCREENSHOT_RETENTION_DAYS ?? '30', 10);
if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
  throw new Error('AUTOPOD_SCREENSHOT_RETENTION_DAYS must be a positive integer');
}
const screenshotRetention = new ScreenshotRetention({
  retentionDays,
  sweepIntervalMs: 60 * 60 * 1000, // 1 hour — not configurable via env (YAGNI)
  podRepository: podRepo,
  screenshotStore,
  logger: logger.child({ component: 'screenshot-retention' }),
});

// Pod queue + manager (circular dep resolved via closure)
// biome-ignore lint/style/useConst: assigned after podQueue to break circular dependency
let podManager: ReturnType<typeof createPodManager>;

const podQueue = createPodQueue(
  MAX_CONCURRENCY,
  async (podId) => {
    await podManager.processPod(podId);
  },
  logger,
);

// Azure Container Apps Sandboxes manager (opt-in via env vars).
// Activates when the Azure env is present so a profile can opt into
// executionTarget:'sandbox'. Sweden Central is the default because the
// 2026-06-25 spike confirmed Microsoft.App/sandboxGroups there; West Europe
// was not listed for the preview.
const SANDBOX_SUBSCRIPTION_ID = process.env.AZURE_SUBSCRIPTION_ID;
const SANDBOX_RESOURCE_GROUP = process.env.AZURE_RESOURCE_GROUP;
const SANDBOX_LOCATION =
  process.env.AZURE_SANDBOX_LOCATION ?? process.env.AZURE_LOCATION ?? 'swedencentral';
const SANDBOX_GROUP =
  process.env.AZURE_SANDBOX_GROUP ?? process.env.SANDBOX_GROUP ?? 'autopod-spike';
const SANDBOX_ASSUME_GROUP_EXISTS =
  process.env.AZURE_SANDBOX_ASSUME_GROUP_EXISTS === '1' ||
  process.env.SANDBOX_ASSUME_GROUP_EXISTS === '1';
const SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID =
  process.env.AZURE_SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID ??
  process.env.SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID;
const SANDBOX_REGISTRY_CREDENTIALS = parseSandboxRegistryCredentials();
const SANDBOX_TIER = parseSandboxTier(process.env.AZURE_SANDBOX_TIER ?? process.env.SANDBOX_TIER);

let sandboxContainerManager:
  | import('./containers/sandbox-container-manager.js').SandboxContainerManager
  | undefined;
if (SANDBOX_SUBSCRIPTION_ID && SANDBOX_RESOURCE_GROUP) {
  const { SandboxContainerManager, sandboxVolumeUploadOptions } = await import(
    './containers/sandbox-container-manager.js'
  );
  sandboxContainerManager = SandboxContainerManager.withAzureClient(
    {
      subscriptionId: SANDBOX_SUBSCRIPTION_ID,
      resourceGroup: SANDBOX_RESOURCE_GROUP,
      location: SANDBOX_LOCATION,
      sandboxGroup: SANDBOX_GROUP,
      assumeGroupExists: SANDBOX_ASSUME_GROUP_EXISTS,
      imagePullIdentityResourceId: SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID,
      registryCredentials: SANDBOX_REGISTRY_CREDENTIALS,
      resolveImageDigest: acr
        ? (image) => (acr.canPull(image) ? acr.resolveDigest(image) : Promise.resolve(undefined))
        : undefined,
      tier: SANDBOX_TIER,
    },
    logger,
    {
      managedDatabase: db,
      wakeupJournal: podRepo.sandboxWakeups,
      ...sandboxVolumeUploadOptions(process.env),
    },
  );
  logger.info(
    {
      subscriptionId: SANDBOX_SUBSCRIPTION_ID,
      resourceGroup: SANDBOX_RESOURCE_GROUP,
      location: SANDBOX_LOCATION,
      sandboxGroup: SANDBOX_GROUP,
      assumeGroupExists: SANDBOX_ASSUME_GROUP_EXISTS,
      imagePullIdentityConfigured: Boolean(SANDBOX_IMAGE_PULL_IDENTITY_RESOURCE_ID),
      registryCredentialsConfigured: Boolean(SANDBOX_REGISTRY_CREDENTIALS),
      tier: SANDBOX_TIER ?? DEFAULT_SANDBOX_TIER,
    },
    'Sandbox execution target enabled',
  );
  if (!ACR_REGISTRY_URL) {
    logger.warn(
      'Sandbox execution target enabled without ACR_REGISTRY_URL. Sandbox launch requires a prepared environment image accessible to the backend.',
    );
  }
}

// Container manager factory — routes to Docker (local) or Sandboxes by execution target
const containerManagerFactory = {
  get(target: import('@autopod/shared').ExecutionTarget) {
    if (target === 'sandbox') {
      if (!sandboxContainerManager) {
        throw new Error(
          'Sandbox execution target requested but not configured. ' +
            'Set AZURE_SUBSCRIPTION_ID and AZURE_RESOURCE_GROUP.',
        );
      }
      return sandboxContainerManager;
    }
    return containerManager;
  },
};

const runtimeContainerManager = new RoutingContainerManager({
  local: containerManager,
  sandbox: sandboxContainerManager,
  resolveTarget(containerId) {
    return podRepo.list().find((pod) => pod.containerId === containerId)?.executionTarget;
  },
});

const systemDecisionRunner = new SystemDecisionRunner({
  localContainerManager: containerManager,
  sandboxContainerManager,
  providerAccountStore,
  repository: podsitterRepo,
  dockerNetworkManager: networkManager,
  logger: logger.child({ component: 'system-decision-runner' }),
  localImage: process.env.AUTOPOD_SYSTEM_DECISION_LOCAL_IMAGE,
  hostedImage: process.env.AUTOPOD_SYSTEM_DECISION_IMAGE,
});
const systemDecisionExecutionTarget = resolveSystemDecisionExecutionTarget(
  Boolean(sandboxContainerManager),
);
const systemSandboxReaper = candidate
  ? undefined
  : setInterval(
      () =>
        systemDecisionRunner
          .reapLeakedRuns(new Date(Date.now() - 65 * 60 * 1000).toISOString())
          .catch((err) => {
            logger.error({ err }, 'Periodic system sandbox reaping failed');
          }),
      5 * 60 * 1000,
    );
systemSandboxReaper?.unref();

// Validation execs against the pod's existing container (pod.containerId), so it
// MUST route by execution target exactly like the runtimes do — otherwise a
// sandbox pod's container is looked up in local Docker and exec 404s ("no such
// container"), failing setup before any phase runs. Hence runtimeContainerManager
// (the routing manager), not the bare local containerManager.
const validationEngine = createLocalValidationEngine(
  runtimeContainerManager,
  logger,
  hostBrowserRunner,
  screenshotStore,
  createValidationEvidenceCache(db),
);

const runtimeRegistry = createRuntimeRegistry([
  new ClaudeRuntime(logger, runtimeContainerManager, {
    // A turn ending with background work pending may wait (bounded) for Claude to
    // continue — but not while a human decision is pending: a retained run would
    // only queue the reply instead of resuming the agent with it (#648).
    awaitBackgroundTasks: (podId) => {
      const pod = podRepo.getOrThrow(podId);
      return pod.status === 'running' && !pod.pendingEscalation;
    },
  }),
  new CodexRuntime(logger, runtimeContainerManager, podRepo, eventBus),
  new CopilotRuntime(logger, runtimeContainerManager),
  new PiRuntime(logger, runtimeContainerManager),
]);

const ghPrManager = new GhPrManager({ logger, llmDeps, githubAuth });

function prManagerFactory(
  profile: PodExecutionSettings,
): import('./interfaces/pr-manager.js').PrManager | null {
  if (profile.prProvider === 'ado') {
    if (!profile.repoUrl) {
      logger.warn(
        { profileName: profile.name },
        'ADO pr provider configured but repoUrl is missing — skipping PR creation',
      );
      return null;
    }
    try {
      const { orgUrl, project, repoName } = parseAdoRepoUrl(profile.repoUrl);
      return new AdoPrManager({
        orgUrl,
        project,
        repoName,
        getToken: () => azureDevOpsAuth.getToken(),
        logger,
        screenshotStore,
        llmDeps,
      });
    } catch (err) {
      logger.warn(
        { err, profileName: profile.name },
        'Failed to parse ADO repo URL — skipping PR creation',
      );
      return null;
    }
  }
  return ghPrManager;
}

// Pending MCP ask_human requests — created before podManager so both can share the map
const pendingRequestsByPod = new Map<string, PendingRequests>();
let preCleanupMemoryExtraction: (podId: string) => Promise<void> = async () => {};
const workspaceCheckpointController = new WorkspaceCheckpointController({
  captureAuthority: (podId) => {
    const pod = podRepo.getOrThrow(podId);
    return captureSandboxCheckpointAuthority(pod, captureValidationMutationGuard(podRepo, pod));
  },
  records: createWorkspaceCheckpointRepository(db),
  captureSavedCheckpoint: createSavedCheckpointCaptureWitness(
    db,
    (podId) => podRepo.getOrThrow(podId),
    () => containerManagerFactory.get('sandbox').executionResourceScope,
  ),
  observe: async (podId, assertCurrent) => {
    assertCurrent();
    const pod = podRepo.getOrThrow(podId);
    if (!pod.containerId) throw new Error('sandbox workspace is unavailable');
    return observeSandboxWorkspace(
      containerManagerFactory.get('sandbox'),
      pod.containerId,
      assertCurrent,
    );
  },
  checkpoint: async (podId, _reason, sequence, assertCurrent) => {
    assertCurrent();
    const pod = podRepo.getOrThrow(podId);
    if (!pod.containerId || !pod.worktreePath) throw new Error('sandbox workspace is unavailable');
    return checkpointSandboxWorkspace({
      containerManager: containerManagerFactory.get('sandbox'),
      containerId: pod.containerId,
      podId,
      worktreePath: pod.worktreePath,
      sequence,
      assertCurrent,
      unpublishedSourceBase: unpublishedSandboxSourceBase(pod),
    });
  },
  emit: (event) => logger.info({ checkpoint: event }, 'Sandbox workspace checkpoint'),
  onDurabilityDegraded: (podId, ageMs) =>
    logger.warn({ podId, ageMs }, 'Sandbox durability degraded'),
});

const configurationHostPath =
  process.env.AUTOPOD_CONFIGURATION_HOST_FILE ??
  path.join(os.homedir(), '.autopod', 'configuration-host.json');
// Source release gate: composable admission is released. Admission still requires the offline
// cutover receipt, so an unconverted database stays closed. Legacy callers remain retired (410).
const configurationAdmissionReady = () => configurationCutoverReadiness(db, true);
const reviewerRegistry = acr;
let parentManaged:
  | import('./orchestration/parent-managed-launch.js').ParentManagedLaunch
  | undefined;
const settings = loadHostConfigurationSettings(configurationHostPath);
function getParentCandidateBinding():
  | ReturnType<NonNullable<typeof candidate>['bind']>
  | undefined {
  return candidate?.bind(settings.reviewerImages.local, {
    readPod: (id) => podRepo.getOrThrow(id),
    readLaunch: (id) => configuration.snapshots.get(id),
    reviewer: {
      parentQualification: (...args) => configuration.parentReviewer.parentQualification(...args),
    },
  });
}
if (
  candidate &&
  (settings.deploymentTargets.length ||
    settings.pimAccount ||
    settings.referenceRendererImage ||
    settings.skillRoots.length ||
    settings.nativeGoalEvidence.length)
)
  throw new Error('parent-candidate-host-settings-refused');
const candidateBinding = getParentCandidateBinding();
const savedPilotFile = process.env.AUTOPOD_SAVED_DELEGATION_PILOT;
const savedPilot =
  savedPilotFile !== undefined
    ? await (async () => {
        if (
          candidate ||
          managedAcceptanceConfig ||
          !managedCliConfig ||
          !ENTRA_TENANT_ID ||
          !ENTRA_CLIENT_ID ||
          ALLOW_DEV_AUTH ||
          MOCK_DOCKER ||
          !docker ||
          !process.env.AUTOPOD_SAVED_DELEGATION_SANDBOX_TARGET ||
          process.env.AUTOPOD_REPOFIT_WAVE_CANARY === '1'
        )
          throw new Error('saved-delegation-pilot-host-boundary-refused');
        const { composeSavedDelegationPilot, observeSavedPilotWorktree } = await import(
          './orchestration/saved-delegation-pilot.js'
        );
        const { createConfigurationSourceReaders } = await import(
          './configuration/source-readers.js'
        );
        const { createConfigurationStore } = await import('./configuration/configuration-store.js');
        const { createGitHubApiClient } = await import('./github/api-client.js');
        const { createSavedDelegationRegistry } = await import(
          './orchestration/saved-delegation-registry.js'
        );
        const sources = createConfigurationSourceReaders({
          store: createConfigurationStore(db),
          github: createGitHubApiClient(githubAuth),
          skillRoots: [],
        });
        const pilot = await composeSavedDelegationPilot({
          db,
          databasePath: DB_PATH,
          logger,
          issuer: sessionTokenIssuer,
          cli: managedCliConfig,
          providerAccounts: providerAccountStore,
          githubAuth,
          file: savedPilotFile,
          rawAzureTarget: process.env.AUTOPOD_SAVED_DELEGATION_SANDBOX_TARGET,
          ordinarySandboxScope: sandboxContainerManager?.executionResourceScope,
          operatorSandboxScopeDigest: enrollment?.parent?.coding?.sandbox?.resourceScopeDigest,
          credentialsDirectory: process.env.CREDENTIALS_DIRECTORY,
          wakeupJournal: podRepo.sandboxWakeups,
          nativeReview: {
            readPod: (id) => podRepo.getOrThrow(id),
            readLaunch: (id) => configuration.snapshots.get(id),
            reviewer: {
              parentQualification: (...args) =>
                configuration.parentReviewer.parentQualification(...args),
            },
          },
          worktreeDirectory:
            process.env.AUTOPOD_WORKTREE_DIR ?? path.join(os.homedir(), '.autopod', 'worktrees'),
          readBranchHead: sources.branchRevision,
          observeParentSource: async (id) => {
            const pod = podRepo.getOrThrow(id);
            if (!pod.worktreePath) throw new Error('saved-delegation-pilot-worktree-missing');
            return observeSavedPilotWorktree(pod.worktreePath);
          },
        });
        return { pilot, registry: createSavedDelegationRegistry(db, pilot, logger, lifetimeOwner) };
      })()
    : undefined;
const isSavedDelegationPod = (podId: string) =>
  !!db
    .prepare(`SELECT 1 FROM saved_delegation_admissions a
  JOIN parent_managed_runs p ON p.run_id=a.run_id WHERE p.pod_id=?`)
    .get(podId);
const configuration = createHostConfigurationComponents({
  ...(savedPilot && { savedDelegationHost: savedPilot.pilot.launchHost }),
  db,
  logger,
  pods: podRepo,
  accounts: providerAccountStore,
  accountHealth: providerAccountHealth,
  audit: actionAuditRepo,
  cipher: credentialsCipher,
  githubAuth,
  azureDevOpsAuth,
  images: imageBuilder,
  reviewerManager: (target) => containerManagerFactory.get(target),
  readSnapshotArchive: (input) => worktreeManager.readSnapshotArchive(input),
  network: networkManager,
  docker,
  sandboxEnabled: !!sandboxContainerManager,
  sandboxDefaultTier: SANDBOX_TIER ?? DEFAULT_SANDBOX_TIER,
  // The node22 base carries the runtime CLIs and no repository content, so it doubles as the
  // isolated reviewer image when the host file names none. Pinned to its digest per resolution.
  ...(reviewerRegistry
    ? {
        defaultReviewerImage: () =>
          boundedDockerCall(reviewerRegistry.pinnedReference(getConfiguredBaseImage('node22')), {
            label: 'reviewer-image-resolve',
            timeoutMs: 15_000,
          }),
      }
    : {}),
  settings,
  parentCandidate: candidate &&
    candidateBinding && {
      requireLaunch: candidate.requireLaunch,
      assertLaunch: candidateBinding.assertLaunch,
      assertNetworkHeadroom: () =>
        candidate.requireNetworkHeadroom(async () =>
          docker ? (await inspectNetworkCapacity({ docker })).addressPools.free : null,
        ),
    },
  podManager: () => podManager,
  admissionReady: configurationAdmissionReady,
  authorizeParentLaunch: (requestId, principal) =>
    parentManaged?.authorizeLaunch(requestId, principal),
});
await configuration.recover();

podManager = createPodManager({
  retainedCleanupDocker: docker ? createRetainedCleanupDocker(docker, true, db) : undefined,
  launchConfiguration: configuration.launchConfiguration,
  podRepo,
  providerAttemptRepo,
  providerAccountHealth,
  escalationRepo,
  nudgeRepo,
  fixFeedbackRepo,
  validationRepo,
  progressEventRepo,
  profileStore,
  githubAuth,
  azureDevOpsAuth,
  providerAccountStore,
  eventBus,
  eventRepo,
  actionAuditRepo,
  containerManagerFactory,
  worktreeManager,
  runtimeRegistry,
  validationEngine,
  networkManager,
  sidecarManager,
  prManagerFactory,
  actionEngine: actionRegistry,
  enqueueSession: (id) => podQueue.enqueue(id),
  requeueSessionAfterCurrent: (id) => podQueue.requeueAfterCurrent(id),
  clearStuckQueueEntry: (id) => podQueue.clearStuckEntry(id),
  mcpBaseUrl: MCP_BASE_URL,
  daemonConfig: {
    mcpServers: JSON.parse(process.env.DAEMON_MCP_SERVERS ?? '[]'),
    claudeMdSections: JSON.parse(process.env.DAEMON_CLAUDE_MD_SECTIONS ?? '[]'),
    skills: JSON.parse(process.env.DAEMON_SKILLS ?? '[]'),
  },
  pendingRequestsByPod,
  sessionTokenIssuer,
  savedDelegationWorkspace: async (podId, generation) => {
    if (!isSavedDelegationPod(podId)) return undefined;
    if (!savedPilot) throw new Error('saved-delegation-runtime-not-attached');
    return savedPilot.registry.materialize(podId, generation);
  },
  provisionParentSession: async (podId) => {
    if (!isSavedDelegationPod(podId)) return parentManaged?.provision(podId);
    if (!savedPilot) throw new Error('saved-delegation-runtime-not-attached');
    return savedPilot.registry.provision(podId);
  },
  memoryRepo,
  memoryUsageRepo,
  beforeContainerCleanup: (podId) => preCleanupMemoryExtraction(podId),
  pendingOverrideRepo,
  getSecret: (ref: string) => process.env[ref],
  warmImageExists: acr ? (tag: string) => acr.exists(tag) : undefined,
  repoScanner,
  scanRepo,
  qualityScoreRepo,
  screenshotStore,
  hostScreenshotDir: (podId) => hostBrowserRunner.screenshotDir(podId),
  safetyEventsRepo,
  workspaceCheckpointController,
  logger,
});

function makeActionEngine(_profile: PodExecutionSettings) {
  return createActionEngine({
    registry: actionRegistry,
    auditRepo: actionAuditRepo,
    safetyEventsRepo,
    logger,
    podRepo,
    profileStore,
    getSecret: (ref: string) => process.env[ref],
    getGitHubToken: async () => (await githubAuth.resolveCredential()).token,
    getAzureDevOpsToken: () => azureDevOpsAuth.getToken(),
  });
}

// Scheduled jobs
const scheduledJobRepo = createScheduledJobRepository(db);
const scheduledJobTemplateRepo = createScheduledJobTemplateRepository(db);
const scanReportRepo = createScanReportRepository(db);
scanReportRepo.recoverInterrupted();
const scanCoordinator = createScanCoordinator({
  reports: scanReportRepo,
  collector: { auditLockfile: auditNpmLockfile },
  logger,
  async prepare(job, reportId) {
    const config = await configuration.scanLaunches.prepare(job, reportId);
    const source = config.repository?.config;
    if (!source || !job.scan) throw new Error('Scan repository or policy unavailable');
    const repository = new URL(source.remote);
    repository.username = '';
    repository.password = '';
    repository.search = '';
    repository.hash = '';
    if (source.provider === 'github' && repository.hostname !== 'github.com')
      throw new Error('Scan repository host does not match GitHub credential authority');
    const judge =
      job.scan.judgment === 'bounded'
        ? createFrozenScanJudge(config, providerAccountStore, logger, () =>
            configuration.resolution.assertCapabilities(config),
          )
        : undefined;
    const pat =
      source.provider === 'ado'
        ? await azureDevOpsAuth.getToken()
        : source.provider === 'github'
          ? (await githubAuth.resolveCredential()).token
          : undefined;
    const workdir = await worktreeManager.create({
      repoUrl: source.remote,
      branch: `autopod/scan-${reportId}`,
      baseBranch: job.scan.baseRef,
      startBranch: job.scan.headRef,
      sessionId: `scan-${reportId}`,
      pat,
    });
    return {
      workdir: workdir.worktreePath,
      repository: repository.toString(),
      judge,
      cleanup: () => worktreeManager.cleanup(workdir.worktreePath),
    };
  },
});
const scheduledJobManager = createScheduledJobManager({
  launch: configuration.launchScheduled,
  // Until composable admission opens, profile-bound jobs are the only schedules that can run.
  launchAdmissionReady: () => configurationAdmissionReady().ready,
  scheduledJobRepo,
  scheduledJobTemplateRepo,
  scanCoordinator,
  podManager,
  eventBus,
  logger,
});
const scheduledJobScheduler = createScheduledJobScheduler(scheduledJobManager, logger);

// Pod bridge for MCP escalation
const podBridge = createSessionBridge({
  referencePreviews: configuration.routes.referencePreviews,
  scopedTools: (podId) => ({
    ...configuration.scopedTools.get(podId),
    ...parentManaged?.tools(podId),
    ...savedPilot?.registry.tools(podId),
  }),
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
  containerManagerFactory,
  makeActionEngine,
  pendingRequestsByPod,
  logger,
  hostBrowserRunner,
  worktreeManager,
  screenshotStore,
});

// Notifications (opt-in via TEAMS_WEBHOOK_URL)
const notificationConfig: NotificationConfig = TEAMS_WEBHOOK_URL
  ? {
      teams: {
        webhookUrl: TEAMS_WEBHOOK_URL,
        enabledEvents: ['pod_validated', 'pod_failed', 'pod_needs_input', 'pod_error', 'podsitter'],
      },
    }
  : {};

const notificationService = createNotificationService({
  eventBus,
  config: notificationConfig,
  teamsAdapter: createTeamsAdapter(TEAMS_WEBHOOK_URL ?? '', logger),
  rateLimiter: createRateLimiter(),
  sessionLookup: podManager,
  logger,
  screenshotStore,
});
notificationService.start();

// Quality-score recorder: writes one pod_quality_scores row per pod on terminal state.
const qualityScoreRecorder = createQualityScoreRecorder({
  eventBus,
  podRepo,
  eventRepo,
  escalationRepo,
  qualityScoreRepo,
  validationRepo,
  providerAttemptRepo,
  onScorePersisted: (podId) => podManager.refreshReadinessAfterQualityScore(podId),
  logger,
});
function upgradeQualityHistory(
  afterPodId?: string,
  retryAttempt = 0,
  cycleHadFailures = false,
): void {
  const result = qualityScoreRecorder.upgradeHistory(100, afterPodId);
  const hadFailures = cycleHadFailures || result.upgraded < result.selected;
  if (result.selected === 100 && result.lastPodId) {
    setImmediate(() =>
      upgradeQualityHistory(result.lastPodId ?? undefined, retryAttempt, hadFailures),
    );
  } else if (hadFailures && retryAttempt < 2) {
    const retryDelayMs = (retryAttempt + 1) * 1_000;
    setTimeout(() => upgradeQualityHistory(undefined, retryAttempt + 1), retryDelayMs);
  }
}
upgradeQualityHistory();
qualityScoreRecorder.start();

// Memory candidate recorder: background LLM extraction of durable lessons from
// agent pod outcomes. Fail-soft — never affects pod lifecycle.
const memoryCandidateRecorder = createMemoryCandidateRecorder({
  launchContext: (pod) => podManager.getLaunchMemoryContext(pod),
  eventBus,
  podRepo,
  profileStore,
  candidateRepo: memoryCandidateRepo,
  attemptRepo: memoryExtractionAttemptRepo,
  memoryRepo,
  eventRepo,
  escalationRepo,
  validationRepo,
  providerAttemptRepo,
  containerManagerFactory,
  logger,
});
if (!candidate) {
  preCleanupMemoryExtraction = (podId) => memoryCandidateRecorder.extractNow(podId);
  memoryCandidateRecorder.start();
}

// Issue watcher (polls GitHub Issues / ADO Work Items for labeled issues)
import { createIssueWatcherRepository } from './issue-watcher/issue-watcher-repository.js';
import { createIssueWatcherService } from './issue-watcher/issue-watcher-service.js';

const issueWatcherRepo = createIssueWatcherRepository(db);
const ISSUE_WATCHER_POLL_INTERVAL = Number.parseInt(
  process.env.ISSUE_WATCHER_POLL_INTERVAL_MS ?? '60000',
  10,
);
const issueWatcherService = createIssueWatcherService({
  launches: configuration.watcherLaunches,
  profileStore,
  podManager,
  eventBus,
  issueWatcherRepo,
  safetyEventsRepo,
  logger,
  pollIntervalMs: ISSUE_WATCHER_POLL_INTERVAL,
  githubAuth,
  azureDevOpsAuth,
});
if (!candidate) issueWatcherService.start();

const podsitterActionExecutor = new PodsitterActionExecutor(podsitterRepo, podManager, {
  async dismissValidationFinding(podId, findingId, reason) {
    pendingOverrideRepo.enqueue(podId, {
      findingId,
      description: findingId,
      action: 'dismiss',
      reason,
    });
    const pod = podManager.getSession(podId);
    if (pod.status === 'review_required') await podManager.applyOverridesInstant(podId);
  },
  async report(podId, message, actor) {
    await podManager.sendMessage(podId, `[Podsitter report] ${message}`, actor);
  },
});
const podsitterEvidenceProvider = createDaemonPodsitterEvidenceProvider({
  podManager,
  eventRepo,
  escalationRepo,
  providerAttemptRepo,
  repository: podsitterRepo,
  containerManagerFactory,
  profileStore,
  worktreeManager,
  logger: logger.child({ component: 'podsitter-evidence' }),
});
const podsitterService = createPodsitterService({
  repository: podsitterRepo,
  evidenceProvider: podsitterEvidenceProvider,
  decisionRunner: systemDecisionRunner,
  actionExecutor: podsitterActionExecutor,
  eventBus,
  logger: logger.child({ component: 'podsitter' }),
  executionTarget: systemDecisionExecutionTarget,
  probeProvider: (configuration) => {
    const target = configuration.decisionTarget;
    if (!target) throw new Error('Podsitter provider probe requires a decision target');
    const signature = `provider-probe-${randomBytes(8).toString('hex')}`;
    return systemDecisionRunner.run({
      decisionId: signature,
      auditDecisionId: null,
      providerAccountId: target.providerAccountId,
      runtime: target.runtime,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      prompt: `Return exactly one PodsitterDecision v1 JSON object with attentionSignature "${signature}", action "no_action", empty arguments, a short reason, no evidenceRefs, confidence "high", empty remainingRisk, and stopCondition "probe complete".`,
      contractVersion: 1,
      executionTarget: systemDecisionExecutionTarget,
      timeoutMs: 5 * 60_000,
    });
  },
  reapLeakedSandboxes: () => systemDecisionRunner.reapLeakedRuns(),
});
if (!candidate) {
  await podsitterService.start().catch((err) => {
    logger.error({ err }, 'Podsitter startup reconciliation failed');
  });
}
const separateProfiles = parseManagedProfileSetConfig(process.env.AUTOPOD_OPERATOR_PROFILE_SET);
const operatorProfiles = separateProfiles ?? managedProfileSetConfig;
const partition = operatorPartition(
  enrollment,
  managedCliConfig,
  managedProfileSetConfig,
  separateProfiles,
  !!candidate,
);
if (
  enrollment &&
  (!managedCliConfig ||
    !operatorProfiles ||
    operatorProfiles.catalogArtifacts ||
    !ENTRA_TENANT_ID ||
    !ENTRA_CLIENT_ID ||
    ALLOW_DEV_AUTH ||
    MOCK_DOCKER ||
    process.env.AUTOPOD_REPOFIT_WAVE_CANARY === '1')
)
  throw new Error('operator-production-boundaries-required');
const signedRun =
  partition?.run ??
  (savedPilot && enrollment && managedCliConfig && operatorProfiles
    ? operatorRunId(
        enrolledOperator(enrollment, managedCliConfig, operatorProfiles),
        enrollment.slot,
      )
    : undefined);
const coexistence =
  savedPilot &&
  createManagedLaneOwnership(db, {
    ordinaryInstallations: managedProfileSetConfig
      ? (managedCliConfig?.bindings.map((binding) => binding.installationId) ?? [])
      : [],
    signedRun,
    savedOwnerDigest: delegationOwnerDigest(savedPilot.pilot.principal),
    separateSignedRuntime: Boolean(partition),
  });
coexistence?.assertRecovery();
if (partition || coexistence) assertOperatorRecovery(db, signedRun ?? null, !!savedPilot);
const ordinaryInstallation = coexistence?.ordinaryRuntime ?? partition?.ordinary;
const profileRuntime = managedProfileSetConfig
  ? composeManagedProfileSet(managedProfileSetConfig, managedCliConfig, {
      ownsInstallation: ordinaryInstallation,
      db,
      databasePath: DB_PATH,
      manager:
        managedProfileSetConfig.profiles[0]?.profileSnapshot.route.executionTarget === 'local'
          ? containerManager
          : sandboxContainerManager,
      networkManager,
      providerAccounts: providerAccountStore,
      githubAuth,
    })
  : undefined;

const legacyManagedRuntime = managedAcceptanceConfig
  ? composeManagedAcceptance(managedAcceptanceConfig, managedCliConfig, {
      db,
      databasePath: DB_PATH,
      manager: sandboxContainerManager,
      providerAccounts: providerAccountStore,
    })
  : profileRuntime;
const managedRuntime =
  managedProfileSetConfig?.catalogArtifacts && profileRuntime
    ? composeManagedCatalog(managedProfileSetConfig, profileRuntime, {
        ownsInstallation: ordinaryInstallation,
        db,
        databasePath: DB_PATH,
        manager:
          managedProfileSetConfig.profiles[0]?.profileSnapshot.route.executionTarget === 'local'
            ? containerManager
            : sandboxContainerManager,
        networkManager,
        providerAccounts: providerAccountStore,
        githubAuth,
        catalog: configuration.store,
        worktrees: worktreeManager,
      })
    : legacyManagedRuntime;
const sandboxCoding = enrollment?.parent?.coding?.sandbox;
if (sandboxCoding && partition?.target !== 'sandbox')
  throw new Error('parent-sandbox-coding-runtime-mismatch');
// The ordinary manager, router and reapers never receive the operator target.
const operatorSandboxManager =
  composeOperatorSandboxTarget(process.env.AUTOPOD_OPERATOR_SANDBOX_TARGET, sandboxCoding, logger, {
    managedDatabase: db,
    wakeupJournal: podRepo.sandboxWakeups,
  }) ?? sandboxContainerManager;
const separateRuntime =
  separateProfiles && partition && managedCliConfig
    ? composeManagedProfileSet(
        separateProfiles,
        {
          bindings: managedCliConfig.bindings,
          artifactDirectory: path.join(
            path.dirname(fs.realpathSync(DB_PATH)),
            'managed',
            'operator-artifacts',
          ),
        },
        {
          db,
          databasePath: DB_PATH,
          manager: partition.target === 'sandbox' ? operatorSandboxManager : containerManager,
          sandboxCheckpoints: partition.target === 'sandbox',
          sandboxCoding,
          networkManager,
          providerAccounts: providerAccountStore,
          githubAuth,
          ownsInstallation: partition.operator,
        },
      )
    : undefined;
const operatorRuns = enrollment
  ? composeOperatorEnrollment(enrollment, {
      db,
      databasePath: DB_PATH,
      isolatedArtifacts: !!partition,
      savedDelegationRecovery: Boolean(coexistence),
      parentHostGates: candidateBinding?.ports,
      trustedEvaluatorPins:
        candidate?.pins ??
        (sandboxCoding
          ? await (
              await import('./orchestration/evaluator-public-pins.js')
            ).readEvaluatorPublicPins(process.env.AUTOPOD_EVALUATOR_PUBLIC_POLICY)
          : undefined),
      evaluatorFetch:
        sandboxCoding?.authorizeEvaluatorDispatch && enrollment.parent?.coding?.evaluation
          ? await (
              await import('./orchestration/parent-evaluator-tls.js')
            ).loadParentEvaluatorTlsFetch(
              enrollment.parent.coding.evaluation,
              process.env.CREDENTIALS_DIRECTORY,
            )
          : undefined,
      evaluatorDispatchKeys: sandboxCoding?.authorizeEvaluatorDispatch
        ? await (
            await import('./orchestration/parent-evaluator-dispatch.js')
          ).readEvaluatorDispatchKeys(process.env.CREDENTIALS_DIRECTORY)
        : undefined,
      profiles: operatorProfiles,
      cli: managedCliConfig,
      runtime: separateRuntime ?? profileRuntime,
      bindCodex: (pin) =>
        bindInspectionCodex(pin, providerAccountStore, providerAccountHealth, logger),
      bind: (pin) =>
        bindHostedControllerProfile(
          pin,
          configuration.store,
          providerAccountStore,
          providerAccountHealth,
          logger,
        ),
    })
  : undefined;
if (!operatorRuns) {
  assertOperatorRecovery(db, null, !!savedPilot);
}
if (!operatorRuns || separateRuntime) await managedRuntime?.resume();
if (operatorRuns?.slots.some((s) => s.parent)) {
  const { ParentManagedLaunch } = await import('./orchestration/parent-managed-launch.js');
  parentManaged = new ParentManagedLaunch(operatorRuns, sessionTokenIssuer, (id) =>
    podRepo.getOrThrow(id),
  );
}

const namedRunnerRegistry = namedRunnerConfig
  ? createNamedRunnerRegistry(db, namedRunnerConfig.approvedImage)
  : undefined;
const namedRunners =
  namedRunnerConfig && namedRunnerRegistry
    ? {
        registry: namedRunnerRegistry,
        privateListener: await createNamedRunnerPrivateServer(
          namedRunnerConfig,
          namedRunnerRegistry,
          authModule,
        ),
      }
    : undefined;

// Server
const inventoryScope = sandboxContainerManager?.executionResourceScope;
const inventoryCollector = sandboxContainerManager?.runtimeInventoryCollector();
// docker-modem caches the socket selected by the existing startup calls.
const inventorySocket: unknown =
  !candidate && docker && 'socketPathCache' in docker.modem
    ? docker.modem.socketPathCache
    : undefined;
const observeDockerInventory =
  !candidate && docker
    ? createDockerRuntimeInventory({
        socketPath: typeof inventorySocket === 'string' ? inventorySocket : undefined,
        engine: inventoryDockerEngine,
        readClaims: (engine) => readDockerRuntimeClaims(db, engine),
      })
    : undefined;
const runtimeInventory = createRuntimeInventory({
  azure:
    !candidate && inventoryScope && inventoryCollector
      ? { scope: inventoryScope, collector: inventoryCollector }
      : undefined,
  readClaims: (scope) => readRuntimeClaims(db, scope),
  docker: observeDockerInventory,
});
const observerReadiness = createHostedRestartObserverReadiness(process.env);
const app = await createServer({
  hostedRestartObserver: observerReadiness.health,
  runtimeInventory,
  namedRunners,
  parentManaged:
    parentManaged && savedPilot
      ? combineParentLanes(db, parentManaged, savedPilot.registry)
      : (parentManaged ?? savedPilot?.registry),
  configuration: {
    ...configuration.routes,
    ...(candidate &&
      enrollment?.parent &&
      parentManaged && {
        candidateOwnerStatus: parentManaged.inspectLaunchOwner.bind(
          parentManaged,
          enrollment.parent.requestId,
        ),
      }),
  },
  pim: configuration.scopedTools.pimRoutes,
  authModule,
  operatorRuns: operatorRuns && {
    ...operatorRuns,
    lifetimeOwner,
    watchdog: separateRuntime && {
      service: separateRuntime.components.service,
      finishOutputs: () => separateRuntime.components.pipeline.tick(),
    },
  },
  managed: candidate
    ? undefined
    : (managedRuntime ??
      (savedPilot ? undefined : composeDarkManagedCli(managedCliConfig, db, DB_PATH))),
  podManager,
  profileStore,
  providerAccountStore,
  providerAccountHealth,
  podsitterRepository: podsitterRepo,
  podsitterService,
  systemDecisionExecutionTarget,
  systemDecisionHostedImage: process.env.AUTOPOD_SYSTEM_DECISION_IMAGE,
  worktreeManager,
  eventBus,
  eventRepo,
  podRepo,
  escalationRepo,
  qualityScoreRepo,
  validationRepo,
  podBridge,
  pendingRequestsByPod,
  containerManagerFactory,
  docker,
  db,
  podQueue,
  maxConcurrency: MAX_CONCURRENCY,
  imageBuilder,
  githubAuth,
  azureDevOpsAuth,
  actionRegistry,
  actionAuditRepo,
  sessionTokenIssuer,
  memoryRepo,
  memoryCandidateRepo,
  memoryExtractionAttemptRepo,
  memoryUsageRepo,
  pendingOverrideRepo,
  scheduledJobManager,
  scanOperatorService: createScanOperatorService({
    configuration: configuration.scanLaunches,
    reports: scanReportRepo,
    jobs: scheduledJobRepo,
    profiles: profileStore,
    pods: podManager,
  }),
  safetyEventsRepo,
  issueWatcherRepo,
  screenshotStore,
  tokenTelemetryRepair,
  unmeasuredUsageAcceptance,
  logLevel: LOG_LEVEL,
  prettyLog: IS_DEV,
  onShutdown: () => void shutdown('API'),
  modelManager,
  securityMlEnabled,
  backupManager,
  processHealth: daemonRun.health,
});

const sandboxTerminalReaper =
  !candidate && sandboxContainerManager
    ? new SandboxTerminalReaper({
        podRepo,
        sandboxContainerManager,
        logger: logger.child({ component: 'sandbox-terminal-reaper' }),
      })
    : null;
const sandboxTerminalReaperTimer = sandboxTerminalReaper
  ? setInterval(() => {
      void sandboxTerminalReaper.runSweep().catch((err) => {
        logger.error({ err }, 'Periodic terminal sandbox reaping failed');
      });
    }, SANDBOX_TERMINAL_REAPER_INTERVAL_MS)
  : null;
sandboxTerminalReaperTimer?.unref();

// Platform-side counterpart: deletes autopod sandboxes that no pod row
// references at all. The terminal reaper walks from the DB and so cannot see a
// sandbox whose pod row is gone, whose container_id was cleared, or that was
// never recorded — and an unreferenced sandbox bills cold storage forever.
const sandboxOrphanReaper =
  !candidate && sandboxContainerManager
    ? new SandboxOrphanReaper({
        podRepo,
        sandboxContainerManager,
        minAgeMs: SANDBOX_ORPHAN_REAPER_MIN_AGE_MS,
        logger: logger.child({ component: 'sandbox-orphan-reaper' }),
      })
    : null;
const sandboxOrphanReaperTimer = sandboxOrphanReaper
  ? setInterval(() => {
      void sandboxOrphanReaper.runSweep().catch((err) => {
        logger.error({ err }, 'Periodic orphaned sandbox reaping failed');
      });
    }, SANDBOX_ORPHAN_REAPER_INTERVAL_MS)
  : null;
sandboxOrphanReaperTimer?.unref();

// Prepared-dependency snapshots (#644) live only between a continuation teardown and the
// next provisioning. Remove any whose pod is missing or settled, or that went stale.
const sweepPreparedDependencies = (phase: string) =>
  sweepPreparedDependencySnapshots((id) => podRepo.getOrThrow(id))
    .then((removed) => {
      if (removed.length)
        logger.info({ removed, phase }, 'Removed stale prepared dependency snapshots');
    })
    .catch((err) => logger.warn({ err, phase }, 'Prepared dependency snapshot sweep failed'));
void sweepPreparedDependencies('startup');
const preparedDependencySweepTimer = setInterval(
  () => void sweepPreparedDependencies('periodic'),
  15 * 60 * 1000,
);
preparedDependencySweepTimer.unref();

// Start listening
try {
  if (savedPilot) {
    app.addHook('onReady', async () => {
      await savedPilot.pilot.openReviewBroker();
      try {
        await savedPilot.registry.start();
      } catch (error) {
        await savedPilot.pilot.closeReviewBroker();
        throw error;
      }
    });
    app.addHook('onClose', async () => {
      try {
        await savedPilot.registry.close();
      } finally {
        await savedPilot.pilot.closeReviewBroker();
      }
    });
  }
  await app.listen({ port: PORT, host: HOST });
  app.log.info({ port: PORT, host: HOST }, 'Autopod daemon started');
} catch (err) {
  app.log.fatal(err, 'Failed to start daemon');
  process.exit(1);
}

const stopDelayMonitor = candidate ? undefined : startEventLoopDelayMonitor(logger);
const hostedSandboxManager = sandboxContainerManager;
const hostedAzureManager = observerReadiness.enabled.azure ? hostedSandboxManager : undefined;
const observeHostedInventory =
  observerReadiness.enabled.inventory &&
  observeDockerInventory &&
  !managedRuntime &&
  !savedPilot &&
  !partition &&
  !namedRunners &&
  !separateRuntime &&
  operatorSandboxManager === sandboxContainerManager
    ? async () => {
        const [azure, docker] = await Promise.all([
          runtimeInventory.observeAzure(),
          observeDockerInventory(),
        ]);
        return {
          azure: hostedSandboxManager ? azure : null,
          azureScope: inventoryScope ?? null,
          docker,
          dockerEngine: inventoryDockerEngine,
          dockerSocket: inventorySocket,
        };
      }
    : undefined;
const hostedRestartObserver =
  !candidate && process.platform === 'linux' && (hostedAzureManager || observeHostedInventory)
    ? await import('./pods/hosted-restart-observer.js')
        .then(({ startHostedRestartObserver }) =>
          startHostedRestartObserver(
            DB_PATH,
            db,
            hostedAzureManager,
            (id) => {
              podRepo.assertFailureCloseoutSettled(id);
              podRepo.validationExecutions?.assertTaskSettled(id);
              return podManager.isHostedRestartIdle(id);
            },
            observeHostedInventory,
            (id) => {
              // Version 1 supplies physical evidence to the DB-bound gate.
              // Version 2 keeps its independent validation-settlement guard.
              podRepo.operatorDisposals?.assertProviderAccountingFenced(id);
              podRepo.assertFailureCloseoutSettled(id, undefined, 'execution-observation');
              return podManager.isHostedRestartIdle(id);
            },
          ),
        )
        .catch(() => {
          logger.warn('Hosted restart observer unavailable');
          return undefined;
        })
    : undefined;

if (hostedRestartObserver) {
  observerReadiness.recordStart(hostedRestartObserver, {
    azure: !!hostedAzureManager,
    inventory: !!observeHostedInventory,
  });
}

// Explicit owner-only one-shot. No HTTP trigger, profile workflow, startup retry or live DB fixture rows.
if (process.env.AUTOPOD_REPOFIT_WAVE_CANARY === '1') {
  void (async () => {
    const { createConfigurationStore } = await import('./configuration/configuration-store.js');
    const { bindCanaryProfile } = await import('./orchestration/canary-profile.js');
    const { runHostedWaveCanary } = await import('./orchestration/hosted-wave-canary.js');
    const provider = bindCanaryProfile(
      createConfigurationStore(db),
      providerAccountStore,
      providerAccountHealth,
      logger,
    );
    const result = await runHostedWaveCanary(
      {
        databasePath: path.resolve(DB_PATH),
        migrations: migrationsDir,
        socket: process.env.AUTOPOD_MANAGED_DOCKER_SOCKET ?? '',
        image: process.env.AUTOPOD_WAVE_DOCKER_IMAGE ?? '',
      },
      provider,
    );
    logger.info(result, 'repofit wave canary passed');
  })().catch(() =>
    logger.warn(
      'repofit wave canary did not pass; inspect the private canary ledger before any new attempt',
    ),
  );
}

// Background warmup of ML detectors so /health reports a real status and the
// first scan doesn't pay the model-load cost. Errors are already logged inside
// model-manager; we just emit a single line summary on completion so an
// operator who didn't read the warn lines still sees what loaded.
if (securityMlEnabled && modelManager) {
  void Promise.allSettled([
    modelManager.getInjectionClassifier(),
    modelManager.getPiiClassifier(),
  ]).then(() => {
    const status = modelManager.getStatus();
    const degraded = status.injection === 'failed' || status.pii === 'failed';
    if (degraded) {
      logger.error(
        { detectors: status },
        'Security ML degraded — at least one classifier failed to load. Coverage is reduced.',
      );
    } else {
      logger.info({ detectors: status }, 'Security ML detectors loaded');
    }
  });
}

// Start screenshot retention sweeper — runs immediately then hourly
if (!candidate) screenshotRetention.start();

// An interrupted verification authorizes reads only. A candidate has no custody of the fleet.
if (!candidate) {
  void podManager.resumeInterruptedDisposalVerifications().catch((err) => {
    logger.error({ err }, 'Startup disposal verification did not finish');
  });
}

// Start scheduled job scheduler AFTER server is listening
if (!candidate) scheduledJobScheduler.start();

// Reconcile only the ordinary sandbox fleet; candidate allocations are operator-owned.
if (!candidate && sandboxContainerManager) {
  const { reconcileSandboxSessions } = await import('./pods/reconciler.js');
  await workspaceCheckpointController.reconcileIncomplete();
  reconcileSandboxSessions({
    podRepo,
    eventBus,
    sandboxContainerManager,
    preserveWorkspace: (id) => podManager.preserveWorkspace(id, 'daemon restart'),
    quiesceSandboxAgent: (id) => podManager.quiesceSandboxAgent(id),
    suspendSandbox: (id) => podManager.suspendSandboxForRecovery(id),
    reconcileInfrastructureBlocker: (id) => podManager.reconcileInfrastructureBlocker(id),
    enqueueSession: (id) => podQueue.enqueue(id),
    restartCause: daemonRun.unexpectedRestart ?? undefined,
    logger,
  }).catch((err) => {
    logger.error({ err }, 'Sandbox pod reconciliation failed');
  });
  void sandboxTerminalReaper?.runSweep().catch((err) => {
    logger.error({ err }, 'Startup terminal sandbox reaping failed');
  });
  void sandboxOrphanReaper?.runSweep().catch((err) => {
    logger.error({ err }, 'Startup orphaned sandbox reaping failed');
  });
}

// Reconcile local pods. Must complete BEFORE rehydrateDependentSessions runs:
// rehydrate enqueues queued series-dep pods, processPod synchronously transitions
// them queued→provisioning, and reconcile then iterates `provisioning` status
// and kills any pod whose worktree doesn't exist yet — exactly the state a
// freshly-enqueued pod is in for the first few milliseconds. Awaiting here
// drains reconcile fully before rehydrate touches the queue.
if (!candidate)
  try {
    const { reconcileLocalSessions } = await import('./pods/local-reconciler.js');
    const result = await reconcileLocalSessions({
      podRepo,
      readNativeGoal: configuration.launchConfiguration.goals?.get,
      finishCancelledGoal: (id) => podManager.killSession(id),
      reconcileInfrastructureBlocker: (id) => podManager.reconcileInfrastructureBlocker(id),
      eventBus,
      containerManager,
      enqueueSession: (id) => podQueue.enqueue(id),
      validationRepo,
      cleanupPodResources: (id) => podManager.cleanupPodResourcesForRecovery(id),
      logger,
    });
    if (result.recovered.length > 0) {
      logger.info({ recovered: result.recovered }, 'Local pods recovered');
    }
    if (result.killed.length > 0) {
      logger.warn({ killed: result.killed }, 'Unrecoverable local pods killed');
    }
  } catch (err) {
    logger.error({ err }, 'Local pod reconciliation failed');
  }

// Prune orphan pod networks and sidecars left behind by a previous crashed run.
// Runs after pod reconciliation so the active pod ID set reflects the true state.
// A separate candidate DB has no authority over other containers' networks or sidecars.
if (!candidate) {
  const activePodIds = new Set([
    ...podRepo.listNonTerminalPodIds(),
    ...(podRepo.deliveryCleanupHolds?.podIds() ?? []),
  ]);
  if (networkManager) {
    networkManager
      .reconcileOrphanNetworks(activePodIds)
      .then((pruned) => {
        if (pruned > 0) logger.info({ pruned }, 'Startup: pruned orphan pod networks');
      })
      .catch((err) => {
        logger.error({ err }, 'Network orphan reconciliation failed');
      });
  }
  if (sidecarManager) {
    sidecarManager
      .reconcileOrphans(activePodIds)
      .then((reaped) => {
        if (reaped > 0) logger.info({ reaped }, 'Startup: reaped orphan sidecars');
      })
      .catch((err) => {
        logger.error({ err }, 'Sidecar orphan reconciliation failed');
      });
  }
}

// Re-trigger any queued series pods whose parents are already done (e.g. after
// a daemon restart or after the approveSession bug that omitted this call).
if (!candidate) podManager.rehydrateDependentSessions();

// Watchdog: auto-fail running pods whose agent stream went silent so the
// concurrency slot frees up. Threshold via AUTOPOD_STUCK_RUNNING_THRESHOLD_MS.
if (!candidate) podManager.startStuckPodWatchdog();

// Sleep detector: publishes host.resumed events when the daemon's event loop
// resumes after a long process suspension (laptop sleep). Drives wake-recovery
// in pod-manager (brief 02). Threshold via AUTOPOD_SLEEP_DETECT_THRESHOLD_MS.
const { startSleepDetector } = await import('./pods/sleep-detector.js');
const stopSleepDetector = candidate ? undefined : startSleepDetector(eventBus, logger);

// Graceful shutdown
async function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down...');
  // Recorded first: a process killed while draining was still stopped on purpose.
  daemonRun.markStopRequested();

  // Stop accepting new requests
  hostedRestartObserver?.close();
  await app.close();

  // Stop notifications, quality recorder, memory recorder, issue watcher, and screenshot retention
  notificationService.stop();
  qualityScoreRecorder.stop();
  memoryCandidateRecorder.stop();
  issueWatcherService.stop();
  await podsitterService.stop();
  screenshotRetention.stop();

  // Stop scheduled job scheduler
  scheduledJobScheduler.stop();

  // Stop perf-mark cleaner
  clearInterval(perfClearTimer);
  if (systemSandboxReaper) clearInterval(systemSandboxReaper);
  if (sandboxTerminalReaperTimer) clearInterval(sandboxTerminalReaperTimer);
  if (sandboxOrphanReaperTimer) clearInterval(sandboxOrphanReaperTimer);
  clearInterval(preparedDependencySweepTimer);

  // Stop the stuck-pod watchdog and sleep detector
  podManager.stopStuckPodWatchdog();
  stopSleepDetector?.();
  stopDelayMonitor?.();

  // Drain pod queue
  await podQueue.drain();

  // Stop backup manager (must precede db.close)
  await backupManager.stop();

  // Close request-time provider gateways before their durable database closes.
  separateRuntime?.close();
  managedRuntime?.close();

  // Close database
  sandboxContainerManager?.stopComputeObservations();
  db.close();
  lifetimeOwner.close();

  logger.info('Shutdown complete');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
