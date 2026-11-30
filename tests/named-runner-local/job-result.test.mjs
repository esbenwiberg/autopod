import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkedResult,
  decodeFrame,
  jobLaunch,
  jobSpec,
  selectSource,
} from '../../experiments/named-runner-local/job.mjs';
import { checkout, processDriver, scratch } from './job-fixture.mjs';

async function run(t, repo, sha) {
  const source = selectSource(repo.root, sha);
  const job = jobSpec({ ...source, runner: 'mini' });
  const launch = jobLaunch(job);
  const binding = {
    attempt: randomUUID(),
    allocation: randomUUID(),
    runner: job.runner,
    generation: randomUUID(),
    input: launch.slice('local-check:'.length),
    launch,
  };
  const driver = processDriver(job, source);
  const disk = scratch(t);
  driver.prepare(disk, binding);
  const guest = driver.start(disk);
  const bytes = await guest.result;
  await guest.closed;
  return { job, binding, bytes };
}

test('portable command reports the actual committed passing and failing outcomes', async (t) => {
  const repo = checkout(t);
  const success = await run(t, repo, repo.baseline);
  const good = checkedResult(success.bytes, success.job, success.binding);
  assert.equal(good.exit, 0);
  const script = join(repo.root, 'scripts/test-pr.sh');
  const scriptBytes = readFileSync(script, 'utf8');
  writeFileSync(script, scriptBytes.replaceAll('SKIP_DB_TESTS=0', 'SKIP_DB_TESTS=1'));
  const failure = await run(t, repo, repo.commit());
  const bad = checkedResult(failure.bytes, failure.job, failure.binding);
  assert.equal(bad.exit, 1);
  assert.match(Buffer.from(good.stdout.base64, 'base64').toString(), /ok 4/);
  assert.match(Buffer.from(bad.stdout.base64, 'base64').toString(), /not ok 4/);
  assert.notEqual(good.job.sourceDigest, bad.job.sourceDigest);
});

test('guest report rejects truncation, impersonation and wrong result identity', async (t) => {
  const repo = checkout(t);
  const { bytes, job, binding } = await run(t, repo, repo.baseline);
  const key = randomBytes(32);
  const frame = (text, secret = key) =>
    `APNR_CHECK ${createHmac('sha256', secret)
      .update(text)
      .digest('hex')} ${Buffer.from(text).toString('base64')}`;
  assert.equal(decodeFrame(frame(bytes), key, job, binding), bytes);
  assert.throws(
    () => decodeFrame(frame(bytes, randomBytes(32)), key, job, binding),
    /authentication/,
  );
  assert.throws(() => decodeFrame(frame(bytes).slice(0, -4), key, job, binding), /authentication/);
  assert.throws(() => decodeFrame(frame('{}'), key, job, binding), /transcript/);
  assert.throws(() => checkedResult(bytes, job, { ...binding, attempt: randomUUID() }), /binding/);
  const modified = { ...JSON.parse(bytes), exit: null };
  assert.throws(() => checkedResult(JSON.stringify(modified), job, binding), /actual exit/);
  modified.exit = 0;
  modified.stdout.base64 = Buffer.alloc(1025).toString('base64');
  assert.throws(() => checkedResult(JSON.stringify(modified), job, binding), /encoding/);
});
