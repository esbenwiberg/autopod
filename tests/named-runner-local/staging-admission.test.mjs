import assert from 'node:assert/strict';
import { once } from 'node:events';
import { statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import { test } from 'node:test';
import { journal, pinnedJob } from '../../experiments/named-runner-local/staging-state.mjs';
import { staging } from './staging-fixture.mjs';

test('private socket, offline queue and independently denied enrollment paths', async (t) => {
  const s = await staging(t);
  assert.equal(statSync(dirname(s.controller.path)).mode & 0o777, 0o700);
  const socket = statSync(s.controller.path);
  assert.equal(socket.mode & 0o777, 0o600);
  assert.ok(socket.isSocket());
  await assert.rejects(s.submit('offline'), /submission target denied/);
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
  const target = await s.target();
  assert.equal(target.id, auth.deviceId);
  for (const invalid of [
    undefined,
    { runner: 'macbook' },
    { ...target, id: 'unknown' },
    { ...target, generation: 'stale' },
  ]) {
    await assert.rejects(s.submit('offline', invalid), /submission target denied/);
  }
  const { attempt } = await s.submit('offline', target);
  assert.deepEqual(await s.submit('offline', target), { attempt });
  assert.deepEqual(await s.status(attempt), {
    sequence: 1,
    status: 'queued',
    availability: 'offline',
    target,
    outcome: 'pending',
    disk: 'none',
    startUnresolved: false,
    releaseAuthorized: false,
  });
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
  const next = await s.submit('next', target);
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
  await assert.rejects(s.submit('revoked', target), /submission target denied/);
  await assert.rejects(s.claim(), /IPC disconnected/);
  await s.controller.crash();
  await s.restartController();
  await s.connect();
  await assert.rejects(s.request('authenticate', auth), /authentication denied/);
  assert.equal((await s.status(attempt)).availability, 'revoked');
  const replacement = await s.enroll();
  assert.notEqual(replacement.deviceId, auth.deviceId);
  const replacementTarget = await s.target();
  assert.notEqual(replacementTarget.generation, target.generation);
  assert.deepEqual(await s.claim(), { waiting: 'fenced' });
  for (const [key, oldAttempt] of [
    ['offline', attempt],
    ['next', next.attempt],
  ]) {
    await assert.rejects(s.submit(key, replacementTarget), /conflicting submission target/);
    assert.deepEqual(await s.submit(key, target), { attempt: oldAttempt });
    const status = await s.status(oldAttempt);
    assert.equal(status.availability, 'revoked');
    assert.deepEqual(status.target, target);
    assert.deepEqual(status.binding, key === 'offline' ? assignment.binding : undefined);
    assert.equal(status.status, 'queued');
  }
  await assert.rejects(s.submit('stale-preview', target), /submission target denied/);
  await assert.rejects(s.request('start', { binding: assignment.binding }), /identity mismatch/);
  const fresh = await s.submit('replacement', replacementTarget);
  assert.notEqual(fresh.attempt, attempt);
  assert.notEqual(fresh.attempt, next.attempt);
  const assigned = await s.claim();
  assert.equal(assigned.binding.attempt, fresh.attempt);
  assert.equal(assigned.binding.generation, replacementTarget.generation);
  assert.equal((await s.status(fresh.attempt)).availability, 'online');
  const { receipt } = await s.runnerCall({ action: 'execute', assignment: assigned, fail: false });
  assert.equal(receipt, assigned.binding.allocation);
});

test('legacy journal entries stay fenced even with a matching allocation generation', async (t) => {
  const s = await staging(t);
  const auth = await s.enroll();
  const target = await s.target();
  const { attempt } = await s.submit('allocated', target);
  const queued = await s.submit('queued', target);
  const { binding } = await s.claim();
  await s.controller.crash();
  const store = journal(s.root, 'staging.sqlite', {});
  try {
    store.update((state) => {
      // Recreate the old on-disk format while preserving real enrollment and allocation.
      for (const job of state.jobs) delete job.target;
    });
  } finally {
    store.close();
  }
  await s.restartController();
  await s.connect();
  await s.request('authenticate', auth);
  assert.deepEqual(await s.claim(), { waiting: 'fenced' });
  assert.equal((await s.status(attempt)).target, null);
  assert.deepEqual((await s.status(attempt)).binding, binding);
  assert.equal((await s.status(queued.attempt)).binding, undefined);
  await assert.rejects(s.request('start', { binding }), /identity mismatch/);
  await assert.rejects(s.submit('allocated', target), /conflicting submission target/);
  await assert.rejects(s.submit('queued', target), /conflicting submission target/);
  const fresh = await s.submit('fresh', target);
  assert.equal((await s.claim()).binding.attempt, fresh.attempt);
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
