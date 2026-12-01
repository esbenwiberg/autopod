import type { NativeGoalObservation } from '@autopod/shared';
import { z } from 'zod';
import type { NativeGoalSession } from '../interfaces/native-goal.js';
import { type CodexAppServerClient, CodexRpcError } from './codex-app-server-client.js';
import type { CodexGoalThreadUsage } from './codex-goal-thread-usage.js';
import { codexGoalRolloutTokens, codexThreadUsageSchema } from './codex-goal-usage.js';
import {
  type CodexNativeGoal,
  codexGoalObservation,
  codexNativeGoalSchema,
} from './codex-native-goal.js';
import { assertSingleAgentGoalFeatures } from './codex-single-agent-goal.js';

const responseSchema = z.object({ goal: codexNativeGoalSchema.nullable() });
export interface CodexGoalThreadConfig {
  model: string;
  cwd: string;
  developerInstructions: string;
  /** Hosted sandbox already enforces the pod boundary, matching ordinary Codex tasks. */
  externalSandbox?: boolean;
  singleAgent?: boolean;
}

/** Native APIs only. Version/backend capability proof is required before constructing for a pod. */
export class CodexAppServerGoalSession implements NativeGoalSession {
  readonly runtime = 'codex' as const;
  private threadId: string | null = null;
  private sequence = 0;
  private latest: CodexNativeGoal | null = null;
  private inspectionOnly = false;
  private threadTokens = 0;
  private childTokens = 0;
  private childThreads = 0;
  private lastTreeReadAt = Number.NEGATIVE_INFINITY;
  private rolloutPath: string | null = null;
  constructor(
    private readonly client: Pick<CodexAppServerClient, 'request' | 'notify' | 'events' | 'close'>,
    private readonly config: CodexGoalThreadConfig,
    private readonly readRollout?: (path: string) => Promise<string>,
    private readonly authenticate?: () => Promise<void>,
    private readonly readThreadTree?: (threadId: string) => Promise<CodexGoalThreadUsage | null>,
  ) {}

