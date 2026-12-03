import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  productionEntries,
  typecheckEntries,
} from '../packages/daemon/scripts/declaration-entries.mjs';

const daemonDirectory = new URL('../packages/daemon/', import.meta.url);
const daemon = JSON.parse(
  readFileSync(new URL('../packages/daemon/package.json', import.meta.url), 'utf8'),
);
const boundedCommands = ['build', 'typecheck', 'test'];

function probe(command, nodeOptions, exitCode = 0, worker = false) {
  const directory = mkdtempSync(join(tmpdir(), 'autopod-declaration-heap-'));
  const env = {
    ...process.env,
    PATH: `${directory}:${process.env.PATH}`,
    FIXTURE_EXIT: String(exitCode),
    NODE_OPTIONS: nodeOptions,
    AUTOPOD_TYPECHECK: undefined,
    FIXTURE_NODE: process.execPath,
    FIXTURE_WORKER: join(directory, 'worker.cjs'),
    FIXTURE_LOCK: join(directory, 'active'),
  };
  try {
    // Exercise the actual package scripts; keep the expensive compiler separate.
    writeFileSync(
      join(directory, command === 'test' ? 'vitest' : 'tsup'),
      worker
        ? '#!/bin/sh\nexec "$FIXTURE_NODE" "$FIXTURE_WORKER"\n'
        : `#!/bin/sh
mkdir "$FIXTURE_LOCK" || exit 99
trap 'rmdir "$FIXTURE_LOCK"' EXIT
printf "%s\\n" "$NODE_OPTIONS" "$AUTOPOD_TYPECHECK" "$@"
if [ "$AUTOPOD_TYPECHECK" = 1 ]; then
  for arg do output="$arg"; done
  mkdir "$output" || exit 98
fi
sleep 0.02
exit "$FIXTURE_EXIT"
`,
      { mode: 0o755 },
    );
    if (worker) {
      writeFileSync(
        env.FIXTURE_WORKER,
        `const { Worker } = require('node:worker_threads');
const limit = () => require('node:v8').getHeapStatistics().heap_size_limit;
const child = new Worker(
  "require('node:worker_threads').parentPort.postMessage(require('node:v8').getHeapStatistics().heap_size_limit)",
  { eval: true },
);
child.once('message', worker => console.log(JSON.stringify({ main: limit(), worker })));
child.once('error', error => { console.error(error); process.exitCode = 1; });
`,
      );
    }
    return spawnSync('sh', ['-c', daemon.scripts[command]], {
      cwd: daemonDirectory,
      env,
      encoding: 'utf8',
      timeout: 10_000,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const command of boundedCommands) {
  const defaultHeapMiB = command === 'typecheck' ? 6144 : 4096;
  for (const supplied of [undefined, '']) {
    test(`daemon ${command} defaults to a bounded ${defaultHeapMiB / 1024} GiB heap when NODE_OPTIONS is ${supplied === undefined ? 'absent' : 'empty'}`, () => {
      const result = probe(command, supplied);
      assert.equal(result.status, 0, result.stderr);
      const lines = result.stdout.trimEnd().split('\n');
      if (command === 'typecheck') {
        assert.deepEqual(lines.slice(0, 2), [`--max-old-space-size=${defaultHeapMiB}`, '1']);
        return;
      }
      assert.deepEqual(result.stdout.split('\n').slice(0, -1), [
        `--max-old-space-size=${defaultHeapMiB}`,
        ...(command === 'test' ? ['', 'run'] : ['']),
      ]);
    });
  }

  for (const supplied of [
    '--max-old-space-size=2048',
    '--enable-source-maps --max_old_space_size=3072',
    '--enable-source-maps',
  ]) {
    test(`daemon ${command} preserves caller NODE_OPTIONS: ${supplied}`, () => {
      const result = probe(command, supplied);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.split('\n')[0], supplied);
    });
  }

  if (command !== 'typecheck') {
    test(`command failure remains a failed ${command}`, () => {
      assert.equal(probe(command, undefined, 23).status, 23);
    });
  }

  test(`daemon ${command} passes its heap bound to a real Node worker`, () => {
    const result = probe(command, undefined, 0, true);
    assert.equal(result.status, 0, result.stderr);
    const limits = JSON.parse(result.stdout.split('\n')[0]);
    assert.ok(limits.main >= defaultHeapMiB * 1024 * 1024, JSON.stringify(limits));
    // V8 adds a bounded young-generation allowance above the old-space limit.
    assert.ok(limits.main <= (defaultHeapMiB + 512) * 1024 * 1024, JSON.stringify(limits));
    assert.equal(limits.worker, limits.main);
  });
}

test('daemon typecheck checks every entry in bounded, non-overlapping batches', () => {
  const result = probe('typecheck', undefined);
  assert.equal(result.status, 0, result.stderr);
  const batches = result.stdout.trimEnd().split('--max-old-space-size=6144\n').slice(1);
  assert.ok(batches.length > 1);
  const outputDirectories = new Set();
  const checked = batches.flatMap((batch) => {
    const [mode, ...args] = batch.trimEnd().split('\n');
    assert.equal(mode, '1');
    const output = args.pop();
    assert.equal(args.pop(), '--out-dir');
    assert.ok(output);
    assert.ok(!outputDirectories.has(output));
    outputDirectories.add(output);
    assert.ok(!existsSync(output));
    assert.ok(args.length > 0 && args.length <= 10);
    return args;
  });
  assert.deepEqual(checked, typecheckEntries);
  assert.equal(new Set(checked).size, checked.length);
  assert.ok(checked.includes('src/pods/pod-manager.ts'));
  assert.ok(!productionEntries.includes('src/pods/pod-manager.ts'));
});

test('daemon typecheck stops after a failed batch and propagates its exit code', () => {
  const result = probe('typecheck', undefined, 23);
  assert.equal(result.status, 23, result.stderr);
  assert.equal(result.stdout.match(/--out-dir/g)?.length, 1);
});

test('heap defaults are confined to daemon build, typecheck and test, not runtime commands', () => {
  for (const [name, command] of Object.entries(daemon.scripts)) {
    if (!boundedCommands.includes(name)) assert.ok(!command.includes('max-old-space-size'), name);
  }
  const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(root.scripts.typecheck, 'turbo run typecheck');
  assert.equal(root.scripts.build, 'turbo run build');
  assert.ok(!root.scripts.test.includes('max-old-space-size'));
});
