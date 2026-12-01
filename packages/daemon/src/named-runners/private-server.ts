import { X509Certificate } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import fastifyRateLimit from '@fastify/rate-limit';
import type { FastifyReply, FastifyRequest } from 'fastify';
import Fastify from 'fastify';
import { z } from 'zod';
import { authenticateOperatorRequest } from '../api/plugins/auth.js';
import type { AuthModule } from '../interfaces/index.js';
import type { NamedRunnerRegistry } from './registry.js';

const imageDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const deviceId = z.uuidv4();
const runnerSecret = '[A-Za-z0-9_-]{43}';
const pairingHeader = new RegExp(`^Pairing (${runnerSecret})$`);
const sessionHeader = new RegExp(`^Runner ([a-f0-9-]{36})\\.(${runnerSecret})$`);
const label = z.strictObject({
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[\p{L}\p{M}\p{N} ._()-]+$/u),
});
const capabilities = z.strictObject({
  guestOS: z.literal('linux'),
  guestArch: z.literal('arm64'),
  isolation: z.literal('tart'),
  slots: z.literal(1),
  imageDigest,
  checks: z.strictObject({
    imageVerified: z.boolean(),
    guestBoot: z.boolean(),
  }),
});

function requireProtectedEntry(entry: string, directory: boolean) {
  const stat = lstatSync(entry);
  if (
    realpathSync(entry) !== entry ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    !(directory ? stat.isDirectory() : stat.isFile())
  ) {
    throw new Error('Named runner TLS material and socket directory must be protected');
  }
}

function requireTrustedParents(dir: string) {
  let parent = path.dirname(dir);
  for (;;) {
    const stat = lstatSync(parent);
    // A root-owned sticky directory such as /tmp protects its entries from rename by other users.
    const rootSticky = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
      ((stat.mode & 0o022) !== 0 && !rootSticky)
    ) {
      throw new Error('Named runner socket directory requires trusted parents');
    }
    const next = path.dirname(parent);
    if (parent === next) return;
    parent = next;
  }
}

export function loadNamedRunnerConfig(env: NodeJS.ProcessEnv, delegatedAuthConfigured: boolean) {
  const enabled = env.AUTOPOD_NAMED_RUNNERS;
  if (!enabled || enabled === '0') return undefined;
  if (enabled !== '1' || !delegatedAuthConfigured)
    throw new Error('Named runners require explicit enablement and configured Entra user auth');

  const dir = env.AUTOPOD_NAMED_RUNNER_PRIVATE_DIR;
  const approvedImage = imageDigest.safeParse(env.AUTOPOD_NAMED_RUNNER_IMAGE_DIGEST);
  if (!dir || !path.isAbsolute(dir) || !approvedImage.success)
    throw new Error('Named runners require a private directory and pinned image digest');
  const socketPath = path.join(dir, 'runner.sock');
  // Some Unix kernels truncate overlong paths instead of rejecting the bind.
  if (Buffer.byteLength(socketPath) > 103)
    throw new Error('Named runner socket path exceeds the portable Unix socket limit');

  requireProtectedEntry(dir, true);
  requireTrustedParents(dir);
  const readTlsFile = (filename: string) => {
    const entry = path.join(dir, filename);
    requireProtectedEntry(entry, false);
    return readFileSync(entry);
  };

  const caPem = readTlsFile('client-ca.pem');
  const ca = new X509Certificate(caPem);
  const validatedPem = ca.toString();
  // X509Certificate parses only the first certificate, while TLS accepts a
  // bundle. Refuse extra trust roots rather than passing unvalidated entries.
  const compact = (pem: string) => pem.replace(/\s/g, '');
  if (!ca.ca || compact(caPem.toString('utf8')) !== compact(validatedPem))
    throw new Error('Named runners require exactly one private client CA certificate');
  return {
    socketPath,
    approvedImage: approvedImage.data,
    tls: {
      ca: validatedPem,
      cert: readTlsFile('server-cert.pem'),
      key: readTlsFile('server-key.pem'),
    },
  };
}

const deny = (reply: FastifyReply, status: number) =>
  reply.code(status).send({ error: 'Request denied' });
const getDeviceId = (request: FastifyRequest) =>
  deviceId.safeParse((request.params as { deviceId: string }).deviceId).data;

