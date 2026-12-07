import type {
  AgentRoute,
  EffectiveLaunchConfig,
  Pod,
  TaskExecutionSummary,
  ValidationOperationDiagnostic,
} from '@autopod/shared';
import { budgetCountedTaskTokens } from '@autopod/shared';
import type Database from 'better-sqlite3';
import { configurationError } from '../configuration/configuration-store.js';
import type { CodexReviewTokenUsage } from './review-codex-runner.js';
import { ReviewerBudgetAdmissionError } from './reviewer-budget-admission.js';
import { effectiveReviewerBudget } from './reviewer-budget-revisions.js';
import { UNRECONCILED_REVIEWER_RUN } from './reviewer-run-policy.js';

export { UNRECONCILED_REVIEWER_RUN };

export interface ReviewerRunRow {
  id: string;
  pod_id: string;
  execution_target: 'local' | 'sandbox';
  container_id: string | null;
  allocation_attempted: number | null;
}

export interface ReviewerInputEvidence {
  promptSha256: string;
  images: import('../inputs/reviewer-images.js').ReviewerImageEvidence[];
}

export interface ReviewerRunRecord {
  id: string;
  podId: string;
  executionTarget: 'local' | 'sandbox';
  containerId: string | null;
  runtime: string;
  model: string;
  state: 'preparing' | 'running' | 'completed' | 'failed' | 'uncertain';
  cleanup: 'pending' | 'clean' | 'uncertain';
  failureKind: string | null;
  allocationAttempted: boolean | null;
  bridgeCreateState?: 'not_started' | 'outstanding' | 'returned' | 'refused' | null;
  operationDiagnostic: ValidationOperationDiagnostic | null;
  /** Submitted native content; not proof that the model interpreted it correctly. */
  inputEvidence: ReviewerInputEvidence | null;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
  updatedAt: string;
  reconciledAt: string | null;
  reconciledBy: string | null;
  reconciliationNote: string | null;
  usageBasis: 'operator-reported' | 'unknown-accepted' | null;
  /** Immutable finite allowance approval used for admission, or the frozen default. */
  reviewerBudgetRevisionId: number | null;
  /** True while this run blocks new reviewers and task-budget accounting. */
  requiresReconciliation: boolean;
}

type ReviewerRunSqlRecord = Omit<
  ReviewerRunRecord,
  'requiresReconciliation' | 'inputEvidence' | 'operationDiagnostic' | 'allocationAttempted'
> & {
  inputEvidence: string | null;
  allocationAttempted: number | null;
  operationDiagnostic: string | null;
  requiresReconciliation: number;
};

const RECORD_COLUMNS = `id, pod_id AS podId, execution_target AS executionTarget,
  container_id AS containerId, runtime, model,
  state, cleanup, failure_kind AS failureKind, input_evidence AS inputEvidence, input_tokens AS inputTokens,
  output_tokens AS outputTokens, created_at AS createdAt, updated_at AS updatedAt,
  reconciled_at AS reconciledAt, reconciled_by AS reconciledBy,
  reconciliation_note AS reconciliationNote, usage_basis AS usageBasis,
  reviewer_budget_revision_id AS reviewerBudgetRevisionId,
  allocation_attempted AS allocationAttempted, bridge_create_state AS bridgeCreateState,
  operation_diagnostic AS operationDiagnostic,
  ${UNRECONCILED_REVIEWER_RUN} AS requiresReconciliation`;

function decodeReviewerRun(row: ReviewerRunSqlRecord): ReviewerRunRecord {
  return {
    ...row,
    inputEvidence: row.inputEvidence
      ? (JSON.parse(row.inputEvidence) as ReviewerInputEvidence)
      : null,
    allocationAttempted: row.allocationAttempted === null ? null : row.allocationAttempted === 1,
    operationDiagnostic: row.operationDiagnostic
      ? (JSON.parse(row.operationDiagnostic) as ValidationOperationDiagnostic)
      : null,
    requiresReconciliation: !!row.requiresReconciliation,
  };
}

export function hasMeasuredReviewerUsage(
  usage?: CodexReviewTokenUsage,
): usage is CodexReviewTokenUsage {
  return (
    !!usage &&
    usage.complete !== false &&
    Number.isSafeInteger(usage.inputTokens) &&
    Number.isSafeInteger(usage.outputTokens) &&
    usage.inputTokens >= 0 &&
    usage.outputTokens >= 0
  );
}

