import type { ContainerManager } from '../interfaces/index.js';
import {
  launchBlocked,
  type readIndependentRecoveryBinding,
} from './independent-recovery-launch.js';

const cloneScript = [
  'test -d "$1" && test ! -L "$1"',
  // A warm/baked worktree is not a blank allocation. Never clear or change it.
  'contents=$(find "$1" -mindepth 1 -maxdepth 1 -print -quit)',
  'test -z "$contents"',
  'safe_git() { env -i PATH=/usr/local/bin:/usr/bin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=file git "$@"; }',
  'safe_git clone --no-local --template= --single-branch --no-tags --branch "$3" -- "$2" "$1"',
  'safe_git -C "$1" remote remove origin',
  'safe_git -C "$1" remote add origin "$4"',
  'safe_git -C "$1" update-ref "refs/remotes/origin/$5" "$6"',
].join('\n');

/** Bounded, read-only exact proof. Git status/diff can ignore worktree files and index flags. */
const checkScript = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const [root, branch, head, tree, baseBranch, base, remote] = process.argv.slice(2);
const gitDir = path.join(root, '.git');
const env = {PATH:'/usr/local/bin:/usr/bin:/bin', GIT_CONFIG_NOSYSTEM:'1',
  GIT_CONFIG_GLOBAL:'/dev/null', GIT_ALLOW_PROTOCOL:'', GIT_NO_LAZY_FETCH:'1',
  GIT_OPTIONAL_LOCKS:'0'};
