import { AuthError, AutopodError } from '@autopod/shared';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduledJobManager } from '../../scheduled-jobs/scheduled-job-manager.js';
import { createTestDb, insertTestProfile } from '../../test-utils/mock-helpers.js';
import { errorHandler } from '../error-handler.js';
import { authPlugin } from '../plugins/auth.js';
import { scheduledJobRoutes } from './scheduled-jobs.js';

const mockJob = {
  id: 'job-123',
  name: 'Test Job',
  templateId: 'tmpl-123',
  templateName: 'Test Job',
  profileName: 'my-profile',
  task: 'Run the task',
  fieldValues: {},
  cronExpression: '0 9 * * 1',
  enabled: true,
  nextRunAt: '2025-04-21T09:00:00.000Z',
  lastRunAt: null,
  lastPodId: null,
  catchupPending: false,
  createdAt: '2025-04-14T00:00:00.000Z',
  updatedAt: '2025-04-14T00:00:00.000Z',
};

const mockTemplate = {
  id: 'tmpl-123',
  name: 'Test Job',
  prompt: 'Run the task',
  fields: [],
  createdAt: '2025-04-14T00:00:00.000Z',
  updatedAt: '2025-04-14T00:00:00.000Z',
};

const mockSession = {
  id: 'sess-xyz',
  profileName: 'my-profile',
  task: 'Run the task',
  status: 'queued',
  model: 'opus',
  runtime: 'claude',
  executionTarget: 'local',
  branch: 'autopod/sess-xyz',
  scheduledJobId: 'job-123',
};

describe('GET /scheduled-jobs/analytics', () => {
  it('separates current health, retained admissions, reports and recorded follow-through', async () => {
    const db = createTestDb();
    const app = Fastify();
    const manager = createMockScheduledJobManager();
    authPlugin(app, {
      async validateToken(token) {
        if (token !== 'operator') throw new AuthError('Invalid token');
        return { oid: 'operator', roles: [] };
      },
    });
    app.setErrorHandler(errorHandler);
    scheduledJobRoutes(app, manager, db);
    const url = '/scheduled-jobs/analytics?days=7';
    const headers = { authorization: 'Bearer operator' };
    const date = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
    try {
      insertTestProfile(db);
      const job = db.prepare(`
        INSERT INTO scheduled_jobs
          (id, name, profile_name, task, cron_expression, next_run_at, enabled, catchup_pending)
        VALUES (?, ?, 'test-profile', 'private prompt', '0 9 * * *', ?, ?, ?)
      `);
      job.run('due', 'Due', date(2), 1, 0);
      job.run('pending', 'Pending', date(2), 1, 1);
      job.run('disabled', 'Disabled', date(2), 0, 0);
      job.run('future', 'Future', date(-2), 1, 0);
      const pod = db.prepare(`
        INSERT INTO pods (id, profile_name, task, status, model, runtime, branch, user_id,
          scheduled_job_id, created_at)
        VALUES (?, 'test-profile', 'private pod task', ?, 'opus', 'claude', 'branch',
          'private user', ?, ?)
      `);
      pod.run('linked', 'complete', 'due', date(2));
      pod.run('failed', 'failed', 'pending', date(2));
      pod.run('repair', 'queued', 'due', date(1));
      pod.run('old', 'complete', 'due', date(8));
      pod.run('unrelated', 'complete', null, date(1));
      db.prepare(`
        INSERT INTO task_history_pods SELECT * FROM pods WHERE id = 'failed'
      `).run();
      db.prepare("INSERT INTO task_history_deletions VALUES ('failed', ?)").run(date(1));
      db.prepare("DELETE FROM pods WHERE id = 'failed'").run();
      const launch = db.prepare(`
        INSERT INTO pod_launch_snapshots (pod_id, digest, payload, request_digest, created_at)
        VALUES (?, 'digest', ?, 'request', ?)
      `);
      launch.run(
        'linked',
        JSON.stringify({
          origin: { kind: 'schedule', jobId: 'due', runKey: 'same-occurrence' },
          task: 'private launch payload',
        }),
        date(2),
      );
      launch.run(
        'old',
        JSON.stringify({ origin: { kind: 'schedule', jobId: 'due', runKey: 'old-pod' } }),
        date(8),
      );
      const report = db.prepare(`
        INSERT INTO scheduled_scan_reports
          (id, job_id, run_key, status, policy, collection, judgment, created_at)
        VALUES (?, 'due', ?, ?, '{}', '{"findings":["private findings"]}', '{}', ?)
      `);
      report.run('linked-report', 'same-occurrence', 'complete', date(2));
      report.run('report-only', 'another-occurrence', 'incomplete', date(1));
      report.run('report-with-old-pod', 'old-pod', 'incomplete', date(1));
      report.run('old-report', 'old-occurrence', 'complete', date(8));
      const decision = db.prepare(`
        INSERT INTO scheduled_scan_triage
          (id, request_key, report_id, finding_ids, action, actor, reason, created_at)
        VALUES (?, ?, 'old-report', '["private finding ID"]', ?, '{}', 'private reason', ?)
      `);
      decision.run('selection', 'select', 'select_repair', date(1));
      decision.run('resolution', 'resolve', 'resolve', date(1));
      decision.run('old-decision', 'old', 'defer', date(8));
      db.prepare(`
        INSERT INTO scheduled_scan_repairs (selection_id, pod_id, created_at)
        VALUES ('selection', 'repair', ?)
      `).run(date(1));

      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url, headers: { authorization: 'Bearer pod' } })).statusCode).toBe(
        401,
      );
      for (const days of ['0', '91', '7.5', 'none']) {
        expect(
          (await app.inject({ url: `/scheduled-jobs/analytics?days=${days}`, headers })).statusCode,
        ).toBe(400);
      }
      const result = await app.inject({ url, headers });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({
        days: 7,
        historyComplete: false,
        snapshot: { asOf: expect.any(String), enabled: 3, overdue: 1, catchupPending: 1 },
        recent: {
          since: expect.any(String),
          through: expect.any(String),
          podRuns: [
            { status: 'complete', count: 1 },
            { status: 'failed', count: 1 },
          ],
          scanReports: [
            { status: 'complete', count: 1 },
            { status: 'incomplete', count: 2 },
          ],
          linkedReports: 1,
          reviewDecisions: [
            { status: 'resolve', count: 1 },
            { status: 'select_repair', count: 1 },
          ],
          repairDispatches: [{ status: 'queued', count: 1 }],
        },
      });
      const shortWindow = (
        await app.inject({ url: '/scheduled-jobs/analytics?days=1', headers })
      ).json();
      expect(shortWindow.recent.podRuns).toEqual([]);
      expect(shortWindow.recent.linkedReports).toBe(0);
      expect(shortWindow.snapshot).toMatchObject({ enabled: 3, overdue: 1, catchupPending: 1 });
      expect(manager.get).not.toHaveBeenCalled();
      expect(manager.trigger).not.toHaveBeenCalled();
      expect(manager.tick).not.toHaveBeenCalled();
      expect(manager.runCatchup).not.toHaveBeenCalled();
    } finally {
      await app.close();
      db.close();
    }
  });
});

