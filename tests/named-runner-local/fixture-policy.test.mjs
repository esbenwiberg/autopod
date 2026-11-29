import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  qualificationFixture,
  tartFormat,
  verifyFixture,
} from '../../experiments/named-runner-local/fixture-policy.mjs';
import { digest, fixture } from '../../experiments/named-runner-local/store.mjs';

test('a matching hash is insufficient without the approved fixture signature and identity', () => {
  const authority = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const trusted = authority.publicKey.export({ format: 'pem', type: 'spki' });
  const sha256 = digest('approved archive');
  const metadata = { fixture, os: 'linux', arch: 'arm64', format: tartFormat, sha256 };
  const manifest = Buffer.from(JSON.stringify(metadata));
  const signature = sign(null, manifest, authority.privateKey);
  assert.equal(verifyFixture(manifest, signature, trusted), sha256);
  assert.throws(
    () => verifyFixture(manifest, sign(null, manifest, other.privateKey), trusted),
    /signature is not trusted/,
  );
  const substituted = Buffer.from(JSON.stringify({ ...metadata, sha256: digest('other archive') }));
  assert.throws(() => verifyFixture(substituted, signature, trusted), /signature is not trusted/);
  const incompatible = Buffer.from(JSON.stringify({ ...metadata, os: 'macos' }));
  assert.throws(
    () => verifyFixture(incompatible, sign(null, incompatible, authority.privateKey), trusted),
    /incompatible signed fixture/,
  );
});

test('qualification uses the candidate commit, never a loose or replaced handoff key', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'apnr-key-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const keyDir = join(cwd, 'experiments/named-runner-local');
  mkdirSync(keyDir, { recursive: true });
  const keyPath = join(keyDir, 'qualification-authority.pem');
  const key = generateKeyPairSync('ed25519');
  const loose = generateKeyPairSync('ed25519');
  const pem = (key) => key.publicKey.export({ type: 'spki', format: 'pem' });
  writeFileSync(keyPath, pem(key));
  const git = (...args) =>
    execFileSync('/usr/bin/git', args, {
      cwd,
      env: { PATH: '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' },
    });
  git('init', '-q');
  const sha256 = digest('unit test');
  const manifest = Buffer.from(
    JSON.stringify({ fixture, arch: 'arm64', os: 'linux', format: tartFormat, sha256 }),
  );
  const m = join(cwd, 'manifest');
  const s = join(cwd, 'signature');
  writeFileSync(m, manifest);
  writeFileSync(s, sign(null, manifest, key.privateKey));
  assert.throws(() => qualificationFixture(m, s, cwd));
  git('add', keyPath);
  git('-c', 'user.name=test', '-c', 'user.email=test@invalid', 'commit', '-qm', 'unit fixture key');
  writeFileSync(keyPath, pem(loose));
  assert.equal(qualificationFixture(m, s, cwd), sha256);
  writeFileSync(s, sign(null, manifest, loose.privateKey));
  assert.throws(() => qualificationFixture(m, s, cwd), /signature is not trusted/);
});
