import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { tartFormat, verifyFixture } from '../../experiments/named-runner-local/fixture-policy.mjs';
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
