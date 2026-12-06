import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { AgentEvent, ClaudeResultUsageEvent, RuntimeEvent } from '@autopod/shared';
import type { Logger } from 'pino';
import { withOperationEvidence } from '../pods/process-health-evidence.js';
import { canonicalRepositoryPath } from '../pods/quality-activity.js';
import { classifyProviderError } from './provider-error-classifier.js';
import { isReferenceInput, toolInputSummary, toolResultSummary } from './tool-result-summary.js';

/**
 * Claude CLI `--output-format stream-json` event shape.
 * Each line is an NDJSON object with a `type` field.
 *
 * NOTE: `assistant` and `user` events nest their content under `event.message.content`,
 * NOT at the top-level `event.content`.
 */
interface ClaudeStreamContentBlock {
  type: string;
  text?: string;
  name?: string;
  id?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  // tool_result content can be a plain string or an array of content blocks
  content?: string | ClaudeStreamContentBlock[];
  is_error?: boolean;
  thinking?: string;
}

interface ClaudeStreamMessage {
  role?: string;
  content?: ClaudeStreamContentBlock[];
}

interface ClaudeToolUseResult {
  file?: { filePath?: string };
  stdout?: string;
  stderr?: string;
  interrupted?: boolean;
}

export interface ClaudeStreamEvent {
  type: string;
  subtype?: string;
  // Claude CLI's stream-json wire format — `session_id`, not `pod_id`. The
  // sessions→pods rename (#87) blanket-replaced this and broke --resume
  // capture: every recovery fell back to a fresh spawn because the parsed
  // event always had `pod_id: undefined`.
  session_id?: string;
  message?: ClaudeStreamMessage;
  tool_use_result?: ClaudeToolUseResult;
  result?: string;
  is_error?: boolean;
  error?: {
    message?: string;
    type?: string;
    code?: string;
    status?: number;
    retry_after?: string;
  };
  [key: string]: unknown;
}

/** Built-in Claude tools whose output we map to AgentFileChangeEvent. */
const BUILTIN_FILE_CHANGE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);

/** MCP tools known to mutate files. */
const MCP_FILE_MODIFY_TOOLS = new Set([
  'mcp__serena__replace_content',
  'mcp__serena__replace_symbol_body',
  'mcp__serena__insert_after_symbol',
  'mcp__serena__insert_before_symbol',
]);

