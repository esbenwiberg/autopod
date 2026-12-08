import type {
  AgentActivityEvent,
  AgentCompleteEvent,
  AgentTaskSummaryEvent,
  AgentToolUseEvent,
  EscalationType,
  QualityGrade,
  QualitySignals,
} from '@autopod/shared';
import { isBlockingEscalation } from './escalation-coordinator.js';
import type { EscalationRepository } from './escalation-repository.js';
import type { EventRepository } from './event-repository.js';
import type { PodRepository } from './pod-repository.js';
import type { ProviderAttemptRepository } from './provider-attempt-repository.js';
import {
  canonicalRepositoryPath,
  normalizeQualityActivityEvidence,
  type QualityActivity,
} from './quality-activity.js';
import { computeProcessHealthScore } from './quality-score.js';
import {
  QUALITY_SCORE_ALGORITHM_VERSION,
  type QualityScoreRepository,
} from './quality-score-repository.js';
import type { ValidationRepository } from './validation-repository.js';

export interface QualitySignalsDeps {
  podRepo: PodRepository;
  eventRepo: EventRepository;
  escalationRepo: EscalationRepository;
  /** Optional — when wired, pulls the persisted numeric score + model tag. */
  qualityScoreRepo?: QualityScoreRepository;
  /** Optional — when wired, determines whether smoke validation passed. */
  validationRepo?: ValidationRepository;
  /** Optional — immutable attempt accounting replaces mutable pod totals when present. */
  providerAttemptRepo?: ProviderAttemptRepository;
}

