import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnStaging } from './staging-process.mjs';
import { pinnedJob } from './staging-state.mjs';

const mode = process.argv[2];
if (process.argv.length !== 3 || !['--pass', '--fail'].includes(mode)) {
  console.error('Usage: node experiments/named-runner-local/staging-demo.mjs --pass|--fail');
  process.exitCode = 2;
} else {
  const root = mkdtempSync(join(tmpdir(), 'ap-stage-'));
  const runnerRoot = join(root, 'runner');
  let controller;
  let runner;
  try {
    mkdirSync(runnerRoot, { mode: 0o700 });
    controller = await spawnStaging('controller', root);
    const { code } = await controller.call({ op: 'issue', runner: pinnedJob.runner });
    runner = await spawnStaging('runner', runnerRoot);
    await runner.call({ action: 'connect', path: controller.path });
    const request = (op, fields) => runner.call({ action: 'request', request: { op, ...fields } });
    const auth = await request('pair', { runner: pinnedJob.runner, code });
    const {
      device: { id, generation },
    } = await controller.call({ op: 'device' });
    const { attempt } = await controller.call({
      op: 'submit',
      key: 'demo',
      job: pinnedJob,
      target: { id, generation },
    });
    const status = () => controller.call({ op: 'status', attempt });
    const queued = await status();
    await request('authenticate', auth);
    const assignment = await request('claim', { runner: pinnedJob.runner });
    const { binding } = assignment;
    const { receipt } = await runner.call({
      action: 'execute',
      assignment,
      fail: mode === '--fail',
    });
    const finished = await status();
    await controller.call({ op: 'release', binding, receipt });
    await runner.call({ action: 'release', binding, receipt });
    console.log(JSON.stringify({ queued, finished, released: await status() }, null, 2));
  } finally {
    await runner?.close();
    await controller?.close();
    rmSync(root, { recursive: true, force: true });
  }
}
