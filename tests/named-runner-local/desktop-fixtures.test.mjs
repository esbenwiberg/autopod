import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { check, image, platform } from '../../experiments/named-runner-local/job.mjs';

const vectors = JSON.parse(
  readFileSync(
    new URL(
      '../../packages/desktop/Sources/AutopodUI/Resources/NamedRunnerDesktop-v1.json',
      import.meta.url,
    ),
    'utf8',
  ),
);

test('v1 Desktop vectors use the reviewed check identity', () => {
  assert.equal(vectors.version, 1);
  assert.deepEqual(vectors.check, {
    id: check,
    image,
    platform,
    commit: '73928abd3900d2cbd8ae1777246d16e926de4876',
  });
});

test('inventory distinguishes offline, incompatible, revoked and unknown by stable ID', () => {
  const byId = new Map(vectors.runners.map((runner) => [runner.id, runner]));
  assert.equal(byId.size, vectors.runners.length);
  const macbook = byId.get(vectors.submission.runnerId);
  assert.deepEqual(macbook, {
    id: 'macbook',
    name: 'MacBook',
    availability: 'offline',
    compatibility: 'compatible',
  });
  assert.equal(byId.get('mini').compatibility, 'incompatible');
  assert.equal(byId.get('retired').availability, 'revoked');
  assert.equal(byId.get('unverified').compatibility, 'unknown');
  assert.equal(byId.has(vectors.unknownRunnerId), false);
  assert.equal(vectors.rename.id, macbook.id);
  assert.notEqual(vectors.rename.name, macbook.name);
  assert.ok(vectors.submission.key);
});

test('failed result has a receipt and retained disk, followed by an older event', () => {
  const [queued, running, failed, stale] = vectors.events;
  assert.equal(queued.status, 'queued');
  assert.equal(queued.availability, 'offline');
  assert.equal(queued.outcome, 'pending');
  assert.equal(queued.disk, 'none');
  assert.equal(running.status, 'running');
  assert.equal(running.availability, 'online');
  assert.ok(running.sequence > queued.sequence);
  assert.ok(failed.sequence > running.sequence);
  assert.equal(failed.status, 'finished');
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.disk, 'retained');
  assert.ok(failed.receipt);
  assert.deepEqual(stale, running);
});