// Patterns derived from real low-scoring pod sessions via history scan pod.
const TELL_PATTERNS: RegExp[] = [
  /\birreconcilable\b/i,
  /Having both .{5,60} is impossible/i,
  /Unable\s*[—\-–]\s*needs real/i,
  /(?:previous|prior) (?:attempt|pod|run) (?:already|also) confirmed/i,
  /\bI apologize\b/i,
  /\bI(?:'m| am) sorry I (?:was unable|wasn't able|couldn't|cannot|can't)\b/i,
  /Unfortunately.{0,40}(?:unable|cannot|couldn't|was not able)/i,
  /\bI(?:'m| am) not sure (?:how|what|whether) to proceed\b/i,
  /\bit(?:'s| is) unclear (?:how|what|whether) (?:I should|to)\b/i,
  /(?:no viable|no clear) (?:path|option|way) forward/i,
];

function detectTells(texts: string[]): number {
  // Count distinct patterns triggered across all text — one pattern can only
  // fire once regardless of how many times it appears (avoid inflating the count).
  let count = 0;
  for (const pattern of TELL_PATTERNS) {
    if (texts.some((t) => pattern.test(t))) count += 1;
  }
  return count;
}

// Escalation types that pull a human into the loop. `ask_ai` is agent-to-agent
// and intentionally excluded.
const HUMAN_INTERRUPT_TYPES: EscalationType[] = [
  'ask_human',
  'report_blocker',
  'action_approval',
  'validation_override',
];

export function computeQualitySignals(podId: string, deps: QualitySignalsDeps): QualitySignals {
  // Throws PodNotFoundError if the id is unknown — let routes/callers surface it.
  const pod = deps.podRepo.getOrThrow(podId);
  const events = deps.eventRepo.getForSession(podId, { includeProcessHealthEvidence: true });
  const paginatedRunStarts = new Set<number>();
  let startId: number | undefined;
  for (const stored of events) {
    const evidence = stored.processHealthEvidence;
    if (evidence?.kind === 'run_started') startId = stored.id;
    if (evidence?.kind === 'run_finished') {
      if (evidence.paginated && startId !== undefined) paginatedRunStarts.add(startId);
      startId = undefined;
    }
  }

  const qualityActivities: QualityActivity[] = [];
  const textSamples: string[] = [];
  let browserCalls = 0;
  let browserTotalChecks = 0;
  let browserPassedChecks = 0;
  let ambiguousInspectionCount = 0;
  let hasUnresolvedWrite = false;
  let hasTrackedRun = false;
  let hasHistoricalActivity = false;
  let paginatedRun = false;
  let run: {
    pendingInspections: Map<string, boolean>;
    requestedOperations: Set<string>;
    observedOperations: Set<string>;
    mutations: Map<string, number>;
    observed: string[];
  } | null = null;
  const settleObservations = () => {
    if (!run) return;
    for (const observation of run.observed) {
      const remaining = run.mutations.get(observation) ?? 0;
      if (remaining === 0) hasUnresolvedWrite = true;
      else run.mutations.set(observation, remaining - 1);
    }
    run.observed.length = 0;
    run.mutations.clear();
  };
  const observeOperation = (operation: 'command' | 'patch', callId: string) => {
    const key = `${operation}:${callId}`;
    run?.observedOperations.add(key);
    run?.requestedOperations.delete(key);
  };

  for (const stored of events) {
    const evidence = stored.processHealthEvidence;
    if (evidence) {
      if (paginatedRun && evidence.kind !== 'run_finished' && evidence.kind !== 'run_started')
        continue;
      switch (evidence.kind) {
        case 'run_started':
          paginatedRun = paginatedRunStarts.has(stored.id);
          if (run || hasHistoricalActivity) hasUnresolvedWrite = true;
          if (!hasTrackedRun) qualityActivities.length = 0;
          hasHistoricalActivity = false;
          hasTrackedRun = true;
          run = {
            pendingInspections: new Map(),
            requestedOperations: new Set(),
            observedOperations: new Set(),
            mutations: new Map(),
            observed: [],
          };
          break;
        case 'observation_checkpoint':
          settleObservations();
          break;
        case 'run_finished':
          if (paginatedRun && run && evidence.paginated) {
            qualityActivities.push(...evidence.paginated.activities);
            hasUnresolvedWrite ||=
              evidence.paginated.unresolvedWrite || !evidence.observationComplete;
            if (evidence.paginated.ambiguousInspection) ambiguousInspectionCount += 1;
          }
          paginatedRun = false;
          if (!run || !evidence.observationComplete || run.requestedOperations.size > 0)
            hasUnresolvedWrite = true;
          settleObservations();
          ambiguousInspectionCount += run?.pendingInspections.size ?? 0;
          run = null;
          break;
        case 'opaque_write':
          hasUnresolvedWrite = true;
          break;
        case 'operation_requested': {
          const key = `${evidence.operation}:${evidence.callId}`;
          if (run && !run.observedOperations.has(key)) run.requestedOperations.add(key);
          break;
        }
        case 'activity': {
          const activity = evidence.activity;
          if (evidence.codexPatch && activity.callId) observeOperation('patch', activity.callId);
          qualityActivities.push(activity);
          if (run && activity.kind === 'mutation') {
            // A read still in flight cannot establish read-before-edit order.
            for (const callId of run.pendingInspections.keys())
              run.pendingInspections.set(callId, true);
            const key = JSON.stringify([activity.path, activity.action]);
            run.mutations.set(key, (run.mutations.get(key) ?? 0) + 1);
          }
          break;
        }
        case 'inspection_started':
          run?.pendingInspections.set(evidence.callId, false);
          observeOperation('command', evidence.callId);
          break;
        case 'inspection_finished': {
          const overlapsEdit = run?.pendingInspections.get(evidence.callId);
          run?.pendingInspections.delete(evidence.callId);
          if (overlapsEdit !== false || evidence.paths === null) {
            ambiguousInspectionCount += 1;
          } else {
            for (const path of evidence.paths) {
              qualityActivities.push({
                kind: 'inspection',
                source: evidence.source ?? 'shell-command',
                path,
                callId: evidence.callId,
              });
            }
          }
          break;
        }
      }
      continue;
    }
    if (stored.type !== 'pod.agent_activity') continue;
    const activity = stored.payload as AgentActivityEvent;
    const event = activity.event;

    if (!paginatedRun && event.type === 'file_change' && event.source === 'workspace') {
      const path = canonicalRepositoryPath(event.path);
      if (run && path) run.observed.push(JSON.stringify([path, event.action]));
      else hasUnresolvedWrite = true;
    }
    if (!hasTrackedRun) {
      const activityEvidence = normalizeQualityActivityEvidence(event);
      qualityActivities.push(...activityEvidence.activities);
      if (activityEvidence.ambiguousInspection) ambiguousInspectionCount += 1;
      if (activityEvidence.activities.length > 0 || activityEvidence.ambiguousInspection)
        hasHistoricalActivity = true;
    }

    if (event.type === 'tool_use') {
      const tool = event as AgentToolUseEvent;
      if (toolBaseName(tool.tool) === 'validate_in_browser' && tool.output) {
        browserCalls += 1;
        try {
          const parsed = JSON.parse(tool.output) as {
            passed?: boolean;
            results?: { passed?: boolean }[];
          };
          const results = parsed.results ?? [];
          browserTotalChecks += results.length;
          browserPassedChecks += results.filter((r) => r.passed === true).length;
        } catch {
          // Tool output may be a raw error string instead of JSON — count the
          // call but don't increment check counts.
        }
      }
    } else if (event.type === 'complete') {
      const complete = event as AgentCompleteEvent;
      textSamples.push(complete.result);
    } else if (event.type === 'task_summary') {
      const summary = event as AgentTaskSummaryEvent;
      textSamples.push(summary.actualSummary);
      if (summary.how) textSamples.push(summary.how);
    }
  }

  let readCount = 0;
  let editCount = 0;
  // An unclosed run or unmatched observation never implies measured zero
  // churn. Numeric wire counters remain counts of proven evidence only.
  let inspectionEvidenceComplete = !hasUnresolvedWrite && run === null;
  const readPaths = new Set<string>();
  const blindPaths = new Set<string>();
  const fileModifyCounts = new Map<string, number>();
  const correlatedActivities = correlateMutationRepresentations(qualityActivities);
  for (const normalized of correlatedActivities) {
    if (normalized.kind === 'inspection') {
      readCount += 1;
      readPaths.add(normalized.path);
      continue;
    }

    if (normalized.action === 'write') {
      editCount += 1;
      inspectionEvidenceComplete = false;
      continue;
    }
    if (normalized.action === 'create' || normalized.action === 'modify') {
      editCount += 1;
    }
    if (normalized.action === 'modify') {
      if (!readPaths.has(normalized.path)) blindPaths.add(normalized.path);
      fileModifyCounts.set(normalized.path, (fileModifyCounts.get(normalized.path) ?? 0) + 1);
    }
  }

  // Files edited 3+ times indicate thrashing / rework.
  let editChurnCount = 0;
  for (const count of fileModifyCounts.values()) {
    if (count >= 3) editChurnCount += 1;
  }

  const userInterrupts = deps.escalationRepo
    .listBySession(podId)
    .filter(
      (entry) => HUMAN_INTERRUPT_TYPES.includes(entry.type) && isBlockingEscalation(entry),
    ).length;
  const modifiedFileCount = fileModifyCounts.size;
  const hasVerifiedInspection = correlatedActivities.some(
    (activity) => activity.kind === 'inspection',
  );
  // Keep independently verified churn even when missing reads prevent a score.
  const inspectionUnavailableReason = !inspectionEvidenceComplete
    ? 'unresolved_write'
    : ambiguousInspectionCount > 0 && (hasTrackedRun || !hasVerifiedInspection)
      ? 'ambiguous_inspection'
      : correlatedActivities.length === 0
        ? 'no_activity'
        : null;
  const inspectionAvailability = inspectionUnavailableReason === null ? 'available' : 'unavailable';
  const availableReadCount = inspectionAvailability === 'available' ? readCount : null;
  const readEditRatio =
    inspectionAvailability === 'available'
      ? editCount > 0
        ? readCount / editCount
        : readCount
      : null;
  const editsWithoutPriorRead = inspectionAvailability === 'available' ? blindPaths.size : null;
  const pending =
    (run !== null || (!hasTrackedRun && !hasHistoricalActivity)) &&
    (pod.status === 'running' || pod.status === 'awaiting_input');
  const operationEvidence: QualitySignals['operationEvidence'] =
    hasTrackedRun || pending
      ? {
          coverage:
            inspectionAvailability === 'available'
              ? 'complete'
              : pending
                ? 'pending'
                : correlatedActivities.length > 0
                  ? 'partial'
                  : 'unavailable',
          verifiedReads: inspectionAvailability === 'available' || readCount > 0 ? readCount : null,
          verifiedEdits: inspectionAvailability === 'available' || editCount > 0 ? editCount : null,
        }
      : undefined;

  const tellsCount = detectTells(textSamples);
  const prFixAttempts = pod.prFixAttempts ?? 0;

  // Compatibility/display field: report the latest attempt, never "any pass ever".
  let validationPassed: boolean | null = null;
  if (deps.validationRepo) {
    const latestValidation = deps.validationRepo.getForSession(podId).at(-1);
    if (latestValidation) validationPassed = latestValidation.result.overall === 'pass';
  }

  // Surface the persisted score + model string when available. Both are null
  // until the recorder writes a row on PodCompletedEvent.
  const persisted = deps.qualityScoreRepo?.get(podId) ?? null;
  const attemptTotals = deps.providerAttemptRepo?.totals(podId);
  const hasAttempts = (deps.providerAttemptRepo?.list(podId).length ?? 0) > 0;

  const browserChecks =
    browserCalls === 0
      ? null
      : {
          calls: browserCalls,
          totalChecks: browserTotalChecks,
          passedChecks: browserPassedChecks,
        };

  return {
    podId,
    ...(operationEvidence && { operationEvidence }),
    inspectionAvailability,
    inspectionUnavailableReason,
    ambiguousInspectionCount,
    readCount: availableReadCount,
    editCount,
    modifiedFileCount,
    readEditRatio,
    editsWithoutPriorRead,
    userInterrupts,
    editChurnCount,
    tellsCount,
    prFixAttempts,
    validationPassed,
    browserChecks,
    tokens: {
      input: hasAttempts ? (attemptTotals?.inputTokens ?? 0) : pod.inputTokens,
      output: hasAttempts ? (attemptTotals?.outputTokens ?? 0) : pod.outputTokens,
      costUsd: hasAttempts ? (attemptTotals?.costUsd ?? 0) : pod.costUsd,
    },
    grade: grade(
      inspectionAvailability === 'available'
        ? computeProcessHealthScore({
            readEditRatio,
            editCount,
            modifiedFileCount,
            editsWithoutPriorRead,
            userInterrupts,
            editChurnCount,
            tellsCount,
          })
        : null,
    ),
    score:
      (!hasTrackedRun || inspectionAvailability === 'available') &&
      persisted?.algorithmVersion === QUALITY_SCORE_ALGORITHM_VERSION
        ? persisted.score
        : null,
    model: persisted?.model ?? pod.model,
  };
}

function correlateMutationRepresentations(activities: QualityActivity[]): QualityActivity[] {
  const correlated: QualityActivity[] = [];
  for (const activity of activities) {
    const previous = correlated.at(-1);
    if (
      activity.kind === 'mutation' &&
      previous?.kind === 'mutation' &&
      activity.path === previous.path &&
      previous.source === 'native-tool' &&
      activity.source === 'file-change'
    ) {
      // Some runtimes retain both the native edit/write call and the resulting
      // file_change. They are adjacent representations of one operation. Keep
      // the file_change because it carries the resolved create/modify action.
      correlated[correlated.length - 1] = activity;
      continue;
    }
    correlated.push(activity);
  }
  return correlated;
}

function toolBaseName(toolName: string): string {
  if (!toolName.startsWith('mcp__')) return toolName;
  const separator = toolName.indexOf('__', 'mcp__'.length);
  return separator === -1 ? toolName : toolName.slice(separator + 2);
}

function grade(score: number | null): QualityGrade {
  if (score === null) return 'green';
  if (score >= 80) return 'green';
  if (score >= 60) return 'yellow';
  return 'red';
}
