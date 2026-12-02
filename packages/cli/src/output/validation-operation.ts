import type { ValidationOperationDiagnostic } from '@autopod/shared';

export function describeValidationOperation(
  diagnostic: ValidationOperationDiagnostic,
): string | undefined {
  if (diagnostic.version !== 1) return undefined;
  const cause = 'cause' in diagnostic ? diagnostic.cause : undefined;
  const status = cause?.statusCode ? ` (HTTP ${cause.statusCode})` : '';
  const id = diagnostic.podId;
  switch (diagnostic.operation) {
    case 'reviewer_allocate':
    case 'reviewer_execution': {
      const title =
        diagnostic.operation === 'reviewer_allocate'
          ? 'Reviewer allocation failed'
          : `Reviewer ${diagnostic.stage} failed`;
      const model =
        diagnostic.modelDispatch === 'not_attempted_proven'
          ? 'Model not dispatched.'
          : 'No review verdict established by this diagnostic.';
      return `${title}${status}. ${model} Inspect exact run ${diagnostic.reviewerRunId} with ap reviewer-runs ${id} for current cleanup and accounting.`;
    }
    case 'reviewer_budget': {
      const scope = diagnostic.scope === 'reviewer' ? 'reviewer' : 'hard task';
      const reservation = diagnostic.reservation
        ? ` (${diagnostic.reservation.requestId}, ordinal ${diagnostic.reservation.ordinal})`
        : '';
      return `Reviewer reservation${reservation} not started: ${scope} token cap ${diagnostic.limit} reached (${diagnostic.recordedTokens} recorded). Inspect ${scope} usage and budget.`;
    }
    case 'workspace_source_probe': {
      const stage =
        diagnostic.stage === 'before_admission' ? 'before admission' : 'after preparation';
      return `Workspace source not verified ${stage}: ${diagnostic.refusal.replaceAll('_', ' ')}${diagnostic.gitOperation ? ` (${diagnostic.gitOperation})` : ''}${status}. Checks not started. Inspect workspace/checkpoint and the owning recovery or retry state.`;
    }
    case 'validation_engine': {
      const phase = diagnostic.phase ? ` during ${diagnostic.phase}` : '';
      const failedTarget =
        diagnostic.commandDispatch === 'not_attempted_proven'
          ? 'Target command not dispatched; other commands may have run.'
          : diagnostic.observedExitCode === undefined
            ? 'Command exit unverified.'
            : `Observed exit ${diagnostic.observedExitCode}; this is not retry permission.`;
      const guidance =
        diagnostic.commandDispatch !== 'not_attempted_proven' &&
        diagnostic.observedExitCode === undefined
          ? ` Inspect ap reconcile-validation ${id} --json for current custody.`
          : ` Inspect ap retry-state ${id} --stage validation --json.`;
      return `Validation interrupted${phase}${status}. ${failedTarget}${guidance}`;
    }
  }
}
