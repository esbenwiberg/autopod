import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { AgentErrorEvent, RuntimeEvent as AgentEvent } from '@autopod/shared';
import { canonicalModelKey, computeCostWithCache } from '@autopod/shared';
import type { Logger } from 'pino';
import { getOperationEvidence, withOperationEvidence } from '../pods/process-health-evidence.js';
import { canonicalRepositoryPath, nativeInspection } from '../pods/quality-activity.js';
import { classifyProviderError } from './provider-error-classifier.js';
import { isReferenceInput, toolInputSummary, toolResultSummary } from './tool-result-summary.js';

/**
 * Codex CLI JSONL parser.
 *
 * Supports both Codex event channels:
 * - `codex exec --json` emits flat dotted `ThreadEvent` records such as
 *   `thread.started`, `item.completed`, and terminal `turn.completed`.
 * - rollout JSONL stores the internal protocol as envelopes such as
 *   `event_msg` / `response_item` with snake_case payload types.
 *
 * Token usage arrives either in rollout `token_count` events or directly on the
 * public `turn.completed` event. Both terminal shapes are normalized to one
 * AgentCompleteEvent by the runtime.
 * Internal undotted `turn_complete` remains non-terminal because older rollout
 * streams can emit it around intermediate tool turns.
 */

interface CodexEnvelope {
  id?: string;
  msg?: { type?: string; [key: string]: unknown };
  payload?: { type?: string; [key: string]: unknown };
  // Some channels emit flat events without the wrapper; accept both.
  type?: string;
  [key: string]: unknown;
}

interface CodexTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

interface CodexTokenUsageInfo {
  total_token_usage?: CodexTokenUsage;
  last_token_usage?: CodexTokenUsage;
  model_context_window?: number | null;
}

export interface CodexUsageAccumulator {
  accumulatedLastUsage: CodexTokenUsage;
  latestTotalUsage?: CodexTokenUsage;
  seenTokenCounts: Set<string>;
  callCount: number;
  sessionId?: string;
  nativeResponses: Map<string, CodexTokenUsage>;
  nativeUsage: CodexTokenUsage;
  nativeTurnId?: string;
  nativeTurnUsage?: CodexTokenUsage;
  usageIncomplete?: boolean;
  inspectionCalls: Map<string, { paths: string[] | null; command: unknown; cwd: unknown }>;
}

export function createCodexUsageAccumulator(): CodexUsageAccumulator {
  return {
    accumulatedLastUsage: {},
    seenTokenCounts: new Set<string>(),
    callCount: 0,
    nativeResponses: new Map(),
    nativeUsage: {},
    inspectionCalls: new Map(),
  };
}

export function checkedCodexUsage(value: unknown): CodexTokenUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const u = value as Record<string, unknown>;
  const valid = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!valid(u.input_tokens) || !valid(u.output_tokens)) return undefined;
  const cached = u.cached_input_tokens ?? 0;
  if (!valid(cached) || cached > u.input_tokens) return undefined;
  if (!Number.isSafeInteger(u.input_tokens + u.output_tokens)) return undefined;
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cached_input_tokens: cached,
  };
}

function addUsage(target: CodexTokenUsage, usage: CodexTokenUsage): void {
  target.input_tokens = (target.input_tokens ?? 0) + (usage.input_tokens ?? 0);
  target.cached_input_tokens = (target.cached_input_tokens ?? 0) + (usage.cached_input_tokens ?? 0);
  target.output_tokens = (target.output_tokens ?? 0) + (usage.output_tokens ?? 0);
  target.reasoning_output_tokens =
    (target.reasoning_output_tokens ?? 0) + (usage.reasoning_output_tokens ?? 0);
}

function resetUsageAccumulator(state: CodexUsageAccumulator): void {
  state.accumulatedLastUsage = {};
  state.latestTotalUsage = undefined;
  state.seenTokenCounts.clear();
  state.callCount = 0;
}

function accumulatedUsage(state: CodexUsageAccumulator): CodexTokenUsage | undefined {
  if (state.nativeResponses.size > 0) return state.nativeUsage;
  return state.callCount > 0 ? state.accumulatedLastUsage : state.latestTotalUsage;
}

/** Internal Codex lifecycle metadata consumed by CodexRuntime before events reach PodManager. */
export interface CodexTurnAbortedEvent extends AgentErrorEvent {
  codexAbortReason?: string;
  codexTurnId?: string;
}

export interface CodexUsageConflictEvent extends AgentErrorEvent {
  codexUsageConflict: true;
}

