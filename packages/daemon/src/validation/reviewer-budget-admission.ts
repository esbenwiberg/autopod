import { AutopodError } from '@autopod/shared';

/** A refusal of one reservation, before insertion, resource allocation, or model dispatch. */
export class ReviewerBudgetAdmissionError extends AutopodError {
  readonly reservation?: Readonly<{ requestId: string; ordinal: number }>;

  constructor(
    readonly scope: 'reviewer' | 'task',
    readonly limit: number,
    readonly recordedTokens: number,
    reservation?: Readonly<{ requestId: string; ordinal: number }>,
  ) {
    super(
      scope === 'reviewer'
        ? `Reviewer token limit ${limit} exhausted (${recordedTokens} recorded tokens). Reviewer not started; inspect reviewer usage and explicitly revise the reviewer budget before retrying.`
        : `Hard task token limit ${limit} exhausted (${recordedTokens} recorded tokens). Reviewer not started; inspect task usage and explicitly raise the task limit before retrying.`,
      'REVIEWER_BUDGET_EXHAUSTED',
      409,
    );
    if (reservation)
      this.reservation = { requestId: reservation.requestId, ordinal: reservation.ordinal };
  }
}

/** Do not match the broad-review presentation string: other council calls may have run. */
export function councilBudgetRefusal(
  operation: string,
  error: ReviewerBudgetAdmissionError,
): string {
  const scope = error.scope === 'reviewer' ? 'reviewer' : 'hard task';
  return `Frozen review council: ${operation} reservation refused — ${scope} token cap ${error.limit} reached (${error.recordedTokens} recorded tokens). That reservation did not start a reviewer; earlier review evidence is retained.`;
}
