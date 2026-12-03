import { randomUUID } from 'node:crypto';
import type { ExecOptions, ExecResult } from '../interfaces/container-manager.js';
import { ExecInterruptedError, ExecNotDispatchedError } from './exec-exit-evidence.js';
import type { SandboxApiClient } from './sandbox-api-client.js';
import {
  SANDBOX_GOAL_SUPERVISOR_ENV,
  sandboxGoalExit,
  sandboxGoalProcess,
  sandboxGoalRoot,
  sandboxGoalSupervisor,
} from './sandbox-goal-process.js';

const STAGE = `import os,sys
root=sys.argv[1];os.mkdir(root,0o700)
with open(root+'/supervisor.py','x') as f:f.write(sys.argv[2])
os.chmod(root+'/supervisor.py',0o700)
`;
const OBSERVE = `import pathlib,sys
p=pathlib.Path(sys.argv[1])
print(p.read_text() if p.exists() else 'null')
`;
const STOP = `import pathlib,sys
pathlib.Path(sys.argv[1]).touch(mode=0o600)
`;

const POLL_MS = 250;
const MAX_CONSECUTIVE_READ_FAILURES = 3;

class SupervisorTransportError extends Error {
  constructor(
    message: string,
    readonly responseStatus?: number,
  ) {
    super(message);
  }
}
class SupervisorEvidenceError extends Error {}
class SupervisorTimeoutError extends ExecInterruptedError {}

function transportFailure(error: unknown): SupervisorTransportError {
  // Raw exceptions and unrecognized transport fields may include credentials.
  const transport = (
    error as {
      transport?: { failure?: unknown; operationId?: unknown; responseStatus?: unknown };
    } | null
  )?.transport;
  const failure = transport?.failure;
  const id = transport?.operationId;
  const status = transport?.responseStatus;
  const classification =
    typeof failure === 'string' &&
    /^(timeout|authentication|http|pre_dispatch|invalid_response|network|unknown)$/.test(failure)
      ? failure
      : 'unavailable';
  const http =
    typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
      ? `, HTTP ${status}`
      : '';
  const correlation =
    typeof id === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)
      ? `, operation ${id}`
      : '';
  return new SupervisorTransportError(
    `${classification}${http}${correlation}`,
    typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
      ? status
      : undefined,
  );
}

/** The exact private receipt may settle a lost acknowledgement or read, but
 * only before cleanup begins. Neither uncertainty nor polling replays a launch.
 */
