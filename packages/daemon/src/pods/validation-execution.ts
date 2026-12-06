import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  AutopodError,
  type ExecutionTarget,
  type Pod,
  type TaskRetryIdentity,
  type ValidationOperationDiagnostic,
  type ValidationPhase,
  type ValidationResult,
} from '@autopod/shared';
import type { Logger } from 'pino';
import { configurationDigest } from '../configuration/configuration-digest.js';
import { atomicPodChange } from '../db/unit-of-work.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import type { PodExecutionSettings } from '../interfaces/pod-execution-settings.js';
import { REVIEW_ADMISSION_BLOCKED, REVIEW_RETRY_BLOCKED } from '../interfaces/reviewer-executor.js';
import type {
  ValidationEngine,
  ValidationEngineConfig,
  ValidationPhaseCallbacks,
} from '../interfaces/validation-engine.js';
import {
  reviewerBudgetDiagnostic,
  safeValidationCause,
} from '../validation/operation-diagnostic.js';
import { captureValidationRetryIdentity } from '../validation/retry-identity.js';
import { prepareTestMemory, requireMemoryImprovement } from '../validation/test-process-memory.js';
import { createValidationIdentityCollector } from '../validation/validation-identity-collector.js';
import type { PodRepository } from './pod-repository.js';
import { observeRecoveryCheckSource } from './recovery-fork-checks.js';
import { RepositoryPreparationError } from './repository-preparation.js';
import {
  checkpointResourceIdentity,
  isOrdinaryRetainedContinuation,
} from './retained-checkpoint-repository.js';
import { waitForRetryBackoff } from './retry-backoff-wait.js';
import { TaskRetryBlockedError } from './task-retry-ledger.js';
import type { captureValidationOwnership } from './validation-ownership.js';
import { requiresValidationSettlement } from './validation-recovery-policy.js';
import { captureDockerValidationResourceScope } from './validation-resource-scope.js';
import {
  type CheckedSource,
  changedValidationSource,
  inspectValidationSource,
  type ValidationSourceObservation,
  validationSourceObservationBlock,
  validationSourceRefusals,
} from './validation-source-evidence.js';

function requireReviewSource(
  observation: ValidationSourceObservation | null,
  expected: CheckedSource,
  mismatch: string,
  stage: 'before_admission' | 'after_preparation',
  pod: Pod,
): void {
  const actual = observation?.source;
  if (!actual || actual.head !== expected.head || actual.tree !== expected.tree) {
    const detail = observation?.refusal
      ? validationSourceRefusals[observation.refusal]
      : 'Workspace source observation was not collected.';
    const unavailable = observation?.source === null ? observation : undefined;
    const when =
      stage === 'before_admission' ? 'before validation admission' : 'after repository preparation';
    const facts = [
      unavailable?.gitOperation,
      unavailable?.cause?.statusCode && `HTTP ${unavailable.cause.statusCode}`,
    ]
      .filter(Boolean)
      .join(', ');
    const operation = facts ? ` (${facts})` : '';
    throw new TaskRetryBlockedError(
      actual
        ? mismatch
        : `Autopod could not verify the workspace source ${when}. ${detail.replace(/\.$/, '')}${operation}. No checks ran. Inspect workspace/checkpoint and the owning recovery or validation retry state.`,
      'REVIEW_SOURCE_UNAVAILABLE',
      false,
      {
        version: 1,
        operation: 'workspace_source_probe',
        podId: pod.id,
        generation: pod.lifecycleGeneration,
        stage,
        ...(pod.containerId &&
          /^(?:[a-f0-9-]{36}|[a-f0-9]{64})$/i.test(pod.containerId) && {
            resourceId: pod.containerId,
          }),
        refusal: actual ? 'identity_mismatch' : (unavailable?.refusal ?? 'unclassified'),
        gitOperation: unavailable?.gitOperation,
        cause: unavailable?.cause,
        probeDispatch:
          actual || unavailable?.observedExitCode !== undefined
            ? 'attempted'
            : unavailable?.refusal === 'resource_unrecorded'
              ? 'not_attempted_proven'
              : (unavailable?.probeDispatch ?? 'unknown'),
        observedExitCode: unavailable?.observedExitCode,
      },
    );
  }
}

