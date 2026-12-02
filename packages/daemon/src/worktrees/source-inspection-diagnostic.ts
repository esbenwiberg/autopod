import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { AutopodError } from '@autopod/shared';

const exec = promisify(execFile);
type Directory = 'directory' | 'missing' | 'dangling_link' | 'not_directory' | 'denied' | 'unknown';
type GitLookup = 'control_spawn_ok' | 'located' | 'not_found' | 'unverified';
export interface SourceInspectionDiagnostic {
  code:
    | 'path_not_bound'
    | 'inspection_unavailable'
    | 'cwd_missing_at_probe'
    | 'git_unresolved_at_probe'
    | 'context_unverified'
    | 'git_inspection_failed'
    | 'dirty_worktree'
    | 'wrong_branch'
    | 'head_changed'
    | 'tree_changed'
    | 'strict_identity_unverified';
  observedAt: string;
  step: string;
  errno?: number;
  syscall?: 'spawn';
  gitExit?: number;
  cwd?: Directory;
  git?: GitLookup;
}

export class RetainedSourceInspectionError extends AutopodError {
  constructor(readonly diagnostic: SourceInspectionDiagnostic) {
    super(
      `Retained source could not be verified (${diagnostic.code}, ${diagnostic.step}).`,
      'DELIVERY_RECONCILIATION_REQUIRED',
      409,
    );
  }
}

export const inspectionError = (code: SourceInspectionDiagnostic['code'], step: string) =>
  new RetainedSourceInspectionError({ code, step, observedAt: new Date().toISOString() });

async function directory(cwd: string): Promise<{ kind: Directory; identity?: string }> {
  const kindFor = (error: unknown): Directory => {
    switch ((error as NodeJS.ErrnoException).code) {
      case 'ENOENT':
        return 'missing';
      case 'ENOTDIR':
        return 'not_directory';
      case 'EACCES':
      case 'EPERM':
        return 'denied';
      default:
        return 'unknown';
    }
  };
  try {
    const link = await lstat(cwd);
    try {
      const target = await stat(cwd, { bigint: true });
      if (!target.isDirectory()) return { kind: 'not_directory' };
      await access(cwd, constants.X_OK);
      return {
        kind: 'directory',
        identity: `${await realpath(cwd)}:${target.dev}:${target.ino}:${target.birthtimeNs}`,
      };
    } catch (error) {
      const kind = kindFor(error);
      return { kind: link.isSymbolicLink() && kind === 'missing' ? 'dangling_link' : kind };
    }
  } catch (error) {
    return { kind: kindFor(error) };
  }
}

async function lookup(env: NodeJS.ProcessEnv): Promise<GitLookup> {
  // Use the effective invocation PATH, not the current interactive shell. A
  // relative/empty entry depends on the worker checkout; never execute it.
  const entries = (env.PATH ?? '/usr/bin:/bin').split(path.delimiter);
  if (entries.length > 128) return 'unverified';
  for (const entry of entries) {
    if (!path.isAbsolute(entry)) return 'unverified';
    const executable = path.join(entry, 'git');
    try {
      if (!(await stat(executable)).isFile()) return 'unverified';
      await access(executable, constants.X_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return 'unverified';
    }
    // Only the system location is eligible for a control spawn. A located
    // file elsewhere (or an executable with a missing loader) proves less.
    if (executable !== '/usr/bin/git') return 'located';
    try {
      await exec('git', ['--version'], { cwd: '/', env, timeout: 500, maxBuffer: 4096 });
      return 'control_spawn_ok';
    } catch {
      return 'located';
    }
  }
  return 'not_found';
}

/** Read-only point-in-time evidence, never a retry of the original Git operation. */
export async function diagnoseGitInspectionFailure(
  error: unknown,
  step: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<RetainedSourceInspectionError> {
  const result = inspectionError('git_inspection_failed', step);
  const child = error as { code?: string | number; errno?: number; syscall?: string } | undefined;
  const diagnostic = result.diagnostic;
  if (typeof child?.code === 'number') diagnostic.gitExit = child.code;
  if (typeof child?.errno === 'number') diagnostic.errno = child.errno;
  if (!child?.syscall?.startsWith('spawn ')) return result;
  diagnostic.syscall = 'spawn';
  if (child.code !== 'ENOENT') return result;
  diagnostic.code = 'context_unverified';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const evidence = await Promise.race([
      (async () => {
        const before = await directory(cwd);
        const git = await lookup(env);
        const after = await directory(cwd);
        return {
          cwd: after.kind,
          git,
          stable: before.kind === after.kind && before.identity === after.identity,
        };
      })(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 1200);
      }),
    ]);
    if (evidence) {
      diagnostic.cwd = evidence.cwd;
      diagnostic.git = evidence.git;
      if (evidence.stable && evidence.cwd === 'missing' && evidence.git === 'control_spawn_ok')
        diagnostic.code = 'cwd_missing_at_probe';
      if (evidence.stable && evidence.cwd === 'directory' && evidence.git === 'not_found')
        diagnostic.code = 'git_unresolved_at_probe';
    }
  } finally {
    clearTimeout(timer);
  }
  return result;
}
