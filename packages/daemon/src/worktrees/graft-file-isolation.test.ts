import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IGNORED_GRAFT_FILE_ENV } from './graft-file-isolation.js';

const execFileAsync = promisify(execFile);

describe('IGNORED_GRAFT_FILE_ENV', () => {
  let repo: string;
  const baseEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@test',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@test',
  };

  beforeEach(async () => {
    repo = await mkdtemp(path.join(os.tmpdir(), 'autopod-graft-env-'));
    await execFileAsync('git', ['init', '--initial-branch=main', repo], { env: baseEnv });
    await writeFile(path.join(repo, 'file.txt'), 'content\n');
    await execFileAsync('git', ['add', '.'], { cwd: repo, env: baseEnv });
    await execFileAsync('git', ['commit', '-m', 'base'], { cwd: repo, env: baseEnv });
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it('ignores grafts without the stderr advice that a background gc keeps in gc.log', async () => {
    // Reading commit parents is what makes Git open the graft file.
    const isolated = await execFileAsync('git', ['log', '-1', '--format=%H'], {
      cwd: repo,
      env: { ...baseEnv, ...IGNORED_GRAFT_FILE_ENV },
    });
    expect(isolated.stdout.trim()).toMatch(/^[a-f0-9]{40,64}$/);
    expect(isolated.stderr).toBe('');

    // Guards the premise: without the setting this Git still prints the advice.
    const advised = await execFileAsync('git', ['log', '-1', '--format=%H'], {
      cwd: repo,
      env: { ...baseEnv, GIT_GRAFT_FILE: '/dev/null' },
    });
    expect(advised.stderr).toContain('info/grafts');
  });
});
