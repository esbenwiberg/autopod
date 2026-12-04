import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Pod } from '@autopod/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SandboxApiClient } from '../containers/sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { logger } from '../test-utils/mock-helpers.js';
import { inspectValidationSource, observeValidationSource } from './validation-source-evidence.js';

const execFileAsync = promisify(execFile);

describe('sandbox validation source observation', () => {
  let workspace: string;
  const pod = {
    containerId: 'sandbox',
    worktreePath: '/host/worktree',
    branch: 'feature',
    executionTarget: 'sandbox',
  } as Pod;
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: workspace });
  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'autopod-validation-source-'));
    await git('init', '-b', 'feature');
    await writeFile(join(workspace, 'tracked.txt'), 'seed');
    await git('add', '.');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@test', 'commit', '-m', 'seed');
  });
  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  function sandbox(mode?: 'truncated' | 'oversized' | 'adapter_error' | 'branch_drift') {
    // Only the remote transport and /workspace mount are replaced.
    let branchReads = 0;
    const exec = vi.fn<SandboxApiClient['exec']>(async (_id, [command, ...args]) => {
      if (!command) throw new Error('Missing probe command');
      if (mode === 'adapter_error') throw new Error('private adapter diagnostic');
      if (mode === 'branch_drift' && args.includes('symbolic-ref') && ++branchReads === 2)
        await git('switch', 'different');
      // A child process exit is an exec result, not a transport rejection.
      const result = await execFileAsync(
        command,
        args.map((arg) => (arg === '/workspace' ? workspace : arg)),
        { cwd: workspace, maxBuffer: 5 * 1024 * 1024 },
      ).catch((error: { code?: string | number; stdout: string; stderr: string }) => {
        if (typeof error.code !== 'number') throw error;
        return { stdout: error.stdout, stderr: error.stderr, exitCode: error.code };
      });
      if ('exitCode' in result) return result;
      const stdout =
        mode === 'truncated'
          ? result.stdout.slice(0, -1)
          : mode === 'oversized'
            ? 'x'.repeat(4 * 1024 * 1024 + 1) + result.stdout
            : result.stdout;
      return { stdout, stderr: result.stderr, exitCode: 0 };
    });
    return { exec, cm: new SandboxContainerManager({ exec } as SandboxApiClient, logger) };
  }

  it('observes the exact HEAD and tree through the sandbox adapter', async () => {
    const { cm, exec } = sandbox();
    await expect(observeValidationSource(cm, pod)).resolves.toEqual({
      head: (await git('rev-parse', 'HEAD')).stdout.trim(),
      tree: (await git('rev-parse', 'HEAD^{tree}')).stdout.trim(),
    });
    expect(exec).toHaveBeenCalled();
  });

  it('observes clean exact source when a tag makes the short branch name ambiguous', async () => {
    const { cm } = sandbox();
    const head = (await git('rev-parse', 'HEAD')).stdout.trim();
    const tree = (await git('rev-parse', 'HEAD^{tree}')).stdout.trim();
    await git('tag', 'feature', 'HEAD');
    expect((await git('symbolic-ref', 'HEAD')).stdout.trim()).toBe('refs/heads/feature');
    expect((await git('symbolic-ref', '--short', 'HEAD')).stdout.trim()).toBe('heads/feature');
    expect((await git('status', '--porcelain=v1')).stdout).toBe('');
    await expect(inspectValidationSource(cm, pod)).resolves.toEqual({ source: { head, tree } });
    await writeFile(join(workspace, 'tracked.txt'), 'dirty');
    await expect(inspectValidationSource(cm, pod)).resolves.toEqual({
      source: null,
      refusal: 'source_policy',
      sourceState: 'dirty',
    });
  });

  it.each([
    'before',
    'during',
  ] as const)('rejects a same-commit branch switch %s observation', async (when) => {
    const { cm } = sandbox(when === 'during' ? 'branch_drift' : undefined);
    const head = (await git('rev-parse', 'HEAD')).stdout;
    await git('branch', 'different');
    if (when === 'before') await git('switch', 'different');
    await expect(inspectValidationSource(cm, pod)).resolves.toEqual({
      source: null,
      refusal: 'source_policy',
      sourceState: 'changed',
    });
    expect((await git('symbolic-ref', 'HEAD')).stdout.trim()).toBe('refs/heads/different');
    expect((await git('rev-parse', 'HEAD')).stdout).toBe(head);
  });

  it.each([
    ['truncated', 'incomplete_output'],
    ['oversized', 'output_limit'],
    ['adapter_error', 'exec_failed'],
  ] as const)('classifies %s without exposing adapter details', async (mode, refusal) => {
    const { cm, exec } = sandbox(mode);
    const observation = await inspectValidationSource(cm, pod);
    expect(observation).toMatchObject({ source: null, refusal, gitOperation: 'config' });
    expect(JSON.stringify(observation)).not.toContain('private');
    expect(exec).toHaveBeenCalledOnce();
    expect(exec).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ fenceBufferedReplay: true }),
    );
  });

  it('reports an unrecorded resource without trying to exec', async () => {
    const { cm, exec } = sandbox();
    await expect(inspectValidationSource(cm, { ...pod, containerId: null })).resolves.toEqual({
      source: null,
      refusal: 'resource_unrecorded',
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it('keeps cleanliness refusals distinct from a failed probe command', async () => {
    const { cm } = sandbox();
    await writeFile(join(workspace, 'tracked.txt'), 'dirty');
    await expect(inspectValidationSource(cm, pod)).resolves.toEqual({
      source: null,
      refusal: 'source_policy',
      sourceState: 'dirty',
    });
    await expect(observeValidationSource(cm, pod)).resolves.toBeNull();
    await git('checkout', '--detach', '--force');
    await expect(inspectValidationSource(cm, pod)).resolves.toEqual({
      source: null,
      refusal: 'command_failed',
      gitOperation: 'symbolic-ref',
      observedExitCode: 128,
    });
  });
});