const check = ok => { if (!ok) throw Error('independent source verification failed'); };
const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=/dev/null', ...args], {cwd:'/', env, encoding:'utf8', timeout:4000, maxBuffer:1024*1024});
const repo = (...args) => git('-C', root, ...args);
const rootStat = fs.lstatSync(root);
check(rootStat.isDirectory() && fs.realpathSync(root) === root);
let totalEntries = 0, gitBytes = 0, totalBytes = 0;
const budget = () => check(++totalEntries <= 25000);
function gitInventory(current, depth=0) {
  budget(); check(depth <= 16);
  const st = fs.lstatSync(current);
  check(st.dev === rootStat.dev && !st.isSymbolicLink());
  if (!st.isDirectory()) {
    check(st.isFile() && st.nlink === 1);
    gitBytes += st.size; check(gitBytes <= 16 * 1024 * 1024);
    return;
  }
  for (const entry of fs.readdirSync(current)) {
    check(!/^(?:alternates|http-alternates|commondir|gitdir|config\.worktree|shallow|grafts|replace|sharedindex\..*)$|\.(?:promisor|lock)$/i.test(entry));
    gitInventory(path.join(current, entry), depth+1);
  }
}
check(fs.lstatSync(gitDir).isDirectory());
// This checkout was created with an empty template. Unexpected Git control
// files are not part of the reviewed tree and must not reach the worker.
const allowedTop = new Set(['HEAD','config','index','objects','refs','logs','packed-refs','branches','info','hooks']);
for (const name of fs.readdirSync(gitDir)) check(allowedTop.has(name));
for (const dir of ['branches','info','hooks','objects/info']) {
  const full = path.join(gitDir,dir);
  if (fs.existsSync(full)) check(fs.lstatSync(full).isDirectory() && fs.readdirSync(full).length === 0);
}
gitInventory(gitDir);
const allowed = new Map([
  ['core.repositoryformatversion','0'], ['core.filemode','true'], ['core.bare','false'],
  ['core.logallrefupdates','true'], ['core.ignorecase','true'], ['core.precomposeunicode','true'],
  ['remote.origin.url',remote], ['remote.origin.fetch','+refs/heads/*:refs/remotes/origin/*'],
  ['branch.'+branch+'.remote','origin'], ['branch.'+branch+'.merge','refs/heads/'+branch],
]);
const seen = new Set();
const rawConfig = git('config','--file',path.join(gitDir,'config'),'--no-includes','--null','--list');
for (const part of rawConfig.split('\0').slice(0,-1)) {
  const nl = part.indexOf('\n');
  const key = part.slice(0,nl);
  check(nl > 0 && !seen.has(key) && allowed.get(key) === part.slice(nl+1));
  seen.add(key);
}
check(['core.repositoryformatversion','core.filemode','core.bare','remote.origin.url','remote.origin.fetch'].every(k => seen.has(k)));
check(repo('rev-parse','--absolute-git-dir').trim() === gitDir);
check(repo('symbolic-ref','HEAD').trim() === 'refs/heads/'+branch);
check(repo('rev-parse','HEAD','HEAD^{tree}') === head+'\n'+tree+'\n');
const refs = new Set(repo('for-each-ref','--format=%(refname) %(objectname) %(symref)').trimEnd().split('\n').map(l=>l.trimEnd()));
check(refs.size === 2 && refs.has('refs/heads/'+branch+' '+head) && refs.has('refs/remotes/origin/'+baseBranch+' '+base));
const reachable = new Set(repo('rev-list','--objects','--no-object-names',head).trim().split('\n'));
const stored = repo('cat-file','--batch-all-objects','--batch-check=%(objectname)').trim().split('\n');
check(stored.length <= 8192 && stored.length === reachable.size && stored.every(id=>reachable.has(id)));
const expected = new Map();
const dirs = new Set();
for (const line of repo('ls-tree','-r','--full-tree','-z',tree).split('\0').slice(0,-1)) {
  const m = /^(100644|100755) blob ([a-f0-9]{40})\t(.*)$/.exec(line);
  check(m && !expected.has(m[3]));
  expected.set(m[3], [m[1],m[2]]);
  let parent = path.posix.dirname(m[3]);
  while (parent !== '.') { dirs.add(parent); parent = path.posix.dirname(parent); }
}
check(expected.size <= 2000);
const index = repo('ls-files','-v','--stage','-z').split('\0').slice(0,-1);
check(index.length === expected.size);
const indexPaths = new Set();
for (const line of index) {
  const m = /^H (100644|100755) ([a-f0-9]{40}) 0\t(.*)$/.exec(line);
  check(m && expected.has(m[3]) && !indexPaths.has(m[3]));
  indexPaths.add(m[3]);
  const [mode, oid] = expected.get(m[3]); check(mode === m[1] && oid === m[2]);
}
let visited = 0;
function worktree(current, depth=0) {
  check(depth <= 16);
  for (const entry of fs.readdirSync(path.join(root,current))) {
    if (!current && entry === '.git') continue;
    budget();
    const relative = current ? current+'/'+entry : entry;
    const filename = path.join(root,relative);
    const st = fs.lstatSync(filename); check(st.dev === rootStat.dev && !st.isSymbolicLink());
    if (st.isDirectory()) { check(dirs.has(relative)); worktree(relative,depth+1); continue; }
    check(st.isFile() && st.nlink === 1 && expected.has(relative) && st.size <= 2*1024*1024);
    const [mode, oid] = expected.get(relative);
    check(Boolean(st.mode & 0o100) === (mode === '100755'));
    totalBytes += st.size; check(totalBytes <= 8*1024*1024);
    const bytes = fs.readFileSync(filename); check(bytes.length === st.size);
    check(crypto.createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex') === oid);
    visited++;
  }
}
worktree(''); check(visited === expected.size);
process.stdout.write('verified-independent-checkout\n');
`;

type Binding = NonNullable<ReturnType<typeof readIndependentRecoveryBinding>>;
type Guest = Pick<ContainerManager, 'execInContainer' | 'getExecutionMetadata'>;
export const independentRecoveryResource = (binding: Binding) => binding.new_pod_id;

export async function assertIndependentGuestStorage(
  cm: Guest,
  containerId: string,
  binding: Binding,
  expectedImage: string | undefined,
) {
  const metadata = await cm.getExecutionMetadata?.(containerId);
  if (
    !metadata ||
    metadata.containerId !== containerId ||
    metadata.podId !== binding.new_pod_id ||
    metadata.resourceIdentity !== independentRecoveryResource(binding) ||
    metadata.workspaceStorage !== 'container' ||
    !expectedImage ||
    !/^sha256:[a-f0-9]{64}$/.test(expectedImage) ||
    metadata.imageDigest !== expectedImage
  )
    throw launchBlocked(
      'No private, image-bound workspace was proved for this new runner allocation. No workspace contents were touched.',
    );
}

export async function materializeIndependentGuest(
  cm: Guest,
  containerId: string,
  bare: string,
  binding: Binding,
  expectedImage: string | undefined,
) {
  await assertIndependentGuestStorage(cm, containerId, binding, expectedImage);
  const { branch, repository, baseBranch, base } = JSON.parse(binding.provenance);
  const result = await cm.execInContainer(
    containerId,
    [
      'sh',
      '-ceu',
      cloneScript,
      'independent-checkout-copy',
      '/workspace',
      bare,
      branch,
      repository,
      baseBranch,
      base,
    ],
    { cwd: '/', timeout: 30_000 },
  );
  if (result.exitCode !== 0)
    throw launchBlocked(
      'The independently pinned checkout requires an empty private runner workspace. Existing contents were not cleared; no worker was dispatched.',
    );
}

/** No unknown/failed verification (or alternate source) can pass the actual worker dispatch seam. */
export async function verifyIndependentGuest(
  cm: Guest,
  containerId: string,
  binding: Binding,
  expectedImage: string | undefined,
) {
  await assertIndependentGuestStorage(cm, containerId, binding, expectedImage);
  const { branch, head, tree, baseBranch, base, repository } = JSON.parse(binding.provenance);
  const result = await cm.execInContainer(
    containerId,
    [
      'node',
      '-e',
      checkScript,
      'independent-checkout-proof',
      '/workspace',
      branch,
      head,
      tree,
      baseBranch,
      base,
      repository,
    ],
    { cwd: '/', timeout: 20_000 },
  );
  if (result.exitCode !== 0 || result.stdout.trim() !== 'verified-independent-checkout')
    throw launchBlocked(
      'Runner checkout no longer matches the reviewed head, tree, files, index, config and base. No worker was dispatched.',
    );
}
