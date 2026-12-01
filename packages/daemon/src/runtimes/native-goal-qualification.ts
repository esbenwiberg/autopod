import {
  CONTAINER_HOME_DIR,
  type NativeGoalObservation,
  type NativeGoalProcessIdentity,
} from '@autopod/shared';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { verifyAgentCli } from './agent-cli-preflight.js';
import { CodexAppServerClient } from './codex-app-server-client.js';
import { CodexAppServerGoalSession } from './codex-app-server-goal-session.js';
import { inspectCodexGoalThreadUsage } from './codex-goal-thread-usage.js';
import { singleAgentGoalCliArgs } from './codex-single-agent-goal.js';
import { inspectNativeGoal } from './inspect-native-goal.js';
import { nativeGoalImageDigest } from './native-goal-capability.js';
import {
  loginGoalQualification,
  type readGoalQualificationAuth,
} from './native-goal-qualification-auth.js';

const HOME = `${CONTAINER_HOME_DIR}/.codex`;
const WORKSPACE = '/tmp/autopod-goal-qualification-workspace';
const beforeFile = `${WORKSPACE}/goal-proof-before`;
const releaseFile = `${WORKSPACE}/goal-proof-release`;
const afterFile = `${WORKSPACE}/goal-proof-after`;
export const qualificationObjective = `Before writing the READY marker, spawn one non-forked child agent to answer 2 + 2, wait for its result, and verify it answered 4. Do this only once, not again after resume. Create goal-proof-before containing READY. The operator will create goal-proof-release externally. Never create or change goal-proof-release. If it is absent, end the turn normally, keeping the native Goal active (do not mark it complete). After it appears, create goal-proof-after containing DONE and mark the native Goal complete. Use no other files or network.`;
const continuationObjective =
  'On the first turn, write READY to goal-proof-before. End that turn normally, leaving this Goal active. As soon as an automatic turn starts and READY exists, write DONE to goal-proof-after and mark the Goal complete. Do not use any child agent or network.';
const childObjective =
  'Use exactly one non-forked child agent, with low reasoning, to answer 2 + 2 without tools. Wait for its answer just once. If it says 4, finish. Do not start a second child or use network.';
export type UninterruptedGoalProof = 'continuation' | 'child' | 'cancellation' | 'single-agent';
const cancelObjective =
  'Keep the goal active until the operator cancels it. Do not invoke tools or mark the Goal complete.';

