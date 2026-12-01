import type Database from 'better-sqlite3';
import type { WorkspaceCheckpointResult } from '../worktrees/sandbox-workspace-checkpoint.js';
import type { CapturedSavedCheckpoint } from './saved-checkpoint-capture.js';
import type {
  CheckpointRecord,
  CheckpointRecordStore,
  WorkspaceFingerprint,
} from './workspace-checkpoint-controller.js';

function hydrate(row: Record<string, unknown>): CheckpointRecord {
  return {
    podId: row.pod_id as string,
    capturedAt: row.created_at as string,
    sequence: row.sequence as number,
    fingerprint: JSON.parse(row.fingerprint as string) as WorkspaceFingerprint,
    result: JSON.parse(row.result as string) as WorkspaceCheckpointResult,
    verifiedAt: row.verified_at as string | null,
    attempts: row.attempts as number,
    error: row.error
      ? (JSON.parse(row.error as string) as WorkspaceCheckpointResult['error'])
      : undefined,
  };
}
export function createWorkspaceCheckpointRepository(db: Database.Database): CheckpointRecordStore {
  const insert = `INSERT INTO workspace_checkpoints
      (pod_id, sequence, fingerprint, result, verified_at, attempts, error) VALUES
      (@podId,@sequence,@fingerprint,@result,@verifiedAt,@attempts,@error)`;
  const params = (record: CheckpointRecord) => ({
    ...record,
    fingerprint: JSON.stringify(record.fingerprint),
    result: JSON.stringify(record.result),
    error: record.error ? JSON.stringify(record.error) : null,
  });
  const saveNewCapture = db.transaction(
    (record: CheckpointRecord, captured: CapturedSavedCheckpoint) => {
      if (!captured.isCurrent()) return false;
      const { evidence } = captured;
      if (
        !record.verifiedAt ||
        record.error ||
        evidence.podId !== record.podId ||
        evidence.sequence !== record.sequence ||
        evidence.sequence !== record.result.sequence ||
        evidence.head !== record.result.snapshotCommit ||
        evidence.tree !== record.result.snapshotTree ||
        evidence.ref !== record.result.quarantineRef ||
        evidence.objectStore !== record.result.objectStore
      )
        throw new Error('Saved checkpoint capture does not match the new verified projection');
      // INSERT (never UPSERT) ensures neither an old projection nor a previously
      // committed receipt can be retrospectively promoted to this producer path.
      db.prepare(insert).run(params(record));
      db.prepare('INSERT INTO saved_checkpoint_captures VALUES (?,?,?)').run(
        record.podId,
        record.sequence,
        JSON.stringify({ ...evidence, recordedAt: record.verifiedAt }),
      );
      return true;
    },
  );
  return {
    async list(podId) {
      return (
        db
          .prepare('SELECT * FROM workspace_checkpoints WHERE pod_id=? ORDER BY sequence DESC')
          .all(podId) as Record<string, unknown>[]
      ).map(hydrate);
    },
    async save(record, captured) {
      if (captured && saveNewCapture.immediate(record, captured)) return;
      db.prepare(`${insert}
      ON CONFLICT(pod_id,sequence) DO UPDATE SET fingerprint=excluded.fingerprint,
      result=excluded.result,verified_at=excluded.verified_at,attempts=excluded.attempts,error=excluded.error`).run(
        params(record),
      );
    },
    async latest(podId) {
      const row = db
        .prepare(
          'SELECT * FROM workspace_checkpoints WHERE pod_id = ? ORDER BY sequence DESC LIMIT 1',
        )
        .get(podId) as Record<string, unknown> | undefined;
      return row ? hydrate(row) : null;
    },
    async latestVerified(podId) {
      const row = db
        .prepare(
          'SELECT * FROM workspace_checkpoints WHERE pod_id = ? AND verified_at IS NOT NULL ORDER BY sequence DESC LIMIT 1',
        )
        .get(podId) as Record<string, unknown> | undefined;
      return row ? hydrate(row) : null;
    },
    async incomplete() {
      return (
        db
          .prepare(
            'SELECT * FROM workspace_checkpoints WHERE verified_at IS NULL ORDER BY created_at',
          )
          .all() as Record<string, unknown>[]
      ).map(hydrate);
    },
  };
}
