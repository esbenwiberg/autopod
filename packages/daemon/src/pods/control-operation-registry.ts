import { AsyncLocalStorage } from 'node:async_hooks';

/** Runtime quiescence for already-entered facade controls, before their first external await.
 * Durable provider intents and execution ledgers remain independently authoritative across restart.
 */
export function createControlOperationRegistry(
  assertMutationAllowed: (podId: string, operation: string) => void = () => {},
) {
  const active = new Map<string, Set<symbol>>();
  const invocation = new AsyncLocalStorage<{ podId: string; token: symbol; operation: string }>();
  function wrap<T extends object>(target: T): T {
    const cache = new Map<PropertyKey, { original: unknown; wrapped: unknown }>();
    const synchronous = new Set([
      'notifyEscalation',
      'nudgeSession',
      'refreshReadinessAfterQualityScore',
      'interruptValidation',
      'setSkipValidation',
      'createMemoryWorkspace',
      'createHistoryWorkspace',
      'authorizeValidationRecoveryBudget',
    ]);
    return new Proxy(target, {
      get(object, key, receiver) {
        const value = Reflect.get(object, key, receiver);
        if (
          typeof value !== 'function' ||
          key === 'submitOperatorDisposal' ||
          key === 'observeOperatorDisposal' ||
          key === 'isHostedRestartIdle' ||
          key === 'recoverStalledWorker' ||
          key === 'prepareSavedWorkDraft' ||
          key === 'confirmSavedWorkDraft' ||
          key === 'observeSavedWorkDraft' ||
          key === 'cancelSavedWorkDraft' ||
          key === 'cancelSavedWorkDraftPreparation' ||
          key === 'previewRecoveryFork' ||
          key === 'createRecoveryFork' ||
          key === 'finalizeRetained' ||
          key === 'submitRetainedCleanup' ||
          key === 'observeRetainedCleanup' ||
          key === 'adoptSource' ||
          key === 'recoverCheckpoint' ||
          key === 'prepareRewriteRepair' ||
          key === 'checkRewriteRepair' ||
          key === 'continueRetained' ||
          // Exact replay/observation must work while their own durable claim is held.
          key === 'selectSavedHostChecks' ||
          key === 'observeSavedHostChecks' ||
          key === 'authorizeRepairContinuation' ||
          key === 'previewRepairContinuation' ||
          key === 'recoverInfrastructure' ||
          key === 'recoverArtifactChecks' ||
          key === 'reconcileInfrastructure' ||
          key === 'previewRetainedExecution' ||
          key === 'checkRetainedCandidate' ||
          key === 'reconcileCheckpointOutcome' ||
          key === 'recoverSandbox' ||
          key === 'abandonApprovalRewrite' ||
          key === 'reconcileValidationExecution' ||
          key === 'readValidationEvidence' ||
          key === 'readRecoveryFile' ||
          // This operation is permanently disabled and must reject before resource lookup.
          key === 'injectCredential' ||
          key === 'touchHeartbeat' ||
          /^(get|list|inspect|watch|assert)/.test(String(key))
        )
          return value;
        const prior = cache.get(key);
        if (prior?.original === value) return prior.wrapped;
        const wrapped = (...args: unknown[]) => {
          const id = args[0];
          if (typeof id !== 'string') return Reflect.apply(value, receiver, args);
          try {
            assertMutationAllowed(id, String(key));
          } catch (error) {
            if (synchronous.has(String(key))) throw error;
            return Promise.reject(error);
          }
          const token = Symbol(String(key));
          const claims = active.get(id) ?? new Set<symbol>();
          claims.add(token);
          active.set(id, claims);
          const release = () => {
            claims.delete(token);
            if (!claims.size && active.get(id) === claims) active.delete(id);
          };
          try {
            const result: unknown = invocation.run(
              { podId: id, token, operation: String(key) },
              () => Reflect.apply(value, receiver, args),
            );
            if (result instanceof Promise) {
              void result.then(release, release);
              return result;
            }
            release();
            return result;
          } catch (error) {
            release();
            throw error;
          }
        };
        cache.set(key, { original: value, wrapped });
        return wrapped;
      },
    });
  }
  return {
    wrap,
    isActive(
      podId: string,
      exceptCurrent?: 'authorizeValidationRecoveryBudget' | 'closeFailure',
    ): boolean {
      const current = invocation.getStore();
      return [...(active.get(podId) ?? [])].some(
        (token) =>
          !exceptCurrent ||
          current?.podId !== podId ||
          current.operation !== exceptCurrent ||
          current.token !== token,
      );
    },
  };
}
