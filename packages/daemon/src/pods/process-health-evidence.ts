import type { AgentCompleteEvent, RuntimeEvent } from '@autopod/shared';
import type { QualityActivity } from './quality-activity.js';

export type OperationEvidence =
  | { kind: 'activity'; activity: QualityActivity; codexPatch?: true }
  | { kind: 'opaque_write' }
  | { kind: 'operation_requested'; operation: 'command' | 'patch'; callId: string }
  | { kind: 'inspection_started'; callId: string }
  | {
      kind: 'inspection_finished';
      callId: string;
      paths: string[] | null;
      source?: 'native-tool';
    };

export type ProcessHealthEvidence =
  | OperationEvidence
  | { kind: 'run_started' }
  | { kind: 'observation_checkpoint' }
  | {
      kind: 'run_finished';
      observationComplete: boolean;
      paginated?: {
        activities: QualityActivity[];
        unresolvedWrite: boolean;
        ambiguousInspection: boolean;
      };
    };

export interface TimedOperation {
  start: number;
  end: number;
  activities: QualityActivity[];
  projection?: string;
}

export interface PaginatedTurnEvidence {
  startedAt?: number;
  finishedAt?: number;
  operations: TimedOperation[];
  unresolvedWrite: boolean;
  ambiguousInspection: boolean;
}

const paginatedTurns = new WeakMap<AgentCompleteEvent, () => PaginatedTurnEvidence | undefined>();

export function attachPaginatedTurn(
  event: AgentCompleteEvent,
  readEvidence: () => PaginatedTurnEvidence | undefined,
) {
  paginatedTurns.set(event, readEvidence);
}

export function getPaginatedTurn(event: AgentCompleteEvent) {
  return paginatedTurns.get(event)?.();
}

// Activity presentation stays on the existing wire format. Only canonical
// evidence crosses the repository boundary, never the source command or result.
const operationEvidence = new WeakMap<RuntimeEvent, OperationEvidence>();

export function withOperationEvidence<T extends RuntimeEvent>(
  event: T,
  evidence: OperationEvidence,
): T {
  operationEvidence.set(event, evidence);
  return event;
}

export function getOperationEvidence(event: RuntimeEvent): OperationEvidence | undefined {
  return operationEvidence.get(event);
}
