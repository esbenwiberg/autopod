import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readDockerRuntimeClaims } from '../pods/docker-runtime-inventory-ledger.js';
import { createRuntimeInventory } from '../pods/runtime-inventory.js';
import type { RuntimeClaim } from '../pods/runtime-inventory-ledger.js';
import { createTestDb, insertTestProfile } from '../test-utils/mock-helpers.js';
import { createDockerRuntimeInventory } from './docker-runtime-inventory.js';

const engine = 'fixture-engine';
const current = 'a'.repeat(64);
const predecessor = 'b'.repeat(64);
const untracked = 'c'.repeat(64);
const foreign = 'd'.repeat(64);
const sidecar = 'e'.repeat(64);
const unknown = 'f'.repeat(64);
const now = () => Date.parse('2026-01-01T00:00:00.000Z');
const listPath = '/containers/json?all=1';
const inspectPath = (id: string) => `/containers/${id}/json`;
const listed = (Id: string, State: string, Labels: Record<string, string> = {}) => ({
  Id,
  State,
  Labels,
});
const inspected = ({ Id, State, Labels }: ReturnType<typeof listed>) => ({
  Id,
  State: { Status: State, Running: State === 'running' },
  Config: { Labels, Env: ['PRIVATE=fixture-secret'] },
});
const claim = (id: string, podId = 'fixture-current'): RuntimeClaim => ({
  id,
  podId,
  kind: 'historical',
  scoped: 1,
  bound: 1,
  unsettled: 0,
});

