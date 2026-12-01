import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  CODEX_GOAL_THREAD_USAGE_PROBE,
  inspectCodexGoalThreadUsage,
} from './codex-goal-thread-usage.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const root = id(1);
function fixture(run: (home: string) => void) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'codex-tree-test-'));
  try {
    run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
function rollout(home: string, dir: string, suffix: string, meta: object, ...counts: number[]) {
  const file = join(home, dir, `rollout-${suffix}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    [
      { type: 'session_meta', payload: meta },
      { type: 'event_msg', payload: { type: 'token_count', info: null } },
      ...counts.map((total) => ({
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { total_tokens: total } } },
      })),
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n',
  );
  return file;
}
function probe(home: string) {
  return spawnSync(process.execPath, ['-e', CODEX_GOAL_THREAD_USAGE_PROBE, home, root], {
    encoding: 'utf8',
    timeout: 5000,
  });
}

it('sums latest counters for linked child, grandchild and archived evaluator once; ignores foreign and detached forks', () =>
  fixture((home) => {
    rollout(
      home,
      'sessions/2026/12/01',
      'root',
      { id: root, session_id: root },
      17_579,
      76_565,
      76_565,
    );
    rollout(
      home,
      'sessions/2026/12/01',
      'child',
      { id: id(2), session_id: root, parent_thread_id: root },
      1_000,
      32_000,
    );
    rollout(
      home,
      'sessions',
      'grandchild',
      { id: id(3), source: { subagent: { thread_spawn: { parent_thread_id: id(2) } } } },
      5_000,
    );
    rollout(home, 'archived_sessions', 'evaluator', { id: id(4), session_id: root }, 8_000);
    rollout(
      home,
      'sessions',
      'unrelated',
      { id: id(5), session_id: id(5), forked_from_id: root },
      99_000,
    );
    rollout(
      home,
      'archived_sessions',
      'unrelated-child',
      { id: id(6), session_id: id(5), parent_thread_id: id(5) },
      99_000,
    );
    const result = probe(home);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      rootTokens: 76_565,
      childTokens: 45_000,
      childThreads: 3,
    });
  }));

it('refuses duplicate identities, session contradictions, negative/reset counters and linked missing parents', () =>
  fixture((home) => {
    rollout(home, 'sessions', 'root', { id: root, session_id: root }, 500);
    const dir = 'archived_sessions';
    const file = rollout(home, dir, 'child', { id: root, session_id: root }, 200);
    expect(probe(home).status).toBe(1);
    for (const [meta, counts] of [
      [{ id: id(2), session_id: id(2), parent_thread_id: root }, [100]],
      [{ id: id(2), session_id: root, parent_thread_id: id(3) }, [100]],
      [{ id: id(2), session_id: root, parent_thread_id: root }, [500, 300]],
    ] as const) {
      rollout(home, dir, 'child', meta, ...counts);
      expect(probe(home).status).toBe(1);
    }
    rmSync(file);
    symlinkSync(join(home, 'sessions/rollout-root.jsonl'), file);
    const result = probe(home);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
  }));

it('accepts only bounded safe summary counters and valid root IDs from the probe', async () => {
  const execInContainer = vi.fn().mockResolvedValue({
    exitCode: 0,
    stdout: '{"rootTokens":500,"childTokens":200,"childThreads":1}',
  });
  await expect(
    inspectCodexGoalThreadUsage({ execInContainer }, 'fixture', root),
  ).resolves.toMatchObject({ childTokens: 200 });
  await expect(
    inspectCodexGoalThreadUsage({ execInContainer }, 'fixture', '../../../auth.json'),
  ).rejects.toThrow('USAGE_THREAD_ID_INVALID');
  expect(execInContainer).toHaveBeenCalledTimes(1);
  execInContainer.mockResolvedValue({
    exitCode: 0,
    stdout: '{"rootTokens":500,"childTokens":200,"childThreads":1,"rollout":"not returned"}',
  });
  await expect(inspectCodexGoalThreadUsage({ execInContainer }, 'fixture', root)).rejects.toThrow(
    'USAGE_THREAD_TREE_UNAVAILABLE',
  );
});
