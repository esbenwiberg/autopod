import path from 'node:path';
import { AutopodError, type Pod } from '@autopod/shared';
import type Database from 'better-sqlite3';
import type { SourceInspectionDiagnostic } from '../worktrees/source-inspection-diagnostic.js';
import type { MergeJournalEntry } from './merge-journal.js';
import { retainedPathIdentity } from './retained-path-identity.js';

interface Hold {
  intent_id: string;
  pod_id: string;
  generation: number;
  publication_id: string;
  execution_target: Pod['executionTarget'];
  execution_namespace: string | null;
  container_id: string | null;
  sidecar_ids: string;
  worktree_path: string | null;
  path_identity: string | null;
  registered_paths: string;
  diagnostic: string;
}

const held = () => {
  throw new AutopodError(
    'Delivery cleanup is held. Inspect the durable delivery disposition and escalate to the daemon operator; no stop, deletion or release is authorized.',
    'DELIVERY_CLEANUP_HELD',
    409,
  );
};
// Some narrowly scoped migration tests intentionally open a pre-294 schema.
const available = (db: Database.Database) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='delivery_cleanup_holds'").get());

export function assertDeliveryCleanupResourceAvailable(
  db: Database.Database,
  id: string,
  target?: Pod['executionTarget'],
): void {
  if (retains(db, id, target)) held();
}
function retains(db: Database.Database, id: string, target?: Pod['executionTarget']): boolean {
  return (
    available(db) &&
    Boolean(
      db
        .prepare(`SELECT 1 FROM delivery_cleanup_holds
    WHERE (container_id=? COLLATE NOCASE OR EXISTS (SELECT 1 FROM json_each(sidecar_ids) WHERE value=? COLLATE NOCASE))
      AND (? IS NULL OR execution_target=?)`)
        .get(id, id, target ?? null, target ?? null),
    )
  );
}

export function assertDeliveryCleanupPathAvailable(db: Database.Database, location: string): void {
  if (!available(db)) return;
  const paths = db
    .prepare(`SELECT worktree_path AS location FROM delivery_cleanup_holds WHERE worktree_path IS NOT NULL
    UNION SELECT path_identity FROM delivery_cleanup_holds WHERE path_identity IS NOT NULL
    UNION SELECT value FROM delivery_cleanup_holds, json_each(registered_paths)`)
    .all() as { location: string }[];
  if (!paths.length) return;
  const within = (a: string, b: string) =>
    a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
  const overlaps = (candidate: string) =>
    paths.some(({ location: bound }) => within(candidate, bound) || within(bound, candidate));
  if (overlaps(path.resolve(location)) || overlaps(retainedPathIdentity(location))) held();
}

// Recover a namespace only from durable observations of this exact binding;
// do not substitute the daemon's current Docker engine or Azure sandbox group.
function observedNamespace(db: Database.Database, pod: Pod): string | null {
  if (!pod.containerId) return null;
  if (pod.executionTarget === 'sandbox') {
    const rows = db
      .prepare(`SELECT DISTINCT json_extract(resource_key,'$[0]') AS namespace
      FROM sandbox_compute_cost WHERE pod_id=? AND sandbox_id=?
      AND CASE WHEN json_valid(resource_key) THEN json_extract(resource_key,'$[1]')=sandbox_id ELSE 0 END LIMIT 2`)
      .all(pod.id, pod.containerId) as { namespace: unknown }[];
    return rows.length === 1 && typeof rows[0]?.namespace === 'string' ? rows[0].namespace : null;
  }
  const rows = db
    .prepare(`SELECT DISTINCT json_extract(f.evidence,'$.engineId') AS namespace
    FROM retained_allocation_attempts a JOIN retained_allocation_facts f ON a.id=f.attempt_id
    WHERE a.pod_id=? AND a.generation=? AND a.role='container' AND f.kind='owned'
      AND json_extract(f.evidence,'$.id')=? LIMIT 2`)
    .all(pod.id, pod.lifecycleGeneration, pod.containerId) as { namespace: unknown }[];
  return rows.length === 1 && typeof rows[0]?.namespace === 'string' ? rows[0].namespace : null;
}

