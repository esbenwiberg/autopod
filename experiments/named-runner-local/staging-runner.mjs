import { validateBinding } from './job.mjs';
import { journal, pinnedJob } from './staging-state.mjs';
import { requireThat } from './store.mjs';

export function syntheticRunner(root) {
  const store = journal(root, 'staging-runner.sqlite', { allocations: {}, executions: 0 });
  return {
    close: store.close,
    inspect: () => store.update((state) => state),
    async execute(client, assignment, fail, afterStart = () => {}) {
      const { binding, job } = assignment;
      validateBinding(pinnedJob, binding);
      requireThat(JSON.stringify(job) === JSON.stringify(pinnedJob), 'unexpected assignment');
      let local = store.update((state) => state.allocations[binding.allocation]);
      if (!local) {
        await client.request({ op: 'start', binding });
        store.update((state) => {
          requireThat(!state.allocations[binding.allocation], 'local start already recorded');
          state.allocations[binding.allocation] = { started: true };
        });
        await afterStart();
        local = store.update((state) => {
          const allocation = state.allocations[binding.allocation];
          state.executions++;
          const transcript = (text) => ({
            base64: Buffer.from(text).toString('base64'),
            truncated: false,
          });
          allocation.disk = 'synthetic retained disk';
          allocation.bytes = JSON.stringify({
            job,
            binding,
            exit: fail ? 1 : 0,
            stdout: transcript(fail ? '' : 'Synthetic check passed\n'),
            stderr: transcript(fail ? 'Synthetic check failed\n' : ''),
          });
          return allocation;
        });
      }
      requireThat(local.bytes, 'local execution uncertain');
      if (!local.deleted) await client.request({ op: 'stopped', binding });
      return client.request({ op: 'result', binding, bytes: local.bytes });
    },
    async release(client, binding, receipt, afterDelete = () => {}) {
      const status = await client.request({ op: 'release-status', binding, receipt });
      requireThat(status.released, 'explicit release required');
      store.update((state) => {
        const local = state.allocations[binding.allocation];
        requireThat(
          local?.bytes &&
            receipt === binding.allocation &&
            JSON.stringify(JSON.parse(local.bytes).binding) === JSON.stringify(binding),
          'local allocation mismatch',
        );
        requireThat(local.disk || local.deleted, 'local disk custody uncertain');
        delete local.disk;
        local.deleted = true;
      });
      afterDelete();
      return client.request({ op: 'deleted', binding, receipt });
    },
  };
}
