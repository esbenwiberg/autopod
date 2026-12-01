import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import type { NamedRunnerCapabilities, NamedRunnerInventory } from '@autopod/shared';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pino from 'pino';
import { expect, it, onTestFinished } from 'vitest';
import { createServer, type ServerDependencies } from '../api/server.js';
import { createEntraAuthModule } from '../auth/entra-auth-module.js';
import { createPodTokenIssuer } from '../crypto/pod-tokens.js';
import { createDatabase } from '../db/connection.js';
import { runMigrations } from '../db/migrate.js';
import { createEventBus, createEventRepository, createPodRepository } from '../pods/index.js';
import { createProfileStore } from '../profiles/index.js';
import { createNamedRunnerPrivateServer, loadNamedRunnerConfig } from './private-server.js';
import { createNamedRunnerRegistry } from './registry.js';

const logger = pino({ level: 'silent' });
const imageDigest = `sha256:${'a'.repeat(64)}`;
const capabilities: NamedRunnerCapabilities = {
  guestOS: 'linux',
  guestArch: 'arm64',
  isolation: 'tart',
  slots: 1,
  imageDigest,
  checks: { imageVerified: true, guestBoot: true },
};

async function tlsFixture(dir: string) {
  const openssl = (...args: string[]) =>
    execFileSync('openssl', args, { cwd: dir, timeout: 5000, stdio: 'pipe' });
  // Use explicit SHA-256 and RSA so the macOS LibreSSL and Linux OpenSSL
  // fixtures interoperate with Node's TLS defaults without lowering security.
  openssl(
    'req',
    '-x509',
    '-sha256',
    '-nodes',
    '-newkey',
    'rsa:2048',
    '-days',
    '1',
    '-subj',
    '/CN=Registry integration CA',
    '-keyout',
    'ca.key',
    '-out',
    'client-ca.pem',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
  );
  for (const [name, usage] of [
    ['server', 'serverAuth'],
    ['operator', 'clientAuth'],
    ['runner', 'clientAuth'],
  ] as const) {
    openssl(
      'req',
      '-new',
      '-sha256',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-subj',
      `/CN=${name}`,
      '-keyout',
      `${name}-key.pem`,
      '-out',
      `${name}.csr`,
    );
    await writeFile(
      path.join(dir, `${name}.ext`),
      `extendedKeyUsage=${usage}\nsubjectAltName=DNS:runner.test\n`,
    );
    openssl(
      'x509',
      '-req',
      '-sha256',
      '-days',
      '1',
      '-in',
      `${name}.csr`,
      '-CA',
      'client-ca.pem',
      '-CAkey',
      'ca.key',
      '-CAcreateserial',
      '-extfile',
      `${name}.ext`,
      '-out',
      `${name}-cert.pem`,
    );
  }
  for (const filename of ['client-ca.pem', 'server-cert.pem', 'server-key.pem'])
    await chmod(path.join(dir, filename), 0o600);
  const ca = await readFile(path.join(dir, 'client-ca.pem'));
  async function client(name: string) {
    return {
      cert: await readFile(path.join(dir, `${name}-cert.pem`)),
      key: await readFile(path.join(dir, `${name}-key.pem`)),
    };
  }
  return {
    ca,
    operator: await client('operator'),
    runner: await client('runner'),
    serverOnly: await client('server'),
  };
}

async function credentials() {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const tenantId = 'registry-test-tenant';
  const clientId = 'registry-test-client';
  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
  const authModule = createEntraAuthModule({
    tenantId,
    clientId,
    jwks: createLocalJWKSet({ keys: [await exportJWK(publicKey)] }),
  });
  async function token(oid: string, roles: string[], delegated: boolean) {
    return new SignJWT({
      oid,
      roles,
      tid: tenantId,
      ...(delegated ? { scp: 'access' } : { idtyp: 'app' }),
    })
      .setProtectedHeader({ alg: 'ES256' })
      .setAudience(clientId)
      .setIssuer(issuer)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  }
  return {
    authModule,
    admin: `Bearer ${await token('admin-principal', ['admin'], true)}`,
    viewer: `Bearer ${await token('viewer-principal', ['viewer'], true)}`,
    outsider: `Bearer ${await token('outside-principal', [], true)}`,
    appAdmin: `Bearer ${await token('app-principal', ['admin'], false)}`,
  };
}

