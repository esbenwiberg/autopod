import { execFileSync, fork } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { files, jobLaunch, stageSource } from '../../experiments/named-runner-local/job.mjs';
import { managedGuest } from '../../experiments/named-runner-local/portable.mjs';

export function scratch(t, beforeCleanup) {
  const path = mkdtempSync(join(realpathSync('/tmp'), 'apnr-job-'));
  t.after(async () => {
    await beforeCleanup?.();
    rmSync(path, { recursive: true, force: true });
  });
  return path;
}

export function checkout(t) {
  const root = scratch(t);
  const repository = fileURLToPath(new URL('../../', import.meta.url));
  const git = (...args) =>
    execFileSync(
      '/usr/bin/git',
      [
        '-C',
        root,
        '-c',
        'user.name=Named Runner Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { env: { PATH: '/usr/bin:/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' } },
    )
      .toString()
      .trim();
  git('init', '-q');
  for (const path of files) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    copyFileSync(join(repository, path), join(root, path));
  }
  function commit() {
    git('add', '-A');
    git('commit', '-qm', 'selected inventory fixture');
    return git('rev-parse', 'HEAD');
  }
  return { root, git, commit, baseline: commit() };
}

export function processDriver(job, source) {
  let binding;
  return {
    job,
    launch: jobLaunch(job),
    prepare(disk, exact) {
      binding = exact;
      stageSource(source, job, join(disk, 'selected'));
    },
    start(disk) {
      const child = fork(
        fileURLToPath(new URL('./job-process.mjs', import.meta.url)),
        [join(disk, 'selected'), JSON.stringify({ job, binding })],
        { env: {}, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      );
      const result = new Promise((resolve) => {
        child.once('message', resolve);
        child.once('close', () => resolve(undefined));
      });
      return managedGuest(child, result);
    },
  };
}
