import type { PodQualityScore } from '@autopod/shared';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { createPodRepository } from './pod-repository.js';
import { createProviderAttemptRepository } from './provider-attempt-repository.js';
import {
  createQualityScoreRepository,
  QUALITY_SCORE_ALGORITHM_VERSION,
  type QualityScoreRepository,
} from './quality-score-repository.js';
import { createTaskHistoryArchive } from './task-history-archive.js';

function baseScore(overrides: Partial<PodQualityScore> = {}): PodQualityScore {
  const now = new Date().toISOString();
  return {
    podId: 'pod-1',
    score: 85,
    algorithmVersion: QUALITY_SCORE_ALGORITHM_VERSION,
    inspectionAvailability: 'available',
    inspectionUnavailableReason: null,
    ambiguousInspectionCount: 0,
    readCount: 10,
    editCount: 2,
    modifiedFileCount: 2,
    readEditRatio: 5,
    editsWithoutPriorRead: 0,
    userInterrupts: 0,
    editChurnCount: 0,
    tellsCount: 0,
    prFixAttempts: 0,
    validationPassed: null,
    inputTokens: 1000,
    outputTokens: 500,
    costUsd: 0.12,
    runtime: 'claude',
    profileName: 'test-profile',
    model: 'claude-opus-4-7',
    finalStatus: 'complete',
    completedAt: now,
    computedAt: now,
    ...overrides,
  };
}

