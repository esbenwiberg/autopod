import { createPublicKey, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fixture, privateRoot, requireThat } from './store.mjs';

export const tartFormat = 'tart-offline-v1';

function boundedFile(path, limit) {
  requireThat(path?.startsWith('/'), 'provide absolute fixture policy paths');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    requireThat(fstatSync(fd).isFile(), 'fixture policy inputs must be regular files');
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size <= limit) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) return buffer.subarray(0, size);
      size += count;
    }
    throw new Error('fixture policy input exceeds limit');
  } finally {
    closeSync(fd);
  }
}

export function verifyFixture(manifest, signature, authorityPem) {
  const authority = createPublicKey(authorityPem);
  requireThat(
    authority.asymmetricKeyType === 'ed25519' &&
      signature.length === 64 &&
      verify(null, manifest, authority, signature),
    'fixture manifest signature is not trusted',
  );
  const approved = JSON.parse(manifest.toString('utf8'));
  requireThat(
    approved?.fixture === fixture &&
      approved.os === 'linux' &&
      approved.arch === 'arm64' &&
      approved.format === tartFormat &&
      typeof approved.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(approved.sha256),
    'incompatible signed fixture manifest',
  );
  return approved.sha256;
}

export function approvedFixture(manifestPath, signaturePath) {
  // The invocation cannot select a trust key. It is provisioned separately
  // under the real local account home, independent of the HOME environment.
  const trust = privateRoot(join(userInfo().homedir, '.autopod-named-runner-trust'));
  return verifyFixture(
    boundedFile(manifestPath, 4096),
    boundedFile(signaturePath, 64),
    boundedFile(join(trust, 'authority.pem'), 4096),
  );
}
