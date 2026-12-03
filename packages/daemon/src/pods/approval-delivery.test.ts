import { AutopodError } from '@autopod/shared';
import { describe, expect, it, vi } from 'vitest';
import { createDeliveryFixture, pendingStatus } from '../test-utils/delivery-helpers.js';
import { createFailingValidationResult } from '../test-utils/mock-helpers.js';
import { createApprovalDeliveryExecution } from './approval-delivery-execution.js';
import { createApprovalDeliveryPreparation } from './approval-delivery-preparation.js';
import { createApprovalWorkflow } from './approval-workflow.js';
import type { ApprovalPreparationContext } from './delivery-contracts.js';

async function input(
  f: ReturnType<typeof createDeliveryFixture>,
): Promise<ApprovalPreparationContext> {
  const pod = f.pod();
  return {
    podId: 'prepare',
    pod,
    options: {},
    readiness: await f.context.resolveApprovalReadiness(pod, { waitForAdvisory: true }),
    actor: { type: 'automation', id: 'direct-pod-manager' },
    approvalReason: undefined,
  };
}
describe('approval delivery stages', () => {
  it('refuses approval of a legacy validated label backed by failed checks', async () => {
    const f = createDeliveryFixture();
    f.validated();
    f.podRepo.update('prepare', { lastValidationResult: createFailingValidationResult('prepare') });
    const before = f.pod();
    await expect(
      f.workflow().approveSession('prepare', { reason: 'Legacy force approval' }),
    ).rejects.toMatchObject({
      code: 'CHECKED_DELIVERY_REQUIRED',
    });
    expect(f.pod()).toEqual(before);
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
  });
  it.each([
    'branch',
    'pr',
  ] as const)('delivers %s only after separate human approval of the waived source', async (output) => {
    const f = createDeliveryFixture();
    const result = output === 'branch' ? null : createFailingValidationResult('prepare');
    const actor = { type: 'human', userId: 'owner' } as const;
    const reason = 'I will run checks independently.';
    f.podRepo.update('prepare', {
      status: 'failed',
      lastValidationResult: result,
      failureReason: 'Runner failed before checks completed.',
      options: { ...f.pod().options, output },
    });
    await f.controls().forceApprove('prepare', reason, actor);
    expect(f.pod()).toMatchObject({
      status: 'validated',
      failureReason: null,
      lastValidationResult: result,
      validationWaiver: {
        actor,
        reason,
        previousBlocker: 'Runner failed before checks completed.',
        manualDelivery: { kind: 'override', commitSha: 'a'.repeat(40) },
      },
    });
    expect(f.provider.createPr).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    await expect(
      f.workflow().approveSession('prepare', { automation: true }),
    ).rejects.toMatchObject({
      code: 'CHECKED_DELIVERY_REQUIRED',
    });
    f.provider.getPrStatus.mockResolvedValue(
      pendingStatus({
        headSha: 'a'.repeat(40),
        mergeBlocked: true,
        sourceTarget: {
          repository: 'https://github.com/org/repo',
          branch: f.pod().branch,
          baseBranch: 'main',
        },
      }),
    );
    const captured = {
      ...f.mainCaptured,
      prManagerFactory: output === 'pr' ? () => f.provider : undefined,
    };
    const workflow = createApprovalWorkflow({
      ...captured,
      ...createApprovalDeliveryPreparation(captured),
      ...createApprovalDeliveryExecution(captured),
    });
    await workflow.approveSession('prepare', { actor, reason });
    expect(f.mainCaptured.runPushCheckpointScan).toHaveBeenCalledOnce();
    expect(f.worktreeManager.pushBranch).toHaveBeenCalledOnce();
    expect(f.pod().lastValidationResult).toEqual(result);
    expect(f.pod().status).toBe(output === 'pr' ? 'merge_pending' : 'complete');
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    if (output === 'pr')
      expect(f.provider.createPr).toHaveBeenCalledWith(
        expect.objectContaining({
          validationResult: result,
          validationWaiver: expect.objectContaining({ reason }),
        }),
      );
  });

  it('refuses to publish if the exact saved commit changes after an override', async () => {
    const f = createDeliveryFixture();
    const actor = { type: 'human', userId: 'owner' } as const;
    const reason = 'I will validate the exact commit later.';
    f.podRepo.update('prepare', {
      status: 'failed',
      lastValidationResult: null,
      options: { ...f.pod().options, output: 'branch' },
    });
    await f.controls().forceApprove('prepare', reason, actor);
    const inspect = f.worktreeManager.inspectSourceAdoption;
    if (!inspect) throw new Error('Exact source inspection is not configured in the fixture');
    vi.mocked(inspect).mockResolvedValueOnce({
      branch: f.pod().branch,
      commitSha: 'c'.repeat(40),
      treeSha: 'b'.repeat(40),
      worktreeClean: true,
    });
    await expect(f.workflow().approveSession('prepare', { actor, reason })).rejects.toThrow();
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.pod().status).toBe('validated');
    expect(f.pod().lastValidationResult).toBeNull();
  });

  it('does not waive a blocking publication security scan', async () => {
    const f = createDeliveryFixture();
    const actor = { type: 'human', userId: 'owner' } as const;
    const reason = 'I will run checks independently.';
    f.podRepo.update('prepare', { status: 'failed', lastValidationResult: null });
    await f.controls().forceApprove('prepare', reason, actor);
    f.mainCaptured.runPushCheckpointScan.mockRejectedValueOnce(
      new AutopodError('Publication scan blocked', 'SECURITY_SCAN_BLOCKED', 400),
    );
    await expect(f.workflow().approveSession('prepare', { actor, reason })).rejects.toMatchObject({
      code: 'SECURITY_SCAN_BLOCKED',
    });
    expect(f.pod().status).toBe('validated');
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.provider.mergePr).not.toHaveBeenCalled();
  });

  it.each([
    'permitted',
    'default-provider',
    'blocked',
    'moved-head',
    'wrong-base',
    'missing-head',
  ] as const)('uses exact GitHub provider evidence without a drift rewrite (%s)', async (gate) => {
    const f = createDeliveryFixture();
    const { publication } = await f.planMerge();
    f.podRepo.update('prepare', { status: 'validated' });
    const original = f.pod();
    // Any attempted drift preparation would require a candidate and fresh checks.
    if (!f.worktreeManager.prepareApprovalRebase) throw new Error('Missing fixture method');
    const rebase = vi.mocked(f.worktreeManager.prepareApprovalRebase);
    rebase.mockRejectedValue(new Error('Base moved: candidate would be required'));
    f.provider.getPrStatus.mockResolvedValue(
      pendingStatus({
        headSha:
          gate === 'missing-head'
            ? undefined
            : gate === 'moved-head'
              ? 'f'.repeat(40)
              : publication.commitSha,
        sourceTarget: {
          repository: publication.repository,
          branch: publication.branch,
          baseBranch: gate === 'wrong-base' ? 'other' : 'main',
        },
        mergeBlocked: gate === 'blocked',
        blockReason: gate === 'blocked' ? 'GitHub branch must be up to date' : null,
      }),
    );
    f.provider.mergePr.mockImplementation(async (config) => {
      config.onPrepared?.();
      f.provider.getPrStatus.mockResolvedValue(
        pendingStatus({
          merged: true,
          open: false,
          headSha: publication.commitSha,
          sourceTarget: {
            repository: publication.repository,
            branch: publication.branch,
            baseBranch: 'main',
          },
        }),
      );
      return { merged: true, autoMergeScheduled: false };
    });
    const captured = {
      ...f.mainCaptured,
      executionForPod: (pod: typeof original) => ({
        ...f.mainCaptured.executionForPod(pod),
        prProvider: gate === 'default-provider' ? null : ('github' as const),
      }),
      prManagerFactory: () => f.provider,
    };
    const workflow = createApprovalWorkflow({
      ...captured,
      ...createApprovalDeliveryPreparation(captured),
      ...createApprovalDeliveryExecution(captured),
    });
    const approval = workflow.approveSession('prepare', {
      actor: { type: 'human', userId: 'operator' },
    });
    if (gate === 'moved-head' || gate === 'wrong-base' || gate === 'missing-head') {
      await expect(approval).rejects.toMatchObject({ code: 'DELIVERY_RECONCILIATION_REQUIRED' });
      expect(f.pod().status).toBe('validated');
    } else {
      await approval;
      expect(f.pod().status).toBe(gate === 'blocked' ? 'merge_pending' : 'complete');
    }
    expect(f.pod().lifecycleGeneration).toBe(original.lifecycleGeneration);
    expect(rebase).not.toHaveBeenCalled();
    expect(f.worktreeManager.rebaseOntoBase).not.toHaveBeenCalled();
    expect(captured.enqueueSession).not.toHaveBeenCalled();
    expect(f.podRepo.approvalRewrites?.latest(f.pod())).toBeNull();
    if (gate === 'permitted' || gate === 'default-provider') {
      expect(f.provider.mergePr).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          expectedHeadSha: publication.commitSha,
          expectedTarget: {
            repository: publication.repository,
            branch: publication.branch,
            baseBranch: 'main',
          },
        }),
      );
      expect(f.db.prepare('SELECT disposition FROM merge_observations').all()).toContainEqual({
        disposition: 'merged',
      });
    } else {
      expect(f.provider.mergePr).not.toHaveBeenCalled();
      expect(captured.cleanupContainerAfterAdvisorySettles).not.toHaveBeenCalled();
    }
    if (gate === 'blocked') {
      expect(f.pod().mergeBlockReason).toBe('GitHub branch must be up to date');
      expect(captured.startMergePolling).toHaveBeenCalledWith('prepare');
    }
  });
  it.each([
    false,
    true,
  ])('recognizes a source-bound external merge without republishing (admitted: %s)', async (admitted) => {
    const f = createDeliveryFixture();
    const planned = await f.planMerge();
    if (admitted)
      f.podRepo.mergeJournal?.claim(
        f.pod(),
        f.pod(),
        planned.publication.publicationId,
        planned.entry.request.config,
      );
    f.podRepo.update('prepare', { status: 'validated' });
    f.provider.getPrStatus.mockResolvedValue(
      pendingStatus({
        merged: true,
        open: false,
        headSha: planned.publication.commitSha,
        sourceTarget: {
          repository: planned.publication.repository,
          branch: 'branch',
          baseBranch: 'main',
        },
      }),
    );
    const prepared = await createApprovalDeliveryPreparation({
      ...f.mainCaptured,
      prManagerFactory: () => f.provider,
    }).prepareApprovalDelivery(await input(f));
    expect(prepared).toMatchObject({ kind: 'ready', recoveredMerge: true });
    expect(f.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).toHaveBeenCalledOnce();
  });
  it('preserves typed reconciliation on retry of an admitted unknown merge', async () => {
    const f = createDeliveryFixture();
    const { publication, entry } = await f.planMerge();
    f.podRepo.mergeJournal?.claim(
      f.pod(),
      f.pod(),
      publication.publicationId,
      entry.request.config,
    );
    f.podRepo.update('prepare', { status: 'validated' });
    f.provider.getPrStatus.mockResolvedValue(pendingStatus());
    await expect(
      createApprovalDeliveryPreparation({
        ...f.mainCaptured,
        prManagerFactory: () => f.provider,
      }).prepareApprovalDelivery(await input(f)),
    ).rejects.toMatchObject({
      code: 'DELIVERY_RECONCILIATION_REQUIRED',
      statusCode: 409,
    });
    expect(f.pod().status).toBe('validated');
    expect(f.podRepo.mergeJournal?.find(f.pod())?.state).toBe('admitted');
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    expect(f.mainCaptured.cleanupContainerAfterAdvisorySettles).not.toHaveBeenCalled();
  });

  it.each([
    true,
    false,
  ])('preserves an unknown merge and its typed error (existing PR: %s)', async (existingPr) => {
    const f = createDeliveryFixture();
    f.podRepo.update('prepare', {
      prUrl: existingPr ? 'https://github.com/org/repo/pull/27' : null,
      options: { ...f.pod().options, output: 'pr' },
    });
    f.provider.mergePr.mockImplementation(async (config) => {
      config.onPrepared?.();
      throw new Error('Connection lost after merge admission');
    });
    const captured = { ...f.mainCaptured, prManagerFactory: () => f.provider };
    const preparation = createApprovalDeliveryPreparation(captured);
    const execution = createApprovalDeliveryExecution(captured);
    const workflow = createApprovalWorkflow({ ...captured, ...preparation, ...execution });
    await expect(workflow.approveSession('prepare')).rejects.toMatchObject({
      code: 'DELIVERY_RECONCILIATION_REQUIRED',
      statusCode: 409,
    });
    expect(f.pod().status).toBe('validated');
    expect(f.podRepo.mergeJournal?.find(f.pod())?.state).toBe('admitted');
    expect(f.provider.mergePr).toHaveBeenCalledOnce();
    expect(f.mainCaptured.cleanupContainerAfterAdvisorySettles).not.toHaveBeenCalled();
  });

  it('fences a replacement lifecycle after execution returns and before final cleanup', async () => {
    const f = createDeliveryFixture();
    const preparation = createApprovalDeliveryPreparation(f.mainCaptured);
    const execution = createApprovalDeliveryExecution(f.mainCaptured);
    const execute: typeof execution.executeApprovalDelivery = async (context) => {
      const result = await execution.executeApprovalDelivery(context);
      f.podRepo.incrementLifecycleGeneration('prepare');
      return result;
    };
    const entry = createApprovalWorkflow({
      ...f.mainCaptured,
      ...preparation,
      executeApprovalDelivery: execute,
    });
    await expect(entry.approveSession('prepare')).rejects.toMatchObject({ code: 'STALE_APPROVAL' });
    expect(f.pod().status).toBe('merging');
    expect(f.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).toHaveBeenCalledOnce();
    expect(f.mainCaptured.cleanupContainerAfterAdvisorySettles).not.toHaveBeenCalled();
  });
  it('returns halted only after the no-change lifecycle completed and dependent effects ran', async () => {
    const f = createDeliveryFixture();
    vi.mocked(f.worktreeManager.getDiffStats).mockResolvedValueOnce({
      filesChanged: 0,
      linesAdded: 0,
      linesRemoved: 0,
    });
    if (!f.worktreeManager.hasChangesAgainstBase) throw new Error('Missing native fixture method');
    vi.mocked(f.worktreeManager.hasChangesAgainstBase).mockResolvedValueOnce(false);
    await expect(
      createApprovalDeliveryPreparation(f.mainCaptured).prepareApprovalDelivery(await input(f)),
    ).resolves.toEqual({ kind: 'halted' });
    expect(f.pod().status).toBe('complete');
    expect(f.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.mainCaptured.maybeTriggerDependents).toHaveBeenCalledOnce();
  });
  it('returns the two publication closures without publishing changed source during preparation', async () => {
    const f = createDeliveryFixture();
    const prepared = await createApprovalDeliveryPreparation(
      f.mainCaptured,
    ).prepareApprovalDelivery(await input(f));
    expect(prepared.kind).toBe('ready');
    if (prepared.kind !== 'ready') throw new Error('Unexpected halt');
    expect(prepared.recoveredMerge).toBe(false);
    expect(prepared.publishApprovalBranch).toBeTypeOf('function');
    expect(prepared.commitAndPublishApprovalBranch).toBeTypeOf('function');
    expect(f.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.pod().status).toBe('validated');
  });
  it.each(
    [
      pendingStatus({ reviewDecision: 'REVIEW_REQUIRED' }),
      pendingStatus({ reviewDecision: 'REVIEW_REQUIRED', squashRequired: true }),
      pendingStatus({ mergeBlocked: true, blockReason: 'Required work item missing' }),
      pendingStatus({
        ciFailures: [{ name: 'Build', conclusion: 'failure', detailsUrl: null, annotations: [] }],
      }),
    ].flatMap((status) => [true, false].map((existingPr) => ({ status, existingPr }))),
  )('defers blocked delivery without admitting a merge request (%j)', async ({
    status,
    existingPr,
  }) => {
    const f = createDeliveryFixture();
    f.podRepo.update('prepare', {
      prUrl: existingPr ? 'https://github.com/org/repo/pull/27' : null,
      options: { ...f.pod().options, output: 'pr' },
    });
    f.provider.getPrStatus.mockResolvedValue(status);
    const captured = { ...f.mainCaptured, prManagerFactory: () => f.provider };
    const context = await input(f);
    const prepared =
      await createApprovalDeliveryPreparation(captured).prepareApprovalDelivery(context);
    if (prepared.kind !== 'ready') throw new Error('Unexpected halt');
    const approved = f.events.transition(context.pod, 'approved');
    const merging = f.events.transition(approved, 'merging');
    const output = await createApprovalDeliveryExecution(captured).executeApprovalDelivery({
      podId: 'prepare',
      pod: context.pod,
      options: {},
      mergingAnchor: { ...context.pod, status: 'merging' },
      s2: merging,
      ...prepared,
    });
    expect(output).toEqual({ kind: 'halted' });
    expect(f.pod().status).toBe('merge_pending');
    expect(f.podRepo.mergeJournal?.find(f.pod())?.state).toBe('planned');
    expect(f.podRepo.mergeJournal?.find(f.pod())?.request.config.squash).toBe(
      status.squashRequired === true,
    );
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    expect(f.mainCaptured.startMergePolling).toHaveBeenCalledWith('prepare');
    expect(f.mainCaptured.cleanupContainerAfterAdvisorySettles).not.toHaveBeenCalled();
  });
  it('rejects a replacement lifecycle between prepared stage return and normal approval admission', async () => {
    const f = createDeliveryFixture();
    const preparation = createApprovalDeliveryPreparation(f.mainCaptured);
    const execute = createApprovalDeliveryExecution(f.mainCaptured);
    const prepare = async (context: ApprovalPreparationContext) => {
      const result = await preparation.prepareApprovalDelivery(context);
      f.podRepo.incrementLifecycleGeneration('prepare');
      return result;
    };
    const entry = createApprovalWorkflow({
      ...f.mainCaptured,
      ...execute,
      prepareApprovalDelivery: prepare,
    });
    await expect(entry.approveSession('prepare')).rejects.toMatchObject({ code: 'STALE_APPROVAL' });
    expect(f.pod().status).toBe('validated');
    expect(f.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.mainCaptured.cleanupContainerAfterAdvisorySettles).not.toHaveBeenCalled();
  });
});
