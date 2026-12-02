import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEscalationMcpServer, PendingRequests } from '@autopod/escalation-mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { openTestDiskDatabase } from '../test-utils/disk-database.js';
import {
  completeEvent,
  createMockRuntime,
  createTestContext,
  statusEvent,
} from '../test-utils/mock-helpers.js';
import { createCompletionJournal } from './completion-journal.js';
import { holdOffer } from './implementation-hold.js';
import { createNudgeRepository } from './nudge-repository.js';
import { createSessionBridge } from './pod-bridge-impl.js';
import { createPodManager } from './pod-manager.js';

it.each(
  (['ask_human', 'report_blocker', 'implementation_hold'] as const).flatMap((kind) =>
    (['dropped', 'received', 'storage-failure'] as const).map((mode) => ({ kind, mode })),
  ),
)('retains the actual attached $kind reply with $mode delivery', async ({ kind, mode }) => {
  const tool = kind === 'report_blocker' ? kind : 'ask_human';
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let observe!: () => void;
  let observedAt = '';
  const observation = new Promise<void>((resolve) => {
    observe = resolve;
  });
  const runtime = createMockRuntime({
    spawn: vi.fn(async function* () {
      yield statusEvent('Waiting for operator');
      await observation;
      if (observedAt)
        yield { type: 'tool_use', tool: 'read_file', input: {}, timestamp: observedAt } as const;
      await gate;
      yield completeEvent('Worker settled');
    }),
  });
  const ctx = createTestContext({ runtime });
  const waiters = new Map<string, PendingRequests>();
  ctx.deps.pendingRequestsByPod = waiters;
  ctx.deps.githubAuth = {
    resolveCredential: vi.fn().mockResolvedValue({ token: 'fixture-only-credential' }),
  } as unknown as NonNullable<typeof ctx.deps.githubAuth>;
  const manager = createPodManager(ctx.deps);
  const pod = manager.createSession(
    {
      profileName: 'test-profile',
      task: 'Preserve attached replies',
      contract: {
        contractVersion: 1,
        title: 'Hold fixture',
        dependsOn: [],
        scenarios: [],
        humanReview: [],
        requiredFacts: [
          {
            id: 'api',
            proves: [],
            kind: 'unit-test',
            artifact: { path: 'test.js', change: 'touch' },
            command: 'node test.js',
          },
        ],
      },
    },
    'operator',
  );
  const pending = new PendingRequests();
  waiters.set(pod.id, pending);
  const bridge = createSessionBridge({
    ...ctx.deps,
    podManager: manager,
    pendingRequestsByPod: waiters,
  });
  const { server } = createEscalationMcpServer({
    podId: pod.id,
    bridge,
    pendingRequests: pending,
  });
  // A pre-upgrade attached waiter still exists after source rollout. New calls
  // cannot request this legacy blocking behavior; this fixture represents the
  // already-stored report and its original transport, not a production backdoor.
  if (tool === 'report_blocker')
    server.tool('legacy_report_blocker', 'Stored legacy blocker waiter fixture', {}, async () => {
      const id = 'legacy-attached-report';
      bridge.createEscalation({
        id,
        podId: pod.id,
        type: 'report_blocker',
        timestamp: new Date().toISOString(),
        payload: { description: 'Legacy source decision', attempted: [], needs: 'Direction' },
        response: null,
      });
      const response = await pending.waitForResponse(id, 60_000);
      const guidance = bridge.readOperatorGuidance(pod.id);
      return {
        content: [
          { type: 'text' as const, text: response },
          ...(guidance
            ? [
                {
                  type: 'text' as const,
                  text: JSON.stringify({
                    deliveryId: guidance.deliveryId,
                    completedTool: tool,
                    instruction:
                      'Do not repeat an already completed action; acknowledge saved guidance.',
                  }),
                },
              ]
            : []),
        ],
      };
    });
  const client = new Client({ name: 'attached-reply-fixture', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const process = manager.processPod(pod.id);
  try {
    await vi.waitFor(() => expect(manager.getSession(pod.id).status).toBe('running'));
    const original = serverTransport.send.bind(serverTransport);
    let dropped = false;
    vi.spyOn(serverTransport, 'send').mockImplementation(async (message) => {
      if ('result' in message && !dropped && mode === 'dropped') {
        dropped = true;
        return;
      }
      await original(message);
    });
    const reply = client
      .callTool(
        {
          name: tool === 'report_blocker' ? 'legacy_report_blocker' : tool,
          arguments:
            tool === 'ask_human'
              ? {
                  question: 'Keep the existing source?',
                  recommendation: 'Keep it to preserve completed work',
                  options: [
                    'Keep existing source and continue scope',
                    'Rework source to change scope',
                  ],
                }
              : {},
        },
        undefined,
        { timeout: 1000 },
      )
      .then(
        (result) => result,
        () => 'lost' as const,
      );
    await vi.waitFor(() => expect(manager.getSession(pod.id).status).toBe('awaiting_input'));
    const decisionId = manager.getSession(pod.id).pendingEscalation?.id;
    if (!decisionId) throw new Error('Missing actual decision');
    if (kind === 'implementation_hold' && mode === 'received') {
      const at = Date.parse(manager.getSession(pod.id).pendingEscalation!.timestamp);
      observedAt = new Date(Math.max(at + 1, Date.now())).toISOString();
      expect(manager.getSession(pod.id).questionActivity).toEqual({ decisionId });
    }
    observe();
    if (observedAt)
      await vi.waitFor(() =>
        expect(manager.getSession(pod.id).questionActivity).toEqual({
          decisionId,
          workerActivityAt: observedAt,
        }),
      );
    expect(pending.hasPending(decisionId)).toBe(true);
    expect(pending.isDetached(decisionId)).toBe(false);
    const actor =
      kind === 'implementation_hold'
        ? { type: 'human' as const, userId: 'operator' }
        : { type: 'human' as const, id: 'fixture-operator' };
    const offer = holdOffer(manager.getSession(pod.id));
    const implementationHold =
      kind === 'implementation_hold' && offer
        ? {
            version: offer.version,
            decisionId,
            generation: offer.generation,
            contractDigest: offer.contractDigest,
            factIds: ['api'],
          }
        : undefined;
    const send = () =>
      manager.sendMessage(pod.id, 'Keep existing source', actor, { implementationHold });
    if (mode === 'storage-failure') {
      ctx.db.exec(
        "CREATE TRIGGER fixture_reply_fault BEFORE INSERT ON nudge_messages BEGIN SELECT RAISE(ABORT, 'fixture reply storage failed'); END",
      );
      await expect(send()).rejects.toThrow('fixture reply storage failed');
      expect(manager.getSession(pod.id).status).toBe('awaiting_input');
      expect(manager.getSession(pod.id).pendingEscalation?.id).toBe(decisionId);
      expect(ctx.escalationRepo.getOrThrow(decisionId).response).toBeNull();
      expect(
        ctx.db
          .prepare('SELECT COUNT(*) AS count FROM completion_decisions WHERE pod_id=?')
          .get(pod.id),
      ).toEqual({ count: 0 });
      expect(pending.hasPending(decisionId)).toBe(true);
      expect(ctx.nudgeRepo.hasPending(pod.id)).toBe(false);
      ctx.db.exec('DROP TRIGGER fixture_reply_fault');
    }
    await send();
    if (implementationHold) {
      const first = ctx.nudgeRepo.readPending(pod.id);
      await send();
      expect(ctx.nudgeRepo.readPending(pod.id)).toEqual(first);
      await expect(
        manager.sendMessage(pod.id, 'Changed answer', actor, { implementationHold }),
      ).rejects.toMatchObject({ code: 'HOLD_TARGET_CHANGED' });
    }
    const delivered = await reply;
    expect(delivered === 'lost').toBe(mode === 'dropped');
    expect(dropped).toBe(mode === 'dropped');
    expect(ctx.nudgeRepo.hasPending(pod.id)).toBe(true);
    expect(
      ctx.nudgeRepo
        .listPending(pod.id)
        .map((row) => row.message)
        .join('\n'),
    ).toContain('Keep existing source');
    expect(
      ctx.nudgeRepo
        .listPending(pod.id)
        .map((row) => row.message)
        .join('\n'),
    ).not.toContain('fixture-only-credential');
    expect(ctx.escalationRepo.getOrThrow(decisionId).response?.actor).toEqual(actor);
    const recorded = ctx.escalationRepo.getOrThrow(decisionId).response;
    if (!recorded) throw new Error('Missing durable response');
    bridge.resolveEscalation(decisionId, {
      ...recorded,
      actor: undefined,
      respondedAt: '2099-01-01T00:00:00Z',
    });
    expect(ctx.escalationRepo.getOrThrow(decisionId).response).toEqual(recorded);
    expect(() =>
      bridge.resolveEscalation(decisionId, { ...recorded, response: 'Different answer' }),
    ).toThrow('different recorded response');
    expect(ctx.escalationRepo.getOrThrow(decisionId).response).toEqual(recorded);
    if (mode === 'dropped') {
      const dir = mkdtempSync(join(tmpdir(), 'attached-reply-reopen-'));
      const file = join(dir, 'state.db');
      writeFileSync(file, ctx.db.serialize());
      const reopened = openTestDiskDatabase(file);
      try {
        const saved = createNudgeRepository(reopened).readPending(pod.id);
        expect(saved?.messages).toEqual(
          ctx.nudgeRepo.listPending(pod.id).map((row) => row.message),
        );
        expect(saved?.deliveryId).toBe(ctx.nudgeRepo.readPending(pod.id)?.deliveryId);
        const decision = reopened
          .prepare(
            'SELECT response,actor FROM completion_decisions WHERE pod_id=? AND decision_id=?',
          )
          .get(pod.id, decisionId);
        expect(decision).toEqual({
          response: 'Keep existing source',
          actor: JSON.stringify(actor),
        });
        const journal = createCompletionJournal(reopened);
        expect(journal.hasImplementationHold(pod.id)).toBe(Boolean(implementationHold));
        if (implementationHold)
          expect(journal.implementationHolds(pod.id)?.[0]).toMatchObject({
            ...implementationHold,
            actor,
          });
        expect(reopened.pragma('integrity_check', { simple: true })).toBe('ok');
        expect(reopened.pragma('foreign_key_check')).toEqual([]);
      } finally {
        reopened.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (mode !== 'dropped') {
      if (delivered === 'lost' || !Array.isArray(delivered.content))
        throw new Error('Missing successful tool content');
      const text = delivered.content[1]?.text;
      if (typeof text !== 'string') throw new Error('Missing appended guidance receipt');
      const receipt = JSON.parse(text);
      expect(receipt.completedTool).toBe(tool);
      expect(receipt.instruction).toContain('Do not repeat an already completed action');
      expect(receipt.interrupted).toBeUndefined();
      const check = await client.callTool({ name: 'check_messages', arguments: {} });
      if (!Array.isArray(check.content) || typeof check.content[0]?.text !== 'string')
        throw new Error('Missing replay');
      expect(JSON.parse(check.content[0].text).deliveryId).toBe(receipt.deliveryId);
      await client.callTool({
        name: 'acknowledge_messages',
        arguments: { deliveryId: receipt.deliveryId },
      });
      expect(ctx.nudgeRepo.hasPending(pod.id)).toBe(false);
    }
    release();
    await process;
    expect(manager.getSession(pod.id).status).toBe(
      mode === 'dropped' || implementationHold ? 'failed' : 'validated',
    );
    if (implementationHold && mode !== 'dropped')
      expect(manager.getSession(pod.id).failureReason).toContain(
        'Held required checks have no passing result',
      );
    if (mode === 'dropped') {
      expect(manager.getSession(pod.id).failureReason).toContain('human guidance');
      expect(ctx.validationEngine.validate).not.toHaveBeenCalled();
    } else expect(ctx.validationEngine.validate).toHaveBeenCalledOnce();
    expect(ctx.containerManager.kill).not.toHaveBeenCalled();
    expect(ctx.worktreeManager.cleanup).not.toHaveBeenCalled();
  } finally {
    pending.cancelAll();
    observe();
    release();
    await process;
    await client.close();
    await server.close();
    ctx.db.close();
  }
});
