// Process fixture for the committed test inventory. On the Mac only the
// Debian/Docker recipe can execute the selected repository code.
import { spawnSync } from 'node:child_process';
import { outputLimit } from '../../experiments/named-runner-local/job.mjs';

const [cwd, inputs] = process.argv.slice(2);
const result = spawnSync(process.execPath, ['--test', 'scripts/check-pr-test-report.test.mjs'], {
  cwd,
  env: {},
  timeout: 5000,
  maxBuffer: 65536,
});
if (result.error || result.status === null) throw result.error ?? new Error('fixture terminated');
const stream = (bytes) => ({
  base64: bytes.subarray(0, outputLimit).toString('base64'),
  truncated: bytes.length > outputLimit,
});
process.send(
  JSON.stringify({
    ...JSON.parse(inputs),
    exit: result.status,
    stdout: stream(result.stdout),
    stderr: stream(result.stderr),
  }),
);
