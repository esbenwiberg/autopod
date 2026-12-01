import type { RuntimeType } from '@autopod/shared';
import { z } from 'zod';

const goalEvidenceIdentity = z
  .object({
    runtime: z.enum(['codex', 'claude']),
    runtimeVersion: z.string().min(1),
    imageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    /** Promotes this exact artifact for the environment's frozen build inputs. */
    environmentImageKey: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    backend: z.enum(['local', 'sandbox']),
    providerId: z.string().min(1),
    accountId: z.string().min(1),
    observedAt: z.string().datetime(),
    evidenceId: z.string().min(1),
  })
  .strict();
const uninterruptedChecks = z.strictObject({
  start: z.literal(true),
  continuation: z.literal(true),
  terminalEvidence: z.literal(true),
  cancellation: z.literal(true),
  confirmedTermination: z.literal(true),
});
/** Operator-supplied acceptance only. A limited receipt claims neither resume nor daemon recovery. */
export const nativeGoalEvidenceSchema = z.union([
  goalEvidenceIdentity.extend({
    checks: uninterruptedChecks.extend({
      usageIncludingEvaluator: z.literal(true),
      resume: z.literal(true),
      daemonRecovery: z.literal(true),
    }),
  }),
  goalEvidenceIdentity.extend({
    scope: z.literal('run-only'),
    backend: z.literal('sandbox'),
    runtime: z.literal('codex'),
    environmentImageKey: z.string().regex(/^[a-f0-9]{64}$/),
    model: z.string().min(1),
    checks: uninterruptedChecks.extend({
      rootThreadUsage: z.literal(true),
      delegationDisabled: z.literal(true),
    }),
  }),
]);
export type NativeGoalEvidence = z.infer<typeof nativeGoalEvidenceSchema>;

export function nativeGoalImageDigest(reference: string, backend: 'local' | 'sandbox') {
  const pattern =
    backend === 'local' ? /^(sha256:[a-f0-9]{64})$/ : /^[^@\s]+@(sha256:[a-f0-9]{64})$/;
  return pattern.exec(reference)?.[1];
}
export interface NativeGoalCapabilityIdentity {
  runtime: RuntimeType;
  runtimeVersion: string;
  imageDigest: string;
  backend: 'local' | 'sandbox';
  providerId: string;
  accountId: string;
  model?: string;
  environmentImageKey?: string;
}
export function nativeGoalCapability(
  identity: NativeGoalCapabilityIdentity,
  evidence: readonly unknown[],
  managed = false,
  scope: 'recoverable' | 'run-only' = 'recoverable',
): { available: true; evidenceId: string } | { available: false; reason: string } {
  if (managed)
    return {
      available: false,
      reason: 'Managed pods do not support Goals in the current Dispatcher contract',
    };
  if (identity.runtime !== 'codex' && identity.runtime !== 'claude')
    return { available: false, reason: `Native Goals are not implemented for ${identity.runtime}` };
  if (identity.runtime === 'claude')
    return {
      available: false,
      reason: 'Claude native Goal lifecycle and evaluator usage recovery are not implemented',
    };
  for (const raw of evidence) {
    const parsed = nativeGoalEvidenceSchema.safeParse(raw);
    if (!parsed.success) continue;
    const item = parsed.data;
    if (
      'scope' in item &&
      (scope !== 'run-only' ||
        item.model !== identity.model ||
        item.environmentImageKey !== identity.environmentImageKey)
    )
      continue;
    if (
      item.runtime === identity.runtime &&
      item.runtimeVersion === identity.runtimeVersion &&
      item.imageDigest === identity.imageDigest &&
      item.backend === identity.backend &&
      item.providerId === identity.providerId &&
      item.accountId === identity.accountId
    )
      return { available: true, evidenceId: item.evidenceId };
  }
  return {
    available: false,
    reason:
      'Native Goal start, continuation, recovery, termination and complete usage telemetry have not been verified for this runtime image and provider',
  };
}
