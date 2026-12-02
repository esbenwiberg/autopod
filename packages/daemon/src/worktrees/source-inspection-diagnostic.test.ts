import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { diagnoseGitInspectionFailure } from './source-inspection-diagnostic.js';

const exec = promisify(execFile);
const dirs: string[] = [];
afterEach(async () => {
  for (const root of dirs.splice(0)) await rm(root, { force: true, recursive: true });
});
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'autopod-source-diagnostic-'));
  dirs.push(root);
  const barePath = path.join(root, 'empty-bin');
  await mkdir(barePath);
  return { root, barePath, missing: path.join(root, 'never-present') };
}
async function result(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  try {
    await exec('git', args, { cwd, env });
  } catch (error) {
    return (await diagnoseGitInspectionFailure(error, 'fixture', cwd, env)).diagnostic;
  }
  throw new Error('Expected Git invocation to fail');
}

describe('daemon Git failure evidence', () => {
  it('distinguishes actual missing executable under effective PATH from actual missing cwd', async () => {
    const { root, barePath, missing } = await fixture();
    expect(await result(root, { PATH: barePath }, '--version')).toMatchObject({
      code: 'git_unresolved_at_probe',
      cwd: 'directory',
      git: 'not_found',
      syscall: 'spawn',
      step: 'fixture',
    });
    expect(await result(missing, { PATH: '/usr/bin:/bin' }, '--version')).toMatchObject({
      code: 'cwd_missing_at_probe',
      cwd: 'missing',
      git: 'control_spawn_ok',
      syscall: 'spawn',
    });
    expect(await result(missing, { PATH: barePath }, '--version')).toMatchObject({
      code: 'context_unverified',
      cwd: 'missing',
      git: 'not_found',
    });
  });
  it('does not execute relative PATH candidates during the probe and labels dangling cwd accurately', async () => {
    const { root, missing } = await fixture();
    const dangling = path.join(root, 'example-link');
    await symlink(missing, dangling);
    expect(await result(dangling, { PATH: '.:/usr/bin' }, '--version')).toMatchObject({
      code: 'context_unverified',
      cwd: 'dangling_link',
      git: 'unverified',
    });
  });
  it('keeps a Git exit distinct and an unlaunchable located binary ambiguous', async () => {
    const { root, barePath } = await fixture();
    const failed = await result(
      root,
      { PATH: '/usr/bin:/bin', GIT_DIR: path.join(root, 'nonexistent.git') },
      'rev-parse',
      'HEAD',
    );
    expect(failed).toMatchObject({ code: 'git_inspection_failed', gitExit: 128 });
    expect(failed).not.toHaveProperty('cwd');
    await writeFile(path.join(barePath, 'git'), '#!/no-such-fixture-interpreter\n', {
      mode: 0o700,
    });
    expect(await result(root, { PATH: barePath }, '--version')).toMatchObject({
      code: 'context_unverified',
      cwd: 'directory',
      git: 'located',
      syscall: 'spawn',
    });
  });
});
