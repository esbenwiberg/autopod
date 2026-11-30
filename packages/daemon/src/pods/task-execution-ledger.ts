import { randomUUID } from 'node:crypto';
import {
  AutopodError,
  budgetCountedTaskTokens,
  type CodexFinalProofRefusal,
  cacheWeightedTokens,
  describeTaskBudgetUsage,
  type ExecutionTarget,
  type Pod,
  type TaskExecutionSummary,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import type { CodexSandboxStartBoundary } from '../containers/codex-sandbox-start-refusal.js';
import { codexFinalProofHeld, readCodexFinalProofHold } from './codex-final-proof-hold.js';
import { readComposableUsage } from './composable-usage.js';
import { COST_PHASE_COLUMNS } from './cost-pod-projection.js';
import {
  appendCostEvidence,
  emptyCostEvidence,
  isAgentCostPhase,
  isHarnessCostPhase,
  reconcilePodCosts,
} from './cost-reconciliation.js';
import { hasUnansweredDecision } from './decision-admission.js';
import { createDeletionOwnership } from './deletion-ownership.js';
import { ensureMergeIdentityProjection } from './merge-identity-projection.js';
import { readProviderUsage } from './provider-usage-projection.js';
import { createRecoveryForkRepository } from './recovery-fork-repository.js';
import { createRetainedCheckpointRepository } from './retained-checkpoint-repository.js';
import { assertSourceAvailable, assertSourceDeliveryAllowed } from './source-custody-guards.js';
import { createTerminationReconciliationRepository } from './termination-reconciliation-repository.js';
import { createValidationExecutionLedger } from './validation-execution-ledger.js';

export interface ExecutionBinding {
  runtime: string;
  model: string;
  providerAccountId: string | null;
  /** Supplied by the dispatch owner, never reconstructed from a later pod snapshot. */
  resource?: { containerId: string | null; executionTarget: ExecutionTarget };
}
/** Valid stored cache-read count of one phase bucket; anything else discounts nothing. */
function cacheReads(bucket: unknown): number {
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) return 0;
  const value = (bucket as { cachedInputTokens?: unknown }).cachedInputTokens;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Agent-phase cache reads, bounded by the authoritative agent input they attribute. */
function agentCacheReads(phases: unknown, agentInputTokens: unknown): number {
  if (!phases || typeof phases !== 'object' || Array.isArray(phases)) return 0;
  if (typeof agentInputTokens !== 'number' || !Number.isFinite(agentInputTokens)) return 0;
  let reads = 0;
  for (const [name, value] of Object.entries(phases))
    if (isAgentCostPhase(name)) reads += cacheReads(value);
  return Math.min(reads, Math.max(0, agentInputTokens));
}

function isContainerReference(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 1024 &&
    Array.from(value).every((char) => {
      const code = char.charCodeAt(0);
      return code >= 32 && (code < 127 || code > 159);
    })
  );
}

export interface TaskExecutionLedger
  extends ReturnType<typeof createTerminationReconciliationRepository> {
  register(podId: string, executionParentPodId?: string): void;
  raiseBudget(
    podId: string,
    tokenBudget: number | null,
    expectedBudget: number | null,
    actorId: string,
  ): TaskExecutionSummary;
  snapshot(podId: string): TaskExecutionSummary;
  /** Unsettled durable evidence; not proof that a provider process is still alive. */
  hasActiveRun(podId: string): boolean;
  /** Worker runs recorded for this pod alone (not the whole logical task). */
  podRunCount?(podId: string): number;
  /**
   * Historical run/attempt exposure of this pod alone, excluding exact non-dispatch
   * receipts. Pod-scoped on purpose: it decides whether this pod row's own counters
   * can become complete. Linked pods (PR fixes, repairs) keep their own rows, and
   * `snapshot()` still blocks the whole task on any member's incomplete usage.
   */
  hasPriorAgentUsageExposure?(podId: string): boolean;
  recordCodexSandboxNonDispatch?(
    pod: Pod,
    providerOrdinal: number,
    boundary: CodexSandboxStartBoundary,
  ): boolean;
  hasCodexSandboxNonDispatch?(pod: Pod): boolean;
  hasCodexSandboxPredecessorNonDispatch?(pod: Pod): boolean;
  /** Positive settlement evidence for this exact lifecycle, cycle and recorded resource. */
  hasSettledRun?(
    pod: Pick<Pod, 'id' | 'lifecycleGeneration' | 'containerId' | 'executionTarget'>,
    cycle: number,
    failureCategory?: string,
  ): boolean;
  /** Most recent worker run recorded for this pod lifecycle, settled or not. */
  latestRun?(
    podId: string,
    generation: number,
  ): {
    cycle: number;
    outcome: 'completed' | 'failed' | 'paused' | 'stopped' | null;
    failureCategory: string | null;
    endedAt: string | null;
  } | null;
  /** Prevent application deletion from erasing unresolved ownership anywhere in this task. */
  assertCanDelete(podId: string): void;
  /** Across this logical task, including retained failed runs in linked pods. */
  hasUnverifiedTermination(podId: string): boolean;
  beginRun(podId: string, generation: number, cycle: number, binding: ExecutionBinding): string;
  codexFinalProofHold?(
    podId: string,
    generation: number,
  ): ReturnType<typeof readCodexFinalProofHold>;
  recordCodexFinalProofRefusal?(runId: string, reason: CodexFinalProofRefusal): void;
  /** Record failed execution evidence without releasing its unresolved process claim. */
  retainUnverifiedRun(id: string): void;
  reconcileNativeGoalRun(id: string): void;
  finishRun(
    id: string,
    outcome: 'completed' | 'failed' | 'paused' | 'stopped',
    category: string | null,
  ): void;
}
/** Shared synchronous admission check, including before a route acknowledges detached Rework. */
export function assertTaskExecutionTerminationVerified(
  ledger: TaskExecutionLedger | undefined,
  podId: string,
): void {
  if (ledger?.hasUnverifiedTermination(podId))
    throw new AutopodError(
      'A worker in this logical task has unverified process termination. Retain its source and resources; use ap reconcile-termination <pod-id> to inspect recorded ownership before Resume, Rework, validation or delivery.',
      'TASK_EXECUTION_TERMINATION_UNVERIFIED',
      409,
    );
}

