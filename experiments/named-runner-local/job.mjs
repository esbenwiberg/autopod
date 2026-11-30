import { execFileSync } from 'node:child_process';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const check = 'pr-test-report-v1';
export const platform = 'linux/arm64';
export const image = 'sha256:54600abfa346b54cc533e5b61b0aaf6fa9c992ec26bc2ef0a1e7204c2f53c7c2';
export const outputLimit = 1024;
export const files = [
  'scripts/check-pr-test-report.mjs',
  'scripts/check-pr-test-report.test.mjs',
  'scripts/test-pr.sh',
  ...[
    'pods/state-machine',
    'pods/pod-lifecycle-runway',
    'pods/agent-process-workflow',
    'pods/validation-execution',
    'pods/validation-infrastructure',
    'pods/pod-lifecycle.e2e',
    'db/migrate',
    'api/plugins/auth',
    'crypto/pod-tokens',
    'crypto/credentials-cipher',
  ].map((name) => `packages/daemon/src/${name}.test.ts`),
];
Object.freeze(files);

function requireJob(condition, message) {
  if (!condition) throw new Error(message);
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const objectId = (type, bytes) =>
  createHash('sha1').update(`${type} ${bytes.length}\0`).update(bytes).digest('hex');
const fullSha = /^[a-f0-9]{40}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function selectSource(cwd, sha) {
  requireJob(typeof sha === 'string' && fullSha.test(sha), 'full commit SHA required');
  const git = (args, maxBuffer = 1024) =>
    execFileSync('/usr/bin/git', ['--no-replace-objects', '-C', resolve(cwd), ...args], {
      env: {
        PATH: '/usr/bin:/bin',
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        HOME: '/var/empty',
      },
      timeout: 3000,
      maxBuffer,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  requireJob(git(['cat-file', '-t', sha]).toString() === 'commit\n', 'expected a commit object');
  requireJob(
    objectId('commit', git(['cat-file', 'commit', sha], 512 * 1024)) === sha,
    'commit object identity differs',
  );
  const tree = git(['ls-tree', '-z', '--full-tree', sha, '--', ...files], 8192)
    .toString('utf8')
    .split('\0');
  requireJob(tree.pop() === '' && tree.length === files.length, 'allowlist is incomplete');
  const entries = new Map(
    tree.map((entry) => {
      const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\n]+)$/.exec(entry);
      requireJob(match && files.includes(match[3]), 'unsafe allowlisted entry');
      return [match[3], match[2]];
    }),
  );
  let total = 0;
  const blobs = files.map((path) => {
    requireJob(entries.has(path), 'missing allowlisted blob');
    const oid = entries.get(path);
    const size = Number(git(['cat-file', '-s', oid]).toString());
    requireJob(
      Number.isSafeInteger(size) && size > 0 && size <= 512 * 1024,
      'source byte limit exceeded',
    );
    total += size;
    requireJob(total <= 2 * 1024 * 1024, 'source byte limit exceeded');
    const bytes = git(['cat-file', 'blob', oid], size);
    requireJob(bytes.length === size && objectId('blob', bytes) === oid, 'blob identity changed');
    return { path, bytes };
  });
  return { sha, blobs, sourceDigest: sourceDigest(blobs) };
}

function sourceDigest(blobs) {
  requireJob(blobs.length === files.length, 'wrong input file count');
  let total = 0;
  return sha256(
    JSON.stringify(
      blobs.map(({ path, bytes }, index) => {
        requireJob(path === files[index], 'wrong input path');
        requireJob(
          Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 512 * 1024,
          'source byte limit exceeded',
        );
        total += bytes.length;
        requireJob(total <= 2 * 1024 * 1024, 'source byte limit exceeded');
        return [path, bytes.length, sha256(bytes)];
      }),
    ),
  );
}

export function jobSpec({
  runner,
  sha,
  sourceDigest,
  command = check,
  target = platform,
  config = image,
  recipe,
}) {
  requireJob(
    ['macbook', 'mini'].includes(runner) &&
      typeof sha === 'string' &&
      fullSha.test(sha) &&
      typeof sourceDigest === 'string' &&
      /^[a-f0-9]{64}$/.test(sourceDigest) &&
      command === check &&
      target === platform &&
      config === image &&
      (recipe === undefined || (typeof recipe === 'string' && /^[a-f0-9]{64}$/.test(recipe))),
    'unsupported job inputs',
  );
  return { runner, sha, sourceDigest, command, target, config, ...(recipe && { recipe }) };
}

export const jobLaunch = (spec) => `local-check:${sha256(JSON.stringify(jobSpec(spec)))}`;

export function validateBinding(spec, binding) {
  requireJob(
    binding.runner === spec.runner &&
      binding.launch === jobLaunch(spec) &&
      binding.input === jobLaunch(spec).slice('local-check:'.length) &&
      (!spec.recipe || (Object.keys(binding).length === 7 && uuid.test(binding.deviceId))) &&
      [binding.attempt, binding.generation, binding.allocation].every((id) => uuid.test(id)),
    'job binding mismatch',
  );
}

export function stageSource(source, spec, destination) {
  requireJob(
    source.sha === spec.sha && sourceDigest(source.blobs) === spec.sourceDigest,
    'selected input changed',
  );
  mkdirSync(destination, { mode: 0o700 });
  const directories = new Set([destination]);
  for (const { path, bytes } of source.blobs) {
    const file = join(destination, path);
    mkdirSync(dirname(file), { mode: 0o755, recursive: true });
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o444 });
    chmodSync(file, 0o444);
    for (let current = dirname(file); current !== destination; current = dirname(current)) {
      directories.add(current);
    }
  }
  for (const directory of directories) chmodSync(directory, 0o755);
}

export function checkedResult(bytes, spec, binding) {
  validateBinding(spec, binding);
  requireJob(typeof bytes === 'string' && Buffer.byteLength(bytes) <= 3600, 'bad result size');
  const result = JSON.parse(bytes);
  for (const key of ['stdout', 'stderr']) {
    const stream = result[key];
    requireJob(
      typeof stream?.base64 === 'string' && typeof stream.truncated === 'boolean',
      'bad transcript',
    );
    const raw = Buffer.from(stream.base64, 'base64');
    requireJob(
      raw.length <= outputLimit && raw.toString('base64') === stream.base64,
      'bad transcript encoding',
    );
  }
  requireJob(
    Number.isInteger(result.exit) && result.exit >= 0 && result.exit <= 255,
    'missing actual exit',
  );
  const canonical = JSON.stringify({
    job: jobSpec(spec),
    binding,
    exit: result.exit,
    stdout: { base64: result.stdout.base64, truncated: result.stdout.truncated },
    stderr: { base64: result.stderr.base64, truncated: result.stderr.truncated },
  });
  requireJob(bytes === canonical, 'result binding or framing mismatch');
  return result;
}

export function decodeFrame(line, key, spec, binding) {
  const match = /^APNR_CHECK ([a-f0-9]{64}) ([A-Za-z0-9+/=]{1,4800})$/.exec(line);
  requireJob(match, 'bad guest frame');
  const raw = Buffer.from(match[2], 'base64');
  requireJob(raw.toString('base64') === match[2], 'bad frame encoding');
  const expected = createHmac('sha256', key).update(raw).digest();
  requireJob(timingSafeEqual(expected, Buffer.from(match[1], 'hex')), 'bad guest authentication');
  const bytes = raw.toString('utf8');
  requireJob(Buffer.from(bytes).equals(raw), 'bad frame text');
  checkedResult(bytes, spec, binding);
  return bytes;
}