type CodexParserEvent = AgentEvent | CodexTurnAbortedEvent | CodexUsageConflictEvent;
function usageConflict(env: CodexEnvelope): CodexUsageConflictEvent {
  return {
    type: 'error',
    timestamp: tsOf(env),
    fatal: true,
    codexUsageConflict: true,
    usageIncomplete: true,
    message:
      'Native Codex usage evidence is missing, invalid or conflicting; stop and retain measured usage.',
  };
}

const MAX_OUTPUT_LEN = 2000;
const MAX_REASONING_LEN = 4000;

function unwrap(env: CodexEnvelope): { type?: string; [key: string]: unknown } | null {
  if (env.msg && typeof env.msg === 'object') return env.msg as { type?: string };
  if (env.payload && typeof env.payload === 'object' && typeof env.payload.type === 'string') {
    return env.payload;
  }
  if (typeof env.type === 'string') return env as { type?: string };
  return null;
}

function tsOf(env: CodexEnvelope): string {
  const top = (env as Record<string, unknown>).timestamp;
  if (typeof top === 'string') return top;
  const inner = env.msg && (env.msg as Record<string, unknown>).timestamp;
  if (typeof inner === 'string') return inner;
  const payload = env.payload && (env.payload as Record<string, unknown>).timestamp;
  if (typeof payload === 'string') return payload;
  return new Date().toISOString();
}

