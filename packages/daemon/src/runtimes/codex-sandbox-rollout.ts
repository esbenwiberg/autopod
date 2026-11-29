import type { ContainerManager } from '../interfaces/container-manager.js';

/** One invocation's coalesced, bounded snapshots. Late collectors cannot publish. */
export function createCodexSandboxRollout(options: {
  containerManager: ContainerManager;
  containerId: string;
  containerPath: string;
  hostPath: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  sessionId: () => string | undefined;
}) {
  let inFlight: Promise<void> | undefined;
  let updatePendingDeadline: ((deadline: number, final: boolean) => void) | undefined;
  const assertCurrent = () => {
    options.signal.throwIfAborted();
    options.assertCurrent();
  };
  return {
    assertCurrent,
    refresh(timeoutMs: number, phase: 'background' | 'final' = 'background'): Promise<void> {
      assertCurrent();
      const deadline = Date.now() + timeoutMs;
      const final = phase === 'final';
      if (inFlight) {
        updatePendingDeadline?.(deadline, final);
        return inFlight;
      }
      const controller = new AbortController();
      const sessionId = options.sessionId();
      const timeout = () =>
        controller.abort(new DOMException('Codex sandbox snapshot timed out', 'TimeoutError'));
      let expiresAt = deadline;
      let finalizing = final;
      const assertSnapshotCurrent = () => {
        if (Date.now() >= expiresAt) timeout();
        controller.signal.throwIfAborted();
        assertCurrent();
        if (options.sessionId() !== sessionId)
          throw new Error('Codex sandbox snapshot session was superseded');
      };
      const cancel = () => controller.abort(options.signal.reason);
      options.signal.addEventListener('abort', cancel, { once: true });
      let timer = setTimeout(timeout, timeoutMs);
      updatePendingDeadline = (requestedDeadline, requestedFinal) => {
        if (Date.now() >= expiresAt) timeout();
        if (controller.signal.aborted || (finalizing && !requestedFinal)) return;
        // The first final reader owns the deadline, not the live poll that
        // happened to start this read. Further joins can never extend it.
        if (requestedFinal && !finalizing) finalizing = true;
        else if (requestedDeadline >= expiresAt) return;
        expiresAt = requestedDeadline;
        clearTimeout(timer);
        timer = setTimeout(timeout, expiresAt - Date.now());
      };
      const aborted = new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
          once: true,
        });
      });
      const extraction = Promise.resolve().then(() => {
        assertSnapshotCurrent();
        return options.containerManager.extractDirectoryFromContainer(
          options.containerId,
          options.containerPath,
          options.hostPath,
          undefined,
          { signal: controller.signal, assertCurrent: assertSnapshotCurrent },
        );
      });
      const pending = Promise.race([extraction, aborted])
        .then(() => assertSnapshotCurrent())
        .finally(() => {
          clearTimeout(timer);
          options.signal.removeEventListener('abort', cancel);
          controller.abort();
          if (inFlight === pending) {
            inFlight = undefined;
            updatePendingDeadline = undefined;
          }
        });
      inFlight = pending;
      return pending;
    },
  };
}

export type CodexSandboxRollout = ReturnType<typeof createCodexSandboxRollout>;