describe('QualityScoreRepository', () => {
  // biome-ignore lint/suspicious/noExplicitAny: sqlite db
  let db: any;
  let repo: QualityScoreRepository;

  beforeEach(() => {
    db = createTestDb();
    // Foreign key from pod_quality_scores → pods requires a matching pod row.
    // Disable FKs for these focused repo tests; integration coverage in the
    // recorder test exercises the real relationship.
    db.pragma('foreign_keys = OFF');
    repo = createQualityScoreRepository(db);
  });

  it('inserts and retrieves a score by pod id', () => {
    const row = baseScore();
    repo.insert(row);
    expect(repo.get('pod-1')).toEqual(row);
    expect(
      db
        .prepare(`
          SELECT score, read_count, read_edit_ratio, edits_without_prior_read
          FROM pod_quality_scores WHERE pod_id = 'pod-1'
        `)
        .get(),
    ).toEqual({
      score: 85,
      read_count: 10,
      read_edit_ratio: 5,
      edits_without_prior_read: 0,
    });
  });

  it('uses neutral legacy placeholders for unavailable current rows', () => {
    repo.insert(
      baseScore({
        score: null,
        inspectionAvailability: 'unavailable',
        readCount: null,
        readEditRatio: null,
        editsWithoutPriorRead: null,
      }),
    );

    expect(
      db
        .prepare(`
          SELECT score, read_count, read_edit_ratio, edits_without_prior_read
          FROM pod_quality_scores WHERE pod_id = 'pod-1'
        `)
        .get(),
    ).toEqual({
      score: 0,
      read_count: 0,
      read_edit_ratio: 5,
      edits_without_prior_read: 0,
    });
  });

  it('returns null for an unknown pod', () => {
    expect(repo.get('missing')).toBeNull();
  });

  it('overwrites on conflict so fix-pod re-runs update in place', () => {
    repo.insert(baseScore({ score: 40 }));
    repo.insert(baseScore({ score: 92 }));
    expect(repo.get('pod-1')?.score).toBe(92);
    expect(
      (
        db.prepare("SELECT score FROM pod_quality_scores WHERE pod_id = 'pod-1'").get() as {
          score: number;
        }
      ).score,
    ).toBe(92);
  });

  it('migration defaults legacy rows to unavailable algorithm version 1', () => {
    db.prepare(`
      INSERT INTO pod_quality_scores (
        pod_id, score, runtime, profile_name, final_status, completed_at
      ) VALUES ('legacy', 12, 'pi', 'test-profile', 'complete', datetime('now'))
    `).run();

    expect(repo.get('legacy')).toEqual(
      expect.objectContaining({
        podId: 'legacy',
        score: null,
        algorithmVersion: 1,
        inspectionAvailability: 'unavailable',
        readCount: null,
        readEditRatio: null,
        editsWithoutPriorRead: null,
      }),
    );
  });

  it('does not silently replace a retained v2 row with v3', () => {
    db.prepare(`
      INSERT INTO pod_quality_scores (
        pod_id, score, score_v2, algorithm_version, inspection_availability,
        read_count_v2, read_edit_ratio_v2, edits_without_prior_read_v2,
        runtime, profile_name, final_status, completed_at
      ) VALUES ('retained-v2', 72, 72, 2, 'available', 8, 2, 1,
        'codex', 'test-profile', 'complete', datetime('now'))
    `).run();

    repo.insert(baseScore({ podId: 'retained-v2', score: 99 }));

    expect(repo.get('retained-v2')).toEqual(
      expect.objectContaining({
        algorithmVersion: 2,
        score: 72,
        readCount: 8,
        readEditRatio: 2,
        editsWithoutPriorRead: 1,
      }),
    );
  });

  it('excludes stale and unavailable rows from lists, trends, and analytics', () => {
    repo.insert(baseScore({ podId: 'current' }));
    repo.insert(
      baseScore({
        podId: 'unavailable',
        score: null,
        inspectionAvailability: 'unavailable',
        readCount: null,
        readEditRatio: null,
        editsWithoutPriorRead: null,
      }),
    );
    db.prepare(`
      INSERT INTO pod_quality_scores (
        pod_id, score, runtime, profile_name, final_status, completed_at
      ) VALUES ('legacy', 99, 'claude', 'test-profile', 'complete', datetime('now'))
    `).run();

    expect(repo.list().map((score) => score.podId)).toEqual(['current']);
    expect(repo.getTrends().map((trend) => trend.podCount)).toEqual([1]);
    expect(repo.getQualityAnalytics(30).summary.totalPodsScored).toBe(1);
    expect(repo.listStale(10).map((score) => score.podId)).toEqual(['legacy']);
  });

  it('filters by runtime and model', () => {
    repo.insert(baseScore({ podId: 'a', runtime: 'claude', model: 'claude-opus-4-7' }));
    repo.insert(baseScore({ podId: 'b', runtime: 'claude', model: 'claude-sonnet-4-6' }));
    repo.insert(baseScore({ podId: 'c', runtime: 'codex', model: 'o1' }));

    const claude = repo.list({ runtime: 'claude' });
    expect(claude.map((r) => r.podId).sort()).toEqual(['a', 'b']);

    const opus = repo.list({ model: 'claude-opus-4-7' });
    expect(opus.map((r) => r.podId)).toEqual(['a']);
  });

  it('filters by profile and since timestamp', () => {
    repo.insert(
      baseScore({
        podId: 'old',
        profileName: 'p1',
        computedAt: '2026-04-01T00:00:00.000Z',
      }),
    );
    repo.insert(
      baseScore({
        podId: 'new',
        profileName: 'p1',
        computedAt: '2026-04-20T00:00:00.000Z',
      }),
    );
    repo.insert(baseScore({ podId: 'other', profileName: 'p2' }));

    const recentP1 = repo.list({ profileName: 'p1', since: '2026-04-10T00:00:00.000Z' });
    expect(recentP1.map((r) => r.podId)).toEqual(['new']);
  });

  it('uses effective corrected attempt telemetry in list, trend, and analytics queries', () => {
    const attemptRepo = createProviderAttemptRepository(db);
    repo.insert(
      baseScore({
        podId: 'attempt-pod',
        runtime: 'claude',
        model: 'stale-model',
        inputTokens: 999,
        outputTokens: 888,
        costUsd: 99,
      }),
    );
    attemptRepo.open({
      podId: 'attempt-pod',
      provider: 'max',
      providerAccountId: null,
      runtime: 'claude',
      model: 'claude-opus-4-7',
      profileReference: 'pod:attempt-pod@profile-snapshot#abcdef1',
      profileSnapshot: {},
    });
    attemptRepo.close('attempt-pod', {
      nativeSessionId: null,
      outcome: 'quota_exhausted',
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 1.25,
    });
    attemptRepo.open({
      podId: 'attempt-pod',
      provider: 'openai',
      providerAccountId: null,
      runtime: 'codex',
      model: 'gpt-5.6-terra',
      profileReference: 'pod:attempt-pod@profile-snapshot#abcdef1',
      profileSnapshot: {},
    });
    attemptRepo.close('attempt-pod', {
      nativeSessionId: null,
      outcome: 'completed',
      inputTokens: 200,
      outputTokens: 40,
      costUsd: 0.75,
    });
    attemptRepo.upsertTelemetryCorrection({
      podId: 'attempt-pod',
      ordinal: 2,
      inputTokens: 50,
      outputTokens: 10,
      costUsd: 0.25,
      source: 'codex_rollout',
      reason: 'fixture correction',
    });
    db.prepare(
      "INSERT INTO claude_session_telemetry_receipts VALUES('attempt-pod',1,125,25,1.5,'binding','{}')",
    ).run();
    repo.insert(
      baseScore({
        podId: 'legacy-pod',
        runtime: 'claude',
        model: 'legacy-model',
        inputTokens: 12,
        outputTokens: 3,
        costUsd: 0.5,
      }),
    );

    expect(repo.list({ runtime: 'codex', model: 'gpt-5.6-terra' })).toEqual([
      expect.objectContaining({
        podId: 'attempt-pod',
        runtime: 'codex',
        model: 'gpt-5.6-terra',
        inputTokens: 175,
        outputTokens: 35,
        costUsd: 1.75,
      }),
    ]);
    expect(repo.list({ runtime: 'claude' }).map((score) => score.podId)).toEqual(['legacy-pod']);

    expect(repo.getTrends()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          runtime: 'codex',
          model: 'gpt-5.6-terra',
          podCount: 1,
        }),
        expect.objectContaining({ runtime: 'claude', model: 'legacy-model', podCount: 1 }),
      ]),
    );

    const analytics = repo.getQualityAnalytics(30);
    expect(analytics.summary.totalPodsScored).toBe(2);
    expect(analytics.scores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          podId: 'attempt-pod',
          runtime: 'codex',
          model: 'gpt-5.6-terra',
          inputTokens: 175,
          outputTokens: 35,
          costUsd: 1.75,
        }),
        expect.objectContaining({
          podId: 'legacy-pod',
          runtime: 'claude',
          model: 'legacy-model',
          inputTokens: 12,
          outputTokens: 3,
          costUsd: 0.5,
        }),
      ]),
    );
  });
});

