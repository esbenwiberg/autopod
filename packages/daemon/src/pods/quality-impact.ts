import { isValidationSuite, skippedPhasesForValidationSuite } from '@autopod/shared';
import type Database from 'better-sqlite3';

export interface QualityImpact {
  from: string;
  through: string;
  totalTasks: number;
  caughtBeforePr: number;
  recoveredBeforePr: number;
  firstPassTasks: number;
  stillBlocked: number;
  unknown: number;
  /** Null when retained evidence cannot establish first failures from provider CI or PR review. */
  postPrFirstFailures: number | null;
}

type Member = {
  taskId: string;
  podId: string;
  status: string;
  reworkCount: number;
  unverifiedPr: number;
  waived: number;
};
type Validation = {
  taskId: string;
  podId: string;
  createdAt: string;
  result: string;
  profile: string | null;
  phases: string | null;
  contract: string | null;
  waived: number;
};
type Delivery = {
  taskId: string;
  createdAt: string;
  recordedAt: string | null;
  evidence: string | null;
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readResult(raw: string) {
  try {
    return record(JSON.parse(raw));
  } catch {
    return {};
  }
}

function instant(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN;
  // SQLite defaults use UTC and second precision.
  return Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
}

function blockingChecks(result: Record<string, unknown>, row: Validation) {
  const smoke = record(result.smoke);
  const facts = record(result.factValidation);
  const review = record(result.taskReview);
  const profile = row.profile ? readResult(row.profile) : {};
  const workflowPhases: unknown = row.phases ? JSON.parse(row.phases) : null;
  const suite = result.validationSuite;
  const suiteSkips =
    typeof suite === 'string' && isValidationSuite(suite)
      ? skippedPhasesForValidationSuite(suite)
      : [];
  const enabled = (phase: (typeof suiteSkips)[number]) =>
    !suiteSkips.includes(phase) &&
    (Array.isArray(workflowPhases)
      ? workflowPhases.includes(phase)
      : !Array.isArray(profile.skipValidationPhases) ||
        !profile.skipValidationPhases.includes(phase));
  const checks = new Map<string, 'pass' | 'fail'>();
  const required = new Set<string>();
  const add = (key: string, value: unknown) => {
    const check = record(value);
    if (!check.reusedEvidence && (check.status === 'pass' || check.status === 'fail')) {
      // Multiple checks with the same identity cannot mask a failure.
      if (checks.get(key) !== 'fail') checks.set(key, check.status);
    }
  };
  const command = (
    stage: 'setup' | 'lint' | 'sast' | 'build' | 'test',
    value: unknown,
    command: unknown,
  ) => {
    if (!enabled(stage)) return;
    const configured = typeof command === 'string' && command.length > 0;
    const key = JSON.stringify([stage, configured ? [command, profile.buildWorkDir] : [row.podId]]);
    const check = record(value);
    if (configured || check.reusedEvidence || (!row.profile && check.status === 'skip'))
      required.add(key);
    // The engine also uses a synthetic pass for a build it never started.
    if (stage === 'build' && check.duration === 0 && check.status === 'pass') return;
    add(key, value);
  };
  command('setup', result.setup, profile.validationSetupCommand);
  command('lint', result.lint, profile.lintCommand);
  command('sast', result.sast, profile.sastCommand);
  command('build', smoke.build, profile.buildCommand);
  command('test', result.test, profile.testCommand);
  const health = record(smoke.health);
  const healthExecuted =
    (typeof health.duration === 'number' && health.duration > 0) ||
    typeof health.responseCode === 'number';
  if (
    enabled('health') &&
    profile.hasWebUi !== false &&
    healthExecuted &&
    typeof health.url === 'string' &&
    health.url
  ) {
    // Preview origins can rotate between checks of the same endpoint.
    const path = health.url.replace(/^https?:\/\/[^/]+/i, '');
    const key = JSON.stringify(['health', path, profile.startCommand ?? row.podId]);
    add(key, health);
  }
  if (enabled('pages') && profile.hasWebUi !== false && Array.isArray(smoke.pages)) {
    for (const value of smoke.pages) {
      const page = record(value);
      if (typeof page.path === 'string') {
        add(JSON.stringify(['page', page.path, profile.smokePages ?? row.podId]), page);
      }
    }
  }
  if (enabled('facts') && Array.isArray(facts.results)) {
    for (const value of facts.results) {
      const fact = record(value);
      if (typeof fact.factId !== 'string' || typeof fact.command !== 'string') continue;
      if (
        (fact.status === 'pass' && fact.passed === true && fact.exitCode === 0) ||
        (fact.status === 'fail' &&
          fact.passed === false &&
          Number.isInteger(fact.exitCode) &&
          fact.exitCode !== 0)
      ) {
        add(`fact:${JSON.stringify([fact.factId, fact.command, fact.artifactPath])}`, fact);
      }
    }
  }
  const batch = record(review.reviewBatch);
  if (
    enabled('review') &&
    typeof review.reasoning === 'string' &&
    !review.reasoning.startsWith('[OVERRIDES APPLIED]') &&
    !batch.infrastructureUnavailable &&
    batch.quality !== 'degraded' &&
    // Legacy unmetered passes can be indistinguishable from cached pre-submit verdicts.
    (review.status === 'fail' || review.tokenUsage || batch.quality === 'healthy')
  ) {
    add('taskReview', review);
  }
  const contract = row.contract ? readResult(row.contract) : {};
  const requiredFacts = contract.requiredFacts;
  const requiredPages = profile.smokePages;
  const missingHealth =
    enabled('health') &&
    profile.hasWebUi !== false &&
    Boolean(profile.startCommand) &&
    (!healthExecuted || health.status !== 'pass');
  const missingPages =
    enabled('pages') &&
    profile.hasWebUi !== false &&
    Array.isArray(requiredPages) &&
    requiredPages.some(
      (value) => checks.get(JSON.stringify(['page', record(value).path, requiredPages])) !== 'pass',
    );
  const missingFacts =
    enabled('facts') &&
    Array.isArray(requiredFacts) &&
    requiredFacts.some((value) => {
      const fact = record(value);
      return (
        checks.get(
          `fact:${JSON.stringify([fact.id, fact.command, record(fact.artifact).path])}`,
        ) !== 'pass'
      );
    });
  const missingReview =
    enabled('review') &&
    row.profile != null &&
    result.reviewSkipKind !== 'no-changes' &&
    checks.get('taskReview') !== 'pass';
  return {
    checks,
    missing:
      [...required].some((key) => checks.get(key) !== 'pass') ||
      missingHealth ||
      missingPages ||
      missingFacts ||
      missingReview,
  };
}

function hasIndeterminateChecks(result: Record<string, unknown>, freshReviewPassed: boolean) {
  const facts = record(result.factValidation);
  const review = record(result.taskReview);
  return (
    facts.status === 'pending_human' ||
    (Array.isArray(facts.results) &&
      facts.results.some((item) => {
        const fact = record(item);
        return fact.status !== 'pass' || fact.exitCode !== 0;
      })) ||
    (result.taskReview != null && (review.status !== 'pass' || !freshReviewPassed)) ||
    result.reviewSkipKind === 'review-failed' ||
    result.reviewSkipKind === 'review-timeout'
  );
}

/** PR-output logical tasks created in the trailing UTC window, observed through its end. */
export function computeQualityImpact(
  db: Database.Database,
  days: number,
  now = Date.now(),
): QualityImpact {
  const from = new Date(now - days * 86_400_000).toISOString();
  const through = new Date(now).toISOString();
  const impact: QualityImpact = {
    from,
    through,
    totalTasks: 0,
    caughtBeforePr: 0,
    recoveredBeforePr: 0,
    firstPassTasks: 0,
    stillBlocked: 0,
    unknown: 0,
    postPrFirstFailures: null,
  };
  // Review-only saved-work drafts have their own journal and a separate branch.
  // A URL is used only to detect unaccounted-for publication, never for timing.
  const cohort = `WITH cohort AS (
    SELECT t.id FROM logical_tasks t JOIN retained_pods p ON p.id = t.root_pod_id
    WHERE coalesce(p.output_target, p.output_mode) = 'pr'
      AND julianday(t.created_at) >= julianday(@from)
      AND julianday(t.created_at) <= julianday(@through)
  ), ordinary_deliveries AS (
    SELECT i.task_id, i.created_at, r.recorded_at, r.evidence, r.pr_url
    FROM cohort c JOIN delivery_intents i ON i.task_id = c.id
    LEFT JOIN delivery_receipts r ON r.intent_id = i.id
    WHERE i.branch NOT LIKE 'autopod/saved-work/%'
  ), members AS (
    SELECT e.task_id, p.id, p.status, p.rework_count, p.contract,
           CASE WHEN l.pod_id IS NULL THEN p.profile_snapshot
                ELSE coalesce(json_extract(l.payload, '$.repository.setup'), '{}')
           END AS profile,
           json_extract(l.payload, '$.workflow.validationPhases') AS phases,
           p.validation_waiver IS NOT NULL AS waived,
           (p.pr_url IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM ordinary_deliveries d WHERE d.task_id = e.task_id AND d.pr_url = p.pr_url
           ) AND NOT EXISTS (
              SELECT 1 FROM saved_work_draft_pr_operations s WHERE s.pod_id = p.id
                AND json_extract(s.body, '$.state') = 'published'
                AND json_extract(s.body, '$.receipt.url') = p.pr_url
           )) OR EXISTS (
              SELECT 1 FROM external_delivery_observations x WHERE x.pod_id = p.id
                AND NOT EXISTS (
                  SELECT 1 FROM ordinary_deliveries d WHERE d.task_id = e.task_id
                  AND d.pr_url = json_extract(x.receipt, '$.prUrl')
                )
           ) AS unverified_pr
    FROM cohort c JOIN retained_task_executions e ON e.task_id = c.id
    JOIN retained_pods p ON p.id = e.pod_id
    LEFT JOIN retained_pod_launch_snapshots l ON l.pod_id = p.id
    WHERE julianday(e.created_at) <= julianday(@through)
  )`;
  const params = { from, through };
  const members = db
    .prepare(`${cohort}
    SELECT task_id AS taskId, id AS podId, status, rework_count AS reworkCount,
           waived, unverified_pr AS unverifiedPr FROM members`)
    .all(params) as Member[];
  const deliveries = db
    .prepare(`${cohort}
    SELECT task_id AS taskId, created_at AS createdAt, recorded_at AS recordedAt, evidence
    FROM ordinary_deliveries`)
    .all(params) as Delivery[];
  const validations = db
    .prepare(`${cohort}
    SELECT m.task_id AS taskId, m.id AS podId, m.waived, m.profile, m.phases, m.contract,
           v.created_at AS createdAt, v.result
    FROM members m JOIN retained_validations v ON v.pod_id = m.id
    WHERE julianday(v.created_at) < julianday(@through) OR julianday(v.created_at) IS NULL
    ORDER BY julianday(v.created_at), m.id, v.sequence`)
    .all(params) as Validation[];
  const byTask = <T extends { taskId: string }>(rows: T[]) => {
    const grouped = new Map<string, T[]>();
    for (const row of rows) {
      const existing = grouped.get(row.taskId);
      if (existing) existing.push(row);
      else grouped.set(row.taskId, [row]);
    }
    return grouped;
  };
  const deliveriesByTask = byTask(deliveries);
  const validationsByTask = byTask(validations);
  for (const [taskId, executions] of byTask(members)) {
    impact.totalTasks++;
    const receipts = deliveriesByTask.get(taskId) ?? [];
    // A successful create happened after intent reservation. A lookup or an
    // unresolved intent cannot establish a lower bound for the earliest PR.
    let boundary = Number.POSITIVE_INFINITY;
    for (const receipt of receipts) {
      const lower = instant(receipt.createdAt);
      const upper = instant(receipt.recordedAt);
      boundary =
        receipt.evidence === 'create_response' && lower <= upper && upper <= now
          ? Math.min(boundary, lower)
          : Number.NaN;
    }
    if (executions.some((member) => member.unverifiedPr)) boundary = Number.NaN;
    const hasOrdinaryPr = Number.isFinite(boundary);
    const history = validationsByTask.get(taskId) ?? [];
    const failures = new Map<string, number>();
    let caught = false;
    let recovered = false;
    let firstPass = false;
    let latestFailurePod: string | undefined;
    for (const [index, row] of history.entries()) {
      // The persisted timestamp is truncated to a second for legacy rows.
      const settled = instant(row.createdAt) + (row.createdAt.includes('.') ? 0 : 999);
      if (!(settled < boundary && settled <= now)) break;
      const result = readResult(row.result);
      const { checks, missing } = blockingChecks(result, row);
      latestFailurePod = undefined;
      if (result.infrastructureFailure) continue;
      if (result.overall === 'fail') {
        for (const [key, status] of checks) {
          if (status !== 'fail') continue;
          failures.set(key, settled);
          if (hasOrdinaryPr) caught = true;
          latestFailurePod = row.podId;
          recovered = false;
        }
      } else if (
        result.overall === 'pass' &&
        !row.waived &&
        !missing &&
        checks.size > 0 &&
        ![...checks.values()].includes('fail') &&
        !hasIndeterminateChecks(result, checks.get('taskReview') === 'pass')
      ) {
        const execution = executions[0];
        if (
          index === 0 &&
          executions.length === 1 &&
          execution?.status === 'complete' &&
          !execution.waived &&
          execution.reworkCount === 0 &&
          hasOrdinaryPr
        )
          firstPass = true;
        const finished = instant(result.timestamp);
        const duration = result.duration;
        const started =
          typeof duration === 'number' && duration >= 0 ? finished - duration : Number.NaN;
        if (
          failures.size > 0 &&
          finished <= settled &&
          [...failures].every(([key, failedAt]) => started > failedAt && checks.get(key) === 'pass')
        ) {
          failures.clear();
          recovered = hasOrdinaryPr;
        }
      }
    }
    if (caught) impact.caughtBeforePr++;
    if (recovered) impact.recoveredBeforePr++;
    if (firstPass && !caught) impact.firstPassTasks++;
    else if (recovered) continue;
    else if (
      boundary === Number.POSITIVE_INFINITY &&
      executions.some(
        (member) => member.podId === latestFailurePod && member.status === 'review_required',
      ) &&
      executions.every(
        (member) =>
          !member.waived && ['review_required', 'failed', 'killed'].includes(member.status),
      )
    )
      impact.stillBlocked++;
    else impact.unknown++;
  }
  return impact;
}
