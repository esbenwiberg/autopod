import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BackupHealth, DaemonProcessHealth, DockerNetworkCapacity } from '@autopod/shared';
import type Database from 'better-sqlite3';
import type Dockerode from 'dockerode';
import type { FastifyInstance } from 'fastify';
import { inspectNetworkCapacity } from '../../containers/docker-network-capacity.js';
import type { DbBackupManager } from '../../db/backup.js';
import type { HostedRestartObserverHealth } from '../../pods/hosted-restart-observer-readiness.js';
import type { PodQueue } from '../../pods/index.js';
import { daemonRelease } from '../../release.js';
import type { ModelManager } from '../../security/model-manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read version from package.json at module load time.
// Tries multiple paths because tsup bundles into dist/index.js (1 dir up)
// while source runs from src/api/routes/ (3 dirs up).
function readVersion(): string {
  const candidates = [
    resolve(__dirname, '../package.json'), // bundled: dist/ -> daemon/
    resolve(__dirname, '../../../package.json'), // source: src/api/routes/ -> daemon/
  ];
  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(candidate, 'utf-8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === '@autopod/daemon' && pkg.version) {
        return pkg.version;
      }
    } catch {
      // try next candidate
    }
  }
  return '0.0.0';
}

const VERSION = readVersion();

export interface HealthDeps {
  onShutdown?: () => void;
  docker?: Dockerode;
  db?: Database.Database;
  podQueue?: PodQueue;
  maxConcurrency?: number;
  modelManager?: ModelManager;
  securityMlEnabled?: boolean;
  backupManager?: DbBackupManager;
  /** Current process memory and how the previous daemon process ended. */
  processHealth?: () => DaemonProcessHealth;
  hostedRestartObserver?: () => HostedRestartObserverHealth;
}

export function healthRoutes(app: FastifyInstance, deps: HealthDeps = {}): void {
  const { onShutdown, docker, db, podQueue, maxConcurrency, modelManager, securityMlEnabled } =
    deps;

  app.get('/health', { config: { auth: false } }, async (request, reply) => {
    const { detail } = request.query as { detail?: string };

    if (detail !== undefined && detail !== 'full') {
      return reply.status(400).send({
        error: `Unknown detail value: "${detail}". Supported values: "full"`,
      });
    }

    const start = performance.now();
    let backup: BackupHealth = { state: 'unavailable' };
    try {
      const backupStatus = deps.backupManager?.getStatus();
      if (backupStatus)
        backup = {
          state: backupStatus.state as BackupHealth['state'],
          sourceIdentity: backupStatus.sourceIdentity,
          ageMs: backupStatus.ageMs,
          lastCompletedAt: backupStatus.latest?.completedAt ?? null,
          availableBytes: backupStatus.availableBytes,
          requiredBytes: backupStatus.requiredBytes,
          snapshotIntegrity: backupStatus.latest ? 'verified' : 'unverified',
        };
    } catch {
      backup = { state: 'failed' };
    }
    const response = {
      status: 'ok',
      backup,
      version: VERSION,
      release: daemonRelease,
      timestamp: new Date().toISOString(),
      requestDurationMs: 0,
    };
    response.requestDurationMs = Math.round((performance.now() - start) * 100) / 100;

    if (detail !== 'full') {
      return response;
    }

    // Full diagnostics
    let dockerConnected = false;
    let containersRunning = 0;
    if (docker) {
      try {
        await docker.ping();
        dockerConnected = true;
        const containers = await docker.listContainers();
        containersRunning = containers.length;
      } catch {
        dockerConnected = false;
      }
    }

    // Bridge address-pool pressure: retained checkpoint networks are never
    // pruned, so exhaustion blocks every new local pod (issue #565).
    let networks: DockerNetworkCapacity | { error: string } | undefined;
    if (docker && dockerConnected) {
      try {
        networks = await inspectNetworkCapacity({ docker, db });
      } catch {
        networks = { error: 'Docker network capacity unavailable' };
      }
    }
    const networksCritical =
      !!networks && 'severity' in networks && networks.severity === 'critical';

    let dbConnected = false;
    let migrationsApplied = 0;
    if (db) {
      try {
        db.prepare('SELECT 1').get();
        dbConnected = true;
        const row = db.prepare('SELECT COUNT(*) as count FROM schema_version').get() as {
          count: number;
        };
        migrationsApplied = row.count;
      } catch {
        dbConnected = false;
      }
    }

    const activeSessions = podQueue?.processing ?? 0;
    const queuedSessions = podQueue?.pending ?? 0;

    // Surface ML detector load status. When the flag is on, any classifier in
    // 'failed' state is degraded coverage that an operator should see — this
    // is the "shout when a model didn't load" signal.
    const securityMlStatus = securityMlEnabled
      ? (modelManager?.getStatus() ?? { injection: 'unloaded', pii: 'unloaded' })
      : null;
    const securityMlDegraded =
      securityMlStatus !== null &&
      (securityMlStatus.injection === 'failed' || securityMlStatus.pii === 'failed');

    return {
      status:
        securityMlDegraded ||
        networksCritical ||
        (db && !dbConnected) ||
        (docker && !dockerConnected) ||
        (deps.backupManager && backup.state !== 'fresh')
          ? 'degraded'
          : 'ok',
      backup,
      version: VERSION,
      release: daemonRelease,
      uptime_seconds: Math.floor(process.uptime()),
      ...(deps.processHealth ? { process: deps.processHealth() } : {}),
      ...(deps.hostedRestartObserver && { hostedRestartObserver: deps.hostedRestartObserver() }),
      docker: {
        connected: dockerConnected,
        containers_running: containersRunning,
        ...(networks ? { networks } : {}),
      },
      database: {
        connected: dbConnected,
        migrations_applied: migrationsApplied,
      },
      queue: {
        active_sessions: activeSessions,
        queued_sessions: queuedSessions,
        max_concurrency: maxConcurrency ?? 3,
      },
      security_ml: securityMlEnabled
        ? {
            enabled: true,
            degraded: securityMlDegraded,
            detectors: securityMlStatus,
          }
        : { enabled: false },
    };
  });

  app.get('/version', { config: { auth: false } }, async () => {
    return { version: VERSION, release: daemonRelease };
  });

  if (onShutdown) {
    app.post('/shutdown', async (_request, reply) => {
      reply.status(202).send({ ok: true, message: 'Shutting down...' });
      // Defer so the response is sent before shutdown begins
      setImmediate(onShutdown);
    });
  }
}
