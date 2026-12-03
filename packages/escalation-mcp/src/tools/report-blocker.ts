import type { EscalationRequest, PrerequisiteBlockerV1 } from '@autopod/shared';
import {
  AutopodError,
  externalCheckIdSchema,
  generateId,
  prerequisiteBlockerV1Schema,
} from '@autopod/shared';
import { z } from 'zod';
import type { PendingRequests } from '../pending-requests.js';
import type { DeclaredExternalChecks, PodBridge } from '../pod-bridge.js';

export interface ReportBlockerInput {
  description: string;
  attempted: string[];
  needs: string;
  owner?: 'autopod' | 'parent' | 'validation';
  phase?: string;
  prerequisiteBlocker?: PrerequisiteBlockerV1;
  deferral?: { check: string; expectedExecutor: string; requiredFactId?: string };
  externalCheckId?: string;
}

const reportBlockerInputSchema = z
  .object({
    description: z.string().trim().min(1).max(10000),
    attempted: z.array(z.string().max(4000)).max(50),
    needs: z.string().trim().min(1).max(10000),
    owner: z.enum(['autopod', 'parent', 'validation']).optional(),
    phase: z.string().trim().min(1).max(256).optional(),
    prerequisiteBlocker: prerequisiteBlockerV1Schema.optional(),
    externalCheckId: externalCheckIdSchema.optional(),
    deferral: z
      .object({
        check: z.string().trim().min(1).max(4000),
        expectedExecutor: z.string().trim().min(1).max(256),
        requiredFactId: z.string().trim().min(1).max(256).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (value) => !value.prerequisiteBlocker || Boolean(value.phase),
    'Typed prerequisite reports require an explicit failing phase',
  )
  .refine(
    (value) => !value.deferral || !value.prerequisiteBlocker,
    'External deferrals cannot claim missing execution prerequisites',
  )
  .refine(
    (value) => !value.externalCheckId || (!value.deferral && !value.prerequisiteBlocker),
    'A declared external check cannot override its scope or claim missing execution prerequisites',
  );

export async function reportBlocker(
  podId: string,
  input: ReportBlockerInput,
  bridge: PodBridge,
  _pendingRequests: PendingRequests,
  scope?: DeclaredExternalChecks | null,
): Promise<string> {
  input = reportBlockerInputSchema.parse(input);
  const externalCheck = input.externalCheckId
    ? scope?.checks.find((check) => check.id === input.externalCheckId)
    : undefined;
  if (input.externalCheckId && (!scope || !externalCheck)) {
    throw new AutopodError(
      'External check is not declared for this worker. No deferral recorded.',
      'INVALID_EXTERNAL_CHECK_DEFERRAL',
      409,
    );
  }
  const escalationId = generateId();
  const escalation: EscalationRequest = {
    id: escalationId,
    podId,
    type: 'report_blocker',
    timestamp: new Date().toISOString(),
    payload: {
      kind: input.deferral || externalCheck ? 'expected-external-deferral' : 'infrastructure',
      owner: input.owner ?? 'autopod',
      phase: input.phase,
      requiresResponse: false,
      description: input.description,
      attempted: input.attempted,
      needs: input.needs,
      ...(input.deferral ? { deferral: input.deferral } : {}),
      ...(externalCheck && scope
        ? {
            externalCheck: {
              id: externalCheck.id,
              launchDigest: scope.launchDigest,
              generation: scope.generation,
            },
          }
        : {}),
      ...(input.prerequisiteBlocker ? { prerequisiteBlocker: input.prerequisiteBlocker } : {}),
    },
    response: null,
  };

  bridge.createEscalation(escalation);
  bridge.incrementEscalationCount(podId);

  if (externalCheck)
    return `Declared external check ${externalCheck.id} recorded as NOT RUN: ${externalCheck.check}. Executor: ${externalCheck.expectedExecutor}. Continue independent configured checks; this is not passing evidence or a waiver. Include the same ID, check and executor in report_task_summary.deferredChecks.`;
  if (input.deferral)
    return `Expected external check recorded as NOT RUN: ${input.deferral.check}. This claim is not proof or a gate waiver; also record it in report_task_summary.deferredChecks.`;
  return `Worker infrastructure blocker report recorded: ${input.description}. No human answer is requested. Stop blocked attempts; preserve work and report incomplete checks in report_task_summary, then finish. Autopod will hold completion after execution settles. This report is not a validation receipt, permission, or gate waiver.`;
}