async function fixture() {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'named-runner-'));
  const dbPath = path.join(dir, 'registry.db');
  const socketPath = path.join(dir, 'runner.sock');
  const env = {
    AUTOPOD_NAMED_RUNNERS: '1',
    AUTOPOD_NAMED_RUNNER_PRIVATE_DIR: dir,
    AUTOPOD_NAMED_RUNNER_IMAGE_DIGEST: imageDigest,
  };
  const auth = await credentials();
  const podKey = path.join(dir, 'pod.key');
  await writeFile(podKey, randomBytes(32), { mode: 0o600 });
  const sessionTokenIssuer = createPodTokenIssuer(podKey);
  let time = Date.now();
  let app: FastifyInstance | undefined;
  let db: ReturnType<typeof createDatabase> | undefined;
  async function close() {
    await app?.close();
    app = undefined;
    db?.close();
    db = undefined;
  }
  onTestFinished(async () => {
    await close();
    await rm(dir, { recursive: true, force: true });
  });

  async function start(config?: ReturnType<typeof loadNamedRunnerConfig>) {
    db = createDatabase(dbPath, logger);
    runMigrations(db, path.join(import.meta.dirname, '../db/migrations'), logger);
    const registry = config && createNamedRunnerRegistry(db, config.approvedImage, () => time);
    const eventRepo = createEventRepository(db);
    app = await createServer({
      authModule: auth.authModule,
      sessionTokenIssuer,
      namedRunners:
        config && registry
          ? {
              registry,
              privateListener: await createNamedRunnerPrivateServer(
                config,
                registry,
                auth.authModule,
              ),
            }
          : undefined,
      db,
      podRepo: createPodRepository(db),
      eventRepo,
      eventBus: createEventBus(eventRepo, logger),
      profileStore: createProfileStore(db),
      podManager: {} as ServerDependencies['podManager'],
      podBridge: {} as ServerDependencies['podBridge'],
      pendingRequestsByPod: new Map(),
      logLevel: 'silent',
    });
    await app.ready();
    return app;
  }
  return {
    dir,
    socketPath,
    auth,
    env,
    start,
    close,
    podAuthorization: `Bearer ${sessionTokenIssuer.generate('test-pod')}`,
    expireChallenges: () => {
      time += 5 * 60_000;
    },
  };
}

function privateClient(socketPath: string, tls: Awaited<ReturnType<typeof tlsFixture>>) {
  function open(
    method: string,
    url: string,
    authorization?: string,
    data?: unknown,
    client: 'operator' | 'runner' | 'serverOnly' | 'none' = 'runner',
  ) {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const body = data === undefined ? undefined : JSON.stringify(data);
      const req = request(
        {
          method,
          path: url,
          socketPath,
          agent: false,
          servername: 'runner.test',
          ca: tls.ca,
          ...(client === 'none' ? {} : tls[client]),
          signal: AbortSignal.timeout(5000),
          headers: {
            ...(authorization ? { authorization } : {}),
            ...(body
              ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
              : {}),
          },
        },
        resolve,
      );
      req.once('error', reject);
      req.end(body);
    });
  }
  async function send(...args: Parameters<typeof open>) {
    const res = await open(...args);
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    return { status: res.statusCode, text, body: text ? JSON.parse(text) : undefined };
  }
  return { open, send };
}