/** Fixed-objective app-server proof. The caller owns the disposable allocation and its deletion. */
export async function qualifyNativeGoal(input: {
  manager: ContainerManager;
  freshManager(): ContainerManager;
  uninterrupted?: UninterruptedGoalProof;
  restart?:
    | {
        checkpoint(observation: NativeGoalObservation, identity: NativeGoalProcessIdentity): never;
      }
    | {
        recover(): Promise<{ sessionId: string; observedTokens: number }>;
        observe(observation: NativeGoalObservation): void;
        attachProcess(identity: NativeGoalProcessIdentity): void;
        settle(final: NativeGoalObservation): number;
      };
  containerId: string;
  image: string;
  runtimeVersion: string;
  model: string;
  auth: ReturnType<typeof readGoalQualificationAuth>;
  deadline: number;
  recordProcess(identity: NativeGoalProcessIdentity): void;
  recordProgress(
    phase: string,
    counters?: { observedTokens?: number; turns?: number; goalState?: string },
  ): void;
}) {
  const { manager, containerId, deadline } = input;
  const singleAgent = input.uninterrupted === 'single-agent';
  const guard = () => {
    if (Date.now() >= deadline) throw new Error('QUALIFICATION_DEADLINE');
  };
  if (!manager.supportsExecRecovery || !manager.terminateRecordedExec)
    throw new Error('QUALIFICATION_PROCESS_RECOVERY_REQUIRED');
  const expected = nativeGoalImageDigest(input.image, 'sandbox');
  if (!expected || (await manager.getExecutionMetadata?.(containerId))?.imageDigest !== expected)
    throw new Error('QUALIFICATION_IMAGE_MISMATCH');
  const { cliVersion } = await verifyAgentCli(manager, containerId, 'codex', input.model, {
    assertCurrent: guard,
  });
  if (cliVersion !== input.runtimeVersion) throw new Error('QUALIFICATION_VERSION_MISMATCH');
  input.recordProgress('image-and-cli-verified');
  if (!input.restart || 'checkpoint' in input.restart) {
    const workspace = await manager.execInContainer(
      containerId,
      ['mkdir', '-m', '0700', '--', WORKSPACE],
      { cwd: '/tmp', timeout: 5000 },
    );
    if (workspace.exitCode !== 0) throw new Error('QUALIFICATION_WORKSPACE_UNAVAILABLE');
    // Images can ship a seeded home. Move it out of the way, without following a
    // symlink, only inside this newly allocated sandbox. Recovery uses this canonical path.
    const home = await manager.execInContainer(
      containerId,
      [
        'sh',
        '-ec',
        'test ! -e "$1.before-qualification" && test ! -L "$1.before-qualification"; if test -e "$1" || test -L "$1"; then mv -T -- "$1" "$1.before-qualification"; fi; mkdir -m 0700 -- "$1"',
        'qualification-home',
        HOME,
      ],
      { cwd: '/tmp', timeout: 5000 },
    );
    if (home.exitCode !== 0) throw new Error('QUALIFICATION_HOME_UNAVAILABLE');
    input.recordProgress('fresh-qualification-workspace-and-home');
  }
  let owner: NativeGoalProcessIdentity | undefined;
  const open = async (
    afterTurnStarts?: (event: unknown) => Promise<void>,
    attachProcess?: (identity: NativeGoalProcessIdentity) => void,
    lowEffort = false,
  ) => {
    guard();
    owner = undefined;
    const process = await manager.execStreaming(
      containerId,
      [
        'env',
        '-i',
        'PATH=/usr/local/bin:/usr/bin:/bin',
        `HOME=${CONTAINER_HOME_DIR}`,
        `CODEX_HOME=${HOME}`,
        'codex',
        '-c',
        'cli_auth_credentials_store="ephemeral"',
        ...(lowEffort ? ['-c', 'model_reasoning_effort="low"'] : []),
        ...(singleAgent ? singleAgentGoalCliArgs : []),
        '-c',
        `sqlite_home="${HOME}/sessions/.autopod-goal-state"`,
        'app-server',
      ],
      {
        cwd: WORKSPACE,
        stdin: true,
        onProcessCreated(identity) {
          guard();
          input.recordProcess(identity);
          owner = identity;
          attachProcess?.(identity);
        },
      },
    );
    const client = new CodexAppServerClient(process);
    const session = new CodexAppServerGoalSession(
      {
        request: client.request.bind(client),
        notify: client.notify.bind(client),
        close: client.close.bind(client),
        async *events() {
          for await (const event of client.events()) {
            guard();
            if (event.method === 'turn/started') await afterTurnStarts?.(event.params);
            yield event;
          }
        },
      },
      {
        model: input.model,
        cwd: WORKSPACE,
        externalSandbox: true,
        singleAgent,
        developerInstructions:
          'This is a fixed runtime check in a disposable, empty workspace. Follow only the qualification objective.',
      },
      undefined,
      () => loginGoalQualification(client, input.auth),
      (id) => inspectCodexGoalThreadUsage(manager, containerId, id),
    );
    return { session, client };
  };
  const terminate = async (recoveryManager: ContainerManager) => {
    if (!owner || !recoveryManager.terminateRecordedExec)
      throw new Error('QUALIFICATION_TERMINATION_UNCONFIRMED');
    const code = await recoveryManager.terminateRecordedExec(owner);
    if (!Number.isInteger(code)) throw new Error('QUALIFICATION_TERMINATION_UNCONFIRMED');
    owner = undefined;
  };
  const observeUntil = async (
    session: CodexAppServerGoalSession,
    done: (value: NativeGoalObservation) => Promise<boolean> | boolean,
  ) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          for await (const value of session.observations()) {
            guard();
            if (value.cumulativeTokens >= 120_000) {
              input.recordProgress('observed-token-stop', {
                observedTokens: value.cumulativeTokens,
              });
              throw new Error('QUALIFICATION_BUDGET_STOP');
            }
            if (await done(value)) return value;
            if (!['active', 'paused'].includes(value.state)) {
              input.recordProgress('unexpected-native-state', {
                goalState: value.state,
                observedTokens: value.cumulativeTokens,
              });
              break;
            }
          }
          throw new Error('QUALIFICATION_EXPECTED_OBSERVATION_MISSING');
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('QUALIFICATION_DEADLINE')),
            Math.max(1, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const marker = async (file: string, value: string) => {
    const evidence = await manager.execInContainer(
      containerId,
      [
        'sh',
        '-c',
        'test -f "$1" && test ! -L "$1" && test "$(head -c 16 -- "$1")" = "$2"',
        'marker',
        file,
        value,
      ],
      { timeout: 5000 },
    );
    return evidence.exitCode === 0;
  };
  const cancel = async () => {
    const next = await open();
    const cancellationThread = await next.session.open(null);
    if ((await next.session.start(cancelObjective, 3000)).state !== 'active')
      throw new Error('QUALIFICATION_CANCEL_START_NOT_ACTIVE');
    await next.session.clear();
    if (await next.session.get()) throw new Error('QUALIFICATION_CLEAR_UNCONFIRMED');
    await terminate(manager);
    guard();
    if (!singleAgent) return 0;
    const usage = await inspectCodexGoalThreadUsage(manager, containerId, cancellationThread);
    if (usage?.childThreads || usage?.childTokens)
      throw new Error('QUALIFICATION_SINGLE_AGENT_CHILD_USAGE');
    return usage?.rootTokens ?? 0;
  };
  try {
    if (input.uninterrupted === 'cancellation') {
      await cancel();
      return {
        imageDigest: expected,
        runtimeVersion: cliVersion,
        model: input.model,
        scenario: input.uninterrupted,
        checks: { cancellation: true, confirmedTermination: true },
      };
    }
    if (input.uninterrupted) {
      const scenario = input.uninterrupted;
      const continuation = scenario !== 'child';
      let rootId: string | undefined;
      const turns = new Set<string>();
      const running = await open(
        async (event) => {
          const params = event as { threadId?: unknown; turn?: { id?: unknown } } | undefined;
          if (
            params?.threadId !== rootId ||
            typeof params?.turn?.id !== 'string' ||
            turns.has(params.turn.id)
          )
            return;
          turns.add(params.turn.id);
          input.recordProgress('uninterrupted-root-turn-started', { turns: turns.size });
        },
        undefined,
        true,
      );
      rootId = await running.session.open(null);
      const objective = continuation ? continuationObjective : childObjective;
      if ((await running.session.start(objective, 50_000)).state !== 'active')
        throw new Error('QUALIFICATION_START_NOT_ACTIVE');
      const threadId = rootId;
      await observeUntil(running.session, async (value) => {
        if (continuation) return value.state === 'achieved';
        // Stop as soon as there is actual child usage. The child test does not
        // need the root to finish the objective or consume another model turn.
        if (!value.cumulativeTokens) return false;
        const live = await inspectCodexGoalThreadUsage(manager, containerId, threadId);
        return !!live?.childThreads && live.childTokens > 0;
      });
      if (
        continuation &&
        (!(await marker(afterFile, 'DONE')) ||
          turns.size < 2 ||
          !(await marker(beforeFile, 'READY')))
      )
        throw new Error('QUALIFICATION_TERMINAL_OUTPUT_MISSING');
      await terminate(manager);
      const final = await running.session.reconcileUsage();
      const tree = await inspectCodexGoalThreadUsage(manager, containerId, rootId);
      if (
        !final ||
        (continuation && final.state !== 'achieved') ||
        !tree ||
        !tree.rootTokens ||
        tree.rootTokens + tree.childTokens !== final.cumulativeTokens
      )
        throw new Error('QUALIFICATION_FULL_THREAD_USAGE_NOT_PROVEN');
      if (scenario === 'child' && (!tree.childThreads || !tree.childTokens))
        throw new Error('QUALIFICATION_CHILD_USAGE_NOT_PROVEN');
      input.recordProgress(
        scenario === 'child'
          ? 'child-usage-verified-after-exit'
          : 'terminal-marker-and-full-thread-usage-verified',
        {
          observedTokens: final.cumulativeTokens,
        },
      );
      let cancellationTokens: number | undefined;
      if (singleAgent) {
        if (final.cumulativeTokens >= 110_000)
          throw new Error('QUALIFICATION_NO_CANCELLATION_ALLOWANCE');
        cancellationTokens = await cancel();
        if (final.cumulativeTokens + cancellationTokens >= 120_000)
          throw new Error('QUALIFICATION_BUDGET_STOP');
      }
      return {
        imageDigest: expected,
        runtimeVersion: cliVersion,
        model: input.model,
        scenario,
        uninterruptedTurns: turns.size,
        ...(cancellationTokens === undefined ? {} : { cancellationTokens }),
        fullThreadTokens: final.cumulativeTokens,
        ...tree,
        checks: {
          start: true,
          ...(continuation ? { continuation: true, terminalEvidence: true } : { childUsage: true }),
          ...(singleAgent
            ? { cancellation: true, delegationDisabled: true, rootThreadUsage: true }
            : { fullThreadUsage: true }),
          confirmedTermination: true,
        },
      };
    }
    const restarting = input.restart && 'recover' in input.restart ? input.restart : undefined;
    let threadId: string;
    if (restarting) {
      const recovered = await restarting.recover();
      threadId = recovered.sessionId;
      input.recordProgress('new-process-recovered-saved-goal', {
        observedTokens: recovered.observedTokens,
      });
    } else {
      const first = await open();
      threadId = await first.session.open(null);
      input.recordProgress('signed-in-to-ephemeral-app-server');
      if ((await first.session.start(qualificationObjective, 24_000)).state !== 'active')
        throw new Error('QUALIFICATION_START_NOT_ACTIVE');
      const before = await observeUntil(
        first.session,
        async (value) =>
          value.state === 'active' &&
          value.cumulativeTokens > 0 &&
          (await marker(beforeFile, 'READY')),
      );
      input.recordProgress('active-goal-created-first-marker');
      if (input.restart && 'checkpoint' in input.restart) {
        if (!owner) throw new Error('QUALIFICATION_PROCESS_OWNERSHIP_MISSING');
        input.restart.checkpoint(before, owner);
      }
      const fresh = input.freshManager();
      // Recover a still-active Goal using a fresh transport and the production no-auth inspector.
      await terminate(fresh);
      let paused: NativeGoalObservation | undefined;
      await inspectNativeGoal({
        manager: fresh,
        containerId,
        sessionId: threadId,
        hooks: {
          processCreated(identity) {
            input.recordProcess(identity);
            owner = identity;
          },
          processStarted() {},
        },
        observe(value) {
          paused = value;
        },
      });
      owner = undefined; // The production inspector confirmed process exit before returning.
      if (paused?.state !== 'paused' || paused.cumulativeTokens < before.cumulativeTokens)
        throw new Error('QUALIFICATION_RECOVERY_NOT_RECONCILED');
      guard();
      input.recordProgress('fresh-transport-recovered-paused-goal', {
        observedTokens: paused.cumulativeTokens,
      });
    }
    // Release on the second distinct native turn, not on the next usage notification.
    // A cached input charge can cross the stop before that notification yields.
    const turns = new Set<string>();
    const resumed = await open(async (event) => {
      const params = event as { threadId?: unknown; turn?: { id?: unknown } } | undefined;
      if (params?.threadId !== threadId) return; // Child turn events do not prove root continuation.
      if (typeof params.turn?.id !== 'string')
        throw new Error('QUALIFICATION_TURN_IDENTITY_MISMATCH');
      if (turns.has(params.turn.id)) return;
      turns.add(params.turn.id);
      input.recordProgress('resumed-native-turn-started', { turns: turns.size });
      if (turns.size === 2) {
        await manager.writeFile(containerId, releaseFile, 'operator-release', { mode: 0o400 });
        input.recordProgress('automatic-continuation-observed', { turns: turns.size });
      }
    }, restarting?.attachProcess);
    if (
      (await resumed.session.open(threadId)) !== threadId ||
      (await resumed.session.resume(12_000)).state !== 'active'
    )
      throw new Error('QUALIFICATION_RESUME_FAILED');
    const complete = await observeUntil(resumed.session, (value) => {
      restarting?.observe(value);
      return value.state === 'achieved';
    });
    if (turns.size < 2 || !(await marker(afterFile, 'DONE')))
      throw new Error('QUALIFICATION_TERMINAL_OUTPUT_MISSING');
    const raw = await resumed.client.request('thread/goal/get', { threadId });
    const nativeTokens = (raw as { goal?: { tokensUsed?: unknown } })?.goal?.tokensUsed;
    await terminate(manager);
    const final = await resumed.session.reconcileUsage();
    if (
      final?.state !== 'achieved' ||
      final.cumulativeTokens < complete.cumulativeTokens ||
      typeof nativeTokens !== 'number' ||
      final.cumulativeTokens <= nativeTokens
    )
      throw new Error('QUALIFICATION_FULL_THREAD_USAGE_NOT_PROVEN');
    const tree = await inspectCodexGoalThreadUsage(manager, containerId, threadId);
    if (
      !tree?.childThreads ||
      !tree.childTokens ||
      tree.rootTokens + tree.childTokens !== final.cumulativeTokens
    )
      throw new Error('QUALIFICATION_CHILD_USAGE_NOT_PROVEN');
    const ledgerTokens = restarting?.settle(final);
    if (restarting && ledgerTokens !== tree.rootTokens + tree.childTokens)
      throw new Error('QUALIFICATION_LEDGER_USAGE_MISMATCH');
    input.recordProgress('terminal-marker-and-full-thread-usage-verified');
    await cancel();
    return {
      imageDigest: expected,
      runtimeVersion: cliVersion,
      model: input.model,
      resumedTurns: turns.size,
      nativeTokens,
      fullThreadTokens: final.cumulativeTokens,
      rootTokens: tree.rootTokens,
      childTokens: tree.childTokens,
      childThreads: tree.childThreads,
      ...(ledgerTokens === undefined ? {} : { ledgerTokens }),
      checks: {
        start: true,
        continuation: true,
        terminalEvidence: true,
        cancellation: true,
        resume: true,
        freshTransportRecovery: true,
        fullThreadUsage: true,
        confirmedTermination: true,
      },
    };
  } finally {
    if (owner) await terminate(manager);
  }
}
