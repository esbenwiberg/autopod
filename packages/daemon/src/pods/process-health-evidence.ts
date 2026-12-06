import type { RuntimeEvent } from '@autopod/shared';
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
  | { kind: 'run_finished'; observationComplete: boolean };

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
