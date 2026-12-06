import type { PodBridge, ValidationPhaseName, ValidationPhaseResult } from '../pod-bridge.js';
import {
  consumeOperatorMessages,
  type OperatorMessageInterruption,
} from './operator-message-interlock.js';

export interface ValidateLocallyInput {
  /**
   * Subset of phases to run. Defaults to all phases the profile has commands
   * for, in the same order the daemon uses (setup -> lint -> build -> tests).
   * Setup is prepended to downstream requests when configured. Tests are
   * skipped automatically when build runs and fails.
   */
  phases?: ValidationPhaseName[];
}

export interface ValidateLocallyPhaseResult extends Omit<ValidationPhaseResult, 'passed'> {
  /** True when an earlier phase (setup or build) failed and this phase was skipped. */
  skipped?: boolean;
  skippedReason?: string;
}

export interface ValidateLocallyResult {
  /** True when at least one configured command ran and all ran to a normal zero exit. */
  allCommandsExitedZero: boolean;
  /** No artifact, test execution, or final validation result is independently verified. */
  evidence: 'command_exit_only';
  results: ValidateLocallyPhaseResult[];
  operatorInterruption?: OperatorMessageInterruption;
}

const DEFAULT_PHASE_ORDER: ValidationPhaseName[] = ['setup', 'lint', 'build', 'tests'];

export async function validateLocally(
  podId: string,
  input: ValidateLocallyInput,
  bridge: PodBridge,
): Promise<string> {
  const requested = input.phases?.length
    ? ensureSetupFirst(dedupe(input.phases))
    : DEFAULT_PHASE_ORDER;

  for (const phase of requested) {
    if (!isValidPhase(phase)) {
      throw new Error(`Unknown phase "${phase}". Valid phases: ${DEFAULT_PHASE_ORDER.join(', ')}.`);
    }
  }

  // Run in canonical order regardless of caller-provided order. Setup is always
  // considered first so profile tooling is prepared before downstream phases.
  const ordered = DEFAULT_PHASE_ORDER.filter((p) => requested.includes(p));

  const response: ValidateLocallyResult = {
    allCommandsExitedZero: false,
    evidence: 'command_exit_only',
    results: [],
  };
  const { results } = response;
  let setupFailedThisRun = false;
  let buildFailedThisRun = false;

  const preflight = consumeOperatorMessages(podId, 'validate_locally', bridge);
  if (preflight) {
    return JSON.stringify({ ...response, operatorInterruption: preflight }, null, 2);
  }

  for (const phase of ordered) {
    if (phase !== 'setup' && setupFailedThisRun) {
      results.push(
        skippedPhase(phase, 'Setup failed earlier in this run; downstream phases skipped.'),
      );
      continue;
    }

    if (phase === 'tests' && buildFailedThisRun) {
      results.push(
        skippedPhase(
          phase,
          'Build failed earlier in this run; tests skipped, same as the daemon pipeline.',
        ),
      );
      continue;
    }

    const { passed: exitedZero, ...result } = await bridge.runValidationPhase(podId, phase);
    results.push(result);

    const interruption = consumeOperatorMessages(podId, 'validate_locally', bridge);
    if (interruption) {
      return JSON.stringify({ ...response, operatorInterruption: interruption }, null, 2);
    }

    if (phase === 'setup' && result.configured && !exitedZero) {
      setupFailedThisRun = true;
    }

    if (phase === 'build' && result.configured && !exitedZero) {
      buildFailedThisRun = true;
    }
  }

  const ranAny = results.some((r) => r.configured && !r.skipped);
  response.allCommandsExitedZero =
    ranAny && results.every((r) => !r.configured || (r.exitCode === 0 && !r.interruption));
  return JSON.stringify(response, null, 2);
}

function isValidPhase(phase: string): phase is ValidationPhaseName {
  return DEFAULT_PHASE_ORDER.includes(phase as ValidationPhaseName);
}

function ensureSetupFirst(requested: ValidationPhaseName[]): ValidationPhaseName[] {
  return ['setup', ...requested.filter((phase) => phase !== 'setup')];
}

function skippedPhase(
  phase: ValidationPhaseName,
  skippedReason: string,
): ValidateLocallyPhaseResult {
  return {
    phase,
    configured: false,
    exitCode: null,
    command: null,
    durationMs: 0,
    output: '',
    skipped: true,
    skippedReason,
  };
}

function dedupe<T>(items: T[]): T[] {
  return Array.from(new Set(items));
}
