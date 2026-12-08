import {
  AutopodError,
  type HandledElsewhereArchiveRequest,
  handledElsewhereArchiveRequestSchema,
  PodNotFoundError,
} from '@autopod/shared';
import type Database from 'better-sqlite3';

export interface FleetArchiveRepository {
  archivedAt(id: string): string | null;
  archive(id: string, actorId: string, reason: string): void;
  archiveRecoveredSandbox(id: string, recoveryId: string): void;
  archiveHandledElsewhere(
    id: string,
    actorId: string,
    request: HandledElsewhereArchiveRequest,
  ): void;
  restore(id: string): void;
}

/** Visibility is not termination, abandonment, source preservation, or deletion authority. */
export function createFleetArchiveRepository(db: Database.Database): FleetArchiveRepository {
  const archivedAt = db.prepare(
    'SELECT archived_at FROM pod_fleet_archives WHERE pod_id = ? AND restored_at IS NULL',
  );
  const requirePod = (id: string) => {
    const row = db
      .prepare(`SELECT status,lifecycle_generation AS generation,
      pause_reason AS pauseReason,agent_mode AS agentMode,output_target AS output
      FROM pods WHERE id = ?`)
      .get(id) as
      | {
          status: string;
          generation: number;
          pauseReason: string | null;
          agentMode: string | null;
          output: string | null;
        }
      | undefined;
    if (!row) throw new PodNotFoundError(id);
    return row;
  };
  const writeArchive =
    db.prepare(`INSERT INTO pod_fleet_archives (pod_id, archived_at, actor_id, reason)
    VALUES (?, ?, ?, ?) ON CONFLICT(pod_id) DO UPDATE SET
    archived_at=excluded.archived_at, actor_id=excluded.actor_id,
    reason=excluded.reason, restored_at=NULL WHERE pod_fleet_archives.restored_at IS NOT NULL`);
  return {
    archivedAt(id: string): string | null {
      return (archivedAt.get(id) as { archived_at: string } | undefined)?.archived_at ?? null;
    },
    archive: db.transaction((id: string, actorId: string, reason: string): void => {
      const pod = requirePod(id);
      if (!['review_required', 'failed', 'complete', 'killed'].includes(pod.status))
        throw new AutopodError(
          'Only review-required, failed, or terminal pods can leave the fleet. Archive does not stop execution or release resources.',
          'FLEET_ARCHIVE_INVALID_STATE',
          409,
        );
      const trimmed = reason.trim();
      if (!actorId.trim() || trimmed.length < 10 || trimmed.length > 4000)
        throw new AutopodError(
          'Archive requires a human actor and a 10–4000 character reason.',
          'INVALID_ARCHIVE_REASON',
          400,
        );
      // Repeated requests retain the original actor, reason and timestamp.
      writeArchive.run(id, new Date().toISOString(), actorId, trimmed);
    }),
    archiveRecoveredSandbox: db.transaction((id: string, recoveryId: string): void => {
      const verified = db
        .prepare(`SELECT r.user_id AS actorId, r.reason FROM pods p
        JOIN sandbox_recovery_requests r ON r.pod_id=p.id AND r.generation=p.lifecycle_generation
          AND r.sandbox_id=p.container_id AND r.action='abandon' AND r.completed_at IS NOT NULL
        JOIN operator_disposal_intents i ON i.pod_id=p.id AND i.generation=p.lifecycle_generation
          AND i.rowid=(SELECT max(latest.rowid) FROM operator_disposal_intents latest WHERE latest.pod_id=p.id)
          AND json_extract(i.request,'$.intent')='delete'
        JOIN operator_disposal_events e ON e.pod_id=p.id AND e.request_key=i.request_key
          AND e.kind='complete' AND json_extract(e.evidence,'$.state')='sandbox_deleted'
          AND json_extract(e.evidence,'$.recoveryId')=r.id
        JOIN operator_disposal_events c ON c.pod_id=p.id AND c.request_key=i.request_key
          AND c.kind='sandbox-execution-closed' AND json_extract(c.evidence,'$.proof')='azure-sandboxes-absent'
          AND json_array_length(c.evidence,'$.sandboxIds')=1 AND json_extract(c.evidence,'$.sandboxIds[0]')=r.sandbox_id
        WHERE p.id=? AND r.id=? AND p.execution_target='sandbox' AND p.agent_mode='interactive'`)
        .get(id, recoveryId) as { actorId: string; reason: string } | undefined;
      if (!verified)
        throw new AutopodError(
          'Exact Azure Recovery closure is not recorded.',
          'FLEET_ARCHIVE_INVALID_STATE',
          409,
        );
      writeArchive.run(id, new Date().toISOString(), verified.actorId, verified.reason);
    }),
    archiveHandledElsewhere: db.transaction(
      (id: string, actorId: string, input: HandledElsewhereArchiveRequest): void => {
        const request = handledElsewhereArchiveRequestSchema.parse(input);
        const pod = requirePod(id);
        if (!actorId.trim())
          throw new AutopodError('Authenticated human required', 'UNAUTHORIZED', 401);
        if (pod.generation !== request.expectedGeneration || pod.status !== request.expectedStatus)
          throw new AutopodError(
            'Refresh the exact generation and state before archival.',
            'STALE_FLEET_ARCHIVE',
            409,
          );
        if (
          pod.agentMode === 'interactive' ||
          !['pr', 'branch'].includes(pod.output ?? '') ||
          db.prepare('SELECT 1 FROM pod_goals WHERE pod_id=? LIMIT 1').get(id) ||
          (pod.status === 'paused' && pod.pauseReason !== 'manual')
        )
          throw new AutopodError(
            'Only ordinary code tasks and explicit manual pauses support this visibility disposition.',
            'FLEET_ARCHIVE_INVALID_STATE',
            409,
          );
        // This is an operator-supplied reference, not a provider-verified receipt.
        // In particular, no publication/usage/worker/custody record is changed.
        const reason = JSON.stringify({
          kind: 'handled-elsewhere-visibility-v1',
          generation: request.expectedGeneration,
          status: request.expectedStatus,
          reason: request.reason,
          reference: request.reference,
          acknowledgement: request.acknowledgement,
        });
        if (reason.length > 4000)
          throw new AutopodError(
            'Encoded archive disposition exceeds 4000 characters.',
            'INVALID_ARCHIVE_REASON',
            400,
          );
        writeArchive.run(id, new Date().toISOString(), actorId, reason);
      },
    ),
    restore: db.transaction((id: string): void => {
      requirePod(id);
      db.prepare(
        'UPDATE pod_fleet_archives SET restored_at = ? WHERE pod_id = ? AND restored_at IS NULL',
      ).run(new Date().toISOString(), id);
    }),
  };
}
