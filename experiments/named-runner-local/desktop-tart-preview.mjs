import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostClock } from './clock.mjs';
import { availableBytes } from './desktop-tart-adapter.mjs';
import { builderIdentity, observeStopped } from './local-check.mjs';
import { startDesktopStaging } from './staging-desktop-bridge.mjs';
import { privateRoot, requireThat } from './store.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = privateRoot(process.argv[2]);
const prepared = privateRoot(join(root, 'prepared'));
const endpointRoot = privateRoot(process.argv[3]);
const metadata = JSON.parse(readFileSync(join(prepared, 'ready.json')));
const job = JSON.parse(readFileSync(join(prepared, 'job.json')));
const verifyPrepared = () => {
  const inputs = join(prepared, 'inputs.ext4');
  const stat = lstatSync(inputs);
  requireThat(
    job.recipe === metadata.recipe &&
      builderIdentity(prepared) === metadata.builder &&
      stat.isFile() &&
      stat.size === 16 * 1024 ** 2 &&
      createHash('sha256').update(readFileSync(inputs)).digest('hex') === metadata.inputs,
    'prepared VM or input media changed',
  );
};
verifyPrepared();
const reported = new Map();
const bridge = await startDesktopStaging(root, {
  real: {
    job,
    endpointRoot,
    native: {
      availableBytes: () => availableBytes(join(root, 'runner')),
      clock: hostClock(join(prepared, 'clock')),
      observeStopped: (disk) => observeStopped(disk, true),
      start(stateRoot, enrollment, binding) {
        verifyPrepared();
        return new Promise((resolve, reject) => {
          // The PTY owner and supervisor have their own process group and no
          // dependence on Desktop, its terminal, or a controller connection.
          const child = spawn(
            '/usr/bin/python3',
            [
              '-I',
              '-S',
              join(here, 'desktop-tart-preview.py'),
              'supervise',
              prepared,
              stateRoot,
              JSON.stringify(enrollment),
              JSON.stringify(binding),
            ],
            { detached: true, stdio: ['ignore', 'ignore', 'inherit'] },
          );
          child.once('error', reject);
          child.once('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error('native supervisor failed'));
          });
        });
      },
    },
  },
  evidence(value) {
    const key = value.attempt ?? 'controller';
    const state = JSON.stringify([
      value.status?.disk,
      value.result?.receipt,
      value.infrastructure,
      value.error,
    ]);
    if (reported.get(key) === state) return;
    reported.set(key, state);
    console.log(JSON.stringify(value));
  },
});
const ready = join(root, 'ready.json');
// The endpoint directory may be on a different volume from the state.
const staged = join(root, `ready-${endpointRoot.split('/').at(-1)}.json`);
writeFileSync(staged, JSON.stringify({ pid: process.pid, path: bridge.path }), {
  mode: 0o600,
  flag: 'wx',
});
renameSync(staged, ready);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    await bridge.close();
    process.exit(0);
  });
}
