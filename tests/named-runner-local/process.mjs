import { readFileSync } from 'node:fs';
import { hostClock } from '../../experiments/named-runner-local/clock.mjs';
import { listen } from '../../experiments/named-runner-local/control.mjs';
import { portable } from '../../experiments/named-runner-local/portable.mjs';
import { removeReleased, supervise } from '../../experiments/named-runner-local/runner.mjs';
import { openStore } from '../../experiments/named-runner-local/store.mjs';

const [role, root, mode, extra, bootFile] = process.argv.slice(2);
const realClock = hostClock();
const clock = () => {
  const sample = realClock();
  if (!bootFile) return sample;
  return { ...sample, boot: readFileSync(bootFile, 'utf8') || sample.boot };
};
if (role === 'controller') {
  const daemon = await listen(root, portable.launch, {
    clock,
    afterOperation(request, reply) {
      if (mode === 'commit-crash' && request?.op === 'accept' && reply.ok) {
        process.kill(process.pid, 'SIGKILL');
      }
    },
  });
  // Exercise a controller suspended even while SQLite's writer lock is held.
  const { db } = openStore(root);
  process.on('message', (message) => {
    if (message === 'lock') {
      db.exec('BEGIN IMMEDIATE');
      process.send('locked');
    } else if (message === 'unlock') {
      db.exec('ROLLBACK');
      process.send('unlocked');
    }
  });
  process.send(daemon.path);
} else if (role === 'runner') {
  const { enrollment, binding, duration } = JSON.parse(extra);
  await supervise(root, enrollment, binding, portable, clock, duration);
  process.disconnect();
} else {
  const { enrollment, binding } = JSON.parse(extra);
  removeReleased(root, enrollment, binding, { [mode]: () => process.kill(process.pid, 'SIGKILL') });
  process.disconnect();
}
