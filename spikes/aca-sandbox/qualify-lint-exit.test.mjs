import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chownSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  SANDBOX_GOAL_SUPERVISOR_ENV,
  sandboxGoalProcess,
  sandboxGoalRoot,
  sandboxGoalSupervisor,
} from '../../packages/daemon/src/containers/sandbox-goal-process.ts';
import { fixtureId, maxReceiptBytes } from './observe-lint-exit.mjs';

// Run in a disposable Linux guest, not on the host. No provider/daemon is used.
const python = '/usr/bin/python3';
const maxOutputBytes = 512;
const budgetMs = 10_000;
const unknown = { kind: 'unknown' };
const observerModule = new URL('./observe-lint-exit.mjs', import.meta.url).href;
const lint = `import os,pathlib,sys,time
assert os.getresuid()==(1000,)*3 and os.getresgid()==(1000,)*3 and os.getgroups()==[]
assert os.getcwd()==sys.argv[1] and os.environ['LINT_FIXTURE']=='synthetic'
assert os.environ['HOME']=='/home/autopod' and os.environ['USER']=='autopod'
private=pathlib.Path(sys.argv[2])
for attempt in (lambda: (private/'state.json').read_bytes(), lambda: (private/'forged').touch()):
    try: attempt()
    except PermissionError: pass
    else: raise AssertionError('worker accessed supervisor state')
with open('starts','a') as marker: marker.write('started\\n')
while not os.path.exists('release'): time.sleep(0.025)
print('stdout-head'+'o'*32768+'stdout-tail')
print('stderr-head'+'e'*32768+'stderr-tail',file=sys.stderr)
sys.exit(0 if pathlib.Path('source.txt').read_bytes()==b'clean\\n' else 7)
`;
// The transport shim forwards exactly one detach, then withholds its successful
// acknowledgement. It doesn't invent a lint result or stay alive to observe it.
const loseAck = `import os,subprocess,sys
subprocess.run([sys.executable,'-I',sys.argv[1],'--detach'],check=True)
os._exit(75)
`;

before(() => {
  assert(process.platform === 'linux' && process.getuid() === 0, 'use the disposable Linux guest');
  mkdirSync('/workspace', { mode: 0o755 }); // Exclusive: never use an existing workspace.
});

function stage(name, source, remainingMs = budgetMs) {
  const identity = sandboxGoalProcess(fixtureId, randomUUID());
  const root = sandboxGoalRoot(identity);
  mkdirSync(root, { mode: 0o700 });
  const cwd = join('/workspace', name);
  mkdirSync(cwd, { mode: 0o755 });
  chownSync(cwd, 1000, 1000);
  writeFileSync(join(cwd, 'source.txt'), source);
  const script = join(root, 'supervisor.py');
  writeFileSync(
    script,
    sandboxGoalSupervisor(
      identity,
      [python, '-I', '-c', lint, cwd, root],
      cwd,
      { LINT_FIXTURE: 'synthetic' },
      false,
      { maxOutputBytes, deadlineMs: Date.now() + remainingMs },
    ),
    { mode: 0o700, flag: 'wx' },
  );
  return { identity, root, cwd, script };
}

function dispatch({ identity, root, script }) {
  // Persist the exact identity before making one send. An existing journal is
  // unknown, not authority to send. A fresh observer cannot call this helper.
  writeFileSync(join(root, 'dispatched.json'), JSON.stringify(identity), {
    mode: 0o600,
    flag: 'wx',
    flush: true,
  });
  const dropped = spawnSync(python, ['-I', '-c', loseAck, script], {
    env: SANDBOX_GOAL_SUPERVISOR_ENV,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 1024,
  });
  assert.ifError(dropped.error);
  assert.equal(dropped.status, 75, dropped.stderr);
  assert.equal(dropped.stdout, '');
}

