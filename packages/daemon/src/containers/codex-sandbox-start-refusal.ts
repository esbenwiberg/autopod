import type { ExecNotDispatchedError } from './exec-exit-evidence.js';
import { SandboxInfrastructureError } from './sandbox-api-client.js';

export type CodexSandboxStartBoundary = 'runtime-config' | 'wrapper-staging';

/** A transient 403 at a boundary that has not attempted to start Codex. */
export class CodexSandboxStartRefusal extends SandboxInfrastructureError {
  constructor(
    readonly boundary: CodexSandboxStartBoundary,
    error: SandboxInfrastructureError,
  ) {
    super(error.statusCode, error.diagnostics);
    this.name = 'CodexSandboxStartRefusal';
  }

  static fromExec(error: ExecNotDispatchedError): CodexSandboxStartRefusal | null {
    return error.nonDispatch.boundary === 'wrapper-staging' &&
      error.cause instanceof SandboxInfrastructureError
      ? new CodexSandboxStartRefusal('wrapper-staging', error.cause)
      : null;
  }
}
