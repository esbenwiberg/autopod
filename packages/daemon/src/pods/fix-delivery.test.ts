import { AutopodError } from '@autopod/shared';
import { describe, expect, it, vi } from 'vitest';
import { createFixCycleFixture, pendingStatus } from '../test-utils/fix-cycle-helpers.js';
import { mockFixBranchPublication } from '../test-utils/mock-helpers.js';

async function fixture(disk = false) {
  const f = createFixCycleFixture(disk);
  await f.planMerge();
  vi.mocked(f.worktreeManager.pushBranch).mockClear().mockImplementation(mockFixBranchPublication);
  return f;
}

import { createFixDelivery } from './fix-delivery.js';

describe('validated fix delivery leaves parent merge ownership intact', () => {
  it('refuses queued fix rebase after immutable task custody arrives', async () => {
    const f = await fixture();
    f.insertFix();
    f.podRepo.update('fix-child', { containerId: null });
    f.podRepo.update('fix-child', {
      executionTarget: 'sandbox',
      containerId: '11111111-1111-4111-8111-111111111111',
    });
    const fix = f.fix();
    let release = () => {};
    let entered = () => {};
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = f.queue.mergeQueue.enqueueMerge(
      'https://github.com/org/repo',
      'main',
      async () => {
        entered();
        await gate;
      },
    );
    await waiting;
    const delivery = f.delivery().completeFixPodAfterPush(fix);
    const retries = f.podRepo.taskRetries;
    const ledger = f.podRepo.validationExecutions;
    if (!retries || !ledger) throw new Error('Missing durable validation ledger');
    const identity = {
      source: 'a'.repeat(64),
      contract: 'b'.repeat(64),
      commands: 'c'.repeat(64),
      environment: null,
      implementation: null,
    };
    const admission = retries.admit(fix.id, fix.lifecycleGeneration, identity, 'd'.repeat(64), []);
    retries.start(admission.id);
    expect(ledger.dispatch(fix, admission.id, 1, 'test-scope')).not.toBeNull();
    release();
    await blocker;
    await delivery;
    expect(f.worktreeManager.rebaseOntoBase).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.admissionCaptured.cleanupContainer).not.toHaveBeenCalled();
    expect(f.fix().containerId).toBe(fix.containerId);
  });

  it('force-pushes with explicit credentials, replies only afterward and persists completion/history across reopen', async () => {
    const f = await fixture(true);
    const fix = f.insertFix();
    const replies = vi.fn(async () => {});
    await createFixDelivery({
      ...f.deliveryCaptured,
      postFixPodReviewFeedbackReplies: replies,
    }).completeFixPodAfterPush(fix);
    expect(f.worktreeManager.pushBranch).toHaveBeenCalledWith(
      f.directory,
      'branch',
      expect.objectContaining({
        force: true,
        pat: 'synthetic-git-key',
        expectedRepository: 'https://github.com/org/repo',
        onPrepared: expect.any(Function),
      }),
    );
    expect(vi.mocked(f.worktreeManager.pushBranch).mock.invocationCallOrder[0]).toBeLessThan(
      replies.mock.invocationCallOrder[0] ?? 0,
    );
    expect(replies).toHaveBeenCalledWith(expect.objectContaining({ id: 'fix-child' }));
    expect(f.fix().status).toBe('complete');
    expect(f.pod().status).toBe('merge_pending');
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    const saved = f.fix();
    const parent = f.pod();
    const events = f.db.prepare('SELECT * FROM events WHERE pod_id=? ORDER BY id').all('fix-child');
    expect(events.length).toBeGreaterThan(0);
    const next = f.reopen();
    expect(next.pods.getOrThrow('fix-child')).toEqual(saved);
    expect(next.pods.getOrThrow('prepare')).toEqual(parent);
    expect(
      f.db.prepare('SELECT * FROM events WHERE pod_id=? ORDER BY id').all('fix-child'),
    ).toEqual(events);
    expect(f.db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(f.db.pragma('foreign_key_check')).toEqual([]);
  });
  it('hands off the unchanged checked GitHub fix even when a rebase onto new main would fail', async () => {
    const f = await fixture();
    const fix = f.insertFix();
    const rebase = vi.mocked(f.worktreeManager.rebaseOntoBase);
    rebase.mockResolvedValue({ rebased: false, alreadyUpToDate: false, conflicts: ['overlap.ts'] });
    const owner = createFixDelivery({
      ...f.deliveryCaptured,
      executionForPod: (pod) => ({ ...f.deliveryCaptured.executionForPod(pod), prProvider: null }),
    });
    await owner.completeFixPodAfterPush(fix);
    expect(rebase).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).toHaveBeenCalledWith(
      f.directory,
      'branch',
      expect.objectContaining({ expectedRemoteCommitSha: 'a'.repeat(40) }),
    );
    expect(f.podRepo.sourcePublications?.fixForMerge(f.pod())).toMatchObject({
      confirmed: true,
      source: { commitSha: 'c'.repeat(40), treeSha: 'd'.repeat(40) },
    });
    expect(f.fix().status).toBe('complete');
    expect(f.provider.mergePr).not.toHaveBeenCalled();
  });

  it('rejects GitHub source changed at preparation before admitting or dispatching a push', async () => {
    const f = await fixture();
    const fix = f.insertFix();
    const dispatch = vi.fn();
    vi.mocked(f.worktreeManager.pushBranch).mockImplementationOnce(async (_path, branch, opts) => {
      opts?.onPrepared?.({
        branch,
        repository: 'https://github.com/org/repo',
        remoteRef: `refs/heads/${branch}`,
        commitSha: 'e'.repeat(40),
        treeSha: 'd'.repeat(40),
        worktreeClean: true,
      });
      dispatch();
      throw new Error('test must not dispatch');
    });
    await createFixDelivery({
      ...f.deliveryCaptured,
      executionForPod: (pod) => ({
        ...f.deliveryCaptured.executionForPod(pod),
        prProvider: 'github',
      }),
    }).completeFixPodAfterPush(fix);
    expect(dispatch).not.toHaveBeenCalled();
    expect(f.podRepo.sourcePublications?.fixForMerge(f.pod())).toBeNull();
    expect(f.fix()).toMatchObject({
      status: 'validated',
      lastValidationResult: fix.lastValidationResult,
    });
    expect(f.pod().mergeBlockReason).toMatch(/validated.*publication blocked.*no longer matches/i);
    expect(f.admissionCaptured.cleanupContainer).not.toHaveBeenCalled();
  });

  it('publishes the human-bound fix through the parent lease without rewriting or merging', async () => {
    const f = await fixture();
    const fix = f.insertFix();
    const verify = vi.fn();
    await f.delivery().completeFixPodAfterPush(fix, { assertManualSource: verify });
    expect(verify).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ commitSha: 'c'.repeat(40) }));
    expect(f.worktreeManager.rebaseOntoBase).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).toHaveBeenCalledWith(
      f.directory,
      'branch',
      expect.objectContaining({
        expectedRemoteCommitSha: 'a'.repeat(40),
      }),
    );
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    expect(f.fix().status).toBe('complete');
    expect(f.pod().status).toBe('merge_pending');
  });

  it('skips delivery for an already completed parent but retains the original fix completion path', async () => {
    const f = await fixture();
    const fix = f.insertFix();
    f.podRepo.update('prepare', { status: 'complete' });
    await f.delivery().completeFixPodAfterPush(fix);
    expect(f.worktreeManager.rebaseOntoBase).not.toHaveBeenCalled();
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.fix().status).toBe('complete');
  });
  it('shares the actual merge queue and rechecks a parent that becomes terminal while waiting', async () => {
    const f = await fixture();
    const fix = f.insertFix();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = f.queue.mergeQueue.enqueueMerge(
      'https://github.com/org/repo',
      'main',
      async () => {
        await gate;
      },
    );
    const delivery = f.delivery().completeFixPodAfterPush(fix);
    await Promise.resolve();
    expect(f.worktreeManager.rebaseOntoBase).not.toHaveBeenCalled();
    f.podRepo.update('prepare', { status: 'killed' });
    release();
    await Promise.all([blocker, delivery]);
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.fix().status).toBe('complete');
  });
  it('rechecks terminal parent identity after rebase before publishing', async () => {
    const f = await fixture();
    const fix = f.insertFix();
    vi.mocked(f.worktreeManager.rebaseOntoBase).mockImplementationOnce(async () => {
      f.podRepo.update('prepare', { status: 'complete' });
      return { rebased: true, alreadyUpToDate: false, conflicts: [] };
    });
    await f.delivery().completeFixPodAfterPush(fix);
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.fix().status).toBe('complete');
  });
  it('retains blocked checked publication across polling and reopen, without retry or cleanup', async () => {
    vi.useFakeTimers();
    const f = await fixture(true);
    const fix = f.insertFix();
    f.podRepo.update('prepare', {
      prFixAttempts: 1,
      mergeBlockReason: 'Fix attempt 1/3 in progress',
    });
    const replies = vi.fn(async () => {});
    vi.mocked(f.worktreeManager.rebaseOntoBase).mockRejectedValueOnce(
      new AutopodError(
        'Different source requires fresh checks.',
        'REBASE_REQUIRES_FRESH_CHECKS',
        409,
      ),
    );
    await createFixDelivery({
      ...f.deliveryCaptured,
      postFixPodReviewFeedbackReplies: replies,
    }).completeFixPodAfterPush(fix);
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(replies).not.toHaveBeenCalled();
    expect(f.fix().status).toBe('validated');
    expect(f.fix().failureReason).toContain('fresh checks');
    const reason = f.pod().mergeBlockReason;
    expect(reason).toMatch(/validated.*publication blocked.*fresh checks/i);
    expect(f.worktreeManager.rebaseOntoBase).toHaveBeenCalledWith(
      expect.objectContaining({ requireUnchanged: true }),
    );
    expect(f.admissionCaptured.cleanupContainer).not.toHaveBeenCalled();
    const {
      next: { pods },
      poll,
    } = f.reopenPolling();
    f.provider.getPrStatus.mockResolvedValue(
      pendingStatus({ blockReason: 'Still waiting for CI' }),
    );
    poll.resumeMergePolling();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pods.getOrThrow('prepare')).toMatchObject({
      mergeBlockReason: reason,
      status: 'merge_pending',
      prFixAttempts: 1,
    });
    expect(pods.getOrThrow(fix.id)).toMatchObject({
      status: 'validated',
      worktreePath: fix.worktreePath,
      lastValidationResult: fix.lastValidationResult,
    });
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.provider.mergePr).not.toHaveBeenCalled();
  });
  it('holds an admitted push with unknown outcome across polling without retrying it', async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const fix = f.insertFix();
    vi.mocked(f.worktreeManager.pushBranch).mockImplementationOnce(async (_path, branch, opts) => {
      opts?.onPrepared?.({
        branch,
        repository: 'https://github.com/org/repo',
        remoteRef: `refs/heads/${branch}`,
        commitSha: 'c'.repeat(40),
        treeSha: 'd'.repeat(40),
        worktreeClean: true,
      });
      throw new AutopodError(
        'Publication outcome is unknown; inspect the original lease.',
        'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED',
        409,
      );
    });
    await f.delivery().completeFixPodAfterPush(fix);
    const handoff = f.podRepo.sourcePublications?.fixForMerge(f.pod());
    expect(handoff).toMatchObject({ fixPodId: fix.id, confirmed: false });
    const reason = f.pod().mergeBlockReason;
    expect(reason).toMatch(/validated.*publication blocked.*outcome is unknown/i);
    f.provider.getPrStatus.mockResolvedValue(pendingStatus({ headSha: 'a'.repeat(40) }));
    f.polling().startMergePolling('prepare');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.pod().mergeBlockReason).toBe(reason);
    expect(f.podRepo.sourcePublications?.fixForMerge(f.pod())).toEqual(handoff);
    expect(f.worktreeManager.pushBranch).toHaveBeenCalledOnce();
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    expect(f.admissionCaptured.cleanupContainer).not.toHaveBeenCalled();
  });

  it('does not overwrite a newer parent attempt after the old adapter rejects', async () => {
    const f = await fixture();
    const fix = f.insertFix();
    vi.mocked(f.worktreeManager.rebaseOntoBase).mockImplementationOnce(async () => {
      f.podRepo.update('prepare', {
        fixPodId: null,
        prFixAttempts: 2,
        mergeBlockReason: 'Replacement attempt',
      });
      return { rebased: false, alreadyUpToDate: false, conflicts: ['a.ts'] };
    });
    await f.delivery().completeFixPodAfterPush(fix);
    expect(f.pod().mergeBlockReason).toBe('Replacement attempt');
    expect(f.fix().failureReason).toBeNull();
    expect(f.worktreeManager.pushBranch).not.toHaveBeenCalled();
    expect(f.admissionCaptured.cleanupContainer).not.toHaveBeenCalled();
  });
  it('parks failed delivery without cleanup or merging the parent PR', async () => {
    const f = await fixture();
    const fix = f.insertFix();
    vi.mocked(f.worktreeManager.pushBranch).mockRejectedValueOnce(
      new Error('synthetic rejected push'),
    );
    await f.delivery().completeFixPodAfterPush(fix);
    expect(f.fix()).toMatchObject({
      status: 'awaiting_input',
      containerId: 'fix-container',
      worktreePath: f.directory,
    });
    expect(f.admissionCaptured.cleanupContainer).not.toHaveBeenCalled();
    expect(f.provider.mergePr).not.toHaveBeenCalled();
    expect(f.pod().status).toBe('merge_pending');
  });
});
