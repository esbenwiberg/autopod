import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { listen, rpc } from '../../experiments/named-runner-local/control.mjs';
import {
  files,
  jobLaunch,
  jobSpec,
  selectSource,
  stageSource,
} from '../../experiments/named-runner-local/job.mjs';
import { checkout, scratch } from './job-fixture.mjs';

test('selects only fixed ordinary committed blobs and detects mutated bytes', (t) => {
  const repo = checkout(t);
  const source = selectSource(repo.root, repo.baseline);
  assert.deepEqual(
    source.blobs.map((blob) => blob.path),
    files,
  );
  assert.equal(files.length, 13);
  writeFileSync(join(repo.root, 'scripts/test-pr.sh'), 'dirty');
  writeFileSync(join(repo.root, 'untracked'), 'untracked data');
  writeFileSync(join(repo.root, '.gitattributes'), '* export-ignore');
  assert.deepEqual(selectSource(repo.root, repo.baseline), source);
  const changed = selectSource(repo.root, repo.commit());
  assert.deepEqual(
    changed.blobs.map((blob) => blob.path),
    files,
  );
  assert.notEqual(changed.sourceDigest, source.sourceDigest);
  assert.throws(() => selectSource(repo.root, repo.baseline.slice(0, 12)), /full commit/);
  const disguisedRef = 'a'.repeat(40);
  repo.git('update-ref', `refs/heads/${disguisedRef}`, repo.baseline);
  assert.throws(() => selectSource(repo.root, disguisedRef));
  const job = jobSpec({ ...source, runner: 'macbook' });
  source.blobs[0].bytes[0] ^= 1;
  assert.throws(() => stageSource(source, job, join(scratch(t), 'source')), /changed/);
});

test('rejects special entries, omitted files, and oversized objects', (t) => {
  const repo = checkout(t);
  const path = join(repo.root, files[0]);
  rmSync(path);
  assert.throws(() => selectSource(repo.root, repo.commit()), /incomplete/);
  symlinkSync('../.git/config', path);
  assert.throws(() => selectSource(repo.root, repo.commit()), /unsafe/);
  rmSync(path);
  writeFileSync(path, Buffer.alloc(512 * 1024 + 1, 65));
  assert.throws(() => selectSource(repo.root, repo.commit()), /limit/);
});

test('claim and replay refuse incompatible inputs, other runners and stale generations', async (t) => {
  const repo = checkout(t);
  const source = selectSource(repo.root, repo.baseline);
  const job = jobSpec({ ...source, runner: 'macbook' });
  let controller;
  const root = scratch(t, () => controller?.close());
  controller = await listen(root, jobLaunch(job), { job });
  const request = (op, fields) => rpc(controller.path, { op, ...fields });
  const enrolled = await request('enroll', { runner: job.runner });
  const peer = await request('enroll', { runner: 'mini' });
  const claim = { ...enrolled, job, os: 'linux', attempt: randomUUID() };
  const first = await request('claim', claim);
  assert.deepEqual(await request('claim', claim), first);
  for (const changes of [
    { sha: 'a'.repeat(40) },
    { sourceDigest: 'b'.repeat(64) },
    { command: 'shell' },
    { target: 'linux/amd64' },
    { config: 'sha256:' + 'c'.repeat(64) },
  ]) {
    await assert.rejects(
      request('claim', { ...claim, job: { ...job, ...changes } }),
      /incompatible/,
    );
  }
  await assert.rejects(request('claim', { ...claim, ...peer }), /incompatible/);
  await assert.rejects(request('claim', { ...claim, generation: randomUUID() }), /revoked/);
});
