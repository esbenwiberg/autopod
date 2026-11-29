import { execFile } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OperatorTarget, Pod } from '@autopod/shared';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { podRoutes } from '../api/routes/pods.js';
import { createFailingValidationResult } from '../test-utils/mock-helpers.js';
import { deferred } from '../test-utils/resource-helpers.js';
import {
  materializeCheckpointFixture,
  retainedCheckpointFixture,
} from '../test-utils/retained-checkpoint-helpers.js';
import { INTEGRATION_TEST_TIMEOUT_MS } from '../test-utils/test-budgets.js';
import { LocalWorktreeManager } from '../worktrees/local-worktree-manager.js';
import { verifiedCheckpointApprovalSnapshot } from './checkpoint-approval-snapshot.js';
import { createRetainedCheckpointRecovery } from './retained-checkpoint-recovery.js';
import { checkpointHash } from './retained-checkpoint-repository.js';
import { assertSourceDeliveryAllowed } from './source-custody-guards.js';

// Built on the real-Git retained checkpoint fixture: real pod manager and Git, 1-4 s per test.
vi.setConfig({ testTimeout: INTEGRATION_TEST_TIMEOUT_MS });

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (
    await exec(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } },
    )
  ).stdout.trim();
const fixtures: Awaited<ReturnType<typeof retainedCheckpointFixture>>[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.recovery.wait(f.input.id);
    if (f.ctx.db.open) f.ctx.db.close();
    await rm(f.root, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

describe('retained repaired source through real manager checks (provider and engine mocked)', () => {
  it('observes the original publication with changed checks while retaining continuation ownership', async () => {
    const f = await retainedCheckpointFixture('validation');
    fixtures.push(f);
    vi.stubEnv('DATA_DIR', f.root);
    await materializeCheckpointFixture(f);
    f.worktrees.selectRetainedContinuationSource = vi.fn(async (input) => {
      const source = await f.worktrees.inspectSourceAdoption(input.worktreePath, input.branch);
      return {
        head: source.commitSha,
        tree: source.treeSha,
        baseCommitSha: f.input.checkpointHead,
      };
    });
    const validate = vi.mocked(f.ctx.validationEngine.validate).getMockImplementation();
    if (!validate) throw new Error('Missing checks fixture');
    vi.mocked(f.ctx.validationEngine.validate).mockImplementation(async (config) => ({
      ...(await validate(config)),
      taskReview: {
        status: 'pass',
        reasoning: 'Independent selected-source fixture review',
        issues: [],
        model: 'fixture',
        screenshots: [],
        diff: config.diff,
      },
    }));
    f.ctx.podRepo.taskRetries!.authorize(
      f.podId,
      'observe-retained-publication-check',
      'One fresh isolated check, preserving original accounting and resources',
      f.actor,
    );
    await f.recovery.continueRetained(f.podId, f.input, f.actor);
    await f.recovery.wait(f.input.id);
    await f.manager.processPod(f.podId);
    const pod = f.pod();
    const selected = f.recovery.list(f.podId)[0];
    expect(selected?.checked?.result.overall).toBe('pass');
    const actual = await f.worktrees.inspectSourceAdoption(pod.worktreePath!, pod.branch);
    expect(actual.worktreeClean).toBe(true);
    const repository =
      pod.profileSnapshot?.repoUrl ?? f.ctx.profileStore.get(pod.profileName).repoUrl;
    if (!repository) throw new Error('Missing retained repository fixture');
    const source = {
      repository: repository.replace(/\.git$/, ''),
      branch: pod.branch,
      remoteRef: `refs/heads/${pod.branch}`,
      commitSha: actual.commitSha,
      treeSha: actual.treeSha,
      worktreeClean: true,
    };
    const ledger = f.ctx.podRepo.sourcePublications!;
    const id = ledger.admit(pod, source);
    // Model the late mutable projection only, not a fabricated native check or
    // historical publication receipt. The selected immutable result stays intact.
    f.ctx.db
      .prepare('UPDATE pods SET last_validation_result=? WHERE id=?')
      .run(JSON.stringify({ ...pod.lastValidationResult, overall: 'fail' }), f.podId);
    const held = f.pod();
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).toThrow('current exact-source');
    const pending = ledger.pending?.(held);
    expect(pending?.id).toBe(id);
    if (!pending) throw new Error('Missing original pending publication');
    f.worktrees.inspectSource = vi.fn(async () => ({
      ...actual,
      branch: pod.branch,
      worktreeClean: true,
    }));
    f.worktrees.observeSourceBranch = vi.fn(async () => source.commitSha);
    await expect(
      f.manager.approveSession(f.podId, {
        actor: f.actor,
        reason: 'Observe the original operation only; failed checks remain blocked',
      }),
    ).rejects.toBeDefined();
    expect(ledger.get(id)?.state).toBe('confirmed');
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).toThrow('current exact-source');
    expect(f.recovery.list(f.podId)[0]?.id).toBe(selected?.id);
    expect(f.recovery.list(f.podId)[0]?.checked?.result.overall).toBe('pass');
    expect(f.pod().lastValidationResult?.overall).toBe('fail');
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.worktrees.pushBranch).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
  });

  it.each([
    'success',
    'report failure',
    'report path write failure',
    'report path write failure with stale path',
  ] as const)('projects retained release readiness only after the checked receipt (%s)', async (outcome) => {
    const f = await retainedCheckpointFixture('validation');
    fixtures.push(f);
    vi.stubEnv('DATA_DIR', f.root);
    await materializeCheckpointFixture(f);
    f.worktrees.selectRetainedContinuationSource = vi.fn(async (input) => {
      const source = await f.worktrees.inspectSourceAdoption(input.worktreePath, input.branch);
      return {
        head: source.commitSha,
        tree: source.treeSha,
        baseCommitSha: f.input.checkpointHead,
      };
    });
    const validate = vi.mocked(f.ctx.validationEngine.validate).getMockImplementation();
    if (!validate) throw new Error('Missing validation fixture');
    vi.mocked(f.ctx.validationEngine.validate).mockImplementation(async (config) => ({
      ...(await validate(config)),
      taskReview: {
        status: 'pass',
        reasoning: 'Independent retained source review',
        issues: [],
        model: 'fixture',
        screenshots: [],
        diff: config.diff,
      },
    }));
    const retries = f.ctx.podRepo.taskRetries;
    if (!retries) throw new Error('Missing retry ledger');
    retries.authorize(
      f.podId,
      'retained-release-readiness',
      'Run one fresh check without restarting the original execution',
      f.actor,
    );
    await f.recovery.continueRetained(f.podId, f.input, f.actor);
    await f.recovery.wait(f.input.id);

    const capturing = deferred();
    const releaseCapture = deferred();
    const stopping = deferred();
    const releaseStop = deferred();
    const extract = vi.mocked(f.cm.extractDirectoryFromContainer);
    const originalExtract = extract?.getMockImplementation();
    if (!extract || !originalExtract) throw new Error('Missing report capture fixture');
    extract.mockImplementationOnce(async (...args) => {
      capturing.resolve();
      await releaseCapture.promise;
      if (outcome === 'report failure') throw new Error('Fixture report transfer failed');
      return originalExtract(...args);
    });
    const oldPath =
      outcome === 'report path write failure with stale path'
        ? path.join(f.root, 'stale-report-path')
        : null;
    const failPathWrite = outcome.startsWith('report path write failure');
    const pathWrites: string[] = [];
    const update = f.ctx.podRepo.update.bind(f.ctx.podRepo);
    vi.spyOn(f.ctx.podRepo, 'update').mockImplementation((id, changes) => {
      if (failPathWrite && changes.artifactsPath !== undefined) {
        pathWrites.push(changes.artifactsPath ?? '<null>');
        throw new Error('Fixture could not durably record the artifact path');
      }
      return update(id, changes);
    });
    const stop = vi.mocked(f.cm.stop);
    const originalStop = stop.getMockImplementation();
    if (!originalStop) throw new Error('Missing container stop fixture');
    stop.mockImplementation(async (id) => {
      if (id !== f.containerId && f.pod().artifactsPath) {
        stopping.resolve();
        await releaseStop.promise;
      }
      return originalStop(id);
    });

    const app = Fastify({ logger: false });
    app.addHook('preHandler', async (request) => {
      request.user = { oid: f.actor.userId } as typeof request.user;
    });
    podRoutes(app, f.manager, undefined, undefined, f.ctx.podRepo);
    const podUrl = `/pods/${f.podId}`;
    const readPod = async () => {
      const response = await app.inject({ method: 'GET', url: podUrl });
      expect(response.statusCode).toBe(200);
      const pod = response.json<Pod>();
      const list = await app.inject({ method: 'GET', url: '/pods' });
      expect(list.statusCode).toBe(200);
      expect(list.json<Pod[]>().find(({ id }) => id === pod.id)?.readinessReview).toEqual(
        pod.readinessReview,
      );
      const target = await app.inject({ method: 'GET', url: `${podUrl}/operator-target-v1` });
      expect(target.statusCode).toBe(200);
      expect(target.json<OperatorTarget>().readiness).toEqual({
        status: pod.readinessReview?.status,
        summary: pod.readinessReview?.summary,
      });
      return pod;
    };
    const assertApprovalHeld = async () => {
      for (const action of ['approve', 'publish-pr']) {
        const response = await app.inject({
          method: 'POST',
          url: `${podUrl}/${action}`,
          payload: { reason: 'Inspect and approve the exact retained result' },
        });
        expect(response.statusCode).toBe(409);
        expect(response.json().message).toContain('Checkpoint recovery owns this task');
      }
    };
    const refreshes: Array<{ status?: string; checked: boolean }> = [];
    const unsubscribe = f.ctx.eventBus.subscribeToSession(f.podId, (event) => {
      if (event.type !== 'pod.status_changed' || event.newStatus !== 'validated') return;
      refreshes.push({
        status: f.pod().readinessReview?.status,
        checked: Boolean(f.recovery.list(f.podId)[0]?.checked),
      });
    });
    const processing = f.manager.processPod(f.podId);
    const settled = processing.catch(() => undefined);
    try {
      await Promise.race([capturing.promise, processing]);
      expect(await readPod()).toMatchObject({
        status: 'validated',
        artifactsPath: null,
        lastValidationResult: { overall: 'pass', taskReview: { status: 'pass' } },
        readinessReview: {
          status: 'not_available',
          summary: expect.stringContaining('Saving reports'),
        },
      });
      expect(f.recovery.list(f.podId)[0]).toMatchObject({
        checking: { generation: f.pod().lifecycleGeneration },
        checked: null,
        blocked: null,
      });
      await assertApprovalHeld();
      const bulk = await app.inject({ method: 'POST', url: '/pods/approve-all' });
      expect(bulk.statusCode).toBe(200);
      expect(bulk.json()).toMatchObject({
        approved: [],
        skipped: [{ podId: f.podId, status: 'not_available' }],
      });
      // A leftover row value must not be mistaken for the just-captured snapshot.
      if (oldPath)
        f.ctx.db.prepare('UPDATE pods SET artifacts_path=? WHERE id=?').run(oldPath, f.podId);
      releaseCapture.resolve();
      if (outcome === 'success') {
        await Promise.race([stopping.promise, processing]);
        expect((await readPod()).artifactsPath).toBeTruthy();
        expect((await readPod()).readinessReview?.status).toBe('not_available');
        expect(f.recovery.list(f.podId)[0]?.checked).toBeNull();
        releaseStop.resolve();
        await processing;
        expect(f.recovery.list(f.podId)[0]?.checked?.snapshot?.path).toBe(f.pod().artifactsPath);
        expect((await readPod()).readinessReview).toMatchObject({
          status: 'ready',
          summary: 'Ready to release.',
        });
        expect(refreshes).toEqual([
          { status: 'not_available', checked: false },
          { status: 'ready', checked: true },
        ]);
        expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).not.toThrow();
        expect((await readPod()).prUrl).toBeNull();
      } else {
        await expect(processing).rejects.toMatchObject({ code: 'CHECKPOINT_REPORTS_UNVERIFIED' });
        expect(f.recovery.list(f.podId)[0]).toMatchObject({
          checked: null,
          blocked: { code: 'CHECKPOINT_REPORTS_UNVERIFIED' },
        });
        expect(await readPod()).toMatchObject({
          status: 'validated',
          artifactsPath: oldPath,
          lastValidationResult: { overall: 'pass', taskReview: { status: 'pass' } },
          readinessReview: {
            status: 'not_available',
            summary: expect.stringContaining('Retained release is blocked'),
          },
        });
        expect(refreshes).toEqual([
          { status: 'not_available', checked: false },
          { status: 'not_available', checked: false },
        ]);
        await assertApprovalHeld();
      }
      if (failPathWrite) {
        expect(pathWrites).toHaveLength(1);
        expect(pathWrites[0]).not.toBe(oldPath);
        expect(
          await readFile(path.join(pathWrites[0] ?? '', 'fresh-validation-report.txt'), 'utf8'),
        ).toContain('New sandbox validation reports');
      }
      expect(f.ctx.validationEngine.validate).toHaveBeenCalledOnce();
      expect(f.worktrees.pushBranch).not.toHaveBeenCalled();
      expect(f.worktrees.mergeBranch).not.toHaveBeenCalled();
      expect(f.cm.kill).not.toHaveBeenCalled();
    } finally {
      releaseCapture.resolve();
      releaseStop.resolve();
      await settled;
      unsubscribe();
      await app.close();
    }
  });

  it('records failed checks without coding feedback, automatic retries or destructive legacy recovery', async () => {
    const f = await retainedCheckpointFixture('validation');
    fixtures.push(f);
    vi.stubEnv('DATA_DIR', f.root);
    await materializeCheckpointFixture(f);
    f.worktrees.selectRetainedContinuationSource = vi.fn(async (input) => {
      const source = await f.worktrees.inspectSourceAdoption(input.worktreePath, input.branch);
      return {
        head: source.commitSha,
        tree: source.treeSha,
        baseCommitSha: f.input.checkpointHead,
      };
    });
    vi.mocked(f.ctx.validationEngine.validate).mockImplementation(async (config) =>
      createFailingValidationResult(config.podId, config.attempt),
    );
    f.ctx.podRepo.taskRetries!.authorize(
      f.podId,
      'one-retained-failure-check',
      'One isolated check while retaining original execution and accounting',
      f.actor,
    );
    await f.recovery.continueRetained(f.podId, f.input, f.actor);
    await f.recovery.wait(f.input.id);
    await f.manager.processPod(f.podId);
    expect(f.recovery.list(f.podId)[0]).toMatchObject({
      blocked: null,
      checked: { result: { overall: 'fail' } },
    });
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).toThrow('current exact-source');
    expect(() => f.manager.assertCanRework(f.podId)).toThrow('Retained continuation owns');
    expect(() => f.manager.assertCanRetryValidation(f.podId)).toThrow('Retained continuation owns');
    expect(f.ctx.validationEngine.validate).toHaveBeenCalledTimes(1);
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    expect(f.ctx.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
  });
  it('holds an apparent pass without independent review instead of admitting publication', async () => {
    const f = await retainedCheckpointFixture('validation');
    fixtures.push(f);
    vi.stubEnv('DATA_DIR', f.root);
    await materializeCheckpointFixture(f);
    f.worktrees.selectRetainedContinuationSource = vi.fn(async (input) => {
      const source = await f.worktrees.inspectSourceAdoption(input.worktreePath, input.branch);
      return {
        head: source.commitSha,
        tree: source.treeSha,
        baseCommitSha: f.input.checkpointHead,
      };
    });
    f.ctx.podRepo.taskRetries!.authorize(
      f.podId,
      'one-retained-check',
      'One fresh isolated check; original unknown execution stays retained',
      f.actor,
    );
    await f.recovery.continueRetained(f.podId, f.input, f.actor);
    await f.recovery.wait(f.input.id);
    await expect(f.manager.processPod(f.podId)).rejects.toMatchObject({
      code: 'CONTINUATION_REVIEW_UNVERIFIED',
    });
    expect(f.recovery.list(f.podId)[0]).toMatchObject({
      checked: null,
      blocked: { code: 'CONTINUATION_REVIEW_UNVERIFIED' },
    });
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).toThrow('current exact-source');
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.ctx.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
  });

  it.each([
    false,
    true,
  ])('requires base integration before fresh checks and approval (prepareOnly=%s)', async (prepareOnly) => {
    const f = await retainedCheckpointFixture('validation');
    fixtures.push(f);
    vi.stubEnv('DATA_DIR', f.root);
    const result = { ...f.result, infrastructureFailure: undefined };
    f.ctx.podRepo.update(f.podId, { lastValidationResult: result });
    f.input.expectedResultHash = checkpointHash(result);
    await materializeCheckpointFixture(f);
    const validate = vi.mocked(f.ctx.validationEngine.validate).getMockImplementation();
    if (!validate) throw new Error('Missing validation fixture implementation');
    vi.mocked(f.ctx.validationEngine.validate).mockImplementation(async (config) => ({
      ...(await validate(config)),
      taskReview: {
        status: 'pass',
        reasoning: 'Fixture independent review of selected repair',
        issues: [],
        model: 'fixture',
        screenshots: [],
        diff: config.diff,
      },
    }));
    const original = f.pod();
    const originalPath = original.worktreePath;
    if (!originalPath) throw new Error('Missing original fixture checkout');
    const baseSource = path.join(f.root, 'base-source');
    const remote = path.join(f.root, 'remote.git');
    await git(f.root, 'clone', '--no-local', originalPath, baseSource);
    await git(baseSource, 'checkout', '-b', original.baseBranch ?? 'main');
    await writeFile(path.join(baseSource, 'unrelated-feature.txt'), 'new base feature\n');
    await writeFile(path.join(baseSource, 'obsolete-feature.txt'), 'added on newer base\n');
    await git(baseSource, 'add', '.');
    await git(baseSource, 'commit', '-m', 'advance main with unrelated features');
    const base = await git(baseSource, 'rev-parse', 'HEAD');
    await git(f.root, 'clone', '--bare', '--no-local', baseSource, remote);
    await writeFile(path.join(originalPath, 'saved-task.txt'), 'saved candidate commit\n');
    await git(originalPath, 'add', 'saved-task.txt');
    await git(originalPath, 'commit', '-m', 'implement saved task');
    f.input.checkpointHead = await git(originalPath, 'rev-parse', 'HEAD');
    const real = new LocalWorktreeManager({
      cacheDir: path.join(f.root, 'cache'),
      worktreeDir: path.join(f.root, 'unused'),
      logger: f.ctx.deps.logger,
    });
    f.worktrees.selectRetainedContinuationSource = vi.fn(async (input) => {
      // Substitute only transport; the real selector pins the fetched tip from a local fixture.
      await git(input.worktreePath, 'config', `url.file://${remote}.insteadOf`, input.repository);
      (
        real as unknown as { getAuthenticatedRemote(): Promise<{ url: string }> }
      ).getAuthenticatedRemote = async () => ({ url: input.repository });
      return real.selectRetainedContinuationSource(input);
    });
    f.worktrees.inspectSourceAdoption.mockImplementation(real.inspectSourceAdoption.bind(real));
    f.worktrees.assertSourceDescendsFrom = real.assertSourceDescendsFrom.bind(real);
    f.worktrees.getDiff = real.getDiff.bind(real);
    const request = { ...f.input, prepareOnly };
    const retriesBefore = f.ctx.podRepo.taskRetries?.state(f.podId);
    await f.recovery.continueRetained(f.podId, request, f.actor);
    await f.recovery.wait(f.input.id);
    const op = f.recovery.list(f.podId)[0];
    expect(op, JSON.stringify(vi.mocked(f.deps.logger.error).mock.calls)).toMatchObject({
      activated: null,
      checking: null,
      selected: null,
      blocked: null,
    });
    const prepared = op?.prepared;
    if (!prepared) throw new Error('Missing prepared fixture checkout');
    expect(prepared.baseCommitSha).toBe(base);
    if (prepareOnly) expect(prepared.baseIntegrationRequired).toBeUndefined();
    else expect(prepared.baseIntegrationRequired).toContain(base);
    expect(f.pod()).toEqual(original);
    const run = vi.fn(async () => {});
    await expect(f.recovery.process(f.podId, run)).rejects.toThrow('not eligible');
    expect(run).not.toHaveBeenCalled();
    expect(f.deps.enqueue).not.toHaveBeenCalled();
    expect(f.cm.spawn).not.toHaveBeenCalled();
    expect(f.ctx.validationEngine.validate).not.toHaveBeenCalled();
    const reopened = createRetainedCheckpointRecovery(f.deps);
    expect(await reopened.continueRetained(f.podId, request, f.actor)).toEqual(op);
    expect(f.worktrees.selectRetainedContinuationSource).toHaveBeenCalledTimes(1);

    // Reproduce the incident: candidate-side changes didn't touch either base
    // feature; the direct diff used for review would attribute both deletions.
    expect(await git(prepared.worktree, 'diff', '--name-status', `${base}...HEAD`)).toBe(
      'A\tsaved-task.txt',
    );
    expect(await real.getDiff(prepared.worktree, 'main', undefined, base)).toContain(
      '--- a/unrelated-feature.txt',
    );
    const check = {
      expectedGeneration: original.lifecycleGeneration,
      expectedResultHash: f.input.expectedResultHash,
      candidateHead: prepared.head,
      reason: 'Select committed targeted repair for fresh checks; retain original resource',
    };
    await expect(
      reopened.checkCandidate(f.podId, f.input.id, check, f.actor),
    ).rejects.toMatchObject({
      code: 'CHECKPOINT_BASE_INTEGRATION_REQUIRED',
      message: expect.stringContaining(base),
    });
    expect(f.deps.enqueue).not.toHaveBeenCalled();
    expect(f.ctx.podRepo.taskRetries?.state(f.podId)).toEqual(retriesBefore);

    // Owner-side fixture operation, never a daemon rebase/merge.
    await git(prepared.worktree, 'merge', '--no-edit', base);
    await git(prepared.worktree, 'rm', 'obsolete-feature.txt');
    await git(prepared.worktree, 'commit', '-m', 'intentionally remove obsolete feature');
    const head = await git(prepared.worktree, 'rev-parse', 'HEAD');
    await expect(reopened.checkCandidate(f.podId, f.input.id, check, f.actor)).rejects.toThrow(
      'exact clean committed',
    );
    f.ctx.podRepo.taskRetries!.authorize(
      f.podId,
      'one-fresh-repaired-source-check',
      'One validation on explicitly repaired isolated source; retain original failure and retry accounting',
      f.actor,
    );
    const retries = f.ctx.podRepo.taskRetries!.state(f.podId);
    const exact = { ...check, candidateHead: head };
    if (!prepareOnly)
      await expect(
        reopened.checkCandidate(
          f.podId,
          f.input.id,
          { ...exact, testBudget: { seconds: 1200, reason: 'Do not widen the direct request' } },
          f.actor,
        ),
      ).rejects.toThrow('Select only the repaired source');
    const selected = await reopened.checkCandidate(f.podId, f.input.id, exact, f.actor);
    expect(await f.recovery.checkCandidate(f.podId, f.input.id, exact, f.actor)).toEqual(selected);
    expect(f.deps.enqueue).toHaveBeenCalledTimes(1);
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).toThrow('current exact-source');
    await f.manager.processPod(f.podId);
    const current = f.pod();
    const record = f.recovery.list(f.podId)[0]!;
    expect(record.blocked, current.failureReason ?? JSON.stringify(record)).toBeNull();
    expect(current.status, current.failureReason ?? '').toBe('validated');
    expect(record.checked?.result.overall).toBe('pass');
    expect(record.checked?.result.taskReview?.status).toBe('pass');
    const diff = record.checked?.result.taskReview?.diff;
    expect(diff).toContain('--- a/obsolete-feature.txt');
    expect(diff).not.toContain('unrelated-feature.txt');
    expect(diff).toContain('+++ b/saved-task.txt');
    expect(f.ctx.validationEngine.validate).toHaveBeenCalledTimes(1);
    expect(record.selected?.head).toBe(head);
    expect(record.prepared?.head).toBe(f.input.checkpointHead);
    expect(current.validationAttempts).toBe(original.validationAttempts + 1);
    expect(f.ctx.podRepo.taskRetries!.state(f.podId).executedCount).toBe(retries.executedCount + 1);
    expect(f.ctx.runtime.spawn).not.toHaveBeenCalled();
    expect(f.ctx.runtime.resume).not.toHaveBeenCalled();
    expect(f.ctx.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
    expect(f.cm.start).not.toHaveBeenCalledWith(f.containerId, expect.anything());
    expect(f.cm.stop).not.toHaveBeenCalledWith(f.containerId);
    expect(await git(originalPath, 'rev-parse', 'HEAD')).toBe(f.input.checkpointHead);
    expect(await git(originalPath, 'status', '--porcelain')).toBe('');
    expect(
      await git(
        f.root,
        '--git-dir',
        remote,
        'rev-parse',
        `refs/heads/${original.baseBranch ?? 'main'}`,
      ),
    ).toBe(base);
    expect(
      await readFile(path.join(original.worktreePath!, 'ignored-report.txt'), 'utf8'),
    ).toContain('Original report');
    expect(() => assertSourceDeliveryAllowed(f.ctx.db, f.podId)).not.toThrow();
    expect(() => f.manager.assertCanRework(f.podId)).toThrow('Retained continuation owns');
    expect(() => f.manager.assertCanRetryValidation(f.podId)).toThrow('Retained continuation owns');
    await expect(f.manager.triggerValidation(f.podId, { force: true })).rejects.toMatchObject({
      code: 'CONTINUATION_SOURCE_HELD',
    });
    await expect(
      f.manager.approveSession(f.podId, {
        actor: { type: 'automation', id: 'unattended-fixture' },
        reason: 'Attempted unattended approval must not authorize retained-source delivery',
      }),
    ).rejects.toThrow('fresh authenticated human approval');
    expect(f.ctx.worktreeManager.mergeBranch).not.toHaveBeenCalled();
    expect(f.cm.kill).not.toHaveBeenCalled();
    const snapshot = await verifiedCheckpointApprovalSnapshot({
      pod: current,
      podRepo: f.ctx.podRepo,
      worktreeManager: f.worktrees,
      artifactRoot: path.join(f.root, 'artifacts', f.podId),
      assertCurrent() {},
    });
    expect(snapshot).toBe(current.artifactsPath);
    expect(snapshot).toBeTruthy();
  });
});
