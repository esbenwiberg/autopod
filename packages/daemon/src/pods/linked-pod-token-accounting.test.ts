import type { AgentEvent, RuntimeEvent } from '@autopod/shared';
import { describe, expect, it, vi } from 'vitest';
import { resolveLaunch } from '../configuration/launch-resolver.js';
import { createTestConfiguration } from '../test-utils/configuration-helpers.js';
import { createTestContext } from '../test-utils/mock-helpers.js';
import { ReviewerRunRepository } from '../validation/reviewer-run-repository.js';
import { createPodManager } from './pod-manager.js';
import { createProviderAttemptRepository } from './provider-attempt-repository.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

const TASK_LIMIT = 1_000_000;

/**
 * Hosted Codex run as observed on desirable-butterfly (2026-11-30): a live usage
 * checkpoint, then final usage with cache reads, then the same final usage again.
 */
function codexRun(
  sessionId: string,
  usage: { input: number; output: number; cached: number },
  finish: 'complete' | 'usage-incomplete' = 'complete',
): AsyncIterable<RuntimeEvent> {
  const segment = `${sessionId}-segment`;
  return (async function* () {
    const at = () => new Date().toISOString();
    yield { type: 'status', timestamp: at(), message: 'Codex session ready', sessionId };
    yield {
      type: 'usage',
      timestamp: at(),
      sessionId,
      usageSegmentId: segment,
      usageSequence: 1,
      totalInputTokens: Math.floor(usage.input / 2),
      totalOutputTokens: Math.floor(usage.output / 2),
      cachedInputTokens: Math.floor(usage.cached / 2),
    } satisfies RuntimeEvent;
    if (finish === 'usage-incomplete') {
      yield {
        type: 'error',
        timestamp: at(),
        fatal: true,
        usageIncomplete: true,
        message: 'Native Codex final usage could not be verified',
      } as AgentEvent;
      return;
    }
    const final = {
      type: 'complete',
      result: 'Committed the fix',
      usageSegmentId: segment,
      totalInputTokens: usage.input,
      totalOutputTokens: usage.output,
      cachedInputTokens: usage.cached,
    } as const;
    yield { ...final, timestamp: at() } as AgentEvent;
    // The runtime replayed the final completion with a later timestamp.
    yield { ...final, timestamp: new Date(Date.now() + 63).toISOString() } as AgentEvent;
  })();
}

async function hardBudgetReviewGate(ctx: ReturnType<typeof createTestContext>) {
  const { services } = createTestConfiguration(ctx.db);
  const config = await resolveLaunch(
    {
      repositoryId: 'repo-a',
      task: 'Review the PR fix',
      overrides: { workflow: { tokenBudget: TASK_LIMIT, tokenBudgetPolicy: 'hard' } },
    },
    services,
  );
  const ledger = ctx.podRepo.taskExecutions;
  if (!ledger) throw new Error('Missing task ledger');
  const runs = new ReviewerRunRepository(ctx.db, (id) => ledger.snapshot(id));
  return {
    ledger,
    reserve: (podId: string) =>
      runs.reserve(`review-${podId}`, ctx.podRepo.getOrThrow(podId), config, config.ai.main),
  };
}

function setup() {
  const ctx = createTestContext();
  ctx.db
    .prepare(
      "UPDATE profiles SET default_runtime='codex', default_model='gpt-5.5', token_budget=?, token_budget_policy='hard' WHERE name='test-profile'",
    )
    .run(TASK_LIMIT);
  const attempts = createProviderAttemptRepository(ctx.db);
  ctx.deps.providerAttemptRepo = attempts;
  const manager = createPodManager(ctx.deps);
  return { ctx, manager, attempts };
}

async function runPod(
  setupResult: ReturnType<typeof setup>,
  podId: string,
  events: AsyncIterable<RuntimeEvent>,
) {
  setupResult.ctx.podRepo.update(podId, { status: 'running', containerId: `${podId}-container` });
  return setupResult.manager.consumeAgentEvents(podId, events);
}

