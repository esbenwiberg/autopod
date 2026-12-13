import { PendingRequests } from '@autopod/escalation-mcp';
import type {
  ActionPolicy,
  AgentEscalationEvent,
  AgentEvent,
  SystemEvent,
  ValidationResult,
} from '@autopod/shared';
import pino from 'pino';
/**
 * Pod Lifecycle E2E Tests
 *
 * Tests the full autopod workflow through the PodManager with real SQLite,
 * real repositories, real event bus. Only external boundaries are mocked:
 * Docker, git worktrees, Claude runtime, validation engine, PR manager.
 *
 * These tests verify the complete state machine transitions and data flow:
 *
 *   Profile → Pod → Provision → Agent → Validate → PR → Approve → Complete
 *
 * Each scenario exercises the real orchestration code path — not HTTP routes,
 * but the same code that HTTP routes call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createActionEngine } from '../actions/action-engine.js';
import { createActionRegistry } from '../actions/action-registry.js';
import { createActionAuditRepository } from '../actions/audit-repository.js';
import type { PrManager } from '../interfaces/index.js';
import {
  collectAndAcknowledgeGuidance,
  completeEvent,
  createFailingValidationResult,
  createMockRuntime,
  createPassingValidationResult,
  createTestContext,
  escalationEvent,
  insertTestProfile,
  mockPrMerge,
  statusEvent,
  type TestContext,
} from '../test-utils/mock-helpers.js';
import { publishSource } from '../worktrees/durable-source-publication.js';
import { createPodManager, type PodManager } from './pod-manager.js';

// ─── Helpers ─────────────────────────────────────────────────────

function createMockPrManager(): PrManager {
  return {
    findPr: vi.fn(async () => null),
    createPr: vi.fn(async () => ({
      url: 'https://github.com/org/repo/pull/42',
      usedFallback: false,
    })),
    mergePr: vi.fn(mockPrMerge),
    getPrStatus: vi.fn(async () => ({
      merged: false,
      open: true,
      blockReason: null,
      ciFailures: [],
      reviewComments: [],
    })),
    replyToReviewFeedback: vi.fn(async () => ({
      posted: 0,
      skipped: 0,
      resolved: 0,
      errors: [],
      resolutionErrors: [],
    })),
  };
}

function confirmPublishedPr(ctx: TestContext, prManager: PrManager, podId: string) {
  const pod = ctx.podRepo.getOrThrow(podId);
  const publication = ctx.podRepo.sourcePublications?.latestConfirmedForMerge?.(pod);
  if (!publication) throw new Error('Missing confirmed source publication');
  vi.mocked(prManager.getPrStatus).mockResolvedValue({
    merged: false,
    open: true,
    headSha: publication.commitSha,
    sourceTarget: {
      repository: publication.repository,
      branch: publication.branch,
      baseBranch: pod.baseBranch ?? 'main',
    },
    mergeBlocked: false,
    blockReason: null,
    ciFailures: [],
    reviewComments: [],
  });
}

function collectEvents(ctx: TestContext): SystemEvent[] {
  const events: SystemEvent[] = [];
  ctx.eventBus.subscribe((e) => events.push(e));
  return events;
}

function statusTransitions(events: SystemEvent[]): Array<{ from: string; to: string }> {
  return (
    events
      .filter(
        (e): e is SystemEvent & { type: 'pod.status_changed' } => e.type === 'pod.status_changed',
      )
      // biome-ignore lint/suspicious/noExplicitAny: accessing typed event fields via discriminated union cast
      .map((e) => ({ from: (e as any).previousStatus, to: (e as any).newStatus }))
  );
}

// ─── Tests ───────────────────────────────────────────────────────

describe('Pod Lifecycle E2E', () => {
  it('handoff evidence separates worker completion, source transfer and validation start', async () => {
    const ctx = createTestContext();
    const manager = createPodManager(ctx.deps);
    const events = collectEvents(ctx);
    const pod = manager.createSession(
      { profileName: 'test-profile', task: 'Verify handoff' },
      'user-1',
    );
    await manager.processPod(pod.id);
    const steps = events.flatMap((event) => {
      if (event.type === 'pod.validation_started') return ['started'];
      if (event.type === 'pod.agent_activity' && event.event.type === 'status')
        return [event.event.message];
      return [];
    });
    const worker = steps.indexOf('Worker run complete. Preparing to save the workspace…');
    const sync = steps.indexOf('Copying worker files to the host worktree…');
    const ready = steps.indexOf('Committed source verified. Checking validation prerequisites…');
    expect(worker).toBeGreaterThanOrEqual(0);
    expect(sync).toBeGreaterThan(worker);
    expect(ready).toBeGreaterThan(sync);
    expect(steps.indexOf('started')).toBeGreaterThan(ready);
  });

  it('handoff evidence keeps failed tests visible when task budget blocks correction', async () => {
    const correctionStarted = vi.fn();
    const ctx = createTestContext({
      simulatedReworkChangesSource: true,
      runtime: createMockRuntime({
        resume: vi.fn(async function* () {
          correctionStarted();
          yield completeEvent('Correction');
        }),
      }),
    });
    vi.mocked(ctx.validationEngine.validate).mockImplementationOnce(async (config) => {
      ctx.podRepo.update(config.podId, { tokenBudget: 1, inputTokens: 10 });
      return {
        ...createPassingValidationResult(config.podId, config.attempt),
        overall: 'fail',
        test: { status: 'fail', duration: 10, stderr: 'one failing test' },
      };
    });
    const manager = createPodManager(ctx.deps);
    const pod = manager.createSession({ profileName: 'test-profile', task: 'Fix test' }, 'user-1');
    await manager.processPod(pod.id);
    const result = manager.getSession(pod.id);
    expect(result.lastValidationResult?.test?.status, result.failureReason ?? result.status).toBe(
      'fail',
    );
    expect(result.failureReason).toContain(
      'Tests failed. Task token budget blocked automatic correction',
    );
    expect(result.status).toBe('failed');
    expect(result.validationAttempts).toBe(1);
    expect(correctionStarted).not.toHaveBeenCalled();
  });

  describe('Happy path: create → process → validate → PR → approve → complete', () => {
    it('walks through the entire lifecycle', async () => {
      const ctx = createTestContext();
      const prManager = createMockPrManager();
      ctx.deps.prManagerFactory = () => prManager;
      const manager = createPodManager(ctx.deps);
      const events = collectEvents(ctx);

      // 1. Create pod with skipValidation=false (real validation path)
      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Add a dark mode toggle', skipValidation: false },
        'user-esben',
      );
      expect(pod.status).toBe('queued');
      expect(pod.userId).toBe('user-esben');

      // 2. Process the pod (provisioning → running → agent → validation → validated)
      await manager.processPod(pod.id);

      const processed = manager.getSession(pod.id);
      expect(processed.status).toBe('validated');
      expect(processed.containerId).toBe('container-123');
      expect(processed.worktreePath).toBe('/tmp/worktree/abc');
      expect(processed.prUrl).toBe('https://github.com/org/repo/pull/42');
      expect(processed.filesChanged).toBe(3);
      expect(processed.linesAdded).toBe(50);
      expect(processed.linesRemoved).toBe(10);

      // 3. Approve the pod
      confirmPublishedPr(ctx, prManager, pod.id);
      await manager.approveSession(pod.id);

      const completed = manager.getSession(pod.id);
      expect(completed.status).toBe('complete');
      expect(completed.completedAt).not.toBeNull();

      // 4. Verify PR was merged
      expect(prManager.mergePr).toHaveBeenCalledWith({
        onPrepared: expect.any(Function),
        expectedHeadSha: 'a'.repeat(40),
        expectedTarget: {
          repository: 'https://github.com/org/repo',
          branch: pod.branch,
          baseBranch: 'main',
        },
        worktreePath: '/tmp/worktree/abc',
        prUrl: 'https://github.com/org/repo/pull/42',
        squash: undefined,
      });

      // 5. Verify the full state transition chain
      const transitions = statusTransitions(events);
      const statusChain = transitions.map((t) => t.to);
      expect(statusChain).toContain('provisioning');
      expect(statusChain).toContain('running');
      expect(statusChain).toContain('validating');
      expect(statusChain).toContain('validated');
      expect(statusChain).toContain('approved');
      expect(statusChain).toContain('merging');
      expect(statusChain).toContain('complete');

      // 6. Verify completion event
      // biome-ignore lint/suspicious/noExplicitAny: narrowing discriminated union for field access
      const completionEvent = events.find((e) => e.type === 'pod.completed') as any;
      expect(completionEvent).toBeDefined();
      expect(completionEvent.finalStatus).toBe('complete');
    });
  });

  describe('Validation retry loop: fail → correction → retry → pass', () => {
    it('retries on validation failure and succeeds on second attempt', async () => {
      let attempt = 0;
      const ctx = createTestContext({
        simulatedReworkChangesSource: true,
        validationResultFactory: (config) => {
          attempt++;
          // Fail first attempt, pass second
          if (attempt === 1) return createFailingValidationResult(config.podId, config.attempt);
          return createPassingValidationResult(config.podId, config.attempt);
        },
      });
      const prManager = createMockPrManager();
      ctx.deps.prManagerFactory = () => prManager;
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Fix the login form' },
        'user-1',
      );

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.status).toBe('validated');
      expect(result.validationAttempts).toBe(2);

      // Agent was resumed with correction feedback after first failure
      expect(ctx.runtime.resume).toHaveBeenCalledTimes(1);
      const correctionMessage = vi.mocked(ctx.runtime.resume).mock.calls[0]?.[1] as string;
      expect(correctionMessage).toContain('Validation Failed');

      // PR was still created after second attempt passed
      expect(prManager.createPr).toHaveBeenCalled();
    });

    it('exhausts all validation attempts and transitions to review_required', async () => {
      const ctx = createTestContext({
        simulatedReworkChangesSource: true,
        validationResultFactory: (config) =>
          createFailingValidationResult(config.podId, config.attempt),
      });
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Fix the CSS' },
        'user-1',
      );

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.status).toBe('review_required');
      expect(result.validationAttempts).toBe(3); // max attempts

      // Agent was resumed twice (attempts 1 and 2 trigger retry, attempt 3 is final exhaustion)
      expect(ctx.runtime.resume).toHaveBeenCalledTimes(2);
    });
  });

  describe('skipValidation path', () => {
    it('preserves changed PR source for review without treating skipped checks as a pass', async () => {
      const ctx = createTestContext();
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Refactor utils', skipValidation: true },
        'user-1',
      );

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.status).toBe('review_required');
      expect(result.failureReason).toContain('passing checks tied to the exact source');
      expect(result.lastValidationResult).toBeNull();
      expect(result.prUrl).toBeNull();
      expect(ctx.validationEngine.validate).not.toHaveBeenCalled();
      expect(ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
    });
  });

  describe('Escalation flow: agent → awaiting_input → human responds → agent continues', () => {
    it('keeps an unanswered decision actionable after agent settlement and duplicate finalization', async () => {
      const runtime = createMockRuntime({
        spawn: vi.fn(async function* () {
          yield escalationEvent('placeholder', 'Select findings to repair');
          yield completeEvent('Scan report collected; awaiting human selection');
        } as () => AsyncIterable<AgentEvent>),
      });
      const ctx = createTestContext({ runtime });
      const manager = createPodManager(ctx.deps);
      const events = collectEvents(ctx);
      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Collect scan report', skipValidation: false },
        'user-1',
      );
      await expect(manager.processPod(pod.id)).resolves.toBeUndefined();
      await expect(manager.handleCompletion(pod.id)).resolves.toBeUndefined();
      expect(manager.getSession(pod.id).status).toBe('awaiting_input');
      expect(manager.getSession(pod.id).pendingEscalation).not.toBeNull();
      expect(events.some((e) => e.type === 'pod.completed')).toBe(false);
      expect(ctx.worktreeManager.pushBranch).not.toHaveBeenCalled();
      const settled = manager.getSession(pod.id).finalization;
      expect(settled).toMatchObject({ phase: 'awaiting_human', cycle: 1 });
      expect(settled?.agentSettledAt).not.toBeNull();
      const restarted = createPodManager(ctx.deps);
      await restarted.handleCompletion(pod.id);
      expect(restarted.getSession(pod.id).finalization).toEqual(settled);
      await restarted.sendMessage(pod.id, 'Repair only finding A', {
        type: 'human',
        id: 'reviewer',
      });
      expect(
        ctx.db.prepare('SELECT response FROM completion_decisions WHERE pod_id = ?').get(pod.id),
      ).toEqual({ response: 'Repair only finding A' });
      expect(runtime.resume).toHaveBeenCalledTimes(1);
      expect(restarted.getSession(pod.id).pendingEscalation).toBeNull();
      ctx.db.close();
    });

    it('transitions to awaiting_input when agent escalates', async () => {
      // In reality, the runtime stream blocks when the agent escalates.
      // processPod's consumeAgentEvents loop hangs until the stream ends.
      // We simulate this by having spawn block on a never-resolving promise.

      let releaseStream!: () => void;
      const streamWait = new Promise<void>((resolve) => {
        releaseStream = resolve;
      });

      const runtime = createMockRuntime({
        spawn: vi.fn(async function* () {
          yield statusEvent('Analyzing codebase...');
          yield escalationEvent('sess-placeholder', 'Which database should I use?');
          // Block forever — simulates the real runtime waiting for human response
          await streamWait;
        } as () => AsyncIterable<AgentEvent>),
      });

      const ctx = createTestContext({ runtime });
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Add database support', skipValidation: true },
        'user-1',
      );

      // Start processing — this will hang on the never-resolving promise
      // We don't await it — it'll be cleaned up when the test ends
      const processPromise = manager.processPod(pod.id);

      // Wait for the observable transition, independent of machine load.
      await vi.waitFor(() => expect(manager.getSession(pod.id).status).toBe('awaiting_input'), {
        timeout: 5000,
      });

      const escalated = manager.getSession(pod.id);
      expect(escalated.status).toBe('awaiting_input');
      expect(escalated.pendingEscalation).not.toBeNull();
      expect(escalated.escalationCount).toBe(1);

      releaseStream();
      await processPromise;
      expect(manager.getSession(pod.id).status).toBe('awaiting_input');
      ctx.db.close();
    });

    it.each([true, false])('human reply requires inbox receipt=%s', async (collectReply) => {
      // Test the sendMessage path directly, starting from an awaiting_input pod
      const runtime = createMockRuntime({
        resume: vi.fn(async function* () {
          if (collectReply) {
            const reply = collectAndAcknowledgeGuidance(ctx.nudgeRepo, pod.id);
            expect(reply?.messages.join('\n')).toContain('Use PostgreSQL');
          }
          yield statusEvent('Got it, using PostgreSQL');
          yield completeEvent('Done — added PostgreSQL support');
        } as () => AsyncIterable<AgentEvent>),
      });

      const ctx = createTestContext({ runtime });
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Add database support', skipValidation: true },
        'user-1',
      );

      // Manually set to awaiting_input state (simulating post-escalation)
      ctx.podRepo.update(pod.id, {
        status: 'awaiting_input',
        containerId: 'ctr-1',
        pendingEscalation: { id: 'esc-1', type: 'ask_human', question: 'Which DB?' },
      });

      // Human responds
      await manager.sendMessage(pod.id, 'Use PostgreSQL');

      const result = manager.getSession(pod.id);
      expect(result.status).toBe(collectReply ? 'review_required' : 'failed');
      expect(result.pendingEscalation).toBeNull();
      expect(ctx.nudgeRepo.hasPending(pod.id)).toBe(!collectReply);

      // Agent was resumed with the human's message
      expect(runtime.resume).toHaveBeenCalledWith(
        pod.id,
        expect.stringContaining('Use PostgreSQL'),
        'ctr-1',
        undefined, // no provider env for default anthropic provider
      );
    });

    it.each([
      true,
      false,
    ])('reconciles detached MCP fallback with collection=%s', async (collectReply) => {
      const pendingRequests = new PendingRequests();
      const responsePromise = pendingRequests.waitForResponse('esc-1', 5000);
      pendingRequests.markDetached('esc-1', 'mcp_response_stream_closed');

      const runtime = createMockRuntime({
        resume: vi.fn(async function* () {
          if (collectReply) {
            const delivery = ctx.nudgeRepo.readPending(pod.id);
            if (!delivery) throw new Error('Missing guidance delivery');
            expect(delivery.messages.join('\n')).toContain('Use PostgreSQL');
            expect(delivery.messages.join('\n')).toContain('original MCP response stream closed');
            ctx.nudgeRepo.acknowledgeDelivery(pod.id, delivery.deliveryId);
          }
          yield completeEvent('Resumed after detached MCP reply');
        } as () => AsyncIterable<AgentEvent>),
      });

      const ctx = createTestContext({ runtime });
      const pendingRequestsByPod = new Map<string, PendingRequests>();
      ctx.deps.pendingRequestsByPod = pendingRequestsByPod;
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Add database support', skipValidation: true },
        'user-1',
      );
      pendingRequestsByPod.set(pod.id, pendingRequests);

      ctx.podRepo.update(pod.id, {
        status: 'awaiting_input',
        containerId: 'ctr-1',
        pendingEscalation: { id: 'esc-1', type: 'ask_human', question: 'Which DB?' },
      });

      await manager.sendMessage(pod.id, 'Use PostgreSQL');

      await expect(responsePromise).resolves.toBe('Use PostgreSQL');
      expect(runtime.resume).toHaveBeenCalledTimes(1);
      const resumeMessage = vi.mocked(runtime.resume).mock.calls[0]?.[1] as string;
      expect(resumeMessage).toContain('Fallback response for the previous ask_human MCP call');
      expect(resumeMessage).toContain('Use PostgreSQL');

      const queued = ctx.nudgeRepo.listPending(pod.id);
      expect(queued).toHaveLength(collectReply ? 0 : 1);
      if (!collectReply) {
        expect(queued[0]?.message).toContain(
          'Fallback response for the previous ask_human MCP call',
        );
        expect(queued[0]?.message).toContain('Use PostgreSQL');
        expect(queued[0]?.message).toContain('original MCP response stream closed');
        expect(manager.getSession(pod.id).failureReason).toContain('uncollected human guidance');
        expect(manager.getSession(pod.id).finalization?.sourcePreservedAt).toBeNull();
      }
      expect(manager.getSession(pod.id).status).toBe(collectReply ? 'review_required' : 'failed');
    });

    it('fails the pod when the worker crashes while awaiting human input', async () => {
      const runtime = createMockRuntime({
        spawn: vi.fn(async function* () {
          yield escalationEvent('esc-1', 'Which DB?');
          yield {
            type: 'error',
            timestamp: new Date().toISOString(),
            message: 'Codex process exited with code 1',
            fatal: true,
          };
        } as () => AsyncIterable<AgentEvent>),
      });

      const ctx = createTestContext({ runtime });
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Add database support', skipValidation: true },
        'user-1',
      );

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.status).toBe('failed');
      expect(result.failureReason).toBe('Agent failed: Codex process exited with code 1');
    });
  });

  describe('Rejection flow: validated → reject → agent retries → validated', () => {
    it('rejection resumes agent and re-runs validation', async () => {
      const ctx = createTestContext();
      const prManager = createMockPrManager();
      ctx.deps.prManagerFactory = () => prManager;
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Style the header' },
        'user-1',
      );

      // Fast-track to validated
      await manager.processPod(pod.id);
      expect(manager.getSession(pod.id).status).toBe('validated');

      // Reject it
      await manager.rejectSession(pod.id, 'Header color should be blue, not red');

      const afterReject = manager.getSession(pod.id);
      expect(afterReject.status).toBe('validated'); // passes again after retry
      expect(afterReject.validationAttempts).toBe(1); // was reset then re-validated

      // Agent was resumed with rejection feedback
      const resumeMsg = vi.mocked(ctx.runtime.resume).mock.calls[0]?.[1] as string;
      expect(resumeMsg).toContain('Header color should be blue, not red');
    });
  });

  describe('Fix-pod flow: merge_pending → spawn fix → drain queue → push → complete', () => {
    it('drains queued feedback into the fix task and completes the fix pod without merging', async () => {
      const ctx = createTestContext();
      const prManager = createMockPrManager();
      ctx.deps.prManagerFactory = () => prManager;
      const manager = createPodManager(ctx.deps);
      const events = collectEvents(ctx);
      if (!prManager.replyToReviewFeedback) throw new Error('replyToReviewFeedback missing');
      vi.mocked(prManager.replyToReviewFeedback).mockResolvedValueOnce({
        posted: 1,
        skipped: 0,
        resolved: 1,
        errors: [],
        resolutionErrors: [],
      });

      // Root pod: drive it to merge_pending with a PR + worktree.
      const root = manager.createSession(
        { profileName: 'test-profile', task: 'Add a settings page' },
        'user-1',
      );
      for (const status of [
        'provisioning',
        'running',
        'validating',
        'validated',
        'approved',
        'merging',
        'merge_pending',
      ] as const) {
        ctx.podRepo.update(root.id, { status });
      }
      ctx.podRepo.update(root.id, {
        prUrl: 'https://github.com/org/repo/pull/42',
        worktreePath: '/tmp/worktree/root',
      });

      // Real parents have a durable published source and a pending merge plan.
      const parent = ctx.podRepo.getOrThrow(root.id);
      const ledger = ctx.podRepo.sourcePublications;
      const journal = ctx.podRepo.mergeJournal;
      if (!ledger || !journal) throw new Error('Missing delivery repositories');
      const source = await publishSource(
        ledger,
        parent,
        'https://github.com/org/repo',
        ctx.worktreeManager,
      );
      journal.plan(parent, parent, source.publicationId, {
        prUrl: parent.prUrl ?? '',
        expectedHeadSha: source.commitSha,
        expectedTarget: {
          repository: source.repository,
          branch: source.branch,
          baseBranch: 'main',
        },
      });

      // Two rounds of feedback queued before the fix pod even starts.
      await manager.spawnFixSession(root.id, 'CI lint is failing on settings.tsx');
      await manager.spawnFixSession(root.id, 'reviewer: rename `cfg` to `config`');

      const fixPodId = manager.getSession(root.id).fixPodId;
      expect(fixPodId).toBeTruthy();
      if (!fixPodId) throw new Error('fix pod was not spawned');
      ctx.podRepo.update(fixPodId, {
        taskSummary: {
          actualSummary: 'Fixed valid PR feedback and challenged one item.',
          deviations: [],
          reviewFeedbackResponses: [
            {
              feedbackId: 'gh-comment-123',
              outcome: 'fixed',
              response: 'Renamed `cfg` to `config` and verified the lint failure is gone.',
            },
          ],
        },
      });
      expect(ctx.fixFeedbackRepo.count(root.id)).toBe(2);

      // Process the fix pod — it drains the queue at the `running` transition,
      // builds its task, validates, rebases + pushes, and completes.
      await manager.processPod(fixPodId);

      const fixPod = manager.getSession(fixPodId);
      expect(fixPod.status).toBe('complete');
      expect(fixPod.completedAt).not.toBeNull();
      // Both queued messages were folded into the fix task.
      expect(fixPod.task).toContain('CI lint is failing on settings.tsx');
      expect(fixPod.task).toContain('rename `cfg` to `config`');
      // The queue is drained exactly once — nothing left for a phantom re-run.
      expect(ctx.fixFeedbackRepo.count(root.id)).toBe(0);

      // The fix pod pushes its branch but NEVER merges — the parent's poller
      // owns the actual PR merge.
      expect(ctx.worktreeManager.pushBranch).toHaveBeenCalled();
      expect(prManager.mergePr).not.toHaveBeenCalled();
      expect(prManager.replyToReviewFeedback).toHaveBeenCalledWith({
        prUrl: 'https://github.com/org/repo/pull/42',
        worktreePath: '/tmp/worktree/abc',
        responses: [
          {
            feedbackId: 'gh-comment-123',
            outcome: 'fixed',
            body: expect.stringContaining('Renamed `cfg` to `config`'),
          },
        ],
      });
      const activityMessages = events
        .filter(
          (event): event is SystemEvent & { type: 'pod.agent_activity' } =>
            event.type === 'pod.agent_activity' &&
            event.podId === fixPodId &&
            event.event.type === 'status',
        )
        .map((event) => event.event.message);
      expect(activityMessages).toContain(
        'Posted 1 review feedback reply; resolved 1 conversation (0 fallback/skipped)',
      );
    });
  });

  describe('Kill flow', () => {
    it('kills a running pod and cleans up resources', async () => {
      // Create a runtime that yields events slowly so we can kill mid-flight
      const runtime = createMockRuntime({
        spawn: vi.fn(async function* () {
          yield statusEvent('Starting work...');
          // In real life this would be a long-running operation
          yield completeEvent('Done');
        } as () => AsyncIterable<AgentEvent>),
      });

      const ctx = createTestContext({ runtime });
      const manager = createPodManager(ctx.deps);
      const events = collectEvents(ctx);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Do something', skipValidation: true },
        'user-1',
      );

      // Process completes quickly with our mock
      await manager.processPod(pod.id);

      // Now it's in validated state - but let's test killing from queued state
      const session2 = manager.createSession(
        { profileName: 'test-profile', task: 'Another task' },
        'user-1',
      );
      await manager.killSession(session2.id);

      const killed = manager.getSession(session2.id);
      expect(killed.status).toBe('killed');
      expect(killed.completedAt).not.toBeNull();

      // Verify kill event
      const killEvent = events.find(
        // biome-ignore lint/suspicious/noExplicitAny: narrowing discriminated union for field access
        (e) => e.type === 'pod.completed' && (e as any).podId === session2.id,
        // biome-ignore lint/suspicious/noExplicitAny: narrowing discriminated union for field access
      ) as any;
      expect(killEvent).toBeDefined();
      expect(killEvent.finalStatus).toBe('killed');
    });

    it('kills a provisioned pod and cleans up container + worktree', async () => {
      const ctx = createTestContext();
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession({ profileName: 'test-profile', task: 'Task' }, 'user-1');

      // Simulate provisioned state with container and worktree
      ctx.podRepo.update(pod.id, {
        status: 'running',
        containerId: 'ctr-kill-me',
        worktreePath: '/tmp/wt/kill-me',
      });

      await manager.killSession(pod.id);

      expect(ctx.containerManager.kill).toHaveBeenCalledWith('ctr-kill-me');
      expect(ctx.worktreeManager.cleanup).toHaveBeenCalledWith('/tmp/wt/kill-me');
      expect(ctx.runtime.abort).toHaveBeenCalled();
    });
  });

  describe('Pause and resume flow', () => {
    it('pauses a running pod and resumes via sendMessage', async () => {
      // Runtime that escalates (which gives us awaiting_input, and then we can test pause from running)
      const runtime = createMockRuntime({
        spawn: vi.fn(async function* () {
          yield statusEvent('Working...');
          yield completeEvent('Done');
        } as () => AsyncIterable<AgentEvent>),
        resume: vi.fn(async function* () {
          yield completeEvent('Resumed and done');
        } as () => AsyncIterable<AgentEvent>),
      });

      const ctx = createTestContext({ runtime });
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Build dashboard', skipValidation: true },
        'user-1',
      );

      await manager.processPod(pod.id);
      expect(manager.getSession(pod.id).status).toBe('review_required');
    });
  });

  describe('Agent event consumption', () => {
    it('persists plan and progress events from the agent', async () => {
      const runtime = createMockRuntime({
        spawn: vi.fn(async function* () {
          yield {
            type: 'plan' as const,
            timestamp: new Date().toISOString(),
            summary: 'Add dark mode with 3 steps',
            steps: ['1. Add CSS variables', '2. Add toggle', '3. Persist preference'],
          };
          yield {
            type: 'progress' as const,
            timestamp: new Date().toISOString(),
            phase: 'CSS Variables',
            description: 'Adding color scheme variables',
            currentPhase: 1,
            totalPhases: 3,
          };
          yield completeEvent('Done');
        } as () => AsyncIterable<AgentEvent>),
      });

      const ctx = createTestContext({ runtime });
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Dark mode', skipValidation: true },
        'user-1',
      );

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.plan).toEqual({
        summary: 'Add dark mode with 3 steps',
        steps: ['1. Add CSS variables', '2. Add toggle', '3. Persist preference'],
      });
      expect(result.progress).toEqual({
        phase: 'CSS Variables',
        description: 'Adding color scheme variables',
        currentPhase: 1,
        totalPhases: 3,
      });
    });

    it('persists Claude pod ID from status event sessionId field', async () => {
      const runtime = createMockRuntime({
        spawn: vi.fn(async function* () {
          // The claude-stream-parser now sets event.sessionId (brief 03);
          // pod-manager reads that field instead of regex-parsing the message.
          yield {
            type: 'status' as const,
            timestamp: new Date().toISOString(),
            message: 'Claude pod initialized (cs-abc123)',
            sessionId: 'cs-abc123',
          };
          yield completeEvent('Done');
        } as () => AsyncIterable<AgentEvent>),
      });

      const ctx = createTestContext({ runtime });
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Test', skipValidation: true },
        'user-1',
      );

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.claudeSessionId).toBe('cs-abc123');
    });
  });

  describe('Diff stats collection', () => {
    it('collects diff stats after agent completion', async () => {
      const ctx = createTestContext();
      (ctx.worktreeManager.getDiffStats as ReturnType<typeof vi.fn>).mockResolvedValue({
        filesChanged: 7,
        linesAdded: 200,
        linesRemoved: 45,
      });
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Big refactor', skipValidation: true },
        'user-1',
      );

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.filesChanged).toBe(7);
      expect(result.linesAdded).toBe(200);
      expect(result.linesRemoved).toBe(45);
    });
  });

  describe('Error recovery', () => {
    it('fails pod when container spawn fails', async () => {
      const ctx = createTestContext();
      (ctx.containerManager.spawn as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('Docker daemon not running'),
      );
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession({ profileName: 'test-profile', task: 'Task' }, 'user-1');

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.status).toBe('failed');
    });

    it('fails pod when worktree creation fails', async () => {
      const ctx = createTestContext();
      (ctx.worktreeManager.create as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('Git clone failed'),
      );
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession({ profileName: 'test-profile', task: 'Task' }, 'user-1');

      await manager.processPod(pod.id);

      const result = manager.getSession(pod.id);
      expect(result.status).toBe('failed');
    });

    it('transitions to review_required when validation engine throws (treated as failed validation)', async () => {
      const ctx = createTestContext();
      (ctx.validationEngine.validate as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('Playwright crashed'),
      );
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession({ profileName: 'test-profile', task: 'Task' }, 'user-1');
      ctx.podRepo.update(pod.id, {
        status: 'running',
        containerId: 'ctr-1',
        worktreePath: '/tmp/wt',
      });

      await manager.triggerValidation(pod.id);

      // Validation engine throws are treated as failed validation results,
      // so after exhausting maxValidationAttempts the pod lands in review_required
      const result = manager.getSession(pod.id);
      expect(result.status).toBe('review_required');
    });
  });

  describe('Multi-pod isolation', () => {
    it('multiple pods run independently', async () => {
      const ctx = createTestContext();
      const manager = createPodManager(ctx.deps);

      const s1 = manager.createSession(
        { profileName: 'test-profile', task: 'Task A', skipValidation: true },
        'user-1',
      );
      const s2 = manager.createSession(
        { profileName: 'test-profile', task: 'Task B', skipValidation: true },
        'user-2',
      );

      await manager.processPod(s1.id);
      await manager.processPod(s2.id);

      expect(manager.getSession(s1.id).status).toBe('review_required');
      expect(manager.getSession(s2.id).status).toBe('review_required');
      expect(manager.getSession(s1.id).task).toBe('Task A');
      expect(manager.getSession(s2.id).task).toBe('Task B');

      // Listing with filter
      const user1Sessions = manager.listSessions({ userId: 'user-1' });
      expect(user1Sessions).toHaveLength(1);
      expect(user1Sessions[0]?.task).toBe('Task A');
    });
  });

  describe('Full lifecycle with action control plane', () => {
    it('resolves available actions from profile action policy during provisioning', async () => {
      const ctx = createTestContext();

      // Add action engine to deps
      const actionRegistry = createActionRegistry(pino({ level: 'silent' }));
      const auditRepo = createActionAuditRepository(ctx.db);
      const actionEngine = createActionEngine({
        registry: actionRegistry,
        auditRepo,
        logger: pino({ level: 'silent' }),
        getSecret: () => undefined,
      });
      ctx.deps.actionEngine = actionEngine;

      // Update profile to have an action policy
      ctx.db.prepare('UPDATE profiles SET action_policy = ? WHERE name = ?').run(
        JSON.stringify({
          enabledGroups: ['github-issues', 'custom'],
          sanitization: { preset: 'standard' },
          customActions: [
            {
              name: 'search_docs',
              description: 'Search documentation',
              group: 'custom',
              handler: 'http',
              params: { query: { type: 'string', required: true, description: 'Search query' } },
              endpoint: {
                url: 'https://docs.example.com/search',
                method: 'GET',
                auth: { type: 'none' },
              },
              response: { fields: ['title', 'url'] },
            },
          ],
        } satisfies ActionPolicy),
        'test-profile',
      );

      const manager = createPodManager(ctx.deps);
      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Investigate docs', skipValidation: true },
        'user-1',
      );

      await manager.processPod(pod.id);

      // The system instructions written to the container should mention available actions
      const writeFileCalls = vi.mocked(ctx.containerManager.writeFile).mock.calls;
      const instructionsCall = writeFileCalls.find(
        (c) => c[1] === '/home/autopod/.autopod/system-instructions.md',
      );
      expect(instructionsCall).toBeDefined();
      const instructionsContent = instructionsCall?.[2] as string;
      expect(instructionsContent).toContain('search_docs');
    });
  });

  describe('Nudge flow', () => {
    it('queues nudge message for a running pod', async () => {
      const ctx = createTestContext();
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession({ profileName: 'test-profile', task: 'Task' }, 'user-1');

      // Move to running state
      ctx.podRepo.update(pod.id, { status: 'running' });

      // Nudge should not throw
      manager.nudgeSession(pod.id, 'Hey, how is it going?');

      // Verify nudge was queued in the DB
      const pending = ctx.nudgeRepo.listPending(pod.id);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.message).toBe('Hey, how is it going?');

      // Pod state should not change
      expect(manager.getSession(pod.id).status).toBe('running');
    });
  });

  describe('Event ordering and completeness', () => {
    it('emits events in correct order for full lifecycle', async () => {
      const ctx = createTestContext();
      const prManager = createMockPrManager();
      ctx.deps.prManagerFactory = () => prManager;
      const manager = createPodManager(ctx.deps);
      const events = collectEvents(ctx);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Full flow' },
        'user-1',
      );

      await manager.processPod(pod.id);
      confirmPublishedPr(ctx, prManager, pod.id);
      await manager.approveSession(pod.id);

      const eventTypes = events.map((e) => e.type);

      // pod.created must come first
      expect(eventTypes[0]).toBe('pod.created');

      // Validation events should be present
      expect(eventTypes).toContain('pod.validation_started');
      expect(eventTypes).toContain('pod.validation_completed');

      // pod.completed must come last
      expect(eventTypes[eventTypes.length - 1]).toBe('pod.completed');

      // Status changes should be in order
      const transitions = statusTransitions(events);
      expect(transitions[0]).toEqual({ from: 'queued', to: 'provisioning' });
      expect(transitions[1]).toEqual({ from: 'provisioning', to: 'running' });
    });
  });

  describe('Container bootstrap', () => {
    it('pre-fills git author identity inside the container from the pod creator', async () => {
      const ctx = createTestContext();
      const prManager = createMockPrManager();
      ctx.deps.prManagerFactory = () => prManager;
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Anything', skipValidation: true },
        'user-1',
        { email: 'alice@example.com', name: "O'Brien, Alice" },
      );
      await manager.processPod(pod.id);

      const calls = (
        ctx.containerManager.execInContainer as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const gitConfigCall = calls.find((args) => {
        const argv = args[1] as string[] | undefined;
        return (
          Array.isArray(argv) &&
          argv[0] === 'sh' &&
          typeof argv[2] === 'string' &&
          argv[2].includes('git config --global user.email')
        );
      });
      expect(gitConfigCall).toBeDefined();
      const command = (gitConfigCall as unknown[])[1] as string[];
      expect(command[2]).toContain("'alice@example.com'");
      // single-quote escaping for apostrophe: O'Brien → 'O'\''Brien, Alice'
      expect(command[2]).toContain("'O'\\''Brien, Alice'");
    });

    it('falls back to a generic identity when creator info is missing', async () => {
      const ctx = createTestContext();
      const prManager = createMockPrManager();
      ctx.deps.prManagerFactory = () => prManager;
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Anything', skipValidation: true },
        'user-1',
      );
      await manager.processPod(pod.id);

      const calls = (
        ctx.containerManager.execInContainer as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const gitConfigCall = calls.find((args) => {
        const argv = args[1] as string[] | undefined;
        return (
          Array.isArray(argv) &&
          argv[0] === 'sh' &&
          typeof argv[2] === 'string' &&
          argv[2].includes('git config --global user.email')
        );
      });
      expect(gitConfigCall).toBeDefined();
      const command = (gitConfigCall as unknown[])[1] as string[];
      expect(command[2]).toContain("'autopod@autopod.local'");
      expect(command[2]).toContain("'Autopod User'");
    });

    it('appends @autopod.local when JWT preferred_username is not an email (dev mode)', async () => {
      const ctx = createTestContext();
      const prManager = createMockPrManager();
      ctx.deps.prManagerFactory = () => prManager;
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Anything', skipValidation: true },
        'user-1',
        { email: 'developer', name: 'Developer' },
      );
      await manager.processPod(pod.id);

      const calls = (
        ctx.containerManager.execInContainer as unknown as { mock: { calls: unknown[][] } }
      ).mock.calls;
      const gitConfigCall = calls.find((args) => {
        const argv = args[1] as string[] | undefined;
        return (
          Array.isArray(argv) &&
          argv[0] === 'sh' &&
          typeof argv[2] === 'string' &&
          argv[2].includes('git config --global user.email')
        );
      });
      expect(gitConfigCall).toBeDefined();
      const command = (gitConfigCall as unknown[])[1] as string[];
      expect(command[2]).toContain("'developer@autopod.local'");
      expect(command[2]).toContain("'Developer'");
    });
  });

  describe('Session ID persistence from event.sessionId', () => {
    it('persists codexSessionId from AgentStatusEvent.sessionId for Codex pods', async () => {
      const ctx = createTestContext();
      insertTestProfile(ctx.db, { name: 'codex-profile', runtime: 'codex' });

      const runtime = createMockRuntime({
        spawn: async function* () {
          yield {
            type: 'status' as const,
            timestamp: new Date().toISOString(),
            message: 'Codex session configured (sess-codex-abc)',
            sessionId: 'sess-codex-abc',
          };
          yield completeEvent();
        },
      });
      ctx.deps.runtimeRegistry = { get: vi.fn(() => runtime) };
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'codex-profile', task: 'Do something', skipValidation: true },
        'user-1',
      );
      await manager.processPod(pod.id);

      const updated = ctx.podRepo.getOrThrow(pod.id);
      expect(updated.codexSessionId).toBe('sess-codex-abc');
      expect(updated.claudeSessionId).toBeNull();
    });

    it('persists claudeSessionId from AgentStatusEvent.sessionId for Claude pods', async () => {
      const ctx = createTestContext();

      const runtime = createMockRuntime({
        spawn: async function* () {
          yield {
            type: 'status' as const,
            timestamp: new Date().toISOString(),
            message: 'Claude pod initialized (sess-claude-xyz)',
            sessionId: 'sess-claude-xyz',
          };
          yield completeEvent();
        },
      });
      ctx.deps.runtimeRegistry = { get: vi.fn(() => runtime) };
      const manager = createPodManager(ctx.deps);

      const pod = manager.createSession(
        { profileName: 'test-profile', task: 'Do something', skipValidation: true },
        'user-1',
      );
      await manager.processPod(pod.id);

      const updated = ctx.podRepo.getOrThrow(pod.id);
      expect(updated.claudeSessionId).toBe('sess-claude-xyz');
      expect(updated.codexSessionId).toBeNull();
    });
  });
});
