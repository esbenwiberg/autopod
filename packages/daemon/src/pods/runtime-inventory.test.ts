import { readFileSync } from 'node:fs';
import { AuthError, type RuntimeInventoryReportV1 } from '@autopod/shared';
import Fastify from 'fastify';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorHandler } from '../api/error-handler.js';
import { authPlugin } from '../api/plugins/auth.js';
import { runtimeInventoryRoutes } from '../api/routes/runtime-inventory.js';
import { AzureSandboxApiClient } from '../containers/azure-sandbox-api-client.js';
import { SandboxContainerManager } from '../containers/sandbox-container-manager.js';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { createRuntimeInventory } from './runtime-inventory.js';
import { readRuntimeClaims } from './runtime-inventory-ledger.js';

const current = '10000000-0000-0000-0000-000000000001';
const unexpected = '10000000-0000-0000-0000-000000000002';
const archived = '10000000-0000-0000-0000-000000000003';
const generic = '10000000-0000-0000-0000-000000000004';
const wrongOwner = '10000000-0000-0000-0000-000000000005';
const unavailable = '10000000-0000-0000-0000-000000000006';
const otherScope = '10000000-0000-0000-0000-000000000007';
const foreign = '10000000-0000-0000-0000-000000000008';
const time = Date.parse('2026-01-01T00:00:00.000Z');
const descriptor = (id: string, state: string, podId?: string, managedBy = 'autopod') => ({
  id,
  state,
  labels: { managedBy, podId, privateLabel: 'synthetic-provider-secret' },
});
function fixture(name: string) {
  return JSON.parse(
    readFileSync(
      new URL(
        `../../../../docs/fixtures/runtime-inventory/${name}.synthetic.json`,
        import.meta.url,
      ),
      'utf8',
    ),
  );
}

