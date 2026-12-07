import { createHash } from 'node:crypto';
import { AutopodError, type OperatorDisposalObserver } from '@autopod/shared';
import type Database from 'better-sqlite3';

export type VerificationOperation = 'docker-execution' | 'azure-execution' | 'azure-subject';
type Selection = {
  operation: VerificationOperation;
  scope: string;
  resourceIds: string[];
  bindingHash: string;
};
export type VerificationAuthority = {
  podId: string;
  key: string;
  sequence: number;
  kind: 'verification-requested-v1' | 'azure-selection-v1';
};
type Human = Extract<OperatorDisposalObserver, { type: 'human' }>;
const stale = (): never => {
  throw new AutopodError(
    'Disposal verification no longer matches the admitted observation.',
    'DISPOSAL_CLEANUP_PENDING',
    409,
  );
};

export function verificationSelection(
  operation: VerificationOperation,
  scope: string,
  resourceIds: string[],
  binding: unknown,
): Selection {
  return {
    operation,
    scope,
    resourceIds,
    bindingHash: createHash('sha256').update(JSON.stringify(binding)).digest('hex'),
  };
}

/** A verification request authorizes reads only. An ordinary refusal ends that attempt;
 * only an interruption leaves it open. Modern Azure confirmations already authorize a
 * subsequent absence check, even across a lost DELETE reply. Never restart that DELETE.
 */
export function createDisposalVerificationJournal(
  db: Database.Database,
  event: (id: string, key: string, kind: string, evidence: unknown) => number,
) {
  const eligible = `FROM operator_disposal_events e
    JOIN operator_disposal_intents i ON i.pod_id=e.pod_id AND i.request_key=e.request_key
    JOIN pods p ON p.id=i.pod_id AND p.lifecycle_generation=i.generation
    JOIN task_executions t ON t.pod_id=i.pod_id AND t.task_id=i.task_id
    WHERE e.kind IN ('verification-requested-v1','azure-selection-v1')
    AND NOT EXISTS (SELECT 1 FROM operator_disposal_intents newer WHERE newer.pod_id=i.pod_id AND newer.rowid>i.rowid)
    AND NOT EXISTS (SELECT 1 FROM operator_disposal_events done WHERE done.pod_id=e.pod_id AND done.request_key=e.request_key AND done.sequence>e.sequence
      AND done.kind IN ('verification-requested-v1','verification-finished:'||e.sequence,'complete','docker-execution-closed','sandbox-execution-closed','azure-sandbox-deletion-verified'))`;
  return {
    highWater(): number {
      return (
        db
          .prepare('SELECT coalesce(max(sequence),0) AS seq FROM operator_disposal_events')
          .get() as { seq: number }
      ).seq;
    },
    page(after: number, through: number): VerificationAuthority[] {
      return db
        .prepare(
          `SELECT e.pod_id AS podId,e.request_key AS key,e.sequence,e.kind ${eligible} AND e.sequence>? AND e.sequence<=? ORDER BY e.sequence LIMIT 16`,
        )
        .all(after, through) as VerificationAuthority[];
    },
    begin(id: string, key: string, selection: Selection, requestedBy: Human) {
      return event(id, key, 'verification-requested-v1', { ...selection, requestedBy });
    },
    finish(id: string, key: string, sequence: number) {
      event(id, key, `verification-finished:${sequence}`, {});
    },
    assertCurrent(a: VerificationAuthority, selection?: Selection) {
      const row = db
        .prepare(
          `SELECT e.evidence ${eligible} AND e.sequence=? AND e.pod_id=? AND e.request_key=? AND e.kind=?`,
        )
        .get(a.sequence, a.podId, a.key, a.kind) as { evidence: string } | undefined;
      if (!row) return stale();
      if (a.kind === 'azure-selection-v1') {
        if (selection) stale();
        return;
      }
      if (!selection) return stale();
      const e = JSON.parse(row.evidence);
      if (
        e.requestedBy?.type !== 'human' ||
        typeof e.requestedBy.userId !== 'string' ||
        !e.requestedBy.userId.trim() ||
        e.operation !== selection.operation ||
        e.scope !== selection.scope ||
        e.bindingHash !== selection.bindingHash ||
        JSON.stringify(e.resourceIds) !== JSON.stringify(selection.resourceIds)
      )
        stale();
    },
  };
}

export type VerificationJournal = ReturnType<typeof createDisposalVerificationJournal>;

/** Bracket the provider reads with a durable identity and use the same selection when
 * committing the evidence. No new operator decision is minted on recovery. */
export function beginVerification(
  journal: VerificationJournal,
  id: string,
  key: string,
  actor: Human | VerificationAuthority,
  selection: Selection,
) {
  const recovery = 'sequence' in actor;
  if (recovery) journal.assertCurrent(actor, selection);
  const sequence = recovery ? actor.sequence : journal.begin(id, key, selection, actor);

  const observedBy: OperatorDisposalObserver = recovery
    ? { type: 'daemon-recovery', authoritySequence: sequence }
    : actor;
  return {
    observedBy,
    guard: () => {
      if (recovery) journal.assertCurrent(actor, selection);
    },
    finish: () => journal.finish(id, key, sequence),
  };
}
