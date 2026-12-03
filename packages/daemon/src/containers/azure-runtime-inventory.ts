import type { RuntimeInventoryCollectorV1, RuntimeInventoryObservation } from '@autopod/shared';
import type { SandboxApiClient, SandboxDescriptor } from './sandbox-api-client.js';

const states: ReadonlyMap<string, RuntimeInventoryObservation['state']> = new Map([
  ['Running', 'running'],
  ['Creating', 'starting'],
  ['Starting', 'starting'],
  ['Provisioning', 'starting'],
  ['Resuming', 'waking'],
  ['Waking', 'waking'],
  ['Stopped', 'stopped'],
  ['Suspended', 'stopped'],
  ['Deleting', 'deleting'],
]);

function observation({ id, state, labels }: SandboxDescriptor): RuntimeInventoryObservation {
  return {
    id,
    state: states.get(state ?? '') ?? 'unknown',
    ownerHint:
      labels.managedBy === 'autopod' ? 'autopod' : labels.managedBy ? 'foreign' : 'unknown',
    podIdHint: labels.podId ?? null,
    managedExecution:
      labels.savedHostRequest !== undefined || labels.executionSpecDigest !== undefined,
  };
}

export function azureRuntimeInventoryCollector(
  client: SandboxApiClient,
): RuntimeInventoryCollectorV1<AbortSignal> | undefined {
  const { listSandboxes, observeInventorySandbox, hasRestartMutation } = client;
  if (!listSandboxes || !observeInventorySandbox || !hasRestartMutation) return undefined;
  return {
    version: 1,
    async discover(signal) {
      return (await listSandboxes.call(client, { requireComplete: true, signal })).map(observation);
    },
    async observe(id, signal) {
      const observed = await observeInventorySandbox.call(client, id, signal);
      return observed.kind === 'present'
        ? { kind: 'present', resource: observation(observed.resource) }
        : observed;
    },
    mutationInFlight: hasRestartMutation.bind(client),
  };
}
