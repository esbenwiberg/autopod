import { randomUUID } from 'node:crypto';
import {
  AutopodError,
  type OperatorActor,
  type RewriteRepairRetryTarget,
  type TaskRetryAttempt,
  type TaskRetryAuthorization,
  type TaskRetryIdentity,
  type TaskRetryOutcome,
  type TaskRetryStage,
  type TaskRetryState,
  type ValidationOperationDiagnostic,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import { hasUnansweredDecision } from './decision-admission.js';
import { createDeletionOwnership } from './deletion-ownership.js';
import { hasImplementationHold, implementationHoldBlocked } from './implementation-hold.js';
import { assertNoOperatorDisposal } from './operator-disposal-repository.js';
import {
  createRetainedCheckpointRepository,
  rewriteRepairRetryBinding,
} from './retained-checkpoint-repository.js';
import { assertPublicationMutationAllowed } from './source-custody-guards.js';
import { createValidationExecutionLedger } from './validation-execution-ledger.js';
import { retainWorkerRetryHistory, workerRetryFailure } from './worker-retry-history.js';

export class TaskRetryBlockedError extends AutopodError {
  constructor(
    message: string,
    code = 'TASK_RETRY_RECONCILIATION_REQUIRED',
    public readonly authorizationNeeded = false,
    /** Optional observation on a refused invocation, not admission authority. */
    readonly diagnostic?: Extract<
      ValidationOperationDiagnostic,
      { operation: 'workspace_source_probe' }
    >,
  ) {
    super(message, code, 409);
  }
}
export interface TaskRetryLedger {
  state(podId: string): TaskRetryState;
  /** Inspect only; later admissions cannot erase earlier unresolved starts for this task/stage. */
  inspectCurrentAttempt(
    podId: string,
    generation: number,
  ): { current: TaskRetryAttempt | null; otherUnresolvedStart: boolean };
  admit(
    podId: string,
    generation: number,
    identity: TaskRetryIdentity,
    bindingHash: string,
    backoffs: number[],
    workerRunId?: string,
  ): TaskRetryAttempt;
  assertCanAdmit(
    podId: string,
    generation: number,
    identity: TaskRetryIdentity,
    bindingHash: string,
    backoffs: number[],
  ): void;
  preview(
    podId: string,
    generation: number,
    identity: TaskRetryIdentity,
    bindingHash: string,
    backoffs: number[],
    readOnly?: boolean,
  ): { notBefore: string; authorizationAvailable: boolean };
  start(id: string): void;
  finish(
    id: string,
    outcome: TaskRetryOutcome,
    measuredDurationMs: number | null,
    providerRetryNotBefore?: string | null,
  ): void;
  recoverInterrupted(): number;
  authorize(
    podId: string,
    requestKey: string,
    reason: string,
    actor: OperatorActor,
    targetBindingHash?: string,
    expectedFailureOrRepair?: string | RewriteRepairRetryTarget,
  ): TaskRetryAuthorization;
}
const keys: Array<keyof TaskRetryIdentity> = [
  'source',
  'contract',
  'commands',
  'environment',
  'implementation',
];
const validHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export function createTaskRetryLedger(
  db: Database.Database,
  stage: TaskRetryStage = 'validation',
): TaskRetryLedger {
  if (
    stage !== 'validation' &&
    stage !== 'sandbox_startup' &&
    stage !== 'codex_interruption' &&
    stage !== 'worker'
  )
    throw new Error('Unknown retry stage');
  const label =
    stage === 'validation'
      ? 'validation'
      : stage === 'sandbox_startup'
        ? 'sandbox startup'
        : stage === 'worker'
          ? 'worker'
          : 'Codex interruption recovery';
  const membership = (podId: string, includeRetained = false) => {
    const row = db
      .prepare(`SELECT e.task_id AS taskId, e.execution_id AS executionId, p.lifecycle_generation AS generation
      FROM ${includeRetained ? 'retained_task_executions' : 'task_executions'} e JOIN ${includeRetained ? 'retained_pods' : 'pods'} p ON p.id = e.pod_id WHERE e.pod_id = ?`)
      .get(podId) as { taskId: string; executionId: string; generation: number } | undefined;
    if (!row)
      throw new TaskRetryBlockedError(
        'Task retry identity unavailable; reconcile lineage before execution',
      );
    return row;
  };
  const assertNoPendingDecision = (podId: string) => {
    if (stage !== 'validation' && hasImplementationHold(db, podId))
      throw implementationHoldBlocked();
    if (hasUnansweredDecision(db, podId))
      throw new TaskRetryBlockedError(
        `An unanswered human decision must be reconciled before ${label} can execute`,
      );
  };
  const latest = (taskId: string) =>
    db
      .prepare(
        `SELECT * FROM task_retry_attempts WHERE task_id = ? AND stage = '${stage}' ORDER BY rowid DESC LIMIT 1`,
      )
      .get(taskId) as Record<string, unknown> | undefined;
  const attempt = (row: Record<string, unknown>): TaskRetryAttempt => ({
    id: row.id as string,
    taskId: row.task_id as string,
    podId: row.pod_id as string,
    stage,
    identity: JSON.parse(row.identity as string),
    retryKind: row.retry_kind as TaskRetryAttempt['retryKind'],
    admittedAt: row.admitted_at as string,
    notBefore: row.not_before as string,
    providerRetryNotBefore: (row.provider_retry_not_before as string | null) ?? null,
    startedAt: row.started_at as string | null,
    endedAt: row.ended_at as string | null,
    outcome: row.outcome as TaskRetryOutcome | null,
    measuredDurationMs:
      row.started_at !== null &&
      typeof row.measured_duration_ms === 'number' &&
      Number.isSafeInteger(row.measured_duration_ms) &&
      row.measured_duration_ms >= 0
        ? row.measured_duration_ms
        : null,
  });
  const authorization = (row: Record<string, unknown>): TaskRetryAuthorization => ({
    id: row.id as string,
    requestKey: row.request_key as string,
    taskId: row.task_id as string,
    podId: row.pod_id as string,
    stage: row.stage as TaskRetryStage,
    failureId: row.failure_id as string,
    actor: JSON.parse(row.actor as string),
    reason: row.reason as string,
    createdAt: row.created_at as string,
    usedByAttemptId: (row.attempt_id as string | null) ?? null,
    ...(row.rewrite_repair ? { rewriteRepair: JSON.parse(String(row.rewrite_repair)) } : {}),
    ...(row.target_binding_hash ? { targetBindingHash: row.target_binding_hash as string } : {}),
  });
  const authorizationSelect =
    'SELECT a.*, u.attempt_id FROM task_retry_authorizations a LEFT JOIN task_retry_authorization_uses u ON u.authorization_id = a.id';
  const state = (podId: string, workerRunId?: string, readOnly = false): TaskRetryState => {
    const { taskId } = membership(podId, true);
    if (
      stage === 'worker' &&
      readOnly &&
      db
        .prepare(
          `SELECT 1 FROM retained_task_agent_runs r JOIN retained_task_executions e ON e.pod_id=r.pod_id WHERE e.task_id=? AND NOT EXISTS(SELECT 1 FROM task_retry_attempts a WHERE a.id=r.id) LIMIT 1`,
        )
        .get(taskId)
    )
      throw new TaskRetryBlockedError(
        'Worker retry history requires reconciliation before a read-only preview',
      );
    if (stage === 'worker' && !readOnly) retainWorkerRetryHistory(db, taskId, workerRunId);
    const policy = db
      .prepare(`SELECT backoffs FROM task_retry_policies WHERE task_id = ? AND stage = '${stage}'`)
      .get(taskId) as { backoffs: string } | undefined;
    const validDuration =
      "started_at IS NOT NULL AND typeof(measured_duration_ms) = 'integer' AND measured_duration_ms BETWEEN 0 AND 9007199254740991";
    const counts = db
      .prepare(`SELECT COUNT(*) AS admissions, SUM(started_at IS NOT NULL) AS executions,
      SUM(retry_kind = 'transient') AS retries,
      SUM(CASE WHEN ${validDuration} THEN CAST(measured_duration_ms AS REAL) ELSE 0 END) AS duration,
      SUM(CASE WHEN ${validDuration} THEN 1 ELSE 0 END) AS measured,
      SUM(CASE WHEN started_at IS NULL AND ended_at IS NULL THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN (started_at IS NOT NULL OR ended_at IS NOT NULL) AND NOT COALESCE(${validDuration},0) THEN 1 ELSE 0 END) AS unavailable,
      SUM(outcome = 'unknown' AND ('${stage}' <> 'worker' OR EXISTS (SELECT 1 FROM retained_task_agent_runs r WHERE r.id = task_retry_attempts.id AND r.ended_at IS NULL))) AS interrupted FROM task_retry_attempts WHERE task_id = ? AND stage = '${stage}'`)
      .get(taskId) as Record<string, number | null>;
    const last = latest(taskId);
    const decisions = db
      .prepare(
        `${authorizationSelect} WHERE a.task_id = ? AND a.stage = ? ORDER BY a.created_at DESC LIMIT 100`,
      )
      .all(taskId, stage) as Array<Record<string, unknown>>;
    const workerFailure = stage === 'worker' && last ? workerRetryFailure(db, last.id) : null;
    return {
      taskId,
      stage,
      backoffsMs: policy ? JSON.parse(policy.backoffs) : null,
      admissionCount: counts.admissions ?? 0,
      executedCount: counts.executions ?? 0,
      transientRetryCount: counts.retries ?? 0,
      measuredDurationMs: Number.isSafeInteger(counts.duration ?? 0)
        ? (counts.duration ?? 0)
        : null,
      durationEvidence: {
        measuredRecordCount: counts.measured ?? 0,
        unavailableRecordCount: counts.unavailable ?? 0,
        pendingRecordCount: counts.pending ?? 0,
        basis: 'stage_elapsed_subtotal',
        additiveAcrossStages: false,
      },
      interruptedCount: counts.interrupted ?? 0,
      latest: last ? attempt(last) : null,
      authorizations: decisions.map(authorization),
      ...(stage === 'worker'
        ? {
            retryFailure: workerFailure,
            authorizationRequired:
              workerFailure === 'auth' ||
              workerFailure === 'unknown' ||
              (workerFailure === 'transient' &&
                (counts.retries ?? 0) >= (policy ? JSON.parse(policy.backoffs).length : 0)),
          }
        : {}),
      telemetry: 'partial',
    };
  };
  const evaluate = (
    podId: string,
    generation: number,
    identity: TaskRetryIdentity,
    bindingHash: string,
    backoffs: number[],
    workerRunId?: string,
    readOnly = false,
  ) => {
    assertPublicationMutationAllowed(db, podId);
    createDeletionOwnership(db).assertTaskAvailable(podId);
    createValidationExecutionLedger(db).assertTaskSettled(podId);
    const member = membership(podId);
    assertNoPendingDecision(podId);
    if (member.generation !== generation)
      throw new TaskRetryBlockedError(`Stale lifecycle cannot admit ${label}`);
    if (
      !validHash(bindingHash) ||
      keys.some((key) => identity[key] !== null && !validHash(identity[key]))
    )
      throw new TaskRetryBlockedError('Invalid trusted retry input identity');
    if (
      backoffs.length > 10 ||
      backoffs.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 300000)
    )
      throw new TaskRetryBlockedError('Invalid task retry backoff policy');
    const task = state(podId, workerRunId, readOnly);
    // Existing persisted recovery counters are lower bounds, not new telemetry.
    // Consume their known allowance when first introducing this stage's policy.
    const legacyUsed =
      stage === 'sandbox_startup' && task.backoffsMs === null
        ? (
            db
              .prepare(`SELECT COALESCE(SUM(p.infrastructure_recovery_count), 0) AS used
          FROM task_executions e JOIN pods p ON p.id = e.pod_id WHERE e.task_id = ?`)
              .get(member.taskId) as { used: number }
          ).used
        : 0;
    if (!Number.isSafeInteger(legacyUsed) || legacyUsed < 0)
      throw new TaskRetryBlockedError('Legacy startup retry accounting requires reconciliation');
    // Historical worker runs predate a recorded automatic allowance. Do not grant
    // a fresh budget just because retry policy was not persisted by that release.
    const effectiveBackoffs =
      task.backoffsMs ??
      (stage === 'worker' && task.admissionCount > 0 ? [] : backoffs.slice(legacyUsed));
    const prior = latest(member.taskId);
    const checkpoints = createRetainedCheckpointRepository(db);
    const repair =
      stage === 'validation' || stage === 'sandbox_startup' ? checkpoints.latest(podId) : null;
    if (repair?.savedHost) {
      checkpoints.assertAvailable(podId);
      if (
        !repair.checking ||
        repair.activated?.generation !== generation ||
        (stage === 'validation' && task.admissionCount !== 0)
      )
        throw new TaskRetryBlockedError(
          'The selected saved-host source authorizes one owned first checks admission only',
        );
    }
    const repairSelection =
      stage === 'validation' &&
      repair?.binding.approvalRewrite &&
      repair.activated?.generation === generation
        ? repair
        : null;
    if (
      repairSelection &&
      (repairSelection.activated?.generation !== generation ||
        !repairSelection.selected ||
        !repairSelection.checking ||
        repairSelection.checked ||
        repairSelection.blocked ||
        db
          .prepare(
            "SELECT 1 FROM task_retry_attempts WHERE pod_id=? AND generation=? AND stage='validation'",
          )
          .get(podId, generation))
    )
      throw new TaskRetryBlockedError(
        'Rewrite repair admits one source-bound validation only; observe the retained invocation',
      );

    let retryKind: TaskRetryAttempt['retryKind'] = null;
    let useAuthorization: string | undefined;
    let notBefore = Date.now();
    const providerRetryNotBefore =
      stage === 'worker' && prior?.binding_hash === bindingHash
        ? ((prior.provider_retry_not_before as string | null) ?? null)
        : null;
    if (providerRetryNotBefore && Date.parse(providerRetryNotBefore) - Date.now() > 300_000)
      throw new TaskRetryBlockedError(
        `Provider retry cooldown remains until ${providerRetryNotBefore}; retry after that deadline. No permission or retry allowance was consumed.`,
        'TASK_RETRY_BACKOFF_PENDING',
      );
    if (prior && !prior.ended_at)
      throw new TaskRetryBlockedError(
        `A ${label} admission is already active for this logical task`,
        'TASK_RETRY_IN_PROGRESS',
      );
    if (repairSelection && (!prior || prior.outcome === 'pass'))
      throw new TaskRetryBlockedError('Failed rewrite retry admission evidence is unavailable');
    const workerFailure = stage === 'worker' && prior ? workerRetryFailure(db, prior.id) : null;
    if (
      prior &&
      (prior.outcome !== 'pass' || stage === 'codex_interruption') &&
      (stage !== 'worker' || workerFailure !== null)
    ) {
      const old = JSON.parse(prior.identity as string) as TaskRetryIdentity;
      const changed = keys.some(
        (key) => validHash(old[key]) && validHash(identity[key]) && old[key] !== identity[key],
      );
      const grant = db
        .prepare(
          `${authorizationSelect} WHERE a.pod_id = ? AND a.failure_id = ? AND u.attempt_id IS NULL
          AND ((a.target_binding_hash IS NULL AND ? = ?) OR (a.stage = 'worker' AND a.target_binding_hash = ?))
          AND a.rewrite_repair IS ?
          ORDER BY a.created_at, a.id LIMIT 1`,
        )
        .get(
          podId,
          prior.id,
          prior.binding_hash,
          bindingHash,
          bindingHash,
          repairSelection?.selected
            ? JSON.stringify(
                rewriteRepairRetryBinding(repairSelection, {
                  recoveryId: repairSelection.id,
                  candidateHead: repairSelection.selected.head,
                  candidateTree: repairSelection.selected.tree,
                }),
              )
            : null,
        ) as Record<string, unknown> | undefined;
      if (prior.binding_hash !== bindingHash && grant?.target_binding_hash !== bindingHash)
        throw new TaskRetryBlockedError(
          `${label} provider binding changed; explicitly reconcile the authorized provider before retrying`,
          'TASK_RETRY_BINDING_CHANGED',
        );
      if (grant) {
        retryKind = 'override';
        useAuthorization = grant.id as string;
      } else if (repairSelection) {
        throw new TaskRetryBlockedError(
          'Rewrite repair requires a separate authenticated retry authorization for this selected checks invocation',
        );
      } else if (stage === 'worker' && workerFailure === 'auth') {
        throw new TaskRetryBlockedError(
          'Unchanged or unverified worker authentication failure; reconcile credentials and record a human retry authorization before another worker execution.',
          'TASK_RETRY_RECONCILIATION_REQUIRED',
          true,
        );
      } else if (stage === 'codex_interruption') {
        throw new TaskRetryBlockedError(
          'Automatic task-wide Codex interruption recovery allowance consumed; inspect retained session/results and record a human retry authorization before allowing another inner recovery.',
        );
      } else if (prior.outcome === 'transient' || workerFailure === 'transient') {
        const delay = effectiveBackoffs[task.transientRetryCount];
        if (delay === undefined)
          throw new TaskRetryBlockedError(
            `Task-wide ${label} retry budget exhausted; record an authorized retry with a reason before repeating`,
            'TASK_RETRY_RECONCILIATION_REQUIRED',
            true,
          );
        retryKind = 'transient';
        notBefore = Date.parse(prior.ended_at as string) + delay;
      } else if (changed) retryKind = 'changed_conditions';
      else
        throw new TaskRetryBlockedError(
          `Unchanged or unverified nonretryable ${label} inputs; change relevant conditions or record an authorized retry with a reason`,
          'TASK_RETRY_RECONCILIATION_REQUIRED',
          true,
        );
    }
    if (providerRetryNotBefore) notBefore = Math.max(notBefore, Date.parse(providerRetryNotBefore));
    return {
      member,
      prior,
      retryKind,
      useAuthorization,
      notBefore,
      effectiveBackoffs,
      providerRetryNotBefore,
    };
  };
  return {
    state,
    inspectCurrentAttempt(podId, generation) {
      const member = membership(podId);
      if (member.generation !== generation) return { current: null, otherUnresolvedStart: false };
      const row = latest(member.taskId);
      const current =
        row?.pod_id === podId &&
        row.execution_id === member.executionId &&
        row.generation === generation
          ? attempt(row)
          : null;
      const otherUnresolvedStart = Boolean(
        db
          .prepare(`SELECT 1 FROM task_retry_attempts WHERE task_id = ? AND stage = ?
            AND id IS NOT ? AND started_at IS NOT NULL AND (ended_at IS NULL OR outcome = 'unknown')
            LIMIT 1`)
          .get(member.taskId, stage, current?.id ?? null),
      );
      return { current, otherUnresolvedStart };
    },
    preview(podId, generation, identity, bindingHash, backoffs, readOnly = false) {
      const result = evaluate(
        podId,
        generation,
        identity,
        bindingHash,
        backoffs,
        undefined,
        readOnly,
      );
      return {
        notBefore: new Date(result.notBefore).toISOString(),
        authorizationAvailable: !!result.useAuthorization,
      };
    },
    assertCanAdmit(podId, generation, identity, bindingHash, backoffs) {
      evaluate(podId, generation, identity, bindingHash, backoffs);
    },
    admit: db.transaction(
      (
        podId: string,
        generation: number,
        identity: TaskRetryIdentity,
        bindingHash: string,
        backoffs: number[],
        workerRunId?: string,
      ) => {
        const {
          member,
          prior,
          retryKind,
          useAuthorization,
          notBefore,
          effectiveBackoffs,
          providerRetryNotBefore,
        } = evaluate(podId, generation, identity, bindingHash, backoffs, workerRunId);
        if (
          stage === 'worker' &&
          (!workerRunId ||
            !db
              .prepare(
                'SELECT 1 FROM task_agent_runs WHERE id = ? AND pod_id = ? AND generation = ? AND ended_at IS NULL',
              )
              .get(workerRunId, podId, generation))
        )
          throw new TaskRetryBlockedError(
            'Worker admission requires its current durable execution claim',
          );
        db.prepare(
          `INSERT OR IGNORE INTO task_retry_policies(task_id, stage, version, backoffs) VALUES (?, '${stage}', 1, ?)`,
        ).run(member.taskId, JSON.stringify(effectiveBackoffs));
        const id = stage === 'worker' ? (workerRunId as string) : randomUUID();
        const now = new Date().toISOString();
        db.prepare(`INSERT INTO task_retry_attempts(id,task_id,pod_id,execution_id,generation,stage,identity,binding_hash,retry_kind,previous_failure_id,admitted_at,not_before,provider_retry_not_before)
        VALUES (?,?,?,?,?,'${stage}',?,?,?,?,?,?,?)`).run(
          id,
          member.taskId,
          podId,
          member.executionId,
          generation,
          JSON.stringify(identity),
          bindingHash,
          retryKind,
          prior && (prior.outcome !== 'pass' || stage === 'codex_interruption') ? prior.id : null,
          now,
          new Date(notBefore).toISOString(),
          providerRetryNotBefore,
        );
        if (useAuthorization)
          db.prepare(
            'INSERT INTO task_retry_authorization_uses(authorization_id,attempt_id) VALUES (?,?)',
          ).run(useAuthorization, id);
        return attempt(
          db
            .prepare('SELECT * FROM task_retry_attempts WHERE id = ? AND stage = ?')
            .get(id, stage) as Record<string, unknown>,
        );
      },
    ),
    start(id) {
      const row = db
        .prepare('SELECT * FROM task_retry_attempts WHERE id = ? AND stage = ?')
        .get(id, stage) as Record<string, unknown> | undefined;
      if (!row || row.started_at || row.ended_at)
        throw new TaskRetryBlockedError('Retry admission has already started or settled');
      assertNoOperatorDisposal(db, row.pod_id as string);
      const member = membership(row.pod_id as string);
      assertNoPendingDecision(row.pod_id as string);
      if (member.executionId !== row.execution_id || member.generation !== row.generation)
        throw new TaskRetryBlockedError('Retry admission belongs to a stale execution');
      if (Date.parse(row.not_before as string) > Date.now())
        throw new TaskRetryBlockedError(
          'Persisted retry backoff has not elapsed',
          'TASK_RETRY_BACKOFF_PENDING',
        );
      const claimed = db
        .prepare(`UPDATE task_retry_attempts SET started_at = ?
        WHERE id = ? AND started_at IS NULL AND ended_at IS NULL
        AND EXISTS (SELECT 1 FROM task_executions e JOIN pods p ON p.id = e.pod_id
          WHERE e.execution_id = task_retry_attempts.execution_id
          AND p.id = task_retry_attempts.pod_id AND p.lifecycle_generation = task_retry_attempts.generation
          AND p.status <> 'awaiting_input'
          AND p.pending_escalation IS NULL
          AND NOT EXISTS (SELECT 1 FROM pod_finalizations f WHERE f.pod_id = p.id AND f.generation = p.lifecycle_generation
            AND f.pending_decision_id IS NOT NULL AND NOT EXISTS
              (SELECT 1 FROM completion_decisions d WHERE d.pod_id = f.pod_id AND d.decision_id = f.pending_decision_id)))`)
        .run(new Date().toISOString(), id);
      if (claimed.changes !== 1)
        throw new TaskRetryBlockedError('Retry execution claim was superseded');
    },
    finish(id, outcome, measuredDurationMs, providerRetryNotBefore = null) {
      if (
        providerRetryNotBefore !== null &&
        (stage !== 'worker' ||
          outcome !== 'transient' ||
          !Number.isFinite(Date.parse(providerRetryNotBefore)) ||
          new Date(providerRetryNotBefore).toISOString() !== providerRetryNotBefore)
      )
        throw new Error('Invalid worker provider retry deadline');
      const row = db
        .prepare(
          'SELECT started_at, ended_at, outcome, provider_retry_not_before FROM task_retry_attempts WHERE id = ? AND stage = ?',
        )
        .get(id, stage) as
        | {
            started_at: string | null;
            ended_at: string | null;
            outcome: string | null;
            provider_retry_not_before: string | null;
          }
        | undefined;
      if (!row) throw new Error('Unknown retry admission');
      const deadline =
        providerRetryNotBefore === null
          ? row.provider_retry_not_before
          : row.provider_retry_not_before === null ||
              providerRetryNotBefore > row.provider_retry_not_before
            ? providerRetryNotBefore
            : row.provider_retry_not_before;
      if (row.ended_at) {
        if (deadline !== row.provider_retry_not_before)
          throw new Error('Retry deadline already settled differently');
        if (row.outcome !== outcome) throw new Error('Retry admission already settled differently');
        return;
      }
      if (
        !row.started_at &&
        (measuredDurationMs !== null || !['cancelled', 'unknown'].includes(outcome))
      )
        throw new Error('Unexecuted admission cannot claim a measured validation result');
      if (
        measuredDurationMs !== null &&
        (!Number.isSafeInteger(measuredDurationMs) || measuredDurationMs < 0)
      )
        throw new Error('Invalid measured validation duration');
      db.prepare(
        'UPDATE task_retry_attempts SET ended_at = ?, outcome = ?, measured_duration_ms = ?, provider_retry_not_before = ? WHERE id = ?',
      ).run(new Date().toISOString(), outcome, measuredDurationMs, deadline, id);
    },
    recoverInterrupted() {
      return db
        .prepare(
          "UPDATE task_retry_attempts SET ended_at = ?, outcome = 'unknown', measured_duration_ms = NULL WHERE ended_at IS NULL AND stage = ?",
        )
        .run(new Date().toISOString(), stage).changes;
    },
    authorize: db.transaction(
      (
        podId: string,
        requestKey: string,
        reason: string,
        actor: OperatorActor,
        targetBindingHash?: string,
        expectedFailureOrRepair?: string | RewriteRepairRetryTarget,
      ) => {
        const expectedFailureId =
          typeof expectedFailureOrRepair === 'string' ? expectedFailureOrRepair : undefined;
        const targetRepair =
          typeof expectedFailureOrRepair === 'object' ? expectedFailureOrRepair : undefined;
        if (
          (targetRepair !== undefined &&
            (stage !== 'validation' ||
              !/^[a-zA-Z0-9-]{1,64}$/.test(targetRepair.recoveryId) ||
              !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(targetRepair.candidateHead) ||
              !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(targetRepair.candidateTree))) ||
          (targetBindingHash !== undefined &&
            (stage !== 'worker' || !validHash(targetBindingHash))) ||
          actor.type !== 'human' ||
          !actor.userId ||
          !requestKey ||
          requestKey.length > 200 ||
          !reason.trim() ||
          reason.length > 4000
        )
          throw new AutopodError(
            'Human identity, stable request key and reason are required',
            'INVALID_INPUT',
            400,
          );
        const member = membership(podId);
        if (stage === 'worker') retainWorkerRetryHistory(db, member.taskId);
        const recovery = targetRepair
          ? createRetainedCheckpointRepository(db).get(targetRepair.recoveryId)
          : null;
        if (
          targetRepair &&
          (!recovery ||
            recovery.podId !== podId ||
            recovery.taskId !== member.taskId ||
            !recovery.binding.approvalRewrite)
        )
          throw new TaskRetryBlockedError('Exact rewrite repair target is unavailable');
        const repairTarget =
          recovery && targetRepair ? rewriteRepairRetryBinding(recovery, targetRepair) : undefined;

        const existing = db
          .prepare(`${authorizationSelect} WHERE a.request_key = ?`)
          .get(requestKey) as Record<string, unknown> | undefined;
        if (existing) {
          const recorded = authorization(existing);
          if (
            (expectedFailureId !== undefined && recorded.failureId !== expectedFailureId) ||
            recorded.podId !== podId ||
            recorded.stage !== stage ||
            recorded.targetBindingHash !== targetBindingHash ||
            JSON.stringify(recorded.rewriteRepair) !== JSON.stringify(repairTarget) ||
            recorded.reason !== reason ||
            JSON.stringify(recorded.actor) !== JSON.stringify(actor)
          )
            throw new AutopodError(
              'Retry request key already records a different authorization',
              'CONFLICT',
              409,
            );
          return recorded;
        }
        if (
          recovery &&
          (!recovery.prepared ||
            recovery.activated ||
            recovery.blocked ||
            recovery.checked ||
            recovery.generation !== member.generation)
        )
          throw new TaskRetryBlockedError(
            'Authorize the exact committed repair after preparation and before selection',
          );
        const failure = latest(member.taskId);
        if (expectedFailureId !== undefined && failure?.id !== expectedFailureId)
          throw new TaskRetryBlockedError(
            'The displayed failure has changed; refresh before authorizing.',
            'TASK_RETRY_FAILURE_STALE',
          );
        if (stage === 'worker' && workerRetryFailure(db, failure?.id ?? null) === null)
          throw new TaskRetryBlockedError(
            'A recorded worker authentication or transient provider failure is required for this authorization',
          );
        if (!failure?.ended_at || (failure.outcome === 'pass' && stage !== 'codex_interruption'))
          throw new TaskRetryBlockedError(
            `A settled ${label} attempt requiring another admission is required before authorizing one retry`,
          );
        const id = randomUUID();
        db.prepare(
          `INSERT INTO task_retry_authorizations(id,request_key,task_id,pod_id,stage,failure_id,actor,reason,created_at,target_binding_hash,rewrite_repair) VALUES (?,?,?,?,'${stage}',?,?,?,?,?,?)`,
        ).run(
          id,
          requestKey,
          member.taskId,
          podId,
          failure.id,
          JSON.stringify(actor),
          reason,
          new Date().toISOString(),
          targetBindingHash ?? null,
          repairTarget ? JSON.stringify(repairTarget) : null,
        );
        return authorization(
          db.prepare(`${authorizationSelect} WHERE a.id = ?`).get(id) as Record<string, unknown>,
        );
      },
    ),
  };
}
