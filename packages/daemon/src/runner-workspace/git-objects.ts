import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const gitOid = /^[a-f0-9]{40}$/;
type ObjectType = 'commit' | 'tree' | 'blob';

export async function withGitObjects<T>(
  objectDirectory: string,
  use: (reader: {
    size: (oid: string, type: ObjectType) => Promise<number>;
    read: (oid: string, type: ObjectType, size: number) => Promise<Buffer>;
  }) => Promise<T>,
): Promise<T> {
  if (!isAbsolute(objectDirectory) || !(await lstat(objectDirectory)).isDirectory()) {
    throw new Error('runner-source-invalid-object-directory');
  }
  await lstat(join(objectDirectory, 'info', 'alternates')).then(
    () => {
      throw new Error('runner-source-alternates-forbidden');
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    },
  );

  // Give Git only the daemon-owned object store. The empty metadata directory
  // excludes the original repository's refs, config, hooks and worktree.
  const gitDir = await mkdtemp(join(tmpdir(), 'autopod-runner-source-'));
  try {
    await mkdir(join(gitDir, 'refs'));
    await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/unused\n');
    const signal = AbortSignal.timeout(15_000);
    async function catFile(args: string[], maxBuffer: number, input = ''): Promise<Buffer> {
      const command = exec('git', ['--git-dir', gitDir, '--no-pager', 'cat-file', ...args], {
        cwd: gitDir,
        encoding: 'buffer',
        killSignal: 'SIGKILL',
        maxBuffer,
        signal,
        env: {
          PATH: process.env.PATH,
          LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_ALLOW_PROTOCOL: '',
          GIT_OBJECT_DIRECTORY: objectDirectory,
        },
      });
      command.child.stdin?.on('error', () => {});
      command.child.stdin?.end(input);
      try {
        return (await command).stdout;
      } catch {
        throw new Error('runner-source-git-read-failed');
      }
    }

    return await use({
      async size(oid, type) {
        const info = await catFile(['--batch-check'], 256, `${oid}\n`);
        const [actualOid, actualType, size] = info.toString('latin1').split(' ');
        if (actualOid !== oid || actualType !== type || !size || !/^\d+\n$/.test(size)) {
          throw new Error('runner-source-object-missing-or-wrong-type');
        }
        return Number(size);
      },
      async read(oid, type, size) {
        const bytes = await catFile([type, oid], Math.max(256, size));
        const hash = createHash('sha1').update(`${type} ${size}\0`).update(bytes).digest('hex');
        if (bytes.length !== size || hash !== oid) {
          throw new Error('runner-source-object-mismatch');
        }
        return bytes;
      },
    });
  } finally {
    await rm(gitDir, { recursive: true, force: true });
  }
}
