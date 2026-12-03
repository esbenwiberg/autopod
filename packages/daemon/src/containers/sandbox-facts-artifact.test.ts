import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chownSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FACTS_ARTIFACT_MAX_BYTES,
  FACTS_ARTIFACT_OUTPUT_BYTES,
  FACTS_ARTIFACT_TIMEOUT_MS,
  sandboxFactsArtifactCommand,
  sandboxFactsArtifactProof,
} from './sandbox-facts-artifact.js';

describe('fixed Sandbox Facts artifact command', () => {
  it('accepts one exact relative spelling and refuses ambiguous paths', () => {
    expect(sandboxFactsArtifactCommand('./some name')).toEqual(
      sandboxFactsArtifactCommand('some name'),
    );
    for (const path of [
      '/',
      '/workspace/file',
      '..',
      '../file',
      'a/../b',
      'a//file',
      'dir/',
      'a\0b',
      'x'.repeat(4096),
    ]) {
      expect(sandboxFactsArtifactCommand(path)).toBeUndefined();
    }
  });

  it('does not interpret unexpected output or unsuccessful exits as proof', () => {
    for (const stdout of ['missing', 'missing\n\n', 'missing\nsha256:example\n', 'sha256:123\n']) {
      expect(sandboxFactsArtifactProof({ exitCode: 0, stdout, stderr: '' })).toEqual({
        kind: 'unavailable',
      });
    }
    expect(sandboxFactsArtifactProof({ exitCode: 2, stdout: 'missing\n', stderr: '' })).toEqual({
      kind: 'unavailable',
    });
  });

  it.skipIf(
    process.platform !== 'linux' ||
      !['x64', 'arm64'].includes(process.arch) ||
      !(process.getuid?.() === 0 || (process.getuid?.() === 1000 && process.getgid?.() === 1000)),
  )(
    'uses workspace-user permissions and bounded kernel lookup in a Linux filesystem fixture',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'facts-artifact-'));
      try {
        if (process.getuid?.() === 0) chownSync(root, 1000, 1000);
        mkdirSync(join(root, 'dir'));
        const bytes = Buffer.from([0, 0xff, 10, 13]);
        writeFileSync(join(root, 'dir/file'), bytes);
        writeFileSync(join(root, 'unreadable'), bytes, { mode: 0 });
        writeFileSync(join(root, 'large'), '');
        truncateSync(join(root, 'large'), FACTS_ARTIFACT_MAX_BYTES + 1);
        symlinkSync('/etc/passwd', join(root, 'outside'));
        symlinkSync('/etc', join(root, 'outside-dir'));
        symlinkSync('dir/file', join(root, 'inside'));
        symlinkSync('missing', join(root, 'dangling'));
        expect(spawnSync('mkfifo', [join(root, 'fifo')]).status).toBe(0);

        const run = (path: string, useWorkspaceUser = true) => {
          const [python, isolated, inline, source, argument] =
            sandboxFactsArtifactCommand(path) ?? [];
          if (!python || !isolated || !inline || !source || !argument)
            throw new Error('Invalid fixture path');
          // Substitute only the workspace anchor for the local fixture. The
          // executable uses the real kernel, credentials, and production limits.
          const result = spawnSync(
            python,
            [isolated, inline, source.replace("'/workspace'", JSON.stringify(root)), argument],
            {
              encoding: 'utf8',
              ...(useWorkspaceUser && { uid: 1000, gid: 1000 }),
              timeout: FACTS_ARTIFACT_TIMEOUT_MS,
              maxBuffer: FACTS_ARTIFACT_OUTPUT_BYTES,
            },
          );
          expect(result.error).toBeUndefined();
          expect(result.stdout.length + result.stderr.length).toBeLessThan(
            FACTS_ARTIFACT_OUTPUT_BYTES,
          );
          return sandboxFactsArtifactProof({
            exitCode: result.status ?? -1,
            stdout: result.stdout,
            stderr: result.stderr,
          });
        };

        expect(run('dir/file')).toEqual({
          kind: 'present',
          hash: createHash('sha256').update(bytes).digest('hex'),
        });
        expect(run('dir/missing')).toEqual({ kind: 'missing' });
        for (const path of [
          'outside',
          'outside-dir/passwd',
          'inside',
          'dangling',
          'fifo',
          'dir',
          'large',
          'unreadable',
        ]) {
          expect(run(path), path).toEqual({ kind: 'unavailable' });
        }
        if (process.getuid?.() === 0)
          expect(run('dir/file', false)).toEqual({ kind: 'unavailable' });
      } finally {
        rmSync(root, { force: true, recursive: true });
      }
    },
  );
});
