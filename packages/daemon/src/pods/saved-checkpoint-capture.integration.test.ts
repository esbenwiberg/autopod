import { execFile } from 'node:child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDatabase } from '../db/connection.js';
import { runMigrations } from '../db/migrate.js';
import {
  createMockContainerManager,
  createTestDb,
  insertTestProfile,
  logger,
} from '../test-utils/mock-helpers.js';
import { physicalIdentity } from '../worktrees/allocation-identity.js';
import { LocalWorktreeManager } from '../worktrees/local-worktree-manager.js';
import { checkpointSandboxWorkspace } from '../worktrees/sandbox-workspace-checkpoint.js';
import { prepareSavedCheckpointCheckout } from '../worktrees/saved-checkpoint-checkout.js';
import { createCompletionDecision } from './completion-decision.js';
import { createCompletionSource } from './completion-source.js';
import { createPodRepository } from './pod-repository.js';
import { captureSandboxCheckpointAuthority } from './sandbox-checkpoint-policy.js';
import {
  createSavedCheckpointCaptureWitness,
  readSavedCheckpointCapture,
} from './saved-checkpoint-capture.js';
import { captureValidationMutationGuard } from './validation-recovery-policy.js';
import {
  type CheckpointTelemetry,
  WorkspaceCheckpointController,
} from './workspace-checkpoint-controller.js';
import { createWorkspaceCheckpointRepository } from './workspace-checkpoint-repository.js';