function createMockScheduledJobManager(
  overrides: Partial<ScheduledJobManager> = {},
): ScheduledJobManager {
  return {
    createTemplate: vi.fn(() => mockTemplate),
    listTemplates: vi.fn(() => [mockTemplate]),
    getTemplate: vi.fn(() => mockTemplate),
    updateTemplate: vi.fn(() => mockTemplate),
    deleteTemplate: vi.fn(() => {}),
    create: vi.fn(() => mockJob),
    list: vi.fn(() => [mockJob]),
    get: vi.fn(() => mockJob),
    update: vi.fn(() => mockJob),
    delete: vi.fn(() => {}),
    runCatchup: vi.fn(async () => mockSession as never),
    skipCatchup: vi.fn(() => {}),
    trigger: vi.fn(async () => mockSession as never),
    reconcileMissedJobs: vi.fn(),
    tick: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('scheduled-jobs routes', () => {
  let app: FastifyInstance;
  let manager: ScheduledJobManager;

  beforeEach(async () => {
    manager = createMockScheduledJobManager();
    app = Fastify();
    app.decorateRequest('user', null);
    app.addHook('onRequest', async (request) => {
      request.user = { oid: 'operator', roles: [] };
    });
    app.setErrorHandler(errorHandler);
    scheduledJobRoutes(app, manager);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('POST /scheduled-jobs', () => {
    it('binds the authenticated owner and rejects owner or run-identity injection', async () => {
      const payload = {
        templateId: 'template',
        launch: { repositoryId: 'repo', selections: { githubAccessId: null } },
        cronExpression: '0 9 * * *',
      };
      expect(
        (await app.inject({ method: 'POST', url: '/scheduled-jobs', payload })).statusCode,
      ).toBe(201);
      expect(manager.create).toHaveBeenCalledWith(
        { ...payload, launch: { ...payload.launch, referenceRepositories: [] } },
        'operator',
      );
      for (const forged of [
        { ...payload, ownerUserId: 'someone-else' },
        { ...payload, launch: { ...payload.launch, requestId: 'reuse-another-request' } },
      ])
        expect(
          (await app.inject({ method: 'POST', url: '/scheduled-jobs', payload: forged }))
            .statusCode,
        ).toBe(400);
    });
    it('returns 201 with created job', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs',
        payload: {
          name: 'Test Job',
          profileName: 'my-profile',
          task: 'Run the task',
          cronExpression: '0 9 * * 1',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ id: 'job-123' });
    });

    it('returns 400 for missing required fields', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs',
        payload: { name: 'Missing fields' },
      });

      expect(res.statusCode).toBe(400);
    });

    it('returns 400 for invalid cron from manager', async () => {
      vi.mocked(manager.create).mockImplementationOnce(() => {
        throw new AutopodError('Invalid cron', 'INVALID_INPUT', 400);
      });

      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs',
        payload: {
          name: 'Bad Job',
          profileName: 'my-profile',
          task: 'task',
          cronExpression: 'bad-cron',
        },
      });

      expect(res.statusCode).toBe(400);
    });

    it('accepts template-based creation', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs',
        payload: {
          templateId: 'tmpl-123',
          profileName: 'my-profile',
          cronExpression: '0 9 * * 1',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(vi.mocked(manager.create).mock.calls.at(-1)?.[0]).toMatchObject({
        templateId: 'tmpl-123',
      });
    });

    it('accepts field override values', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs',
        payload: {
          templateId: 'tmpl-123',
          profileName: 'my-profile',
          fieldValues: { branch: 'main' },
          cronExpression: '0 9 * * 1',
        },
      });

      expect(res.statusCode).toBe(201);
      expect(vi.mocked(manager.create).mock.calls.at(-1)?.[0]).toMatchObject({
        fieldValues: { branch: 'main' },
      });
    });
  });

  describe('scheduled job template routes', () => {
    it('creates a template', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-job-templates',
        payload: {
          name: 'Template',
          prompt: 'Prompt for {{branch}}',
          fields: [{ key: 'branch', label: 'Branch', required: true }],
        },
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ id: 'tmpl-123' });
      expect(vi.mocked(manager.createTemplate).mock.calls.at(-1)?.[0]).toMatchObject({
        fields: [{ key: 'branch', label: 'Branch', required: true }],
      });
    });

    it('lists templates', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/scheduled-job-templates',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([mockTemplate]);
    });

    it('blocks template delete errors from manager', async () => {
      vi.mocked(manager.deleteTemplate).mockImplementationOnce(() => {
        throw new AutopodError('Template is used', 'CONFLICT', 409);
      });

      const res = await app.inject({
        method: 'DELETE',
        url: '/scheduled-job-templates/tmpl-123',
      });

      expect(res.statusCode).toBe(409);
    });
  });

  describe('GET /scheduled-jobs', () => {
    it('returns array of jobs', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/scheduled-jobs',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([mockJob]);
    });
  });

  describe('GET /scheduled-jobs/:id', () => {
    it('returns 200 with job', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/scheduled-jobs/job-123',
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: 'job-123' });
    });

    it('returns 404 for unknown job', async () => {
      vi.mocked(manager.get).mockImplementationOnce(() => {
        throw new AutopodError('Not found', 'NOT_FOUND', 404);
      });

      const res = await app.inject({
        method: 'GET',
        url: '/scheduled-jobs/no-such-job',
      });

      expect(res.statusCode).toBe(404);
    });
  });

  describe('PUT /scheduled-jobs/:id', () => {
    it('returns 200 with updated job', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/scheduled-jobs/job-123',
        payload: { name: 'Updated' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id: 'job-123' });
    });

    it('returns 400 for invalid cron from manager', async () => {
      vi.mocked(manager.update).mockImplementationOnce(() => {
        throw new AutopodError('Invalid cron', 'INVALID_INPUT', 400);
      });

      const res = await app.inject({
        method: 'PUT',
        url: '/scheduled-jobs/job-123',
        payload: { cronExpression: 'bad-cron' },
      });

      expect(res.statusCode).toBe(400);
    });
  });

  describe('DELETE /scheduled-jobs/:id', () => {
    it('returns 204', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/scheduled-jobs/job-123',
      });

      expect(res.statusCode).toBe(204);
    });
  });

  describe('POST /scheduled-jobs/:id/catchup', () => {
    it('returns 201 with pod', async () => {
      vi.mocked(manager.runCatchup).mockResolvedValueOnce(mockSession as never);

      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs/job-123/catchup',
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ id: 'sess-xyz' });
    });

    it('returns 409 when catchupPending is false', async () => {
      vi.mocked(manager.runCatchup).mockRejectedValueOnce(
        new AutopodError('No catchup pending', 'CONFLICT', 409),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs/job-123/catchup',
      });

      expect(res.statusCode).toBe(409);
    });

    it('returns 400 when active pod exists', async () => {
      vi.mocked(manager.runCatchup).mockRejectedValueOnce(
        new AutopodError('Active pod', 'ACTIVE_SESSION', 400),
      );

      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs/job-123/catchup',
      });

      expect(res.statusCode).toBe(400);
    });
  });

  describe('DELETE /scheduled-jobs/:id/catchup', () => {
    it('returns 204', async () => {
      const res = await app.inject({
        method: 'DELETE',
        url: '/scheduled-jobs/job-123/catchup',
      });

      expect(res.statusCode).toBe(204);
    });
  });

  describe('POST /scheduled-jobs/:id/trigger', () => {
    it('returns 201 with pod', async () => {
      vi.mocked(manager.trigger).mockResolvedValueOnce(mockSession as never);

      const res = await app.inject({
        method: 'POST',
        url: '/scheduled-jobs/job-123/trigger',
      });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ id: 'sess-xyz' });
    });
  });
});
