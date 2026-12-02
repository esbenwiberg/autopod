import { expect, it, vi } from 'vitest';
import { resolveLaunch } from '../configuration/launch-resolver.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { ReviewerExecutor } from '../interfaces/reviewer-executor.js';
import { createPodRepository } from '../pods/pod-repository.js';
import {
  createTestConfiguration,
  insertConfigurationTestPod,
} from '../test-utils/configuration-helpers.js';
import { createTestDb } from '../test-utils/mock-helpers.js';
import { createLocalValidationEngine } from './local-validation-engine.js';
import { ReviewerRunRepository } from './reviewer-run-repository.js';

it.each([
  { limit: null, operation: null, admitted: 7 },
  { limit: 30, operation: 'contract_completeness axis (attempt 1)', admitted: 2 },
  { limit: 90, operation: 'synthesis (attempt 1)', admitted: 6 },
])('uses exclusive artifact reviewer reservations (reviewer limit $limit)', async ({
  limit,
  operation,
  admitted,
}) => {
  const db = createTestDb();
  try {
    const { services } = createTestConfiguration(db);
    const launch = await resolveLaunch(
      {
        repositoryId: 'repo-a',
        task: 'Review artifact',
        overrides: { workflow: { tokenBudget: null, reviewerTokenBudget: limit } },
      },
      services,
    );
    insertConfigurationTestPod(db, 'artifact-review');
    db.prepare(
      "UPDATE pods SET launch_config_digest=?, token_telemetry_accuracy='complete' WHERE id='artifact-review'",
    ).run(launch.digest);
    const pod = createPodRepository(db).getOrThrow('artifact-review');
    const runs = new ReviewerRunRepository(db);
    let active = 0;
    let maximum = 0;
    let ordinal = 0;
    const verifiedAtDispatch: number[] = [];
    const verify = vi.fn(async () => {});
    const executor: ReviewerExecutor = async ({ prompt }) => {
      const id = `native-review-${++ordinal}`;
      verifiedAtDispatch.push(verify.mock.calls.length);
      runs.reserve(id, pod, launch, launch.ai.main);
      active++;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      runs.attach(id, `review-container-${ordinal}`);
      runs.running(id);
      const usage = { inputTokens: 10, outputTokens: 5 };
      runs.finish(id, true, true, usage);
      runs.cleaned(id, true);
      active--;
      return {
        stdout: prompt.includes('synthesizer')
          ? JSON.stringify({ decisions: [] })
          : prompt.includes('You are the ')
            ? JSON.stringify({
                findings:
                  operation && ordinal === 2
                    ? [
                        {
                          severity: 'HIGH',
                          path: 'source.js',
                          claim: 'Missing source validation',
                          evidence: 'Constant bypasses validation',
                          remediation: 'Check the source',
                          confidence: 0.9,
                        },
                      ]
                    : [],
              })
            : operation
              ? JSON.stringify({
                  status: 'fail',
                  reasoning: 'Source reviewed',
                  issues: ['source.js: broad concern'],
                })
              : JSON.stringify({ status: 'pass', reasoning: 'Source reviewed', issues: [] }),
        tokenUsage: usage,
      };
    };
    executor.retryBlocker = () => runs.retryBlocker(pod.id);
    const cm = { execInContainer: vi.fn() } as unknown as ContainerManager;
    const result = await createLocalValidationEngine(cm).validate({
      podId: pod.id,
      containerId: 'checks',
      previewUrl: '',
      attempt: 1,
      task: 'Check artifact source',
      diff: 'diff --git a/source.js b/source.js\n--- /dev/null\n+++ b/source.js\n@@ -0,0 +1 @@\n+export const answer = 42;\n',
      buildCommand: '',
      startCommand: '',
      healthPath: '/',
      healthTimeout: 1,
      smokePages: [],
      hasWebUi: false,
      validationSuite: 'full',
      skipPhases: ['setup', 'lint', 'sast', 'build', 'test', 'health', 'pages', 'facts'],
      reviewerModel: 'claude-sonnet-4-6',
      reviewerProvider: 'anthropic',
      reviewerExecutor: executor,
      artifactSource: { sha256: 'a'.repeat(64), verify },
    });
    const batch = result.taskReview?.reviewBatch;
    expect(batch?.axes).toHaveLength(5);
    if (operation) {
      const message = `Frozen review council: ${operation} reservation refused — reviewer token cap ${limit} reached (${limit} recorded tokens). That reservation did not start a reviewer; earlier review evidence is retained.`;
      expect(result).toMatchObject({
        overall: 'fail',
        reviewSkipKind: 'review-failed',
        reviewSkipReason: message,
        infrastructureFailure: {
          phase: 'review',
          code: 'REVIEW_UNAVAILABLE',
          message,
          retryable: false,
        },
        reviewTokenUsage: { inputTokens: 10 * admitted, outputTokens: 5 * admitted },
      });
      expect(batch).toMatchObject({
        quality: 'degraded',
        synthesis: 'unavailable',
        infrastructureUnavailable: true,
        degradationReasons: expect.arrayContaining(['REVIEWER_BUDGET_EXHAUSTED']),
        accepted: [expect.objectContaining({ claim: 'Missing source validation' })],
      });
      expect(batch?.degradationReasons).not.toContain('SYNTHESIS_INVALID');
      expect(result.taskReview?.issues).toEqual(
        expect.arrayContaining([
          'source.js: broad concern',
          '[HIGH] source.js — Missing source validation',
        ]),
      );
      expect(batch?.axes.filter((axis) => axis.attempts === 0)).toHaveLength(limit === 30 ? 3 : 0);
    } else {
      expect(result.overall).toBe('pass');
      expect(batch).toMatchObject({ quality: 'healthy', synthesis: 'model' });
      expect(batch?.axes.every((axis) => axis.status === 'completed' && axis.attempts === 1)).toBe(
        true,
      );
    }
    expect(maximum).toBe(1);
    expect(ordinal).toBe(admitted + Number(operation !== null));
    expect(runs.list(pod.id)).toHaveLength(admitted);
    expect(
      runs.list(pod.id).every((run) => run.state === 'completed' && run.cleanup === 'clean'),
    ).toBe(true);
    expect(runs.retryBlocker(pod.id)).toBeNull();
    for (let index = 1; index < ordinal; index++)
      expect(verifiedAtDispatch[index]).toBeGreaterThan(verifiedAtDispatch[index - 1] ?? Infinity);
    expect(cm.execInContainer).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});
