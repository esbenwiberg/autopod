import {
  AutopodError,
  type Pod,
  type ValidationOperationDiagnostic,
  type ValidationSafeCause,
} from '@autopod/shared';
import { DockerCallTimeoutError } from '../containers/docker-bounds.js';
import { SandboxInfrastructureError } from '../containers/sandbox-api-client.js';
import type { ReviewerBudgetAdmissionError } from './reviewer-budget-admission.js';

export function reviewerBudgetDiagnostic(
  pod: Pick<Pod, 'id' | 'lifecycleGeneration'>,
  error: ReviewerBudgetAdmissionError,
): ValidationOperationDiagnostic {
  return {
    version: 1,
    operation: 'reviewer_budget',
    podId: pod.id,
    generation: pod.lifecycleGeneration,
    scope: error.scope,
    limit: error.limit,
    recordedTokens: error.recordedTokens,
    ...(error.reservation && { reservation: { ...error.reservation } }),
  };
}

// Only daemon-assigned codes from this vocabulary, never error text, Git output,
// provider headers, or arbitrary `Error.code` values.
const codes = new Set([
  'AZURE_AUTH',
  'AZURE_SANDBOX_HTTP_ERROR',
  'AZURE_SANDBOX_TIMEOUT',
  'AZURE_SANDBOX_TRANSIENT_FORBIDDEN',
  'AZURE_SANDBOX_EXEC_INVALID_RESPONSE',
  'EXEC_EXIT_UNVERIFIED',
  'EXEC_INTERRUPTED',
  'EXEC_NOT_DISPATCHED',
  'EXEC_OUTPUT_LIMIT',
  'REVIEWER_SUPERSEDED',
  'REVIEWER_NETWORK_UNAVAILABLE',
  'HOST_NETWORK_CAPACITY',
  'REPOSITORY_PREPARATION_FAILED',
]);

export function safeValidationCause(error: unknown): ValidationSafeCause | undefined {
  if (error instanceof DockerCallTimeoutError && error.label === 'network.remove')
    return { code: 'DOCKER_NETWORK_REMOVE_TIMEOUT' };
  if (error instanceof SandboxInfrastructureError)
    return { code: error.code, statusCode: error.statusCode };
  if (!(error instanceof AutopodError)) return undefined;
  const command = (error as { command?: { cause?: ValidationSafeCause } }).command;
  const cause = command?.cause;
  const status = command ? cause?.statusCode : error.statusCode;
  const code = cause?.code ?? error.code;
  const operationId = cause?.adapterOperationId;
  return {
    ...(code && codes.has(code) ? { code } : {}),
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
      ? { statusCode: status }
      : {}),
    ...(operationId && /^[a-f0-9-]{36}$/.test(operationId)
      ? { adapterOperationId: operationId }
      : {}),
  };
}
