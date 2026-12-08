import type { AgentFileChangeEvent } from '@autopod/shared';
import type { PaginatedTurnEvidence } from './process-health-evidence.js';
import type { QualityActivity } from './quality-activity.js';
import type { WorkspaceCapture } from './workspace-file-observer.js';

type Change = Pick<AgentFileChangeEvent, 'path' | 'action'>;
type Mutation = Extract<QualityActivity, { kind: 'mutation' }>;
interface Capture {
  bounds: WorkspaceCapture | undefined;
  terminal: boolean;
  changes: Map<string, Change['action']>;
}

// Each adjacent capture pair defines a separate reconciliation window.
export function trackPaginatedWorkspace() {
  const captures: Capture[] = [];
  let changes = new Map<string, Change['action']>();
  let overflow = false;
  let totalChanges = 0;
  return {
    change({ path, action }: Change) {
      if (++totalChanges > 4096 || path.length > 1024 || changes.has(path)) overflow = true;
      if (!overflow) changes.set(path, action);
    },
    capture(bounds: WorkspaceCapture | undefined, terminal: boolean) {
      if (captures.length >= 512) overflow = true;
      if (!overflow) captures.push({ bounds, terminal, changes });
      changes = new Map();
    },
    reconcile(turn: PaginatedTurnEvidence, observationComplete: boolean) {
      const { operations } = turn;
      let { unresolvedWrite, ambiguousInspection } = turn;
      const ordered = operations.flatMap(({ start, end, activities }) =>
        activities.map((activity) => ({ start, end, activity })),
      );
      // Mutations precede a read at equality. A read must finish strictly before
      // an edit starts to qualify as prior inspection.
      ordered.sort((a, b) => {
        const effectiveTime = (item: typeof a) =>
          item.activity.kind === 'inspection' ? item.end : item.start;
        return (
          effectiveTime(a) - effectiveTime(b) ||
          Number(a.activity.kind === 'inspection') - Number(b.activity.kind === 'inspection')
        );
      });
      const disputed = new Set<number>();
      const lastMutation = new Map<string, { index: number; end: number }>();
      for (const [index, { start, end, activity }] of ordered.entries()) {
        if (activity.kind !== 'mutation') continue;
        const previous = lastMutation.get(activity.path);
        if (previous && previous.end >= start) {
          // The previous mutation and this one belong to the same overlapping
          // group, including when an earlier operation spans both of them.
          disputed.add(previous.index);
          disputed.add(index);
          unresolvedWrite = true;
        }
        lastMutation.set(activity.path, { index, end: Math.max(previous?.end ?? 0, end) });
      }
      const result = () => ({
        activities: ordered.flatMap(({ activity }, index) =>
          disputed.has(index) ? [] : [activity],
        ),
        unresolvedWrite,
        ambiguousInspection,
      });
      const baseline = captures[0]?.bounds;
      const final = captures.at(-1);
      if (
        overflow ||
        !observationComplete ||
        captures.length < 2 ||
        !baseline ||
        !final?.terminal ||
        !final.bounds ||
        (turn.startedAt !== undefined && turn.startedAt <= baseline.end) ||
        (turn.finishedAt !== undefined && turn.finishedAt >= final.bounds.start)
      ) {
        unresolvedWrite = true;
        return result();
      }

      const offset = baseline.start - baseline.clockStart;
      for (let i = 0; i < captures.length; i++) {
        const bounds = captures[i]?.bounds;
        const previous = captures[i - 1]?.bounds;
        // Guest wall time and guest monotonic time must advance together across
        // observation processes. An observed clock step invalidates attribution.
        if (
          !bounds ||
          Math.abs(bounds.start - bounds.clockStart - offset) > 2 ||
          Math.abs(bounds.end - bounds.clockEnd - offset) > 2 ||
          (previous && (previous.end >= bounds.start || previous.clockEnd >= bounds.clockStart))
        ) {
          unresolvedWrite = true;
          return result();
        }
      }

      const writes = captures.map(
        () =>
          new Map<
            string,
            {
              first: Mutation['action'];
              last: Mutation['action'];
              indices: number[];
              contradictory: boolean;
            }
          >(),
      );
      const inspections = new Map<string, Array<{ start: number; end: number }>>();
      for (const [index, { start, end, activity }] of ordered.entries()) {
        if (start <= baseline.end || end >= final.bounds.start) unresolvedWrite = true;
        if (activity.kind === 'inspection') {
          const reads = inspections.get(activity.path) ?? [];
          reads.push({ start, end });
          inspections.set(activity.path, reads);
          continue;
        }
        const window = captures.findIndex(
          (capture, i) =>
            i > 0 &&
            start > (captures[i - 1]?.bounds?.end ?? Infinity) &&
            end < (capture.bounds?.start ?? -Infinity),
        );
        const byPath = writes[window];
        if (!byPath) {
          unresolvedWrite = true;
          continue;
        }
        const previous = byPath.get(activity.path);
        const contradictory =
          previous !== undefined && (previous.last === 'delete') !== (activity.action === 'create');
        if (contradictory) unresolvedWrite = true;
        if (previous) {
          previous.last = activity.action;
          previous.indices.push(index);
          previous.contradictory ||= contradictory;
        } else {
          byPath.set(activity.path, {
            first: activity.action,
            last: activity.action,
            indices: [index],
            contradictory: false,
          });
        }
      }
      for (const { start, end, activity } of ordered) {
        if (
          activity.kind === 'mutation' &&
          inspections.get(activity.path)?.some((read) => read.start <= end && read.end >= start)
        )
          ambiguousInspection = true;
      }
      for (let i = 1; i < captures.length; i++) {
        const capture = captures[i];
        const byPath = writes[i];
        if (!capture || !byPath) continue;
        for (const [path, { first, last, indices, contradictory }] of byPath) {
          const net =
            first === 'create'
              ? last === 'delete'
                ? undefined
                : 'create'
              : last === 'delete'
                ? 'delete'
                : 'modify';
          if (contradictory || capture.changes.get(path) !== net) {
            unresolvedWrite = true;
            for (const index of indices) disputed.add(index);
          }
        }
        for (const path of capture.changes.keys()) {
          if (!byPath.has(path)) unresolvedWrite = true;
        }
      }
      return result();
    },
  };
}
