import { AutopodError } from '@autopod/shared';

// Reserved exit statuses for the ordinary stream cancellation helper.
export const sandboxCleanupExit = {
  recordUnavailable: 71,
  identityUnverified: 72,
  groupUnverified: 73,
} as const;

const cleanupFailures = [
  {
    exitCode: sandboxCleanupExit.recordUnavailable,
    code: 'AZURE_SANDBOX_CLEANUP_RECORD_UNAVAILABLE',
    detail: 'process record unavailable',
  },
  {
    exitCode: sandboxCleanupExit.identityUnverified,
    code: 'AZURE_SANDBOX_CLEANUP_IDENTITY_UNVERIFIED',
    detail: 'process record rejected or identity unverified',
  },
  {
    exitCode: sandboxCleanupExit.groupUnverified,
    code: 'AZURE_SANDBOX_CLEANUP_GROUP_UNVERIFIED',
    detail: 'process group absence unverified after bounded cleanup',
  },
] as const;

export function sandboxStreamCleanupError(exitCode: number | undefined): AutopodError {
  const failure = cleanupFailures.find((entry) => entry.exitCode === exitCode);
  return new AutopodError(
    'Remote sandbox exec termination was not verified',
    failure?.code ?? 'AZURE_SANDBOX_CLEANUP_UNKNOWN',
  );
}

export function sandboxStreamCleanupDetail(error: unknown): string {
  const failure =
    error instanceof AutopodError && cleanupFailures.find((entry) => entry.code === error.code);
  return failure ? failure.detail : 'cleanup evidence unknown';
}
