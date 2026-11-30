import assert from 'node:assert/strict';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { pinnedJob } from '../../experiments/named-runner-local/staging-state.mjs';
import { staging } from './staging-fixture.mjs';

test('private socket, offline queue and independently denied enrollment paths', async (t) => {
  const s = await staging(t);
  assert.equal(statSync(dirname(s.controller.path)).mode & 0o777, 0o700);
  const socket = statSync(s.controller.path);
  assert.equal(socket.mode & 0o777, 0o600);
  assert.ok(socket.isSocket());
  const { attempt } = await s.submit('offline');
  assert.deepEqual(await s.submit('offline'), { attempt });
  assert.deepEqual(await s.status(attempt), {
    sequence: 1,
    status: 'queued',
    availability: 'offline',
    outcome: 'pending',
    disk: 'none',
    startUnresolved: false,
    releaseAuthorized: false,
  });
  for (const job of [
    { runner: 'mini' },
    { runner: 'unlisted-runner' },
    { runner: 'MacBook' },
    { command: 'shell' },
    { target: 'linux/amd64' },
    { config: 'latest' },
    { sha: 'a'.repeat(40) },
    { sourceDigest: 'a'.repeat(64) },
  ]) {
    await assert.rejects(
      s.admin({ op: 'submit', key: 'offline', job: { ...pinnedJob, ...job } }),
      /unsupported submission/,
    );
  }
  await assert.rejects(s.claim(), /device session denied/);
  await assert.rejects(s.admin({ op: 'issue', runner: 'mini' }), /cannot pair/);
  const expired = await s.issue();
  await s.admin({ test: 'expire' });
  await assert.rejects(
    s.request('pair', { code: expired.code, runner: 'macbook' }),
    /pairing denied/,
  );
  const { code } = await s.issue();
  await assert.rejects(s.request('pair', { code, runner: 'mini' }), /pairing denied/);
  await assert.rejects(
    s.request('pair', { code: '0'.repeat(64), runner: 'macbook' }),
    /pairing denied/,
  );
  const auth = await s.request('pair', { code, runner: 'macbook' });
  await assert.rejects(s.request('pair', { code, runner: 'macbook' }), /pairing denied/);
  await assert.rejects(
    s.request('authenticate', { ...auth, deviceId: 'MacBook' }),
    /authentication denied/,
  );
  await assert.rejects(
    s.request('authenticate', { ...auth, credential: '0'.repeat(64) }),
    /authentication denied/,
  );
  await s.request('authenticate', auth);
  await assert.rejects(s.request('claim', { runner: 'mini' }), /runner identity mismatch/);
  const assignment = await s.claim();
  assert.equal(assignment.binding.attempt, attempt);
  assert.deepEqual(assignment.job, pinnedJob);
  await s.submit('next');
  assert.deepEqual(await s.claim(), assignment);
  for (const key of Object.keys(assignment.binding)) {
    await assert.rejects(
      s.request('start', { binding: { ...assignment.binding, [key]: 'other' } }),
      /allocation identity mismatch/,
    );
  }
  await assert.rejects(
    s.request('release', { binding: assignment.binding }),
    /unknown runner operation/,
  );
  await s.admin({ op: 'revoke', deviceId: auth.deviceId });
  await assert.rejects(s.claim(), /IPC disconnected/);
  await s.controller.crash();
  await s.restartController();
  await s.connect();
  await assert.rejects(s.request('authenticate', auth), /authentication denied/);
  assert.equal((await s.status(attempt)).availability, 'revoked');
  const replacement = await s.enroll();
  assert.notEqual(replacement.deviceId, auth.deviceId);
  const reassigned = await s.claim();
  assert.equal(reassigned.binding.attempt, attempt);
  assert.notEqual(reassigned.binding.generation, assignment.binding.generation);
  assert.notEqual(reassigned.binding.allocation, assignment.binding.allocation);
  await assert.rejects(s.request('start', { binding: assignment.binding }), /identity mismatch/);
});

test('reject malformed and oversized wire input without affecting another client', async (t) => {
  const s = await staging(t);
  for (const input of ['not JSON\n', ' '.repeat(8193)]) {
    const socket = createConnection(s.controller.path);
    const closed = once(socket, 'close');
    let reply = '';
    socket.on('data', (chunk) => {
      reply += chunk;
    });
    socket.write(input);
    await closed;
    assert.equal(reply, '');
  }
  await s.enroll();
  assert.deepEqual(await s.claim(), { waiting: 'empty' });
});

test('lost pairing reply is recoverable by exact admin revocation', async (t) => {
  const s = await staging(t);
  const { code } = await s.issue();
  await s.admin({ test: 'drop', op: 'pair' });
  await assert.rejects(s.request('pair', { code, runner: 'macbook' }), /IPC disconnected/);
  await s.controller.crash();
  await s.restartController();
  const { device } = await s.admin({ op: 'device' });
  assert.deepEqual(Object.keys(device).sort(), ['generation', 'id', 'revoked']);
  assert.equal(device.revoked, false);
  await s.admin({ op: 'revoke', deviceId: device.id });
  await s.connect();
  await assert.rejects(s.request('pair', { code, runner: 'macbook' }), /pairing denied/);
  const replacement = await s.enroll();
  assert.notEqual(replacement.deviceId, device.id);
});
