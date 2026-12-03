import type { RuntimeInventoryResource } from '@autopod/shared';
import type Database from 'better-sqlite3';

export interface RuntimeClaim {
  id: string | null;
  podId: string | null;
  kind: RuntimeInventoryResource['podClaims'][number]['kind'];
  scoped: number;
  bound: number;
  unsettled: number;
}

export const runtimeClaimLimit = 1024;

/** Project only resource identity and claim provenance. Lifecycle labels and cleanup receipts are independent. */
export function readRuntimeClaims(db: Database.Database, scope: string): RuntimeClaim[] {
  return db
    .prepare(
      `SELECT container_id AS id, id AS podId,
          CASE history_archived WHEN 1 THEN 'archived' ELSE 'current' END AS kind,
          0 AS scoped, 1 AS bound, 0 AS unsettled
        FROM retained_pods WHERE execution_target='sandbox' AND container_id IS NOT NULL
      UNION ALL
        SELECT sandbox_id, pod_id, 'historical', 1, 0, 0 FROM sandbox_compute_cost
        WHERE resource_key=json_array(@scope, sandbox_id)
      UNION ALL
        SELECT sandbox_id, pod_id, 'historical', 1, 0, ended_at IS NULL
        FROM sandbox_wakeup_intents WHERE resource_key=json_array(@scope, sandbox_id)
      UNION ALL
        SELECT s.value, e.pod_id, 'disposal', 1, 1, 0
        FROM operator_disposal_events e, json_each(e.evidence, '$.sandboxIds') s
        WHERE e.kind='azure-selection-v1' AND json_extract(e.evidence, '$.scope')=@scope
      UNION ALL
        SELECT json_extract(d.binding, '$.containerId'), d.pod_id, 'historical', 1, 1,
          NOT EXISTS (SELECT 1 FROM validation_dispatch_outcomes o WHERE o.dispatch_id=d.id)
            AND NOT EXISTS (SELECT 1 FROM validation_dispatch_results r WHERE r.dispatch_id=d.id)
        FROM validation_dispatches d
        WHERE json_extract(d.binding, '$.executionTarget')='sandbox'
          AND json_extract(d.binding, '$.resourceScope')=@scope
      UNION ALL
        SELECT json_extract(binding, '$.resource.containerId'), pod_id, 'historical', 0, 1,
          ended_at IS NULL
        FROM retained_task_agent_runs
        WHERE json_extract(binding, '$.resource.executionTarget')='sandbox'
      UNION ALL
        SELECT sandbox_id, pod_id, 'historical', 0, 1, phase='creating'
        FROM managed_sandbox_allocations
      LIMIT @limit`,
    )
    .all({ scope, limit: runtimeClaimLimit + 1 }) as RuntimeClaim[];
}
