import { readFileSync } from 'node:fs';
import type { EscalationRequest } from '@autopod/shared';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { PodManager } from '../../pods/pod-manager.js';
import { createPodManager } from '../../pods/pod-manager.js';
import { createPodRepository } from '../../pods/pod-repository.js';
import {
  createTestContext,
  createTestDb,
  insertTestProfile,
} from '../../test-utils/mock-helpers.js';
import { podRoutes } from './pods.js';

const timestamp = '2026-10-15T12:00:00.000Z';
const question = 'Which implementation should be preserved?';
const decision: EscalationRequest = {
  id: 'decision-contract-question',
  podId: 'decision-contract-pod',
  type: 'ask_human',
  timestamp,
  payload: { question, options: ['First', 'Second'] },
  response: null,
};

describe('decision response contract', () => {
  it('only accepts an explicit owner hold on the current ordinary question and contract', async () => {
    const ctx = createTestContext();
    const manager = createPodManager(ctx.deps);
    const app = Fastify({ logger: false });
    // Synthetic principal fixtures at the authenticated boundary; no external auth.
    app.addHook('preHandler', async (request) => {
      request.user = {
        oid: request.headers['x-fixture-user'] === 'other' ? 'other' : 'owner',
        operatorPrincipal:
          request.headers['x-fixture-auth'] === 'delegated' ? 'delegated-user' : 'local-dev',
        preferred_username: 'owner@example.test',
        name: 'Owner',
        roles: [],
        aud: 'test',
        iss: 'fixture',
        exp: 0,
        iat: 0,
      };
    });
    podRoutes(app, manager, undefined, undefined, ctx.podRepo);
    try {
      const pod = manager.createSession(
        {
          profileName: 'test-profile',
          task: 'Preserve the docs only',
          contract: {
            contractVersion: 1,
            title: 'Hold fixture',
            dependsOn: [],
            scenarios: [],
            humanReview: [],
            requiredFacts: ['overnight-api', 'docs'].map((id) => ({
              id,
              proves: [],
              kind: 'unit-test',
              artifact: { path: 'report.md', change: 'touch' },
              command: 'exit 1',
            })),
          },
        },
        'owner',
      );
      const question = { ...decision, podId: pod.id };
      ctx.podRepo.update(pod.id, { status: 'awaiting_input', pendingEscalation: question });
      const auth = { 'x-fixture-auth': 'delegated' };
      const path = `/pods/${pod.id}`;
      const detail = await app.inject({ method: 'GET', url: path, headers: auth });
      expect(detail.statusCode).toBe(200);
      const { availableFactIds, ...offer } = detail.json().implementationHoldOffer;
      expect(availableFactIds).toEqual(['overnight-api', 'docs']);
      const input = {
        ...offer,
        message: '  Keep only the docs  ',
        confirmed: true,
        factIds: ['overnight-api'],
      };
      const submit = (body = input, headers: Record<string, string> = auth) =>
        app.inject({
          method: 'POST',
          url: `${path}/implementation-hold-v1`,
          headers,
          payload: body,
        });
      for (const [body, headers] of [
        [input, {}],
        [input, { ...auth, 'x-fixture-user': 'other' }],
        [{ ...input, confirmed: false }, auth],
        [{ ...input, decisionId: 'stale' }, auth],
        [{ ...input, generation: offer.generation + 1 }, auth],
        [{ ...input, contractDigest: 'a'.repeat(64) }, auth],
        [{ ...input, factIds: ['foreign-check'] }, auth],
      ] as const)
        expect((await submit(body, headers)).statusCode).toBeGreaterThanOrEqual(400);
      ctx.podRepo.update(pod.id, {
        pendingEscalation: { ...question, type: 'request_credential' },
      });
      expect((await submit()).statusCode).toBe(409);
      ctx.podRepo.update(pod.id, { pendingEscalation: question });
      expect(ctx.nudgeRepo.hasPending(pod.id)).toBe(false);
      expect(ctx.podRepo.completionJournal!.hasImplementationHold(pod.id)).toBe(false);
      const accepted = await submit();
      expect(accepted.statusCode, accepted.body).toBe(200);
      const receipt = accepted.json();
      expect(receipt).toMatchObject({
        ...offer,
        factIds: ['overnight-api'],
        actor: { type: 'human', userId: 'owner' },
      });
      expect(ctx.nudgeRepo.listPending(pod.id)[0]?.message).toBe(input.message);
      expect((await submit()).json()).toEqual(receipt);
      expect((await submit({ ...input, factIds: ['docs'] })).statusCode).toBe(409);
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `${path}/implementation-hold-v1/${decision.id}`,
            headers: auth,
          })
        ).json(),
      ).toEqual(receipt);
      expect(ctx.nudgeRepo.listPending(pod.id)).toHaveLength(1);
      expect(
        (await app.inject({ method: 'GET', url: `${path}/rerun-template`, headers: auth }))
          .statusCode,
      ).toBe(409);
      expect(ctx.runtime.resume).not.toHaveBeenCalled();
    } finally {
      await app.close();
      ctx.db.close();
    }
  });
  it('preserves the existing pending decision through detail and both list routes', async () => {
    const db = createTestDb();
    const app = Fastify({ logger: false });
    try {
      insertTestProfile(db);
      const repo = createPodRepository(db);
      repo.insert({
        id: decision.podId,
        profileName: 'test-profile',
        task: 'Preserve the selected implementation',
        status: 'awaiting_input',
        model: 'gpt-5',
        runtime: 'codex',
        executionTarget: 'local',
        branch: 'contract-fixture',
        userId: 'fixture-operator',
        maxValidationAttempts: 3,
        skipValidation: false,
        outputMode: 'pr',
      });
      const raw = JSON.stringify(decision);
      db.prepare(
        'UPDATE pods SET pending_escalation = ?, created_at = ?, updated_at = ? WHERE id = ?',
      ).run(raw, timestamp, timestamp, decision.podId);
      db.prepare(`INSERT INTO pod_finalizations
        (pod_id, generation, cycle, phase, agent_settled_at, pending_decision_id, updated_at)
        VALUES (?, 1, 1, 'awaiting_human', ?, ?, ?)`).run(
        decision.podId,
        timestamp,
        decision.id,
        timestamp,
      );
      const manager = {
        getSession: (id: string) => repo.getOrThrow(id),
        listSessions: () => repo.list(),
        getSessionStats: () => ({}),
      } as unknown as PodManager;
      podRoutes(app, manager, undefined, undefined, repo);
      await app.ready();
      const detail = await app.inject({ method: 'GET', url: `/pods/${decision.podId}` });
      const list = await app.inject({ method: 'GET', url: '/pods' });
      const compact = await app.inject({ method: 'GET', url: '/pods?compact=true' });
      for (const response of [detail, list, compact]) expect(response.statusCode).toBe(200);
      const full = detail.json();
      const listed = list.json()[0];
      const summary = compact.json()[0];
      // This committed subset was captured once from these actual route responses.
      // Compare every selected field, including complete nested objects/arrays.
      const contract = JSON.parse(
        readFileSync(
          new URL('../../../../shared/src/fixtures/pod-decision-responses.json', import.meta.url),
          'utf8',
        ),
      );
      for (const [actual, expected] of [
        [full, contract.detail],
        [summary, contract.compact],
      ]) {
        expect(Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]]))).toEqual(
          expected,
        );
      }
      expect.soft(full.pendingEscalation).toEqual(decision);
      expect.soft(listed.pendingEscalation).toEqual(decision);
      expect.soft(summary.pendingEscalationSummary).toBe(question);
      for (const pod of [full, listed, summary]) {
        expect
          .soft(pod.questionActivity)
          .toEqual({ decisionId: decision.id, agentSettledAt: timestamp });
        expect.soft(pod.finalization.pendingDecisionId).toBe(decision.id);
        expect
          .soft(pod.recordDiagnostics ?? [])
          .not.toContainEqual({ field: 'pending_escalation', code: 'invalid_shape' });
      }
      const stored = () =>
        db.prepare('SELECT pending_escalation AS raw FROM pods WHERE id = ?').get(decision.podId);
      expect(stored()).toEqual({ raw });
      repo.insert({
        id: 'healthy-neighbor',
        profileName: 'test-profile',
        task: 'Unaffected neighbor',
        status: 'running',
        model: 'gpt-5',
        runtime: 'codex',
        executionTarget: 'local',
        branch: 'neighbor',
        userId: 'fixture-operator',
        maxValidationAttempts: 3,
        skipValidation: false,
        outputMode: 'pr',
      });
      const cases = [
        { raw: null, text: null },
        { raw: 'null', text: null },
        { raw: JSON.stringify({ question: 'Legacy' }), text: 'Legacy' },
        {
          raw: JSON.stringify({ ...decision, payload: { question: 'x'.repeat(600) }, extra: true }),
          text: 'x'.repeat(500),
        },
        {
          raw: JSON.stringify({ ...decision, payload: { question: null } }),
          text: null,
          code: 'invalid_shape',
        },
        {
          raw: JSON.stringify({ ...decision, payload: [], question: 'Unsafe fallback' }),
          text: null,
          code: 'invalid_shape',
        },
        { raw: '{broken', text: null, code: 'invalid_json' },
        {
          raw: JSON.stringify({ ...decision, payload: { question: 'x'.repeat(65_536) } }),
          text: null,
          code: 'size_limit',
        },
      ];
      for (const item of cases) {
        db.prepare('UPDATE pods SET pending_escalation = ? WHERE id = ?').run(
          item.raw,
          decision.podId,
        );
        for (const compactMode of [false, true]) {
          const response = await app.inject({ method: 'GET', url: `/pods?compact=${compactMode}` });
          expect(response.statusCode).toBe(200);
          const pods = response.json();
          const changed = pods.find((pod: { id: string }) => pod.id === decision.podId);
          const neighbor = pods.find((pod: { id: string }) => pod.id === 'healthy-neighbor');
          expect(neighbor.status).toBe('running');
          expect(neighbor.recordDiagnostics).toEqual([]);
          const code = item.code === 'size_limit' && !compactMode ? undefined : item.code;
          expect(changed.recordDiagnostics).toEqual(
            code ? [{ field: 'pending_escalation', code }] : [],
          );
          if (compactMode) {
            expect(changed.pendingEscalationSummary).toBe(item.text);
            expect(changed).not.toHaveProperty('pendingEscalation');
          } else {
            expect(changed.pendingEscalation).toEqual(
              code || item.raw === null ? null : JSON.parse(item.raw),
            );
          }
          expect(stored()).toEqual({ raw: item.raw });
        }
      }
    } finally {
      await app.close();
      db.close();
    }
  });
});
