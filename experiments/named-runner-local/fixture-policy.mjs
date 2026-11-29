import { spawnSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

// Qualification only: an independent review pins the producer public key in the
// candidate commit. Never consume a loose key from the worktree or archive.
export function qualificationFixture(
  manifestPath,
  signaturePath,
  root = fileURLToPath(new URL('../../', import.meta.url)),
) {
  const key = spawnSync(
    '/usr/bin/git',
    ['cat-file', 'blob', 'HEAD:experiments/named-runner-local/qualification-authority.pem'],
    {
      cwd: root,
      env: {
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
      maxBuffer: 4096,
    },
  );
  requireThat(key.status === 0 && !key.error, 'candidate lacks reviewed qualification authority');
  return verifyFixture(boundedFile(manifestPath, 4096), boundedFile(signaturePath, 64), key.stdout);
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
