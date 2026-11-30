import { mkdtempSync, rmSync } from 'node:fs';
import { startDesktopStaging } from './staging-desktop-bridge.mjs';

export async function desktopHarness(mode, evidence) {
  // A short canonical path fits both Darwin and Linux sockaddr_un.
  const root = mkdtempSync('/tmp/ap-desktop-');
  try {
    const bridge = await startDesktopStaging(root, { fail: mode === '--fail', evidence });
    return {
      path: bridge.path,
      async close() {
        try {
          await bridge.close();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

const mode = process.argv[2];
if (process.argv.length !== 3 || !['--pass', '--fail'].includes(mode)) {
  console.error(
    'Usage: node experiments/named-runner-local/staging-desktop-harness.mjs --pass|--fail',
  );
  process.exitCode = 2;
} else {
  const harness = await desktopHarness(mode, (detail) => console.log(JSON.stringify(detail)));
  console.log(JSON.stringify({ path: harness.path, mode }));
  const stop = () => void harness.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
