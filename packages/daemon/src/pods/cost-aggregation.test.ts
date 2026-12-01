import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { aggregateCost, parseDays } from './cost-aggregation.js';
import { computePodCostBreakdown } from './pod-cost-breakdown.js';
import type { PodRepository } from './pod-repository.js';
import { createPodRepository } from './pod-repository.js';
import { createSandboxComputeCost } from './sandbox-compute-cost.js';

// ---------------------------------------------------------------------------
// Helper to insert a minimal terminal pod directly via SQL
// ---------------------------------------------------------------------------

interface InsertPodOptions {
  id?: string;
  profileName?: string;
  status?: string;
  model?: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  completedAt?: string;
  phaseTokenUsage?: Record<string, unknown> | null;
  outputMode?: string;
  agentMode?: string;
  executionTarget?: 'local' | 'sandbox';
}

let podCounter = 0;

function insertPod(db: Database.Database, opts: InsertPodOptions = {}): string {
  const id = opts.id ?? `pod-${++podCounter}`;
  db.prepare(`
    INSERT INTO pods (
      id, profile_name, task, status, model, runtime, execution_target, branch,
      user_id, max_validation_attempts, skip_validation,
      output_mode, agent_mode, output_target, validate, promotable,
      cost_usd, input_tokens, output_tokens, completed_at, phase_token_usage
    ) VALUES (
      @id, @profileName, 'test task', @status, @model, 'claude', @executionTarget, 'branch-1',
      'user-1', 3, 0,
      @outputMode, @agentMode, 'pr', 1, 0,
      @costUsd, @inputTokens, @outputTokens, @completedAt, @phaseTokenUsage
    )
  `).run({
    id,
    profileName: opts.profileName ?? 'test-profile',
    status: opts.status ?? 'complete',
    model: opts.model ?? 'claude-opus-4-7',
    outputMode: opts.outputMode ?? 'pr',
    agentMode: opts.agentMode ?? 'auto',
    executionTarget: opts.executionTarget ?? 'local',
    costUsd: opts.costUsd ?? 0,
    inputTokens: opts.inputTokens ?? 0,
    outputTokens: opts.outputTokens ?? 0,
    completedAt: opts.completedAt ?? new Date().toISOString(),
    phaseTokenUsage:
      opts.phaseTokenUsage !== undefined ? JSON.stringify(opts.phaseTokenUsage) : null,
  });
  return id;
}

// ---------------------------------------------------------------------------
// Shared fixture: a reference "now" so tests are deterministic
// ---------------------------------------------------------------------------

// now = 2024-06-15T12:00:00.000Z
const NOW_MS = Date.UTC(2024, 5, 15, 12, 0, 0, 0);
const nowFn = () => new Date(NOW_MS);
// windowStart for 30-day window
const WINDOW_START_MS = NOW_MS - 30 * 86_400_000;
const WINDOW_START_ISO = new Date(WINDOW_START_MS).toISOString();
const PRIOR_START_MS = WINDOW_START_MS - 30 * 86_400_000;
const PRIOR_START_ISO = new Date(PRIOR_START_MS).toISOString();

function msToIso(ms: number): string {
  return new Date(ms).toISOString();
}

