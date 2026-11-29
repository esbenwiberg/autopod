import { readFileSync } from 'node:fs';
import { hostClock } from '../../experiments/named-runner-local/clock.mjs';
import { listen } from '../../experiments/named-runner-local/control.mjs';
import { portable } from '../../experiments/named-runner-local/portable.mjs';
import { removeReleased, supervise } from '../../experiments/named-runner-local/runner.mjs';

const [role, root, mode, extra] = process.argv.slice(2);
const realClock = hostClock();
const clock = () => {
  const sample = realClock();
  if (!process.env.TEST_BOOT_FILE) return sample;
  return { ...sample, boot: readFileSync(process.env.TEST_BOOT_FILE, 'utf8') || sample.boot };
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
