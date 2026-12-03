export type EscalationType =
  | 'ask_human'
  | 'ask_ai'
  | 'report_blocker'
  | 'action_approval'
  | 'validation_override'
  | 'request_credential';

export interface EscalationRequest {
  id: string;
  podId: string;
  type: EscalationType;
  timestamp: string;
  payload:
    | AskHumanPayload
    | AskAiPayload
    | ReportBlockerPayload
    | ActionApprovalPayload
    | ValidationOverridePayload
    | RequestCredentialPayload;
  response: EscalationResponse | null;
}

export interface AskHumanPayload {
  /** Omitted on legacy requests. Explicit decisions cannot be delegated to AI. */
  kind?: 'decision';
  recommendation?: string;
  question: string;
  context?: string;
  options?: string[];
}

export interface AskAiPayload {
  question: string;
  context?: string;
  domain?: string;
}

export interface ReportBlockerPayload {
  /** Prospective launcher-only claim; daemon validates against the original frozen v2 manifest. */
  prerequisiteBlocker?: import('../schemas/repair-continuation.schema.js').PrerequisiteBlockerV1;
  /** New reports are noninteractive; omitted legacy records retain their reply flow. */
  kind?: 'infrastructure' | 'expected-external-deferral';
  /** Exact frozen task scope for a declared external NOT-RUN report. */
  externalCheck?: import('./contract.js').ExternalCheckReference;
  /** A worker claim, never evidence that the check passed or may be waived. */
  deferral?: { check: string; expectedExecutor: string; requiredFactId?: string };
  owner?: 'autopod' | 'parent' | 'validation';
  phase?: string;
  /** Daemon stamps the owning lifecycle; workers cannot select another generation. */
  lifecycleGeneration?: number;
  requiresResponse?: boolean;
  description: string;
  attempted: string[];
  needs: string;
}

export interface ActionApprovalPayload {
  actionName: string;
  params: Record<string, unknown>;
  description: string;
  /** Handler-specific context captured before the approval was requested (e.g. deploy script hash). */
  approvalContext?: Record<string, unknown>;
}

export interface ValidationOverridePayload {
  findings: import('./validation.js').ValidationFinding[];
  attempt: number;
  maxAttempts: number;
  adjudication?: {
    reviewedHead?: string;
    diffHash?: string;
    originalReviewBatchId?: string;
    adjudicationReviewBatchId?: string;
    candidateFindingIds: string[];
    confirmedFindingIds: string[];
  };
}

export interface RequestCredentialPayload {
  /** Which service to authenticate against */
  service: 'github' | 'ado';
  /** Human-readable reason the agent needs this credential */
  reason: string;
  /**
   * Where the missing credential is needed.
   *  - `agent` (default): the agent inside the container needs auth — daemon
   *    writes the PAT into the container on resume.
   *  - `host_push`: the daemon's own host-side git push hit a credential
   *    failure (e.g. post-validation branch push). On resume the daemon
   *    re-reads the profile's PAT and retries the push; nothing is written
   *    into the container.
   */
  source?: 'agent' | 'host_push' | 'host_fetch';
}

export interface EscalationResponse {
  respondedAt?: string;
  respondedBy: 'human' | 'ai';
  /** Structured provenance, including the durable Podsitter decision identity. */
  actor?: OperatorActor;
  response: string;
  model?: string;
  /** Legacy alias for respondedAt; some call sites still emit this name. */
  timestamp?: string;
}

import type { OperatorActor } from './podsitter.js';
