import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hostClock } from './clock.mjs';
import { listen, rpc } from './control.mjs';
import { portable } from './portable.mjs';
import { removeReleased, supervise } from './runner.mjs';
import { bodyLimit, fixture, fixtureOutput, requireThat, runnerIds } from './store.mjs';

export async function waitFor(check, timeout = 10000) {
  const deadline = performance.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(25);
  } while (performance.now() < deadline);
  throw new Error('timed out waiting for fixture state');
}

export async function demo(runner, driver, clock, start, duration) {
  requireThat(runnerIds.includes(runner), 'choose macbook or mini');
  const root = mkdtempSync(join(tmpdir(), 'apnr-'));
  let daemon;
  try {
    daemon = await listen(root, driver.launch, { clock });
    const enrollment = await rpc(daemon.path, { op: 'enroll', runner });
    const { binding } = await rpc(daemon.path, { op: 'claim', ...enrollment, os: 'linux', fixture });
    const request = (op, extra) => rpc(daemon.path, { op, binding, ...extra });
    const supervised = start(root, enrollment, binding, duration);
    // Surface a startup failure while the status poll is pending.
    supervised.catch(() => {});
    await Promise.race([
      waitFor(async () => (await request('status')).seal, duration),
      supervised.then(() => { throw new Error('guest stopped before the fixture sealed'); }),
    ]);
    // Restart the private controller during handoff. Tests exercise raw partial
    // bodies and the crash window after durable commit independently.
    await daemon.close();
    daemon = await listen(root, driver.launch, { clock });
    const receipt = await request('accept', { bytes: fixtureOutput });
    const replay = await request('accept', { bytes: fixtureOutput });
    requireThat(receipt.receipt === replay.receipt, 'receipt changed on replay');
    await supervised;
    const stopped = await request('status');
    requireThat(stopped.phase === 'stopped' && !stopped.released, 'guest custody not confirmed');
    console.log(JSON.stringify({ root, binding, receipt, status: stopped }, null, 2));
    console.log('Guest storage retained. Inspect status, then authorize an exact release separately.');
    return { root, binding, enrollment };
  } catch (error) {
    console.error('Inspect retained state at', root);
    throw error;
  } finally {
    await daemon?.close();
  }
}

export function runPortableSupervisor(root, enrollment, binding, duration) {
  const child = spawn(process.execPath, [
    fileURLToPath(import.meta.url), 'run', root, JSON.stringify(enrollment), JSON.stringify(binding),
    String(duration),
  ], { stdio: ['ignore', 'ignore', 'inherit'] });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`runner exited with code ${code}`));
    });
  });
}

function parseJson(value) {
  requireThat(typeof value === 'string' && Buffer.byteLength(value) <= bodyLimit, 'invalid input');
  return JSON.parse(value);
}

async function main([command, ...args]) {
  switch (command) {
    case 'demo':
      await demo(args[0], portable, hostClock(), runPortableSupervisor, 2500);
      break;
    case 'serve': {
      const server = await listen(args[0], portable.launch);
      console.log(server.path);
      break;
    }
    case 'rpc':
      console.log(JSON.stringify(await rpc(args[0], parseJson(args[1]))));
      break;
    case 'run':
      await supervise(args[0], parseJson(args[1]), parseJson(args[2]), portable, hostClock(),
        Number(args[3]));
      break;
    case 'delete':
      console.log(JSON.stringify(removeReleased(args[0], parseJson(args[1]), parseJson(args[2]))));
      break;
    default:
      throw new Error('choose demo, serve, rpc, run or delete');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
