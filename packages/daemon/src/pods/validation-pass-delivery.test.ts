import { describe, expect, it, vi } from 'vitest';
import { createDeliveryFixture } from '../test-utils/delivery-helpers.js';
import { seedCheckedValidationSource } from '../test-utils/validation-source-helpers.js';
import { findingId } from '../validation/finding-fingerprint.js';
import { applyOverrides } from '../validation/override-applicator.js';
import { GitCredentialError } from '../worktrees/local-worktree-manager.js';
import { inspectionError } from '../worktrees/source-inspection-diagnostic.js';
import { createValidationPassDelivery } from './validation-pass-delivery.js';

describe('validation successful delivery lifetime', () => {
  it('holds recovery-fork publication and automation after passing validation', async () => {
    const f = createDeliveryFixture();
    f.validating();
    f.podRepo.update('prepare', { autoApprove: true });
    // Exercise the delivery gate with a real retained lineage lookup; coding admission
    // is tested separately through the real recovery orchestrator and qualification.
    f.db
      .prepare('INSERT INTO recovery_forks VALUES(?,?,?,?,?,?,?,?,?)')
      .run(
        'fork',
        'retained-original',
        'request',
        'human',
        'hash',
        '{}',
        '{"worktreePath":"/separate-original","sourceLocations":[]}',
        'epoch',
        'now',
      );
    f.db
      .prepare('INSERT INTO recovery_fork_facts VALUES(?,?,?,?)')
      .run('fork', 'admitted', '{"childPodId":"prepare"}', 'now');
    await f.pass().completeValidationPass.call(f.calls, f.passContext());
    expect(f.pod().status).toBe('validated');
    expect(f.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushArtifactBranch).not.toHaveBeenCalled();
    expect(f.provider.createPr).not.toHaveBeenCalled();
    expect(f.passCaptured.prManagerFactory).not.toHaveBeenCalled();
    expect(f.passCaptured.maybeTriggerDependents).not.toHaveBeenCalled();
    expect(f.calls.approveSession).not.toHaveBeenCalled();
  });
  it.each([
    'old review finding',
    'unrelated finding',
  ])('refuses delivery despite a persisted dismissal of %s', async (text) => {
    const f = createDeliveryFixture();
    f.validating();
    const context = f.passContext();
    const original = {
      ...context.result,
      overall: 'fail' as const,
      taskReview:
        text === 'old review finding'
          ? { status: 'fail' as const, reasoning: 'Previous finding', issues: [text] }
          : null,
      test: { status: 'skip' as const, duration: 1, stdout: 'FAIL retained partial output' },
      infrastructureFailure: {
        phase: 'test' as const,
        code: 'EXEC_EXIT_UNVERIFIED',
        message: 'Unknown native execution',
        retryable: false,
      },
    };
    context.result = applyOverrides(original, [
      { action: 'dismiss', findingId: findingId('task_review', text), description: text },
    ]);
    // Even a stale pass bit cannot authorize delivery beside the native failure.
    context.result.overall = 'pass';
    await expect(f.pass().completeValidationPass.call(f.calls, context)).rejects.toMatchObject({
      code: 'VALIDATION_EXECUTION_UNVERIFIED',
    });
    expect(f.worktreeManager.pushArtifactBranch).not.toHaveBeenCalled();
    expect(f.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.provider.createPr).not.toHaveBeenCalled();
    expect(f.mainCaptured.maybeTriggerDependents).not.toHaveBeenCalled();
    expect(f.pod().status).toBe('validating');
    expect(original.test.stdout).toBe('FAIL retained partial output');
  });

  it('embeds GitHub screenshots only against a successfully published artifact ref', async () => {
    const f = createDeliveryFixture();
    f.validating();
    const context = f.passContext();
    context.result.smoke.pages = [
      {
        path: '/',
        status: 'pass',
        screenshotPath: '/workspace/.autopod/screenshots/root.png',
        consoleErrors: [],
        assertions: [],
        loadTime: 1,
      },
    ];
    await f.pass().completeValidationPass.call(f.calls, context);
    expect(f.worktreeManager.pushArtifactBranch).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: 'autopod/screenshots/prepare',
        paths: ['.autopod/screenshots'],
      }),
    );
    expect(f.provider.createPr).toHaveBeenCalledWith(
      expect.objectContaining({
        screenshots: [
          {
            pagePath: '/',
            imageUrl:
              'https://github.com/org/repo/blob/autopod/screenshots/prepare/.autopod/screenshots/root.png?raw=true',
          },
        ],
      }),
    );
    f.validating();
    f.podRepo.update('prepare', { prUrl: null });
    const publish = f.worktreeManager.pushArtifactBranch;
    if (!publish) throw new Error('Missing artifact publisher');
    vi.mocked(publish).mockResolvedValueOnce(false);
    await f.pass().completeValidationPass.call(f.calls, f.passContext());
    expect(f.provider.createPr).toHaveBeenLastCalledWith(
      expect.objectContaining({ screenshots: [] }),
    );
  });
  it('performs no-PR validated/readiness/dependent effects synchronously before advisory settles', async () => {
    const f = createDeliveryFixture();
    f.validating();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.passCaptured.runAdvisoryAfterValidation.mockImplementationOnce(
      async (_id, _config, result) => {
        await gate;
        return result;
      },
    );
    f.passCaptured.pendingUpdateFromBaseIntents.add('prepare');
    f.podRepo.update('prepare', { lastCorrectionMessage: 'old correction' });
    const owner = createValidationPassDelivery({ ...f.passCaptured, prManagerFactory: () => null });
    const pending = owner.completeValidationPass.call(f.calls, f.passContext());
    expect(f.pod()).toMatchObject({ status: 'validated', lastCorrectionMessage: null });
    expect(f.passCaptured.pendingUpdateFromBaseIntents.has('prepare')).toBe(false);
    expect(f.passCaptured.refreshReadiness).toHaveBeenCalledOnce();
    expect(f.mainCaptured.maybeTriggerDependents).toHaveBeenCalledOnce();
    expect(f.cm.stop).not.toHaveBeenCalled();
    release();
    await pending;
    expect(f.advisoryCurrent).toHaveBeenCalledOnce();
    expect(f.cm.stop).toHaveBeenCalledWith('container-123');
  });
  it.each([
    'local',
    'sandbox',
  ] as const)('pushes an existing PR and routes a %s fix before auto-approval or stop', async (executionTarget) => {
    const f = createDeliveryFixture();
    const seed = f.pod();
    f.podRepo.insert({
      id: 'fix',
      profileName: seed.profileName,
      task: 'Repair original task',
      status: 'validating',
      runtime: seed.runtime,
      model: seed.model,
      executionTarget,
      branch: seed.branch,
      userId: seed.userId,
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
      linkedPodId: 'prepare',
      prUrl: 'https://github.com/org/repo/pull/27',
    });
    f.podRepo.update('fix', {
      containerId: 'container-fix',
      worktreePath: f.directory,
      autoApprove: true,
    });
    const fix = f.podRepo.getOrThrow('fix');
    const context = { ...f.passContext(), podId: 'fix', pod: fix, s2: fix };
    context.result = { ...context.result, podId: 'fix' };
    f.podRepo.update('fix', { lastValidationResult: context.result });
    seedCheckedValidationSource(
      f.podRepo,
      f.podRepo.getOrThrow('fix'),
      context.profile,
      context.result,
    );
    context.s2 = f.podRepo.getOrThrow('fix');
    await f.pass().completeValidationPass.call(f.calls, context);
    expect(f.worktreeManager.pushBranch).toHaveBeenCalled();
    expect(f.provider.createPr).not.toHaveBeenCalled();
    expect(f.passCaptured.completeFixPodAfterPush).toHaveBeenCalledOnce();
    if (executionTarget === 'sandbox') {
      expect(f.podRepo.getOrThrow('fix').artifactsPath).toBeTruthy();
      expect(
        vi.mocked(f.cm.extractDirectoryFromContainer).mock.invocationCallOrder[0],
      ).toBeLessThan(f.passCaptured.completeFixPodAfterPush.mock.invocationCallOrder[0] ?? 0);
    }
    expect(f.cm.stop).not.toHaveBeenCalled();
    expect(f.calls.approveSession).not.toHaveBeenCalled();
  });
  it.each([
    ['dirty checkpoint', 'Workspace is dirty after checks'],
    ['changed checkpoint', 'Workspace source no longer matches'],
    ['Git unavailable', 'Git source observation is unavailable after checks'],
  ] as const)('retains a pass if the sandbox host has %s', async (mode, detail) => {
    const f = createDeliveryFixture();
    f.validating();
    const containerId = f.pod().containerId;
    f.podRepo.update('prepare', { containerId: null });
    f.podRepo.update('prepare', { executionTarget: 'sandbox', autoApprove: true });
    f.podRepo.update('prepare', { containerId });
    const context = f.passContext();
    const inspect = f.worktreeManager.inspectSourceAdoption;
    if (!inspect) throw new Error('Missing checkpoint inspector');
    if (mode === 'changed checkpoint')
      vi.mocked(inspect).mockResolvedValueOnce({
        branch: context.s2.branch,
        commitSha: 'a'.repeat(40),
        treeSha: 'd'.repeat(40),
        worktreeClean: true,
      });
    else
      vi.mocked(inspect).mockRejectedValueOnce(
        inspectionError(
          mode === 'dirty checkpoint' ? 'dirty_worktree' : 'git_inspection_failed',
          'status',
        ),
      );
    await f.pass().completeValidationPass.call(f.calls, context);
    expect(f.pod()).toMatchObject({
      status: 'review_required',
      lastValidationResult: context.result,
      failureReason: expect.stringContaining(detail),
    });
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushArtifactBranch).not.toHaveBeenCalled();
    expect(f.provider.createPr).not.toHaveBeenCalled();
    expect(f.passCaptured.maybeTriggerDependents).not.toHaveBeenCalled();
    expect(f.calls.approveSession).not.toHaveBeenCalled();
    expect(f.cm.stop).not.toHaveBeenCalled();
  });
  it('parks credential failure and halts before validated/readiness effects', async () => {
    const f = createDeliveryFixture();
    f.validating();
    vi.mocked(f.worktreeManager.pushBranch).mockRejectedValueOnce(
      new GitCredentialError('synthetic', 'ado', 'push', 'synthetic'),
    );
    await f.pass().completeValidationPass.call(f.calls, f.passContext());
    expect(f.pod().status).toBe('awaiting_input');
    expect(f.provider.createPr).not.toHaveBeenCalled();
    expect(f.passCaptured.refreshReadiness).not.toHaveBeenCalled();
    expect(f.cm.stop).not.toHaveBeenCalled();
  });
  it('halts on deletion guard, but rethrows ordinary push failures with their identity', async () => {
    const f = createDeliveryFixture();
    f.validating();
    const error = new Error('synthetic push');
    f.passCaptured.handleDeletionGuardError = vi.fn(() => true);
    vi.mocked(f.worktreeManager.pushBranch).mockRejectedValueOnce(error);
    await f.pass().completeValidationPass.call(f.calls, f.passContext());
    expect(f.pod().status).toBe('failed');
    expect(f.passCaptured.runAdvisoryAfterValidation).not.toHaveBeenCalled();
    f.validating();
    f.passCaptured.handleDeletionGuardError = vi.fn(() => false);
    vi.mocked(f.worktreeManager.pushBranch).mockRejectedValueOnce(error);
    await expect(f.pass().completeValidationPass.call(f.calls, f.passContext())).rejects.toBe(
      error,
    );
  });
  it('publishes checked commits without auto-commit and retains fresh PR metadata', async () => {
    const f = createDeliveryFixture();
    f.validating();
    const context = f.passContext();
    context.validationSyncOk = false;
    await f.pass().completeValidationPass.call(f.calls, context);
    expect(f.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).toHaveBeenCalledWith(
      f.directory,
      'branch',
      expect.objectContaining({ onPrepared: expect.any(Function) }),
    );
    expect(f.provider.createPr).toHaveBeenCalledWith(
      expect.objectContaining({
        filesChanged: 3,
        linesAdded: 50,
        validationWaiver: f.pod().validationWaiver,
        validationResult: context.result,
      }),
    );
    f.validating();
    f.podRepo.update('prepare', { prUrl: null });
    f.provider.createPr.mockRejectedValueOnce(new Error('synthetic PR outage'));
    await f.pass().completeValidationPass.call(f.calls, f.passContext());
    expect(f.pod()).toMatchObject({ status: 'validated', prUrl: null });
  });
  it('skips GitHub artifact publication for ADO and resolves auto-approval dynamically after stop', async () => {
    vi.useFakeTimers();
    const f = createDeliveryFixture();
    f.validating();
    f.podRepo.update('prepare', { autoApprove: true });
    const context = f.passContext();
    context.profile = { ...context.profile, prProvider: 'ado' };
    context.result.smoke.pages = [
      {
        path: '/',
        status: 'pass',
        screenshotPath: '/workspace/.autopod/screenshots/root.png',
        screenshot: {
          podId: 'prepare',
          source: 'smoke',
          filename: 'root.png',
          relativePath: 'screenshots/prepare/smoke/root.png',
        },
        consoleErrors: [],
        assertions: [],
        loadTime: 1,
      },
    ];
    await f.pass().completeValidationPass.call(f.calls, context);
    expect(f.worktreeManager.pushArtifactBranch).not.toHaveBeenCalled();
    expect(f.provider.createPr).toHaveBeenCalledWith(
      expect.objectContaining({
        screenshots: [],
        rawScreenshots: [{ pagePath: '/', ref: context.result.smoke.pages[0]?.screenshot }],
      }),
    );
    expect(f.cm.stop).toHaveBeenCalledOnce();
    const replacement = vi.fn(async () => {});
    f.calls.approveSession = replacement;
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement).toHaveBeenCalledWith('prepare', { automation: true });
  });
});
