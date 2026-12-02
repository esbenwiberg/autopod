import type { ExecNotDispatchedError } from './exec-exit-evidence.js';
import { SandboxInfrastructureError } from './sandbox-api-client.js';

export type CodexSandboxStartBoundary = 'runtime-config' | 'wrapper-staging';
export type CodexSandboxConfigOperation = 'upload' | 'install' | 'readability';

/** A transient 403 before Codex dispatch. Not proof of config command exit or restart authority. */
export class CodexSandboxStartRefusal extends SandboxInfrastructureError {
  constructor(
    readonly boundary: CodexSandboxStartBoundary,
    error: SandboxInfrastructureError,
    readonly configOperation?: CodexSandboxConfigOperation,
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