function isMeasuredCleanupHold(run: ReviewerRunRecord): boolean {
  return (
    (run.state === 'completed' || run.state === 'failed') &&
    run.cleanup === 'uncertain' &&
    run.usageBasis === null &&
    run.inputTokens !== null &&
    run.outputTokens !== null &&
    hasMeasuredReviewerUsage({ inputTokens: run.inputTokens, outputTokens: run.outputTokens })
  );
}

export function measuredReviewerCleanupHold(run: ReviewerRunRecord): string {
  const resource = isExactReviewerResource(run.containerId)
    ? ` (${run.executionTarget === 'sandbox' ? 'sandbox' : 'container'} ${run.containerId})`
    : '';
  return `Reviewer cleanup is unconfirmed for measured reviewer run ${run.id}${resource}`;
}

function isExactReviewerResource(id: string | null): id is string {
  return id !== null && /^[a-zA-Z0-9_-]+$/.test(id);
}

export class ReviewerRunRepository {
  constructor(
    private readonly db: Database.Database,
    private readonly taskUsage?: (podId: string) => TaskExecutionSummary,
  ) {}

  reserve(
    id: string,
    pod: Pod,
    config: EffectiveLaunchConfig,
    route: AgentRoute,
    attempt?: { requestId: string; ordinal: number },
    inputEvidence?: ReviewerInputEvidence,
  ): void {
    this.db.transaction(() => {
      // Serialize review against the pod budget. Unknown usage must be reconciled before retry.
      const totals = this.db
        .prepare(`SELECT
        COALESCE(SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)),0) AS tokens,
        COALESCE(SUM(CASE WHEN ${UNRECONCILED_REVIEWER_RUN} THEN 1 ELSE 0 END),0) AS pending
        FROM isolated_reviewer_runs WHERE pod_id=?`)
        .get(pod.id) as { tokens: number; pending: number };
      if (totals.pending)
        configurationError(
          'A previous reviewer is active or requires reconciliation. Inspect reviewer runs; wait for the active run to finish, then confirm cleanup and reconcile uncertain reviewer usage before retrying.',
          'REVIEWER_RECONCILIATION_REQUIRED',
          409,
        );
      const budget = config.workflow;
      const task = this.taskUsage?.(pod.id);
      const total = task
        ? budgetCountedTaskTokens(task)
        : pod.inputTokens + pod.outputTokens + totals.tokens;
      const wholeBudget = task ? task.tokenBudget : budget.tokenBudget;
      if (
        task?.budgetCheck?.status === 'unavailable' &&
        (wholeBudget === null || budget.tokenBudgetPolicy === 'hard')
      ) {
        const ownWorker = this.db
          .prepare(`SELECT 1 FROM task_agent_runs
          WHERE pod_id=? AND generation=? AND ended_at IS NULL AND failure_category IS NULL`)
          .get(pod.id, pod.lifecycleGeneration);
        if (wholeBudget !== null && total < wholeBudget && ownWorker) {
          configurationError(
            'Review deferred, NOT RUN: the current worker has not reported final usage under the hard task token limit. Finish local checks and source work, then let the configured daemon review run after worker settlement. Do not claim this review passed or that a required review is satisfied. Requirements not covered by a configured downstream review remain pending. If accounting is still unavailable after settlement, reconcile it before retrying.',
            'REVIEWER_WORKER_USAGE_PENDING',
            409,
          );
        }
        const action =
          wholeBudget === null
            ? 'Restore the task budget source and refresh task accounting before retrying.'
            : `Cannot enforce hard task token limit ${wholeBudget} (${total} recorded tokens; final usage unknown). Wait for active execution to settle and refresh task accounting; reconcile execution and phase telemetry if usage remains unknown.`;
        configurationError(
          `Reviewer not started: ${task.budgetCheck.reason} ${action}`,
          'REVIEWER_RECONCILIATION_REQUIRED',
          409,
        );
      }
      const reviewerAllowance = effectiveReviewerBudget(this.db, pod, config, route);
      if (
        reviewerAllowance.revision &&
        this.db
          .prepare(`SELECT id FROM isolated_reviewer_runs
        WHERE pod_id=? AND (input_tokens IS NULL OR output_tokens IS NULL OR usage_basis='operator-reported') LIMIT 1`)
          .get(pod.id)
      )
        configurationError(
          'Increased reviewer allowance requires native measured counters for every run; unknown and operator-reported usage remain retained',
          'REVIEWER_RECONCILIATION_REQUIRED',
          409,
        );
      if (reviewerAllowance.limit !== null && totals.tokens >= reviewerAllowance.limit)
        throw new ReviewerBudgetAdmissionError(
          'reviewer',
          reviewerAllowance.limit,
          totals.tokens,
          attempt,
        );
      if (budget.tokenBudgetPolicy === 'hard' && wholeBudget !== null && total >= wholeBudget)
        throw new ReviewerBudgetAdmissionError('task', wholeBudget, total, attempt);
      const now = new Date().toISOString();
      this.db
        .prepare(`INSERT INTO isolated_reviewer_runs
        (id,pod_id,lifecycle_generation,configuration_digest,account_id,runtime,model,execution_target,state,cleanup,created_at,updated_at,request_id,ordinal,input_evidence,reviewer_budget_revision_id,allocation_attempted,bridge_create_state)
        VALUES(?,?,?,?,?,?,?,?,'preparing','pending',?,?,?,?,?,?,0,'not_started')`)
        .run(
          id,
          pod.id,
          pod.lifecycleGeneration,
          config.digest,
          route.providerAccountId,
          route.runtime,
          route.model,
          config.execution.target,
          now,
          now,
          attempt?.requestId ?? null,
          attempt?.ordinal ?? null,
          inputEvidence ? JSON.stringify(inputEvidence) : null,
          reviewerAllowance.revision?.id ?? null,
        );
    })();
  }

