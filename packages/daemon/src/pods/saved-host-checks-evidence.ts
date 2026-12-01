import { AutopodError, type Pod, type ValidationResult } from '@autopod/shared';
import type Database from 'better-sqlite3';
import type { prepareSavedCheckpointCheckout } from '../worktrees/saved-checkpoint-checkout.js';
import {
  readSavedCheckpointCapture,
  type SavedCheckpointCapture,
} from './saved-checkpoint-capture.js';

export const SAVED_HOST_CHECKS_HOLD = 'SAVED_HOST_CHECKS_ONLY';
export const SAVED_HOST_CHECKS_MODE = 'saved-host-first-checks-v1';
export type SavedHostPrepared = Awaited<ReturnType<typeof prepareSavedCheckpointCheckout>>;
export type SavedHostOutcome =
  | { state: 'held'; code: string }
  | {
      state: 'checked';
      result: ValidationResult;
      source: { head: string; tree: string };
      allocationId: string;
    };

export function savedHostError(reason: string, code = 'SAVED_HOST_CHECKS_BLOCKED'): never {
  throw new AutopodError(reason, code, 409);
}

class RefusalInsertRejected extends Error {
  constructor(cause: unknown) {
    super('Supplemental saved-host refusal insert rejected', { cause });
  }
}

