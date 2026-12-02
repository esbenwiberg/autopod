import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PhysicalIdentity } from '../pods/retained-allocation-inventory.js';
import { physicalIdentity, samePhysical } from './allocation-identity.js';

// v1 is deliberately small. A bound exceeded is not an empty or partially recovered tree.
export const RECOVERY_BYTES = 8 * 1024 * 1024;
export const RECOVERY_FILE_BYTES = 2 * 1024 * 1024;
export const RECOVERY_FILES = 2_000;
export const recoveryHash = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');
export const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const exec = promisify(execFile);
const refuse = () => new Error('Unsupported or unverifiable saved Git source');
export const isolatedRecoveryGitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: '',
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
};
export const isolatedRecoveryGitPrefix = [
  '--no-replace-objects',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
];
const uid = process.getuid?.();
const isInside = (root: string, store: string) => {
  const relative = path.relative(root, store);
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    !relative.startsWith('../') &&
    relative !== '..'
  );
};

export function assertInertPaths(paths: string[]) {
  const prefixes = new Map<string, { spelling: string; leaf: boolean }>();
  for (const name of paths) {
    const parts = name.split('/');
    if (name.length > 240 || parts.length > 16) throw refuse();
    let full = '';
    for (const [i, part] of parts.entries()) {
      if (
        !/^[\w. +@(),=-]{1,120}$/.test(part) ||
        part.endsWith('.') ||
        part.endsWith(' ') ||
        /^(?: |\.git$|\.gitmodules$|\.env(?:$|\.)|\.autopod$|\.ssh$|\.aws$|\.npmrc$|\.netrc$|\.DS_Store$)/i.test(
          part,
        ) ||
        /\.(?:pem|pfx|p12|key|mobileprovision)$/i.test(part)
      )
        throw refuse();
      full += `${i ? '/' : ''}${part}`;
      const leaf = i === parts.length - 1;
      const key = full.toLowerCase();
      const prior = prefixes.get(key);
      if (prior && (prior.spelling !== full || prior.leaf || leaf)) throw refuse();
      prefixes.set(key, { spelling: full, leaf });
    }
  }
}

