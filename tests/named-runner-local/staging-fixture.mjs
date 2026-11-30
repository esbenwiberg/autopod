import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnStaging } from '../../experiments/named-runner-local/staging-process.mjs';
import { pinnedJob } from '../../experiments/named-runner-local/staging-state.mjs';

export async function staging(t) {
  const root = mkdtempSync(join(tmpdir(), 'ap-stage-'));
  const runnerRoot = join(root, 'runner');
  mkdirSync(runnerRoot, { mode: 0o700 });
  const workers = [];
  t.after(async () => {
    try {
      for (const worker of workers.reverse()) await worker.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const spawn = async (role, directory) => {
    const worker = await spawnStaging(role, directory);
    workers.push(worker);
    return worker;
  };
  const ctx = {
    root,
    async restartController() {
      ctx.controller = await spawn('controller', root);
    },
    async restartRunner() {
      ctx.runner = await spawn('runner', runnerRoot);
      await ctx.connect();
    },
    admin: (message) => ctx.controller.call(message),
    runnerCall: (message) => ctx.runner.call(message),
    connect: () => ctx.runnerCall({ action: 'connect', path: ctx.controller.path }),
    request: (op, fields) => ctx.runnerCall({ action: 'request', request: { op, ...fields } }),
    issue: () => ctx.admin({ op: 'issue', runner: pinnedJob.runner }),
    target: async () => {
      const {
        device: { id, generation },
      } = await ctx.admin({ op: 'device' });
      return { id, generation };
    },
    submit: (key, target) => ctx.admin({ op: 'submit', key, job: pinnedJob, target }),
    claim: () => ctx.request('claim', { runner: pinnedJob.runner }),
    status: (attempt) => ctx.admin({ op: 'status', attempt }),
    async enroll() {
      const { code } = await ctx.issue();
      const auth = await ctx.request('pair', { code, runner: pinnedJob.runner });
      await ctx.request('authenticate', auth);
      return auth;
    },
  };
  await ctx.restartController();
  await ctx.restartRunner();
  return ctx;
}
