import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { AgentCompleteEvent, CodexFinalProofRefusal } from '@autopod/shared';
import type { PaginatedTurnEvidence } from '../pods/process-health-evidence.js';
import { collectCodexPaginatedTurn } from './codex-paginated-evidence.js';
import { checkedCodexUsage } from './codex-stream-parser.js';

interface Boundary {
  notBefore?: number;
  offset?: number;
  /** Quality needs a proven append boundary on resume, including for Sandbox. */
  qualityOffset?: number | null;
}
export interface NativeCompletionSnapshot {
  native: boolean;
  lines?: string;
  refusal?: CodexFinalProofRefusal;
  paginated?: true;
  qualitySession?: string;
  processHealth?: PaginatedTurnEvidence;
  projections?: string[];
}
function selection(
  sessionId: string,
  completion: AgentCompleteEvent,
  boundary: Boundary,
  retainQualityOnAccountingError = false,
) {
  const responses: unknown[] = [];
  const quality = collectCodexPaginatedTurn(sessionId, {
    offset: boundary.qualityOffset ?? boundary.offset,
    notBefore: boundary.qualityOffset === undefined ? boundary.notBefore : undefined,
  });
  let qualityIncomplete = boundary.qualityOffset === null;
  let native = false;
  let invalidAccounting = false;
  let terminal = false;
  let offset = 0;
  return {
    append(line: string) {
      const start = offset;
      offset += Buffer.byteLength(line, 'utf8') + 1; // Native rollout JSONL is UTF-8/LF.
      if (!line.trim()) return;
      // Large application/tool bodies are not accounting metadata. Never retain or replay them.
      if (line.length > 2 * 1024 * 1024) {
        qualityIncomplete = true;
        const type = line.slice(0, 1024).match(/"type"\s*:\s*"([^"\\]*)"/)?.[1];
        if (type && !['session_meta', 'token_usage_record', 'event_msg'].includes(type)) return;
        throw new Error('Codex metadata record exceeds bounded line size');
      }
      const env = JSON.parse(line);
      if (!env || typeof env !== 'object' || Array.isArray(env))
        throw new Error('Invalid Codex rollout record');
      try {
        quality.append(env, start);
      } catch {
        // A quality-only parser failure cannot change the accounting selector.
        qualityIncomplete = true;
      }
      const payload = env.payload ?? env.msg ?? env;
      if (env.type === 'session_meta') {
        const version = String(payload.cli_version ?? '').match(/^(\d+)\.(\d+)\./);
        if (version && (Number(version[1]) > 0 || Number(version[2]) >= 160)) native = true;
      }
      if (env.type === 'token_usage_record') native = true;
      if (start < (boundary.offset ?? 0)) return;
      if (boundary.notBefore !== undefined) {
        const time = Date.parse(env.timestamp ?? '');
        if (!Number.isFinite(time) || time < boundary.notBefore) return;
      }
      if (env.type === 'token_usage_record') {
        if (payload.thread_id !== sessionId) {
          if (!retainQualityOnAccountingError) throw new Error('Foreign Codex usage thread');
          invalidAccounting = true;
          return;
        }
        const usage = checkedCodexUsage(payload.usage);
        if (
          !usage ||
          typeof payload.response_id !== 'string' ||
          !payload.response_id ||
          payload.response_id.length > 512 ||
          typeof payload.turn_id !== 'string' ||
          !payload.turn_id ||
          payload.turn_id.length > 256
        ) {
          if (!retainQualityOnAccountingError)
            throw new Error('Invalid Codex response usage metadata');
          invalidAccounting = true;
          return;
        }
        responses.push({
          type: 'token_usage_record',
          timestamp: env.timestamp,
          payload: {
            thread_id: payload.thread_id,
            response_id: payload.response_id,
            turn_id: payload.turn_id,
            turn_token_usage: checkedCodexUsage(payload.turn_token_usage),
            usage,
          },
        });
        terminal = false;
      } else if (payload.type === 'task_complete') terminal = true;
      else if (payload.type === 'task_started' || payload.type === 'turn_aborted') terminal = false;
    },
    result(): NativeCompletionSnapshot {
      const { paginated, processHealth, projections } = quality.result();
      const base: NativeCompletionSnapshot = {
        native,
        ...(paginated && { paginated: true, qualitySession: sessionId }),
        ...(!qualityIncomplete && processHealth && { processHealth, projections }),
      };
      if (!native) return base;
      if (invalidAccounting) return { ...base, refusal: 'invalid_metadata' };
      if (responses.length === 0) return { ...base, refusal: 'missing_response' };
      if (!terminal) return { ...base, refusal: 'missing_terminal' };
      return {
        ...base,
        lines: [
          ...responses,
          {
            type: 'event_msg',
            timestamp: completion.timestamp,
            payload: { type: 'task_complete', last_agent_message: completion.result },
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n'),
      };
    },
  };
}

/** Metadata only: never replay prompts/tool activity or a prior resumed turn as spend. */
export function nativeCompletionUsage(
  text: string,
  sessionId: string,
  completion: AgentCompleteEvent,
  notBefore?: number,
) {
  const selected = selection(sessionId, completion, { notBefore });
  for (const line of text.split('\n')) selected.append(line);
  return selected.result();
}

/** Stream a size-pinned snapshot, retaining metadata rather than the entire transcript. */
export async function readNativeCompletionUsage(
  path: string,
  size: number,
  sessionId: string,
  completion: AgentCompleteEvent,
  boundary: Boundary,
  deadline: number,
) {
  const selected = selection(sessionId, completion, boundary, true);
  if (size === 0) return selected.result();
  const input = createReadStream(path, {
    end: size - 1,
    signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
  });
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of lines) selected.append(line);
  } finally {
    lines.close();
    input.destroy();
  }
  return selected.result();
}
