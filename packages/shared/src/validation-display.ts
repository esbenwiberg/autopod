import type { ValidationInfrastructureFailure } from './types/validation.js';

const factOperationLabels = {
  'artifact-stat': 'Facts artifact existence check',
  'artifact-hash': 'Facts artifact hashing',
  command: 'Facts command',
  attachments: 'Facts attachment listing',
} as const;

export function validationFactOperationLabel(
  failure: ValidationInfrastructureFailure,
): string | undefined {
  const operation = failure.factOperation;
  if (failure.phase !== 'facts' || !operation || !Object.hasOwn(factOperationLabels, operation))
    return undefined;
  return factOperationLabels[operation];
}

/** Old reports may lack an operation diagnostic. Do not infer exit from the HTTP status. */
export function validationExitUnverified(failure: ValidationInfrastructureFailure): boolean {
  return (
    failure.code === 'EXEC_EXIT_UNVERIFIED' && failure.execution?.observedExitCode === undefined
  );
}
