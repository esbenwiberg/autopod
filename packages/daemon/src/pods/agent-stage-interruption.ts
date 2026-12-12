import { AutopodError, type Pod, WORKSPACE_PRESERVATION_FAILED } from '@autopod/shared';
import type { PodRepository } from './pod-repository.js';

type RunLedgerRepo = Pick<PodRepository, 'taskExecutions' | 'completionJournal'>;
type StagePod = Pick<
  Pod,
  'id' | 'status' | 'lifecycleGeneration' | 'finalization' | 'containerId' | 'executionTarget'
>;

/**
 * True when this failed pod's latest worker run in the current lifecycle ended
 * without completing (provider/quota/runtime failure, hand-off, interruption)
 * and the lifecycle never reached validation: unfinished coding (#670). This
 * also covers a cycle that already settled (`agentSettledAt`, e.g. a complete
 * event followed by a fatal error) — the settled journal alone does not prove
 * the worker finished. Validation-stage failures, and runs whose termination is
 * still unsettled, are not interrupted agent stages.
 */
export function isAgentStageInterrupted(repo: RunLedgerRepo, pod: StagePod): boolean {
  if (pod.status !== 'failed') return false;
  const ledger = repo.taskExecutions;
  let run = ledger?.latestRun?.(pod.id, pod.lifecycleGeneration);
  let journal = pod.finalization?.generation === pod.lifecycleGeneration ? pod.finalization : null;
  // Older daemons advanced once before a refused Rework. Only recover that
  // interruption when the old journal and settled run name this exact resource
  // and nothing has started in the new generation.
  if (!run && !journal && pod.executionTarget === 'local' && pod.containerId) {
    const generation = pod.lifecycleGeneration - 1;
    const previous = ledger?.latestRun?.(pod.id, generation);
    journal = repo.completionJournal?.get(pod.id, generation) ?? null;
    if (
      !previous ||
      journal?.cycle !== previous.cycle ||
      !ledger?.hasSettledRun?.({ ...pod, lifecycleGeneration: generation }, previous.cycle)
    )
      return false;
    run = previous;
  }
  if (!run?.endedAt || run.outcome === 'completed' || run.outcome === null) return false;
  if (journal) {
    if (journal.cycle > run.cycle) return false;
    const phase = journal.phase;
    if (phase === 'finalizing' || phase === 'finished') return false;
  }
  return true;
}

/** Operator-facing workspace preservation state for refusal messages. */
export function describeSourceSavedState(pod: Pick<Pod, 'finalization' | 'failureReason'>): string {
  if (pod.finalization?.sourcePreservedAt)
    return `Source saved: ${pod.finalization.sourcePreservedAt}.`;
  if (pod.failureReason?.includes(WORKSPACE_PRESERVATION_FAILED))
    return 'Source NOT saved — the original container is retained; inspect ap status before Rework.';
  return 'Workspace preservation was not verified — inspect ap status before Rework.';
}

/**
 * Resume only re-checks or publishes finished work. A failed pod whose current
 * worker cycle never settled (provider limit, crash, restart) has unfinished
 * source; validating or publishing it would treat partial work as the result.
 * The cycle phase leaves `running` once the worker settles or the pod enters
 * validation; `agentSettledAt` alone is only written with usage evidence.
 *
 * With the run ledger, a settled cycle whose latest worker run still ended
 * failed/paused/stopped before validation (#670: provider failure after a
 * completion event, or a complete-then-fatal interrupted turn) is refused too.
 */
export function assertSourceReadyForChecks(
  pod: StagePod & Pick<Pod, 'options' | 'failureReason'>,
  repo: RunLedgerRepo,
): void {
  if (pod.status !== 'failed' || pod.options?.agentMode === 'interactive') return;
  if (
    pod.failureReason?.startsWith('[AUTO_COMMIT_FAILED]') ||
    pod.failureReason?.startsWith('[COMPLETION_DIFF_UNVERIFIED]')
  ) {
    throw new AutopodError(
      `Git could not verify the completed source. Resolve the Git error and run ap rework ${pod.id} before retrying checks.`,
      'COMPLETION_SOURCE_UNVERIFIED',
      409,
    );
  }
  const cycle = pod.finalization;
  const unsettled =
    !!cycle &&
    cycle.generation === pod.lifecycleGeneration &&
    cycle.phase === 'running' &&
    cycle.agentSettledAt === null;
  if (unsettled)
    throw new AutopodError(
      `The agent did not finish its last run, so checks would validate unfinished work. Continue the agent with Rework (ap rework ${pod.id}).`,
      'AGENT_RUN_UNFINISHED',
      409,
    );
  if (isAgentStageInterrupted(repo, pod))
    throw new AutopodError(
      `The agent's last run failed before it finished, so checks would validate unfinished work. Continue the agent with Rework (ap rework ${pod.id}), or on the profile primary provider (ap continue-provider ${pod.id} --primary). ${describeSourceSavedState(pod)}`,
      'AGENT_RUN_UNFINISHED',
      409,
    );
}