const exec = promisify(execFile);
const podId = 'checkpoint-fixture';
const allocationId = 'fixture-sandbox';
const launchDigest = 'f'.repeat(64);
const branch = 'feature';
const roots: string[] = [];
const databases: Database.Database[] = [];
const migrations = path.join(__dirname, '../db/migrations');
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Expected fixture evidence');
  return value;
}
const git = async (cwd: string, ...args: string[]) =>
  (
    await exec(
      'git',
      [
        '-c',
        'user.name=Capture fixture',
        '-c',
        'user.email=capture@example.test',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {
        cwd,
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      },
    )
  ).stdout.trim();
const count = (
  db: Database.Database,
  table:
    | 'saved_checkpoint_captures'
    | 'workspace_checkpoints'
    | 'validation_dispatches'
    | 'validations',
) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();

afterEach(async () => {
  for (const db of databases.splice(0)) if (db.open) db.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(options: { legacy?: boolean; dirty?: boolean } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'saved-checkpoint-fixture-')));
  roots.push(root);
  const dbPath = path.join(root, 'fixture.db');
  function open() {
    const db = createDatabase(dbPath, logger, { fileMustExist: true });
    databases.push(db);
    return db;
  }
  if (!options.legacy) {
    const template = createTestDb();
    try {
      await template.backup(dbPath);
    } finally {
      template.close();
    }
  } else {
    const prior = path.join(root, 'prior-migrations');
    await mkdir(prior);
    const files = await readdir(migrations);
    const captureMigration = present(
      files.find((f) => f.endsWith('_saved_checkpoint_captures.sql')),
    );
    for (const file of files)
      if (
        file.endsWith('.sql') &&
        Number.parseInt(file, 10) < Number.parseInt(captureMigration, 10)
      )
        await copyFile(path.join(migrations, file), path.join(prior, file));
    const priorDb = createDatabase(dbPath, logger);
    try {
      runMigrations(priorDb, prior, logger);
    } finally {
      priorDb.close();
    }
  }
  const db = open();
  const guest = path.join(root, 'guest');
  const store = path.join(root, 'store.git');
  const host = path.join(root, 'original');
  await git(root, 'init', '--initial-branch=feature', guest);
  await writeFile(path.join(guest, 'source.txt'), 'base\n');
  await writeFile(path.join(guest, '.gitignore'), 'ignored-report\n');
  await git(guest, 'add', '.');
  await git(guest, 'commit', '-m', 'base');
  const base = await git(guest, 'rev-parse', 'HEAD');
  await git(guest, 'switch', '-c', 'unrelated');
  await git(guest, 'commit', '--allow-empty', '-m', 'unrelated');
  const unrelated = await git(guest, 'rev-parse', 'HEAD');
  await git(guest, 'switch', branch);
  await git(root, 'clone', '--bare', '--no-local', guest, store);
  await git(store, 'worktree', 'add', '--', host, branch);
  await writeFile(path.join(host, 'ignored-report'), 'keep original evidence\n');
  await writeFile(path.join(guest, 'source.txt'), 'selected\n');
  await git(guest, 'commit', '-am', 'selected source');
  const head = await git(guest, 'rev-parse', 'HEAD');
  const tree = await git(guest, 'rev-parse', 'HEAD^{tree}');
  if (options.dirty) {
    await writeFile(path.join(guest, 'source.txt'), 'synthetic snapshot\n');
    await git(guest, 'commit', '-am', 'simulate staged snapshot of dirty guest');
  }
  const snapshotCommit = await git(guest, 'rev-parse', 'HEAD');
  const snapshotTree = await git(guest, 'rev-parse', 'HEAD^{tree}');
  const guestRef = `refs/autopod-checkpoints/${podId}`;
  await git(guest, 'update-ref', guestRef, snapshotCommit);
  const guestBundle = path.join(root, 'guest.bundle');
  await git(guest, 'bundle', 'create', guestBundle, guestRef);

  insertTestProfile(db);
  const pods = createPodRepository(db);
  pods.insert({
    id: podId,
    profileName: 'test-profile',
    task: 'fixture',
    status: 'running',
    branch,
    model: 'fixture',
    runtime: 'codex',
    executionTarget: 'sandbox',
    userId: 'owner',
    maxValidationAttempts: 1,
    skipValidation: false,
    outputMode: 'pr',
  });
  pods.update(podId, { containerId: allocationId, worktreePath: host, startCommitSha: base });
  db.prepare('UPDATE pods SET launch_config_digest=? WHERE id=?').run(launchDigest, podId);
  const cm = createMockContainerManager();
  // Transport stub supplies a real Git bundle, never executes a guest command.
  cm.execInContainer = vi.fn(async (id, argv) => {
    expect(id).toBe(allocationId);
    expect(argv.slice(0, 2)).toEqual(['sh', '-ceu']);
    expect(argv[2]).toContain(`git bundle create /tmp/.autopod-checkpoint-${podId}-`);
    return { stdout: '', stderr: '', exitCode: 0 };
  });
  cm.readFile = vi.fn(async (id, remote) => {
    expect(id).toBe(allocationId);
    expect(remote).toMatch(/\.bundle\.meta$/);
    return [head, tree, snapshotCommit, snapshotTree].join('\n');
  });
  cm.readFileBinary = vi.fn(async (id, remote) => {
    expect(id).toBe(allocationId);
    expect(remote).toMatch(/\.bundle$/);
    return readFile(guestBundle);
  });
  let scope = 'sandbox-fixture-scope';
  const capture = createSavedCheckpointCaptureWitness(
    db,
    (id) => pods.getOrThrow(id),
    () => scope,
  );
  const records = createWorkspaceCheckpointRepository(db);
  const observed = { head, tree, dirty: options.dirty ?? false };
  if (options.legacy) {
    // Record the old projection against the old schema. The modern pod and
    // completion readers require the fully upgraded schema.
    const noWitness = new WorkspaceCheckpointController({
      records,
      captureAuthority: () => () => {},
      observe: async () => observed,
      checkpoint: (id, _reason, sequence, assertCurrent) =>
        checkpointSandboxWorkspace({
          containerManager: cm,
          containerId: allocationId,
          podId: id,
          worktreePath: host,
          sequence,
          assertCurrent,
        }),
    });
    expect((await noWitness.request(podId, 'completion')).checkpointed).toBe(true);
    await records.save({ ...present(await records.latest(podId)), verifiedAt: null });
    runMigrations(db, migrations, logger);
  }
  const pod = () => pods.getOrThrow(podId);
  const completion = present(pods.completionJournal);
  const tasks = present(pods.taskExecutions);
  completion.begin(pod());
  const runId = tasks.beginRun(podId, 1, 1, {
    runtime: 'codex',
    model: 'fixture',
    providerAccountId: null,
    resource: { executionTarget: 'sandbox', containerId: allocationId },
  });
  const membership = tasks.snapshot(podId);
  const controller = (options?: {
    driftAfterCheckpoint?(): void;
    driftAtSave?(): void;
    emit?: (event: CheckpointTelemetry) => void;
  }) =>
    new WorkspaceCheckpointController({
      emit: options?.emit,
      captureAuthority: () =>
        captureSandboxCheckpointAuthority(pod(), captureValidationMutationGuard(pods, pod())),
      captureSavedCheckpoint: capture,
      records: {
        ...records,
        async save(record, captured, onReceiptWriteRejected) {
          if (captured) options?.driftAtSave?.();
          await records.save(record, captured, onReceiptWriteRejected);
        },
      },
      observe: async () => observed,
      checkpoint: async (id, _reason, sequence, assertCurrent) => {
        const result = await checkpointSandboxWorkspace({
          containerManager: cm,
          containerId: allocationId,
          podId: id,
          worktreePath: host,
          unpublishedSourceBase: base,
          sequence,
          assertCurrent,
        });
        options?.driftAfterCheckpoint?.();
        return result;
      },
    });
  return {
    db,
    open,
    completion,
    pods,
    pod,
    root,
    host,
    store,
    head,
    tree,
    base,
    unrelated,
    runId,
    membership,
    cm,
    observed,
    records,
    capture,
    controller,
    moveScope: () => {
      scope = 'changed-sandbox-scope';
    },
  };
}