function observe({ identity }) {
  const call = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { observeFixtureExit } from ${JSON.stringify(observerModule)};
       console.log(JSON.stringify(observeFixtureExit(process.argv[1])));`,
      identity.execId,
    ],
    { encoding: 'utf8', timeout: 1500, maxBuffer: 1024 },
  );
  assert.ifError(call.error);
  assert.equal(call.status, 0, call.stderr);
  return JSON.parse(call.stdout);
}

async function until(read, timeout = 3000) {
  const end = performance.now() + timeout;
  do {
    try {
      const value = read();
      if (value) return value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await sleep(25);
  } while (performance.now() < end);
  assert.fail('fixture evidence not observed before deadline');
}

for (const [source, exitCode] of [
  ['clean\n', 0],
  ['bad\n', 7],
]) {
  test(`lost detach acknowledgement: proves real lint exit ${exitCode} to fresh observers`, async () => {
    const fixture = stage(`case-${exitCode}`, source);
    const { cwd, root, identity } = fixture;
    assert.deepEqual(observe(fixture), unknown); // Not yet dispatched; nothing to read.
    dispatch(fixture);
    const starts = join(cwd, 'starts');
    await until(() => readFileSync(starts, 'utf8') === 'started\n');
    assert.equal(statSync(starts).uid, 1000);
    assert.equal(statSync(starts).gid, 1000);
    assert.deepEqual(observe(fixture), unknown); // Started child still held by the test barrier.
    writeFileSync(join(cwd, 'release'), '');
    const proof = await until(() => {
      const observation = observe(fixture);
      return observation.kind === 'exited' && observation;
    });
    const raw = readFileSync(identity.pidPath);
    assert.deepEqual(proof, {
      kind: 'exited',
      exitCode,
      receiptSha256: createHash('sha256').update(raw).digest('hex'),
    });
    assert.deepEqual(observe(fixture), proof); // Separate process, same receipt fingerprint.
    assert.deepEqual(readFileSync(identity.pidPath), raw);
    assert.throws(() => dispatch(fixture), { code: 'EEXIST' }); // Refused before another send.
    assert.equal(readFileSync(starts, 'utf8'), 'started\n');
    assert.throws(() => statSync(join(root, 'stop')), { code: 'ENOENT' });
    assert.throws(() => statSync(join(root, 'forged')), { code: 'ENOENT' });
    assert(raw.length <= maxReceiptBytes);
    const state = JSON.parse(raw);
    const stdout = Buffer.from(state.output.stdout, 'base64');
    const stderr = Buffer.from(state.output.stderr, 'base64');
    assert.equal(stdout.length + stderr.length, maxOutputBytes);
    assert.match(stdout.toString(), /^stdout-head.*stdout-tail\n$/);
    assert.match(stderr.toString(), /^stderr-head.*stderr-tail\n$/);
  });
}

test('a dispatched identity with missing, malformed, or wrong receipt stays unknown', () => {
  // Adversarial observation fixture only: no supervisor is sent for this ID.
  // Put the faults at the same path a restarted observer would really read.
  const fixture = stage('bad-evidence', 'clean\n');
  const { identity, root } = fixture;
  const journal = join(root, 'dispatched.json');
  writeFileSync(journal, JSON.stringify(identity), { mode: 0o600, flag: 'wx' });
  assert.deepEqual(observe(fixture), unknown);
  const terminal = {
    execId: identity.execId,
    observedExit: true,
    childStarted: true,
    exitCode: 0,
    timedOut: false,
  };
  for (const raw of [
    '{',
    JSON.stringify({ ...terminal, execId: randomUUID() }),
    JSON.stringify({ ...terminal, childStarted: false }),
    JSON.stringify(terminal).padEnd(maxReceiptBytes + 1, ' '),
  ]) {
    writeFileSync(identity.pidPath, raw, { mode: 0o600 });
    assert.deepEqual(observe(fixture), unknown);
    assert.equal(readFileSync(identity.pidPath, 'utf8'), raw);
  }
  writeFileSync(identity.pidPath, JSON.stringify(terminal));
  writeFileSync(journal, JSON.stringify({ ...identity, containerId: 'other-resource' }));
  assert.deepEqual(observe(fixture), unknown); // Correct receipt ID cannot override lost ownership.
  assert.throws(() => statSync(join(fixture.cwd, 'starts')), { code: 'ENOENT' });
  assert.throws(() => statSync(join(root, 'stop')), { code: 'ENOENT' });
});

test('known gap: an already-expired detach can start a child; timeout is not a lint verdict', async () => {
  const fixture = stage('expired', 'clean\n', -1000);
  dispatch(fixture);
  const state = await until(() => {
    const value = JSON.parse(readFileSync(fixture.identity.pidPath, 'utf8'));
    return value.observedExit && value;
  });
  // The shipped implementation checks the deadline in its post-Popen loop.
  // A future validation launch must fence a delayed provider start before Popen.
  assert.equal(state.childStarted, true);
  assert.equal(state.timedOut, true);
  assert.deepEqual(observe(fixture), unknown);
});
