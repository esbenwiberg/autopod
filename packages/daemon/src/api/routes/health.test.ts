import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbBackupManager } from '../../db/backup.js';
import { createHostedRestartObserverReadiness } from '../../pods/hosted-restart-observer-readiness.js';
import { healthRoutes } from './health.js';

describe('healthRoutes', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    app = Fastify();
    healthRoutes(app);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('GET /health (basic — no query param)', () => {
    it('returns status ok', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('ok');
    });

    it('returns version', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.json().version).toBe('0.0.1');
    });

    it('returns timestamp as ISO string', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      const body = res.json();
      expect(body.timestamp).toBeDefined();
      expect(() => new Date(body.timestamp)).not.toThrow();
    });

    it('returns requestDurationMs as a number', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      const body = res.json();
      expect(body).toHaveProperty('requestDurationMs');
      expect(typeof body.requestDurationMs).toBe('number');
      expect(body.requestDurationMs).toBeGreaterThanOrEqual(0);
    });

    it('does not include diagnostic fields', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      const body = res.json();
      expect(body).not.toHaveProperty('uptime_seconds');
      expect(body).not.toHaveProperty('docker');
      expect(body).not.toHaveProperty('database');
      expect(body).not.toHaveProperty('queue');
    });
  });

  describe('GET /health?detail=full', () => {
    let appWithDeps: ReturnType<typeof Fastify>;
    let db: Database.Database;

    beforeEach(async () => {
      db = new Database(':memory:');
      db.pragma('foreign_keys = ON');
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_version (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(1);
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(2);

      const mockDocker = {
        ping: vi.fn().mockResolvedValue(undefined),
        listContainers: vi.fn().mockResolvedValue([{}, {}]), // 2 containers
      } as unknown as import('dockerode').default;

      const mockQueue = {
        pending: 1,
        processing: 2,
        enqueue: vi.fn(),
        drain: vi.fn(),
      };

      appWithDeps = Fastify();
      healthRoutes(appWithDeps, {
        docker: mockDocker,
        db,
        podQueue: mockQueue,
        maxConcurrency: 5,
      });
      await appWithDeps.ready();
    });

    afterEach(async () => {
      await appWithDeps.close();
      db.close();
    });

    it('returns 200 with all required fields', async () => {
      const res = await appWithDeps.inject({ method: 'GET', url: '/health?detail=full' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('ok');
      expect(body.version).toBe('0.0.1');
      expect(typeof body.uptime_seconds).toBe('number');
      expect(body.uptime_seconds).toBeGreaterThanOrEqual(0);
    });

    it('reports process memory and how the previous daemon process ended', async () => {
      const processHealth = {
        rssBytes: 512,
        hostMemoryBytes: 4096,
        previousRun: {
          ended: 'unexpected' as const,
          startedAt: '2026-12-01T10:58:00.000Z',
          lastSeenAt: '2026-12-01T11:28:40.000Z',
          rssBytes: 3900,
          hostMemoryBytes: 4096,
        },
      };
      const reporting = Fastify();
      healthRoutes(reporting, { processHealth: () => processHealth });
      await reporting.ready();
      try {
        const full = await reporting.inject({ method: 'GET', url: '/health?detail=full' });
        expect(full.json().process).toEqual(processHealth);
        // The unauthenticated summary stays minimal.
        const basic = await reporting.inject({ method: 'GET', url: '/health' });
        expect(basic.json()).not.toHaveProperty('process');
      } finally {
        await reporting.close();
      }
      const withoutRecord = await appWithDeps.inject({ method: 'GET', url: '/health?detail=full' });
      expect(withoutRecord.json()).not.toHaveProperty('process');
    });

    it('returns docker diagnostics', async () => {
      const res = await appWithDeps.inject({ method: 'GET', url: '/health?detail=full' });
      const body = res.json();
      expect(body.docker).toBeDefined();
      expect(body.docker.connected).toBe(true);
      expect(body.docker.containers_running).toBe(2);
    });

    it('returns database diagnostics', async () => {
      const res = await appWithDeps.inject({ method: 'GET', url: '/health?detail=full' });
      const body = res.json();
      expect(body.database).toBeDefined();
      expect(body.database.connected).toBe(true);
      expect(body.database.migrations_applied).toBe(2);
    });

    it('returns queue diagnostics', async () => {
      const res = await appWithDeps.inject({ method: 'GET', url: '/health?detail=full' });
      const body = res.json();
      expect(body.queue).toBeDefined();
      expect(body.queue.active_sessions).toBe(2);
      expect(body.queue.queued_sessions).toBe(1);
      expect(body.queue.max_concurrency).toBe(5);
    });

    it('returns docker.connected=false when docker ping fails', async () => {
      const failingDocker = {
        ping: vi.fn().mockRejectedValue(new Error('connection refused')),
        listContainers: vi.fn().mockResolvedValue([]),
      } as unknown as import('dockerode').default;

      const app2 = Fastify();
      healthRoutes(app2, { docker: failingDocker, db });
      await app2.ready();

      const res = await app2.inject({ method: 'GET', url: '/health?detail=full' });
      const body = res.json();
      expect(body.docker.connected).toBe(false);

      await app2.close();
    });

    it('reports exhausted Docker network capacity as degraded without changing basic health', async () => {
      const networks = [
        {
          Id: 'pod-net',
          Name: 'autopod-pod',
          Scope: 'local',
          Labels: { 'com.autopod.pod-network': 'true' },
          IPAM: { Config: [{ Subnet: '10.200.0.0/24' }] },
        },
      ];
      const exhaustedDocker = {
        ping: vi.fn().mockResolvedValue(undefined),
        listContainers: vi.fn().mockResolvedValue([]),
        info: vi
          .fn()
          .mockResolvedValue({ DefaultAddressPools: [{ Base: '10.200.0.0/24', Size: 24 }] }),
        listNetworks: vi.fn().mockResolvedValue(networks),
        getNetwork: vi.fn(() => ({
          inspect: vi.fn().mockResolvedValue({ Containers: { c: {} } }),
        })),
      } as unknown as import('dockerode').default;
      const app2 = Fastify();
      healthRoutes(app2, { docker: exhaustedDocker, db });
      await app2.ready();
      try {
        expect((await app2.inject('/health')).json().status).toBe('ok');
        const body = (await app2.inject('/health?detail=full')).json();
        expect(body.status).toBe('degraded');
        expect(body.docker.networks).toMatchObject({
          severity: 'critical',
          addressPools: { capacity: 1, used: 1, free: 0 },
          podNetworks: { total: 1, attached: 1, retained: null },
        });
      } finally {
        await app2.close();
      }
    });

    it('reports network capacity as unavailable without degrading on inspection failure', async () => {
      const res = await appWithDeps.inject({ method: 'GET', url: '/health?detail=full' });
      const body = res.json();
      expect(body.status).toBe('ok');
      expect(body.docker.networks).toEqual({ error: 'Docker network capacity unavailable' });
    });

    it('returns sensible defaults when no deps are provided', async () => {
      const bare = Fastify();
      healthRoutes(bare);
      await bare.ready();

      const res = await bare.inject({ method: 'GET', url: '/health?detail=full' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.docker.connected).toBe(false);
      expect(body.database.connected).toBe(false);
      expect(body.queue.active_sessions).toBe(0);
      expect(body.queue.queued_sessions).toBe(0);
      expect(body.queue.max_concurrency).toBe(3);
      expect(body).not.toHaveProperty('hostedRestartObserver');

      await bare.close();
    });
  });

  describe('GET /health with unknown detail value', () => {
    it('returns 400 for unknown detail param', async () => {
      const res = await app.inject({ method: 'GET', url: '/health?detail=banana' });
      expect(res.statusCode).toBe(400);
      const body = res.json();
      expect(body.error).toMatch(/banana/);
    });

    it('returns 400 for detail=partial', async () => {
      const res = await app.inject({ method: 'GET', url: '/health?detail=partial' });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('GET /version', () => {
    it('returns version', async () => {
      const res = await app.inject({ method: 'GET', url: '/version' });
      expect(res.statusCode).toBe(200);
      expect(res.json().version).toBe('0.0.1');
    });
  });
});

describe('hosted restart observer readiness', () => {
  it('reports unset flags as disabled only in detailed health', async () => {
    const readiness = createHostedRestartObserverReadiness({});
    const health = vi.fn(readiness.health);
    const app = Fastify();
    healthRoutes(app, { hostedRestartObserver: health });
    try {
      expect((await app.inject('/health')).json()).not.toHaveProperty('hostedRestartObserver');
      expect(health).not.toHaveBeenCalled();
      expect((await app.inject('/health?detail=full')).json()).toMatchObject({
        status: 'ok',
        hostedRestartObserver: { azure: 'disabled', inventory: 'disabled' },
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    { azure: true, inventory: false },
    { azure: false, inventory: true },
    { azure: true, inventory: true },
  ])('reports only capabilities bound to the listening server: %o', async (capabilities) => {
    const readiness = createHostedRestartObserverReadiness({
      AUTOPOD_HOSTED_RESTART_AZURE: '1',
      AUTOPOD_HOSTED_RESTART_INVENTORY: '1',
    });
    const app = Fastify();
    healthRoutes(app, { hostedRestartObserver: readiness.health });
    const full = async () => (await app.inject('/health?detail=full')).json();
    const unavailable = { azure: 'unavailable', inventory: 'unavailable' };
    try {
      // Flags alone, including after a failed bind, do not claim readiness.
      expect(await full()).toMatchObject({ status: 'ok', hostedRestartObserver: unavailable });
      const server = { listening: true };
      readiness.recordStart(server, capabilities);
      expect((await full()).hostedRestartObserver).toEqual({
        azure: capabilities.azure ? 'started' : 'unavailable',
        inventory: capabilities.inventory ? 'started' : 'unavailable',
      });
      server.listening = false;
      expect((await full()).hostedRestartObserver).toEqual(unavailable);
    } finally {
      await app.close();
    }
  });
});

describe('backup health evidence', () => {
  it('exposes stale backup state and unknown release identity without changing liveness semantics', async () => {
    const app = Fastify();
    healthRoutes(app, {
      backupManager: {
        getStatus: () => ({
          state: 'stale',
          sourceIdentity: 'active-db-hash',
          ageMs: 3600000,
          latest: { completedAt: '2026-09-07T10:00:00Z' },
          availableBytes: 1000000,
          requiredBytes: 1000,
        }),
      } as DbBackupManager,
    });
    try {
      const basic = (await app.inject('/health')).json();
      expect(basic).toMatchObject({
        status: 'ok',
        release: { source: 'unavailable', commitSha: null },
        backup: { state: 'stale', ageMs: 3600000 },
      });
      expect((await app.inject('/health?detail=full')).json().status).toBe('degraded');
    } finally {
      await app.close();
    }
  });
  it('keeps liveness available when backup storage cannot be inspected', async () => {
    const app = Fastify();
    healthRoutes(app, {
      backupManager: {
        getStatus: () => {
          throw new Error('disk unavailable');
        },
      } as unknown as DbBackupManager,
    });
    try {
      const response = await app.inject('/health');
      expect(response.statusCode).toBe(200);
      expect(response.json().backup).toEqual({ state: 'failed' });
      expect((await app.inject('/health?detail=full')).json().status).toBe('degraded');
    } finally {
      await app.close();
    }
  });
});
