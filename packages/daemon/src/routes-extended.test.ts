/**
 * Extended integration tests for routes not covered in integration.test.ts.
 *
 * Covers:
 * - GET /pods/stats
 * - POST /pods/:id/message
 * - POST /pods/:id/continue-budget (and /resume on a budget pause)
 * - POST /pods/:id/nudge
 * - GET /pods/:id/validations
 * - GET /pods/:id/cost
 * - POST /pods/:id/approve (error path — only valid from validated state)
 * - POST /pods/:id/reject (error path)
 * - POST /pods/approve-all
 * - POST /pods/kill-failed
 * - POST /pods/:id/pause
 * - DELETE /pods/:id
 * - GET /pods/:id/diff (with container manager)
 * - POST /shutdown (when onShutdown is provided)
 * - GET /pods filtered by status / profile
 */
import fs from 'node:fs';
import path from 'node:path';
import type { JwtPayload, ScreenshotRef, ValidationResult } from '@autopod/shared';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from './api/server.js';
import type { AuthModule, PrManager } from './interfaces/index.js';
import {
  createEscalationRepository,
  createEventBus,
  createEventRepository,
  createFixFeedbackRepository,
  createPodManager,
  createPodQueue,
  createPodRepository,
  createValidationRepository,
} from './pods/index.js';
import { createNudgeRepository } from './pods/nudge-repository.js';
import { createProfileStore } from './profiles/index.js';
import {
  createMockWorktreeManager,
  createMockContainerManager as createSharedMockContainerManager,
  mockPrMerge,
} from './test-utils/mock-helpers.js';

import { seedCheckedValidationSource } from './test-utils/validation-source-helpers.js';

const migrationsDir = path.resolve(import.meta.dirname, 'db/migrations');
const MIGRATION_FILES = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => fs.readFileSync(path.join(migrationsDir, f), 'utf-8'));

const logger = pino({ level: 'silent' });

const testUser: JwtPayload = {
  oid: 'test-user-1',
  preferred_username: 'tester',
  name: 'Test User',
  roles: ['admin'],
  aud: 'autopod',
  iss: 'autopod-test',
  exp: Math.floor(Date.now() / 1000) + 3600,
  iat: Math.floor(Date.now() / 1000),
};

function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  for (const sql of MIGRATION_FILES) {
    if (!/--\s*@allow-duplicate-columns/i.test(sql)) {
      db.exec(sql);
      continue;
    }
    const statements = sql
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      try {
        db.exec(`${stmt};`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '';
        if (!msg.includes('duplicate column name')) throw err;
      }
    }
  }
  return db;
}

function createMockAuthModule(): AuthModule {
  return {
    async validateToken() {
      return testUser;
    },
    validateTokenSync() {
      return testUser;
    },
  };
}

const validProfileInput = {
  name: 'test-app',
  repoUrl: 'https://github.com/org/repo',
  buildCommand: 'npm run build',
  startCommand: 'node server.js --port 3000',
};

const authHeaders = { authorization: 'Bearer test-token' };