  beginBridge(id: string): void {
    const changed = this.db
      .prepare(`UPDATE isolated_reviewer_runs SET bridge_create_state='outstanding'
      WHERE id=? AND execution_target='local' AND state='preparing' AND bridge_create_state='not_started'`)
      .run(id).changes;
    if (changed !== 1)
      configurationError('Reviewer bridge no longer owns this run', 'REVIEWER_RUN_CHANGED', 409);
  }

  settleBridge(id: string, outcome: 'returned' | 'refused'): void {
    const changed = this.db
      .prepare(`UPDATE isolated_reviewer_runs SET bridge_create_state=?
      WHERE id=? AND bridge_create_state='outstanding'`)
      .run(outcome, id).changes;
    if (changed !== 1)
      configurationError('Reviewer bridge no longer owns this run', 'REVIEWER_RUN_CHANGED', 409);
  }

  // Check BEFORE exact cleanup: a 404 observed before settlement is not evidence.
  bridgeQuiescent(id: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM isolated_reviewer_runs
      WHERE id=? AND bridge_create_state IN ('not_started','refused','returned')`)
      .get(id);
  }

  beginAllocation(id: string): void {
    if (
      this.db
        .prepare(
          "UPDATE isolated_reviewer_runs SET allocation_attempted=1 WHERE id=? AND state='preparing' AND allocation_attempted=0",
        )
        .run(id).changes !== 1
    )
      configurationError(
        'Reviewer allocation no longer owns this run',
        'REVIEWER_RUN_CHANGED',
        409,
      );
  }

  recordFailure(id: string, diagnostic: ValidationOperationDiagnostic): void {
    this.db
      .prepare(
        'UPDATE isolated_reviewer_runs SET operation_diagnostic=? WHERE id=? AND operation_diagnostic IS NULL',
      )
      .run(JSON.stringify(diagnostic), id);
  }

  recordCleanupFailure(id: string, diagnostic: ValidationOperationDiagnostic): void {
    this.db
      .prepare('UPDATE isolated_reviewer_runs SET operation_diagnostic=? WHERE id=?')
      .run(JSON.stringify(diagnostic), id);
  }

  attach(id: string, containerId: string): void {
    if (
      this.db
        .prepare(
          "UPDATE isolated_reviewer_runs SET container_id=?,updated_at=? WHERE id=? AND container_id IS NULL AND cleanup!='clean'",
        )
        .run(containerId, new Date().toISOString(), id).changes !== 1
    )
      configurationError(
        'Reviewer allocation no longer owns this run',
        'REVIEWER_RUN_CHANGED',
        409,
      );
  }

  bindDocker(id: string, containerId: string, engineId: string): void {
    const changed = this.db
      .prepare(`UPDATE isolated_reviewer_runs SET docker_resource_key=?
        WHERE id=? AND container_id=? AND execution_target='local' AND state='preparing'
        AND allocation_attempted=1 AND bridge_create_state='returned' AND docker_resource_key IS NULL`)
      .run(JSON.stringify(['docker', engineId, containerId]), id, containerId).changes;
    if (changed !== 1)
      configurationError('Reviewer binding no longer owns this run', 'REVIEWER_RUN_CHANGED', 409);
  }

  running(id: string): void {
    if (
      this.db
        .prepare(
          "UPDATE isolated_reviewer_runs SET state='running',updated_at=? WHERE id=? AND state='preparing' AND container_id IS NOT NULL",
        )
        .run(new Date().toISOString(), id).changes !== 1
    )
      configurationError('Reviewer launch no longer owns this run', 'REVIEWER_RUN_CHANGED', 409);
  }

  finish(
    id: string,
    dispatched: boolean,
    completed: boolean,
    usage?: CodexReviewTokenUsage,
    failureKind?: string,
  ): void {
    const measured = hasMeasuredReviewerUsage(usage);
    const state = dispatched && !measured ? 'uncertain' : completed ? 'completed' : 'failed';
    this.db
      .prepare(
        'UPDATE isolated_reviewer_runs SET state=?,input_tokens=?,output_tokens=?,failure_kind=?,updated_at=? WHERE id=?',
      )
      .run(
        state,
        measured ? usage.inputTokens : null,
        measured ? usage.outputTokens : null,
        failureKind ?? null,
        new Date().toISOString(),
        id,
      );
  }

  cleaned(id: string, confirmed: boolean, onlyIfUncertain = false): void {
    this.db
      .prepare(
        "UPDATE isolated_reviewer_runs SET cleanup=?,updated_at=? WHERE id=? AND (?=0 OR cleanup='uncertain')",
      )
      .run(
        confirmed ? 'clean' : 'uncertain',
        new Date().toISOString(),
        id,
        Number(onlyIfUncertain),
      );
  }

  soleMeasuredCleanupBlocker(pod: Pod, digest: string) {
    const row = this.db
      .prepare(`SELECT ${RECORD_COLUMNS} FROM isolated_reviewer_runs AS r
        WHERE pod_id=? AND lifecycle_generation=? AND configuration_digest=?
        AND execution_target='sandbox' AND state='completed' AND cleanup='uncertain'
        AND reconciled_at IS NULL AND allocation_attempted=1
        AND container_id IS NOT NULL AND container_id!='' AND container_id IS NOT ?
        AND NOT EXISTS (SELECT 1 FROM isolated_reviewer_runs AS other
          WHERE other.id!=r.id AND other.execution_target='sandbox'
          AND other.container_id=r.container_id)
        AND (SELECT count(*) FROM isolated_reviewer_runs
          WHERE pod_id=? AND ${UNRECONCILED_REVIEWER_RUN})=1`)
      .get(pod.id, pod.lifecycleGeneration, digest, pod.containerId, pod.id) as
      | ReviewerRunSqlRecord
      | undefined;
    if (!row || !isExactReviewerResource(row.containerId)) return null;
    const run = decodeReviewerRun(row);
    return isMeasuredCleanupHold(run) ? { ...run, containerId: row.containerId } : null;
  }

  settleMeasuredCleanup(
    assertCurrent: () => Pod,
    digest: string,
    expected: ReviewerRunRecord,
  ): boolean {
    return this.db
      .transaction(() => {
        const current = this.soleMeasuredCleanupBlocker(assertCurrent(), digest);
        if (!current || JSON.stringify(current) !== JSON.stringify(expected)) return false;
        return (
          this.db
            .prepare("UPDATE isolated_reviewer_runs SET cleanup='clean',updated_at=? WHERE id=?")
            .run(new Date().toISOString(), current.id).changes === 1
        );
      })
      .immediate();
  }

  pending(): ReviewerRunRow[] {
    return this.db
      .prepare(
        "SELECT id,pod_id,execution_target,container_id,allocation_attempted FROM isolated_reviewer_runs WHERE cleanup!='clean'",
      )
      .all() as ReviewerRunRow[];
  }

  list(podId: string): ReviewerRunRecord[] {
    return (
      this.db
        .prepare(
          `SELECT ${RECORD_COLUMNS} FROM isolated_reviewer_runs WHERE pod_id=? ORDER BY created_at DESC, id`,
        )
        .all(podId) as ReviewerRunSqlRecord[]
    ).map(decodeReviewerRun);
  }

  get(podId: string, runId: string): ReviewerRunRecord | null {
    const row = this.db
      .prepare(`SELECT ${RECORD_COLUMNS} FROM isolated_reviewer_runs WHERE pod_id=? AND id=?`)
      .get(podId, runId) as ReviewerRunSqlRecord | undefined;
    return row ? decodeReviewerRun(row) : null;
  }

  /** Why an immediate re-review would be refused, or null when one may start. */
  retryBlocker(podId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT ${RECORD_COLUMNS} FROM isolated_reviewer_runs WHERE pod_id=? AND ${UNRECONCILED_REVIEWER_RUN} ORDER BY created_at DESC LIMIT 1`,
      )
      .get(podId) as ReviewerRunSqlRecord | undefined;
    if (!row) return null;
    const run = decodeReviewerRun(row);
    return isMeasuredCleanupHold(run)
      ? measuredReviewerCleanupHold(run)
      : `reviewer run ${row.id} requires reconciliation`;
  }

  /**
   * Close an unmeasured run. Without usage the spend is accepted as unknown, regardless of
   * budget policy: the operator explicitly takes responsibility for the unrecorded tokens.
   */
  reconcile(
    podId: string,
    runId: string,
    actorId: string,
    note: string,
    usage?: { inputTokens: number; outputTokens: number },
  ): ReviewerRunRecord {
    if (
      usage &&
      ![usage.inputTokens, usage.outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0)
    )
      configurationError('Reviewer usage must be non-negative integers', 'INVALID_USAGE', 400);
    return this.db.transaction(() => {
      const run = this.get(podId, runId);
      if (!run) configurationError('Reviewer run not found', 'REVIEWER_RUN_NOT_FOUND', 404);
      if (run.state === 'preparing' || run.state === 'running')
        configurationError('Reviewer run is still active', 'REVIEWER_RUN_ACTIVE', 409);
      if (run.cleanup !== 'clean')
        configurationError(
          'Reviewer cleanup is not confirmed',
          'REVIEWER_CLEANUP_UNCONFIRMED',
          409,
        );
      if (run.state !== 'uncertain' || run.reconciledAt)
        configurationError(
          'Reviewer run does not require reconciliation',
          'REVIEWER_RUN_NOT_UNCERTAIN',
          409,
        );
      const changed = this.db
        .prepare(`UPDATE isolated_reviewer_runs SET input_tokens=?,output_tokens=?,usage_basis=?,
          reconciled_at=?,reconciled_by=?,reconciliation_note=?,updated_at=?
          WHERE id=? AND pod_id=? AND state='uncertain' AND cleanup='clean' AND reconciled_at IS NULL`)
        .run(
          usage?.inputTokens ?? null,
          usage?.outputTokens ?? null,
          usage ? 'operator-reported' : 'unknown-accepted',
          new Date().toISOString(),
          actorId,
          note,
          new Date().toISOString(),
          runId,
          podId,
        ).changes;
      if (changed !== 1)
        configurationError('Reviewer run changed concurrently', 'REVIEWER_RUN_CHANGED', 409);
      return this.get(podId, runId) as ReviewerRunRecord;
    })();
  }

  interrupt(id: string): void {
    this.db
      .prepare(
        "UPDATE isolated_reviewer_runs SET state=CASE WHEN state='preparing' THEN 'failed' ELSE 'uncertain' END,updated_at=? WHERE id=? AND state IN ('preparing','running')",
      )
      .run(new Date().toISOString(), id);
  }
}