describe('prospective saved checkpoint capture (not checks admission)', () => {
  it('records an exact new capture across reopen and materializes only its quarantined history', async () => {
    const f = await fixture();
    const decision = await f.controller().request(podId, 'completion');
    expect(decision.checkpointed).toBe(true);
    f.db.close();
    const db = f.open();
    const capture = present(readSavedCheckpointCapture(db, podId, 1));
    expect(capture).toEqual({
      version: 1,
      taskId: f.membership.taskId,
      executionId: f.membership.executionId,
      generation: 1,
      cycle: 1,
      runId: f.runId,
      branch,
      launchDigest,
      allocationId,
      resourceScope: 'sandbox-fixture-scope',
      podId,
      sequence: 1,
      head: f.head,
      tree: f.tree,
      base: f.base,
      objectStore: f.store,
      recoveryObjectStore: await physicalIdentity(f.store, 'directory'),
      ref: `refs/autopod-quarantine/${podId}/1-committed`,
      recordedAt: expect.any(String),
    });
    expect(readSavedCheckpointCapture(db, 'other-pod', 1)).toBeNull();
    const providerCalls = vi.mocked(f.cm.execInContainer).mock.calls.length;
    const root = path.join(f.root, 'independent');
    const prepared = await prepareSavedCheckpointCheckout({
      source: capture,
      root,
      assertCurrent() {},
    });
    expect(prepared).toMatchObject({
      head: f.head,
      tree: f.tree,
      bundleHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await git(prepared.worktree, 'for-each-ref', '--format=%(refname)')).toBe(
      `refs/heads/${branch}`,
    );
    expect(await git(prepared.worktree, 'remote')).toBe('');
    expect(await git(prepared.worktree, 'rev-parse', 'HEAD^')).toBe(f.base);
    await expect(git(prepared.worktree, 'cat-file', '-t', f.unrelated)).rejects.toThrow();
    await expect(
      readFile(path.join(prepared.bare, 'objects/info/alternates')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(path.join(prepared.worktree, 'ignored-report'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile(path.join(f.host, 'ignored-report'), 'utf8')).toBe(
      'keep original evidence\n',
    );
    expect(await git(f.host, 'rev-parse', 'HEAD')).toBe(f.head);
    await mkdir(path.join(prepared.worktree, '.autopod/evidence'), { recursive: true });
    await writeFile(path.join(prepared.worktree, '.autopod/evidence/check.txt'), 'new report');
    expect(await git(prepared.worktree, 'status', '--porcelain')).toBe('');
    expect(await git(f.host, 'status', '--porcelain')).toBe('');
    expect(vi.mocked(f.cm.execInContainer)).toHaveBeenCalledTimes(providerCalls);
    expect(count(db, 'validation_dispatches')).toEqual({ n: 0 });
    expect(count(db, 'validations')).toEqual({ n: 0 });
    await expect(
      prepareSavedCheckpointCheckout({ source: capture, root, assertCurrent() {} }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('never promotes an old checkpoint projection, including reconciliation on upgrade', async () => {
    const f = await fixture({ legacy: true });
    await new WorkspaceCheckpointController({
      records: f.records,
      captureAuthority: () => () => {},
      observe: async () => f.observed,
      checkpoint: async () => {
        throw new Error('must not capture again');
      },
      materializeImported: async (record) => record.result,
      captureSavedCheckpoint: f.capture,
    }).reconcileIncomplete();
    expect(await f.records.latestVerified(podId)).toMatchObject({ sequence: 1 });
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toBeNull();
    const legacy = present(await f.records.latestVerified(podId));
    const captured = present(await present(f.capture(podId, () => {}))(legacy.result));
    await expect(f.records.save(legacy, captured)).rejects.toThrow('UNIQUE constraint');
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toBeNull();
  });

  it('rejects same-key replay and replacement while projection updates remain independent', async () => {
    const f = await fixture();
    expect((await f.controller().request(podId, 'completion')).checkpointed).toBe(true);
    const original = present(readSavedCheckpointCapture(f.db, podId, 1));
    const projection = present(await f.records.latestVerified(podId));
    const captured = present(await present(f.capture(podId, () => {}))(projection.result));
    await expect(f.records.save(projection, captured)).rejects.toThrow('UNIQUE constraint');
    await f.records.save({ ...projection, verifiedAt: null, attempts: 9 }); // legacy writer path
    expect(await f.records.latest(podId)).toMatchObject({ verifiedAt: null, attempts: 9 });
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toEqual(original);
    const conflict = JSON.stringify({ ...original, cycle: 99 });
    const key = [podId, 1] as const;
    expect(() =>
      f.db
        .prepare('INSERT OR REPLACE INTO saved_checkpoint_captures VALUES (?,?,?)')
        .run(...key, conflict),
    ).toThrow('already exists');
    expect(() =>
      f.db
        .prepare('UPDATE saved_checkpoint_captures SET evidence=? WHERE pod_id=? AND sequence=?')
        .run(conflict, ...key),
    ).toThrow('immutable');
    expect(() =>
      f.db
        .prepare('DELETE FROM saved_checkpoint_captures WHERE pod_id=? AND sequence=?')
        .run(...key),
    ).toThrow('immutable');
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toEqual(original);
  });

  it('rejects a receipt-only conflict without inserting or replacing either row', async () => {
    const f = await fixture();
    await f.controller().request(podId, 'completion');
    const original = present(readSavedCheckpointCapture(f.db, podId, 1));
    const projection = present(await f.records.latestVerified(podId));
    const captured = present(await present(f.capture(podId, () => {}))(projection.result));
    // Simulate an older projection writer removing only its independently mutable row.
    f.db.prepare('DELETE FROM workspace_checkpoints WHERE pod_id=? AND sequence=?').run(podId, 1);
    const fallback = vi.fn();
    await expect(f.records.save(projection, captured, fallback)).rejects.toThrow('already exists');
    expect(fallback).not.toHaveBeenCalled();
    expect(await f.records.latest(podId)).toBeNull();
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toEqual(original);
  });

  it('keeps ordinary completion running if only the receipt insert is rejected, with no receipt after reopen', async () => {
    const f = await fixture();
    f.db.exec(`CREATE TEMP TRIGGER simulate_capture_failure BEFORE INSERT ON saved_checkpoint_captures
      BEGIN SELECT RAISE(ABORT,'capture write failed'); END;`);
    const emit = vi.fn<(event: CheckpointTelemetry) => void>();
    const controller = f.controller({ emit });
    const unexpected = () => {
      throw new Error('Unexpected non-checkpoint completion path');
    };
    const completionSource = createCompletionSource({
      podRepo: f.pods,
      logger,
      worktreeManager: new LocalWorktreeManager({ logger, cacheDir: f.root, worktreeDir: f.root }),
      checkpointSandboxWorkspaceForPod: async () =>
        present((await controller.request(podId, 'completion')).result),
      syncSandboxSeriesHandover: async () => {},
      getContainerManager: unexpected,
      syncWorkspaceBack: unexpected,
      tryRecoverAfterWorkspaceSyncFailure: unexpected,
      recoverWorktreeFromContainer: unexpected,
      parkOnWorktreeSyncFailure: unexpected,
      handleDeletionGuardError: unexpected,
      transition: unexpected,
      executionForPod: unexpected,
      emitActivityStatus: () => {},
    });
    const completion = await completionSource.prepareSourceForCompletion(f.pod());
    expect(completion).toMatchObject({
      sandboxCanonicalOutcome: 'changed',
      sandboxHostProof: { head: f.head, tree: f.tree },
    });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ podId, phase: 'complete', savedCapture: 'receipt-write-rejected' }),
    );
    expect(JSON.stringify(emit.mock.calls)).not.toContain('capture write failed');
    const triggerValidation = vi.fn(async (_id: string) => {});
    const decisions = createCompletionDecision({
      podRepo: f.pods,
      logger,
      executionForPod: () =>
        ({ defaultBranch: 'main' }) as ReturnType<
          Parameters<typeof createCompletionDecision>[0]['executionForPod']
        >,
      isPodValidationDisabled: () => false,
      getPodValidationSuite: () => 'full',
      reworkInProgressPrefix: 'fixture',
      cleanupContainer: unexpected,
      transition: unexpected,
      emitPodCompletedEvent: unexpected,
      maybeTriggerDependents: unexpected,
      emitActivityStatus: () => {},
    });
    await decisions.applyCompletionDecision(f.pod(), present(completion), triggerValidation);
    expect(triggerValidation).toHaveBeenCalledExactlyOnceWith(podId);
    expect(vi.mocked(f.cm.execInContainer)).toHaveBeenCalledTimes(1);
    f.db.close();
    const db = f.open();
    expect(count(db, 'workspace_checkpoints')).toEqual({ n: 1 });
    const records = createWorkspaceCheckpointRepository(db);
    const projection = present(await records.latestVerified(podId));
    expect(projection).toMatchObject({ sequence: 1, result: { snapshotCommit: f.head } });
    expect(readSavedCheckpointCapture(db, podId, 1)).toBeNull();
    const witness = createSavedCheckpointCaptureWitness(
      db,
      (id) => createPodRepository(db).getOrThrow(id),
      () => 'sandbox-fixture-scope',
    );
    const captured = present(await present(witness(podId, () => {}))(projection.result));
    await expect(records.save(projection, captured)).rejects.toThrow('UNIQUE constraint');
    expect(readSavedCheckpointCapture(db, podId, 1)).toBeNull();
  });

  it('propagates ordinary projection failure, without trying a fallback', async () => {
    const f = await fixture();
    const projectionRejected = vi.fn(() => 'rejected');
    f.db.function('note_projection_rejection', projectionRejected);
    f.db.exec(`CREATE TEMP TRIGGER simulate_projection_failure BEFORE INSERT ON workspace_checkpoints
      BEGIN SELECT note_projection_rejection(); SELECT RAISE(ABORT,'projection write failed'); END;`);
    await expect(f.controller().request(podId, 'completion')).rejects.toThrow(
      'projection write failed',
    );
    expect(projectionRejected).toHaveBeenCalledTimes(1);
    expect(count(f.db, 'workspace_checkpoints')).toEqual({ n: 0 });
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toBeNull();
  });

  it('rechecks authority after a receipt rejection instead of saving a stale projection', async () => {
    const f = await fixture();
    f.db.function('drift_capture_scope', () => {
      f.moveScope();
      return 1;
    });
    f.db.exec(`CREATE TEMP TRIGGER simulate_capture_drift BEFORE INSERT ON saved_checkpoint_captures
      BEGIN SELECT drift_capture_scope(); SELECT RAISE(ABORT,'capture write failed'); END;`);
    await expect(f.controller().request(podId, 'completion')).rejects.toMatchObject({
      code: 'STALE_CHECKPOINT_SOURCE',
    });
    expect(count(f.db, 'workspace_checkpoints')).toEqual({ n: 0 });
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toBeNull();
  });

  it('cannot attach a capture to a different completion cycle while the transport was in flight', async () => {
    const f = await fixture();
    const result = await f
      .controller({ driftAfterCheckpoint: () => f.completion.begin(f.pod()) })
      .request(podId, 'completion');
    expect(result.checkpointed).toBe(true); // ordinary projection is not a producer receipt
    expect(f.pod().finalization?.cycle).toBe(2);
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toBeNull();
  });

  it('rechecks resource scope at the SQLite write boundary', async () => {
    const f = await fixture();
    expect(
      (await f.controller({ driftAtSave: f.moveScope }).request(podId, 'completion')).checkpointed,
    ).toBe(true);
    expect(await f.records.latestVerified(podId)).toMatchObject({ sequence: 1 });
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toBeNull();
  });

  it('does not convert a verified dirty snapshot into a committed-source receipt', async () => {
    const f = await fixture({ dirty: true });
    expect((await f.controller().request(podId, 'completion')).checkpointed).toBe(true);
    expect(readSavedCheckpointCapture(f.db, podId, 1)).toBeNull();
  });

  it('refuses mismatched tree, base, or moved quarantine ref before starting a checkout', async () => {
    const f = await fixture();
    await f.controller().request(podId, 'completion');
    const capture = present(readSavedCheckpointCapture(f.db, podId, 1));
    const root = path.join(f.root, 'candidate');
    const prepare = (source = capture) =>
      prepareSavedCheckpointCheckout({ source, root, assertCurrent() {} });
    await expect(prepare({ ...capture, tree: 'f'.repeat(40) })).rejects.toThrow('differ');
    await expect(prepare({ ...capture, base: f.unrelated })).rejects.toMatchObject({ code: 1 });
    await git(f.store, 'update-ref', capture.ref, f.base, f.head);
    await expect(prepare()).rejects.toThrow('differ');
    await expect(readFile(path.join(root, 'source.bundle'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
