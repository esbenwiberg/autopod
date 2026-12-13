import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AutopodError, type RequiredFact } from '@autopod/shared';
import type { Logger } from 'pino';
import { type DaemonGitHubAuth, DaemonGitHubAuthError } from '../github/daemon-github-auth.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import type {
  ApprovalRebaseConfig,
  ApprovalRebaseResult,
  BranchDiffConfig,
  BranchFolderContents,
  BranchPublicationOptions,
  BranchPublicationReceipt,
  CanonicalDiffClassification,
  CommitPendingChangesOptions,
  DiffStats,
  EnsureRemoteBranchConfig,
  EnsureRemoteBranchResult,
  MergeBranchConfig,
  PrepareSourceAdoption,
  PushArtifactBranchConfig,
  RebaseOntoBaseConfig,
  RebaseOntoBaseResult,
  RestoreFromHeadOptions,
  RestoreFromHeadResult,
  WorktreeCreateConfig,
  WorktreeManager,
  WorktreeResult,
} from '../interfaces/worktree-manager.js';
import { agentToolingCachePaths } from '../pods/agent-tooling-cache-paths.js';
import type { AzureDevOpsAuth } from '../providers/azure-devops-auth.js';
import type { ProfileLlmClientDeps } from '../providers/llm-client.js';
import { KeyedPromiseQueue } from '../util/keyed-promise-queue.js';
import {
  gitWorktreeIdentity,
  pathVacant,
  physicalIdentity,
  samePhysical,
} from './allocation-identity.js';
import { authenticatedGitEnvironment } from './authenticated-git-environment.js';
import { generateAutoCommitMessage } from './auto-commit-message.js';
import { inspectContractBase } from './contract-base-preflight.js';
import {
  DIFF_EXCLUDE_PATHSPECS,
  modeOnlyChangedPaths,
  REVIEW_DIFF_EXCLUDE_PATHSPECS,
  stripModeOnlyChanges,
  truncateDiffAtFileBoundary,
} from './diff-utils.js';
import { GRAFT_ADVICE_CONFIG_KEY, GRAFT_ADVICE_CONFIG_VALUE } from './graft-file-isolation.js';
import { assertMergeRepository } from './merge-source-identity.js';
import { GitRebaseError } from './rebase-git-diagnostic.js';
import { prepareRetainedCheckpointWorkspace } from './retained-checkpoint-workspace.js';
import {
  AutoCommitIgnoreError,
  applyPinnedAdoption,
  inspectAdoptionGit,
  inspectPreservationGit,
  inspectSupplementalAdoptionGit,
  PORTABLE_GIT_EXCLUDES,
  preparePinnedAdoption,
} from './source-adoption-git.js';
import { diagnoseGitInspectionFailure, inspectionError } from './source-inspection-diagnostic.js';

const execFileAsync = promisify(execFile);
const AUTOPOD_SYNC_STAGING_PREFIXES = ['.autopod-sync-', '.autopod-extract-'] as const;

type GitCredential =
  | { kind: 'basic'; username: string; password: string }
  | { kind: 'bearer'; token: string };

interface AuthenticatedRemote {
  url: string;
  credential?: GitCredential;
}

/**
 * Thrown when `commitPendingChanges` refuses to commit because the number of staged deletions
 * exceeds the safety threshold. The usual cause is a failed container→host sync that left the
 * worktree partially populated while the git index still references the missing files. Catch
 * this specifically to surface a "worktree compromised" state instead of a generic 500.
 */
export class DeletionGuardError extends Error {
  readonly deletionCount: number;
  readonly threshold: number;
  constructor(deletionCount: number, threshold: number) {
    super(
      `Auto-commit aborted: ${deletionCount} files staged for deletion exceeds threshold of ${threshold}`,
    );
    this.name = 'DeletionGuardError';
    this.deletionCount = deletionCount;
    this.threshold = threshold;
  }
}

// macOS apps launched via GUI or launchd get a stripped PATH that omits /usr/local/bin,
// /opt/homebrew/bin, and even /usr/bin on some setups — causing `spawn git ENOENT`.
// Prepend the canonical git locations so the binary is found regardless of how the daemon started.
const GIT_PATH_PREPEND = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].join(':');

/**
 * Env vars applied to every git subprocess to prevent interactive prompts
 * from hanging the daemon AND to stop ambient credential helpers (macOS
 * keychain, libsecret, gh CLI's helper) from silently answering on the
 * daemon's behalf. We want missing PATs to surface as a clear error here,
 * not authenticate as whichever user happens to be cached on the host.
 */
const GIT_ENV: Record<string, string> = {
  ...process.env,
  PATH: `${GIT_PATH_PREPEND}:${process.env.PATH ?? ''}`,
  // Block tty prompts.
  GIT_TERMINAL_PROMPT: '0',
  // Block any GUI askpass helper that git might spawn for HTTPS auth.
  // Pointing both vars at /bin/true makes them resolve to a no-op binary
  // that prints nothing — git interprets the empty answer as "no creds".
  GIT_ASKPASS: '/bin/true',
  SSH_ASKPASS: '/bin/true',
  // SSH must never prompt either.
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
} as Record<string, string>;

/**
 * Env vars that disable ambient credential helpers for daemon-spawned git.
 * `credential.helper=` (empty value) clears the helper chain for this invocation
 * only — the host's user/system git config is untouched. Without this, a
 * `git push https://github.com/...` (no token in URL) would hit `osxkeychain`
 * or `manager-core` and silently authenticate with whatever account is cached.
 *
 * Set via `GIT_CONFIG_COUNT/KEY/VALUE` env vars rather than `-c k=v` CLI args
 * so tests and tools that introspect git argv don't have to special-case the
 * prefix. Git applies these as ad-hoc config for the single invocation.
 */
const SOURCE_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
};

const GIT_NO_AMBIENT_CREDS_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'credential.helper',
  GIT_CONFIG_VALUE_0: '',
  GIT_CONFIG_KEY_1: 'core.askPass',
  GIT_CONFIG_VALUE_1: '',
  // Repository-controlled hooks must not execute with daemon authority.
  GIT_CONFIG_KEY_2: 'core.hooksPath',
  GIT_CONFIG_VALUE_2: '/dev/null',
};

/** Wrapper so every git call in this file gets GIT_ENV — no env-less calls allowed. */
function git(
  args: string[],
  options: {
    cwd?: string;
    timeout?: number;
    maxBuffer?: number;
    credential?: GitCredential;
    credentialUrl?: string;
    inspectionStep?: string;
    /**
     * Extra env for this invocation (e.g. `GIT_INDEX_FILE`, author identity).
     * Must not set `GIT_CONFIG_*` — those slots are owned by the ambient-credential
     * and explicit-credential blocks below, which assume fixed indices.
     */
    env?: Record<string, string>;
  } = {},
) {
  const { credential, credentialUrl, env: extraEnv, inspectionStep, ...execOptions } = options;
  let env: NodeJS.ProcessEnv = { ...GIT_ENV, ...extraEnv, ...GIT_NO_AMBIENT_CREDS_ENV };
  if (credential) {
    if (!credentialUrl) {
      throw new Error('A credential URL is required for an explicit git credential');
    }
    const authorization =
      credential.kind === 'bearer'
        ? `Bearer ${credential.token}`
        : `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString('base64')}`;
    env = { ...extraEnv, ...authenticatedGitEnvironment(credentialUrl, authorization) };
  }
  // Fetch/commit may invoke automatic GC. Only the custody-checked explicit
  // prune below may discard linked-worktree metadata, including missing mounts.
  if (args[0] !== 'worktree' || args[1] !== 'prune') {
    const slot = Number(env.GIT_CONFIG_COUNT);
    env[`GIT_CONFIG_KEY_${slot}`] = 'gc.worktreePruneExpire';
    env[`GIT_CONFIG_VALUE_${slot}`] = 'never';
    env.GIT_CONFIG_COUNT = String(slot + 1);
  }
  // Ignoring grafts makes Git print an advice that a background gc keeps in
  // gc.log, which then blocks automatic gc. See graft-file-isolation.ts.
  if (env.GIT_GRAFT_FILE) {
    const slot = Number(env.GIT_CONFIG_COUNT);
    env[`GIT_CONFIG_KEY_${slot}`] = GRAFT_ADVICE_CONFIG_KEY;
    env[`GIT_CONFIG_VALUE_${slot}`] = GRAFT_ADVICE_CONFIG_VALUE;
    env.GIT_CONFIG_COUNT = String(slot + 1);
  }
  const child = execFileAsync('git', args, { ...execOptions, env });
  const cwd = execOptions.cwd;
  if (!inspectionStep || !cwd) return child;
  return child.catch(async (error: unknown) => {
    throw await diagnoseGitInspectionFailure(error, inspectionStep, cwd, env);
  });
}

/**
 * Identity for daemon-authored artifact commits. Passed as env so `commit-tree`
 * never depends on host git config — the daemon may run as a user with none
 * (container, launchd), and a missing identity would fail the commit.
 */
const ARTIFACT_COMMIT_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Autopod',
  GIT_AUTHOR_EMAIL: 'autopod@autopod.local',
  GIT_COMMITTER_NAME: 'Autopod',
  GIT_COMMITTER_EMAIL: 'autopod@autopod.local',
};

/**
 * Thrown when a git remote operation fails because the daemon either has no
 * explicit credential for this repo or the credential is rejected by the remote. Distinct
 * from generic git errors so the pod manager can park the pod in
 * `awaiting_input` (operator updates the profile, daemon retries) instead of
 * failing terminally.
 */
export class GitCredentialError extends Error {
  /** Inferred remote provider — picks the right PAT slot to refresh. */
  readonly service: 'github' | 'ado';
  /** Original git stderr (sanitized) for debugging. */
  readonly stderr: string;
  /** The op that hit the failure ('push' / 'fetch'). */
  readonly op: string;
  constructor(message: string, service: 'github' | 'ado', op: string, stderr: string) {
    super(message);
    this.name = 'GitCredentialError';
    this.service = service;
    this.op = op;
    this.stderr = stderr;
  }
}

/** A required remote branch was explicitly reported absent by the provider. */
export class GitMissingRemoteBranchError extends Error {
  readonly branch: string;
  readonly purpose: 'base' | 'start';
  constructor(branch: string, purpose: 'base' | 'start') {
    super(`Required ${purpose} branch "${branch}" does not exist on the remote`);
    this.name = 'GitMissingRemoteBranchError';
    this.branch = branch;
    this.purpose = purpose;
  }
}

/** A required authenticated fetch failed for a retryable host/transport reason. */
export class GitTransientFetchError extends Error {
  readonly branch: string;
  readonly purpose: 'base' | 'start';
  readonly diagnostics: string;
  constructor(branch: string, purpose: 'base' | 'start', diagnostics: string) {
    super(`Required ${purpose} branch "${branch}" could not be fetched from the remote`);
    this.name = 'GitTransientFetchError';
    this.branch = branch;
    this.purpose = purpose;
    this.diagnostics = diagnostics;
  }
}

/**
 * Heuristic match for credential-class git failures. Covers the wording
 * across HTTPS/SSH, GitHub, ADO, and BitBucket: missing token, wrong token,
 * insufficient PAT scope. Excludes "Repository not found" (404) on its own
 * because GitHub also surfaces that for genuinely missing repos — only flag
 * it when it co-occurs with auth wording.
 */
const CREDENTIAL_ERROR_PATTERNS: readonly RegExp[] = [
  /authentication failed/i,
  /could not read (username|password)/i,
  /terminal prompts disabled/i,
  /invalid username or token/i,
  /password authentication is not supported/i,
  /permission to .+ denied to /i,
  /remote: permission denied/i,
  /\b403\b/,
  /\b401\b/,
  /tf401019/i, // ADO: "git was unable to authenticate"
  /tf400813/i, // ADO: "user .* is not authorized"
  /support for password authentication was removed/i,
];

function inferGitService(stderr: string, cmd: string): 'github' | 'ado' {
  const blob = `${cmd}\n${stderr}`.toLowerCase();
  if (
    blob.includes('dev.azure.com') ||
    blob.includes('visualstudio.com') ||
    /\btf\d{6}\b/i.test(blob)
  ) {
    return 'ado';
  }
  return 'github';
}

/**
 * Inspect a sanitized git error and return a `GitCredentialError` if it
 * looks like an auth/permission failure, otherwise return the original
 * error unchanged. Pass results through this AFTER `sanitizeGitError` so
 * regexes match the same text the operator sees in logs.
 */
export function classifyGitError(err: unknown, op: string): unknown {
  if (!(err instanceof Error)) return err;
  const errAsRecord = err as unknown as Record<string, unknown>;
  const stderrRaw = errAsRecord.stderr;
  const cmdRaw = errAsRecord.cmd;
  const stderr = typeof stderrRaw === 'string' ? stderrRaw : '';
  const cmd = typeof cmdRaw === 'string' ? cmdRaw : '';
  const blob = `${err.message}\n${stderr}`;
  const isCredential = CREDENTIAL_ERROR_PATTERNS.some((re) => re.test(blob));
  if (!isCredential) return err;
  const service = inferGitService(stderr, cmd);
  const wrapped = new GitCredentialError(
    service === 'github'
      ? `git ${op} rejected: daemon GitHub CLI authentication is missing or unauthorized. Log in as the daemon service account with gh auth login and resume the pod.`
      : `git ${op} rejected: the daemon Azure CLI/managed identity is missing or unauthorized for Azure DevOps. Sign the daemon host into the correct Entra identity, verify its ADO repository access, then resume the pod.`,
    service,
    op,
    stderr.slice(0, 500),
  );
  wrapped.stack = err.stack;
  return wrapped;
}

