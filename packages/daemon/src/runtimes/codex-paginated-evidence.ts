import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { PaginatedTurnEvidence, TimedOperation } from '../pods/process-health-evidence.js';
import {
  canonicalRepositoryPath,
  nativeInspection,
  type QualityActivity,
  quotedDisplayArgv,
} from '../pods/quality-activity.js';

type RecordValue = Record<string, unknown>;
const MAX_OPERATIONS = 1024;
const MAX_RECORDS = 100_000;
const MAX_ACTIVITY_BYTES = 256 * 1024;

function object(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function time(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function path(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > 1024 ||
    /[\\\p{Cc}\ufffd]/u.test(value) ||
    value
      .split('/')
      .slice(value.startsWith('/') ? 1 : 0)
      .some((part) => !part || part === '.' || part === '..' || part === '.git')
  )
    return null;
  return canonicalRepositoryPath(value);
}

function guestCwd(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('file:///') || value.length > 1024)
    return null;
  try {
    const cwd = decodeURIComponent(value.slice('file://'.length));
    if (/[\\?#\p{Cc}\ufffd]/u.test(cwd) || posix.normalize(cwd) !== cwd) return null;
    return cwd === '/workspace' || (cwd.startsWith('/workspace/') && path(cwd)) ? cwd : null;
  } catch {
    return null;
  }
}

const patchActions = { add: 'create', update: 'modify', delete: 'delete' } as const;
function patchAction(value: unknown) {
  return value === 'add' || value === 'update' || value === 'delete'
    ? patchActions[value]
    : undefined;
}

function hasMutationHunk(diff: unknown): boolean {
  if (typeof diff !== 'string') return false;
  const hunks = diff.split(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@[^\n]*\n/gm);
  if (hunks[0] !== '' || hunks.length < 4) return false;
  let mutated = false;
  for (let i = 1; i < hunks.length; i += 3) {
    const before: string[] = [];
    const after: string[] = [];
    const lines = hunks[i + 2]?.split('\n') ?? [];
    if (lines.at(-1) === '') lines.pop();
    for (const line of lines) {
      if (line === '\\ No newline at end of file') continue;
      if (!/^[ +-]/.test(line)) return false;
      if (line[0] !== '+') before.push(line.slice(1));
      if (line[0] !== '-') after.push(line.slice(1));
    }
    if (before.length !== Number(hunks[i] ?? 1) || after.length !== Number(hunks[i + 1] ?? 1))
      return false;
    mutated ||=
      before.some((line, index) => line !== after[index]) || before.length !== after.length;
  }
  return mutated;
}

function patchActivities(item: RecordValue): QualityActivity[] | null {
  const changes = object(item.changes);
  if (!changes || item.status !== 'completed') return null;
  const entries = Object.entries(changes);
  if (!entries.length || entries.length > 64) return null;
  const activities: QualityActivity[] = [];
  const paths = new Set<string>();
  for (const [raw, value] of entries) {
    const change = object(value);
    const canonical = raw.startsWith('/workspace/') && path(raw);
    const action = patchAction(change?.type);
    if (!canonical || !action || paths.has(canonical) || change?.move_path != null) return null;
    if (
      action === 'modify'
        ? !hasMutationHunk(change?.unified_diff)
        : typeof change?.content !== 'string'
    )
      return null;
    paths.add(canonical);
    activities.push({ kind: 'mutation', source: 'file-change', action, path: canonical });
  }
  return activities;
}

function commandArgv(value: unknown): string[] | null {
  return Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 64 &&
    value.every((part) => typeof part === 'string' && part.length <= 4096 && !part.includes('\0'))
    ? value
    : null;
}

function signature(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function completedCommandProjection(argv: string[], status: unknown, exit: unknown) {
  return (status === 'completed' || status === 'failed') &&
    typeof exit === 'number' &&
    Number.isSafeInteger(exit)
    ? signature(['command', argv, status, exit])
    : null;
}

function patchProjection(changes: [string, string][]) {
  return signature(['patch', changes.sort(([a], [b]) => a.localeCompare(b))]);
}

function publicProjection(item: RecordValue): string | null {
  if (item.type === 'command_execution') {
    const argv = typeof item.command === 'string' && commandArgv(quotedDisplayArgv(item.command));
    return argv ? completedCommandProjection(argv, item.status, item.exit_code) : null;
  }
  if (item.status !== 'completed') return null;
  if (!Array.isArray(item.changes) || !item.changes.length || item.changes.length > 64) return null;
  const changes: [string, string][] = [];
  const paths = new Set<string>();
  for (const raw of item.changes) {
    const change = object(raw);
    const canonical = path(change?.path);
    const action = patchAction(change?.kind);
    if (!canonical || !action || paths.has(canonical)) return null;
    paths.add(canonical);
    changes.push([canonical, action]);
  }
  return patchProjection(changes);
}

/** Match projections by their content, without treating display IDs as native call IDs. */
export function collectCodexPublicOperations() {
  let thread: string | undefined;
  let started = false;
  let complete = false;
  let invalid = false;
  const completions = new Map<string, string | null>();
  const starts = new Map<string, string | null>();
  const disputed = new Set<string>();
  const shape = (item: RecordValue) =>
    publicProjection({
      ...item,
      status: 'completed',
      ...(item.type === 'command_execution' && { exit_code: 0 }),
    });
  return {
    append(env: RecordValue) {
      if (invalid) return;
      if (!env?.type) {
        invalid = true;
      } else if (
        env.type !== 'thread.started' &&
        env.thread_id !== undefined &&
        env.thread_id !== thread
      ) {
        invalid = true;
      } else if (env.type === 'thread.started') {
        if (thread || !id(env.thread_id)) invalid = true;
        else thread = env.thread_id;
      } else if (env.type === 'turn.started') {
        if (!thread || started) invalid = true;
        started = true;
      } else if (env.type === 'turn.completed') {
        if (!started || complete) invalid = true;
        complete = true;
      } else if (env.type === 'turn.failed') {
        invalid = true;
      } else if (env.type === 'item.started' || env.type === 'item.completed') {
        const item = object(env.item);
        if (!item || (item.type !== 'command_execution' && item.type !== 'file_change')) return;
        if (!started || complete || !id(item.id)) {
          invalid = true;
          return;
        }
        if (env.type === 'item.started') {
          const value = shape(item);
          const previous = starts.get(item.id);
          if (starts.size >= MAX_OPERATIONS || completions.has(item.id)) invalid = true;
          else if (previous !== undefined && previous !== value) {
            if (previous) disputed.add(previous);
            if (value) disputed.add(value);
            starts.set(item.id, null);
          } else starts.set(item.id, value);
          if (disputed.size > MAX_OPERATIONS) invalid = true;
          return;
        }
        const projected = publicProjection(item);
        const previous = completions.get(item.id);
        const start = starts.get(item.id);
        if (completions.size >= MAX_OPERATIONS) invalid = true;
        else if (
          (previous !== undefined && previous !== projected) ||
          (start !== undefined && start !== shape(item))
        ) {
          if (previous) disputed.add(previous);
          if (projected) disputed.add(projected);
          if (start) disputed.add(start);
          completions.set(item.id, null);
        } else completions.set(item.id, projected);
        if (disputed.size > MAX_OPERATIONS) invalid = true;
      }
    },
    reconcile(
      session: string,
      turn: PaginatedTurnEvidence,
      projections: string[],
    ): PaginatedTurnEvidence | undefined {
      if (invalid || thread !== session) return undefined;
      const expected = new Map<string, number>();
      for (const value of projections) expected.set(value, (expected.get(value) ?? 0) + 1);
      const observed = new Map<string, number>();
      for (const value of completions.values()) {
        if (value) observed.set(value, (observed.get(value) ?? 0) + 1);
      }
      const pending = !complete || turn.finishedAt === undefined;
      // Repeated projections have no cross-stream IDs. A multiplicity conflict
      // disputes the whole group while leaving independent projections intact.
      const matched = (value: string) =>
        !disputed.has(value) && expected.has(value) && expected.get(value) === observed.get(value);
      const fullyMatched =
        !pending &&
        disputed.size === 0 &&
        [...starts.keys()].every((key) => completions.has(key)) &&
        completions.size === projections.length &&
        [...expected.keys()].every(matched);
      return {
        ...turn,
        unresolvedWrite: turn.unresolvedWrite || !fullyMatched,
        operations: turn.operations.filter(({ projection }) => projection && matched(projection)),
      };
    },
  };
}

interface Boundary {
  offset?: number;
  notBefore?: number;
}

const DISPLAY_ITEMS = new Set(['UserMessage', 'AgentMessage', 'Plan', 'Reasoning', 'WebSearch']);
const CONTROL_TOOLS = new Set([
  'report_plan',
  'report_progress',
  'report_task_summary',
  'check_messages',
  'acknowledge_messages',
  'memory_list',
  'memory_read',
  'memory_search',
]);

/** Select one invocation from a pinned, complete paginated prefix. No raw fields escape. */
export function collectCodexPaginatedTurn(session: string, boundary: Boundary) {
  let paginated = false;
  let invalid = false;
  let ordinal = 0;
  const resumeOffset = boundary.offset ?? 0;
  let atBoundary = resumeOffset === 0;
  let settingsPreamble = false;
  let turn: string | undefined;
  let startTime = 0;
  let terminal = 0;
  let unresolvedWrite = false;
  let ambiguousInspection = false;
  const operations: TimedOperation[] = [];
  const projections: string[] = [];
  const completed = new Map<string, string>();
  const requested = new Map<string, string>();
  const codeMode = new Map<string, string>();
  const startedItems = new Map<string, string>();
  let activityBytes = 0;
  const addOperation = (operation: TimedOperation) => {
    activityBytes += Buffer.byteLength(JSON.stringify(operation));
    if (activityBytes > MAX_ACTIVITY_BYTES) invalid = true;
    else operations.push(operation);
  };
  return {
    append(env: RecordValue, offset: number) {
      const payload = object(env.payload);
      if (ordinal >= MAX_RECORDS || env.ordinal !== ordinal++) invalid = true;
      if (offset === 0) {
        paginated = env.type === 'session_meta' && payload?.history_mode === 'paginated';
        if (!paginated || payload?.id !== session) invalid = true;
        return;
      }
      if (invalid || offset < resumeOffset) return;
      if (!payload || (!atBoundary && offset !== resumeOffset)) {
        invalid = true;
        return;
      }
      atBoundary = true;
      const observed = typeof env.timestamp === 'string' ? Date.parse(env.timestamp) : NaN;
      if (!time(observed)) {
        invalid = true;
        return;
      }
      if (observed < (boundary.notBefore ?? 0)) return;

      if (env.type === 'event_msg' && payload.type === 'task_started') {
        const attribution = object(payload.turn_attribution);
        if (
          turn ||
          !id(payload.turn_id) ||
          (payload.thread_id !== undefined && payload.thread_id !== session) ||
          payload.root_turn_id !== payload.turn_id ||
          (attribution &&
            (attribution.turn_id !== payload.turn_id ||
              attribution.root_turn_id !== payload.turn_id ||
              attribution.parent_turn_id !== null))
        )
          invalid = true;
        else {
          turn = payload.turn_id;
          startTime = observed;
        }
        return;
      }
      if (!turn) {
        // Codex 0.171.0 writes saved settings before a resumed task start.
        if (
          env.type === 'event_msg' &&
          payload.type === 'thread_settings_applied' &&
          !settingsPreamble
        ) {
          settingsPreamble = true;
          return;
        }
        // The invocation boundary must include the turn start, not a suffix.
        invalid = true;
        return;
      }
      if (terminal || observed < startTime) {
        invalid = true;
        return;
      }
      if (env.type === 'token_usage_record') {
        if (
          payload.thread_id !== session ||
          payload.turn_id !== turn ||
          (payload.root_turn_id !== undefined && payload.root_turn_id !== turn)
        )
          invalid = true;
        return;
      }
      if (env.type === 'response_item') {
        const attribution = object(payload.internal_chat_message_metadata_passthrough);
        if (attribution?.turn_id !== undefined && attribution.turn_id !== turn) {
          invalid = true;
          return;
        }
        const outer =
          !payload.namespace &&
          attribution?.turn_id === turn &&
          ((payload.type === 'custom_tool_call' && payload.name === 'exec') ||
            (payload.type === 'function_call' && payload.name === 'wait'));
        if (outer && id(payload.call_id)) {
          if (codeMode.has(payload.call_id) || codeMode.size >= MAX_OPERATIONS) invalid = true;
          else
            codeMode.set(
              payload.call_id,
              payload.name === 'exec' ? 'custom_tool_call_output' : 'function_call_output',
            );
          return;
        }
        if (
          id(payload.call_id) &&
          codeMode.get(payload.call_id) === payload.type &&
          attribution?.turn_id === turn
        ) {
          codeMode.delete(payload.call_id);
          return;
        }
        if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
          if (!id(payload.call_id) || requested.size >= MAX_OPERATIONS) invalid = true;
          else {
            const digest = signature(payload);
            const previous = requested.get(payload.call_id);
            if (previous && previous !== digest) invalid = true;
            else requested.set(payload.call_id, digest);
          }
        }
        return;
      }
      if (env.type !== 'event_msg') return;
      if (payload.type === 'task_complete') {
        terminal =
          payload.turn_id === turn &&
          payload.root_turn_id === turn &&
          (payload.thread_id === undefined || payload.thread_id === session)
            ? observed
            : 0;
        if (!terminal) invalid = true;
        return;
      }
      if (payload.type === 'turn_aborted') {
        invalid = true;
        return;
      }
      if (
        /^(exec_command|patch_apply|mcp_tool_call)_(begin|end|updated)$/.test(String(payload.type))
      ) {
        unresolvedWrite = true;
        return;
      }
      if (payload.type !== 'item_completed' && payload.type !== 'item_started') return;
      const item = object(payload.item);
      if (
        payload.thread_id !== session ||
        payload.turn_id !== turn ||
        (payload.root_turn_id !== undefined && payload.root_turn_id !== turn) ||
        !item ||
        !id(item.id) ||
        !id(item.type)
      ) {
        invalid = true;
        return;
      }
      if (DISPLAY_ITEMS.has(item.type)) return;
      const started = startedItems.get(item.id);
      if (started && started !== item.type) {
        invalid = true;
        return;
      }
      if (payload.type === 'item_started') {
        if (startedItems.size >= MAX_OPERATIONS || completed.has(item.id)) invalid = true;
        else startedItems.set(item.id, item.type);
        return;
      }
      startedItems.delete(item.id);
      if (
        item.type === 'McpToolCall' &&
        item.server === 'escalation' &&
        CONTROL_TOOLS.has(String(item.tool))
      ) {
        requested.delete(item.id);
        return;
      }
      const start = payload.started_at_ms;
      const end = payload.completed_at_ms;
      if (
        !time(start) ||
        !time(end) ||
        start < startTime ||
        end < start ||
        end > observed ||
        completed.size >= MAX_OPERATIONS
      ) {
        invalid = true;
        return;
      }
      const digest = signature([start, end, item]);
      const previous = completed.get(item.id);
      if (previous) {
        if (previous !== digest) invalid = true;
        return;
      }
      completed.set(item.id, digest);
      requested.delete(item.id);
      if (item.type === 'CommandExecution') {
        const argv = commandArgv(item.command);
        const cwd = guestCwd(item.cwd);
        const projection = argv && completedCommandProjection(argv, item.status, item.exit_code);
        if (projection) projections.push(projection);
        const read = argv && nativeInspection(argv, cwd, true);
        if (!read) {
          unresolvedWrite = true;
          return;
        }
        if (item.status !== 'completed' || item.exit_code !== 0) {
          ambiguousInspection = true;
          return;
        }
        if (!cwd || !read.paths || read.paths.some((p) => !path(p))) {
          ambiguousInspection = true;
          return;
        }
        if (!projection || read.paths.length === 0) return;
        addOperation({
          start,
          end,
          projection,
          activities: read.paths.map((path) => ({
            kind: 'inspection',
            path,
            source: 'shell-command',
          })),
        });
      } else if (item.type === 'FileChange') {
        const activities = patchActivities(item);
        if (!activities) {
          unresolvedWrite = true;
          return;
        }
        const projection = patchProjection(
          activities.flatMap((activity) =>
            activity.kind === 'mutation' ? [[activity.path, activity.action]] : [],
          ),
        );
        projections.push(projection);
        addOperation({ start, end, activities, projection });
      } else {
        unresolvedWrite = true;
      }
    },
    result(): {
      paginated: boolean;
      processHealth?: PaginatedTurnEvidence;
      projections?: string[];
    } {
      if (invalid || !turn) return { paginated };
      // A pinned prefix may end before task_complete. Reconciliation can still
      // verify completed operations, but cannot certify coverage of that turn.
      return {
        paginated,
        processHealth: {
          startedAt: startTime,
          finishedAt: terminal || undefined,
          operations,
          ambiguousInspection,
          unresolvedWrite:
            unresolvedWrite || requested.size > 0 || codeMode.size > 0 || startedItems.size > 0,
        },
        projections,
      };
    },
  };
}
