import type { RequiredFact } from '@autopod/shared';
import type { AllocationScope } from '../pods/retained-allocation-inventory.js';
import type { PodExecutionSettings } from './pod-execution-settings.js';
export interface ContractBaseEvidence {
  baseCommitSha: string;
  artifacts: Array<{ path: string; exists: boolean }>;
}
/** Evidence for one observed publication of committed source; not a PR merge receipt. */
export interface BranchPublicationReceipt {
  branch: string;
  repository: string;
  commitSha: string;
  treeSha: string;
  remoteRef: string;
  observedRemoteCommitSha: string;
  worktreeClean: true;
  observedAt: string;
}

export type BranchPublicationSource = Omit<
  BranchPublicationReceipt,
  'observedAt' | 'observedRemoteCommitSha'
>;
export interface BranchPublicationOptions {
  /** New exact ref only. Empty predecessor lease; occupied refs are never reused. */
  createOnly?: boolean;
  /** Fresh custody and exact-source recheck after authentication/remote observation. */
  beforePrepared?: () => Promise<void>;
  expectedRepository?: string;
  force?: boolean;
  /** Exact durable predecessor; never inferred from a mutable tracking ref. */
  expectedRemoteCommitSha?: string;
  pat?: string;
  /** Synchronous durable admission; throwing prevents the external push. */
  onPrepared?: (source: BranchPublicationSource) => void;
}

export interface WorktreeCreateConfig {
  allocation?: AllocationScope;
  repoUrl: string;
  branch: string;
  baseBranch: string;
  /** Optional source/start branch. Defaults to baseBranch. */
  startBranch?: string;
  /** PAT used for authenticated clone/fetch/push on the daemon host. Never written to git remote config. */
  pat?: string;
  /** ID used to derive the worktree directory path. Defaults to a sanitized form of the branch name. Pass pod ID to ensure uniqueness when multiple pods share the same branch (e.g. single-mode series). */
  sessionId?: string;
}

export interface MergeBranchConfig
  extends Pick<BranchPublicationOptions, 'expectedRepository' | 'onPrepared'> {
  worktreePath: string;
  targetBranch: string;
  /** PAT to use for the push — overrides the in-memory cache. Required when the cache may be cold (e.g. after a daemon restart). */
  pat?: string;
  /**
   * Maximum number of files that may be staged for deletion during the internal auto-commit.
   * Defaults to 100. Pass 0 when the worktree may be out of sync with the container (sync-back
   * failed or wasn't attempted) so a ghost mass-deletion does not get committed over real work.
   */
  maxDeletions?: number;
  /**
   * Override the default auto-commit message. When omitted, the message is
   * generated from the staged diff using the profile's provider+model (with a
   * heuristic fallback when the provider can't be called from the daemon).
   */
  commitMessage?: string;
  /**
   * Pod task description, used as extra context when auto-generating the
   * commit message. Ignored when `commitMessage` is provided.
   */
  podTask?: string;
  /** Pod's profile — drives daemon-side LLM auth for the auto-commit message. */
  profile?: PodExecutionSettings;
  /** Pod's model id (e.g. 'haiku', 'sonnet', 'opus'). */
  podModel?: string;
}

export interface EnsureRemoteBranchConfig {
  worktreePath: string;
  /** Branch name that must exist on origin, e.g. `feature/workspace-base`. */
  branch: string;
  /**
   * Local ref to publish if origin is missing `branch`.
   * Defaults to `refs/heads/<branch>`.
   */
  sourceRef?: string;
  /** PAT to use for the remote check/push when the in-memory cache may be cold. */
  pat?: string;
}

export interface EnsureRemoteBranchResult {
  branch: string;
  /** True when the method created the remote branch from `sourceRef`. */
  created: boolean;
}

/** Options shared by both auto-commit entry points on `WorktreeManager`. */
export interface CommitPendingChangesOptions {
  /**
   * Maximum number of files that may be staged for deletion. Defaults to 100.
   * Pass 0 when the worktree may be out of sync with the container so a ghost
   * mass-deletion does not get committed over real work.
   */
  maxDeletions?: number;
  /**
   * Pathspec exclusions applied to `git add -A`. Each entry is a path relative
   * to the worktree root (no `:!` prefix needed — the implementation wraps it).
   * Used to keep daemon-injected code-intel state (`.serena`, `.roslyn-codelens`,
   * etc.) out of agent commits — see `agent-tooling-cache-paths.ts` for why.
   */
  excludePaths?: readonly string[];
}

