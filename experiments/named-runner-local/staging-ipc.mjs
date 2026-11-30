import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { bodyLimit, privateRoot } from './store.mjs';

// One bounded newline-delimited JSON frame per request or response.
export function frames(socket, receive) {
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    while (chunk.length && !socket.destroyed) {
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      if (pending.length + part.length > bodyLimit) return socket.destroy();
      pending = Buffer.concat([pending, part]);
      if (end < 0) return;
      try {
        receive(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pending)));
      } catch {
        return socket.destroy();
      }
      pending = Buffer.alloc(0);
      chunk = chunk.subarray(end + 1);
    }
  });
}

const frame = (value) => `${JSON.stringify(value)}\n`;

export async function listenStaging(
  root,
  controller,
  afterCommit = () => false,
  endpointRoot = root,
) {
  const endpoint = mkdtempSync(join(privateRoot(endpointRoot), 'stage-'));
  const path = join(endpoint, 'socket');
  const sessions = new Map();
  const server = createServer((socket) => {
    sessions.set(socket, undefined);
    socket.setTimeout(30_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => sessions.delete(socket));
    frames(socket, (request) => {
      let reply;
      try {
        const result = controller.runner(request, sessions.get(socket));
        if (request.op === 'authenticate') sessions.set(socket, result);
        reply = { ok: result };
      } catch (error) {
        reply = { error: error.message };
      }
      if (reply.ok && afterCommit(request.op)) socket.destroy();
      else if (!socket.write(frame(reply))) socket.destroy();
    });
  });
  server.maxConnections = 8;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, resolve);
    });
    chmodSync(path, 0o600);
  } catch (error) {
    server.close();
    rmSync(endpoint, { recursive: true });
    throw error;
  }
  return {
    path,
    admin(request) {
      const result = controller.admin(
        request,
        [...sessions].some(([socket, session]) => !socket.destroyed && session),
      );
      if (request.op === 'revoke') {
        for (const [socket, session] of sessions) {
          if (session?.deviceId === request.deviceId) socket.destroy();
        }
      }
      return result;
    },
    async close() {
      for (const socket of sessions.keys()) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      rmSync(endpoint, { recursive: true });
    },
  };
}

export async function connectStaging(path) {
  const socket = createConnection(path);
  let pending;
  const disconnect = () => {
    pending?.reject(new Error('IPC disconnected'));
    pending = undefined;
  };
  socket.on('close', disconnect);
  socket.on('error', disconnect);
  socket.setTimeout(5000, () => socket.destroy());
  frames(socket, (reply) => {
    if (!pending) return socket.destroy();
    const { resolve, reject } = pending;
    pending = undefined;
    if ('error' in reply) reject(new Error(reply.error));
    else resolve(reply.ok);
  });
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  return {
    get connected() {
      return !socket.destroyed;
    },
    request(value) {
      if (socket.destroyed) return Promise.reject(new Error('IPC disconnected'));
      if (pending) return Promise.reject(new Error('IPC request already pending'));
      return new Promise((resolve, reject) => {
        const serialized = frame(value);
        pending = { resolve, reject };
        socket.write(serialized);
      });
    },
    close() {
      if (socket.closed) return Promise.resolve();
      return new Promise((resolve) => {
        socket.once('close', resolve);
        socket.destroy();
      });
    },
  };
}
