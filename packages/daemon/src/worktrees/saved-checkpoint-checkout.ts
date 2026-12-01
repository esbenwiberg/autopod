import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { AutopodError } from '@autopod/shared';
import { IGNORED_GRAFT_FILE_ENV } from './graft-file-isolation.js';
import { inspectAdoptionGit, safeAdoptionGit } from './source-adoption-git.js';

export interface SavedCheckpointObjects {
  podId: string;
  sequence: number;
  /** Daemon-side locator, not evidence that the old physical checkout is owned. */
  objectStore: string;
  ref: string;
  head: string;
  tree: string;
  base: string;
  branch: string;
}

const exec = promisify(execFile);
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
function fail(reason: string): never {
  throw new AutopodError(reason, 'SAVED_CHECKPOINT_SOURCE_UNVERIFIED', 409);
}
function gitAt(cwd: string, assertCurrent: () => void, timeout = 120_000) {
  return safeAdoptionGit(async (args) => {
    assertCurrent();
    const result = await exec('git', args, {
      cwd,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
        ),
        GIT_ALLOW_PROTOCOL: 'file',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...IGNORED_GRAFT_FILE_ENV,
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    assertCurrent();
    return result;
  });
}

/** Verify only local Git object identity; no original worktree or sandbox is opened. */
export async function verifySavedCheckpointObjects(
  source: SavedCheckpointObjects,
  assertCurrent: () => void,
): Promise<void> {
  if (
    !/^[a-zA-Z0-9_-]+$/.test(source.podId) ||
    !Number.isSafeInteger(source.sequence) ||
    source.sequence < 1 ||
    source.ref !== `refs/autopod-quarantine/${source.podId}/${source.sequence}-committed` ||
    !path.isAbsolute(source.objectStore) ||
    ![source.head, source.tree, source.base].every(
      (id) => oid.test(id) && id.length === source.head.length,
    )
  )
    fail('Exact quarantined commit, tree and admitted base are required');
  assertCurrent();
  if ((await lstat(source.objectStore)).isSymbolicLink())
    fail('Checkpoint object store is a symlink');
  const real = await realpath(source.objectStore);
  const git = gitAt(real, assertCurrent, 15_000);
  await git(['check-ref-format', `refs/heads/${source.branch}`]);
  if (
    (await git(['rev-parse', '--is-bare-repository', '--absolute-git-dir'])).stdout.trim() !==
      `true\n${real}` ||
    (
      await git([
        'for-each-ref',
        '--format=%(refname) %(objectname) %(objecttype) %(symref)',
        source.ref,
      ])
    ).stdout !== `${source.ref} ${source.head} commit \n` ||
    (await git(['rev-parse', `${source.head}^{tree}`])).stdout.trim() !== source.tree ||
    (await git(['cat-file', '-t', source.base])).stdout.trim() !== 'commit'
  )
    fail('Checkpoint ref or Git objects differ from the selected identity');
  await git(['merge-base', '--is-ancestor', source.base, source.head]);
  if ((await realpath(source.objectStore)) !== real) fail('Checkpoint object store moved');
  assertCurrent();
}

const contains = (parent: string, child: string) => {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
};

/**
 * Materialize only the selected Git history, not host files, config, or other refs.
 * Callers must supply an already fenced daemon-owned root outside original resources.
 * This function has no selection, admission, validation or delivery authority.
 */
export async function prepareSavedCheckpointCheckout(options: {
  source: SavedCheckpointObjects;
  root: string;
  assertCurrent(): void;
}) {
  const { assertCurrent } = options;
  const source = { ...options.source };
  const { branch } = source;
  await verifySavedCheckpointObjects(source, assertCurrent);
  const store = await realpath(source.objectStore);
  const root = path.resolve(options.root);
  const parent = await realpath(path.dirname(root));
  const privateRoot = path.join(parent, path.basename(root));
  if (contains(store, privateRoot) || contains(privateRoot, store))
    fail('Checkout and checkpoint object store must be disjoint');
  const branchRef = `refs/heads/${branch}`;
  assertCurrent();
  // Exclusive path: preserve any interrupted preparation and never replay into it.
  await mkdir(privateRoot, { mode: 0o700 });
  if ((await realpath(root)) !== privateRoot) fail('Checkout namespace moved');
  const bundle = path.join(privateRoot, 'source.bundle');
  const sourceGit = gitAt(store, assertCurrent);
  await sourceGit(['bundle', 'create', bundle, source.ref]);
  if ((await stat(bundle)).size > 1_073_741_824) fail('Checkpoint Git bundle exceeds 1 GiB');
  if (
    (await sourceGit(['bundle', 'list-heads', bundle])).stdout.trim() !==
    `${source.head} ${source.ref}`
  )
    fail('Checkpoint ref changed during export');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(bundle)) hash.update(chunk);
  const bare = path.join(privateRoot, 'repository.git');
  await gitAt(
    privateRoot,
    assertCurrent,
  )([
    'init',
    '--bare',
    '--template=',
    `--object-format=${source.head.length === 64 ? 'sha256' : 'sha1'}`,
    bare,
  ]);
  const privateGit = gitAt(bare, assertCurrent);
  await privateGit(['bundle', 'verify', bundle]);
  await privateGit([
    'fetch',
    '--no-tags',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    '--',
    bundle,
    `${source.ref}:${branchRef}`,
  ]);
  if (/^160000 /m.test((await privateGit(['ls-tree', '-r', source.head])).stdout))
    fail('Submodule source needs separate dependency custody');
  await privateGit(['merge-base', '--is-ancestor', source.base, source.head]);
  const worktree = path.join(privateRoot, 'worktree');
  await privateGit(['worktree', 'add', '--', worktree, branch]);
  // Ignore only standard generated validation outputs in the new Git store.
  // Tracked changes in these directories still fail the normal clean-source check.
  await mkdir(path.join(bare, 'info'), { recursive: true });
  assertCurrent();
  await writeFile(
    path.join(bare, 'info', 'exclude'),
    '/.autopod/evidence/\n/.autopod/screenshots/\n',
    { flag: 'wx' },
  );
  const checked = await inspectAdoptionGit(gitAt(worktree, assertCurrent), branch);
  if (checked.head !== source.head || checked.tree !== source.tree)
    fail('Materialized checkout differs from the selected commit/tree');
  await verifySavedCheckpointObjects(source, assertCurrent);
  if ((await realpath(root)) !== privateRoot) fail('Checkout namespace moved');
  assertCurrent();
  return { bare, worktree, bundle, bundleHash: hash.digest('hex'), ...checked };
}