export interface DiffStats {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

/** A fail-closed canonical comparison for source-delivery finalization. */
export type CanonicalDiffClassification =
  | {
      outcome: 'changed' | 'unchanged';
      stats: DiffStats;
      hostHead: string;
      hostTree: string;
    }
  | {
      outcome: 'unavailable';
      code: 'BASE_UNAVAILABLE' | 'HOST_PROOF_MISMATCH' | 'GIT_FAILURE';
      hostHead?: string;
      hostTree?: string;
    };

export interface BranchDiffConfig {
  repoUrl: string;
  branch: string;
  baseBranch: string;
  pat?: string;
  startCommitSha?: string | null;
  maxLength?: number;
}

export interface ApprovalRebaseConfig {
  worktreePath: string;
  branch: string;
  baseBranch: string;
  repository: string;
  head: string;
  tree: string;
  root: string;
  generation: number;
  cycle: number;
  pat?: string;
  assertCurrent(): void;
  /** Persist rewrite intent before creating/mutating the isolated candidate. */
  onPrepared(baseCommitSha: string): void;
}
export type ApprovalRebaseResult =
  | { kind: 'unchanged'; baseCommitSha: string }
  | { kind: 'conflict'; baseCommitSha: string; conflicts: string[] }
  | { kind: 'candidate'; baseCommitSha: string; worktreePath: string; head: string; tree: string };

export interface RebaseOntoBaseConfig {
  worktreePath: string;
  baseBranch: string;
  /** PAT for the fetch — required when the in-memory cache may be cold (post-restart). */
  pat?: string;
  /** Check base ancestry without replaying and invalidating an already checked source. */
  requireUnchanged?: boolean;
}

export interface RebaseOntoBaseResult {
  /** Exact fetched origin/<baseBranch> tip used to determine/replay the rebase. */
  baseCommitSha?: string;
  /** True when origin/<baseBranch> is already an ancestor of HEAD; no rebase performed. */
  alreadyUpToDate: boolean;
  /** True on success/no-op. False only for observed conflicts with verified restoration. */
  rebased: boolean;
  /** Files with conflict markers when the rebase aborts. Empty when rebased=true. */
  conflicts: string[];
}

export interface RestoreFromHeadResult {
  /** True when the working tree was successfully restored to match HEAD. */
  restored: boolean;
  /**
   * Human-readable explanation. On `restored=true`, summarizes what was
   * restored (e.g. "Restored 62 deleted files from HEAD"). On `restored=false`,
   * names the safety check that refused (e.g. "Refusing to restore — 3 modified
   * files would be lost") so the caller can surface it to the operator.
   */
  reason: string;
  /** Number of paths restored (zero on refusal). */
  restoredCount: number;
  /** Non-recoverable porcelain entries that blocked restore, when available. */
  blockers?: Array<{ status: string; path: string }>;
}

export interface RestoreFromHeadOptions {
  /**
   * Default false: only unstaged deletions are restored. Explicit recovery flows
   * may set this after a failed archive sync, where the bare branch can already
   * point at the agent's commit while the linked-worktree index/files are stale.
   */
  allowTrackedModifications?: boolean;
}

export interface WorktreeResult {
  worktreePath: string;
  bareRepoPath: string;
  /**
   * SHA of HEAD immediately after the worktree was created (i.e. the resolved
   * `startPoint`). Persist this on the pod row so the diff route has a stable
   * base from the moment provisioning completes — eliminates a race where the
   * diff endpoint falls back to merge-base-with-baseBranch and surfaces the
   * entire PR's prior commits as the fix pod's "work".
   */
  startCommitSha: string;
}

export interface PushArtifactBranchConfig {
  worktreePath: string;
  /** Worktree-relative paths to publish. Ignored files are staged anyway. */
  paths: string[];
  /** Full branch name to force-push, e.g. `autopod/screenshots/<podId>`. */
  branch: string;
  commitMessage: string;
  /** Explicit PAT — the in-memory cache may be cold after a daemon restart. */
  pat?: string;
}

export interface PrepareSourceAdoption {
  worktreePath: string;
  repository: string;
  branch: string;
  oldHead: string;
  targetHead: string;
  id: string;
  bundle: string;
  assertCurrent(): void;
}

export interface WorktreeManager {
  readonly supportsCreateOnlyPublication?: true;
  prepareApprovalRebase?(config: ApprovalRebaseConfig): Promise<ApprovalRebaseResult>;
  /** Only a newly-created independent continuation checkout; never the retained original. */
  selectRetainedContinuationSource?(config: {
    worktreePath: string;
    originalWorktreePath: string;
    repository: string;
    branch: string;
    head: string;
    remoteHead?: string;
    baseBranch: string;
    assertCurrent(): void;
  }): Promise<{ head: string; tree: string; baseCommitSha: string }>;
  /** Prove ancestry of an exact candidate commit when supplied, otherwise of HEAD. */
  assertSourceDescendsFrom?(
    worktreePath: string,
    head: string,
    candidateHead?: string,
  ): Promise<void>;
  /** Strict clean identity, refusing hidden indexes, executable filters and submodules before status. */
  /** Hardened identity/dirty observation for preserved source; never a clean/adoption receipt. */
  inspectSourcePreservation?(
    worktreePath: string,
    branch: string,
  ): Promise<{
    branch: string;
    commitSha: string;
    treeSha: string;
    worktreeClean: boolean;
    /** Bounded dirty paths under the same status rules as the strict clean check. */
    changes?: { untracked: string[]; changed: string[] };
  }>;
  inspectSourceAdoption?(
    worktreePath: string,
    branch: string,
    options?: { allowSupplementalFiles: true },
  ): Promise<{ branch: string; commitSha: string; treeSha: string; worktreeClean: boolean }>;
  prepareSourceAdoption?(
    config: PrepareSourceAdoption,
  ): Promise<{ bundle: string; bundleHash: string; tree: string }>;
  applySourceAdoption?(config: PrepareSourceAdoption): Promise<void>;
  observeSourceBranch?(
    worktreePath: string,
    repository: string,
    branch: string,
    pat?: string,
  ): Promise<string>;
  /** Daemon-authenticated source-only tarball at an exact commit; no Git metadata or credentials. */
  readSnapshotArchive?(params: { repoUrl: string; revision: string }): Promise<Buffer>;
  /** Read-only local source identity for recovery; unavailable adapters cannot authorize cleanup. */
  inspectSource?(
    worktreePath: string,
    expectedBranch: string,
  ): Promise<{
    branch: string;
    commitSha: string;
    treeSha: string;
    worktreeClean: boolean;
  }>;