export async function runSandboxObservedExec(
  client: Pick<SandboxApiClient, 'exec' | 'supportsBoundedExec'>,
  containerId: string,
  command: string[],
  options: ExecOptions,
  requireStartedChild = false,
): Promise<ExecResult> {
  const timeoutMs = options.timeout ?? 300_000;
  const maxOutputBytes = options.maxOutputBytes ?? 65536;
  if (
    client.supportsBoundedExec !== true ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    !Number.isSafeInteger(maxOutputBytes) ||
    maxOutputBytes < 4 ||
    maxOutputBytes > 65536 ||
    options.user ||
    options.stdin ||
    options.onProcessCreated ||
    options.onProcessStarted
  )
    throw new Error('Unsupported observed Sandbox execution options');
  let identity = sandboxGoalProcess(containerId, randomUUID());
  let root = sandboxGoalRoot(identity);
  const deadline = Date.now() + timeoutMs;
  const check = () => {
    options.assertCurrent?.();
    if (Date.now() >= deadline)
      throw new ExecInterruptedError({ cause: 'timeout', cleanup: 'unverified', timeoutMs });
  };
  const rpc = async (argv: string[], cleanupDeadline?: number) => {
    if (cleanupDeadline === undefined) check();
    const rpcDeadline = Math.min(
      cleanupDeadline ?? deadline,
      Date.now() + (cleanupDeadline === undefined ? 5000 : 1000),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const timeoutMs = Math.max(1, rpcDeadline - Date.now());
    const bounded = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new SupervisorTransportError('RPC deadline exceeded'));
      }, timeoutMs);
    });
    let result: Awaited<ReturnType<SandboxApiClient['exec']>>;
    try {
      // The provider's fetch budget doesn't bound time waiting on authorization.
      // Keep our own wait bounded, and fence requests that have not yet sent.
      result = await Promise.race([
        bounded,
        client.exec(containerId, argv, {
          user: 'root',
          env: SANDBOX_GOAL_SUPERVISOR_ENV,
          timeoutMs,
          maxOutputBytes: 100_000,
          singleAttempt: true,
          ...(requireStartedChild && { rejectRedirect: true }),
          beforeSend: () => {
            if (cleanupDeadline === undefined) check();
            if (expired || Date.now() >= rpcDeadline)
              throw new SupervisorTransportError('RPC deadline exceeded');
          },
        }),
      ]);
    } catch (error) {
      throw error instanceof SupervisorTransportError ? error : transportFailure(error);
    } finally {
      clearTimeout(timer);
    }
    if (Date.now() >= rpcDeadline) throw new SupervisorTransportError('RPC deadline exceeded');
    if (result.exitCode !== 0) throw new SupervisorEvidenceError('Supervisor request failed');
    return result;
  };
  const observe = async (cleanupDeadline?: number) => {
    const result = await rpc(['python3', '-I', '-c', OBSERVE, identity.pidPath], cleanupDeadline);
    try {
      const value = JSON.parse(result.stdout);
      const code = value === null ? null : sandboxGoalExit(identity, result.stdout);
      if (code !== null && requireStartedChild && value.childStarted !== true)
        throw new SupervisorEvidenceError('Supervisor child start was not observed');
      return { value, code };
    } catch {
      throw new SupervisorEvidenceError('Supervisor receipt invalid or mismatched');
    }
  };
  const pause = (until: number, interval: number) =>
    new Promise((resolve) =>
      setTimeout(resolve, Math.min(interval, Math.max(0, until - Date.now()))),
    );
  let launchAttempted = false;
  let launchIssue: string | undefined;
  let readIssue: string | undefined;
  let consecutiveReadFailures = 0;
  const stage = () =>
    rpc([
      'python3',
      '-I',
      '-c',
      STAGE,
      root,
      sandboxGoalSupervisor(identity, command, options.cwd, options.env, false, {
        maxOutputBytes,
        deadlineMs: deadline,
      }),
    ]);
  try {
    try {
      await stage();
    } catch (error) {
      if (!(error instanceof SupervisorTransportError) || error.responseStatus !== 403) throw error;
      // Staging only writes a file; --detach has not been attempted. Don't reuse
      // a partially staged path or replay a launch. Keep the original deadline.
      if (deadline - Date.now() <= 1_000) throw error;
      await pause(deadline, 1_000);
      check();
      identity = sandboxGoalProcess(containerId, randomUUID());
      root = sandboxGoalRoot(identity);
      await stage();
    }
    check();
    // Never replay this request, including when its response is lost.
    launchAttempted = true;
    try {
      await rpc(['python3', '-I', `${root}/supervisor.py`, '--detach']);
    } catch (error) {
      if (!(error instanceof SupervisorTransportError)) throw error;
      launchIssue = `Supervisor launch acknowledgement unavailable (${error.message})`;
      check();
    }
    for (;;) {
      check();
      let receipt: Awaited<ReturnType<typeof observe>>;
      try {
        receipt = await observe();
      } catch (error) {
        if (!(error instanceof SupervisorTransportError)) throw error;
        readIssue ??= `Supervisor receipt read unavailable (${error.message})`;
        check();
        if (++consecutiveReadFailures >= MAX_CONSECUTIVE_READ_FAILURES) throw error;
        await pause(deadline, POLL_MS);
        continue;
      }
      check();
      const { value, code } = receipt;
      if (value !== null) launchIssue = undefined; // Exact claim reconciles a lost acknowledgement.
      readIssue = undefined;
      consecutiveReadFailures = 0;
      if (code !== null) {
        if (value.timedOut === true)
          throw new SupervisorTimeoutError({
            cause: 'timeout',
            cleanup: 'confirmed',
            timeoutMs,
            observedExitCode: code,
          });
        if (
          value.timedOut !== false ||
          typeof value.output?.stdout !== 'string' ||
          typeof value.output?.stderr !== 'string'
        )
          throw new SupervisorEvidenceError('Supervisor result incomplete');
        const stdout = Buffer.from(value.output.stdout, 'base64');
        const stderr = Buffer.from(value.output.stderr, 'base64');
        if (
          stdout.length + stderr.length > maxOutputBytes ||
          stdout.toString('base64') !== value.output.stdout ||
          stderr.toString('base64') !== value.output.stderr
        )
          throw new SupervisorEvidenceError('Supervisor output invalid or exceeds bound');
        return { stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), exitCode: code };
      }
      await pause(deadline, POLL_MS);
    }
  } catch (error) {
    // The supervisor's own timeout receipt already establishes termination.
    if (error instanceof SupervisorTimeoutError) throw error;
    if (
      !launchAttempted &&
      error instanceof SupervisorTransportError &&
      error.responseStatus === 403
    )
      throw new ExecNotDispatchedError(
        'wrapper-staging',
        new Error(`Supervisor staging unavailable (${error.message})`),
      );
    // Keep the original failure separate from the best-effort termination evidence.
    const diagnostic =
      [
        launchIssue,
        readIssue,
        error instanceof SupervisorEvidenceError
          ? error.message
          : !launchAttempted && error instanceof SupervisorTransportError
            ? `Supervisor staging unavailable (${error.message})`
            : undefined,
      ]
        .filter(Boolean)
        .join('; ') || undefined;
    const timedOut =
      (error instanceof ExecInterruptedError && error.execution?.cause === 'timeout') ||
      Date.now() >= deadline;
    // Revoke a late detached start using the same supervisor; never launch another.
    let observedExitCode: number | undefined;
    if (launchAttempted) {
      try {
        await rpc(['python3', '-I', '-c', STOP, `${root}/stop`], Date.now() + 1000);
        const cleanupDeadline = Date.now() + 5000;
        do {
          const { code } = await observe(cleanupDeadline);
          if (code !== null) {
            observedExitCode = code;
            break;
          }
          await pause(cleanupDeadline, 100);
        } while (Date.now() < cleanupDeadline);
      } catch {
        /* Lost or rebound evidence remains unverified. */
      }
    }
    throw new ExecInterruptedError(
      {
        // Keep the existing interruption contract for callers. A lost observation
        // is described by its own diagnostic, not as a user cancellation.
        cause: timedOut ? 'timeout' : 'cancelled',
        timeoutMs,
        cleanup: observedExitCode === undefined ? 'unverified' : 'confirmed',
        ...(observedExitCode === undefined ? {} : { observedExitCode }),
      },
      diagnostic,
    );
  }
}
