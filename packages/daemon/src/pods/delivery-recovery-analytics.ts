import type { DeliveryRecoveryAnalytics, DeliveryWaitKind } from '@autopod/shared';
import type Database from 'better-sqlite3';

const waitKinds: DeliveryWaitKind[] = ['human', 'queueProvisioning', 'validation', 'pullRequest'];
const waitByStatus = new Map<string, DeliveryWaitKind>([
  ['awaiting_input', 'human'],
  ['validated', 'human'],
  ['queued', 'queueProvisioning'],
  ['provisioning', 'queueProvisioning'],
  ['validating', 'validation'],
  ['merge_pending', 'pullRequest'],
]);

const cohort = `
  WITH terminal AS MATERIALIZED (
    SELECT p.id, e.task_id
    FROM retained_pods p LEFT JOIN retained_task_executions e ON e.pod_id = p.id
    WHERE p.output_mode != 'workspace' AND p.status IN ('complete', 'failed', 'killed')
      AND julianday(p.completed_at) BETWEEN julianday(@start) AND julianday(@end)
  ), tasks AS MATERIALIZED (
    SELECT DISTINCT task_id FROM terminal WHERE task_id IS NOT NULL
  ), members AS MATERIALIZED (
    SELECT e.task_id, e.parent_pod_id, p.id, p.status, p.created_at, p.completed_at,
           p.readiness_review, p.lifecycle_generation, p.launch_config_digest, p.fix_pod_id, p.pr_url
    FROM tasks JOIN retained_task_executions e USING (task_id)
    JOIN retained_pods p ON p.id = e.pod_id
    WHERE p.output_mode != 'workspace' AND COALESCE(julianday(p.created_at) <= julianday(@end), 1)
  )
`;

interface LifecycleEvent {
  taskId: string;
  podId: string;
  type: 'pod.created' | 'pod.status_changed' | null;
  currentStatus: string;
  previous: string | null;
  status: string | null;
  at: string | null;
  approvalAt: string | null;
  approvalActor: string | null;
}

interface WaitBoundary {
  at: number;
  kind: DeliveryWaitKind;
  delta: 1 | -1;
}

interface TaskWaits {
  boundaries: WaitBoundary[];
  incomplete: Set<DeliveryWaitKind>;
  zeroLength: Set<DeliveryWaitKind>;
}

function timestamp(value: unknown): number {
  if (typeof value !== 'string' || !value) return Number.NaN;
  // SQLite defaults use UTC without an explicit offset.
  return Date.parse(value.includes(' ') ? `${value.replace(' ', 'T')}Z` : value);
}

function markHistoryIncomplete(task: TaskWaits) {
  for (const kind of waitKinds) task.incomplete.add(kind);
}

function collectWaits(events: LifecycleEvent[], task: TaskWaits, start: number, end: number) {
  const first = events[0];
  const last = events.at(-1);
  if (
    typeof first?.status !== 'string' ||
    !first.status ||
    (first.type !== 'pod.created' && !(timestamp(first.at) <= start)) ||
    last?.status !== first.currentStatus
  ) {
    markHistoryIncomplete(task);
  }

  for (const [index, event] of events.entries()) {
    const next = events[index + 1];
    const kind = waitByStatus.get(event.status ?? '');
    const from = timestamp(event.at);
    const to = timestamp(next?.at);
    if (from > end || (from < start && to <= start && from <= to)) continue;
    if (
      next &&
      (next.previous !== event.status ||
        !Number.isFinite(from) ||
        !Number.isFinite(to) ||
        to < from)
    )
      markHistoryIncomplete(task);
    if (!kind) continue;

    if (
      typeof next?.status !== 'string' ||
      !next.status ||
      next.previous !== event.status ||
      !Number.isFinite(from) ||
      !Number.isFinite(to) ||
      to < from ||
      to > end
    ) {
      task.incomplete.add(kind);
      continue;
    }

    if (event.status === 'validated') {
      // The validated state can also be entered for automatic delivery or behind
      // a delivery fault. Require a recorded actor for this particular approval.
      const approvalAt = timestamp(event.approvalAt);
      const approvalExit = events[index + 2];
      if (
        next.status !== 'approved' ||
        approvalExit?.previous !== 'approved' ||
        !(from <= approvalAt && approvalAt <= timestamp(approvalExit.at)) ||
        !event.approvalActor
      ) {
        task.incomplete.add(kind);
        continue;
      }
      if (['automation', 'podsitter'].includes(event.approvalActor)) continue;
      if (event.approvalActor !== 'human') {
        task.incomplete.add(kind);
        continue;
      }
    }

    const clippedFrom = Math.max(start, from);
    if (clippedFrom === to) task.zeroLength.add(kind);
    else task.boundaries.push({ at: clippedFrom, kind, delta: 1 }, { at: to, kind, delta: -1 });
  }
}

