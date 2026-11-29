import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixtureOutput } from './store.mjs';

export function managedGuest(child, result) {
  // Close follows both child exit and stdio closure. Spawn failure also emits
  // close, but never supplies a result.
  const closed = new Promise((resolve) => child.once('close', resolve));
  child.on('error', () => {});
  return { closed, result, stop: () => child.kill('SIGKILL') };
}

// Portable tests exercise process ownership and custody. Native Tart supplies
// the VM boundary using the same supervisor and control protocol.
export const portable = {
  launch: 'portable-process-v1',
  prepare(disk) {
    writeFileSync(join(disk, 'fixture-disk'), 'portable fixture storage\n', { flag: 'wx' });
  },
  start(disk) {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      const fs = require('node:fs');
      fs.writeFileSync('started', String(process.pid), { flag: 'wx' });
      process.send(${JSON.stringify(fixtureOutput)});
      process.on('disconnect', () => process.exit(1));
      setInterval(() => {}, 1000);
    `,
      ],
      { cwd: disk, env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    );
    const result = new Promise((resolve) => {
      child.once('message', resolve);
      child.once('close', () => resolve(undefined));
    });
    return managedGuest(child, result);
  },
};