export function gitObjectHash(type: 'blob' | 'tree' | 'commit', bytes: Buffer, width: number) {
  return createHash(width === 64 ? 'sha256' : 'sha1')
    .update(`${type} ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
}

interface TreeFile {
  path: string;
  mode: '100644' | '100755';
  oid: string;
}
interface Directory {
  dirs: Map<string, Directory>;
  files: Map<string, TreeFile>;
}
const directory = (): Directory => ({ dirs: new Map(), files: new Map() });
function derivedTree(files: TreeFile[], width: number): string {
  const root = directory();
  for (const file of files) {
    const parts = file.path.split('/');
    const name = parts.pop();
    if (!name) throw refuse();
    let dir = root;
    for (const part of parts) {
      const child = dir.dirs.get(part) ?? directory();
      dir.dirs.set(part, child);
      dir = child;
    }
    dir.files.set(name, file);
  }
  const nodeHash = (node: Directory): string => {
    const sorted = [
      ...[...node.dirs].map(([name, dir]) => ({
        name,
        mode: '40000',
        oid: nodeHash(dir),
        order: `${name}/`,
      })),
      ...[...node.files].map(([name, f]) => ({ name, mode: f.mode, oid: f.oid, order: name })),
    ].sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
    return gitObjectHash(
      'tree',
      Buffer.concat(
        sorted.flatMap(({ name, mode, oid }) => [
          Buffer.from(`${mode} ${name}\0`),
          Buffer.from(oid, 'hex'),
        ]),
      ),
      width,
    );
  };
  return nodeHash(root);
}

export class RecoveryTreeLimit extends Error {
  constructor(count: number) {
    super(
      `The exact tree has ${count} files; the recovery limit is ${RECOVERY_FILES}. No files were truncated.`,
    );
  }
}

export interface RecoverySource {
  physical: PhysicalIdentity;
  head: string;
  tree: string;
  base: string;
  /** Original prepared head and, for integrated work, the exact pinned base. */
  ancestors: string[];
  ref?: string;
}

export interface RecoveryFile {
  path: string;
  mode: '100644' | '100755';
  bytes: Buffer;
}

type Git = (args: string[]) => Promise<Buffer>;

// Bare stores only. No linked checkout, alternate object database, symlink, hard-linked
// object, graft, promisor, included config, filter or graft can contribute bytes.
export async function openRecoveryStore(
  identity: PhysicalIdentity,
  roots: readonly string[],
  until: number,
) {
  const store = identity.path;
  if (
    store !== identity.realpath ||
    !roots.some((r) => isInside(r, store)) ||
    !samePhysical(identity, await physicalIdentity(store, 'directory'))
  )
    throw refuse();
  let count = 0;
  let storage = 0;
  async function check(loc: string, depth: number, recurse = true): Promise<void> {
    if (++count > 25_000 || depth > 16 || Date.now() >= until) throw refuse();
    const st = await lstat(loc);
    if (st.uid !== uid || st.mode & 0o022 || st.isSymbolicLink()) throw refuse();
    if (!st.isDirectory()) {
      if (!st.isFile() || st.nlink !== 1) throw refuse();
      storage += st.size;
      if (storage > 1024 * 1024 * 1024) throw refuse();
      return;
    }
    if (!recurse) return;
    const entries = await readdir(loc);
    if (entries.length + count > 25_000) throw refuse();
    for (const child of entries) {
      if (/^(?:alternates|http-alternates|grafts|replace)$|\.promisor$|\.lock$/i.test(child))
        throw refuse();
      await check(path.join(loc, child), depth + 1);
    }
  }
  // The trusted configured roots and each parent below them must actually be on
  // the canonical daemon-owned path, not aliases into a checkout.
  const root = roots.find((r) => isInside(r, store));
  if (!root || (await realpath(root)) !== root) throw refuse();
  for (let parent = store; ; parent = path.dirname(parent)) {
    await check(parent, 0, false);
    if (parent === root) break;
  }
  for (const name of ['objects', 'refs', 'info', 'config', 'HEAD', 'packed-refs']) {
    try {
      await check(path.join(store, name), 0);
    } catch (error) {
      if (
        !['packed-refs', 'info'].includes(name) ||
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        (error as NodeJS.ErrnoException).path !== path.join(store, name)
      )
        throw error;
    }
  }
  const top = await readdir(store);
  if (top.some((name) => /^(?:shallow|commondir|config\.worktree|gitdir)$/i.test(name)))
    throw refuse();
  const run = async (args: string[]) => {
    const timeout = Math.min(5_000, until - Date.now());
    if (timeout <= 0) throw refuse();
    return (
      await exec('git', [...isolatedRecoveryGitPrefix, ...args], {
        cwd: store,
        env: isolatedRecoveryGitEnv,
        timeout,
        maxBuffer: RECOVERY_BYTES + 512_000,
        encoding: 'buffer',
      })
    ).stdout;
  };
  const keys = (
    await run([
      'config',
      '--file',
      path.join(store, 'config'),
      '--no-includes',
      '--name-only',
      '--null',
      '--list',
    ])
  )
    .toString()
    .split('\0')
    .filter(Boolean);
  if (
    keys.some(
      (key) =>
        !/^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode)|extensions\.objectformat|remote\.origin\.(?:url|fetch)|branch\.[A-Za-z0-9_./-]+\.(?:remote|merge))$/.test(
          key,
        ),
    )
  )
    throw refuse();
  if (
    (await run(['rev-parse', '--is-bare-repository', '--absolute-git-dir'])).toString().trim() !==
    `true\n${store}`
  )
    throw refuse();
  return run;
}

async function blobs(store: string, files: TreeFile[], until: number): Promise<RecoveryFile[]> {
  if (!files.length) return [];
  const result = await new Promise<Buffer>((resolve, reject) => {
    const timeout = Math.min(until - Date.now(), 8_000);
    if (timeout <= 0) return reject(refuse());
    const proc = spawn('git', [...isolatedRecoveryGitPrefix, 'cat-file', '--batch'], {
      cwd: store,
      env: isolatedRecoveryGitEnv,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeout);
    const buffers: Buffer[] = [];
    let size = 0;
    proc.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > RECOVERY_BYTES + 512_000) proc.kill('SIGKILL');
      else buffers.push(data);
    });
    proc.stdin.on('error', () => proc.kill('SIGKILL'));
    proc.on('error', reject);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || size > RECOVERY_BYTES + 512_000) reject(refuse());
      else resolve(Buffer.concat(buffers));
    });
    proc.stdin.end(`${files.map((f) => f.oid).join('\n')}\n`);
  });
  let start = 0;
  let total = 0;
  const recovered = files.map((file) => {
    const end = result.indexOf(10, start);
    if (end < 0 || end - start > 100) throw refuse();
    const [oid, type, rawSize, extra] = result.toString('ascii', start, end).split(' ');
    const size = Number(rawSize);
    total += size;
    if (
      oid !== file.oid ||
      type !== 'blob' ||
      extra !== undefined ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > RECOVERY_FILE_BYTES ||
      total > RECOVERY_BYTES
    )
      throw refuse();
    const bytes = result.subarray(end + 1, end + 1 + size);
    start = end + 2 + size;
    if (
      bytes.length !== size ||
      result[start - 1] !== 10 ||
      gitObjectHash('blob', bytes, oid.length) !== oid
    )
      throw refuse();
    return { path: file.path, mode: file.mode, bytes };
  });
  if (start !== result.length) throw refuse();
  return recovered;
}

function commitReader(git: Git) {
  const cache = new Map<string, { tree: string; parents: string[] }>();
  return async (id: string) => {
    const prior = cache.get(id);
    if (prior) return prior;
    if (cache.size >= 256) throw refuse();
    const raw = await git(['cat-file', 'commit', id]);
    if (raw.length > 128_000 || gitObjectHash('commit', raw, id.length) !== id) throw refuse();
    const lines = raw.toString('utf8').split('\n\n', 1)[0]?.split('\n') ?? [];
    const tree = /^tree ([a-f0-9]+)$/.exec(lines[0] ?? '')?.[1];
    const parents = lines.filter((line) => line.startsWith('parent ')).map((line) => line.slice(7));
    if (
      !tree ||
      tree.length !== id.length ||
      parents.length > 16 ||
      parents.some((parent) => !objectId.test(parent) || parent.length !== id.length)
    )
      throw refuse();
    const entry = { tree, parents };
    cache.set(id, entry);
    return entry;
  };
}

/** Each traversed edge comes from a content-verified raw commit, not a mutable ref or graph cache. */
async function verifyAncestors(
  git: Git,
  commit: ReturnType<typeof commitReader>,
  head: string,
  ancestors: Iterable<string>,
) {
  for (const ancestor of ancestors) {
    if (ancestor === head) continue;
    // Limit traversal to the paths an independent raw walk must prove. The hint is
    // never accepted as ancestry proof without authenticated raw parent edges.
    const list = (
      await git(['rev-list', '--ancestry-path', '--max-count=257', `${ancestor}..${head}`])
    )
      .toString()
      .trim()
      .split('\n');
    if (list.length > 256 || !list.includes(head)) throw refuse();
    const path = new Set(list);
    const pending = [head];
    const seen = new Set<string>();
    let found = false;
    while (pending.length) {
      const id = pending.pop();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (id === ancestor) {
        found = true;
        break;
      }
      if (path.has(id)) pending.push(...(await commit(id)).parents);
    }
    if (!found) throw refuse();
  }
}

async function readTree(git: Git, tree: string) {
  const listing = await git(['ls-tree', '--full-tree', '-r', '-z', tree]);
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(listing).split('\0');
  if (lines.pop() !== '') throw refuse();
  if (lines.length > RECOVERY_FILES) throw new RecoveryTreeLimit(lines.length);
  const files = lines.map((line): TreeFile => {
    const match = /^(100644|100755) blob ([a-f0-9]+)\t([^\r\n]+)$/.exec(line);
    const [, mode, oid, name] = match ?? [];
    if (!name || !oid || oid.length !== tree.length || (mode !== '100644' && mode !== '100755'))
      throw refuse();
    return { path: name, mode, oid };
  });
  assertInertPaths(files.map((f) => f.path));
  if (derivedTree(files, tree.length) !== tree) throw refuse();
  return files;
}

/** Read only authenticated tree objects; never checkout, diff drivers, live paths, or raw history export. */
export async function readRecoverableTree(
  source: RecoverySource,
  roots: readonly string[],
  until: number,
) {
  if (
    ![source.head, source.tree, source.base, ...source.ancestors].every(
      (id) => objectId.test(id) && id.length === source.head.length,
    )
  )
    throw refuse();
  if (source.ref && !/^refs\/autopod-quarantine\/[\w-]+\/\d+-committed$/.test(source.ref))
    throw refuse();
  const git = await openRecoveryStore(source.physical, roots, until);
  const verifyRef = async () => {
    if (
      source.ref &&
      (
        await git([
          'for-each-ref',
          '--format=%(refname) %(objectname) %(objecttype) %(symref)',
          source.ref,
        ])
      ).toString() !== `${source.ref} ${source.head} commit \n`
    )
      throw refuse();
  };
  await verifyRef();
  const commit = commitReader(git);
  const selected = await commit(source.head);
  if (selected.tree !== source.tree) throw refuse();
  await verifyAncestors(git, commit, source.head, new Set([source.base, ...source.ancestors]));
  const files = await readTree(git, selected.tree);
  const base = await readTree(git, (await commit(source.base)).tree);
  const before = new Map(base.map((f) => [f.path, f]));
  const changes = files.flatMap<{
    path: string;
    kind: 'added' | 'modified' | 'deleted';
    before: TreeFile['mode'] | null;
    after: TreeFile['mode'] | null;
  }>((file) => {
    const prior = before.get(file.path);
    before.delete(file.path);
    return prior?.oid === file.oid && prior.mode === file.mode
      ? []
      : [
          {
            path: file.path,
            kind: prior ? 'modified' : 'added',
            before: prior?.mode ?? null,
            after: file.mode,
          },
        ];
  });
  for (const f of before.values())
    changes.push({ path: f.path, kind: 'deleted', before: f.mode, after: null });
  changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const bytes = await blobs(source.physical.path, files, until);
  await verifyRef();
  if (!samePhysical(source.physical, await physicalIdentity(source.physical.path, 'directory')))
    throw refuse();
  return { changes, files: bytes };
}
