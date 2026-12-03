import {
  AutopodError,
  type EffectiveLaunchConfig,
  type Pod,
  type ValidationResult,
} from '@autopod/shared';
import { normalizeContractPath } from '../validation/contract-path.js';

/** Opt-in: old artifact workflows still collect their files without automatic checks. */
export function checkedArtifactTask(pod: Pod): boolean {
  return (
    pod.options.output === 'artifact' &&
    Boolean(pod.launchConfigDigest && pod.contract?.externalChecks?.length)
  );
}

export function assertCheckedArtifactLaunch(
  launch: Pick<EffectiveLaunchConfig, 'intent' | 'work' | 'workflow' | 'repository' | 'ai'>,
): void {
  const contract = launch.work.contract;
  if (!contract?.externalChecks?.length) return;
  const { workflow } = launch;
  if (
    !launch.repository ||
    launch.intent !== 'task' ||
    workflow.agentMode !== 'auto' ||
    workflow.output !== 'artifact' ||
    !['approval', 'deliver'].includes(workflow.completion) ||
    workflow.advisoryBrowserQaEnabled ||
    !workflow.validationPhases.some(
      (phase) => phase !== 'setup' && (phase !== 'facts' || contract.requiredFacts.length > 0),
    ) ||
    (workflow.validationPhases.includes('review') && launch.ai.reviewer.mode !== 'independent') ||
    (contract.requiredFacts.length > 0 && !workflow.validationPhases.includes('facts')) ||
    (contract.humanReview.some(
      (review) => !contract.externalChecks?.some((check) => check.humanReviewId === review.id),
    ) &&
      !workflow.validationPhases.includes('review'))
  ) {
    throw new AutopodError(
      'External checks require an automatic repository-backed artifact task with deliver or approval completion, advisory browser QA off, and all required Fact and independent review phases.',
      'EXTERNAL_CHECK_WORKFLOW_UNSUPPORTED',
      400,
    );
  }
}

export function checkedArtifactFactsPassed(pod: Pod, result: ValidationResult): boolean {
  const required = pod.contract?.requiredFacts ?? [];
  if (!required.length) return true;
  return (
    result.factValidation?.status === 'pass' &&
    required.every((fact) =>
      result.factValidation?.results.some(
        (receipt) =>
          receipt.factId === fact.id &&
          receipt.status === 'pass' &&
          receipt.passed &&
          receipt.exitCode === 0 &&
          receipt.command === fact.command &&
          receipt.artifactPath === normalizeContractPath(fact.artifact.path),
      ),
    )
  );
}

export function assertNoArtifactCheckBypass(pod: Pod): void {
  if (checkedArtifactTask(pod)) {
    throw new AutopodError(
      externalReviewPendingReason(pod) ??
        'Checked artifact tasks require their configured checks; this operation cannot bypass them.',
      'CHECKED_ARTIFACT_GATES_REQUIRED',
      409,
    );
  }
}

export function externalReviewPendingReason(pod: Pod): string | undefined {
  const pending = pod.contract?.externalChecks?.filter((check) => check.humanReviewId);
  if (!pending?.length) return undefined;
  return `External acceptance evidence is pending: ${pending.map((check) => `${check.id} (${check.expectedExecutor})`).join(', ')}. Configured pod checks and external acceptance are separate; an external NOT-RUN report is not approval.`;
}
