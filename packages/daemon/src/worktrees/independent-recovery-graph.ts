import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import type { WorktreeResult } from '../interfaces/worktree-manager.js';
import { physicalIdentity } from './allocation-identity.js';
import {
  isolatedRecoveryGitEnv,
  isolatedRecoveryGitPrefix,
  openRecoveryStore,
  RECOVERY_BYTES,
  type RecoverySource,
  readRecoverableTree,
  recoveryHash,
} from './recoverable-tree.js';

export interface RecoveryPin {
  head: string;
  tree: string;
  base: string;
}
export interface RecoveryDestination {
  repository: string;
  branch: string;
  baseBranch: string;
}

const MAX_OBJECTS = 8192;
const MAX_INFLATED = 32 * 1024 * 1024;
const sha = /^[a-f0-9]{40}$/;
const refuse = () =>
  new Error('Exact Git graph unavailable or exceeds the supported graph bounds.');
const common = [
  '-c',
  'pack.threads=1',
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.protectHFS=true',
  '-c',
  'core.protectNTFS=true',
];
function git(cwd: string, args: string[], until: number, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ms = until - Date.now();
    if (ms <= 0) return reject(refuse());
    const proc = spawn('git', [...isolatedRecoveryGitPrefix, ...common, ...args], {
      cwd,
      env: isolatedRecoveryGitEnv,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let count = 0;
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => proc.kill('SIGKILL'), ms);
    proc.stdout.on('data', (chunk: Buffer) => {
      count += chunk.length;
      if (count > RECOVERY_BYTES) proc.kill('SIGKILL');
      else chunks.push(chunk);
    });
    proc.stdin.on('error', () => proc.kill('SIGKILL'));
    proc.on('error', () => {
      clearTimeout(timer);
      reject(refuse());
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || count > RECOVERY_BYTES) reject(refuse());
      else resolve(Buffer.concat(chunks));
    });
    proc.stdin.end(input);
  });
}

async function privateDir(root: string) {
  const stat = await lstat(root);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    (await realpath(root)) !== root
  )
    throw refuse();
  if ((await readdir(root)).length >= 16) throw refuse();
  return mkdtemp(path.join(root, 'independent-'));
}

function parseInventory(data: Buffer) {
  const lines = data.toString('ascii').trim().split('\n');
  if (lines.length > MAX_OBJECTS) throw refuse();
  const ids = new Set<string>();
  let total = 0;
  for (const line of lines) {
    const row = /^([a-f0-9]{40}) (commit|tree|blob) (\d+)$/.exec(line);
    if (!row?.[1] || !row[3] || ids.has(row[1])) throw refuse();
    ids.add(row[1]);
    total += Number(row[3]);
    if (total > MAX_INFLATED) throw refuse();
  }
  return ids;
}

/** Only the reviewed head's complete reachable closure. No old refs, shallow boundary or thin packs. */
export async function sealRecoveryGraph(
  source: RecoverySource,
  roots: readonly string[],
  until: number,
) {
  if (![source.head, source.tree, source.base].every((id) => sha.test(id))) throw refuse();
  const read = await openRecoveryStore(source.physical, roots, until);
  const objectList = await read(['rev-list', '--objects', '--no-object-names', source.head]);
  const ids = objectList.toString('ascii').trim().split('\n');
  if (ids.length > MAX_OBJECTS || ids.some((id) => !sha.test(id))) throw refuse();
  const objects = parseInventory(
    await git(source.physical.path, ['cat-file', '--batch-check'], until, objectList),
  );
  if (objects.size !== ids.length) throw refuse();
  const pack = await git(
    source.physical.path,
    ['pack-objects', '--stdout', '--no-reuse-delta', '--no-reuse-object', '--window=0'],
    until,
    objectList,
  );
  // Recheck the original physical identity, raw ancestry and exact source/ref after packing.
  const snapshot = await readRecoverableTree(source, roots, until);
  return { pack, hash: recoveryHash(pack), snapshot };
}

/** Reverify every admitted byte in a *new* daemon-private DB; never resolve a remote as fallback. */
export async function reconstructRecoveryGraph(
  root: string,
  pin: RecoveryPin,
  pack: Buffer,
  hash: string,
  until: number,
  destination?: RecoveryDestination,
): Promise<{ worktree: WorktreeResult; cleanup(): Promise<void> }> {
  if (
    ![pin.head, pin.tree, pin.base].every((id) => sha.test(id)) ||
    pack.length > RECOVERY_BYTES ||
    pack.length < 32 ||
    recoveryHash(pack) !== hash ||
    pack.readUInt32BE(8) > MAX_OBJECTS ||
    (destination && !/^autopod\/recovery-[a-f0-9-]{36}$/.test(destination.branch))
  )
    throw refuse();
  const parent = await privateDir(root);
  const cleanup = () => rm(parent, { recursive: true, force: true });
  try {
    const bare = path.join(parent, 'repository.git');
    const checkout = path.join(parent, 'checkout');
    await mkdir(bare, { mode: 0o700 });
    const run = (args: string[], input?: Buffer) => git(bare, args, until, input);
    await run(['init', '--bare', '--template=', '--object-format=sha1']);
    await run(['index-pack', '--stdin', '--strict', `--max-input-size=${RECOVERY_BYTES}`], pack);
    const objects = parseInventory(await run(['cat-file', '--batch-all-objects', '--batch-check']));
    await run(['update-ref', 'refs/heads/verified', pin.head]);
    await run(['symbolic-ref', 'HEAD', 'refs/heads/verified']);
    const reach = (await run(['rev-list', '--objects', '--no-object-names', pin.head]))
      .toString()
      .trim()
      .split('\n');
    if (reach.length !== objects.size || reach.some((id) => !objects.has(id))) throw refuse();
    await run(['fsck', '--full', '--strict', '--no-reflogs']);
    const physical = await physicalIdentity(bare, 'directory');
    const exact = await readRecoverableTree({ ...pin, physical, ancestors: [] }, [root], until);

    if (destination) {
      await run(['check-ref-format', `refs/remotes/origin/${destination.baseBranch}`]);
      await run(['update-ref', `refs/remotes/origin/${destination.baseBranch}`, pin.base]);
      await run(['config', 'remote.origin.url', destination.repository]);
      await run(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    }
    const branch = destination?.branch ?? 'recovery-preview';
    await run(['worktree', 'add', '-b', branch, checkout, pin.head]);
    if (
      (await git(checkout, ['rev-parse', 'HEAD', 'HEAD^{tree}'], until)).toString() !==
      `${pin.head}\n${pin.tree}\n`
    )
      throw refuse();
    for (const file of exact.files) {
      if (Date.now() >= until) throw refuse();
      const p = path.join(checkout, file.path);
      const stat = await lstat(p);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size !== file.bytes.length ||
        !!(stat.mode & 0o100) !== (file.mode === '100755') ||
        !file.bytes.equals(await readFile(p))
      )
        throw refuse();
    }
    return {
      worktree: { worktreePath: checkout, bareRepoPath: bare, startCommitSha: pin.head },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