function stringField(input: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function observedNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function observedTokens(value: unknown): number | undefined {
  const count = observedNumber(value);
  return Number.isSafeInteger(count) ? count : undefined;
}

function resultCost(models: unknown): number | undefined {
  if (!models || typeof models !== 'object' || Array.isArray(models)) return undefined;
  let cost = 0;
  for (const model of Object.values(models as Record<string, unknown>)) {
    if (!model || typeof model !== 'object' || !('costUSD' in model)) return undefined;
    const entry = observedNumber(model.costUSD);
    if (entry === undefined) return undefined;
    cost += entry;
  }
  return observedNumber(cost);
}

function resultUsage(
  event: ClaudeStreamEvent,
  sessionId: string | undefined,
  resumedSessionId: string | undefined,
): ClaudeResultUsageEvent {
  const usage = event.usage as Record<string, unknown> | undefined;
  const tokens = (key: string) => observedTokens(usage?.[key]) ?? observedTokens(event[key]);
  const direct = tokens('input_tokens');
  const cachedInputTokens = tokens('cache_read_input_tokens');
  const cacheCreationInputTokens = tokens('cache_creation_input_tokens');
  const totalInputTokens =
    direct !== undefined ||
    cachedInputTokens !== undefined ||
    cacheCreationInputTokens !== undefined
      ? observedTokens((direct ?? 0) + (cachedInputTokens ?? 0) + (cacheCreationInputTokens ?? 0))
      : undefined;
  return {
    type: 'claude_result_usage',
    timestamp: new Date().toISOString(),
    sessionId,
    freshSession: resumedSessionId === undefined || sessionId !== resumedSessionId,
    cumulativeCostUsd: observedNumber(event.total_cost_usd),
    resultCostUsd: resultCost(event.model_usage_since_last_result),
    totalInputTokens,
    totalOutputTokens: tokens('output_tokens'),
    cachedInputTokens,
    cacheCreationInputTokens,
  };
}

function fileChangePath(input: Record<string, unknown>): string {
  return stringField(input, ['file_path', 'path', 'relative_path']) ?? 'unknown';
}

/**
 * Parses NDJSON output from `claude --output-format stream-json` into
 * normalized AgentEvent types. Same pattern as CodexStreamParser.
 */
// biome-ignore lint/complexity/noStaticOnlyClass: used as a namespace with static methods matching CodexStreamParser pattern
export class ClaudeStreamParser {
  /**
   * @param observe Optional raw-frame observer, called synchronously for every
   *   parsed NDJSON frame (in stream order, before its mapped event is yielded).
   *   Lets the runtime track frames that map to no AgentEvent, such as Claude's
   *   background-task lifecycle (`system/task_*`, `background_tasks_changed`).
   */
  static async *parse(
    stream: Readable,
    podId: string,
    logger: Logger,
    observe?: (raw: ClaudeStreamEvent) => void,
    resumedSessionId?: string,
  ): AsyncIterable<RuntimeEvent> {
    const rl = createInterface({ input: stream });
    const referenceReads = new Set<string>();
    const pendingReads = new Map<string, string | null>();
    const resultIds = new Set<string>();
    let sessionId = resumedSessionId;

    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let event: ClaudeStreamEvent;
      try {
        event = JSON.parse(trimmed);
      } catch {
        // Non-JSON line — emit as a visible status event so it shows up in the TUI
        logger.info({
          component: 'claude-stream-parser',
          podId,
          raw: toolResultSummary(trimmed).slice(0, 500),
          msg: 'Non-JSON stdout line from claude',
        });
        yield {
          type: 'status',
          timestamp: new Date().toISOString(),
          message: `[stdout] ${toolResultSummary(trimmed).slice(0, 500)}`,
        };
        continue;
      }
      if (!event || typeof event !== 'object') continue;
      if (event.type === 'result' && typeof event.uuid === 'string') {
        if (resultIds.has(event.uuid)) continue;
        resultIds.add(event.uuid);
      }
      observe?.(event);
      if (
        event.type === 'system' &&
        event.subtype === 'init' &&
        typeof event.session_id === 'string'
      )
        sessionId = event.session_id;
      if (event.type === 'result') {
        const observation = resultUsage(event, event.session_id ?? sessionId, resumedSessionId);
        // Startup failures can emit zero counters before loading any conversation.
        // They are not a reliable baseline for a later resume.
        if (
          !event.is_error ||
          observation.cumulativeCostUsd ||
          observation.resultCostUsd ||
          observation.totalInputTokens ||
          observation.totalOutputTokens
        )
          yield observation;
      }

      if (event.type === 'assistant') {
        const ts = new Date().toISOString();
        const content = event.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_use' && block.id && isReferenceInput(block.input ?? {}))
              referenceReads.add(block.id);
            const mapped = ClaudeStreamParser.mapContentBlock(block, ts);
            if (!mapped) continue;
            if (block.type === 'tool_use' && block.name === 'Read' && block.id) {
              const path = block.input?.file_path;
              pendingReads.set(
                block.id,
                typeof path === 'string' && path.startsWith('/')
                  ? canonicalRepositoryPath(path)
                  : null,
              );
              withOperationEvidence(mapped, { kind: 'inspection_started', callId: block.id });
            }
            yield mapped;
          }
        }
        continue;
      }

      const referenceContent =
        event.type === 'user' &&
        event.message?.content?.some(
          (block) =>
            block.type === 'tool_result' &&
            !!block.tool_use_id &&
            referenceReads.delete(block.tool_use_id),
        );
      const mapped = ClaudeStreamParser.mapEvent(event, podId, logger, referenceContent);
      if (!mapped) continue;
      if (event.type === 'user') {
        const result = event.message?.content?.find((block) => block.type === 'tool_result');
        const callId = result?.tool_use_id;
        if (callId && pendingReads.has(callId)) {
          const path = pendingReads.get(callId);
          pendingReads.delete(callId);
          withOperationEvidence(mapped, {
            kind: 'inspection_finished',
            callId,
            paths: result.is_error !== true && result.content !== undefined && path ? [path] : null,
            source: 'native-tool',
          });
        }
      }
      yield mapped;
    }
  }

  /**
   * Map a single assistant content block to an AgentEvent.
   *
   * Handles: thinking → AgentReasoningEvent, text → AgentStatusEvent,
   * tool_use → AgentFileChangeEvent or AgentToolUseEvent.
   */
  static mapContentBlock(block: ClaudeStreamContentBlock, ts: string): AgentEvent | null {
    if (block.type === 'thinking' && block.thinking) {
      return { type: 'reasoning', timestamp: ts, text: block.thinking, isRaw: false };
    }
    if (block.type === 'text' && block.text) {
      return { type: 'status', timestamp: ts, message: block.text.slice(0, 2000) };
    }
    if (block.type === 'tool_use' && block.name) {
      if (BUILTIN_FILE_CHANGE_TOOLS.has(block.name) || MCP_FILE_MODIFY_TOOLS.has(block.name)) {
        const input = block.input ?? {};
        return {
          type: 'file_change',
          timestamp: ts,
          path: fileChangePath(input),
          action: block.name === 'Write' ? 'create' : 'modify',
        };
      }
      return {
        type: 'tool_use',
        timestamp: ts,
        tool: block.name,
        input: toolInputSummary(block.name, block.input ?? {}),
      };
    }
    return null;
  }

  /**
   * Map a Claude stream-json event to an AgentEvent.
   *
   * Event mapping:
   * - system (subtype init)    → AgentStatusEvent (captures session_id)
   * - assistant                → handled by parse() via mapContentBlock (not here)
   * - tool_result              → AgentToolUseEvent with output
   * - result                   → AgentCompleteEvent
   * - error                    → AgentErrorEvent
   */
  static mapEvent(
    event: ClaudeStreamEvent,
    podId: string,
    logger?: Logger,
    referenceContent = false,
  ): AgentEvent | null {
    const ts = new Date().toISOString();

    switch (event.type) {
      case 'system': {
        if (event.subtype === 'init') {
          return {
            type: 'status',
            timestamp: ts,
            message: `Claude pod initialized${event.session_id ? ` (${event.session_id})` : ''}`,
            sessionId: event.session_id,
          };
        }
        return null;
      }

      case 'user': {
        // Tool results arrive as user messages with tool_result content blocks.
        // The tool output is also available at event.tool_use_result.stdout for convenience.
        const userContent = event.message?.content;
        if (!userContent || !Array.isArray(userContent)) return null;

        const toolResultBlock = userContent.find((b) => b.type === 'tool_result');
        if (!toolResultBlock) return null;

        // content can be a string or an array of content blocks — extract text in both cases
        const rawContent = toolResultBlock.content;
        const contentText = Array.isArray(rawContent)
          ? rawContent.map((b) => b.text ?? '').join('\n')
          : rawContent;
        const output = event.tool_use_result?.stdout ?? contentText;

        return {
          type: 'tool_use',
          timestamp: ts,
          tool: 'tool_result',
          input: { tool_use_id: toolResultBlock.tool_use_id },
          output:
            typeof output === 'string'
              ? toolResultSummary(
                  output,
                  referenceContent ||
                    isReferenceInput({ path: event.tool_use_result?.file?.filePath }),
                ).slice(0, 2000)
              : undefined,
        };
      }

      case 'result': {
        const resultText =
          (typeof event.result === 'string' ? event.result : null) ?? 'Claude agent completed';
        if (event.is_error === true) {
          const classification = classifyProviderError('claude', {
            message: resultText,
            code: event.error?.code ?? event.error?.type,
            status: event.error?.status,
            retryAfter: event.error?.retry_after,
          });
          return {
            type: 'error',
            timestamp: ts,
            message: classification.sanitizedMessage,
            fatal: true,
            classification,
          };
        }
        return { type: 'complete', timestamp: ts, result: resultText };
      }

      case 'error': {
        const message = event.error?.message ?? 'Unknown Claude error';
        const classification = classifyProviderError('claude', {
          message,
          code: event.error?.code ?? event.error?.type,
          status: event.error?.status,
          retryAfter: event.error?.retry_after,
        });
        return {
          type: 'error',
          timestamp: ts,
          message: classification.sanitizedMessage,
          fatal: true,
          classification,
        };
      }

      default: {
        logger?.debug({
          component: 'claude-stream-parser',
          podId,
          msg: `Unknown Claude event type: ${event.type}`,
        });
        return null;
      }
    }
  }
}