describe('Extended Route Tests', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let approvalPrManager: PrManager | null;
  let containerManager: ReturnType<typeof createMockContainerManager>;
  let worktreeManager: ReturnType<typeof createMockWorktreeManager>;
  let manager: ReturnType<typeof createPodManager>;

  function createMockContainerManager() {
    const manager = createSharedMockContainerManager();
    return {
      ...manager,
      spawn: vi.mocked(manager.spawn),
      execInContainer: vi.mocked(manager.execInContainer),
    };
  }

  beforeEach(async () => {
    db = createTestDb();
    approvalPrManager = null;
    containerManager = createMockContainerManager();

    const profileStore = createProfileStore(db);
    const podRepo = createPodRepository(db);
    const eventRepo = createEventRepository(db);
    const escalationRepo = createEscalationRepository(db);
    const nudgeRepo = createNudgeRepository(db);
    const fixFeedbackRepo = createFixFeedbackRepository(db);
    const validationRepo = createValidationRepository(db);
    const eventBus = createEventBus(eventRepo, logger);
    const authModule = createMockAuthModule();

    worktreeManager = {
      ...createMockWorktreeManager(),
      create: vi.fn().mockResolvedValue({
        worktreePath: '/tmp/wt',
        bareRepoPath: '/tmp/bare.git',
        startCommitSha: 'abc1234567890abcdef1234567890abcdef1234',
      }),
      cleanup: vi.fn().mockResolvedValue(undefined),
      getDiffStats: vi
        .fn()
        .mockResolvedValue({ filesChanged: 3, linesAdded: 50, linesRemoved: 10 }),
      getDiff: vi.fn().mockResolvedValue('diff --git a/file.ts b/file.ts\n+added line'),
      commitFiles: vi.fn().mockResolvedValue(undefined),
      getCommitLog: vi.fn().mockResolvedValue(''),
    };

    const runtimeRegistry = {
      get: vi.fn().mockReturnValue({
        type: 'claude' as const,
        spawn: vi.fn().mockReturnValue(
          (async function* () {
            yield {
              type: 'status' as const,
              timestamp: new Date().toISOString(),
              message: 'Working',
            };
            yield {
              type: 'complete' as const,
              timestamp: new Date().toISOString(),
              result: 'Done',
            };
          })(),
        ),
        resume: vi.fn().mockReturnValue(
          (async function* () {
            yield {
              type: 'complete' as const,
              timestamp: new Date().toISOString(),
              result: 'Resumed',
            };
          })(),
        ),
        abort: vi.fn().mockResolvedValue(undefined),
        suspend: vi.fn().mockResolvedValue(undefined),
      }),
    };

    const validationEngine = {
      validate: vi.fn(
        async (config: { podId: string; attempt: number }): Promise<ValidationResult> => ({
          podId: config.podId,
          attempt: config.attempt,
          timestamp: new Date().toISOString(),
          smoke: {
            status: 'pass',
            build: { status: 'pass', output: 'ok', duration: 1000 },
            health: {
              status: 'pass',
              url: 'http://localhost:3000/',
              responseCode: 200,
              duration: 100,
            },
            pages: [],
          },
          taskReview: null,
          overall: 'pass',
          duration: 2000,
        }),
      ),
    };

    // biome-ignore lint/style/useConst: assigned after podQueue to break circular dependency
    let podManager: ReturnType<typeof createPodManager>;

    const podQueue = createPodQueue(
      2,
      async (podId) => {
        await podManager.processPod(podId);
      },
      logger,
    );

    podManager = createPodManager({
      prManagerFactory: () => approvalPrManager,
      podRepo,
      escalationRepo,
      nudgeRepo,
      fixFeedbackRepo,
      profileStore,
      eventBus,
      containerManagerFactory: { get: vi.fn(() => containerManager) },
      worktreeManager,
      runtimeRegistry,
      validationEngine,
      validationRepo,
      enqueueSession: (id) => podQueue.enqueue(id),
      mcpBaseUrl: 'http://localhost:3100',
      daemonConfig: { mcpServers: [], claudeMdSections: [] },
      logger,
    });
    manager = podManager;

    const podBridge = {
      createEscalation: vi.fn(),
      resolveEscalation: vi.fn(),
      getAiEscalationCount: vi.fn().mockReturnValue(0),
      getAutoPauseCount: vi.fn().mockReturnValue(0),
      getMaxAiCalls: vi.fn().mockReturnValue(5),
      getAutoPauseThreshold: vi.fn().mockReturnValue(3),
      getHumanResponseTimeout: vi.fn().mockReturnValue(3600),
      getAdvisorModel: vi.fn().mockReturnValue('sonnet'),
      callAdvisorModel: vi
        .fn()
        .mockResolvedValue({ response: 'AI says yes', model: 'advisor-model' }),
      incrementEscalationCount: vi.fn(),
      reportPlan: vi.fn(),
      reportProgress: vi.fn(),
      consumeMessages: vi.fn().mockReturnValue({ hasMessage: false }),
      executeAction: vi.fn(),
      getAvailableActions: vi.fn().mockReturnValue([]),
      writeFileInContainer: vi.fn(),
      execInContainer: vi.fn(),
    };

    app = await createServer({
      authModule,
      podManager,
      profileStore,
      eventBus,
      eventRepo,
      podBridge,
      pendingRequestsByPod: new Map(),
      containerManagerFactory: { get: vi.fn(() => containerManager) },
      logLevel: 'silent',
      prettyLog: false,
    });

    // Create a profile so pod endpoints work
    await app.inject({
      method: 'POST',
      url: '/profiles',
      headers: authHeaders,
      payload: validProfileInput,
    });
  });

  async function waitForPodValidated(podId: string): Promise<void> {
    await vi.waitFor(
      () => {
        const row = db
          .prepare(
            'SELECT status, container_id AS containerId, failure_reason AS failureReason FROM pods WHERE id = ?',
          )
          .get(podId) as { status: string; containerId: string | null } | undefined;
        expect(row, JSON.stringify(row)).toMatchObject({
          status: 'validated',
          containerId: 'container-123',
        });
      },
      { timeout: 1000 },
    );
  }

  afterEach(async () => {
    await app.close();
    db.close();
  });

  // -------------------------------------------------------------------------
  // Pod stats
  // -------------------------------------------------------------------------

  describe('GET /pods/stats', () => {
    it('returns pod counts grouped by status', async () => {
      // Create a pod first
      await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task 1' },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/pods/stats',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
      const stats = res.json();
      expect(typeof stats).toBe('object');
    });

    it('accepts a profile query param', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/pods/stats?profile=test-app',
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // Pod filter by status
  // -------------------------------------------------------------------------

  describe('GET /pods with filters', () => {
    it('filters pods by profile name', async () => {
      await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/pods?profileName=test-app',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
    });

    it('filters pods by status', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/pods?status=queued',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
    });

    it('filters pods created since an ISO timestamp', async () => {
      const ids: string[] = [];
      for (const task of ['old', 'recent']) {
        const created = await app.inject({
          method: 'POST',
          url: '/pods',
          headers: authHeaders,
          payload: { profileName: 'test-app', task },
        });
        expect(created.statusCode).toBe(201);
        ids.push(created.json<{ id: string }>().id);
      }
      db.prepare("UPDATE pods SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(
        ids[0],
      );
      db.prepare("UPDATE pods SET created_at = '2026-01-03T00:00:00.000Z' WHERE id = ?").run(
        ids[1],
      );

      const res = await app.inject({
        method: 'GET',
        url: '/pods?since=2026-01-02T00:00:00.000Z',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ id: string }[]>().map((pod) => pod.id)).toEqual([ids[1]]);
    });

    it('supports recent terminal status queries', async () => {
      const pods: Array<{ id: string; status: string }> = [];
      for (const [task, status] of [
        ['old failed', 'failed'],
        ['recent failed', 'failed'],
        ['recent review', 'review_required'],
        ['recent complete', 'complete'],
        ['recent killed', 'killed'],
        ['recent running', 'running'],
      ]) {
        const created = await app.inject({
          method: 'POST',
          url: '/pods',
          headers: authHeaders,
          payload: { profileName: 'test-app', task },
        });
        pods.push({ id: created.json<{ id: string }>().id, status });
      }
      for (const [index, pod] of pods.entries()) {
        db.prepare('UPDATE pods SET status = ?, created_at = ? WHERE id = ?').run(
          pod.status,
          index === 0 ? '2026-01-01T00:00:00.000Z' : `2026-01-03T00:00:0${index}.000Z`,
          pod.id,
        );
      }

      const res = await app.inject({
        method: 'GET',
        url: '/pods?status=failed,review_required,complete,killed&since=2026-01-02T00:00:00.000Z',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<{ status: string }[]>().map((pod) => pod.status)).toEqual([
        'killed',
        'complete',
        'review_required',
        'failed',
      ]);
    });

    it('supports bounded multi-status compact discovery', async () => {
      const hugeTask = `Compact title\n${'x'.repeat(50_000)}`;
      const createdPods: Array<{ id: string; task: string; status: string; createdAt: string }> =
        [];
      for (const [task, status, createdAt] of [
        ['older running', 'running', '2024-01-01T00:00:00Z'],
        [hugeTask, 'failed', '2024-01-02T00:00:00Z'],
        ['newest queued', 'queued', '2024-01-03T00:00:00Z'],
      ] as const) {
        const created = await app.inject({
          method: 'POST',
          url: '/pods',
          headers: authHeaders,
          payload: { profileName: 'test-app', task: task === hugeTask ? 'Compact title' : task },
        });
        expect(created.statusCode).toBe(201);
        const { id } = created.json<{ id: string }>();
        createdPods.push({ id, task, status, createdAt });
      }
      for (const pod of createdPods) {
        expect(
          db
            .prepare(
              `UPDATE pods
               SET status = ?, created_at = ?, task = ?, failure_reason = ?,
                   preview_url = ?, input_tokens = 1200, output_tokens = 34,
                   cost_usd = 1.25, token_telemetry_accuracy = 'complete',
                   files_changed = 4, lines_added = 50, lines_removed = 7
               WHERE id = ?`,
            )
            .run(
              pod.status,
              pod.createdAt,
              pod.task,
              'diagnostic'.repeat(10_000),
              'http://127.0.0.1:3000',
              pod.id,
            ).changes,
        ).toBe(1);
      }

      const res = await app.inject({
        method: 'GET',
        url: '/pods?status=running,failed&limit=1&compact=true',
        headers: { ...authHeaders, host: 'api.example.com' },
      });
      expect(
        db.prepare("SELECT id FROM pods WHERE status IN ('running', 'failed')").all(),
      ).toHaveLength(2);
      expect(res.statusCode).toBe(200);
      const pods = res.json<Record<string, unknown>[]>();
      expect(pods).toHaveLength(1);
      expect(pods[0]?.status).toBe('failed');
      expect(pods[0]?.title).toBe('Compact title');
      expect(String(pods[0]?.taskExcerpt)).toContain('x');
      expect(String(pods[0]?.taskExcerpt)).toHaveLength(2_000);
      expect(String(pods[0]?.failureReason)).toHaveLength(500);
      expect(pods[0]?.hasWebUi).toBe(true);
      expect(pods[0]).toMatchObject({
        inputTokens: 1200,
        outputTokens: 34,
        costUsd: 1.25,
        tokenTelemetryAccuracy: 'complete',
        filesChanged: 4,
        linesAdded: 50,
        linesRemoved: 7,
      });
      expect(pods[0]?.previewUrl).toBe(
        `http://api.example.com/pods/${String(pods[0]?.id)}/preview/proxy/`,
      );
      expect(pods[0]).not.toHaveProperty('task');
      expect(pods[0]).not.toHaveProperty('contract');
    });

    it('paginates compact discovery without heavy fields or duplicate timestamps', async () => {
      const ids: string[] = [];
      for (const task of ['one', 'two', 'three', 'four', 'five']) {
        const created = await app.inject({
          method: 'POST',
          url: '/pods',
          headers: authHeaders,
          payload: { profileName: 'test-app', task },
        });
        expect(created.statusCode).toBe(201);
        ids.push(created.json<{ id: string }>().id);
      }
      db.prepare(
        `UPDATE pods
         SET created_at = '2026-01-01 00:00:00',
             profile_snapshot = '{"name":"heavy"}',
             last_validation_result = '{"large":"evidence"}'`,
      ).run();

      const seen: Record<string, unknown>[] = [];
      let cursor: string | null = null;
      do {
        const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
        const res = await app.inject({
          method: 'GET',
          url: `/pods?compact=true&page=true&limit=2${suffix}`,
          headers: authHeaders,
        });
        expect(res.statusCode).toBe(200);
        const page = res.json<{
          pods: Record<string, unknown>[];
          nextCursor: string | null;
        }>();
        expect(page.pods.length).toBeLessThanOrEqual(2);
        for (const pod of page.pods) {
          expect(pod).not.toHaveProperty('profileSnapshot');
          expect(pod).not.toHaveProperty('lastValidationResult');
        }
        seen.push(...page.pods);
        cursor = page.nextCursor;
      } while (cursor !== null);

      expect(seen.map((pod) => pod.id)).toEqual([...ids].sort().reverse());
      expect(new Set(seen.map((pod) => pod.id)).size).toBe(ids.length);
    });

    it('applies since before compact pagination', async () => {
      const ids: string[] = [];
      for (const task of ['old', 'recent-one', 'recent-two']) {
        const created = await app.inject({
          method: 'POST',
          url: '/pods',
          headers: authHeaders,
          payload: { profileName: 'test-app', task },
        });
        ids.push(created.json<{ id: string }>().id);
      }
      for (const [index, id] of ids.entries()) {
        db.prepare('UPDATE pods SET created_at = ? WHERE id = ?').run(
          index === 0 ? '2026-01-01T00:00:00.000Z' : `2026-01-03T00:00:0${index}.000Z`,
          id,
        );
      }

      const res = await app.inject({
        method: 'GET',
        url: '/pods?compact=true&page=true&limit=1&since=2026-01-02T00:00:00.000Z',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
      const page = res.json<{ pods: Array<{ id: string }>; nextCursor: string | null }>();
      expect(page.pods.map((pod) => pod.id)).toEqual([ids[2]]);
      expect(page.nextCursor).not.toBeNull();
    });

    it.each([
      '/pods?compact=true&page=true&cursor=not-json',
      `/pods?compact=true&page=true&cursor=${Buffer.from(
        JSON.stringify({ createdAt: '1', id: 'pod-id' }),
      ).toString('base64url')}`,
      '/pods?compact=true&page=false',
      '/pods?page=true',
    ])('rejects malformed compact pagination query %s', async (url) => {
      const res = await app.inject({ method: 'GET', url, headers: authHeaders });
      expect(res.statusCode).toBe(400);
    });

    it.each(['0', '-1', 'abc', '501'])('rejects invalid limit %s', async (limit) => {
      const res = await app.inject({
        method: 'GET',
        url: `/pods?limit=${limit}`,
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('limit');
    });

    it.each([
      'last-week',
      '2026-02-30',
    ])('rejects malformed since %s with a dedicated error code', async (since) => {
      const res = await app.inject({
        method: 'GET',
        url: `/pods?since=${since}`,
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ code: 'invalid_since' });
    });
  });

  // -------------------------------------------------------------------------
  // Pod cost
  // -------------------------------------------------------------------------

  describe('GET /pods/:id/cost', () => {
    function insertCostPod(id: string): void {
      db.prepare(`
        INSERT INTO pods (
          id, profile_name, task, status, model, runtime, execution_target, branch,
          user_id, max_validation_attempts, skip_validation,
          output_mode, agent_mode, output_target, validate, promotable,
          cost_usd, input_tokens, output_tokens, phase_token_usage
        ) VALUES (
          @id, 'test-app', 'Task', 'complete', 'gpt-5', 'codex', 'local', 'branch-cost',
          'user-1', 3, 0,
          'pr', 'auto', 'pr', 1, 0,
          10, 3000000, 0, @phaseTokenUsage
        )
      `).run({
        id,
        phaseTokenUsage: JSON.stringify({
          agent_initial: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
          agent_rework_1: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
          review: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        }),
      });
    }

    it('returns grouped per-pod cost breakdown', async () => {
      insertCostPod('pod-cost-1');

      const res = await app.inject({
        method: 'GET',
        url: '/pods/pod-cost-1/cost',
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.podId).toBe('pod-cost-1');
      // totalCostUsd = stored agent cost (10) + stored harness review cost (1.25)
      expect(body.totalCostUsd).toBe(11.25);
      expect(body.inputTokens).toBe(3_000_000);
      expect(body.segments.map((segment: { bucket: string }) => segment.bucket)).toEqual([
        'work',
        'rework',
        'validation',
        'advisory',
        'unattributed',
      ]);
      expect(
        body.segments.find((segment: { bucket: string }) => segment.bucket === 'work'),
      ).toMatchObject({ costUsd: 1.25, inputTokens: 1_000_000 });
      expect(
        body.segments.find((segment: { bucket: string }) => segment.bucket === 'validation'),
      ).toMatchObject({ costUsd: 1.25, inputTokens: 1_000_000 });
      // unattributed = agentCostUsd (10) - attributedAgent (work 1.25 + rework 1.25) = 7.5
      // validation is harness-scoped so it does not reduce the agent gap
      expect(
        body.segments.find((segment: { bucket: string }) => segment.bucket === 'unattributed'),
      ).toMatchObject({ costUsd: 7.5 });
    });

    it('returns 404 for a missing pod', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/pods/missing-cost/cost',
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Send message
  // -------------------------------------------------------------------------

  describe('POST /pods/:id/message', () => {
    it('sends a message to a paused pod', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      // Wait for background processing to settle before forcing a route-specific state.
      await waitForPodValidated(podId);
      db.prepare('UPDATE pods SET status = ? WHERE id = ?').run('paused', podId);

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/message`,
        headers: authHeaders,
        payload: { message: 'please continue' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
    });

    it('approves a budget pause without waiting for validation (ap tell compatibility)', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;
      await waitForPodValidated(podId);
      db.prepare("UPDATE pods SET status = 'paused', pause_reason = 'budget' WHERE id = ?").run(
        podId,
      );
      const completion = vi
        .spyOn(manager, 'handleCompletion')
        .mockReturnValue(new Promise(() => {}));

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/message`,
        headers: authHeaders,
        payload: { message: 'approved' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, action: 'continue-budget', validation: 'started' });
      expect(completion).toHaveBeenCalledExactlyOnceWith(podId);
      expect(
        db
          .prepare('SELECT status, budget_extensions_used AS used FROM pods WHERE id = ?')
          .get(podId),
      ).toEqual({ status: 'running', used: 1 });
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/pods/nonexistent/message',
        headers: authHeaders,
        payload: { message: 'hello' },
      });
      expect(res.statusCode).toBe(404);
    });

    it('returns 400 for invalid message payload', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/message`,
        headers: authHeaders,
        payload: { invalid: 'payload' },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  // -------------------------------------------------------------------------
  // Budget pause approval
  // -------------------------------------------------------------------------

  describe('POST /pods/:id/continue-budget and /resume on a budget pause', () => {
    async function budgetPausedPod(): Promise<string> {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;
      await waitForPodValidated(podId);
      db.prepare("UPDATE pods SET status = 'paused', pause_reason = 'budget' WHERE id = ?").run(
        podId,
      );
      return podId;
    }

    it('acknowledges the recorded approval while validation runs in the background', async () => {
      const podId = await budgetPausedPod();
      vi.spyOn(manager, 'handleCompletion').mockReturnValue(new Promise(() => {}));

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/continue-budget`,
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        ok: true,
        action: 'continue-budget',
        budgetExtensionsUsed: 1,
        maxBudgetExtensions: null,
        validation: 'started',
      });
      expect(
        db.prepare('SELECT status, pause_reason AS reason FROM pods WHERE id = ?').get(podId),
      ).toEqual({ status: 'running', reason: null });
    });

    it('records a background validation failure after acknowledging', async () => {
      const podId = await budgetPausedPod();
      vi.spyOn(manager, 'handleCompletion').mockRejectedValue(new Error('validator crashed'));

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/continue-budget`,
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(200);
      await vi.waitFor(() =>
        expect(
          db.prepare('SELECT status, failure_reason AS reason FROM pods WHERE id = ?').get(podId),
        ).toEqual({
          status: 'failed',
          reason: 'Validation after budget approval failed: validator crashed',
        }),
      );
    });

    it('rejects a pod that is not budget-paused with a 409', async () => {
      const podId = await budgetPausedPod();
      db.prepare("UPDATE pods SET pause_reason = 'manual' WHERE id = ?").run(podId);

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/continue-budget`,
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('NOT_BUDGET_PAUSED');
    });

    it('lets Resume approve the budget pause', async () => {
      const podId = await budgetPausedPod();
      vi.spyOn(manager, 'handleCompletion').mockReturnValue(new Promise(() => {}));

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/resume`,
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, action: 'continue-budget' });
    });
  });

  // -------------------------------------------------------------------------
  // Nudge
  // -------------------------------------------------------------------------

  describe('POST /pods/:id/nudge', () => {
    it('queues a nudge message for a running pod', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      // Wait for background processing to settle before forcing a route-specific state.
      await waitForPodValidated(podId);
      db.prepare('UPDATE pods SET status = ? WHERE id = ?').run('running', podId);

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/nudge`,
        headers: authHeaders,
        payload: { message: 'soft nudge' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/pods/nonexistent/nudge',
        headers: authHeaders,
        payload: { message: 'nudge' },
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Validations history
  // -------------------------------------------------------------------------

  describe('GET /pods/:id/validations', () => {
    it('returns empty array for new pod', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      const res = await app.inject({
        method: 'GET',
        url: `/pods/${podId}/validations`,
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.json())).toBe(true);
    });

    it('returns persisted advisory browser QA with screenshot DTOs', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id as string;
      const advisoryRef: ScreenshotRef = {
        podId,
        source: 'advisory',
        filename: 'advisory-0.png',
        relativePath: `screenshots/${podId}/advisory/advisory-0.png`,
      };
      const result: ValidationResult = {
        podId,
        attempt: 1,
        timestamp: new Date().toISOString(),
        smoke: {
          status: 'pass',
          build: { status: 'pass', output: 'ok', duration: 1000 },
          health: {
            status: 'pass',
            url: 'http://localhost:3000/',
            responseCode: 200,
            duration: 100,
          },
          pages: [],
        },
        taskReview: null,
        advisoryBrowserQa: {
          status: 'fail',
          reasoning: 'Advisory observation persisted.',
          observations: [
            {
              id: 'obs-1',
              scenarioId: 'scenario-1',
              status: 'fail',
              summary: 'Mobile nav clipped.',
              details: 'The menu button is hidden.',
              screenshots: [advisoryRef],
            },
          ],
          screenshots: [advisoryRef],
          durationMs: 3456,
        },
        overall: 'pass',
        duration: 2000,
      };
      db.prepare(
        `INSERT INTO validations (id, pod_id, attempt, result)
         VALUES ('validation-1', ?, 1, ?)`,
      ).run(podId, JSON.stringify(result));

      const res = await app.inject({
        method: 'GET',
        url: `/pods/${podId}/validations`,
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(200);
      const history = res.json() as Array<{
        result: {
          overall: string;
          advisoryBrowserQa?: {
            status: string;
            screenshots: Array<{ url: string; source: string; path: string }>;
            observations: Array<{
              screenshots: Array<{ url: string; source: string; path: string }>;
            }>;
          };
        };
      }>;
      expect(history).toHaveLength(1);
      expect(history[0]?.result.overall).toBe('pass');
      expect(history[0]?.result.advisoryBrowserQa?.status).toBe('fail');
      expect(history[0]?.result.advisoryBrowserQa?.screenshots[0]).toEqual({
        url: `/pods/${podId}/screenshots/advisory/advisory-0.png`,
        source: 'advisory',
        path: '0',
      });
      expect(history[0]?.result.advisoryBrowserQa?.observations[0]?.screenshots[0]).toEqual({
        url: `/pods/${podId}/screenshots/advisory/advisory-0.png`,
        source: 'advisory',
        path: 'obs-1:0',
      });
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/pods/nonexistent/validations',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Approve
  // -------------------------------------------------------------------------

  describe('POST /pods/:id/approve', () => {
    it.each([
      'no-changes',
      'branch',
      'missing-worktree',
      'existing-pr-push',
    ] as const)('returns an actionable error for %s without cleanup and accepts a later explicit approval retry', async (delivery) => {
      if (delivery === 'existing-pr-push') {
        approvalPrManager = {
          createPr: vi.fn(),
          mergePr: vi.fn().mockImplementation(mockPrMerge),
          getPrStatus: vi.fn().mockResolvedValue({
            open: true,
            merged: false,
            reviewDecision: 'APPROVED',
            headSha: 'a'.repeat(40),
            sourceTarget: {
              repository: 'https://github.com/org/repo',
              branch: 'preserved-branch',
              baseBranch: 'main',
            },
            blockReason: null,
            ciFailures: [],
            reviewComments: [],
          }),
        };
        vi.mocked(worktreeManager.rebaseOntoBase).mockResolvedValue({
          rebased: true,
          alreadyUpToDate: true,
          conflicts: [],
        });
      }
      const repo = createPodRepository(db);
      repo.insert({
        id: 'approval-preserved',
        profileName: 'test-app',
        task: 'Preserve branch',
        status: 'validated',
        model: 'model',
        runtime: 'codex',
        executionTarget: 'local',
        branch: 'preserved-branch',
        userId: 'user-1',
        maxValidationAttempts: 3,
        skipValidation: false,
        outputMode: 'pr',
        options: {
          agentMode: 'auto',
          output: delivery === 'branch' ? 'branch' : 'pr',
          validate: true,
          promotable: false,
        },
      });
      repo.update('approval-preserved', {
        ...(delivery === 'existing-pr-push'
          ? { prUrl: 'https://github.com/org/repo/pull/42' }
          : {}),
        containerId: 'preserved-container',
        worktreePath: delivery === 'missing-worktree' ? null : '/tmp/preserved-approval',
        filesChanged: delivery === 'no-changes' ? 0 : 1,
        lastValidationResult: {
          podId: 'approval-preserved',
          attempt: 1,
          timestamp: new Date().toISOString(),
          overall: 'pass',
          duration: 1,
          taskReview: null,
          smoke: {
            status: 'pass',
            build: { status: 'pass', output: 'ok', duration: 1 },
            health: { status: 'pass', url: 'http://localhost', responseCode: 200, duration: 1 },
            pages: [],
          },
        },
      });
      vi.mocked(worktreeManager.getDiffStats).mockResolvedValue({
        filesChanged: delivery === 'no-changes' ? 0 : 1,
        linesAdded: 0,
        linesRemoved: 0,
      });
      (worktreeManager.hasChangesAgainstBase as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      const checkedPremise = () => {
        const current = repo.getOrThrow('approval-preserved');
        seedCheckedValidationSource(
          repo,
          current,
          createProfileStore(db).get(current.profileName),
          current.lastValidationResult!,
        );
      };
      if (delivery !== 'missing-worktree') {
        checkedPremise(); // Explicit native-check unit premise before simulating transport failure.
        vi.mocked(worktreeManager.pushBranch).mockRejectedValueOnce(
          new Error('remote unavailable'),
        );
      }
      const first = await app.inject({
        method: 'POST',
        url: '/pods/approval-preserved/approve',
        headers: authHeaders,
        payload: { reason: 'Reviewed local fixture evidence' },
      });
      expect(first.statusCode, first.body).toBe(delivery === 'missing-worktree' ? 409 : 502);
      expect(first.json()).toMatchObject({
        error:
          delivery === 'missing-worktree'
            ? 'DELIVERY_RECONCILIATION_REQUIRED'
            : delivery === 'branch' || delivery === 'existing-pr-push'
              ? 'APPROVAL_DELIVERY_FAILED'
              : 'BRANCH_PRESERVATION_FAILED',
        message: expect.stringContaining('retry approval'),
      });
      expect(repo.getOrThrow('approval-preserved')).toMatchObject({
        status: 'validated',
        containerId: 'preserved-container',
        worktreePath: delivery === 'missing-worktree' ? null : '/tmp/preserved-approval',
      });
      expect(containerManager.kill).not.toHaveBeenCalled();
      if (delivery === 'missing-worktree') {
        repo.update('approval-preserved', { worktreePath: '/tmp/preserved-approval' });
        checkedPremise(); // Restoring a path alone is not checked-source authority.
      }
      const retry = await app.inject({
        method: 'POST',
        url: '/pods/approval-preserved/approve',
        headers: authHeaders,
        payload: { reason: 'Remote repaired; retry reviewed local fixture' },
      });
      expect(retry.statusCode, retry.body).toBe(200);
      expect(repo.getOrThrow('approval-preserved')).toMatchObject({
        status: 'complete',
        failureReason: null,
      });
      expect(worktreeManager.pushBranch).toHaveBeenCalledTimes(
        delivery === 'missing-worktree' ? 1 : 2,
      );
      expect(worktreeManager.mergeBranch).not.toHaveBeenCalled();
    });

    it('returns 409 when pod is not in validated state', async () => {
      // Hold provisioning so the request tests a known, non-actionable state.
      containerManager.spawn.mockImplementation(() => new Promise(() => {}));
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      // queued → not approvable
      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/approve`,
        headers: authHeaders,
        payload: {},
      });
      expect(res.statusCode).toBe(409);
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/pods/nonexistent/approve',
        headers: authHeaders,
        payload: {},
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Reject
  // -------------------------------------------------------------------------

  describe('POST /pods/:id/reject', () => {
    it('returns 409 when pod is not in validated state', async () => {
      // Hold provisioning so the request tests a known, non-actionable state.
      containerManager.spawn.mockImplementation(() => new Promise(() => {}));
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/reject`,
        headers: authHeaders,
        payload: { feedback: 'not good enough' },
      });
      expect(res.statusCode).toBe(409);
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/pods/nonexistent/reject',
        headers: authHeaders,
        payload: {},
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Approve-all
  // -------------------------------------------------------------------------

  describe('POST /pods/approve-all', () => {
    it('returns the result of approving all validated pods', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/pods/approve-all',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // Kill-failed
  // -------------------------------------------------------------------------

  describe('POST /pods/kill-failed', () => {
    it('returns the result of killing all failed pods', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/pods/kill-failed',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(200);
    });
  });

  // -------------------------------------------------------------------------
  // Pause
  // -------------------------------------------------------------------------

  describe('POST /pods/:id/pause', () => {
    it('returns 409 when pod is not pausable', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      // Force to a terminal state so the pod is definitively not pausable,
      // avoiding a race condition where async processing transitions it to 'running'.
      db.prepare('UPDATE pods SET status = ? WHERE id = ?').run('complete', podId);

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/pause`,
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(409);
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/pods/nonexistent/pause',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Delete pod
  // -------------------------------------------------------------------------

  describe('DELETE /pods/:id', () => {
    it('deletes a terminal pod and returns 204', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task to delete' },
      });
      const podId = createRes.json().id;

      // Observe the worker and validation settlement before making it terminal.
      // Merely changing status while provisioning is pending does not own cleanup.
      await waitForPodValidated(podId);
      const killed = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/kill`,
        headers: authHeaders,
      });
      expect(killed.statusCode).toBe(200);

      const res = await app.inject({
        method: 'DELETE',
        url: `/pods/${podId}`,
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(204);
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/pods/nonexistent',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Diff route
  // -------------------------------------------------------------------------

  describe('GET /pods/:id/diff', () => {
    it('returns empty diff for pod with no container', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      const res = await app.inject({
        method: 'GET',
        url: `/pods/${podId}/diff`,
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.files).toEqual([]);
      expect(body.stats.changed).toBe(0);
    });

    it('returns diff when container has a git diff', async () => {
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      // Pod has containerId + startCommitSha (the latter is set at worktree
      // create time, which the diff route prefers over the merge-base fallback).
      db.prepare(
        'UPDATE pods SET container_id = ?, status = ?, start_commit_sha = ? WHERE id = ?',
      ).run('container-123', 'running', 'abc123def456abc123def456abc123def456abc1', podId);

      const unifiedDiff = [
        'diff --git a/src/app.ts b/src/app.ts',
        'index abc123..def456 100644',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,3 +1,4 @@',
        " import express from 'express';",
        "+import cors from 'cors';",
        ' ',
        ' const app = express();',
      ].join('\n');

      // The route now fetches the anchored net diff plus live preview data in parallel.
      // Dispatch by git subcommand so this test does not depend on call ordering.
      containerManager.execInContainer.mockImplementation((_containerId: string, cmd: string[]) => {
        if (cmd[0] === 'git' && cmd[1] === 'diff' && cmd.includes('HEAD')) {
          return Promise.resolve({ stdout: '', stderr: '', exitCode: 0 });
        }

        if (
          cmd[0] === 'git' &&
          cmd[1] === 'diff' &&
          cmd.includes('abc123def456abc123def456abc123def456abc1')
        ) {
          return Promise.resolve({ stdout: unifiedDiff, stderr: '', exitCode: 0 });
        }

        if (cmd[0] === 'git' && cmd[1] === 'ls-files') {
          return Promise.resolve({ stdout: '', stderr: '', exitCode: 0 });
        }

        if (cmd[0] === 'git' && cmd[1] === 'log') {
          return Promise.resolve({ stdout: '', stderr: '', exitCode: 0 });
        }

        return Promise.resolve({ stdout: '', stderr: 'unexpected command', exitCode: 1 });
      });

      const res = await app.inject({
        method: 'GET',
        url: `/pods/${podId}/diff`,
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.files.length).toBeGreaterThanOrEqual(1);
      expect(body.stats.changed).toBeGreaterThanOrEqual(1);
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/pods/nonexistent/diff',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Validate trigger
  // -------------------------------------------------------------------------

  describe('POST /pods/:id/validate', () => {
    it('returns 409 when pod cannot be validated from current state', async () => {
      // Hold provisioning so the request tests a known, non-actionable state.
      containerManager.spawn.mockImplementation(() => new Promise(() => {}));
      const createRes = await app.inject({
        method: 'POST',
        url: '/pods',
        headers: authHeaders,
        payload: { profileName: 'test-app', task: 'Task' },
      });
      const podId = createRes.json().id;

      const res = await app.inject({
        method: 'POST',
        url: `/pods/${podId}/validate`,
        headers: authHeaders,
      });
      // Provisioning cannot be force-validated.
      expect(res.statusCode).toBe(409);
    });

    it('returns 404 for nonexistent pod', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/pods/nonexistent/validate',
        headers: authHeaders,
      });
      expect(res.statusCode).toBe(404);
    });
  });

  // -------------------------------------------------------------------------
  // Shutdown
  // -------------------------------------------------------------------------

  describe('POST /shutdown', () => {
    it('invokes the onShutdown callback and returns 202', async () => {
      const onShutdown = vi.fn();

      // Create a second server with a shutdown hook
      const db2 = createTestDb();
      const profileStore2 = createProfileStore(db2);
      const sessionRepo2 = createPodRepository(db2);
      const eventRepo2 = createEventRepository(db2);
      const escalationRepo2 = createEscalationRepository(db2);
      const fixFeedbackRepo2 = createFixFeedbackRepository(db2);
      const eventBus2 = createEventBus(eventRepo2, logger);

      // biome-ignore lint/style/useConst: assigned after sq2 to break circular dependency
      let sm2: ReturnType<typeof createPodManager>;
      const sq2 = createPodQueue(1, async (id) => sm2.processPod(id), logger);
      sm2 = createPodManager({
        podRepo: sessionRepo2,
        escalationRepo: escalationRepo2,
        fixFeedbackRepo: fixFeedbackRepo2,
        profileStore: profileStore2,
        eventBus: eventBus2,
        containerManagerFactory: { get: vi.fn(() => containerManager) },
        worktreeManager: {
          create: vi.fn(),
          cleanup: vi.fn(),
          getDiffStats: vi.fn(),
          getDiff: vi.fn(),
          mergeBranch: vi.fn(),
          commitFiles: vi.fn(),
          pushBranch: vi.fn(),
          getCommitLog: vi.fn(),
        },
        runtimeRegistry: { get: vi.fn() },
        validationEngine: { validate: vi.fn() },
        enqueueSession: (id) => sq2.enqueue(id),
        mcpBaseUrl: 'http://localhost:3100',
        daemonConfig: { mcpServers: [], claudeMdSections: [] },
        logger,
      });

      const app2 = await createServer({
        authModule: createMockAuthModule(),
        podManager: sm2,
        profileStore: profileStore2,
        eventBus: eventBus2,
        eventRepo: eventRepo2,
        podBridge: {
          createEscalation: vi.fn(),
          resolveEscalation: vi.fn(),
          getAiEscalationCount: vi.fn().mockReturnValue(0),
          getAutoPauseCount: vi.fn().mockReturnValue(0),
          getMaxAiCalls: vi.fn().mockReturnValue(5),
          getAutoPauseThreshold: vi.fn().mockReturnValue(3),
          getHumanResponseTimeout: vi.fn().mockReturnValue(3600),
          getAdvisorModel: vi.fn().mockReturnValue('sonnet'),
          callAdvisorModel: vi
            .fn()
            .mockResolvedValue({ response: 'AI says yes', model: 'advisor-model' }),
          incrementEscalationCount: vi.fn(),
          reportPlan: vi.fn(),
          reportProgress: vi.fn(),
          consumeMessages: vi.fn().mockReturnValue({ hasMessage: false }),
          executeAction: vi.fn(),
          getAvailableActions: vi.fn().mockReturnValue([]),
          writeFileInContainer: vi.fn(),
          execInContainer: vi.fn(),
        },
        pendingRequestsByPod: new Map(),
        logLevel: 'silent',
        prettyLog: false,
        onShutdown,
      });

      const res = await app2.inject({
        method: 'POST',
        url: '/shutdown',
        headers: authHeaders,
      });

      expect(res.statusCode).toBe(202);
      expect(res.json().ok).toBe(true);

      // Give setImmediate time to fire
      await new Promise((r) => setImmediate(r));
      expect(onShutdown).toHaveBeenCalled();

      await app2.close();
      db2.close();
    });
  });

  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------

  describe('Authentication', () => {
    it('returns 401 when no authorization header is provided', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/pods',
      });
      expect(res.statusCode).toBe(401);
    });

    it('GET /health is accessible without auth', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/health',
      });
      expect(res.statusCode).toBe(200);
    });

    it('GET /version is accessible without auth', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/version',
      });
      expect(res.statusCode).toBe(200);
    });
  });
});
