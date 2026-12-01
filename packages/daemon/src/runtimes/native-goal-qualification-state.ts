import { closeSync, openSync } from 'node:fs';
import type {
  EffectiveLaunchConfig,
  GoalAttemptFence,
  NativeGoalObservation,
  NativeGoalProcessIdentity,
} from '@autopod/shared';
import type { Logger } from 'pino';
import { configurationDigest } from '../configuration/configuration-digest.js';
import { createDatabase } from '../db/connection.js';
import { runMigrations } from '../db/migrate.js';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { createGoalProcessRepository } from '../pods/goal-process-repository.js';
import { createGoalRepository } from '../pods/goal-repository.js';
import { recoverInterruptedNativeGoals } from '../pods/native-goal-startup-recovery.js';
import { createPodGoalService } from '../pods/pod-goal-service.js';
import { createPodRepository } from '../pods/pod-repository.js';
import { qualificationObjective } from './native-goal-qualification.js';

/** Scope is a brand-new scratch DB, never the source of provider credentials or the production DB. */
export function openGoalQualificationState(input: {
  stage: 'first' | 'resume';
  dbPath: string;
  migrations: string;
  logger: Logger;
  accountId: string;
  model: string;
  podId: string;
  image: string;
  containerId: string;
  manager: ContainerManager;
  onRecoveryFailure?(failure: string): void;
}) {
  if (input.stage === 'first') closeSync(openSync(input.dbPath, 'wx', 0o600));
  const db = createDatabase(input.dbPath, input.logger, { fileMustExist: true });
  try {
    if (input.stage === 'first') runMigrations(db, input.migrations, input.logger);
    // The full launch resolver is not part of this harness. This sealed synthetic
    // config only supplies the fields used by the real Goal recovery service.
    const launch = {
      task: qualificationObjective,
      intent: 'goal' as const,
      execution: { target: 'sandbox' as const },
      nativeGoalImage: input.image,
    };
    const config = { ...launch, digest: configurationDigest(launch) } as EffectiveLaunchConfig;
    const { podId, accountId, containerId } = input;
    const pods = createPodRepository(db);
    const goals = createGoalRepository(db);
    const processes = createGoalProcessRepository(db);
    const ledger = pods.taskExecutions;
    if (!ledger) throw new Error('QUALIFICATION_LEDGER_UNAVAILABLE');
    const service = createPodGoalService({
      db,
      pods,
      evidence: [],
      assertAllowed: async () => {
        throw new Error('QUALIFICATION_LAUNCH_NOT_ALLOWED');
      },
      assertCurrent: () => {
        throw new Error('QUALIFICATION_LAUNCH_NOT_ALLOWED');
      },
      publish: () => {},
      recovery: { readConfig: (id) => (id === podId ? config : null), manager: input.manager },
    });
    let fence: GoalAttemptFence | undefined;
    const active = () => {
      if (!fence) throw new Error('QUALIFICATION_NO_SCRATCH_ATTEMPT');
      return { podId, fence, containerId, accountId, configurationDigest: config.digest };
    };
    let identity: NativeGoalProcessIdentity | undefined;
    const requiredGoal = () => {
      const goal = goals.get(podId);
      if (!goal) throw new Error('QUALIFICATION_SCRATCH_GOAL_MISSING');
      return goal;
    };
    const begin = (cycle: number) => {
      const generation = pods.getOrThrow(podId).lifecycleGeneration;
      fence = {
        generation,
        attemptId: ledger.beginRun(podId, generation, cycle, {
          runtime: 'codex',
          model: input.model,
          providerAccountId: accountId,
        }),
      };
      goals.beginAttempt(podId, requiredGoal().revision, fence, 'codex');
      return fence;
    };
    const attachProcess = (process: NativeGoalProcessIdentity) => {
      processes.record(active(), process, 'agent');
      identity = process;
    };
    if (input.stage === 'first') {
      db.prepare(`INSERT INTO profiles (name,repo_url,default_branch,template,max_validation_attempts,default_runtime)
        VALUES ('qualification','https://github.com/autopod-fixture/qualification','main','node22',1,'codex')`).run();
      pods.insert({
        id: podId,
        profileName: 'qualification',
        task: config.task,
        status: 'running',
        model: input.model,
        runtime: 'codex',
        providerAccountIdSnapshot: accountId,
        providerIdSnapshot: 'openai',
        executionTarget: 'sandbox',
        branch: 'qualification',
        userId: 'native-goal-qualification',
        maxValidationAttempts: 1,
        skipValidation: true,
        outputMode: 'artifact',
        options: { agentMode: 'auto', output: 'none', validate: false, promotable: false },
        tokenBudget: 120_000,
      });
      pods.update(podId, { containerId });
      db.prepare(
        'UPDATE pods SET launch_config_digest=?, token_telemetry_accuracy=? WHERE id=?',
      ).run(config.digest, 'complete', podId);
      service.initialize(pods.getOrThrow(podId), config);
    } else {
      const pod = pods.getOrThrow(podId);
      if (
        pod.containerId !== containerId ||
        pod.launchConfigDigest !== config.digest ||
        pod.providerAccountIdSnapshot !== accountId
      )
        throw new Error('QUALIFICATION_SCRATCH_CUSTODY_MISMATCH');
    }
    return {
      checkpoint(observation: NativeGoalObservation, process: NativeGoalProcessIdentity) {
        db.transaction(() => {
          const attempt = begin(1);
          goals.bindSession(podId, attempt, observation.nativeSessionId);
          goals.observe(podId, attempt, observation);
          attachProcess(process);
          processes.confirmStarted(active(), process.execId);
        })();
      },
      async recover() {
        const before = requiredGoal();
        if (
          before.state !== 'active' ||
          before.executionStopped ||
          !before.nativeSessionId ||
          !before.fence ||
          !ledger.hasActiveRun(podId)
        )
          throw new Error('QUALIFICATION_NO_INTERRUPTED_GOAL');
        await recoverInterruptedNativeGoals(
          db,
          async (id) => {
            try {
              await service.recover(id);
            } catch (failure) {
              // Record only known classifications; never persist backend error bodies or secrets.
              const code =
                typeof failure === 'object' && failure !== null && 'code' in failure
                  ? failure.code
                  : null;
              const known =
                typeof code === 'string' &&
                /^(?:GOAL_[A-Z_]+|VALIDATION_[A-Z_]+|AZURE_[A-Z_]+|TASK_[A-Z_]+)$/.test(code);
              input.onRecoveryFailure?.(
                known
                  ? (code as string)
                  : failure instanceof Error &&
                      failure.message === 'Sandbox Goal termination is unconfirmed'
                    ? 'SANDBOX_SUPERVISOR_EXIT_UNCONFIRMED'
                    : 'RECOVERY_ERROR_UNCLASSIFIED',
              );
              throw failure;
            }
          },
          input.logger,
        );
        const paused = requiredGoal();
        const prior = db
          .prepare('SELECT outcome, failure_category FROM task_agent_runs WHERE id=?')
          .get(before.fence.attemptId) as { outcome: string; failure_category: string } | undefined;
        if (
          paused.state !== 'paused' ||
          !paused.executionStopped ||
          paused.nativeSessionId !== before.nativeSessionId ||
          paused.observedTokens < before.observedTokens ||
          ledger.hasActiveRun(podId) ||
          prior?.outcome !== 'paused' ||
          prior.failure_category !== 'native_goal_recovered' ||
          ledger.snapshot(podId).recordedUnclassifiedTokens !== paused.observedTokens
        )
          throw new Error('QUALIFICATION_DURABLE_RECOVERY_NOT_PROVEN');
        service.prepareResume(podId, paused.revision);
        const newAttempt = begin(2);
        goals.bindSession(podId, newAttempt, before.nativeSessionId);
        return { sessionId: before.nativeSessionId, observedTokens: paused.observedTokens };
      },
      attachProcess,
      observe(observation: NativeGoalObservation) {
        goals.observe(podId, active().fence, observation);
      },
      settle(final: NativeGoalObservation) {
        return db.transaction(() => {
          if (!identity) throw new Error('QUALIFICATION_PROCESS_OWNERSHIP_MISSING');
          const owner = active();
          goals.observe(podId, owner.fence, final);
          processes.confirmStopped(owner, identity.execId, null);
          const stopped = goals.confirmStopped(podId, owner.fence);
          ledger.finishRun(owner.fence.attemptId, 'completed', null);
          const usage = ledger.snapshot(podId);
          if (
            stopped.state !== 'achieved' ||
            !stopped.executionStopped ||
            ledger.hasActiveRun(podId) ||
            usage.recordedUnclassifiedTokens !== final.cumulativeTokens ||
            usage.recordedTotalTokens !== final.cumulativeTokens
          )
            throw new Error('QUALIFICATION_LEDGER_USAGE_MISMATCH');
          return usage.recordedTotalTokens;
        })();
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