function sumTaskWaits(task: TaskWaits): Map<DeliveryWaitKind, number> {
  const durations = new Map<DeliveryWaitKind, number>(
    [...task.zeroLength].map((kind) => [kind, 0]),
  );
  const active = new Map<DeliveryWaitKind, number>();
  task.boundaries.sort((a, b) => a.at - b.at);
  let previous = task.boundaries[0]?.at ?? 0;
  for (const { at, kind, delta } of task.boundaries) {
    const elapsed = at - previous;
    // Same-kind overlaps form a union. Where categories overlap there is
    // no evidence for attributing that elapsed time to either one.
    if (elapsed > 0) {
      if (active.size === 1) {
        for (const key of active.keys()) durations.set(key, (durations.get(key) ?? 0) + elapsed);
      } else {
        for (const key of active.keys()) task.incomplete.add(key);
      }
    }
    const count = (active.get(kind) ?? 0) + delta;
    if (count === 0) active.delete(kind);
    else active.set(kind, count);
    previous = at;
  }
  return durations;
}

export function computeDeliveryRecovery(
  db: Database.Database,
  days: number,
): DeliveryRecoveryAnalytics {
  const end = Date.now();
  const start = end - days * 86_400_000;
  const window = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
  const events = db
    .prepare(`${cohort}
    SELECT m.task_id AS taskId, m.id AS podId, e.type, m.status AS currentStatus,
      CASE WHEN e.type = 'pod.status_changed' AND json_valid(e.payload)
        THEN json_extract(e.payload, '$.previousStatus') END AS previous,
      CASE WHEN json_valid(e.payload) THEN
        CASE e.type WHEN 'pod.created' THEN json_extract(e.payload, '$.pod.status')
          ELSE json_extract(e.payload, '$.newStatus') END END AS status,
      CASE WHEN e.id IS NOT NULL THEN COALESCE(
        CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.timestamp') END,
        e.created_at) END AS at,
      CASE WHEN json_valid(m.readiness_review)
        THEN json_extract(m.readiness_review, '$.approval.approvedAt') END AS approvalAt,
      CASE WHEN json_valid(m.readiness_review)
        THEN json_extract(m.readiness_review, '$.approval.actor.type') END AS approvalActor
    FROM members m LEFT JOIN retained_events e ON e.pod_id = m.id
      AND e.type IN ('pod.created', 'pod.status_changed')
    WHERE m.status NOT IN ('complete', 'failed', 'killed')
      OR COALESCE(julianday(m.completed_at) >= julianday(@start), 1)
    ORDER BY m.id, e.id
  `)
    .all(window) as LifecycleEvent[];

  const byPod = new Map<string, LifecycleEvent[]>();
  for (const event of events) {
    const pod = byPod.get(event.podId) ?? [];
    pod.push(event);
    byPod.set(event.podId, pod);
  }
  const byTask = new Map<string, TaskWaits>();
  for (const pod of byPod.values()) {
    const first = pod[0];
    if (!first) continue;
    const task = byTask.get(first.taskId) ?? {
      boundaries: [],
      incomplete: new Set(),
      zeroLength: new Set(),
    };
    collectWaits(pod, task, start, end);
    byTask.set(first.taskId, task);
  }

  const waits = waitKinds.map((kind) => ({
    kind,
    measuredSeconds: null as number | null,
    measuredTasks: 0,
    incompleteTasks: 0,
  }));
  for (const task of byTask.values()) {
    const durations = sumTaskWaits(task);
    for (const wait of waits) {
      const ms = durations.get(wait.kind);
      if (task.incomplete.has(wait.kind)) wait.incompleteTasks++;
      if (ms !== undefined) {
        wait.measuredTasks++;
        wait.measuredSeconds = (wait.measuredSeconds ?? 0) + ms / 1_000;
      }
    }
  }

  const counts = db
    .prepare(`${cohort},
    runs AS MATERIALIZED (
      SELECT e.task_id, r.*
      FROM tasks JOIN retained_task_executions e USING (task_id)
      JOIN retained_task_agent_runs r ON r.pod_id = e.pod_id
    ), recovery AS (
      -- A passing validation retry linked to a settled failure.
      SELECT a.task_id, a.pod_id, a.generation, f.started_at AS failure_started,
             f.ended_at AS failed_at, a.ended_at AS recovered_at
      FROM tasks JOIN task_retry_attempts a USING (task_id)
      JOIN task_retry_attempts f ON f.id = a.previous_failure_id AND f.task_id = a.task_id
      WHERE a.stage = 'validation' AND f.stage = 'validation' AND a.outcome = 'pass'
        AND f.outcome IN ('nonretryable', 'transient') AND a.retry_kind IS NOT NULL
        AND julianday(f.started_at) <= julianday(f.ended_at)
        AND julianday(f.ended_at) <= julianday(a.started_at)
        AND julianday(a.started_at) <= julianday(a.ended_at)
      UNION ALL
      -- An explicitly recovered merge request followed by verified merge success.
      SELECT i.task_id, i.pod_id, i.generation, original.admitted_at,
             original.admitted_at, o.observed_at
      FROM tasks JOIN merge_intents i USING (task_id)
      JOIN merge_operator_recoveries r ON r.intent_id = i.id
      JOIN merge_attempts original ON original.id = r.attempt_id AND original.intent_id = i.id
      JOIN merge_observations o ON o.intent_id = i.id AND o.disposition = 'merged'
      JOIN merge_attempts retry ON retry.id = o.attempt_id AND retry.intent_id = i.id
      WHERE julianday(original.admitted_at) <= julianday(r.recovered_at)
        AND retry.sequence > original.sequence
        AND julianday(r.recovered_at) <= julianday(retry.admitted_at)
        AND julianday(retry.admitted_at) <= julianday(o.observed_at)
    )
    SELECT
      (SELECT COUNT(*) FROM tasks) AS taskCount,
      (SELECT COUNT(*) FROM terminal WHERE task_id IS NULL) AS unlinkedPods,
      (SELECT COUNT(DISTINCT task_id) FROM runs
        WHERE julianday(started_at) <= julianday(@end)) AS tasksWithCodingEvidence,
      (SELECT COUNT(DISTINCT task_id) FROM runs
        WHERE failure_category = 'token_budget' AND outcome IN ('failed', 'paused', 'stopped')
          AND CASE WHEN json_valid(binding) THEN
            json_extract(binding, '$.version') = 2 AND
            json_extract(binding, '$.resource.executionTarget') IN ('local', 'sandbox') AND
            length(json_extract(binding, '$.resource.containerId')) BETWEEN 1 AND 1024
          END
          AND julianday(started_at) <= julianday(ended_at)
          AND julianday(ended_at) BETWEEN julianday(@start) AND julianday(@end)) AS verifiedBudgetStops,
      (SELECT COUNT(DISTINCT child.task_id) FROM members child
        JOIN members parent ON parent.id = child.parent_pod_id AND parent.task_id = child.task_id
        LEFT JOIN retained_pod_launch_snapshots s ON s.pod_id = child.id
        WHERE julianday(child.created_at) BETWEEN julianday(@start) AND julianday(@end)
          AND (
            (parent.pr_url = child.pr_url
              AND (parent.pr_url LIKE 'https://_%' OR parent.pr_url LIKE 'http://_%')
              AND (parent.fix_pod_id = child.id OR
                (s.digest = child.launch_config_digest AND CASE WHEN json_valid(s.payload) THEN
                  json_extract(s.payload, '$.derivation.kind') = 'fix'
                  AND json_extract(s.payload, '$.derivation.podId') = parent.id END)))
            OR EXISTS (SELECT 1 FROM fix_source_handoffs h
              JOIN merge_intents i ON i.id = h.prior_merge_intent_id
                AND i.pod_id = parent.id AND i.task_id = parent.task_id
                AND i.generation = h.parent_generation
              WHERE h.parent_id = parent.id AND h.fix_id = child.id AND trim(i.pr_identity) <> '')
          )) AS linkedPrRepairs,
      (SELECT COUNT(DISTINCT r.task_id) FROM recovery r
        JOIN members m ON m.task_id = r.task_id AND m.id = r.pod_id
          AND m.lifecycle_generation = r.generation
        JOIN terminal t ON t.id = m.id
        WHERE m.status = 'complete'
          AND julianday(r.recovered_at) BETWEEN julianday(@start) AND julianday(m.completed_at)
          AND EXISTS (SELECT 1 FROM runs coding WHERE coding.task_id = r.task_id
            AND coding.outcome = 'completed'
            AND julianday(coding.started_at) <= julianday(coding.ended_at)
            AND julianday(coding.ended_at) <= julianday(r.failure_started))
          AND NOT EXISTS (SELECT 1 FROM runs coding WHERE coding.task_id = r.task_id
            AND (julianday(coding.started_at) IS NULL OR
                 julianday(coding.started_at) <= julianday(m.completed_at))
            AND (julianday(coding.ended_at) IS NULL OR
                 julianday(coding.started_at) >= julianday(r.failed_at) OR
                 julianday(coding.ended_at) > julianday(r.failed_at)))) AS recoveredWithoutCoding
  `)
    .get(window) as Omit<DeliveryRecoveryAnalytics, 'waits'>;

  return { ...counts, waits };
}