/** Strip credentials from git error messages/commands so PATs never leak into logs. */
const PAT_PATTERN = /https:\/\/[^@]*@/g;
function sanitizeGitError(err: unknown): unknown {
  if (err instanceof Error) {
    const cleaned = new Error(err.message.replace(PAT_PATTERN, 'https://***@'));
    cleaned.stack = err.stack?.replace(PAT_PATTERN, 'https://***@');
    const errRecord = err as unknown as Record<string, unknown>;
    const cleanedRecord = cleaned as unknown as Record<string, unknown>;
    for (const key of ['cmd', 'stderr', 'stdout'] as const) {
      const val = errRecord[key];
      if (typeof val === 'string') {
        cleanedRecord[key] = val.replace(PAT_PATTERN, 'https://***@');
      }
    }
    return cleaned;
  }
  return err;
}

/**
 * Run `git status --porcelain=v1 -z` and return the raw NUL-separated records.
 * Each record is `XY path` — first 2 chars are status, char 3 is space, rest is path.
 * Renames/copies use `XY orig\0new` but those statuses are blockers anyway.
 */
async function collectPorcelainRecords(worktreePath: string): Promise<string[]> {
  const { stdout } = await git(['status', '--porcelain=v1', '-z'], { cwd: worktreePath });
  return stdout.split('\0').filter((r) => r.length > 0);
}

function categorizePorcelainRecords(records: string[]): {
  deletions: string[];
  modifications: string[];
  blockers: string[];
} {
  const deletions: string[] = [];
  const modifications: string[] = [];
  const blockers: string[] = [];
  for (const rec of records) {
    const xy = rec.slice(0, 2);
    const pathPart = rec.slice(3);
    if (xy === ' D') {
      deletions.push(pathPart);
    } else if (xy === ' M') {
      modifications.push(pathPart);
    } else {
      blockers.push(`${xy} ${pathPart}`);
    }
  }
  return { deletions, modifications, blockers };
}

function recoverablePorcelainState(
  records: string[],
  allowTrackedModifications: boolean,
): {
  deletions: string[];
  modifications: string[];
  blockers: string[];
} {
  const { deletions, modifications, blockers } = categorizePorcelainRecords(records);
  return {
    deletions,
    modifications,
    blockers: allowTrackedModifications
      ? blockers
      : [...blockers, ...modifications.map((p) => ` M ${p}`)],
  };
}

function hasStagedPorcelainChanges(records: string[]): boolean {
  return records.some((record) => {
    const xy = record.slice(0, 2);
    return xy !== '??' && xy[0] !== ' ';
  });
}

function getAutopodSyncStagingPath(record: string): string | null {
  if (record.slice(0, 2) !== '??') return null;
  const pathPart = record.slice(3).replace(/\/$/, '');
  const topLevel = pathPart.split('/')[0];
  if (!topLevel || !AUTOPOD_SYNC_STAGING_PREFIXES.some((prefix) => topLevel.startsWith(prefix))) {
    return null;
  }
  return topLevel;
}

async function removeAutopodSyncStagingRecords(
  worktreePath: string,
  records: string[],
): Promise<boolean> {
  const stagingPaths = new Set<string>();
  for (const record of records) {
    const stagingPath = getAutopodSyncStagingPath(record);
    if (stagingPath) stagingPaths.add(stagingPath);
  }
  if (stagingPaths.size === 0) return false;

  await Promise.all(
    [...stagingPaths].map((stagingPath) =>
      fs.rm(path.join(worktreePath, stagingPath), { recursive: true, force: true }),
    ),
  );
  return true;
}

export interface LocalWorktreeManagerConfig {
  /** Durable source custody, including terminal tasks and orphan-conflict paths. */
  assertPathMutable?: (worktreePath: string) => void;
  cacheDir?: string;
  worktreeDir?: string;
  logger: Logger;
  /** Stores so the auto-commit LLM helper resolves live provider-account credentials. */
  llmDeps?: ProfileLlmClientDeps;
  githubAuth?: DaemonGitHubAuth;
  azureDevOpsAuth?: AzureDevOpsAuth;
}

/**
 * Git bare-repo cache + worktree manager for local-first execution.
 *
 * Avoids cloning every time by maintaining bare repos as a cache layer.
 * Each pod gets its own worktree checked out from the bare repo.
 */
export class LocalWorktreeManager implements WorktreeManager {
  readonly supportsCreateOnlyPublication = true as const;
  async assertSourceDescendsFrom(
    worktreePath: string,
    head: string,
    candidateHead?: string,
  ): Promise<void> {
    const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
    const options = {
      cwd: worktreePath,
      env: SOURCE_GIT_ENV,
      ...(candidateHead !== undefined ? { timeout: 30_000 } : {}),
    };
    if (!sha.test(head) || (candidateHead !== undefined && !sha.test(candidateHead)))
      throw new AutopodError('Exact source ancestor required', 'CHECKPOINT_SOURCE_UNVERIFIED', 409);
    if (candidateHead !== undefined) {
      // Don't accept a short object name, tag, or hash-shaped ref in place of a
      // pinned commit. SOURCE_GIT_ENV excludes grafts, replacements and lazy fetch.
      for (const commit of new Set([head, candidateHead])) {
        const { stdout } = await git(['rev-parse', '--verify', `${commit}^{commit}`], options);
        if (stdout.trim() !== commit)
          throw new AutopodError(
            'Pinned commit identity unavailable',
            'CHECKPOINT_SOURCE_UNVERIFIED',
            409,
          );
      }
    }
    await git(
      [
        '--no-replace-objects',
        '-c',
        'core.hooksPath=/dev/null',
        'merge-base',
        '--is-ancestor',
        head,
        candidateHead ?? 'HEAD',
      ],
      options,
    );
  }

  async selectRetainedContinuationSource(
    config: Parameters<NonNullable<WorktreeManager['selectRetainedContinuationSource']>>[0],
  ) {
    const [candidate, original] = await Promise.all([
      fs.realpath(config.worktreePath),
      fs.realpath(config.originalWorktreePath),
    ]);
    const independent = async () => {
      const common = async (cwd: string) =>
        fs.realpath(
          path.resolve(
            cwd,
            (
              await git(['rev-parse', '--git-common-dir'], { cwd, env: SOURCE_GIT_ENV })
            ).stdout.trim(),
          ),
        );
      const [left, right] = await Promise.all([common(candidate), common(original)]);
      if (candidate === original || left === right)
        throw new AutopodError(
          'Continuation must use independent source and Git storage',
          'CHECKPOINT_SOURCE_UNVERIFIED',
          409,
        );
      config.assertCurrent();
    };
    await independent();
    const before = await this.inspectSourceAdoption(candidate, config.branch);
    if (
      before.commitSha !== config.head ||
      (config.remoteHead !== undefined &&
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(config.remoteHead))
    )
      throw new AutopodError(
        'Prepared source or exact remote selection changed',
        'CHECKPOINT_SOURCE_UNVERIFIED',
        409,
      );
    const remote = await this.getAuthenticatedRemote(candidate);
    assertMergeRepository(
      { repository: config.repository, branch: config.branch, baseBranch: config.branch },
      remote.url,
    );
    const ref = 'refs/autopod/retained-continuation/source';
    const baseRef = `refs/remotes/origin/${config.baseBranch}`;
    await git(['check-ref-format', `refs/heads/${config.branch}`], {
      cwd: candidate,
      env: SOURCE_GIT_ENV,
    });
    await git(['check-ref-format', baseRef], { cwd: candidate, env: SOURCE_GIT_ENV });
    await git(
      [
        '--no-replace-objects',
        '-c',
        'core.hooksPath=/dev/null',
        'fetch',
        '--no-tags',
        remote.url,
        `+refs/heads/${config.baseBranch}:${baseRef}`,
        ...(config.remoteHead ? [`refs/heads/${config.branch}:${ref}`] : []),
      ],
      {
        cwd: candidate,
        credential: remote.credential,
        credentialUrl: remote.url,
        env: SOURCE_GIT_ENV,
        timeout: 60_000,
      },
    );
    await independent();
    const baseCommitSha = (
      await git(['rev-parse', baseRef], { cwd: candidate, env: SOURCE_GIT_ENV })
    ).stdout.trim();
    const fetched = config.remoteHead
      ? (await git(['rev-parse', ref], { cwd: candidate, env: SOURCE_GIT_ENV })).stdout.trim()
      : config.head;
    if (config.remoteHead && fetched !== config.remoteHead)
      throw new AutopodError(
        'Remote branch changed; original work remains retained',
        'SOURCE_REMOTE_CHANGED',
        409,
      );
    // This branch belongs to a new private clone, never the original or a remote ref.
    if (config.remoteHead)
      await git(
        [
          '--no-replace-objects',
          '-c',
          'core.hooksPath=/dev/null',
          'checkout',
          '--no-overwrite-ignore',
          '-B',
          config.branch,
          ref,
        ],
        { cwd: candidate, env: SOURCE_GIT_ENV },
      );
    await independent();
    const source = await this.inspectSourceAdoption(candidate, config.branch);
    if (source.commitSha !== fetched)
      throw new AutopodError('Selected source changed', 'CHECKPOINT_SOURCE_UNVERIFIED', 409);
    return { head: source.commitSha, tree: source.treeSha, baseCommitSha };
  }

  async prepareSourceAdoption(config: PrepareSourceAdoption) {
    const remote = await this.getAuthenticatedRemote(config.worktreePath);
    assertMergeRepository(
      { repository: config.repository, branch: config.branch, baseBranch: config.branch },
      remote.url,
    );
    config.assertCurrent();
    try {
      return await preparePinnedAdoption(
        config,
        (args) => git(args, { cwd: config.worktreePath, timeout: 60_000, env: SOURCE_GIT_ENV }),
        async (ref) => {
          config.assertCurrent();
          await git(['fetch', '--no-tags', remote.url, `+refs/heads/${config.branch}:${ref}`], {
            cwd: config.worktreePath,
            timeout: 60_000,
            credential: remote.credential,
            credentialUrl: remote.url,
            env: SOURCE_GIT_ENV,
          });
        },
      );
    } catch (error) {
      if (error instanceof AutopodError) throw error;
      throw sanitizeGitError(error);
    }
  }

  async applySourceAdoption(config: PrepareSourceAdoption): Promise<void> {
    await applyPinnedAdoption(config, (args) =>
      git(args, { cwd: config.worktreePath, timeout: 60_000, env: SOURCE_GIT_ENV }),
    );
  }

  async inspectSourcePreservation(worktreePath: string, branch: string) {
    const source = await inspectPreservationGit(
      (args) => git(args, { cwd: worktreePath, timeout: 30000, env: SOURCE_GIT_ENV }),
      branch,
    );
    return {
      branch,
      commitSha: source.head,
      treeSha: source.tree,
      worktreeClean: source.worktreeClean,
      changes: source.changes,
    };
  }

  async inspectSourceAdoption(
    worktreePath: string,
    branch: string,
    options?: { allowSupplementalFiles: true },
  ) {
    const inspect = options?.allowSupplementalFiles
      ? inspectSupplementalAdoptionGit
      : inspectAdoptionGit;
    const source = await inspect(
      (args) =>
        git(args, {
          cwd: worktreePath,
          timeout: 30_000,
          env: SOURCE_GIT_ENV,
          inspectionStep: 'strict_adoption',
        }),
      branch,
    );
    return { branch, commitSha: source.head, treeSha: source.tree, worktreeClean: true };
  }

