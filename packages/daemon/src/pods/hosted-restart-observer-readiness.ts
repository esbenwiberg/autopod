import type { Server } from 'node:net';

type Capabilities = { azure: boolean; inventory: boolean };
type Readiness = 'disabled' | 'unavailable' | 'started';
export type HostedRestartObserverHealth = Record<keyof Capabilities, Readiness>;

/** Listener startup only; makes no claim about provider access or idle execution. */
export function createHostedRestartObserverReadiness(env: NodeJS.ProcessEnv) {
  const enabled = {
    azure: env.AUTOPOD_HOSTED_RESTART_AZURE === '1',
    inventory: env.AUTOPOD_HOSTED_RESTART_INVENTORY === '1',
  };
  let started: { server: Pick<Server, 'listening'>; capabilities: Capabilities } | undefined;
  function readiness(key: keyof Capabilities): Readiness {
    if (!enabled[key]) return 'disabled';
    return started?.server.listening && started.capabilities[key] ? 'started' : 'unavailable';
  }
  return {
    enabled,
    recordStart(server: Pick<Server, 'listening'>, capabilities: Capabilities) {
      started = { server, capabilities };
    },
    health: (): HostedRestartObserverHealth => ({
      azure: readiness('azure'),
      inventory: readiness('inventory'),
    }),
  };
}
