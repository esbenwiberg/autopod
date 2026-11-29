import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpc } from '../../experiments/named-runner-local/control.mjs';
import { waitFor } from '../../experiments/named-runner-local/main.mjs';
import { fixture } from '../../experiments/named-runner-local/store.mjs';

const worker = fileURLToPath(new URL('./process.mjs', import.meta.url));

export function rig(t) {
  const root = mkdtempSync(join(realpathSync('/tmp'), 'apnr-test-'));
  const children = [];
  function launch(args, bootFile) {
    const child = fork(worker, [...args, bootFile ?? '']);
    const finished = once(child, 'exit');
    children.push({ child, finished });
    return { child, finished };
  }
  t.after(async () => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.allSettled(children.map(({ finished }) => finished));
    rmSync(root, { recursive: true });
  });
  return {
    root,
    async controller(mode = 'normal', bootFile) {
      const process = launch(['controller', root, mode, ''], bootFile);
      const path = await Promise.race([
        once(process.child, 'message').then(([path]) => path),
        process.finished.then(() => {
          throw new Error('controller exited before listening');
        }),
      ]);
      const call = (op, args) => rpc(path, { op, ...args });
      return { ...process, path, call };
    },
    runner(enrollment, binding, duration, bootFile) {
      return launch(
        ['runner', root, '', JSON.stringify({ enrollment, binding, duration })],
        bootFile,
      );
    },
    crashDelete(enrollment, binding, checkpoint) {
      return launch(['delete', root, checkpoint, JSON.stringify({ enrollment, binding })]);
    },
  };
}

export const claim = (control, enrollment, extra) =>
  control.call('claim', { ...enrollment, attempt: randomUUID(), os: 'linux', fixture, ...extra });

export const status = (control, binding) => control.call('status', { binding });

export const sealed = (control, binding) =>
  waitFor(async () => (await status(control, binding)).seal);
