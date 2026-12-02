import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { JwtPayload } from '@autopod/shared';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryDisposition } from '../../pods/delivery-disposition.js';
import { createPodRepository } from '../../pods/pod-repository.js';
import type { RecoverableWork } from '../../pods/recoverable-work.js';
import { createProfileStore } from '../../profiles/profile-store.js';
import {
  createMigratedTestDb,
  createTestDb,
  insertTestProfile,
} from '../../test-utils/mock-helpers.js';
import { errorHandler } from '../error-handler.js';
import { deliveryDispositionRoutes } from './delivery-disposition.js';
import { recoverableWorkRoutes } from './recoverable-work.js';

const owner: JwtPayload = {
  oid: 'fixture-owner',
  preferred_username: 'owner',
  name: 'Owner',
  roles: ['operator'],
  operatorPrincipal: 'delegated-user',
  aud: 'fixture-audience',
  iss: 'fixture-tenant',
  exp: 0,
  iat: 0,
};
const disposables: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of disposables.splice(0).reverse()) await close();
});
const id = 'failed-empty-source';
const getUrl = `/pods/${id}/delivery-disposition`;
const postUrl = `/pods/${id}/task-delivery-observations`;
const recoveryUrl = `/pods/${id}/recoverable-work`;

function fixture(legacy = false) {
  const db = legacy ? createMigratedTestDb(293) : createTestDb();
  disposables.push(() => db.close());
  insertTestProfile(db);
  const pods = createPodRepository(db);
  const profile = {
    ...createProfileStore(db).get('test-profile'),
    repoUrl: 'https://github.com/org/repo',
    prProvider: 'github' as const,
  };
  pods.insert({
    id,
    profileName: profile.name,
    task: 'Original failed task',
    status: 'failed',
    runtime: 'codex',
    model: 'fixture-model',
    executionTarget: 'sandbox',
    branch: 'original',
    baseBranch: 'main',
    userId: owner.oid,
    maxValidationAttempts: 1,
    skipValidation: false,
    outputMode: 'pr',
  });
  if (!legacy) pods.update(id, { profileSnapshot: profile });
  if (legacy) {
    pods.update(id, { status: 'complete' });
    // Exercise a pre-hold row read by the current repository, after all upgrades.
    const migrations = new URL('../../db/migrations/', import.meta.url);
    for (const file of readdirSync(migrations)
      .filter((f) => f.endsWith('.sql') && Number.parseInt(f, 10) > 293)
      .sort())
      db.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  let actor: JwtPayload | undefined = owner;
  const app = Fastify({ logger: false });
  disposables.push(() => app.close());
  app.setErrorHandler(errorHandler);
  app.addHook('onRequest', async (request) => {
    if (actor) request.user = actor;
  });
  const service = createDeliveryDisposition(db, pods);
  deliveryDispositionRoutes(app, service);
  const discover = vi.fn(async () => ({ podId: id, generation: 1, candidates: [] }));
  const inspectDelivery = vi.fn(service.read);
  recoverableWorkRoutes(app, { discover } as unknown as RecoverableWork, { read: inspectDelivery });
  return {
    db,
    pods,
    app,
    discover,
    inspectDelivery,
    actor: (next?: JwtPayload) => {
      actor = next;
    },
  };
}

describe('delivery disposition and reported task attribution', () => {
  it('retains failed execution, pending unsupported sandbox disposal, and untouched delivery/approval/dependency state', async () => {
    const { app, db, pods } = fixture();
    const original = pods.getOrThrow(id);
    pods.operatorDisposals!.accept(
      id,
      {
        requestKey: 'accepted-only',
        intent: 'kill',
        expectedGeneration: original.lifecycleGeneration,
      },
      { type: 'human', userId: owner.oid },
    );
    const executionBefore = pods.getOrThrow(id);
    const before = await app.inject({ method: 'GET', url: getUrl });
    expect(before.statusCode).toBe(200);
    expect(before.headers['cache-control']).toBe('no-store');
    const payload = {
      requestKey: randomUUID(),
      expectedGeneration: original.lifecycleGeneration,
      expectedBinding: before.json().associationBinding,
      prUrl: 'https://github.com/org/repo/pull/782',
      relation: 'independent_reimplementation',
      reason: 'Reviewed separately; the original checkout produced no diff.',
    };
    const record = () => app.inject({ method: 'POST', url: postUrl, payload });
    const response = await record();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      kind: 'reported',
      scope: 'task_only',
      relation: 'independent_reimplementation',
      actor: { type: 'human', userId: owner.oid },
      baseBranch: 'main',
    });
    expect(response.json()).not.toHaveProperty('mergedHeadSha');
    expect((await record()).json()).toEqual(response.json());
    expect(
      (
        await app.inject({
          method: 'POST',
          url: postUrl,
          payload: { ...payload, reason: 'Different content' },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: postUrl,
          payload: { ...payload, expectedGeneration: original.lifecycleGeneration + 1 },
        })
      ).statusCode,
    ).toBe(409);
    for (const prUrl of [
      'https://github.com/org/other/pull/782',
      'https://user:token@github.com/org/repo/pull/782',
      'https://example.test/redirect',
    ])
      expect(
        (
          await app.inject({
            method: 'POST',
            url: postUrl,
            payload: { ...payload, requestKey: randomUUID(), prUrl },
          })
        ).statusCode,
      ).toBe(409);
    expect(
      (await app.inject({ method: 'POST', url: postUrl, payload: { ...payload, merged: true } }))
        .statusCode,
    ).toBe(400);
    const another = await app.inject({
      method: 'POST',
      url: postUrl,
      payload: {
        ...payload,
        requestKey: randomUUID(),
        prUrl: 'https://github.com/org/repo/pull/783',
        reason: 'A separate independently reported link, not verification.',
      },
    });
    expect(another.statusCode).toBe(200);
    const projected = (await app.inject({ method: 'GET', url: getUrl })).json();
    expect(projected.execution).toEqual({ status: 'failed', validation: null });
    expect(projected.delivery).toEqual([response.json(), another.json()]);
    expect(projected.custody).toMatchObject({
      disposition: 'cleanup_pending',
      costs: 'may_continue',
      records: [{ origin: 'operator_disposal', blocker: 'sandbox_unsupported', resources: [] }],
    });
    expect(pods.getOrThrow(id)).toEqual(executionBefore);
    for (const table of [
      'merge_intents',
      'external_delivery_observations',
      'delivery_cleanup_holds',
    ])
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM reported_task_deliveries').get()).toEqual({
      n: 2,
    });
    expect(() => db.prepare('DELETE FROM reported_task_deliveries').run()).toThrow('append-only');
  });

  it('requires the exact delegated human owner, and discovery projects only after authorization', async () => {
    const { app, pods, actor, discover, inspectDelivery } = fixture();
    const generation = pods.getOrThrow(id).lifecycleGeneration;
    for (const principal of [
      undefined,
      { ...owner, operatorPrincipal: undefined, roles: ['admin'] as const },
      { ...owner, oid: 'wrong-owner' },
      { ...owner, roles: ['viewer'] as const },
    ]) {
      actor(principal as JwtPayload | undefined);
      expect((await app.inject({ method: 'GET', url: getUrl })).statusCode).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: postUrl,
            payload: {
              requestKey: randomUUID(),
              expectedGeneration: generation,
              expectedBinding: 'a'.repeat(64),
              prUrl: 'https://github.com/org/repo/pull/1',
              reason: 'Test',
              relation: 'independent_reimplementation',
            },
          })
        ).statusCode,
      ).toBe(403);
    }
    actor(undefined);
    expect((await app.inject({ method: 'GET', url: recoveryUrl })).statusCode).toBe(403);
    expect(discover).not.toHaveBeenCalled();
    expect(inspectDelivery).not.toHaveBeenCalled();
    actor(owner);
    discover.mockResolvedValue({ podId: id, generation, candidates: [] });
    expect(
      (await app.inject({ method: 'GET', url: recoveryUrl })).json().deliveryDisposition,
    ).toMatchObject({ contract: 'delivery-disposition-v1', generation });
    discover.mockResolvedValueOnce({ podId: id, generation: generation + 1, candidates: [] });
    expect((await app.inject({ method: 'GET', url: recoveryUrl })).json()).not.toHaveProperty(
      'deliveryDisposition',
    );
    inspectDelivery.mockImplementationOnce(() => {
      throw new Error('unavailable');
    });
    expect((await app.inject({ method: 'GET', url: recoveryUrl })).json()).toEqual({
      podId: id,
      generation,
      candidates: [],
    });
  });

  it('leaves legacy completed rows unknown after migration; no receipt or authority inferred', async () => {
    const { app, db } = fixture(true);
    const result = await app.inject({ method: 'GET', url: getUrl });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      execution: { status: 'complete' },
      delivery: [],
      custody: { disposition: 'unknown', costs: 'unknown', records: [] },
      associationBinding: null,
    });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});
