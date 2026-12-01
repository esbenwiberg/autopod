import type Database from 'better-sqlite3';
import type { Logger } from 'pino';

/** The daemon boot scan. Uncertain Goal ownership stays blocked even if another Goal recovers. */
export async function recoverInterruptedNativeGoals(
  db: Database.Database,
  recover: (podId: string) => Promise<unknown>,
  logger: Pick<Logger, 'warn'>,
) {
  const interrupted = db
    .prepare(`SELECT g.pod_id FROM pod_goals g WHERE g.execution_stopped=0 OR EXISTS(
      SELECT 1 FROM task_agent_runs r WHERE r.id=g.attempt_id AND r.pod_id=g.pod_id
      AND r.generation=g.generation AND r.ended_at IS NULL)`)
    .all() as { pod_id: string }[];
  for (const { pod_id: podId } of interrupted) {
    try {
      await recover(podId);
    } catch {
      logger.warn({ podId }, 'Native Goal recovery remains unconfirmed; continuation is blocked');
    }
  }
}
