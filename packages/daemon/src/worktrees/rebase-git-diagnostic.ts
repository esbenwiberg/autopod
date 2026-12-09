import { AutopodError } from '@autopod/shared';

// Only retain finite labels, not arbitrary stderr, argv, paths or commit messages.
function rebaseFailureDetail(error: unknown): string {
  const failure = error as { stderr?: unknown; code?: unknown; signal?: unknown } | null;
  const stderr = typeof failure?.stderr === 'string' ? failure.stderr.slice(0, 4096) : '';
  const status = Number.isInteger(failure?.code)
    ? `exit ${failure?.code}`
    : typeof failure?.signal === 'string' && /^SIG[A-Z0-9]{1,10}$/.test(failure.signal)
      ? failure.signal
      : 'exit not available';
  const cause = [
    [/committer identity unknown|unable to auto-detect email/i, 'committer identity unavailable'],
    [/invalid.*rebase\.backend|unknown.*rebase backend/i, 'invalid rebase backend configuration'],
    [/unstaged changes|uncommitted changes|index contains/i, 'checkout or index is not clean'],
    [/permission denied|read-only file system/i, 'checkout or repository write refused'],
    [/no space left/i, 'repository storage is full'],
    [/unable to create.*lock|cannot lock ref|index\.lock/i, 'Git index or ref lock unavailable'],
    [
      /bad object|not a valid object|invalid upstream|bad revision/i,
      'Git object or revision unavailable',
    ],
    [/gpg failed|failed to sign/i, 'Git commit signing failed'],
    [/rebase-merge directory|rebase-apply directory/i, 'Git rebase state already exists'],
  ] as const;
  const matched = cause.find(([pattern]) => pattern.test(stderr))?.[1];
  return matched ? `${status}: ${matched}` : status;
}

type GitRebasePhase = 'base lookup' | 'ancestry check' | 'checkout preflight' | 'replay';

export class GitRebaseError extends AutopodError {
  constructor(phase: GitRebasePhase, base: string | null, error: unknown, evidence = '') {
    super(
      `Git rebase failed during ${phase}${base ? ` at ${base}` : ''} (${rebaseFailureDetail(error)}).${evidence ? ` ${evidence}` : ''}`,
      'GIT_REBASE_FAILED',
      409,
    );
  }
}