describe('PR-fix pod token accounting under a hard task limit', () => {
  it('lets a settled PR-fix pod reach independent review after a completed parent run', async () => {
    const s = setup();
    const { ctx, manager, attempts } = s;
    const parent = manager.createSession(
      { profileName: 'test-profile', task: 'Add gitleaks' },
      'u',
    );
    expect(
      await runPod(
        s,
        parent.id,
        codexRun('parent-session', { input: 597_256, output: 3_553, cached: 540_928 }),
      ),
    ).toBe('completed');
    expect(ctx.podRepo.getOrThrow(parent.id).tokenTelemetryAccuracy).toBe('complete');

    // CI failed on the parent's PR; the daemon spawns a linked PR-fix pod in the same task.
    const fix = manager.createSession(
      { profileName: 'test-profile', task: '[PR FIX] windows check', linkedPodId: parent.id },
      'u',
    );
    // A fresh pod row starts at the default 'partial' with zero counters.
    expect(ctx.podRepo.getOrThrow(fix.id)).toMatchObject({
      tokenTelemetryAccuracy: 'partial',
      inputTokens: 0,
    });
    expect(
      await runPod(
        s,
        fix.id,
        codexRun('fix-session', { input: 902_643, output: 5_176, cached: 851_456 }),
      ),
    ).toBe('completed');

    expect(ctx.podRepo.getOrThrow(fix.id)).toMatchObject({
      tokenTelemetryAccuracy: 'complete',
      inputTokens: 902_643,
      outputTokens: 5_176,
    });
    expect(attempts.listRaw(fix.id)).toMatchObject([
      { ordinal: 1, outcome: 'completed', inputTokens: 902_643, outputTokens: 5_176 },
    ]);

    const gate = await hardBudgetReviewGate(ctx);
    const task = gate.ledger.snapshot(fix.id);
    expect(task).toMatchObject({
      podCount: 2,
      tokenBudget: TASK_LIMIT,
      recordedTotalTokens: 597_256 + 3_553 + 902_643 + 5_176,
      recordedCachedInputTokens: 540_928 + 851_456,
      budgetCheck: { status: 'below_recorded_limit' },
    });
    expect(task.budgetCountedTokens).toBeLessThan(TASK_LIMIT);
    expect(() => gate.reserve(fix.id)).not.toThrow();
  });

  it('still holds the review gate when the PR-fix run usage is genuinely unknown', async () => {
    const s = setup();
    const { ctx, manager } = s;
    const parent = manager.createSession(
      { profileName: 'test-profile', task: 'Add gitleaks' },
      'u',
    );
    await runPod(s, parent.id, codexRun('parent-session', { input: 100, output: 10, cached: 50 }));
    const fix = manager.createSession(
      { profileName: 'test-profile', task: '[PR FIX] windows check', linkedPodId: parent.id },
      'u',
    );
    await runPod(
      s,
      fix.id,
      codexRun('fix-session', { input: 200, output: 20, cached: 100 }, 'usage-incomplete'),
    );

    expect(ctx.podRepo.getOrThrow(fix.id).tokenTelemetryAccuracy).toBe('partial');
    const gate = await hardBudgetReviewGate(ctx);
    expect(gate.ledger.snapshot(fix.id).budgetCheck).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining(`Task token accounting incomplete for pod ${fix.id}`),
    });
    expect(() => gate.reserve(fix.id)).toThrow(/Reviewer not started: Task token accounting/);
  });

  it('still holds the gate for a PR fix when the parent run usage is unknown', async () => {
    const s = setup();
    const { ctx, manager } = s;
    const parent = manager.createSession(
      { profileName: 'test-profile', task: 'Add gitleaks' },
      'u',
    );
    await runPod(
      s,
      parent.id,
      codexRun('parent-session', { input: 100, output: 10, cached: 50 }, 'usage-incomplete'),
    );
    expect(ctx.podRepo.getOrThrow(parent.id).tokenTelemetryAccuracy).toBe('partial');
    const fix = manager.createSession(
      { profileName: 'test-profile', task: '[PR FIX] windows check', linkedPodId: parent.id },
      'u',
    );

    // Task-wide admission still refuses more budgeted work, and so does review.
    await expect(
      runPod(s, fix.id, codexRun('fix-session', { input: 200, output: 20, cached: 100 })),
    ).rejects.toMatchObject({ code: 'TASK_BUDGET_UNAVAILABLE' });
    const gate = await hardBudgetReviewGate(ctx);
    expect(gate.ledger.snapshot(fix.id).budgetCheck).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining(`Task token accounting incomplete for pod ${parent.id}`),
    });
    expect(() => gate.reserve(fix.id)).toThrow(/Reviewer not started: Task token accounting/);
  });

  it('keeps a pod partial when its own earlier run left usage unknown', async () => {
    const s = setup();
    const { ctx, manager } = s;
    // Without a finite task limit, a second run is admitted; accuracy must stay honest.
    ctx.db.prepare("UPDATE profiles SET token_budget=NULL WHERE name='test-profile'").run();
    const pod = manager.createSession({ profileName: 'test-profile', task: 'Add gitleaks' }, 'u');
    await runPod(
      s,
      pod.id,
      codexRun('first-session', { input: 100, output: 10, cached: 50 }, 'usage-incomplete'),
    );
    expect(ctx.podRepo.getOrThrow(pod.id).tokenTelemetryAccuracy).toBe('partial');

    // A later complete invocation on the same pod cannot make earlier unknown usage complete.
    ctx.podRepo.workerRetries?.authorize(pod.id, 'retry-after-unknown-usage', 'Inspected', {
      type: 'human',
      userId: 'operator',
    });
    await runPod(s, pod.id, codexRun('second-session', { input: 200, output: 20, cached: 100 }));
    expect(ctx.podRepo.getOrThrow(pod.id)).toMatchObject({
      tokenTelemetryAccuracy: 'partial',
      inputTokens: 50 + 200,
    });
  });
});