async function socketFixture(
  run: (socketPath: string) => Promise<void>,
  respond: (path: string) => { body?: unknown; status?: number; stall?: boolean },
) {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-'));
  const socketPath = join(dir, 'engine.sock');
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    const { body, status, stall } = respond(request.url ?? '');
    if (stall) return;
    response.writeHead(status ?? 200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  try {
    server.listen(socketPath);
    await once(server, 'listening');
    await run(socketPath);
    expect(requests.every((request) => request.startsWith('GET '))).toBe(true);
    return requests;
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('VM Docker runtime inventory', () => {
  it('joins current, linked predecessor and scoped auxiliary evidence through the read-only socket', async () => {
    const db = createTestDb();
    try {
      insertTestProfile(db, { name: 'fixture' });
      const pod = db.prepare(`INSERT INTO pods
        (id,profile_name,task,status,model,branch,user_id,execution_target,container_id,linked_pod_id,sidecar_container_ids)
        VALUES (?, 'fixture','fixture-task','failed','model','branch','user','local',?,?,?)`);
      pod.run('fixture-predecessor', predecessor, null, null);
      pod.run(
        'fixture-current',
        current,
        'fixture-predecessor',
        JSON.stringify({ helper: sidecar }),
      );
      const attempt = db.prepare(`INSERT INTO retained_allocation_attempts
        (id,version,task_id,execution_id,pod_id,generation,role,locator)
        VALUES (?,1,'task',?, ?,1,'container','locator')`);
      const owned = db.prepare("INSERT INTO retained_allocation_facts VALUES (?,'owned',?)");
      for (const [id, podId] of [
        [current, 'fixture-current'],
        [predecessor, 'fixture-predecessor'],
        [sidecar, 'fixture-current'],
        [unknown, 'another-engine'],
      ] as const) {
        attempt.run(id, podId, podId);
        owned.run(id, JSON.stringify({ id, engineId: id === unknown ? 'other-engine' : engine }));
      }
      const containers = [
        listed(current, 'exited'),
        listed(predecessor, 'exited'),
        listed(untracked, 'running', { 'com.autopod.pod-id': 'untracked-label' }),
        listed(foreign, 'running', { managedBy: 'fixture-other-service' }),
        listed(sidecar, 'exited', {
          'com.autopod.pod-id': 'fixture-current',
          'com.autopod.sidecar-name': 'helper',
        }),
      ];
      const before = db.serialize();
      const requests = await socketFixture(
        async (socketPath) => {
          const report = await createRuntimeInventory({
            docker: createDockerRuntimeInventory({
              socketPath,
              engine,
              now,
              readClaims: (id) => readDockerRuntimeClaims(db, id),
            }),
            now,
            readClaims: () => {
              throw new Error('Azure disabled');
            },
          })();
          const fixture = JSON.parse(
            readFileSync(
              new URL(
                '../../../../docs/fixtures/runtime-inventory/docker-vm.synthetic.json',
                import.meta.url,
              ),
              'utf8',
            ),
          );
          expect(report).toEqual(fixture);
          expect(JSON.stringify(report)).not.toMatch(
            /fixture-secret|fixture-engine|untracked-label|fixture-task/,
          );
        },
        (path) => {
          if (path === '/info') return { body: { ID: engine } };
          if (path === listPath) return { body: containers };
          const row = containers.find(({ Id }) => path === inspectPath(Id));
          return row ? { body: inspected(row) } : { status: 404 };
        },
      );
      expect(requests).toEqual([
        'GET /info',
        `GET ${listPath}`,
        ...[current, predecessor, sidecar, untracked, foreign].map(
          (id) => `GET ${inspectPath(id)}`,
        ),
        `GET ${listPath}`,
        'GET /info',
      ]);
      expect(db.serialize().equals(before)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('requires exact evidence on omission and treats even a Docker 404 as unverified absence', async () => {
    await socketFixture(
      async (socketPath) => {
        const docker = await createDockerRuntimeInventory({
          socketPath,
          engine,
          now,
          readClaims: () => [claim(current), claim(predecessor), claim(sidecar)],
        })();
        expect(docker.resources).toMatchObject([
          { id: current, state: 'stopped', discovery: null, exact: { state: 'stopped' } },
          {
            id: predecessor,
            state: 'unknown',
            reasons: expect.arrayContaining(['absence-unverified']),
          },
          { id: sidecar, state: 'unknown', reasons: expect.arrayContaining(['invalid-identity']) },
        ]);
        expect(docker.sources?.exact.status).toBe('partial');
      },
      (path) => {
        if (path === '/info') return { body: { ID: engine } };
        if (path === listPath) return { body: [] };
        if (path === inspectPath(current) || path === inspectPath(sidecar))
          return { body: inspected(listed(current, 'exited')) };
        return { status: 404, body: { message: 'No such container' } };
      },
    );
  });

  it('rejects engine changes and skips reads for an unbound engine', async () => {
    let checks = 0;
    const read = vi.fn(async (path: string) =>
      path === '/info' ? { ID: ++checks === 1 ? engine : 'replacement' } : [],
    );
    const readClaims = vi.fn(() => [claim(current)]);
    const unbound = await createDockerRuntimeInventory({
      socketPath: undefined,
      engine,
      readClaims,
      read,
    })();
    expect(unbound).toMatchObject({ status: 'unsupported', scopeId: null, resources: [] });
    expect(read).not.toHaveBeenCalled();
    expect(readClaims).not.toHaveBeenCalled();
    const changed = await createDockerRuntimeInventory({
      socketPath: '/fixture.sock',
      engine,
      readClaims,
      read,
    })();
    expect(changed).toMatchObject({
      status: 'unavailable',
      scopeId: null,
      resources: [],
      reasons: expect.arrayContaining(['docker-engine-changed']),
    });
  });

  it('keeps state changes, ambiguous claims and unlabeled workloads explicit', async () => {
    let lists = 0;
    const read = async (path: string) => {
      if (path === '/info') return { ID: engine };
      if (path === listPath)
        return [
          listed(current, ++lists === 1 ? 'exited' : 'running'),
          listed(predecessor, 'exited'),
          listed(unknown, 'exited'),
        ];
      const id = path.split('/')[2];
      if (!id) throw new Error('Unexpected exact target');
      return inspected(listed(id, id === current ? 'running' : 'exited'));
    };
    const result = await createDockerRuntimeInventory({
      socketPath: '/fixture.sock',
      engine,
      read,
      readClaims: () => [claim(current), claim(predecessor), claim(predecessor, 'other-pod')],
    })();
    expect(result.resources).toMatchObject([
      {
        id: current,
        state: 'unknown',
        reasons: expect.arrayContaining(['docker-observation-changed']),
      },
      { id: predecessor, state: 'unknown', ownership: 'conflict' },
      { id: unknown, ownership: 'unknown', state: 'stopped' },
    ]);
    expect(result.status).toBe('partial');
  });

  it('cancels a stalled exact socket read and invalidates the unfinished observation', async () => {
    await socketFixture(
      async (socketPath) => {
        const report = await createDockerRuntimeInventory({
          socketPath,
          engine,
          timeoutMs: 200,
          readClaims: () => [claim(current)],
        })();
        expect(report).toMatchObject({
          status: 'unavailable',
          scopeId: null,
          resources: [],
          reasons: expect.arrayContaining(['deadline-exceeded']),
        });
      },
      (path) => {
        if (path === '/info') return { body: { ID: engine } };
        if (path === listPath) return { body: [listed(current, 'exited')] };
        return { stall: true };
      },
    );
  });

  it('marks bounded discovery partial and refuses to inspect unscoped omitted pointers', async () => {
    const listedRows = Array.from({ length: 513 }, (_, offset) =>
      listed(offset.toString(16).padStart(64, '0'), 'exited'),
    );
    const read = vi.fn(async (path: string) => {
      if (path === '/info') return { ID: engine };
      if (path === listPath) return listedRows;
      const row = listedRows.find(({ Id }) => path === inspectPath(Id));
      if (!row) throw new Error('Unexpected exact target');
      return inspected(row);
    });
    const result = await createDockerRuntimeInventory({
      socketPath: '/fixture.sock',
      engine,
      read,
      readClaims: () => [{ ...claim(current), scoped: 0 }],
    })();
    expect(result.sources).toMatchObject({
      ledger: { status: 'partial', reasons: ['unscoped-claim'] },
      discovery: { status: 'partial', reasons: ['read-limit'] },
      exact: { status: 'partial', reasons: expect.arrayContaining(['read-limit']) },
    });
    expect(read.mock.calls.filter(([path]) => path.endsWith('/json'))).toHaveLength(128);
    expect(read.mock.calls.map(([path]) => path)).not.toContain(inspectPath(current));
  });

  it('invalidates exact attribution after durable claims change', async () => {
    let reads = 0;
    const result = await createDockerRuntimeInventory({
      socketPath: '/fixture.sock',
      engine,
      readClaims: () => [claim(current, ++reads === 1 ? 'before' : 'after')],
      read: async (path) => {
        const row = listed(current, 'exited');
        if (path === '/info') return { ID: engine };
        if (path === listPath) return [row];
        return inspected(row);
      },
    })();
    expect(result.sources?.ledger).toMatchObject({
      status: 'partial',
      reasons: ['docker-observation-changed'],
    });
    expect(result.resources).toMatchObject([{ state: 'unknown', ownership: 'unknown' }]);
  });
});