/**
 * Names the latest settled provider attempt of a pod whose agent telemetry is
 * incomplete, so the owner can see which attempt blocks admission (#646).
 */
function describeIncompleteAttempt(db: Database.Database, podId: string): string {
  const attempt = db
    .prepare(`SELECT ordinal, runtime, model, outcome FROM retained_provider_attempts
      WHERE pod_id = ? AND ended_at IS NOT NULL ORDER BY ordinal DESC LIMIT 1`)
    .get(podId) as
    | { ordinal: number; runtime: string; model: string; outcome: string | null }
    | undefined;
  if (!attempt) return `pod ${podId}`;
  return `pod ${podId} provider attempt #${attempt.ordinal} (${attempt.runtime}/${attempt.model}, ${attempt.outcome ?? 'unsettled'})`;
}

/** Owner acceptances of unmeasured usage; absent before the receipt migration. */
function readUnmeasuredUsageAcceptances(
  db: Database.Database,
  podId: string,
): Array<{ ordinal: number }> {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'unmeasured_usage_acceptances'",
      )
      .get()
  )
    return [];
  return db
    .prepare(`SELECT provider_attempt_ordinal AS ordinal FROM unmeasured_usage_acceptances
      WHERE pod_id = ? ORDER BY provider_attempt_ordinal`)
    .all(podId) as Array<{ ordinal: number }>;
}

interface Membership {
  taskId: string;
  executionId: string;
  rootPodId: string;
}

