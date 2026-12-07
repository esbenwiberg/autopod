import { z } from 'zod';

export const operatorDisposalRequestSchema = z
  .strictObject({
    requestKey: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
    expectedGeneration: z.number().int().nonnegative(),
    expectedContainerId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    intent: z.enum(['kill', 'delete', 'azure-sandbox-kill']),
    acknowledgeDataLoss: z.literal(true).optional(),
    previewToken: z.uuid().optional(),
  })
  .superRefine((r, ctx) => {
    if (r.expectedContainerId !== undefined && r.intent !== 'kill')
      ctx.addIssue({
        code: 'custom',
        path: ['expectedContainerId'],
        message: 'A Docker container selection is only valid for Kill.',
      });
    if (r.intent !== 'kill' && !r.acknowledgeDataLoss)
      ctx.addIssue({
        code: 'custom',
        path: ['acknowledgeDataLoss'],
        message: 'Acknowledge permanent data loss for this disposal.',
      });
    if ((r.intent === 'azure-sandbox-kill') !== Boolean(r.previewToken))
      ctx.addIssue({
        code: 'custom',
        path: ['previewToken'],
        message: 'Azure Kill requires a fresh exact preview.',
      });
  });
export type OperatorDisposalRequest = z.infer<typeof operatorDisposalRequestSchema>;
export interface AzureSandboxKillPreview {
  intent: 'azure-sandbox-kill';
  podId: string;
  generation: number;
  scope: string;
  sandboxIds: string[];
  previewToken: string;
}
export type OperatorDisposalObserver =
  | { type: 'human'; userId: string }
  | { type: 'daemon-recovery'; authoritySequence: number };
export interface OperatorDisposalReceipt {
  contract: 'operator-disposal-v1' | 'azure-sandbox-kill-v1';
  podId: string;
  generation: number;
  requestKey: string;
  intent: OperatorDisposalRequest['intent'];
  actor: { type: 'human'; userId: string };
  acceptedAt: string;
  scope: 'exact-pod-unpublished-resources' | 'azure-sandboxes-only';
  state: 'cleanup_pending' | 'stopped' | 'discarded' | 'sandbox_deleted';
  /** No automatic physical cleanup support; not evidence of stop or absence. */
  cleanupBlocker?: 'sandbox_unsupported';
  diagnostics: string[];
  /** Verified absence of Azure execution only; does not certify deletion of source or artifacts. */
  executionClosure?: {
    proof: 'azure-sandboxes-absent';
    observedAt: string;
    observedBy: OperatorDisposalObserver;
    scope: string;
    sandboxIds: string[];
  };
  dockerExecutionClosure?: {
    proof: 'docker-containers-stopped';
    observedAt: string;
    observedBy: OperatorDisposalObserver;
    engineId: string;
    containerIds: string[];
  };
  resources?: Array<{
    kind: string;
    id: string;
    namespace: string;
    stopDispatched: boolean;
    discardDispatched: boolean;
    observedStopped: boolean;
    observedAbsent: boolean;
  }>;
}