interface ValidationExecutionDependencies {
  /** Runs only after the existing durable dispatch/retry admission has started. */
  prepareValidationRepository?(
    config: ValidationEngineConfig,
    assertCurrent: () => Pod,
  ): Promise<(() => Promise<void>) | void>;
  logger: Logger;
  containerManagerFactory: {
    get(target: ExecutionTarget): ContainerManager;
  };
  podRepo: Pick<
    PodRepository,
    | 'getOrThrow'
    | 'update'
    | 'taskRetries'
    | 'validationExecutions'
    | 'retainedCheckpoints'
    | 'retainedCoding'
    | 'approvalRewrites'
    | 'recoveryForks'
    | 'atomically'
    | 'validationSources'
  >;
  validationEngine: Pick<ValidationEngine, 'validate'>;
  verifySelectedSource?(podId: string): Promise<unknown>;
  retrySource: {
    validationInfrastructureRetryBackoffMs?: readonly number[];
    captureRetryIdentity?(config: ValidationEngineConfig): Promise<TaskRetryIdentity>;
  };
  recordValidationProvenance(
    config: ValidationEngineConfig,
    purpose: 'validation',
    assertCurrent: () => Pod,
  ): Promise<void>;
  resolveEffectiveBoundProfile(pod: Pod): PodExecutionSettings;
  withReviewerLaunchPreflight(
    config: ValidationEngineConfig,
    ownership: ReturnType<typeof captureValidationOwnership>,
  ): ValidationEngineConfig;
  ownedValidationCallbacks(
    ownership: ReturnType<typeof captureValidationOwnership>,
    callbacks: ValidationPhaseCallbacks | undefined,
  ): ValidationPhaseCallbacks;
  emitActivityStatus(podId: string, message: string): void;
  publishValidationResult(
    podId: string,
    attempt: number,
    result: ValidationResult,
    options?: { intermediate?: boolean },
  ): unknown;
  makeUnexpectedValidationFailureResult(
    podId: string,
    attempt: number,
    error: unknown,
  ): ValidationResult;
  validationInfrastructureFailureLabel(result: ValidationResult): string;
  isReviewInfrastructureOnlyFailure(result: ValidationResult): boolean;
  reviewInfrastructureFailureLabel(result: ValidationResult): string;
}