describe('aggregateCost', () => {
  let db: Database.Database;
  let podRepo: PodRepository;

  beforeEach(() => {
    podCounter = 0;
    db = createTestDb();
    insertTestProfile(db);
    podRepo = createPodRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it('rolls up durable sandbox evidence once per pod in the selected completion cohort', () => {
    const store = createSandboxComputeCost(db);
    const sandbox = (options: InsertPodOptions = {}) =>
      insertPod(db, {
        executionTarget: 'sandbox',
        completedAt: msToIso(NOW_MS - 1000),
        ...options,
      });
    const observe = (
      podId: string,
      resourceKey: string,
      at: number,
      state: 'running' | 'terminal' | 'unknown',
    ) =>
      store.observe({
        resourceKey,
        sandboxId: resourceKey,
        podId,
        region: 'swedencentral',
        at,
        state,
        cpu: 1,
        gib: 2,
      });
    const allocation = (podId: string, key: string, at: number, elapsedMs: number) => {
      observe(podId, key, at, 'running');
      observe(podId, key, at + elapsedMs, 'terminal');
    };

    const archived = sandbox({ costUsd: 4, completedAt: WINDOW_START_ISO });
    allocation(archived, 'first', WINDOW_START_MS - 20_000, 10_000);
    allocation(archived, 'second', NOW_MS - 16_000, 12_000);
    const partial = sandbox({ costUsd: 2, status: 'failed' });
    allocation(partial, 'third', NOW_MS - 16_000, 8_000);
    const unusable = sandbox();
    observe(unusable, 'unknown', NOW_MS - 500, 'unknown');
    sandbox();
    const docker = insertPod(db, { costUsd: 1, completedAt: msToIso(NOW_MS - 1000) });
    allocation(docker, 'local-excluded', NOW_MS - 10_000, 2000);
    const prior = sandbox({ costUsd: 3, completedAt: msToIso(WINDOW_START_MS - 1) });
    allocation(prior, 'prior', NOW_MS - 10_000, 2000);
    const future = sandbox({ completedAt: msToIso(NOW_MS + 1) });
    allocation(future, 'future', NOW_MS - 1000, 1000);
    const running = sandbox({ status: 'running' });
    allocation(running, 'running', NOW_MS - 10_000, 2000);
    const interactive = sandbox({ agentMode: 'interactive' });
    allocation(interactive, 'interactive', NOW_MS - 10_000, 2000);

    const expected = (store.get(archived).estimateUsd ?? 0) + (store.get(partial).estimateUsd ?? 0);
    const live = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    podRepo.delete(archived);
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });

    expect(result.sandboxCompute).toEqual(live.sandboxCompute);
    expect(result.sandboxCompute).toEqual({
      estimateUsd: expected,
      eligiblePodCount: 4,
      usablePodCount: 2,
      partialPodCount: 2,
      unavailablePodCount: 2,
      observationCutoff: msToIso(NOW_MS - 500),
    });
    expect(expected).toBeCloseTo(0.00045, 12);
    expect(result.total).toBe(7);
    expect(result.deltaVsPrior).toEqual({ value: 4, direction: 'up' });
    expect(result.sparkline.reduce((sum, point) => sum + point.costUsd, 0)).toBe(7);
    expect(result.byPhase).toEqual(live.byPhase);
    expect(result.byPhase.reduce((sum, phase) => sum + phase.costUsd, 0)).toBe(7);
    expect(result.waste).toEqual({ total: 2, podCount: 1 });
    expect(result.top10[0]).toMatchObject({ podId: archived, historyArchived: true, costUsd: 4 });
  });

  it('reports an unavailable amount when no eligible sandbox has usable evidence', () => {
    insertPod(db, { executionTarget: 'sandbox', completedAt: WINDOW_START_ISO });
    expect(aggregateCost({ podRepo, now: nowFn }, { days: 30 }).sandboxCompute).toEqual({
      estimateUsd: null,
      eligiblePodCount: 1,
      usablePodCount: 0,
      partialPodCount: 0,
      unavailablePodCount: 1,
      observationCutoff: null,
    });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Empty DB
  // ──────────────────────────────────────────────────────────────────────────

  it('retains corrected current and prior-window cost after deleting every pod in a task', () => {
    const current = insertPod(db, {
      id: 'deleted-current',
      costUsd: 8,
      completedAt: msToIso(NOW_MS - 1000),
      phaseTokenUsage: {},
    });
    const prior = insertPod(db, {
      id: 'deleted-prior',
      costUsd: 3,
      completedAt: msToIso(WINDOW_START_MS - 1000),
      phaseTokenUsage: {},
    });
    db.prepare('UPDATE pods SET linked_pod_id = ? WHERE id = ?').run(prior, current);
    podRepo.taskExecutions?.register(current);
    db.prepare(`INSERT INTO provider_attempts(pod_id,ordinal,provider,runtime,model,profile_reference,profile_snapshot,started_at,ended_at,outcome,input_tokens,output_tokens,cost_usd)
      VALUES (?,1,'openai','codex','model','fixture','{}','2024-06-15','2024-06-15','completed',100,20,8)`).run(
      current,
    );
    db.prepare(`INSERT INTO provider_attempt_telemetry_corrections(pod_id,ordinal,input_tokens,output_tokens,cost_usd,source,reason,corrected_at)
      VALUES (?,1,10,2,2,'codex_rollout','fixture correction','2024-06-15')`).run(current);
    const before = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(before.total).toBe(2);
    expect(before.deltaVsPrior.value).toBe(-1);
    podRepo.delete(current);
    podRepo.delete(prior);
    const after = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(after.total).toBe(before.total);
    expect(after.deltaVsPrior).toEqual(before.deltaVsPrior);
    expect(after.top10).toEqual(before.top10.map((entry) => ({ ...entry, historyArchived: true })));
    expect(after.costEvidence?.knownEstimatedCostUsd).toBe(2);
    expect(after.costEvidence?.diagnostics).toContainEqual({
      podId: current,
      code: 'RETAINED_DELETED_POD',
      message: 'Deleted pod retained in recorded cost totals.',
    });
    expect(podRepo.taskExecutions?.snapshot(current).recordedCostUsd).toBe(5);
    expect(podRepo.list()).toEqual([]);
  });

  it('projects live and deleted cost without hydrating large contracts or malformed unrelated legacy JSON', () => {
    for (let i = 0; i < 128; i++) {
      const id = insertPod(db, { costUsd: 1, completedAt: msToIso(NOW_MS - 1000) });
      db.prepare('UPDATE pods SET task = ?, contract = ?, task_summary = ? WHERE id = ?').run(
        'task '.repeat(16000),
        JSON.stringify({ body: 'x'.repeat(64000) }),
        'not-json',
        id,
      );
      if (i % 2 === 0) podRepo.delete(id);
    }
    const strictRead = vi.spyOn(podRepo, 'list').mockImplementation(() => {
      throw new Error('unbounded full hydration');
    });
    const actual = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(actual.total).toBe(128);
    expect(actual.top10).toHaveLength(10);
    expect(strictRead).not.toHaveBeenCalled();
  });

  it('retains measured totals and diagnoses malformed phase telemetry', () => {
    const id = insertPod(db, {
      costUsd: 3,
      completedAt: msToIso(NOW_MS - 1000),
      phaseTokenUsage: { agent_initial: { inputTokens: 'unknown' } },
    });
    const actual = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(actual.total).toBe(3);
    expect(actual.telemetry).toMatchObject({
      completeness: 'partial',
      infrastructureCost: 'unavailable',
      diagnostics: [{ podId: id, field: 'phase_token_usage', code: 'invalid_shape' }],
    });
    expect(actual.byPhase.reduce((total, phase) => total + phase.costUsd, 0)).toBe(3);
  });

  it('preserves conflicting stored phase costs without inventing proportional attribution', () => {
    const id = insertPod(db, {
      costUsd: 2,
      completedAt: msToIso(NOW_MS - 1000),
      phaseTokenUsage: {
        agent_initial: { inputTokens: 10, outputTokens: 0, costUsd: 3 },
        agent_rework_1: { inputTokens: 5, outputTokens: 0, costUsd: 1 },
        review: { inputTokens: 2, outputTokens: 0, costUsd: 0.5 },
      },
    });
    const fleet = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    const pod = computePodCostBreakdown(podRepo.getOrThrow(id));
    expect(fleet.total).toBe(2.5);
    expect(pod.totalCostUsd).toBe(2.5);
    expect(pod.segments.find((x) => x.bucket === 'work')).toMatchObject({
      costUsd: 0,
      storedCostUsd: 3,
      attribution: 'unavailable',
    });
    expect(pod.segments.find((x) => x.bucket === 'rework')).toMatchObject({
      costUsd: 0,
      storedCostUsd: 1,
      attribution: 'unavailable',
    });
    expect(pod.segments.find((x) => x.bucket === 'unattributed')?.costUsd).toBe(2);
    expect(fleet.byPhase.find((x) => x.phase === 'agent_initial')).toBeUndefined();
    expect(fleet.costEvidence?.conflictingPodCount).toBe(1);
    expect(fleet.byPhase.find((x) => x.phase === 'agent_legacy')?.costUsd).toBe(2);
    expect(podRepo.getOrThrow(id).phaseTokenUsage?.agent_initial?.costUsd).toBe(3);
  });

  it('does not price unmeasured reviewer usage using the worker model', () => {
    const id = insertPod(db, {
      model: 'gpt-5',
      costUsd: 2,
      completedAt: msToIso(NOW_MS - 1000),
      phaseTokenUsage: {
        agent_initial: { inputTokens: 10, outputTokens: 0, costUsd: 2 },
        review: { inputTokens: 1_000_000, outputTokens: 0 },
      },
    });
    const fleet = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    const pod = computePodCostBreakdown(podRepo.getOrThrow(id));
    expect(fleet.total).toBe(2);
    expect(pod.totalCostUsd).toBe(2);
    expect(pod.segments.find((x) => x.bucket === 'validation')).toMatchObject({
      costUsd: 0,
      storedCostUsd: null,
      attribution: 'unavailable',
    });
  });

  it('empty DB returns zero-value response', () => {
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(0);
    expect(result.sparkline).toHaveLength(30);
    expect(result.sparkline.every((s) => s.costUsd === 0)).toBe(true);
    expect(result.deltaVsPrior).toEqual({ value: 0, direction: 'flat' });
    expect(result.byPhase).toEqual([]);
    expect(result.byProfileModel).toEqual([]);
    expect(result.top10).toEqual([]);
    expect(result.waste).toEqual({ total: 0, podCount: 0 });
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Sparkline length
  // ──────────────────────────────────────────────────────────────────────────

  it.each([1, 7, 30, 365])('sparkline length matches days=%i param', (days) => {
    const result = aggregateCost({ podRepo, now: nowFn }, { days });
    expect(result.sparkline).toHaveLength(days);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Window boundaries
  // ──────────────────────────────────────────────────────────────────────────

  it('pod at windowStart is included in current window', () => {
    insertPod(db, { costUsd: 5, completedAt: WINDOW_START_ISO });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(5);
  });

  it('pod at windowStart - 1ms is in prior window only', () => {
    insertPod(db, { costUsd: 5, completedAt: msToIso(WINDOW_START_MS - 1) });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(0);
    // It should affect prior total → deltaVsPrior
    expect(result.deltaVsPrior.value).toBe(-5); // current(0) - prior(5)
    expect(result.deltaVsPrior.direction).toBe('down');
  });

  it('pod before priorStart is ignored entirely', () => {
    insertPod(db, { costUsd: 5, completedAt: msToIso(PRIOR_START_MS - 1) });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(0);
    expect(result.deltaVsPrior.value).toBe(0);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Effective cost paths
  // ──────────────────────────────────────────────────────────────────────────

  it('uses recorded costUsd when > 0 (Claude path)', () => {
    insertPod(db, {
      model: 'claude-opus-4-7',
      costUsd: 5.0,
      inputTokens: 10_000_000,
      outputTokens: 10_000_000,
      completedAt: msToIso(WINDOW_START_MS + 1),
    });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(5.0);
  });

  it('preserves a stored zero without substituting current token prices', () => {
    insertPod(db, {
      model: 'gpt-5',
      costUsd: 0,
      inputTokens: 1_000_000,
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
    });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(0);
    expect(result.costEvidence?.billingVerified).toBe(false);
  });

  it('does not reprice historical model aliases', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    insertPod(db, {
      model: 'opus',
      costUsd: 0,
      inputTokens: 1_000_000,
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
    });

    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });

    expect(result.total).toBe(0);
    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('opus'));
    warnSpy.mockRestore();
  });

  it('exposes unverified provenance independently of model recognition', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    insertPod(db, {
      model: 'unknown-foo',
      costUsd: 0,
      inputTokens: 1_000_000,
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
    });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(0);
    expect(result.costEvidence?.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'COST_PROVENANCE_UNVERIFIED' }),
    );
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  // ──────────────────────────────────────────────────────────────────────────
  // byPhase ordering
  // ──────────────────────────────────────────────────────────────────────────

  it('orders byPhase correctly: agent_initial, rework_1, rework_2, review', () => {
    // gpt-5: inputPer1M = 1.25
    insertPod(db, {
      model: 'gpt-5',
      costUsd: 3.75,
      inputTokens: 4_000_000, // total tokens across phases
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
      phaseTokenUsage: {
        agent_rework_2: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        agent_initial: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        agent_rework_1: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        review: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
      },
    });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    const phases = result.byPhase.map((p) => p.phase);
    expect(phases).toEqual(['agent_initial', 'agent_rework_1', 'agent_rework_2', 'review']);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // agent_legacy reconstruction
  // ──────────────────────────────────────────────────────────────────────────

  it('pre-Phase-1 pod with no phaseTokenUsage → entire cost goes to agent_legacy', () => {
    insertPod(db, {
      costUsd: 10.0,
      completedAt: msToIso(WINDOW_START_MS + 1),
      phaseTokenUsage: null,
    });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.byPhase).toHaveLength(1);
    expect(result.byPhase[0]).toEqual({ phase: 'agent_legacy', costUsd: 10.0 });
  });

  it('pod with costUsd > sum of phase bucket costs → remainder goes to agent_legacy', () => {
    insertPod(db, {
      model: 'gpt-5',
      costUsd: 10.0, // vendor reported more (e.g. cache reads)
      inputTokens: 0,
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
      phaseTokenUsage: {
        agent_initial: { inputTokens: 4_000_000, outputTokens: 0, costUsd: 5 }, // 4M * 1.25/M = $5.00
        review: { inputTokens: 0, outputTokens: 200_000, costUsd: 2 }, // 0.2M * 10.0/M = $2.00
      },
    });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    const legacy = result.byPhase.find((p) => p.phase === 'agent_legacy');
    // effective agent cost = 10.0; agent phase cost = 5.0; review is harness-side.
    if (!legacy) throw new Error('expected agent_legacy phase');
    expect(legacy.costUsd).toBeCloseTo(5.0);
  });

  it('leaves conflicting stored phase costs unattributed', () => {
    insertPod(db, {
      model: 'gpt-5',
      costUsd: 2.0,
      inputTokens: 2_000_000,
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
      phaseTokenUsage: {
        agent_initial: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        agent_rework_1: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
      },
    });

    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    const initial = result.byPhase.find((p) => p.phase === 'agent_initial');
    const rework = result.byPhase.find((p) => p.phase === 'agent_rework_1');
    const legacy = result.byPhase.find((p) => p.phase === 'agent_legacy');

    expect(result.total).toBe(2.0);
    expect(initial).toBeUndefined();
    expect(rework).toBeUndefined();
    expect(legacy?.costUsd).toBe(2);
    expect(result.costEvidence?.conflictingPodCount).toBe(1);
    expect(result.byPhase.reduce((sum, p) => sum + p.costUsd, 0)).toBeCloseTo(result.total);
  });

  it('keeps cached usage with missing cost unavailable', () => {
    insertPod(db, {
      model: 'gpt-5',
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
      phaseTokenUsage: {
        review: { inputTokens: 1_000_000, cachedInputTokens: 800_000, outputTokens: 0 },
      },
    });

    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    const review = result.byPhase.find((p) => p.phase === 'review');

    expect(result.total).toBe(0);
    expect(review).toBeUndefined();
    expect(result.costEvidence?.unavailablePhaseCount).toBe(1);
  });

  it('uses exact phase cost when a runner reports it', () => {
    insertPod(db, {
      model: 'claude-sonnet-4-6',
      costUsd: 1.75,
      inputTokens: 1_000_000,
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
      phaseTokenUsage: {
        review: { inputTokens: 10_000, outputTokens: 500, costUsd: 0.25 },
      },
    });

    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    const review = result.byPhase.find((p) => p.phase === 'review');

    expect(review?.costUsd).toBeCloseTo(0.25);
    expect(result.total).toBeCloseTo(2.0);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Skip zero-cost segments
  // ──────────────────────────────────────────────────────────────────────────

  it('does not emit zero-cost phase segments', () => {
    insertPod(db, {
      model: 'gpt-5',
      costUsd: 1.25,
      inputTokens: 1_000_000,
      outputTokens: 0,
      completedAt: msToIso(WINDOW_START_MS + 1),
      phaseTokenUsage: {
        agent_initial: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        review: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, // zero → should be skipped
      },
    });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    const phases = result.byPhase.map((p) => p.phase);
    expect(phases).not.toContain('review');
    expect(phases).toContain('agent_initial');
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Waste filter
  // ──────────────────────────────────────────────────────────────────────────

  it('waste includes killed, failed, rejected but not complete', () => {
    const ts = msToIso(WINDOW_START_MS + 1);
    insertPod(db, { costUsd: 10, status: 'killed', completedAt: ts });
    insertPod(db, { costUsd: 5, status: 'failed', completedAt: ts });
    insertPod(db, { costUsd: 3, status: 'rejected', completedAt: ts });
    insertPod(db, { costUsd: 20, status: 'complete', completedAt: ts });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.waste.total).toBeCloseTo(18);
    expect(result.waste.podCount).toBe(3);
    // Total includes complete pod too
    expect(result.total).toBeCloseTo(38);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Top-10 ordering and limit
  // ──────────────────────────────────────────────────────────────────────────

  it('top10 contains at most 10 pods sorted by cost desc', () => {
    const ts = msToIso(WINDOW_START_MS + 1);
    // Insert 15 pods with costs 1..15
    for (let i = 1; i <= 15; i++) {
      insertPod(db, { costUsd: i, completedAt: ts });
    }
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.top10).toHaveLength(10);
    // Should be sorted descending by cost
    const [first, , , , , , , , , tenth] = result.top10;
    expect(first?.costUsd).toBe(15);
    expect(tenth?.costUsd).toBe(6);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Workspace pod exclusion
  // ──────────────────────────────────────────────────────────────────────────

  it('workspace pods (agentMode=interactive) are excluded', () => {
    const ts = msToIso(WINDOW_START_MS + 1);
    insertPod(db, {
      costUsd: 100,
      completedAt: ts,
      outputMode: 'workspace',
      agentMode: 'interactive',
    });
    insertPod(db, { costUsd: 5, completedAt: ts });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(5);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Non-terminal pod exclusion
  // ──────────────────────────────────────────────────────────────────────────

  it('non-terminal pods are excluded', () => {
    const ts = msToIso(WINDOW_START_MS + 1);
    insertPod(db, { costUsd: 100, status: 'running', completedAt: ts });
    insertPod(db, { costUsd: 5, status: 'complete', completedAt: ts });
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.total).toBe(5);
  });

  // ──────────────────────────────────────────────────────────────────────────
  // deltaVsPrior thresholds
  // ──────────────────────────────────────────────────────────────────────────

  it.each([
    { currentCost: 110, priorCost: 100, direction: 'up' as const, value: 10 },
    { currentCost: 93, priorCost: 100, direction: 'down' as const, value: -7 },
    { currentCost: 103, priorCost: 100, direction: 'flat' as const, value: 3 },
    { currentCost: 0, priorCost: 0, direction: 'flat' as const, value: 0 },
    { currentCost: 50, priorCost: 0, direction: 'up' as const, value: 50 },
  ])('prior=$priorCost, current=$currentCost → direction=$direction', ({
    currentCost,
    priorCost,
    direction,
    value,
  }) => {
    // Insert prior pod in prior window (just before windowStart)
    if (priorCost > 0) {
      insertPod(db, { costUsd: priorCost, completedAt: msToIso(WINDOW_START_MS - 1) });
    }
    if (currentCost > 0) {
      insertPod(db, { costUsd: currentCost, completedAt: msToIso(WINDOW_START_MS + 1) });
    }
    const result = aggregateCost({ podRepo, now: nowFn }, { days: 30 });
    expect(result.deltaVsPrior.direction).toBe(direction);
    expect(result.deltaVsPrior.value).toBeCloseTo(value);
  });
});

describe('computePodCostBreakdown', () => {
  let db: Database.Database;
  let podRepo: PodRepository;

  beforeEach(() => {
    podCounter = 0;
    db = createTestDb();
    insertTestProfile(db);
    podRepo = createPodRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it('groups phase token usage into coarse per-pod cost buckets', () => {
    const podId = insertPod(db, {
      model: 'gpt-5',
      costUsd: 10,
      inputTokens: 5_000_000,
      outputTokens: 0,
      phaseTokenUsage: {
        agent_initial: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        agent_rework_1: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        review: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        plan_eval: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        advisory: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
      },
    });

    const result = computePodCostBreakdown(podRepo.getOrThrow(podId));

    expect(result.totalCostUsd).toBe(13.75);
    expect(result.inputTokens).toBe(5_000_000);
    expect(result.outputTokens).toBe(0);
    expect(result.segments.map((segment) => segment.bucket)).toEqual([
      'work',
      'rework',
      'validation',
      'advisory',
      'unattributed',
    ]);
    expect(result.segments.find((segment) => segment.bucket === 'work')).toMatchObject({
      costUsd: 1.25,
      inputTokens: 1_000_000,
      sourcePhases: ['agent_initial'],
    });
    expect(result.segments.find((segment) => segment.bucket === 'rework')).toMatchObject({
      costUsd: 1.25,
      inputTokens: 1_000_000,
      sourcePhases: ['agent_rework_1'],
    });
    expect(result.segments.find((segment) => segment.bucket === 'validation')).toMatchObject({
      costUsd: 2.5,
      inputTokens: 2_000_000,
      sourcePhases: ['review', 'plan_eval'],
    });
    expect(result.segments.find((segment) => segment.bucket === 'advisory')).toMatchObject({
      costUsd: 1.25,
      inputTokens: 1_000_000,
      sourcePhases: ['advisory'],
    });
    expect(result.segments.find((segment) => segment.bucket === 'unattributed')).toMatchObject({
      costUsd: 7.5,
      inputTokens: 0,
      outputTokens: 0,
      sourcePhases: ['agent_legacy'],
    });
  });

  describe('cost attribution reconciliation', () => {
    const savedAgentCost = 32.3754064;
    const workCost = 4.413504;
    const reworkCost = 27.9619024;
    const validationCost = 0.25;
    const tokens = { inputTokens: 2_000_000, outputTokens: 200 };

    it.each([
      { name: 'accumulation roundoff', costUsd: 32.375406399999996, conflict: false },
      { name: 'input token divergence', inputTokens: 2_000_001, conflict: true },
      { name: 'output token divergence', outputTokens: 201, conflict: true },
      { name: 'higher provider cost', costUsd: savedAgentCost + 0.000001, conflict: true },
      { name: 'lower provider cost', costUsd: savedAgentCost - 0.000001, conflict: true },
      { name: 'missing provider cost', costUsd: null, conflict: true },
      { name: 'non-finite provider cost', costUsd: Number.POSITIVE_INFINITY, conflict: true },
      { name: 'negative provider cost', costUsd: -1, conflict: true },
    ])('$name', ({ name: _name, conflict, ...providerOverrides }) => {
      const podId = insertPod(db, {
        ...tokens,
        costUsd: savedAgentCost,
        phaseTokenUsage: {
          agent_initial: { inputTokens: 1_000_000, outputTokens: 100, costUsd: workCost },
          agent_rework_1: { inputTokens: 1_000_000, outputTokens: 100, costUsd: reworkCost },
          review: { inputTokens: 10_000, outputTokens: 10, costUsd: validationCost },
        },
      });
      const provider = {
        count: 2,
        settledCount: 2,
        ...tokens,
        costUsd: savedAgentCost,
        ...providerOverrides,
      };
      const agentSubtotal =
        provider.costUsd !== null && Number.isFinite(provider.costUsd) && provider.costUsd >= 0
          ? provider.costUsd
          : 0;
      const result = computePodCostBreakdown(podRepo.getOrThrow(podId), provider);
      const attribution = conflict ? 'unavailable' : 'stored';

      expect(result.totalCostUsd).toBe(agentSubtotal + validationCost);
      expect(result.segments).toMatchObject([
        { bucket: 'work', costUsd: conflict ? 0 : workCost, storedCostUsd: workCost, attribution },
        {
          bucket: 'rework',
          costUsd: conflict ? 0 : reworkCost,
          storedCostUsd: reworkCost,
          attribution,
        },
        { bucket: 'validation', costUsd: validationCost, attribution: 'stored' },
        { bucket: 'advisory' },
        { bucket: 'unattributed', costUsd: conflict ? agentSubtotal : 0 },
      ]);
      expect(result.costEvidence?.conflictingPodCount).toBe(conflict ? 1 : 0);
      expect(
        result.costEvidence?.diagnostics.filter(({ code }) => code === 'PHASE_COST_CONFLICT'),
      ).toHaveLength(conflict ? 1 : 0);
    });
  });

  it('preserves raw phase costs when they exceed the stored agent amount', () => {
    const podId = insertPod(db, {
      model: 'gpt-5',
      costUsd: 2,
      inputTokens: 2_000_000,
      outputTokens: 0,
      phaseTokenUsage: {
        agent_initial: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
        agent_rework_1: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
      },
    });

    const result = computePodCostBreakdown(podRepo.getOrThrow(podId));
    const work = result.segments.find((segment) => segment.bucket === 'work');
    const rework = result.segments.find((segment) => segment.bucket === 'rework');
    const unattributed = result.segments.find((segment) => segment.bucket === 'unattributed');

    expect(result.totalCostUsd).toBe(2);
    expect(work).toMatchObject({ costUsd: 0, storedCostUsd: 1.25, attribution: 'unavailable' });
    expect(rework).toMatchObject({ costUsd: 0, storedCostUsd: 1.25, attribution: 'unavailable' });
    expect(unattributed?.costUsd).toBe(2);
    expect(result.segments.reduce((sum, segment) => sum + segment.costUsd, 0)).toBeCloseTo(
      result.totalCostUsd,
    );
  });

  it('does not infer segment prices from cached worker usage', () => {
    const podId = insertPod(db, {
      model: 'gpt-5',
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      phaseTokenUsage: {
        review: { inputTokens: 1_000_000, cachedInputTokens: 800_000, outputTokens: 0 },
      },
    });

    const result = computePodCostBreakdown(podRepo.getOrThrow(podId));
    const validation = result.segments.find((segment) => segment.bucket === 'validation');

    expect(result.totalCostUsd).toBe(0);
    expect(validation).toMatchObject({
      costUsd: 0,
      storedCostUsd: null,
      attribution: 'unavailable',
    });
  });

  it('uses exact phase cost when computing segment costs', () => {
    const podId = insertPod(db, {
      model: 'claude-sonnet-4-6',
      costUsd: 1.75,
      inputTokens: 1_000_000,
      outputTokens: 0,
      phaseTokenUsage: {
        review: { inputTokens: 10_000, outputTokens: 500, costUsd: 0.25 },
      },
    });

    const result = computePodCostBreakdown(podRepo.getOrThrow(podId));
    const validation = result.segments.find((segment) => segment.bucket === 'validation');

    expect(validation?.costUsd).toBeCloseTo(0.25);
    expect(result.totalCostUsd).toBeCloseTo(2.0);
  });

  it('includes newly attributed reviewer cost in validation and session totals', () => {
    const podId = insertPod(db, {
      model: 'claude-opus-4-8',
      costUsd: 0.75,
      inputTokens: 50_000,
      outputTokens: 2_000,
      phaseTokenUsage: {
        agent_initial: {
          inputTokens: 50_000,
          outputTokens: 2_000,
          costUsd: 0.75,
        },
        review: {
          inputTokens: 20_000,
          cachedInputTokens: 12_000,
          outputTokens: 800,
          costUsd: 0.0195,
        },
      },
    });

    const result = computePodCostBreakdown(podRepo.getOrThrow(podId));
    const validation = result.segments.find((segment) => segment.bucket === 'validation');

    expect(validation).toMatchObject({
      inputTokens: 20_000,
      outputTokens: 800,
      costUsd: 0.0195,
      sourcePhases: ['review'],
    });
    expect(result.totalCostUsd).toBeCloseTo(0.7695);
  });

  it('puts legacy pods with no phase token usage into unattributed', () => {
    const podId = insertPod(db, {
      model: 'gpt-5',
      costUsd: 8,
      inputTokens: 1_000_000,
      outputTokens: 0,
      phaseTokenUsage: null,
    });

    const result = computePodCostBreakdown(podRepo.getOrThrow(podId));

    expect(result.totalCostUsd).toBe(8);
    expect(
      result.segments
        .filter((segment) => segment.bucket !== 'unattributed')
        .every((segment) => segment.costUsd === 0),
    ).toBe(true);
    expect(result.segments.find((segment) => segment.bucket === 'unattributed')).toMatchObject({
      costUsd: 8,
    });
  });

  it('returns zero computed costs for unknown models without recorded vendor cost', () => {
    const podId = insertPod(db, {
      model: 'unknown-model',
      costUsd: 0,
      inputTokens: 1_000_000,
      outputTokens: 0,
      phaseTokenUsage: {
        agent_initial: { inputTokens: 1_000_000, outputTokens: 0, costUsd: 1.25 },
      },
    });

    const result = computePodCostBreakdown(podRepo.getOrThrow(podId));

    expect(result.totalCostUsd).toBe(0);
    expect(result.segments.every((segment) => segment.costUsd === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// parseDays
// ---------------------------------------------------------------------------

describe('parseDays', () => {
  it('returns 30 when days is missing', () => {
    expect(parseDays({})).toBe(30);
  });

  it('returns the integer when days is a valid positive integer string', () => {
    expect(parseDays({ days: '7' })).toBe(7);
    expect(parseDays({ days: '1' })).toBe(1);
    expect(parseDays({ days: '365' })).toBe(365);
  });

  it('returns null for 0', () => {
    expect(parseDays({ days: '0' })).toBeNull();
  });

  it('returns null for negative values', () => {
    expect(parseDays({ days: '-1' })).toBeNull();
  });

  it('returns null for non-integer string', () => {
    expect(parseDays({ days: 'abc' })).toBeNull();
    expect(parseDays({ days: '1.5' })).toBeNull();
  });
});
