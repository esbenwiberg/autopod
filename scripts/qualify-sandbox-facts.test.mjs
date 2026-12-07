import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from './lib/native-sandbox-qualification.mjs';
import { buildAdapter } from './qualify-native-sandbox.mjs';
import {
  checkArtifact,
  fixtureBytes,
  observeTransport,
  selectTarget,
} from './qualify-sandbox-facts.mjs';

const daemon = fileURLToPath(new URL('../packages/daemon/', import.meta.url));
const require = createRequire(join(daemon, 'package.json'));
const target = {
  subscriptionId: '00000000-0000-0000-0000-000000000000',
  resourceGroup: 'offline-rg',
  location: 'northeurope',
  sandboxGroup: 'offline-group',
  readyDiskImageId: 'offline-image',
  image: `offline.azurecr.io/test@sha256:${'a'.repeat(64)}`,
  imagePullIdentityResourceId:
    '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/offline-rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/offline-pull',
};
const id = 'offline-sandbox';
const artifactHash = '12f0863c91ff4203ba74fbf1e13c23b2e823eb3e5d60b9bc326a915cf293ef04';

let directory;
let adapter;
before(async () => {
  mkdirSync(join(daemon, '.turbo'), { recursive: true });
  directory = mkdtempSync(join(daemon, '.turbo/facts-test-'));
  adapter = require((await buildAdapter(directory)).outfile);
});
after(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test('default invocation and an unselected target refuse before Azure or bundle setup', () => {
  const script = fileURLToPath(new URL('./qualify-sandbox-facts.mjs', import.meta.url));
  const omitted = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(omitted.status, 2);
  assert.match(omitted.stderr, /Usage:/);
  assert.equal(omitted.stdout, '');
  assert.throws(() => selectTarget(target));
  const selected = { ...target, confirm: 'dedicated-empty-facts-sandbox-group' };
  assert.deepEqual(selectTarget(selected), target);
  assert.throws(() => selectTarget({ ...selected, podId: id }));
  assert.throws(() => selectTarget({ ...selected, image: 'offline.azurecr.io/test:latest' }));
});

async function exercise({
  name,
  stdout = '',
  exitCode = 0,
  dropAck = false,
  receiptMode,
  forbiddenAt,
}) {
  const probe = { launchCount: 0, dropAck };
  const calls = [];
  let requests = 0;
  let stagedId;
  let terminal;
  const send = async (url, init) => {
    requests++;
    assert(new URL(url).pathname.endsWith(`/sandboxes/${id}/executeShellCommand`));
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body);
    assert.equal(body.user, 'root');
    const command = body.command;
    const execId = /\/run\/autopod-goal-exec-([a-f0-9-]{36})/.exec(command)?.[1];
    if (command.includes('os.mkdir(root,0o700)')) {
      calls.push('stage');
      stagedId = execId;
      const payload = JSON.parse(Buffer.from(/[A-Za-z0-9+/=]{300,}/.exec(command)[0], 'base64'));
      assert.equal(payload.execId, stagedId);
      assert.deepEqual(payload.command.slice(0, 3), ['/usr/bin/python3', '-I', '-c']);
      assert.equal(Buffer.from(payload.command[4], 'base64').toString(), `offline/${name}`);
      assert.match(payload.command[3], /libc\.syscall\(437/);
      assert.equal(payload.buffered.maxOutputBytes, 512);
      if (forbiddenAt === 'stage') return new Response(null, { status: 403 });
    } else {
      assert(stagedId);
      assert.equal(execId, stagedId);
    }
    if (command.endsWith('/supervisor.py --detach')) {
      calls.push('launch');
      terminal = JSON.stringify({
        execId: receiptMode === 'mismatched' ? 'wrong-attempt' : execId,
        observedExit: true,
        childStarted: true,
        timedOut: false,
        exitCode,
        output: { stdout: Buffer.from(stdout).toString('base64'), stderr: '' },
      });
      if (forbiddenAt === 'launch') return new Response(null, { status: 403 });
    } else if (command.endsWith('/state.json')) {
      calls.push('read');
      assert(terminal, 'read must follow launch');
      return Response.json({ exitCode: 0, stdout: receiptMode === 'missing' ? 'null' : terminal });
    } else if (command.endsWith('/stop')) {
      calls.push('stop');
    } else {
      assert(command.includes('os.mkdir(root,0o700)'), 'unexpected shell request');
    }
    return Response.json({ exitCode: 0 });
  };
  const logger = { child: () => logger, info() {}, warn() {}, error() {}, debug() {} };
  const client = new adapter.AzureSandboxApiClient(
    {
      ...target,
      assumeGroupExists: true,
      credential: { getToken: async () => ({ token: 'offline-placeholder' }) },
      fetch: observeTransport(
        send,
        () => probe,
        () => {},
      ),
    },
    logger,
  );
  const manager = new adapter.SandboxContainerManager(client, logger, { defaultTier: 'S' });
  await checkArtifact(manager, id, `offline/${name}`, probe, () => {});
  assert.equal(requests, calls.length, 'only supervisor requests should reach the transport');
  assert.equal(probe.replayBlocked, undefined);
  if (forbiddenAt === 'stage') {
    assert.equal(probe.stageHttpStatus, 403);
    assert.equal(probe.launchCount, 0);
    assert.equal(probe.execId, undefined);
    assert.equal(probe.terminalReceiptSha256, undefined);
    assert.deepEqual(calls, ['stage', 'stage']);
    return probe.result;
  }
  assert.equal(probe.launchCount, 1);
  if (forbiddenAt === 'launch') assert.equal(probe.launchHttpStatus, 403);
  assert.deepEqual(calls.slice(0, 3), ['stage', 'launch', 'read']);
  assert.equal(calls.filter((call) => call === 'launch').length, 1);
  assert.equal(probe.execId, stagedId);
  if (dropAck) assert.equal(probe.ackDropped, true);
  if (!receiptMode) assert.equal(probe.terminalReceiptSha256, sha256(terminal));
  else {
    assert.equal(probe.terminalReceiptSha256, undefined);
    assert.equal(
      probe.receiptObservation,
      receiptMode === 'missing' ? 'absent' : 'invalid-or-mismatched',
    );
    assert.deepEqual(probe.interruption, {
      code: 'EXEC_EXIT_UNVERIFIED',
      cause: receiptMode === 'missing' ? 'timeout' : 'cancelled',
      termination: 'unverified',
    });
  }
  return probe.result;
}

test('shipped adapter recovers the exact known-byte result after losing the launch ack', async () => {
  assert.equal(sha256(fixtureBytes), artifactHash);
  const result = await exercise({
    name: 'present',
    stdout: `sha256:${artifactHash}\n`,
    dropAck: true,
  });
  assert.deepEqual(result, { kind: 'present', hash: artifactHash });
});

test('empty staging 403s leave proof unavailable with typed non-dispatch evidence', async () => {
  assert.deepEqual(await exercise({ name: 'present', forbiddenAt: 'stage' }), {
    kind: 'unavailable',
    nonDispatch: { boundary: 'wrapper-staging' },
  });
});

test('an exact terminal receipt recovers proof after an empty detach 403', async () => {
  assert.deepEqual(
    await exercise({
      name: 'present',
      stdout: `sha256:${artifactHash}\n`,
      forbiddenAt: 'launch',
    }),
    { kind: 'present', hash: artifactHash },
  );
});

test('shipped probe interpretation separates genuine absence from unavailable proof', async () => {
  assert.deepEqual(await exercise({ name: 'missing', stdout: 'missing\n' }), { kind: 'missing' });
  for (const name of ['unavailable', 'private']) {
    assert.deepEqual(await exercise({ name, exitCode: 2 }), { kind: 'unavailable' });
  }
});

test('a duplicate detach cannot reach the transport after the first ack is lost', async () => {
  const probe = { launchCount: 0, dropAck: true };
  let sent = 0;
  const send = observeTransport(
    async () => {
      sent++;
      return Response.json({ exitCode: 0 });
    },
    () => probe,
    () => {},
  );
  const url = 'https://offline.invalid/sandboxes/fixture/executeShellCommand';
  const init = {
    method: 'POST',
    body: JSON.stringify({
      user: 'root',
      command:
        'exec python3 -I /run/autopod-goal-exec-00000000-0000-0000-0000-000000000001/supervisor.py --detach',
    }),
  };
  await assert.rejects(send(url, init), /dropped-launch-ack/);
  await assert.rejects(send(url, init), /unexpected-second-launch/);
  assert.equal(sent, 1);
  assert.equal(probe.replayBlocked, true);
});

test('a mismatched terminal receipt leaves the artifact result unknown', async () => {
  assert.deepEqual(
    await exercise({ name: 'present', forbiddenAt: 'launch', receiptMode: 'mismatched' }),
    { kind: 'unknown' },
  );
});

test('a missing receipt stays unknown through the shipped observation and cleanup deadlines', {
  timeout: 25_000,
}, async () => {
  assert.deepEqual(
    await exercise({ name: 'present', forbiddenAt: 'launch', receiptMode: 'missing' }),
    { kind: 'unknown' },
  );
});
