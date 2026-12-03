import { spawnSync } from 'node:child_process';
import { accessSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { typecheckEntries } from './declaration-entries.mjs';

// Each tsup invocation keeps its own declaration compiler state. Let it exit
// before starting the next batch so those compiler heaps never overlap.
const batchSize = 10;
// tsup expands positional entries as globs and can silently omit a missing file.
for (const entry of typecheckEntries) accessSync(entry);
const output = mkdtempSync(join(tmpdir(), 'autopod-daemon-typecheck-'));
try {
  for (let offset = 0; offset < typecheckEntries.length; offset += batchSize) {
    const entries = typecheckEntries.slice(offset, offset + batchSize);
    const result = spawnSync(
      'tsup',
      // The config enables declaration-only mode and supplies the ambient types.
      // The CLI's --dts-only flag would replace that entire dts configuration.
      [...entries, '--out-dir', join(output, String(offset / batchSize))],
      { env: { ...process.env, AUTOPOD_TYPECHECK: '1' }, stdio: 'inherit' },
    );
    if (result.error) throw result.error;
    if (result.signal) console.error(`Declaration batch terminated by ${result.signal}`);
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  }
} finally {
  rmSync(output, { recursive: true, force: true });
}
