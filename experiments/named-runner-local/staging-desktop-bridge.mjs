import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { desktopTartAdapter, diskError } from './desktop-tart-adapter.mjs';
import { connectStaging, frames, listenStaging } from './staging-ipc.mjs';
import { spawnStaging } from './staging-process.mjs';
import { pinnedJob, stagingController } from './staging-state.mjs';
import { bodyLimit, privateRoot, requireThat } from './store.mjs';

const placement = 'named-runner';
const fields = {
  device: [],
  preview: ['placement', 'check', 'target'],
  submit: ['placement', 'check', 'target', 'key'],
  attempts: ['offset'],
  detail: ['attempt'],
  release: ['attempt', 'binding', 'receipt'],
};

function validate(request) {
  const keys = Object.hasOwn(fields, request?.op) && fields[request.op];
  requireThat(
    keys &&
      Object.keys(request).length === keys.length + 1 &&
      keys.every((key) => Object.hasOwn(request, key)),
    'unsupported desktop operation',
  );
}

// Owns the experiment processes independently of all desktop connections.
export async function startDesktopStaging(
  directory,
  { fail = false, auto = true, evidence = () => {}, real } = {},
) {
  const root = privateRoot(realpathSync(directory));
  const runnerRoot = join(root, 'runner');
  mkdirSync(runnerRoot, { mode: 0o700, recursive: Boolean(real) });
  const job = real?.job ?? pinnedJob;
  const endpoint = real ? mkdtempSync(join(real.endpointRoot ?? root, 'ui-')) : root;
  const path = join(endpoint, 'desktop.sock');
  let controller;
  let ipc;
  let adapter;
  const sockets = new Set();
  let runner;
  let timer;
  let tail = Promise.resolve();
  let dropSubmit = false;
  let closed = false;
  const serialize = (operation) => {
    const work = tail.then(operation);
    tail = work.catch(() => {});
    return work;
  };
  const admin = (request) => controller.call(request);
  const detail = async (attempt) => {
    const status = await admin({ op: 'status', attempt });
    const result = status.receipt ? await admin({ op: 'receipt', attempt }) : null;
    return {
      attempt,
      status,
      result,
      ...(real && { mode: 'real', infrastructure: adapter.describe(status.binding, status) }),
    };
  };
  let auth;
  const run = async () => {
    const attempts = await admin({ op: 'attempts' });
    for (const { key, attempt } of attempts) {
      const { status } = await detail(attempt);
      if (status.disk === 'deleted' || status.availability === 'revoked') continue;
      if (status.receipt && !status.releaseAuthorized) continue;
      if (!real && status.startUnresolved) continue;
      if (real) {
        const client = await connectStaging(ipc.path);
        try {
          await client.request({ op: 'authenticate', ...auth });
          const assignment = await client.request({ op: 'claim', runner: job.runner });
          if (assignment.binding?.attempt !== attempt) return;
          if (status.releaseAuthorized) {
            await adapter.release(client, assignment.binding, status.receipt);
          } else {
            const current = await admin({ op: 'status', attempt });
            await adapter.execute(client, assignment, current.target, current);
          }
          const after = await detail(attempt);
          if (after.status.receipt || after.infrastructure) evidence({ key, ...after });
        } finally {
          await client.close();
        }
        return;
      }
      await runner.call({ action: 'connect', path: controller.path });
      const request = (op, args) => runner.call({ action: 'request', request: { op, ...args } });
      await request('authenticate', auth);
      const assignment = await request('claim', { runner: pinnedJob.runner });
      if (assignment.binding?.attempt !== attempt) return;
      if (status.releaseAuthorized) {
        await runner.call({
          action: 'release',
          binding: assignment.binding,
          receipt: status.receipt,
        });
      } else {
        await runner.call({ action: 'execute', assignment, fail });
      }
      evidence({ key, ...(await detail(attempt)) });
      return;
    }
  };
  const dispatch = async (request) => {
    validate(request);
    switch (request.op) {
      case 'device':
        return {
          ...(await admin(request)),
          ...(real && { mode: 'real', readiness: adapter.preflight() }),
        };
      case 'attempts': {
        requireThat(Number.isSafeInteger(request.offset) && request.offset >= 0, 'invalid offset');
        const attempts = await admin({ op: 'attempts' });
        const end = request.offset + 16;
        return {
          submissions: attempts.slice(request.offset, end),
          nextOffset: end < attempts.length ? end : null,
        };
      }
      case 'preview':
      case 'submit': {
        requireThat(
          request.placement === placement && request.check === job.command,
          'only the pinned named-runner check is supported',
        );
        const { device } = await admin({ op: 'device' });
        const target = request.target;
        requireThat(
          device &&
            !device.revoked &&
            target &&
            Object.keys(target).length === 2 &&
            device.id === target.id &&
            device.generation === target.generation,
          'selected device or generation changed',
        );
        if (real) {
          const replay =
            request.op === 'submit' &&
            (await admin({ op: 'attempts' })).some(({ key }) => key === request.key);
          if (!replay) requireThat(!adapter.preflight(), diskError);
        }
        if (request.op === 'preview') return { target, job, ...(real && { mode: 'real' }) };
        return admin({ op: 'submit', key: request.key, job, target });
      }
      case 'detail':
        return detail(request.attempt);
      case 'release':
        requireThat(request.binding?.attempt === request.attempt, 'release attempt mismatch');
        return admin({ op: 'release', binding: request.binding, receipt: request.receipt });
    }
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setTimeout(5000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sockets.delete(socket));
    let received = false;
    frames(socket, (request) => {
      if (received) return socket.destroy();
      received = true;
      void serialize(async () => {
        let reply;
        try {
          reply = { ok: await dispatch(request) };
        } catch (error) {
          // Never forward internal errors or runner credentials to the fixture app.
          reply = {
            error:
              real && error.message === diskError
                ? diskError
                : 'Private staging request denied or controller unavailable.',
          };
        }
        if (reply.ok && request.op === 'submit' && dropSubmit) {
          dropSubmit = false;
          socket.destroy();
          return;
        }
        const bytes = JSON.stringify(reply);
        if (Buffer.byteLength(bytes) > bodyLimit) socket.destroy();
        else socket.end(`${bytes}\n`);
      });
    });
  });
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await tail;
    await runner?.close();
    await ipc?.close();
    await controller?.close();
    adapter?.close();
    if (real) rmdirSync(endpoint);
  };
  try {
    if (real) {
      adapter = desktopTartAdapter(runnerRoot, job, real.native);
      const state = stagingController(root, { fixedJob: job });
      controller = { close: state.close };
      ipc = await listenStaging(root, state, real.afterCommit, real.endpointRoot);
      controller.call = ipc.admin;
      auth = state.seedDesktopDevice();
    } else {
      controller = await spawnStaging('controller', root);
      auth = await admin({ test: 'seed-desktop-device' });
      runner = await spawnStaging('runner', runnerRoot);
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    chmodSync(path, 0o600);
    server.maxConnections = 8;
    if (auto) {
      let busy = false;
      timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          await serialize(run);
        } catch {
          evidence({
            error: real
              ? 'Real VM reconciliation unavailable.'
              : 'Synthetic runner reconciliation unavailable.',
          });
        } finally {
          busy = false;
        }
      }, 750);
    }
    return {
      path,
      close,
      pump: () => serialize(run),
      dropNextSubmitReply: () => {
        dropSubmit = true;
      },
      inspectRunner: () => serialize(() => runner.call({ action: 'inspect' })),
      controllerStatus: (attempt) => serialize(() => detail(attempt)),
      replaceDevice: async () =>
        serialize(async () => {
          const { device } = await admin({ op: 'device' });
          await admin({ op: 'revoke', deviceId: device.id });
          auth = await admin({ test: 'seed-desktop-device' });
        }),
      crashController: () => serialize(() => controller.crash()),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
