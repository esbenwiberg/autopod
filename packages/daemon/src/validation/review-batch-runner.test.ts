import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../test-utils/resource-helpers.js';
import { structuredFindingSourceId } from './finding-fingerprint.js';
import { createFrozenReviewPacket, runReviewBatch } from './review-batch-runner.js';
import { CodexReviewError } from './review-codex-runner.js';
import { ReviewerBudgetAdmissionError } from './reviewer-budget-admission.js';

const packet = () =>
  createFrozenReviewPacket({
    diff: 'diff --git a/a.ts b/a.ts\n+++ b/a.ts\n+guard();\n',
    reviewedHead: 'abc',
    task: 'bounded task summary',
    context: 'bounded enriched codebase context',
    executableContract: 'bounded executable contract',
    initialFindings: [],
    validationSummary: 'bounded validation summary',
    factSummary: 'bounded fact summary',
    promptVersion: 'v1',
    schemaVersion: 'v1',
  });
const response = JSON.stringify({
  findings: [
    {
      severity: 'HIGH',
      path: 'a.ts',
      claim: 'missing authorization',
      evidence: 'route has no guard',
      remediation: 'add guard',
      confidence: 0.9,
    },
  ],
});

describe('runReviewBatch', () => {
  it('derives packet identity from its frozen diff instead of caller metadata', () => {
    const frozen = createFrozenReviewPacket({
      ...packet(),
      diffHash: 'tampered',
    } as never);
    expect(frozen.diffHash).toBe(createHash('sha256').update(frozen.diff).digest('hex'));
  });

  it('shares one frozen packet and limits concurrency to three', async () => {
    let active = 0;
    let max = 0;
    const ids: string[] = [];
    const hashes: string[] = [];
    const heads: string[] = [];
    const prompts: string[] = [];
    const batch = await runReviewBatch({
      packet: {
        ...packet(),
        initialFindings: [{ id: 'broad-1', source: 'initial-review', issue: 'broad blocker' }],
      },
      model: 'test',
      execute: async (prompt) => {
        active++;
        max = Math.max(max, active);
        ids.push(prompt.match(/id=([^ ]+)/)?.[1] ?? '');
        hashes.push(prompt.match(/diffHash=([^ ]+)/)?.[1] ?? '');
        heads.push(prompt.match(/head=([^ ]+)/)?.[1] ?? '');
        prompts.push(prompt);
        await Promise.resolve();
        active--;
        return { stdout: response };
      },
    });
    expect(max).toBeLessThanOrEqual(3);
    expect(new Set(ids)).toEqual(new Set([batch.id]));
    expect(new Set(hashes)).toEqual(new Set([batch.diffHash]));
    expect(new Set(heads)).toEqual(new Set([batch.reviewedHead]));
    const frozenContent = prompts.map((prompt) => prompt.slice(prompt.indexOf('Task: ')));
    expect(new Set(frozenContent).size).toBe(1);
    expect(frozenContent[0]).toContain('Task: bounded task summary');
    expect(frozenContent[0]).toContain('Contract: bounded executable contract');
    expect(frozenContent[0]).toContain('Initial broad-review inputs: [{"id":"broad-1"');
    expect(frozenContent[0]).toContain('Validation: bounded validation summary');
    expect(frozenContent[0]).toContain('Facts: bounded fact summary');
    expect(frozenContent[0]).toContain('Context: bounded enriched codebase context');
    expect(frozenContent[0]).toContain('+guard();');
    expect(prompts.map((prompt) => prompt.match(/You are the (.*?) reviewer/)?.[1]).sort()).toEqual(
      [
        'contract_completeness',
        'lifecycle_reliability',
        'persistence_reproducibility',
        'security_authority',
        'tests_integration',
      ],
    );
    expect(prompts).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'Check every stated contract requirement, boundary, and completeness gap.',
        ),
        expect.stringContaining(
          'Check authentication, authorization, secrets, trust boundaries, and privilege escalation.',
        ),
        expect.stringContaining(
          'Check state transitions, retries, failure handling, concurrency, and cleanup.',
        ),
        expect.stringContaining(
          'Check durable data, migrations, determinism, replayability, and configuration.',
        ),
        expect.stringContaining(
          'Check test coverage, integration behavior, executable validation, and realistic failure modes.',
        ),
      ]),
    );
    expect(batch.axes).toHaveLength(5);
    expect(batch.axes.every((axis) => axis.durationMs !== undefined)).toBe(true);
  });

  it('starts the integration axis in the first worker wave to preserve closure budget', async () => {
    const started: string[] = [];
    await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async (_prompt, label) => {
        started.push(label);
        await Promise.resolve();
        return { stdout: '{"findings":[]}' };
      },
    });

    expect(started.slice(0, 3).some((label) => label.includes('tests_integration'))).toBe(true);
  });

  it('lets an in-flight axis settle but fences axes queued or awaiting HEAD after refusal', async () => {
    const active = deferred<{
      stdout: string;
      tokenUsage: { inputTokens: number; outputTokens: number };
    }>();
    const pendingReservation = deferred<never>();
    const blockedHeadCheck = deferred<string>();
    const bothInvoked = deferred();
    const refusalObserved = deferred();
    const refusal = new ReviewerBudgetAdmissionError('reviewer', 80_000, 87_472);
    const execute = vi.fn(async (_prompt: string, label: string) => {
      if (label.endsWith('tests_integration-1')) return active.promise;
      if (label.endsWith('contract_completeness-1')) {
        bothInvoked.resolve();
        return pendingReservation.promise;
      }
      throw new Error('Reviewer called after the budget refusal');
    });
    const synthesize = vi.fn();
    const onBudgetRefused = vi.fn(() => refusalObserved.resolve());
    const onProgress = vi.fn();
    let sourceReads = 0;
    const pending = runReviewBatch({
      packet: packet(),
      model: 'test',
      execute,
      synthesize,
      onBudgetRefused,
      onProgress,
      readHead: async () => (++sourceReads === 3 ? blockedHeadCheck.promise : 'abc'),
    });
    await bothInvoked.promise;
    pendingReservation.reject(refusal);
    await refusalObserved.promise;
    blockedHeadCheck.resolve('abc');
    active.resolve({ stdout: response, tokenUsage: { inputTokens: 11, outputTokens: 3 } });
    const batch = await pending;

    expect(execute).toHaveBeenCalledTimes(2);
    expect(synthesize).not.toHaveBeenCalled();
    expect(onBudgetRefused).toHaveBeenCalledExactlyOnceWith(
      refusal,
      'contract_completeness axis (attempt 1)',
    );
    expect(batch.tokenUsage).toMatchObject({ inputTokens: 11, outputTokens: 3 });
    expect(batch.accepted).toEqual([
      expect.objectContaining({ claim: 'missing authorization', axis: 'tests_integration' }),
    ]);
    expect(batch.axes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ axis: 'tests_integration', status: 'completed', attempts: 1 }),
        expect.objectContaining({
          axis: 'contract_completeness',
          status: 'unavailable',
          attempts: 1,
          failure: {
            kind: 'runner-failed',
            code: refusal.code,
            message: refusal.message,
            retryable: false,
          },
        }),
      ]),
    );
    for (const axis of [
      'lifecycle_reliability',
      'security_authority',
      'persistence_reproducibility',
    ]) {
      expect(batch.axes.find((run) => run.axis === axis)).toMatchObject({
        status: 'unavailable',
        attempts: 0,
      });
      expect(onProgress).toHaveBeenCalledWith(
        expect.objectContaining({ axis, attempt: 0, status: 'skipped' }),
      );
      expect(onProgress).not.toHaveBeenCalledWith(
        expect.objectContaining({ axis, status: 'started' }),
      );
    }
  });

  it('retries one failed axis and fails closed when it remains unavailable', async () => {
    let calls = 0;
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async (prompt, label) => {
        if (label.includes('security_authority')) {
          calls++;
          throw new Error('offline');
        }
        return { stdout: response };
      },
    });
    expect(calls).toBe(2);
    expect(batch.infrastructureUnavailable).toBe(true);
    expect(batch.axes.find((axis) => axis.axis === 'security_authority')).toMatchObject({
      status: 'unavailable',
      attempts: 2,
    });
  });

  it('reports safe ordered axis and synthesis transitions', async () => {
    const progress: Array<{
      stage: 'axes' | 'synthesis';
      axis?: string;
      attempt: number;
      status: string;
    }> = [];
    await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async () => ({ stdout: '{"findings":[]}' }),
      synthesize: async () => ({ stdout: '{"decisions":[]}' }),
      onProgress: (event) => progress.push(event),
    });

    expect(
      progress.filter((event) => event.stage === 'axes' && event.status === 'started'),
    ).toHaveLength(5);
    expect(
      progress.filter((event) => event.stage === 'axes' && event.status === 'completed'),
    ).toHaveLength(5);
    const firstSynthesis = progress.findIndex((event) => event.stage === 'synthesis');
    const finalAxis = progress.reduce(
      (index, event, current) => (event.stage === 'axes' ? current : index),
      -1,
    );
    expect(firstSynthesis).toBeGreaterThan(finalAxis);
    expect(progress.slice(firstSynthesis)).toEqual([
      expect.objectContaining({ stage: 'synthesis', attempt: 1, status: 'started' }),
      expect.objectContaining({ stage: 'synthesis', attempt: 1, status: 'completed' }),
    ]);
    expect(JSON.stringify(progress)).not.toContain('findings');
  });

  it('retries malformed output with a stable code without echoing model output', async () => {
    const prompts: string[] = [];
    let first = true;
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async (prompt, label) => {
        if (label.includes('security_authority') && first) {
          first = false;
          prompts.push(prompt);
          return { stdout: '{malformed secret output' };
        }
        if (label.includes('security_authority')) prompts.push(prompt);
        return { stdout: response };
      },
    });
    expect(batch.axes.find((axis) => axis.axis === 'security_authority')).toMatchObject({
      status: 'completed',
      attempts: 2,
    });
    expect(prompts[1]).toContain('REVIEW_AXIS_RESPONSE_INVALID');
    expect(prompts[1]).not.toContain('malformed secret output');
  });

  it('records invalid response as a typed blocking axis failure', async () => {
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async () => ({ stdout: '{bad' }),
    });
    expect(batch.axes[0]).toMatchObject({
      status: 'unavailable',
      attempts: 2,
      failure: { kind: 'invalid-response', code: 'REVIEW_AXIS_RESPONSE_INVALID' },
    });
    expect(batch.infrastructureUnavailable).toBe(true);
  });

  it.each([
    ['timed out', 'timeout'],
    ['provider authentication unavailable', 'provider-unavailable'],
    ['runner exploded', 'runner-failed'],
    ['reviewed HEAD changed during frozen batch', 'head-changed'],
  ] as const)('classifies %s as %s', async (message, kind) => {
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async () => {
        throw new Error(message);
      },
    });
    expect(batch.axes[0]?.failure?.kind).toBe(kind);
  });

  it('does not retry an axis when prior runner termination is unconfirmed', async () => {
    let calls = 0;
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async (_prompt, label) => {
        if (!label.includes('contract_completeness')) return { stdout: response };
        calls++;
        throw new Error('remote reviewer exit was not observed after kill');
      },
    });
    expect(calls).toBe(1);
    expect(batch.axes[0]).toMatchObject({
      status: 'unavailable',
      attempts: 1,
      failure: {
        kind: 'runner-failed',
        code: 'REVIEW_RUNNER_TERMINATION_UNCONFIRMED',
        retryable: false,
      },
    });
  });

  it('marks an invalid provider schema non-retryable without persisting raw diagnostics', async () => {
    let calls = 0;
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async () => {
        calls++;
        throw new CodexReviewError({
          kind: 'schema-invalid',
          message: 'codex review rejected the configured output schema',
          stderr: 'private provider diagnostic payload',
        });
      },
    });
    expect(calls).toBe(5);
    expect(batch.axes).toHaveLength(5);
    expect(batch.axes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'unavailable',
          attempts: 1,
          error: 'Reviewer output schema is invalid for the configured provider',
          failure: {
            kind: 'runner-failed',
            code: 'REVIEW_SCHEMA_INVALID',
            message: 'Reviewer output schema is invalid for the configured provider',
            retryable: false,
          },
        }),
      ]),
    );
    expect(JSON.stringify(batch)).not.toContain('private provider diagnostic payload');
  });

  it('does not retry a permanent synthesis schema rejection', async () => {
    let synthesisCalls = 0;
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async () => ({ stdout: '{"findings":[]}' }),
      synthesize: async () => {
        synthesisCalls++;
        throw new CodexReviewError({
          kind: 'schema-invalid',
          message: 'codex review rejected the configured output schema',
          stderr: 'private synthesis diagnostic payload',
        });
      },
    });
    expect(synthesisCalls).toBe(1);
    expect(batch.synthesis).toBe('deterministic-fallback');
    expect(batch.degradationReasons).toContain('SYNTHESIS_INVALID');
    expect(JSON.stringify(batch)).not.toContain('private synthesis diagnostic payload');
  });

  it('serializes pod-exclusive axes inside the same deadline rather than resetting each call', async () => {
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const timeouts: number[] = [];
    const synthesize = vi.fn();
    try {
      const batch = await runReviewBatch({
        packet: packet(),
        model: 'test',
        concurrency: 1,
        timeoutMs: 5,
        execute: async (_prompt, _label, timeout) => {
          timeouts.push(timeout);
          now += 2;
          return { stdout: '{"findings":[]}' };
        },
        synthesize,
      });
      expect(timeouts).toEqual([5, 3, 1]);
      expect(batch.infrastructureUnavailable).toBe(true);
      expect(synthesize).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('shares one deadline across axis calls and skips synthesis after an unavailable axis', async () => {
    const timeouts: number[] = [];
    let synthesized = false;
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      timeoutMs: 1,
      execute: async (_prompt, label, timeoutMs) => {
        timeouts.push(timeoutMs);
        if (label.includes('contract_completeness')) throw new Error('reviewer unavailable');
        return { stdout: response };
      },
      synthesize: async () => {
        synthesized = true;
        return { stdout: '{"decisions":[]}' };
      },
    });
    expect(timeouts.every((timeout) => timeout <= 1)).toBe(true);
    expect(batch.infrastructureUnavailable).toBe(true);
    expect(synthesized).toBe(false);
  });

  it('gives synthesis a fresh deadline after completed axes consume their budget', async () => {
    let now = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let synthesisTimeout = 0;
    try {
      const batch = await runReviewBatch({
        packet: packet(),
        model: 'test',
        timeoutMs: 5,
        execute: async () => {
          now++;
          return { stdout: '{"findings":[]}' };
        },
        synthesize: async (_prompt, _label, timeoutMs) => {
          synthesisTimeout = timeoutMs;
          return { stdout: '{"decisions":[]}' };
        },
      });

      expect(batch.axes.every((axis) => axis.status === 'completed')).toBe(true);
      expect(batch.synthesis).toBe('model');
      expect(synthesisTimeout).toBe(5);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('retains distinct cross-axis sources for the same semantic finding', async () => {
    const batch = await runReviewBatch({
      packet: packet(),
      model: 'test',
      execute: async () => ({ stdout: response }),
    });
    expect(batch.synthesis).toBe('deterministic-fallback');
    expect(batch.candidates).toHaveLength(5);
    expect(batch.accepted).toHaveLength(5);
  });

  it('degrades and leaves the initial broad-review blocker for ledger fallback when synthesis fails', async () => {
    const initial = {
      id: 'broad-1',
      source: 'initial-review' as const,
      issue: 'broad blocker',
    };
    const batch = await runReviewBatch({
      packet: { ...packet(), initialFindings: [initial] },
      model: 'test',
      execute: async () => ({ stdout: response }),
      synthesize: async () => ({ stdout: '{malformed' }),
    });
    expect(batch.synthesis).toBe('deterministic-fallback');
    expect(batch.quality).toBe('degraded');
    expect(batch.degradationReasons).toContain('SYNTHESIS_INVALID');
    expect(batch.degradationReasons).toContain('INITIAL_FINDING_UNMATCHED');
    expect(batch.accepted.every((finding) => !('source' in finding))).toBe(true);
  });

  it('persists source-backed model accept and reject decisions', async () => {
    const initial = {
      id: 'broad-1',
      source: 'initial-review' as const,
      issue: 'broad blocker',
    };
    const candidateId = structuredFindingSourceId({
      axis: 'contract_completeness',
      path: 'a.ts',
      claim: 'missing authorization',
    });
    const batch = await runReviewBatch({
      packet: { ...packet(), initialFindings: [initial] },
      model: 'test',
      execute: async (_prompt, label) => ({
        stdout: label.includes('contract_completeness') ? response : '{"findings":[]}',
      }),
      synthesize: async () => ({
        stdout: JSON.stringify({
          decisions: [
            { action: 'accept', sourceIds: ['broad-1'], finding: initial },
            {
              action: 'reject',
              sourceIds: [candidateId],
              reason: 'Duplicated by the broad review.',
            },
          ],
        }),
      }),
    });
    expect(batch.synthesis).toBe('model');
    expect(batch.quality).toBe('degraded');
    expect(batch.accepted).toEqual([]);
    expect(batch.rejected).toEqual([
      {
        sourceIds: [candidateId],
        reason: 'Duplicated by the broad review.',
      },
    ]);
  });
});