function truncate(s: unknown, max: number): string | undefined {
  if (typeof s !== 'string') return undefined;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function commandToString(cmd: unknown): string {
  if (Array.isArray(cmd)) return cmd.map(String).join(' ');
  if (typeof cmd === 'string') return cmd;
  return '';
}

/**
 * Retain argv separately from the human-readable command.  The latter is
 * intentionally lossy for arrays, so quality consumers must never need to
 * reconstruct shell argument boundaries from it.
 */
function commandInput(command: unknown): Record<string, unknown> {
  const displayCommand = commandToString(command);
  const input: Record<string, unknown> = {};
  if (displayCommand) input.command = displayCommand;
  if (Array.isArray(command)) input.argv = command;
  return input;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function mcpToolName(invocation: Record<string, unknown>): string {
  const rawTool =
    typeof invocation.tool === 'string'
      ? invocation.tool
      : typeof invocation.name === 'string'
        ? invocation.name
        : 'mcp_tool';
  if (rawTool.startsWith('mcp__')) return rawTool;

  const server = typeof invocation.server === 'string' ? invocation.server : '';
  return server ? `mcp__${server}__${rawTool}` : rawTool;
}

function namespacedToolName(name: string, namespace: unknown): string {
  if (name.startsWith('mcp__')) return name;
  if (typeof namespace !== 'string' || !namespace.startsWith('mcp__')) return name;
  return `${namespace.endsWith('__') ? namespace : `${namespace}__`}${name}`;
}

function mcpInput(
  msg: { [key: string]: unknown },
  invocation: Record<string, unknown>,
): Record<string, unknown> {
  const input: Record<string, unknown> = { call_id: msg.call_id };
  if (typeof invocation.server === 'string') input.server = invocation.server;

  const args = parseJsonObject(invocation.arguments ?? msg.arguments);
  if (args) {
    Object.assign(input, args);
  } else if (invocation.arguments !== undefined) {
    input.arguments = invocation.arguments;
  } else if (msg.arguments !== undefined) {
    input.arguments = msg.arguments;
  }

  return toolInputSummary(mcpToolName(invocation), input);
}

function contentToString(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      const record = part as Record<string, unknown>;
      if (typeof record.text === 'string') return record.text;
      if (typeof record.content === 'string') return record.content;
      return '';
    })
    .filter(Boolean);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function completionResult(msg: { [key: string]: unknown }): string {
  if (typeof msg.last_agent_message === 'string' && msg.last_agent_message.length > 0) {
    return msg.last_agent_message;
  }
  return msg.type === 'task_complete' ? 'Codex task complete' : 'Codex turn complete';
}

function completionCostUsd(
  usage: CodexTokenUsage | undefined,
  latestModel: string | null,
  podId: string,
  logger: Logger,
): number | undefined {
  if (latestModel === null) return undefined;
  const key = canonicalModelKey(latestModel);
  if (key === null) {
    logger.warn({
      component: 'codex-stream-parser',
      podId,
      msg: `No pricing entry for model: ${latestModel}`,
    });
    return 0;
  }
  return computeCostWithCache(
    key,
    usage?.input_tokens ?? 0,
    usage?.output_tokens ?? 0,
    usage?.cached_input_tokens ?? 0,
  );
}

function completeEventFromState(
  msg: { [key: string]: unknown },
  env: CodexEnvelope,
  latestUsage: CodexTokenUsage | undefined,
  latestModel: string | null,
  podId: string,
  logger: Logger,
): AgentEvent {
  const inputTokens = latestUsage?.input_tokens;
  const outputTokens = latestUsage?.output_tokens;
  const cachedInputTokens = latestUsage?.cached_input_tokens;
  const costUsd = completionCostUsd(latestUsage, latestModel, podId, logger);
  return {
    type: 'complete',
    timestamp: tsOf(env),
    result: completionResult(msg),
    ...(inputTokens !== undefined && { totalInputTokens: inputTokens }),
    ...(outputTokens !== undefined && { totalOutputTokens: outputTokens }),
    ...(cachedInputTokens !== undefined && { cachedInputTokens }),
    ...(costUsd !== undefined && { costUsd }),
  };
}

function publicItemEvents(
  eventType: 'item.started' | 'item.updated' | 'item.completed',
  item: Record<string, unknown>,
  timestamp: string,
): AgentEvent[] {
  const itemType = typeof item.type === 'string' ? item.type : '';
  const callId = typeof item.id === 'string' ? item.id : undefined;
  const completed = eventType === 'item.completed';
  if (eventType === 'item.updated') return [];

  if (itemType === 'agent_message') {
    if (!completed || typeof item.text !== 'string' || !item.text) return [];
    return [{ type: 'reasoning', timestamp, text: item.text, isRaw: false }];
  }

  if (itemType === 'reasoning') {
    if (!completed) return [];
    const text = truncate(item.text, MAX_REASONING_LEN);
    return text ? [{ type: 'reasoning', timestamp, text, isRaw: false }] : [];
  }

  if (itemType === 'command_execution') {
    if (!completed) {
      const command = commandInput(item.command);
      return Object.keys(command).length > 0
        ? [
            withOperationEvidence(
              {
                type: 'tool_use',
                timestamp,
                tool: 'Bash',
                input: {
                  call_id: callId,
                  ...command,
                  ...(typeof item.workdir === 'string' ? { workdir: item.workdir } : {}),
                  ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
                  ...(typeof item.cwd !== 'string' && typeof item.workdir === 'string'
                    ? { cwd: item.workdir }
                    : {}),
                },
              },
              { kind: 'opaque_write' },
            ),
          ]
        : [];
    }
    const output = toolResultSummary(
      typeof item.aggregated_output === 'string' ? item.aggregated_output : '',
      isReferenceInput(commandInput(item.command)),
    );
    const exit = typeof item.exit_code === 'number' ? ` (exit ${item.exit_code})` : '';
    return [
      withOperationEvidence(
        {
          type: 'tool_use',
          timestamp,
          tool: 'Bash',
          input: { call_id: callId },
          output: truncate(`${output}${exit}`, MAX_OUTPUT_LEN) ?? '',
        },
        { kind: 'opaque_write' },
      ),
    ];
  }

  if (itemType === 'mcp_tool_call') {
    const server = typeof item.server === 'string' ? item.server : '';
    const tool = typeof item.tool === 'string' ? item.tool : 'mcp_tool';
    const input = parseJsonObject(item.arguments) ?? {};
    const qualifiedTool = server ? `mcp__${server}__${tool}` : tool;
    if (!completed) {
      return [
        {
          type: 'tool_use',
          timestamp,
          tool: qualifiedTool,
          input: toolInputSummary(qualifiedTool, {
            call_id: callId,
            ...(server ? { server } : {}),
            ...input,
          }),
        },
      ];
    }
    const result = item.error ?? item.result ?? null;
    return [
      {
        type: 'tool_use',
        timestamp,
        tool: qualifiedTool,
        input: toolInputSummary(qualifiedTool, {
          call_id: callId,
          ...(server ? { server } : {}),
          ...input,
        }),
        output: truncate(toolResultSummary(result), MAX_OUTPUT_LEN),
      },
    ];
  }

  if (itemType === 'file_change' && completed && Array.isArray(item.changes)) {
    if (item.status === 'failed' || item.status === 'declined') {
      return [
        withOperationEvidence(
          { type: 'tool_use', timestamp, tool: 'apply_patch', input: { call_id: callId } },
          { kind: 'opaque_write' },
        ),
      ];
    }
    return item.changes.flatMap((rawChange) => {
      if (!rawChange || typeof rawChange !== 'object') return [];
      const change = rawChange as Record<string, unknown>;
      if (typeof change.path !== 'string') return [];
      const action: 'create' | 'modify' | 'delete' =
        change.kind === 'add' ? 'create' : change.kind === 'delete' ? 'delete' : 'modify';
      return [
        withOperationEvidence(
          { type: 'file_change', timestamp, path: change.path, action },
          { kind: 'opaque_write' },
        ),
      ];
    });
  }

  if (itemType === 'web_search') {
    return [
      {
        type: 'tool_use',
        timestamp,
        tool: 'WebSearch',
        input: { call_id: callId, query: item.query, action: item.action },
      },
    ];
  }

  if (itemType === 'error' && completed) {
    const message = typeof item.message === 'string' ? item.message : 'Codex item error';
    return [{ type: 'error', timestamp, message, fatal: false }];
  }

  return [];
}

function mapFunctionCall(msg: { [key: string]: unknown }, ts: string): AgentEvent | null {
  const callId = typeof msg.call_id === 'string' ? msg.call_id : undefined;
  const rawName = typeof msg.name === 'string' ? msg.name : 'tool';
  const name = namespacedToolName(rawName, msg.namespace);
  const args = parseJsonObject(msg.arguments) ?? parseJsonObject(msg.input);
  const input: Record<string, unknown> = { call_id: callId };

  if (args) {
    Object.assign(input, args);
  } else if (typeof msg.input === 'string') {
    input.input = truncate(msg.input, MAX_OUTPUT_LEN);
  } else if (typeof msg.arguments === 'string') {
    input.arguments = truncate(msg.arguments, MAX_OUTPUT_LEN);
  }

  if (name === 'exec_command') {
    const rawCommand = input.cmd ?? input.command;
    Object.assign(input, commandInput(rawCommand));
    if (typeof input.workdir === 'string' && typeof input.cwd !== 'string') {
      input.cwd = input.workdir;
    }
    return withOperationEvidence(
      { type: 'tool_use', timestamp: ts, tool: 'Bash', input },
      callId
        ? { kind: 'operation_requested', operation: 'command', callId }
        : { kind: 'opaque_write' },
    );
  }

  const event = {
    type: 'tool_use' as const,
    timestamp: ts,
    tool: name,
    input: toolInputSummary(name, input),
  };
  return name === 'apply_patch' && callId
    ? withOperationEvidence(event, { kind: 'operation_requested', operation: 'patch', callId })
    : event;
}

function mapFunctionOutput(msg: { [key: string]: unknown }, ts: string): AgentEvent {
  const output = toolResultSummary(msg.output ?? null);
  return {
    type: 'tool_use',
    timestamp: ts,
    tool: 'tool',
    input: { call_id: msg.call_id },
    output: truncate(output, MAX_OUTPUT_LEN) ?? '',
  };
}

/**
 * Map a single Codex event payload (the unwrapped `msg`) to an AgentEvent.
 * Stateless — token accumulation and turn-completion stitching live in
 * `parse()` because they require carrying state across events.
 */
function mapEvent(event: CodexEnvelope, podId: string, logger?: Logger): CodexParserEvent | null {
  const msg = unwrap(event);
  if (!msg || typeof msg.type !== 'string') return null;
  const ts = tsOf(event);

  switch (msg.type) {
    case 'session_meta': {
      const payload = msg.payload as Record<string, unknown> | undefined;
      const base = { type: 'status' as const, timestamp: ts, message: 'Codex session ready' };
      return typeof payload?.id === 'string' ? { ...base, sessionId: payload.id } : base;
    }

    case 'session_configured': {
      const base = { type: 'status' as const, timestamp: ts, message: 'Codex session ready' };
      return typeof msg.session_id === 'string' ? { ...base, sessionId: msg.session_id } : base;
    }

    case 'thread.started': {
      const base = { type: 'status' as const, timestamp: ts, message: 'Codex session ready' };
      return typeof msg.thread_id === 'string' ? { ...base, sessionId: msg.thread_id } : base;
    }

    case 'task_started':
    case 'turn_started':
    case 'turn.started':
      return { type: 'status', timestamp: ts, message: 'Codex turn started' };

    case 'agent_message': {
      const message = typeof msg.message === 'string' ? msg.message : '';
      if (!message) return null;
      return { type: 'reasoning', timestamp: ts, text: message, isRaw: false };
    }

    case 'message': {
      if (msg.role !== 'assistant') return null;
      const message = contentToString(msg.content);
      if (!message) return null;
      return { type: 'reasoning', timestamp: ts, text: message, isRaw: false };
    }

    case 'agent_reasoning': {
      const text = truncate(msg.text, MAX_REASONING_LEN);
      if (!text) return null;
      return { type: 'reasoning', timestamp: ts, text, isRaw: false };
    }

    case 'agent_reasoning_raw_content': {
      const text =
        truncate(msg.text, MAX_REASONING_LEN) ?? truncate(msg.content, MAX_REASONING_LEN);
      if (!text) return null;
      return { type: 'reasoning', timestamp: ts, text, isRaw: true };
    }

    case 'exec_command_begin': {
      const input: Record<string, unknown> = {
        call_id: msg.call_id,
        ...commandInput(msg.command),
      };
      if (typeof msg.workdir === 'string') input.workdir = msg.workdir;
      if (typeof msg.cwd === 'string') input.cwd = msg.cwd;
      else if (typeof msg.workdir === 'string') input.cwd = msg.workdir;
      return { type: 'tool_use', timestamp: ts, tool: 'Bash', input };
    }

    case 'exec_command_end': {
      // Real fields vary slightly across Codex versions — pull whatever's
      // present. `aggregated_output` is the most informative when set;
      // fall back to stdout/stderr concatenation, then formatted_output.
      const stdout = typeof msg.stdout === 'string' ? msg.stdout : '';
      const stderr = typeof msg.stderr === 'string' ? msg.stderr : '';
      const aggregated =
        typeof msg.aggregated_output === 'string'
          ? msg.aggregated_output
          : typeof msg.formatted_output === 'string'
            ? msg.formatted_output
            : [stdout, stderr].filter(Boolean).join('\n');
      const exit = typeof msg.exit_code === 'number' ? ` (exit ${msg.exit_code})` : '';
      const out = `${aggregated}${exit}`;
      return {
        type: 'tool_use',
        timestamp: ts,
        tool: 'Bash',
        input: { call_id: msg.call_id },
        output: truncate(out, MAX_OUTPUT_LEN) ?? '',
      };
    }

    case 'mcp_tool_call_begin': {
      const inv = (msg.invocation as Record<string, unknown> | undefined) ?? {};
      return {
        type: 'tool_use',
        timestamp: ts,
        tool: mcpToolName(inv),
        input: mcpInput(msg, inv),
      };
    }

    case 'mcp_tool_call_end': {
      const inv = (msg.invocation as Record<string, unknown> | undefined) ?? {};
      const result = msg.result;
      return {
        type: 'tool_use',
        timestamp: ts,
        tool: mcpToolName(inv),
        input: mcpInput(msg, inv),
        output: truncate(toolResultSummary(result), MAX_OUTPUT_LEN),
      };
    }

    case 'function_call':
    case 'custom_tool_call':
      return mapFunctionCall(msg, ts);

    case 'function_call_output':
    case 'custom_tool_call_output':
      return mapFunctionOutput(msg, ts);

    case 'web_search_begin':
      return {
        type: 'tool_use',
        timestamp: ts,
        tool: 'WebSearch',
        input: { call_id: msg.call_id },
      };

    case 'web_search_end':
      return {
        type: 'tool_use',
        timestamp: ts,
        tool: 'WebSearch',
        input: { call_id: msg.call_id, query: msg.query },
      };

    case 'image_generation_begin':
      return {
        type: 'tool_use',
        timestamp: ts,
        tool: 'ImageGeneration',
        input: { call_id: msg.call_id },
      };

    case 'image_generation_end':
      return {
        type: 'tool_use',
        timestamp: ts,
        tool: 'ImageGeneration',
        input: { call_id: msg.call_id },
        output: truncate(typeof msg.result === 'string' ? msg.result : undefined, MAX_OUTPUT_LEN),
      };

    case 'warning': {
      const message = typeof msg.message === 'string' ? msg.message : 'Codex warning';
      return { type: 'status', timestamp: ts, message: `Warning: ${message}` };
    }

    case 'error': {
      const message = typeof msg.message === 'string' ? msg.message : 'Codex error';
      // codex exec --json reports reconnect progress as a top-level error.
      // Retain the counter and omit the provider-supplied detail.
      if (msg === event) {
        const reconnect = /^(Reconnecting\.\.\. [1-9]\d*\/[1-9]\d*)(?: \([\s\S]+\))?$/.exec(
          message,
        );
        if (reconnect?.[1]) {
          return { type: 'status', timestamp: ts, message: reconnect[1] };
        }
      }
      const classification = classifyProviderError('codex', {
        message,
        code: msg.code,
        status: msg.status,
        retryAfter: msg.retry_after,
      });
      return {
        type: 'error',
        timestamp: ts,
        message: classification.sanitizedMessage,
        fatal: true,
        classification,
      };
    }

    case 'turn_aborted': {
      const message = typeof msg.message === 'string' ? msg.message : 'Codex turn aborted';
      const classification = classifyProviderError('codex', {
        message,
        code: msg.code,
        status: msg.status,
        retryAfter: msg.retry_after,
      });
      return {
        type: 'error',
        timestamp: ts,
        message: classification.sanitizedMessage,
        fatal: true,
        classification,
        ...(typeof msg.reason === 'string' ? { codexAbortReason: msg.reason } : {}),
        ...(typeof msg.turn_id === 'string' ? { codexTurnId: msg.turn_id } : {}),
      } satisfies CodexTurnAbortedEvent;
    }

    // Stateful events handled in `parse()` — `mapEvent` returns null so a
    // single-event-mapping caller treats them as a no-op rather than emitting
    // half-formed output.
    case 'token_count':
    case 'turn_complete':
    case 'task_complete':
    case 'patch_apply_end': // yields one file_change per file — handled in parse()
    case 'event_msg':
    case 'response_item':
    case 'turn_context':
      return null;

    // High-frequency or interactive variants we deliberately ignore. Listing
    // them explicitly so unknown-type logging stays useful.
    case 'agent_message_delta':
    case 'agent_reasoning_delta':
    case 'agent_reasoning_raw_content_delta':
    case 'patch_apply_begin':
    case 'patch_apply_updated':
    case 'exec_command_output_delta':
    case 'exec_approval_request':
    case 'apply_patch_approval_request':
    case 'request_permissions':
    case 'request_user_input':
    case 'elicitation_request':
    case 'thread_name_updated':
    case 'thread_goal_updated':
    case 'thread_rolled_back':
    case 'context_compacted':
    case 'model_reroute':
    case 'shutdown_complete':
      return null;

    default:
      logger?.debug({
        component: 'codex-stream-parser',
        podId,
        msg: `Unknown Codex event type: ${msg.type}`,
      });
      return null;
  }
}

/**
 * Parse `codex exec --json` JSONL into `AgentEvent` stream.
 *
 * Carries token snapshots forward and folds them into the terminal event so
 * telemetry persists via the same pod-manager accumulator that handles Claude
 * usage. `modelHint` supplies pricing context for the public stream, which does
 * not include the selected model on `turn.completed`.
 *
 * Malformed lines are warned-and-skipped — never fatal.
 */
async function* parse(
  stream: Readable,
  podId: string,
  logger: Logger,
  modelHint?: string,
  usageState: CodexUsageAccumulator = createCodexUsageAccumulator(),
  observeFrame?: (frame: CodexEnvelope) => void,
): AsyncIterable<CodexParserEvent> {
  const rl = createInterface({ input: stream });
  let latestModel: string | null = modelHint && modelHint !== 'auto' ? modelHint : null;
  let latestAgentMessage: string | undefined;
  const referenceCalls = new Set<string>();
  const activity = (event: CodexParserEvent): CodexParserEvent => {
    if (event.type !== 'tool_use') return event;
    const input = event.input;
    const callId = typeof input.call_id === 'string' ? input.call_id : undefined;
    const reference = isReferenceInput(input) || input.reference === 'admitted reference';
    if (callId && reference) referenceCalls.add(callId);
    const privateOutput =
      event.output !== undefined &&
      (reference || (callId !== undefined && referenceCalls.has(callId)));
    if (privateOutput && callId) referenceCalls.delete(callId);
    const presented = {
      ...event,
      input: toolInputSummary(event.tool, input),
      ...(privateOutput ? { output: toolResultSummary(event.output, true) } : {}),
    };
    const evidence = getOperationEvidence(event);
    return evidence ? withOperationEvidence(presented, evidence) : presented;
  };

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let env: CodexEnvelope;
    try {
      env = JSON.parse(trimmed);
    } catch {
      observeFrame?.({});
      logger.warn({
        component: 'codex-stream-parser',
        podId,
        msg: `Failed to parse JSONL line: ${toolResultSummary(trimmed).slice(0, 200)}`,
      });
      continue;
    }
    observeFrame?.(env);

    const sessionId =
      env.type === 'session_meta'
        ? env.payload?.id
        : env.type === 'thread.started'
          ? env.thread_id
          : undefined;
    if (typeof sessionId === 'string' && sessionId) {
      if (usageState.sessionId && usageState.sessionId !== sessionId) {
        resetUsageAccumulator(usageState);
        usageState.nativeResponses.clear();
        usageState.nativeUsage = {};
        usageState.nativeTurnId = undefined;
        usageState.nativeTurnUsage = undefined;
        usageState.inspectionCalls.clear();
      }
      usageState.sessionId = sessionId;
    }

    if (env.type === 'turn_context' && typeof env.payload?.model === 'string') {
      latestModel = env.payload.model;
    }

    const msg = unwrap(env);
    if (!msg || typeof msg.type !== 'string') continue;

    if (msg.type === 'task_started') {
      if (usageState.nativeResponses.size > 0) {
        if (msg.turn_id !== usageState.nativeTurnId) {
          yield usageConflict(env);
          return;
        }
        // The final metadata drain can overtake the same turn's queued start.
      } else {
        resetUsageAccumulator(usageState);
        usageState.nativeTurnId = typeof msg.turn_id === 'string' ? msg.turn_id : undefined;
        usageState.nativeTurnUsage = undefined;
      }
    }

    if (msg.type === 'session_configured' && typeof msg.model === 'string') {
      latestModel = msg.model;
    }

    if (env.type === 'token_usage_record') {
      // Codex 0.160+ records each provider response BEFORE awaiting its tool calls.
      // The later token_count is a compatibility projection of the same spend.
      const record = env.payload;
      const usage = checkedCodexUsage(record?.usage);
      const responseId = record?.response_id;
      const threadId = record?.thread_id;
      if (
        !usage ||
        typeof responseId !== 'string' ||
        !responseId ||
        typeof threadId !== 'string' ||
        threadId !== usageState.sessionId
      ) {
        usageState.usageIncomplete = true;
        yield usageConflict(env);
        return;
      }
      const turnId = record?.turn_id;
      if (
        typeof turnId !== 'string' ||
        !turnId ||
        (usageState.nativeTurnId && turnId !== usageState.nativeTurnId)
      ) {
        yield usageConflict(env);
        return;
      }
      const prior = usageState.nativeResponses.get(responseId);
      if (prior) {
        if (JSON.stringify(prior) !== JSON.stringify(usage)) {
          usageState.usageIncomplete = true;
          yield usageConflict(env);
          return;
        }
        continue;
      }
      usageState.nativeTurnId = turnId;
      const declared = checkedCodexUsage(record?.turn_token_usage);
      const priorDeclared = usageState.nativeTurnUsage;
      if (
        declared &&
        (!priorDeclared ||
          (['input_tokens', 'output_tokens', 'cached_input_tokens'] as const).every(
            (key) => (declared[key] ?? 0) >= (priorDeclared[key] ?? 0),
          ))
      )
        usageState.nativeTurnUsage = declared;
      usageState.nativeResponses.set(responseId, usage);
      addUsage(usageState.nativeUsage, usage);
      const measured = checkedCodexUsage(usageState.nativeUsage);
      if (!measured) {
        yield usageConflict(env);
        return;
      }
      yield {
        type: 'usage',
        timestamp: tsOf(env),
        // CodexRuntime replaces this with its invocation-owned ID.
        usageSegmentId: 'codex-parser',
        usageSequence: usageState.nativeResponses.size,
        sessionId: threadId,
        totalInputTokens: measured.input_tokens ?? 0,
        totalOutputTokens: measured.output_tokens ?? 0,
        cachedInputTokens: measured.cached_input_tokens ?? 0,
        ...(latestModel && canonicalModelKey(latestModel)
          ? { costUsd: completionCostUsd(measured, latestModel, podId, logger) }
          : {}),
      };
      continue;
    }

    if (msg.type === 'token_count') {
      if (usageState.nativeResponses.size > 0) continue;
      const info = msg.info as CodexTokenUsageInfo | undefined;
      if (info?.total_token_usage) usageState.latestTotalUsage = info.total_token_usage;
      if (info?.last_token_usage) {
        const key = JSON.stringify({
          timestamp: env.timestamp ?? null,
          id: env.id ?? null,
          usage: info.last_token_usage,
        });
        if (!usageState.seenTokenCounts.has(key)) {
          usageState.seenTokenCounts.add(key);
          addUsage(usageState.accumulatedLastUsage, info.last_token_usage);
          usageState.callCount += 1;
        }
      }
      continue;
    }

    if (
      msg.type === 'item.started' ||
      msg.type === 'item.updated' ||
      msg.type === 'item.completed'
    ) {
      const item = msg.item as Record<string, unknown> | undefined;
      if (!item) continue;
      if (
        msg.type === 'item.completed' &&
        item.type === 'agent_message' &&
        typeof item.text === 'string' &&
        item.text.length > 0
      ) {
        latestAgentMessage = item.text;
      }
      for (const event of publicItemEvents(msg.type, item, tsOf(env))) {
        yield activity(event);
      }
      continue;
    }

    if (msg.type === 'turn.completed') {
      const usage = msg.usage as CodexTokenUsage | undefined;
      yield completeEventFromState(
        {
          type: 'turn.completed',
          ...(latestAgentMessage ? { last_agent_message: latestAgentMessage } : {}),
        },
        env,
        usage,
        latestModel,
        podId,
        logger,
      );
      latestAgentMessage = undefined;
      resetUsageAccumulator(usageState);
      continue;
    }

    if (msg.type === 'turn.failed') {
      const error = msg.error as Record<string, unknown> | undefined;
      const message = typeof error?.message === 'string' ? error.message : 'Codex turn failed';
      const classification = classifyProviderError('codex', {
        message,
        code: error?.code ?? error?.type,
        status: error?.status,
        retryAfter: error?.retry_after,
      });
      yield {
        type: 'error',
        timestamp: tsOf(env),
        message: classification.sanitizedMessage,
        fatal: true,
        classification,
      };
      continue;
    }

    if (msg.type === 'patch_apply_end') {
      const changes = parseJsonObject(msg.changes);
      const callId = typeof msg.call_id === 'string' && msg.call_id ? msg.call_id : null;
      if (msg.success === false || !changes) {
        // A failed patch can have partial side effects. Keep failure evidence
        // without claiming a File mutation.
        yield withOperationEvidence(
          {
            type: 'tool_use',
            timestamp: tsOf(env),
            tool: 'apply_patch',
            input: { call_id: callId },
          },
          { kind: 'opaque_write' },
        );
      } else {
        const ts = tsOf(env);
        for (const [filePath, rawChange] of Object.entries(changes)) {
          const change = parseJsonObject(rawChange);
          const ct = change?.type;
          const action: 'create' | 'modify' | 'delete' =
            ct === 'add' || ct === 'create' ? 'create' : ct === 'delete' ? 'delete' : 'modify';
          const path = filePath.startsWith('/') ? canonicalRepositoryPath(filePath) : null;
          if (
            msg.success === true &&
            ct === 'update' &&
            change?.unified_diff === '' &&
            !change.move_path
          )
            continue;
          const proven =
            msg.success === true &&
            path &&
            callId &&
            (ct === 'delete' ||
              (ct === 'update' &&
                !change?.move_path &&
                typeof change?.unified_diff === 'string' &&
                /^@@ .* @@/m.test(change.unified_diff)));
          yield withOperationEvidence(
            { type: 'file_change', timestamp: ts, path: filePath, action },
            proven && path && callId
              ? {
                  kind: 'activity',
                  codexPatch: true,
                  activity: { kind: 'mutation', source: 'file-change', path, action, callId },
                }
              : { kind: 'opaque_write' },
          );
        }
      }
      continue;
    }

    if (msg.type === 'turn_complete') {
      yield {
        type: 'status',
        timestamp: tsOf(env),
        message: 'Codex turn complete',
      };
      continue;
    }

    if (msg.type === 'task_complete') {
      if (
        usageState.nativeResponses.size > 0 &&
        (!usageState.nativeTurnId ||
          !usageState.nativeTurnUsage ||
          (['input_tokens', 'output_tokens', 'cached_input_tokens'] as const).some(
            (key) => usageState.nativeTurnUsage?.[key] !== (usageState.nativeUsage[key] ?? 0),
          ))
      ) {
        // task_complete establishes turn completion, not the disputed aggregate.
        // Prior measured checkpoints stand; charge no unverified remainder.
        yield {
          type: 'complete',
          timestamp: tsOf(env),
          result: completionResult(msg),
          usageSegmentId: 'codex-parser',
          usageIncomplete: true,
        };
        resetUsageAccumulator(usageState);
        continue;
      }
      const complete = completeEventFromState(
        msg,
        env,
        accumulatedUsage(usageState),
        latestModel,
        podId,
        logger,
      );
      yield {
        ...complete,
        ...(usageState.usageIncomplete ? { usageIncomplete: true } : {}),
        ...(usageState.nativeResponses.size > 0 ? { usageSegmentId: 'codex-parser' } : {}),
      };
      resetUsageAccumulator(usageState);
      continue;
    }

    const mapped = mapEvent(env, podId, logger);
    if (!mapped) continue;
    const callId = typeof msg.call_id === 'string' && msg.call_id ? msg.call_id : null;
    if (msg.type === 'exec_command_begin') {
      const cwd = msg.cwd ?? msg.workdir;
      const inspection = nativeInspection(msg.command, cwd);
      if (callId && inspection && !usageState.inspectionCalls.has(callId)) {
        usageState.inspectionCalls.set(callId, { ...inspection, command: msg.command, cwd });
        withOperationEvidence(mapped, { kind: 'inspection_started', callId });
      } else {
        withOperationEvidence(mapped, { kind: 'opaque_write' });
      }
    } else if (msg.type === 'exec_command_end') {
      const inspection = callId ? usageState.inspectionCalls.get(callId) : undefined;
      if (callId) usageState.inspectionCalls.delete(callId);
      if (inspection && callId) {
        const cwd = msg.cwd ?? msg.workdir;
        const consistent =
          (msg.command === undefined ||
            JSON.stringify(msg.command) === JSON.stringify(inspection.command)) &&
          (cwd === undefined || cwd === inspection.cwd);
        withOperationEvidence(
          mapped,
          consistent
            ? {
                kind: 'inspection_finished',
                callId,
                paths: msg.exit_code === 0 ? inspection.paths : null,
              }
            : { kind: 'opaque_write' },
        );
      } else {
        withOperationEvidence(mapped, { kind: 'opaque_write' });
      }
    }
    yield activity(mapped);
  }
}

export const CodexStreamParser = { parse, mapEvent } as const;