/** Execute validation with the existing durable admissions and infrastructure retries. */
export function createValidationExecution(deps: ValidationExecutionDependencies): {
  validateWithInfrastructureRetries(
    validationConfig: Parameters<ValidationEngine['validate']>[0],
    validationController: AbortController,
    callbacks: Parameters<ValidationEngine['validate']>[3],
    logMessage: string,
    ownership: ReturnType<typeof captureValidationOwnership>,
    onSourceCertificationBlocked?: (detail: string) => void,
  ): Promise<ValidationResult>;
} {
  const {
    logger,
    containerManagerFactory,
    podRepo,
    validationEngine,
    retrySource,
    recordValidationProvenance,
    resolveEffectiveBoundProfile,
    withReviewerLaunchPreflight,
    ownedValidationCallbacks,
    emitActivityStatus,
    makeUnexpectedValidationFailureResult,
    validationInfrastructureFailureLabel,
    isReviewInfrastructureOnlyFailure,
    reviewInfrastructureFailureLabel,
  } = deps;

  async function validateWithInfrastructureRetries(
    validationConfig: Parameters<ValidationEngine['validate']>[0],
    validationController: AbortController,
    callbacks: Parameters<ValidationEngine['validate']>[3],
    logMessage: string,
    ownership: ReturnType<typeof captureValidationOwnership>,
    onSourceCertificationBlocked?: (detail: string) => void,
  ): Promise<ValidationResult> {
    const { podId, attempt } = validationConfig;
    const originalTestTimeout = validationConfig.testTimeout;
    const originalOuterTestTimeout = validationConfig.outerTestTimeout;
    ownership.assertCurrent();
    const cm = containerManagerFactory.get(
      validationConfig.executionTarget ?? podRepo.getOrThrow(podId).executionTarget,
    );
    const savedHostChecks = Boolean(podRepo.retainedCheckpoints?.latest(podId)?.savedHost);
    if (!savedHostChecks)
      validationConfig.captureEvidenceIdentity ??= createValidationIdentityCollector(
        cm,
        validationConfig,
      );

    const infrastructureBackoffs = retrySource.validationInfrastructureRetryBackoffMs ?? [
      1_000, 5_000,
    ];
    const retryLedger = podRepo.taskRetries;
    let retainedBudgetWasSelected = false;
    let reviewerBudgetRefused = false;
    const runValidation = async (): Promise<ValidationResult> => {
      reviewerBudgetRefused = false;
      try {
        const pod = ownership.assertCurrent();
        podRepo.validationExecutions?.assertTaskSettled(podId);
        if (validationConfig.containerId !== pod.containerId)
          throw new TaskRetryBlockedError('Validation resource differs from current lifecycle');
        if (validationConfig.reviewSource) {
          const source = await inspectValidationSource(cm, pod);
          ownership.assertCurrent();
          requireReviewSource(
            source,
            validationConfig.reviewSource,
            'Workspace HEAD or tree differs from the captured review input. Reconcile the workspace and review source before retrying; no checks ran.',
            'before_admission',
            pod,
          );
        }
        const retainedBudget = podRepo.retainedCheckpoints?.testBudget(pod, originalTestTimeout);
        retainedBudgetWasSelected = Boolean(retainedBudget);
        if (
          retainedBudget &&
          (!retryLedger ||
            retainedBudget.used ||
            (validationConfig.executionTarget ?? pod.executionTarget) !== 'local')
        )
          throw new TaskRetryBlockedError(
            'Retained test allowance requires its first owned Docker validation admission; no replay is authorized',
          );
        const recoveryBudget = podRepo.validationExecutions?.budget(pod);
        if (retainedBudget && recoveryBudget)
          throw new TaskRetryBlockedError(
            'Competing test allowances cannot share a validation dispatch',
          );
        if (
          recoveryBudget &&
          (!cm.executionResourceScope ||
            !retryLedger ||
            pod.executionTarget !== 'sandbox' ||
            !/^[0-9a-f-]{36}$/i.test(pod.containerId ?? ''))
        )
          throw new TaskRetryBlockedError(
            'Recovery budget cannot be consumed without an exact sandbox dispatch',
          );
        // Keep facts and browser-fact preparation on their frozen deadline.
        // Only the test command reads this retained-check-specific bound.
        validationConfig.outerTestTimeout = retainedBudget
          ? retainedBudget.seconds * 1000
          : originalOuterTestTimeout;
        validationConfig.testTimeout = recoveryBudget
          ? recoveryBudget.seconds * 1000
          : originalTestTimeout;
        await recordValidationProvenance(validationConfig, 'validation', ownership.assertCurrent);
        // A one-shot execution budget is not changed source/commands and cannot
        // authorize repeating a nonretryable attempt. Record/execute the selected
        // timeout above, but evaluate retry permission against the frozen timeout.
        const permissionConfig =
          recoveryBudget || retainedBudget
            ? {
                ...validationConfig,
                testTimeout: originalTestTimeout,
                outerTestTimeout: originalOuterTestTimeout,
              }
            : validationConfig;
        const identity = retryLedger
          ? await (retrySource.captureRetryIdentity?.(permissionConfig) ??
              captureValidationRetryIdentity(cm, permissionConfig))
          : null;
        resolveEffectiveBoundProfile(ownership.assertCurrent());
        const bindingHash = createHash('sha256')
          .update(
            JSON.stringify({
              runtime: pod.runtime,
              model: pod.model,
              provider: pod.providerIdSnapshot,
              account: pod.providerAccountIdSnapshot,
              reviewerModel: validationConfig.reviewerModel ?? null,
              reviewerProvider: validationConfig.reviewerProvider ?? null,
            }),
          )
          .digest('hex');
        const repair = podRepo.retainedCheckpoints?.latest(podId);
        const memoryRecovery =
          pod.executionTarget === 'local' &&
          repair?.binding.continuation?.infrastructure?.mode === 'checks' &&
          repair?.binding.continuation?.infrastructure?.predecessorChecksId &&
          repair.originalEvidence.result?.infrastructureFailure?.phase === 'test' &&
          repair.originalEvidence.result?.infrastructureFailure?.code ===
            'PROCESS_MEMORY_EXHAUSTED';
        if (memoryRecovery) {
          validationConfig.assertTestMemoryOwnership = () => {
            ownership.assertCurrent();
          };
          validationConfig.requiredTestMemory =
            repair.originalEvidence.result?.test?.memoryEvidence;
          if (!validationConfig.requiredTestMemory)
            throw new TaskRetryBlockedError('Prior command memory evidence is unavailable');
          const memory = await prepareTestMemory(cm, validationConfig, ownership.assertCurrent);
          const allocation = await cm.getExecutionMetadata?.(validationConfig.containerId);
          ownership.assertCurrent();
          const selectedResources = repair.binding.continuation?.execution?.resolvedExecution.main;
          if (
            !selectedResources ||
            selectedResources.memoryGb === null ||
            allocation?.memoryLimitBytes !== selectedResources.memoryGb * 1024 ** 3 ||
            (selectedResources.cpus !== null && allocation.cpuLimit !== selectedResources.cpus)
          )
            throw new TaskRetryBlockedError(
              'Actual allocation differs from the explicitly selected memory candidate',
            );
          if (
            allocation?.resourceIdentity !==
            checkpointResourceIdentity(podId, repair.id, pod.lifecycleGeneration)
          )
            throw new TaskRetryBlockedError(
              'Actual memory candidate does not belong to the exact retained request',
            );
          requireMemoryImprovement(validationConfig.requiredTestMemory, memory?.evidence);
          validationConfig.assertTestMemoryCurrent = async () => {
            ownership.assertCurrent();
            if (!deps.verifySelectedSource)
              throw new TaskRetryBlockedError('Memory recovery source verifier unavailable');
            await deps.verifySelectedSource(podId);
            const currentAllocation = await cm.getExecutionMetadata?.(validationConfig.containerId);
            const currentKey = await cm.getResourceKey?.(validationConfig.containerId);
            ownership.assertCurrent();
            if (
              currentAllocation?.memoryLimitBytes !== allocation.memoryLimitBytes ||
              currentAllocation.cpuLimit !== allocation.cpuLimit ||
              currentAllocation.resourceIdentity !== allocation.resourceIdentity ||
              currentAllocation.imageDigest !== allocation.imageDigest ||
              currentKey !== memory?.evidence.resourceKey
            )
              throw new TaskRetryBlockedError(
                'Selected memory allocation changed before checks or certification',
              );
          };
        }
        const verifyRepair = async () => {
          if (
            (savedHostChecks ||
              memoryRecovery ||
              (repair &&
                isOrdinaryRetainedContinuation(repair) &&
                !podRepo.retainedCoding?.get(repair.id)) ||
              repair?.binding.approvalRewrite ||
              repair?.binding.continuation?.infrastructure?.mode === 'rework' ||
              podRepo.retainedCoding?.finalSource(podId, pod.lifecycleGeneration)) &&
            repair?.activated?.generation === pod.lifecycleGeneration
          ) {
            if (!deps.verifySelectedSource)
              throw new TaskRetryBlockedError('Selected source verification is unavailable');
            await deps.verifySelectedSource(podId);
            ownership.assertCurrent();
          }
        };
        await verifyRepair();
        const dispatchPod = ownership.assertCurrent();
        const rewrite = podRepo.approvalRewrites?.latest(dispatchPod);
        const dockerRewrite =
          dispatchPod.executionTarget === 'local' && !!rewrite?.activated && !rewrite.checked;
        const containerId = dispatchPod.containerId;
        if (
          dockerRewrite &&
          (rewrite?.activated?.generation !== dispatchPod.lifecycleGeneration ||
            rewrite?.prepared?.worktreePath !== dispatchPod.worktreePath ||
            !containerId)
        )
          throw new TaskRetryBlockedError('Docker rewrite checks source selection changed');
        // Real local Docker adapters expose resource identity. Require immutable
        // dispatch evidence for ordinary checks too, not just approval rewrites.
        const bindDocker =
          dockerRewrite || (dispatchPod.executionTarget === 'local' && Boolean(cm.getResourceKey));
        if (bindDocker && (!containerId || !dispatchPod.worktreePath || !retryLedger || !identity))
          throw new TaskRetryBlockedError('Docker checks require an exact resource and admission');
        const resourceScope =
          bindDocker && containerId
            ? await captureDockerValidationResourceScope(cm, containerId)
            : undefined;
        ownership.assertCurrent();
        if (bindDocker && validationController.signal.aborted)
          throw new TaskRetryBlockedError('Validation cancelled before admission');
        const admission =
          retryLedger && identity
            ? retryLedger.admit(podId, pod.lifecycleGeneration, identity, bindingHash, [
                ...infrastructureBackoffs,
              ])
            : null;
        const bindSandbox =
          dispatchPod.executionTarget === 'sandbox' && Boolean(cm.executionResourceScope);
        if ((bindDocker || bindSandbox || savedHostChecks) && !admission)
          throw new TaskRetryBlockedError('Checks require a durable validation admission');
        let dispatchId: string | null | undefined = null;
        if (admission && retryLedger) {
          try {
            await waitForRetryBackoff(admission.notBefore, sleep, () => {
              ownership.assertCurrent();
              if (validationController.signal.aborted)
                throw new TaskRetryBlockedError('Validation admission cancelled during cooldown');
            });
            resolveEffectiveBoundProfile(ownership.assertCurrent());
            await verifyRepair();
            if (validationController.signal.aborted)
              throw new TaskRetryBlockedError('Validation admission cancelled before execution');
            if (
              bindDocker &&
              containerId &&
              (await captureDockerValidationResourceScope(cm, containerId)) !== resourceScope
            )
              throw new TaskRetryBlockedError(
                'Docker engine/resource changed before validation dispatch',
              );
            ownership.assertCurrent();
            if (validationController.signal.aborted)
              throw new TaskRetryBlockedError(
                'Validation admission cancelled during resource observation',
              );
            atomicPodChange(podRepo, () => {
              if (
                recoveryBudget &&
                podRepo.validationExecutions?.budget(ownership.assertCurrent())?.id !==
                  recoveryBudget.id
              )
                throw new TaskRetryBlockedError(
                  'Selected recovery test budget expired or changed before dispatch; inspect recovery evidence before retrying',
                );
              if (retainedBudget) {
                const currentBudget = podRepo.retainedCheckpoints?.testBudget(
                  ownership.assertCurrent(),
                  originalTestTimeout,
                );
                if (
                  !currentBudget ||
                  currentBudget.used ||
                  currentBudget.recoveryId !== retainedBudget.recoveryId
                )
                  throw new TaskRetryBlockedError(
                    'Retained test allowance changed or was already used before dispatch',
                  );
              }
              // This started admission is also the durable one-shot retained-budget use receipt.
              retryLedger.start(admission.id);
              dispatchId = podRepo.validationExecutions?.dispatch(
                ownership.assertCurrent(),
                admission.id,
                attempt,
                bindDocker ? resourceScope : cm.executionResourceScope,
              );
              if ((bindDocker || bindSandbox || savedHostChecks) && !dispatchId)
                throw new TaskRetryBlockedError('Exact validation dispatch is unavailable');
              if (recoveryBudget) {
                if (!dispatchId)
                  throw new TaskRetryBlockedError(
                    'Recovery budget requires an exact sandbox dispatch',
                  );
                podRepo.validationExecutions?.consumeBudget(recoveryBudget.id, dispatchId);
              }
            });
          } catch (err) {
            retryLedger.finish(admission.id, 'cancelled', null);
            throw err;
          }
        }
        const recovery = podRepo.recoveryForks?.child(podId);
        let recoverySource = null;
        try {
          recoverySource = recovery
            ? await observeRecoveryCheckSource(
                cm,
                ownership.assertCurrent(),
                recovery.facts.prepared,
              )
            : null;
          ownership.assertCurrent();
        } catch (error) {
          if (admission && retryLedger) retryLedger.finish(admission.id, 'cancelled', null);
          throw error;
        }
        const started = performance.now();
        let result: ValidationResult | undefined;
        let witnessedPhase: ValidationPhase | undefined;
        const earlier: Partial<ValidationResult> = {};
        let pages: ValidationResult['smoke']['pages'] | undefined;
        let build: ValidationResult['smoke']['build'] | undefined;
        let health: ValidationResult['smoke']['health'] | undefined;
        let operationDiagnostic: ValidationOperationDiagnostic | undefined;
        let engineStarted = false;
        let engineSettled = false;
        let sourceAdmission: string | undefined;
        let sourceCertificationBlock: string | undefined;
        try {
          const assertPreparationCurrent = await deps.prepareValidationRepository?.(
            validationConfig,
            ownership.assertCurrent,
          );
          ownership.assertCurrent();
          const sourcePod = ownership.assertCurrent();
          const observation = podRepo.validationSources
            ? await inspectValidationSource(cm, sourcePod)
            : null;
          ownership.assertCurrent();
          if (validationConfig.reviewSource)
            requireReviewSource(
              observation,
              validationConfig.reviewSource,
              'Repository preparation changed source after review input capture; no checks ran.',
              'after_preparation',
              sourcePod,
            );
          const checkedSource = observation?.source;
          if (!savedHostChecks && checkedSource && admission && validationConfig.reviewSource)
            sourceAdmission = podRepo.validationSources?.begin(
              sourcePod,
              resolveEffectiveBoundProfile(sourcePod),
              checkedSource,
              admission.id,
            );
          if (
            bindDocker &&
            containerId &&
            (await captureDockerValidationResourceScope(cm, containerId)) !== resourceScope
          )
            throw new TaskRetryBlockedError('Docker engine/resource changed before checks');
          ownership.assertCurrent();
          if (savedHostChecks) {
            await verifyRepair();
            validationConfig.verifyFreshSavedSource = verifyRepair;
          }
          engineStarted = true;
          result = await validationEngine.validate(
            withReviewerLaunchPreflight(
              bindDocker
                ? {
                    ...validationConfig,
                    assertDockerTestCurrent: () => {
                      ownership.assertCurrent();
                    },
                  }
                : validationConfig,
              ownership,
            ),
            (phase) => {
              if (ownership.isCurrent()) emitActivityStatus(podId, phase);
            },
            validationController.signal,
            ownedValidationCallbacks(ownership, {
              ...callbacks,
              onPhaseStarted: (phase) => {
                witnessedPhase = phase;
                callbacks?.onPhaseStarted?.(phase);
              },
              onPhaseCompleted: (phase, status, value) => {
                witnessedPhase = phase;
                if (
                  phase === 'pages' &&
                  Array.isArray(value) &&
                  (status === 'pass' || status === 'fail')
                )
                  pages = value;
                if (
                  phase === 'facts' &&
                  status === 'pending_human' &&
                  typeof value === 'object' &&
                  value !== null &&
                  'status' in value &&
                  value.status === status
                )
                  earlier.factValidation = value as ValidationResult['factValidation'];
                // Preserve supported completed phase payloads, not an inference
                // from progress/phase entry and not compatibility skip objects.
                if (
                  typeof value === 'object' &&
                  value !== null &&
                  'status' in value &&
                  value.status === status &&
                  (status === 'pass' || status === 'fail') &&
                  !('infrastructureFailure' in value && value.infrastructureFailure)
                ) {
                  switch (phase) {
                    case 'setup':
                      earlier.setup = value as ValidationResult['setup'];
                      break;
                    case 'lint':
                      earlier.lint = value as ValidationResult['lint'];
                      break;
                    case 'sast':
                      earlier.sast = value as ValidationResult['sast'];
                      break;
                    case 'build':
                      build = value as ValidationResult['smoke']['build'];
                      break;
                    case 'test':
                      earlier.test = value as ValidationResult['test'];
                      break;
                    case 'health':
                      health = value as ValidationResult['smoke']['health'];
                      break;
                    case 'facts':
                      earlier.factValidation = value as ValidationResult['factValidation'];
                      break;
                  }
                }
                callbacks?.onPhaseCompleted?.(phase, status, value);
              },
              onReviewerBudgetRefused: (error) => {
                reviewerBudgetRefused = true;
                operationDiagnostic ??= reviewerBudgetDiagnostic(sourcePod, error);
                callbacks?.onReviewerBudgetRefused?.(error);
              },
            }),
          );
          engineSettled = true;
          if (result.overall === 'pass') await assertPreparationCurrent?.();
        } catch (validateErr) {
          logger.error({ err: validateErr, podId, attempt }, logMessage);
          const preparationFailure =
            validateErr instanceof AutopodError &&
            validateErr.code === 'REPOSITORY_PREPARATION_FAILED';
          const sourceRefusal =
            !engineStarted && validateErr instanceof TaskRetryBlockedError
              ? validateErr.diagnostic
              : undefined;
          if (!result) {
            result = makeUnexpectedValidationFailureResult(
              podId,
              attempt,
              preparationFailure ? new Error(validateErr.message) : validateErr,
            );
            Object.assign(result, earlier);
            if (build) result.smoke.build = build;
            if (health) result.smoke.health = health;
            if (pages) result.smoke.pages = pages;
          }
          if (sourceRefusal) operationDiagnostic = sourceRefusal;
          if (engineStarted && !engineSettled)
            operationDiagnostic = {
              version: 1,
              operation: 'validation_engine',
              podId,
              generation: pod.lifecycleGeneration,
              phase: witnessedPhase,
              commandDispatch: 'unknown',
              cause: safeValidationCause(validateErr),
            };
          result.overall = 'fail';
          // Engine entry and a phase callback are not process receipts.
          result.infrastructureFailure = {
            phase: witnessedPhase ?? 'setup',
            code: sourceRefusal
              ? 'REVIEW_SOURCE_UNAVAILABLE'
              : !engineStarted &&
                  validateErr instanceof RepositoryPreparationError &&
                  validateErr.terminationUnverified
                ? 'EXEC_EXIT_UNVERIFIED'
                : !engineStarted &&
                    validateErr instanceof RepositoryPreparationError &&
                    validateErr.execution
                  ? 'EXEC_INTERRUPTED'
                  : (!engineStarted || engineSettled) &&
                      validateErr instanceof AutopodError &&
                      validateErr.code === 'REPOSITORY_PREPARATION_FAILED'
                    ? validateErr.code
                    : 'VALIDATION_ENGINE_TERMINATION_UNVERIFIED',
            message:
              sourceRefusal && validateErr instanceof TaskRetryBlockedError
                ? validateErr.message
                : !engineStarted || engineSettled
                  ? 'Repository preparation did not qualify this validation candidate; inspect preparation provenance before retrying.'
                  : 'Validation interrupted; command exit unverified.',
            retryable: false,
            ...(!engineStarted &&
            validateErr instanceof RepositoryPreparationError &&
            validateErr.execution
              ? { execution: validateErr.execution }
              : {}),
          };
        }
        if (dispatchId) result.executionDispatchId = dispatchId;
        const failure = result.infrastructureFailure;
        if (
          !operationDiagnostic &&
          failure &&
          (failure.command ||
            failure.nonDispatch ||
            failure.execution ||
            requiresValidationSettlement({ lastValidationResult: result }))
        ) {
          operationDiagnostic = {
            version: 1,
            operation: 'validation_engine',
            podId,
            generation: pod.lifecycleGeneration,
            phase: failure.phase,
            commandDispatch: failure.nonDispatch
              ? 'not_attempted_proven'
              : (failure.command?.dispatch ??
                (failure.execution?.observedExitCode !== undefined ? 'attempted' : 'unknown')),
            observedExitCode: failure.execution?.observedExitCode,
            cause: failure.command?.cause ?? {
              code: failure.nonDispatch?.causeCode ?? failure.code,
              ...(failure.nonDispatch && { statusCode: failure.statusCode }),
            },
          };
        }
        const diagnostic = operationDiagnostic ?? result.operationDiagnostic;
        if (diagnostic)
          result.operationDiagnostic = {
            ...diagnostic,
            ...(admission && { admissionId: admission.id }),
            ...(result.executionDispatchId && { dispatchId: result.executionDispatchId }),
          };
        if (memoryRecovery && result.overall === 'pass') {
          await validationConfig.assertTestMemoryCurrent?.();
          const actual = result.test?.memoryEvidence;
          requireMemoryImprovement(validationConfig.requiredTestMemory, actual);
          const metadata = await cm.getExecutionMetadata?.(validationConfig.containerId);
          const resourceKey = await cm.getResourceKey?.(validationConfig.containerId);
          ownership.assertCurrent();
          if (
            !actual ||
            actual.containerId !== validationConfig.containerId ||
            actual.resourceKey !== resourceKey ||
            actual.imageDigest !== metadata?.imageDigest ||
            !metadata?.memoryLimitBytes ||
            actual.containerLimitBytes > metadata.memoryLimitBytes
          )
            throw new TaskRetryBlockedError(
              'Actual test allocation changed before source certification',
            );
        }
        // Source certification is separate from the actual engine outcome. A
        // superseded observer cannot turn completed checks into a synthetic
        // failure or publish source proof into the replacement invocation.
        if (sourceAdmission && !result.infrastructureFailure && ownership.isCurrent()) {
          try {
            const afterPod = ownership.assertCurrent();
            const after = await inspectValidationSource(cm, afterPod);
            if (ownership.isCurrent()) {
              const before = validationConfig.reviewSource;
              if (!after.source) sourceCertificationBlock = validationSourceObservationBlock(after);
              else if (
                before &&
                (before.head !== after.source.head || before.tree !== after.source.tree)
              )
                sourceCertificationBlock = changedValidationSource;
              else if (
                !podRepo.validationSources?.finish(
                  sourceAdmission,
                  ownership.assertCurrent(),
                  resolveEffectiveBoundProfile(afterPod),
                  after.source,
                  result,
                )
              )
                sourceCertificationBlock =
                  'The passing result was not bound to the exact checked source.';
            }
          } catch {
            sourceCertificationBlock = 'Exact-source certification could not be recorded.';
            logger.warn(
              { podId },
              'Validation source certification unavailable; original engine result retained without publication authority',
            );
          }
        }
        if (recoverySource && result.overall === 'pass') {
          try {
            const after = await observeRecoveryCheckSource(
              cm,
              ownership.assertCurrent(),
              recovery?.facts.prepared,
            );
            ownership.assertCurrent();
            if (configurationDigest(after) !== configurationDigest(recoverySource))
              throw new TaskRetryBlockedError('Recovery source changed during checks');
          } catch {
            result = {
              ...result,
              overall: 'fail',
              infrastructureFailure: {
                phase: 'build',
                code: 'RECOVERY_FORK_CHECK_SOURCE_UNVERIFIED',
                message:
                  'Recovery source could not be verified unchanged after checks; retain evidence for investigation.',
                retryable: false,
              },
            };
          }
        }
        atomicPodChange(podRepo, () => {
          if (dispatchId) podRepo.validationExecutions?.recordOutcome(result, dispatchId);
          if (admission && retryLedger)
            retryLedger.finish(
              admission.id,
              requiresValidationSettlement({ lastValidationResult: result })
                ? 'nonretryable'
                : validationController.signal.aborted
                  ? 'cancelled'
                  : result.overall === 'pass'
                    ? 'pass'
                    : result.infrastructureFailure?.retryable ||
                        isReviewInfrastructureOnlyFailure(result)
                      ? 'transient'
                      : 'nonretryable',
              Math.round(performance.now() - started),
            );
          if (
            recoverySource &&
            result.overall === 'pass' &&
            !validationController.signal.aborted &&
            !requiresValidationSettlement({ lastValidationResult: result })
          ) {
            if (!admission)
              throw new TaskRetryBlockedError('Recovery checks require durable retry admission');
            podRepo.recoveryForks!.recordChecks(podId, recoverySource, result, admission.id);
          }
        });
        // Publish measured, completed dispatch evidence before any downstream
        // checkpoint/source operation. Logical history/completion stays with the caller.
        if (dispatchId && !requiresValidationSettlement({ lastValidationResult: result }))
          deps.publishValidationResult(podId, attempt, result, { intermediate: true });
        // Settle the exact historical admission before discarding a superseded result.
        ownership.assertCurrent();
        if (
          result.overall === 'pass' &&
          !validationController.signal.aborted &&
          sourceCertificationBlock
        )
          onSourceCertificationBlocked?.(sourceCertificationBlock);
        return result;
      } catch (err) {
        ownership.assertCurrent();
        throw err;
      }
    };

    try {
      let result = await runValidation();
      for (const [index, waitMs] of infrastructureBackoffs.entries()) {
        const failedCommand = result.infrastructureFailure;
        if (
          savedHostChecks ||
          retainedBudgetWasSelected ||
          // A proven non-start for one command cannot authorize replay of
          // preparation or other mutable steps already run by this admission.
          (validationConfig.executionTarget ?? podRepo.getOrThrow(podId).executionTarget) ===
            'sandbox' ||
          requiresValidationSettlement({ lastValidationResult: result }) ||
          failedCommand?.command ||
          failedCommand?.execution ||
          failedCommand?.nonDispatch ||
          !failedCommand?.retryable ||
          validationController.signal.aborted
        )
          break;
        ownership.assertCurrent();
        // Archive/account the completed intermediate result before the next
        // admission. A raw returned outcome alone is not publication evidence.
        if (result.executionDispatchId)
          deps.publishValidationResult(podId, attempt, result, { intermediate: true });
        emitActivityStatus(
          podId,
          `${validationInfrastructureFailureLabel(result)} — retrying validation without agent rework (${index + 1}/${infrastructureBackoffs.length})`,
        );
        if (!retryLedger && waitMs > 0) await sleep(waitMs);
        if (validationController.signal.aborted) break;
        try {
          result = await runValidation();
        } catch (err) {
          if (!(err instanceof TaskRetryBlockedError) || err.diagnostic) throw err;
          // Preserve the result of work that actually executed before the next
          // admission was denied. The caller still records and parks that failure.
          emitActivityStatus(podId, err.message);
          podRepo.update(podId, { failureReason: err.message });
          break;
        }
      }

      if (reviewerBudgetRefused && result.infrastructureFailure?.code === 'REVIEW_UNAVAILABLE') {
        emitActivityStatus(
          podId,
          `${result.infrastructureFailure.message} Automatic review replay is blocked; checks require a separate eligible request.`,
        );
      } else if (isReviewInfrastructureOnlyFailure(result)) {
        const reason = result.reviewSkipReason ?? '';
        const hold = Math.max(
          reason.lastIndexOf(`${REVIEW_ADMISSION_BLOCKED}: `),
          reason.lastIndexOf(`${REVIEW_RETRY_BLOCKED}: `),
        );
        emitActivityStatus(
          podId,
          hold >= 0
            ? `${reason.slice(hold)} — needs human review`
            : `${reviewInfrastructureFailureLabel(result)} after one Review retry — needs human review`,
        );
      }

      return result;
    } finally {
      validationConfig.testTimeout = originalTestTimeout;
      validationConfig.outerTestTimeout = originalOuterTestTimeout;
    }
  }

  return { validateWithInfrastructureRetries };
}