export function createSavedHostChecksEvidence(db: Database.Database) {
  function capture(pod: Pod, sequence: number) {
    const source = readSavedCheckpointCapture(db, pod.id, sequence);
    if (!source || source.version !== 1 || source.podId !== pod.id || source.sequence !== sequence)
      savedHostError(
        'Exact prospective saved source receipt missing; legacy checkpoint rows cannot qualify.',
      );
    return source;
  }
  function assertOriginal(pod: Pod, source: SavedCheckpointCapture) {
    if (
      pod.id !== source.podId ||
      pod.lifecycleGeneration !== source.generation ||
      pod.finalization?.generation !== source.generation ||
      pod.finalization.cycle !== source.cycle ||
      !pod.finalization.agentSettledAt ||
      pod.containerId !== source.allocationId ||
      pod.launchConfigDigest !== source.launchDigest ||
      pod.startCommitSha !== source.base ||
      pod.branch !== source.branch ||
      pod.executionTarget !== 'sandbox'
    )
      savedHostError(
        'Source receipt no longer matches the original execution.',
        'STALE_SAVED_HOST_CHECKS',
      );
    const exact = db
      .prepare(`SELECT 1 FROM task_executions e JOIN task_agent_runs r ON r.pod_id=e.pod_id
      WHERE e.pod_id=? AND e.task_id=? AND e.execution_id=? AND e.parent_pod_id IS NULL
        AND r.id=? AND r.generation=? AND r.cycle=? AND r.ended_at IS NOT NULL AND r.outcome='completed'
        AND r.failure_category IS NULL AND json_extract(r.binding,'$.version')=2
        AND json_extract(r.binding,'$.resource.executionTarget')='sandbox'
        AND json_extract(r.binding,'$.resource.containerId')=?`)
      .get(
        pod.id,
        source.taskId,
        source.executionId,
        source.runId,
        source.generation,
        source.cycle,
        source.allocationId,
      );
    if (!exact) savedHostError('Exact producing worker settlement is unavailable.');
    if (
      db
        .prepare(`SELECT 1 FROM retained_task_executions WHERE task_id=? AND pod_id<>?
      UNION ALL SELECT 1 FROM validation_dispatches WHERE task_id=?
      UNION ALL SELECT 1 FROM task_retry_attempts WHERE task_id=? AND stage='validation'
      UNION ALL SELECT 1 FROM task_retry_authorizations WHERE task_id=? AND stage='validation'
      UNION ALL SELECT 1 FROM retained_validations WHERE pod_id=?
      UNION ALL SELECT 1 FROM provider_attempts WHERE pod_id=? AND ended_at IS NULL
      UNION ALL SELECT 1 FROM task_retry_attempts WHERE pod_id=? AND ended_at IS NULL
      UNION ALL SELECT 1 FROM sandbox_wakeup_intents WHERE pod_id=? AND ended_at IS NULL
      UNION ALL SELECT 1 FROM pending_validation_overrides WHERE pod_id=?
      UNION ALL SELECT 1 FROM pods WHERE id<>? AND container_id=?
      LIMIT 1`)
        .get(
          source.taskId,
          pod.id,
          source.taskId,
          source.taskId,
          source.taskId,
          pod.id,
          pod.id,
          pod.id,
          pod.id,
          pod.id,
          pod.id,
          source.allocationId,
        )
    )
      savedHostError(
        'Prior admission, competing execution or unsettled ownership blocks first checks.',
      );
  }
  return {
    capture,
    assertOriginal,
    /** Record a typed pre-admission refusal at the actual validation boundary, never from display text. */
    recordRefusal(pod: Pod, code: string): 'recorded' | 'rejected' | undefined {
      if (
        code !== 'REVIEW_SOURCE_UNAVAILABLE' ||
        pod.executionTarget !== 'sandbox' ||
        pod.lifecycleGeneration !== 1 ||
        !pod.launchConfigDigest ||
        !pod.containerId ||
        !pod.finalization?.cycle ||
        pod.lastValidationResult
      )
        return;
      if (db.inTransaction)
        throw new Error('Supplemental refusal requires a settled ordinary park');
      const key = [pod.id, pod.lifecycleGeneration, pod.finalization.cycle] as const;
      const existing = db.prepare(
        'SELECT 1 FROM saved_host_check_refusals WHERE pod_id=? AND generation=? AND cycle=?',
      );
      try {
        return db
          .transaction(() => {
            const task = db
              .prepare(`SELECT t.task_id FROM task_executions t JOIN pods p ON p.id=t.pod_id
            WHERE p.id=? AND p.lifecycle_generation=? AND p.container_id=? AND p.launch_config_digest=?
              AND p.status='review_required' AND p.validation_attempts=0 AND p.last_validation_result IS NULL`)
              .get(pod.id, pod.lifecycleGeneration, pod.containerId, pod.launchConfigDigest) as
              | { task_id: string }
              | undefined;
            if (
              !task ||
              existing.get(...key) ||
              db
                .prepare(`SELECT 1 FROM validation_dispatches WHERE task_id=?
              UNION ALL SELECT 1 FROM task_retry_attempts WHERE task_id=? AND stage='validation' LIMIT 1`)
                .get(task.task_id, task.task_id)
            )
              return;
            const insert = db.prepare('INSERT INTO saved_host_check_refusals VALUES (?,?,?,?)');
            try {
              insert.run(
                ...key,
                JSON.stringify({
                  code,
                  allocationId: pod.containerId,
                  launchDigest: pod.launchConfigDigest,
                  recordedAt: new Date().toISOString(),
                }),
              );
            } catch (error) {
              // Never swallow schema, uniqueness, lock, I/O or transaction failures.
              if (
                !(
                  error instanceof Error &&
                  'code' in error &&
                  error.code === 'SQLITE_CONSTRAINT_TRIGGER'
                )
              )
                throw error;
              throw new RefusalInsertRejected(error);
            }
            return 'recorded' as const;
          })
          .immediate();
      } catch (error) {
        if (!(error instanceof RefusalInsertRejected) || db.inTransaction || existing.get(...key))
          throw error;
        return 'rejected';
      }
    },
    assertRefusal(source: SavedCheckpointCapture) {
      const row = db
        .prepare(`SELECT 1 FROM saved_host_check_refusals WHERE pod_id=? AND generation=? AND cycle=?
        AND json_extract(evidence,'$.code')='REVIEW_SOURCE_UNAVAILABLE'
        AND json_extract(evidence,'$.launchDigest')=? AND json_extract(evidence,'$.allocationId')=?
        AND json_extract(evidence,'$.recordedAt')>=?`)
        .get(
          source.podId,
          source.generation,
          source.cycle,
          source.launchDigest,
          source.allocationId,
          source.recordedAt,
        );
      if (!row) savedHostError('No exact prospective pre-admission source refusal is recorded.');
    },
    readEvent<T>(id: string, kind: 'prepared' | 'outcome'): T | null {
      const row = db
        .prepare('SELECT evidence FROM saved_host_check_events WHERE recovery_id=? AND kind=?')
        .get(id, kind) as { evidence: string } | undefined;
      return row ? (JSON.parse(row.evidence) as T) : null;
    },
    appendEvent(
      id: string,
      kind: 'prepared' | 'outcome',
      evidence: SavedHostPrepared | SavedHostOutcome,
    ) {
      db.prepare('INSERT INTO saved_host_check_events VALUES (?,?,?)').run(
        id,
        kind,
        JSON.stringify(evidence),
      );
    },
    assertExactOutcome(pod: Pod, result: ValidationResult, taskId: string, resourceScope: string) {
      if (
        !result.executionDispatchId ||
        !pod.containerId ||
        result.podId !== pod.id ||
        result.attempt !== 1
      )
        savedHostError('No exact first-check execution receipt exists.');
      const row = db
        .prepare(`SELECT 1 FROM validation_dispatches d
        JOIN validation_dispatch_results v ON v.dispatch_id=d.id
        JOIN task_retry_attempts a ON a.id=d.admission_id
        WHERE d.id=? AND d.pod_id=? AND d.task_id=? AND d.generation=?
          AND json_extract(d.binding,'$.containerId')=? AND json_extract(d.binding,'$.resourceScope')=?
          AND json_extract(d.binding,'$.worktreePath')=? AND v.result=?
          AND a.started_at IS NOT NULL AND a.ended_at IS NOT NULL
          AND (SELECT COUNT(*) FROM task_retry_attempts WHERE task_id=d.task_id AND stage='validation')=1`)
        .get(
          result.executionDispatchId,
          pod.id,
          taskId,
          pod.lifecycleGeneration,
          pod.containerId,
          resourceScope,
          pod.worktreePath,
          JSON.stringify(result),
        );
      if (!row)
        savedHostError(
          'Exact settled checks result is not recorded on the selected fresh resource.',
        );
    },
  };
}
