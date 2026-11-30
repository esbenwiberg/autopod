import { fork } from 'node:child_process';
import { once } from 'node:events';
import { connectStaging, listenStaging } from './staging-ipc.mjs';
import { syntheticRunner } from './staging-runner.mjs';
import { stagingController } from './staging-state.mjs';
import { requireThat } from './store.mjs';

// The inherited child channel is the trusted local harness, never the runner socket.
export async function spawnStaging(role, root) {
  const child = fork(
    new URL('./staging-process.mjs', import.meta.url),
    ['--synthetic', role, root],
    {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    },
  );
  const exited = once(child, 'exit');
  const receive = async () => {
    const abort = new AbortController();
    const { signal } = abort;
    try {
      return await Promise.race([
        once(child, 'message', { signal }).then(([reply]) => reply),
        once(child, 'exit', { signal }).then(([code, exitSignal]) => {
          throw new Error(`staging process exited: ${code ?? exitSignal}`);
        }),
      ]);
    } finally {
      abort.abort();
    }
  };
  let ready;
  try {
    ready = await receive();
    if (ready.error) throw new Error(ready.error);
  } catch (error) {
    child.kill();
    await exited;
    throw error;
  }
  return {
    ...ready,
    async call(message) {
      requireThat(child.connected, 'staging process disconnected');
      const response = receive();
      child.send(message, (error) => {
        if (error) child.kill();
      });
      const reply = await response;
      if (reply.error) throw new Error(reply.error);
      return reply.ok;
    },
    async crash() {
      child.kill('SIGKILL');
      await exited;
    },
    async close() {
      if (child.connected) child.disconnect();
      await exited;
    },
  };
}

async function controllerProcess(root) {
  let offset = 0;
  let drop;
  const controller = stagingController(root, { now: () => Date.now() + offset });
  const ipc = await listenStaging(root, controller, (op) => {
    if (op !== drop) return false;
    drop = undefined;
    return true;
  });
  return {
    ready: { path: ipc.path },
    handle(message) {
      if (message.test === 'seed-desktop-device') return controller.seedDesktopDevice();
      if (message.test === 'expire') {
        offset += 60_001;
        return {};
      }
      if (message.test === 'drop') {
        drop = message.op;
        return {};
      }
      return ipc.admin(message);
    },
    async close() {
      await ipc.close();
      controller.close();
    },
  };
}

function runnerProcess(root) {
  const runner = syntheticRunner(root);
  let client;
  return {
    ready: {},
    async handle(message) {
      switch (message.action) {
        case 'connect':
          await client?.close();
          client = await connectStaging(message.path);
          return {};
        case 'disconnect':
          await client?.close();
          return {};
        case 'inspect':
          return runner.inspect();
        case 'execute':
          return runner.execute(client, message.assignment, message.fail === true, () => {
            if (message.crashAfterStart) process.exit(71);
          });
        case 'release':
          return runner.release(client, message.binding, message.receipt, () => {
            if (message.crashAfterDelete) process.exit(72);
          });
        case 'request':
          return client.request(message.request);
        default:
          throw new Error('unknown harness action');
      }
    },
    async close() {
      await client?.close();
      runner.close();
    },
  };
}

if (process.send && process.argv[2] === '--synthetic') {
  try {
    const [, , , role, root] = process.argv;
    requireThat(role === 'controller' || role === 'runner', 'unknown staging role');
    const worker = role === 'controller' ? await controllerProcess(root) : runnerProcess(root);
    process.once('disconnect', () => void worker.close());
    process.on('message', async (message) => {
      try {
        process.send?.({ ok: await worker.handle(message) });
      } catch (error) {
        process.send?.({ error: error.message });
      }
    });
    process.send(worker.ready);
  } catch (error) {
    process.send({ error: error.message }, () => process.disconnect());
  }
}
