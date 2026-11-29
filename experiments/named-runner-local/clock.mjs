import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { requireThat } from './store.mjs';

export function hostClock(macHelper) {
  if (process.platform === 'linux') {
    return () =>
      sample(
        readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
        Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000,
      );
  }
  requireThat(process.platform === 'darwin' && macHelper, 'sleep-inclusive clock unavailable');
  return () => {
    const [boot, milliseconds] = execFileSync(macHelper, {
      encoding: 'utf8',
      timeout: 1000,
      maxBuffer: 256,
    })
      .trim()
      .split(' ');
    return sample(boot, Number(milliseconds));
  };
}

function sample(boot, milliseconds) {
  requireThat(
    /^[a-f0-9-]{36}$/i.test(boot) && Number.isFinite(milliseconds) && milliseconds >= 0,
    'invalid host clock',
  );
  return { boot, now: Math.floor(milliseconds) };
}

export function leaseIsLive(lease, sample, floor = lease.issued) {
  return (
    sample.boot === lease.boot &&
    sample.now >= floor &&
    sample.now >= lease.issued &&
    sample.now < lease.until
  );
}
