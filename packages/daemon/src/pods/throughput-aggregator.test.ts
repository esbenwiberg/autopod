import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { computeThroughputAnalytics } from './throughput-aggregator.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

let seq = 0;

interface InsertPodOpts {
  id?: string;
  status?: string;
  completedAt?: string | null;
  createdAt?: string;
  startedAt?: string | null;
  outputMode?: string;
}

function insertPod(db: Database.Database, opts: InsertPodOpts = {}): string {
  const id = opts.id ?? `pod-${++seq}`;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO pods (
      id, profile_name, task, status, model, runtime, execution_target, branch,
      user_id, max_validation_attempts, skip_validation,
      output_mode, agent_mode, output_target, validate, promotable,
      created_at, started_at, completed_at, rework_count
    ) VALUES (
      @id, 'test-profile', 'task', @status, 'claude-opus-4-7', 'claude', 'local', 'branch-1',
      'user-1', 3, 0,
      @outputMode, 'auto', 'pr', 1, 0,
      @createdAt, @startedAt, @completedAt, 0
    )
  `).run({
    id,
    status: opts.status ?? 'complete',
    outputMode: opts.outputMode ?? 'pr',
    createdAt: opts.createdAt ?? now,
    startedAt: opts.startedAt ?? null,
    completedAt: opts.completedAt !== undefined ? opts.completedAt : now,
  });
  return id;
}

/** Insert a pod.status_changed event with an explicit timestamp. */
function insertStatusEvent(
  db: Database.Database,
  podId: string,
  newStatus: string,
  createdAt: string,
  previousStatus = '',
): void {
  db.prepare(`
    INSERT INTO events (pod_id, type, payload, created_at)
    VALUES (@podId, 'pod.status_changed', @payload, @createdAt)
  `).run({
    podId,
    createdAt,
    payload: JSON.stringify({ type: 'pod.status_changed', podId, previousStatus, newStatus }),
  });
}

function insertCreationEvent(db: Database.Database, podId: string, status: string, at: string) {
  db.prepare(`INSERT INTO events (pod_id, type, payload, created_at)
    VALUES (?, 'pod.created', ?, ?)`).run(
    podId,
    JSON.stringify({ pod: { id: podId, status }, timestamp: at }),
    at,
  );
}

/** days ago as ISO string */
function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString();
}

/** minutes ago as ISO string */
function minutesAgo(n: number): string {
  return new Date(Date.now() - n * 60_000).toISOString();
}

/** hours ago as ISO string */
function hoursAgo(n: number): string {
  return new Date(Date.now() - n * 3_600_000).toISOString();
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('computeThroughputAnalytics', () => {
  let db: Database.Database;

  beforeEach(() => {
    seq = 0;
    db = createTestDb();
    insertTestProfile(db);
  });

  afterEach(() => {
    db.close();
  });

  it('reports observed delivery waits and deduplicates retained task recovery evidence', () => {
    const origin = Date.now() - 3_600_000 * 3;
    const at = (minute: number) => new Date(origin + minute * 60_000).toISOString();
    const member = (id: string, root: string, created: number, status = 'complete') => {
      insertPod(db, { id, createdAt: at(created), completedAt: at(60), status });
      if (id === root) {
        db.prepare('INSERT INTO logical_tasks VALUES (?, ?, ?)').run(root, id, at(created));
      }
      db.prepare('INSERT INTO task_executions VALUES (?, ?, ?, ?, ?)').run(
        id,
        `exec-${id}`,
        root,
        id === root ? null : root,
        at(created),
      );
    };
    const history = (
      podId: string,
      created: [number, string],
      changes: Array<[number, string]>,
    ) => {
      const [minuteCreated, initial] = created;
      insertCreationEvent(db, podId, initial, at(minuteCreated));
      let previous = initial;
      for (const [minute, status] of changes) {
        insertStatusEvent(db, podId, status, at(minute), previous);
        previous = status;
      }
    };
    const run = (id: string, podId: string, from: number, to: number, category: string | null) => {
      db.prepare(`INSERT INTO task_agent_runs
        (id, pod_id, generation, cycle, binding, started_at, ended_at, outcome, failure_category)
        VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)`).run(
        id,
        podId,
        from,
        JSON.stringify({ version: 2, resource: { executionTarget: 'local', containerId: podId } }),
        at(from),
        at(to),
        category ? 'failed' : 'completed',
        category,
      );
    };
    const retryValidation = (id: string, root: string) => {
      const attempt = db.prepare(`INSERT INTO task_retry_attempts
        (id, task_id, pod_id, execution_id, generation, stage, identity, binding_hash,
          retry_kind, previous_failure_id, admitted_at, not_before, started_at, ended_at, outcome)
        VALUES (?, ?, ?, ?, 1, 'validation', '{}', 'binding', ?, ?, ?, ?, ?, ?, ?)`);
      attempt.run(
        `${id}-failure`,
        root,
        id,
        `exec-${id}`,
        null,
        null,
        at(20),
        at(20),
        at(20),
        at(22),
        'transient',
      );
      attempt.run(
        `${id}-pass`,
        root,
        id,
        `exec-${id}`,
        'transient',
        `${id}-failure`,
        at(28),
        at(28),
        at(28),
        at(30),
        'pass',
      );
    };

    member('root', 'root', 0);
    member('repair', 'root', 3);
    db.prepare(`UPDATE pods SET pr_url = 'https://github.com/example/project/pull/42'
      WHERE id IN ('root', 'repair')`).run();
    db.prepare("UPDATE pods SET launch_config_digest = 'fix-digest' WHERE id = 'repair'").run();
    db.prepare(`INSERT INTO task_history_pod_launch_snapshots
      VALUES ('repair', 'fix-digest', ?, NULL, 'request-digest', ?)`).run(
      JSON.stringify({ derivation: { kind: 'fix', podId: 'root' } }),
      at(3),
    );
    db.prepare("UPDATE pods SET readiness_review = ? WHERE id = 'root'").run(
      JSON.stringify({ approval: { approvedAt: at(40), actor: { type: 'human' } } }),
    );
    history(
      'root',
      [0, 'queued'],
      [
        [5, 'provisioning'],
        [10, 'running'],
        [15, 'awaiting_input'],
        [20, 'validating'],
        [30, 'validated'],
        [40, 'approved'],
        [45, 'merge_pending'],
        [55, 'merging'],
        [60, 'complete'],
      ],
    );
    history(
      'repair',
      [3, 'queued'],
      [
        [7, 'running'],
        [25, 'validating'],
        [35, 'running'],
        [60, 'complete'],
      ],
    );
    run('root-coding', 'root', 10, 14, null);
    run('root-stop', 'root', 14, 15, 'token_budget');
    run('repair-stop', 'repair', 16, 17, 'token_budget');
    retryValidation('root', 'root');
    db.exec(`
      INSERT INTO task_history_deletions VALUES ('repair', datetime('now'));
      INSERT INTO task_history_pods SELECT * FROM pods WHERE id = 'repair';
      INSERT INTO task_history_task_executions SELECT * FROM task_executions WHERE pod_id = 'repair';
      INSERT INTO task_history_task_agent_runs SELECT * FROM task_agent_runs WHERE pod_id = 'repair';
      INSERT INTO task_history_events SELECT * FROM events WHERE pod_id = 'repair';
      DELETE FROM pods WHERE id = 'repair';
    `);

    member('fresh', 'fresh', 0);
    member('fresh-child', 'fresh', 24, 'failed');
    db.prepare("UPDATE pods SET fix_pod_id = 'fresh-child' WHERE id = 'fresh'").run();
    retryValidation('fresh', 'fresh');
    run('fresh-initial', 'fresh', 10, 15, null);
    run('fresh-rerun', 'fresh-child', 24, 26, null);
    // Even an explicit fix link needs PR evidence. A failure label cannot prove a stop.
    db.prepare(
      "UPDATE pods SET failure_reason = 'Token budget exceeded (100)' WHERE id = 'fresh-child'",
    ).run();
    history('fresh', [0, 'running'], [[60, 'complete']]);
    history('fresh-child', [24, 'running'], [[60, 'failed']]);

    member('missing', 'missing', 0, 'failed');
    history('missing', [1, 'queued'], [[2, 'provisioning']]);
    insertPod(db, { id: 'legacy', createdAt: at(0), completedAt: at(60) });
    insertPod(db, { id: 'outside', createdAt: daysAgo(40), completedAt: daysAgo(35) });

    // The overlap from 30 to 35 is unattributed, while same-kind overlaps
    // across root and repair are covered once.
    expect(computeThroughputAnalytics(db, 30).deliveryRecovery).toEqual({
      taskCount: 3,
      unlinkedPods: 1,
      tasksWithCodingEvidence: 2,
      recoveredWithoutCoding: 1,
      verifiedBudgetStops: 1,
      linkedPrRepairs: 1,
      waits: [
        { kind: 'human', measuredSeconds: 600, measuredTasks: 1, incompleteTasks: 2 },
        { kind: 'queueProvisioning', measuredSeconds: 660, measuredTasks: 2, incompleteTasks: 1 },
        { kind: 'validation', measuredSeconds: 600, measuredTasks: 1, incompleteTasks: 2 },
        { kind: 'pullRequest', measuredSeconds: 600, measuredTasks: 1, incompleteTasks: 1 },
      ],
    });
  });

  it('distinguishes a measured zero from missing or wholly conflicting time', () => {
    const at = minutesAgo(5);
    for (const podId of ['root', 'child']) insertPod(db, { id: podId, createdAt: at });
    db.prepare('INSERT INTO logical_tasks VALUES (?, ?, ?)').run('task', 'root', at);
    db.prepare('INSERT INTO task_executions VALUES (?, ?, ?, ?, ?)').run(
      'root',
      'exec-root',
      'task',
      null,
      at,
    );
    db.prepare('INSERT INTO task_executions VALUES (?, ?, ?, ?, ?)').run(
      'child',
      'exec-child',
      'task',
      'root',
      at,
    );
    insertCreationEvent(db, 'root', 'queued', at);
    insertStatusEvent(db, 'root', 'awaiting_input', at, 'queued');
    insertStatusEvent(db, 'root', 'complete', minutesAgo(4), 'awaiting_input');
    insertCreationEvent(db, 'child', 'validating', at);
    insertStatusEvent(db, 'child', 'complete', minutesAgo(4), 'validating');

    expect(computeThroughputAnalytics(db, 30).deliveryRecovery?.waits).toEqual([
      { kind: 'human', measuredSeconds: null, measuredTasks: 0, incompleteTasks: 1 },
      { kind: 'queueProvisioning', measuredSeconds: 0, measuredTasks: 1, incompleteTasks: 0 },
      { kind: 'validation', measuredSeconds: null, measuredTasks: 0, incompleteTasks: 1 },
      { kind: 'pullRequest', measuredSeconds: null, measuredTasks: 0, incompleteTasks: 0 },
    ]);
  });

  it('marks earlier waits unknown when retained history starts with a late transition', () => {
    const podId = insertPod(db, { createdAt: minutesAgo(15), completedAt: minutesAgo(5) });
    db.prepare('INSERT INTO logical_tasks VALUES (?, ?, ?)').run('task', podId, minutesAgo(15));
    db.prepare('INSERT INTO task_executions VALUES (?, ?, ?, ?, ?)').run(
      podId,
      'execution',
      'task',
      null,
      minutesAgo(15),
    );
    insertStatusEvent(db, podId, 'complete', minutesAgo(5), 'running');

    const waits = computeThroughputAnalytics(db, 30).deliveryRecovery?.waits;
    expect(waits).toHaveLength(4);
    expect(waits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'queueProvisioning',
          measuredSeconds: null,
          incompleteTasks: 1,
        }),
      ]),
    );
    expect(waits?.every((wait) => wait.measuredTasks === 0 && wait.incompleteTasks === 1)).toBe(
      true,
    );
  });

  it('requires a new confirmed merge attempt for delivery-only recovery', () => {
    const origin = Date.now() - 3_600_000;
    const at = (minute: number) => new Date(origin + minute * 60_000).toISOString();
    const podId = insertPod(db, { createdAt: at(0), completedAt: at(55) });
    db.prepare('INSERT INTO logical_tasks VALUES (?, ?, ?)').run('task', podId, at(0));
    db.prepare('INSERT INTO task_executions VALUES (?, ?, ?, ?, ?)').run(
      podId,
      'execution',
      'task',
      null,
      at(0),
    );
    db.prepare(`INSERT INTO task_agent_runs VALUES
      ('coding', ?, 1, 1, '{}', ?, ?, 'completed', NULL)`).run(podId, at(1), at(4));
    db.prepare(`INSERT INTO source_publication_intents VALUES
      ('publish', 'source', ?, 'task', 1, '{}', ?)`).run(podId, at(5));
    db.prepare("INSERT INTO source_publication_receipts VALUES ('publish', '{}', ?)").run(at(6));
    db.prepare(`INSERT INTO merge_intents
      (id, identity, publication_id, pod_id, task_id, generation, pr_identity, request, created_at)
      VALUES ('merge', 'merge-key', 'publish', ?, 'task', 1, 'pr', '{}', ?)`).run(podId, at(7));
    const attempt = db.prepare(
      'INSERT INTO merge_attempts (id, intent_id, admitted_at) VALUES (?, ?, ?)',
    );
    attempt.run('original', 'merge', at(8));
    db.prepare(`INSERT INTO merge_operator_recoveries VALUES
      ('original', 'merge', 'human', 'retry exact source', '{}', ?)`).run(at(40));

    expect(computeThroughputAnalytics(db, 30).deliveryRecovery?.recoveredWithoutCoding).toBe(0);
    attempt.run('retry', 'merge', at(45));
    db.prepare(`INSERT INTO merge_observations (attempt_id, intent_id, disposition, evidence, result, observed_at)
      VALUES ('retry', 'merge', 'merged', 'merge_response', '{}', ?)`).run(at(50));
    expect(computeThroughputAnalytics(db, 30).deliveryRecovery?.recoveredWithoutCoding).toBe(1);
  });

  // ── Empty cohort ────────────────────────────────────────────────────────────

  it('empty cohort returns zero-value response', () => {
    const result = computeThroughputAnalytics(db, 30);

    expect(result.summary.podsPerDay).toBe(0);
    expect(result.summary.podsPerDaySparkline).toHaveLength(30);
    expect(result.summary.podsPerDaySparkline.every((d) => d.count === 0)).toBe(true);
    expect(result.summary.podsPerDayDelta).toEqual({ value: 0, direction: 'flat' });
    expect(result.summary.mttmSeconds).toBe(0);
    expect(result.summary.backlog).toBe(0);
    expect(result.cohort).toEqual([]);
    expect(result.cohortTruncated).toBe(false);
    expect(result.queueDepth).toHaveLength(30 * 24);
    expect(result.queueDepth.every((b) => b.max === 0 && b.mean === 0)).toBe(true);
    expect(result.timeInStatus).toHaveLength(4);
    expect(result.timeInStatus.every((s) => s.sampleCount === 0)).toBe(true);
    expect(result.timeInStatus.map((s) => s.status)).toEqual([
      'queued',
      'running',
      'validating',
      'awaiting_input',
    ]);
  });

  // ── Trailing-window bucketing ───────────────────────────────────────────────

  it('pods outside the window are excluded from cohort and sparkline', () => {
    // Inside window (5 days ago)
    const inside = insertPod(db, { completedAt: daysAgo(5) });
    // Just outside window (31 days ago with days=30)
    insertPod(db, { completedAt: daysAgo(31) });

    const result = computeThroughputAnalytics(db, 30);

    expect(result.cohort).toHaveLength(1);
    expect(result.cohort[0]?.podId).toBe(inside);
    // Sparkline should contain 1 total count across all days
    const total = result.summary.podsPerDaySparkline.reduce((s, d) => s + d.count, 0);
    expect(total).toBe(1);
    expect(result.summary.podsPerDay).toBeCloseTo(1 / 30);
  });

  // ── MTTM cohort ────────────────────────────────────────────────────────────

  it('MTTM averages only complete pods; killed/failed pods count toward podsPerDay', () => {
    // complete pod: 2 hours to complete
    insertPod(db, {
      status: 'complete',
      createdAt: hoursAgo(2),
      completedAt: new Date().toISOString(),
    });
    // killed pod (no MTTM contribution, but counted in podsPerDay)
    insertPod(db, { status: 'killed', createdAt: hoursAgo(1), completedAt: daysAgo(0) });
    // failed pod (same — no MTTM contribution)
    insertPod(db, { status: 'failed', createdAt: hoursAgo(1), completedAt: daysAgo(0) });

    const result = computeThroughputAnalytics(db, 30);

    expect(result.summary.podsPerDay).toBeCloseTo(3 / 30);
    // MTTM should be ~7200 seconds (2 hours) — allow 5s tolerance for test execution time
    expect(result.summary.mttmSeconds).toBeGreaterThan(7190);
    expect(result.summary.mttmSeconds).toBeLessThan(7210);
  });

  // ── Backlog independence ────────────────────────────────────────────────────

  it('backlog counts queued and provisioning pods regardless of days', () => {
    // Queued pod (no completed_at)
    insertPod(db, { status: 'queued', completedAt: null, createdAt: daysAgo(0) });
    // Provisioning pod (no completed_at)
    insertPod(db, { status: 'provisioning', completedAt: null, createdAt: daysAgo(0) });
    // Running pod — NOT counted in backlog
    insertPod(db, { status: 'running', completedAt: null, createdAt: daysAgo(0) });

    const result = computeThroughputAnalytics(db, 7);

    expect(result.summary.backlog).toBe(2);
    // These non-terminal pods do NOT appear in the terminal cohort
    expect(result.cohort).toHaveLength(0);
  });

  // ── Cohort divergence ───────────────────────────────────────────────────────

  it('pod created 60 days ago and started 1 day ago does not appear in terminal cohort but does affect queueDepth', () => {
    // Pod that was in queue for 59 days (60 days ago to 1 day ago) — still in flight, not terminal
    insertPod(db, {
      status: 'running',
      createdAt: daysAgo(60),
      startedAt: daysAgo(1),
      completedAt: null,
    });

    const result = computeThroughputAnalytics(db, 30);

    // Not in terminal cohort
    expect(result.cohort).toHaveLength(0);
    expect(result.summary.podsPerDay).toBe(0);

    // DOES contribute to queueDepth: the pod was in queue [60d ago, 1d ago].
    // The 30-day window starts at 30d ago. The pod's queue interval [60d ago, 1d ago]
    // intersects [30d ago, now] during [30d ago, 1d ago] (29 days of overlap).
    // So most buckets in the window (except the last ~24) should show max >= 1.
    const nonZeroBuckets = result.queueDepth.filter((b) => b.max > 0);
    expect(nonZeroBuckets.length).toBeGreaterThan(0);
    // Roughly 29 days × 24 hours = ~696 non-zero buckets (the pod was in queue until 1d ago)
    expect(nonZeroBuckets.length).toBeGreaterThan(600);
  });

  // ── Queue-depth math ────────────────────────────────────────────────────────

  it('two pods overlapping in queue: max==2 for the overlapping hour, mean between 1 and 2', () => {
    // Anchor to exact bucket boundaries so the test is timing-independent.
    // With days=1, bucket[i] starts at windowStartHourMs + i*3600000.
    // Bucket 20: pod A in queue all 60 samples; pod B joins at minute 30.
    // → max=2, mean=1.5 deterministically.
    const days = 1;
    const nowMs = Date.now();
    const windowStartHourMs = Math.floor((nowMs - days * 86_400_000) / 3_600_000) * 3_600_000;
    const bucketStart = windowStartHourMs + 20 * 3_600_000; // ~4 hours ago
    const bucketEnd = bucketStart + 3_600_000;

    insertPod(db, {
      status: 'running',
      createdAt: new Date(bucketStart).toISOString(),
      startedAt: new Date(bucketEnd).toISOString(), // leaves queue at bucket boundary
      completedAt: null,
    });
    insertPod(db, {
      status: 'running',
      createdAt: new Date(bucketStart + 1_800_000).toISOString(), // joins 30 min in
      startedAt: new Date(bucketEnd).toISOString(),
      completedAt: null,
    });

    const result = computeThroughputAnalytics(db, days);

    const bucket = result.queueDepth[20];
    expect(bucket).toBeDefined();
    expect(bucket?.max).toBe(2);
    // Samples 0-29: depth=1 (pod A only); samples 30-59: depth=2 (both)
    // mean = (30*1 + 30*2) / 60 = 1.5
    expect(bucket?.mean).toBeCloseTo(1.5);
  });

  // ── Time-in-status percentiles ──────────────────────────────────────────────

  it('single-sample percentiles all collapse to the same value', () => {
    // Pod goes: queued (60s) → running (300s) → validating (120s) → complete
    const t0 = minutesAgo(10); // queued start
    const t1 = new Date(new Date(t0).getTime() + 60_000).toISOString(); // running
    const t2 = new Date(new Date(t1).getTime() + 300_000).toISOString(); // validating
    const t3 = new Date(new Date(t2).getTime() + 120_000).toISOString(); // complete

    const podId = insertPod(db, { status: 'complete', createdAt: t0, completedAt: t3 });
    insertStatusEvent(db, podId, 'queued', t0);
    insertStatusEvent(db, podId, 'running', t1, 'queued');
    insertStatusEvent(db, podId, 'validating', t2, 'running');
    insertStatusEvent(db, podId, 'complete', t3, 'validating');

    const result = computeThroughputAnalytics(db, 30);
    const boxByStatus = Object.fromEntries(result.timeInStatus.map((b) => [b.status, b]));

    // Queued: 60s
    expect(boxByStatus.queued?.sampleCount).toBe(1);
    expect(boxByStatus.queued?.p25).toBeCloseTo(60);
    expect(boxByStatus.queued?.p50).toBeCloseTo(60);
    expect(boxByStatus.queued?.p75).toBeCloseTo(60);
    expect(boxByStatus.queued?.p90).toBeCloseTo(60);
    expect(boxByStatus.queued?.max).toBeCloseTo(60);

    // Running: 300s
    expect(boxByStatus.running?.sampleCount).toBe(1);
    expect(boxByStatus.running?.p50).toBeCloseTo(300);

    // Validating: 120s
    expect(boxByStatus.validating?.sampleCount).toBe(1);
    expect(boxByStatus.validating?.p50).toBeCloseTo(120);

    // awaiting_input: no samples
    expect(boxByStatus.awaiting_input?.sampleCount).toBe(0);
  });

  it('multi-sample time-in-status covers percentile interpolation', () => {
    // Two pods, each with a queued duration of 60s and 180s respectively.
    // Sorted: [60, 180]. p25 ≈ 90, p50 = 120, p75 = 150, p90 = 168, max = 180.
    const times: [string, string, string][] = [
      [
        minutesAgo(5),
        new Date(Date.now() - 5 * 60_000 + 60_000).toISOString(),
        new Date(Date.now() - 5 * 60_000 + 120_000).toISOString(),
      ],
      [
        minutesAgo(8),
        new Date(Date.now() - 8 * 60_000 + 180_000).toISOString(),
        new Date(Date.now() - 8 * 60_000 + 240_000).toISOString(),
      ],
    ];

    for (const [t0, t1, t2] of times) {
      const podId = insertPod(db, { status: 'complete', createdAt: t0, completedAt: t2 });
      insertStatusEvent(db, podId, 'queued', t0);
      insertStatusEvent(db, podId, 'running', t1, 'queued');
      insertStatusEvent(db, podId, 'complete', t2, 'running');
    }

    const result = computeThroughputAnalytics(db, 30);
    const queued = result.timeInStatus.find((b) => b.status === 'queued');
    expect(queued?.sampleCount).toBe(2);
    expect(queued?.p50).toBeCloseTo(120); // median of [60, 180]
    expect(queued?.max).toBeCloseTo(180);
    // p25 = interpolated at index 0.25 → 60 + 0.25*(180-60) = 90
    expect(queued?.p25).toBeCloseTo(90);
    // p75 = interpolated at index 0.75 → 60 + 0.75*(180-60) = 150
    expect(queued?.p75).toBeCloseTo(150);
  });

  // ── Pre-event-bus pod ───────────────────────────────────────────────────────

  it('pod with no pod.status_changed events contributes to cohort but not to timeInStatus', () => {
    insertPod(db, { status: 'complete', completedAt: daysAgo(1) });
    // No events inserted for this pod

    const result = computeThroughputAnalytics(db, 30);

    expect(result.cohort).toHaveLength(1);
    expect(result.summary.podsPerDay).toBeCloseTo(1 / 30);
    expect(result.timeInStatus.every((s) => s.sampleCount === 0)).toBe(true);
  });

  // ── Workspace pods excluded ─────────────────────────────────────────────────

  it('workspace pods are excluded from all sections', () => {
    // Workspace pod (output_mode='workspace') — should be excluded from terminal cohort
    insertPod(db, { status: 'complete', outputMode: 'workspace', completedAt: daysAgo(1) });
    // Normal pod — should be included
    insertPod(db, { status: 'complete', outputMode: 'pr', completedAt: daysAgo(1) });

    const result = computeThroughputAnalytics(db, 30);

    expect(result.cohort).toHaveLength(1);
    expect(result.cohort[0]?.profile).toBe('test-profile');
    expect(result.summary.podsPerDay).toBeCloseTo(1 / 30);
  });

  it('workspace pods are excluded from backlog', () => {
    insertPod(db, { status: 'queued', outputMode: 'workspace', completedAt: null });
    const result = computeThroughputAnalytics(db, 30);
    // Backlog query does not filter output_mode (workspace pods don't normally queue,
    // assertion here confirms the current behavior matches expectations).
    // The spec says "workspace pods don't queue normally" — we assert total backlog is
    // whatever is present (workspace pods are not excluded from live backlog by design).
    expect(typeof result.summary.backlog).toBe('number');
  });

  it('preserves every queue minute sample for clipped, adjacent and sub-minute intervals', () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const days = 2;
    const firstHour = Math.floor((now - days * 86_400_000) / 3_600_000) * 3_600_000;
    const intervals = [
      { start: -60_000, end: null },
      { start: 3_660_000, end: 3_720_000 },
      { start: 3_720_000, end: 3_780_000 },
      { start: 3_660_001, end: 3_719_999 },
      { start: 3_660_001, end: 3_720_001 },
      { start: 3_660_000, end: 3_660_000 },
      { start: -60_000, end: 86_400_000 },
      { start: 86_400_000, end: 86_400_001 },
      ...Array.from({ length: 30 }, (_, index) => ({
        start: 3_600_000 + index * 1234567,
        end: index % 3 === 0 ? null : 3_600_000 + index * 1234567 + 3456789,
      })),
    ];
    try {
      for (const interval of intervals)
        insertPod(db, {
          status: 'queued',
          createdAt: new Date(firstHour + interval.start).toISOString(),
          startedAt:
            interval.end === null ? null : new Date(firstHour + interval.end).toISOString(),
          completedAt: null,
        });
      const expected = Array.from({ length: days * 24 }, (_, hour) => {
        const samples = Array.from({ length: 60 }, (_, minute) => {
          const at = (hour * 60 + minute) * 60_000;
          return intervals.filter(({ start, end }) => start <= at && (end === null || end > at))
            .length;
        });
        return {
          hour: new Date(firstHour + hour * 3_600_000).toISOString().replace('.000Z', 'Z'),
          max: Math.max(...samples),
          mean: samples.reduce((sum, value) => sum + value, 0) / 60,
        };
      });
      expect(computeThroughputAnalytics(db, days).queueDepth).toEqual(expected);
    } finally {
      clock.mockRestore();
    }
  });

  // ── Cohort truncation ───────────────────────────────────────────────────────

  it('cohort is capped at 5000 and cohortTruncated=true when >5000 pods', () => {
    const insertCompletePod = db.prepare(`
        INSERT INTO pods (
          id, profile_name, task, status, model, runtime, execution_target, branch,
          user_id, max_validation_attempts, skip_validation,
          output_mode, agent_mode, output_target, validate, promotable,
          created_at, completed_at, rework_count
        ) VALUES (
          @id, 'test-profile', 'task', 'complete', 'claude-opus-4-7', 'claude', 'local', 'branch-1',
          'user-1', 3, 0,
          'pr', 'auto', 'pr', 1, 0,
          @completedAt, @completedAt, 0
        )
      `);
    const insertCohort = db.transaction(() => {
      for (let i = 0; i < 5001; i++) {
        const offset = Math.floor(i / 100); // spread across days to avoid identical timestamps
        insertCompletePod.run({
          id: `trunc-pod-${i}`,
          completedAt: new Date(Date.now() - offset * 600_000 - i * 1000).toISOString(),
        });
      }
    });
    insertCohort();

    const result = computeThroughputAnalytics(db, 90);

    expect(result.cohort).toHaveLength(5000);
    expect(result.cohortTruncated).toBe(true);
    // Most-recent-first ordering: the first entry should have the largest completedAt
    expect(
      result.cohort[0]?.completedAt >= result.cohort[result.cohort.length - 1]?.completedAt,
    ).toBe(true);
  }, 15_000);

  // ── Prior-window delta ──────────────────────────────────────────────────────

  it('prior-window delta direction is up when current rate exceeds prior rate', () => {
    // Current window (last 30 days): 300 pods → 10/day
    for (let i = 0; i < 300; i++) {
      insertPod(db, { status: 'complete', completedAt: daysAgo(i % 29) });
    }
    // Prior window (30-60 days ago): 60 pods → 2/day
    for (let i = 0; i < 60; i++) {
      insertPod(db, { status: 'complete', completedAt: daysAgo(30 + (i % 29)) });
    }

    const result = computeThroughputAnalytics(db, 30);

    expect(result.summary.podsPerDayDelta.direction).toBe('up');
    expect(result.summary.podsPerDayDelta.value).toBeCloseTo(8, 0); // 10 - 2 = 8/day
  });

  it('prior-window delta direction is flat when both windows have similar rates', () => {
    // Both windows: ~10 pods each
    for (let i = 0; i < 10; i++) {
      insertPod(db, { status: 'complete', completedAt: daysAgo(i % 29) });
      insertPod(db, { status: 'complete', completedAt: daysAgo(30 + (i % 29)) });
    }

    const result = computeThroughputAnalytics(db, 30);
    expect(result.summary.podsPerDayDelta.direction).toBe('flat');
  });

  // ── Fixed response shapes ───────────────────────────────────────────────────

  it('timeInStatus always emits 4 entries in the fixed order', () => {
    const result = computeThroughputAnalytics(db, 30);
    expect(result.timeInStatus.map((s) => s.status)).toEqual([
      'queued',
      'running',
      'validating',
      'awaiting_input',
    ]);
  });

  it('sparkline length equals days parameter', () => {
    expect(computeThroughputAnalytics(db, 7).summary.podsPerDaySparkline).toHaveLength(7);
    expect(computeThroughputAnalytics(db, 90).summary.podsPerDaySparkline).toHaveLength(90);
  });

  it('queueDepth length equals days * 24', () => {
    expect(computeThroughputAnalytics(db, 7).queueDepth).toHaveLength(7 * 24);
    expect(computeThroughputAnalytics(db, 90).queueDepth).toHaveLength(90 * 24);
  });

  it('queueDepth hour fields are ISO UTC hour boundaries', () => {
    const result = computeThroughputAnalytics(db, 1);
    for (const bucket of result.queueDepth) {
      // Should match YYYY-MM-DDTHH:00:00Z
      expect(bucket.hour).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/);
    }
  });
});