  /** Binds stored Goal state without loading a thread or permitting continuation. */
  async openInspection(sessionId: string): Promise<void> {
    if (this.threadId || !sessionId) throw new CodexRpcError('SESSION_ALREADY_OPEN');
    this.inspectionOnly = true;
    await this.client.request('initialize', {
      clientInfo: { name: 'autopod-goal-recovery', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    await this.client.notify('initialized');
    this.threadId = sessionId;
  }

  async open(sessionId: string | null): Promise<string> {
    if (this.threadId) throw new CodexRpcError('SESSION_ALREADY_OPEN');
    await this.client.request('initialize', {
      clientInfo: { name: 'autopod', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    await this.client.notify('initialized');
    await this.authenticate?.();
    if (sessionId && this.config.singleAgent)
      throw new CodexRpcError('SINGLE_AGENT_RESUME_DISABLED');
    if (sessionId) {
      // Native resume restores active Goals and may start an idle turn immediately.
      // Read and pause the unloaded persisted Goal before loading the thread. These
      // native APIs retain counters and do not require a running thread. Failure
      // must leave resume unissued; the controller will terminate this app-server.
      this.threadId = sessionId;
      const saved = await this.get();
      if (!saved) throw new CodexRpcError('GOAL_RECONCILIATION_REQUIRED');
      if (saved.nativeStatus === 'active') {
        const paused = await this.pause();
        if (paused.nativeStatus !== 'paused') throw new CodexRpcError('GOAL_PAUSE_UNCONFIRMED');
      }
    }
    const params = {
      model: this.config.model,
      allowProviderModelFallback: false,
      cwd: this.config.cwd,
      developerInstructions: this.config.developerInstructions,
      approvalPolicy: 'never',
      sandbox: this.config.externalSandbox ? 'danger-full-access' : 'workspace-write',
      ...(sessionId ? { threadId: sessionId } : { ephemeral: false }),
    };
    const response = z
      .object({
        thread: z.object({ id: z.string().min(1), path: z.string().nullable().optional() }),
      })
      .parse(await this.client.request(sessionId ? 'thread/resume' : 'thread/start', params));
    if (sessionId && response.thread.id !== sessionId) throw new CodexRpcError('SESSION_MISMATCH');
    this.threadId = response.thread.id;
    this.rolloutPath = response.thread.path ?? this.rolloutPath;
    if (this.config.singleAgent) await assertSingleAgentGoalFeatures(this.client, this.threadId);
    return this.threadId;
  }
  async get(): Promise<NativeGoalObservation | null> {
    const { goal } = responseSchema.parse(
      await this.client.request('thread/goal/get', { threadId: this.id() }),
    );
    if (!goal) return null;
    await this.refreshUsage(goal.tokensUsed);
    return this.accept(goal);
  }
  async start(objective: string, remainingTokens: number | null): Promise<NativeGoalObservation> {
    if (this.inspectionOnly) throw new CodexRpcError('INSPECTION_ONLY');
    if (this.latest) throw new CodexRpcError('GOAL_REPLACEMENT_DISABLED');
    return this.set({ objective, status: 'active', tokenBudget: this.budget(remainingTokens, 0) });
  }
  async resume(remainingTokens: number | null): Promise<NativeGoalObservation> {
    if (this.inspectionOnly) throw new CodexRpcError('INSPECTION_ONLY');
    if (!this.latest) throw new CodexRpcError('GOAL_RECONCILIATION_REQUIRED');
    if (this.latest.status === 'complete') throw new CodexRpcError('GOAL_TERMINAL');
    // Omitting objective preserves native counters; the daemon's remaining allowance is additional.
    return this.set({
      status: 'active',
      tokenBudget: this.budget(remainingTokens, this.latest.tokensUsed),
    });
  }
  async updateBudget(remainingTokens: number | null): Promise<NativeGoalObservation> {
    if (this.inspectionOnly) throw new CodexRpcError('INSPECTION_ONLY');
    if (!this.latest) throw new CodexRpcError('GOAL_RECONCILIATION_REQUIRED');
    return this.set({ tokenBudget: this.budget(remainingTokens, this.latest.tokensUsed) });
  }
  async pause(): Promise<NativeGoalObservation> {
    return this.set({ status: 'paused' });
  }
  async clear(): Promise<void> {
    const response = z
      .object({ cleared: z.boolean() })
      .parse(
        await this.client.request('thread/goal/clear', { threadId: this.id(), origin: 'user' }),
      );
    if (!response.cleared && (await this.get())) throw new CodexRpcError('GOAL_CLEAR_UNCONFIRMED');
  }
  stop(): Promise<void> {
    return this.client.close();
  }
  async reconcileUsage(): Promise<NativeGoalObservation | null> {
    if (!this.latest) return null;
    await this.refreshUsage(this.latest.tokensUsed, true);
    return this.accept(this.latest);
  }
  async *observations(): AsyncIterable<NativeGoalObservation> {
    let completionPending = false;
    for await (const notification of this.client.events()) {
      if (notification.method === 'turn/completed' && completionPending) {
        const { threadId, turn } = z
          .object({ threadId: z.string(), turn: z.object({ status: z.string() }) })
          .parse(notification.params);
        if (threadId !== this.id()) continue;
        if (turn.status !== 'completed') throw new CodexRpcError('GOAL_FINAL_TURN_UNCONFIRMED');
        // The completion tool can run before the final response. A turn boundary
        // only releases a pending native completion; it never creates one.
        const result = await this.get();
        if (result?.state !== 'achieved') throw new CodexRpcError('GOAL_RECONCILIATION_REQUIRED');
        yield result;
        return;
      }
      if (notification.method === 'thread/tokenUsage/updated') {
        const usage = codexThreadUsageSchema.parse(notification.params);
        const previous = this.threadTokens + this.childTokens;
        if (usage.threadId === this.id()) {
          // Resume can replay earlier root notifications; the cumulative maximum advances.
          this.threadTokens = Math.max(this.threadTokens, usage.tokenUsage.total.totalTokens);
        } else if (this.config.singleAgent) {
          throw new CodexRpcError('SINGLE_AGENT_DESCENDANT_USAGE');
        } else if (!this.readThreadTree) {
          throw new CodexRpcError('SESSION_MISMATCH');
        }
        // Child frames can trigger a durable scan, but cannot attribute their own usage.
        if (this.readThreadTree) {
          await this.refreshUsage(this.latest?.tokensUsed ?? 0, false, true);
        } else if (!this.rolloutPath && this.threadTokens > previous) {
          await this.refreshUsage(this.latest?.tokensUsed ?? 0);
        }
        if (
          this.latest &&
          this.latest.status !== 'complete' &&
          this.threadTokens + this.childTokens > previous
        )
          yield this.accept(this.latest);
      } else if (notification.method === 'thread/goal/updated') {
        const params = z
          .object({ threadId: z.string(), goal: codexNativeGoalSchema })
          .parse(notification.params);
        if (params.threadId !== this.id()) throw new CodexRpcError('SESSION_MISMATCH');
        if (this.readThreadTree && params.goal.status === 'complete') {
          if (
            params.goal.threadId !== this.id() ||
            (this.latest && params.goal.objective !== this.latest.objective)
          )
            throw new CodexRpcError('SESSION_MISMATCH');
          completionPending = true;
          continue;
        }
        if (params.goal.status === 'complete' || (!this.readThreadTree && !this.rolloutPath))
          await this.refreshUsage(params.goal.tokensUsed);
        else if (this.readThreadTree) await this.refreshUsage(params.goal.tokensUsed, false, true);
        if (
          this.latest &&
          params.goal.updatedAt === this.latest.updatedAt &&
          params.goal.tokensUsed === this.latest.tokensUsed &&
          params.goal.timeUsedSeconds === this.latest.timeUsedSeconds &&
          params.goal.status !== this.latest.status
        ) {
          // Timestamp resolution cannot order a queued notification against a completed mutation.
          const previousStatus = this.latest.status;
          const authoritative = await this.get();
          if (!authoritative) throw new CodexRpcError('GOAL_RECONCILIATION_REQUIRED');
          if (this.readThreadTree && authoritative.state === 'achieved') {
            completionPending = true;
          } else if (authoritative.nativeStatus !== previousStatus) yield authoritative;
          continue;
        }
        // A request response may have already delivered this queued notification's newer state.
        if (
          this.latest &&
          params.goal.updatedAt <= this.latest.updatedAt &&
          params.goal.tokensUsed <= this.latest.tokensUsed &&
          params.goal.timeUsedSeconds <= this.latest.timeUsedSeconds
        ) {
          if (
            params.goal.updatedAt < this.latest.updatedAt ||
            params.goal.tokensUsed < this.latest.tokensUsed ||
            params.goal.timeUsedSeconds < this.latest.timeUsedSeconds ||
            params.goal.status === this.latest.status
          )
            continue;
        }
        yield this.accept(params.goal);
      } else if (
        notification.method === 'thread/goal/cleared' ||
        notification.method === 'thread/closed'
      ) {
        throw new CodexRpcError('GOAL_RECONCILIATION_REQUIRED');
      }
      // A turn boundary or assistant text alone cannot mean Goal completion.
    }
    if (completionPending) throw new CodexRpcError('GOAL_FINAL_TURN_UNCONFIRMED');
  }
  private id(): string {
    if (!this.threadId) throw new CodexRpcError('SESSION_NOT_OPEN');
    return this.threadId;
  }
  private accept(goal: CodexNativeGoal): NativeGoalObservation {
    if (goal.threadId !== this.id() || (this.latest && goal.objective !== this.latest.objective))
      throw new CodexRpcError('SESSION_MISMATCH');
    if (
      this.latest &&
      (goal.tokensUsed < this.latest.tokensUsed ||
        goal.timeUsedSeconds < this.latest.timeUsedSeconds)
    )
      throw new CodexRpcError('USAGE_RESET_UNCONFIRMED');
    const treeTokens = this.threadTokens + this.childTokens;
    if (!Number.isSafeInteger(treeTokens)) throw new CodexRpcError('USAGE_THREAD_TREE_INCOMPLETE');
    this.latest = goal;
    return {
      ...codexGoalObservation(goal, ++this.sequence),
      cumulativeTokens: Math.max(treeTokens, goal.tokensUsed),
    };
  }
  private async refreshUsage(
    nativeTokens: number,
    final = false,
    throttled = false,
  ): Promise<void> {
    if (this.readThreadTree) {
      if (throttled && Date.now() - this.lastTreeReadAt < 5_000) return;
      const usage = await this.readThreadTree(this.id());
      // A new zero-use thread may not have flushed its metadata yet.
      if (!usage && (!final || !(nativeTokens || this.threadTokens || this.childTokens))) return;
      if (this.config.singleAgent && (usage?.childThreads || usage?.childTokens))
        throw new CodexRpcError('SINGLE_AGENT_DESCENDANT_USAGE');
      if (
        !usage ||
        usage.childThreads < this.childThreads ||
        usage.childTokens < this.childTokens ||
        (final &&
          (usage.rootTokens < this.threadTokens ||
            usage.rootTokens + usage.childTokens < nativeTokens))
      )
        throw new CodexRpcError('USAGE_THREAD_TREE_INCOMPLETE');
      this.lastTreeReadAt = Date.now();
      this.threadTokens = Math.max(this.threadTokens, usage.rootTokens);
      this.childTokens = usage.childTokens;
      this.childThreads = usage.childThreads;
      return;
    }
    if (!this.readRollout) return;
    if (!this.rolloutPath) {
      try {
        const response = z
          .object({ thread: z.object({ id: z.string(), path: z.string().nullable() }) })
          .parse(
            await this.client.request('thread/read', { threadId: this.id(), includeTurns: false }),
          );
        if (response.thread.id !== this.id()) throw new CodexRpcError('SESSION_MISMATCH');
        this.rolloutPath = response.thread.path;
      } catch (error) {
        if (error instanceof CodexRpcError && error.code === 'SESSION_MISMATCH') throw error;
        // A newly created zero-use thread need not have materialized a rollout yet.
        if (nativeTokens === 0 && this.threadTokens === 0) return;
        throw error;
      }
    }
    if (!this.rolloutPath) {
      if (nativeTokens > 0) throw new CodexRpcError('USAGE_UNAVAILABLE');
      return;
    }
    const total = codexGoalRolloutTokens(await this.readRollout(this.rolloutPath), this.id());
    this.threadTokens = Math.max(this.threadTokens, total);
  }
  private async set(params: Record<string, unknown>): Promise<NativeGoalObservation> {
    const response = responseSchema.parse(
      await this.client.request('thread/goal/set', {
        threadId: this.id(),
        origin: this.inspectionOnly ? 'automatic' : 'user',
        ...params,
      }),
    );
    if (!response.goal) throw new CodexRpcError('GOAL_MISSING');
    return this.accept(response.goal);
  }
  private budget(remaining: number | null, used: number): number | null {
    if (remaining === null) return null;
    if (
      !Number.isSafeInteger(remaining) ||
      remaining <= 0 ||
      !Number.isSafeInteger(used + remaining)
    )
      throw new CodexRpcError('BUDGET_EXHAUSTED');
    return used + remaining;
  }
}
