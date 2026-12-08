import { AutopodError, type ValidationInfrastructureFailure } from '@autopod/shared';

export type ExecInterruption = NonNullable<ValidationInfrastructureFailure['execution']>;

/** Construct only at a concrete adapter boundary before attempting target start.
 * This is evidence about the target, not an exit code or settlement of old work.
 */
export class ExecNotDispatchedError extends AutopodError {
  readonly nonDispatch: NonNullable<ValidationInfrastructureFailure['nonDispatch']>;

  constructor(
    boundary: NonNullable<ValidationInfrastructureFailure['nonDispatch']>['boundary'],
    readonly cause: unknown,
  ) {
    const underlying = cause as { code?: unknown; statusCode?: unknown } | null;
    super(
      `Sandbox target command was not dispatched (${boundary}): ${cause instanceof Error ? cause.message : String(cause)}`,
      'EXEC_NOT_DISPATCHED',
      typeof underlying?.statusCode === 'number' ? underlying.statusCode : 502,
    );
    this.nonDispatch = {
      provider: 'azure-sandbox',
      boundary,
      ...(typeof underlying?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(underlying.code)
        ? { causeCode: underlying.code }
        : {}),
    };
  }
}

/** An interruption and cleanup are separate from an observed command exit. */
export class ExecInterruptedError extends AutopodError {
  constructor(
    readonly execution?: ExecInterruption,
    /** Operator-safe diagnostic from the adapter, never an underlying exception message. */
    readonly diagnostic?: string,
  ) {
    const budget = execution?.timeoutMs;
    const reason =
      execution?.cause === 'timeout'
        ? `Execution timed out${budget === undefined ? '' : ` after ${budget}ms`}`
        : (diagnostic ?? 'Execution cancelled');
    const observed = execution?.observedExitCode;
    const outcome =
      observed === undefined
        ? 'Command exit is unverified.'
        : `Command exit observed with code ${observed}; required validation is incomplete.`;
    super(
      execution
        ? `${reason}${execution.cause === 'timeout' && diagnostic ? `; ${diagnostic}` : ''}; cleanup ${execution.cleanup}. ${outcome} Automatic retry blocked; reconcile termination before explicit validation Resume. Partial output may contain test failures.`
        : 'Streaming exec exit was not observed; verify termination before another execution.',
      observed === undefined ? 'EXEC_EXIT_UNVERIFIED' : 'EXEC_INTERRUPTED',
      409,
    );
  }
}

/** A start was attempted on the PID-only wrapper, and the transport lost exit evidence. */
export class OrdinarySandboxStreamLostError extends ExecInterruptedError {
  constructor(closeCode?: number) {
    super();
    const close = closeCode === undefined ? '' : ` (WebSocket close ${closeCode})`;
    this.message = `Azure exec stream lost after start was attempted${close}. Process exit is unverified.`;
  }
}

/** A transport failure is not an observed process exit, including nonzero exit. */
export function unverifiedExecExit(cause?: unknown, cancelled = false): AutopodError {
  if (!cancelled && cause instanceof AutopodError && cause.code === 'AZURE_SANDBOX_EXEC_STREAM') {
    const { transport } = cause as AutopodError & {
      transport?: {
        operation?: unknown;
        startSent?: unknown;
        nativeExecId?: unknown;
        closeCode?: unknown;
      };
    };
    if (
      transport?.operation === 'execStream' &&
      transport.startSent === true &&
      transport.nativeExecId === undefined
    ) {
      const { closeCode } = transport;
      return new OrdinarySandboxStreamLostError(
        typeof closeCode === 'number' &&
          Number.isInteger(closeCode) &&
          closeCode >= 1000 &&
          closeCode <= 4999
          ? closeCode
          : undefined,
      );
    }
  }
  const execution = (cause as { execution?: ExecInterruption } | undefined)?.execution;
  return new ExecInterruptedError(
    execution ?? (cancelled ? { cause: 'cancelled', cleanup: 'unverified' } : undefined),
  );
}

export function isObservedExitCode(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
