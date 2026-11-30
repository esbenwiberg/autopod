import assert from 'node:assert/strict';
import { execFileSync, fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const packageDir = fileURLToPath(new URL('../../packages/runner-agent/', import.meta.url));
const fixtureSource = fileURLToPath(new URL('./fixture.c', import.meta.url));
const supervisorSource = fileURLToPath(new URL('./supervisor.mjs', import.meta.url));
const binding = 'device enrollment attempt allocation launch resource';

function alive(pid) {
  try {
    return process.kill(pid, 0);
  } catch (error) {
    assert.equal(error.code, 'ESRCH');
    return false;
  }
}

async function eventually(predicate, timeout = 3000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = predicate();
    if (value) return value;
    await delay(15);
  }
  assert.fail('process observation exceeded the test deadline');
}

test('independent lease process boundary', { timeout: 30000 }, async (t) => {
  const build = mkdtempSync(join(tmpdir(), 'runner-lease-build-'));
  t.after(() => rmSync(build, { recursive: true, force: true }));
  execFileSync('sh', [join(packageDir, 'build.sh'), build]);
  const fixture = join(build, 'fixture');
  execFileSync(process.env.CC ?? 'cc', [
    '-std=c11',
    '-D_GNU_SOURCE',
    '-D_DARWIN_C_SOURCE',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-I',
    packageDir,
    fixtureSource,
    join(build, 'librunner-lease.a'),
    '-o',
    fixture,
  ]);
  const product = join(build, 'autopod-runner-watchdog');
  const refusal = spawnSync(product, [], { encoding: 'utf8' });
  assert.equal(refusal.status, 1);
  assert.match(refusal.stderr, /no qualified Tart lifecycle linked/);

  const peer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const peerExit = once(peer, 'exit');
  t.after(async () => {
    peer.kill('SIGKILL');
    await peerExit;
  });

  function grant({ identity = binding, sequence = 1, duration = 1500, age = 0 } = {}) {
    const sample = execFileSync(product, ['--check-clock'], { encoding: 'utf8' });
    const [, boot, ms] = sample.match(/boot=([\w-]+) milliseconds=(\d+)/);
    const issued = Number(ms) - age;
    return `APLEASE1 ${identity} ${boot} ${sequence} ${issued} ${issued + duration}\n`;
  }

  function slot(ctx) {
    const cwd = mkdtempSync(join(tmpdir(), 'runner-lease-slot-'));
    ctx.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, 'retained-disk'), Buffer.from([0, 25, 255]));
    return cwd;
  }

  function submit(ctx, cwd, ...args) {
    const child = fork(supervisorSource, [fixture, cwd, ...args], { execArgv: [] });
    const exited = once(child, 'exit');
    const result = exited.then(([code, signal]) => ({ code, signal }));
    let watchdog;
    child.on('message', (message) => {
      watchdog = message;
    });
    ctx.after(async () => {
      child.kill('SIGKILL');
      await exited;
    });
    return {
      child,
      result,
      send: (frame) => child.send(frame),
      finished: async (code) => {
        assert.deepEqual(await result, { code: 0, signal: null });
        assert.deepEqual(watchdog, { code, signal: null });
      },
    };
  }

  const marker = (cwd) => join(cwd, 'started');
  const arm = (cwd) => join(cwd, 'lease.arm');
  const started = (cwd) =>
    eventually(() => {
      if (!existsSync(marker(cwd))) return false;
      return Number(readFileSync(marker(cwd), 'utf8').trim());
    });
  const retained = (cwd) =>
    assert.deepEqual(readFileSync(join(cwd, 'retained-disk')), Buffer.from([0, 25, 255]));

  await t.test('deadline expires while submitter is stopped and leaves a peer alive', async (ctx) => {
    const cwd = slot(ctx);
    const submitter = submit(ctx, cwd);
    const first = grant({ duration: 1800 });
    submitter.send(first);
    const pid = await started(cwd);
    assert.equal(readFileSync(arm(cwd), 'utf8'), first);
    assert.equal(alive(pid), true);
    assert.equal(submitter.child.kill('SIGSTOP'), true);
    await eventually(() => !alive(pid));
    assert.equal(alive(submitter.child.pid), true);
    assert.equal(alive(peer.pid), true);
    retained(cwd);
    submitter.child.kill('SIGCONT');
    await submitter.finished(0);
  });

  await t.test('supervisor death stops an owned child before a long grant expires', async (ctx) => {
    const cwd = slot(ctx);
    const submitter = submit(ctx, cwd);
    submitter.send(grant({ duration: 10000 }));
    const pid = await started(cwd);
    assert.equal(alive(pid), true);
    submitter.child.kill('SIGKILL');
    assert.deepEqual(await submitter.result, { code: null, signal: 'SIGKILL' });
    await eventually(() => !alive(pid));
    retained(cwd);
  });

  await t.test('renewal extends the running grant and replay stops the same child', async (ctx) => {
    const cwd = slot(ctx);
    const submitter = submit(ctx, cwd);
    submitter.send(grant({ duration: 1200 }));
    const pid = await started(cwd);
    const renewal = grant({ sequence: 2, duration: 6000 });
    submitter.send(renewal);
    await delay(1300);
    assert.equal(alive(pid), true);
    submitter.send(renewal);
    await eventually(() => !alive(pid));
    await submitter.finished(0);
    assert.equal(readFileSync(marker(cwd), 'utf8'), `${pid}\n`);
    retained(cwd);
  });

  await t.test('cancellation and a foreign boot stop an owned child', async (ctx) => {
    for (const command of ['cancel', 'foreign boot']) {
      const cwd = slot(ctx);
      const submitter = submit(ctx, cwd);
      submitter.send(grant({ duration: 10000 }));
      const pid = await started(cwd);
      assert.equal(alive(pid), true);
      const frame =
        command === 'cancel'
          ? 'CANCEL\n'
          : grant({ sequence: 2, duration: 11000 }).replace(
              / [\da-f-]{36} /i,
              ' 00000000-0000-0000-0000-000000000000 ',
            );
      submitter.send(frame);
      await eventually(() => !alive(pid));
      await submitter.finished(0);
      retained(cwd);
    }
  });

  await t.test('old, replacement and ambiguous claims cannot start or clear a slot', async (ctx) => {
    const cwd = slot(ctx);
    const submitter = submit(ctx, cwd);
    const first = grant({ duration: 6000 });
    submitter.send(first);
    const pid = await started(cwd);

    const duplicate = submit(ctx, cwd);
    duplicate.send(first);
    await duplicate.finished(1);
    assert.equal(alive(pid), true);

    const replacement = submit(ctx, cwd, 'replacement');
    replacement.send(grant({ identity: binding.replace('enrollment', 'replacement') }));
    await replacement.finished(1);
    assert.equal(alive(pid), true);

    submitter.send(grant({ identity: binding.replace('launch', 'other'), sequence: 2 }));
    await eventually(() => !alive(pid));
    await submitter.finished(0);
    const restart = submit(ctx, cwd);
    restart.send(grant());
    await restart.finished(1);
    assert.equal(readFileSync(arm(cwd), 'utf8'), first);
    assert.equal(readFileSync(marker(cwd), 'utf8'), `${pid}\n`);
    retained(cwd);

    const uncertain = slot(ctx);
    writeFileSync(arm(uncertain), 'partial arm');
    const interrupted = submit(ctx, uncertain);
    interrupted.send(grant());
    await interrupted.finished(1);
    assert.equal(existsSync(marker(uncertain)), false);
    assert.equal(readFileSync(arm(uncertain), 'utf8'), 'partial arm');
    retained(uncertain);

    const expired = slot(ctx);
    const stale = submit(ctx, expired);
    stale.send(grant({ age: 5000 }));
    await stale.finished(1);
    assert.equal(existsSync(arm(expired)), false);
    assert.equal(existsSync(marker(expired)), false);
    retained(expired);
    assert.equal(alive(peer.pid), true);
  });
});