it('uses the issued device ID to revoke an enrollment whose response was discarded', async () => {
  const f = await fixture();
  const tls = await tlsFixture(f.dir);
  const app = await f.start(loadNamedRunnerConfig(f.env, true));
  const { open, send } = privateClient(f.socketPath, tls);
  const readInventory = async () => {
    const result = await app.inject({
      url: '/named-runners',
      headers: { authorization: f.auth.viewer },
    });
    expect(result.statusCode).toBe(200);
    return result.json<NamedRunnerInventory>().devices;
  };
  const label = 'Same MacBook label';
  const issue = async () => {
    const result = await send('POST', '/v1/challenges', f.auth.admin, { label }, 'operator');
    expect(result.status).toBe(201);
    expect(Object.keys(result.body).sort()).toEqual(['challenge', 'deviceId', 'expiresAt']);
    expect(typeof result.body.challenge).toBe('string');
    expect(typeof result.body.deviceId).toBe('string');
    expect(typeof result.body.expiresAt).toBe('string');
    return result.body as { challenge: string; deviceId: string };
  };
  const [lost, healthy] = await Promise.all([issue(), issue()]);
  expect(lost.deviceId).not.toBe(healthy.deviceId);
  expect(await readInventory()).toEqual([]);

  const completeLostEnrollment = async () => {
    // The test transport drains the reply without reading its device ID or credential.
    const response = await open('POST', '/v1/enroll', `Pairing ${lost.challenge}`, capabilities);
    expect(response.statusCode).toBe(201);
    response.resume();
    await finished(response);
  };
  const [, healthyEnrollment] = await Promise.all([
    completeLostEnrollment(),
    send('POST', '/v1/enroll', `Pairing ${healthy.challenge}`, capabilities),
  ]);
  expect(healthyEnrollment.status).toBe(201);
  expect(healthyEnrollment.body.deviceId).toBe(healthy.deviceId);
  const runnerAuth = `Runner ${healthy.deviceId}.${healthyEnrollment.body.credential}`;
  const healthyStream = await open('GET', '/v1/session', runnerAuth);
  expect(healthyStream.statusCode).toBe(200);
  healthyStream.resume();

  const before = await readInventory();
  expect(before).toHaveLength(2);
  expect(before.find(({ deviceId }) => deviceId === lost.deviceId)).toMatchObject({
    label,
    revokedAt: null,
    connected: false,
  });
  const healthyBefore = before.find(({ deviceId }) => deviceId === healthy.deviceId);
  expect(healthyBefore).toMatchObject({ label, revokedAt: null, connected: true });
  const revoked = await send(
    'DELETE',
    `/v1/devices/${lost.deviceId}`,
    f.auth.admin,
    undefined,
    'operator',
  );
  expect(revoked.status).toBe(204);
  const after = await readInventory();
  expect(after.find(({ deviceId }) => deviceId === lost.deviceId)).toMatchObject({
    revokedAt: expect.any(String),
    connected: false,
    executionEligible: false,
  });
  expect(after.find(({ deviceId }) => deviceId === healthy.deviceId)).toEqual(healthyBefore);
  expect(healthyStream.destroyed).toBe(false);
  expect((await send('GET', '/v1/session', runnerAuth)).status).toBe(409);
  const replay = await send('POST', '/v1/enroll', `Pairing ${lost.challenge}`, capabilities);
  expect(replay).toMatchObject({ status: 401, body: { error: 'Request denied' } });
  expect(JSON.stringify(after)).not.toContain(lost.challenge);
  expect(JSON.stringify(after)).not.toContain(healthy.challenge);
  expect(JSON.stringify(after)).not.toContain(healthyEnrollment.body.credential);
  healthyStream.destroy();
});

it('keeps the existing API and authentication with named runners off by default', async () => {
  const f = await fixture();
  const app = await f.start(
    loadNamedRunnerConfig({ AUTOPOD_NAMED_RUNNER_PRIVATE_DIR: f.dir }, false),
  );
  expect(existsSync(f.socketPath)).toBe(false);
  const headers = { authorization: f.auth.viewer };
  expect((await app.inject({ url: '/named-runners', headers })).statusCode).toBe(404);
  expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
  expect((await app.inject({ url: '/pods' })).statusCode).toBe(401);
  expect((await app.inject({ url: '/pods', headers })).statusCode).toBe(200);
});

it('requires delegated auth, a safe socket directory and explicit private TLS trust', async () => {
  const f = await fixture();
  expect(() => loadNamedRunnerConfig(f.env, false)).toThrow('Entra');
  expect(() => loadNamedRunnerConfig({ AUTOPOD_NAMED_RUNNERS: '1' }, true)).toThrow(
    'private directory',
  );
  expect(() => loadNamedRunnerConfig(f.env, true)).toThrow('client-ca.pem');
  expect(() =>
    loadNamedRunnerConfig(
      { ...f.env, AUTOPOD_NAMED_RUNNER_PRIVATE_DIR: path.join(f.dir, 'a'.repeat(104)) },
      true,
    ),
  ).toThrow('Unix socket limit');
  await chmod(f.dir, 0o755);
  expect(() => loadNamedRunnerConfig(f.env, true)).toThrow('protected');
  const nested = path.join(f.dir, 'private');
  await mkdir(nested, { mode: 0o700 });
  await chmod(f.dir, 0o777);
  expect(() =>
    loadNamedRunnerConfig({ ...f.env, AUTOPOD_NAMED_RUNNER_PRIVATE_DIR: nested }, true),
  ).toThrow('trusted parents');
});

it('accepts only the dedicated client CA, refusing a non-CA certificate or bundle', async () => {
  const f = await fixture();
  const { ca, runner } = await tlsFixture(f.dir);
  const trustPath = path.join(f.dir, 'client-ca.pem');
  expect(loadNamedRunnerConfig(f.env, true)).toBeDefined();
  await writeFile(trustPath, Buffer.concat([ca, ca]));
  expect(() => loadNamedRunnerConfig(f.env, true)).toThrow('exactly one private client CA');
  await writeFile(trustPath, runner.cert);
  expect(() => loadNamedRunnerConfig(f.env, true)).toThrow('exactly one private client CA');
});

