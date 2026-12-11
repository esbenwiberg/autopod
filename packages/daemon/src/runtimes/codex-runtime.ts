import { randomUUID } from 'node:crypto';
import { createReadStream, type Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type {
  AgentCompleteEvent,
  RuntimeEvent as AgentEvent,
  AgentUsageEvent,
  ExecutionTarget,
  NativeGoalProcessHooks,
  NativeGoalSession,
  Pod,
  ReasoningEffort,
  Runtime,
  SpawnConfig,
  TaskRetryOutcome,
} from '@autopod/shared';
import { AutopodError, CONTAINER_HOME_DIR } from '@autopod/shared';
import type { Logger } from 'pino';
import {
  type CodexSandboxConfigOperation,
  CodexSandboxStartRefusal,
} from '../containers/codex-sandbox-start-refusal.js';
import {
  ExecNotDispatchedError,
  isObservedExitCode,
  OrdinarySandboxStreamLostError,
  unverifiedExecExit,
} from '../containers/exec-exit-evidence.js';
import { SandboxInfrastructureError } from '../containers/sandbox-api-client.js';
import { sandboxStreamCleanupDetail } from '../containers/sandbox-stream-cleanup.js';
import type {
  ContainerManager,
  ExecOptions,
  StreamingExecResult,
} from '../interfaces/container-manager.js';
import type { EventBus } from '../pods/event-bus.js';
import type { PodRepository } from '../pods/pod-repository.js';
import {
  attachPaginatedTurn,
  type PaginatedTurnEvidence,
} from '../pods/process-health-evidence.js';
import {
  CODEX_FOUNDRY_PROVIDER,
  foundryCodexProviderSettings,
} from '../providers/foundry-endpoint.js';
import {
  type NativeCompletionSnapshot,
  readNativeCompletionUsage,
} from './codex-completion-usage.js';
import { CodexGoalRuntimeSession } from './codex-goal-runtime-session.js';
import { inspectCodexGoalThreadUsage } from './codex-goal-thread-usage.js';
import { collectCodexPublicOperations } from './codex-paginated-evidence.js';
import { admitCodexRecovery } from './codex-recovery-admission.js';
import { type CodexSandboxRollout, createCodexSandboxRollout } from './codex-sandbox-rollout.js';
import { singleAgentGoalCliArgs } from './codex-single-agent-goal.js';
import { codexStateDirForPod } from './codex-state-store.js';
import {
  CodexStreamParser,
  type CodexTurnAbortedEvent,
  type CodexUsageAccumulator,
  type CodexUsageConflictEvent,
  createCodexUsageAccumulator,
} from './codex-stream-parser.js';
import { dockerWorkerObservationScope } from './docker-worker-observation-scope.js';
import { runtimeConfigInstallCommand } from './runtime-config-capability.js';
import {
  awaitExitCodeBounded,
  withIdleLivenessProbe,
  withPostCompleteGrace,
} from './stream-grace.js';

/** Path inside the container where Codex reads its config (including MCP servers). */
const MCP_CONFIG_PATH = `${CONTAINER_HOME_DIR}/.codex/config.toml`;
const EXTERNAL_SANDBOX_ARGS = ['--dangerously-bypass-approvals-and-sandbox'] as const;
// Codex defaults MCP tool calls to 120s. Autopod tools can legitimately block
// for human approval or long deploy scripts, so give the client a ceiling just
// above the daemon's default 1h human-response timeout.
const CODEX_MCP_TOOL_TIMEOUT_SEC = 3900;
const SANDBOX_CHATGPT_HTTP_PROVIDER = 'chatgpt-http';
const SANDBOX_CHATGPT_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const DEFAULT_ROLLOUT_POLL_MS = 1_000;
const DEFAULT_SUMMARY_GRACE_MS = 30_000;
const DEFAULT_SUMMARY_RECOVERY_TIMEOUT_MS = 30_000;
const DEFAULT_SANDBOX_IDLE_RECOVERY_MS = 60_000;
const DEFAULT_SANDBOX_USAGE_POLL_MS = 10_000;
const DEFAULT_SANDBOX_FINAL_USAGE_TIMEOUT_MS = 30_000;
// Covers the in-container tree termination (bounded at 15 s) plus Docker exec
// create/start on a busy host; a shorter bound reported verified kills as unverified.
const DEFAULT_STALLED_EXEC_KILL_TIMEOUT_MS = 30_000;
const SANDBOX_CONFIG_COMMAND_TIMEOUT_MS = 30_000;
const SANDBOX_CONFIG_COMMAND_ATTEMPTS = 2;
const CONTAINER_CODEX_SESSIONS_PATH = `${CONTAINER_HOME_DIR}/.codex/sessions`;
const INTERRUPTED_TURN_CONTINUATION = `The previous Codex turn was interrupted unexpectedly. Continue the same task from the current workspace and session state.

Important: an MCP operation such as validation or pre-submit review may still be running or may have completed after the interruption. Inspect the current state and existing results before starting or repeating any tool call.`;

// Per-invocation override; do not persist a paid tier in Codex's home configuration.
const FAST_MODE_ARGS = ['-c', 'service_tier="priority"'];
const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;
const ROLLOUT_FILE_RE = /^rollout-.*\.jsonl$/;

interface ParseStats {
  events: number;
  nonStatusEvents: number;
  sawComplete: boolean;
}

interface OutputState {
  events: number;
  nonStatusEvents: number;
  sawComplete: boolean;
  sawFatal: boolean;
}

interface CodexQualityCompletionProof {
  operations: ReturnType<typeof collectCodexPublicOperations>;
  ownsInvocation(): boolean;
  accept(snapshot: NativeCompletionSnapshot, session: string): void;
}

interface SandboxRolloutRecovery {
  containerId: string;
  taskSummarySignal?: Promise<void>;
  strictExitReceipt?: boolean;
}

interface RolloutCandidate {
  path: string;
  mtimeMs: number;
  size: number;
}

interface RolloutTailState {
  path: string | null;
  offset: number;
  carry: Buffer;
  notBefore?: number;
  resumeSnapshotVerified?: boolean;
}

function isRecoverableCodexInterruption(event: AgentEvent): event is CodexTurnAbortedEvent {
  return (
    event.type === 'error' &&
    'codexAbortReason' in event &&
    event.codexAbortReason === 'interrupted'
  );
}

function escapeTomlString(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function tomlKey(k: string): string {
  return TOML_BARE_KEY.test(k) ? k : `"${escapeTomlString(k)}"`;
}

function tomlStringVal(s: string): string {
  return `"${escapeTomlString(s)}"`;
}

function tomlArrayVal(values: string[]): string {
  return `[${values.map(tomlStringVal).join(', ')}]`;
}

function tomlInlineTable(obj: Record<string, string>): string {
  const entries = Object.entries(obj).map(([k, v]) => `${tomlKey(k)} = ${tomlStringVal(v)}`);
  return `{ ${entries.join(', ')} }`;
}

/**
 * Codex CLI runtime adapter.
 *
 * Runs `codex` CLI inside a Docker container via `containerManager.execStreaming()`
 * and parses the JSONL output via CodexStreamParser.
 */
export class CodexRuntime implements Runtime {
  readonly type = 'codex' as const;

  private handles = new Map<string, StreamingExecResult>();
  private sandboxExecOwners = new Map<string, symbol>();
  private goalReservations = new Map<string, symbol>();
  private intentionalTerminations = new WeakSet<StreamingExecResult>();
  private sandboxExecStops = new WeakMap<StreamingExecResult, Promise<void>>();
  private suspensionSignals = new Map<string, () => void>();
  /** Maps autopod podId → Codex session ID for in-memory resume shortcut. */
  readonly codexSessionIds = new Map<string, string>();
  /** Maps autopod podId → MCP servers so resume() can re-write the config into the new container. */
  private mcpServersBySession = new Map<string, SpawnConfig['mcpServers']>();
  /** Maps autopod podId → portable effort so resumed invocations retain the same config. */
  private reasoningEffortBySession = new Map<string, ReasoningEffort>();
  private fastModeBySession = new Map<string, boolean>();
  /** Maps autopod podId → generated Autopod instructions for no-session resume fallback. */
  private customInstructionsBySession = new Map<string, string>();
  /** Shared by stdout and rollout parsers for one invocation. */
  private usageAccumulators = new Map<string, CodexUsageAccumulator>();
  private usageBoundaries = new Map<
    string,
    Pick<RolloutTailState, 'path' | 'offset' | 'notBefore' | 'resumeSnapshotVerified'>
  >();
  private logger: Logger;
  private containerManager: ContainerManager;
  private podRepo: PodRepository;
  private eventBus?: EventBus;

  constructor(
    logger: Logger,
    containerManager: ContainerManager,
    podRepo: PodRepository,
    eventBus?: EventBus,
    // Internal only: no production caller requests this until guest qualification exists.
    private readonly options: { requestSandboxExitReceipt?: boolean } = {},
  ) {
    this.logger = logger;
    this.containerManager = containerManager;
    this.podRepo = podRepo;
    this.eventBus = eventBus;
  }

  nativeGoalSession(
    input: SpawnConfig,
    hooks?: NativeGoalProcessHooks,
    options?: { singleAgent?: boolean },
  ): NativeGoalSession {
    const config = structuredClone(input);
    const reservation = Symbol('native-goal');
    let ownedHandle: StreamingExecResult | undefined;
    const owner = structuredClone(this.podRepo.getOrThrow(config.podId));
    const assertOwner = () => {
      const current = this.podRepo.getOrThrow(config.podId);
      if (
        !owner.launchConfigDigest ||
        current.runtime !== 'codex' ||
        current.lifecycleGeneration !== owner.lifecycleGeneration ||
        current.containerId !== config.containerId ||
        current.launchConfigDigest !== owner.launchConfigDigest ||
        current.status !== 'running'
      )
        throw new AutopodError(
          'Native Goal no longer owns this pod execution',
          'GOAL_SUPERSEDED',
          409,
        );
    };
    return new CodexGoalRuntimeSession({
      config: {
        model: config.model,
        cwd: config.workDir,
        developerInstructions: config.customInstructions ?? '',
        externalSandbox: config.executionTarget === 'sandbox',
        singleAgent: options?.singleAgent === true,
      },
      prepare: async () => {
        assertOwner();
        if (!hooks || !this.containerManager.supportsExecRecovery)
          throw new AutopodError(
            'Recoverable native Goal execution is unavailable',
            'GOAL_UNAVAILABLE',
            409,
          );
        if (
          this.handles.has(config.podId) ||
          this.goalReservations.has(config.podId) ||
          this.sandboxExecOwners.has(config.podId)
        )
          throw new AutopodError(
            'Codex already has an active process',
            'GOAL_ALREADY_RUNNING',
            409,
          );
        this.goalReservations.set(config.podId, reservation);
        await this.writeMcpConfig(
          config.containerId,
          config.mcpServers,
          config.executionTarget,
          config.reasoningEffort,
          config.env,
        );
        assertOwner();
      },
      spawn: async () => {
        assertOwner();
        const handle = await this.containerManager.execStreaming(
          config.containerId,
          [
            'sh',
            '/run/autopod/agent-shim.sh',
            'codex',
            '-c',
            `sqlite_home="${CONTAINER_HOME_DIR}/.codex/sessions/.autopod-goal-state"`,
            ...(options?.singleAgent ? singleAgentGoalCliArgs : []),
            'app-server',
          ],
          {
            cwd: config.workDir,
            env: config.env,
            stdin: true,
            onProcessCreated: (identity) => {
              assertOwner();
              hooks?.processCreated(identity);
            },
            onProcessStarted: (identity) => {
              assertOwner();
              hooks?.processStarted(identity);
            },
          },
        );
        this.handles.set(config.podId, handle);
        ownedHandle = handle;
        return handle;
      },
      sessionOpened: (id) => {
        assertOwner();
        this.codexSessionIds.set(config.podId, id);
        this.podRepo.update(config.podId, { codexSessionId: id });
      },
      readThreadTree: (threadId) =>
        inspectCodexGoalThreadUsage(this.containerManager, config.containerId, threadId),
      stopped: () => {
        if (this.handles.get(config.podId) === ownedHandle) this.handles.delete(config.podId);
        if (this.goalReservations.get(config.podId) === reservation)
          this.goalReservations.delete(config.podId);
      },
    });
  }

  async *spawn(config: SpawnConfig): AsyncIterable<AgentEvent> {
    if (this.goalReservations.has(config.podId))
      throw new AutopodError('A native Goal owns this pod', 'GOAL_ALREADY_RUNNING', 409);
    this.assertNoSandboxExec(config.podId);
    const recoveryOwner = structuredClone(this.podRepo.getOrThrow(config.podId));
    // A fresh spawn must not inherit the prior turn's durable rollout selector.
    // The new thread.started event will repopulate this map before live rollout
    // polling begins, keeping stale completed sessions from closing the new stream.
    this.codexSessionIds.delete(config.podId);

    // Write Codex's config.toml so the CLI picks up escalation + profile MCP servers
    // from disk. Codex reads `~/.codex/config.toml` automatically — no flag required.
    let configOperation: CodexSandboxConfigOperation | undefined;
    try {
      await this.writeMcpConfig(
        config.containerId,
        config.mcpServers,
        config.executionTarget,
        config.reasoningEffort,
        config.env,
        (operation) => {
          configOperation = operation;
        },
      );
    } catch (error) {
      if (config.executionTarget === 'sandbox' && error instanceof SandboxInfrastructureError)
        throw new CodexSandboxStartRefusal('runtime-config', error, configOperation);
      throw error;
    }
    this.mcpServersBySession.set(config.podId, config.mcpServers);
    this.reasoningEffortBySession.set(config.podId, config.reasoningEffort);
    this.fastModeBySession.set(config.podId, config.fastMode === true);
    if (config.customInstructions?.trim()) {
      this.customInstructionsBySession.set(config.podId, config.customInstructions);
    } else {
      this.customInstructionsBySession.delete(config.podId);
    }

    const args = this.buildSpawnArgs(config);
    const taskIndex = args.length - 1;
    const safeSpawnArgs = args.map((a, i) => (i === taskIndex ? `<task: ${a.length} bytes>` : a));

    this.logger.info({
      component: 'codex-runtime',
      podId: config.podId,
      containerId: config.containerId,
      args: safeSpawnArgs,
      msg: 'Spawning codex in container',
    });

    const shimPath = '/run/autopod/agent-shim.sh';
    const invocation =
      config.executionTarget === 'sandbox' && this.options.requestSandboxExitReceipt
        ? this.ownSandboxExec(config.podId, config.containerId, recoveryOwner)
        : undefined;
    const summary = this.observeTaskSummary(config.podId);
    let interrupted: boolean;
    try {
      const handle = await this.containerManager.execStreaming(
        config.containerId,
        ['sh', shimPath, 'codex', ...args],
        {
          cwd: config.workDir,
          env: config.env,
          ...invocation?.options,
          ...this.dockerWorkerObservationOptions(
            config.podId,
            config.containerId,
            config.executionTarget,
          ),
        },
      );

      this.handles.set(config.podId, handle);

      interrupted = yield* this.streamInvocation(
        handle,
        config.podId,
        config.containerId,
        config.model,
        config.executionTarget === 'sandbox'
          ? {
              containerId: config.containerId,
              taskSummarySignal: summary.signal,
              strictExitReceipt: Boolean(invocation),
            }
          : undefined,
        undefined,
        summary.observed,
      );
    } catch (error) {
      if (config.executionTarget === 'sandbox') {
        if (error instanceof ExecNotDispatchedError)
          throw CodexSandboxStartRefusal.fromExec(error) ?? error;
        // After entering execStreaming, a bare 403 is not proof of non-dispatch.
        if (error instanceof SandboxInfrastructureError) throw unverifiedExecExit(error);
      }
      throw error;
    } finally {
      summary.dispose();
      invocation?.release();
    }
    if (interrupted) {
      yield* this.recoverInterruptedTurn(
        config.podId,
        config.containerId,
        recoveryOwner,
        config.env,
      );
    }
  }

  async *resume(
    podId: string,
    message: string,
    containerId: string,
    env?: Record<string, string>,
    allowInterruptedRecovery = true,
    beforeRecoveryLaunch?: () => void,
  ): AsyncIterable<AgentEvent> {
    if (this.goalReservations.has(podId))
      throw new AutopodError('A native Goal owns this pod', 'GOAL_ALREADY_RUNNING', 409);
    this.assertNoSandboxExec(podId);
    // Prefer in-memory shortcut; fall back to durable DB source across daemon restarts.
    const pod = structuredClone(this.podRepo.getOrThrow(podId));

    // Re-write the Codex config into the (potentially new) container before launching codex.
    // Crash recovery spawns a fresh container that has no config file on disk; without this
    // re-write the agent loses access to escalation and profile MCP tools after recovery.
    // Pass the pod's execution target so sandbox recovery keeps the config world-readable.
    await this.writeMcpConfig(
      containerId,
      this.mcpServersBySession.get(podId),
      pod.executionTarget,
      this.reasoningEffortBySession.get(podId),
      env,
    );

    const sessionId = this.codexSessionIds.get(podId) ?? pod.codexSessionId;
    if (sessionId) {
      // Seed the active selector before stdout starts. A previous rollout may be
      // newer on disk, but only this resumed session is allowed to contribute events.
      this.codexSessionIds.set(podId, sessionId);
    }
    let resumeSnapshotVerified = pod.executionTarget !== 'sandbox';
    if (sessionId && pod.executionTarget === 'sandbox') {
      // Fresh sandbox containers can hold the durable resumed session before it
      // appears in the daemon's host-side state directory. Snapshot it before
      // launching the new turn so the byte baseline excludes all prior turns.
      const snapshot = await settlePromiseWithin(
        this.containerManager.extractDirectoryFromContainer(
          containerId,
          CONTAINER_CODEX_SESSIONS_PATH,
          codexStateDirForPod(this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId),
        ),
        summaryRecoveryTimeoutMs(),
      );
      resumeSnapshotVerified = snapshot.status === 'fulfilled';
      if (snapshot.status !== 'fulfilled') {
        this.logger.warn(
          { component: 'codex-runtime', podId, status: snapshot.status },
          'Could not snapshot Codex session before resume — first discovered rollout will establish the baseline',
        );
      }
    }
    // A resumed Codex session appends multiple turns to the same rollout file.
    // Start at the current end before launching the new turn so live polling
    // cannot replay the previous turn's task_complete and close this exec early.
    const rolloutTail = await createResumeRolloutTail(
      this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId,
      sessionId,
    );
    rolloutTail.resumeSnapshotVerified = resumeSnapshotVerified;

    const prompt = sessionId
      ? message
      : composePrompt(message, this.customInstructionsBySession.get(podId));
    const fastMode = this.fastModeBySession.get(podId);
    const args = [
      ...(fastMode ? FAST_MODE_ARGS : []),
      'exec',
      ...(sessionId ? ['resume', sessionId] : []),
      ...(fastMode ? ['--model', pod.model] : []),
      ...EXTERNAL_SANDBOX_ARGS,
      '--json',
      prompt,
    ];

    // Redact the message from logs; Codex options must stay before the prompt.
    const messageIndex = args.length - 1;
    const safeResumeArgs = args.map((a, i) =>
      i === messageIndex ? `<task: ${a.length} bytes>` : a,
    );

    this.logger.info({
      component: 'codex-runtime',
      podId,
      containerId,
      sessionId: sessionId ?? null,
      args: safeResumeArgs,
      msg: sessionId
        ? 'Resuming codex session in container'
        : 'Resuming codex with follow-up message in container',
    });

    const shimPath = '/run/autopod/agent-shim.sh';
    const invocation =
      pod.executionTarget === 'sandbox' && this.options.requestSandboxExitReceipt
        ? this.ownSandboxExec(podId, containerId, pod)
        : undefined;
    const summary = this.observeTaskSummary(podId);
    let interrupted: boolean;
    try {
      beforeRecoveryLaunch?.();
      const handle = await this.containerManager.execStreaming(
        containerId,
        ['sh', shimPath, 'codex', ...args],
        {
          cwd: '/workspace',
          ...(env ? { env } : {}),
          ...invocation?.options,
          ...this.dockerWorkerObservationOptions(podId, containerId, pod.executionTarget),
        },
      );

      this.handles.set(podId, handle);

      interrupted = yield* this.streamInvocation(
        handle,
        podId,
        containerId,
        pod.model,
        pod.executionTarget === 'sandbox'
          ? {
              containerId,
              taskSummarySignal: summary.signal,
              strictExitReceipt: Boolean(invocation),
            }
          : undefined,
        rolloutTail,
        summary.observed,
      );
    } finally {
      summary.dispose();
      invocation?.release();
    }
    if (!interrupted) return;

    if (!allowInterruptedRecovery) {
      yield {
        type: 'error',
        timestamp: new Date().toISOString(),
        message: 'Codex turn was interrupted again after automatic recovery',
        fatal: true,
      };
      return;
    }
    yield* this.recoverInterruptedTurn(podId, containerId, pod, env);
  }

  private dockerWorkerObservationOptions(
    podId: string,
    containerId: string,
    target: ExecutionTarget,
  ): Pick<ExecOptions, 'isDockerWorkerObservationCurrent'> | undefined {
    const owner = dockerWorkerObservationScope.getStore();
    if (target === 'local' && owner?.podId === podId && owner.containerId === containerId)
      return { isDockerWorkerObservationCurrent: owner.isCurrent };
  }

  private assertNoSandboxExec(podId: string) {
    if (this.sandboxExecOwners.has(podId))
      throw new AutopodError('An ordinary Codex exec is still owned', 'EXEC_EXIT_UNVERIFIED', 409);
  }

  private ownSandboxExec(podId: string, containerId: string, owner: Pod) {
    this.assertNoSandboxExec(podId);
    const token = Symbol('ordinary-sandbox-codex');
    this.sandboxExecOwners.set(podId, token);
    let execId: string | undefined;
    const assertOwner = () => {
      const current = this.podRepo.getOrThrow(podId);
      if (
        this.sandboxExecOwners.get(podId) !== token ||
        this.goalReservations.has(podId) ||
        current.executionTarget !== 'sandbox' ||
        current.runtime !== 'codex' ||
        current.containerId !== containerId ||
        current.lifecycleGeneration !== owner.lifecycleGeneration ||
        current.finalization?.cycle !== owner.finalization?.cycle ||
        current.launchConfigDigest !== owner.launchConfigDigest ||
        current.model !== owner.model ||
        current.providerIdSnapshot !== owner.providerIdSnapshot ||
        current.providerAccountIdSnapshot !== owner.providerAccountIdSnapshot
      )
        throw new AutopodError(
          'Ordinary Codex exec ownership changed',
          'EXEC_EXIT_UNVERIFIED',
          409,
        );
      return current;
    };
    const options: ExecOptions = {
      assertCurrent: () => {
        const current = assertOwner();
        if (current.status !== 'running' || current.codexSessionId !== owner.codexSessionId)
          throw new AutopodError('Codex no longer owns launch', 'EXEC_EXIT_UNVERIFIED', 409);
      },
      onProcessCreated: (identity) => {
        assertOwner();
        if (execId || identity.containerId !== containerId || identity.backend !== 'sandbox')
          throw new AutopodError('Invalid Codex exec binding', 'EXEC_EXIT_UNVERIFIED', 409);
        execId = identity.execId;
      },
      assertObservedProcessOwner: (identity) => {
        assertOwner();
        if (!execId || identity.execId !== execId || identity.containerId !== containerId)
          throw new AutopodError('Codex proof does not own this exec', 'EXEC_EXIT_UNVERIFIED', 409);
      },
    };
    return {
      options,
      release: () => {
        if (this.sandboxExecOwners.get(podId) === token) this.sandboxExecOwners.delete(podId);
      },
    };
  }

  async abort(podId: string): Promise<void> {
    const handle = this.handles.get(podId);
    if (!handle) {
      this.logger.warn({
        component: 'codex-runtime',
        podId,
        msg: 'No exec handle found to abort',
      });
      return;
    }

    const stopped = this.stopIntentionally(podId, handle);
    this.suspensionSignals.get(podId)?.();
    await stopped;
    if (this.handles.get(podId) === handle) this.handles.delete(podId);
    this.mcpServersBySession.delete(podId);
    this.reasoningEffortBySession.delete(podId);
    this.fastModeBySession.delete(podId);
    this.customInstructionsBySession.delete(podId);
  }

  async suspendForUsage(podId: string): Promise<void> {
    if (!this.handles.has(podId))
      throw new AutopodError(
        'No owned Codex exec handle can verify a usage stop',
        'EXEC_EXIT_UNVERIFIED',
        409,
      );
    await this.suspend(podId);
  }

  async suspend(podId: string): Promise<void> {
    const handle = this.handles.get(podId);
    if (!handle) {
      this.logger.warn({
        component: 'codex-runtime',
        podId,
        msg: 'No exec handle found to suspend',
      });
      return;
    }
    const stopped = this.stopIntentionally(podId, handle);
    this.suspensionSignals.get(podId)?.();

    this.logger.info({
      component: 'codex-runtime',
      podId,
      msg: 'Suspending codex pod',
    });

    await stopped;
    if (this.handles.get(podId) === handle) this.handles.delete(podId);
    // NOTE: codexSessionIds is NOT deleted — session survives suspend for resume
  }

  private stopIntentionally(podId: string, handle: StreamingExecResult): Promise<void> {
    this.intentionalTerminations.add(handle);
    const stopped = this.sandboxExecStops.get(handle) ?? handle.kill();
    if (this.sandboxExecOwners.has(podId)) this.sandboxExecStops.set(handle, stopped);
    return stopped;
  }

  setCodexResumeConfig(
    podId: string,
    mcpServers: SpawnConfig['mcpServers'],
    reasoningEffort: ReasoningEffort,
    fastMode = false,
  ): void {
    this.mcpServersBySession.set(podId, mcpServers);
    this.reasoningEffortBySession.set(podId, reasoningEffort);
    this.fastModeBySession.set(podId, fastMode);
  }

  private async *streamInvocation(
    handle: StreamingExecResult,
    podId: string,
    containerId: string,
    modelHint?: string,
    recovery?: SandboxRolloutRecovery,
    rolloutTail?: RolloutTailState,
    summaryObserved?: () => boolean,
  ): AsyncGenerator<AgentEvent, boolean, void> {
    const outputState: OutputState = {
      events: 0,
      nonStatusEvents: 0,
      sawComplete: false,
      sawFatal: false,
    };
    const usageAccumulator = createCodexUsageAccumulator();
    usageAccumulator.sessionId = this.codexSessionIds.get(podId);
    let usageSegmentId = randomUUID();
    let segmentSessionId = usageAccumulator.sessionId;
    let emittedUsage = false;
    let publishedUsage: AgentUsageEvent | undefined;
    let terminalUsage = false;
    const stopUsageConflict = async (
      event: CodexUsageConflictEvent,
    ): Promise<CodexUsageConflictEvent> => {
      this.intentionalTerminations.add(handle);
      const reason = event.codexFinalProofRefusal;
      // Only the tracked exec's observed exit or a verified stop settles a
      // Hosted refusal. Neither one proves completion or fills missing usage.
      const observedExit = async () =>
        isObservedExitCode(await settledOrNull(handle.exitCode).catch(() => null));
      const hostedRefusal = Boolean(recovery && reason);
      const settled =
        (hostedRefusal && (await observedExit())) ||
        (
          await settlePromiseWithin(
            Promise.resolve().then(() => handle.kill()),
            stalledExecKillTimeoutMs(),
          )
        ).status === 'fulfilled' ||
        (hostedRefusal && (await observedExit()));
      return {
        ...event,
        usageIncomplete: true,
        ...(reason && {
          message: `Native Codex final usage could not be verified (${reason}). Measured usage retained as partial. ${recovery ? 'Hosted checks remain blocked; retain the original sandbox.' : 'For ordinary Docker tasks, inspect Stop & Retain before retained checks.'} Do not Resume or Rework.`,
        }),
        ...(!settled && { executionTermination: 'unverified' as const }),
      };
    };
    this.usageAccumulators.set(podId, usageAccumulator);
    this.usageBoundaries.set(
      podId,
      rolloutTail
        ? {
            path: rolloutTail.path,
            offset: rolloutTail.offset,
            notBefore: rolloutTail.notBefore,
            resumeSnapshotVerified: rolloutTail.resumeSnapshotVerified,
          }
        : { path: null, offset: 0 },
    );
    let readQuality: (() => PaginatedTurnEvidence | undefined) | undefined;
    const enriched = this.parseWithRolloutFallback(
      handle,
      podId,
      outputState,
      modelHint,
      recovery,
      rolloutTail,
      (read) => {
        readQuality = read;
      },
    );
    let interrupted = false;
    let sawNonRecoverableFatal = false;
    let reportedStreamLoss = false;
    let outputDrained = false;
    const checkOrdinaryStreamLoss = async (abandoned = false) => {
      if (!recovery || recovery.strictExitReceipt || this.intentionalTerminations.has(handle))
        return;
      const exit = await settledOrNull(handle.exitCode).catch((error: unknown) => error);
      if (exit instanceof OrdinarySandboxStreamLostError) throw exit;
      if (abandoned && !isObservedExitCode(exit) && !(exit instanceof ExecNotDispatchedError))
        throw unverifiedExecExit();
    };

    try {
      const guarded = withPostCompleteGrace(
        withIdleLivenessProbe(enriched, {
          streams: [handle.stdout, handle.stderr],
          runtimeName: 'codex-runtime',
          podId,
          logger: this.logger,
          containerManager: this.containerManager,
          containerId,
        }),
        {
          streams: [handle.stdout, handle.stderr],
          runtimeName: 'codex-runtime',
          podId,
          logger: this.logger,
        },
      );
      for await (const event of guarded) {
        if (isRecoverableCodexInterruption(event)) {
          interrupted = true;
          continue;
        }
        if (event.type === 'error' && event.fatal) {
          await checkOrdinaryStreamLoss();
          sawNonRecoverableFatal = true;
          if ((event as CodexUsageConflictEvent).codexUsageConflict) {
            yield await stopUsageConflict(event as CodexUsageConflictEvent);
            return false;
          }
          if (recovery?.strictExitReceipt) {
            // Consumers stop on a fatal event. An abort frame is not process-exit proof.
            const code = await settledOrNull(handle.exitCode).catch(() => null);
            if (
              !isObservedExitCode(code) &&
              (await settlePromiseWithin(handle.kill(), stalledExecKillTimeoutMs())).status !==
                'fulfilled'
            ) {
              yield {
                type: 'error',
                timestamp: event.timestamp,
                message: 'Codex failed with unverified execution termination',
                fatal: true,
                executionTermination: 'unverified',
              };
              return false;
            }
          }
        }
        if (event.type === 'status' && event.sessionId) {
          if (segmentSessionId && segmentSessionId !== event.sessionId && emittedUsage) {
            usageSegmentId = randomUUID();
            emittedUsage = false;
            publishedUsage = undefined;
          }
          segmentSessionId = event.sessionId;
        }
        if (event.type === 'usage') {
          if (terminalUsage) continue;
          // The final metadata drain can overtake a poller's already queued older
          // checkpoint. Only suppress component-wise stale native prefixes.
          if (
            publishedUsage &&
            event.sessionId === publishedUsage.sessionId &&
            event.usageSequence <= publishedUsage.usageSequence
          ) {
            const same =
              event.totalInputTokens === publishedUsage.totalInputTokens &&
              event.totalOutputTokens === publishedUsage.totalOutputTokens &&
              (event.cachedInputTokens ?? 0) === (publishedUsage.cachedInputTokens ?? 0) &&
              event.costUsd === publishedUsage.costUsd;
            const older =
              event.usageSequence < publishedUsage.usageSequence &&
              event.totalInputTokens <= publishedUsage.totalInputTokens &&
              event.totalOutputTokens <= publishedUsage.totalOutputTokens &&
              (event.cachedInputTokens ?? 0) <= (publishedUsage.cachedInputTokens ?? 0) &&
              (event.costUsd ?? 0) <= (publishedUsage.costUsd ?? 0);
            if (same || older) continue;
            yield await stopUsageConflict({
              type: 'error',
              timestamp: event.timestamp,
              fatal: true,
              codexUsageConflict: true,
              message: 'Conflicting native Codex usage checkpoint sequence',
            });
            return false;
          }
          publishedUsage = event;
          emittedUsage = true;
          yield { ...event, usageSegmentId };
        } else if (event.type === 'complete') {
          if (terminalUsage) continue;
          terminalUsage = true;
          const completion =
            emittedUsage || event.usageSegmentId === 'codex-parser'
              ? { ...event, usageSegmentId }
              : event;
          attachPaginatedTurn(completion, () => readQuality?.());
          yield completion;
        } else {
          yield event;
        }
      }

      outputDrained = true;
      await checkOrdinaryStreamLoss();
      // A summary is a recovery hint, not completion or exit proof. A native
      // invocation with measured responses and no terminal record must not replay coding.
      if (
        !this.intentionalTerminations.has(handle) &&
        !sawNonRecoverableFatal &&
        !terminalUsage &&
        usageAccumulator.nativeResponses.size > 0 &&
        summaryObserved?.()
      ) {
        yield await stopUsageConflict({
          type: 'error',
          timestamp: new Date().toISOString(),
          fatal: true,
          codexUsageConflict: true,
          codexFinalProofRefusal: 'missing_terminal',
          message: 'Native Codex final usage could not be verified',
        });
        return false;
      }

      if (interrupted && !this.intentionalTerminations.has(handle) && !outputState.sawComplete) {
        const settlement = await this.settleInterruptedInvocation(
          podId,
          handle,
          Boolean(recovery && !recovery.strictExitReceipt),
        );
        if (settlement !== 'verified') {
          yield {
            type: 'error',
            timestamp: new Date().toISOString(),
            message: `Codex turn was interrupted, but the previous invocation could not be terminated safely. Termination verification ${settlement.detail}.`,
            fatal: true,
            executionTermination: 'unverified',
          };
          interrupted = false;
        }
      }

      // Re-check after the bounded settle wait: suspend/abort can race that wait
      // and must retain authority over automatic recovery.
      const intentionallyTerminated = this.intentionalTerminations.has(handle);
      const exitError = await this.codexExitError(podId, handle, outputState);
      if (exitError) yield exitError;

      return (
        interrupted &&
        !(exitError?.type === 'error' && exitError.executionTermination === 'unverified') &&
        !sawNonRecoverableFatal &&
        !intentionallyTerminated &&
        !this.intentionalTerminations.has(handle) &&
        !outputState.sawComplete
      );
    } catch (error) {
      if (!(error instanceof OrdinarySandboxStreamLostError)) throw error;
      reportedStreamLoss = true;
      const completion = outputState.sawComplete
        ? 'Terminal record retained.'
        : 'No terminal completion was observed.';
      yield {
        type: 'error',
        timestamp: new Date().toISOString(),
        message: `${error.message} ${completion} Retain the sandbox and source. Inspect ap reconcile-termination ${podId} --json before validation or another execution.`,
        fatal: true,
        executionTermination: 'unverified',
      };
      return false;
    } finally {
      if (this.handles.get(podId) === handle) {
        this.handles.delete(podId);
      }
      if (this.usageAccumulators.get(podId) === usageAccumulator) {
        this.usageAccumulators.delete(podId);
        this.usageBoundaries.delete(podId);
      }
      // A stale event consumer can close the iterator before the adapter learns
      // about the disconnect. Keep its old run held unless exit was observed.
      if (!reportedStreamLoss)
        await checkOrdinaryStreamLoss(!outputDrained && !sawNonRecoverableFatal);
    }
  }

  /** Subscribe before launch: the worker may report while execStreaming is still opening. */
  private observeTaskSummary(podId: string): {
    signal: Promise<void> | undefined;
    observed: () => boolean;
    dispose: () => void;
  } {
    if (!this.eventBus) return { signal: undefined, observed: () => false, dispose: () => {} };
    let observed = false;
    let resolveSummary: () => void = () => {};
    const signal = new Promise<void>((resolve) => {
      resolveSummary = resolve;
    });
    const dispose = this.eventBus.subscribeToSession(podId, (event) => {
      if (event.type === 'pod.agent_activity' && event.event.type === 'task_summary') {
        observed = true;
        resolveSummary();
      }
    });
    return { signal, observed: () => observed, dispose };
  }

  private async settleInterruptedInvocation(
    podId: string,
    handle: StreamingExecResult,
    ordinarySandbox: boolean,
  ): Promise<'verified' | { detail: string }> {
    try {
      const exitResult = await awaitExitCodeBounded(handle.exitCode, {
        runtimeName: 'codex-runtime',
        podId,
        logger: this.logger,
      });
      if (!exitResult.timedOut) return 'verified';
    } catch (error) {
      if (error instanceof OrdinarySandboxStreamLostError) throw error;
      this.logger.warn(
        { podId },
        'Interrupted exec exit is unverified; requiring verified process-group termination',
      );
    }

    const killResult = await settlePromiseWithin(handle.kill(), stalledExecKillTimeoutMs());
    if (killResult.status === 'fulfilled') return 'verified';

    const cleanupDetail =
      ordinarySandbox && killResult.status === 'rejected'
        ? sandboxStreamCleanupDetail(killResult.reason)
        : undefined;
    this.logger.warn(
      {
        component: 'codex-runtime',
        podId,
        status: killResult.status,
        ...(cleanupDetail ? { cleanupDetail } : {}),
        ...(!ordinarySandbox && killResult.status === 'rejected' ? { err: killResult.reason } : {}),
      },
      'Failed to terminate interrupted Codex invocation before automatic recovery',
    );
    const detail = killResult.status === 'timed-out' ? 'timed out' : 'failed';
    return { detail: cleanupDetail ? `${detail} (${cleanupDetail})` : detail };
  }

  private async *recoverInterruptedTurn(
    podId: string,
    containerId: string,
    expected: Pod,
    env?: Record<string, string>,
  ): AsyncIterable<AgentEvent> {
    if (!this.codexSessionIds.get(podId) && !this.podRepo.getOrThrow(podId).codexSessionId) {
      yield {
        type: 'error',
        timestamp: new Date().toISOString(),
        message: 'Codex turn was interrupted, but no session ID was available for safe recovery',
        fatal: true,
      };
      return;
    }

    let recovery: ReturnType<typeof admitCodexRecovery> | undefined;
    let outcome: TaskRetryOutcome = 'unknown';
    try {
      const sessionId =
        this.codexSessionIds.get(podId) ?? this.podRepo.getOrThrow(podId).codexSessionId;
      if (!sessionId) throw new Error('Codex recovery session unavailable');
      recovery = admitCodexRecovery(
        this.podRepo,
        podId,
        expected,
        containerId,
        sessionId,
        INTERRUPTED_TURN_CONTINUATION,
      );
      yield {
        type: 'status',
        timestamp: new Date().toISOString(),
        message: 'Codex turn was interrupted — resuming the same session once',
      };
      for await (const event of this.resume(
        podId,
        INTERRUPTED_TURN_CONTINUATION,
        containerId,
        env,
        false,
        () => {
          if (
            (this.codexSessionIds.get(podId) ?? this.podRepo.getOrThrow(podId).codexSessionId) !==
            sessionId
          )
            throw new AutopodError(
              'Codex recovery session was superseded',
              'STALE_CODEX_RECOVERY',
              409,
            );
          recovery?.beforeLaunch();
        },
      )) {
        if (event.type === 'error' && event.fatal) outcome = 'nonretryable';
        else if (event.type === 'complete' && outcome !== 'nonretryable') outcome = 'pass';
        yield event;
      }
    } catch (error) {
      yield {
        type: 'error',
        timestamp: new Date().toISOString(),
        fatal: true,
        message:
          error instanceof AutopodError
            ? error.message
            : 'Codex interruption recovery failed; reconcile retained session and results before another execution.',
      };
    } finally {
      recovery?.settle(outcome);
    }
  }

  private buildSpawnArgs(config: SpawnConfig): string[] {
    const args = [...(config.fastMode ? FAST_MODE_ARGS : []), 'exec'];
    if (config.model !== 'auto') {
      args.push('--model', config.model);
    }
    args.push(
      ...EXTERNAL_SANDBOX_ARGS,
      '--json',
      composePrompt(config.task, config.customInstructions),
    );
    return args;
  }

  private async *parseWithRolloutFallback(
    handle: StreamingExecResult,
    podId: string,
    outputState: OutputState,
    modelHint?: string,
    summaryRecovery?: SandboxRolloutRecovery,
    rolloutTail: RolloutTailState = { path: null, offset: 0, carry: Buffer.alloc(0) },
    setQualityReader?: (read: () => PaginatedTurnEvidence) => void,
  ): AsyncIterable<AgentEvent> {
    const seen = new Set<string>();
    const abortLiveRollout = new AbortController();
    const abortSandboxRollout = new AbortController();
    const abortSummaryObservation = new AbortController();
    const stopRolloutPolling = new AbortController();
    const expected = structuredClone(this.podRepo.getOrThrow(podId));
    const namespace = this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId;
    const ownsInvocation = () => {
      try {
        const current = this.podRepo.getOrThrow(podId);
        return (
          this.handles.get(podId) === handle &&
          !this.intentionalTerminations.has(handle) &&
          current.lifecycleGeneration === expected.lifecycleGeneration &&
          current.containerId === expected.containerId &&
          (current.status === 'running' || current.status === 'awaiting_input') &&
          (this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId) === namespace
        );
      } catch {
        return false;
      }
    };
    const sandboxRollout = summaryRecovery
      ? createCodexSandboxRollout({
          containerManager: this.containerManager,
          containerId: summaryRecovery.containerId,
          containerPath: CONTAINER_CODEX_SESSIONS_PATH,
          hostPath: codexStateDirForPod(namespace),
          signal: abortSandboxRollout.signal,
          sessionId: () => this.codexSessionIds.get(podId),
          assertCurrent: () => {
            if (!ownsInvocation()) throw new Error('Codex sandbox invocation was superseded');
          },
        })
      : undefined;
    const suspend = () => {
      abortLiveRollout.abort();
      abortSandboxRollout.abort();
      abortSummaryObservation.abort();
    };
    this.suspensionSignals.set(podId, suspend);
    let stdoutFinalProofDone: Promise<void> | undefined;
    const trackStdoutFinalProof = () => {
      let finish = () => {};
      stdoutFinalProofDone = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return () => {
        stdoutFinalProofDone = undefined;
        finish();
      };
    };
    const publicProof: CodexQualityCompletionProof = {
      operations: collectCodexPublicOperations(),
      ownsInvocation,
      accept(snapshot, session) {
        if (!snapshot.paginated || !ownsInvocation()) return;
        // Public evidence may continue to drain after terminal acceptance.
        // Resolve the private verdict at settlement, using the whole stream.
        setQualityReader?.(
          () =>
            (snapshot.qualitySession === session &&
              snapshot.processHealth &&
              snapshot.projections &&
              this.operations.reconcile(session, snapshot.processHealth, snapshot.projections)) || {
              operations: [],
              unresolvedWrite: true,
              ambiguousInspection: false,
            },
        );
      },
    };
    const stdoutIterator = this.parseCodexLines(
      handle.stdout,
      podId,
      seen,
      outputState,
      modelHint,
      sandboxRollout,
      false,
      sandboxRollout ? trackStdoutFinalProof : undefined,
      publicProof,
    )[Symbol.asyncIterator]();
    const rolloutIterator = this.pollLatestRollout(
      podId,
      abortLiveRollout.signal,
      modelHint,
      rolloutTail,
      sandboxRollout,
      stopRolloutPolling.signal,
    )[Symbol.asyncIterator]();

    let stdoutStats: ParseStats = { events: 0, nonStatusEvents: 0, sawComplete: false };
    let stdoutDone = false;
    let stdoutNext = nextFrom('stdout', stdoutIterator);
    let rolloutNext: ReturnType<typeof nextFrom<'rollout'>> | undefined = nextFrom(
      'rollout',
      rolloutIterator,
    );
    const noRollout = neverSettles<'rollout'>();
    let taskSummaryObserved = false;
    const noSummary = neverRuntimeSignal<'task-summary'>();
    let taskSummaryNext = summaryRecovery?.taskSummarySignal
      ? summaryRecovery.taskSummarySignal.then(() => {
          taskSummaryObserved = true;
          return { source: 'task-summary' as const };
        })
      : noSummary;
    const noSummaryWake = neverRuntimeSignal<'summary-recovery'>();
    let summaryRecoveryNext = noSummaryWake;
    let observation: { initialUntil: number; hardUntil: number; quietMs: number } | undefined;
    let observeUntil = 0;
    let finalReason: 'quiet' | 'hard' | 'eof' | undefined;
    let lastMergedEventAt = Date.now();
    const noteProgress = (event: AgentEvent) => {
      if (!observation || (event.type !== 'tool_use' && event.type !== 'file_change')) return;
      const now = performance.now();
      if (now >= observeUntil) return;
      observeUntil = Math.min(
        observation.hardUntil,
        Math.max(observation.initialUntil, now + observation.quietMs),
      );
    };
    const scheduleSummaryWake = () =>
      sleep(Math.ceil(observeUntil - performance.now()), abortSummaryObservation.signal).then(
        () => ({ source: 'summary-recovery' as const }),
      );
    const readRolloutQuality = (event: AgentCompleteEvent) =>
      this.readRolloutQuality(podId, event, publicProof);
    async function* mergeRollout(event: AgentEvent) {
      try {
        sandboxRollout?.assertCurrent();
      } catch {
        return;
      }
      const key = dedupeKey(event);
      if (shouldSkipMergedEvent(event, key, seen, outputState)) return;
      seen.add(key);
      noteProgress(event);
      if (event.type === 'complete') await readRolloutQuality(event);
      yield event;
      recordOutputEvent(outputState, event);
      lastMergedEventAt = Date.now();
    }
    async function* drainLiveRollout() {
      // Intake is closed. This can only finish the in-flight bounded snapshot
      // or local read and deliver its finite batch, not wait for future appends.
      while (rolloutNext && !abortSandboxRollout.signal.aborted) {
        const { result } = await rolloutNext;
        if (result.done || abortSandboxRollout.signal.aborted) break;
        yield* mergeRollout(result.value);
        if (outputState.sawComplete || outputState.sawFatal) break;
        rolloutNext = nextFrom('rollout', rolloutIterator);
      }
    }
    let sandboxIdleRecoveryNext = summaryRecovery
      ? sleep(sandboxIdleRecoveryPeriodMs(), abortLiveRollout.signal).then(() => ({
          source: 'sandbox-idle-recovery' as const,
        }))
      : neverRuntimeSignal<'sandbox-idle-recovery'>();

    try {
      while (!stdoutDone) {
        if (abortSandboxRollout.signal.aborted) return;
        if (outputState.sawComplete || outputState.sawFatal) {
          abortSummaryObservation.abort();
          summaryRecoveryNext = noSummaryWake;
          taskSummaryNext = noSummary;
        } else if (taskSummaryObserved && !observation) {
          taskSummaryNext = noSummary;
          lastMergedEventAt = Date.now();
          const quietMs = summaryGracePeriodMs();
          const start = performance.now();
          // Default: observe for at least 60s, extend to 30s after accepted
          // progress, and never move the 120s observation cap.
          observation = {
            initialUntil: start + 2 * quietMs,
            hardUntil: start + 4 * quietMs,
            quietMs,
          };
          observeUntil = observation.initialUntil;
          summaryRecoveryNext = scheduleSummaryWake();
        } else if (observation && performance.now() >= observeUntil) {
          // Hot stdout or rollout can keep winning the race against the timer.
          finalReason = observeUntil === observation.hardUntil ? 'hard' : 'quiet';
          break;
        }
        const next = await Promise.race([
          stdoutNext,
          rolloutNext ?? noRollout,
          taskSummaryNext,
          summaryRecoveryNext,
          sandboxIdleRecoveryNext,
        ]);
        if (abortSandboxRollout.signal.aborted) return;
        if (next.source === 'task-summary') continue;
        if (next.source === 'summary-recovery') {
          // Only rearm when the current timer fires, not for every progress event.
          if (performance.now() < observeUntil) summaryRecoveryNext = scheduleSummaryWake();
          continue;
        }
        if (next.source === 'sandbox-idle-recovery') {
          if (
            observation &&
            performance.now() >= observeUntil &&
            !outputState.sawComplete &&
            !outputState.sawFatal
          )
            continue;
          const recoveryPeriodMs = sandboxIdleRecoveryPeriodMs();
          const remainingMs = recoveryPeriodMs - (Date.now() - lastMergedEventAt);
          if (remainingMs > 0) {
            sandboxIdleRecoveryNext = sleep(remainingMs, abortLiveRollout.signal).then(() => ({
              source: 'sandbox-idle-recovery' as const,
            }));
            continue;
          }

          if (summaryRecovery && sandboxRollout) {
            for await (const event of this.recoverSandboxLiveProgress(
              summaryRecovery,
              sandboxRollout,
              podId,
              seen,
              outputState,
              modelHint,
              rolloutTail,
            )) {
              noteProgress(event);
              yield event;
            }
          }
          lastMergedEventAt = Date.now();
          if (outputState.sawComplete) return;
          sandboxIdleRecoveryNext = sleep(recoveryPeriodMs, abortLiveRollout.signal).then(() => ({
            source: 'sandbox-idle-recovery' as const,
          }));
          continue;
        }
        if (next.source === 'stdout') {
          if (next.result.done) {
            if (taskSummaryObserved && !outputState.sawComplete && !outputState.sawFatal) {
              finalReason = 'eof';
              break;
            }
            const readyRollout = rolloutNext && (await settledOrNull(rolloutNext));
            if (readyRollout && !readyRollout.result.done) {
              yield* mergeRollout(readyRollout.result.value);
              rolloutNext = nextFrom('rollout', rolloutIterator);
              continue;
            }
            stdoutDone = true;
            stdoutStats = next.result.value;
          } else {
            const event = next.result.value;
            noteProgress(event);
            yield event;
            lastMergedEventAt = Date.now();
            stdoutNext = nextFrom('stdout', stdoutIterator);
          }
        } else if (next.result.done) {
          rolloutNext = undefined;
        } else {
          yield* mergeRollout(next.result.value);
          rolloutNext = nextFrom('rollout', rolloutIterator);
        }
      }
      if (finalReason && summaryRecovery && sandboxRollout) {
        abortSummaryObservation.abort();
        stopRolloutPolling.abort();
        const failure = yield* this.recoverSandboxAfterTaskSummary(
          summaryRecovery,
          sandboxRollout,
          podId,
          seen,
          outputState,
          modelHint,
          rolloutTail,
          finalReason,
          drainLiveRollout,
        );
        // A verified terminal from stdout may have taken a dedupe key while
        // the final snapshot was in flight. Deliver ready events, not just flags.
        // Never wait for new stdout. Only join an already admitted, bounded
        // native proof read/drain; it can finish without producing an event.
        const proofDrained = stdoutFinalProofDone?.then(() => null);
        while (failure && !abortSandboxRollout.signal.aborted) {
          const ready = proofDrained
            ? await Promise.race([stdoutNext, proofDrained])
            : await settledOrNull(stdoutNext);
          if (!ready || ready.result.done) break;
          try {
            sandboxRollout.assertCurrent();
          } catch {
            return;
          }
          const event = ready.result.value;
          if (event.type === 'complete' || (event.type === 'error' && event.fatal)) {
            // We won't pull the parser again to record this terminal event.
            recordOutputEvent(outputState, event);
            yield event;
            return;
          }
          yield event;
          stdoutNext = nextFrom('stdout', stdoutIterator);
        }
        if (failure && !abortSandboxRollout.signal.aborted) {
          try {
            sandboxRollout.assertCurrent();
          } catch {
            return;
          }
          yield summaryRecoveryError(outputState, failure);
        }
        return;
      }
      abortLiveRollout.abort();
      await rolloutIterator.return?.();
      if (outputState.sawComplete || (stdoutStats.sawComplete && stdoutStats.nonStatusEvents > 0))
        return;
      for await (const event of this.replayLatestRollout(
        podId,
        seen,
        stdoutStats,
        outputState,
        modelHint,
        rolloutTail,
        sandboxRollout,
      )) {
        if (event.type === 'complete') await readRolloutQuality(event);
        yield event;
      }
    } finally {
      if (this.suspensionSignals.get(podId) === suspend) this.suspensionSignals.delete(podId);
      abortLiveRollout.abort();
      abortSandboxRollout.abort();
      abortSummaryObservation.abort();
      // A stalled stdout read is not required for summary settlement.
      void stdoutIterator.return?.().catch(() => {});
      await rolloutIterator.return?.();
    }
  }

  private async *recoverSandboxAfterTaskSummary(
    recovery: SandboxRolloutRecovery,
    sandboxRollout: CodexSandboxRollout,
    podId: string,
    seen: Set<string>,
    outputState: OutputState,
    modelHint: string | undefined,
    rolloutTail: RolloutTailState,
    reason: 'quiet' | 'hard' | 'eof',
    drainLiveRollout: () => AsyncIterable<AgentEvent>,
  ): AsyncGenerator<AgentEvent, string | undefined> {
    const hostSessionsPath = codexStateDirForPod(
      this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId,
    );
    const timeoutMs = summaryRecoveryTimeoutMs();

    this.logger.warn(
      { component: 'codex-runtime', podId, containerId: recovery.containerId, timeoutMs, reason },
      'Codex terminal stream stalled after final task summary — extracting sandbox session state',
    );

    let extraction: PromiseSettlement<void>;
    try {
      extraction = await settlePromiseWithin(sandboxRollout.refresh(timeoutMs), timeoutMs);
      sandboxRollout.assertCurrent();
    } catch {
      return;
    }
    // The poller may have advanced the shared tail before yielding all events
    // from that delta. Hand it off before reading again; never rewind the tail.
    yield* drainLiveRollout();
    if (outputState.sawComplete || outputState.sawFatal) return;
    if (extraction.status === 'timed-out')
      return 'Codex reported its final task summary, but sandbox session extraction timed out before terminal completion';
    if (extraction.status === 'rejected')
      return `Codex reported its final task summary, but sandbox session extraction failed before terminal completion: ${errorMessage(extraction.reason)}`;

    const sessionId = this.codexSessionIds.get(podId);
    if (!sessionId)
      return 'Codex reported its final task summary, but no active session ID was available for safe rollout recovery';

    try {
      sandboxRollout.assertCurrent();
      const rollout = await findLatestCodexRollout(hostSessionsPath, sessionId);
      if (!rollout)
        return 'Codex reported its final task summary, but the extracted sandbox state had no rollout for the active session';

      this.logger.warn(
        { component: 'codex-runtime', podId, sessionId, rolloutPath: rollout.path },
        'Replaying the active Codex sandbox rollout to recover terminal completion',
      );
      const complete = await readRolloutDelta(rollout, rolloutTail);
      if (complete.length > 0) {
        yield* this.parseCodexLines(
          Readable.from([complete]),
          podId,
          seen,
          outputState,
          modelHint,
          sandboxRollout,
        );
      }
    } catch (err) {
      return `Codex reported its final task summary, but the active sandbox rollout could not be replayed: ${errorMessage(err)}`;
    }

    if (!outputState.sawComplete && !outputState.sawFatal)
      return 'Codex reported its final task summary, but the active sandbox rollout contained no terminal completion proof';
  }

  private async *recoverSandboxLiveProgress(
    recovery: SandboxRolloutRecovery,
    sandboxRollout: CodexSandboxRollout,
    podId: string,
    seen: Set<string>,
    outputState: OutputState,
    modelHint?: string,
    rolloutTail: RolloutTailState = { path: null, offset: 0, carry: Buffer.alloc(0) },
  ): AsyncIterable<AgentEvent> {
    const hostSessionsPath = codexStateDirForPod(
      this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId,
    );
    const timeoutMs = summaryRecoveryTimeoutMs();
    const extraction = await settlePromiseWithin(sandboxRollout.refresh(timeoutMs), timeoutMs);
    if (extraction.status !== 'fulfilled') {
      this.logger.warn(
        {
          component: 'codex-runtime',
          podId,
          containerId: recovery.containerId,
          status: extraction.status,
        },
        'Could not snapshot idle Codex sandbox rollout — will retry while the stream stays silent',
      );
      return;
    }

    const sessionId = this.codexSessionIds.get(podId);
    if (!sessionId) return;
    try {
      const rollout = await findLatestCodexRollout(hostSessionsPath, sessionId);
      if (!rollout) return;

      this.logger.warn(
        { component: 'codex-runtime', podId, sessionId, rolloutPath: rollout.path },
        'Codex sandbox stream is idle — replaying active rollout progress',
      );
      const complete = await readRolloutDelta(rollout, rolloutTail);
      if (complete.length > 0) {
        yield* this.parseCodexLines(
          Readable.from([complete]),
          podId,
          seen,
          outputState,
          modelHint,
          sandboxRollout,
        );
      }
    } catch (err) {
      this.logger.warn(
        { err, component: 'codex-runtime', podId, sessionId },
        'Could not replay idle Codex sandbox rollout — will retry if the stream stays silent',
      );
    }
  }

  private async codexExitError(
    podId: string,
    handle: StreamingExecResult,
    outputState: OutputState,
  ): Promise<AgentEvent | null> {
    if (this.intentionalTerminations.delete(handle)) {
      // A receipt probe may outlive stdout; keep ownership until an intentional stop settles.
      const stopped = this.sandboxExecStops.get(handle);
      if (
        stopped &&
        (await settlePromiseWithin(stopped, stalledExecKillTimeoutMs())).status !== 'fulfilled'
      )
        return {
          type: 'error',
          timestamp: new Date().toISOString(),
          message: 'Codex execution termination is unverified after intentional stop',
          fatal: true,
          executionTermination: 'unverified',
        };
      this.logger.info(
        { component: 'codex-runtime', podId },
        'Suppressing terminal exit classification after intentional suspension',
      );
      return null;
    }
    if (outputState.sawFatal) return null;

    // Bounded exit-code wait — wedged dockerd would otherwise hang us here
    // even after the stream-grace timer destroyed stdout.
    const exitResult = await awaitExitCodeBounded(handle.exitCode, {
      runtimeName: 'codex-runtime',
      podId,
      logger: this.logger,
    }).catch((error) => {
      if (
        error instanceof ExecNotDispatchedError ||
        error instanceof OrdinarySandboxStreamLostError
      )
        throw error;
      return { code: null, timedOut: true };
    });

    if (exitResult.timedOut) {
      const killResult = await settlePromiseWithin(handle.kill(), stalledExecKillTimeoutMs());
      if (killResult.status !== 'fulfilled') {
        this.logger.warn(
          {
            component: 'codex-runtime',
            podId,
            status: killResult.status,
            ...(killResult.status === 'rejected' ? { err: killResult.reason } : {}),
          },
          'Failed to terminate stalled Codex exec after unresolved exit code',
        );
      }
      return {
        type: 'error',
        timestamp: new Date().toISOString(),
        message:
          killResult.status !== 'fulfilled'
            ? 'Codex execution termination is unverified; retain completion and source, and reconcile before validation or another execution.'
            : outputState.sawComplete
              ? 'Codex exit code did not resolve; process-group termination verified. Retained completion can proceed to validation.'
              : 'Codex exit code did not resolve before task completion — refusing to mark pod complete',
        fatal: killResult.status !== 'fulfilled' || !outputState.sawComplete,
        ...(killResult.status !== 'fulfilled' && { executionTermination: 'unverified' as const }),
      };
    }

    if (exitResult.code !== 0) {
      // Terminal completion is the authoritative proof that Codex finished the
      // task. The CLI can still return a cleanup/transport exit code afterward;
      // do not discard completed work or prevent validation in that case.
      // Exit 127 remains fatal because it means the CLI was unavailable rather
      // than a completed turn failing during teardown.
      if (outputState.sawComplete && exitResult.code !== 127) {
        return {
          type: 'error',
          timestamp: new Date().toISOString(),
          message: `Codex exited with code ${exitResult.code} after task completion — proceeding to validation`,
          fatal: false,
        };
      }

      const message =
        exitResult.code === 127
          ? 'Codex CLI not found in container image (exit 127)'
          : `Codex process exited with code ${exitResult.code}`;
      let workerExitDiagnostic: string | undefined;
      const owner = dockerWorkerObservationScope.getStore();
      const ownsObservation = () =>
        !outputState.sawComplete &&
        !this.intentionalTerminations.has(handle) &&
        this.handles.get(podId) === handle &&
        owner?.podId === podId &&
        owner.isCurrent();
      if (handle.observeUnexpectedExit && ownsObservation()) {
        const observation = await settlePromiseWithin(
          Promise.resolve().then(() => handle.observeUnexpectedExit?.()),
          1_000,
        );
        if (this.intentionalTerminations.has(handle)) return null;
        if (ownsObservation()) {
          const evidence = observation.status === 'fulfilled' ? observation.value : undefined;
          const details = [];
          if (evidence && evidence.oomKillDelta > 0)
            details.push(
              `OOM kill observed in the worker container (local cgroup oom_kill increased by ${evidence.oomKillDelta})`,
            );
          details.push('Worker exit cause unconfirmed');
          if (evidence?.allocatedMemoryBytes !== undefined)
            details.push(
              `Observed cgroup memory allocation limit ${evidence.allocatedMemoryBytes} bytes`,
            );
          if (evidence?.lifetimePeakBytes !== undefined)
            details.push(
              `Observed cgroup lifetime memory peak ${evidence.lifetimePeakBytes} bytes`,
            );
          workerExitDiagnostic = details.join('. ');
        }
      }
      return {
        type: 'error',
        timestamp: new Date().toISOString(),
        message,
        fatal: true,
        ...(workerExitDiagnostic && { workerExitDiagnostic }),
      };
    }

    if (!outputState.sawComplete) {
      return {
        type: 'error',
        timestamp: new Date().toISOString(),
        message:
          'Codex exited without terminal completion (turn.completed/task_complete) — refusing to mark pod complete',
        fatal: true,
      };
    }

    if (outputState.nonStatusEvents === 0) {
      return {
        type: 'error',
        timestamp: new Date().toISOString(),
        message: 'Codex exited successfully without JSON activity on stdout or rollout JSONL',
        fatal: true,
      };
    }

    return null;
  }

  private async nativeUsageAtCompletion(
    podId: string,
    completion: AgentCompleteEvent,
    sandboxRollout?: CodexSandboxRollout,
  ) {
    const sessionId = this.codexSessionIds.get(podId);
    let native = (this.usageAccumulators.get(podId)?.nativeResponses.size ?? 0) > 0;
    if (!sessionId) {
      native ||= Boolean(sandboxRollout);
      return { native, refusal: 'missing_session' as const };
    }
    let observed = '';
    let snapshot: Awaited<ReturnType<typeof readNativeCompletionUsage>> = { native };
    const deadline = Date.now() + (sandboxRollout ? sandboxFinalUsageTimeoutMs() : 1000);
    // CLI stdout can beat the asynchronous rollout writer/poller. Never certify a
    // stale prefix or reattribute a resumed thread's public cumulative totals.
    let refreshRefusal: CodexUsageConflictEvent['codexFinalProofRefusal'];
    while (Date.now() < deadline) {
      if (sandboxRollout) {
        sandboxRollout.assertCurrent();
        try {
          await sandboxRollout.refresh(deadline - Date.now(), 'final');
          sandboxRollout.assertCurrent();
        } catch (error) {
          refreshRefusal =
            error instanceof Error && error.name === 'TimeoutError'
              ? 'timeout'
              : 'snapshot_unavailable';
          await sleep(Math.min(50, Math.max(0, deadline - Date.now())));
          continue;
        }
      }
      const rollout = await findLatestCodexRollout(
        codexStateDirForPod(this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId),
        sessionId,
      );
      if (!rollout) {
        if (!sandboxRollout) return { native, refusal: 'missing_rollout' as const };
        await sleep(50);
        continue;
      }
      const revision = rollout.path + ':' + rollout.size + ':' + rollout.mtimeMs;
      if (revision !== observed) {
        try {
          snapshot = await this.readCompletionSnapshot(
            podId,
            sessionId,
            rollout,
            completion,
            deadline,
          );
        } catch (error) {
          // A writer can be in the middle of a JSONL append. Retry only within
          // this bounded finalization window, never certify a corrupt snapshot.
          snapshot = {
            native: true,
            refusal:
              Date.now() >= deadline || (error instanceof Error && error.name === 'AbortError')
                ? 'timeout'
                : 'invalid_metadata',
          };
        }
        native ||= snapshot.native;
        observed = revision;
      }
      if (snapshot.lines || !native) return snapshot;
      await sleep(50);
    }
    sandboxRollout?.assertCurrent();
    if (sandboxRollout && !observed)
      return {
        native: true,
        refusal: refreshRefusal ?? ('missing_rollout' as const),
      };
    return { ...snapshot, native, refusal: snapshot.refusal ?? ('timeout' as const) };
  }

  private readCompletionSnapshot(
    podId: string,
    sessionId: string,
    rollout: RolloutCandidate,
    completion: AgentCompleteEvent,
    deadline: number,
  ) {
    const boundary = this.usageBoundaries.get(podId);
    const hasAppendBoundary =
      boundary?.path === rollout.path && boundary.offset >= 0 && rollout.size >= boundary.offset;
    const appendOnly =
      hasAppendBoundary && this.podRepo.getOrThrow(podId).executionTarget !== 'sandbox';
    return readNativeCompletionUsage(
      rollout.path,
      rollout.size,
      sessionId,
      completion,
      {
        ...(appendOnly ? { offset: boundary.offset } : { notBefore: boundary?.notBefore }),
        qualityOffset:
          boundary?.notBefore === undefined
            ? 0
            : hasAppendBoundary && boundary.resumeSnapshotVerified
              ? boundary.offset
              : null,
      },
      deadline,
    );
  }

  private async readRolloutQuality(
    podId: string,
    completion: AgentCompleteEvent,
    proof: CodexQualityCompletionProof,
  ) {
    const session = this.codexSessionIds.get(podId);
    if (!session || !proof.ownsInvocation()) return;
    const deadline = Date.now() + 1000;
    try {
      // Reuse mounted or mirrored bytes without starting a second remote
      // snapshot or usage drain.
      const rollout = await findLatestCodexRollout(
        codexStateDirForPod(this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId),
        session,
      );
      if (rollout && Date.now() < deadline && proof.ownsInvocation()) {
        const snapshot = await this.readCompletionSnapshot(
          podId,
          session,
          rollout,
          completion,
          deadline,
        );
        proof.accept(snapshot, session);
      }
    } catch {
      // Quality cannot override an accepted terminal record.
    }
  }

  private async *parseCodexLines(
    lines: Readable,
    podId: string,
    seen: Set<string>,
    outputState: OutputState,
    modelHint?: string,
    sandboxRollout?: CodexSandboxRollout,
    finalProofDrain = false,
    trackFinalProof?: () => () => void,
    publicProof?: CodexQualityCompletionProof,
  ): AsyncGenerator<AgentEvent, ParseStats, void> {
    const iterator = this.parseCodexLinesRaw(
      lines,
      podId,
      modelHint,
      sandboxRollout,
      publicProof?.operations.append,
    )[Symbol.asyncIterator]();
    for (;;) {
      const next = await iterator.next();
      if (next.done) return next.value;
      try {
        sandboxRollout?.assertCurrent();
      } catch {
        return { events: 0, nonStatusEvents: 0, sawComplete: false };
      }

      const event = next.value;
      const key = dedupeKey(event);
      if (shouldSkipMergedEvent(event, key, seen, outputState)) {
        if (event.type === 'complete' && publicProof && outputState.sawComplete)
          await this.readRolloutQuality(podId, event, publicProof);
        continue;
      }
      if (event.type === 'complete' && event.usageSegmentId !== 'codex-parser') {
        let refusal: CodexUsageConflictEvent['codexFinalProofRefusal'];
        const finishProof = trackFinalProof?.();
        try {
          const native = await this.nativeUsageAtCompletion(podId, event, sandboxRollout);
          sandboxRollout?.assertCurrent();
          const session = this.codexSessionIds.get(podId);
          if (session) publicProof?.accept(native, session);
          if (native.native) {
            if (!native.lines) {
              refusal = native.refusal ?? 'missing_response';
              throw new Error('Native Codex final usage proof is unavailable');
            }
            yield* this.parseCodexLines(
              Readable.from([native.lines]),
              podId,
              seen,
              outputState,
              modelHint,
              sandboxRollout,
              true,
            );
          } else {
            seen.add(key);
            yield event;
            recordOutputEvent(outputState, event);
          }
        } catch {
          try {
            sandboxRollout?.assertCurrent();
          } catch {
            return { events: 0, nonStatusEvents: 0, sawComplete: false };
          }
          // The current invocation emitted a terminal frame. Lack of a matching
          // accounting snapshot is not a failed turn. Never use public cumulative
          // totals as a substitute, and never replay a late duplicate completion.
          if (shouldSkipMergedEvent(event, key, seen, outputState)) continue;
          this.logger.warn(
            { podId, reason: refusal ?? 'snapshot_unavailable' },
            'Codex completed with partial final usage',
          );
          const partial: AgentCompleteEvent = {
            type: 'complete',
            timestamp: event.timestamp,
            result: event.result,
            usageIncomplete: true,
          };
          seen.add(key);
          yield partial;
          recordOutputEvent(outputState, partial);
        } finally {
          finishProof?.();
        }
        continue;
      }
      seen.add(key);
      if (
        finalProofDrain &&
        event.type === 'error' &&
        (event as CodexUsageConflictEvent).codexUsageConflict
      ) {
        // This is a bounded metadata reread after stdout already completed.
        // Live checkpoint conflicts still take the normal stop path.
        throw new Error('Conflicting Codex final accounting snapshot');
      } else yield event;
      recordOutputEvent(outputState, event);
    }
  }

  private async *parseCodexLinesRaw(
    lines: Readable,
    podId: string,
    modelHint?: string,
    sandboxRollout?: CodexSandboxRollout,
    observeFrame?: Parameters<typeof CodexStreamParser.parse>[5],
  ): AsyncGenerator<AgentEvent, ParseStats, void> {
    const stats: ParseStats = { events: 0, nonStatusEvents: 0, sawComplete: false };

    for await (const event of CodexStreamParser.parse(
      lines,
      podId,
      this.logger,
      modelHint,
      this.usageAccumulators.get(podId),
      observeFrame,
    )) {
      stats.events += 1;
      if (event.type !== 'status' && event.type !== 'usage') stats.nonStatusEvents += 1;
      if (event.type === 'complete') stats.sawComplete = true;
      if (event.type === 'status' && event.sessionId) {
        try {
          sandboxRollout?.assertCurrent();
        } catch {
          return stats;
        }
        this.codexSessionIds.set(podId, event.sessionId);
      }

      yield event;
    }

    return stats;
  }

  private async *replayLatestRollout(
    podId: string,
    seen: Set<string>,
    stdoutStats: ParseStats,
    outputState: OutputState,
    modelHint?: string,
    rolloutTail: RolloutTailState = { path: null, offset: 0, carry: Buffer.alloc(0) },
    sandboxRollout?: CodexSandboxRollout,
  ): AsyncGenerator<AgentEvent, ParseStats, void> {
    const activeSessionId = this.codexSessionIds.get(podId);
    if (sandboxRollout) {
      // A failed launch without thread.started cannot adopt the newest historical
      // session copied from the sandbox as this invocation's completion or spend.
      if (!activeSessionId) return { events: 0, nonStatusEvents: 0, sawComplete: false };
      try {
        sandboxRollout.assertCurrent();
      } catch {
        return { events: 0, nonStatusEvents: 0, sawComplete: false };
      }
      await sandboxRollout.refresh(summaryRecoveryTimeoutMs());
    }
    const rollout = await findLatestCodexRollout(
      codexStateDirForPod(this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId),
      activeSessionId,
    );
    if (!rollout) {
      this.logger.warn(
        {
          component: 'codex-runtime',
          podId,
          stdoutEvents: stdoutStats.events,
          stdoutNonStatusEvents: stdoutStats.nonStatusEvents,
          stdoutSawComplete: stdoutStats.sawComplete,
        },
        'Codex stdout stream ended without complete activity and no rollout JSONL was found',
      );
      return { events: 0, nonStatusEvents: 0, sawComplete: false };
    }

    this.logger.warn(
      {
        component: 'codex-runtime',
        podId,
        rolloutPath: rollout.path,
        stdoutEvents: stdoutStats.events,
        stdoutNonStatusEvents: stdoutStats.nonStatusEvents,
        stdoutSawComplete: stdoutStats.sawComplete,
      },
      'Codex stdout stream ended without complete activity — replaying rollout JSONL',
    );

    const complete = await readRolloutDelta(rollout, rolloutTail);
    if (complete.length === 0) {
      return { events: 0, nonStatusEvents: 0, sawComplete: false };
    }
    return yield* this.parseCodexLines(
      Readable.from([complete]),
      podId,
      seen,
      outputState,
      modelHint,
      sandboxRollout,
    );
  }

  private async *pollLatestRollout(
    podId: string,
    signal: AbortSignal,
    modelHint?: string,
    tail: RolloutTailState = { path: null, offset: 0, carry: Buffer.alloc(0) },
    sandboxRollout?: CodexSandboxRollout,
    stopPolling?: AbortSignal,
  ): AsyncGenerator<AgentEvent, void, void> {
    const wake = stopPolling ? AbortSignal.any([signal, stopPolling]) : signal;
    let nextSnapshotAt = 0;
    while (!wake.aborted) {
      try {
        // Do not replay anything until stdout identifies the active thread (spawn)
        // or resume pre-seeds it. Otherwise an older completed rollout can arm the
        // post-complete grace timer and terminate the live Codex exec.
        const activeSessionId = this.codexSessionIds.get(podId);
        if (sandboxRollout && activeSessionId && Date.now() >= nextSnapshotAt) {
          try {
            await sandboxRollout.refresh(summaryRecoveryTimeoutMs());
          } finally {
            nextSnapshotAt = Date.now() + sandboxUsagePollMs();
          }
        }
        if (wake.aborted) return;
        sandboxRollout?.assertCurrent();
        const rollout = activeSessionId
          ? await findLatestCodexRollout(
              codexStateDirForPod(this.podRepo.retainedCoding?.sessionNamespace(podId) ?? podId),
              activeSessionId,
            )
          : null;
        if (rollout) {
          const complete = await readRolloutDelta(rollout, tail);
          if (complete.length > 0) {
            for await (const event of this.parseCodexLinesRaw(
              Readable.from([complete]),
              podId,
              modelHint,
              sandboxRollout,
            )) {
              sandboxRollout?.assertCurrent();
              if (signal.aborted) return;
              yield event;
            }
          }
        }
      } catch (err) {
        if (signal.aborted) return;
        this.logger.warn(
          { component: 'codex-runtime', podId, err },
          'Failed to poll Codex rollout JSONL',
        );
      }

      await sleep(rolloutPollIntervalMs(), wake);
    }
  }

  /**
   * Write Codex's config.toml inside the container with effort and requested MCP servers.
   *
   * Codex reads `~/.codex/config.toml` automatically on every invocation, so no CLI
   * flag is needed. The bind-mount in pod-manager.ts attaches `~/.codex/sessions`
   * only, leaving `config.toml` in the container's writable layer (which is what we
   * want — recovery into a fresh container needs the file re-written).
   *
   * HTTP entries emit `url` + optional `http_headers`; stdio entries emit
   * `command` + optional `args` / `env`. Server names are quoted defensively
   * since the table key has to round-trip whatever the profile chose.
   */
  private async writeMcpConfig(
    containerId: string,
    mcpServers: SpawnConfig['mcpServers'],
    executionTarget?: ExecutionTarget,
    reasoningEffort?: ReasoningEffort,
    env?: Record<string, string>,
    onSandboxConfigOperation?: (operation: CodexSandboxConfigOperation) => void,
  ): Promise<void> {
    const hasEffort = reasoningEffort !== undefined && reasoningEffort !== 'auto';
    const foundryProvider = foundryCodexProviderSettings(env);
    const useSandboxChatGptHttp =
      !foundryProvider && executionTarget === 'sandbox' && !env?.OPENAI_API_KEY?.trim();
    if (
      (!mcpServers || mcpServers.length === 0) &&
      !hasEffort &&
      !useSandboxChatGptHttp &&
      !foundryProvider
    )
      return;

    const sections: string[] = [];
    if (hasEffort) {
      sections.push(`model_reasoning_effort = ${tomlStringVal(reasoningEffort)}`);
    }
    if (foundryProvider) {
      // Codex ignores OPENAI_BASE_URL and would send the agent to api.openai.com
      // without credentials; a custom provider routes it to the Foundry v1 API.
      sections.push(`model_provider = ${tomlStringVal(CODEX_FOUNDRY_PROVIDER)}`);
      sections.push(
        [
          `[model_providers.${CODEX_FOUNDRY_PROVIDER}]`,
          ...foundryProvider.map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
        ].join('\n'),
      );
    }
    if (useSandboxChatGptHttp) {
      // ACA Sandbox host allow rules are enforced by an inspecting egress proxy.
      // Codex's ChatGPT WebSocket reconnect path can fail that proxy's TLS/SNI
      // handling with the sentinel no-sni.invalid certificate. Keep the same
      // ChatGPT subscription auth and endpoint, but select Codex's supported
      // Responses HTTP transport for sandbox execution.
      sections.push(`model_provider = ${tomlStringVal(SANDBOX_CHATGPT_HTTP_PROVIDER)}`);
      sections.push(
        [
          `[model_providers.${SANDBOX_CHATGPT_HTTP_PROVIDER}]`,
          'name = "ChatGPT HTTP"',
          `base_url = ${tomlStringVal(SANDBOX_CHATGPT_BASE_URL)}`,
          'wire_api = "responses"',
          'requires_openai_auth = true',
          'supports_websockets = false',
        ].join('\n'),
      );
    }
    for (const server of mcpServers ?? []) {
      const lines: string[] = [`[mcp_servers.${tomlKey(server.name)}]`];
      if (server.type === 'stdio') {
        lines.push(`command = ${tomlStringVal(server.command)}`);
        if (server.args && server.args.length > 0) {
          lines.push(`args = ${tomlArrayVal(server.args)}`);
        }
        if (server.env && Object.keys(server.env).length > 0) {
          lines.push(`env = ${tomlInlineTable(server.env)}`);
        }
      } else {
        lines.push(`url = ${tomlStringVal(server.url)}`);
        if (server.headers && Object.keys(server.headers).length > 0) {
          lines.push(`http_headers = ${tomlInlineTable(server.headers)}`);
        }
      }
      lines.push(`tool_timeout_sec = ${CODEX_MCP_TOOL_TIMEOUT_SEC.toFixed(1)}`);
      sections.push(lines.join('\n'));
    }

    const content = `${sections.join('\n\n')}\n`;
    if (executionTarget !== 'sandbox') {
      // Docker pods drop every capability, so root cannot chown/chmod the container user's file
      // afterwards. The upload itself lands it as the container user with 0600, or throws.
      await this.containerManager.writeFile(containerId, MCP_CONFIG_PATH, content, { mode: 0o600 });
      return;
    }
    const uploadPath = `${MCP_CONFIG_PATH}.pending-${randomUUID()}`;
    onSandboxConfigOperation?.('upload');
    await this.containerManager.writeFile(containerId, uploadPath, content);
    const secureCommand = runtimeConfigInstallCommand(uploadPath, MCP_CONFIG_PATH);
    const timeout = SANDBOX_CONFIG_COMMAND_TIMEOUT_MS;
    try {
      for (let attempt = 1; attempt <= SANDBOX_CONFIG_COMMAND_ATTEMPTS; attempt++) {
        try {
          onSandboxConfigOperation?.('install');
          const secureConfig = await this.containerManager.execInContainer(
            containerId,
            secureCommand,
            {
              timeout,
              user: 'root',
            },
          );
          if (secureConfig.exitCode !== 0) {
            throw new Error(
              `Failed to secure Codex MCP config (exit ${secureConfig.exitCode}): the image must support readable uploads and atomic writes in the Codex config directory for its effective exec user`,
            );
          }
          onSandboxConfigOperation?.('readability');
          const readable = await this.containerManager.execInContainer(
            containerId,
            ['test', '-r', MCP_CONFIG_PATH],
            { timeout },
          );
          if (readable.exitCode !== 0)
            throw new Error(
              'Failed to secure Codex MCP config: effective runtime user cannot read the installed config',
            );
          return;
        } catch (error) {
          const retryableTimeout =
            error instanceof AutopodError && error.code === 'AZURE_SANDBOX_TIMEOUT';
          if (!retryableTimeout || attempt === SANDBOX_CONFIG_COMMAND_ATTEMPTS) throw error;
          this.logger.warn(
            { containerId, attempt, timeout },
            'Sandbox Codex config ownership timed out — retrying idempotent command',
          );
        }
      }
    } finally {
      try {
        const cleanup = await this.containerManager.execInContainer(
          containerId,
          ['rm', '-f', uploadPath],
          { timeout, user: 'root' },
        );
        if (cleanup.exitCode !== 0)
          this.logger.warn(
            { containerId },
            'Could not remove staged Codex config; container cleanup required',
          );
      } catch {
        this.logger.warn(
          { containerId },
          'Could not remove staged Codex config; container cleanup required',
        );
      }
    }
  }
}

function composePrompt(task: string, customInstructions?: string): string {
  const instructions = customInstructions?.trim();
  if (!instructions) return task;
  return [
    instructions,
    '',
    '---',
    '',
    '## Current Codex Turn',
    '',
    'Follow the Autopod workflow requirements above while handling this current request:',
    '',
    task,
  ].join('\n');
}

function dedupeKey(event: AgentEvent): string {
  return JSON.stringify(event);
}

function shouldSkipMergedEvent(
  event: AgentEvent,
  key: string,
  seen: Set<string>,
  outputState: OutputState,
): boolean {
  return seen.has(key) || (event.type === 'complete' && outputState.sawComplete);
}

function recordOutputEvent(state: OutputState, event: AgentEvent): void {
  state.events += 1;
  if (event.type !== 'status' && event.type !== 'usage') state.nonStatusEvents += 1;
  if (event.type === 'complete') state.sawComplete = true;
  if (event.type === 'error' && event.fatal) state.sawFatal = true;
}

function summaryRecoveryError(state: OutputState, message: string): AgentEvent {
  const event: AgentEvent = {
    type: 'error',
    timestamp: new Date().toISOString(),
    message,
    fatal: true,
  };
  recordOutputEvent(state, event);
  return event;
}

function nextFrom<Source extends 'stdout' | 'rollout'>(
  source: Source,
  iterator: AsyncIterator<AgentEvent, Source extends 'stdout' ? ParseStats : void>,
): Promise<{
  source: Source;
  result: IteratorResult<AgentEvent, Source extends 'stdout' ? ParseStats : void>;
}> {
  return iterator.next().then((result) => ({ source, result }));
}

function neverSettles<Source extends 'stdout' | 'rollout'>(): Promise<{
  source: Source;
  result: IteratorResult<AgentEvent, Source extends 'stdout' ? ParseStats : void>;
}> {
  return new Promise(() => {});
}

function neverRuntimeSignal<
  Source extends 'task-summary' | 'summary-recovery' | 'sandbox-idle-recovery',
>(): Promise<{
  source: Source;
}> {
  return new Promise(() => {});
}

function settledOrNull<T>(promise: Promise<T>): Promise<T | null> {
  return Promise.race([promise, Promise.resolve(null)]);
}

function rolloutPollIntervalMs(): number {
  const configured = Number.parseInt(
    process.env.AUTOPOD_CODEX_ROLLOUT_POLL_MS ?? `${DEFAULT_ROLLOUT_POLL_MS}`,
    10,
  );
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_ROLLOUT_POLL_MS;
}

function summaryGracePeriodMs(): number {
  return positiveEnvMs('AUTOPOD_CODEX_SUMMARY_GRACE_MS', DEFAULT_SUMMARY_GRACE_MS);
}

function summaryRecoveryTimeoutMs(): number {
  return positiveEnvMs(
    'AUTOPOD_CODEX_SUMMARY_RECOVERY_TIMEOUT_MS',
    DEFAULT_SUMMARY_RECOVERY_TIMEOUT_MS,
  );
}

function sandboxIdleRecoveryPeriodMs(): number {
  return positiveEnvMs('AUTOPOD_CODEX_SANDBOX_IDLE_RECOVERY_MS', DEFAULT_SANDBOX_IDLE_RECOVERY_MS);
}

function sandboxUsagePollMs(): number {
  return positiveEnvMs('AUTOPOD_CODEX_SANDBOX_USAGE_POLL_MS', DEFAULT_SANDBOX_USAGE_POLL_MS);
}

function sandboxFinalUsageTimeoutMs(): number {
  return positiveEnvMs(
    'AUTOPOD_CODEX_SANDBOX_FINAL_USAGE_TIMEOUT_MS',
    DEFAULT_SANDBOX_FINAL_USAGE_TIMEOUT_MS,
  );
}

function stalledExecKillTimeoutMs(): number {
  return positiveEnvMs(
    'AUTOPOD_CODEX_STALLED_EXEC_KILL_TIMEOUT_MS',
    DEFAULT_STALLED_EXEC_KILL_TIMEOUT_MS,
  );
}

function positiveEnvMs(name: string, fallback: number): number {
  const configured = Number.parseInt(process.env[name] ?? String(fallback), 10);
  return Number.isFinite(configured) && configured > 0 ? configured : fallback;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(done, ms);
    function done() {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

type PromiseSettlement<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: unknown }
  | { status: 'timed-out' };

async function settlePromiseWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<PromiseSettlement<T>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<{ status: 'timed-out' }>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timed-out' }), timeoutMs);
    timer.unref?.();
  });
  const settlement = promise.then<PromiseSettlement<T>>(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason }),
  );

  try {
    return await Promise.race([settlement, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readRolloutDelta(
  rollout: RolloutCandidate,
  tail: RolloutTailState,
): Promise<string> {
  if (tail.path === null && tail.offset === -1) {
    // A resumed session may not have been copied/mounted into the host state
    // directory when the turn starts. The first discovered snapshot belongs to
    // prior turns; establish the baseline at its end and consume only appends.
    tail.path = rollout.path;
    tail.offset = rollout.size;
    tail.carry = Buffer.alloc(0);
    return '';
  }
  if (tail.path !== rollout.path || rollout.size < tail.offset) {
    tail.path = rollout.path;
    tail.offset = 0;
    tail.carry = Buffer.alloc(0);
  }
  if (rollout.size <= tail.offset) return '';

  const appended = await readRolloutAppend(rollout.path, tail.offset, rollout.size);
  const parsed = splitCompleteJsonLines(Buffer.concat([tail.carry, appended]));
  tail.offset = rollout.size;
  tail.carry = parsed.carry;
  if (tail.notBefore === undefined) return parsed.complete;
  // A mount can expose an empty/partial prior-turn snapshot before filling it.
  // A byte offset alone cannot distinguish those late old records from this
  // invocation. Missing or older event time is not current settlement proof.
  return parsed.complete
    .split('\n')
    .filter((line) => {
      try {
        const record = JSON.parse(line) as { timestamp?: unknown };
        const timestamp =
          typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
        return (
          Number.isFinite(timestamp) && timestamp >= (tail.notBefore ?? Number.POSITIVE_INFINITY)
        );
      } catch {
        return false;
      }
    })
    .join('\n');
}

async function readRolloutAppend(pathname: string, start: number, size: number): Promise<Buffer> {
  if (size <= start) return Buffer.alloc(0);
  const stream = createReadStream(pathname, { start, end: size - 1 });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function splitCompleteJsonLines(content: Buffer): { complete: string; carry: Buffer } {
  const lines: string[] = [];
  let lineStart = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] !== 0x0a) continue;
    const line = content.subarray(lineStart, index).toString('utf8');
    if (line.trim().length > 0) lines.push(line);
    lineStart = index + 1;
  }
  let carry = content.subarray(lineStart);

  // Codex rollout snapshots do not always end with a newline. A syntactically
  // complete trailing JSON value is safe to consume; an incomplete write must
  // stay buffered as bytes until a later poll supplies the rest of the record.
  // Keeping bytes also prevents a poll split inside a multibyte UTF-8 scalar
  // from being decoded to a replacement character and lost permanently.
  const trailing = carry.toString('utf8');
  if (trailing.trim().length > 0 && isCompleteJsonRecord(trailing)) {
    lines.push(trailing);
    carry = Buffer.alloc(0);
  }

  return {
    complete: lines.length > 0 ? `${lines.join('\n')}\n` : '',
    carry,
  };
}

function isCompleteJsonRecord(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

async function findLatestCodexRollout(
  rootDir: string,
  sessionId?: string,
): Promise<RolloutCandidate | null> {
  const candidates: RolloutCandidate[] = [];
  await collectRolloutFiles(rootDir, candidates);
  const eligible = sessionId
    ? candidates.filter((candidate) => path.basename(candidate.path).includes(sessionId))
    : candidates;
  eligible.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return eligible[0] ?? null;
}

async function createResumeRolloutTail(
  podId: string,
  sessionId?: string,
): Promise<RolloutTailState> {
  if (!sessionId) return { path: null, offset: 0, carry: Buffer.alloc(0) };
  const notBefore = Date.now();
  const rollout = await findLatestCodexRollout(codexStateDirForPod(podId), sessionId);
  return rollout
    ? { path: rollout.path, offset: rollout.size, carry: Buffer.alloc(0), notBefore }
    : { path: null, offset: -1, carry: Buffer.alloc(0), notBefore };
}

async function collectRolloutFiles(dir: string, candidates: RolloutCandidate[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }

  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectRolloutFiles(entryPath, candidates);
      continue;
    }
    if (!entry.isFile() || !ROLLOUT_FILE_RE.test(entry.name)) continue;
    const info = await stat(entryPath);
    candidates.push({ path: entryPath, mtimeMs: info.mtimeMs, size: info.size });
  }
}
