import { z } from 'zod';
import type { ContainerManager } from '../interfaces/container-manager.js';
import { CodexRpcError } from './codex-app-server-client.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const snapshot = z.strictObject({
  rootTokens: tokens,
  childTokens: tokens,
  childThreads: z.number().int().min(0).max(128),
});
export type CodexGoalThreadUsage = z.infer<typeof snapshot>;

// Executed inside the worker. Return counters only, never raw rollout text or paths.
// This fixed script is deliberately standalone so it can also be exercised with real files.
export const CODEX_GOAL_THREAD_USAGE_PROBE = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [home, root] = process.argv.slice(1);
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxBytes = 64 * 1024 * 1024;
const entries = new Map();
let files = 0, directories = 0, bytes = 0;
const requireEvidence = (condition) => { if (!condition) throw new Error('incomplete'); };
const add = (a, b) => { const sum = a + b; requireEvidence(Number.isSafeInteger(sum)); return sum; };
function readRollout(file) {
  requireEvidence(++files <= 256);
  requireEvidence(fs.realpathSync(file) === file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    requireEvidence(stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes);
    if (!stat.size) return;
    // Read only the metadata line before spending the global byte allowance on a rollout.
    const head = Buffer.alloc(Math.min(stat.size, 256 * 1024));
    const used = fs.readSync(fd, head, 0, head.length, 0);
    const end = head.subarray(0, used).indexOf(10);
    requireEvidence(end > 0);
    const first = JSON.parse(head.toString('utf8', 0, end));
    const meta = first.payload;
    requireEvidence(first.type === 'session_meta' && typeof meta?.id === 'string' && idPattern.test(meta.id));
    const parent = meta.parent_thread_id ?? meta.source?.subagent?.thread_spawn?.parent_thread_id;
    if (meta.id !== root && meta.session_id !== root && !parent) return;
    requireEvidence(!entries.has(meta.id));
    bytes = add(bytes, stat.size);
    requireEvidence(bytes <= maxBytes);
    const data = Buffer.alloc(stat.size);
    requireEvidence(fs.readSync(fd, data, 0, data.length, 0) === data.length);
    requireEvidence(head.subarray(0, end + 1).equals(data.subarray(0, end + 1)));
    const lines = data.toString('utf8').split('\n');
    let total = 0;
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue;
      let row;
      try { row = JSON.parse(lines[i]); } catch (error) {
        if (error instanceof SyntaxError && i === lines.length - 1) break;
        throw error;
      }
      requireEvidence(row && typeof row === 'object' && !Array.isArray(row));
      requireEvidence(row.type !== 'session_meta');
      if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') continue;
      // Rate-limit-only token_count events do not report an inference counter.
      if (row.payload.info == null) continue;
      const next = row.payload.info.total_token_usage?.total_tokens;
      requireEvidence(Number.isSafeInteger(next) && next >= total);
      total = next;
    }
    entries.set(meta.id, { parent, session: meta.session_id, total });
  } finally { fs.closeSync(fd); }
}
function scan(dir, depth) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  requireEvidence(++directories <= 256 && depth <= 3 && stat.isDirectory() && fs.realpathSync(dir) === dir);
  const open = fs.opendirSync(dir);
  try {
    for (let item; (item = open.readSync()); ) {
      const entry = path.join(dir, item.name);
      if (/^\d{2,4}$/.test(item.name)) { scan(entry, depth + 1); continue; }
      if (!/^rollout-[^/]+\.jsonl$/.test(item.name)) continue;
      requireEvidence(item.isFile());
      readRollout(entry);
    }
  } finally { open.closeSync(); }
}
try {
  requireEvidence(idPattern.test(root));
  scan(path.join(home, 'sessions'), 0);
  scan(path.join(home, 'archived_sessions'), 0);
  const main = entries.get(root);
  let childTokens = 0, childThreads = 0;
  for (const [id, entry] of entries) {
    if (id === root) continue;
    let ancestor = entry.parent;
    const visited = new Set([id]);
    while (ancestor && ancestor !== root && entries.has(ancestor)) {
      requireEvidence(!visited.has(ancestor));
      visited.add(ancestor);
      ancestor = entries.get(ancestor).parent;
    }
    if (ancestor === root || (entry.session === root && !entry.parent)) {
      requireEvidence(main && (!entry.session || entry.session === root));
      childTokens = add(childTokens, entry.total);
      childThreads++;
    } else if (entry.session === root) requireEvidence(false);
  }
  process.stdout.write(JSON.stringify(main ? { rootTokens: main.total, childTokens, childThreads } : null));
} catch { process.exitCode = 1; }
`;

export async function inspectCodexGoalThreadUsage(
  manager: Pick<ContainerManager, 'execInContainer'>,
  containerId: string,
  rootId: string,
): Promise<CodexGoalThreadUsage | null> {
  if (!uuid.test(rootId)) throw new CodexRpcError('USAGE_THREAD_ID_INVALID');
  try {
    const result = await manager.execInContainer(
      containerId,
      ['node', '-e', CODEX_GOAL_THREAD_USAGE_PROBE, '/home/autopod/.codex', rootId],
      { cwd: '/', timeout: 10_000, maxOutputBytes: 1024 },
    );
    if (result.exitCode !== 0 || result.stdout.length > 1024) throw new Error('probe');
    const usage = snapshot.nullable().parse(JSON.parse(result.stdout));
    if (usage && !Number.isSafeInteger(usage.rootTokens + usage.childTokens))
      throw new Error('sum');
    return usage;
  } catch {
    throw new CodexRpcError('USAGE_THREAD_TREE_UNAVAILABLE');
  }
}
