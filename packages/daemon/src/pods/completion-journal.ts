import {
  AutopodError,
  type ImplementationHoldReceipt,
  type ImplementationHoldSelection,
  type OperatorActor,
  type Pod,
  type QuestionActivity,
} from '@autopod/shared';
import type Database from 'better-sqlite3';
import { hasUnansweredDecision } from './decision-admission.js';
import {
  assertHoldOwner,
  decodeHold,
  hasImplementationHold,
  holdTargetChanged,
  implementationContractDigest,
  implementationHoldBlocked,
  validateHold,
} from './implementation-hold.js';
import type { PartialResearchCapture, PartialResearchRecord } from './partial-research-report.js';

type Finalization = NonNullable<Pod['finalization']>;
export interface CompletionJournal {
  get(podId: string, generation: number): Finalization | null;
  getForDisplay?(podId: string, generation: number): Finalization | null;
  begin(pod: Pod): void;
  settle(pod: Pod, result?: string): Finalization;
  mark(pod: Pod, phase: Finalization['phase'], sourcePreserved?: boolean): void;
  recordPartialResearch(pod: Pod, cycle: number, capture: PartialResearchCapture): void;
  getPartialResearch(
    podId: string,
    generation: number,
    cycle: number,
  ): PartialResearchRecord | null;
  recoveryContext(pod: Pod): string;
  replyWatermark(podId: string): number;
  recordReply(
    pod: Pod,
    message: string,
    actor: OperatorActor,
    hold?: ImplementationHoldSelection,
  ): void;
  hasImplementationHold(podId: string): boolean;
  implementationHolds(podId: string): ImplementationHoldReceipt[] | undefined;
  replayHold(
    pod: Pod,
    message: string,
    actor: OperatorActor,
    hold: ImplementationHoldSelection,
  ): boolean;
  observeQuestionActivity(pod: Pod, cycle: number, eventAt: string): void;
  questionActivity(pod: Pod): QuestionActivity | undefined;
}