function registeredPaths(
  db: Database.Database,
  pod: Pod,
  lexical: string | null,
  resolved: string | null,
) {
  if (!lexical) return [];
  const rows = db
    .prepare(`SELECT DISTINCT json_extract(f.evidence,'$.registration.path') AS registration,
    json_extract(f.evidence,'$.commonStore.path') AS commonStore
    FROM retained_allocation_attempts a JOIN retained_allocation_facts f ON a.id=f.attempt_id
    WHERE a.pod_id=? AND a.generation=? AND a.role='original-worktree' AND f.kind='owned'
      AND json_extract(f.evidence,'$.worktree.path') IN (?,?)`)
    .all(pod.id, pod.lifecycleGeneration, lexical, resolved) as {
    registration: unknown;
    commonStore: unknown;
  }[];
  return [
    ...new Set(
      rows
        .flatMap(({ registration, commonStore }) => [registration, commonStore])
        .filter(
          (location): location is string =>
            typeof location === 'string' && path.isAbsolute(location),
        ),
    ),
  ].sort();
}

export function createDeliveryCleanupHolds(db: Database.Database) {
  const list = (podId: string): Hold[] =>
    available(db)
      ? (db
          .prepare(
            'SELECT * FROM delivery_cleanup_holds WHERE pod_id=? ORDER BY generation,intent_id',
          )
          .all(podId) as Hold[])
      : [];
  return {
    list,
    hasPod: (podId: string) => list(podId).length > 0,
    podIds: (): string[] =>
      available(db)
        ? (
            db.prepare('SELECT DISTINCT pod_id FROM delivery_cleanup_holds').all() as {
              pod_id: string;
            }[]
          ).map((row) => row.pod_id)
        : [],
    retains: (id: string, target?: Pod['executionTarget']) => retains(db, id, target),
    unresolvedSandbox: (podId: string) =>
      list(podId).some((h) => h.execution_target === 'sandbox' && !h.container_id),
    assertPodAvailable(podId: string) {
      if (list(podId).length) held();
    },
    assertResourceAvailable: (id: string, target?: Pod['executionTarget']) =>
      assertDeliveryCleanupResourceAvailable(db, id, target),
    assertPathAvailable: (location: string) => assertDeliveryCleanupPathAvailable(db, location),
    // Caller rechecks the merge journal, poll owner and current resource binding,
    // and transitions to complete within this same SQLite unit of work.
    retain(
      pod: Pod,
      entry: MergeJournalEntry,
      diagnostic: SourceInspectionDiagnostic & { phase: 'post_merge_cleanup' },
    ) {
      if (!db.inTransaction || entry.state !== 'merged' || !entry.result?.merged)
        throw new Error('Retention requires atomic settlement of a confirmed merge');
      const worktreePath = pod.worktreePath && path.resolve(pod.worktreePath);
      const sidecars = JSON.stringify(Object.values(pod.sidecarContainerIds ?? {}).sort());
      const existing = list(pod.id).find((h) => h.intent_id === entry.id);
      if (existing) {
        if (
          existing.generation !== pod.lifecycleGeneration ||
          existing.publication_id !== entry.publicationId ||
          existing.execution_target !== pod.executionTarget ||
          existing.container_id !== pod.containerId ||
          existing.worktree_path !== worktreePath ||
          existing.sidecar_ids !== sidecars
        )
          held();
        return;
      }
      let pathIdentity: string | null = null;
      if (pod.worktreePath) {
        try {
          pathIdentity = retainedPathIdentity(pod.worktreePath);
        } catch {
          /* The lexical binding is still fenced; physical identity is unresolved. */
        }
      }
      db.prepare(`INSERT INTO delivery_cleanup_holds
        (intent_id,pod_id,generation,publication_id,execution_target,execution_namespace,container_id,sidecar_ids,worktree_path,path_identity,registered_paths,diagnostic)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        entry.id,
        pod.id,
        pod.lifecycleGeneration,
        entry.publicationId,
        pod.executionTarget,
        observedNamespace(db, pod),
        pod.containerId,
        sidecars,
        worktreePath,
        pathIdentity,
        JSON.stringify(registeredPaths(db, pod, worktreePath, pathIdentity)),
        JSON.stringify(diagnostic),
      );
    },
  };
}
export type DeliveryCleanupHolds = ReturnType<typeof createDeliveryCleanupHolds>;
