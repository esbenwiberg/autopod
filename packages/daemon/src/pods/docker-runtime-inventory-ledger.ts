import type Database from 'better-sqlite3';
import { type RuntimeClaim, runtimeClaimLimit } from './runtime-inventory-ledger.js';

/** Full native IDs and engine keys are evidence. Pod links and sidecar pointers alone lack scope. */
export function readDockerRuntimeClaims(db: Database.Database, engine: string): RuntimeClaim[] {
  return db
    .prepare(`
    WITH pointers(id,podId,kind,unsettled) AS (
      SELECT container_id,id,CASE history_archived WHEN 1 THEN 'archived' ELSE 'current' END,0
      FROM retained_pods WHERE execution_target='local' AND container_id IS NOT NULL
      UNION ALL
      SELECT s.value,p.id,'historical',0
      FROM retained_pods p,json_each(p.sidecar_container_ids) s WHERE p.execution_target='local'
      UNION ALL
      SELECT json_extract(binding,'$.resource.containerId'),pod_id,'historical',ended_at IS NULL
      FROM retained_task_agent_runs WHERE json_extract(binding,'$.resource.executionTarget')='local'
      UNION ALL
      SELECT r.container_id,r.pod_id,'historical',0 FROM retained_finalization_resources r
      JOIN retained_pods p ON p.id=r.pod_id WHERE p.execution_target='local'
      UNION ALL
      SELECT json_extract(e.evidence,'$.containerId'),r.pod_id,'historical',0
      FROM artifact_checks_recovery_events e JOIN artifact_checks_recoveries r ON r.id=e.recovery_id
      JOIN retained_pods p ON p.id=r.pod_id WHERE e.kind='allocated' AND p.execution_target='local'
      UNION ALL
      SELECT json_extract(f.evidence,'$.containerId'),r.pod_id,'historical',0
      FROM retained_coding_facts f JOIN retained_coding_continuations r ON r.recovery_id=f.recovery_id
      JOIN retained_pods p ON p.id=r.pod_id WHERE f.kind='candidate' AND p.execution_target='local'
    ), native(id,podId,kind,scoped,bound,unsettled) AS (
      SELECT json_extract(f.evidence,'$.id'),a.pod_id,'historical',1,f.kind='owned',
        NOT EXISTS (SELECT 1 FROM retained_allocation_facts o
          WHERE o.attempt_id=a.id AND o.kind<>'create-reply')
      FROM retained_allocation_attempts a JOIN retained_allocation_facts f ON a.id=f.attempt_id
      WHERE a.role='container' AND f.kind IN ('owned','create-reply')
        AND json_extract(f.evidence,'$.engineId')=@engine
      UNION ALL
      SELECT NULL,a.pod_id,'historical',0,0,
        NOT EXISTS (SELECT 1 FROM retained_allocation_facts o
          WHERE o.attempt_id=a.id AND o.kind<>'create-reply')
      FROM retained_allocation_attempts a
      WHERE a.role='container' AND NOT EXISTS (SELECT 1 FROM retained_allocation_facts f
        WHERE f.attempt_id=a.id AND f.kind IN ('owned','create-reply')
          AND json_type(f.evidence,'$.engineId')='text')
      UNION ALL
      SELECT container_id,pod_id,'historical',1,1,0 FROM retained_checkpoint_recoveries
      WHERE resource_key=json_array('docker',@engine,container_id)
      UNION ALL
      SELECT json_extract(binding,'$.containerId'),pod_id,'historical',1,1,completed_at IS NULL
      FROM source_adoptions WHERE json_extract(binding,'$.resourceKey')=
        json_array('docker',@engine,json_extract(binding,'$.containerId'))
      UNION ALL
      SELECT json_extract(binding,'$.containerId'),parent_pod_id,'historical',1,1,0
      FROM recovery_forks WHERE json_extract(binding,'$.resourceKey')=
        json_array('docker',@engine,json_extract(binding,'$.containerId'))
      UNION ALL
      SELECT json_extract(p.evidence,'$.containerId'),json_extract(a.evidence,'$.childPodId'),
        'historical',1,1,0
      FROM recovery_fork_facts p JOIN recovery_fork_facts a ON a.operation_id=p.operation_id
        AND a.kind='admitted'
      WHERE p.kind='probing' AND json_extract(p.evidence,'$.resourceKey')=
        json_array('docker',@engine,json_extract(p.evidence,'$.containerId'))
      UNION ALL
      SELECT json_extract(f.evidence,'$.containerId'),r.pod_id,'historical',1,1,0
      FROM retained_coding_facts f JOIN retained_coding_continuations r ON r.recovery_id=f.recovery_id
      WHERE f.kind='final_source' AND json_extract(f.evidence,'$.resourceKey')=
        json_array('docker',@engine,json_extract(f.evidence,'$.containerId'))
      UNION ALL
      SELECT json_extract(d.binding,'$.containerId'),d.pod_id,'historical',1,1,
        NOT EXISTS (SELECT 1 FROM validation_dispatch_outcomes o WHERE o.dispatch_id=d.id)
          AND NOT EXISTS (SELECT 1 FROM validation_dispatch_results r WHERE r.dispatch_id=d.id)
      FROM validation_dispatches d WHERE json_extract(d.binding,'$.executionTarget')='local'
        AND json_extract(d.binding,'$.resourceScope')=
          json_array('docker',@engine,json_extract(d.binding,'$.containerId'))
      UNION ALL
      SELECT a.value,r.pod_id,'historical',1,1,0
      FROM artifact_checks_recovery_events e JOIN artifact_checks_recoveries r ON r.id=e.recovery_id
      JOIN artifact_checks_recovery_events allocated ON allocated.recovery_id=r.id
        AND allocated.kind='allocated'
      JOIN json_each(allocated.evidence) a ON a.key='containerId'
      WHERE e.kind='qualified' AND json_extract(e.evidence,'$.resourceKey')=
        json_array('docker',@engine,a.value)
    )
    SELECT id,podId,kind,scoped,bound,unsettled FROM native
    UNION ALL SELECT id,podId,kind,0,0,unsettled FROM pointers
    ORDER BY scoped DESC,id,podId,kind,bound,unsettled
    LIMIT @limit`)
    .all({ engine, limit: runtimeClaimLimit + 1 }) as RuntimeClaim[];
}
