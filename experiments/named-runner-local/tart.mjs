import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ReadStream } from 'node:tty';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { hostClock } from './clock.mjs';
import { approvedFixture, qualificationFixture, tartFormat } from './fixture-policy.mjs';
import { demo, launchSupervisor, parseJson } from './main.mjs';
import { managedGuest } from './portable.mjs';
import { supervise } from './runner.mjs';
import { fixtureOutput, requireThat } from './store.mjs';

const exec = promisify(execFile);
const vm = 'autopod-fixture';
const runFlags = [
  '--no-graphics',
  '--no-audio',
  '--no-clipboard',
  '--no-usb-accessories',
  '--serial',
];
const isolatedLauncher = fileURLToPath(new URL('./isolated-tart.py', import.meta.url));
const maxArchive = 32 * 1024 ** 3;

function environment(disk) {
  return {
    HOME: disk,
    TART_HOME: join(disk, 'tart'),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LC_ALL: 'C',
  };
}

async function stageArchive(source, target, expected) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(
    createReadStream(source, { flags: constants.O_RDONLY | constants.O_NOFOLLOW }),
    new Transform({
      transform(chunk, _, next) {
        size += chunk.length;
        if (size > maxArchive) return next(new Error('fixture archive exceeds limit'));
        hash.update(chunk);
        next(null, chunk);
      },
    }),
    createWriteStream(target, { flags: 'wx', mode: 0o600 }),
    { signal: AbortSignal.timeout(45000) },
  );
  requireThat(hash.digest('hex') === expected, 'fixture pin mismatch');
}

function captureSerial(child) {
  return new Promise((resolve, reject) => {
    let carry = '';
    let serial;
    function discover(chunk) {
      if (serial) return;
      carry = (carry + chunk).slice(-4096);
      const tty = carry.match(/(?:^|[\s"'])(\/dev\/ttys[0-9a-f]+)(?=[\s"'.,)])/i)?.[1];
      if (!tty) return;
      try {
        const device = lstatSync(tty);
        requireThat(
          device.isCharacterDevice() && device.uid === process.getuid(),
          'Tart serial device not owned',
        );
        const fd = openSync(
          tty,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NOCTTY | constants.O_NONBLOCK,
        );
        try {
          const opened = fstatSync(fd);
          requireThat(
            opened.isCharacterDevice() &&
              opened.uid === process.getuid() &&
              opened.rdev === device.rdev &&
              opened.ino === device.ino,
            'Tart serial device changed',
          );
          serial = new ReadStream(fd);
        } catch (error) {
          closeSync(fd);
          throw error;
        }
        serial.setEncoding('utf8');
        serial.once('error', reject);
        let pending = '';
        serial.on('data', (text) => {
          pending = (pending + text).replaceAll('\r', '').slice(-4096);
          const lines = pending.split('\n');
          pending = lines.pop();
          if (lines.some((line) => `${line}\n` === fixtureOutput)) {
            resolve(fixtureOutput);
            serial.destroy();
          }
        });
      } catch (error) {
        reject(error);
      }
    }
    child.stdout.on('data', discover);
    child.stderr.on('data', discover);
    child.once('close', () => {
      serial?.destroy();
      resolve(undefined);
    });
  });
}

export function tartDriver(binary, archive, pin) {
  requireThat(
    binary?.startsWith('/') && archive?.startsWith('/'),
    'provide absolute Tart and fixture archive paths',
  );
  const fixture = lstatSync(archive);
  requireThat(
    fixture.isFile() && fixture.size > 0 && fixture.size <= maxArchive,
    'fixture must be a bounded local regular archive',
  );
  return {
    launch: `${tartFormat}:${pin}`,
    async prepare(disk) {
      const env = environment(disk);
      mkdirSync(env.TART_HOME, { mode: 0o700 });
      const options = { cwd: disk, env, timeout: 10000, maxBuffer: 65536, killSignal: 'SIGKILL' };
      const { stdout } = await exec(binary, ['run', '--help'], options);
      for (const flag of ['--net-fd', ...runFlags]) {
        requireThat(stdout.split(/[,\s]+/).includes(flag), `Tart lacks required ${flag}`);
      }
      const localArchive = join(disk, 'fixture.tvm');
      await stageArchive(archive, localArchive, pin);
      await exec(binary, ['import', localArchive, vm], { ...options, timeout: 45000 });
      rmSync(localArchive);
    },
    start(disk) {
      const child = spawn(
        '/usr/bin/python3',
        ['-I', '-S', isolatedLauncher, binary, ...runFlags, vm],
        {
          cwd: disk,
          env: environment(disk),
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      return managedGuest(child, captureSerial(child));
    },
  };
}

async function main([command, runner, binary, archive, manifest, signature, helper, ...rest]) {
  requireThat(
    process.platform === 'darwin' && process.arch === 'arm64',
    'Tart smoke requires an Apple silicon macOS host',
  );
  requireThat(helper?.startsWith('/'), 'provide the absolute compiled continuous-clock path');
  const clock = hostClock(resolve(helper));
  clock();
  const qualification = command === 'qualify' || command === 'qualification-run';
  const approve = qualification ? qualificationFixture : approvedFixture;
  const driver = tartDriver(binary, archive, approve(manifest, signature));
  if (command === 'smoke' || command === 'qualify') {
    await demo(
      runner,
      driver,
      clock,
      (root, enrollment, binding, duration) =>
        launchSupervisor([
          fileURLToPath(import.meta.url),
          qualification ? 'qualification-run' : 'run',
          runner,
          binary,
          archive,
          manifest,
          signature,
          helper,
          root,
          JSON.stringify(enrollment),
          JSON.stringify(binding),
          String(duration),
        ]),
      120000,
    );
    return;
  }
  requireThat(command === 'run' || command === 'qualification-run', 'choose smoke or qualify');
  await supervise(rest[0], parseJson(rest[1]), parseJson(rest[2]), driver, clock, Number(rest[3]));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
