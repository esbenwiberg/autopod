import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { WORKSPACE_PRESERVATION_FAILED } from '@autopod/shared';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Runtime, RuntimeEvent } from '../interfaces/index.js';
import { CodexRuntime } from '../runtimes/codex-runtime.js';
import {
  completeEvent,
  createMockRuntime,
  createTestContext,
  statusEvent,
} from '../test-utils/mock-helpers.js';
import { isAgentStageInterrupted } from './agent-stage-interruption.js';
import { createEventRepository } from './event-repository.js';
import { createPodManager } from './pod-manager.js';
import { createPodRepository } from './pod-repository.js';

/**
 * #670: a worker that ends abnormally must not lose uncommitted/untracked
 * source that exists only in its container's /workspace overlay.
 */
const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const fatal = (
  category: 'unknown' | 'quota_exhausted' | 'provider_unavailable',
  message = 'Provider failed mid-implementation',
): RuntimeEvent => ({
  type: 'error',
  timestamp: new Date().toISOString(),
  fatal: true,
  message,
  classification: { category, definitive: false, sanitizedMessage: message },
});

/**
 * A pod whose container sync-back copies the container-only edits (a modified
 * tracked file and a new untracked file) into a real host worktree directory.
 */
function setup(events: Runtime['spawn'], syncFails = false, codex = false) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'abnormal-exit-'));
  cleanups.push(worktree);
  fs.writeFileSync(path.join(worktree, 'phase1.ts'), 'committed phase 1\n');
  const workerTree = codex ? fs.mkdtempSync(path.join(os.tmpdir(), 'exited-worker-')) : null;
  if (workerTree) {
    cleanups.push(workerTree);
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', ...args], {
        cwd: workerTree,
        stdio: 'pipe',
      });
    git('init', '--initial-branch=main');
    fs.copyFileSync(path.join(worktree, 'phase1.ts'), path.join(workerTree, 'phase1.ts'));
    git('add', 'phase1.ts');
    git('commit', '-m', 'Baseline');
    git('checkout', '--detach', 'HEAD');
    fs.writeFileSync(path.join(workerTree, 'phase1.ts'), 'phase 1 + uncommitted edit\n');
    fs.writeFileSync(path.join(workerTree, 'phase2-snapshot.ts'), 'untracked phase 2\n');
  }
  const ctx = createTestContext({
    runtime: createMockRuntime({ spawn: vi.fn(events) }),
  });
  vi.mocked(ctx.worktreeManager.create).mockResolvedValue({
    worktreePath: worktree,
    bareRepoPath: '/tmp/bare/abnormal.git',
    startCommitSha: 'abc1234567890abcdef1234567890abcdef1234',
  });
  const syncCalls: string[] = [];
  const defaultExec = vi.mocked(ctx.containerManager.execInContainer).getMockImplementation();
  vi.mocked(ctx.containerManager.execInContainer).mockImplementation(
    async (containerId, command, options) => {
      if (command[2]?.includes('.autopod-sync-')) {
        syncCalls.push(containerId);
        if (syncFails) return { stdout: '', stderr: 'disk full', exitCode: 1 };
        if (workerTree) {
          const script = command[2]
            .replaceAll('/mnt/worktree', worktree)
            .replaceAll('/workspace', workerTree);
          execFileSync('sh', ['-c', script], { stdio: 'pipe', timeout: 5_000 });
        } else {
          fs.writeFileSync(path.join(worktree, 'phase1.ts'), 'phase 1 + uncommitted edit\n');
          fs.writeFileSync(path.join(worktree, 'phase2-snapshot.ts'), 'untracked phase 2\n');
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (!defaultExec) return { stdout: '', stderr: '', exitCode: 0 };
      return defaultExec(containerId, command, options);
    },
  );
  if (syncFails)
    vi.mocked(ctx.containerManager.extractDirectoryFromContainer).mockRejectedValue(
      new Error('archive unavailable'),
    );
  const manager = createPodManager(ctx.deps);
  const pod = manager.createSession(
    {
      profileName: 'test-profile',
      task: 'Implement phase 2',
      ...(codex && { runtime: 'codex', model: 'gpt-5.4' }),
    },
    'operator',
  );
  return {
    ctx,
    manager,
    pod,
    worktree,
    workerTree,
    syncCalls,
    restoreSync: () => {
      syncFails = false;
    },
  };
}

function expectPreservedTree(worktree: string): void {
  expect(fs.readFileSync(path.join(worktree, 'phase1.ts'), 'utf8')).toBe(
    'phase 1 + uncommitted edit\n',
  );
  expect(fs.readFileSync(path.join(worktree, 'phase2-snapshot.ts'), 'utf8')).toBe(
    'untracked phase 2\n',
  );
}

describe('workspace preservation on abnormal worker exit (#670)', () => {
  it.each([
    'delta',
    'zero delta',
    'diagnostic error',
  ] as const)('retains failed Codex source and no retry authority after %s', async (diagnostic) => {
    const observedOOM = diagnostic === 'delta';
    const exitCode = observedOOM ? 9 : 137;
    const observeUnexpectedExit = vi.fn(async () => {
      if (diagnostic === 'diagnostic error') throw new Error('probe failed: raw backend detail');
      return {
        oomKillDelta: observedOOM ? 1 : 0,
        allocatedMemoryBytes: 1048576,
        lifetimePeakBytes: 900000,
      };
    });
    let runtime: CodexRuntime;
    const f = setup(
      async function* (config) {
        yield statusEvent('Writing phase 2');
        yield* runtime.spawn(config);
      },
      false,
      true,
    );
    runtime = new CodexRuntime(f.ctx.deps.logger, f.ctx.containerManager, f.ctx.podRepo);
    vi.mocked(f.ctx.containerManager.execStreaming).mockImplementation(
      async (_id, _command, options) => {
        expect(options?.isDockerWorkerObservationCurrent?.()).toBe(true);
        return {
          stdout: Readable.from([]),
          stderr: Readable.from([]),
          exitCode: Promise.resolve(exitCode),
          observeUnexpectedExit,
          kill: vi.fn(),
        };
      },
    );

    const initialQueue = [...f.ctx.enqueuedSessions];
    await f.manager.processPod(f.pod.id);
    const failed = f.ctx.podRepo.getOrThrow(f.pod.id);
    expect(observeUnexpectedExit).toHaveBeenCalledOnce();
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toContain(`Codex process exited with code ${exitCode}`);
    expect(failed.failureReason).toContain('Worker exit cause unconfirmed');
    if (observedOOM) {
      expect(failed.failureReason).toContain('OOM kill observed in the worker container');
      expect(failed.failureReason).toContain(
        'Observed cgroup memory allocation limit 1048576 bytes',
      );
      expect(failed.failureReason).toContain('Observed cgroup lifetime memory peak 900000 bytes');
    } else {
      expect(failed.failureReason).not.toContain('OOM kill observed');
      expect(failed.failureReason).not.toContain('raw backend detail');
    }
    expect(
      createEventRepository(f.ctx.db).getForSession(f.pod.id, { type: 'pod.agent_activity' }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            event: expect.objectContaining({ type: 'status', message: failed.failureReason }),
          }),
        }),
      ]),
    );
    expectPreservedTree(f.worktree);
    expect(f.workerTree).not.toBeNull();
    if (f.workerTree) expectPreservedTree(f.workerTree);
    expect(f.syncCalls).toEqual(['container-123']);
    expect(failed.finalization?.sourcePreservedAt).toEqual(expect.any(String));
    expect(failed.containerId).toBe('container-123');
    expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
    expect(f.ctx.containerManager.execStreaming).toHaveBeenCalledOnce();
    expect(f.ctx.enqueuedSessions).toEqual(initialQueue);
  });

  it.each([
    ['unknown runtime error', () => fatal('unknown')],
    ['non-definitive quota failure', () => fatal('quota_exhausted', "You've hit your limit")],
  ] as const)('preserves container-only source after a fatal %s and records Source saved', async (_label, event) => {
    const f = setup(async function* () {
      yield statusEvent('Writing phase 2');
      yield event();
    });
    await f.manager.processPod(f.pod.id);
    const failed = f.ctx.podRepo.getOrThrow(f.pod.id);
    expect(failed.status).toBe('failed');
    expect(f.syncCalls).toEqual(['container-123']);
    expectPreservedTree(f.worktree);
    expect(failed.finalization?.sourcePreservedAt).toEqual(expect.any(String));
    expect(failed.failureReason).not.toContain(WORKSPACE_PRESERVATION_FAILED);
    // Preservation never removes the original container.
    expect(failed.containerId).toBe('container-123');
    expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
  });

  it('preserves through the provider-limit pause path before the container is torn down', async () => {
    const f = setup(async function* () {
      yield statusEvent('Writing phase 2');
      yield {
        type: 'error',
        timestamp: new Date().toISOString(),
        fatal: true,
        message: "You've hit your 5-hour limit",
        classification: {
          category: 'quota_exhausted',
          definitive: true,
          sanitizedMessage: "You've hit your 5-hour limit",
        },
      };
    });
    let treeAtKill = false;
    vi.mocked(f.ctx.containerManager.kill).mockImplementation(async () => {
      treeAtKill = fs.existsSync(path.join(f.worktree, 'phase2-snapshot.ts'));
    });
    await f.manager.processPod(f.pod.id);
    const paused = f.ctx.podRepo.getOrThrow(f.pod.id);
    expect(paused).toMatchObject({ status: 'paused', pauseReason: 'provider_limit' });
    expect(f.syncCalls).toEqual(['container-123']);
    expect(treeAtKill).toBe(true);
    expectPreservedTree(f.worktree);
    expect(paused.finalization?.sourcePreservedAt).toEqual(expect.any(String));
  });

  it('preserves when a fatal error arrives after a complete event in the same run', async () => {
    const f = setup(async function* () {
      yield statusEvent('Writing phase 2');
      yield completeEvent('Turn ended while background tests were still running');
      yield fatal('unknown', 'Worker turn was interrupted before reporting');
    });
    await f.manager.processPod(f.pod.id);
    const failed = f.ctx.podRepo.getOrThrow(f.pod.id);
    expect(failed.status).toBe('failed');
    expectPreservedTree(f.worktree);
    expect(failed.finalization?.agentSettledAt).toEqual(expect.any(String));
    expect(failed.finalization?.sourcePreservedAt).toEqual(expect.any(String));
    expect(failed.containerId).toBe('container-123');
    // The settled cycle is not proof the worker finished: Resume refuses.
    await expect(f.manager.resumePod(f.pod.id)).rejects.toMatchObject({
      code: 'AGENT_RUN_UNFINISHED',
      message: expect.stringContaining(`ap rework ${f.pod.id}`),
    });
  });

  it('preserves after a thrown runtime error', async () => {
    const f = setup(async function* () {
      yield statusEvent('Writing phase 2');
      throw new Error('Runtime process killed');
    });
    await f.manager.processPod(f.pod.id);
    const failed = f.ctx.podRepo.getOrThrow(f.pod.id);
    expect(failed.status).toBe('failed');
    expectPreservedTree(f.worktree);
    expect(failed.finalization?.sourcePreservedAt).toEqual(expect.any(String));
  });

  it('a following Rework starts from the preserved tree and syncs before teardown', async () => {
    const f = setup(async function* () {
      yield statusEvent('Writing phase 2');
      yield fatal('unknown');
    });
    await f.manager.processPod(f.pod.id);
    f.ctx.podRepo.workerRetries?.authorize(
      f.pod.id,
      'rework-after-provider-failure',
      'Provider reset; continue from preserved source',
      { type: 'human', userId: 'operator' },
    );
    // Start Rework from a host tree that lacks the container-only work, so only
    // a Rework-time sync can restore it before the container is removed.
    fs.rmSync(path.join(f.worktree, 'phase2-snapshot.ts'));
    const syncsBefore = f.syncCalls.length;
    const atKill: Array<{ syncs: number; untracked: boolean }> = [];
    vi.mocked(f.ctx.containerManager.kill).mockImplementation(async () => {
      atKill.push({
        syncs: f.syncCalls.length - syncsBefore,
        untracked: fs.existsSync(path.join(f.worktree, 'phase2-snapshot.ts')),
      });
    });
    await f.manager.triggerValidation(f.pod.id, { force: true });
    expect(atKill).toEqual([{ syncs: 1, untracked: true }]);
    const queued = f.ctx.podRepo.getOrThrow(f.pod.id);
    expect(queued).toMatchObject({
      status: 'queued',
      containerId: null,
      recoveryWorktreePath: f.worktree,
    });
    expectPreservedTree(f.worktree);
  });

  it('does not re-sync a worker that completed and failed later in validation', async () => {
    const f = setup(async function* () {
      yield completeEvent('Done');
    });
    f.ctx.podRepo.update(f.pod.id, {
      status: 'running',
      containerId: 'container-123',
      worktreePath: f.worktree,
    });
    expect(
      await f.manager.consumeAgentEvents(
        f.pod.id,
        (async function* () {
          yield completeEvent('Done');
        })(),
      ),
    ).toBe('completed');
    const settled = f.ctx.podRepo.getOrThrow(f.pod.id);
    f.ctx.podRepo.completionJournal?.mark(settled, 'finalizing');
    f.ctx.podRepo.update(f.pod.id, { status: 'failed' });
    await f.manager.triggerValidation(f.pod.id, { force: true });
    expect(f.syncCalls).toEqual([]);
    expect(f.ctx.containerManager.kill).toHaveBeenCalled();
    expect(f.ctx.podRepo.getOrThrow(f.pod.id).status).toBe('queued');
  });

  it.each([
    'rework',
    'resume',
    'revalidate',
    'trigger',
    'retry',
    'restored sync',
    'legacy rework',
    'legacy resume',
    'replacement',
  ] as const)('handoff review retains failed worker on subsequent %s', async (action) => {
    const f = setup(async function* () {
      yield statusEvent('Writing phase 2');
      yield fatal('unknown');
    }, true);
    await f.manager.processPod(f.pod.id);
    const failed = f.ctx.podRepo.getOrThrow(f.pod.id);
    expect(failed.status).toBe('failed');
    expect(failed.finalization?.sourcePreservedAt ?? null).toBeNull();
    expect(failed.failureReason).toContain(WORKSPACE_PRESERVATION_FAILED);
    expect(failed.failureReason).toContain('container-123 retained');
    expect(failed.failureReason).toContain(`ap rework ${f.pod.id}`);
    expect(failed.containerId).toBe('container-123');
    expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();

    f.ctx.podRepo.workerRetries?.authorize(
      f.pod.id,
      'rework-after-provider-failure',
      'Provider reset',
      { type: 'human', userId: 'operator' },
    );
    await expect(f.manager.triggerValidation(f.pod.id, { force: true })).rejects.toMatchObject({
      code: 'WORKSPACE_SYNC_FAILED',
    });
    expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
    expect(f.ctx.podRepo.getOrThrow(f.pod.id).containerId).toBe('container-123');
    expect(f.ctx.podRepo.getOrThrow(f.pod.id).lifecycleGeneration).toBe(failed.lifecycleGeneration);
    if (action.startsWith('legacy')) f.ctx.podRepo.incrementLifecycleGeneration(f.pod.id);
    const db = new Database(f.ctx.db.serialize());
    try {
      const podRepo = createPodRepository(db);
      const manager = createPodManager({ ...f.ctx.deps, podRepo });
      if (action === 'replacement') {
        const calls = f.syncCalls.length;
        vi.mocked(f.ctx.containerManager.getStatus).mockImplementationOnce(async () => {
          podRepo.update(f.pod.id, { containerId: 'replacement' });
          return 'running';
        });
        await expect(manager.triggerValidation(f.pod.id, { force: true })).rejects.toMatchObject({
          code: 'STALE_VALIDATION_EXECUTION',
        });
        expect(f.syncCalls).toHaveLength(calls);
        expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
        expect(podRepo.getOrThrow(f.pod.id).containerId).toBe('replacement');
        return;
      }
      if (action === 'restored sync') {
        f.restoreSync();
        await manager.triggerValidation(f.pod.id, { force: true });
        expect(fs.readFileSync(path.join(f.worktree, 'phase2-snapshot.ts'), 'utf8')).toBe(
          'untracked phase 2\n',
        );
        expect(podRepo.getOrThrow(f.pod.id)).toMatchObject({
          status: 'queued',
          lifecycleGeneration: failed.lifecycleGeneration + 1,
        });
        return;
      }
      const actions = {
        resume: () => manager.resumePod(f.pod.id),
        'legacy resume': () => manager.resumePod(f.pod.id),
        'legacy rework': () => manager.triggerValidation(f.pod.id, { force: true }),
        revalidate: () => manager.revalidateSession(f.pod.id, { force: true }),
        trigger: () => manager.triggerValidation(f.pod.id, { force: true, validationOnly: true }),
        retry: () => manager.assertCanRetryValidation(f.pod.id),
        rework: () => manager.triggerValidation(f.pod.id, { force: true }),
      };
      await expect((async () => actions[action]())()).rejects.toMatchObject({
        code: action.endsWith('rework') ? 'WORKSPACE_SYNC_FAILED' : 'AGENT_RUN_UNFINISHED',
      });
      expect(f.ctx.containerManager.kill).not.toHaveBeenCalled();
      expect(podRepo.getOrThrow(f.pod.id)).toMatchObject({
        status: 'failed',
        containerId: 'container-123',
      });
      if (action.startsWith('legacy')) {
        podRepo.update(f.pod.id, { containerId: 'different-worker' });
        expect(isAgentStageInterrupted(podRepo, podRepo.getOrThrow(f.pod.id))).toBe(false);
      }
    } finally {
      db.close();
    }
  });
});