describe('QualityScoreRepository.getQualityAnalytics', () => {
  // biome-ignore lint/suspicious/noExplicitAny: sqlite db
  let db: any;
  let repo: QualityScoreRepository;

  beforeEach(() => {
    db = createTestDb();
    db.pragma('foreign_keys = OFF');
    repo = createQualityScoreRepository(db);
  });

  it('empty fleet returns zero counts, all-zero distribution, sparkline length = days, flat delta', () => {
    const result = repo.getQualityAnalytics(30);
    expect(result.summary.totalPodsScored).toBe(0);
    expect(result.summary.avgScore).toBe(0);
    expect(result.summary.redCount).toBe(0);
    expect(result.summary.yellowCount).toBe(0);
    expect(result.summary.greenCount).toBe(0);
    expect(result.summary.deltaVsPrior.direction).toBe('flat');
    expect(result.sparkline).toHaveLength(30);
    expect(result.distribution).toHaveLength(10);
    expect(result.distribution.every((b) => b.count === 0)).toBe(true);
    expect(Object.values(result.reasons).every((v) => v === 0)).toBe(true);
    expect(result.scores).toHaveLength(0);
  });

  it('single pod score 85 — greenCount=1, correct histogram bucket', () => {
    repo.insert(baseScore({ podId: 'p1', score: 85 }));
    const result = repo.getQualityAnalytics(30);
    expect(result.summary.totalPodsScored).toBe(1);
    expect(result.summary.greenCount).toBe(1);
    expect(result.summary.redCount).toBe(0);
    expect(result.summary.yellowCount).toBe(0);
    // bucket index 8 = "80-89"
    expect(result.distribution[8]).toEqual({ bucket: '80-89', count: 1 });
    // all other buckets zero
    expect(result.distribution.filter((_, i) => i !== 8).every((b) => b.count === 0)).toBe(true);
  });

  it('score 100 lands in bucket 90-100, not a phantom 11th bucket', () => {
    repo.insert(baseScore({ podId: 'p1', score: 100 }));
    const result = repo.getQualityAnalytics(30);
    expect(result.distribution).toHaveLength(10);
    expect(result.distribution[9]).toEqual({ bucket: '90-100', count: 1 });
  });

  it('window boundary — pod at exact edge is included, pod one second before is excluded', () => {
    // Separate SQL statements do not share SQLite's 'now': a second can tick
    // between the two inserts and the query. Freeze only the clock on this DB.
    const clock = new Database(':memory:');
    try {
      const relative = clock.prepare('SELECT datetime(?, ?)').pluck();
      db.function('datetime', (base: string, offset: string) =>
        relative.get(base === 'now' ? '2026-01-15 12:00:00' : base, offset),
      );
      const edgeAt = (db.prepare(`SELECT datetime('now', '-7 days') AS t`).get() as { t: string })
        .t;
      const justBefore = (
        db.prepare(`SELECT datetime(?, '-1 second') AS t`).get(edgeAt) as { t: string }
      ).t;
      repo.insert(baseScore({ podId: 'at-edge', completedAt: edgeAt }));
      repo.insert(baseScore({ podId: 'before-edge', completedAt: justBefore }));
      const result = repo.getQualityAnalytics(7);
      const ids = result.scores.map((s) => s.podId);
      expect(ids).toContain('at-edge');
      expect(ids).not.toContain('before-edge');
    } finally {
      clock.close();
    }
  });

  it('reason counters de-duplicate — pod with multiple signals contributes 1 per reason', () => {
    repo.insert(
      baseScore({
        podId: 'multi',
        editsWithoutPriorRead: 5,
        userInterrupts: 2,
      }),
    );
    const result = repo.getQualityAnalytics(30);
    expect(result.reasons.editsWithoutPriorRead).toBe(1);
    expect(result.reasons.userInterrupts).toBe(1);
  });

  it('all seven reason signals are counted correctly', () => {
    repo.insert(
      baseScore({
        podId: 'all-signals',
        readEditRatio: 0.5,
        editCount: 2,
        editsWithoutPriorRead: 1,
        userInterrupts: 1,
        validationPassed: false,
        prFixAttempts: 1,
        editChurnCount: 1,
        tellsCount: 1,
      }),
    );
    const result = repo.getQualityAnalytics(30);
    expect(result.reasons.lowReadEditRatio).toBe(1);
    expect(result.reasons.editsWithoutPriorRead).toBe(1);
    expect(result.reasons.userInterrupts).toBe(1);
    expect(result.reasons.validationFailed).toBe(1);
    expect(result.reasons.prFixAttempts).toBe(1);
    expect(result.reasons.editChurn).toBe(1);
    expect(result.reasons.tells).toBe(1);
  });

  it('deltaVsPrior — direction and value match avg-score difference', () => {
    // Prior window: 30-60 days ago, avg score 60
    const priorAt = (db.prepare(`SELECT datetime('now', '-45 days') AS t`).get() as { t: string })
      .t;
    repo.insert(baseScore({ podId: 'prior', score: 60, completedAt: priorAt }));
    // Current window: last 30 days, avg score 80
    repo.insert(baseScore({ podId: 'current', score: 80 }));
    const result = repo.getQualityAnalytics(30);
    expect(result.summary.deltaVsPrior.direction).toBe('up');
    expect(result.summary.deltaVsPrior.value).toBeCloseTo(20, 5);
  });

  it('deltaVsPrior is flat when current window has no comparable v3 pods', () => {
    const priorAt = (db.prepare(`SELECT datetime('now', '-45 days') AS t`).get() as { t: string })
      .t;
    repo.insert(baseScore({ podId: 'prior', score: 80, completedAt: priorAt }));

    expect(repo.getQualityAnalytics(30).summary.deltaVsPrior).toEqual({
      value: 0,
      direction: 'flat',
    });
  });

  it('deltaVsPrior is flat when prior window has zero pods', () => {
    repo.insert(baseScore({ podId: 'p1', score: 75 }));
    const result = repo.getQualityAnalytics(30);
    expect(result.summary.deltaVsPrior.direction).toBe('flat');
    expect(result.summary.deltaVsPrior.value).toBe(0);
  });

  it('pod with final_status killed is included', () => {
    repo.insert(baseScore({ podId: 'k1', finalStatus: 'killed' }));
    const result = repo.getQualityAnalytics(30);
    expect(result.summary.totalPodsScored).toBe(1);
    expect(result.scores[0]?.podId).toBe('k1');
  });

  it('redCount + yellowCount + greenCount === totalPodsScored', () => {
    repo.insert(baseScore({ podId: 'r', score: 40 })); // red
    repo.insert(baseScore({ podId: 'y', score: 70 })); // yellow
    repo.insert(baseScore({ podId: 'g', score: 90 })); // green
    const { summary } = repo.getQualityAnalytics(30);
    expect(summary.redCount + summary.yellowCount + summary.greenCount).toBe(
      summary.totalPodsScored,
    );
    expect(summary.redCount).toBe(1);
    expect(summary.yellowCount).toBe(1);
    expect(summary.greenCount).toBe(1);
  });

  it('quality-v3-analytics-transparency', () => {
    repo.insert(baseScore({ podId: 'current' }));
    repo.insert(
      baseScore({
        podId: 'unavailable',
        score: null,
        inspectionAvailability: 'unavailable',
        inspectionUnavailableReason: 'ambiguous_inspection',
        ambiguousInspectionCount: 2,
        readCount: null,
        readEditRatio: null,
        editsWithoutPriorRead: null,
      }),
    );
    db.prepare(`
      INSERT INTO pod_quality_scores (
        pod_id, score, score_v2, algorithm_version, inspection_availability,
        runtime, profile_name, final_status, completed_at
      ) VALUES ('v2', 70, 70, 2, 'available', 'codex', 'test-profile', 'complete', datetime('now'))
    `).run();

    const { summary } = repo.getQualityAnalytics(30);
    expect(summary).toMatchObject({
      algorithmVersion: 3,
      totalPodsScored: 1,
      legacyRowsExcluded: 1,
      unavailableRows: 1,
    });
  });

  it('reconciles screenshot-sized score rows against retained terminal pod and interruption evidence', () => {
    db.pragma('foreign_keys = ON');
    insertTestProfile(db);
    const now = new Date(Date.now() - 60_000).toISOString();
    const insertPod = db.prepare(`
      INSERT INTO pods (id, profile_name, task, status, model, runtime, branch, user_id,
                        output_mode, completed_at)
      VALUES (?, 'test-profile', 'test task', ?, 'model', ?, 'work', 'operator', ?, ?)
    `);
    const addPod = (id: string, runtime = 'claude', status = 'complete', mode = 'pr', at = now) =>
      insertPod.run(id, status, runtime, mode, at);
    for (let i = 0; i < 6; i++) {
      const podId = `comparable-${i}`;
      addPod(podId);
      repo.insert(baseScore({ podId, completedAt: now }));
    }
    for (let i = 0; i < 242; i++) {
      const podId = `unavailable-${i}`;
      const runtime = i < 240 ? 'codex' : 'pi';
      addPod(podId, runtime);
      repo.insert(
        baseScore({
          podId,
          runtime,
          completedAt: now,
          score: null,
          inspectionAvailability: 'unavailable',
          inspectionUnavailableReason:
            i < 240 ? 'unresolved_write' : i === 240 ? 'mixed_pi_runtime' : null,
        }),
      );
    }
    addPod('legacy');
    repo.insert(baseScore({ podId: 'legacy', completedAt: now, algorithmVersion: 2 }));
    addPod('missing', 'codex', 'killed');
    addPod('failed', 'codex', 'failed');
    addPod('rejected', 'codex', 'rejected');
    addPod('workspace', 'codex', 'complete', 'workspace');
    addPod('old', 'codex', 'complete', 'pr', '2000-01-01 10:00:00');
    addPod('future', 'codex', 'complete', 'pr', '2999-01-01 10:00:00');
    addPod('deleted-score', 'codex');
    repo.insert(baseScore({ podId: 'deleted-score', runtime: 'codex', completedAt: now }));
    addPod('cleanup-score', 'codex');
    repo.insert(baseScore({ podId: 'cleanup-score', runtime: 'codex', completedAt: now }));
    db.prepare(`
      INSERT INTO retained_cleanup_requests (id, pod_id, task_id, request, actor, binding, created_at)
      VALUES ('cleanup', 'cleanup-score', 'task', '{}', '{}', '{}', ?)
    `).run(now);
    db.prepare('INSERT INTO retained_cleanup_completions VALUES (?, ?)').run('cleanup', now);
    const qualityScore = db
      .prepare("SELECT * FROM pod_quality_scores WHERE pod_id = 'cleanup-score'")
      .get();
    db.prepare('INSERT INTO retained_cleanup_history_metrics VALUES (?, ?)').run(
      'cleanup',
      JSON.stringify({ qualityScore }),
    );
    const escalate = db.prepare(
      'INSERT INTO escalations (id, pod_id, type, payload) VALUES (?, ?, ?, ?)',
    );
    escalate.run('blocking', 'unavailable-0', 'ask_human', '{}');
    escalate.run('advisory', 'unavailable-1', 'report_blocker', '{"kind":"infrastructure"}');
    escalate.run('unknown', 'missing', 'report_blocker', '{');
    escalate.run('retained', 'deleted-score', 'action_approval', '{}');
    const pods = createPodRepository(db);
    pods.delete('deleted-score');
    db.transaction(() => {
      createTaskHistoryArchive(db)('cleanup-score');
      db.prepare("DELETE FROM pods WHERE id = 'cleanup-score'").run();
    })();

    const { summary, scores, coverage } = repo.getQualityAnalytics(30);
    expect(summary).toMatchObject({
      totalPodsScored: 6,
      unavailableRows: 242,
      legacyRowsExcluded: 1,
    });
    expect(scores).toHaveLength(6);
    expect(coverage).toMatchObject({
      eligible: 252,
      scored: 7,
      legacy: 1,
      unrecorded: 2,
      unavailable: 242,
      blockingInterruptions: { known: 251, affected: 2 },
    });
    expect(coverage?.byRuntime).toEqual([
      {
        runtime: 'claude',
        eligible: 7,
        scored: 6,
        legacy: 1,
        unrecorded: 0,
        unavailable: 0,
        unavailableReasons: [],
        blockingInterruptions: { known: 7, affected: 0 },
      },
      {
        runtime: 'codex',
        eligible: 243,
        scored: 1,
        legacy: 0,
        unrecorded: 2,
        unavailable: 240,
        unavailableReasons: [{ reason: 'unresolved_write', count: 240 }],
        blockingInterruptions: { known: 242, affected: 2 },
      },
      {
        runtime: 'pi',
        eligible: 2,
        scored: 0,
        legacy: 0,
        unrecorded: 0,
        unavailable: 2,
        unavailableReasons: [
          { reason: 'mixed_pi_runtime', count: 1 },
          { reason: 'unknown', count: 1 },
        ],
        blockingInterruptions: { known: 2, affected: 0 },
      },
    ]);
  });

  it('sparkline length always equals days even when no pods scored', () => {
    expect(repo.getQualityAnalytics(7).sparkline).toHaveLength(7);
    expect(repo.getQualityAnalytics(90).sparkline).toHaveLength(90);
  });
});
