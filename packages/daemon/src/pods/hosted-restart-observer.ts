import { lstat, mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { SandboxContainerManager } from '../containers/sandbox-container-manager.js';

const inventoryRequest = z.strictObject({
  version: z.literal(2),
  drain: z.string().max(24),
  pods: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)).max(64),
});

const requestSchema = z.strictObject({
  podId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  generation: z.number().int().positive(),
  scope: z.string().min(1).max(2048),
  ids: z
    .array(z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/))
    .min(1)
    .max(32),
  drain: z.string().max(24),
});

/** Private same-host protocol. The deploy gate verifies the Unix peer is MainPID. */
export async function startHostedRestartObserver(
  dbPath: string,
  db: Database.Database,
  manager:
    | Pick<SandboxContainerManager, 'executionResourceScope' | 'observeHostedRestart'>
    | undefined,
  assertIdle: (podId: string) => boolean,
  observeInventory?: () => Promise<object>,
  assertPhysicalIdle = assertIdle,
) {
  const directory = path.join(path.dirname(path.resolve(dbPath)), '.hosted-restart');
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700 || info.uid !== process.getuid?.())
    throw new Error('Hosted restart observer directory is not private');

  const activeDrain = db.prepare('SELECT expires_at FROM hosted_deploy_drain WHERE singleton=1');
  const candidate =
    db.prepare(`SELECT p.status,p.container_id,p.worktree_path,p.branch,i.request_key
    FROM pods p JOIN operator_disposal_intents i ON i.pod_id=p.id
    WHERE p.id=? AND p.lifecycle_generation=? AND i.generation=p.lifecycle_generation
    AND p.execution_target='sandbox' ORDER BY i.rowid DESC LIMIT 1`);
  const resources = db.prepare(`SELECT sandbox_id,resource_key FROM sandbox_compute_cost
    WHERE pod_id=? ORDER BY sandbox_id LIMIT 33`);
  let busy = false;
  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    if (busy) {
      socket.destroy();
      return;
    }
    busy = true;
    const abort = new AbortController();
    const timer = setTimeout(() => socket.destroy(), 12_000);
    let handling = false;
    socket.on('close', () => {
      clearTimeout(timer);
      abort.abort();
      if (!handling) busy = false;
    });
    let input = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (handling || input.length + chunk.length > 8192) {
        socket.destroy();
        return;
      }
      input += chunk;
      if (!input.endsWith('\n')) return;
      handling = true;
      void (async () => {
        const request: unknown = JSON.parse(input);
        const fresh = inventoryRequest.safeParse(request);
        const drainMatches = (drain: string) => {
          const current = activeDrain.get() as { expires_at: string } | undefined;
          return (
            !abort.signal.aborted &&
            (!drain || (current?.expires_at === drain && Date.parse(drain) > Date.now()))
          );
        };
        if (fresh.success) {
          const { drain, pods } = fresh.data;
          const check = () => drainMatches(drain) && pods.every(assertIdle);
          if (!observeInventory || !check()) return null;
          const startedAt = Date.now();
          const evidence = await observeInventory();
          return check() ? { version: 2, startedAt, ...evidence } : null;
        }
        const { podId, generation, scope, ids, drain } = requestSchema.parse(request);
        const subject = candidate.get(podId, generation);
        const selected = new Set(ids);
        if (!manager || !subject || selected.size !== ids.length) return null;
        const matchesAllResources = () => {
          const recorded = resources.all(podId) as { sandbox_id: string; resource_key: string }[];
          return (
            recorded.length === ids.length &&
            recorded.every(
              ({ sandbox_id: id, resource_key: key }) =>
                selected.has(id) && key === JSON.stringify([scope, id]),
            )
          );
        };
        const check = () =>
          drainMatches(drain) &&
          scope === manager.executionResourceScope &&
          JSON.stringify(candidate.get(podId, generation)) === JSON.stringify(subject) &&
          matchesAllResources() &&
          assertPhysicalIdle(podId);
        if (!check()) return null;
        const evidence = await manager.observeHostedRestart(podId, ids, abort.signal);
        return evidence && check() ? { version: 1, ...evidence } : null;
      })()
        .then((evidence) => socket.end(JSON.stringify(evidence) + '\n'))
        .catch(() => socket.end('null\n'))
        .finally(() => {
          busy = false;
        });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path.join(directory, `${process.pid}.sock`), () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return server;
}
