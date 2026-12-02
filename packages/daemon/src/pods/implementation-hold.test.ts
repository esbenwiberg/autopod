import { spawnSync } from 'node:child_process';
import type { EffectiveLaunchConfig, EscalationRequest, SpecContract } from '@autopod/shared';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { createMockRuntime, createTestContext, statusEvent } from '../test-utils/mock-helpers.js';
import { createLocalValidationEngine } from '../validation/local-validation-engine.js';
import { holdOffer } from './implementation-hold.js';
import { reconcileLocalSessions } from './local-reconciler.js';
import { createPodManager } from './pod-manager.js';
import { reconcileSandboxSessions } from './reconciler.js';
import { createValidationRepository } from './validation-repository.js';

const owner = { type: 'human', userId: 'owner' } as const;
const executable = (id: string, exit: number) => `printf '${id} exact proof\\n'; exit ${exit}`;
const contract = (overnight: number, lintDocs: number): SpecContract => ({
  contractVersion: 1,
  title: 'Overnight API',
  dependsOn: [],
  scenarios: [],
  humanReview: [],
  requiredFacts: [
    ['overnight-api', overnight],
    ['docs-proof', lintDocs],
  ].map(([rawId, exit]) => {
    const id = String(rawId);
    return {
      id,
      proves: [],
      kind: 'custom-command',
      artifact: { path: 'report.md', change: 'touch' },
      command: executable(id, Number(exit)),
    };
  }),
});

function fixture(overnight: number, lintDocs: number) {
  const runtime = createMockRuntime({
    resume: vi.fn(async function* () {
      yield statusEvent('Correction dispatched');
    }),
  });
  const ctx = createTestContext({ runtime, maxValidationAttempts: 3 });
  const frozen = contract(overnight, lintDocs);
  const engine = createLocalValidationEngine(ctx.containerManager);
  const proofs: string[] = [];
  ctx.deps.validationEngine = {
    validate: (config, progress, signal, callbacks) =>
      engine.validate(
        {
          ...config,
          contract: frozen,
          skipPhases: ['setup', 'lint', 'sast', 'build', 'test', 'health', 'pages', 'review'],
        },
        progress,
        signal,
        callbacks,
      ),
  };
  const exec = vi.mocked(ctx.containerManager.execInContainer);
  const fallback = exec.getMockImplementation();
  exec.mockImplementation(async (containerId, argv, options) => {
    const fact = frozen.requiredFacts.find((f) => argv.at(-1) === f.command);
    if (!fact) {
      if (argv.join(' ').includes('report.md')) return { stdout: '', stderr: '', exitCode: 0 };
      return fallback!(containerId, argv, options);
    }
    expect(options?.requireObservedExit).toBe(true);
    const run = spawnSync('/bin/sh', ['-c', fact.command], { encoding: 'utf8', timeout: 5000 });
    if (run.error || run.status === null) throw new Error('Fact fixture did not settle');
    proofs.push(run.stdout);
    return { stdout: run.stdout, stderr: run.stderr, exitCode: run.status };
  });
  ctx.deps.validationRepo = createValidationRepository(ctx.db);
  const manager = createPodManager(ctx.deps);
  const pod = manager.createSession(
    { profileName: 'test-profile', task: 'Keep docs, no unauthorized API', contract: frozen },
    owner.userId,
  );
  const get = () => ctx.podRepo.getOrThrow(pod.id);
  ctx.podRepo.update(pod.id, {
    status: 'running',
    containerId: 'original',
    worktreePath: '/tmp/worktree/abc',
    filesChanged: 1,
  });
  const question: EscalationRequest = {
    podId: pod.id,
    id: 'scope-decision',
    timestamp: '2026-12-02T00:00:00Z',
    type: 'ask_human',
    response: null,
    payload: { kind: 'decision', question: 'Implement overnight API?' },
  };
  const hold = () => {
    ctx.podRepo.completionJournal!.begin(get());
    ctx.podRepo.update(pod.id, { status: 'awaiting_input', pendingEscalation: question });
    const selected = { ...holdOffer(get())!, factIds: ['overnight-api'] };
    ctx.podRepo.completionJournal!.recordReply(get(), 'Hold the API', owner, selected);
    ctx.podRepo.update(pod.id, { status: 'running', pendingEscalation: null });
  };
  return { ...ctx, manager, pod, get, hold, proofs };
}

