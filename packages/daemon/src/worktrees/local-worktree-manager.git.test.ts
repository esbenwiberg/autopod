import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { PROVIDER_FAILOVER_HANDOFF_PATH } from '@autopod/shared';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeManager } from '../interfaces/worktree-manager.js';
import { createPodRepository } from '../pods/pod-repository.js';
import { createSourcePublicationLedger } from '../pods/source-publication-ledger.js';
import { openTestDiskDatabase } from '../test-utils/disk-database.js';
import {
  createMockWorktreeManager,
  createTestDb,
  insertTestProfile,
} from '../test-utils/mock-helpers.js';
import { publishCommittedSource, publishSource } from './durable-source-publication.js';
import { LocalWorktreeManager } from './local-worktree-manager.js';

const execFileAsync = promisify(execFile);
const logger = pino({ level: 'silent' });
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@test',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@test',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileAsync('git', args, { cwd, env: gitEnv });
  return result.stdout.trim();
}

async function commitFile(repo: string, name: string, content: string, message: string) {
  await writeFile(path.join(repo, name), content);
  await git(repo, ['add', name]);
  await git(repo, ['commit', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}

type RemoteOverride = {
  getAuthenticatedRemote(worktreePath: string): Promise<{ url: string }>;
  getAuthenticatedRemoteForRepo(repoUrl: string): Promise<{ url: string }>;
};

describe('LocalWorktreeManager real Git regressions', () => {
  let root: string;
  let remote: string;
  let seed: string;
  let cacheDir: string;
  let worktreeDir: string;
  let manager: LocalWorktreeManager;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'autopod-worktree-git-'));
    remote = path.join(root, 'remote.git');
    seed = path.join(root, 'seed');
    cacheDir = path.join(root, 'cache');
    worktreeDir = path.join(root, 'worktrees');
    await git(root, ['init', '--bare', '--initial-branch=main', remote]);
    await git(root, ['clone', remote, seed]);
    await commitFile(seed, 'base.txt', 'base\n', 'base');
    await git(seed, ['push', 'origin', 'HEAD:refs/heads/main']);
    manager = new LocalWorktreeManager({ cacheDir, worktreeDir, logger });
    const override = manager as unknown as RemoteOverride;
    override.getAuthenticatedRemote = async () => ({ url: remote });
    override.getAuthenticatedRemoteForRepo = async () => ({ url: remote });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function createDivergedFeature() {
    const { worktreePath } = await manager.create({
      repoUrl: 'https://github.com/org/repo.git',
      branch: 'feature',
      baseBranch: 'main',
      sessionId: 'legacy-rebase',
    });
    const head = await commitFile(worktreePath, 'base.txt', 'feature\n', 'feature');
    const base = await commitFile(seed, 'base.txt', 'new base\n', 'new base');
    await git(seed, ['push', 'origin', 'HEAD:refs/heads/main']);
    return { worktreePath, head, base };
  }

  it('only reports an observed conflict and verifies the original clean source after abort', async () => {
    const { worktreePath, head, base } = await createDivergedFeature();
    await expect(manager.rebaseOntoBase({ worktreePath, baseBranch: 'main' })).resolves.toEqual({
      rebased: false,
      alreadyUpToDate: false,
      baseCommitSha: base,
      conflicts: ['base.txt'],
    });
    expect(await git(worktreePath, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(worktreePath, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/feature');
    expect(await git(worktreePath, ['status', '--porcelain=v1'])).toBe('');
  });

  it('checks ADO base ancestry without rewriting a checked source when the base advanced', async () => {
    const { worktreePath, head } = await createDivergedFeature();
    await expect(
      manager.rebaseOntoBase({ worktreePath, baseBranch: 'main', requireUnchanged: true }),
    ).rejects.toMatchObject({ code: 'REBASE_REQUIRES_FRESH_CHECKS' });
    expect(await git(worktreePath, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(worktreePath, ['status', '--porcelain=v1'])).toBe('');
  });

  it('reports a non-conflict Git failure and verifies restoration without leaking command output', async () => {
    const { worktreePath, head, base } = await createDivergedFeature();
    await git(worktreePath, ['config', 'rebase.backend', 'invalid-ghp_this_must_not_appear']);
    const result = manager.rebaseOntoBase({ worktreePath, baseBranch: 'main' });
    await expect(result).rejects.toMatchObject({
      code: 'GIT_REBASE_FAILED',
      message: expect.stringMatching(
        new RegExp(`Git rebase failed.*${base}.*restoration verified`, 'i'),
      ),
    });
    await expect(result).rejects.not.toThrow('this_must_not_appear');
    expect(await git(worktreePath, ['rev-parse', 'HEAD'])).toBe(head);
    expect(await git(worktreePath, ['status', '--porcelain=v1'])).toBe('');
  });

  async function createRebasedFeature(sessionId: string) {
    const result = await manager.create({
      repoUrl: 'https://github.com/org/repo.git',
      branch: 'feature',
      baseBranch: 'main',
      sessionId,
    });
    await commitFile(result.worktreePath, 'feature.txt', 'one\n', 'feature');
    await manager.pushBranch(result.worktreePath, 'feature');
    await git(result.worktreePath, [
      'fetch',
      remote,
      '+refs/heads/feature:refs/remotes/origin/feature',
    ]);
    await writeFile(path.join(result.worktreePath, 'feature.txt'), 'rebased\n');
    await git(result.worktreePath, ['commit', '-am', 'rewrite feature']);
    return result.worktreePath;
  }

  it.each([
    'configured',
    'implicit',
  ] as const)('refuses auto-commit when %s machine-local ignores hide files from staging', async (ignoreKind) => {
    const config = path.join(root, 'daemon-gitconfig');
    const xdg = path.join(root, 'xdg');
    await mkdir(path.join(xdg, 'git'), { recursive: true });
    const ignore = path.join(xdg, 'git', 'ignore');
    await writeFile(ignore, 'notes/private.md\n');
    await writeFile(
      config,
      ignoreKind === 'configured' ? `[core]\n  excludesFile = "${ignore}"\n` : '',
    );
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    vi.stubEnv('XDG_CONFIG_HOME', xdg);
    vi.resetModules();
    try {
      const loaded = await import('./local-worktree-manager.js');
      const daemon = new loaded.LocalWorktreeManager({ cacheDir, worktreeDir, logger });
      const original = await git(seed, ['rev-parse', 'HEAD']);
      await mkdir(path.join(seed, 'notes'));
      const scratch = path.join(seed, 'notes/private.md');
      await writeFile(scratch, 'local-only notes');
      await writeFile(path.join(seed, 'notes/ship.md'), 'intended change');

      // Both policies can collapse this directory to "notes/"; compare the
      // actual candidate files before deciding that staging is consistent.
      await expect(daemon.commitPendingChanges(seed, 'auto-commit')).rejects.toMatchObject({
        code: 'AUTO_COMMIT_IGNORE_MISMATCH',
      });
      expect(await git(seed, ['rev-parse', 'HEAD'])).toBe(original);
      expect(await git(seed, ['diff', '--cached', '--name-only'])).toBe('');
      expect(await readFile(scratch, 'utf8')).toBe('local-only notes');

      await rm(scratch);
      await git(seed, ['config', 'user.name', 'test']);
      await git(seed, ['config', 'user.email', 'test@example.invalid']);
      expect(await daemon.commitPendingChanges(seed, 'auto-commit')).toBe(true);
      expect(await daemon.inspectSourceAdoption(seed, 'main')).toMatchObject({
        worktreeClean: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps the root provider handoff out of linked-worktree review without hiding other paths', async () => {
    const worktree = path.join(root, 'handoff-wt');
    await git(seed, ['worktree', 'add', '-b', 'handoff', worktree]);
    await manager.ensureExcludes(worktree, [PROVIDER_FAILOVER_HANDOFF_PATH]);
    await mkdir(path.join(worktree, '.autopod'));
    const handoff = path.join(worktree, PROVIDER_FAILOVER_HANDOFF_PATH);
    await writeFile(handoff, 'provider handoff');
    expect(await manager.commitPendingChanges(worktree, 'auto-commit')).toBe(false);
    expect(await manager.inspectSourceAdoption(worktree, 'handoff')).toMatchObject({
      worktreeClean: true,
    });
    expect(await readFile(handoff, 'utf8')).toBe('provider handoff');

    await mkdir(path.join(worktree, 'other/.autopod'), { recursive: true });
    await writeFile(path.join(worktree, 'other', PROVIDER_FAILOVER_HANDOFF_PATH), 'worker file');
    expect(await manager.inspectSourcePreservation(worktree, 'handoff')).toMatchObject({
      worktreeClean: false,
      changes: { untracked: ['other/'] },
    });

    await git(worktree, ['add', '-f', '--', PROVIDER_FAILOVER_HANDOFF_PATH]);
    await expect(
      manager.ensureExcludes(worktree, [PROVIDER_FAILOVER_HANDOFF_PATH]),
    ).rejects.toThrow();
  });

  it('inspects retained source and dirty edits without publishing or altering the remote', async () => {
    const worktree = await createRebasedFeature('source-inspection');
    const remoteBefore = await git(remote, ['rev-parse', 'refs/heads/feature']);
    const commitSha = await git(worktree, ['rev-parse', 'HEAD']);
    const treeSha = await git(worktree, ['rev-parse', 'HEAD^{tree}']);
    expect(await manager.inspectSource(worktree, 'feature')).toEqual({
      branch: 'feature',
      commitSha,
      treeSha,
      worktreeClean: true,
    });
    await writeFile(path.join(worktree, 'new-unpublished.txt'), 'retain this work');
    expect(await manager.inspectSource(worktree, 'feature')).toEqual({
      branch: 'feature',
      commitSha,
      treeSha,
      worktreeClean: false,
    });
    await expect(manager.inspectSource(worktree, 'wrong-branch')).rejects.toThrow('wrong_branch');
    expect(await git(remote, ['rev-parse', 'refs/heads/feature'])).toBe(remoteBefore);
  });

  it('force-pushes to a URL when the explicit remote OID lease still matches', async () => {
    const worktree = await createRebasedFeature('lease-success');

    const predecessor = await git(remote, ['rev-parse', 'refs/heads/feature']);
    await git(worktree, ['update-ref', '-d', 'refs/remotes/origin/feature']);
    const receipt = await manager.pushBranch(worktree, 'feature', {
      force: true,
      expectedRemoteCommitSha: predecessor,
    });
    expect(receipt).toMatchObject({
      commitSha: await git(worktree, ['rev-parse', 'HEAD']),
      treeSha: await git(worktree, ['rev-parse', 'HEAD^{tree}']),
      remoteRef: 'refs/heads/feature',
      observedRemoteCommitSha: await git(remote, ['rev-parse', 'refs/heads/feature']),
      worktreeClean: true,
    });

    expect(await git(remote, ['rev-parse', 'refs/heads/feature'])).toBe(
      await git(worktree, ['rev-parse', 'HEAD']),
    );
  });

  it.each([
    'push',
    'commit-and-push',
  ] as const)('reconciles real %s interrupted before confirmation after database reopen', async (mode) => {
    const worktree = await createRebasedFeature('publication-recovery');
    if (mode === 'commit-and-push') {
      await git(worktree, ['config', 'user.name', 'Publication Fixture']);
      await git(worktree, ['config', 'user.email', 'publication@example.invalid']);
      await writeFile(
        path.join(worktree, 'feature.txt'),
        'uncommitted source for durable delivery\n',
      );
    }
    const db = createTestDb();
    insertTestProfile(db);
    const repo = createPodRepository(db);
    repo.insert({
      id: 'source',
      profileName: 'test-profile',
      task: 'Publish captured source',
      model: 'model',
      runtime: 'codex',
      branch: 'feature',
      userId: 'user',
      status: 'validated',
      executionTarget: 'local',
      maxValidationAttempts: 3,
      skipValidation: false,
      outputMode: 'pr',
    });
    repo.update('source', { worktreePath: worktree, containerId: 'retained-source' });
    const pod = repo.getOrThrow('source');
    const ledger = createSourcePublicationLedger(db);
    const interrupted = {
      ...createMockWorktreeManager(),
      pushBranch: async (...args: Parameters<typeof manager.pushBranch>) => {
        await manager.pushBranch(...args);
        throw new Error('response lost before receipt');
      },
    };
    interrupted.mergeBranch = async (config) => {
      await manager.mergeBranch(config);
      throw new Error('response lost before receipt');
    };
    const publish = (
      target: ReturnType<typeof createSourcePublicationLedger>,
      transport: WorktreeManager,
    ) =>
      mode === 'push'
        ? publishSource(target, pod, `file://${remote}`, transport)
        : publishCommittedSource(target, pod, `file://${remote}`, transport, {
            worktreePath: worktree,
            targetBranch: 'feature',
            maxDeletions: 0,
            commitMessage: 'Preserve fixture source',
          });
    const databasePath = path.join(root, 'publication.db');
    try {
      await expect(publish(ledger, interrupted)).rejects.toThrow('response lost');
      const { id } = db.prepare('SELECT id FROM source_publication_intents').get() as {
        id: string;
      };
      expect(ledger.get(id)).toMatchObject({ state: 'admitted', receipt: null });
      expect(await git(remote, ['rev-parse', 'refs/heads/feature'])).toBe(
        await git(worktree, ['rev-parse', 'HEAD']),
      );
      await db.backup(databasePath);
      db.close();
      const reopened = openTestDiskDatabase(databasePath);
      try {
        const resumed = createSourcePublicationLedger(reopened);
        expect(resumed.get(id)).toMatchObject({ state: 'admitted', receipt: null });
        const { publicationId, ...receipt } = await publish(resumed, manager);
        expect(publicationId).toBe(id);
        expect(resumed.get(id)).toMatchObject({ state: 'confirmed', receipt });
        expect(
          reopened.prepare('SELECT count(*) AS n FROM source_publication_intents').get(),
        ).toEqual({ n: 1 });
        expect(
          reopened.prepare('SELECT count(*) AS n FROM source_publication_receipts').get(),
        ).toEqual({ n: 1 });
        expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
      } finally {
        reopened.close();
      }
    } finally {
      if (db.open) db.close();
    }
  });

  it('returns exact committed-source proof after guarded auto-commit and publication', async () => {
    const worktree = await createRebasedFeature('commit-publication');
    await git(worktree, ['config', 'user.name', 'Publication Fixture']);
    await git(worktree, ['config', 'user.email', 'publication@example.invalid']);
    await writeFile(path.join(worktree, 'feature.txt'), 'work to preserve before delivery\n');
    const receipt = await manager.mergeBranch({
      worktreePath: worktree,
      targetBranch: 'feature',
      maxDeletions: 0,
      commitMessage: 'Preserve fixture source',
    });
    expect(receipt).toMatchObject({
      commitSha: await git(worktree, ['rev-parse', 'HEAD']),
      treeSha: await git(worktree, ['rev-parse', 'HEAD^{tree}']),
      observedRemoteCommitSha: await git(remote, ['rev-parse', 'refs/heads/feature']),
      worktreeClean: true,
    });
    expect(await git(worktree, ['status', '--porcelain'])).toBe('');
    expect(await git(remote, ['show', 'refs/heads/feature:feature.txt'])).toBe(
      'work to preserve before delivery',
    );
  });

  it('rejects uncommitted work before publishing and retains the source file', async () => {
    const worktree = await createRebasedFeature('dirty-source');
    const originalRemote = await git(remote, ['rev-parse', 'refs/heads/feature']);
    await writeFile(path.join(worktree, 'feature.txt'), 'uncommitted work\n');
    await expect(manager.pushBranch(worktree, 'feature')).rejects.toMatchObject({
      code: 'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED',
    });
    expect(await git(remote, ['rev-parse', 'refs/heads/feature'])).toBe(originalRemote);
    expect(await git(worktree, ['diff', '--', 'feature.txt'])).toContain('uncommitted work');
  });

  it('rejects a force push when the remote branch advanced after the tracked OID', async () => {
    const worktree = await createRebasedFeature('lease-reject');
    await git(seed, ['fetch', 'origin', 'feature:feature']);
    await git(seed, ['checkout', 'feature']);
    const concurrentOid = await commitFile(seed, 'concurrent.txt', 'other\n', 'concurrent');
    await git(seed, ['push', 'origin', 'feature']);

    const predecessor = await git(worktree, ['rev-parse', 'refs/remotes/origin/feature']);
    await expect(
      manager.pushBranch(worktree, 'feature', {
        force: true,
        expectedRemoteCommitSha: predecessor,
      }),
    ).rejects.toThrow();
    expect(await git(remote, ['rev-parse', 'refs/heads/feature'])).toBe(concurrentOid);
  });

  it('rejects a concurrent ref advance after observation and before the leased push commits', async () => {
    const worktree = await createRebasedFeature('lease-race');
    const predecessor = await git(remote, ['rev-parse', 'refs/heads/feature']);
    const local = await git(worktree, ['rev-parse', 'HEAD']);
    await git(seed, ['fetch', 'origin', 'feature:feature']);
    await git(seed, ['checkout', 'feature']);
    const concurrent = await commitFile(seed, 'concurrent.txt', 'concurrent\n', 'concurrent');
    await git(seed, ['push', 'origin', 'HEAD:refs/heads/concurrent']);
    // Simulate another publisher after ls-remote but before receive-pack's CAS.
    // Its objects were already published; only this test's standalone bare ref moves.
    await writeFile(
      path.join(remote, 'hooks', 'pre-receive'),
      `#!/bin/sh\nenv -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES git update-ref refs/heads/feature ${concurrent} ${predecessor}\n`,
      { mode: 0o755 },
    );
    await expect(
      manager.pushBranch(worktree, 'feature', {
        force: true,
        expectedRemoteCommitSha: predecessor,
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED' });
    expect(await git(remote, ['rev-parse', 'feature'])).toBe(concurrent);
    expect(await git(worktree, ['rev-parse', 'HEAD'])).toBe(local);
  });

  it('succeeds when remote already matches HEAD despite a stale tracked OID', async () => {
    const worktree = await createRebasedFeature('lease-idempotent');
    const staleTrackedOid = await git(worktree, ['rev-parse', 'refs/remotes/origin/feature']);
    const localOid = await git(worktree, ['rev-parse', 'HEAD']);
    expect(staleTrackedOid).not.toBe(localOid);

    // Publish through the explicit URL without refreshing origin/feature, matching
    // the validation-time push followed by a second delivery attempt.
    await git(worktree, ['push', remote, 'HEAD:refs/heads/feature']);

    await manager.pushBranch(worktree, 'feature', { force: true });

    expect(await git(remote, ['rev-parse', 'refs/heads/feature'])).toBe(localOid);
    expect(await git(worktree, ['rev-parse', 'refs/remotes/origin/feature'])).toBe(staleTrackedOid);
  });

  it('isolates an actual rebase before publication, preserves original bytes, and publishes without a tracking ref', async () => {
    const source = await manager.create({
      repoUrl: 'https://github.com/org/repo',
      branch: 'feature',
      baseBranch: 'main',
      sessionId: 'isolated-rebase',
    });
    await commitFile(source.worktreePath, 'feature.txt', 'feature\n', 'feature');
    const predecessor = await manager.pushBranch(source.worktreePath, 'feature');
    await git(source.worktreePath, ['update-ref', '-d', 'refs/remotes/origin/feature']);
    await commitFile(seed, 'new-main.txt', 'base advanced\n', 'new main');
    await git(seed, ['push', 'origin', 'main']);
    const onPrepared = vi.fn();
    const result = await manager.prepareApprovalRebase({
      worktreePath: source.worktreePath,
      branch: 'feature',
      baseBranch: 'main',
      repository: 'https://github.com/org/repo',
      head: predecessor.commitSha,
      tree: predecessor.treeSha,
      root: path.join(root, 'candidate'),
      generation: 1,
      cycle: 1,
      assertCurrent: () => {},
      onPrepared,
    });
    expect(result.kind).toBe('candidate');
    if (result.kind !== 'candidate') throw new Error('No candidate');
    expect(onPrepared).toHaveBeenCalledWith(await git(remote, ['rev-parse', 'main']));
    expect(await git(source.worktreePath, ['rev-parse', 'HEAD'])).toBe(predecessor.commitSha);
    expect(await git(remote, ['rev-parse', 'feature'])).toBe(predecessor.commitSha);
    expect(await git(result.worktreePath, ['show', 'HEAD:feature.txt'])).toBe('feature');
    expect(await git(result.worktreePath, ['show', 'HEAD:new-main.txt'])).toBe('base advanced');
    await expect(manager.pushBranch(result.worktreePath, 'feature')).rejects.toThrow();
    const receipt = await manager.pushBranch(result.worktreePath, 'feature', {
      force: true,
      expectedRemoteCommitSha: predecessor.commitSha,
    });
    expect(receipt.commitSha).toBe(result.head);
    // Lost acknowledgement: repeated exact publication observes the same source.
    expect(
      (
        await manager.pushBranch(result.worktreePath, 'feature', {
          force: true,
          expectedRemoteCommitSha: predecessor.commitSha,
        })
      ).commitSha,
    ).toBe(result.head);
    expect(await git(source.worktreePath, ['rev-parse', 'HEAD'])).toBe(predecessor.commitSha);
  });

  it('refuses implicit overwrite authority even when a tracking ref exists', async () => {
    const worktree = await createRebasedFeature('implicit-lease');
    await expect(manager.pushBranch(worktree, 'feature', { force: true })).rejects.toMatchObject({
      code: 'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED',
    });
  });

  it('materializes exact fresh remote base and start SHAs despite stale local heads', async () => {
    await manager.create({
      repoUrl: 'https://github.com/org/repo.git',
      branch: 'main',
      baseBranch: 'main',
      sessionId: 'linked-main',
    });
    await git(seed, ['checkout', '-b', 'stack-start']);
    await commitFile(seed, 'start.txt', 'old start\n', 'old start');
    await git(seed, ['push', 'origin', 'stack-start']);
    await manager.create({
      repoUrl: 'https://github.com/org/repo.git',
      branch: 'stack-start',
      baseBranch: 'main',
      startBranch: 'stack-start',
      sessionId: 'linked-start',
    });

    await git(seed, ['checkout', 'main']);
    const freshMainOid = await commitFile(seed, 'fresh.txt', 'fresh\n', 'fresh main');
    await git(seed, ['push', 'origin', 'main']);
    await git(seed, ['checkout', 'stack-start']);
    const freshStartOid = await commitFile(seed, 'start.txt', 'fresh start\n', 'fresh start');
    await git(seed, ['push', 'origin', 'stack-start']);

    const mainResult = await manager.create({
      repoUrl: 'https://github.com/org/repo.git',
      branch: 'fresh-main-pod',
      baseBranch: 'main',
      sessionId: 'fresh-main-pod',
    });
    expect(mainResult.startCommitSha).toBe(freshMainOid);
    expect(await git(mainResult.worktreePath, ['rev-parse', 'HEAD'])).toBe(freshMainOid);
    expect(await git(mainResult.worktreePath, ['rev-parse', 'refs/heads/main'])).not.toBe(
      freshMainOid,
    );

    const startResult = await manager.create({
      repoUrl: 'https://github.com/org/repo.git',
      branch: 'fresh-start-pod',
      baseBranch: 'main',
      startBranch: 'stack-start',
      sessionId: 'fresh-start-pod',
    });
    expect(startResult.startCommitSha).toBe(freshStartOid);
    expect(await git(startResult.worktreePath, ['rev-parse', 'HEAD'])).toBe(freshStartOid);
    expect(await git(startResult.worktreePath, ['rev-parse', 'refs/remotes/origin/main'])).toBe(
      freshMainOid,
    );
    expect(await git(startResult.worktreePath, ['rev-parse', 'refs/heads/stack-start'])).not.toBe(
      freshStartOid,
    );
  }, 30_000);
});
