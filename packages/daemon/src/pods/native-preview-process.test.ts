import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createResourceFixture } from '../test-utils/resource-helpers.js';
import { launchNativePreviewProcess } from './native-preview-process.js';

it('runs an app, checks the assigned Host/path, and releases its listener on stop', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'preview-monitor-'));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  const port = address.port;
  await new Promise<void>((r) => server.close(() => r()));
  const f = createResourceFixture();
  const host = 'assigned.example.invalid';
  const settings = {
    ...f.core.executionForPod(f.pod()),
    // The launcher exits on TERM, its app does not. Stop must reap the owned group.
    startCommand: 'node app.cjs & wait',
    healthPath: '/ranking',
    healthTimeout: 8,
    buildEnv: { TEST_PORT: String(port) },
  };
  await writeFile(
    join(temp, 'app.cjs'),
    `process.on('SIGTERM',()=>{});
    require('node:http').createServer((req,res)=>{
    if(req.headers.host!==process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS){res.writeHead(403);return res.end();}
    if(req.url==='/large'){return res.end(Buffer.alloc(2*1024*1024,65));}
    res.writeHead(req.url==='/ranking'?200:404);res.end();
  }).listen(Number(process.env.TEST_PORT),'127.0.0.1');`,
  );
  let monitor: Awaited<ReturnType<typeof launchNativePreviewProcess>> | undefined;
  try {
    monitor = await launchNativePreviewProcess(
      {
        execStreaming: async (_id, [cmd, ...args], opts) => {
          if (!cmd) throw new Error('Missing monitor command');
          const child = spawn(cmd, args, {
            cwd: temp,
            env: { ...process.env, ...opts?.env },
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          const exitCode = once(child, 'exit').then(([code]) => Number(code ?? 1));
          return {
            stdin: child.stdin,
            stdout: child.stdout,
            stderr: child.stderr,
            exitCode,
            kill: async () => {
              child.kill('SIGTERM');
              await exitCode;
            },
          };
        },
      },
      'synthetic',
      settings,
      host,
      () => {},
      port,
    );
    await monitor.ready;
    expect(monitor.reachable()).toBe(true);
    const url = `http://127.0.0.1:${port}/large`;
    expect((await fetch(url)).status).toBe(403);
    // node fetch normalizes Host on some versions; the real probe above used curl.
    const { execFileSync } = await import('node:child_process');
    expect(
      execFileSync('curl', ['--disable', '--noproxy', '*', '-fsS', '-H', `Host: ${host}`, url], {
        maxBuffer: 3 * 1024 * 1024,
      }).length,
    ).toBe(2 * 1024 * 1024);
    await monitor.kill();
    await expect(fetch(url)).rejects.toThrow();
  } finally {
    await monitor?.kill();
    await rm(temp, { recursive: true, force: true });
  }
}, 15000);