export function createTaskExecutionLedger(db: Database.Database): TaskExecutionLedger {
  ensureMergeIdentityProjection(db);
  const membership = (podId: string): Membership | undefined =>
    db
      .prepare(`
    SELECT e.task_id AS taskId, e.execution_id AS executionId, t.root_pod_id AS rootPodId
    FROM retained_task_executions e JOIN logical_tasks t ON t.id = e.task_id WHERE e.pod_id = ?
  `)
      .get(podId) as Membership | undefined;
  const register = db.transaction((podId: string, executionParentPodId?: string) => {
    // An insertion-only server capability, independent of PR feedback/delivery lineage.
    // Membership is immutable: even a same-task override cannot rewrite an existing edge.
    if (executionParentPodId !== undefined && membership(podId))
      throw new AutopodError('Task membership already exists', 'TASK_IDENTITY_CONFLICT', 409);
    if (executionParentPodId === podId)
      throw new AutopodError('A task cannot parent itself', 'TASK_IDENTITY_CONFLICT', 409);
    const seen = new Set<string>();
    const assign = (id: string): Membership => {
      const existing = membership(id);
      if (existing) return existing;
      if (seen.has(id))
        throw new AutopodError(
          'Cyclic task lineage requires reconciliation',
          'TASK_IDENTITY_UNAVAILABLE',
          409,
        );
      seen.add(id);
      const pod = db
        .prepare('SELECT linked_pod_id AS parent, created_at AS createdAt FROM pods WHERE id = ?')
        .get(id) as { parent: string | null; createdAt: string } | undefined;
      if (!pod)
        throw new AutopodError(
          'Missing task ancestor requires reconciliation',
          'TASK_IDENTITY_UNAVAILABLE',
          409,
        );
      const parent = id === podId ? (executionParentPodId ?? pod.parent) : pod.parent;
      // Recovery parents may have been retained by history. Never fabricate a new root.
      const parentMember = parent ? membership(parent) : undefined;
      if (id === podId && executionParentPodId && !parentMember)
        throw new AutopodError(
          'Retained execution parent unavailable',
          'TASK_IDENTITY_UNAVAILABLE',
          409,
        );
      const taskId = parent ? (parentMember ?? assign(parent)).taskId : `task:${randomUUID()}`;
      if (!parent)
        db.prepare('INSERT INTO logical_tasks (id, root_pod_id, created_at) VALUES (?, ?, ?)').run(
          taskId,
          id,
          pod.createdAt,
        );
      db.prepare(
        'INSERT INTO task_executions (pod_id, execution_id, task_id, parent_pod_id, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(id, `execution:${randomUUID()}`, taskId, parent, pod.createdAt);
      return membership(id) as Membership;
    };
    assign(podId);
  });
  function hasPriorAgentUsageExposure(
    podId: string,
    archived = false,
    except?: { runId: string; ordinal: number },
  ): boolean {
    // Restore/conversion rehearsal can read a schema predating these receipts.
    const receipts = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_sandbox_non_dispatch'",
      )
      .get();
    return Boolean(
      db
        .prepare(`SELECT 1 WHERE EXISTS (
      SELECT 1 FROM retained_task_agent_runs r WHERE r.pod_id=? AND r.id IS NOT ?
      ${receipts ? `AND NOT EXISTS(SELECT 1 FROM codex_sandbox_non_dispatch n WHERE n.run_id=r.id)` : ''}
    ) OR EXISTS (
      SELECT 1 FROM retained_provider_attempts a WHERE a.pod_id=? AND a.ordinal IS NOT ?
      AND (a.ended_at IS NOT NULL OR ?)
      ${
        receipts
          ? `AND NOT EXISTS(SELECT 1 FROM codex_sandbox_non_dispatch n
        WHERE n.pod_id=a.pod_id AND n.provider_ordinal=a.ordinal)`
          : ''
      }
    )`)
        .get(podId, except?.runId ?? null, podId, except?.ordinal ?? null, archived ? 1 : 0),
    );
  }
  function snapshot(podId: string): TaskExecutionSummary {
    const identity = membership(podId);
    if (!identity)
      throw new AutopodError(
        'Task identity is unavailable; reconcile legacy lineage before execution',
        'TASK_IDENTITY_UNAVAILABLE',
        409,
      );
    const diagnostics: string[] = [];
    let recordedInputTokens = 0;
    let recordedOutputTokens = 0;
    let recordedUnclassifiedTokens = 0;
    // Cache-read subset of recordedInputTokens. Phase attribution is the only stored
    // split; it can only discount budget-counted usage, never add to it.
    let recordedCachedInputTokens = 0;
    let recordedCostUsd = 0;
    const costEvidence = emptyCostEvidence();
    let incompleteSpending = false;
    // Pods/attempts whose agent telemetry blocks admission, named in the block reason.
    const incompleteAgentTelemetry = new Set<string>();
    const nameIncompleteAgentTelemetry = (podId: string): void => {
      incompleteSpending = true;
      incompleteAgentTelemetry.add(describeIncompleteAttempt(db, podId));
    };
    // Conversion/restore rehearsal reads the old schema before applying additive migrations.
    const launchColumn = db
      .prepare("SELECT 1 FROM pragma_table_info('retained_pods') WHERE name='launch_config_digest'")
      .get()
      ? 'p.launch_config_digest'
      : 'NULL AS launch_config_digest';
    const rows = db
      .prepare(`SELECT p.id, p.input_tokens, p.output_tokens, p.cost_usd, ${launchColumn},
      ${COST_PHASE_COLUMNS}, p.token_telemetry_accuracy, p.history_archived FROM retained_task_executions e JOIN retained_pods p ON p.id = e.pod_id
      WHERE e.task_id = ?`)
      .all(identity.taskId) as Array<{
      id: string;
      launch_config_digest: string | null;
      input_tokens: number;
      output_tokens: number;
      cost_usd: number;
      phase_token_usage: string | null;
      phase_token_usage_oversized: number | null;
      token_telemetry_accuracy: string;
      history_archived: number;
    }>;
    const number = (value: unknown, id: string): number => {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
      diagnostics.push(`${id}: telemetry value unavailable`);
      incompleteSpending = true;
      return 0;
    };
    for (const row of rows) {
      const composable = row.launch_config_digest ? readComposableUsage(db, row.id) : null;
      if (composable) {
        recordedInputTokens += number(composable.reviewerInputTokens, row.id);
        recordedOutputTokens += number(composable.reviewerOutputTokens, row.id);
        recordedUnclassifiedTokens += number(composable.goalTokens, row.id);
        if (composable.reviewerPending || composable.goalUncertain) {
          incompleteSpending = true;
          diagnostics.push(
            `${row.id}: native Goal or isolated reviewer usage requires reconciliation`,
          );
        }
        if (composable.reviewerUnknownAccepted > 0)
          diagnostics.push(
            `${row.id}: ${composable.reviewerUnknownAccepted} isolated reviewer run(s) accepted with unknown usage`,
          );
      }
      const attempts = readProviderUsage(db, row.id, true);
      // The corrected append-only provider ledger is authoritative when present.
      // The pod row is a legacy fallback, never an additional bucket of provider spend.
      const agent =
        attempts.count > 0
          ? attempts
          : {
              inputTokens: row.input_tokens,
              outputTokens: row.output_tokens,
              costUsd: row.cost_usd,
            };
      // An open provider segment can precede dispatch. Existing runs and
      // settled segments are ambiguous unless positively proven not dispatched.
      const priorWork =
        hasPriorAgentUsageExposure(row.id, row.history_archived === 1) ||
        row.input_tokens > 0 ||
        row.output_tokens > 0 ||
        row.cost_usd > 0 ||
        (agent.inputTokens ?? 0) > 0 ||
        (agent.outputTokens ?? 0) > 0 ||
        (agent.costUsd ?? 0) > 0;
      recordedInputTokens += number(agent.inputTokens, row.id);
      recordedOutputTokens += number(agent.outputTokens, row.id);
      // Parse once for cost reconciliation; keep independent token admission diagnostics below.
      let rawPhases: unknown = null;
      try {
        rawPhases = row.phase_token_usage ? JSON.parse(row.phase_token_usage) : null;
      } catch {
        /* reported below */
      }
      recordedCachedInputTokens += agentCacheReads(rawPhases, agent.inputTokens);
      const cost = reconcilePodCosts(
        {
          id: row.id,
          inputTokens: row.input_tokens,
          outputTokens: row.output_tokens,
          costUsd: row.cost_usd,
          phaseTokenUsage: rawPhases,
          recordDiagnostics: row.phase_token_usage_oversized
            ? [{ field: 'phase_token_usage', code: 'size_limit' }]
            : [],
        },
        attempts,
      );
      recordedCostUsd += cost.total;
      appendCostEvidence(costEvidence, cost.evidence);
      if (
        attempts.count > 0 &&
        (attempts.inputTokens !== row.input_tokens ||
          attempts.outputTokens !== row.output_tokens ||
          Math.abs((attempts.costUsd ?? 0) - row.cost_usd) > 1e-9)
      )
        diagnostics.push(
          `${row.id}: provider ledger differs from legacy pod totals; corrected ledger used`,
        );
      if (
        row.token_telemetry_accuracy !== 'complete' &&
        row.token_telemetry_accuracy !== 'repaired' &&
        !composable?.goalObserved
      ) {
        if (!priorWork && (attempts.settledCount ?? 0) > 0) {
          diagnostics.push(`${row.id}: prior Codex non-dispatch proven; no agent usage measured`);
        } else {
          diagnostics.push(`${row.id}: agent telemetry incomplete`);
          if (priorWork) nameIncompleteAgentTelemetry(row.id);
        }
      }
      for (const accepted of readUnmeasuredUsageAcceptances(db, row.id))
        diagnostics.push(
          `${row.id}: provider attempt #${accepted.ordinal} usage accepted as unmeasured by pod owner`,
        );
      // New configuration records all reviewer calls in their own durable ledger. Phase totals
      // are UI attribution of those same calls, and must not be added a second time.
      if (composable) continue;
      if (row.phase_token_usage_oversized) {
        diagnostics.push(
          `${row.id}: phase telemetry exceeds the 64 KiB read limit; stored source preserved`,
        );
        incompleteSpending = true;
      }
      if (!row.phase_token_usage) {
        diagnostics.push(`${row.id}: phase telemetry unavailable`);
        if (priorWork) nameIncompleteAgentTelemetry(row.id);
        continue;
      }
      try {
        const phases: unknown = rawPhases;
        if (!phases || typeof phases !== 'object' || Array.isArray(phases))
          throw new Error('Invalid phases');
        for (const [name, value] of Object.entries(phases)) {
          // Agent phase buckets attribute the pod total; summing them again double counts it.
          if (isAgentCostPhase(name)) continue;
          if (!isHarnessCostPhase(name)) {
            diagnostics.push(`${row.id}: unrecognized phase telemetry excluded`);
            incompleteSpending = true;
            continue;
          }
          if (!value || typeof value !== 'object' || Array.isArray(value)) {
            diagnostics.push(`${row.id}: phase telemetry unreadable`);
            incompleteSpending = true;
            continue;
          }
          const phase = value as Record<string, unknown>;
          const phaseInput = number(phase.inputTokens, row.id);
          recordedInputTokens += phaseInput;
          recordedOutputTokens += number(phase.outputTokens, row.id);
          recordedCachedInputTokens += Math.min(cacheReads(phase), phaseInput);
        }
      } catch {
        diagnostics.push(`${row.id}: phase telemetry unreadable`);
        incompleteSpending = true;
      }
    }
    const archivedCount = rows.filter((row) => row.history_archived === 1).length;
    if (archivedCount > 0)
      diagnostics.push(
        `${archivedCount} deleted pod ${archivedCount === 1 ? 'record retains' : 'records retain'} task accounting and execution evidence.`,
      );
    const counts = db
      .prepare(`SELECT COUNT(*) AS agentRunCount,
      COALESCE(SUM(outcome = 'failed'), 0) AS failedRunCount,
      COALESCE(SUM(outcome = 'failed' AND failure_category IN ('transient','provider_unavailable')), 0) AS transientFailureCount
      FROM retained_task_agent_runs r JOIN retained_task_executions e ON e.pod_id = r.pod_id WHERE e.task_id = ?`)
      .get(identity.taskId) as Pick<
      TaskExecutionSummary,
      'agentRunCount' | 'failedRunCount' | 'transientFailureCount'
    >;
    const unsettledCount = (
      db
        .prepare(`SELECT COUNT(*) AS count FROM retained_task_agent_runs r
      JOIN retained_task_executions e ON e.pod_id = r.pod_id WHERE e.task_id = ? AND r.ended_at IS NULL`)
        .get(identity.taskId) as { count: number }
    ).count;
    if (unsettledCount > 0) {
      diagnostics.push(
        `${unsettledCount} unsettled worker ${unsettledCount === 1 ? 'run blocks' : 'runs block'} another task run; live execution state unverified.`,
      );
      // Read one bounded retained record. Current pod resource fields cannot establish
      // ownership of an older execution after replacement or restart.
      const oldest = db
        .prepare(`SELECT CASE WHEN length(CAST(r.binding AS BLOB)) <= 16384 THEN r.binding END AS binding
        FROM retained_task_agent_runs r JOIN retained_task_executions e ON e.pod_id = r.pod_id
        WHERE e.task_id = ? AND r.ended_at IS NULL ORDER BY r.started_at, r.id LIMIT 1`)
        .get(identity.taskId) as { binding: string | null };
      let resource: ExecutionBinding['resource'];
      try {
        const parsed = oldest.binding ? JSON.parse(oldest.binding) : null;
        if (
          parsed?.version === 2 &&
          ['local', 'sandbox'].includes(parsed.resource?.executionTarget) &&
          isContainerReference(parsed.resource?.containerId)
        ) {
          resource = parsed.resource;
        }
      } catch {
        /* Retain malformed source; diagnostics cannot claim ownership. */
      }
      diagnostics.push(
        resource
          ? `Oldest unsettled run recorded ${resource.executionTarget} container ${resource.containerId}; this reference does not prove process termination or a unique remote instance.`
          : 'Oldest unsettled run resource ownership unavailable; current pod resource is not historical evidence.',
      );
    }
    const count = (table: 'provider_attempts' | 'validations'): number =>
      (
        db
          .prepare(`SELECT COUNT(*) AS n FROM retained_${table} r
      JOIN retained_task_executions e ON e.pod_id = r.pod_id WHERE e.task_id = ?`)
          .get(identity.taskId) as { n: number }
      ).n;
    // Aggregate scalar receipt metadata only. Large/malformed legacy result
    // bodies are not parsed, and repeated observations never inflate receipts.
    const delivery = db
      .prepare(`WITH deliveries AS (
        SELECT r.id AS receiptId, COALESCE(
          (SELECT o.disposition FROM delivery_observations o WHERE o.receipt_id = r.id
            ORDER BY o.sequence DESC LIMIT 1), r.disposition) AS disposition
        FROM delivery_intents i LEFT JOIN delivery_receipts r ON r.intent_id = i.id
        WHERE i.task_id = ?
      ) SELECT COUNT(*) AS intentCount, COUNT(receiptId) AS receiptCount,
        COALESCE(SUM(receiptId IS NULL), 0) AS unresolvedCount,
        COALESCE(SUM(disposition = 'open'), 0) AS openCount,
        COALESCE(SUM(disposition = 'merged'), 0) AS mergedCount,
        COALESCE(SUM(disposition = 'closed'), 0) AS closedCount,
        COALESCE(SUM(receiptId IS NOT NULL AND
          (disposition IS NULL OR disposition NOT IN ('open','merged','closed'))), 0) AS unavailableCount
      FROM deliveries`)
      .get(identity.taskId) as {
      intentCount: number;
      receiptCount: number;
      unresolvedCount: number;
      openCount: number;
      mergedCount: number;
      closedCount: number;
      unavailableCount: number;
    };
    // Scalar-only aggregation: count each canonical PR once across linked executions.
    // A source-bound observation proves disposition, never who caused it.
    const mergeProjection = db
      .prepare(`WITH resources AS (
      SELECT i.pr_identity AS pr, MAX(
        EXISTS (SELECT 1 FROM merge_observations o WHERE o.intent_id = i.id AND o.disposition = 'merged')
        OR EXISTS (SELECT 1 FROM merge_disposition_observations o WHERE o.intent_id = i.id)
        OR EXISTS (SELECT 1 FROM merge_external_observations o WHERE o.intent_id = i.id)
      ) AS merged,
      (SELECT o.disposition FROM merge_status_observations o JOIN canonical_merge_intents observed ON observed.id = o.intent_id
        WHERE observed.pr_identity = i.pr_identity AND observed.task_id = i.task_id ORDER BY o.sequence DESC LIMIT 1) AS lastStatus
      FROM canonical_merge_intents i WHERE i.task_id = ? GROUP BY i.pr_identity
    ) SELECT EXISTS (SELECT 1 FROM canonical_merge_intents WHERE pr_identity IS NULL) AS identityUnavailable,
      COUNT(*) AS prCount, COALESCE(SUM(merged), 0) AS mergedPrCount,
      COALESCE(SUM(NOT merged AND lastStatus = 'closed'), 0) AS closedPrCount,
      COALESCE(SUM(NOT merged AND COALESCE(lastStatus, 'open') != 'closed'), 0) AS unresolvedPrCount,
      COALESCE(SUM(merged AND NOT EXISTS (
        SELECT 1 FROM merge_attempts a JOIN canonical_merge_intents i ON i.id = a.intent_id WHERE i.pr_identity = resources.pr
      )), 0) AS mergedWithoutRecordedRequestCount,
      (SELECT COUNT(*) FROM merge_attempts a JOIN canonical_merge_intents i ON i.id = a.intent_id WHERE i.task_id = ?) AS requestCount
      FROM resources`)
      .get(identity.taskId, identity.taskId) as Pick<
      NonNullable<TaskExecutionSummary['merge']>,
      | 'prCount'
      | 'mergedPrCount'
      | 'closedPrCount'
      | 'unresolvedPrCount'
      | 'mergedWithoutRecordedRequestCount'
      | 'requestCount'
    > & { identityUnavailable: number };
    const { identityUnavailable: mergeIdentityUnavailable, ...merge } = mergeProjection;
    if (mergeIdentityUnavailable)
      diagnostics.push('Merge identity unavailable; reconcile retained journal records');
    const original = db
      .prepare('SELECT token_budget AS budget FROM retained_pods WHERE id = ?')
      .get(identity.rootPodId) as { budget: number | null } | undefined;
    const changed = db
      .prepare(
        'SELECT token_budget AS budget FROM task_budget_changes WHERE task_id=? ORDER BY sequence DESC LIMIT 1',
      )
      .get(identity.taskId) as { budget: number | null } | undefined;
    const root = changed ?? original;
    if (!root) diagnostics.push('Task budget source unavailable');
    const recordedTotalTokens =
      recordedInputTokens + recordedOutputTokens + recordedUnclassifiedTokens;
    recordedCachedInputTokens = Math.min(recordedCachedInputTokens, recordedInputTokens);
    const budgetCountedTokens = cacheWeightedTokens(recordedTotalTokens, recordedCachedInputTokens);
    const budgetCheck: NonNullable<TaskExecutionSummary['budgetCheck']> = !root
      ? { status: 'unavailable', reason: 'Task budget source unavailable.' }
      : root.budget === null || root.budget <= 0
        ? { status: 'unlimited', reason: 'No task token limit configured.' }
        : budgetCountedTokens >= root.budget
          ? {
              status: 'exhausted',
              reason: 'Recorded task tokens have reached the configured limit.',
            }
          : incompleteSpending
            ? {
                status: 'unavailable',
                reason: `Task token accounting incomplete${
                  incompleteAgentTelemetry.size > 0
                    ? ` for ${[...incompleteAgentTelemetry].join('; ')}`
                    : ''
                }; reconcile prior execution and phase telemetry before starting more budgeted work.`,
              }
            : {
                status: 'below_recorded_limit',
                reason:
                  'Recorded usage is below the task limit. Future provider spending is not reserved.',
              };
    // Infrastructure billing is a separate missing measurement, never a fabricated zero.
    return {
      ...identity,
      ...counts,
      podCount: rows.length,
      tokenBudget: root?.budget ?? null,
      budgetCheck,
      providerAttemptCount: count('provider_attempts'),
      validationExecutionCount: count('validations'),
      delivery: {
        intentCount: delivery.intentCount,
        receiptCount: delivery.receiptCount,
        unresolvedCount: delivery.unresolvedCount,
        scope: 'durable-receipts-only',
        disposition: {
          openCount: delivery.openCount,
          mergedCount: delivery.mergedCount,
          closedCount: delivery.closedCount,
          unavailableCount: delivery.unavailableCount,
          basis: 'last-recorded',
          liveVerified: false,
        },
      },
      ...(mergeIdentityUnavailable
        ? {}
        : {
            merge: {
              ...merge,
              scope: 'source-bound-journal-only' as const,
              basis: 'last-recorded' as const,
              liveVerified: false as const,
            },
          }),
      recordedInputTokens,
      recordedOutputTokens,
      recordedUnclassifiedTokens,
      recordedTotalTokens,
      recordedCachedInputTokens,
      budgetCountedTokens,
      recordedCostUsd,
      costEvidence,
      infrastructureCostUsd: null,
      telemetry: 'partial',
      diagnostics: [
        ...new Set([
          ...diagnostics,
          'Infrastructure cost unavailable',
          'Historical agent runs before the task ledger are not reconstructed',
        ]),
      ],
    };
  }
  return {
    raiseBudget: db.transaction((podId, tokenBudget, expectedBudget, actorId) => {
      if (
        !actorId ||
        (tokenBudget !== null && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0))
      )
        throw new AutopodError('Choose a positive token limit or off', 'TASK_BUDGET_INVALID', 400);
      const current = snapshot(podId);
      if (current.tokenBudget !== expectedBudget)
        throw new AutopodError(
          'Task budget changed; refresh and try again',
          'TASK_BUDGET_CHANGED',
          409,
        );
      if (
        tokenBudget !== null &&
        (current.tokenBudget === null || tokenBudget < current.tokenBudget)
      )
        throw new AutopodError(
          'This control raises or removes a limit; choose limits when launching',
          'TASK_BUDGET_NOT_INCREASED',
          400,
        );
      if (tokenBudget !== current.tokenBudget)
        db.prepare(
          'INSERT INTO task_budget_changes(task_id,pod_id,previous_budget,token_budget,actor_id,created_at) VALUES(?,?,?,?,?,?)',
        ).run(
          current.taskId,
          podId,
          current.tokenBudget,
          tokenBudget,
          actorId,
          new Date().toISOString(),
        );
      return snapshot(podId);
    }),
    register,
    snapshot,
    podRunCount: (podId) =>
      (
        db.prepare('SELECT COUNT(*) AS count FROM task_agent_runs WHERE pod_id = ?').get(podId) as {
          count: number;
        }
      ).count,
    hasPriorAgentUsageExposure(podId) {
      // Unknown membership cannot prove an empty history; fail closed.
      if (!membership(podId)) return true;
      // A parent's completed runs are not missing telemetry in a fresh linked pod.
      // Counting them here left every PR-fix pod partial after a complete run,
      // which blocked independent review under a hard task limit.
      return hasPriorAgentUsageExposure(podId);
    },
    recordCodexSandboxNonDispatch: db.transaction((pod, providerOrdinal, boundary) => {
      if (pod.executionTarget !== 'sandbox' || !pod.containerId || !pod.finalization) return false;
      const run = db
        .prepare(`SELECT r.id FROM task_agent_runs r
        JOIN pods p ON p.id=r.pod_id AND p.lifecycle_generation=r.generation
        JOIN provider_attempts a ON a.pod_id=p.id AND a.ordinal=?
        WHERE r.pod_id=? AND r.generation=? AND r.cycle=? AND p.container_id=?
          AND p.execution_target='sandbox' AND p.codex_session_id IS NULL
          AND p.input_tokens=0 AND p.output_tokens=0 AND p.cost_usd=0
          AND r.ended_at IS NOT NULL AND r.outcome='failed' AND r.failure_category='transient'
          AND json_extract(r.binding,'$.runtime')='codex'
          AND json_extract(r.binding,'$.version')=2
          AND json_extract(r.binding,'$.resource.executionTarget')='sandbox'
          AND json_extract(r.binding,'$.resource.containerId')=p.container_id
          AND a.runtime='codex' AND a.ended_at IS NOT NULL AND a.outcome='failed'
          AND a.classification_category='transient' AND a.native_session_id IS NULL
          AND a.input_tokens=0 AND a.output_tokens=0 AND a.cost_usd=0`)
        .get(
          providerOrdinal,
          pod.id,
          pod.lifecycleGeneration,
          pod.finalization.cycle,
          pod.containerId,
        ) as { id: string } | undefined;
      if (
        !run ||
        hasPriorAgentUsageExposure(pod.id, true, { runId: run.id, ordinal: providerOrdinal })
      )
        return false;
      db.prepare(`INSERT INTO codex_sandbox_non_dispatch(run_id,pod_id,provider_ordinal,boundary)
        VALUES(?,?,?,?) ON CONFLICT (run_id) DO NOTHING`).run(
        run.id,
        pod.id,
        providerOrdinal,
        boundary,
      );
      return true;
    }),
    hasCodexSandboxNonDispatch(pod) {
      if (pod.executionTarget !== 'sandbox' || !pod.containerId || !pod.finalization) return false;
      return (
        Boolean(
          db
            .prepare(`SELECT 1 FROM codex_sandbox_non_dispatch n
        JOIN task_agent_runs r ON r.id=n.run_id AND r.pod_id=n.pod_id
        WHERE r.pod_id=? AND r.generation=? AND r.cycle=?
          AND json_extract(r.binding,'$.resource.containerId')=?`)
            .get(pod.id, pod.lifecycleGeneration, pod.finalization.cycle, pod.containerId),
        ) && !hasPriorAgentUsageExposure(pod.id)
      );
    },
    hasCodexSandboxPredecessorNonDispatch(pod) {
      if (pod.executionTarget !== 'sandbox' || pod.containerId !== null) return false;
      return (
        Boolean(
          db
            .prepare(`SELECT 1 FROM codex_sandbox_non_dispatch n
        JOIN task_agent_runs r ON r.id=n.run_id AND r.pod_id=n.pod_id
        WHERE r.pod_id=? AND r.generation=?`)
            .get(pod.id, pod.lifecycleGeneration - 1),
        ) && !hasPriorAgentUsageExposure(pod.id)
      );
    },
    hasActiveRun: (podId) =>
      Boolean(
        db
          .prepare('SELECT 1 FROM task_agent_runs WHERE pod_id = ? AND ended_at IS NULL LIMIT 1')
          .get(podId),
      ),
    hasSettledRun(pod, cycle, failureCategory) {
      if (!isContainerReference(pod.containerId)) return false;
      const run = db
        .prepare(`SELECT ended_at AS endedAt, failure_category AS failureCategory,
          CASE WHEN length(CAST(binding AS BLOB)) <= 16384 THEN binding END AS binding
          FROM task_agent_runs WHERE pod_id = ? AND generation = ? AND cycle = ?
          ORDER BY started_at DESC, id DESC LIMIT 1`)
        .get(pod.id, pod.lifecycleGeneration, cycle) as
        | { endedAt: string | null; failureCategory: string | null; binding: string | null }
        | undefined;
      if (
        !run?.endedAt ||
        !run.binding ||
        run.failureCategory === 'execution_termination_unverified' ||
        (failureCategory !== undefined && run.failureCategory !== failureCategory)
      )
        return false;
      try {
        const binding = JSON.parse(run.binding);
        return (
          binding?.version === 2 &&
          binding.resource?.containerId === pod.containerId &&
          binding.resource?.executionTarget === pod.executionTarget
        );
      } catch {
        return false;
      }
    },
    latestRun(podId, generation) {
      return (
        (db
          .prepare(`SELECT cycle, outcome, failure_category AS failureCategory, ended_at AS endedAt
          FROM task_agent_runs WHERE pod_id = ? AND generation = ?
          ORDER BY cycle DESC, started_at DESC, id DESC LIMIT 1`)
          .get(podId, generation) as
          | {
              cycle: number;
              outcome: 'completed' | 'failed' | 'paused' | 'stopped' | null;
              failureCategory: string | null;
              endedAt: string | null;
            }
          | undefined) ?? null
      );
    },
    assertCanDelete(podId) {
      const retained = db
        .prepare(`SELECT 1 FROM task_agent_runs r
        JOIN task_executions e ON e.pod_id = r.pod_id
        WHERE e.task_id = (SELECT task_id FROM task_executions WHERE pod_id = ?)
          AND r.ended_at IS NULL LIMIT 1`)
        .get(podId);
      if (retained)
        throw new AutopodError(
          'This logical task has an unsettled worker execution. Retain its source and resources; reconcile the execution before deleting a pod or its task evidence.',
          'TASK_EXECUTION_UNSETTLED',
          409,
        );
    },
    ...createTerminationReconciliationRepository(db),
    hasUnverifiedTermination: (podId) =>
      Boolean(
        db
          .prepare(`SELECT 1 FROM task_agent_runs r
      JOIN task_executions e ON e.pod_id = r.pod_id
      WHERE e.task_id = (SELECT task_id FROM task_executions WHERE pod_id = ?)
        AND r.ended_at IS NULL AND r.failure_category = 'execution_termination_unverified' LIMIT 1`)
          .get(podId),
      ),
    codexFinalProofHold: (podId, generation) => readCodexFinalProofHold(db, podId, generation),
    recordCodexFinalProofRefusal(id, reason) {
      const change = db
        .prepare(`INSERT INTO codex_final_proof_refusals(run_id,task_id,reason)
        SELECT r.id,e.task_id,? FROM task_agent_runs r JOIN task_executions e ON e.pod_id=r.pod_id
        WHERE r.id=? AND r.ended_at IS NULL AND json_extract(r.binding,'$.runtime')='codex'`)
        .run(reason, id);
      if (change.changes !== 1)
        throw new Error('Exact open Codex run required for final proof refusal');
    },
    beginRun: db.transaction((podId, generation, cycle, binding) => {
      if (
        db
          .prepare(`SELECT 1 FROM codex_final_proof_refusals f JOIN task_executions e
        ON e.task_id=f.task_id WHERE e.pod_id=? LIMIT 1`)
          .get(podId)
      )
        codexFinalProofHeld();
      const forks = createRecoveryForkRepository(db);
      const forkWorker = forks.assertWorkerAllowed(podId);
      const retained = createRetainedCheckpointRepository(db);
      const repairWorker = retained.assertWorkerAllowed(podId);
      assertSourceAvailable(db, podId, '');
      // Worker admission is not publication authority. Only an owned recovery
      // worker may start before independent post-repair checks exist.
      if (!repairWorker && !forkWorker) assertSourceDeliveryAllowed(db, podId);
      createDeletionOwnership(db).assertTaskAvailable(podId);
      createValidationExecutionLedger(db).assertTaskSettled(podId);
      const encoded = JSON.stringify({
        runtime: binding.runtime,
        model: binding.model,
        providerAccountId: binding.providerAccountId,
        ...(binding.resource && {
          version: 2,
          resource: {
            containerId: binding.resource.containerId,
            executionTarget: binding.resource.executionTarget,
          },
        }),
      });
      const current = db
        .prepare(`SELECT lifecycle_generation AS generation, container_id AS containerId,
          execution_target AS executionTarget FROM pods WHERE id = ?`)
        .get(podId) as
        | { generation: number; containerId: string | null; executionTarget: string }
        | undefined;
      if (!current || current.generation !== generation)
        throw new Error('Stale lifecycle cannot start a task run');
      if (
        binding.resource &&
        (binding.resource.containerId !== current.containerId ||
          binding.resource.executionTarget !== current.executionTarget ||
          !['local', 'sandbox'].includes(binding.resource.executionTarget) ||
          (binding.resource.containerId !== null &&
            !isContainerReference(binding.resource.containerId)))
      )
        throw new Error('Resource execution binding does not match the current lifecycle');
      if (hasUnansweredDecision(db, podId))
        throw new AutopodError(
          'An unanswered human decision must be resolved before starting another worker.',
          'HUMAN_DECISION_PENDING',
          409,
        );
      const prior = db
        .prepare(
          'SELECT id, binding, failure_category FROM task_agent_runs WHERE pod_id = ? AND generation = ? AND cycle = ?',
        )
        .get(podId, generation, cycle) as
        | { id: string; binding: string; failure_category: string | null }
        | undefined;
      if (prior) {
        if (prior.binding !== encoded)
          throw new Error('Execution binding cannot change for an existing run');
        if (prior.failure_category === 'execution_termination_unverified')
          throw new AutopodError(
            'Task execution termination remains unverified; reconcile retained resources before replay.',
            'TASK_AGENT_RUN_ACTIVE',
            409,
          );
        return prior.id;
      }
      const active = db
        .prepare(`SELECT r.pod_id AS podId
        FROM task_agent_runs r JOIN task_executions e ON e.pod_id = r.pod_id
        WHERE e.task_id = (SELECT task_id FROM task_executions WHERE pod_id = ?)
          AND r.ended_at IS NULL LIMIT 1`)
        .get(podId) as { podId: string } | undefined;
      if (active)
        throw new AutopodError(
          `A worker run is still active for this logical task (${active.podId}); wait for its observed settlement or reconcile the retained execution before starting another worker.`,
          'TASK_AGENT_RUN_ACTIVE',
          409,
        );
      const task = snapshot(podId);
      if (task.diagnostics.includes('Task budget source unavailable'))
        throw new AutopodError(
          'Task budget source unavailable; reconcile the missing root pod',
          'TASK_BUDGET_UNAVAILABLE',
          409,
        );
      if (
        task.tokenBudget !== null &&
        task.tokenBudget > 0 &&
        budgetCountedTaskTokens(task) >= task.tokenBudget
      )
        throw new AutopodError(
          `Task token budget exhausted across ${task.podCount} pods (${describeTaskBudgetUsage(task, task.tokenBudget)}); reconcile or extend the task budget before agent execution`,
          'TASK_BUDGET_EXHAUSTED',
          409,
        );
      if (task.budgetCheck?.status === 'unavailable')
        throw new AutopodError(task.budgetCheck.reason, 'TASK_BUDGET_UNAVAILABLE', 409);
      const id = randomUUID();
      db.prepare(
        'INSERT INTO task_agent_runs (id, pod_id, generation, cycle, binding, started_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(id, podId, generation, cycle, encoded, new Date().toISOString());
      forks.bindWorker(podId, id, generation, cycle, current.containerId);
      if (repairWorker)
        retained.recordRepairWorker(podId, id, generation, cycle, current.containerId);
      return id;
    }),
    retainUnverifiedRun: db.transaction((id) => {
      const prior = db.prepare('SELECT ended_at FROM task_agent_runs WHERE id = ?').get(id) as
        | { ended_at: string | null }
        | undefined;
      if (!prior) throw new Error('Unknown task run');
      if (prior.ended_at) throw new Error('Settled task run cannot be rewritten as unresolved');
      db.prepare(
        "UPDATE task_agent_runs SET outcome = 'failed', failure_category = 'execution_termination_unverified' WHERE id = ? AND ended_at IS NULL",
      ).run(id);
    }),
    reconcileNativeGoalRun: db.transaction((id) => {
      const proof = db
        .prepare(`SELECT g.state FROM pod_goals g JOIN task_agent_runs r
        ON r.id=g.attempt_id AND r.pod_id=g.pod_id AND r.generation=g.generation
        JOIN pods p ON p.id=g.pod_id AND p.lifecycle_generation=g.generation
        WHERE r.id=? AND r.ended_at IS NULL AND g.execution_stopped=1 AND g.control_intent IS NULL
        AND g.state IN ('paused','cancelled','achieved','blocked','budget-exhausted','failed')
        AND NOT EXISTS(SELECT 1 FROM pod_goal_processes x WHERE x.pod_id=g.pod_id AND x.attempt_id=r.id
          AND (x.stopped_at IS NULL OR x.configuration_digest IS NOT p.launch_config_digest
            OR x.account_id IS NOT p.provider_account_id_snapshot OR x.container_id IS NOT p.container_id))`)
        .get(id) as { state: string } | undefined;
      if (!proof)
        throw new AutopodError(
          'Native Goal recovery evidence is incomplete',
          'TASK_AGENT_RUN_ACTIVE',
          409,
        );
      db.prepare(
        `UPDATE task_agent_runs SET ended_at=?,outcome=?,failure_category='native_goal_recovered' WHERE id=? AND ended_at IS NULL`,
      ).run(
        new Date().toISOString(),
        proof.state === 'achieved'
          ? 'completed'
          : proof.state === 'cancelled'
            ? 'stopped'
            : 'paused',
        id,
      );
    }),
    finishRun: db.transaction((id, outcome, category) => {
      const prior = db
        .prepare('SELECT ended_at, outcome, failure_category FROM task_agent_runs WHERE id = ?')
        .get(id) as
        | { ended_at: string | null; outcome: string | null; failure_category: string | null }
        | undefined;
      if (!prior) throw new Error('Unknown task run');
      if (prior.failure_category === 'execution_termination_unverified')
        throw new AutopodError(
          'Task execution termination remains unverified; retained resource reconciliation is required before settlement.',
          'TASK_AGENT_RUN_ACTIVE',
          409,
        );
      if (prior.ended_at) {
        if (prior.outcome !== outcome || prior.failure_category !== category)
          throw new Error('Task run already settled differently');
        return;
      }
      db.prepare(
        'UPDATE task_agent_runs SET ended_at = ?, outcome = ?, failure_category = ? WHERE id = ?',
      ).run(new Date().toISOString(), outcome, category, id);
    }),
  };
}
