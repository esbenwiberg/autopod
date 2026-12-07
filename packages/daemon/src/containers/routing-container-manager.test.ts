import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type {
  ContainerManager,
  ContainerSpawnConfig,
  ExecOptions,
  ExecResult,
  SandboxFactsArtifactObserver,
  StreamingExecResult,
} from '../interfaces/container-manager.js';
import { RoutingContainerManager } from './routing-container-manager.js';

describe('RoutingContainerManager', () => {
  it('forwards and exercises the exact captured start fence on either backend', async () => {
    const local = fakeContainerManager('local');
    const sandbox = fakeContainerManager('sandbox');
    const router = new RoutingContainerManager({
      local,
      sandbox,
      resolveTarget: (id) => (id === 'synthetic-sandbox' ? 'sandbox' : 'local'),
    });
    for (const [id, manager] of [
      ['synthetic-local', local],
      ['synthetic-sandbox', sandbox],
    ] as const) {
      const assertCurrent = vi.fn();
      const options = { assertCurrent };
      vi.mocked(manager.start).mockImplementationOnce(async (_id, received) => {
        received?.assertCurrent?.();
      });
      await router.start(id, options);
      expect(manager.start).toHaveBeenCalledExactlyOnceWith(id, options);
      expect(assertCurrent).toHaveBeenCalledOnce();
    }
  });

  it('delegates runtime exec calls by resolved execution target', async () => {
    const local = fakeContainerManager('local-container');
    const sandbox = fakeContainerManager('sandbox-container');
    const router = new RoutingContainerManager({
      local,
      sandbox,
      resolveTarget: (containerId) => (containerId === 'sandbox-1' ? 'sandbox' : 'local'),
    });

    await router.execInContainer('local-1', ['echo', 'local']);
    await router.execStreaming('sandbox-1', ['claude']);
    await router.writeFile('sandbox-1', '/tmp/file', 'content');
    await router.writeManagedControl(
      'sandbox-1',
      '/run/dispatcher-managed-one',
      'request-one',
      '{}',
    );

    expect(local.execInContainer).toHaveBeenCalledWith('local-1', ['echo', 'local'], undefined);
    expect(sandbox.execStreaming).toHaveBeenCalledWith('sandbox-1', ['claude'], undefined);
    expect(sandbox.writeFile).toHaveBeenCalledWith('sandbox-1', '/tmp/file', 'content');
    expect(sandbox.writeManagedControl).toHaveBeenCalledWith(
      'sandbox-1',
      '/run/dispatcher-managed-one',
      'request-one',
      '{}',
    );
    expect(local.execStreaming).not.toHaveBeenCalled();
  });

  it('preserves the exact extraction guard when routing to the owning backend', async () => {
    const local = fakeContainerManager('local');
    const sandbox = fakeContainerManager('sandbox');
    const router = new RoutingContainerManager({ local, sandbox, resolveTarget: () => 'sandbox' });
    const guard = { signal: new AbortController().signal, assertCurrent: vi.fn() };
    await router.extractDirectoryFromContainer('sandbox-1', '/state', '/host', ['cache'], guard);
    expect(sandbox.extractDirectoryFromContainer).toHaveBeenCalledWith(
      'sandbox-1',
      '/state',
      '/host',
      ['cache'],
      guard,
    );
    expect(local.extractDirectoryFromContainer).not.toHaveBeenCalled();
  });

  it('does not release an in-flight Facts proof after the exact Sandbox route is lost', async () => {
    const local = fakeContainerManager('local');
    const sandbox = fakeContainerManager('sandbox');
    let routed = true;
    const observe = vi.fn<SandboxFactsArtifactObserver>(async (_path, assertCurrent) => {
      assertCurrent();
      await Promise.resolve();
      routed = false;
      return { kind: 'missing' };
    });
    sandbox.getSandboxFactsArtifactObserver = vi.fn(() => observe);
    const router = new RoutingContainerManager({
      local,
      sandbox,
      resolveTarget: (id) => (routed && id === 'sandbox-1' ? 'sandbox' : 'local'),
    });
    expect(router.getSandboxFactsArtifactObserver('another-id')).toBeUndefined();
    const probe = router.getSandboxFactsArtifactObserver('sandbox-1');
    if (!probe) throw new Error('Missing fixture observer');
    await expect(probe('proof.bin', vi.fn())).rejects.toThrow('route is no longer current');
    expect(sandbox.getSandboxFactsArtifactObserver).toHaveBeenCalledExactlyOnceWith('sandbox-1');
    expect(observe).toHaveBeenCalledOnce();
    expect(local.execInContainer).not.toHaveBeenCalled();
    expect(sandbox.execInContainer).not.toHaveBeenCalled();
  });

  it('uses metadata from the resolved backend and leaves unsupported metadata unknown', async () => {
    const local = fakeContainerManager('local');
    const sandbox = fakeContainerManager('sandbox');
    local.getExecutionMetadata = vi.fn(async () => ({
      imageDigest: 'local-digest',
      memoryLimitBytes: 10,
      cpuLimit: 1,
      networkMode: 'none',
    }));
    const router = new RoutingContainerManager({
      local,
      sandbox,
      resolveTarget: (id) => (id === 'local' ? 'local' : 'sandbox'),
    });
    expect((await router.getExecutionMetadata('local')).imageDigest).toBe('local-digest');
    expect(await router.getExecutionMetadata('sandbox')).toEqual({
      imageDigest: null,
      memoryLimitBytes: null,
      cpuLimit: null,
      networkMode: null,
    });
    expect(local.getExecutionMetadata).toHaveBeenCalledTimes(1);
  });

  it('falls back to the local manager when no sandbox manager is configured', async () => {
    const local = fakeContainerManager('local-container');
    const router = new RoutingContainerManager({
      local,
      resolveTarget: () => 'sandbox',
    });

    await router.execStreaming('sandbox-1', ['claude']);

    expect(local.execStreaming).toHaveBeenCalledWith('sandbox-1', ['claude'], undefined);
  });
});

function fakeContainerManager(id: string): ContainerManager {
  const execResult: ExecResult = { stdout: '', stderr: '', exitCode: 0 };
  const streamingResult = (): StreamingExecResult => ({
    stdout: Readable.from([]),
    stderr: Readable.from([]),
    exitCode: Promise.resolve(0),
    kill: vi.fn(async () => {}),
  });

  return {
    spawn: vi.fn(async (_config: ContainerSpawnConfig) => id),
    kill: vi.fn(async (_containerId: string) => {}),
    refreshFirewall: vi.fn(async (_containerId: string, _script: string) => {}),
    stop: vi.fn(async (_containerId: string) => {}),
    start: vi.fn(async (_containerId: string) => {}),
    writeFile: vi.fn(async (_containerId: string, _path: string, _content: string | Buffer) => {}),
    writeManagedControl: vi.fn(
      async (_containerId: string, _stateRoot: string, _key: string, _content: string) => {},
    ),
    readFile: vi.fn(async (_containerId: string, _path: string) => ''),
    readFileBinary: vi.fn(async (_containerId: string, _path: string) => Buffer.from('')),
    extractDirectoryFromContainer: vi.fn(
      async (
        _containerId: string,
        _containerPath: string,
        _hostPath: string,
        _excludes?: string[],
      ) => {},
    ),
    getStatus: vi.fn(async (_containerId: string) => 'running'),
    execInContainer: vi.fn(
      async (_containerId: string, _command: string[], _options?: ExecOptions) => execResult,
    ),
    execStreaming: vi.fn(async (_containerId: string, _command: string[], _options?: ExecOptions) =>
      streamingResult(),
    ),
  };
}