  async observeSourceBranch(
    worktreePath: string,
    repository: string,
    branch: string,
    pat?: string,
  ): Promise<string> {
    const remote = await this.getAuthenticatedRemote(worktreePath, pat);
    // Publication receipts also support local file transports (including the
    // real-Git fixture). This is source-ref observation, not provider merge authority.
    if (repository.startsWith('file:')) {
      const observed = path.isAbsolute(remote.url) ? `file://${remote.url}` : remote.url;
      const canonical = (value: string) => {
        const url = new URL(value);
        if (url.protocol !== 'file:' || url.username || url.password || url.search || url.hash)
          throw new Error('Invalid local source repository');
        return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '').replace(/\.git$/, '')}`;
      };
      if (canonical(repository) !== canonical(observed))
        throw new Error('Local publication repository changed');
    } else assertMergeRepository({ repository, branch, baseBranch: branch }, remote.url);
    await git(['check-ref-format', `refs/heads/${branch}`], { cwd: worktreePath });
    try {
      const result = await git(['ls-remote', '--exit-code', remote.url, `refs/heads/${branch}`], {
        cwd: worktreePath,
        timeout: 30_000,
        credential: remote.credential,
        credentialUrl: remote.url,
      });
      const lines = result.stdout.trim().split('\n');
      const [head, ref] = (lines[0] ?? '').split(/\s+/);
      if (
        lines.length !== 1 ||
        ref !== `refs/heads/${branch}` ||
        !head ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)
      )
        throw new AutopodError(
          'Remote source observation unavailable',
          'SOURCE_REMOTE_UNAVAILABLE',
          409,
        );
      return head;
    } catch (error) {
      if (error instanceof AutopodError) throw error;
      throw sanitizeGitError(error);
    }
  }

  async inspectSource(worktreePath: string, expectedBranch: string) {
    const run = (inspectionStep: string, ...args: string[]) =>
      git(args, { cwd: worktreePath, timeout: 30_000, env: SOURCE_GIT_ENV, inspectionStep });
    const branch = (await run('branch', 'rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim();
    const commitSha = (await run('head', 'rev-parse', 'HEAD')).stdout.trim();
    const treeSha = (await run('tree', 'rev-parse', `${commitSha}^{tree}`)).stdout.trim();
    const status = await run(
      'status',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=normal',
    );
    const after = (await run('head_recheck', 'rev-parse', 'HEAD')).stdout.trim();
    const branchAfter = (
      await run('branch_recheck', 'rev-parse', '--abbrev-ref', 'HEAD')
    ).stdout.trim();
    if (branch !== expectedBranch || branchAfter !== branch)
      throw inspectionError('wrong_branch', 'branch_recheck');
    if (after !== commitSha) throw inspectionError('head_changed', 'head_recheck');
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commitSha) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(treeSha)
    )
      throw new AutopodError(
        'Local source identity changed during recovery; retain resources.',
        'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED',
        409,
      );
    return { branch, commitSha, treeSha, worktreeClean: status.stdout.length === 0 };
  }

  async readSnapshotArchive(params: { repoUrl: string; revision: string }): Promise<Buffer> {
    if (!/^[a-f0-9]{40}$/.test(params.revision))
      throw new AutopodError(
        'Reference repository requires an exact commit',
        'REFERENCE_REVISION_INVALID',
        400,
      );
    const remote = await this.getAuthenticatedRemoteForRepo(params.repoUrl);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'autopod-reference-'));
    try {
      const bare = path.join(directory, 'source.git');
      const archive = path.join(directory, 'source.tar.gz');
      await git(['init', '--bare', bare], { timeout: 30_000 });
      await git(['fetch', '--depth=1', '--no-tags', remote.url, params.revision], {
        cwd: bare,
        credential: remote.credential,
        credentialUrl: remote.url,
        timeout: 180_000,
      });
      const observed = await git(['rev-parse', 'FETCH_HEAD^{commit}'], {
        cwd: bare,
        timeout: 30_000,
      });
      if (observed.stdout.trim() !== params.revision)
        throw new AutopodError(
          'Reference commit did not match the admitted snapshot',
          'REFERENCE_REVISION_CHANGED',
          409,
        );
      const tree = await git(['ls-tree', '-r', '-l', '-z', params.revision], {
        cwd: bare,
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      let expandedBytes = 0;
      for (const entry of tree.stdout.split('\0').filter(Boolean)) {
        const header = entry.slice(0, entry.indexOf('\t')).trim().split(/\s+/);
        if (header[1] === 'commit') continue;
        const size = Number(header[3]);
        if (!Number.isSafeInteger(size) || size < 0)
          throw new AutopodError('Reference tree size is unavailable', 'REFERENCE_INVALID', 409);
        expandedBytes += size;
      }
      if (expandedBytes > 512 * 1024 * 1024)
        throw new AutopodError(
          'Expanded reference source exceeds 512 MiB',
          'REFERENCE_TOO_LARGE',
          400,
        );
      await git(['archive', '--format=tar.gz', `--output=${archive}`, params.revision], {
        cwd: bare,
        timeout: 60_000,
      });
      if ((await fs.stat(archive)).size > 128 * 1024 * 1024)
        throw new AutopodError('Reference archive exceeds 128 MiB', 'REFERENCE_TOO_LARGE', 400);
      return await fs.readFile(archive);
    } catch (error) {
      // Keep provider diagnostics and possible trace headers inside the daemon process.
      if (error instanceof AutopodError) throw error;
      throw new AutopodError(
        'Could not fetch the frozen reference commit',
        'REFERENCE_FETCH_FAILED',
        409,
      );
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  async inspectContractBase(worktreePath: string, baseBranch: string, facts: RequiredFact[]) {
    return inspectContractBase(worktreePath, baseBranch, facts);
  }

  private cacheDir: string;
  private worktreeDir: string;
  private logger: Logger;
  private llmDeps?: ProfileLlmClientDeps;
  private assertPathMutable: (worktreePath: string) => void;
  private readonly hasPathCustodyGuard: boolean;

  /** Per-repo mutex to avoid git lock contention during concurrent fetches. */
  private repoLocks = new KeyedPromiseQueue();

  private githubAuth?: DaemonGitHubAuth;
  private azureDevOpsAuth?: AzureDevOpsAuth;

  constructor(config: LocalWorktreeManagerConfig) {
    this.assertPathMutable = config.assertPathMutable ?? (() => {});
    this.hasPathCustodyGuard = config.assertPathMutable !== undefined;
    this.cacheDir =
      config.cacheDir ??
      process.env.AUTOPOD_REPO_CACHE ??
      path.join(os.homedir(), '.autopod', 'repos');
    this.worktreeDir =
      config.worktreeDir ??
      process.env.AUTOPOD_WORKTREE_DIR ??
      path.join(os.homedir(), '.autopod', 'worktrees');
    this.logger = config.logger;
    this.llmDeps = config.llmDeps;
    this.githubAuth = config.githubAuth;
    this.azureDevOpsAuth = config.azureDevOpsAuth;
  }

  async create(config: WorktreeCreateConfig): Promise<WorktreeResult> {
    const { repoUrl, branch, baseBranch } = config;
    const startBranch = config.startBranch ?? baseBranch;
    const cacheKey = this.sanitizeRepoUrl(repoUrl);
    const bareRepoPath = path.join(this.cacheDir, `${cacheKey}.git`);
    let remote: AuthenticatedRemote;
    try {
      remote = await this.getAuthenticatedRemoteForRepo(repoUrl);
    } catch (err) {
      if (err instanceof DaemonGitHubAuthError) {
        if (err.code === 'GH_TIMEOUT') {
          throw new GitTransientFetchError(baseBranch, 'base', err.message.slice(0, 500));
        }
        throw new GitCredentialError(err.message, 'github', 'fetch', err.message.slice(0, 500));
      }
      throw err;
    }

    await fs.mkdir(this.cacheDir, { recursive: true });
    await fs.mkdir(this.worktreeDir, { recursive: true });

    // Create worktree — use sessionId-derived path if provided, else branch-derived
    const sessionDir = config.sessionId ? config.sessionId : branch.replace(/[^a-zA-Z0-9_-]/g, '_');
    const worktreePath = path.join(this.worktreeDir, sessionDir);

    // Ensure bare repo exists, fetch latest, and create worktree — all inside the
    // per-repo lock so the ref cannot change between fetch and worktree add.
    const prepareWorktree = (remote: AuthenticatedRemote) =>
      this.repoLocks.run(cacheKey, async () => {
        const valid = await this.isBareRepoValid(bareRepoPath);
        if (!valid) {
          // Remove any incomplete/stale directory before cloning
          this.assertPathMutable(bareRepoPath);
          await fs.rm(bareRepoPath, { recursive: true, force: true });
          this.logger.info({ repoUrl, bareRepoPath }, 'Cloning bare repo');
          // Clone with auth URL so the initial fetch authenticates, then immediately
          // reset origin to the clean URL — containers mount the bare repo and must
          // not be able to read the PAT from git config.
          try {
            await git(['clone', '--bare', remote.url, bareRepoPath], {
              credential: remote.credential,
              credentialUrl: remote.url,
            });
          } catch (err) {
            throw this.requiredRemoteFetchFailure(err, baseBranch, 'base', 'clone');
          }
          await git(['remote', 'set-url', 'origin', repoUrl], {
            cwd: bareRepoPath,
          });
        }

        // Always fetch to populate refs/remotes/origin/* — git clone --bare only creates
        // refs/heads/*, so worktree add would fail without this fetch on a fresh clone.
        // Use auth URL directly so the credential is never persisted in git config.
        this.logger.info({ bareRepoPath }, 'Fetching latest into bare repo');
        // Explicit refspec per CLAUDE.md — wildcard fetches fail on Azure File Share.
        // Required base/start refs are remote-only. A stale bare-cache head must never
        // satisfy a new pod: fetch and worktree creation remain under one repo lock.
        const baseBranchRef = await this.fetchBranchRef({
          remote,
          bareRepoPath,
          branch: baseBranch,
          purpose: 'base',
          branchPurpose: 'base',
        });
        const startBranchRef =
          startBranch === baseBranch
            ? baseBranchRef
            : await this.fetchBranchRef({
                remote,
                bareRepoPath,
                branch: startBranch,
                purpose: 'start',
                branchPurpose: 'start',
              });

        // If the requested branch already exists on the remote, fetch it and use it
        // as the start point so we don't blow away existing work with -B.
        let startPoint = startBranchRef;
        if (branch !== startBranch) {
          try {
            await git(
              ['fetch', remote.url, `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
              {
                cwd: bareRepoPath,
                credential: remote.credential,
                credentialUrl: remote.url,
              },
            );
            // Fetch succeeded — branch exists on remote, use it as start point
            startPoint = `refs/remotes/origin/${branch}`;
            this.logger.info({ branch }, 'Branch exists on remote — resuming from it');
          } catch {
            // Branch doesn't exist on remote yet — normal for new pods
            this.logger.info(
              { branch, startBranch },
              'Branch not found on remote — creating from startBranch',
            );
          }
        }

        const allocation = config.allocation?.begin('original-worktree', worktreePath);
        const vacant = allocation ? await pathVacant(worktreePath).catch(() => null) : null;
        if (vacant === false) allocation?.refuse('reused-or-foreign', 'worktree-path-preexisted');
        if (vacant === null) allocation?.refuse('unverified', 'worktree-path-unobservable');
        // Clean up stale worktree registration if a previous pod left one behind
        // (e.g. killed pod whose cleanup didn't fully complete).
        // Always try both git worktree remove AND fs.rm — either alone can leave remnants.
        this.assertPathMutable(worktreePath);
        await git(['worktree', 'remove', '--force', worktreePath], {
          cwd: bareRepoPath,
        }).catch(() => {});
        this.assertPathMutable(worktreePath);
        await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
        await this.pruneWorktrees(bareRepoPath);

        // -B force-creates branch to handle retry scenarios
        this.logger.info({ worktreePath, branch, startPoint }, 'Creating worktree');
        let reservation: Awaited<ReturnType<typeof physicalIdentity>> | undefined;
        if (allocation && vacant) {
          try {
            this.assertPathMutable(worktreePath);
            // Git accepts an existing empty directory. Reserve that exact object
            // ourselves so a successful add cannot bless a competing checkout.
            await fs.mkdir(worktreePath);
            reservation = await physicalIdentity(worktreePath, 'directory');
          } catch (err) {
            const conflict = (err as NodeJS.ErrnoException).code === 'EEXIST';
            allocation.refuse(
              conflict ? 'reused-or-foreign' : 'unverified',
              'worktree-reservation-unproven',
            );
          }
        }
        try {
          this.assertPathMutable(worktreePath);
          await git(['worktree', 'add', '-B', branch, worktreePath, startPoint], {
            cwd: bareRepoPath,
          });
        } catch (addErr: unknown) {
          if (reservation) allocation?.refuse('unverified', 'git-add-did-not-confirm-reservation');
          reservation = undefined;
          // Handle "branch already used by worktree at X" — stale/orphaned worktree from a
          // previous pod run (e.g. old branch-name-derived paths before sessionId naming).
          const msg = addErr instanceof Error ? addErr.message : String(addErr);
          const match = /already (?:used by worktree|checked out) at '(.+)'/.exec(msg);
          if (match?.[1]) {
            const conflictPath = match[1];
            this.assertPathMutable(conflictPath);
            this.logger.warn(
              { conflictPath, branch },
              'Branch locked by orphaned worktree — removing and retrying',
            );
            await git(['worktree', 'remove', '--force', conflictPath], {
              cwd: bareRepoPath,
            }).catch(() => {});
            this.assertPathMutable(conflictPath);
            await fs.rm(conflictPath, { recursive: true, force: true }).catch(() => {});
            await this.pruneWorktrees(bareRepoPath);
            await git(['worktree', 'add', '-B', branch, worktreePath, startPoint], {
              cwd: bareRepoPath,
            });
          } else {
            throw addErr;
          }
        }

        if (allocation && reservation) {
          const identity = await gitWorktreeIdentity(
            worktreePath,
            'shared-cache',
            bareRepoPath,
          ).catch(() => null);
          if (identity && samePhysical(reservation, identity.worktree)) allocation.owned(identity);
          else allocation.refuse('unverified', 'git-registration-unproven');
        }

        // Defense-in-depth against daemon-injected tooling artifacts leaking into PRs.
        // For workspace pods we still write /workspace/.mcp.json (the user's interactive
        // claude needs project-level discovery); the per-worktree info/exclude makes git
        // ignore it so it can never be staged. This is per-clone, not committed, and
        // invisible to the user.
        //
        // `.autopod/pi-handoff.md` is the mirrored copy of the pod's handoff
        // instructions (Pi → workspace). Excluding it here keeps it out of the
        // host-side auto-commit paths — both the plain `ap complete` push
        // (`mergeBranch`) and the promote-time `commitPendingChanges` run
        // `git add -A` in this worktree and honour this shared info/exclude — so
        // the handoff can never accidentally ship. The user can still stage it
        // deliberately with `git add -f`.
        await this.appendWorktreeExcludes(worktreePath, [
          '.mcp.json',
          '.autopod/pi-handoff.md',
          '/.autopod/provider-failover.md',
        ]).catch((err) => {
          this.logger.warn(
            { err, worktreePath },
            'Failed to write info/exclude — daemon artifacts may leak into commits',
          );
        });
      });
    try {
      await prepareWorktree(remote);
    } catch (err) {
      // classifyRemoteError already dropped the rejected token; one retry with a
      // fresh one recovers from a cached token that ADO stopped accepting.
      if (
        !(
          err instanceof GitCredentialError &&
          err.service === 'ado' &&
          this.azureDevOpsAuth?.invalidate
        )
      )
        throw err;
      this.logger.warn(
        { repoUrl, op: err.op },
        'Azure DevOps rejected the daemon token — retrying once with a fresh token',
      );
      await prepareWorktree(await this.getAuthenticatedRemoteForRepo(repoUrl));
    }

    // Resolve HEAD inside the worktree so callers (pod-manager) can persist
    // startCommitSha *before* the container starts. Without this the diff
    // endpoint would fall back to merge-base-with-baseBranch and surface the
    // entire PR's prior sibling commits as the fix pod's "work". Best-effort:
    // a failure here doesn't fail the whole create — the in-container poller
    // will retry and persist later.
    let startCommitSha = '';
    try {
      const result = await git(['rev-parse', 'HEAD'], { cwd: worktreePath });
      startCommitSha = result.stdout?.trim() ?? '';
    } catch (err) {
      this.logger.warn(
        { err: sanitizeGitError(err), worktreePath },
        'Failed to resolve worktree HEAD — startCommitSha will be captured later by the in-container poller',
      );
    }

    return { worktreePath, bareRepoPath, startCommitSha };
  }

  /**
   * Append entries to the per-worktree git info/exclude file. Resolves the path via
   * `git rev-parse --git-path info/exclude` so worktree mode (where .git is a file)
   * is handled correctly.
   */
  private async appendWorktreeExcludes(worktreePath: string, entries: string[]): Promise<void> {
    if (entries.length === 0) return;
    const { stdout } = await git(['rev-parse', '--git-path', 'info/exclude'], {
      cwd: worktreePath,
    });
    const excludePath = path.resolve(worktreePath, stdout.trim());
    await fs.mkdir(path.dirname(excludePath), { recursive: true });
    let existing = '';
    try {
      existing = await fs.readFile(excludePath, 'utf8');
    } catch {
      // File absent — first write
    }
    const existingLines = new Set(
      existing
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean),
    );
    const toAppend = entries.filter((e) => !existingLines.has(e));
    if (toAppend.length === 0) return;
    const prefix = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    await fs.writeFile(excludePath, `${existing}${prefix}${toAppend.join('\n')}\n`, 'utf8');
  }

  async ensureExcludes(worktreePath: string, entries: string[]): Promise<void> {
    // Daemon paths are relative to the worktree root. Do not hide a user's
    // same-named file in another directory.
    await this.appendWorktreeExcludes(
      worktreePath,
      entries.map((entry) => `/${entry}`),
    );
    for (const entry of entries) {
      // A global ignore is not proof: finalization and recovery disable it.
      // A tracked file must also fail this check before the handoff is written.
      await git(['-c', PORTABLE_GIT_EXCLUDES, 'check-ignore', '-q', '--', entry], {
        cwd: worktreePath,
        env: SOURCE_GIT_ENV,
      });
    }
  }

  private async pruneWorktrees(bareRepoPath: string): Promise<void> {
    // Pruning is optional and repository-wide. Never let a custody refusal
    // escape into cleanup's filesystem-removal fallback.
    try {
      this.assertPathMutable(bareRepoPath);
      if (this.hasPathCustodyGuard) {
        const { stdout } = await git(['worktree', 'list', '--porcelain', '-z'], {
          cwd: bareRepoPath,
        });
        const locations = stdout.split('\0').filter((field) => field.startsWith('worktree '));
        if (!locations.length) return;
        for (const location of locations)
          this.assertPathMutable(location.slice('worktree '.length));
        // Also covers an admission during the registry read, and source paths
        // that were already unavailable when their hold was recorded.
        this.assertPathMutable(bareRepoPath);
      }
      await git(['worktree', 'prune'], { cwd: bareRepoPath });
    } catch (err) {
      this.logger.debug({ err, bareRepoPath }, 'Skipping unavailable or retained worktree pruning');
    }
  }

  async cleanup(worktreePath: string): Promise<void> {
    this.assertPathMutable(worktreePath);
    // Find the bare repo that owns this worktree
    try {
      const { stdout } = await git(['rev-parse', '--git-common-dir'], {
        cwd: worktreePath,
      });
      const bareRepoPath = path.resolve(worktreePath, stdout.trim());
      this.assertPathMutable(worktreePath);
      await git(['worktree', 'remove', '--force', worktreePath], {
        cwd: bareRepoPath,
      }).catch(async () => {
        // Fallback: rm -rf if git worktree remove fails
        this.logger.warn({ worktreePath }, 'git worktree remove failed, falling back to rm -rf');
        this.assertPathMutable(worktreePath);
        await fs.rm(worktreePath, { recursive: true, force: true });
      });

      // Prune stale worktree refs
      await this.pruneWorktrees(bareRepoPath);
    } catch {
      // If we can't determine the bare repo, just nuke the directory
      this.logger.warn({ worktreePath }, 'Cannot determine bare repo, removing directory directly');
      this.assertPathMutable(worktreePath);
      await fs.rm(worktreePath, { recursive: true, force: true });
    }
  }

  async getDiffStats(
    worktreePath: string,
    baseBranch?: string,
    sinceCommit?: string,
    options?: { forCompletion: boolean },
  ): Promise<DiffStats> {
    if (options?.forCompletion) {
      const base =
        sinceCommit ?? (baseBranch && (await this.resolveMergeBase(worktreePath, baseBranch)));
      if (!base) throw new Error('Cannot verify completion without a Git base');
      // After auto-commit, neither tracked edits nor untracked source may be
      // left behind. Ignore mode-only worktree noise just as staging does.
      const { stdout } = await git(
        [
          '-c',
          PORTABLE_GIT_EXCLUDES,
          '-c',
          'core.fileMode=false',
          '-c',
          'core.fsmonitor=false',
          'status',
          '--porcelain=v1',
          '-z',
          '--untracked-files=all',
          '--',
          '.',
          ...REVIEW_DIFF_EXCLUDE_PATHSPECS,
        ],
        { cwd: worktreePath, env: SOURCE_GIT_ENV },
      );
      if (stdout) throw new Error('Uncommitted source remains after auto-commit');
      return this.getNormalizedDiffStats(worktreePath, [base, 'HEAD'], true);
    }
    try {
      if (baseBranch || sinceCommit) {
        // biome-ignore lint/style/noNonNullAssertion: guarded by `if (baseBranch || sinceCommit)` — baseBranch is non-null when sinceCommit is absent
        const base = sinceCommit ?? (await this.resolveMergeBase(worktreePath, baseBranch!));

        if (!base) {
          this.logger.warn(
            { worktreePath, baseBranch },
            'getDiffStats: could not resolve base ref — returning zeros',
          );
          return { filesChanged: 0, linesAdded: 0, linesRemoved: 0 };
        }

        // Committed changes: base..HEAD
        const committed = await this.getNormalizedDiffStats(worktreePath, [base, 'HEAD']);

        // Uncommitted changes: working tree vs HEAD (staged + unstaged)
        const uncommitted = await this.getNormalizedDiffStats(worktreePath, ['HEAD']);

        return {
          filesChanged: committed.filesChanged + uncommitted.filesChanged,
          linesAdded: committed.linesAdded + uncommitted.linesAdded,
          linesRemoved: committed.linesRemoved + uncommitted.linesRemoved,
        };
      }

      // Fallback: uncommitted changes only (legacy behaviour)
      return await this.getNormalizedDiffStats(worktreePath, ['HEAD']);
    } catch (err) {
      this.logger.error({ err, worktreePath }, 'getDiffStats failed — returning zeros');
      return { filesChanged: 0, linesAdded: 0, linesRemoved: 0 };
    }
  }

  async classifyCanonicalDiff(
    worktreePath: string,
    baseCommit: string,
    expectedHead: string,
    expectedTree: string,
  ): Promise<CanonicalDiffClassification> {
    let hostHead: string | undefined;
    let hostTree: string | undefined;
    try {
      const baseResult = await git(['rev-parse', `${baseCommit}^{commit}`], { cwd: worktreePath });
      if (!baseResult.stdout.trim()) return { outcome: 'unavailable', code: 'BASE_UNAVAILABLE' };
    } catch {
      return { outcome: 'unavailable', code: 'BASE_UNAVAILABLE' };
    }

    try {
      const [headResult, treeResult] = await Promise.all([
        git(['rev-parse', 'HEAD'], { cwd: worktreePath }),
        git(['rev-parse', 'HEAD^{tree}'], { cwd: worktreePath }),
      ]);
      hostHead = headResult.stdout.trim();
      hostTree = treeResult.stdout.trim();
    } catch {
      return { outcome: 'unavailable', code: 'GIT_FAILURE' };
    }

    if (hostHead !== expectedHead || hostTree !== expectedTree) {
      return { outcome: 'unavailable', code: 'HOST_PROOF_MISMATCH', hostHead, hostTree };
    }

    try {
      const stats = await this.getNormalizedDiffStats(worktreePath, [baseCommit, 'HEAD']);
      return {
        outcome: stats.filesChanged > 0 ? 'changed' : 'unchanged',
        stats,
        hostHead,
        hostTree,
      };
    } catch {
      return { outcome: 'unavailable', code: 'GIT_FAILURE', hostHead, hostTree };
    }
  }

  async hasChangesAgainstBase(worktreePath: string, baseBranch: string): Promise<boolean> {
    const base = await this.resolveMergeBase(worktreePath, baseBranch);
    if (!base) {
      throw new Error(`Could not resolve merge-base for '${baseBranch}'`);
    }

    try {
      await git(['diff', '--quiet', base, ...REVIEW_DIFF_EXCLUDE_PATHSPECS], { cwd: worktreePath });
      return false;
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) {
        return true;
      }
      throw sanitizeGitError(err);
    }
  }

  async getChangedPathsAgainstBase(
    worktreePath: string,
    baseBranch: string,
    exactBase?: string,
  ): Promise<string[]> {
    // The isolated saved-host checkout has no remote or base refs.
    if (exactBase && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(exactBase))
      throw new Error('Exact base commit required');
    const base = exactBase ?? (await this.resolveMergeBase(worktreePath, baseBranch, true));
    if (!base) {
      throw new Error(`Could not resolve merge-base for '${baseBranch}'`);
    }

    try {
      const { stdout } = await git(
        ['diff', '--name-only', '-z', base, ...REVIEW_DIFF_EXCLUDE_PATHSPECS],
        {
          cwd: worktreePath,
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      return stdout.split('\0').filter(Boolean);
    } catch (err) {
      throw sanitizeGitError(err);
    }
  }

  async getDiff(
    worktreePath: string,
    baseBranch: string,
    maxLength = 200_000,
    sinceCommit?: string,
    purpose: 'review' | 'preview' = 'review',
  ): Promise<string> {
    const base = sinceCommit ?? (await this.resolveMergeBase(worktreePath, baseBranch));

    if (!base) {
      throw new Error('getDiff: could not resolve base ref');
    }

    try {
      const bufOpts = { cwd: worktreePath, maxBuffer: 10 * 1024 * 1024 };

      // Single working-tree-vs-base diff. Earlier versions ran `git diff base HEAD`
      // and `git diff HEAD` separately and concatenated the output, which produced
      // a diff text that double-counted files touched by BOTH a commit and the
      // working tree. The classic failure mode: the agent committed adding `foo.cs`
      // (e.g. via the workspace handoff auto-commit) and then later `rm`'d it in
      // the working tree without committing the deletion. The combined output
      // contained two file sections — one "+++ foo.cs (added)" hunk from the
      // committed diff and one "--- foo.cs (deleted)" hunk from the uncommitted
      // diff — and AI reviewers latched onto the first hunk and flagged it as
      // scope creep, even though the net delta against base was zero.
      //
      // `git diff <base>` (single ref) compares the working tree directly to
      // <base>'s tree: committed and uncommitted changes are folded into one
      // coherent net delta. Files added then removed cancel out; files modified
      // multiple times show as a single end-state diff. This is what every
      // current caller (pre-submit reviewer, AI task reviewer, re-validation
      // reviewer) actually wants — they evaluate "what is the agent proposing
      // to land", not the intermediate commit history.
      //
      // Untracked files are still excluded (matches prior behaviour) — they
      // require `--no-index` or `git status -uall` and are intentionally not
      // part of the reviewer's scope.
      // Git supplies changed hunks, not entire lockfiles/generated assets. Keep the
      // existing size bound; previews alone may apply additional noise filtering.
      const excludes =
        purpose === 'preview' ? DIFF_EXCLUDE_PATHSPECS : REVIEW_DIFF_EXCLUDE_PATHSPECS;
      const { stdout: rawDiff } = await git(['diff', base, ...excludes], bufOpts);

      return truncateDiffAtFileBoundary(stripModeOnlyChanges(rawDiff), maxLength);
    } catch (err) {
      this.logger.warn({ err: sanitizeGitError(err), worktreePath }, 'getDiff: git diff failed');
      throw sanitizeGitError(err);
    }
  }

  async getBranchDiff(config: BranchDiffConfig): Promise<string> {
    const { repoUrl, branch, baseBranch, maxLength = 200_000 } = config;
    const cacheKey = this.sanitizeRepoUrl(repoUrl);
    const bareRepoPath = path.join(this.cacheDir, `${cacheKey}.git`);
    const remote = await this.getAuthenticatedRemoteForRepo(repoUrl);
    await fs.mkdir(this.cacheDir, { recursive: true });

    try {
      return await this.repoLocks.run(cacheKey, async () => {
        if (!(await this.isBareRepoValid(bareRepoPath))) {
          this.assertPathMutable(bareRepoPath);
          await fs.rm(bareRepoPath, { recursive: true, force: true });
          this.logger.info({ repoUrl, bareRepoPath }, 'getBranchDiff: cloning bare repo');
          try {
            await git(['clone', '--bare', remote.url, bareRepoPath], {
              credential: remote.credential,
              credentialUrl: remote.url,
            });
          } catch (err) {
            throw sanitizeGitError(err);
          }
          await git(['remote', 'set-url', 'origin', repoUrl], { cwd: bareRepoPath });
        }

        const branchRef = await this.fetchBranchRef({
          remote,
          bareRepoPath,
          branch,
          purpose: 'getBranchDiff',
        });

        let base = config.startCommitSha?.trim() || undefined;
        if (base) {
          try {
            await git(['rev-parse', '--verify', `${base}^{commit}`], { cwd: bareRepoPath });
          } catch {
            this.logger.warn(
              { branch, startCommitSha: base },
              'getBranchDiff: startCommitSha not found in repo cache; falling back to merge-base',
            );
            base = undefined;
          }
        }

        if (!base) {
          const baseRef = await this.fetchBranchRef({
            remote,
            bareRepoPath,
            branch: baseBranch,
            purpose: 'getBranchDiff',
          });
          const { stdout } = await git(['merge-base', branchRef, baseRef], {
            cwd: bareRepoPath,
          });
          base = stdout.trim() || undefined;
        }

        if (!base) return '';

        const { stdout } = await git(
          ['diff', '--no-color', base, branchRef, ...DIFF_EXCLUDE_PATHSPECS],
          {
            cwd: bareRepoPath,
            maxBuffer: 10 * 1024 * 1024,
          },
        );
        return truncateDiffAtFileBoundary(stripModeOnlyChanges(stdout), maxLength);
      });
    } catch (err) {
      this.logger.warn(
        { err: sanitizeGitError(err), repoUrl, branch, baseBranch },
        'getBranchDiff failed — returning empty diff',
      );
      return '';
    }
  }

  async mergeBranch(config: MergeBranchConfig): Promise<BranchPublicationReceipt> {
    const { worktreePath, targetBranch, pat } = config;
    // Resolve remote authentication before committing or otherwise mutating the worktree.
    const remote = await this.getAuthenticatedRemote(worktreePath, pat);

    // Commit any uncommitted work (with deletion guard). Callers that know the worktree may be
    // out of sync with the container should pass `maxDeletions: 0` so a ghost mass-deletion
    // cannot be committed over the agent's real work.
    //
    // Daemon-injected code-intel servers (serena, roslyn-codelens) write per-project state
    // into /workspace at runtime. Excluding those paths here keeps the auto-commit immune to
    // tracked-then-missing flips between container generations — see agent-tooling-cache-paths.ts.
    const excludePaths = agentToolingCachePaths(config.profile?.codeIntelligence);
    if (config.commitMessage) {
      await this.commitPendingChanges(worktreePath, config.commitMessage, {
        maxDeletions: config.maxDeletions ?? 100,
        excludePaths,
      });
    } else if (config.profile && config.podModel) {
      await this.commitPendingChangesWithGeneratedMessage(
        worktreePath,
        config.podTask,
        config.profile,
        config.podModel,
        { maxDeletions: config.maxDeletions ?? 100, excludePaths },
      );
    } else {
      // No profile context (rare — only happens for callers that haven't been
      // updated). Fall back to the heuristic path inside generateAutoCommitMessage
      // by passing a synthetic profile with a null provider.
      this.logger.warn(
        { worktreePath },
        'mergeBranch called without profile/podModel — auto-commit message will be heuristic-only',
      );
      await this.commitPendingChanges(
        worktreePath,
        'chore: auto-commit uncommitted agent changes',
        { maxDeletions: config.maxDeletions ?? 100, excludePaths },
      );
    }

    return this.publishBranchWithRemote(worktreePath, targetBranch, remote, {
      expectedRepository: config.expectedRepository,
      onPrepared: config.onPrepared,
    });
  }

  async commitFiles(worktreePath: string, paths: string[], message: string): Promise<void> {
    if (paths.length === 0) return;

    try {
      // Stage the specific paths
      await git(['--literal-pathspecs', 'add', '--', ...paths], { cwd: worktreePath });

      // Check if there's anything staged
      try {
        await git(['--literal-pathspecs', 'diff', '--cached', '--quiet', '--', ...paths], {
          cwd: worktreePath,
        });
        // Exit 0 means nothing staged — skip commit
        return;
      } catch (error) {
        if ((error as { code?: unknown }).code !== 1) throw error;
      }

      await git(['--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...paths], {
        cwd: worktreePath,
      });
      this.logger.info({ worktreePath, fileCount: paths.length }, 'Committed files');
    } catch (err) {
      this.logger.warn({ err, worktreePath }, 'Failed to commit files');
      throw err;
    }
  }

  /**
   * Publish daemon-generated artifacts (validation screenshots) to their own ref.
   *
   * Committing them onto the pod's branch injects a file the agent never wrote
   * into the reviewed change, which breaks repo-level provenance and
   * changed-files gates (a capsule-gated repo rejected every pod for exactly
   * this reason). The tree is assembled in a throwaway index and committed
   * parentless, so the pod's branch, index and HEAD are never touched and the
   * ref carries no repo history.
   *
   * Artifact refs are not garbage-collected: a merged PR keeps rendering its
   * screenshots. They are namespaced (`autopod/screenshots/*`) so an operator can
   * prune them wholesale when the branch list gets noisy.
   */
  async pushArtifactBranch(config: PushArtifactBranchConfig): Promise<boolean> {
    const { worktreePath, paths, branch, commitMessage, pat } = config;
    if (paths.length === 0) return false;

    let tmpDir: string | null = null;
    try {
      // Resolve auth first — a missing credential should fail before any work.
      const remote = await this.getAuthenticatedRemote(worktreePath, pat);

      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autopod-artifact-'));
      const env = { GIT_INDEX_FILE: path.join(tmpDir, 'index') };

      await git(['read-tree', '--empty'], { cwd: worktreePath, env });
      // --force: the daemon may have added these paths to the worktree excludes
      // precisely to keep them out of the agent's commits.
      await git(['add', '--force', '--', ...paths], { cwd: worktreePath, env });

      const { stdout: staged } = await git(['ls-files'], { cwd: worktreePath, env });
      if (staged.trim().length === 0) {
        // Nothing was collected — publishing an empty ref would only produce
        // PR links that 404.
        return false;
      }

      const { stdout: treeSha } = await git(['write-tree'], { cwd: worktreePath, env });
      const { stdout: commitSha } = await git(
        ['commit-tree', treeSha.trim(), '-m', commitMessage],
        { cwd: worktreePath, env: { ...env, ...ARTIFACT_COMMIT_IDENTITY } },
      );

      // Force: a revalidation replaces this pod's screenshots in place.
      await git(
        ['push', '--no-verify', '--force', remote.url, `${commitSha.trim()}:refs/heads/${branch}`],
        {
          cwd: worktreePath,
          credential: remote.credential,
          credentialUrl: remote.url,
          env,
        },
      );
      this.logger.info({ worktreePath, branch }, 'Pushed artifact branch');
      return true;
    } catch (err) {
      // Non-fatal: screenshots are a review convenience, never a gate. The
      // caller drops the PR-body section rather than emitting dead links.
      this.logger.warn(
        { err: sanitizeGitError(err), worktreePath, branch },
        'Failed to push artifact branch — screenshots will be omitted from the PR body',
      );
      return false;
    } finally {
      if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async commitPendingChanges(
    worktreePath: string,
    message: string,
    options?: CommitPendingChangesOptions,
  ): Promise<boolean> {
    const hasStaged = await this.stageAllChanges(worktreePath, options?.excludePaths);
    if (!hasStaged) return false;
    return this.commitStagedChanges(worktreePath, message, options?.maxDeletions ?? 100);
  }

  async commitPendingChangesWithGeneratedMessage(
    worktreePath: string,
    podTask: string | undefined,
    profile: PodExecutionSettings,
    podModel: string,
    options?: CommitPendingChangesOptions,
  ): Promise<boolean> {
    // Default the exclude list from the profile when callers haven't supplied one
    // explicitly. mergeBranch already passes an explicit list; direct callers
    // (e.g. recovery in pod-manager) get the right behavior automatically.
    const excludePaths = options?.excludePaths ?? agentToolingCachePaths(profile.codeIntelligence);
    const hasStaged = await this.stageAllChanges(worktreePath, excludePaths);
    if (!hasStaged) return false;
    const result = await generateAutoCommitMessage(
      { worktreePath, podTask, profile, podModel, deps: this.llmDeps },
      this.logger,
    );
    if (result.usedFallback) {
      this.logger.warn(
        {
          worktreePath,
          profile: profile.name,
          modelProvider: profile.modelProvider,
          fallbackReason: result.fallbackReason,
          fallbackDetail: result.fallbackDetail,
        },
        'auto-commit message used heuristic/template fallback — daemon-side LLM helper failed',
      );
    }
    return this.commitStagedChanges(worktreePath, result.message, options?.maxDeletions ?? 100);
  }

  /**
   * Stage every change in the worktree, optionally skipping pathspec-excluded
   * directories. The exclude list lets us keep daemon-injected code-intel
   * caches (`.serena`, `.roslyn-codelens`, etc.) out of agent commits without
   * polluting the repo's `.gitignore`.
   *
   * Subtle git quirk: `git add -A -- . :(exclude)X` exits 1 with "paths are
   * ignored by one of your .gitignore files" when X is already in `.gitignore`
   * — git treats the explicit pathspec mention (even for exclude!) as a user
   * request to add that ignored path. We pre-filter via `check-ignore` and
   * drop excludes that gitignore already covers, since the pathspec would be
   * redundant *and* fatal in that case.
   */
  private async stageAllChanges(
    worktreePath: string,
    excludePaths?: readonly string[],
  ): Promise<boolean> {
    const args = ['add', '-A'];
    const effective = excludePaths?.length
      ? await this.filterExcludePathsForStaging(worktreePath, excludePaths)
      : [];
    if (effective.length > 0) {
      // `-- . :(exclude)<path>` — git pathspec magic. The leading `.` is required:
      // without it, the exclude pathspecs match nothing because `git add -A` defaults
      // to "everything" but pathspecs must be explicit when any are present.
      args.push('--', '.', ...effective.map((p) => `:(exclude)${p}`));
    }
    await this.assertConsistentAutoCommitExcludes(worktreePath);
    await git(args, { cwd: worktreePath });
    try {
      await git(['diff', '--cached', '--quiet'], { cwd: worktreePath });
      // Exit 0 → nothing staged
      return false;
    } catch {
      // Exit non-zero → staged changes exist. Drop mode-only changes before
      // deciding whether there is real content left to commit.
    }

    const discardedModeOnlyCount = await this.discardStagedModeOnlyChanges(worktreePath);
    if (discardedModeOnlyCount === 0) return true;

    try {
      await git(['diff', '--cached', '--quiet'], { cwd: worktreePath });
      return false;
    } catch {
      return true;
    }
  }

  private async assertConsistentAutoCommitExcludes(worktreePath: string): Promise<void> {
    // Do not silently stage files the host marks private, or leave them behind
    // while claiming the same set of files was considered by finalization.
    const args = ['-c', 'core.fsmonitor=false', 'ls-files', '--others', '--exclude-standard', '-z'];
    const options = { cwd: worktreePath, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 };
    const same = await Promise.all([
      git(args, options),
      git(['-c', PORTABLE_GIT_EXCLUDES, ...args], { ...options, env: SOURCE_GIT_ENV }),
    ]).then(
      ([ambient, portable]) => ambient.stdout === portable.stdout,
      () => {
        throw new AutoCommitIgnoreError('AUTO_COMMIT_IGNORE_UNVERIFIED');
      },
    );
    if (!same) throw new AutoCommitIgnoreError('AUTO_COMMIT_IGNORE_MISMATCH');
  }

  /**
   * Drop exclude paths that gitignore already covers. `check-ignore -q` exits
   * 0 when the path is ignored, 1 otherwise. An ignored path doesn't need an
   * explicit `:(exclude)` pathspec — and the pathspec is actively harmful
   * (see stageAllChanges note). We keep paths that gitignore does NOT cover
   * so the exclude still defends against tracked-but-undesired regressions.
   */
  private async filterExcludePathsForStaging(
    worktreePath: string,
    excludePaths: readonly string[],
  ): Promise<string[]> {
    const kept: string[] = [];
    for (const p of excludePaths) {
      try {
        await git(['check-ignore', '-q', p], { cwd: worktreePath });
        // Exit 0 → already gitignored → drop, the pathspec would be redundant
      } catch {
        // Exit 1 (not ignored) or any other error → keep the explicit exclude
        kept.push(p);
      }
    }
    return kept;
  }

  private async commitStagedChanges(
    worktreePath: string,
    message: string,
    maxDeletions: number,
  ): Promise<boolean> {
    const deletionCount = await this.getStagedDeletionCount(worktreePath);
    if (deletionCount > maxDeletions) {
      await git(['reset', 'HEAD'], { cwd: worktreePath });
      this.logger.error(
        { worktreePath, deletionCount, maxDeletions },
        'Auto-commit aborted: staged deletions exceed safety threshold',
      );
      throw new DeletionGuardError(deletionCount, maxDeletions);
    }
    await git(['commit', '-m', message], { cwd: worktreePath });
    this.logger.info({ worktreePath, deletionCount }, 'Auto-committed pending changes');
    return true;
  }

  private async discardStagedModeOnlyChanges(worktreePath: string): Promise<number> {
    const { stdout } = await git(['diff', '--cached', '--no-color'], {
      cwd: worktreePath,
      maxBuffer: 10 * 1024 * 1024,
    });
    const paths = modeOnlyChangedPaths(stdout);
    if (paths.length === 0) return 0;

    await git(['checkout', 'HEAD', '--', ...paths], { cwd: worktreePath });
    this.logger.info(
      { worktreePath, count: paths.length, paths: paths.slice(0, 20) },
      'Discarded staged mode-only changes before auto-commit',
    );
    return paths.length;
  }

  private async getStagedDeletionCount(worktreePath: string): Promise<number> {
    const { stdout } = await git(['diff', '--cached', '--diff-filter=D', '--name-only'], {
      cwd: worktreePath,
    });
    return stdout.trim().split('\n').filter(Boolean).length;
  }

  async restoreFromHead(
    worktreePath: string,
    options: RestoreFromHeadOptions = {},
  ): Promise<RestoreFromHeadResult> {
    // `--porcelain=v1` gives a stable two-character status code per path:
    //   columns are XY where X=staged, Y=unstaged. Space = clean.
    //   ' D' → unstaged deletion of a HEAD-tracked file.
    //   ' M' → unstaged modification; only restored on explicit recovery.
    //   '??' → untracked.
    //   Anything else ('M ', 'A ', 'R ', 'U?', etc.) means real work might be present.
    let records = await collectPorcelainRecords(worktreePath);
    if (await removeAutopodSyncStagingRecords(worktreePath, records)) {
      records = await collectPorcelainRecords(worktreePath);
    }

    if (options.allowTrackedModifications && hasStagedPorcelainChanges(records)) {
      await git(['reset', '--mixed', 'HEAD'], { cwd: worktreePath });
      records = await collectPorcelainRecords(worktreePath);
    }

    if (records.length === 0) {
      // Clean tree means the worktree already matches HEAD — semantically
      // "restored" (nothing to do, nothing wrong). Return success so the
      // caller can clear worktreeCompromised. Refusing here would trap the
      // pod in a state where the user can't get out of compromised after
      // they manually committed/stashed dirty changes.
      return {
        restored: true,
        reason: 'Working tree already matches HEAD — no restore needed',
        restoredCount: 0,
      };
    }

    const allowTrackedModifications = options.allowTrackedModifications === true;
    let { deletions, modifications, blockers } = recoverablePorcelainState(
      records,
      allowTrackedModifications,
    );

    // If `.gitignore` itself was wiped along with the rest of the working tree
    // (typical: laptop sleep killed sync-back mid-rm), the porcelain check is
    // poisoned. Without `.gitignore` in the working tree, every previously-
    // ignored path (build artifacts, node_modules, .env) flips from "ignored"
    // to `??` and looks like new untracked work — refuse fires for files that
    // would normally not even be visible to git. Restore deleted ignore files
    // from the index first, then re-evaluate. Targeted to ignore files only so
    // we don't silently mask other deletions before the blocker check.
    const deletedIgnoreFiles = deletions.filter(
      (p) => p === '.gitignore' || p.endsWith('/.gitignore'),
    );
    if (deletedIgnoreFiles.length > 0 && blockers.length > 0) {
      try {
        await git(['checkout', '--', ...deletedIgnoreFiles], { cwd: worktreePath });
        records = await collectPorcelainRecords(worktreePath);
        ({ deletions, modifications, blockers } = recoverablePorcelainState(
          records,
          allowTrackedModifications,
        ));
        if (records.length === 0) {
          // Restoring just the ignore files left the tree clean — every other
          // entry was an ignored-but-temporarily-untracked artifact.
          this.logger.info(
            { worktreePath, restoredCount: deletedIgnoreFiles.length },
            'Restored deleted .gitignore files from HEAD; remaining tree was already clean once ignores reapplied',
          );
          return {
            restored: true,
            reason: `Restored ${deletedIgnoreFiles.length} deleted .gitignore file${
              deletedIgnoreFiles.length === 1 ? '' : 's'
            } from HEAD`,
            restoredCount: deletedIgnoreFiles.length,
          };
        }
      } catch (err) {
        // Pre-restore is best-effort. If it fails we fall through to the
        // original blocker check — the worst case is the same refusal we'd
        // have hit anyway, never a silent restore over real work.
        this.logger.warn(
          { err, worktreePath, deletedIgnoreFiles },
          'Failed to pre-restore .gitignore files during recovery — blocker check may still be poisoned',
        );
      }
    }

    if (blockers.length > 0) {
      // Cap the sample so a 1000-file dirty tree doesn't dump everything into the log.
      const sample = blockers.slice(0, 5).join('; ');
      return {
        restored: false,
        reason: `Refusing to restore — ${blockers.length} non-deletion change${blockers.length === 1 ? '' : 's'} present (sample: ${sample})`,
        restoredCount: 0,
        blockers: blockers.slice(0, 50).map((entry) => ({
          status: entry.slice(0, 2).trim() || entry.slice(0, 2),
          path: entry.slice(3),
        })),
      };
    }

    const restoredCount = deletions.length + modifications.length;

    // All entries are recoverable tracked-file damage. `git checkout -- .`
    // restores them from the index without touching HEAD or the index itself —
    // safer than `git reset --hard HEAD`, which would also blow away any state
    // we missed in the porcelain check.
    try {
      await git(['checkout', '--', '.'], { cwd: worktreePath });
    } catch (err) {
      return {
        restored: false,
        reason: `git checkout failed: ${err instanceof Error ? err.message : String(err)}`,
        restoredCount: 0,
      };
    }

    this.logger.info(
      { worktreePath, restoredCount, deletionCount: deletions.length },
      'Restored tracked files from HEAD',
    );
    const reason =
      modifications.length === 0
        ? `Restored ${deletions.length} deleted file${deletions.length === 1 ? '' : 's'} from HEAD`
        : `Restored ${restoredCount} tracked file${restoredCount === 1 ? '' : 's'} from HEAD`;
    return {
      restored: true,
      reason,
      restoredCount,
    };
  }

  async pushBranch(
    worktreePath: string,
    expectedBranch: string,
    options?: BranchPublicationOptions,
  ): Promise<BranchPublicationReceipt> {
    const remote = await this.getAuthenticatedRemote(worktreePath, options?.pat);
    return this.publishBranchWithRemote(worktreePath, expectedBranch, remote, options);
  }

  private async publishBranchWithRemote(
    worktreePath: string,
    expectedBranch: string,
    remote: AuthenticatedRemote,
    options?: BranchPublicationOptions,
  ): Promise<BranchPublicationReceipt> {
    const force = options?.force === true;
    this.logger.info(
      { worktreePath, expectedBranch, force },
      'Publishing captured source to origin',
    );
    const { stdout: actualBranch } = await git(['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: worktreePath,
    });
    if (actualBranch.trim() !== expectedBranch) {
      throw new Error(
        `Expected HEAD to be on branch '${expectedBranch}' but it is on '${actualBranch.trim()}'`,
      );
    }
    const requireEvidence = (condition: boolean, detail: string): void => {
      if (!condition)
        throw new AutopodError(
          `Source publication requires reconciliation. ${detail} Original resources must be retained.`,
          'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED',
          409,
        );
    };
    const readSource = async () => {
      const head = (await git(['rev-parse', 'HEAD'], { cwd: worktreePath })).stdout.trim();
      const tree = (
        await git(['rev-parse', `${head}^{tree}`], { cwd: worktreePath })
      ).stdout.trim();
      const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], {
        cwd: worktreePath,
      });
      requireEvidence(
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) &&
          /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree),
        'Commit or tree identity is unavailable.',
      );
      requireEvidence(
        status.stdout.length === 0,
        'Uncommitted source is not covered by a branch push.',
      );
      return { head, tree };
    };
    const source = await readSource();
    const scp = remote.url.match(/^git@([^:]+):(.+)$/);
    const repositoryUrl = new URL(
      scp
        ? `https://${scp[1]}/${scp[2]}`
        : path.isAbsolute(remote.url)
          ? `file://${remote.url}`
          : remote.url,
    );
    requireEvidence(
      ['https:', 'http:', 'ssh:', 'file:'].includes(repositoryUrl.protocol),
      'Repository identity is unsupported.',
    );
    const repository = `${repositoryUrl.protocol}//${repositoryUrl.host}${repositoryUrl.pathname.replace(/\/+$/, '').replace(/\.git$/, '')}`;
    const remoteRef = `refs/heads/${expectedBranch}`;
    // Saved-work drafts require provider repository identity before create-only admission.
    // Ordinary delivery retains its publication ledger's repository identity semantics.
    if (options?.createOnly && options.expectedRepository)
      assertMergeRepository(
        {
          repository: options.expectedRepository,
          branch: expectedBranch,
          baseBranch: expectedBranch,
        },
        repository,
      );
    const observeRemote = async (): Promise<string | null> => {
      const result = await git(['ls-remote', '--heads', remote.url, remoteRef], {
        cwd: worktreePath,
        credential: remote.credential,
        credentialUrl: remote.url,
      });
      const matches = result.stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => line.trim().split(/\s+/))
        .filter((fields) => fields[1] === remoteRef);
      requireEvidence(matches.length <= 1, 'Remote ref evidence is ambiguous.');
      const match = matches[0];
      if (!match) return null;
      requireEvidence(
        match.length === 2 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(match[0] ?? ''),
        'Remote commit identity is unavailable.',
      );
      return match[0] ?? null;
    };
    const confirm = async (): Promise<BranchPublicationReceipt> => {
      const observed = await observeRemote();
      requireEvidence(
        observed === source.head,
        'Remote ref does not match the admitted source commit.',
      );
      const current = await readSource();
      const currentBranch = (
        await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: worktreePath })
      ).stdout.trim();
      requireEvidence(
        current.head === source.head &&
          current.tree === source.tree &&
          currentBranch === expectedBranch,
        'Local source changed during publication.',
      );
      return {
        branch: expectedBranch,
        repository,
        commitSha: source.head,
        treeSha: source.tree,
        remoteRef,
        observedRemoteCommitSha: source.head,
        worktreeClean: true,
        observedAt: new Date().toISOString(),
      };
    };
    // An immutable source ref prevents a concurrent checkout/commit from silently
    // changing which source the external push publishes.
    if (options?.createOnly && (await observeRemote()) !== null)
      throw new AutopodError(
        'Recovery destination is occupied; no overwrite admitted.',
        'SAVED_WORK_BRANCH_COLLISION',
        409,
      );
    const refspec = `${source.head}:${remoteRef}`;
    let pushArgs: string[] | null = ['push', '--no-verify', remote.url, refspec];
    if (options?.createOnly)
      pushArgs = ['push', '--no-verify', `--force-with-lease=${remoteRef}:`, remote.url, refspec];
    if (force) {
      const observedRemoteOid = await observeRemote();
      if (observedRemoteOid === source.head) {
        this.logger.info(
          { worktreePath, expectedBranch },
          'Remote already matches admitted source; verifying receipt',
        );
        pushArgs = null;
      } else {
        // A tracking ref does not confer authority to replace remote history.
        const expectedRemoteOid = options?.expectedRemoteCommitSha;
        requireEvidence(
          typeof expectedRemoteOid === 'string' &&
            /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedRemoteOid),
          'An exact durable predecessor lease is required before replacing remote history.',
        );
        requireEvidence(
          observedRemoteOid === expectedRemoteOid,
          'Remote branch changed or disappeared since the recorded predecessor; no overwrite is authorized.',
        );
        pushArgs = [
          'push',
          '--no-verify',
          `--force-with-lease=refs/heads/${expectedBranch}:${expectedRemoteOid}`,
          remote.url,
          refspec,
        ];
      }
    }
    // Admission follows the last remote observation and immediately precedes
    // dispatch, so a superseded owner cannot push after waiting on the remote.
    await options?.beforePrepared?.();
    options?.onPrepared?.({
      branch: expectedBranch,
      repository,
      commitSha: source.head,
      treeSha: source.tree,
      remoteRef,
      worktreeClean: true,
    });
    if (!pushArgs) return confirm();
    try {
      await git(pushArgs, {
        cwd: worktreePath,
        credential: remote.credential,
        credentialUrl: remote.url,
      });
    } catch (err) {
      const classified = this.classifyRemoteError(sanitizeGitError(err), 'push');
      if (!force) throw classified; // Preserve ordinary credential-repair behavior.
      // A lost reply is not proof of failed publication. Observe only; never
      // send a second write or replace the original predecessor lease.
      let observed: string | null;
      try {
        observed = await observeRemote();
      } catch {
        if (classified instanceof GitCredentialError) throw classified;
        throw new AutopodError(
          'Publication outcome is unknown; retain the admitted source and inspect its original lease before retrying.',
          'SOURCE_PUBLICATION_RECONCILIATION_REQUIRED',
          409,
        );
      }
      if (observed === source.head) return confirm();
      if (force)
        requireEvidence(
          observed === options?.expectedRemoteCommitSha,
          'Remote changed during leased publication; reconcile source rather than overwriting it.',
        );
      throw classified;
    }
    return confirm();
  }

  async ensureRemoteBranch(config: EnsureRemoteBranchConfig): Promise<EnsureRemoteBranchResult> {
    const { worktreePath, branch, pat } = config;
    const sourceRef = config.sourceRef ?? `refs/heads/${branch}`;
    if (!sourceRef.startsWith('refs/heads/')) {
      throw new Error(`Refusing to publish non-branch ref '${sourceRef}'`);
    }

    const remote = await this.getAuthenticatedRemote(worktreePath, pat);
    this.logger.info({ worktreePath, branch, sourceRef }, 'Ensuring branch exists on origin');

    try {
      await git(['ls-remote', '--exit-code', '--heads', remote.url, branch], {
        cwd: worktreePath,
        credential: remote.credential,
        credentialUrl: remote.url,
      });
      return { branch, created: false };
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code !== 2) {
        throw this.classifyRemoteError(sanitizeGitError(err), 'fetch');
      }
    }

    try {
      await git(['rev-parse', '--verify', sourceRef], { cwd: worktreePath });
      await git(['push', '--no-verify', remote.url, `${sourceRef}:refs/heads/${branch}`], {
        cwd: worktreePath,
        credential: remote.credential,
        credentialUrl: remote.url,
      });
      this.logger.info({ worktreePath, branch, sourceRef }, 'Published local branch ref to origin');
      return { branch, created: true };
    } catch (err) {
      throw this.classifyRemoteError(sanitizeGitError(err), 'push');
    }
  }

  async prepareApprovalRebase(config: ApprovalRebaseConfig): Promise<ApprovalRebaseResult> {
    const owned = async <T>(run: () => Promise<T>) => {
      config.assertCurrent();
      try {
        return await run();
      } finally {
        config.assertCurrent();
      }
    };
    const remote = await owned(() => this.getAuthenticatedRemote(config.worktreePath, config.pat));
    await owned(() =>
      git(
        [
          'fetch',
          remote.url,
          `+refs/heads/${config.baseBranch}:refs/remotes/origin/${config.baseBranch}`,
        ],
        { cwd: config.worktreePath, credential: remote.credential, credentialUrl: remote.url },
      ),
    );
    const baseCommitSha = (
      await owned(() =>
        git(['rev-parse', '--verify', `refs/remotes/origin/${config.baseBranch}^{commit}`], {
          cwd: config.worktreePath,
        }),
      )
    ).stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommitSha))
      throw new AutopodError('Base identity unavailable', 'DELIVERY_RECONCILIATION_REQUIRED', 409);
    let includesBase = false;
    try {
      await owned(() =>
        git(['merge-base', '--is-ancestor', baseCommitSha, config.head], {
          cwd: config.worktreePath,
        }),
      );
      includesBase = true;
    } catch (error) {
      if ((error as { code?: unknown }).code !== 1) throw error;
    }
    if (includesBase) return { kind: 'unchanged', baseCommitSha };
    config.assertCurrent();
    config.onPrepared(baseCommitSha);
    const saved = await owned(() =>
      prepareRetainedCheckpointWorkspace({
        source: config.worktreePath,
        root: config.root,
        branch: config.branch,
        repository: config.repository,
        head: config.head,
        generation: config.generation,
        cycle: config.cycle,
        assertCurrent: config.assertCurrent,
      }),
    );
    if (saved.tree !== config.tree)
      throw new AutopodError(
        'Source changed before isolated rebase',
        'DELIVERY_RECONCILIATION_REQUIRED',
        409,
      );
    try {
      await owned(() =>
        git(
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'user.name=Autopod',
            '-c',
            'user.email=autopod@localhost',
            'rebase',
            '--no-autostash',
            baseCommitSha,
          ],
          { cwd: saved.worktree },
        ),
      );
    } catch (error) {
      const conflicts = (
        await owned(() => git(['diff', '--name-only', '--diff-filter=U'], { cwd: saved.worktree }))
      ).stdout
        .trim()
        .split('\n')
        .filter(Boolean);
      if (!conflicts.length) throw error;
      // Only the isolated disposable candidate is aborted; original source is untouched.
      await owned(() =>
        git(['-c', 'core.hooksPath=/dev/null', 'rebase', '--abort'], { cwd: saved.worktree }),
      );
      return { kind: 'conflict', baseCommitSha, conflicts };
    }
    const candidate = await owned(() => this.inspectSource(saved.worktree, config.branch));
    if (!candidate.worktreeClean)
      throw new AutopodError('Rebase candidate is dirty', 'DELIVERY_RECONCILIATION_REQUIRED', 409);
    return {
      kind: 'candidate',
      baseCommitSha,
      worktreePath: saved.worktree,
      head: candidate.commitSha,
      tree: candidate.treeSha,
    };
  }

  async rebaseOntoBase(config: RebaseOntoBaseConfig): Promise<RebaseOntoBaseResult> {
    const { worktreePath, baseBranch, pat } = config;

    const remote = await this.getAuthenticatedRemote(worktreePath, pat);

    // Fetch the latest base into refs/remotes/origin/<baseBranch>. Explicit refspec
    // per CLAUDE.md — wildcard fetches fail on Azure File Share.
    try {
      await git(
        ['fetch', remote.url, `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`],
        {
          cwd: worktreePath,
          credential: remote.credential,
          credentialUrl: remote.url,
        },
      );
    } catch (err) {
      throw sanitizeGitError(err);
    }

    const run = (args: string[], env = SOURCE_GIT_ENV) =>
      git(args, { cwd: worktreePath, env: { ...env, LC_ALL: 'C' } });
    const read = async (args: string[]) => (await run(args)).stdout.trim();
    let baseCommitSha: string;
    try {
      baseCommitSha = await read([
        'rev-parse',
        '--verify',
        `refs/remotes/origin/${baseBranch}^{commit}`,
      ]);
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommitSha)) throw new Error('Invalid base');
    } catch (error) {
      throw new GitRebaseError(
        'base lookup',
        null,
        error,
        'Could not verify the observed base commit.',
      );
    }

    try {
      // Use the observed object, not a tracking ref another fetch could move.
      await run(['merge-base', '--is-ancestor', baseCommitSha, 'HEAD']);
      return { baseCommitSha, alreadyUpToDate: true, rebased: true, conflicts: [] };
    } catch (error) {
      if ((error as { code?: unknown }).code !== 1)
        throw new GitRebaseError('ancestry check', baseCommitSha, error, 'Replay was not started.');
    }
    if (config.requireUnchanged)
      throw new AutopodError(
        `Checked repair does not include ${baseBranch} at ${baseCommitSha}. Preparing different source requires fresh checks; the checked checkout was not rewritten.`,
        'REBASE_REQUIRES_FRESH_CHECKS',
        409,
      );

    const snapshot = async () => ({
      head: await read(['rev-parse', '--verify', 'HEAD^{commit}']),
      ref: await read(['rev-parse', '--symbolic-full-name', 'HEAD']),
      clean: (await run(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout === '',
    });
    const rebaseInProgress = async () => {
      for (const name of ['rebase-merge', 'rebase-apply']) {
        const statePath = await read(['rev-parse', '--path-format=absolute', '--git-path', name]);
        if (!path.isAbsolute(statePath)) throw new Error('Missing Git operation path');
        try {
          await fs.lstat(statePath);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      return false;
    };
    let original: Awaited<ReturnType<typeof snapshot>>;
    try {
      original = await snapshot();
      if (!original.clean || (await rebaseInProgress()))
        throw new GitRebaseError(
          'checkout preflight',
          baseCommitSha,
          null,
          'Checkout is dirty or a rebase is already active. Replay was not started.',
        );
    } catch (error) {
      if (error instanceof GitRebaseError) throw error;
      throw new GitRebaseError(
        'checkout preflight',
        baseCommitSha,
        error,
        'Replay was not started.',
      );
    }

    this.logger.info(
      { worktreePath, baseBranch, baseCommitSha },
      'rebaseOntoBase: replaying onto pinned base',
    );
    try {
      await run(['-c', 'rebase.updateRefs=false', 'rebase', '--no-autostash', baseCommitSha], {
        ...SOURCE_GIT_ENV,
        GIT_COMMITTER_NAME: 'Autopod',
        GIT_COMMITTER_EMAIL: 'autopod@localhost',
      });
      return { baseCommitSha, alreadyUpToDate: false, rebased: true, conflicts: [] };
    } catch (error) {
      let conflicts: string[] | undefined;
      try {
        const { stdout } = await run(['diff', '--name-only', '--diff-filter=U', '-z']);
        conflicts = stdout.split('\0').filter(Boolean);
      } catch {
        // Missing observations are not negative evidence or proof of a conflict.
      }
      let restored = false;
      try {
        if (await rebaseInProgress()) await run(['rebase', '--abort']);
        const after = await snapshot();
        restored =
          after.clean &&
          after.head === original.head &&
          after.ref === original.ref &&
          !(await rebaseInProgress());
      } catch {
        // An unsuccessful abort or read cannot certify restoration.
      }
      if (restored && conflicts?.length) {
        this.logger.warn(
          { worktreePath, baseBranch, baseCommitSha },
          'rebaseOntoBase: conflict observed; restoration verified',
        );
        return { baseCommitSha, alreadyUpToDate: false, rebased: false, conflicts };
      }
      const failure = new GitRebaseError(
        'replay',
        baseCommitSha,
        error,
        [
          conflicts === undefined
            ? 'Unmerged paths could not be inspected.'
            : conflicts.length
              ? 'Unmerged paths were observed.'
              : 'No unmerged paths were observed.',
          restored
            ? 'Original checkout restoration verified.'
            : 'Original checkout restoration could not be verified; inspect retained source before proceeding.',
        ].join(' '),
      );
      this.logger.warn(
        { worktreePath, baseBranch, baseCommitSha, diagnostic: failure.message },
        'rebaseOntoBase: replay failed',
      );
      throw failure;
    }
  }

  async pullBranch(worktreePath: string, pat?: string): Promise<{ newCommits: boolean }> {
    this.logger.info({ worktreePath }, 'Pulling latest from origin');
    const remote = await this.getAuthenticatedRemote(worktreePath, pat);
    const { stdout: headBefore } = await git(['rev-parse', 'HEAD'], {
      cwd: worktreePath,
    });
    const { stdout: branch } = await git(['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: worktreePath,
    });
    try {
      await git(['fetch', remote.url, branch.trim()], {
        cwd: worktreePath,
        credential: remote.credential,
        credentialUrl: remote.url,
      });
    } catch (err) {
      throw sanitizeGitError(err);
    }
    await git(['merge', 'FETCH_HEAD', '--ff-only'], { cwd: worktreePath });
    const { stdout: headAfter } = await git(['rev-parse', 'HEAD'], {
      cwd: worktreePath,
    });
    const newCommits = headBefore.trim() !== headAfter.trim();
    this.logger.info({ worktreePath, newCommits }, 'Pull complete');
    return { newCommits };
  }

  async getCommitLog(
    worktreePath: string,
    baseBranch: string,
    maxCommits = 20,
    sinceCommit?: string,
  ): Promise<string> {
    // Try sinceCommit first, then origin/baseBranch, then bare baseBranch
    const rangeRefs = sinceCommit
      ? [`${sinceCommit}..HEAD`]
      : [`origin/${baseBranch}..HEAD`, `${baseBranch}..HEAD`];

    for (const rangeRef of rangeRefs) {
      try {
        const { stdout } = await git(
          ['log', rangeRef, `--max-count=${maxCommits}`, '--format=%h %s%n%b'],
          { cwd: worktreePath },
        );
        return stdout.trim();
      } catch {
        // ref not available — try next
      }
    }

    this.logger.warn(
      { worktreePath, baseBranch },
      'getCommitLog: could not resolve any range ref — returning empty',
    );
    return '';
  }

  /**
   * Read `.md` files under `relPath` on `branch`, directly from the bare repo
   * cache. Fetches the branch first so newly-pushed briefs are visible.
   * Never creates a working tree — uses `git ls-tree` + `git show` which are
   * both read-only and safe to call on the daemon's long-lived bare repo.
   */
  async readBranchFolder(params: {
    repoUrl: string;
    branch: string;
    relPath: string;
    pat?: string;
  }): Promise<BranchFolderContents> {
    const { repoUrl, branch } = params;
    // Normalize relPath: strip leading/trailing slashes, reject escape attempts.
    const relPath = params.relPath.replace(/^\/+|\/+$/g, '');
    if (!relPath || relPath.includes('..')) {
      throw new Error(`Invalid relPath: ${params.relPath}`);
    }

    const cacheKey = this.sanitizeRepoUrl(repoUrl);
    const bareRepoPath = path.join(this.cacheDir, `${cacheKey}.git`);
    const remote = await this.getAuthenticatedRemoteForRepo(repoUrl);
    await fs.mkdir(this.cacheDir, { recursive: true });

    // Serialize per-repo to avoid fetch races with other callers.
    return await this.repoLocks.run(cacheKey, async () => {
      // Ensure bare repo exists.
      if (!(await this.isBareRepoValid(bareRepoPath))) {
        this.assertPathMutable(bareRepoPath);
        await fs.rm(bareRepoPath, { recursive: true, force: true });
        this.logger.info({ repoUrl, bareRepoPath }, 'readBranchFolder: cloning bare repo');
        try {
          await git(['clone', '--bare', remote.url, bareRepoPath], {
            credential: remote.credential,
            credentialUrl: remote.url,
          });
        } catch (err) {
          throw sanitizeGitError(err);
        }
        await git(['remote', 'set-url', 'origin', repoUrl], {
          cwd: bareRepoPath,
        });
      }

      // Fetch the branch. If the ref doesn't exist remotely, fall back to the
      // local ref (mirrors the `create()` behaviour for pushed-only branches).
      let treeRef = `refs/remotes/origin/${branch}`;
      try {
        await git(
          [
            'fetch',
            remote.url,
            `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
            `+refs/heads/${branch}:refs/heads/${branch}`,
          ],
          {
            cwd: bareRepoPath,
            credential: remote.credential,
            credentialUrl: remote.url,
          },
        );
      } catch (fetchErr) {
        this.logger.debug(
          { err: sanitizeGitError(fetchErr), branch },
          'readBranchFolder: remote fetch failed',
        );
        try {
          await git(['rev-parse', '--verify', `refs/heads/${branch}`], {
            cwd: bareRepoPath,
          });
          treeRef = `refs/heads/${branch}`;
        } catch {
          throw new Error(`Branch "${branch}" not found on remote or locally`);
        }
      }

      // Resolve spec layout. The user may point either at the spec root
      // (containing `briefs/`) or at the briefs folder itself. We detect
      // which case applies by listing the path and looking for a `briefs/`
      // entry.
      const lsTreeAt = async (refPath: string): Promise<string> => {
        try {
          const { stdout } = await git(['ls-tree', '--name-only', treeRef, `${refPath}/`], {
            cwd: bareRepoPath,
          });
          return stdout;
        } catch (err) {
          throw sanitizeGitError(err);
        }
      };

      const trimmedRelPath = relPath.replace(/\/+$/, '');
      const baseName = trimmedRelPath.split('/').pop() ?? trimmedRelPath;

      let specRootPath: string;
      let briefsPath: string;
      if (baseName === 'briefs') {
        specRootPath = trimmedRelPath.split('/').slice(0, -1).join('/') || trimmedRelPath;
        briefsPath = trimmedRelPath;
      } else {
        const rawAtRoot = await lsTreeAt(trimmedRelPath);
        const rootEntries = rawAtRoot
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
        const hasBriefsSubdir = rootEntries.some((e) => e === `${trimmedRelPath}/briefs`);
        specRootPath = trimmedRelPath;
        briefsPath = hasBriefsSubdir ? `${trimmedRelPath}/briefs` : trimmedRelPath;
      }

      // List brief files under briefsPath.
      let rawNames: string;
      try {
        const { stdout } = await git(['ls-tree', '--name-only', treeRef, `${briefsPath}/`], {
          cwd: bareRepoPath,
        });
        rawNames = stdout;
      } catch (err) {
        throw sanitizeGitError(err);
      }

      const entries = rawNames
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((full) => ({ full, base: full.split('/').pop() ?? full }));

      const directBrief = entries.find((e) => e.base === 'brief.md');
      const directContract = entries.find((e) => e.base === 'contract.yaml');
      if (directBrief && directContract) {
        const readGitFile = async (filePath: string): Promise<string> => {
          const { stdout } = await git(['show', `${treeRef}:${filePath}`], {
            cwd: bareRepoPath,
            maxBuffer: 2 * 1024 * 1024,
          });
          return stdout;
        };
        const readDoc = async (docPath: string): Promise<string> => {
          try {
            return (await readGitFile(docPath)).trim();
          } catch {
            return '';
          }
        };
        return {
          relPath: trimmedRelPath,
          files: [
            {
              filename: baseName,
              content: await readGitFile(directBrief.full),
              contractContent: await readGitFile(directContract.full),
            },
          ],
          purposeMd: await readDoc(`${specRootPath}/purpose.md`),
          designMd: await readDoc(`${specRootPath}/design.md`),
        };
      }

      const dirEntries = entries.filter((e) => !e.base.includes('.'));
      const folderFiles: Array<{ filename: string; content: string; contractContent?: string }> =
        [];
      for (const entry of dirEntries) {
        try {
          const [{ stdout: brief }, { stdout: contract }] = await Promise.all([
            git(['show', `${treeRef}:${entry.full}/brief.md`], {
              cwd: bareRepoPath,
              maxBuffer: 2 * 1024 * 1024,
            }),
            git(['show', `${treeRef}:${entry.full}/contract.yaml`], {
              cwd: bareRepoPath,
              maxBuffer: 2 * 1024 * 1024,
            }),
          ]);
          folderFiles.push({
            filename: entry.base,
            content: brief,
            contractContent: contract,
          });
        } catch {
          // Not a contract brief folder; fall back to the legacy flat-file path.
        }
      }
      if (folderFiles.length > 0) {
        const readDoc = async (docPath: string): Promise<string> => {
          try {
            const { stdout } = await git(['show', `${treeRef}:${docPath}`], {
              cwd: bareRepoPath,
              maxBuffer: 2 * 1024 * 1024,
            });
            return stdout.trim();
          } catch {
            return '';
          }
        };
        return {
          relPath: trimmedRelPath,
          files: folderFiles,
          purposeMd: await readDoc(`${specRootPath}/purpose.md`),
          designMd: await readDoc(`${specRootPath}/design.md`),
        };
      }

      // Top-level .md files only; exclude well-known non-brief docs that may
      // sit alongside briefs in flat layouts.
      const NON_BRIEF_DOCS = new Set(['purpose.md', 'design.md', 'context.md']);
      const mdEntries = entries.filter(
        (e) => e.base.endsWith('.md') && !NON_BRIEF_DOCS.has(e.base),
      );

      const files: Array<{ filename: string; content: string }> = [];
      for (const entry of mdEntries) {
        try {
          const { stdout } = await git(['show', `${treeRef}:${entry.full}`], {
            cwd: bareRepoPath,
            maxBuffer: 2 * 1024 * 1024,
          });
          files.push({ filename: entry.base, content: stdout });
        } catch (err) {
          this.logger.warn(
            { err: sanitizeGitError(err), entry: entry.full },
            'readBranchFolder: failed to read brief file',
          );
        }
      }

      const readDoc = async (docPath: string): Promise<string> => {
        try {
          const { stdout } = await git(['show', `${treeRef}:${docPath}`], {
            cwd: bareRepoPath,
            maxBuffer: 2 * 1024 * 1024,
          });
          return stdout.trim();
        } catch {
          return '';
        }
      };

      const purposeMd = await readDoc(`${specRootPath}/purpose.md`);
      const designMd = await readDoc(`${specRootPath}/design.md`);

      return { relPath: trimmedRelPath, files, purposeMd, designMd };
    });
  }

  // --- Private helpers ---

  /**
   * Resolve the authenticated push/fetch URL for a worktree.
   * Looks up the clean origin URL from the bare repo config and combines it with
   * the cached PAT. If no PAT is cached (e.g. public repo), returns the clean URL.
   * The credential is never stored in git config — only used per-command.
   */
  /**
   * Try merge-base with baseBranch, then origin/baseBranch.
   * Returns the resolved SHA or undefined if neither ref is available.
   */
  private async resolveMergeBase(
    worktreePath: string,
    baseBranch: string,
    preferRemote = false,
  ): Promise<string | undefined> {
    const refs = preferRemote
      ? [`origin/${baseBranch}`, baseBranch]
      : [baseBranch, `origin/${baseBranch}`];
    for (const ref of refs) {
      try {
        const { stdout } = await git(['merge-base', 'HEAD', ref], {
          cwd: worktreePath,
        });
        if (stdout.trim()) {
          return stdout.trim();
        }
      } catch {
        // ref not available in worktree — try next
      }
    }
    return undefined;
  }

  private async fetchBranchRef(params: {
    remote: AuthenticatedRemote;
    bareRepoPath: string;
    branch: string;
    purpose: string;
    branchPurpose?: 'base' | 'start';
  }): Promise<string> {
    const { remote, bareRepoPath, branch, branchPurpose = 'base' } = params;
    try {
      await git(['fetch', remote.url, `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {
        cwd: bareRepoPath,
        credential: remote.credential,
        credentialUrl: remote.url,
      });
      return `refs/remotes/origin/${branch}`;
    } catch (fetchErr) {
      throw this.requiredRemoteFetchFailure(fetchErr, branch, branchPurpose, 'fetch');
    }
  }

  /**
   * classifyGitError plus cache hygiene: an ADO auth rejection means the cached
   * Entra token is dead (revoked, wrong tenant), so drop it rather than replay
   * it on every git operation until it expires.
   */
  private classifyRemoteError(err: unknown, op: string): unknown {
    const classified = classifyGitError(err, op);
    if (classified instanceof GitCredentialError && classified.service === 'ado') {
      this.azureDevOpsAuth?.invalidate?.();
    }
    return classified;
  }

  private requiredRemoteFetchFailure(
    fetchErr: unknown,
    branch: string,
    purpose: 'base' | 'start',
    op: 'clone' | 'fetch',
  ): Error {
    const sanitized = sanitizeGitError(fetchErr);
    const classified = this.classifyRemoteError(sanitized, op);
    if (classified instanceof GitCredentialError) return classified;
    const detail = classified instanceof Error ? classified.message : String(classified);
    this.logger.debug(
      { err: sanitized, branch },
      `${purpose} branch: required remote fetch failed`,
    );
    if (/could(?:n't| not) find remote ref|remote ref .* not found/i.test(detail)) {
      return new GitMissingRemoteBranchError(branch, purpose);
    }
    return new GitTransientFetchError(branch, purpose, detail.slice(0, 500));
  }

  private async getAuthenticatedRemote(
    worktreePath: string,
    _pat?: string,
  ): Promise<AuthenticatedRemote> {
    const { stdout: commonDir } = await git(['rev-parse', '--git-common-dir'], {
      cwd: worktreePath,
    });
    const bareRepoPath = path.resolve(worktreePath, commonDir.trim());
    const { stdout: remoteUrl } = await git(['remote', 'get-url', 'origin'], {
      cwd: bareRepoPath,
    });
    const cleanUrl = remoteUrl.trim();
    return this.getAuthenticatedRemoteForRepo(cleanUrl);
  }

  private async getAuthenticatedRemoteForRepo(repoUrl: string): Promise<AuthenticatedRemote> {
    this.assertSupportedRemoteHost(repoUrl);
    if (this.isGitHubUrl(repoUrl)) {
      if (!this.githubAuth) {
        throw new DaemonGitHubAuthError(
          'Daemon GitHub authentication is not configured',
          'GH_UNAUTHENTICATED',
        );
      }
      const credential = await this.githubAuth.resolveCredential();
      return {
        url: repoUrl,
        credential: {
          kind: 'basic',
          username: credential.username,
          password: credential.token,
        },
      };
    }

    if (!this.azureDevOpsAuth) {
      throw new GitCredentialError(
        "Azure DevOps daemon authentication is not configured — sign the daemon host into Azure CLI with 'az login' or configure managed identity",
        'ado',
        'fetch',
        '',
      );
    }
    try {
      return {
        url: repoUrl,
        credential: { kind: 'bearer', token: await this.azureDevOpsAuth.getToken() },
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new GitCredentialError(
        `Azure DevOps daemon Entra authentication failed: ${detail}`,
        'ado',
        'fetch',
        detail.slice(0, 500),
      );
    }
  }

  private isGitHubUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'github.com';
    } catch {
      return false;
    }
  }

  private assertSupportedRemoteHost(url: string): void {
    try {
      const parsed = new URL(url);
      if (parsed.username !== '' || parsed.password !== '') {
        throw new Error(
          'Refusing Git remote URL containing credentials; configure authentication through the daemon credential provider',
        );
      }
      const hostname = parsed.hostname.toLowerCase();
      if (hostname !== 'github.com' && hostname !== 'dev.azure.com') {
        throw new Error(`Refusing unsupported Git remote host: ${hostname}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Refusing ')) {
        throw err;
      }
      // Other validation layers reject malformed profile URLs. Preserve existing error ordering
      // for corrupt cached remotes; importantly, no daemon GitHub credential is selected for them.
    }
  }

  /** A bare repo is valid if it has been cloned (packed-refs or non-empty refs/). */
  private async isBareRepoValid(bareRepoPath: string): Promise<boolean> {
    try {
      await git(['rev-parse', '--git-dir'], { cwd: bareRepoPath });
      return true;
    } catch {
      return false;
    }
  }

  private sanitizeRepoUrl(url: string): string {
    // "https://github.com/org/repo.git" → "github.com_org_repo"
    return url
      .replace(/^https?:\/\//, '')
      .replace(/\.git$/, '')
      .replace(/[/:]/g, '_');
  }

  private parseDiffStats(output: string): DiffStats {
    // Last line of `git diff --stat` looks like:
    // " 3 files changed, 50 insertions(+), 10 deletions(-)"
    const lines = output.trim().split('\n');
    const summary = lines[lines.length - 1] ?? '';

    const filesMatch = summary.match(/(\d+)\s+file/);
    const addMatch = summary.match(/(\d+)\s+insertion/);
    const delMatch = summary.match(/(\d+)\s+deletion/);

    return {
      filesChanged: filesMatch?.[1] ? Number.parseInt(filesMatch[1], 10) : 0,
      linesAdded: addMatch?.[1] ? Number.parseInt(addMatch[1], 10) : 0,
      linesRemoved: delMatch?.[1] ? Number.parseInt(delMatch[1], 10) : 0,
    };
  }

  private parseNumstat(output: string): DiffStats {
    const stats = { filesChanged: 0, linesAdded: 0, linesRemoved: 0 };
    for (const row of output.split('\n')) {
      if (!row) continue;
      const fields = /^(\d+|-)\t(\d+|-)\t./.exec(row);
      if (!fields) throw new Error('Unrecognized Git diff record');
      stats.filesChanged++;
      stats.linesAdded += fields[1] === '-' ? 0 : Number(fields[1]);
      stats.linesRemoved += fields[2] === '-' ? 0 : Number(fields[2]);
    }
    return stats;
  }

  private async getNormalizedDiffStats(
    worktreePath: string,
    diffArgs: string[],
    strict = false,
  ): Promise<DiffStats> {
    const options = { cwd: worktreePath, ...(strict ? { env: SOURCE_GIT_ENV } : {}) };
    // --numstat always quotes newlines in paths without -z. Read only the
    // first two tab-separated fields, including Git's binary marker "-".
    const { stdout: stat } = await git(
      [
        'diff',
        ...(strict ? ['--numstat', '--no-ext-diff', '--no-textconv'] : ['--stat']),
        ...diffArgs,
        '--',
        ...REVIEW_DIFF_EXCLUDE_PATHSPECS,
      ],
      options,
    );
    const parsed = strict ? this.parseNumstat(stat) : this.parseDiffStats(stat);
    if (parsed.filesChanged === 0 || parsed.linesAdded > 0 || parsed.linesRemoved > 0) {
      return parsed;
    }

    const { stdout: rawDiff } = await git(
      [
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        ...diffArgs,
        '--',
        ...REVIEW_DIFF_EXCLUDE_PATHSPECS,
      ],
      {
        ...options,
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    if (strict && !rawDiff.startsWith('diff --git ')) throw new Error('Incomplete Git diff');
    return this.summarizeDiffStats(stripModeOnlyChanges(rawDiff));
  }

  private summarizeDiffStats(diff: string): DiffStats {
    if (!diff.trim()) return { filesChanged: 0, linesAdded: 0, linesRemoved: 0 };

    let linesAdded = 0;
    let linesRemoved = 0;
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('+')) linesAdded++;
      else if (line.startsWith('-')) linesRemoved++;
    }

    return {
      filesChanged: (diff.match(/^diff --git /gm) ?? []).length,
      linesAdded,
      linesRemoved,
    };
  }
}

export { truncateDiffAtFileBoundary } from './diff-utils.js';
