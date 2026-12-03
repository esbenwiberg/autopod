import type { Pod } from '@autopod/shared';
import type Database from 'better-sqlite3';

export function createInteractivePreparationStore(db: Database.Database) {
  return {
    claim(id: string, container: string) {
      return (
        db
          .prepare(
            "INSERT INTO interactive_workspace_preparation(pod_id,container_id,status) VALUES(?,?,'preparing') ON CONFLICT DO NOTHING",
          )
          .run(id, container).changes === 1
      );
    },
    finish(id: string, container: string, error: string | null) {
      if (
        db
          .prepare(
            "UPDATE interactive_workspace_preparation SET status=?,detail=? WHERE pod_id=? AND container_id=? AND status='preparing'",
          )
          .run(error ? 'failed' : 'passed', error, id, container).changes !== 1
      )
        throw new Error('Workspace preparation claim is no longer current.');
    },
    previewBlock(pod: Pick<Pod, 'id' | 'containerId'>): string | null {
      if (!pod.containerId) return null;
      const row = db
        .prepare(
          'SELECT status,detail FROM interactive_workspace_preparation WHERE pod_id=? AND container_id=?',
        )
        .get(pod.id, pod.containerId) as { status: string; detail: string | null } | undefined;
      if (!row || row.status === 'passed') return null;
      return (
        row.detail ??
        'Workspace preparation has not completed. Inspect the workspace; preview will not retry the command.'
      );
    },
  };
}