describe('owner implementation hold dispatch', () => {
  it.each([
    { overnight: 1, docs: 0, expected: /overnight-api failed/ },
    { overnight: 1, docs: 1, expected: /overnight-api failed/ },
    { overnight: 0, docs: 1, expected: /No failed check was attributed/ },
  ])('retains every fact (overnight=$overnight docs=$docs) without sending generic feedback', async ({
    overnight,
    docs,
    expected,
  }) => {
    const f = fixture(overnight, docs);
    try {
      f.hold();
      await f.manager.triggerValidation(f.pod.id);
      expect(f.proofs).toEqual(['overnight-api exact proof\n', 'docs-proof exact proof\n']);
      expect(f.get()).toMatchObject({
        status: 'failed',
        failureReason: expect.stringMatching(expected),
        validationAttempts: 1,
        containerId: 'original',
        prUrl: null,
      });
      expect(
        f
          .get()
          .lastValidationResult?.factValidation?.results.map(({ factId, exitCode }) => [
            factId,
            exitCode,
          ]),
      ).toEqual([
        ['overnight-api', overnight],
        ['docs-proof', docs],
      ]);
      expect(f.manager.getValidationHistory(f.pod.id)).toHaveLength(1);
      expect(f.runtime.resume).not.toHaveBeenCalled();
      expect(f.runtime.spawn).not.toHaveBeenCalled();
      expect(f.containerManager.kill).not.toHaveBeenCalled();
      expect(f.containerManager.stop).not.toHaveBeenCalled();
      const completed = f.get().lastValidationResult;
      await expect(f.manager.triggerValidation(f.pod.id, { force: true })).rejects.toMatchObject({
        code: 'IMPLEMENTATION_HELD',
      });
      await expect(f.manager.resumePod(f.pod.id)).rejects.toMatchObject({
        code: 'IMPLEMENTATION_HELD',
      });
      await expect(f.manager.rejectSession(f.pod.id, 'try it again')).rejects.toMatchObject({
        code: 'IMPLEMENTATION_HELD',
      });
      expect(f.get().lastValidationResult).toEqual(completed);
      // Even if restart/legacy drift queues a new lifecycle, no worker or retry admission.
      f.podRepo.incrementLifecycleGeneration(f.pod.id);
      f.podRepo.update(f.pod.id, { status: 'queued' });
      const restarted = createPodManager(f.deps);
      for (const binding of [
        { derivation: { podId: f.pod.id, kind: 'follow-up', digest: 'pre-hold' } },
        {
          origin: {
            podId: f.pod.id,
            kind: 'follow-up',
            digest: 'pre-hold',
            configuration: 'current',
          },
        },
        { work: { intentionalRerun: { ofPodId: f.pod.id } } },
      ]) {
        expect(() =>
          restarted.createResolvedSession!(
            { work: {}, ...binding } as EffectiveLaunchConfig,
            owner.userId,
          ),
        ).toThrow(expect.objectContaining({ code: 'IMPLEMENTATION_HELD' }));
      }
      await expect(restarted.processPod(f.pod.id)).rejects.toMatchObject({
        code: 'IMPLEMENTATION_HELD',
      });
      expect(f.runtime.spawn).not.toHaveBeenCalled();
      expect(f.get().lastValidationResult).toEqual(completed);
    } finally {
      f.db.close();
    }
  });

  it.each([
    'local',
    'sandbox',
  ] as const)('does not requeue or mutate the retained %s resource on restart', async (executionTarget) => {
    const f = fixture(1, 0);
    try {
      f.hold();
      f.db.prepare('UPDATE pods SET execution_target=? WHERE id=?').run(executionTarget, f.pod.id);
      f.enqueuedSessions.length = 0;
      const workspaceAction = vi.fn(async () => {});
      const before = f.get();
      if (executionTarget === 'sandbox') {
        await reconcileSandboxSessions({
          ...f.deps,
          sandboxContainerManager: f.containerManager as unknown as SandboxContainerManager,
          preserveWorkspace: workspaceAction,
          quiesceSandboxAgent: workspaceAction,
          suspendSandbox: workspaceAction,
        });
      } else {
        const result = await reconcileLocalSessions({
          ...f.deps,
          containerManager: f.containerManager,
          validationRepo: f.deps.validationRepo!,
          cleanupPodResources: workspaceAction,
        });
        expect(result.skipped).toContain(f.pod.id);
      }
      expect(f.enqueuedSessions).toEqual([]);
      expect(f.get()).toEqual(before);
      expect(workspaceAction).not.toHaveBeenCalled();
      expect(f.containerManager.kill).not.toHaveBeenCalled();
    } finally {
      f.db.close();
    }
  });

  it('retains original executable checks and fails closed on stale contract binding', async () => {
    const f = fixture(1, 0);
    try {
      f.hold();
      f.db
        .prepare('UPDATE pods SET contract=? WHERE id=?')
        .run(JSON.stringify({ ...contract(1, 0), title: 'replacement' }), f.pod.id);
      await f.manager.triggerValidation(f.pod.id);
      expect(f.get().failureReason).toContain('cannot be verified against this run');
      expect(
        f.manager.getValidationHistory(f.pod.id)[0]?.result.factValidation?.results[0]?.exitCode,
      ).toBe(1);
      expect(f.runtime.resume).not.toHaveBeenCalled();
    } finally {
      f.db.close();
    }
  });

  it('retains ordinary correction for the same executable failure without a typed disposition', async () => {
    const f = fixture(1, 0);
    try {
      await f.manager.triggerValidation(f.pod.id);
      expect(f.proofs).toEqual(['overnight-api exact proof\n', 'docs-proof exact proof\n']);
      expect(f.runtime.resume).toHaveBeenCalledTimes(1);
      expect(
        f.manager.getValidationHistory(f.pod.id)[0]?.result.factValidation?.results[0]?.exitCode,
      ).toBe(1);
    } finally {
      f.db.close();
    }
  });
});