it('admits only private authenticated devices, persists identity, and disconnects on revocation', async () => {
  const f = await fixture();
  const tls = await tlsFixture(f.dir);
  const config = loadNamedRunnerConfig(f.env, true);
  let app = await f.start(config);
  const { open, send } = privateClient(f.socketPath, tls);
  const { admin, viewer, outsider, appAdmin } = f.auth;
  const inventory = async () => {
    const res = await app.inject({ url: '/named-runners', headers: { authorization: viewer } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    return res.json<NamedRunnerInventory>().devices;
  };
  expect(await inventory()).toEqual([]);
  for (const [authorization, status] of [
    [undefined, 401],
    [f.podAuthorization, 401],
    [outsider, 403],
    [appAdmin, 403],
  ] as const) {
    expect(
      (
        await app.inject({
          url: '/named-runners',
          headers: authorization ? { authorization } : {},
        })
      ).statusCode,
    ).toBe(status);
  }
  for (const [method, url] of [
    ['GET', '/v1/session'],
    ['POST', '/v1/enroll'],
    ['POST', '/v1/challenges'],
    ['DELETE', '/v1/devices/00000000-0000-4000-8000-000000000000'],
    ['PATCH', '/v1/devices/00000000-0000-4000-8000-000000000000'],
    ['POST', '/named-runners'],
    ['DELETE', '/named-runners'],
  ] as const) {
    expect((await app.inject({ method, url, headers: { authorization: admin } })).statusCode).toBe(
      404,
    );
  }
  const origin = { label: 'MacBook Tart' };
  await expect(send('POST', '/v1/challenges', admin, origin, 'none')).rejects.toThrow();
  await expect(send('POST', '/v1/challenges', admin, origin, 'serverOnly')).rejects.toThrow();
  expect((await send('POST', '/v1/challenges', undefined, origin)).status).toBe(401);
  expect((await send('POST', '/v1/challenges', viewer, origin, 'operator')).status).toBe(403);
  expect((await send('POST', '/v1/challenges', appAdmin, origin, 'operator')).status).toBe(403);
  const issueGrant = async (label = origin.label) => {
    const result = await send('POST', '/v1/challenges', admin, { label }, 'operator');
    expect(result.status).toBe(201);
    return result.body as { challenge: string; deviceId: string };
  };
  const issue = async (label?: string) => (await issueGrant(label)).challenge;
  const enroll = (challenge: string, claims = capabilities) =>
    send('POST', '/v1/enroll', `Pairing ${challenge}`, claims);
  const expired = await issue();
  f.expireChallenges();
  expect((await enroll(expired)).status).toBe(401);
  const firstChallenge = await issue();
  expect((await send('POST', '/v1/enroll', admin, capabilities)).status).toBe(401);
  expect(
    (
      await send('POST', '/v1/enroll', `Pairing ${firstChallenge}`, {
        ...capabilities,
        label: 'a'.repeat(2048),
      })
    ).status,
  ).toBe(413);
  const concurrent = await Promise.all([enroll(firstChallenge), enroll(firstChallenge)]);
  expect(concurrent.map((r) => r.status).sort()).toEqual([201, 401]);
  const first = concurrent.find((r) => r.status === 201)?.body;
  expect(first).toMatchObject({
    deviceId: expect.any(String),
    enrollmentGeneration: 1,
    credential: expect.any(String),
  });
  const denied = concurrent.find((r) => r.status === 401)?.text;
  expect(denied).toBe('{"error":"Request denied"}');
  expect((await inventory())[0]).toMatchObject({
    deviceId: first.deviceId,
    enrollmentGeneration: 1,
    label: origin.label,
    capabilities,
    connected: false,
    executionEligible: false,
    lastSeenAt: null,
    revokedAt: null,
  });
  const firstAuth = `Runner ${first.deviceId}.${first.credential}`;
  expect((await send('GET', '/v1/session', viewer)).status).toBe(401);
  expect((await send('GET', '/v1/session', f.podAuthorization)).status).toBe(401);
  expect((await send('GET', `/v1/session?credential=${first.credential}`)).text).toBe(denied);
  const firstStream = await open('GET', '/v1/session', firstAuth);
  expect(firstStream.statusCode).toBe(200);
  expect((await once(firstStream, 'data'))[0].toString()).toContain('event: admitted');
  firstStream.resume();
  expect((await send('GET', '/v1/session', firstAuth)).status).toBe(409);
  expect((await inventory())[0]).toMatchObject({
    connected: true,
    executionEligible: true,
    lastSeenAt: expect.any(String),
  });

  const secondChallenge = await issue('Other runner');
  const secondResult = await enroll(secondChallenge, {
    ...capabilities,
    checks: { imageVerified: true, guestBoot: false },
  });
  expect(secondResult.status).toBe(201);
  const second = secondResult.body;
  expect(second.credential === first.credential).toBe(false);
  expect(
    (await send('GET', '/v1/session', `Runner ${second.deviceId}.${first.credential}`)).status,
  ).toBe(401);
  const secondAuth = `Runner ${second.deviceId}.${second.credential}`;
  const secondStream = await open('GET', '/v1/session', secondAuth);
  expect(secondStream.statusCode).toBe(200);
  secondStream.resume();
  expect((await inventory())[1]).toMatchObject({ connected: true, executionEligible: false });

  const firstPath = `/v1/devices/${first.deviceId}`;
  expect((await send('PATCH', firstPath, firstAuth, { label: 'Renamed' })).status).toBe(401);
  expect((await send('PATCH', firstPath, viewer, { label: 'Renamed' }, 'operator')).status).toBe(
    403,
  );
  expect((await send('PATCH', firstPath, admin, { label: 'Renamed' }, 'operator')).status).toBe(
    204,
  );
  expect((await inventory())[0]).toMatchObject({ label: 'Renamed', deviceId: first.deviceId });
  expect((await send('DELETE', firstPath, viewer, undefined, 'operator')).status).toBe(403);
  const [revocation] = await Promise.all([
    send('DELETE', firstPath, admin, undefined, 'operator'),
    finished(firstStream, { signal: AbortSignal.timeout(2000) }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ECONNRESET') throw error;
      },
    ),
  ]);
  expect(revocation.status).toBe(204);
  expect(secondStream.destroyed).toBe(false);
  expect((await send('GET', '/v1/session', firstAuth)).status).toBe(401);
  expect((await inventory())[0]).toMatchObject({
    revokedAt: expect.any(String),
    connected: false,
    executionEligible: false,
  });
  const replacementChallenge = await issue();
  const replacementResult = await enroll(replacementChallenge);
  expect(replacementResult.status).toBe(201);
  const replacement = replacementResult.body;
  expect(replacement.deviceId).not.toBe(first.deviceId);
  expect(replacement.enrollmentGeneration).toBeGreaterThan(first.enrollmentGeneration);
  expect(
    (await send('GET', '/v1/session', `Runner ${replacement.deviceId}.${first.credential}`)).status,
  ).toBe(401);
  const outstanding = await issueGrant('Issued before restart');
  const before = await inventory();
  expect(before[2]).toMatchObject({
    label: origin.label,
    connected: false,
    executionEligible: false,
  });
  await f.close();
  expect(existsSync(f.socketPath)).toBe(false);
  app = await f.start(config);
  expect(await inventory()).toEqual(
    before.map((device) => ({
      ...device,
      connected: false,
      executionEligible: false,
    })),
  );
  expect((await send('GET', '/v1/session', firstAuth)).status).toBe(401);
  expect((await enroll(firstChallenge)).status).toBe(401);
  const restartedStream = await open('GET', '/v1/session', secondAuth);
  expect(restartedStream.statusCode).toBe(200);
  restartedStream.destroy();
  const enrolledAfterRestart = await enroll(outstanding.challenge);
  expect(enrolledAfterRestart.status).toBe(201);
  expect(enrolledAfterRestart.body.deviceId).toBe(outstanding.deviceId);
  const evidence = JSON.stringify(await inventory());
  expect(evidence).not.toMatch(/credential|challenge/i);
  const sqliteFiles = (await readdir(f.dir)).filter((name) => name.startsWith('registry.db'));
  const sqlite = Buffer.concat(
    await Promise.all(sqliteFiles.map((name) => readFile(path.join(f.dir, name)))),
  );
  for (const secret of [
    expired,
    firstChallenge,
    secondChallenge,
    replacementChallenge,
    outstanding.challenge,
    enrolledAfterRestart.body.credential,
    first.credential,
    second.credential,
    replacement.credential,
  ]) {
    expect(evidence.includes(secret)).toBe(false);
    expect(sqlite.includes(Buffer.from(secret))).toBe(false);
  }
}, 15_000);