/** SQLite journal, deliberately independent of ephemeral MCP waiters and runtime promises. */
export function createCompletionJournal(db: Database.Database): CompletionJournal {
  function get(podId: string, generation: number, display = false): Finalization | null {
    const entry =
      (db
        .prepare(`SELECT generation, cycle, phase, agent_settled_at AS agentSettledAt,
      ${display ? 'substr(result, 1, 500)' : 'result'} AS result,
      ${display ? 'length(result) > 500 AS resultTruncated,' : ''}
      pending_decision_id AS pendingDecisionId, source_preserved_at AS sourcePreservedAt
      FROM pod_finalizations WHERE pod_id = ? AND generation = ? ORDER BY cycle DESC LIMIT 1`)
        .get(podId, generation) as Finalization | undefined) ?? null;
    return display && entry ? { ...entry, resultTruncated: Boolean(entry.resultTruncated) } : entry;
  }
  function current(pod: Pod): boolean {
    const row = db
      .prepare('SELECT lifecycle_generation AS generation FROM pods WHERE id = ?')
      .get(pod.id) as { generation: number } | undefined;
    return row?.generation === pod.lifecycleGeneration;
  }
  function readHeldRows(podId: string) {
    return db
      .prepare(`SELECT decision_id AS decisionId, generation, implementation_hold AS implementationHold,
      actor, response, responded_at AS respondedAt FROM retained_completion_decisions
      WHERE pod_id = ? AND implementation_hold IS NOT NULL ORDER BY responded_at, decision_id`)
      .all(podId) as Array<{
      decisionId: string;
      generation: number;
      implementationHold: string;
      actor: string;
      response: string;
      respondedAt: string;
    }>;
  }
  const begin = db.transaction((pod: Pod, initialSettlement = false) => {
    if (!current(pod)) return;
    if (!initialSettlement && hasImplementationHold(db, pod.id)) throw implementationHoldBlocked();
    const previous = get(pod.id, pod.lifecycleGeneration);
    if (!(initialSettlement && !previous) && hasUnansweredDecision(db, pod.id))
      throw new AutopodError(
        'An unanswered human decision must be resolved before starting another worker.',
        'HUMAN_DECISION_PENDING',
        409,
      );
    db.prepare(`INSERT INTO pod_finalizations (pod_id, generation, cycle, phase, updated_at)
      VALUES (?, ?, ?, 'running', ?)`).run(
      pod.id,
      pod.lifecycleGeneration,
      (previous?.cycle ?? 0) + 1,
      new Date().toISOString(),
    );
  });
  return {
    getForDisplay: (podId, generation) => get(podId, generation, true),
    get,
    begin: (pod) => begin(pod),
    hasImplementationHold: (podId) => hasImplementationHold(db, podId),
    implementationHolds(podId) {
      const receipts: ImplementationHoldReceipt[] = [];
      for (const row of readHeldRows(podId)) {
        const hold = decodeHold(row);
        if (!hold || hold.decisionId !== row.decisionId || hold.generation !== row.generation)
          return undefined;
        receipts.push(hold);
      }
      return receipts.length ? receipts : undefined;
    },
    replayHold(pod, message, actor, hold) {
      assertHoldOwner(pod, actor);
      const row = readHeldRows(pod.id).find(
        (candidate) => candidate.decisionId === hold.decisionId,
      );
      if (!row) return false;
      const saved = decodeHold(row);
      if (
        row.response !== message ||
        !saved ||
        saved.actor.type !== 'human' ||
        actor.type !== 'human' ||
        saved.actor.userId !== actor.userId ||
        saved.version !== hold.version ||
        saved.generation !== hold.generation ||
        saved.contractDigest !== hold.contractDigest ||
        JSON.stringify(saved.factIds) !== JSON.stringify([...hold.factIds].sort())
      )
        throw holdTargetChanged();
      return true;
    },
    observeQuestionActivity(pod, cycle, eventAt) {
      const question = pod.pendingEscalation;
      if (
        !current(pod) ||
        pod.status !== 'awaiting_input' ||
        question?.type !== 'ask_human' ||
        !(Date.parse(eventAt) > Date.parse(question.timestamp))
      )
        return;
      const timestamp = new Date(Date.parse(eventAt)).toISOString();
      db.prepare(`UPDATE pod_finalizations SET observed_question_id = ?, question_activity_at = ?
        WHERE pod_id = ? AND generation = ? AND cycle = ? AND agent_settled_at IS NULL
          AND (observed_question_id IS NOT ? OR question_activity_at < ?)
          AND cycle = (SELECT MAX(cycle) FROM pod_finalizations WHERE pod_id = ? AND generation = ?)`).run(
        question.id,
        timestamp,
        pod.id,
        pod.lifecycleGeneration,
        cycle,
        question.id,
        timestamp,
        pod.id,
        pod.lifecycleGeneration,
      );
    },
    questionActivity(pod) {
      const question = pod.pendingEscalation;
      if (pod.status !== 'awaiting_input' || question?.type !== 'ask_human') return undefined;
      const result = db
        .prepare(`SELECT pending_decision_id AS pendingId, agent_settled_at AS agentSettledAt,
        source_preserved_at AS sourcePreservedAt, observed_question_id AS observedId, question_activity_at AS activityAt
        FROM pod_finalizations WHERE pod_id = ? AND generation = ? ORDER BY cycle DESC LIMIT 1`)
        .get(pod.id, pod.lifecycleGeneration) as Record<string, string | null> | undefined;
      if (result?.pendingId === question.id && result.agentSettledAt)
        return {
          decisionId: question.id,
          agentSettledAt: result.agentSettledAt,
          ...(result.sourcePreservedAt ? { sourcePreservedAt: result.sourcePreservedAt } : {}),
        };
      return {
        decisionId: question.id,
        ...(result?.observedId === question.id && result.activityAt && !result.agentSettledAt
          ? { workerActivityAt: result.activityAt }
          : {}),
      };
    },
    replyWatermark(podId) {
      return (
        db
          .prepare(
            'SELECT COALESCE(MAX(event_watermark), 0) AS watermark FROM completion_decisions WHERE pod_id = ?',
          )
          .get(podId) as { watermark: number }
      ).watermark;
    },
    recordPartialResearch(pod, cycle, capture) {
      const entry = get(pod.id, pod.lifecycleGeneration);
      if (
        !current(pod) ||
        !entry?.agentSettledAt ||
        !entry.sourcePreservedAt ||
        entry.cycle !== cycle
      )
        return;
      db.prepare(`INSERT INTO pod_partial_research_reports
        (pod_id, generation, cycle, captured_at, content, sha256, unavailable_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (pod_id, generation, cycle) DO NOTHING`).run(
        pod.id,
        pod.lifecycleGeneration,
        cycle,
        new Date().toISOString(),
        capture.content ?? null,
        capture.sha256 ?? null,
        capture.unavailableReason ?? null,
      );
    },
    getPartialResearch(podId, generation, cycle) {
      return (
        (db
          .prepare(`SELECT captured_at AS capturedAt, content, sha256,
        unavailable_reason AS unavailableReason FROM pod_partial_research_reports
        WHERE pod_id = ? AND generation = ? AND cycle = ?`)
          .get(podId, generation, cycle) as PartialResearchRecord | undefined) ?? null
      );
    },
    recoveryContext(pod) {
      const size = db
        .prepare(`SELECT COUNT(*) AS count,
        COALESCE(SUM(length(CAST(response AS BLOB)) + COALESCE(length(CAST(question AS BLOB)), 0)), 0) AS bytes
        FROM completion_decisions WHERE pod_id = ?`)
        .get(pod.id) as { count: number; bytes: number };
      if (!size.count) return '';
      if (size.count > 64 || size.bytes > 65_536)
        throw new AutopodError(
          'Saved decision context exceeds the safe continuation bound. Reconcile the decision history before starting a worker; no reply was discarded.',
          'DECISION_CONTEXT_RECONCILIATION_REQUIRED',
          409,
        );
      const decisions = db
        .prepare(`SELECT decision_id AS decisionId, generation, question,
        response, responded_at AS respondedAt FROM completion_decisions WHERE pod_id = ? ORDER BY rowid`)
        .all(pod.id);
      const context = [
        '\n\nRECORDED OPERATOR DECISIONS (durable history):',
        'Preserve these answers and their decision IDs. Replaying this history is not a new request to repeat completed actions or expand approval. Check preserved work before continuing.',
        JSON.stringify(decisions),
      ].join('\n');
      if (Buffer.byteLength(context, 'utf8') > 65_536)
        throw new AutopodError(
          'Saved decision context exceeds the safe continuation bound. Reconcile the decision history before starting a worker; no reply was discarded.',
          'DECISION_CONTEXT_RECONCILIATION_REQUIRED',
          409,
        );
      return context;
    },
    settle: db.transaction((pod: Pod, result?: string): Finalization => {
      if (!current(pod)) throw new Error('Stale lifecycle cannot record settlement');
      let entry = get(pod.id, pod.lifecycleGeneration);
      if (!entry) {
        begin(pod, true);
        entry = get(pod.id, pod.lifecycleGeneration);
      }
      if (!entry) throw new Error('Missing completion journal');
      if (entry.agentSettledAt) return entry;
      const now = new Date().toISOString();
      const waiting = pod.status === 'awaiting_input' || pod.pendingEscalation !== null;
      db.prepare(`UPDATE pod_finalizations SET phase = ?, agent_settled_at = ?, result = ?,
        pending_decision_id = ?, updated_at = ? WHERE pod_id = ? AND generation = ? AND cycle = ?`).run(
        waiting ? 'awaiting_human' : 'ready',
        now,
        result ?? null,
        pod.pendingEscalation?.id ?? null,
        now,
        pod.id,
        pod.lifecycleGeneration,
        entry.cycle,
      );
      return get(pod.id, pod.lifecycleGeneration) as Finalization;
    }),
    mark(pod, phase, sourcePreserved = false) {
      if (!current(pod)) return;
      const entry = get(pod.id, pod.lifecycleGeneration);
      if (!entry) return;
      // Only a recorded human response may clear an outstanding decision.
      if (entry.pendingDecisionId && phase !== 'awaiting_human' && phase !== 'preserving') return;
      const now = new Date().toISOString();
      db.prepare(`UPDATE pod_finalizations SET phase = ?, source_preserved_at = COALESCE(?, source_preserved_at),
        updated_at = ? WHERE pod_id = ? AND generation = ? AND cycle = ?`).run(
        phase,
        sourcePreserved ? now : null,
        now,
        pod.id,
        pod.lifecycleGeneration,
        entry.cycle,
      );
    },
    recordReply: db.transaction(
      (pod: Pod, message: string, actor: OperatorActor, hold?: ImplementationHoldSelection) => {
        if (!current(pod)) throw new Error('Stale lifecycle cannot resolve a decision');
        if (hold) {
          assertHoldOwner(pod, actor);
          validateHold(pod, hold);
          const owner = db
            .prepare(`SELECT user_id AS ownerId, contract FROM pods WHERE id = ? AND status = 'awaiting_input'
              AND lifecycle_generation = ? AND json_extract(pending_escalation, '$.id') = ?
              AND json_extract(pending_escalation, '$.type') = 'ask_human'`)
            .get(pod.id, hold.generation, hold.decisionId) as
            | { ownerId: string; contract: string | null }
            | undefined;
          if (
            !owner?.contract ||
            owner.ownerId !== pod.userId ||
            implementationContractDigest(JSON.parse(owner.contract)) !== hold.contractDigest
          )
            throw holdTargetChanged();
        }
        const decision = pod.pendingEscalation;
        if (!decision) return;
        const existing = db
          .prepare('SELECT response FROM completion_decisions WHERE pod_id = ? AND decision_id = ?')
          .get(pod.id, decision.id) as { response: string } | undefined;
        if (existing && existing.response !== message)
          throw new Error('Decision already has a different durable response');
        // An idempotent duplicate preserves the first responder and response time.
        if (existing) {
          if (hold) throw holdTargetChanged();
          return;
        }
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO completion_decisions (pod_id, decision_id, response, actor, responded_at, generation, question, implementation_hold, event_watermark)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(id), 0) FROM events WHERE pod_id = ?))`,
        ).run(
          pod.id,
          decision.id,
          message,
          JSON.stringify(actor),
          now,
          pod.lifecycleGeneration,
          JSON.stringify(decision.payload),
          hold ? JSON.stringify({ ...hold, factIds: [...hold.factIds].sort() }) : null,
          pod.id,
        );
        // Runtime escalation events can lack an MCP row; the independent decision receipt is still durable.
        db.prepare(
          'UPDATE escalations SET response = ?, resolved_at = ? WHERE id = ? AND pod_id = ?',
        ).run(
          JSON.stringify({
            respondedBy: actor.type === 'human' ? 'human' : 'ai',
            actor,
            response: message,
            respondedAt: now,
          }),
          now,
          decision.id,
          pod.id,
        );
        db.prepare(`UPDATE pod_finalizations SET phase = 'ready', pending_decision_id = NULL, updated_at = ?
        WHERE pod_id = ? AND generation = ? AND pending_decision_id = ?`).run(
          now,
          pod.id,
          pod.lifecycleGeneration,
          decision.id,
        );
      },
    ),
  };
}
