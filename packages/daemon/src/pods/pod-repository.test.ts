import fs from 'node:fs';
import path from 'node:path';
import {
  type PodInfrastructureFailure,
  PodNotFoundError,
  type ReadinessReview,
} from '@autopod/shared';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { createPodRepository, type NewPod, type PodRepository } from './pod-repository.js';

const migrationsDir = path.resolve(import.meta.dirname, '../db/migrations');
const MIGRATION_FILES = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => fs.readFileSync(path.join(migrationsDir, f), 'utf-8'));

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
    const needsFkDisabled = /PRAGMA\s+foreign_keys\s*=\s*OFF/i.test(sql);
    if (needsFkDisabled) db.pragma('foreign_keys = OFF');
    for (const stmt of statements) {
      try {
        db.exec(`${stmt};`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : '';
        if (!msg.includes('duplicate column name')) throw err;
      }
    }
    if (needsFkDisabled) db.pragma('foreign_keys = ON');
  }
  return db;
}

function seedProfile(db: Database.Database): void {
  db.prepare(
    `INSERT INTO profiles (name, repo_url, build_command, start_command)
     VALUES ('test-app', 'https://github.com/org/repo', 'npm build', 'node app.js --port $PORT')`,
  ).run();
}

const validSession: NewPod = {
  id: 'sess-001',
  profileName: 'test-app',
  task: 'Add a dark mode toggle',
  status: 'queued',
  model: 'opus',
  runtime: 'claude',
  executionTarget: 'local',
  branch: 'feature/dark-mode',
  userId: 'user-1',
  maxValidationAttempts: 3,
  skipValidation: false,
  outputMode: 'pr',
};

const readinessReview: ReadinessReview = {
  status: 'needs_review',
  summary: 'Validation passed, but denied egress needs operator review.',
  computedAt: '2026-06-07T12:00:00.000Z',
  scope: 'pod',
  areas: [
    {
      area: 'validation',
      status: 'ready',
      title: 'Validation',
      summary: 'Latest blocking validation passed.',
      sourceRefs: [{ kind: 'validation', label: 'Validation', id: 'attempt-1' }],
    },
    {
      area: 'security',
      status: 'ready',
      title: 'Security',
      summary: 'No blocking findings.',
      sourceRefs: [{ kind: 'evidence', label: 'Security scan', id: 'scan-1' }],
    },
    {
      area: 'network',
      status: 'needs_review',
      title: 'Network',
      summary: 'Denied egress events were recorded.',
      sourceRefs: [{ kind: 'event', label: 'Denied egress', id: 'event-1' }],
    },
    {
      area: 'advisory_qa',
      status: 'not_available',
      title: 'Advisory QA',
      summary: 'Advisory QA has not completed.',
      sourceRefs: [],
    },
    {
      area: 'pr',
      status: 'not_applicable',
      title: 'PR',
      summary: 'No PR exists yet.',
      sourceRefs: [],
    },
  ],
  findings: [
    {
      id: 'network-denied-egress',
      area: 'network',
      severity: 'warning',
      title: 'Denied egress observed',
      detail: 'The pod attempted an outbound connection blocked by policy.',
      sourceRefs: [{ kind: 'event', label: 'Denied egress', id: 'event-1' }],
    },
  ],
  approval: {
    approvedAt: '2026-06-07T12:05:00.000Z',
    approvedBy: 'human',
    statusAtApproval: 'needs_review',
    scope: 'pod',
    reason: 'Connection was expected during package restore.',
  },
};