describe('GET /runtime-inventory', () => {
  let db: ReturnType<typeof createTestDb>;
  let app: ReturnType<typeof Fastify>;
  let scope: string;
  let replies: Map<string, () => Response>;
  let clock: number;
  let fetch: ReturnType<typeof vi.fn>;
  let compute: ReturnType<typeof vi.fn>;
  let inventory: ReturnType<typeof createRuntimeInventory>;

  function respond(id: string, body: unknown, status = 200) {
    replies.set(id, () => Response.json(body, { status }));
  }
  function claim(id: string, podId: string, namespace = scope) {
    db.prepare('INSERT INTO sandbox_compute_cost VALUES (?, ?, ?, ?, 0)').run(
      JSON.stringify([namespace, id]),
      id,
      podId,
      '{}',
    );
  }
  function pod(id: string, sandbox: string, table: 'pods' | 'task_history_pods' = 'pods') {
    db.prepare(`INSERT INTO ${table}
      (id,profile_name,task,status,model,branch,user_id,execution_target,container_id)
      VALUES (?, 'fixture','synthetic-private-task','running','model','branch','user','sandbox',?)`).run(
      id,
      sandbox,
    );
  }
  function request(token = 'operator', url = '/runtime-inventory') {
    return app.inject({ url, headers: { authorization: `Bearer ${token}` } });
  }
  async function report() {
    const response = await request();
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).not.toContain('synthetic-private-task');
    expect(response.body).not.toContain('synthetic-provider-secret');
    expect(response.body).not.toContain('fixture-group');
    return response.json<RuntimeInventoryReportV1>();
  }

  beforeEach(() => {
    db = createTestDb();
    insertTestProfile(db, { name: 'fixture' });
    clock = time;
    replies = new Map();
    fetch = vi.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('error');
      const id = new URL(url).pathname.split('/').at(-1) ?? '';
      const reply = replies.get(id);
      if (!reply) throw new Error('Unplanned provider request');
      return reply();
    });
    compute = vi.fn();
    const logger = pino({ level: 'silent' });
    const client = new AzureSandboxApiClient(
      {
        subscriptionId: 'fixture-subscription',
        resourceGroup: 'fixture-resource-group',
        sandboxGroup: 'fixture-group',
        location: 'swedencentral',
        fetch,
        credential: { getToken: async () => ({ token: 'synthetic-provider-secret' }) },
        observeCompute: compute,
      },
      logger,
    );
    scope = client.executionResourceScope;
    const manager = new SandboxContainerManager(client, logger);
    const collector = manager.runtimeInventoryCollector();
    if (!collector) throw new Error('Azure inventory collector missing');
    app = Fastify();
    app.setErrorHandler(errorHandler);
    authPlugin(app, {
      async validateToken(token) {
        if (!['operator', 'viewer', 'service'].includes(token))
          throw new AuthError('Invalid token');
        return {
          oid: 'fixture-operator',
          aud: '',
          iss: '',
          iat: 0,
          exp: 0,
          name: '',
          preferred_username: '',
          operatorPrincipal: token === 'service' ? undefined : 'delegated-user',
          roles: token === 'viewer' ? ['viewer'] : ['operator'],
        };
      },
    });
    inventory = createRuntimeInventory({
      azure: { scope, collector },
      readClaims: (namespace) => readRuntimeClaims(db, namespace),
      now: () => clock,
    });
    runtimeInventoryRoutes(app, inventory);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('resamples discovery and reads exact untracked resources for the private observer', async () => {
    let lists = 0;
    replies.set('sandboxes', () =>
      Response.json({
        value: ++lists === 1 ? [descriptor(unexpected, 'Starting', 'unknown-worker')] : [],
      }),
    );
    respond(unexpected, descriptor(unexpected, 'Starting', 'unknown-worker'));
    const result = await inventory.observeAzure();
    expect(result.sources.discovery).toMatchObject({
      status: 'partial',
      reasons: ['conflicting-evidence'],
    });
    expect(result.resources).toEqual([
      expect.objectContaining({ id: unexpected, state: 'starting', exact: expect.any(Object) }),
    ]);
    expect(compute).not.toHaveBeenCalled();
    expect(lists).toBe(2);
  });

  it('distinguishes foreign Azure resources from conflicting ownership hints for restart', async () => {
    const unrelated = descriptor(foreign, 'Running', undefined, 'another-service');
    const conflicting = descriptor(unexpected, 'Running', 'fixture-current', 'another-service');
    respond('sandboxes', { value: [unrelated, conflicting] });
    respond(foreign, unrelated);
    respond(unexpected, conflicting);
    const result = await inventory.observeAzure();
    expect(result.resources).toEqual([
      expect.objectContaining({ id: unexpected, ownership: 'conflict' }),
      expect.objectContaining({ id: foreign, ownership: 'foreign', state: 'running' }),
    ]);
  });

  it('joins omitted current and archived resources with discovery and exposes unmatched execution', async () => {
    pod('fixture-current', current);
    claim(current, 'fixture-current');
    pod('fixture-archived', archived, 'task_history_pods');
    db.prepare(
      "INSERT INTO operator_disposal_intents VALUES ('fixture-archived','request',1,NULL,'{}','{}','{}','now')",
    ).run();
    db.prepare(`INSERT INTO operator_disposal_events (pod_id,request_key,kind,evidence,recorded_at)
      VALUES ('fixture-archived','request','azure-selection-v1',?,'now')`).run(
      JSON.stringify({ scope, sandboxIds: [archived] }),
    );
    claim(otherScope, 'fixture-other', 'different-group');
    respond('sandboxes', {
      value: [
        descriptor(unexpected, 'Running', 'untrusted-label'),
        descriptor(foreign, 'Stopped', undefined, 'another-service'),
      ],
    });
    respond(current, descriptor(current, 'Stopped', 'fixture-current'));
    respond(archived, { title: 'SandboxNotFound', status: 404 }, 404);
    const before = db.serialize();
    const result = await report();
    expect(result).toEqual(fixture('azure-incident'));
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname.split('/').at(-1))).toEqual([
      'sandboxes',
      current,
      archived,
    ]);
    expect(compute).not.toHaveBeenCalled();
    expect(db.serialize().equals(before)).toBe(true);
  });

  it('keeps generic 404, wrong owner, lost exact coverage and pending wake explicit', async () => {
    for (const id of [generic, wrongOwner, unavailable, current]) claim(id, 'fixture-current');
    const key = JSON.stringify([scope, current]);
    db.prepare('INSERT INTO sandbox_wakeup_baselines VALUES (?, ?, ?)').run(key, current, 'now');
    db.prepare(`INSERT INTO sandbox_wakeup_intents (id,resource_key,sandbox_id,pod_id,started_at)
      VALUES ('wake',?,?, 'fixture-current','now')`).run(key, current);
    respond('sandboxes', { value: [], nextLink: 'https://example.invalid/continuation' });
    respond(generic, { title: 'Not Found', status: 404 }, 404);
    respond(wrongOwner, descriptor(wrongOwner, 'Stopped', 'different-pod'));
    respond(unavailable, { debug: 'synthetic-provider-secret' }, 503);
    respond(current, descriptor(current, 'Stopped', 'fixture-current'));
    const result = await report();
    expect(result.azure.sources.discovery.status).toBe('unavailable');
    expect(result.azure.sources.exact).toMatchObject({
      status: 'partial',
      reasons: expect.arrayContaining(['absence-unverified', 'read-failed']),
    });
    expect(result.azure.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: generic,
          state: 'unknown',
          reasons: expect.arrayContaining(['absence-unverified']),
        }),
        expect.objectContaining({ id: wrongOwner, state: 'unknown', ownership: 'conflict' }),
        expect.objectContaining({ id: unavailable, state: 'unknown', exact: null }),
        expect.objectContaining({
          id: current,
          state: 'stopped',
          reasons: expect.arrayContaining(['mutation-in-flight']),
        }),
      ]),
    );
    expect(result.restart.status).toBe('blocked');
    expect(compute).not.toHaveBeenCalled();
  });

  it('makes a stale snapshot and conflicting list versus exact evidence unusable', async () => {
    claim(current, 'fixture-current');
    respond('sandboxes', [descriptor(current, 'Running', 'fixture-current')]);
    replies.set(current, () => {
      clock += 11_000;
      return Response.json(descriptor(current, 'Stopped', 'fixture-current'));
    });
    const result = await report();
    expect(result.azure.sources.exact).toMatchObject({
      status: 'partial',
      reasons: ['stale-evidence'],
    });
    expect(result.azure.resources[0]).toMatchObject({
      state: 'unknown',
      discovery: { state: 'running' },
      exact: { state: 'stopped' },
      reasons: expect.arrayContaining(['stale-evidence', 'conflicting-evidence']),
    });
    expect(result.restart.status).toBe('blocked');
  });

  it('does not probe unscoped pointers or treat quiet Azure as restart clearance', async () => {
    pod('fixture-unbound', otherScope);
    claim(otherScope, 'fixture-unbound', 'different-group');
    respond('sandboxes', { value: [] });
    const partial = await report();
    expect(partial.azure.sources.ledger).toMatchObject({
      status: 'partial',
      reasons: ['unscoped-claim'],
    });
    expect(partial.restart.status).toBe('blocked');
    expect(fetch).toHaveBeenCalledTimes(1);
    db.prepare("UPDATE pods SET container_id=NULL WHERE id='fixture-unbound'").run();
    const complete = await report();
    expect(complete.azure.sources.ledger.status).toBe('complete');
    expect(complete.restart.status).toBe('unsupported');
  });

  it('publishes the explicit unsupported observer shape without reading a ledger', async () => {
    const readClaims = vi.fn();
    const read = createRuntimeInventory({ readClaims, now: () => time });
    expect(await read()).toEqual(fixture('no-observer'));
    expect(readClaims).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated callers, viewers, service tokens and target overrides before reading', async () => {
    expect((await app.inject('/runtime-inventory')).statusCode).toBe(401);
    expect((await request('pod-token')).statusCode).toBe(401);
    expect((await request('viewer')).statusCode).toBe(403);
    expect((await request('service')).statusCode).toBe(403);
    expect((await request('operator', '/runtime-inventory?group=other')).statusCode).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
});
