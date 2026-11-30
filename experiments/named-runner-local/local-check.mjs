import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostClock } from './clock.mjs';
import { listen, rpc } from './control.mjs';
import {
  checkedResult,
  decodeFrame,
  files,
  jobLaunch,
  jobSpec,
  selectSource,
  stageSource,
} from './job.mjs';
import { demo } from './main.mjs';
import { managedGuest } from './portable.mjs';
import { exportResult, removeReleased, supervise } from './runner.mjs';

const tart = '/opt/homebrew/bin/tart';
const mkfs = '/opt/homebrew/opt/e2fsprogs/sbin/mke2fs';
const script = fileURLToPath(import.meta.url);
const isolated = fileURLToPath(new URL('./isolated-tart.py', import.meta.url));
const vm = 'selected-check';
const duration = 120000;

function requireLocal(condition, message) {
  if (!condition) throw new Error(message);
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const env = (root) => ({
  HOME: root,
  TART_HOME: join(root, 'tart'),
  TART_NO_AUTO_PRUNE: '1',
  LC_ALL: 'C',
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
});

function imageIdentity(image) {
  const stat = lstatSync(image, { bigint: true });
  requireLocal(stat.isFile(), 'Tart disk missing');
  return `${stat.dev}:${stat.ino}`;
}

export function observeStopped(disk, exactImage = false) {
  const image = join(disk, 'tart', 'vms', vm, 'disk.img');
  const observed = imageIdentity(image);
  if (exactImage)
    requireLocal(readJson(join(disk, 'image.json')) === observed, 'Tart disk identity changed');
  const state = JSON.parse(
    execFileSync(tart, ['get', vm, '--format', 'json'], {
      env: env(disk),
      timeout: 10000,
    }),
  );
  requireLocal(state.State === 'stopped' && state.Running === false, 'Tart stop unconfirmed');
  requireLocal(imageIdentity(image) === observed, 'Tart disk identity changed during observation');
}

export function builderIdentity(root) {
  const disk = lstatSync(join(root, 'preparer/tart/vms/local-build/disk.img'), { bigint: true });
  requireLocal(disk.isFile(), 'local builder disk missing');
  return `${disk.dev}:${disk.ino}`;
}

function resultFromSerial(child, key, job, binding) {
  return new Promise((resolve, reject) => {
    let pending = '';
    let overflow = false;
    const finish = (error, bytes) => {
      process.stdin.pause();
      process.stdin.off('data', consume);
      process.stdin.off('error', onError);
      if (error) reject(error);
      else resolve(bytes);
    };
    const onError = (error) => finish(error);
    function consume(chunk) {
      const parts = chunk.toString('latin1').split('\n');
      for (const [index, part] of parts.entries()) {
        if (pending.length + part.length > 5000) {
          if (!overflow && (pending + part.slice(0, 11)).startsWith('APNR_CHECK ')) {
            finish(new Error('guest frame exceeds limit'));
            return;
          }
          overflow = true;
        }
        if (!overflow) pending += part;
        if (index === parts.length - 1) break;
        if (!overflow && pending.startsWith('APNR_CHECK ')) {
          try {
            finish(null, decodeFrame(pending.replace(/\r$/, ''), key, job, binding));
          } catch (error) {
            finish(error);
          }
          return;
        }
        pending = '';
        overflow = false;
      }
    }
    process.stdin.on('data', consume);
    process.stdin.once('error', onError);
    child.once('close', () =>
      finish(new Error('Tart stopped without an authenticated check frame')),
    );
  });
}

function nativeDriver(root, serial, job) {
  requireLocal(/^\/dev\/ttys[0-9a-f]+$/i.test(serial), 'invalid private serial device');
  const source = join(root, 'preparer/tart/vms/local-build');
  const sourceDisk = join(source, 'disk.img');
  const original = lstatSync(sourceDisk, { bigint: true });
  requireLocal(original.isFile(), 'local builder disk missing');
  let binding;
  let key;
  return {
    job,
    launch: jobLaunch(job),
    prepare(disk, exactBinding) {
      binding = exactBinding;
      key = randomBytes(32);
      const vms = join(disk, 'tart/vms');
      const copy = join(vms, vm);
      mkdirSync(vms, { recursive: true, mode: 0o700 });
      execFileSync('/bin/cp', ['-cR', source, copy], { env: env(disk), timeout: 30000 });
      requireLocal(
        lstatSync(join(copy, 'disk.img'), { bigint: true }).ino !== original.ino &&
          lstatSync(sourceDisk, { bigint: true }).ino === original.ino,
        'builder disk identity changed',
      );
      if (job.recipe) writeJson(join(disk, 'image.json'), imageIdentity(join(copy, 'disk.img')));
      const seed = join(disk, 'bind-seed');
      mkdirSync(seed, { mode: 0o700 });
      writeJson(join(seed, 'request.json'), { job, binding });
      writeJson(join(seed, 'paths.json'), files);
      writeFileSync(join(seed, 'report-key'), key, { flag: 'wx', mode: 0o600 });
      const media = join(disk, 'binding.ext4');
      writeFileSync(media, '', { flag: 'wx', mode: 0o600 });
      truncateSync(media, 8 * 1024 ** 2);
      execFileSync(
        mkfs,
        [
          '-q',
          '-F',
          '-t',
          'ext4',
          '-m',
          '0',
          '-E',
          'root_owner=0:0',
          '-L',
          'APNR_BIND',
          '-d',
          seed,
          media,
        ],
        { env: env(disk), timeout: 15000 },
      );
      rmSync(seed, { recursive: true });
    },
    start(disk) {
      const child = spawn(
        '/usr/bin/python3',
        [
          '-I',
          '-S',
          isolated,
          tart,
          '--no-graphics',
          '--no-clipboard',
          '--no-audio',
          '--no-usb-accessories',
          '--serial-path',
          serial,
          '--disk',
          `${join(root, 'inputs.ext4')}:ro`,
          '--disk',
          `${join(disk, 'binding.ext4')}:ro`,
          vm,
        ],
        {
          env: env(disk),
          cwd: disk,
          stdio: ['ignore', 'ignore', 'inherit'],
        },
      );
      return managedGuest(child, resultFromSerial(child, key, job, binding));
    },
  };
}

async function main([op, root, ...args]) {
  if (op === 'select') {
    const [checkout, runner, sha, command, recipe] = args;
    const source = selectSource(checkout, sha);
    const job = jobSpec({ runner, sha, command, recipe, sourceDigest: source.sourceDigest });
    stageSource(source, job, join(root, 'inputs'));
    writeJson(join(root, 'job.json'), job);
    return;
  }
  requireLocal(
    process.platform === 'darwin' && process.arch === 'arm64',
    'native custody needs Apple silicon macOS',
  );
  const job = jobSpec(readJson(join(root, 'job.json')));
  const clock = hostClock(join(root, 'clock'));
  if (op === 'supervise') {
    const [serial, stateRoot, enrollment, binding] = args;
    await supervise(
      stateRoot,
      JSON.parse(enrollment),
      JSON.parse(binding),
      nativeDriver(root, serial, job),
      clock,
      duration,
    );
    return;
  }
  if (op === 'dispatch') {
    const [serial] = args;
    requireLocal(args.length === 1, 'bad internal dispatch arguments');
    writeFileSync(join(root, 'dispatched'), '', { flag: 'wx', mode: 0o600 });
    const driver = nativeDriver(root, serial, job);
    const start = (stateRoot, enrollment, binding) =>
      new Promise((resolve, reject) => {
        writeJson(join(root, 'custody.json'), {
          stateRoot,
          enrollment,
          binding,
          builder: builderIdentity(root),
        });
        const child = spawn(
          process.execPath,
          [
            script,
            'supervise',
            root,
            serial,
            stateRoot,
            JSON.stringify(enrollment),
            JSON.stringify(binding),
          ],
          {
            detached: true,
            env: env(root),
            stdio: [0, 'ignore', 'inherit'],
          },
        );
        child.once('error', reject);
        child.once('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`native supervisor failed (${code})`));
        });
      });
    const custody = await demo(job.runner, driver, clock, start, duration);
    const { root: stateRoot, enrollment, binding } = custody;
    observeStopped(join(stateRoot, binding.allocation));
    const bytes = exportResult(stateRoot, enrollment, binding);
    const result = checkedResult(bytes, job, binding);
    writeFileSync(join(root, 'result.json'), bytes, { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ result, stoppedDiskRetained: true }));
    // Wrapper exits distinguish a failed check from a failed dispatch; the exact
    // guest process exit is in the authenticated result.
    process.exitCode = result.exit === 0 ? 0 : 2;
    return;
  }
  requireLocal(
    ['inspect', 'release', 'delete'].includes(op) && args.length === 1,
    'invalid custody command',
  );
  const { stateRoot, enrollment, binding, builder } = readJson(join(root, 'custody.json'));
  requireLocal(args[0] === binding.allocation, 'exact allocation ID required');
  const controller = await listen(stateRoot, jobLaunch(job), { clock, job });
  try {
    const request = (op, extra) => rpc(controller.path, { op, binding, ...extra });
    const before = await request('status');
    const disk = join(stateRoot, binding.allocation);
    if (op === 'inspect') {
      observeStopped(disk);
      const bytes = exportResult(stateRoot, enrollment, binding);
      const result = checkedResult(bytes, job, binding);
      requireLocal(
        before.phase === 'stopped' && !before.released,
        'unreleased stopped disk required',
      );
      const receipt = await request('accept', { bytes });
      const replay = await request('accept', { bytes });
      requireLocal(
        receipt.receipt === replay.receipt &&
          (!before.receipt || before.receipt.receipt === receipt.receipt),
        'replay receipt changed',
      );
      const saved = join(root, 'result.json');
      if (existsSync(saved))
        requireLocal(readFileSync(saved, 'utf8') === bytes, 'saved bytes differ');
      console.log(
        JSON.stringify({ result, receipt, receiptReplayed: true, stoppedDiskRetained: true }),
      );
    } else if (op === 'release') {
      if (!before.released) {
        requireLocal(before.phase === 'stopped', 'unreleased stopped disk required');
        observeStopped(disk);
      }
      console.log(JSON.stringify(await request('release')));
    } else {
      requireLocal(builderIdentity(root) === builder, 'builder disk identity changed');
      const result = removeReleased(stateRoot, enrollment, binding);
      requireLocal(
        (await request('status')).phase === 'deleted' &&
          !existsSync(disk) &&
          builderIdentity(root) === builder,
        'exact deletion could not be verified',
      );
      console.log(
        JSON.stringify({ ...result, allocation: binding.allocation, builderRetained: true }),
      );
    }
  } finally {
    await controller.close();
  }
}

if (process.argv[1] === script) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Infrastructure error: ${error.message}`);
    process.exitCode = 1;
  });
}