describe('PodRepository', () => {
  let db: Database.Database;
  let repo: PodRepository;

  beforeEach(() => {
    db = createTestDb();
    seedProfile(db);
    repo = createPodRepository(db);
  });

  it('preserves recorded fix-dispatch metadata while updating the existing merge-wait flag', () => {
    repo.insert(validSession);
    const recordedAt = '2026-10-28T12:00:00.000Z';
    repo.update('sess-001', { lastFixPodSpawnedAt: recordedAt, waitForMerge: true });
    expect(repo.getOrThrow('sess-001')).toMatchObject({
      lastFixPodSpawnedAt: recordedAt,
      waitForMerge: true,
    });
    repo.update('sess-001', { waitForMerge: false });
    expect(repo.getOrThrow('sess-001')).toMatchObject({
      lastFixPodSpawnedAt: recordedAt,
      waitForMerge: false,
    });
  });

  it.each([
    [false, null, false],
    [false, 'serve', false],
    [true, '\t ', false],
    [true, 'serve', true],
  ] as const)('projects frozen sandbox preview: web=%s, start=%s', (hasWebUi, startCommand, expected) => {
    repo.insert({ ...validSession, executionTarget: 'sandbox' });
    db.prepare(
      "UPDATE pods SET launch_config_digest='active', preview_url='http://127.0.0.1:12345' WHERE id=?",
    ).run(validSession.id);
    db.prepare(
      "INSERT INTO pod_launch_snapshots(pod_id,digest,payload,request_digest,created_at) VALUES(?,'active',?,'request',?)",
    ).run(
      validSession.id,
      JSON.stringify({ repository: { setup: { hasWebUi, startCommand } } }),
      new Date().toISOString(),
    );
    expect(repo.hasSandboxPreviewForDisplay?.(validSession.id)).toBe(expected);
    expect(repo.listCompactForDisplay?.()[0]).toMatchObject({
      hasWebUi: expected,
      previewUrl: null,
    });
    db.prepare("UPDATE pods SET launch_config_digest='missing' WHERE id=?").run(validSession.id);
    expect(repo.hasSandboxPreviewForDisplay?.(validSession.id)).toBe(false);
  });

  describe('insert', () => {
    it('fences durable admission under an active hosted deployment drain', () => {
      db.prepare(`INSERT INTO hosted_deploy_drain(singleton,actor_user_id,expires_at)
        VALUES (1,'operator','2099-01-01T00:00:00.000Z')`).run();
      expect(() => repo.insert(validSession)).toThrow(/deployment is in progress/);
      expect(() => repo.getOrThrow(validSession.id)).toThrow(PodNotFoundError);
      db.prepare("UPDATE hosted_deploy_drain SET expires_at='2000-01-01T00:00:00.000Z'").run();
      repo.insert(validSession);
      expect(repo.getOrThrow(validSession.id).status).toBe('queued');
    });

    it('should insert a pod and read it back', () => {
      repo.insert(validSession);
      const pod = repo.getOrThrow('sess-001');
      expect(pod.id).toBe('sess-001');
      expect(pod.profileName).toBe('test-app');
      expect(pod.task).toBe('Add a dark mode toggle');
      expect(pod.status).toBe('queued');
      expect(pod.model).toBe('opus');
      expect(pod.runtime).toBe('claude');
      expect(pod.providerAccountIdSnapshot).toBeNull();
      expect(pod.providerIdSnapshot).toBeNull();
      expect(pod.branch).toBe('feature/dark-mode');
      expect(pod.userId).toBe('user-1');
      expect(pod.maxValidationAttempts).toBe(3);
      expect(pod.skipValidation).toBe(false);
    });

    it('round-trips the creation-time provider binding', () => {
      repo.insert({
        ...validSession,
        providerAccountIdSnapshot: 'fixture-account',
        providerIdSnapshot: 'fixture-cloud',
      });

      expect(repo.getOrThrow(validSession.id)).toMatchObject({
        providerAccountIdSnapshot: 'fixture-account',
        providerIdSnapshot: 'fixture-cloud',
      });
    });

    it('round-trips runtime-only spec context files', () => {
      repo.insert({
        ...validSession,
        specContextFiles: [{ path: 'specs/demo/research.md', content: '# Research\n' }],
      });

      const pod = repo.getOrThrow('sess-001');
      expect(pod.specContextFiles).toEqual([
        { path: 'specs/demo/research.md', content: '# Research\n' },
      ]);
      expect(pod.specFiles).toBeNull();
    });

    it('should set defaults for optional DB columns', () => {
      repo.insert(validSession);
      const pod = repo.getOrThrow('sess-001');
      expect(pod.containerId).toBeNull();
      expect(pod.worktreePath).toBeNull();
      expect(pod.validationAttempts).toBe(0);
      expect(pod.lastValidationResult).toBeNull();
      expect(pod.validationWaiver).toBeNull();
      expect(pod.pendingEscalation).toBeNull();
      expect(pod.escalationCount).toBe(0);
      expect(pod.startedAt).toBeNull();
      expect(pod.runningAt).toBeNull();
      expect(pod.completedAt).toBeNull();
      expect(pod.filesChanged).toBe(0);
      expect(pod.linesAdded).toBe(0);
      expect(pod.linesRemoved).toBe(0);
      expect(pod.previewUrl).toBeNull();
    });

    it('should store skipValidation=true as 1 and read back as true', () => {
      repo.insert({ ...validSession, id: 'sess-skip', skipValidation: true });
      const pod = repo.getOrThrow('sess-skip');
      expect(pod.skipValidation).toBe(true);
    });

    it('persists a per-pod validation suite override', () => {
      repo.insert({
        ...validSession,
        options: {
          agentMode: 'auto',
          output: 'pr',
          validate: true,
          validationSuite: 'thin-with-facts',
          promotable: false,
        },
      });

      expect(repo.getOrThrow('sess-001').options.validationSuite).toBe('thin-with-facts');
    });

    it('should throw on duplicate id', () => {
      repo.insert(validSession);
      expect(() => repo.insert(validSession)).toThrow();
    });

    it('should throw on FK violation for nonexistent profile', () => {
      expect(() =>
        repo.insert({ ...validSession, id: 'sess-bad', profileName: 'nonexistent' }),
      ).toThrow();
    });

    it('should store and retrieve pimGroups as JSON', () => {
      repo.insert({
        ...validSession,
        id: 'sess-pim',
        pimGroups: [
          { groupId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', displayName: 'Log Reader' },
          { groupId: 'ffffffff-1111-2222-3333-444444444444', duration: 'PT4H' },
        ],
      });
      const pod = repo.getOrThrow('sess-pim');
      expect(pod.pimGroups).toEqual([
        { groupId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', displayName: 'Log Reader' },
        { groupId: 'ffffffff-1111-2222-3333-444444444444', duration: 'PT4H' },
      ]);
    });

    it('should default pimGroups to null when not provided', () => {
      repo.insert(validSession);
      const pod = repo.getOrThrow('sess-001');
      expect(pod.pimGroups).toBeNull();
    });

    it('should round-trip creator email and name', () => {
      repo.insert({
        ...validSession,
        id: 'sess-creator',
        creatorEmail: 'alice@example.com',
        creatorName: "O'Brien, Alice",
      });
      const pod = repo.getOrThrow('sess-creator');
      expect(pod.creatorEmail).toBe('alice@example.com');
      expect(pod.creatorName).toBe("O'Brien, Alice");
    });

    it('persists handoffInstructions at creation and reads it back immediately', () => {
      repo.insert({ ...validSession, id: 'sess-handoff', handoffInstructions: 'Pi handoff body' });
      const pod = repo.getOrThrow('sess-handoff');
      expect(pod.handoffInstructions).toBe('Pi handoff body');
    });

    it('defaults handoffInstructions to null when not provided (legacy path unchanged)', () => {
      repo.insert(validSession);
      const pod = repo.getOrThrow('sess-001');
      expect(pod.handoffInstructions).toBeNull();
    });

    it('should default creator email and name to null when not provided', () => {
      repo.insert(validSession);
      const pod = repo.getOrThrow('sess-001');
      expect(pod.creatorEmail).toBeNull();
      expect(pod.creatorName).toBeNull();
    });
  });

  describe('getOrThrow', () => {
    it('should throw PodNotFoundError for nonexistent id', () => {
      expect(() => repo.getOrThrow('nope')).toThrow(PodNotFoundError);
    });
  });

  describe('update', () => {
    it('round-trips sandbox infrastructure recovery state with legacy defaults', () => {
      repo.insert(validSession);

      expect(repo.getOrThrow(validSession.id)).toMatchObject({
        infrastructureFailure: null,
        infrastructureRecoveryCount: 0,
      });

      const failures: PodInfrastructureFailure[] = [
        {
          source: 'azure-sandbox',
          code: 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN',
          phase: 'setup',
          statusCode: 403,
          diagnostics: { 'x-ms-request-id': 'request-scheduled' },
          safeAgentRestart: true,
          recoveryDisposition: 'automatic_retry_scheduled',
          occurredAt: '2026-08-10T12:00:00.000Z',
          retryNotBefore: '2026-08-10T12:00:30.000Z',
        },
        {
          source: 'azure-sandbox',
          code: 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN',
          phase: 'agent',
          statusCode: 403,
          diagnostics: { 'x-ms-request-id': 'request-exhausted' },
          safeAgentRestart: true,
          recoveryDisposition: 'automatic_retry_exhausted',
          occurredAt: '2026-08-10T12:01:00.000Z',
          retryNotBefore: null,
        },
        {
          source: 'azure-sandbox',
          code: 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN',
          phase: 'agent',
          statusCode: 403,
          diagnostics: { traceparent: '00-ambiguous' },
          safeAgentRestart: false,
          recoveryDisposition: 'agent_execution_ambiguous',
          occurredAt: '2026-08-10T12:02:00.000Z',
          retryNotBefore: null,
        },
        {
          source: 'azure-sandbox',
          code: 'AZURE_SANDBOX_TRANSIENT_FORBIDDEN',
          phase: 'setup',
          statusCode: 403,
          diagnostics: { 'x-ms-correlation-request-id': 'cleanup-unconfirmed' },
          safeAgentRestart: false,
          recoveryDisposition: 'sandbox_cleanup_unconfirmed',
          occurredAt: '2026-08-10T12:03:00.000Z',
          retryNotBefore: null,
        },
      ];
      const scheduledFailure = failures[0];
      if (!scheduledFailure) throw new Error('missing scheduled infrastructure failure fixture');

      for (const [index, infrastructureFailure] of failures.entries()) {
        repo.update(validSession.id, {
          infrastructureFailure,
          infrastructureRecoveryCount: index + 1,
        });
        expect(repo.getOrThrow(validSession.id)).toMatchObject({
          infrastructureFailure,
          infrastructureRecoveryCount: index + 1,
        });
      }

      repo.update(validSession.id, {
        infrastructureFailure: {
          ...scheduledFailure,
          diagnostics: {
            'x-ms-request-id': 'request-safe',
            authorization: 'secret-that-must-not-persist',
          },
        },
      });
      expect(repo.getOrThrow(validSession.id).infrastructureFailure?.diagnostics).toEqual({
        'x-ms-request-id': 'request-safe',
      });

      expect(() => repo.update(validSession.id, { infrastructureRecoveryCount: -1 })).toThrow(
        'infrastructureRecoveryCount must be a non-negative integer',
      );
    });

    it('should update status', () => {
      repo.insert(validSession);
      repo.update('sess-001', { status: 'running' });
      const pod = repo.getOrThrow('sess-001');
      expect(pod.status).toBe('running');
    });

    it('should update multiple fields at once', () => {
      repo.insert(validSession);
      repo.update('sess-001', {
        status: 'running',
        model: 'gpt-5-codex',
        runtime: 'codex',
        containerId: 'ctr-abc',
        worktreePath: '/tmp/wt/sess-001',
        startedAt: '2026-01-01T00:00:00.000Z',
      });
      const pod = repo.getOrThrow('sess-001');
      expect(pod.status).toBe('running');
      expect(pod.model).toBe('gpt-5-codex');
      expect(pod.runtime).toBe('codex');
      expect(pod.containerId).toBe('ctr-abc');
      expect(pod.worktreePath).toBe('/tmp/wt/sess-001');
      expect(pod.startedAt).toBe('2026-01-01T00:00:00.000Z');
    });

    it('should update updatedAt timestamp', () => {
      repo.insert(validSession);
      repo.getOrThrow('sess-001').updatedAt;
      // Force a known old timestamp
      db.prepare(
        "UPDATE pods SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = 'sess-001'",
      ).run();
      repo.update('sess-001', { status: 'running' });
      const after = repo.getOrThrow('sess-001').updatedAt;
      expect(after).not.toBe('2020-01-01T00:00:00.000Z');
    });

    it('should set containerId to null', () => {
      repo.insert(validSession);
      repo.update('sess-001', { containerId: 'ctr-abc' });
      expect(repo.getOrThrow('sess-001').containerId).toBe('ctr-abc');
      repo.update('sess-001', { containerId: null });
      expect(repo.getOrThrow('sess-001').containerId).toBeNull();
    });

    it('should store and retrieve lastValidationResult as JSON', () => {
      repo.insert(validSession);
      const result = { overall: 'pass', attempt: 1 };
      repo.update('sess-001', { lastValidationResult: result });
      const pod = repo.getOrThrow('sess-001');
      expect(pod.lastValidationResult).toEqual(result);
    });

    it('should clear lastValidationResult with null', () => {
      repo.insert(validSession);
      repo.update('sess-001', { lastValidationResult: { overall: 'pass' } });
      repo.update('sess-001', { lastValidationResult: null });
      expect(repo.getOrThrow('sess-001').lastValidationResult).toBeNull();
    });

    it('persists and clears a durable pod failure reason', () => {
      repo.insert(validSession);
      repo.update('sess-001', { failureReason: 'Agent failed: Codex turn aborted' });

      expect(repo.getOrThrow('sess-001').failureReason).toBe('Agent failed: Codex turn aborted');

      repo.update('sess-001', { failureReason: null });
      expect(repo.getOrThrow('sess-001').failureReason).toBeNull();
    });

    it('should store and retrieve validationWaiver as JSON', () => {
      repo.insert(validSession);
      repo.update('sess-001', {
        validationWaiver: {
          waivedAt: '2026-05-20T10:00:00.000Z',
          waivedBy: 'human',
          reason: 'fact harness was unavailable; work inspected manually',
          attempt: 2,
          failedPhases: ['facts'],
          failedFactIds: ['fact-workpackages-page-v2'],
        },
      });

      const pod = repo.getOrThrow('sess-001');
      expect(pod.validationWaiver).toEqual({
        waivedAt: '2026-05-20T10:00:00.000Z',
        waivedBy: 'human',
        reason: 'fact harness was unavailable; work inspected manually',
        attempt: 2,
        failedPhases: ['facts'],
        failedFactIds: ['fact-workpackages-page-v2'],
      });
    });

    it('should clear validationWaiver with null', () => {
      repo.insert(validSession);
      repo.update('sess-001', {
        validationWaiver: {
          waivedAt: '2026-05-20T10:00:00.000Z',
          waivedBy: 'human',
          reason: 'temporary override',
          attempt: 1,
          failedPhases: ['review'],
          failedFactIds: [],
        },
      });
      repo.update('sess-001', { validationWaiver: null });

      expect(repo.getOrThrow('sess-001').validationWaiver).toBeNull();
    });

    it('readiness round-trips a compact snapshot through update, get, and list', () => {
      repo.insert(validSession);
      repo.update('sess-001', { readinessReview });

      expect(repo.getOrThrow('sess-001').readinessReview).toEqual(readinessReview);
      expect(repo.list().find((pod) => pod.id === 'sess-001')?.readinessReview).toEqual(
        readinessReview,
      );

      const stored = db
        .prepare('SELECT readiness_review FROM pods WHERE id = ?')
        .get('sess-001') as { readiness_review: string };
      expect(JSON.parse(stored.readiness_review)).toEqual(readinessReview);
    });

    it('readiness clears the stored snapshot with null', () => {
      repo.insert(validSession);
      repo.update('sess-001', { readinessReview });
      repo.update('sess-001', { readinessReview: null });

      expect(repo.getOrThrow('sess-001').readinessReview).toBeNull();
      const stored = db
        .prepare('SELECT readiness_review FROM pods WHERE id = ?')
        .get('sess-001') as { readiness_review: string | null };
      expect(stored.readiness_review).toBeNull();
    });

    it('updates a per-pod validation suite override', () => {
      repo.insert(validSession);
      repo.update('sess-001', {
        options: {
          agentMode: 'auto',
          output: 'pr',
          validate: true,
          validationSuite: 'thin-with-facts',
          promotable: false,
        },
      });

      expect(repo.getOrThrow('sess-001').options.validationSuite).toBe('thin-with-facts');
    });

    it('readiness rejects raw evidence fields before storage', () => {
      repo.insert(validSession);

      expect(() =>
        repo.update('sess-001', {
          readinessReview: {
            ...readinessReview,
            findings: [
              {
                ...readinessReview.findings[0],
                logs: 'raw log output must stay in the log surface',
              },
            ],
          } as unknown as ReadinessReview,
        }),
      ).toThrow('Readiness Review stores source references');

      expect(repo.getOrThrow('sess-001').readinessReview).toBeNull();
    });

    it('should store and retrieve pendingEscalation as JSON', () => {
      repo.insert(validSession);
      const escalation = { id: 'esc-1', type: 'ask_human', question: 'help?' };
      repo.update('sess-001', { pendingEscalation: escalation });
      const pod = repo.getOrThrow('sess-001');
      expect(pod.pendingEscalation).toEqual(escalation);
    });

    it('should be a no-op for empty changes', () => {
      repo.insert(validSession);
      repo.update('sess-001', {});
      // Should not throw, pod unchanged
      const pod = repo.getOrThrow('sess-001');
      expect(pod.status).toBe('queued');
    });

    it('should throw PodNotFoundError for nonexistent id', () => {
      expect(() => repo.update('nope', { status: 'running' })).toThrow(PodNotFoundError);
    });

    it('should update diff stats', () => {
      repo.insert(validSession);
      repo.update('sess-001', { filesChanged: 5, linesAdded: 120, linesRemoved: 30 });
      const pod = repo.getOrThrow('sess-001');
      expect(pod.filesChanged).toBe(5);
      expect(pod.linesAdded).toBe(120);
      expect(pod.linesRemoved).toBe(30);
    });

    it('should update previewUrl', () => {
      repo.insert(validSession);
      repo.update('sess-001', { previewUrl: 'http://localhost:3000' });
      expect(repo.getOrThrow('sess-001').previewUrl).toBe('http://localhost:3000');
    });

    it('round-trips reworkCount through update and getOrThrow', () => {
      repo.insert(validSession);
      expect(repo.getOrThrow('sess-001').reworkCount).toBe(0);
      repo.update('sess-001', { reworkCount: 3 });
      expect(repo.getOrThrow('sess-001').reworkCount).toBe(3);
    });

    it('defaults and round-trips immutable lifecycle generation', () => {
      repo.insert(validSession);
      expect(repo.getOrThrow('sess-001').lifecycleGeneration).toBe(1);
      expect(repo.incrementLifecycleGeneration('sess-001')).toBe(2);
      expect(repo.incrementLifecycleGeneration('sess-001')).toBe(3);
      expect(repo.getOrThrow('sess-001').lifecycleGeneration).toBe(3);
    });

    it('round-trips handoffInstructions and handoffContext', () => {
      repo.insert(validSession);
      expect(repo.getOrThrow('sess-001').handoffInstructions).toBe(null);
      expect(repo.getOrThrow('sess-001').handoffContext).toBe(null);
      repo.update('sess-001', {
        handoffInstructions: 'finish wiring tab Y',
        handoffContext: '## Handoff\n3 commits, 12 files',
      });
      expect(repo.getOrThrow('sess-001').handoffInstructions).toBe('finish wiring tab Y');
      expect(repo.getOrThrow('sess-001').handoffContext).toBe('## Handoff\n3 commits, 12 files');
      repo.update('sess-001', { handoffInstructions: null, handoffContext: null });
      expect(repo.getOrThrow('sess-001').handoffInstructions).toBe(null);
      expect(repo.getOrThrow('sess-001').handoffContext).toBe(null);
    });
  });

  describe('list', () => {
    it('should return all pods ordered by created_at DESC', () => {
      repo.insert(validSession);
      repo.insert({ ...validSession, id: 'sess-002', task: 'Second task' });
      // Force different timestamps so ordering is deterministic
      db.prepare("UPDATE pods SET created_at = '2026-01-01T00:00:00' WHERE id = 'sess-001'").run();
      db.prepare("UPDATE pods SET created_at = '2026-01-02T00:00:00' WHERE id = 'sess-002'").run();

      const pods = repo.list();
      expect(pods).toHaveLength(2);
      // Most recent first
      expect(pods[0]?.id).toBe('sess-002');
      expect(pods[1]?.id).toBe('sess-001');
    });

    it('should return empty array when no pods', () => {
      expect(repo.list()).toEqual([]);
    });

    it('traverses duplicate timestamps exactly once with a keyset cursor', () => {
      for (const id of ['sess-001', 'sess-002', 'sess-003', 'sess-004', 'sess-005']) {
        repo.insert({ ...validSession, id });
      }
      db.prepare("UPDATE pods SET created_at = '2026-01-02T00:00:00Z'").run();
      db.prepare("UPDATE pods SET created_at = '2026-01-03T00:00:00Z' WHERE id = 'sess-005'").run();

      const first = repo.list({ limit: 2 });
      const firstCursor = first[1];
      if (!firstCursor) {
        throw new Error('Expected first page to contain a cursor');
      }
      const second = repo.list({
        limit: 2,
        before: { createdAt: firstCursor.createdAt, id: firstCursor.id },
      });
      const secondCursor = second[1];
      if (!secondCursor) {
        throw new Error('Expected second page to contain a cursor');
      }
      const third = repo.list({
        limit: 2,
        before: { createdAt: secondCursor.createdAt, id: secondCursor.id },
      });

      expect([...first, ...second, ...third].map((pod) => pod.id)).toEqual([
        'sess-005',
        'sess-004',
        'sess-003',
        'sess-002',
        'sess-001',
      ]);
    });

    it('filters by since before ordering and pagination', () => {
      for (const id of ['old', 'newer', 'newest']) {
        repo.insert({ ...validSession, id });
      }
      db.prepare("UPDATE pods SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'old'").run();
      db.prepare(
        "UPDATE pods SET created_at = '2026-01-02T00:00:00.000Z' WHERE id = 'newer'",
      ).run();
      db.prepare(
        "UPDATE pods SET created_at = '2026-01-03T00:00:00.000Z' WHERE id = 'newest'",
      ).run();

      const first = repo.list({ since: '2026-01-02T00:00:00.000Z', limit: 1 });
      expect(first.map((pod) => pod.id)).toEqual(['newest']);
      const last = first[0];
      if (!last) throw new Error('Expected the first filtered page');
      expect(
        repo
          .list({
            since: '2026-01-02T00:00:00.000Z',
            limit: 1,
            before: { createdAt: last.createdAt, id: last.id },
          })
          .map((pod) => pod.id),
      ).toEqual(['newer']);
    });

    it('should filter by profileName', () => {
      db.prepare(
        `INSERT INTO profiles (name, repo_url, build_command, start_command)
         VALUES ('other-app', 'https://github.com/org/other', 'npm build', 'node other.js')`,
      ).run();
      repo.insert(validSession);
      repo.insert({ ...validSession, id: 'sess-002', profileName: 'other-app' });

      const filtered = repo.list({ profileName: 'test-app' });
      expect(filtered).toHaveLength(1);
      expect(filtered[0]?.profileName).toBe('test-app');
    });

    it('should filter by status', () => {
      repo.insert(validSession);
      repo.insert({ ...validSession, id: 'sess-002', status: 'running' as const });
      const filtered = repo.list({ status: 'queued' });
      expect(filtered).toHaveLength(1);
      expect(filtered[0]?.status).toBe('queued');
    });

    it('should filter by userId', () => {
      repo.insert(validSession);
      repo.insert({ ...validSession, id: 'sess-002', userId: 'user-2' });
      const filtered = repo.list({ userId: 'user-1' });
      expect(filtered).toHaveLength(1);
      expect(filtered[0]?.userId).toBe('user-1');
    });

    it('should combine multiple filters', () => {
      repo.insert(validSession);
      repo.insert({ ...validSession, id: 'sess-002', status: 'running' as const });
      repo.insert({ ...validSession, id: 'sess-003', userId: 'user-2' });

      const filtered = repo.list({ status: 'queued', userId: 'user-1' });
      expect(filtered).toHaveLength(1);
      expect(filtered[0]?.id).toBe('sess-001');
    });
  });

  describe('bounded list discovery', () => {
    it('filters statuses before limiting and returns the newest matching pods', () => {
      repo.insert({ ...validSession, id: 'old-run', status: 'running' });
      repo.insert({ ...validSession, id: 'new-fail', status: 'failed' });
      repo.insert({ ...validSession, id: 'newest-queued', status: 'queued' });
      db.prepare("UPDATE pods SET created_at = '2024-01-01T00:00:00Z' WHERE id = 'old-run'").run();
      db.prepare("UPDATE pods SET created_at = '2024-01-02T00:00:00Z' WHERE id = 'new-fail'").run();
      db.prepare(
        "UPDATE pods SET created_at = '2024-01-03T00:00:00Z' WHERE id = 'newest-queued'",
      ).run();

      expect(repo.list({ status: ['running', 'failed'], limit: 1 }).map((pod) => pod.id)).toEqual([
        'new-fail',
      ]);
      expect(repo.list({ status: 'running' }).map((pod) => pod.id)).toEqual(['old-run']);
    });
  });

  describe('listReferencedContainerIds', () => {
    it('returns container IDs from every status and ignores rows without one', () => {
      // The claim set for platform-side orphan detection must include terminal
      // pods: a complete pod that still holds a sandbox belongs to the terminal
      // reaper, not the orphan reaper.
      repo.insert({ ...validSession, id: 'running-pod', status: 'running' });
      repo.insert({ ...validSession, id: 'complete-pod', status: 'complete' });
      repo.insert({ ...validSession, id: 'no-container', status: 'queued' });
      repo.update('running-pod', { containerId: 'sandbox-live' });
      repo.update('complete-pod', { containerId: 'sandbox-terminal' });

      expect(repo.listReferencedContainerIds().sort()).toEqual([
        'sandbox-live',
        'sandbox-terminal',
      ]);
    });

    it('retains managed allocation claims even without a pod container reference', () => {
      db.prepare(
        "INSERT INTO managed_sandbox_allocations(pod_id,spec_digest,sandbox_id,phase) VALUES (?,? ,?,'ready')",
      ).run('managed-only', 'digest', 'sandbox-managed');
      db.prepare(
        "INSERT INTO managed_sandbox_allocations(pod_id,spec_digest,phase) VALUES (?,?,'creating')",
      ).run('pending-only', 'digest');
      expect(repo.listReferencedContainerIds()).toEqual(['sandbox-managed']);
    });

    it('ignores empty-string container IDs', () => {
      repo.insert({ ...validSession, id: 'blank', status: 'running' });
      db.prepare("UPDATE pods SET container_id = '' WHERE id = 'blank'").run();
      expect(repo.listReferencedContainerIds()).toEqual([]);
    });
  });

  describe('countByStatusAndProfile', () => {
    it('should count matching pods', () => {
      repo.insert(validSession);
      repo.insert({ ...validSession, id: 'sess-002' });
      repo.insert({ ...validSession, id: 'sess-003', status: 'running' as const });

      expect(repo.countByStatusAndProfile('queued', 'test-app')).toBe(2);
      expect(repo.countByStatusAndProfile('running', 'test-app')).toBe(1);
      expect(repo.countByStatusAndProfile('complete', 'test-app')).toBe(0);
    });

    it('should return 0 for nonexistent profile', () => {
      expect(repo.countByStatusAndProfile('queued', 'nonexistent')).toBe(0);
    });
  });

  describe('series dependencies (fan-in / fan-out)', () => {
    it('stores and reads a single-parent dependency through the array column', () => {
      repo.insert({ ...validSession, id: 'parent' });
      repo.insert({
        ...validSession,
        id: 'child',
        branch: 'feature/child',
        dependsOnPodIds: ['parent'],
        seriesId: 's1',
      });
      const child = repo.getOrThrow('child');
      expect(child.dependsOnPodIds).toEqual(['parent']);
      // Legacy column is kept in sync for back-compat readers.
      expect(child.dependsOnPodId).toBe('parent');
    });

    it('stores and reads a multi-parent (fan-in) dependency', () => {
      repo.insert({ ...validSession, id: 'parent-a' });
      repo.insert({ ...validSession, id: 'parent-b', branch: 'feature/b' });
      repo.insert({
        ...validSession,
        id: 'child',
        branch: 'feature/child',
        dependsOnPodIds: ['parent-a', 'parent-b'],
        seriesId: 's1',
      });
      const child = repo.getOrThrow('child');
      expect(child.dependsOnPodIds).toEqual(['parent-a', 'parent-b']);
    });

    it('getPodsDependingOn finds both single-parent and fan-in children', () => {
      repo.insert({ ...validSession, id: 'parent-a' });
      repo.insert({ ...validSession, id: 'parent-b', branch: 'feature/b' });
      repo.insert({
        ...validSession,
        id: 'single-child',
        branch: 'feature/single',
        dependsOnPodIds: ['parent-a'],
      });
      repo.insert({
        ...validSession,
        id: 'fanin-child',
        branch: 'feature/fanin',
        dependsOnPodIds: ['parent-a', 'parent-b'],
      });
      const aChildren = repo.getPodsDependingOn('parent-a');
      expect(aChildren.map((p) => p.id).sort()).toEqual(['fanin-child', 'single-child']);
      const bChildren = repo.getPodsDependingOn('parent-b');
      expect(bChildren.map((p) => p.id)).toEqual(['fanin-child']);
    });

    it('falls back to legacy depends_on_pod_id column for rows written before migration 048', () => {
      repo.insert({ ...validSession, id: 'parent' });
      // Simulate a pre-migration-048 row: only the legacy column is populated.
      db.prepare(
        `INSERT INTO pods (id, profile_name, task, status, model, runtime, execution_target, branch,
           user_id, max_validation_attempts, skip_validation, output_mode, depends_on_pod_id)
         VALUES ('legacy-child', 'test-app', 'legacy', 'queued', 'opus', 'claude', 'local',
           'feature/legacy', 'user-1', 3, 0, 'pr', 'parent')`,
      ).run();
      const child = repo.getOrThrow('legacy-child');
      expect(child.dependsOnPodIds).toEqual(['parent']);
      expect(repo.getPodsDependingOn('parent').map((p) => p.id)).toContain('legacy-child');
    });

    it('sets runningAt on initial running transition', () => {
      repo.insert(validSession);
      repo.update('sess-001', { runningAt: '2026-04-01T09:00:35.000Z' });
      const pod = repo.getOrThrow('sess-001');
      expect(pod.runningAt).toBe('2026-04-01T09:00:35.000Z');
    });

    it('does not overwrite runningAt on subsequent update', () => {
      repo.insert(validSession);
      repo.update('sess-001', { runningAt: '2026-04-01T09:00:35.000Z' });
      repo.update('sess-001', { status: 'running' });
      const pod = repo.getOrThrow('sess-001');
      expect(pod.runningAt).toBe('2026-04-01T09:00:35.000Z');
    });

    it('delete removes the deleted pod from every fan-in array', () => {
      repo.insert({ ...validSession, id: 'parent-a' });
      repo.insert({ ...validSession, id: 'parent-b', branch: 'feature/b' });
      repo.insert({
        ...validSession,
        id: 'child',
        branch: 'feature/child',
        dependsOnPodIds: ['parent-a', 'parent-b'],
      });
      // parent-a is referenced by FK in depends_on_pod_id, so null that first.
      repo.delete('parent-a');
      const child = repo.getOrThrow('child');
      expect(child.dependsOnPodIds).toEqual(['parent-b']);
    });
  });
});