export async function createNamedRunnerPrivateServer(
  config: NonNullable<ReturnType<typeof loadNamedRunnerConfig>>,
  registry: NamedRunnerRegistry,
  authModule: AuthModule,
) {
  const app = Fastify({
    logger: false,
    bodyLimit: 2048,
    requestTimeout: 10_000,
    connectionTimeout: 15_000,
    keepAliveTimeout: 2_000,
    maxRequestsPerSocket: 16,
    forceCloseConnections: true,
    https: {
      ...config.tls,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
      handshakeTimeout: 5_000,
      headersTimeout: 5_000,
      connectionsCheckingInterval: 1000,
    },
  });
  app.server.maxConnections = 64;
  app.decorateRequest('user', null);
  app.setErrorHandler((error: { statusCode?: number }, _request, reply) => {
    deny(
      reply,
      error.statusCode && error.statusCode >= 400 && error.statusCode < 500
        ? error.statusCode
        : 500,
    );
  });
  app.setNotFoundHandler((_request, reply) => deny(reply, 404));
  app.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
  });
  await app.register(fastifyRateLimit, {
    global: true,
    hook: 'onRequest',
    keyGenerator: () => 'private-listener',
    max: 256,
    timeWindow: '1 minute',
  });
  app.addHook('preParsing', async (request, reply) => {
    if (request.url.includes('?')) return deny(reply, 400);
  });

  async function admin(request: FastifyRequest, reply: FastifyReply) {
    try {
      await authenticateOperatorRequest(request, authModule);
    } catch {
      return deny(reply, 401);
    }
    if (
      request.user?.operatorPrincipal !== 'delegated-user' ||
      !request.user.roles.includes('admin')
    )
      return deny(reply, 403);
  }

  app.post('/v1/challenges', { preParsing: admin }, async (request, reply) => {
    const input = label.safeParse(request.body);
    if (!input.success) return deny(reply, 400);
    const result = registry.issueChallenge(input.data.label);
    return result ? reply.code(201).send(result) : deny(reply, 429);
  });
  app.post('/v1/enroll', async (request, reply) => {
    const challenge = pairingHeader.exec(request.headers.authorization ?? '')?.[1];
    if (!challenge) return deny(reply, 401);
    const input = capabilities.safeParse(request.body);
    if (!input.success) return deny(reply, 400);
    const result = registry.enroll(challenge, input.data);
    if (result.status !== 'enrolled') return deny(reply, result.status === 'denied' ? 401 : 429);
    return reply.code(201).send({
      deviceId: result.deviceId,
      enrollmentGeneration: result.enrollmentGeneration,
      credential: result.credential,
    });
  });
  app.patch('/v1/devices/:deviceId', { preParsing: admin }, async (request, reply) => {
    const id = getDeviceId(request);
    const input = label.safeParse(request.body);
    if (!id || !input.success) return deny(reply, 400);
    return registry.rename(id, input.data.label) ? reply.code(204).send() : deny(reply, 404);
  });
  app.delete('/v1/devices/:deviceId', { onRequest: admin }, async (request, reply) => {
    const id = getDeviceId(request);
    if (!id) return deny(reply, 400);
    return registry.revoke(id) ? reply.code(204).send() : deny(reply, 404);
  });
  app.get('/v1/session', { exposeHeadRoute: false }, (request, reply) => {
    const match = sessionHeader.exec(request.headers.authorization ?? '');
    const id = deviceId.safeParse(match?.[1]).data;
    if (!id || !match?.[2]) return deny(reply, 401);
    const stream = reply.raw;
    const disconnect = registry.openSession(id, match[2], () => stream.destroy());
    if (typeof disconnect !== 'function') {
      return deny(reply, { denied: 401, duplicate: 409, full: 429 }[disconnect]);
    }
    reply.hijack();
    const lifetime = setTimeout(() => stream.end(), 120_000);
    const heartbeat = setInterval(() => {
      if (!stream.write(': heartbeat\n\n')) stream.destroy();
    }, 5_000);
    stream.once('close', () => {
      clearTimeout(lifetime);
      clearInterval(heartbeat);
      disconnect();
    });
    stream.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
    });
    stream.write('event: admitted\ndata: {}\n\n');
  });

  return {
    async start() {
      await app.listen({ path: config.socketPath });
      try {
        chmodSync(config.socketPath, 0o600);
      } catch (error) {
        await app.close();
        throw error;
      }
    },
    async close() {
      registry.disconnectAll();
      await app.close();
    },
  };
}