  inspectContractBase(
    worktreePath: string,
    baseBranch: string,
    facts: RequiredFact[],
  ): Promise<ContractBaseEvidence>;
  create(config: WorktreeCreateConfig): Promise<WorktreeResult>;
  /** Install daemon-managed commit exclusions. Throws when protection cannot be proven. */
  ensureExcludes?(worktreePath: string, entries: string[]): Promise<void>;
  cleanup(worktreePath: string): Promise<void>;
  /** Completion requires clean committed source and must throw on inspection failure. */
  getDiffStats(
    worktreePath: string,
    baseBranch?: string,
    sinceCommit?: string,
    options?: { forCompletion: boolean },
  ): Promise<DiffStats>;
  /**
   * Strict canonical delta and host proof for a verified sandbox checkpoint.
   * Unlike getDiffStats(), this must never return fail-soft zeroes.
   */
  classifyCanonicalDiff(
    worktreePath: string,
    baseCommit: string,
    expectedHead: string,
    expectedTree: string,
  ): Promise<CanonicalDiffClassification>;
  /**
   * Strictly answer whether the current worktree differs from a base branch.
   * Unlike getDiffStats(), this should throw on git/resolve errors so callers
   * can choose the conservative path when emptiness is uncertain.
   */
  hasChangesAgainstBase?(worktreePath: string, baseBranch: string): Promise<boolean>;
  /**
   * Return the net changed paths against the current base branch.
   * This is strict because safety gates must not treat an unresolved base as an empty change set.
   */
  getChangedPathsAgainstBase?(
    worktreePath: string,
    baseBranch: string,
    exactBase?: string,
  ): Promise<string[]>;
  mergeBranch(config: MergeBranchConfig): Promise<BranchPublicationReceipt> | Promise<void>;
  /** Net unified diff against sinceCommit when supplied, otherwise the branch merge-base.
   * Empty is verified empty; unresolved refs and inspection errors throw.
   * Only explicit display previews may omit noisy source files.
   */
  getDiff(
    worktreePath: string,
    baseBranch: string,
    maxLength?: number,
    sinceCommit?: string,
    purpose?: 'review' | 'preview',
  ): Promise<string>;
  /**
   * Read a committed branch diff directly from the repo cache. Used after a
   * pod completes and its local worktree/container may have been cleaned up.
   */
  getBranchDiff?(config: BranchDiffConfig): Promise<string>;
  /** Stage and commit specific paths (e.g. screenshot artifacts). No-op if nothing to commit. */
  commitFiles(worktreePath: string, paths: string[], message: string): Promise<void>;
  /**
   * Publish daemon-generated artifacts to a dedicated ref without touching the
   * pod's branch, index or HEAD. Resolves true when the ref was pushed and the
   * files are fetchable from it.
   */
  pushArtifactBranch?(config: PushArtifactBranchConfig): Promise<boolean>;
  /** Stage all changes and commit. Returns true if a commit was created, false if working tree was clean. */
  commitPendingChanges(
    worktreePath: string,
    message: string,
    options?: CommitPendingChangesOptions,
  ): Promise<boolean>;
  /**
   * Stage all changes and commit using a message generated from the staged
   * diff via the profile's provider+model (with a heuristic fallback when the
   * provider can't be called from the daemon). Returns true if a commit was
   * created, false if the working tree was clean. The `podTask` is used as
   * extra context when generating the message.
   */
  commitPendingChangesWithGeneratedMessage(
    worktreePath: string,
    podTask: string | undefined,
    profile: PodExecutionSettings,
    podModel: string,
    options?: CommitPendingChangesOptions,
  ): Promise<boolean>;
  /** Publish a captured commit and verify unchanged clean source and exact remote ref. Legacy adapters return no receipt. */
  pushBranch(
    worktreePath: string,
    expectedBranch: string,
    options?: BranchPublicationOptions,
  ): Promise<BranchPublicationReceipt> | Promise<void>;
  /**
   * Ensure origin has `branch`, publishing an existing local ref when it does not.
   * Unlike `pushBranch`, this does not require the worktree HEAD to be on that branch.
   */
  ensureRemoteBranch(config: EnsureRemoteBranchConfig): Promise<EnsureRemoteBranchResult>;
  /** Pull latest changes from origin for the current branch. */
  pullBranch(worktreePath: string, pat?: string): Promise<{ newCommits: boolean }>;
  /**
   * Fetch latest origin/<baseBranch> and rebase the current branch onto it.
   *
   * Returns:
   *   - alreadyUpToDate=true → branch already includes origin/baseBranch tip; no-op
   *   - rebased=true        → rebase replayed cleanly; HEAD now sits on top of latest base
   *   - conflicts.length>0  → rebase aborted; worktree restored to pre-rebase state
   *
   * Never throws on conflicts — always returns a structured result so callers
   * can route to a fix pod or the merge_pending state without try/catch.
   */
  rebaseOntoBase(config: RebaseOntoBaseConfig): Promise<RebaseOntoBaseResult>;
  /** Get commit log between current HEAD and a base branch (or a specific commit). */
  getCommitLog(
    worktreePath: string,
    baseBranch: string,
    maxCommits?: number,
    sinceCommit?: string,
  ): Promise<string>;
  /**
   * Read all `.md` files under a relative path on a given branch, without
   * creating a full worktree. Used by the Create Series sheet to preview
   * brief folders that live on the branch (produced by `/prep` or an
   * interactive pod). The `pat` is used for the underlying fetch only.
   */
  readBranchFolder(params: {
    repoUrl: string;
    branch: string;
    relPath: string;
    pat?: string;
  }): Promise<BranchFolderContents>;
  /**
   * Restore the working tree to match HEAD when (and only when) the dirty
   * state is exclusively recoverable tracked-file damage. By default that means
   * unstaged deletions of HEAD-tracked files only. Explicit recovery callers may
   * set `allowTrackedModifications` to also restore tracked modifications after
   * refreshing the stale linked-worktree index. This is
   * the post-mortem recovery path for a partial container→host sync — the
   * `find … rm` half ran but `cp -a` was killed (often a Docker-engine stall
   * after laptop sleep), leaving phantom deletions on disk while the agent's
   * real commits are already safe on the bare via the in-container push.
   *
   * Refuses (returns `restored: false` with a reason) the moment it sees:
   *   - any added, renamed, copied, or unmerged path
   *   - any staged change at all, unless `allowTrackedModifications` is true
   *   - any untracked file
   *
   * On the safe path, runs `git checkout -- .` so HEAD and the index are
   * untouched — only deleted working-tree files come back.
   */
  restoreFromHead(
    worktreePath: string,
    options?: RestoreFromHeadOptions,
  ): Promise<RestoreFromHeadResult>;
}

export interface BranchFolderContents {
  /** The relative path that was read (normalized). */
  relPath: string;
  /** Brief files under the path's `briefs/` subfolder (or the path itself if flat). */
  files: Array<{ filename: string; content: string; contractContent?: string }>;
  /** Contents of `purpose.md` at the spec root, or '' if not present. */
  purposeMd: string;
  /** Contents of `design.md` at the spec root, or '' if not present. */
  designMd: string;
}
