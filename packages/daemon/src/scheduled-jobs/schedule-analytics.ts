import type Database from 'better-sqlite3';

type Count = { status: string; count: number };

export function readScheduleAnalytics(db: Database.Database, days: number, now = new Date()) {
  const asOf = now.toISOString();
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const window = { since, asOf };
  const snapshot = db
    .prepare(`
    SELECT count(*) FILTER (WHERE enabled = 1) AS enabled,
      count(*) FILTER (WHERE enabled = 1 AND catchup_pending = 0
        AND datetime(next_run_at) < datetime(@asOf)) AS overdue,
      count(*) FILTER (WHERE catchup_pending = 1) AS catchupPending
    FROM scheduled_jobs
  `)
    .get({ asOf }) as { enabled: number; overdue: number; catchupPending: number };

  const podRuns = db
    .prepare(`
    SELECT p.status, count(*) AS count FROM retained_pods p
    LEFT JOIN retained_pod_launch_snapshots s ON s.pod_id = p.id
    WHERE p.created_at >= @since AND p.created_at <= @asOf
      AND (p.scheduled_job_id IS NOT NULL OR json_extract(s.payload, '$.origin.kind') = 'schedule')
      AND json_extract(s.payload, '$.derivation.kind') IS NULL
      AND NOT EXISTS (SELECT 1 FROM scheduled_scan_repairs r WHERE r.pod_id = p.id)
    GROUP BY p.status ORDER BY p.status
  `)
    .all(window) as Count[];

  const scanReports = db
    .prepare(`
    SELECT status, count(*) AS count FROM scheduled_scan_reports
    WHERE created_at >= @since AND created_at <= @asOf
    GROUP BY status ORDER BY status
  `)
    .all(window) as Count[];
  // Report records and admitted pods are evidence cohorts, never summed into
  // an occurrence total. Match modern linkage using the durable run key.
  const linkedReports = db
    .prepare(`
    SELECT count(DISTINCT r.id) AS count FROM retained_pod_launch_snapshots s
    JOIN retained_pods p ON p.id = s.pod_id
    JOIN scheduled_scan_reports r ON r.run_key = json_extract(s.payload, '$.origin.runKey')
      AND r.job_id = json_extract(s.payload, '$.origin.jobId')
    WHERE json_extract(s.payload, '$.origin.kind') = 'schedule'
      AND json_extract(s.payload, '$.derivation.kind') IS NULL
      AND NOT EXISTS (SELECT 1 FROM scheduled_scan_repairs repair WHERE repair.pod_id = p.id)
      AND p.created_at >= @since AND p.created_at <= @asOf
      AND r.created_at >= @since AND r.created_at <= @asOf
  `)
    .get(window) as { count: number };

  const reviewDecisions = db
    .prepare(`
    SELECT action AS status, count(*) AS count FROM scheduled_scan_triage
    WHERE created_at >= @since AND created_at <= @asOf
    GROUP BY action ORDER BY action
  `)
    .all(window) as Count[];
  const repairDispatches = db
    .prepare(`
    SELECT coalesce(p.status, 'unavailable') AS status, count(*) AS count
    FROM scheduled_scan_repairs r LEFT JOIN retained_pods p ON p.id = r.pod_id
    WHERE r.created_at >= @since AND r.created_at <= @asOf
    GROUP BY 1 ORDER BY 1
  `)
    .all(window) as Count[];

  return {
    days,
    historyComplete: false,
    snapshot: { asOf, ...snapshot },
    recent: {
      since,
      through: asOf,
      podRuns,
      scanReports,
      linkedReports: linkedReports.count,
      reviewDecisions,
      repairDispatches,
    },
  };
}
